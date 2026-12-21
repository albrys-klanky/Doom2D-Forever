use crate::config::BridgeConfig;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4};
use tokio::net::lookup_host;

/// Validated explicit loopback alias for a co-located hybrid game server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalTargetMapping {
    pub public_host: String,
    pub public_port: u16,
    pub local_addr: SocketAddr,
}

/// Validated proxy destination returned by `resolve_and_validate_target`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedTarget {
    /// Actual UDP socket address to connect to (e.g. `127.0.0.1:25666` for a local alias).
    pub connect_addr: SocketAddr,
    /// Public/requested target port used for ENet frame headers & ping-port validation.
    pub logical_port: u16,
    /// Safe target string advertised in `proxy_opened` (avoids leaking internal loopback IP).
    pub display_target: String,
    /// True when matched by an explicit `--local-target` entry.
    pub is_local_alias: bool,
}

/// Returns true if an IPv4 address is non-routable / private / loopback / metadata / reserved.
pub fn is_restricted_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_multicast()
        || ip.is_unspecified()
        // CGNAT 100.64.0.0/10
        || (o[0] == 100 && (o[1] & 0b1100_0000) == 64)
        // Current network 0.0.0.0/8
        || o[0] == 0
        // Benchmarking 198.18.0.0/15
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
        // Reserved 240.0.0.0/4
        || o[0] >= 240
}

/// Returns true if an IPv6 address is non-routable / loopback / ULA / link-local / mapped private IPv4.
pub fn is_restricted_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_restricted_ipv4(v4);
    }
    let segs = ip.segments();
    ip.is_loopback()
        || ip.is_multicast()
        || ip.is_unspecified()
        // Unique Local Addresses fc00::/7
        || (segs[0] & 0xfe00) == 0xfc00
        // Link-local unicast fe80::/10
        || (segs[0] & 0xffc0) == 0xfe80
        // Site-local deprecated fec0::/10
        || (segs[0] & 0xffc0) == 0xfec0
        // Documentation 2001:db8::/32
        || (segs[0] == 0x2001 && segs[1] == 0x0db8)
}

pub fn is_restricted_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_restricted_ipv4(v4),
        IpAddr::V6(v6) => is_restricted_ipv6(v6),
    }
}

/// Validates host syntax (prevents whitespace, URL schemes, control chars, overly long hostnames).
pub fn validate_target_host_syntax(host: &str) -> Result<String, &'static str> {
    let trimmed = host.trim();
    if trimmed.is_empty() || trimmed.len() > 253 {
        return Err("invalid target host length");
    }
    if trimmed.contains("://") || trimmed.contains('/') || trimmed.contains('@') {
        return Err("target host must be a plain hostname or IP address");
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':'))
    {
        return Err("target host contains disallowed characters");
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// Parses and validates `--local-target` / `D2DF_BRIDGE_LOCAL_TARGETS` entries.
/// Accepted formats per entry:
/// - `public_host:public_port=127.0.0.1:local_port` (explicit loopback IPv4 destination)
/// - `public_host:public_port` (shorthand mapping to `127.0.0.1:public_port`)
///
/// Strictly enforces that every mapped destination is an IPv4 loopback address (`127.0.0.0/8`)
/// and both public and local ports fall within `cfg.min_target_port..=cfg.max_target_port`.
pub fn parse_local_targets(cfg: &BridgeConfig) -> Result<Vec<LocalTargetMapping>, String> {
    let mut out = Vec::new();
    for raw in &cfg.local_targets {
        let entry = raw.trim();
        if entry.is_empty() {
            continue;
        }
        let (public_part, local_part_opt) = match entry.split_once('=') {
            Some((left, right)) => (left.trim(), Some(right.trim())),
            None => (entry, None),
        };

        let (host_raw, port_raw) = public_part.rsplit_once(':').ok_or_else(|| {
            format!(
                "invalid --local-target '{}': expected host:port or host:port=127.0.0.1:local_port",
                entry
            )
        })?;
        let public_host = validate_target_host_syntax(host_raw)
            .map_err(|e| format!("invalid --local-target host '{}': {}", host_raw, e))?;
        if public_host.contains(':') {
            return Err(format!(
                "invalid --local-target host '{}': ENet 1.3.x requires an IPv4 address or hostname",
                host_raw
            ));
        }

        let public_port: u16 = port_raw
            .parse()
            .map_err(|_| format!("invalid --local-target port '{}'", port_raw))?;
        if public_port < cfg.min_target_port || public_port > cfg.max_target_port {
            return Err(format!(
                "invalid --local-target public port {}: outside allowed range {}-{}",
                public_port, cfg.min_target_port, cfg.max_target_port
            ));
        }

        let local_addr = match local_part_opt {
            Some(rhs) => {
                let parsed: SocketAddr = rhs.parse().map_err(|_| {
                    format!(
                        "invalid --local-target loopback destination '{}': expected 127.x.x.x:port",
                        rhs
                    )
                })?;
                match parsed {
                    SocketAddr::V4(v4) if v4.ip().is_loopback() => {
                        if v4.port() < cfg.min_target_port || v4.port() > cfg.max_target_port {
                            return Err(format!(
                                "invalid --local-target local port {}: outside allowed range {}-{}",
                                v4.port(),
                                cfg.min_target_port,
                                cfg.max_target_port
                            ));
                        }
                        SocketAddr::V4(v4)
                    }
                    _ => {
                        return Err(format!(
                            "invalid --local-target destination '{}': only IPv4 loopback (127.0.0.0/8) is permitted",
                            rhs
                        ));
                    }
                }
            }
            None => SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, public_port)),
        };

        out.push(LocalTargetMapping {
            public_host,
            public_port,
            local_addr,
        });
    }
    Ok(out)
}

/// Resolves and validates a target game server using pre-parsed local loopback aliases
/// (avoiding repeated parsing on every `open_proxy` request).
pub async fn resolve_and_validate_target_with_local_targets(
    cfg: &BridgeConfig,
    local_targets: &[LocalTargetMapping],
    raw_host: &str,
    port: u16,
) -> Result<ResolvedTarget, String> {
    let host = validate_target_host_syntax(raw_host).map_err(|e| e.to_string())?;

    if port < cfg.min_target_port || port > cfg.max_target_port {
        return Err(format!(
            "target port {} is outside allowed range {}-{}",
            port, cfg.min_target_port, cfg.max_target_port
        ));
    }

    // Check explicit allowlist if configured
    if !cfg.allow_servers.is_empty() {
        let requested = format!("{}:{}", host, port);
        let allowed = cfg.allow_servers.iter().any(|entry| {
            let e = entry.trim().to_ascii_lowercase();
            e == requested || e == host
        });
        if !allowed {
            return Err(format!("server {}:{} is not in bridge allowlist", host, port));
        }
    }

    // Check explicit co-located local game-server aliases BEFORE DNS lookup & SSRF private-IP block.
    // Only exact (public_host, public_port) pairs configured by the server operator match here.
    if let Some(mapping) = local_targets
        .iter()
        .find(|m| m.public_host == host && m.public_port == port)
    {
        return Ok(ResolvedTarget {
            connect_addr: mapping.local_addr,
            logical_port: port,
            display_target: format!("{}:{}", host, port),
            is_local_alias: true,
        });
    }

    // Resolve DNS once and bind directly to resolved SocketAddr
    let addrs: Vec<SocketAddr> = lookup_host((host.as_str(), port))
        .await
        .map_err(|e| format!("failed to resolve target host: {}", e))?
        .collect();

    if addrs.is_empty() {
        return Err("target host resolved to no addresses".to_string());
    }

    // Prefer IPv4 because ENet 1.3.x is IPv4-only
    let mut chosen: Option<SocketAddr> = None;
    for addr in &addrs {
        if !cfg.allow_private && is_restricted_ip(addr.ip()) {
            return Err(format!(
                "target {} resolves to restricted/private address {} (blocked)",
                host,
                addr.ip()
            ));
        }
        if addr.is_ipv4() && chosen.is_none() {
            chosen = Some(*addr);
        }
    }

    let addr = chosen
        .ok_or_else(|| "target host has no IPv4 address (ENet 1.3.x requires IPv4)".to_string())?;
    Ok(ResolvedTarget {
        connect_addr: addr,
        logical_port: addr.port(),
        display_target: addr.to_string(),
        is_local_alias: false,
    })
}

/// Resolves and validates a target game server against port rules, allowlist, local loopback aliases,
/// and SSRF protection (convenience helper that parses `cfg.local_targets` on demand).
#[cfg(test)]
pub async fn resolve_and_validate_target(
    cfg: &BridgeConfig,
    raw_host: &str,
    port: u16,
) -> Result<ResolvedTarget, String> {
    let local_targets = parse_local_targets(cfg)?;
    resolve_and_validate_target_with_local_targets(cfg, &local_targets, raw_host, port).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    fn cfg_with_local_targets(targets: &[&str]) -> BridgeConfig {
        let mut args = vec!["d2df-bridge"];
        for t in targets {
            args.push("--local-target");
            args.push(t);
        }
        BridgeConfig::parse_from(args)
    }

    #[test]
    fn test_restricted_ipv4_ranges() {
        assert!(is_restricted_ipv4(Ipv4Addr::new(127, 0, 0, 1)));
        assert!(is_restricted_ipv4(Ipv4Addr::new(10, 0, 0, 1)));
        assert!(is_restricted_ipv4(Ipv4Addr::new(172, 16, 0, 5)));
        assert!(is_restricted_ipv4(Ipv4Addr::new(192, 168, 1, 10)));
        assert!(is_restricted_ipv4(Ipv4Addr::new(169, 254, 169, 254)));
        assert!(is_restricted_ipv4(Ipv4Addr::new(100, 64, 0, 1)));
        assert!(is_restricted_ipv4(Ipv4Addr::new(0, 0, 0, 0)));
        assert!(is_restricted_ipv4(Ipv4Addr::new(224, 0, 0, 1)));
        assert!(is_restricted_ipv4(Ipv4Addr::new(255, 255, 255, 255)));

        // Public routable IPs must pass
        assert!(!is_restricted_ipv4(Ipv4Addr::new(1, 1, 1, 1)));
        assert!(!is_restricted_ipv4(Ipv4Addr::new(8, 8, 8, 8)));
        assert!(!is_restricted_ipv4(Ipv4Addr::new(93, 184, 216, 34)));
    }

    #[test]
    fn test_restricted_ipv6_ranges() {
        assert!(is_restricted_ipv6(Ipv6Addr::LOCALHOST));
        assert!(is_restricted_ipv6("fe80::1".parse().unwrap()));
        assert!(is_restricted_ipv6("fc00::1".parse().unwrap()));
        assert!(is_restricted_ipv6("::ffff:127.0.0.1".parse().unwrap()));
        assert!(is_restricted_ipv6("::ffff:169.254.169.254".parse().unwrap()));
        assert!(!is_restricted_ipv6("2606:4700:4700::1111".parse().unwrap()));
    }

    #[test]
    fn test_host_syntax_validation() {
        assert!(validate_target_host_syntax("play.doom2d.org").is_ok());
        assert!(validate_target_host_syntax("127.0.0.1").is_ok());
        assert!(validate_target_host_syntax("http://127.0.0.1").is_err());
        assert!(validate_target_host_syntax("evil host").is_err());
        assert!(validate_target_host_syntax("").is_err());
    }

    #[test]
    fn test_parse_local_targets_valid_and_rejected() {
        let cfg = cfg_with_local_targets(&[
            "203.0.113.10:25666=127.0.0.1:25666",
            "Play.Example.COM:57133",
        ]);
        let parsed = parse_local_targets(&cfg).expect("valid local targets");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].public_host, "203.0.113.10");
        assert_eq!(parsed[0].public_port, 25666);
        assert_eq!(parsed[0].local_addr, "127.0.0.1:25666".parse().unwrap());
        assert_eq!(parsed[1].public_host, "play.example.com");
        assert_eq!(parsed[1].public_port, 57133);
        assert_eq!(parsed[1].local_addr, "127.0.0.1:57133".parse().unwrap());

        // Non-loopback destination (e.g. cloud metadata or LAN) MUST be rejected
        let bad_lan = cfg_with_local_targets(&["203.0.113.10:25666=10.0.0.5:25666"]);
        assert!(parse_local_targets(&bad_lan).is_err());

        let bad_meta = cfg_with_local_targets(&["203.0.113.10:25666=169.254.169.254:25666"]);
        assert!(parse_local_targets(&bad_meta).is_err());

        // Privileged ports (< 1024) MUST be rejected
        let bad_port = cfg_with_local_targets(&["203.0.113.10:22=127.0.0.1:22"]);
        assert!(parse_local_targets(&bad_port).is_err());

        let bad_local_port = cfg_with_local_targets(&["203.0.113.10:25666=127.0.0.1:53"]);
        assert!(parse_local_targets(&bad_local_port).is_err());
    }

    #[tokio::test]
    async fn test_resolve_local_target_alias_preserves_ssrf() {
        let cfg = cfg_with_local_targets(&["198.51.100.42:25666=127.0.0.1:25699"]);
        assert!(!cfg.allow_private);

        // Exact matching public host:port resolves to loopback alias without exposing 127.0.0.1 in display_target
        let hit = resolve_and_validate_target(&cfg, "198.51.100.42", 25666)
            .await
            .expect("alias should resolve");
        assert_eq!(hit.connect_addr, "127.0.0.1:25699".parse().unwrap());
        assert_eq!(hit.logical_port, 25666);
        assert_eq!(hit.display_target, "198.51.100.42:25666");
        assert!(hit.is_local_alias);

        // Direct loopback target MUST still be SSRF-blocked
        let direct_lo = resolve_and_validate_target(&cfg, "127.0.0.1", 25699).await;
        assert!(direct_lo.is_err());

        // Different port on the same public IP MUST NOT hit the local alias
        let other_port = resolve_and_validate_target(&cfg, "198.51.100.42", 25667).await;
        // 198.51.100.42 is TEST-NET-2 documentation range -> blocked when not aliased!
        assert!(other_port.is_err());
    }
}
