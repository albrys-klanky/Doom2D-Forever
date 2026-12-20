#!/usr/bin/env bash
set -euo pipefail

# Automated verification script for a Web-Doom2D-Forever WARP-routed proxy VPS.
# Usage:
#   sudo ./verify-server.sh [--host proxy.example.com] [--public-ipv4 203.0.113.10] \
#                           [--public-ipv6 2001:db8::1] [--user d2df] \
#                           [--tunnel-ports 25700-25799] [--test-killswitch] [--require-ipv6]

PROXY_HOST=""
PUBLIC_IPV4=""
PUBLIC_IPV6=""
D2DF_USER="d2df"
TUNNEL_PORTS="25700-25799"
TEST_KILLSWITCH=0
stun_tmp=""
REQUIRE_IPV6=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) PROXY_HOST="$2"; shift 2 ;;
    --public-ipv4) PUBLIC_IPV4="$2"; shift 2 ;;
    --public-ipv6) PUBLIC_IPV6="$2"; shift 2 ;;
    --user) D2DF_USER="$2"; shift 2 ;;
    --tunnel-ports) TUNNEL_PORTS="$2"; shift 2 ;;
    --test-killswitch) TEST_KILLSWITCH=1; shift ;;
    --require-ipv6) REQUIRE_IPV6=1; shift ;;
    -h|--help)
      sed -n '3,9p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

fail=0
pass() { echo "[PASS] $*"; }
warn() { echo "[WARN] $*"; }
err()  { echo "[FAIL] $*" >&2; fail=1; }

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run this script as root (needed for su/nft/systemctl checks)." >&2
  exit 2
fi

D2DF_UID="$(id -u "$D2DF_USER")"
echo "== Checking Web-Doom2D-Forever WARP proxy (user=$D2DF_USER uid=$D2DF_UID) =="

# 1. Systemd services
for svc in nftables u-sing-box d2df-bridge d2df-signaling caddy; do
  enabled="$(systemctl is-enabled "$svc" 2>/dev/null || true)"
  active="$(systemctl is-active "$svc" 2>/dev/null || true)"
  if [[ "$enabled" == "enabled" && "$active" == "active" ]]; then
    pass "service $svc is enabled and active"
  else
    err "service $svc state: enabled=$enabled active=$active"
  fi
done

# 2. WARP TUN interface
if ip -br addr show warp0 >/dev/null 2>&1; then
  pass "warp0 interface is present: $(ip -br addr show warp0)"
else
  err "warp0 interface is missing"
fi

# 3. Policy routing rule for Reverse Tunnel UDP replies
ip_rules="$(ip -4 rule show)"
if grep -qE "^8000:.*sport ${TUNNEL_PORTS}.*lookup main" <<< "$ip_rules"; then
  pass "ip -4 rule pref 8000 for UDP sport ${TUNNEL_PORTS} is present"
else
  err "missing ip -4 rule pref 8000 for UDP sport ${TUNNEL_PORTS}"
fi

# 4. nftables kill-switch rules
if nft list table inet d2df_warp_killswitch >/dev/null 2>&1; then
  nft_out="$(nft list table inet d2df_warp_killswitch)"
  for pattern in "meta skuid ${D2DF_UID} oifname \"lo\" accept" "meta skuid ${D2DF_UID} oifname \"warp0\" accept" "sport ${TUNNEL_PORTS} ct state established accept" "meta skuid ${D2DF_UID} counter"; do
    if grep -qE "$pattern" <<< "$nft_out"; then
      pass "nftables contains rule: $pattern"
    else
      err "nftables missing expected rule: $pattern"
    fi
  done
  if [[ -n "$PUBLIC_IPV4" ]] && ! grep -q "meta skuid ${D2DF_UID} ip daddr ${PUBLIC_IPV4}" <<< "$nft_out"; then
    err "nftables missing IPv4 self-IP block for ${PUBLIC_IPV4}"
  fi
  if [[ -n "$PUBLIC_IPV6" ]] && ! grep -q "meta skuid ${D2DF_UID} ip6 daddr ${PUBLIC_IPV6}" <<< "$nft_out"; then
    err "nftables missing IPv6 self-IP block for ${PUBLIC_IPV6}"
  fi
else
  err "nftables table inet d2df_warp_killswitch is not loaded"
fi

# 5. IPv4 direct (root) vs WARP (d2df) egress
root_trace="$(curl -4 -fsS --max-time 8 https://1.1.1.1/cdn-cgi/trace || true)"
root_ip="$(awk -F= '/^ip=/{print $2}' <<< "$root_trace")"
root_warp="$(awk -F= '/^warp=/{print $2}' <<< "$root_trace")"
if [[ -n "$root_ip" && "$root_warp" == "off" ]]; then
  pass "root direct IPv4 egress: ip=$root_ip warp=$root_warp"
else
  err "unexpected root IPv4 trace: ip=$root_ip warp=$root_warp"
fi

d2df_v4_trace="$(su -s /bin/sh "$D2DF_USER" -c 'curl -4 -fsS --max-time 8 https://1.1.1.1/cdn-cgi/trace' || true)"
d2df_v4_ip="$(awk -F= '/^ip=/{print $2}' <<< "$d2df_v4_trace")"
d2df_v4_warp="$(awk -F= '/^warp=/{print $2}' <<< "$d2df_v4_trace")"
if [[ -n "$d2df_v4_ip" && "$d2df_v4_warp" == "on" && "$d2df_v4_ip" != "$root_ip" ]]; then
  pass "$D2DF_USER IPv4 WARP egress: ip=$d2df_v4_ip warp=$d2df_v4_warp"
else
  err "$D2DF_USER IPv4 egress leak or failure: ip=$d2df_v4_ip warp=$d2df_v4_warp (root=$root_ip)"
fi

# 6. IPv6 WARP egress
d2df_v6_trace="$(su -s /bin/sh "$D2DF_USER" -c 'curl -6 -fsS --max-time 8 https://[2606:4700:4700::1111]/cdn-cgi/trace' 2>/dev/null || true)"
d2df_v6_ip="$(awk -F= '/^ip=/{print $2}' <<< "$d2df_v6_trace")"
d2df_v6_warp="$(awk -F= '/^warp=/{print $2}' <<< "$d2df_v6_trace")"
if [[ -n "$d2df_v6_ip" && "$d2df_v6_warp" == "on" ]]; then
  pass "$D2DF_USER IPv6 WARP egress: ip=$d2df_v6_ip warp=$d2df_v6_warp"
elif [[ "$REQUIRE_IPV6" -eq 1 ]]; then
  err "$D2DF_USER IPv6 WARP egress failed (ip=$d2df_v6_ip warp=$d2df_v6_warp)"
else
  warn "$D2DF_USER IPv6 WARP egress unavailable (pass --require-ipv6 to enforce)"
fi

# 7. UDP STUN egress (matches actual game UDP traffic path)
if command -v node >/dev/null 2>&1; then
  stun_tmp="$(mktemp /tmp/d2df-stun-XXXXXX.js)"
  trap 'rm -f "$stun_tmp"' EXIT
  cat << 'NODE' > "$stun_tmp"
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const s = dgram.createSocket('udp4');
const req = Buffer.alloc(20);
req.writeUInt16BE(0x0001, 0);
req.writeUInt16BE(0, 2);
req.writeUInt32BE(0x2112a442, 4);
crypto.randomBytes(12).copy(req, 8);
const timer = setTimeout(() => { s.close(); process.exit(1); }, 5000);
s.on('message', (msg) => {
  clearTimeout(timer);
  let off = 20;
  while (off + 4 <= msg.length) {
    const type = msg.readUInt16BE(off);
    const len = msg.readUInt16BE(off + 2);
    if (type === 0x0020 && len >= 8 && msg[off + 5] === 0x01) {
      const xip = msg.readUInt32BE(off + 8) ^ 0x2112a442;
      console.log([(xip >>> 24) & 255, (xip >>> 16) & 255, (xip >>> 8) & 255, xip & 255].join('.'));
      s.close();
      process.exit(0);
    }
    off += 4 + len + ((4 - (len % 4)) % 4);
  }
  s.close();
  process.exit(1);
});
s.send(req, 19302, 'stun.l.google.com');
NODE
  chmod 0644 "$stun_tmp"
  stun_root="$(node "$stun_tmp" 2>/dev/null || true)"
  stun_d2df="$(su -s /bin/sh "$D2DF_USER" -c "node '$stun_tmp'" 2>/dev/null || true)"
  rm -f "$stun_tmp"
  if [[ -n "$stun_d2df" && "$stun_d2df" != "$root_ip" && "$stun_d2df" != "$stun_root" ]]; then
    pass "UDP STUN egress: root=$stun_root $D2DF_USER=$stun_d2df"
  else
    err "UDP STUN leak or failure: root=$stun_root $D2DF_USER=$stun_d2df"
  fi
else
  warn "node not installed; skipping UDP STUN probe"
fi

# 8. Self-IP loopback bypass block
if [[ -n "$PUBLIC_IPV4" ]]; then
  if su -s /bin/sh "$D2DF_USER" -c "curl -4 -fsS --max-time 3 -k 'https://${PUBLIC_IPV4}/health'" >/dev/null 2>&1; then
    err "$D2DF_USER can reach public IPv4 ${PUBLIC_IPV4} directly (table local bypass!)"
  else
    pass "$D2DF_USER blocked from public IPv4 ${PUBLIC_IPV4}"
  fi
fi
if [[ -n "$PUBLIC_IPV6" ]]; then
  if su -s /bin/sh "$D2DF_USER" -c "curl -6 -fsS --max-time 3 -k 'https://[${PUBLIC_IPV6}]/health'" >/dev/null 2>&1; then
    err "$D2DF_USER can reach public IPv6 ${PUBLIC_IPV6} directly (table local bypass!)"
  else
    pass "$D2DF_USER blocked from public IPv6 ${PUBLIC_IPV6}"
  fi
fi

# 9. External HTTPS health endpoint
if [[ -n "$PROXY_HOST" ]]; then
  body="$(curl -fsS --max-time 8 "https://${PROXY_HOST}/health" || true)"
  if [[ "$body" == "ok" ]]; then
    pass "HTTPS https://${PROXY_HOST}/health returned ok"
  else
    err "HTTPS https://${PROXY_HOST}/health returned '$body'"
  fi
fi

# 10. Journal error check for current boot
jerrs="$(journalctl -b -p err -u nftables -u u-sing-box -u d2df-bridge -u d2df-signaling -u caddy --no-pager --quiet || true)"
if [[ -z "$jerrs" ]]; then
  pass "no error-level journal entries for proxy services in current boot"
else
  warn "journal errors detected in current boot:\n$jerrs"
fi

# 11. Opt-in kill-switch test (briefly stops u-sing-box and always restores it)
if [[ "$TEST_KILLSWITCH" -eq 1 ]]; then
  echo "== Running opt-in kill-switch test (stopping u-sing-box temporarily) =="
  restore_warp() {
    systemctl start u-sing-box >/dev/null 2>&1 || true
    systemctl start d2df-bridge >/dev/null 2>&1 || true
  }
  trap 'restore_warp; [[ -n "${stun_tmp:-}" ]] && rm -f "$stun_tmp"' EXIT

  before_drops="$(nft list table inet d2df_warp_killswitch | awk '/meta skuid '"$D2DF_UID"' counter packets/{print $6}' | tail -n 1)"
  systemctl stop u-sing-box
  if su -s /bin/sh "$D2DF_USER" -c 'curl -4 -fsS --max-time 3 https://1.1.1.1/cdn-cgi/trace' >/dev/null 2>&1; then
    err "KILL-SWITCH LEAK: $D2DF_USER IPv4 succeeded while u-sing-box was stopped!"
  else
    pass "kill-switch blocked $D2DF_USER IPv4 while u-sing-box was stopped"
  fi
  after_drops="$(nft list table inet d2df_warp_killswitch | awk '/meta skuid '"$D2DF_UID"' counter packets/{print $6}' | tail -n 1)"
  if [[ -n "$before_drops" && -n "$after_drops" && "$after_drops" -gt "$before_drops" ]]; then
    pass "nftables catch-all drop counter incremented ($before_drops -> $after_drops)"
  else
    warn "could not confirm drop counter increment (before=$before_drops after=$after_drops)"
  fi

  restore_warp
  sleep 3
  recovered="$(su -s /bin/sh "$D2DF_USER" -c 'curl -4 -fsS --max-time 8 https://1.1.1.1/cdn-cgi/trace' | awk -F= '/^warp=/{print $2}' || true)"
  if [[ "$recovered" == "on" ]]; then
    pass "u-sing-box recovered and $D2DF_USER egress is back on warp=on"
  else
    err "failed to verify WARP recovery after restarting u-sing-box (warp=$recovered)"
  fi
fi

if [[ "$fail" -ne 0 ]]; then
  echo "== Verification FAILED ==" >&2
  exit 1
fi
echo "== All checks PASSED =="
