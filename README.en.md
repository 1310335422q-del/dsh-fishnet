<!-- [![CI](https://example.invalid/dsh-fishnet/actions/workflows/ci.yml/badge.svg)](https://example.invalid/dsh-fishnet/actions/workflows/ci.yml) -->

# dsh-fishnet (plugin)

**Requires DeepSeek Harness ≥0.3.0-rc.4.** [中文文档](./README.md)

LAN device control plane for DeepSeek Harness: DSH instances on the same local network discover each other, pair, and expose their capabilities. Since 0.9 it is more than "remote commands + files" — it provides the primitives of an agent-native device control plane: **Jobs / Streams / Binary transfer / HTTP proxy**; 0.11 added **workspace directory sync**; 0.15 added a general network control plane with device enrollment, peer caching, transport routing, and an optional WebSocket relay; 0.17 adds **QR-code pairing invites, popup confirmation, an MCP bridge, batch fan-out, and an SSE event stream**.

This is not an SSH wrapper: it is a control plane designed for agents. Discovery, pairing, roles, and signing are built in; every capability is an agent tool with explicit scopes, not a shell session.

## Install

```bash
# Option 1: npm (recommended)
dsh plugin --profile web add dsh-fishnet

# Option 2: install a pinned version straight from GitHub (no npm account needed)
dsh plugin --profile web add github:1310335422q-del/dsh-fishnet#v0.17.0

# Option 3: local tarball
dsh plugin --profile web add file:./dsh-fishnet-0.17.0.tgz
```

Restart the profile afterwards; other DSH instances on the LAN install the same way and discover each other automatically.

## Standalone node (join without DSH)

Since 0.18 the fishnet connection layer lives in a standalone resident process (`fishnetd`) that runs **without DSH**: build the self-contained tarball with `node tools/make-standalone.mjs`, copy `dist/fishnet-node-<version>.tgz` to another PC on the LAN (USB / WeChat / scp), extract it and run `bash start.sh` (Windows: double-click `start.bat`) — no DSH install needed to join the network. The peer opens http://127.0.0.1:39700/ui to approve pairing requests and show/scan QR invites. Standalone nodes default to the `operator` role (no raw exec); the trust table and audit stay local at `~/.dsh/fishnet`. Machines that already have the `dsh-fishnet` package can also just run `npx dsh-fishnet-node`.

See [docs/standalone.md](./docs/standalone.md) for the full guide (Chinese) and [docs/standalone.en.md](./docs/standalone.en.md) for an English summary.

## Ephemeral lobby (join by short code)

Join-by-short-code **ephemeral collaboration sessions**: the host creates a **6-character lobby code**, anyone types the code to join while it lasts, and when the lobby closes (or its TTL expires) every ephemeral credential evaporates with zero residue on disk. A lobby is RAM-only temporary trust, fully isolated from long-term pairing, with least-privilege scopes (default `status`/`http`, optional `stream`; exec/file/Job are never available). Typical use: casual online gaming with friends; also handy for temporarily letting a colleague in to check status or reach one local demo service. Three entry points: the "临时大厅" card in the DSH panel, the local management page at `http://127.0.0.1:39700/ui`, and the agent tools `fishnet_lobby_create / lobby_join / lobby_status / lobby_close`.

```
# Agent tools (the LLM runs the lobby for you)
fishnet_lobby_create({ name: "Board game night" })   # → code, e.g. "K7QX2M"
fishnet_lobby_status()                               # member list (3s refresh)
fishnet_lobby_close()                                # close: all credentials vanish

# Management page / panel (loopback only)
POST /ui/lobby-create   { name?, ttlMin?, scopes? }
POST /ui/lobby-join     { code, host? }              # host is optional: fill manually across subnets
POST /ui/lobby-close / POST /ui/lobby-leave
```

Standalone-node flow: after a friend extracts the self-contained package and double-clicks the start script, they type the 6-character code in the welcome entry to join (built into the start script from 0.18.0-rc.2; on rc.1 use the management page). For scopes, lifecycle, brute-force limits and cross-subnet notes, see [docs/lobby.md](./docs/lobby.md) (Chinese).

## Cross-network LAN lobby (one generic Windows package)

No per-person packages: a machine with a public entry point acts as the **session server**, and `tools/make-session-batch.mjs --home --server=...` produces **one generic Windows package per server** that can be copied to anyone. Recipients extract it and double-click `start-session.bat`; the client automatically connects to the server and joins **the same LAN lobby** — no room code, no input required. Everyone who connects to the same server during the same period gets into the same lobby.

- One person alone: the lobby is kept for 10 minutes. If a second person joins within that window, it auto-activates and persists.
- Two or more people: the lobby stays up indefinitely; more friends can join at any time by running the same package. It ends when the last member leaves or the admin closes it.
- Ephemeral by design: the ZeroTier network is deleted and all lobby credentials evaporate; nothing is written to disk.

```
Generate the single generic package → share it with anyone → double-click start-session.bat
  → 1 person waits (10-minute grace) → 2nd person auto-opens the lobby (vLAN + fishnet lobby)
  → 2+ members keep it up; join any time → last leave / admin close → gone
```

On the public side, clients only need outbound HTTPS — no public IP or inbound ports. Scopes (default `status`/`http`), rate limits and auditing follow the ephemeral lobby. The older per-seat mode with room codes (`--code` / `--names`) remains supported. See [docs/windows-session.md](./docs/windows-session.md) (Chinese) for the full guide.

## Neighbor & doctor (0.21)

Human-facing LAN views: declare directories in `shares` and paired peers can browse them from the "Network Neighbor" card (reuses the existing pairing + file.read chain; undeclared = not visible). `fishnet_doctor` runs a read-only network check (peer reachability, clock skew, UDP broadcast loopback, ZeroTier controller) and prints a Chinese report with fix hints.

## Device directory registry (0.22)

Remote tasks no longer have to hunt for the working directory: declare short names in the peer's `dirs` config (or `<root>/.fishnet/dirs.json`), the controller passively records absolute paths returned by every call into a local ledger, and tools accept `cwd="~alias/sub"` / `@latest` — aliases are resolved on the peer, absolute paths are not exposed by default and never sent in UDP announcements. `fishnet_dirs` lists/refreshes/remembers/forgets entries; unknown aliases come back as a candidate list instead of a hard error. See [docs/dirs.md](./docs/dirs.md).

## Capabilities



| Capability | Tool | Notes |
|---|---|---|
| Discovery | `fishnet_peers` | UDP broadcast, shows RTT and capabilities |
| Pairing | `fishnet_pair` / `fishnet_pair_accept` / `fishnet_pair_invite` | 6-digit code, popup confirm on the peer, QR / paste invites; new pairs default to the `operator` role |
| **One-click client** | `fishnet_client_build` | Generates Linux/macOS shell and double-clickable Windows BAT; verifies server identity, installs, and pairs DSH or standalone clients |
| Short commands | `fishnet_exec` | Synchronous, ≤900s, output auto-decoded UTF-8/GBK |
| Long jobs | `fishnet_run` / `fishnet_job` | Start a job and get a jobId immediately; status/logs (cursor)/stop/list |
| Event streams | `fishnet_stream_append` / `fishnet_stream_read` | append-only JSONL, seq cursor, up to 25s long polling |
| Binary | `fishnet_file_get` / `fishnet_file_put` | base64 chunks, 256KB/chunk, sha256 verified |
| **Single-file copy** | `fishnet_file_copy` | Copy by path (≤16 MiB); no payload in model context, no overwrite |
| **Workspace sync** | `fishnet_ws_sync` | manifest diff + bidirectional increment, conflicts kept as two files, deletable sync is opt-in |
| Loopback HTTP | `fishnet_http` | proxies only allowlisted 127.0.0.1 ports/paths |
| Files | `fishnet_read/write/list` | text, confined to the root |
| Ops | `fishnet_status` / `fishnet_audit` / `fishnet_unpair` / `fishnet_push_plugin` | status, audit, unpair, plugin push |

## Single-file copy

Use `fishnet_file_copy` with `{ peer, direction: "push", localPath: "/home/me/fishnet/report.pdf", remotePath: "inbox/report.pdf" }`. Use `pull` for the reverse direction without swapping parameter names. Both Fishnet nodes must support the copy protocol. Each path is confined to its own node's configured root, and the destination parent must already exist and support hard links. The target becomes visible only after SHA-256 verification; existing targets are never overwritten. SSH-only peers are not supported.

## 0.17 highlights

### QR / invite pairing

Skip the 6-digit code entirely, in three steps:

1. **Create an invite**: click "Create invite" on the admin page, or call `fishnet_pair_invite` (with optional `minutes`, `role`, `host`). It returns an invite URL (`http://…`, with QR SVG) and a `fishnet://` URI.
2. **Scan or paste on the peer**: paste into the admin page's "join with peer invite" box, or scan the QR code with a phone (BarcodeDetector camera scanning is supported on mobile); the public invite page completes the join automatically.
3. **Automatic pairing**: the peer's `POST /fishnet/pair/join` validates the token and writes trust; both sides can operate each other without typing a code.

Security properties: the token is a 32-character random string, single-use, expiring after 5 minutes by default; new pairs default to the `operator` role; join goes through the same trust and signing model as code pairing, so it never bypasses role limits. A mask popup appears on the peer for incoming pairing requests (allow / reject / later), with the pending-request poll interval shortened to 3s.

### One-click client generation

For a DSH profile that does not yet have Fishnet, call:

```text
fishnet_client_build({ flavor: "dsh", role: "operator", minutes: 30, profile: "web", baseUrl: "https://fishnet.example.com" })
```

The server creates a Linux/macOS `.sh` and a Windows double-clickable `.bat`. Both links share one single-use token—run only one. `operator` is the default; `admin` grants broader remote operations. Script/download TTL defaults to 30 minutes. Optional `deviceTtlDays` (1–365) automatically removes the trust later; omitted/0 means permanent. `baseUrl` must be an HTTP(S) origin with no path or credentials; it lets a TLS reverse proxy provide HTTPS URLs for both the artifact download and join. Without it, `host` or the detected LAN address is used. Standalone flavor requires `release.json.standalone` to point at the separate `fishnet-node-<version>.tgz` archive built by `node tools/make-standalone.mjs --out dist`.

The embedded package is SHA-256 checked before joining; the server's signed Ed25519 proof pins the expected Fishnet/network identity and binds the join to a nonce and one-time token. The generated script contains the bearer token: only deliver it to the intended device. Use valid TLS for untrusted networks; default HTTP is for a trusted LAN or encrypted tunnel. See [docs/client-bootstrap.md](./docs/client-bootstrap.md) and [docs/standalone.md](./docs/standalone.md).

### MCP bridge

A zero-dependency stdio MCP server (`bin/mcp-server.mjs`) lets Claude Code, Cursor, and other MCP clients drive paired devices directly. See [docs/mcp.md](./docs/mcp.md).

### Batch fan-out

`fishnet_fanout` runs one command against N devices concurrently (default concurrency 4) and aggregates `exec`/`ping` results. See [docs/fanout.md](./docs/fanout.md).

### SSE event stream

`/fishnet/stream/events` pushes panel events with cursor-based resume and a 15s heartbeat; the web panel shows real-time event cards. See [docs/sse.md](./docs/sse.md).

## Workspace sync (0.11)

Sync any directory with one command; neither side needs an extra service:

```
fishnet_ws_sync({ peer: "1e4338fa-…", localRoot: "C:/work/sync", remoteDir: "/root/work/sync", dry: true })
→ ↑2 ↓1 skipped 5 conflicts 0 deletes 0
```

- Fetch the peer manifest first (`GET /fishnet/ws/manifest`, sha256 included), then decide per file: one-sided → push/pull, same size+sha → skip, differing → compare mtime.
- Real conflicts never overwrite: the newer copy becomes the main file and the older one is kept as `<name>.conflict-<local|remote>-<ts>`.
- `deleteMissing: true` removes extra files on the peer (off by default); `dry: true` only plans.
- Skips `node_modules/.git/__pycache__/.venv/dist/build/.next/target/.cache` by default.
- Limits: 16MB per file, 256KB per chunk, manifest capped at 20000 entries by default.

## Protocol (v2)

- **Discovery**: UDP broadcast (default port 39700) every 5 seconds; `hello` carries `proto:2` and `caps` (including `job/stream/file/http/scopes/encoding`).
- **Service**: HTTP, ports allocated from the configured value upward; the transport is bundled, bypassing DSH Mobile's Basic-auth hook.
- **Signing**:
  - v2: `x-fishnet-ts` + `x-fishnet-nonce`, `x-fishnet-key-v2 = HMAC(key, ts + "\n" + nonce + "\n" + body)`; 120s clock window + nonce dedup.
  - v1: `x-fishnet-key = HMAC(key, body)`, transitional compat; with `requireV2ForWrite=true` write endpoints enforce v2.
- **Roles**:
  - `operator` (default for new pairs): Jobs, Streams, Files, HTTP; no raw exec.
  - `admin`: all of the above + exec, unrestricted fs, unpair. Legacy pairs migrate to admin.
- **Invites**: `POST /fishnet/pair/join` (public, single-use token) and `GET /fishnet/invite/:token` (public invite page).

## Configuration

```yaml
- id: fishnet
  config:
    servicePort: 39700
    discoveryPort: 39700
    root: ''                 # file-tool sandbox root; empty means workspace
    daemonMode: false        # true keeps the connection layer resident in fishnetd (note: disables session sync)
    defaultRole: operator    # default role for new pairs
    requireV2ForWrite: false # set true once both ends are upgraded
    replayWindowMs: 120000
    ratePerMin: 120
    maxJobs: 8
    jobLogBytes: 4194304
    streamBytes: 8388608
    fileBytes: 16777216
    maxBodyBytes: 4194304
    jobs:                    # job command catalog: operator can only start by name
      mydaemon:
        cmd: "python /opt/myapp/server.py"
        cwd: "/opt/myapp"
        timeoutSec: 0
    httpAllow:               # loopback HTTP proxy allowlist
      - { port: 8795, prefixes: ["/health", "/myapp/api"] }
      - { port: 18790, prefixes: ["/state", "/events", "/look"] }
    network:
      enabled: false         # join the unified fishnet network
      networkId: default
      controllerUrls: []     # e.g. ["https://fishnet.example.com"]
      relayUrls: []          # e.g. ["wss://fishnet.example.com/v1/relay"]
      identityFile: ''       # empty uses DSH_HOME/fishnet/network-identity.json
      preferDirect: true     # LAN/static addresses first, relay as cross-network fallback
      allowRelay: true
      heartbeatMs: 10000
      peerRefreshMs: 30000
```

## Joining the unified network

Devices with the plugin installed can use:

```text
fishnet_network_status
fishnet_network_join({ code: "one-time join code", name: "my device" })
fishnet_network_enroll_status
fishnet_network_refresh
fishnet_network_peers
```

Once the control plane approves a device, the plugin stores membership and peer credentials under DSH_HOME/fishnet; legacy LAN/SSH peers keep working. Network mode is off by default; configure `controllerUrls` before enabling it, and `relayUrls` for cross-network devices.

## Upgrade automation

The existing `fishnet_update` supports check / chunked download / SHA256 / optional Ed25519 verification; the newer `fishnet_release_apply` adds explicit restart and post-upgrade version health checks to the same flow. No downgrade, no restart by default. `restart: true` is only allowed after `release.restartCommand` is configured; canary first, then batch rollout.

## Security boundaries

- Pairing equals remote capability; `admin` is a remote shell in effect. Only trust known devices; don't enable on guest networks without a VPN.
- File tools are confined to `root`; `exec/job` `cwd` is also confined, but the command itself can `cd` elsewhere — a known boundary of admin.
- Operator jobs can only start entries from the `jobs` catalog, never an arbitrary `cmd`.
- The HTTP proxy only allows `127.0.0.1` + port/path allowlists; no CONNECT/SOCKS.
- Streams are best-effort; use Jobs for reliability. Job logs truncate at 4MB by default, Stream rolls at 8MB, File is capped at 16MB.

## Development

```bash
npm test
```

Test coverage: encoding, binary chunking/resume/bounds, stream cursors/long polling/roll-over, job start/logs/stop, v2 replay/clock/roles, HTTP allowlists, features, and tool/route assembly in `index.js`.

## Boundaries

- LAN only; no NAT traversal, no remote desktop/screen streaming.
- Runs in-process; with `daemonMode=true` the connection layer lives in a resident `fishnetd`, so plugin reloads don't drop connections.
- Legacy peers (0.8.x) lack the 0.9 capabilities: new tools report "peer not supported" clearly; exec/fs still work.
