//! End-to-end integration tests for `d2df-bridge` verifying:
//!  - B1: Token authentication & SSRF blocking (private IP denied by default)
//!  - B2: Client Proxy (`open_proxy`) ENet 1.3.x bidirectional relay + DNS/SSDP drop
//!  - B3: Reverse Tunnel (`open_tunnel`) spoofed-ACK NAT protection, multi-client multiplexing,
//!        `public_host` advertisement, and `"DF..."` server-browser ping query/reply forwarding
//!  - B4: Explicit `--local-target` loopback alias for co-located hybrid game servers (ENet + DF ping)
//!        while preserving SSRF blocking on direct loopback/unmapped targets and fail-closed startup

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::net::{Ipv4Addr, TcpListener};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tokio::net::UdpSocket;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;

const PROTOCOL_VERSION: u8 = 1;
const MSG_TYPE_UDP_DATAGRAM: u8 = 0x01;
const FRAME_HEADER_LEN: usize = 10;

struct BridgeProcess {
    child: Child,
    ws_url: String,
}

impl Drop for BridgeProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn free_tcp_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral tcp");
    listener.local_addr().unwrap().port()
}

fn free_udp_port_range() -> (u16, u16) {
    // Probe the entire 16-port contiguous UDP range to avoid port collisions.
    for _ in 0..30 {
        let probe = std::net::UdpSocket::bind("127.0.0.1:0").expect("bind ephemeral udp");
        let start = probe.local_addr().unwrap().port();
        drop(probe);
        if start > 60000 {
            continue;
        }
        let mut held = Vec::with_capacity(16);
        let mut all_free = true;
        for port in start..=start + 15 {
            match std::net::UdpSocket::bind(("127.0.0.1", port)) {
                Ok(s) => held.push(s),
                Err(_) => {
                    all_free = false;
                    break;
                }
            }
        }
        drop(held);
        if all_free {
            return (start, start + 15);
        }
    }
    panic!("could not find a free contiguous 16-port UDP range");
}

async fn spawn_bridge(extra_args: &[&str]) -> BridgeProcess {
    let ws_port = free_tcp_port();
    let (t_start, t_end) = free_udp_port_range();
    let ws_listen = format!("127.0.0.1:{}", ws_port);
    let bin = env!("CARGO_BIN_EXE_d2df-bridge");

    let mut cmd = Command::new(bin);
    cmd.args([
        "--ws-listen",
        &ws_listen,
        "--tunnel-bind-ip",
        "127.0.0.1",
        "--tunnel-port-start",
        &t_start.to_string(),
        "--tunnel-port-end",
        &t_end.to_string(),
    ]);
    cmd.args(extra_args);
    // Inherit stderr to aid diagnostics on startup or assertion failures.
    cmd.stdout(Stdio::null()).stderr(Stdio::inherit());

    let child = cmd.spawn().expect("spawn d2df-bridge");
    let ws_url = format!("ws://127.0.0.1:{}", ws_port);

    // Wait for TCP listener readiness
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if tokio::net::TcpStream::connect(&ws_listen).await.is_ok() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "d2df-bridge did not start listening on {}",
            ws_listen
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    BridgeProcess { child, ws_url }
}

fn encode_udp_frame(ip: Ipv4Addr, src_port: u16, dst_port: u16, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(FRAME_HEADER_LEN + payload.len());
    out.push(PROTOCOL_VERSION);
    out.push(MSG_TYPE_UDP_DATAGRAM);
    out.extend_from_slice(&ip.octets());
    out.extend_from_slice(&src_port.to_be_bytes());
    out.extend_from_slice(&dst_port.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

fn decode_udp_frame(data: &[u8]) -> (Ipv4Addr, u16, u16, Vec<u8>) {
    assert!(data.len() > FRAME_HEADER_LEN);
    assert_eq!(data[0], PROTOCOL_VERSION);
    assert_eq!(data[1], MSG_TYPE_UDP_DATAGRAM);
    let ip = Ipv4Addr::new(data[2], data[3], data[4], data[5]);
    let src_port = u16::from_be_bytes([data[6], data[7]]);
    let dst_port = u16::from_be_bytes([data[8], data[9]]);
    (ip, src_port, dst_port, data[FRAME_HEADER_LEN..].to_vec())
}

/// Builds a valid ENet 1.3.18 CONNECT packet (peer_id=0x0FFF, sent_time=1, cmd=CONNECT=2, 52 bytes).
fn make_enet_connect(tag: u8) -> Vec<u8> {
    let mut pkt = vec![0u8; 52];
    pkt[0] = 0x8F; // sent_time flag (0x80) | peer_id high (0x0F)
    pkt[1] = 0xFF; // peer_id low (0xFF) -> 0x0FFF
    pkt[2] = 0x00;
    pkt[3] = 0x01; // sent_time
    pkt[4] = 0x82; // ENET_CMD_FLAG_ACKNOWLEDGE | ENET_CMD_CONNECT(2)
    pkt[5] = 0xFF; // channel 0xFF
    pkt[51] = tag;
    pkt
}

/// Builds a valid ENet 1.3.18 VERIFY_CONNECT packet (peer_id=0, sent_time=1, cmd=3, 48 bytes).
fn make_enet_verify_connect(tag: u8) -> Vec<u8> {
    let mut pkt = vec![0u8; 48];
    pkt[0] = 0x80;
    pkt[1] = 0x00;
    pkt[2] = 0x00;
    pkt[3] = 0x02;
    pkt[4] = 0x83; // ENET_CMD_FLAG_ACKNOWLEDGE | ENET_CMD_VERIFY_CONNECT(3)
    pkt[5] = 0xFF;
    pkt[47] = tag;
    pkt
}

/// Builds a valid ENet 1.3.18 SEND_RELIABLE packet (peer_id=0, cmd=6, payload included).
fn make_enet_reliable(payload: &[u8]) -> Vec<u8> {
    let mut pkt = Vec::with_capacity(10 + payload.len());
    pkt.extend_from_slice(&[0x80, 0x00, 0x00, 0x03]); // peer 0 + sent time
    pkt.push(0x86); // ACK | SEND_RELIABLE(6)
    pkt.push(0x01); // channel 1
    pkt.extend_from_slice(&1u16.to_be_bytes()); // seq
    pkt.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    pkt.extend_from_slice(payload);
    pkt
}

/// Builds a valid 12-byte ENet ACKNOWLEDGE packet (non-initiator: MUST NOT allocate tunnel NAT slot!).
fn make_enet_ack() -> Vec<u8> {
    vec![0x80, 0x00, 0x00, 0x05, 0x01, 0xFF, 0x00, 0x01, 0x00, 0x01, 0x00, 0x01]
}

#[tokio::test]
async fn b1_auth_and_ssrf_enforcement() {
    // Bridge WITHOUT --allow-private and WITH --auth-token
    let bridge = spawn_bridge(&["--auth-token", "super-secret-token"]).await;

    // 1. Missing/wrong token must be rejected
    let (mut ws, _) = tokio_tungstenite::connect_async(&bridge.ws_url)
        .await
        .expect("ws connect");
    ws.send(Message::Text(
        json!({
            "type": "open_proxy",
            "target_host": "127.0.0.1",
            "target_port": 25666,
            "token": "wrong-token"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let resp = timeout(Duration::from_secs(3), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let v: Value = serde_json::from_str(resp.to_text().unwrap()).unwrap();
    assert_eq!(v["type"], "error");
    assert_eq!(v["code"], "unauthorized");

    // 2. Valid token targeting loopback 127.0.0.1 without --allow-private must be SSRF-blocked
    let (mut ws2, _) = tokio_tungstenite::connect_async(&bridge.ws_url)
        .await
        .expect("ws connect 2");
    ws2.send(Message::Text(
        json!({
            "type": "open_proxy",
            "target_host": "127.0.0.1",
            "target_port": 25666,
            "token": "super-secret-token"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let resp2 = timeout(Duration::from_secs(3), ws2.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let v2: Value = serde_json::from_str(resp2.to_text().unwrap()).unwrap();
    assert_eq!(v2["type"], "error");
    assert_eq!(v2["code"], "target_blocked");
}

#[tokio::test]
async fn b2_client_proxy_enet_relay_and_packet_filter() {
    let bridge = spawn_bridge(&["--allow-private", "--auth-token", "proxy-tok"]).await;
    let fake_server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let server_port = fake_server.local_addr().unwrap().port();

    let (mut ws, _) = tokio_tungstenite::connect_async(&bridge.ws_url)
        .await
        .expect("ws connect");
    ws.send(Message::Text(
        json!({
            "type": "open_proxy",
            "target_host": "127.0.0.1",
            "target_port": server_port,
            "token": "proxy-tok"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let opened_msg = timeout(Duration::from_secs(3), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let opened: Value = serde_json::from_str(opened_msg.to_text().unwrap()).unwrap();
    assert_eq!(opened["type"], "proxy_opened");
    let vip: Ipv4Addr = opened["virtual_ip"].as_str().unwrap().parse().unwrap();
    assert_eq!(vip, Ipv4Addr::new(10, 201, 0, 1));

    // 1. Non-ENet DNS/SSDP packet MUST be silently dropped by enet_filter
    let ssdp = b"M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\n";
    ws.send(Message::Binary(
        encode_udp_frame(vip, 49152, server_port, ssdp).into(),
    ))
    .await
    .unwrap();

    let mut buf = [0u8; 2048];
    assert!(
        timeout(Duration::from_millis(150), fake_server.recv_from(&mut buf))
            .await
            .is_err(),
        "SSDP non-ENet packet must NOT be forwarded to UDP target"
    );

    // 2. Valid ENet CONNECT packet MUST be forwarded to UDP server, and server's VERIFY_CONNECT returned
    let connect_pkt = make_enet_connect(0x5A);
    ws.send(Message::Binary(
        encode_udp_frame(vip, 49152, server_port, &connect_pkt).into(),
    ))
    .await
    .unwrap();

    let (n, bridge_udp_src) = timeout(Duration::from_secs(2), fake_server.recv_from(&mut buf))
        .await
        .expect("server recv CONNECT")
        .unwrap();
    assert_eq!(&buf[..n], connect_pkt.as_slice());

    let verify_pkt = make_enet_verify_connect(0xA5);
    fake_server.send_to(&verify_pkt, bridge_udp_src).await.unwrap();

    let ws_rx = timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let (rx_ip, rx_src_port, rx_dst_port, rx_payload) = decode_udp_frame(&ws_rx.into_data());
    assert_eq!(rx_ip, vip);
    assert_eq!(rx_src_port, server_port);
    assert_eq!(rx_dst_port, 49152);
    assert_eq!(rx_payload, verify_pkt);
}

#[tokio::test]
async fn b3_reverse_tunnel_spoof_defense_multiclient_and_ping() {
    let bridge = spawn_bridge(&[
        "--allow-private",
        "--public-host",
        "play.test.local",
        "--max-tunnel-clients",
        "4",
    ])
    .await;

    let (mut ws, _) = tokio_tungstenite::connect_async(&bridge.ws_url)
        .await
        .expect("ws connect");
    ws.send(Message::Text(
        json!({ "type": "open_tunnel", "game_port": 25666 })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();

    let opened_msg = timeout(Duration::from_secs(3), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let opened: Value = serde_json::from_str(opened_msg.to_text().unwrap()).unwrap();
    assert_eq!(opened["type"], "tunnel_opened");
    assert_eq!(opened["public_host"], "play.test.local");
    let pub_port = opened["public_port"].as_u64().unwrap() as u16;
    assert!(pub_port > 0);
    let tunnel_addr = format!("127.0.0.1:{}", pub_port);

    // 1. Spoofed ENet ACK flood from 20 distinct ephemeral UDP ports MUST NOT allocate NAT slots!
    let ack = make_enet_ack();
    for _ in 0..20 {
        let spoofer = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        spoofer.send_to(&ack, &tunnel_addr).await.unwrap();
    }
    assert!(
        timeout(Duration::from_millis(200), ws.next()).await.is_err(),
        "Spoofed non-CONNECT ACKs must NOT emit tunnel_peer or forward frames"
    );

    // 2. Two real Native UDP clients send ENet CONNECT -> allocated 10.201.0.2 and 10.201.0.3
    let c1 = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let c2 = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let c1_port = c1.local_addr().unwrap().port();
    let c2_port = c2.local_addr().unwrap().port();

    c1.send_to(&make_enet_connect(0x11), &tunnel_addr).await.unwrap();
    let peer1_ctrl: Value = serde_json::from_str(
        timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(peer1_ctrl["type"], "tunnel_peer");
    let ip1: Ipv4Addr = peer1_ctrl["virtual_ip"].as_str().unwrap().parse().unwrap();
    assert_eq!(ip1, Ipv4Addr::new(10, 201, 0, 2));

    let pkt1_bin = timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let (f1_ip, f1_src, f1_dst, f1_data) = decode_udp_frame(&pkt1_bin.into_data());
    assert_eq!(f1_ip, ip1);
    assert_eq!(f1_src, c1_port);
    assert_eq!(f1_dst, 25666);
    assert_eq!(f1_data[51], 0x11);

    c2.send_to(&make_enet_connect(0x22), &tunnel_addr).await.unwrap();
    let peer2_ctrl: Value = serde_json::from_str(
        timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(peer2_ctrl["type"], "tunnel_peer");
    let ip2: Ipv4Addr = peer2_ctrl["virtual_ip"].as_str().unwrap().parse().unwrap();
    assert_eq!(ip2, Ipv4Addr::new(10, 201, 0, 3));
    let _pkt2_bin = timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();

    // 3. Browser host replies distinctly to client 1 and client 2 (verifies NAT demux!)
    let rel1 = make_enet_reliable(b"MSG_FOR_CLIENT_1");
    let rel2 = make_enet_reliable(b"MSG_FOR_CLIENT_2");
    ws.send(Message::Binary(
        encode_udp_frame(ip1, 25666, c1_port, &rel1).into(),
    ))
    .await
    .unwrap();
    ws.send(Message::Binary(
        encode_udp_frame(ip2, 25666, c2_port, &rel2).into(),
    ))
    .await
    .unwrap();

    let mut b1 = [0u8; 512];
    let mut b2 = [0u8; 512];
    let (n1, _) = timeout(Duration::from_secs(2), c1.recv_from(&mut b1))
        .await
        .unwrap()
        .unwrap();
    let (n2, _) = timeout(Duration::from_secs(2), c2.recv_from(&mut b2))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&b1[..n1], rel1.as_slice());
    assert_eq!(&b2[..n2], rel2.as_slice());

    // 4. Doom 2D Forever server-browser ping query ("DF...") & outbound reply to ephemeral port
    let pinger = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let pinger_port = pinger.local_addr().unwrap().port();
    let ping_req = b"DF\x00\x01PING";
    pinger.send_to(ping_req, &tunnel_addr).await.unwrap();

    let ping_peer: Value = serde_json::from_str(
        timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    let ping_ip: Ipv4Addr = ping_peer["virtual_ip"].as_str().unwrap().parse().unwrap();
    let ping_rx = timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let (p_ip, p_src, _, p_data) = decode_udp_frame(&ping_rx.into_data());
    assert_eq!(p_ip, ping_ip);
    assert_eq!(p_src, pinger_port);
    assert_eq!(p_data, ping_req);

    let ping_reply = b"DF\x00\x02SERVER_INFO_WASM";
    ws.send(Message::Binary(
        encode_udp_frame(ping_ip, 25666, pinger_port, ping_reply).into(),
    ))
    .await
    .unwrap();

    let (nr, _) = timeout(Duration::from_secs(2), pinger.recv_from(&mut b1))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&b1[..nr], ping_reply.as_slice());
}

#[tokio::test]
async fn b4_local_target_loopback_alias_preserves_ssrf() {
    let fake_game_server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let game_port = fake_game_server.local_addr().unwrap().port();
    let fake_ping_server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let ping_port = fake_ping_server.local_addr().unwrap().port();

    let local_targets_arg = format!(
        "198.51.100.42:25666=127.0.0.1:{},198.51.100.42:57133=127.0.0.1:{}",
        game_port, ping_port
    );
    // Bridge WITHOUT --allow-private: only the two explicit aliases may reach 127.0.0.1
    let bridge = spawn_bridge(&["--local-target", &local_targets_arg]).await;

    let (mut ws, _) = tokio_tungstenite::connect_async(&bridge.ws_url)
        .await
        .expect("ws connect");

    // 1. Direct loopback target MUST still be SSRF-blocked
    ws.send(Message::Text(
        json!({
            "type": "open_proxy",
            "target_host": "127.0.0.1",
            "target_port": game_port
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let blocked_lo: Value = serde_json::from_str(
        timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(blocked_lo["type"], "error");
    assert_eq!(blocked_lo["code"], "target_blocked");

    // 2. Unmapped port on the same public IP MUST still be blocked
    ws.send(Message::Text(
        json!({
            "type": "open_proxy",
            "target_host": "198.51.100.42",
            "target_port": 25667
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let blocked_port: Value = serde_json::from_str(
        timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(blocked_port["type"], "error");
    assert_eq!(blocked_port["code"], "target_blocked");

    // 3. Aliased ENet game port opens without leaking 127.0.0.1, enforces ENet filter, and relays bidirectionally
    ws.send(Message::Text(
        json!({
            "type": "open_proxy",
            "target_host": "198.51.100.42",
            "target_port": 25666
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let opened_game: Value = serde_json::from_str(
        timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(opened_game["type"], "proxy_opened");
    assert_eq!(opened_game["target_port"], 25666);
    assert_eq!(opened_game["resolved_target"], "198.51.100.42:25666");
    let vip: Ipv4Addr = opened_game["virtual_ip"].as_str().unwrap().parse().unwrap();

    // SSDP must still be dropped
    let ssdp = b"M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\n";
    ws.send(Message::Binary(
        encode_udp_frame(vip, 49152, 25666, ssdp).into(),
    ))
    .await
    .unwrap();
    let mut buf = [0u8; 2048];
    assert!(
        timeout(Duration::from_millis(150), fake_game_server.recv_from(&mut buf))
            .await
            .is_err(),
        "SSDP packet must be dropped on aliased game port"
    );

    // ENet CONNECT -> VERIFY_CONNECT round-trip preserves logical port 25666
    let connect_pkt = make_enet_connect(0x77);
    ws.send(Message::Binary(
        encode_udp_frame(vip, 49152, 25666, &connect_pkt).into(),
    ))
    .await
    .unwrap();
    let (n, bridge_udp_src) =
        timeout(Duration::from_secs(2), fake_game_server.recv_from(&mut buf))
            .await
            .expect("aliased game server recv CONNECT")
            .unwrap();
    assert_eq!(&buf[..n], connect_pkt.as_slice());

    let verify_pkt = make_enet_verify_connect(0x88);
    fake_game_server
        .send_to(&verify_pkt, bridge_udp_src)
        .await
        .unwrap();
    let ws_rx = timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let (rx_ip, rx_src_port, rx_dst_port, rx_payload) = decode_udp_frame(&ws_rx.into_data());
    assert_eq!(rx_ip, vip);
    assert_eq!(rx_src_port, 25666);
    assert_eq!(rx_dst_port, 49152);
    assert_eq!(rx_payload, verify_pkt);

    // 4. Aliased DF server-browser ping port (57133) relays "DF..." ping/pong with logical port 57133
    ws.send(Message::Text(
        json!({
            "type": "open_proxy",
            "target_host": "198.51.100.42",
            "target_port": 57133
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let opened_ping: Value = serde_json::from_str(
        timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(opened_ping["type"], "proxy_opened");
    assert_eq!(opened_ping["target_port"], 57133);
    assert_eq!(opened_ping["resolved_target"], "198.51.100.42:57133");

    let ping_req = b"DF\x00\x01PING_HYBRID";
    ws.send(Message::Binary(
        encode_udp_frame(vip, 49153, 57133, ping_req).into(),
    ))
    .await
    .unwrap();
    let (pn, ping_src) = timeout(Duration::from_secs(2), fake_ping_server.recv_from(&mut buf))
        .await
        .expect("aliased ping server recv DF ping")
        .unwrap();
    assert_eq!(&buf[..pn], ping_req.as_slice());

    let ping_reply = b"DF\x00\x02HYBRID_SERVER_OK";
    fake_ping_server.send_to(ping_reply, ping_src).await.unwrap();
    let ws_ping_rx = timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let (p_ip, p_src_port, p_dst_port, p_payload) = decode_udp_frame(&ws_ping_rx.into_data());
    assert_eq!(p_ip, vip);
    assert_eq!(p_src_port, 57133);
    assert_eq!(p_dst_port, 49153);
    assert_eq!(p_payload, ping_reply);
}

#[test]
fn b5_invalid_local_target_fails_closed() {
    let bin = env!("CARGO_BIN_EXE_d2df-bridge");
    let status = Command::new(bin)
        .args([
            "--ws-listen",
            "127.0.0.1:0",
            "--local-target",
            "198.51.100.42:25666=169.254.169.254:25666",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("run d2df-bridge with invalid local-target");
    assert!(
        !status.success(),
        "d2df-bridge must exit non-zero when --local-target points to a non-loopback address"
    );
}

