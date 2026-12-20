# Server Setup, Zero-Leak Cloudflare WARP Egress, and Verification Runbook

This directory contains everything required to deploy and verify a public `d2df-bridge` crossplay relay and WebRTC signaling server for **Web-Doom2D-Forever** where:

- **Client-to-Proxy ingress** goes directly from browsers to the VPS over HTTPS/WSS (`caddy -> 127.0.0.1:8788` / `127.0.0.1:8787`).
- **Proxy-to-Game-Server egress** from `d2df-bridge` is forced strictly through **Cloudflare WARP** via [`albrys-klanky/u-sing-box`](https://github.com/albrys-klanky/u-sing-box) (using credentials generated with [`albrys-klanky/u-vpnet`](https://github.com/albrys-klanky/u-vpnet)).
- A kernel-level **`nftables` fail-closed kill-switch** guarantees zero direct IP leaks (IPv4, IPv6, and UDP) if `u-sing-box` stops or WARP disconnects, and prevents the `d2df` user from reaching services bound to the VPS's own public IPs via Linux's `local` routing table.

## Files in This Directory

| File | Target Path on VPS | Purpose |
| --- | --- | --- |
| `u-sing-box.config.template.json` | `/etc/u-sing-box/config.json` (`0600`) | `u-sing-box` config creating TUN `warp0` (`include_uid`) and `"type": "awg"` WARP endpoint |
| `u-sing-box.service` | `/etc/systemd/system/u-sing-box.service` (`0644`) | Hardened systemd unit + `ip -4 rule pref 8000` for Reverse Tunnel UDP replies |
| `nftables-warp-killswitch.conf` | `/etc/nftables.conf` (`0644`) | Fail-closed IPv4/IPv6 `nftables` kill-switch for UID `d2df` (including self-IP drop) |
| `d2df-bridge.env.example` | `/etc/d2df-bridge.env` (`0600`) | Bridge environment template (no secrets) |
| `d2df-bridge-warp.service` | `/etc/systemd/system/d2df-bridge.service` (`0644`) | Hardened, fail-closed systemd unit bound to `u-sing-box.service` |
| `Caddyfile.proxy` | `/etc/caddy/Caddyfile` (`0644`) | Automatic TLS reverse proxy for `/health`, `/signal*`, `/bridge*`, and Pages redirect |
| `verify-server.sh` | Run directly on VPS via `sudo` | Automated verification script for services, routing, IPv4/IPv6/UDP WARP egress, self-IP block, and opt-in kill-switch test |

See also `deploy/d2df-signaling.service` for the WebRTC signaling server unit.

## Architecture

```text
Browser (GitHub Pages / PWA)
  |  HTTPS / WSS (443, TLS via Caddy)
  v
Caddy (proxy.example.com / proxy.example.com)
  |-- GET /health   --> 200 "ok"
  |-- /signal*      --> 127.0.0.1:8787 (d2df-signaling, user: d2df-sig)
  |-- /bridge*      --> 127.0.0.1:8788 (d2df-bridge,    user: d2df)
  `-- /*            --> 302 redirect to GitHub Pages frontend

Outbound from UID d2df (enforced by nftables table inet d2df_warp_killswitch):
  - dst <PUBLIC_IPV4> / <PUBLIC_IPV6>            --> DROP (blocks Linux `local` table bypass)
  - oifname "lo"                                 --> ACCEPT (Caddy <-> 127.0.0.1:8788)
  - oifname "warp0"                              --> ACCEPT (u-sing-box AWG -> Cloudflare WARP -> game servers)
  - oifname <WAN_IF> udp sport 25700-25799 est.  --> ACCEPT (policy rule pref 8000 -> Reverse Tunnel replies)
  - everything else from UID d2df                --> DROP (fail-closed kill-switch)
```

### Why Policy Rule `pref 8000` Is Required

For **Reverse Tunnel** mode (`open_tunnel`), native game clients connect inbound to the VPS's public IPv4 on UDP ports `25700-25799`. Because `u-sing-box` routes all traffic from UID `d2df` into `warp0` by default (`pref 9000–9004`), reply packets from `d2df-bridge` would otherwise leave via WARP with the wrong source IP and be dropped by the native client. `u-sing-box.service` installs:

```bash
ip -4 rule add pref 8000 from <PUBLIC_IPV4> ipproto udp sport 25700-25799 lookup main
```

Paired with the `nftables` rule allowing only `ct state established` outbound UDP replies on `sport 25700-25799`, native clients receive direct replies from the VPS address they connected to, while **all** outbound game-server proxy traffic (`open_proxy`) and any new outbound sockets from `d2df` are still strictly forced through Cloudflare WARP.

## 1. Prerequisites & System Users

Tested on Ubuntu 24.04 / 26.04 LTS (`x86_64`, 1 vCPU, 1 GB RAM is sufficient).

```bash
sudo apt-get update
sudo apt-get install -y caddy nodejs jq curl ca-certificates nftables iproute2

sudo useradd --system --no-create-home --shell /usr/sbin/nologin d2df
sudo useradd --system --no-create-home --shell /usr/sbin/nologin d2df-sig

id -u d2df   # record as <D2DF_UID>, e.g. 997
```

Identify your public interface and addresses:

```bash
ip route show default
ip -4 addr show scope global
ip -6 addr show scope global
```

## 2. Install Binaries & Signaling Server

Place the required executables in `/usr/local/bin/` (`0755`) and the signaling script in `/opt/`:

1. **`u-sing-box`** (built with `with_gvisor` and `with_awg` tags) from `albrys-klanky/u-sing-box` releases or CI artifacts -> `/usr/local/bin/u-sing-box`.
   Confirm build tags:
   ```bash
   /usr/local/bin/u-sing-box version
   ```
2. **`u-vpnet`** from `albrys-klanky/u-vpnet` releases -> `/usr/local/bin/u-vpnet`.
   Confirm version:
   ```bash
   /usr/local/bin/u-vpnet --version
   ```
3. **`d2df-bridge`** from `Web-Doom2D-Forever` releases or CI artifacts (or `cargo build --release` inside `bridge/`) -> `/usr/local/bin/d2df-bridge`.
4. **Signaling server**:
   ```bash
   sudo install -m 0644 scripts/signaling-server.mjs /opt/d2df-signaling-server.mjs
   ```

Verify SHA-256 checksums for every downloaded release/artifact before installing.

## 3. Generate Cloudflare WARP Config with `u-vpnet`

```bash
sudo install -d -m 0700 /etc/u-sing-box
sudo u-vpnet --state /etc/u-sing-box/network.json init --name d2df-warp
sudo u-vpnet --state /etc/u-sing-box/network.json server add proxy-vps \
  --host 127.0.0.1 --user root --fingerprint "SHA256:placeholder" --role exit
sudo u-vpnet --state /etc/u-sing-box/network.json outbound generate-warp proxy-vps d2df-warp --ipv6
sudo chmod 0600 /etc/u-sing-box/network.json
```

Inspect the generated `private_key`, IPv4/IPv6 addresses, endpoint host/port, peer `public_key`, and `reserved` array locally (do not commit them to git or paste them into public logs).

## 4. Configure `u-sing-box`

Copy `deploy/warp/u-sing-box.config.template.json` to `/etc/u-sing-box/config.json` with mode `0600` and replace:

- `include_uid`: `[<D2DF_UID>]`
- `private_key`: generated WARP private key from `/etc/u-sing-box/network.json`
- `address`: WARP IPv4 `/32` and IPv6 `/128`
- `peers[0].address`, `peers[0].port`, `peers[0].public_key`, `peers[0].reserved`

Validate syntax and schema before starting:

```bash
sudo chmod 0600 /etc/u-sing-box/config.json
sudo /usr/local/bin/u-sing-box check -c /etc/u-sing-box/config.json
```

Keep `ip_is_private: true -> reject` on `d2df-tun` as defense-in-depth alongside `D2DF_BRIDGE_ALLOW_PRIVATE=false`.

## 5. Configure `nftables` Kill-Switch

Install `deploy/warp/nftables-warp-killswitch.conf` to `/etc/nftables.conf` (`0644`), replacing `<D2DF_UID>`, `<WAN_IF>`, `<PUBLIC_IPV4>`, and `<PUBLIC_IPV6>`:

```bash
sudo install -m 0644 deploy/warp/nftables-warp-killswitch.conf /etc/nftables.conf
sudoedit /etc/nftables.conf
sudo nft -c -f /etc/nftables.conf
sudo systemctl enable --now nftables
```

> **Important:** `nftables.service` must be **enabled** and **active** so the kill-switch reloads automatically on reboot before `u-sing-box` and `d2df-bridge` start.

## 6. Configure Environment, Systemd Units, and Caddy

```bash
# 1. Bridge environment (fail-closed; no leading '-' on EnvironmentFile)
sudo install -m 0600 deploy/warp/d2df-bridge.env.example /etc/d2df-bridge.env
sudoedit /etc/d2df-bridge.env   # set D2DF_BRIDGE_PUBLIC_HOST & D2DF_BRIDGE_TUNNEL_BIND_IP

# 2. Systemd units
sudo install -m 0644 deploy/warp/u-sing-box.service /etc/systemd/system/u-sing-box.service
sudoedit /etc/systemd/system/u-sing-box.service  # replace <PUBLIC_IPV4>
sudo install -m 0644 deploy/warp/d2df-bridge-warp.service /etc/systemd/system/d2df-bridge.service
sudo install -m 0644 deploy/d2df-signaling.service /etc/systemd/system/d2df-signaling.service

# 3. Caddy reverse proxy (automatic Let's Encrypt TLS)
sudo install -m 0644 deploy/warp/Caddyfile.proxy /etc/caddy/Caddyfile
sudoedit /etc/caddy/Caddyfile  # replace <PROXY_DOMAIN> and <PAGES_URL>
sudo caddy validate --config /etc/caddy/Caddyfile

# 4. Enable and start all services
sudo systemctl daemon-reload
sudo systemctl enable --now u-sing-box d2df-bridge d2df-signaling caddy
```

If using a firewall outside `nftables` (or a cloud security group), allow inbound `TCP 80/443` (Caddy/ACME), `TCP 22` (SSH), and `UDP 25700-25799` (Reverse Tunnel). Do **not** expose `8787` or `8788` publicly.

## 7. Server Testing & Verification

### 7.1 Automated On-Server Check

Run the bundled verification script directly on the VPS:

```bash
sudo ./deploy/warp/verify-server.sh \
  --host proxy.example.com \
  --public-ipv4 203.0.113.10 \
  --public-ipv6 2001:db8::1
```

It validates:
1. All 5 units (`nftables`, `u-sing-box`, `d2df-bridge`, `d2df-signaling`, `caddy`) are `enabled` and `active`.
2. `warp0` TUN interface is up.
3. `ip -4 rule pref 8000` is active for UDP `sport 25700-25799`.
4. `nftables` kill-switch table contains self-IP drops, `lo`, `warp0`, `25700-25799`, and the catch-all drop counter.
5. `root` direct IPv4 egress reports `warp=off`.
6. `d2df` IPv4 and IPv6 egress report `warp=on` and differ from the VPS IP.
7. `d2df` UDP STUN egress (`stun.l.google.com:19302`) exits via Cloudflare WARP, not the VPS IP.
8. `d2df` is blocked from reaching the VPS's own public IPv4/IPv6 addresses.
9. `https://<host>/health` returns HTTP `200` with body `ok`.
10. No error-level journal entries exist for the 5 services in the current boot.

To also run the **fail-closed kill-switch test** (temporarily stops `u-sing-box`, asserts `d2df` egress fails and the `nftables` drop counter increments, then automatically restarts `u-sing-box` and `d2df-bridge` via `trap` and confirms recovery):

```bash
sudo ./deploy/warp/verify-server.sh \
  --host proxy.example.com \
  --public-ipv4 203.0.113.10 \
  --public-ipv6 2001:db8::1 \
  --test-killswitch
```

### 7.2 External End-to-End Tests (From a Remote Machine)

1. **HTTPS health & TLS**:
   ```bash
   curl -fsS -w '\nHTTP %{http_code}\n' https://proxy.example.com/health
   ```
2. **WebRTC signaling (`wss://<host>/signal`)**:
   Open a WebSocket and send `{"type":"create","room":"TEST01"}`; expect `{"type":"created","room":"TEST01","peerId":"..."}`.
3. **Bridge SSRF protection (`wss://<host>/bridge`)**:
   Send `{"type":"open_proxy","target_host":"127.0.0.1","target_port":25666}`; expect `{"type":"error","code":"target_blocked",...}`.
4. **Reverse Tunnel bidirectional ENet 1.3.x UDP test (`wss://<host>/bridge`)**:
   Send `{"type":"open_tunnel"}`; expect `tunnel_opened` with `public_host` and `public_port` (`25700-25799`). Send a 52-byte ENet 1.3.x `CONNECT` datagram (`0x8F 0xFF 0x00 0x2A 0x82 0xFF ...`) to `public_host:public_port`, confirm the 10-byte-framed binary message arrives over WebSocket, echo it back with swapped `src_port`/`dst_port`, and confirm the UDP socket receives the exact reply.
5. **Browser & crossplay E2E suites**:
   From the repository root:
   - Browser-to-browser P2P & singleplayer: `make -f Makefile.wasm test-browser-p2p`
   - Native server + bridge + browser live crossplay: `make -f Makefile.wasm test-live-crossplay` (requires native server binary and local bridge)

## 8. Reboot Persistence Verification

After provisioning or changing firewall/systemd units, reboot the VPS and confirm automatic recovery:

```bash
cat /proc/sys/kernel/random/boot_id   # save pre-reboot boot ID
sudo systemctl reboot
```

Once SSH reconnects:

```bash
cat /proc/sys/kernel/random/boot_id   # must be a new boot ID
sudo ./deploy/warp/verify-server.sh \
  --host proxy.example.com \
  --public-ipv4 203.0.113.10 \
  --public-ipv6 2001:db8::1
```

Confirm all checks pass with zero boot-time errors in `journalctl -b -p err`.

## 9. Troubleshooting

- **`d2df` reaches the VPS's own public IP**: Ensure `meta skuid <D2DF_UID> ip daddr <PUBLIC_IPV4> counter drop` and the IPv6 equivalent appear **before** `oifname "lo" accept` in `/etc/nftables.conf`, because Linux routes local public IPs through `table local`.
- **Reverse Tunnel UDP packets reach WebSocket, but native client gets no reply**: Verify `ip -4 rule show` includes `pref 8000` for `from <PUBLIC_IPV4> ipproto udp sport 25700-25799 lookup main`, and verify `nft list table inet d2df_warp_killswitch` includes the `enp3s0` / `<WAN_IF>` `ct state established accept` rule.
- **`u-sing-box` rejects `"type": "awg"`**: Confirm `u-sing-box version` includes the `with_awg` build tag.
- **`nftables` rules disappear after reboot**: Confirm `systemctl is-enabled nftables` returns `enabled` and `sudo nft -c -f /etc/nftables.conf` succeeds.
- **`d2df-bridge` refuses to start**: Because `EnvironmentFile=/etc/d2df-bridge.env` has no leading `-`, systemd fails closed if the file is missing or unreadable. Also check `systemctl status u-sing-box` because `d2df-bridge.service` declares `Requires=u-sing-box.service`.
