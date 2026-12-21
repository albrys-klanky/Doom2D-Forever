use clap::Parser;
use std::net::SocketAddr;

/// Hybrid WebSocket / WebTransport <-> UDP ENet 1.3.x bridge for Doom 2D Forever.
#[derive(Debug, Clone, Parser)]
#[command(name = "d2df-bridge", version, about)]
pub struct BridgeConfig {
    /// WebSocket listen address (ws://; terminate TLS via reverse proxy for wss://)
    #[arg(long, env = "D2DF_BRIDGE_WS_LISTEN", default_value = "0.0.0.0:8788")]
    pub ws_listen: SocketAddr,

    /// Optional HTTP/3 WebTransport (UDP/QUIC) listen address, e.g. 0.0.0.0:8789
    #[arg(long, env = "D2DF_BRIDGE_WT_LISTEN")]
    pub wt_listen: Option<SocketAddr>,

    /// PEM certificate path for WebTransport (if omitted, generates a self-signed dev certificate and prints its SHA-256 hash)
    #[arg(long, env = "D2DF_BRIDGE_WT_CERT")]
    pub wt_cert: Option<String>,

    /// PEM private key path for WebTransport
    #[arg(long, env = "D2DF_BRIDGE_WT_KEY")]
    pub wt_key: Option<String>,

    /// Optional shared access token required in open_proxy / open_tunnel requests
    #[arg(long, env = "D2DF_BRIDGE_TOKEN")]
    pub auth_token: Option<String>,

    /// Allow proxying to loopback / RFC1918 private addresses (ONLY for local LAN / development!)
    #[arg(long, env = "D2DF_BRIDGE_ALLOW_PRIVATE", default_value_t = false)]
    pub allow_private: bool,

    /// Explicit allowlist of remote game servers ("host:port"), repeatable. If empty, any non-private host within allowed ports is permitted.
    #[arg(long = "allow-server", env = "D2DF_BRIDGE_ALLOW_SERVERS", value_delimiter = ',')]
    pub allow_servers: Vec<String>,

    /// Explicit loopback aliases for co-located hybrid game servers ("public_host:port=127.0.0.1:local_port" or "public_host:port"), repeatable/comma-separated.
    /// Routes only exact matching public host:port pairs to 127.0.0.0/8 without enabling --allow-private or traversing WARP.
    #[arg(long = "local-target", env = "D2DF_BRIDGE_LOCAL_TARGETS", value_delimiter = ',')]
    pub local_targets: Vec<String>,

    /// Minimum allowed destination UDP port for Client Proxy mode
    #[arg(long, default_value_t = 1024)]
    pub min_target_port: u16,

    /// Maximum allowed destination UDP port for Client Proxy mode
    #[arg(long, default_value_t = 65535)]
    pub max_target_port: u16,

    /// Start of UDP port pool allocated for Reverse Tunnel (Hybrid Browser Host) mode
    #[arg(long, env = "D2DF_BRIDGE_TUNNEL_PORT_START", default_value_t = 25700)]
    pub tunnel_port_start: u16,

    /// End of UDP port pool allocated for Reverse Tunnel mode (inclusive)
    #[arg(long, env = "D2DF_BRIDGE_TUNNEL_PORT_END", default_value_t = 25799)]
    pub tunnel_port_end: u16,

    /// Bind IP for Reverse Tunnel public UDP sockets
    #[arg(long, env = "D2DF_BRIDGE_TUNNEL_BIND_IP", default_value = "0.0.0.0")]
    pub tunnel_bind_ip: String,

    /// Optional public hostname or IP advertised for Reverse Tunnel connections
    #[arg(long, env = "D2DF_BRIDGE_PUBLIC_HOST")]
    pub public_host: Option<String>,

    /// Maximum concurrent bridge sessions
    #[arg(long, env = "D2DF_BRIDGE_MAX_SESSIONS", default_value_t = 128)]
    pub max_sessions: usize,

    /// Maximum concurrent native UDP clients per reverse tunnel (max 250)
    #[arg(long, default_value_t = 32)]
    pub max_tunnel_clients: usize,

    /// Per-session outbound UDP rate limit (packets/sec)
    #[arg(long, default_value_t = 300)]
    pub max_pps: u32,

    /// Per-session outbound UDP bandwidth limit (bytes/sec)
    #[arg(long, default_value_t = 524_288)]
    pub max_bps: u32,

    /// Session idle timeout in seconds
    #[arg(long, default_value_t = 180)]
    pub idle_timeout_secs: u64,

    /// Disable strict ENet 1.3.x packet validation (NOT recommended on public bridges)
    #[arg(long, default_value_t = false)]
    pub disable_enet_filter: bool,
}

impl BridgeConfig {
    /// Constant-time token verification to prevent timing side-channels.
    pub fn verify_token(&self, provided: Option<&str>) -> bool {
        let Some(expected) = self.auth_token.as_deref() else {
            return true;
        };
        if expected.is_empty() {
            return true;
        }
        let Some(given) = provided else {
            return false;
        };
        constant_time_eq(expected.as_bytes(), given.as_bytes())
    }
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_constant_time_eq() {
        assert!(constant_time_eq(b"secret-123", b"secret-123"));
        assert!(!constant_time_eq(b"secret-123", b"secret-124"));
        assert!(!constant_time_eq(b"short", b"longer"));
    }
}
