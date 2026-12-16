use serde::{Deserialize, Serialize};
use std::net::Ipv4Addr;

pub const PROTOCOL_VERSION: u8 = 1;
pub const MSG_TYPE_UDP_DATAGRAM: u8 = 0x01;
pub const FRAME_HEADER_LEN: usize = 10;
pub const MAX_UDP_PAYLOAD: usize = 4096; // ENET_PROTOCOL_MAXIMUM_MTU
pub const MAX_CONTROL_JSON_LEN: usize = 4096;

/// Control requests sent by browser (JSON text frame on WS, or bidirectional stream on WebTransport).
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientControl {
    OpenProxy {
        target_host: String,
        target_port: u16,
        #[serde(default)]
        token: Option<String>,
    },
    OpenTunnel {
        #[serde(default = "default_game_port")]
        game_port: u16,
        #[serde(default)]
        token: Option<String>,
    },
    Ping {
        #[serde(default)]
        ts: u64,
    },
    Close,
}

fn default_game_port() -> u16 {
    25666
}

/// Control responses sent by bridge to browser.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerControl {
    ProxyOpened {
        virtual_ip: String,
        target_port: u16,
        resolved_target: String,
        transport: String,
    },
    TunnelOpened {
        tunnel_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        public_host: Option<String>,
        public_port: u16,
        game_port: u16,
        transport: String,
    },
    TunnelPeer {
        event: String,
        virtual_ip: String,
        remote_port: u16,
    },
    Pong {
        ts: u64,
    },
    Error {
        code: String,
        message: String,
    },
}

/// Binary UDP frame header (10 bytes):
/// - byte 0: version (= 1)
/// - byte 1: msg_type (= 0x01)
/// - bytes 2..6: virtual peer IPv4 octets [a, b, c, d] (10.201.x.y)
/// - bytes 6..8: src_port (big-endian u16)
/// - bytes 8..10: dst_port (big-endian u16)
/// - bytes 10..: raw ENet UDP datagram payload
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UdpFrame {
    pub peer_ip: Ipv4Addr,
    pub src_port: u16,
    pub dst_port: u16,
    pub payload: Vec<u8>,
}

impl UdpFrame {
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(FRAME_HEADER_LEN + self.payload.len());
        out.push(PROTOCOL_VERSION);
        out.push(MSG_TYPE_UDP_DATAGRAM);
        out.extend_from_slice(&self.peer_ip.octets());
        out.extend_from_slice(&self.src_port.to_be_bytes());
        out.extend_from_slice(&self.dst_port.to_be_bytes());
        out.extend_from_slice(&self.payload);
        out
    }

    pub fn decode(data: &[u8]) -> Result<Self, &'static str> {
        if data.len() < FRAME_HEADER_LEN {
            return Err("frame too short");
        }
        if data[0] != PROTOCOL_VERSION {
            return Err("unsupported protocol version");
        }
        if data[1] != MSG_TYPE_UDP_DATAGRAM {
            return Err("unsupported frame message type");
        }
        let payload_len = data.len() - FRAME_HEADER_LEN;
        if payload_len == 0 || payload_len > MAX_UDP_PAYLOAD {
            return Err("payload length out of bounds");
        }
        let peer_ip = Ipv4Addr::new(data[2], data[3], data[4], data[5]);
        let src_port = u16::from_be_bytes([data[6], data[7]]);
        let dst_port = u16::from_be_bytes([data[8], data[9]]);
        Ok(Self {
            peer_ip,
            src_port,
            dst_port,
            payload: data[FRAME_HEADER_LEN..].to_vec(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_udp_frame_roundtrip() {
        let frame = UdpFrame {
            peer_ip: Ipv4Addr::new(10, 201, 0, 2),
            src_port: 49152,
            dst_port: 25666,
            payload: vec![0x8f, 0xff, 0x00, 0x01, 0x02, 0xff],
        };
        let encoded = frame.encode();
        assert_eq!(encoded.len(), FRAME_HEADER_LEN + 6);
        let decoded = UdpFrame::decode(&encoded).unwrap();
        assert_eq!(decoded, frame);
    }

    #[test]
    fn test_udp_frame_rejects_bad_version_and_oversized() {
        let mut bad = vec![2, MSG_TYPE_UDP_DATAGRAM, 10, 201, 0, 1, 0, 1, 0, 2, 0xaa];
        assert!(UdpFrame::decode(&bad).is_err());

        bad[0] = PROTOCOL_VERSION;
        assert!(UdpFrame::decode(&bad).is_ok());

        let mut huge = vec![0u8; FRAME_HEADER_LEN + MAX_UDP_PAYLOAD + 1];
        huge[0] = PROTOCOL_VERSION;
        huge[1] = MSG_TYPE_UDP_DATAGRAM;
        assert!(UdpFrame::decode(&huge).is_err());
    }
}
