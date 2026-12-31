# 🥑 Avocado Stock Manager

A **client–server stock management desktop app** for a single head-office operator managing imported avocados across Indian branches and cold storage/warehouse locations.

## Architecture

| Component | Tech |
|-----------|------|
| **Server** | Fastify + `better-sqlite3` (WAL mode) + JWT/bcrypt, port 3001 |
| **Client** | Electron + React 18 + Tailwind (packaged as Windows `.exe`) |
| **Remote access** | Tailscale (free, no port-forwarding), Cloudflare Tunnel, or LAN IP |
| **Data** | SQLite database on the Linux server; automatic timestamped backups (30 retained) |

> **GitHub visitors:** the server repo (`avocado-stock-server/`) is its own git project — clone it separately, then the client repo (`avocado-stock-manager/`). The one‑command installers automate the merge.

## Quick start (Windows)

```powershell
# One‑command installer (downloads only the server subtree, installs Node LTS,
# creates .env + data dir, installs deps, writes the launcher, registers a
# per‑user autostart, and a 15‑min watchdog task)
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1 -SkipGitUpdate -SkipTailscale

# Or, after cloning the server folder manually:
cd avocado-stock-server
install-windows.cmd

# Then open the client app — it will guide you through the First‑Run Wizard
# to point at `http://127.0.0.1:3001` (or your Tailscale IP).
```

```powershell
# Login
username: admin
password: admin123   (change it immediately in the app!)

# Roles
ADMIN   — full access (users, masters, all records)
OPERATOR — own records only, 3‑day edit window, no user mgmt
VIEWER  — read‑only dashboards
```

## Quick start (Linux)

```bash
# One‑command installer (detects the repo's default branch = master)
bash .\install-linux.sh

# Or step‑by‑step:
bash setup-linux.sh    # installs Node, build tools, PM2, .env, PM2 startup
# Then: pm2 status    # verify it's running

# Open the Windows client → First‑Run Wizard → `http://127.0.0.1:3001`
```

## Core features

- **Base unit = pieces (pcs)** — conversions `4kg Box × count`, `10kg Crate × count × 2.5`
- **Counts 10–38 + MIX** — configurable in Masters (1–999 custom counts)
- **Brand + unique Container ID** per shipment (duplicate‑ID warning)
- **MT GRN reconciliation** — `received + QC loss + returned = dispatched` enforced; returns re‑enter as `MIX`
- **3‑day edit window** on sales & wastage (only owner + admin can edit after day 3)
- **Auto‑backup** before every mutation (last 30) + reconciliation check on the Backups tab
- **Multi‑filter dashboard** + one‑click **`.xlsx`** export (SheetJS)
- **Password policy** — bcrypt‑hashed, 24h JWT, re‑login after day 3
- **3‑role access** (ADMIN / OPERATOR / VIEWER) with role‑gated navigation

## Remote access (no port‑forwarding)

- **Tailscale** (recommended) — `tailscale up`, then use the `100.x.x.x:3001` URL in the client.
- **Cloudflare Tunnel** — `cloudflared tunnel create avocado-stock`, then expose to HTTPS/custom domain.
- **LAN only** — use the server's local IP: `http://192.168.x.x:3001`.

## Windows installer details

| Item | What it does |
|------|-------------|
| `install-windows.ps1` | Full one‑command setup; auto‑detects repo branch (`master`), checks native addons (`better-sqlite3`, `bcrypt`), writes idempotent launcher, registers a 15‑min watchdog task (no admin needed) and a per‑user HKCU Run key (admin‑only boot/logon tasks require elevated PowerShell). |
| `launcher-template.ps1` | The template the installer copies to `%USERPROFILE%\avocado-data\run-server.ps1`. Handles quoting for paths with spaces (`Avocado Stock Manager`). |
| `install-windows.cmd` | Thin wrapper: `powershell -NoProfile -ExecutionPolicy Bypass -File .\install-windows.ps1`. |

## Linux installer details

| Item | What it does |
|------|-------------|
| `install-linux.sh` / `setup-linux.sh` | Installs Node 22 LTS, `build-essential`/`python3` (for native addons), PM2 user‑level, creates `.env`, runs `npm ci`, verifies native modules load, starts PM2, registers PM2 for boot. |
| Handles `AVOCADO_SKIP_GIT_UPDATE` — if you already have the server folder on disk, skip the git clone/fetch entirely. |
| Node 20+ required — `better-sqlite3` 12.x publishes prebuilts for Node 20 and 22–26 only. |

## Git & releases

- This repo’s default branch is **`master`** (not `main`).
- The **client** and **server** are separate git projects; the one‑command installers handle cloning just the `avocado-stock-server` subtree.
- Releases are published from a `v*` tag (current release: **`v1.2.3`**). GitHub Actions build both Windows `.exe` installers, publish them to the tag's release and rewrite the `latest.json` update manifest.
- Client, server and gateway/tray always share one version. Bump them together before tagging:

  ```bash
  npm version 1.2.3 --no-git-tag-version
  npm --prefix avocado-stock-server version 1.2.3 --no-git-tag-version
  npm --prefix avocado-stock-server/tray version 1.2.3 --no-git-tag-version
  # plus the duplicated version in avocado-stock-server/electron-builder.server.json
  node scripts/check-versions.cjs --tag v1.2.3   # CI runs this too
  git tag v1.2.3 && git push origin v1.2.3
  ```

## Need help?

- Open an [issue](https://github.com/skastudiodev/avocado-stock-manager/issues) on GitHub.
- Check the **Backups tab** in the app for the reconciliation check (`Σ movements = inventory pcs`).
- The server logs are at `%USERPROFILE%\avocado-data\server.log`; the launcher writes its own status to `launcher.log`.

---

Open-source, built by [skastudiodev](https://github.com/skastudiodev). Support the project: [☕ Buy me a coffee](https://buymeacoffee.com/skastudio)
