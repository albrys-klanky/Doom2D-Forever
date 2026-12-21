use crate::config::BridgeConfig;
use crate::enet_filter::{
    is_enet_session_initiator, is_valid_d2df_reverse_tunnel_packet, is_valid_d2df_udp_packet,
    RateLimiter,
};
use crate::protocol::{
    ClientControl, ServerControl, UdpFrame, MAX_CONTROL_JSON_LEN, MAX_UDP_PAYLOAD,
};
use crate::ssrf::{resolve_and_validate_target_with_local_targets, LocalTargetMapping};
use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

static NEXT_TUNNEL_ID: AtomicU64 = AtomicU64::new(1);

/// Outbound message from session logic back to the browser transport (WebSocket or WebTransport).
#[derive(Debug, Clone)]
pub enum OutboundMsg {
    Control(ServerControl),
    Datagram(Vec<u8>),
}

/// Inbound message from the browser transport to the session logic.
#[derive(Debug)]
pub enum InboundMsg {
    ControlText(String),
    Datagram(Vec<u8>),
}

/// Shared state across all bridge sessions (config + reverse tunnel port pool).
pub struct BridgeState {
    pub cfg: BridgeConfig,
    pub local_targets: Vec<LocalTargetMapping>,
    allocated_ports: Mutex<HashSet<u16>>,
}

impl BridgeState {
    pub fn new(cfg: BridgeConfig, local_targets: Vec<LocalTargetMapping>) -> Self {
        Self {
            cfg,
            local_targets,
            allocated_ports: Mutex::new(HashSet::new()),
        }
    }

    pub async fn allocate_tunnel_socket(&self) -> Result<(UdpSocket, u16), String> {
        let start = self.cfg.tunnel_port_start;
        let end = self.cfg.tunnel_port_end.max(start);

        for port in start..=end {
            {
                let mut set = self.allocated_ports.lock().unwrap();
                if set.contains(&port) {
                    continue;
                }
                set.insert(port);
            }

            let bind_addr = format!("{}:{}", self.cfg.tunnel_bind_ip, port);
            match UdpSocket::bind(&bind_addr).await {
                Ok(sock) => return Ok((sock, port)),
                Err(_) => {
                    let mut set = self.allocated_ports.lock().unwrap();
                    set.remove(&port);
                }
            }
        }
        Err(format!(
            "no free UDP tunnel ports available in range {}-{}",
            start, end
        ))
    }

    pub fn release_tunnel_port(&self, port: u16) {
        let mut set = self.allocated_ports.lock().unwrap();
        set.remove(&port);
    }
}

struct TunnelPeerEntry {
    remote_addr: SocketAddr,
    last_seen: Instant,
}

enum ActiveMode {
    None,
    ClientProxy {
        udp: Arc<UdpSocket>,
        virtual_ip: Ipv4Addr,
        logical_port: u16,
        client_src_port: Arc<Mutex<u16>>,
        reader_task: tokio::task::JoinHandle<()>,
    },
    ReverseTunnel {
        tunnel_id: String,
        udp: Arc<UdpSocket>,
        public_port: u16,
        nat: Arc<Mutex<ReverseTunnelNat>>,
        reader_task: tokio::task::JoinHandle<()>,
    },
}

impl ActiveMode {
    fn shutdown(self, state: &BridgeState) {
        match self {
            ActiveMode::None => {}
            ActiveMode::ClientProxy { reader_task, .. } => {
                reader_task.abort();
            }
            ActiveMode::ReverseTunnel {
                public_port,
                reader_task,
                tunnel_id,
                ..
            } => {
                reader_task.abort();
                state.release_tunnel_port(public_port);
                info!(tunnel_id = %tunnel_id, public_port, "released reverse tunnel UDP port");
            }
        }
    }
}

struct ReverseTunnelNat {
    addr_to_ip: HashMap<SocketAddr, Ipv4Addr>,
    ip_to_entry: HashMap<Ipv4Addr, TunnelPeerEntry>,
    max_clients: usize,
    next_host_octet: u8,
}

impl ReverseTunnelNat {
    fn new(max_clients: usize) -> Self {
        Self {
            addr_to_ip: HashMap::new(),
            ip_to_entry: HashMap::new(),
            max_clients: max_clients.clamp(1, 250),
            next_host_octet: 2, // 10.201.0.2..254
        }
    }

    fn evict_stale(&mut self, max_idle: Duration) {
        let now = Instant::now();
        let stale_ips: Vec<Ipv4Addr> = self
            .ip_to_entry
            .iter()
            .filter(|(_, e)| now.duration_since(e.last_seen) > max_idle)
            .map(|(ip, _)| *ip)
            .collect();
        for ip in stale_ips {
            if let Some(entry) = self.ip_to_entry.remove(&ip) {
                self.addr_to_ip.remove(&entry.remote_addr);
            }
        }
    }

    /// Returns `(virtual_ip, is_newly_assigned)`.
    /// New slots are only allocated when `allow_new` is true (e.g. ENet CONNECT or DF ping).
    fn get_or_assign(&mut self, remote: SocketAddr, allow_new: bool) -> Option<(Ipv4Addr, bool)> {
        if let Some(&ip) = self.addr_to_ip.get(&remote) {
            if let Some(entry) = self.ip_to_entry.get_mut(&ip) {
                entry.last_seen = Instant::now();
            }
            return Some((ip, false));
        }

        if !allow_new {
            return None;
        }

        self.evict_stale(Duration::from_secs(60));
        if self.ip_to_entry.len() >= self.max_clients {
            return None;
        }

        for _ in 0..253 {
            let octet = self.next_host_octet;
            self.next_host_octet = if self.next_host_octet >= 254 {
                2
            } else {
                self.next_host_octet + 1
            };
            let ip = Ipv4Addr::new(10, 201, 0, octet);
            if !self.ip_to_entry.contains_key(&ip) {
                self.addr_to_ip.insert(remote, ip);
                self.ip_to_entry.insert(
                    ip,
                    TunnelPeerEntry {
                        remote_addr: remote,
                        last_seen: Instant::now(),
                    },
                );
                return Some((ip, true));
            }
        }
        None
    }

    fn lookup_remote(&mut self, virtual_ip: Ipv4Addr) -> Option<SocketAddr> {
        let entry = self.ip_to_entry.get_mut(&virtual_ip)?;
        entry.last_seen = Instant::now();
        Some(entry.remote_addr)
    }
}

/// Runs a single authenticated/rate-limited bridge session over abstract InboundMsg/OutboundMsg channels.
pub async fn run_session(
    state: Arc<BridgeState>,
    transport_name: &'static str,
    peer_label: SocketAddr,
    mut rx: mpsc::Receiver<InboundMsg>,
    tx: mpsc::Sender<OutboundMsg>,
) {
    let mut mode = ActiveMode::None;
    let mut rate_limiter = RateLimiter::new(state.cfg.max_pps, state.cfg.max_bps);
    let idle_timeout = Duration::from_secs(state.cfg.idle_timeout_secs.max(15));
    let mut dropped_invalid_count: u64 = 0;
    let (fatal_tx, mut fatal_rx) = mpsc::channel::<String>(4);

    loop {
        let msg = tokio::select! {
            fatal = fatal_rx.recv() => {
                if let Some(reason) = fatal {
                    warn!(peer = %peer_label, transport = transport_name, error = %reason, "closing session after fatal UDP socket error");
                    let _ = tx
                        .send(OutboundMsg::Control(ServerControl::Error {
                            code: "tunnel_udp_error".to_string(),
                            message: reason,
                        }))
                        .await;
                }
                break;
            }
            res = tokio::time::timeout(idle_timeout, rx.recv()) => {
                match res {
                    Ok(Some(m)) => m,
                    Ok(None) => break,
                    Err(_) => {
                        debug!(peer = %peer_label, transport = transport_name, "session idle timeout");
                        let _ = tx.try_send(OutboundMsg::Control(ServerControl::Error {
                            code: "idle_timeout".to_string(),
                            message: "bridge session timed out due to inactivity".to_string(),
                        }));
                        break;
                    }
                }
            }
        };

        match msg {
            InboundMsg::ControlText(text) => {
                if text.len() > MAX_CONTROL_JSON_LEN {
                    let _ = tx
                        .send(OutboundMsg::Control(ServerControl::Error {
                            code: "control_too_large".to_string(),
                            message: "control message exceeds maximum allowed length".to_string(),
                        }))
                        .await;
                    continue;
                }

                let ctrl: ClientControl = match serde_json::from_str(&text) {
                    Ok(c) => c,
                    Err(e) => {
                        let _ = tx
                            .send(OutboundMsg::Control(ServerControl::Error {
                                code: "bad_control".to_string(),
                                message: format!("invalid control JSON: {}", e),
                            }))
                            .await;
                        continue;
                    }
                };

                match ctrl {
                    ClientControl::Ping { ts } => {
                        let _ = tx
                            .send(OutboundMsg::Control(ServerControl::Pong { ts }))
                            .await;
                    }
                    ClientControl::Close => {
                        break;
                    }
                    ClientControl::OpenProxy {
                        target_host,
                        target_port,
                        token,
                    } => {
                        if !state.cfg.verify_token(token.as_deref()) {
                            warn!(peer = %peer_label, "rejected open_proxy: invalid auth token");
                            let _ = tx
                                .send(OutboundMsg::Control(ServerControl::Error {
                                    code: "unauthorized".to_string(),
                                    message: "invalid or missing bridge auth token".to_string(),
                                }))
                                .await;
                            continue;
                        }

                        let resolved = match resolve_and_validate_target_with_local_targets(
                            &state.cfg,
                            &state.local_targets,
                            &target_host,
                            target_port,
                        )
                        .await
                        {
                            Ok(target) => target,
                            Err(reason) => {
                                warn!(peer = %peer_label, target = %target_host, target_port, %reason, "blocked proxy target");
                                let _ = tx
                                    .send(OutboundMsg::Control(ServerControl::Error {
                                        code: "target_blocked".to_string(),
                                        message: reason,
                                    }))
                                    .await;
                                continue;
                            }
                        };

                        let prev = std::mem::replace(&mut mode, ActiveMode::None);
                        prev.shutdown(&state);

                        let udp = match UdpSocket::bind("0.0.0.0:0").await {
                            Ok(s) => s,
                            Err(e) => {
                                let _ = tx
                                    .send(OutboundMsg::Control(ServerControl::Error {
                                        code: "socket_error".to_string(),
                                        message: format!("failed to open UDP socket: {}", e),
                                    }))
                                    .await;
                                continue;
                            }
                        };

                        if let Err(e) = udp.connect(resolved.connect_addr).await {
                            let _ = tx
                                .send(OutboundMsg::Control(ServerControl::Error {
                                    code: "connect_error".to_string(),
                                    message: format!("failed to connect UDP socket: {}", e),
                                }))
                                .await;
                            continue;
                        }

                        let virtual_ip = Ipv4Addr::new(10, 201, 0, 1);
                        let udp = Arc::new(udp);
                        let client_src_port = Arc::new(Mutex::new(0u16));

                        let udp_rx = Arc::clone(&udp);
                        let src_port_ref = Arc::clone(&client_src_port);
                        let tx_rx = tx.clone();
                        let remote_port = resolved.logical_port;
                        let disable_filter = state.cfg.disable_enet_filter;

                        let reader_task = tokio::spawn(async move {
                            let mut buf = vec![0u8; MAX_UDP_PAYLOAD + 64];
                            loop {
                                match udp_rx.recv(&mut buf).await {
                                    Ok(n) if n > 0 && n <= MAX_UDP_PAYLOAD => {
                                        let payload = &buf[..n];
                                        if !disable_filter
                                            && !is_valid_d2df_udp_packet(payload, remote_port)
                                        {
                                            continue;
                                        }
                                        let dst_port = *src_port_ref.lock().unwrap();
                                        if dst_port == 0 {
                                            continue;
                                        }
                                        let frame = UdpFrame {
                                            peer_ip: virtual_ip,
                                            src_port: remote_port,
                                            dst_port,
                                            payload: payload.to_vec(),
                                        };
                                        let _ = tx_rx
                                            .try_send(OutboundMsg::Datagram(frame.encode()));
                                    }
                                    Ok(_) => {}
                                    Err(e) => {
                                        debug!(error = %e, "client proxy UDP recv ended");
                                        break;
                                    }
                                }
                            }
                        });

                        info!(
                            peer = %peer_label,
                            transport = transport_name,
                            target = %resolved.display_target,
                            connect_addr = %resolved.connect_addr,
                            local_alias = resolved.is_local_alias,
                            virtual_ip = %virtual_ip,
                            "opened client proxy session"
                        );

                        mode = ActiveMode::ClientProxy {
                            udp,
                            virtual_ip,
                            logical_port: resolved.logical_port,
                            client_src_port,
                            reader_task,
                        };

                        let _ = tx
                            .send(OutboundMsg::Control(ServerControl::ProxyOpened {
                                virtual_ip: virtual_ip.to_string(),
                                target_port: resolved.logical_port,
                                resolved_target: resolved.display_target,
                                transport: transport_name.to_string(),
                            }))
                            .await;
                    }
                    ClientControl::OpenTunnel { game_port, token } => {
                        if !state.cfg.verify_token(token.as_deref()) {
                            warn!(peer = %peer_label, "rejected open_tunnel: invalid auth token");
                            let _ = tx
                                .send(OutboundMsg::Control(ServerControl::Error {
                                    code: "unauthorized".to_string(),
                                    message: "invalid or missing bridge auth token".to_string(),
                                }))
                                .await;
                            continue;
                        }

                        if game_port == 0 {
                            let _ = tx
                                .send(OutboundMsg::Control(ServerControl::Error {
                                    code: "invalid_port".to_string(),
                                    message: "game_port must be 1..65535".to_string(),
                                }))
                                .await;
                            continue;
                        }

                        let prev = std::mem::replace(&mut mode, ActiveMode::None);
                        prev.shutdown(&state);

                        let (udp, public_port) = match state.allocate_tunnel_socket().await {
                            Ok(pair) => pair,
                            Err(msg) => {
                                let _ = tx
                                    .send(OutboundMsg::Control(ServerControl::Error {
                                        code: "tunnel_exhausted".to_string(),
                                        message: msg,
                                    }))
                                    .await;
                                continue;
                            }
                        };

                        let tunnel_id =
                            format!("T{:06}", NEXT_TUNNEL_ID.fetch_add(1, Ordering::Relaxed));
                        let udp = Arc::new(udp);
                        let nat = Arc::new(Mutex::new(ReverseTunnelNat::new(
                            state.cfg.max_tunnel_clients,
                        )));

                        let udp_rx = Arc::clone(&udp);
                        let nat_rx = Arc::clone(&nat);
                        let tx_rx = tx.clone();
                        let fatal_tx_rx = fatal_tx.clone();
                        let disable_filter = state.cfg.disable_enet_filter;

                        let reader_task = tokio::spawn(async move {
                            let mut buf = vec![0u8; MAX_UDP_PAYLOAD + 64];
                            loop {
                                match udp_rx.recv_from(&mut buf).await {
                                    Ok((n, remote_addr)) if n > 0 && n <= MAX_UDP_PAYLOAD => {
                                        let payload = &buf[..n];
                                        if !disable_filter
                                            && !is_valid_d2df_reverse_tunnel_packet(payload, game_port)
                                        {
                                            continue;
                                        }
                                        let allow_new =
                                            disable_filter || is_enet_session_initiator(payload);
                                        let assigned = {
                                            let mut guard = nat_rx.lock().unwrap();
                                            guard.get_or_assign(remote_addr, allow_new)
                                        };
                                        let Some((virtual_ip, is_new)) = assigned else {
                                            continue;
                                        };
                                        if is_new {
                                            let _ = tx_rx.try_send(OutboundMsg::Control(
                                                ServerControl::TunnelPeer {
                                                    event: "connected".to_string(),
                                                    virtual_ip: virtual_ip.to_string(),
                                                    remote_port: remote_addr.port(),
                                                },
                                            ));
                                        }
                                        let frame = UdpFrame {
                                            peer_ip: virtual_ip,
                                            src_port: remote_addr.port(),
                                            dst_port: game_port,
                                            payload: payload.to_vec(),
                                        };
                                        let _ = tx_rx
                                            .try_send(OutboundMsg::Datagram(frame.encode()));
                                    }
                                    Ok(_) => {}
                                    Err(e) if is_transient_udp_error(&e) => {
                                        debug!(error = %e, "transient reverse tunnel UDP recv error, continuing");
                                        continue;
                                    }
                                    Err(e) => {
                                        warn!(error = %e, "fatal reverse tunnel UDP recv error");
                                        let _ = fatal_tx_rx
                                            .try_send(format!("reverse tunnel UDP socket failed: {}", e));
                                        break;
                                    }
                                }
                            }
                        });

                        info!(
                            peer = %peer_label,
                            transport = transport_name,
                            tunnel_id = %tunnel_id,
                            public_port,
                            game_port,
                            "opened reverse tunnel for hybrid browser host"
                        );

                        mode = ActiveMode::ReverseTunnel {
                            tunnel_id: tunnel_id.clone(),
                            udp,
                            public_port,
                            nat,
                            reader_task,
                        };

                        let public_host = state
                            .cfg
                            .public_host
                            .clone()
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());
                        let _ = tx
                            .send(OutboundMsg::Control(ServerControl::TunnelOpened {
                                tunnel_id,
                                public_host,
                                public_port,
                                game_port,
                                transport: transport_name.to_string(),
                            }))
                            .await;
                    }
                }
            }

            InboundMsg::Datagram(raw) => {
                let frame = match UdpFrame::decode(&raw) {
                    Ok(f) => f,
                    Err(_) => {
                        dropped_invalid_count += 1;
                        continue;
                    }
                };

                if !rate_limiter.allow(frame.payload.len()) {
                    continue;
                }

                match &mode {
                    ActiveMode::None => {}
                    ActiveMode::ClientProxy {
                        udp,
                        virtual_ip,
                        logical_port,
                        client_src_port,
                        ..
                    } => {
                        if frame.peer_ip != *virtual_ip {
                            continue;
                        }
                        if !state.cfg.disable_enet_filter
                            && !is_valid_d2df_udp_packet(&frame.payload, *logical_port)
                        {
                            dropped_invalid_count += 1;
                            continue;
                        }
                        {
                            let mut sp = client_src_port.lock().unwrap();
                            *sp = frame.src_port;
                        }
                        let _ = udp.send(&frame.payload).await;
                    }
                    ActiveMode::ReverseTunnel { udp, nat, .. } => {
                        let remote_opt = {
                            let mut guard = nat.lock().unwrap();
                            guard.lookup_remote(frame.peer_ip)
                        };
                        let Some(remote_addr) = remote_opt else {
                            continue;
                        };
                        if !state.cfg.disable_enet_filter
                            && !is_valid_d2df_reverse_tunnel_packet(&frame.payload, frame.dst_port)
                        {
                            dropped_invalid_count += 1;
                            continue;
                        }
                        let _ = udp.send_to(&frame.payload, remote_addr).await;
                    }
                }
            }
        }
    }

    if dropped_invalid_count > 0 {
        debug!(
            peer = %peer_label,
            dropped_invalid_count,
            "session closed with filtered invalid packets"
        );
    }
    mode.shutdown(&state);
}

fn is_transient_udp_error(err: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    matches!(
        err.kind(),
        ErrorKind::Interrupted
            | ErrorKind::WouldBlock
            | ErrorKind::ConnectionReset
            | ErrorKind::ConnectionRefused
            | ErrorKind::HostUnreachable
            | ErrorKind::NetworkUnreachable
            | ErrorKind::AddrNotAvailable
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr};

    #[test]
    fn test_reverse_tunnel_nat_requires_initiator_for_new_slot() {
        let mut nat = ReverseTunnelNat::new(4);
        let spoofed: SocketAddr = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 10)), 40001);
        assert_eq!(nat.get_or_assign(spoofed, false), None);

        let legit: SocketAddr = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 11)), 40002);
        let (vip, is_new) = nat.get_or_assign(legit, true).expect("initiator gets slot");
        assert!(is_new);
        assert_eq!(vip, Ipv4Addr::new(10, 201, 0, 2));

        // Subsequent non-initiator packets (e.g. ENet ACK) from existing peer reuse the slot
        assert_eq!(nat.get_or_assign(legit, false), Some((vip, false)));
        assert_eq!(nat.lookup_remote(vip), Some(legit));
    }
}
