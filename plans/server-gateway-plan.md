# Avocado Stock Gateway — server installer plan

Goal: ship the application server the way Tally Prime ships its Gateway — a
`AvocadoStockServer-Setup.exe` that installs once, runs permanently in the
background with a system-tray presence, auto-starts at boot/logon, self-heals if
it dies, and can optionally run as a real Windows Service.

---

## 1. What exists today

| Piece | Today | Where |
|---|---|---|
| Client | Electron + React, `electron-builder --win` → NSIS `release/*.exe` | [`package.json:44-63`](../package.json:44), [`.github/workflows/build.yml:13-56`](../.github/workflows/build.yml:13) |
| Server | Fastify + better-sqlite3 + bcrypt, run **from TypeScript** via `tsx` | [`launcher-template.ps1:48-54`](../avocado-stock-server/launcher-template.ps1:48) |
| "Background" on Windows | PowerShell launcher + Task Scheduler `boot` / `boot_logon` / 15-min `watchdog` + HKCU Run fallback | [`install-windows.ps1:274-334`](../avocado-stock-server/install-windows.ps1:274) |
| "Background" on Linux | PM2 user daemon | [`ecosystem.config.cjs`](../avocado-stock-server/ecosystem.config.cjs), [`install-linux.sh:11`](../avocado-stock-server/install-linux.sh:11) |
| Remote access | Tailscale / Cloudflare Tunnel guidance | [`DEPLOY_WINDOWS.md:138-159`](../avocado-stock-server/DEPLOY_WINDOWS.md:138) |
| LAN discovery | mDNS `_avocado-stock-api._tcp` browse in the client | [`serverDiscovery.ts:8-42`](../src/services/serverDiscovery.ts:8) |
| Update detection | server compares its `package.json` to the repo's raw `package.json` | [`updateGuard.ts:48-114`](../avocado-stock-server/src/services/updateGuard.ts:48) |

So the server already *behaves* like a background service — it just isn't
*packaged* like one. No .exe, no tray, no Start Menu entry, no uninstaller, and
it depends on `git clone` + `npm install` + `tsx` on the target machine.

---

## 2. Key decision: bundled-runtime installer, not a single .exe

`better-sqlite3` and `bcrypt` are native addons ([`avocado-stock-server/package.json:20-29`](../avocado-stock-server/package.json:20)).
Single-file Node SEA / `pkg` builds must either embed or ship those `.node`
binaries beside the exe, and they are Node-ABI specific — historically the most
fragile part of this stack (the current installer already has to detect and
repair skipped native builds at [`install-windows.ps1:235-243`](../avocado-stock-server/install-windows.ps1:235)).

Chosen approach (matches how Tally/many Node products ship):

```
AvocadoStockServer-Setup.exe
  -> C:\Program Files\Avocado Stock Server\
       runtime\node.exe              <- pinned official Node 22 LTS, private to us
       api\dist\**\main.js           <- compiled server  (no tsx at runtime)
       api\node_modules\**           <- production deps only, built on CI
       gateway\gateway.js            <- tray supervisor  (own small Electron)
       VERSION
  -> C:\ProgramData\avocado-stock\   <- mutable data, survives reinstalls
       avocado-stock.db / -wal / -shm
       backups\
       logs\gateway.log, api.log
       gateway.env                    <- port/host/etc, user-editable
       gateway.state.json             <- pid, port, startedAt, instance lock
```

Why each piece:

- **Pinned `runtime\node.exe`** — the machine's Node version stops mattering. CI
  builds `node_modules` on the same Node major it bundles, so the addon ABI can
  never mismatch. Also removes "install Node 20+" from the operator's job.
- **`api\dist`** — server runs as plain JS. Kills the `tsx` dependency at runtime
  and speeds startup.
- **Tray app is a supervisor, not the host** — the API stays an independent child
  process. If the tray crashes, the API keeps serving; if the API crashes, the
  tray restarts it. That is the Tally Gateway mental model.
- **`%ProgramData%` for data** — required for the optional service mode, which
  runs before anyone logs on and therefore cannot read `%USERPROFILE%`.

---

## 3. Process model

```mermaid
graph TD
  OS[Windows boot / logon] --> SCH[Task Scheduler task]
  SCH --> GW[Gateway tray process<br/>Program Files\Avocado Stock Server\gateway]
  GW -->|spawn child, bundled node.exe| API[Fastify API<br/>api\dist\main.js :3001]
  API --> DB[(SQLite WAL<br/>ProgramData\avocado-stock)]
  API --> PG[powerGuard<br/>battery + shutdown toasts]
  API --> UG[updateGuard<br/>version check]
  API --> MDNS[mDNS advertise<br/>_avocado-stock-api._tcp]
  CLI[Client app on other PCs] -->|http or tailscale ip :3001| API
  CLI -->|auto-discover| MDNS
  GW --> STATE[gateway.state.json<br/>pid + single instance lock]
  WIN[WinSW service, optional] -.->|pre-logon start| API
```

Supervision rules in the tray:

- Probe `GET /health` before spawning; if healthy, attach and monitor only.
- `gateway.state.json` holds `{pid, port, startedAt, installId}`; on start, if a
  live PID owns the port, the new tray instance becomes a monitor instead of a
  second spawner (fixes double-start from logon + watchdog + Run key).
- Crash → exponential backoff restart, max consecutive restarts before the tray
  shows a toast with the log tail instead of looping forever.
- Tray menu: status line, Open logs, Open data folder, Restart server, Stop
  server, Start with Windows (toggle), Install/Remove Windows Service, Check for
  updates, Quit gateway.

---

## 4. Autostart and the optional service

| Mode | Mechanism | Runs before logon? | Keeps powerGuard toasts? | Needs admin? |
|---|---|---|---|---|
| **Default** | Task Scheduler `AtLogon` + tray autostart toggle | No | Yes (user session) | No |
| **Watchdog** | existing `-Once` + 15 min repetition task | n/a | n/a | No |
| **Service** (opt-in) | WinSW `AvocadoStockServer.service.xml` wrapping `runtime\node.exe api\dist\main.js` | **Yes** | No — service session cannot toast | Yes |

Notes:

- Service mode is deliberately opt-in from the tray menu (elevated UAC prompt),
  not the installer default, because `powerGuard` deliberately warns operators
  via desktop toasts ([`powerGuard.ts:56-90`](../avocado-stock-server/src/services/powerGuard.ts:56)) and a
  Session-0 service loses that. The gateway keeps a `SERVICE_MODE` flag so
  powerGuard logs instead of toasting when there is no interactive session.
- The installer's "Run as Windows Service" checkbox is best-effort: it runs the
  WinSW install elevated and clearly reports success/failure, falling back to
  the Task Scheduler mode rather than failing the install.
- Installer also adds a `netsh advfirewall firewall add rule` for the port so LAN
  clients can actually connect ([`DEPLOY_WINDOWS.md:157-159`](../avocado-stock-server/DEPLOY_WINDOWS.md:157)).

---

## 5. Config and data-location strategy

Precedence, highest wins:

1. Real process env
2. `%ProgramData%\avocado-stock\gateway.env`
3. `api\.env` next to the app (kept for the old script installs)
4. Existing defaults in [`config.ts:7-28`](../avocado-stock-server/src/config.ts:7)

Add `AVOCADO_HOME` support so one variable relocates db + backups + logs, and add
a **one-time migration**: if `gateway.env` is absent but
`%USERPROFILE%\avocado-data\avocado-stock.db` exists, copy db + backups into
`ProgramData`, keep the old files, back up the db first via the existing backup
API ([`backup.ts:29-42`](../avocado-stock-server/src/db/backup.ts:29)), and log loudly which path won.

This matters because today's installer hardcodes `%USERPROFILE%\avocado-data`
([`install-windows.ps1:35`](../avocado-stock-server/install-windows.ps1:35), [`:210-221`](../avocado-stock-server/install-windows.ps1:210)) and both install styles must be able to coexist without splitting one business's stock data in two places.

---

## 6. Build pipeline

New scripts inside `avocado-stock-server/scripts/`:

1. `build-api.mjs` — `tsc -p tsconfig.json` → `dist/`, then **copy
   `src/db/schema.sql` → `dist/db/schema.sql`**. Required: the compiled server
   resolves the schema as `path.join(__dirname, 'schema.sql')`
   ([`database.ts:43`](../avocado-stock-server/src/db/database.ts:43)), which is broken the moment the server is compiled — `tsc` does not copy `.sql`.
2. `stage-runtime.mjs` — download a pinned official Node 22 LTS `win-x64` zip,
   extract `node.exe` into `runtime\`, record the exact version in
   `runtime\VERSION.json`.
3. `prune-prod-deps.mjs` — production-only `node_modules` for staging
   (`tsx`, `typescript`, `@types/*` excluded).

New `electron-builder.server.json`:

- `appId: com.skastudiodev.avocadostockserver`, `productName: Avocado Stock Server`
- NSIS, `oneClick: false`, `perMachine: true`, install to Program Files
- `extraFiles`: `runtime/`, `api/dist/`, `api/node_modules/`
- `build/installer.nsh` hooks: firewall rule, Task Scheduler registration,
  uninstall cleanup (leave data unless the operator ticks "remove data")
- Tray app built as its own small Electron workspace so the client's Electron
  version and the gateway's stay independent.

CI (extend [`.github/workflows/build.yml`](../.github/workflows/build.yml)):

```mermaid
graph LR
  TAG[v1.1.0 tag] --> CJ[build-windows client job]
  TAG --> SJ[build-server-windows job]
  SJ --> CI2[npm ci --omit=dev in avocado-stock-server]
  CI2 --> NAT[native module load test<br/>better-sqlite3 + bcrypt]
  NAT --> BUILD[build api + tray + stage node runtime]
  BUILD --> PKG[electron-builder server config]
  PKG --> REL[GitHub Release]
  CJ --> REL
  REL --> MAN[latest.json manifest<br/>client + server exe urls + sha256]
```

Both installers publish to the **same release**, and `latest.json` becomes the
single source of truth for both update checks — replacing the current
raw-`package.json` sniffing in [`updateGuard.ts:94-114`](../avocado-stock-server/src/services/updateGuard.ts:94).

---

## 7. Update channel (Tally-like)

- `updateGuard` reads `latest.json` instead of `package.json`, keeps its existing
  `/api/version` route ([`version.ts:14-21`](../avocado-stock-server/src/routes/version.ts:14)).
- Tray shows "Update available → v1.1.0"; action downloads the new
  `AvocadoStockServer-Setup.exe`, verifies `sha256`, takes a pre-update SQLite
  backup, stops the API, runs `Setup.exe /S`, and the new gateway starts itself.
- Client app keeps its existing update popup, but now reads the same manifest.

---

## 8. Bugs found while reviewing (fix before packaging)

1. [`main.ts:44`](../avocado-stock-server/src/main.ts:44) uses `pkg.version` but `pkg` is **never imported/defined** in that file → `/health` throws. That breaks the installer health loop ([`install-windows.ps1:342-349`](../avocado-stock-server/install-windows.ps1:342)), the launcher idempotency probe ([`launcher-template.ps1:32`](../avocado-stock-server/launcher-template.ps1:32)) and the client version check.
2. [`main.ts:25`](../avocado-stock-server/src/main.ts:25) and [`main.ts:41`](../avocado-stock-server/src/main.ts:41) both call `openDatabase(config.dbPath)`; the second call runs the whole migration/cleanup block again. Harmless today only because of the `if (db) return db` guard ([`database.ts:39`](../avocado-stock-server/src/db/database.ts:39)) — it should be a single call.
3. [`avocado-stock-server/package.json`](../avocado-stock-server/package.json:1) is a copy of the client manifest: `name` collides with the app, `main` points at `dist-electron/electron/main.js`, it carries an electron-builder block that would package the wrong thing, has no server `build`/`start` script, and its version `1.0.1` has drifted from the client `1.0.2`.
4. `readInstalledVersion` only accepts `pkg.name === 'avocado-stock-manager'` ([`updateGuard.ts:56`](../avocado-stock-server/src/services/updateGuard.ts:56)) — it must accept the new server package name or the server reports `0.0.0`.
5. The server never advertises mDNS, so client auto-discovery
   ([`serverDiscovery.ts:23-42`](../src/services/serverDiscovery.ts:23)) silently falls back to five hardcoded IPs ([`serverDiscovery.ts:45-48`](../src/services/serverDiscovery.ts:45)) plus manual entry. `advertiseServer` exists in the client workspace but is unused by the server.
6. `KEEP = 30` in [`backup.ts:10`](../avocado-stock-server/src/db/backup.ts:10) ignores `config.backupRetentionDays`, which both installers write.

---

## 9. Alternatives considered

| Option | Verdict |
|---|---|
| Single self-contained `node.exe`-style server exe via SEA/`pkg` | Rejected for now: native-addon fragility and no uninstaller/tray. Can be revisited later as a `--portable` build. |
| Keep Task Scheduler + PowerShell launcher, only add docs | Rejected: does not give the installer/tray experience asked for, keeps `tsx` and machine-Node dependency. |
| PM2 on Windows | Rejected: extra global daemon, and the current design already avoided it ([`DEPLOY_WINDOWS.md:16`](../avocado-stock-server/DEPLOY_WINDOWS.md:16)). |
| Host the API inside the tray Electron process | Rejected: an Electron main process is the wrong host for a multi-client API, and a tray crash would take the API down. |
| `node-windows` instead of WinSW | Held as fallback. WinSW is a single static exe, well understood, and easier to bundle. |

---

## 10. Open questions to settle during implementation

1. Should the gateway installer and the client installer stay separate .exe files,
   or fold into one Setup.exe with a Client/Server/Both page?
2. Service mode default for a dedicated office PC — ask at install time, or keep
   it tray-only unless the operator opts in?
3. Should the tray app be signed, and is code signing available for CI today?
4. Port: keep `3001` fixed, or let the installer/gateway status window change it
   (affects existing clients and Tailscale URLs already handed out)?
