#!/usr/bin/env bash
# End-to-end verification script for a co-located Doom 2D Forever Hybrid Dedicated Server.
# Checks:
#   1. systemd service active + enabled for reboot persistence
#   2. Non-WARP UID isolation (d2df-server UID != d2df UID)
#   3. UDP sockets listening on both game port (default 25666) and DF ping port (57133)
#   4. Live Doom 2D Forever server-browser ping/pong response on 127.0.0.1:57133
#   5. Master server registration activity in server logs
#   6. Optional WebSocket bridge checks (when --bridge-ws and --public-ip are given):
#      - Direct 127.0.0.1:<port> is STILL SSRF-blocked
#      - <PUBLIC_IP>:57133 opens via loopback alias (without leaking 127.0.0.1) and returns a DF pong
#      - <PUBLIC_IP>:<port> opens via loopback alias and completes ENet CONNECT -> VERIFY_CONNECT

set -euo pipefail

PUBLIC_IP=""
BRIDGE_WS=""
GAME_PORT="25666"
PING_PORT="57133"
BRIDGE_TOKEN=""

usage() {
  cat <<'EOF'
Usage: bash deploy/hybrid-server/verify-hybrid-server.sh [options]

Options:
  --public-ip <IPv4>       Public IPv4 of the VPS (enables bridge alias check when paired with --bridge-ws)
  --bridge-ws <ws/wss URL> Bridge WebSocket URL (e.g. wss://play.example.com/bridge or ws://127.0.0.1:8788)
  --port <1024-65535>      Game server ENet UDP port (default: 25666)
  --token <secret>         Optional d2df-bridge auth token (or set D2DF_BRIDGE_TOKEN in env)
  -h, --help               Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --public-ip) PUBLIC_IP="${2:-}"; shift 2 ;;
    --bridge-ws) BRIDGE_WS="${2:-}"; shift 2 ;;
    --port) GAME_PORT="${2:-}"; shift 2 ;;
    --token) BRIDGE_TOKEN="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

BRIDGE_TOKEN="${BRIDGE_TOKEN:-${D2DF_BRIDGE_TOKEN:-}}"

pass() { echo "[PASS] $*"; }
warn() { echo "[WARN] $*"; }
fail() { echo "[FAIL] $*" >&2; exit 1; }

# 1. Systemd status & reboot persistence
systemctl is-enabled --quiet d2df-server || fail "d2df-server.service is NOT enabled for reboot persistence"
pass "d2df-server.service is enabled (auto-starts on reboot)"

systemctl is-active --quiet d2df-server || fail "d2df-server.service is NOT running"
pass "d2df-server.service is active"

# 2. UID isolation from d2df (guarantees WARP/nftables rules on d2df do not wrap game server)
SERVER_PID="$(systemctl show -p MainPID --value d2df-server)"
[[ -n "${SERVER_PID}" && "${SERVER_PID}" != "0" ]] || fail "could not determine d2df-server MainPID"
PROC_UID="$(stat -c '%u' "/proc/${SERVER_PID}")"
SERVER_UID="$(id -u d2df-server)"
[[ "${PROC_UID}" == "${SERVER_UID}" ]] || fail "d2df-server PID ${SERVER_PID} runs as UID ${PROC_UID}, expected ${SERVER_UID}"

if id -u d2df >/dev/null 2>&1; then
  BRIDGE_UID="$(id -u d2df)"
  [[ "${SERVER_UID}" != "${BRIDGE_UID}" ]] || fail "d2df-server shares UID ${BRIDGE_UID} with d2df (would be wrapped by WARP!)"
  pass "UID isolation verified: d2df-server (UID ${SERVER_UID}) != d2df (UID ${BRIDGE_UID}) -> bypasses WARP"
else
  pass "d2df-server running as unprivileged UID ${SERVER_UID}"
fi

# 3. UDP sockets bound on game port & ping port
UDP_LISTEN="$(ss -Huln)"
echo "${UDP_LISTEN}" | grep -qE ":${GAME_PORT}\b" || fail "UDP game port ${GAME_PORT} is not listening"
pass "UDP game port ${GAME_PORT} is listening"

echo "${UDP_LISTEN}" | grep -qE ":${PING_PORT}\b" || fail "UDP ping port ${PING_PORT} is not listening"
pass "UDP server-browser ping port ${PING_PORT} is listening"

# 4. Direct DF server-browser ping/pong test on 127.0.0.1:57133
python3 - "${GAME_PORT}" "${PING_PORT}" <<'PY'
import socket, struct, sys, time

game_port = int(sys.argv[1])
ping_port = int(sys.argv[2])
ts = int(time.time() * 1000)
req = b"DF" + struct.pack("<q", ts)

sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.settimeout(3.0)
try:
    sock.sendto(req, ("127.0.0.1", ping_port))
    data, _ = sock.recvfrom(4096)
finally:
    sock.close()

if len(data) < 12 or data[:2] != b"DF":
    raise SystemExit(f"Unexpected DF pong header: {data[:16]!r}")
reply_port = struct.unpack("<H", data[2:4])[0]
reply_ts = struct.unpack("<q", data[4:12])[0]
if reply_port != game_port:
    raise SystemExit(f"Ping reply port mismatch: got {reply_port}, expected {game_port}")
if reply_ts != ts:
    raise SystemExit(f"Ping reply timestamp mismatch: got {reply_ts}, expected {ts}")
print(f"[PASS] Direct DF ping/pong succeeded on 127.0.0.1:{ping_port} (advertised game port {reply_port}, {len(data)} bytes)")
PY

# 5. Master server registration check
LOG_FILE="/var/lib/d2df-server/server.log"
if [[ -r "${LOG_FILE}" ]]; then
  if grep -Eqi "master|slist|dfms|Done loading map" "${LOG_FILE}"; then
    pass "Server log shows map loaded / master-server initialization (${LOG_FILE})"
    grep -Ei "Done loading map|master|dfms|NET: Server" "${LOG_FILE}" | tail -n 5 | sed 's/^/       /'
  else
    warn "No master-server log lines seen yet in ${LOG_FILE} (check journalctl -u d2df-server)"
  fi
else
  warn "Cannot read ${LOG_FILE} directly (run as root or check: journalctl -u d2df-server -n 40)"
fi

# 6. Optional end-to-end WebSocket bridge check (requires Node.js 22+ built-in WebSocket)
if [[ -n "${BRIDGE_WS}" && -n "${PUBLIC_IP}" ]]; then
  if ! command -v node >/dev/null 2>&1; then
    warn "Node.js not found; skipping live WebSocket bridge check"
  else
    BRIDGE_TOKEN="${BRIDGE_TOKEN}" node - "${BRIDGE_WS}" "${PUBLIC_IP}" "${GAME_PORT}" "${PING_PORT}" <<'JS'
const [wsUrl, publicIp, gamePortStr, pingPortStr] = process.argv.slice(2);
const gamePort = Number(gamePortStr);
const pingPort = Number(pingPortStr);
const token = process.env.BRIDGE_TOKEN || undefined;

if (typeof WebSocket === 'undefined') {
  console.error('[WARN] Node.js 22+ global WebSocket unavailable; skipping live bridge check');
  process.exit(0);
}

function encodeFrame(ipStr, srcPort, dstPort, payload) {
  const parts = ipStr.split('.').map(Number);
  const out = new Uint8Array(10 + payload.length);
  out[0] = 1; // protocol version
  out[1] = 1; // UDP datagram
  out[2] = parts[0]; out[3] = parts[1]; out[4] = parts[2]; out[5] = parts[3];
  out[6] = (srcPort >> 8) & 0xff; out[7] = srcPort & 0xff;
  out[8] = (dstPort >> 8) & 0xff; out[9] = dstPort & 0xff;
  out.set(payload, 10);
  return out;
}

function decodeFrame(buf) {
  const u8 = new Uint8Array(buf);
  return {
    srcPort: (u8[6] << 8) | u8[7],
    dstPort: (u8[8] << 8) | u8[9],
    payload: u8.slice(10),
  };
}

function makeEnetConnect() {
  // Valid ENet 1.3.x CONNECT handshake packet (peer_id=0x0FFF, sent_time=1, cmd=CONNECT=2, 52 bytes)
  const pkt = new Uint8Array(52);
  pkt[0] = 0x8f; pkt[1] = 0xff; // sent_time flag + max peer id
  pkt[2] = 0x00; pkt[3] = 0x01; // sent_time
  pkt[4] = 0x82; // ACKNOWLEDGE | CONNECT
  pkt[5] = 0xff; // control channel
  // outgoingPeerID = 0, incomingSessionID = 0xFF, outgoingSessionID = 0xFF, mtu = 1400, windowSize = 32768, channelCount = 12
  pkt[8] = 0x00; pkt[9] = 0x00;
  pkt[10] = 0xff; pkt[11] = 0xff;
  pkt[12] = 0x00; pkt[13] = 0x00; pkt[14] = 0x05; pkt[15] = 0x78; // mtu 1400
  pkt[16] = 0x00; pkt[17] = 0x00; pkt[18] = 0x80; pkt[19] = 0x00; // window 32768
  pkt[20] = 0x00; pkt[21] = 0x00; pkt[22] = 0x00; pkt[23] = 0x0c; // 12 channels
  pkt[44] = 0x12; pkt[45] = 0x34; pkt[46] = 0x56; pkt[47] = 0x78; // connectID
  return pkt;
}

async function run() {
  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';
  const queue = [];
  let waiter = null;

  ws.addEventListener('message', (ev) => {
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(ev.data);
    } else {
      queue.push(ev.data);
    }
  });

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WebSocket connect timeout')), 5000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); });
    ws.addEventListener('error', (e) => { clearTimeout(t); reject(new Error(`WebSocket error: ${e.message || e}`)); });
  });

  const nextMsg = (label) => new Promise((resolve, reject) => {
    if (queue.length > 0) return resolve(queue.shift());
    const t = setTimeout(() => { waiter = null; reject(new Error(`Timeout waiting for ${label}`)); }, 4000);
    waiter = (d) => { clearTimeout(t); resolve(d); };
  });

  // 1. Direct 127.0.0.1 must STILL be SSRF-blocked
  ws.send(JSON.stringify({ type: 'open_proxy', target_host: '127.0.0.1', target_port: gamePort, token }));
  const ssrfResp = JSON.parse(await nextMsg('SSRF check'));
  if (ssrfResp.type !== 'error' || ssrfResp.code !== 'target_blocked') {
    throw new Error(`Expected target_blocked for direct 127.0.0.1, got: ${JSON.stringify(ssrfResp)}`);
  }
  console.log('[PASS] Bridge SSRF check: direct 127.0.0.1 target is still blocked');

  // 2. Aliased DF ping port (57133) works over WebSocket without leaking 127.0.0.1
  ws.send(JSON.stringify({ type: 'open_proxy', target_host: publicIp, target_port: pingPort, token }));
  const openedPing = JSON.parse(await nextMsg('proxy_opened (ping)'));
  if (openedPing.type !== 'proxy_opened' || openedPing.resolved_target !== `${publicIp}:${pingPort}`) {
    throw new Error(`Unexpected ping proxy_opened: ${JSON.stringify(openedPing)}`);
  }
  const pingPayload = new Uint8Array(10);
  pingPayload[0] = 0x44; pingPayload[1] = 0x46; // "DF"
  new DataView(pingPayload.buffer).setBigInt64(2, BigInt(Date.now()), true);
  ws.send(encodeFrame(openedPing.virtual_ip, 50123, pingPort, pingPayload));
  const pongRaw = await nextMsg('DF pong over bridge');
  const pong = decodeFrame(pongRaw);
  if (pong.srcPort !== pingPort || pong.payload[0] !== 0x44 || pong.payload[1] !== 0x46) {
    throw new Error(`Invalid DF pong over bridge (srcPort=${pong.srcPort})`);
  }
  console.log(`[PASS] Bridge local-target DF ping/pong succeeded for ${publicIp}:${pingPort}`);

  // 3. Aliased ENet game port (25666) completes ENet CONNECT -> VERIFY_CONNECT with real Doom2DF-server
  ws.send(JSON.stringify({ type: 'open_proxy', target_host: publicIp, target_port: gamePort, token }));
  const openedGame = JSON.parse(await nextMsg('proxy_opened (game)'));
  if (openedGame.type !== 'proxy_opened' || openedGame.resolved_target !== `${publicIp}:${gamePort}`) {
    throw new Error(`Unexpected game proxy_opened: ${JSON.stringify(openedGame)}`);
  }
  ws.send(encodeFrame(openedGame.virtual_ip, 50124, gamePort, makeEnetConnect()));
  const verifyRaw = await nextMsg('ENet VERIFY_CONNECT over bridge');
  const verify = decodeFrame(verifyRaw);
  const cmdId = verify.payload[4] & 0x0f;
  if (verify.srcPort !== gamePort || cmdId !== 3) {
    throw new Error(`Expected ENet VERIFY_CONNECT (cmd=3) from port ${gamePort}, got srcPort=${verify.srcPort}, cmd=${cmdId}`);
  }
  console.log(`[PASS] Bridge local-target ENet CONNECT <-> VERIFY_CONNECT succeeded for ${publicIp}:${gamePort}`);

  ws.close();
}

run().catch((err) => {
  console.error(`[FAIL] ${err.message}`);
  process.exit(1);
});
JS
  fi
fi

echo ""
echo "All hybrid dedicated server checks passed."
