# Linux Server Deployment Guide

## Prerequisites on Linux Laptop
- Ubuntu 22.04+ / Debian 12+ / any modern Linux
- Node.js 20+ (LTS recommended)
- Git
- Build tools + Python (needed to compile the `better-sqlite3` / `bcrypt` native addons at install time)

```bash
# Install build tools (required once)
sudo apt-get install -y build-essential python3

# Install Node.js 20 LTS
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs git

# Verify
node --version   # Should show v20.x.x
npm --version
```

## ⚡ One-Command Install (recommended, downloads only the server)

A single line that fetches ONLY the `avocado-stock-server` subtree from GitHub
and does the whole setup (Node, PM2, `.env`, boot persistence, and a Tailscale
prompt for anywhere access):

```bash
curl -fsSL https://raw.githubusercontent.com/skastudiodev/avocado-stock-manager/master/avocado-stock-server/install-linux.sh | bash
```

> **Note:** this repo's default branch is `master` (not `main`). The installer
> auto-detects the remote default branch; you can force one with
> `AVOCADO_BRANCH=<name>` (e.g. `AVOCADO_BRANCH=master`). If you get native build
> errors, make sure `build-essential` and `python3` are installed (see
> prerequisites) — `better-sqlite3` 12.x and `bcrypt` 6.x compile their addons at
> install time.

> Windows equivalent: see [`DEPLOY_WINDOWS.md`](DEPLOY_WINDOWS.md) — a one-line
> `iwr | iex` installer that uses a native Task Scheduler boot + watchdog task
> (no PM2) and ends with the same Tailscale prompt.

## ⚡ One-Click Setup (from a local clone, alternative)

Everything in one script: installs Node 20 + user-level PM2, creates the data
dir, generates a `.env` with a fresh JWT secret, runs `npm ci`, starts the API
under PM2, and registers it for boot.

```bash
cd ~/avocado-stock-manager/avocado-stock-server   # (or wherever you cloned)

# Make sure build tools are present (native addons compile on install)
sudo apt-get install -y build-essential python3

# Run the installer script
bash setup-linux.sh
```

It ends with your API URL — enter that in the Windows app
(First-Run Wizard → manual entry → `http://<that-ip>:3001`).

Manual steps, if you prefer to do each piece by hand:

## 1. Clone & Setup Server

```bash
# Clone your repo (default branch is `master`)
cd ~
git clone https://github.com/skastudiodev/avocado-stock-manager.git
cd avocado-stock-manager/avocado-stock-server

# Install dependencies (compiles better-sqlite3 / bcrypt natively on Linux)
npm ci

# Create production config
cp .env.example .env
# Edit .env with your values (see below)
nano .env
```

## 2. Configure `.env`

```env
# Server
PORT=3001
HOST=0.0.0.0

# Database (persistent location)
DB_PATH=/home/$USER/avocado-data/avocado-stock.db

# Auth - GENERATE A STRONG SECRET!
# Run: openssl rand -base64 32
JWT_SECRET=your-64-char-base64-secret-here

# Token expiry
JWT_EXPIRES_IN=24h

# CORS - restrict to your client IPs in production
# For Tailscale/VPN: use the Tailscale IPs
# For public access with Cloudflare: use your domain
CORS_ORIGIN=https://your-domain.com,http://100.x.x.x:5173

# Environment
NODE_ENV=production

# Backup
BACKUP_DIR=/home/$USER/avocado-data/backups
BACKUP_RETENTION_DAYS=30
```

**Generate JWT_SECRET:**
```bash
openssl rand -base64 32
# Copy output to .env JWT_SECRET
```

## 3. Initialize Database & Build

```bash
# Create data directory
mkdir -p /home/$USER/avocado-data/backups

# Build TypeScript (copies schema.sql into dist/db, then compiles)
npm run build

# Test start
npm start
# Should show: [API] Server listening on http://0.0.0.0:3001
# Press Ctrl+C to stop
```

> If `npm run build` prints TypeScript type errors but still writes `dist/`, that's
> fine for launching via `tsx`/PM2 — the runtime uses the TS source through
> `tsx`, not the emitted `dist/`. If you launch `dist/main.js` directly instead,
> make sure `npm run build` completed and `dist/db/schema.sql` exists.

## 4. Run 24/7 with systemd (Recommended)

```bash
# Create systemd service
sudo tee /etc/systemd/system/avocado-stock-api.service > /dev/null <<EOF
[Unit]
Description=Avocado Stock Manager API
After=network.target

[Service]
Type=simple
User=$USER
WorkingDirectory=/home/$USER/avocado-stock-manager/avocado-stock-server
ExecStart=/usr/bin/node dist/main.js
Restart=on-failure
RestartSec=10
Environment=NODE_ENV=production
EnvironmentFile=/home/$USER/avocado-stock-manager/avocado-stock-server/.env

# Logging
StandardOutput=journal
StandardError=journal
SyslogIdentifier=avocado-stock-api

# Security
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read
ReadWritePaths=/home/$USER/avocado-data

[Install]
WantedBy=multi-user.target
EOF

# Reload and enable
sudo systemctl daemon-reload
sudo systemctl enable avocado-stock-api
sudo systemctl start avocado-stock-api

# Check status
sudo systemctl status avocado-stock-api

# View logs
sudo journalctl -u avocado-stock-api -f
```

> If you used the PM2 installer (`setup-linux.sh`) instead, manage it with PM2 —
> do **not** run both: `pm2 status`, `pm2 logs avocado-stock-api --lines 50`,
> `pm2 restart avocado-stock-api`.

## 5. Remote Access - "Static IP from Anywhere"

### Option A: Tailscale (Easiest, Free, Secure) ⭐ RECOMMENDED

```bash
# On Linux server:
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
# Note the Tailscale IP (100.x.x.x)

# On each Windows client:
# 1. Install Tailscale from https://tailscale.com/download
# 2. Sign in with same account
# 3. In client app, enter server URL: http://100.x.x.x:3001
```

**Benefits:** Works from anywhere (home, office, mobile), no port forwarding, free for personal use.

### Option B: Cloudflare Tunnel (Free, HTTPS, Custom Domain)

```bash
# On Linux server:
curl -fsSL https://pkg.cloudflare.com/cloudflare.gpg | sudo tee /usr/share/keyrings/cloudflare.gpg
echo "deb [signed-by=/usr/share/keyrings/cloudflare.gpg] https://pkg.cloudflare.com/cloudflared/ubuntu $(lsb_release -cs) main" | sudo tee /etc/apt/sources.list.d/cloudflared.list
sudo apt update && sudo apt install cloudflared

# Authenticate
cloudflared tunnel login
# Follow browser link, select your domain

# Create tunnel
cloudflared tunnel create avocado-stock
# Route it to the API
```

### Option C: LAN only (no tunnel)
If all clients are on the same network, use the server's LAN IP:
`http://<this-pc-lan-ip>:3001`.

## 6. Firewall (Linux)

```bash
# Allow the API from the LAN and/or Tailscale CGNAT range only
sudo ufw allow from 192.168.1.0/24 to any port 3001
sudo ufw allow from 100.64.0.0/10 to any port 3001
sudo ufw enable
```

## Verify Everything Works

```bash
# Health check
curl http://localhost:3001/health

# Login test
curl -s -X POST http://localhost:3001/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"admin123"}'
```

## Troubleshooting

| Issue | Fix |
|-------|-----|
| "Server not responding yet" | `pm2 logs avocado-stock-api --lines 50` or `sudo journalctl -u avocado-stock-api -f` |
| Port already in use | Change `PORT` in `.env`, restart; find the process on 3001 |
| Native build fails (`better-sqlite3` / `bcrypt`) | Install `build-essential python3`, then re-run `npm ci` |
| `Cannot find module ... dist/db/schema.sql` | You launched `dist/main.js` after a build that didn't copy the asset — run `npm run build` (it copies `src/db/schema.sql` into `dist/db/`) |
| CORS error in app | set `CORS_ORIGIN` to the exact client origin(s) |
| JWT expired | re-login (24h expiry) |
| Tailscale not reachable | `sudo tailscale up` signed in on both ends; allow port 3001 from 100.64.0.0/10 |
| PM2 not running | `pm2 status` (or `systemctl status avocado-stock-api`) |

## Updating

```bash
cd ~/avocado-stock-manager
git fetch --depth 1 origin master
git sparse-checkout set avocado-stock-server
git checkout master
cd avocado-stock-server

# Dependencies (native addons recompiled if needed)
npm ci

# Rebuild (copies schema.sql into dist/db, then tsc)
npm run build

# Restart under your supervisor
pm2 restart avocado-stock-api        # or: sudo systemctl restart avocado-stock-api
```

> If upstream ever renames the default branch, fetch/clone that branch and point
> `AVOCADO_BRANCH` / `-Branch` at it. The code itself makes no branch assumption.
