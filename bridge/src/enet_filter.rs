use std::time::Instant;

/// Doom 2D Forever server-browser ping port (`NET_PING_PORT = $DF2D`).
pub const D2DF_PING_PORT: u16 = 0xDF2D; // 57133

const ENET_HEADER_FLAG_COMPRESSED: u16 = 1 << 14;
const ENET_HEADER_FLAG_SENT_TIME: u16 = 1 << 15;
const ENET_PEER_ID_MASK: u16 = 0x0FFF;
const ENET_MAX_PEER_ID: u16 = 0x0FFF;

const ENET_CMD_MASK: u8 = 0x0F;
const ENET_CMD_ACKNOWLEDGE: u8 = 1;
const ENET_CMD_CONNECT: u8 = 2;
const ENET_CMD_VERIFY_CONNECT: u8 = 3;
const ENET_CMD_DISCONNECT: u8 = 4;
const ENET_CMD_PING: u8 = 5;
const ENET_CMD_SEND_RELIABLE: u8 = 6;
const ENET_CMD_SEND_UNRELIABLE: u8 = 7;
const ENET_CMD_SEND_FRAGMENT: u8 = 8;
const ENET_CMD_SEND_UNSEQUENCED: u8 = 9;
const ENET_CMD_BANDWIDTH_LIMIT: u8 = 10;
const ENET_CMD_THROTTLE_CONFIGURE: u8 = 11;
const ENET_CMD_SEND_UNRELIABLE_FRAGMENT: u8 = 12;

/// Minimum wire size (in bytes) of each ENet 1.3.x command header (`protocol.c`).
fn enet_command_min_size(cmd_id: u8) -> Option<usize> {
    match cmd_id {
        ENET_CMD_ACKNOWLEDGE => Some(8),
        ENET_CMD_CONNECT => Some(48),
        ENET_CMD_VERIFY_CONNECT => Some(44),
        ENET_CMD_DISCONNECT => Some(8),
        ENET_CMD_PING => Some(4),
        ENET_CMD_SEND_RELIABLE => Some(6),
        ENET_CMD_SEND_UNRELIABLE => Some(8),
        ENET_CMD_SEND_FRAGMENT => Some(24),
        ENET_CMD_SEND_UNSEQUENCED => Some(8),
        ENET_CMD_BANDWIDTH_LIMIT => Some(12),
        ENET_CMD_THROTTLE_CONFIGURE => Some(16),
        ENET_CMD_SEND_UNRELIABLE_FRAGMENT => Some(24),
        _ => None,
    }
}

/// Returns true if `payload` is a Doom 2D Forever server-browser ping query/reply (`"DF..."`).
pub fn is_d2df_ping_packet(payload: &[u8]) -> bool {
    payload.len() >= 4 && payload.len() <= 4096 && payload[0] == b'D' && payload[1] == b'F'
}

/// Validates an outbound reverse-tunnel packet sent from a browser host back to an already-tracked
/// remote native peer. Allows both ENet 1.3.x packets and `"DF..."` ping replies sent to the
/// remote peer's ephemeral UDP port.
pub fn is_valid_d2df_reverse_tunnel_packet(payload: &[u8], dst_port: u16) -> bool {
    is_d2df_ping_packet(payload) || is_valid_d2df_udp_packet(payload, dst_port)
}

/// Returns true only for packets allowed to allocate a *new* NAT slot on a reverse tunnel:
/// - a valid ENet 1.3.x `CONNECT` handshake (`peer_id == 0x0FFF`, `cmd == CONNECT`, >= 50/52 bytes), OR
/// - a Doom 2D Forever `"DF..."` server-browser ping query.
///
/// This prevents spoofed 10-byte ENet ACKs from random IPs/ports from exhausting `max_tunnel_clients`.
pub fn is_enet_session_initiator(payload: &[u8]) -> bool {
    if is_d2df_ping_packet(payload) {
        return true;
    }
    if !is_valid_d2df_udp_packet(payload, 0) {
        return false;
    }
    let raw_peer_field = u16::from_be_bytes([payload[0], payload[1]]);
    let has_sent_time = (raw_peer_field & ENET_HEADER_FLAG_SENT_TIME) != 0;
    let header_len = if has_sent_time { 4 } else { 2 };
    let cmd_id = payload[header_len] & ENET_CMD_MASK;
    cmd_id == ENET_CMD_CONNECT
}

/// Validates that a UDP datagram matches either:
/// 1. Standard ENet 1.3.x protocol header + first command framing, OR
/// 2. Doom 2D Forever server-browser ping packet (`'D','F'` header on `NET_PING_PORT`).
///
/// This prevents the bridge from being abused as a generic UDP amplifier (DNS/NTP/SSDP/Memcached).
pub fn is_valid_d2df_udp_packet(payload: &[u8], dst_port: u16) -> bool {
    if payload.len() < 4 || payload.len() > 4096 {
        return false;
    }

    // Doom 2D Forever LAN/ping query ("DF...")
    if dst_port == D2DF_PING_PORT && is_d2df_ping_packet(payload) {
        return true;
    }

    let raw_peer_field = u16::from_be_bytes([payload[0], payload[1]]);
    let peer_id = raw_peer_field & ENET_PEER_ID_MASK;
    let has_sent_time = (raw_peer_field & ENET_HEADER_FLAG_SENT_TIME) != 0;
    let is_compressed = (raw_peer_field & ENET_HEADER_FLAG_COMPRESSED) != 0;

    // Doom 2D Forever never enables ENet range-coder compression; rejecting the compressed bit
    // prevents ASCII payloads ('A'..'Z' = 0x41..0x5A, which have bit 6 set) from bypassing inspection.
    if is_compressed {
        return false;
    }

    let header_len = if has_sent_time { 4 } else { 2 };
    if payload.len() <= header_len + 1 {
        return false;
    }

    let cmd_byte = payload[header_len];
    // ENet 1.3.x only defines command flags 0x80 (ACKNOWLEDGE) and 0x40 (UNSEQUENCED); bits 0x30 are always 0.
    if (cmd_byte & 0x30) != 0 {
        return false;
    }

    let cmd_id = cmd_byte & ENET_CMD_MASK;
    let Some(min_cmd_size) = enet_command_min_size(cmd_id) else {
        return false;
    };

    if payload.len() < header_len + min_cmd_size {
        return false;
    }

    // Channel ID in ENet 1.3.x is either 0xFF (control) or a valid game channel (0..=31).
    let channel_id = payload[header_len + 1];
    if channel_id != 0xFF && channel_id > 31 {
        return false;
    }

    // Initial CONNECT packet always targets peerID 0x0FFF (ENET_PROTOCOL_MAXIMUM_PEER_ID)
    if cmd_id == ENET_CMD_CONNECT && peer_id != ENET_MAX_PEER_ID {
        return false;
    }

    // Non-CONNECT packets cannot use peerID 0x0FFF unless they are DISCONNECT/ACKNOWLEDGE
    if peer_id == ENET_MAX_PEER_ID
        && !matches!(
            cmd_id,
            ENET_CMD_CONNECT | ENET_CMD_DISCONNECT | ENET_CMD_ACKNOWLEDGE
        )
    {
        return false;
    }

    true
}

/// Token-bucket rate limiter enforcing both packets/sec and bytes/sec per session.
#[derive(Debug)]
pub struct RateLimiter {
    max_pps: f64,
    max_bps: f64,
    pkt_tokens: f64,
    byte_tokens: f64,
    last_refill: Instant,
}

impl RateLimiter {
    pub fn new(max_pps: u32, max_bps: u32) -> Self {
        let pps = (max_pps.max(10)) as f64;
        let bps = (max_bps.max(4096)) as f64;
        Self {
            max_pps: pps,
            max_bps: bps,
            pkt_tokens: pps,
            byte_tokens: bps,
            last_refill: Instant::now(),
        }
    }

    pub fn allow(&mut self, bytes: usize) -> bool {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_refill).as_secs_f64();
        if elapsed > 0.0 {
            self.pkt_tokens = (self.pkt_tokens + elapsed * self.max_pps).min(self.max_pps * 2.0);
            self.byte_tokens = (self.byte_tokens + elapsed * self.max_bps).min(self.max_bps * 2.0);
            self.last_refill = now;
        }

        let cost_bytes = bytes as f64;
        if self.pkt_tokens >= 1.0 && self.byte_tokens >= cost_bytes {
            self.pkt_tokens -= 1.0;
            self.byte_tokens -= cost_bytes;
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_enet_connect_packet_valid() {
        let mut pkt = vec![0u8; 4 + 48];
        pkt[0] = 0x8F;
        pkt[1] = 0xFF;
        pkt[2] = 0x00;
        pkt[3] = 0x2A;
        pkt[4] = 0x80 | ENET_CMD_CONNECT;
        pkt[5] = 0xFF;
        assert!(is_valid_d2df_udp_packet(&pkt, 25666));
    }

    #[test]
    fn test_enet_ack_and_reliable_valid() {
        let ack = [0x00, 0x00, ENET_CMD_ACKNOWLEDGE, 0x00, 0, 1, 0, 2, 0, 3];
        assert!(is_valid_d2df_udp_packet(&ack, 25666));

        let reliable = [0x80, 0x01, 0x12, 0x34, 0x80 | ENET_CMD_SEND_RELIABLE, 0x01, 0, 1, 0, 4, 1, 2, 3, 4];
        assert!(is_valid_d2df_udp_packet(&reliable, 25666));
    }

    #[test]
    fn test_rejects_dns_ntp_ssdp_and_garbage() {
        let dns_query = [
            0xAB, 0xCD, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        ];
        assert!(!is_valid_d2df_udp_packet(&dns_query, 53));

        let ssdp = b"M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\n";
        assert!(!is_valid_d2df_udp_packet(ssdp, 1900));

        let short_connect = [0x8F, 0xFF, 0x00, 0x01, ENET_CMD_CONNECT, 0xFF, 0x00, 0x00];
        assert!(!is_valid_d2df_udp_packet(&short_connect, 25666));

        assert!(!is_valid_d2df_udp_packet(&[0x00, 0x01], 25666));
    }

    #[test]
    fn test_d2df_ping_allowed_only_on_ping_port() {
        let ping = b"DF\x01\x02\x03\x04";
        assert!(is_valid_d2df_udp_packet(ping, D2DF_PING_PORT));
        assert!(!is_valid_d2df_udp_packet(ping, 25666));
        assert!(is_valid_d2df_reverse_tunnel_packet(ping, 54321));
    }

    #[test]
    fn test_session_initiator_rejects_spoofed_ack_allows_connect_and_ping() {
        let ack = [0x00, 0x00, ENET_CMD_ACKNOWLEDGE, 0x00, 0, 1, 0, 2, 0, 3];
        assert!(!is_enet_session_initiator(&ack));

        let mut connect = vec![0u8; 4 + 48];
        connect[0] = 0x8F;
        connect[1] = 0xFF;
        connect[4] = 0x80 | ENET_CMD_CONNECT;
        connect[5] = 0xFF;
        assert!(is_enet_session_initiator(&connect));

        let ping = b"DF\x01\x02\x03\x04";
        assert!(is_enet_session_initiator(ping));
    }

    #[test]
    fn test_rate_limiter_enforces_pps() {
        let mut rl = RateLimiter::new(10, 65536);
        let mut allowed = 0;
        for _ in 0..30 {
            if rl.allow(100) {
                allowed += 1;
            }
        }
        assert_eq!(allowed, 10);
    }
}
