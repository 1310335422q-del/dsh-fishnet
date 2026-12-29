# Standalone node package (join without DSH)

> New in 0.18.0-rc.1. For PCs that should join the LAN fishnet network **without installing DSH** — e.g. a family member's Windows desktop.

The full documentation is [docs/standalone.md](./standalone.md) (Chinese). Summary:

- **What it is**: the connection layer now lives in a standalone resident process `fishnetd` that owns device identity, trust table, UDP discovery, HTTP service, pairing, transfers, and audit — with **no DSH dependency**. It is packaged self-contained and shipped to any PC.
- **Three ways to get it**:
  1. `node tools/make-standalone.mjs` on a machine that has the plugin → `dist/fishnet-node-<version>.tgz`; copy it over (USB / WeChat / scp), extract, and run the start script.
  2. `npx dsh-fishnet-node` on machines that already have the `dsh-fishnet` package.
  3. Build from source with the same `make-standalone` script.
- **Run on the peer**: Linux/macOS `bash start.sh`; Windows double-click `start.bat`. The node appears in `fishnet_peers`, the controller sends a `fishnet_pair` request, and the peer opens **http://127.0.0.1:39700/ui** to approve it or show/scan a QR invite. Stopping the script leaves the network.
- **Security**: remote peers default to the `operator` role (no raw exec); trust table and audit stay local at `~/.dsh/fishnet`; `/ui` can unpair; the `/ui` panel listens on loopback only.
- **Config**: `daemon-config.json` fields `displayName` / `defaultRole` / `root` / `servicePort` / `jobs` whitelist are documented in the Chinese doc.
- **FAQ**: firewall needs UDP + TCP 39700; plugin and standalone forms can coexist but not on the same machine; unpair via `/ui` or stop the process.
