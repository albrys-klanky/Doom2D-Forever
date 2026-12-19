use crate::config::BridgeConfig;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use tokio::net::lookup_host;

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

/// Resolves and validates a target game server against port rules, allowlist, and SSRF protection.
/// Returns the resolved IPv4 SocketAddr to connect directly (preventing DNS rebinding).
pub async fn resolve_and_validate_target(
    cfg: &BridgeConfig,
    raw_host: &str,
    port: u16,
) -> Result<SocketAddr, String> {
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

    chosen.ok_or_else(|| "target host has no IPv4 address (ENet 1.3.x requires IPv4)".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
