# Windows Application-Server Deployment Guide

## Prerequisites on a Windows PC
- Windows 10/11
- `git` and `winget` (built into modern Windows). If missing:
  ```powershell
  winget install -e --id Git.Git
  winget install -e --id Microsoft.DesktopAppInstaller
  ```
- No admin rights required for the user-level tasks the installer registers.

## What "perfect server" means here
- **Always on + run on startup**: a 15-minute watchdog Task Scheduler task (no
  admin needed) plus a per-user autostart entry keep the API running. Run the
  installer from an **elevated** PowerShell and it also registers boot + logon
  tasks. No PM2 dependency on Windows.
- **Native deps verified**: `better-sqlite3` and `bcrypt` are loaded-tested after
  `npm install`. npm 11+ blocks dependency install scripts by default, so the
  installer auto-approves and rebuilds them when they were skipped.
- **Shutdown / battery warning**: the embedded power guard
  (`src/services/powerGuard.ts`) fires an OS desktop toast + a log line when a
  laptop runs on battery (unplugged) and again when the OS is shutting down,
  so you are warned before the server stops.
- **Reachable from anywhere**: the installer offers Tailscale so the API is
  served at a stable `http://100.x.x.x:3001` (no port-forwarding, no public
  exposure).

## One-Click Setup (recommended)

Everything in one line - downloads ONLY the `avocado-stock-server` subtree,
installs Node LTS, creates a fresh `.env` + data dir, installs dependencies,
writes the launcher, registers the boot + watchdog tasks, starts the server,
then sets up Tailscale:

```powershell
powershell -ExecutionPolicy Bypass -Command "iwr -UseBasicParsing https://raw.githubusercontent.com/skastudiodev/avocado-stock-manager/master/avocado-stock-server/install-windows.ps1 | iex"
```

Or, after cloning just the server folder, run the wrapper:

```powershell
cd avocado-stock-server
install-windows.cmd
```

It ends by printing your local URL and your Tailscale URL - enter either into
the client app (First-Run Wizard -> manual entry -> `http://<that-ip>:3001`).

Skip the Tailscale step if you only need LAN access:

```powershell
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1 -SkipTailscale
```

## Manual Steps (if you prefer)

### 1. Get the server files (subtree only)
```powershell
cd ~
git clone --depth 1 --filter=blob:none --sparse -b master `
  https://github.com/skastudiodev/avocado-stock-manager.git avocado-stock-manager
cd avocado-stock-manager
git sparse-checkout set avocado-stock-server
cd avocado-stock-server
```

### 2. Install Node LTS (if missing)
```powershell
winget install -e --id OpenJS.NodeJS.LTS
# open a NEW terminal, then verify:
node --version   # should be v20+
npm --version
```

### 3. Create `.env` + data dir
```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\avocado-data\backups" | Out-Null
# Generate a 64-char secret:
$secret = -join ((1..64) | ForEach-Object { [char][int](Get-Random -Min 33 -Max 126) })
@"
PORT=3001
HOST=0.0.0.0
DB_PATH=$env:USERPROFILE\avocado-data\avocado-stock.db
JWT_SECRET=$secret
JWT_EXPIRES_IN=24h
CORS_ORIGIN=*
NODE_ENV=production
BACKUP_DIR=$env:USERPROFILE\avocado-data\backups
BACKUP_RETENTION_DAYS=30
"@ | Set-Content .\.env -Encoding ASCII
```

### 4. Install dependencies and run
```powershell
npm install
# run in foreground to test:
node_modules\.bin\tsx src\main.ts
# expect: [API] Server listening on http://0.0.0.0:3001
```

### 5. Always-on + run on startup (Task Scheduler)
This is exactly what `install-windows.ps1` does:

| Item | Trigger | Needs admin? | Job |
|------|---------|--------------|-----|
| `AvocadoStockServer_boot` | At startup | **Yes** | run the idempotent launcher `%USERPROFILE%\avocado-data\run-server.ps1` |
| `AvocadoStockServer_boot_logon` | At logon | **Yes** | same launcher |
| `AvocadoStockServer_watchdog` | `-Once` today 00:00, repeating every 15 min | No | same launcher; restarts the API only if `/health` is down |
| `HKCU\...\Run` entry `AvocadoStockServer` | At sign-in | No | same launcher (fallback when the boot/logon tasks are refused) |

Creating a **boot or logon** task requires elevated rights — a standard account
gets `Access is denied`, so the installer automatically falls back to the HKCU
Run key (or a Startup shortcut) and tells you which mechanism it used. To also
get the boot task, re-run the installer once from an elevated PowerShell.

The launcher is **idempotent**: it probes `http://127.0.0.1:3001/health` first
and starts the server detached only when it is not already up, so the watchdog
never doubles the process. It writes its own status to
`%USERPROFILE%\avocado-data\launcher.log` (the server log is held open by the
server itself).

```powershell
# Verify the tasks exist:
schtasks /Query /TN AvocadoStockServer_watchdog /FO LIST
schtasks /Query /TN AvocadoStockServer_boot /FO LIST   # only when registered

# Start now / view logs:
powershell -NoProfile -File "$env:USERPROFILE\avocado-data\run-server.ps1"
Get-Content "$env:USERPROFILE\avocado-data\server.log" -Tail 50
Get-Content "$env:USERPROFILE\avocado-data\launcher.log" -Tail 20

# Stop the server (kills whatever is listening on the API port):
$port = 3001
Get-NetTCPConnection -LocalPort $port -State Listen |
  ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
```

## Remote Access - "Static IP from Anywhere"

### Option A: Tailscale (Easiest, Free, Secure) - RECOMMENDED
```powershell
winget install -e --id Tailscale.Tailscale
tailscale up          # sign in with the same account on every device
tailscale ip -4       # note the 100.x.x.x
```
In each client app, enter the server URL: `http://<100.x.x.x>:3001`.

### Option B: Cloudflare Tunnel (free, HTTPS, custom domain)
```powershell
winget install -e --id Cloudflare.cloudflared
cloudflared tunnel login
cloudflared tunnel create avocado-stock
# configure ~/.cloudflared/config.yml ingress -> http://localhost:3001
cloudflared service install
```

### Option C: LAN only (no tunnel)
If all clients are on the same network, just use the LAN IP:
`http://<this-pc-lan-ip>:3001`.

## Verify Everything Works
```powershell
# Health check
Invoke-WebRequest http://localhost:3001/health | Select-Object -ExpandProperty Content

# Login test
Invoke-RestMethod -Method Post http://localhost:3001/api/auth/login `
  -Body '{"username":"admin","password":"admin123"}' `
  -ContentType application/json
```

## Troubleshooting

| Issue | Fix |
|-------|-----|
| `fatal: couldn't find remote ref main` | the repo's default branch is **`master`** — re-run the installer (it auto-detects the remote default) or pass `-Branch master` |
| `npm error ... better-sqlite3 ... gyp ERR!` / `C++20 or later required` | npm skipped the native build, or the Node/VC++ pair is unsupported. Run `npm install-scripts approve better-sqlite3 bcrypt && npm rebuild better-sqlite3 bcrypt`; if it still fails, install Node 22 LTS (`winget install -e --id OpenJS.NodeJS.LTS`) or the VC++ build tools |
| `A parameter cannot be found that matches parameter name 'AllowStartOnDemand'` | fixed — Windows PowerShell 5.1 has no such parameter (demand start is implicit); retries use `-RestartCount`/`-RestartInterval` |
| `Access is denied` registering the boot/logon task | expected without admin: the installer falls back to the HKCU Run autostart. Re-run from an elevated PowerShell to also get the boot task |
| `'E:\Avocado' is not recognized...` in `server.log` | old launcher (broke on the space in the path) — re-run the installer to regenerate `run-server.ps1` |
| "Server not responding yet" | `Get-Content ~\avocado-data\server.log -Tail 50` and `Get-Content ~\avocado-data\launcher.log -Tail 20` |
| Port already in use | Change `PORT` in `.env`, restart; find the process: `Get-NetTCPConnection -LocalPort 3001 -State Listen` |
| CORS error in app | set `CORS_ORIGIN` to the exact client origin(s) |
| JWT expired | re-login (24h expiry) |
| Tailscale not reachable | `tailscale up` signed in on both ends; firewall off |
| Watchdog not registered | re-run `install-windows.ps1` |

## Updating
```powershell
cd ~\avocado-stock-manager
git fetch --depth 1 origin master
git sparse-checkout set avocado-stock-server
git checkout master
cd avocado-stock-server
npm install
# stop the running instance, then restart so the new code loads:
Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue |
  ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
powershell -NoProfile -File "$env:USERPROFILE\avocado-data\run-server.ps1"
```
