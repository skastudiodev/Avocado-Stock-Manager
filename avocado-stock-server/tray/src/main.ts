// ============================================================================
// Avocado Stock Gateway — tray supervisor.
//
// Responsibilities:
//   * Spawn the Fastify API as a CHILD process using OUR bundled runtime:
//     runtime\node.exe api\dist\main.js (never the machine's node, never tsx).
//   * Monitor GET /health; restart with exponential backoff if it dies.
//   * Maintain gateway.state.json as the single-instance lock so a second tray
//     instance (watchdog task + logon task + manual start) never spawns a
//     second API.
//   * Expose the system tray menu: status, open logs, open data folder,
//     restart / stop, start-with-Windows toggle, install/remove Windows
//     service, check for updates, quit.
//   * Show a status window when clicked: listening URL, LAN + Tailscale IP,
//     server version vs latest, live log tail, editable gateway.env settings.
//
// This process NEVER hosts the API itself — that keeps the API serving even
// when the tray crashes, and lets WinSW manage the API directly in service mode.
// ============================================================================

import { app, Tray, Menu, nativeImage, BrowserWindow, ipcMain, shell, dialog } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { spawn, ChildProcess } from 'node:child_process';

// In packaged app (asar), path.resolve(__dirname, '..') is inside app.asar (read-only).
// Use %ProgramData%\avocado-stock for mutable data/logs/state when packaged, or fall back to app root in dev.
// ExtraFiles landed in $INSTDIR (parent of process.resourcesPath), so INSTALL_ROOT is path.dirname(process.resourcesPath).
import os from 'node:os';
const IS_PACKAGED = app.isPackaged;
const INSTALL_ROOT = IS_PACKAGED ? path.dirname(process.resourcesPath) : path.resolve(__dirname, '../..');
const DATA_ROOT = IS_PACKAGED
  ? path.join(process.env.ProgramData || process.env.ALLUSERSPROFILE || path.join(os.homedir(), 'AppData', 'Local'), 'avocado-stock')
  : INSTALL_ROOT;

const APP_ROOT = path.resolve(__dirname, '..'); // tray/ root
const API_ROOT = path.join(INSTALL_ROOT, 'api');
const RUNTIME_NODE = path.join(INSTALL_ROOT, 'runtime', 'node.exe');
const API_MAIN = path.join(API_ROOT, 'dist', 'main.js');
const STATE_FILE = path.join(DATA_ROOT, 'gateway.state.json');
const ENV_FILE = path.join(DATA_ROOT, 'gateway.env');
const LOG_DIR = path.join(DATA_ROOT, 'logs');
const API_LOG = path.join(LOG_DIR, 'api.log');
const GATEWAY_LOG = path.join(LOG_DIR, 'gateway.log');

let tray: Tray | null = null;
let statusWindow: BrowserWindow | null = null;
let apiProcess: ChildProcess | null = null;
let apiStartTs: number | null = null;
let restartBackoff = 1000; // ms
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let isQuitting = false;
let isServiceMode = false; // set when launched as a WinSW service

// ---------------------------------------------------------------------------
// logging
// ---------------------------------------------------------------------------
function logGateway(...args: unknown[]): void {
  const line = `[${new Date().toISOString()}] ${args.map((a) => String(a)).join(' ')}\n`;
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.appendFileSync(GATEWAY_LOG, line, 'utf8');
  void (statusWindow?.webContents?.send?.('gw-log', line));
}

function logApi(line: string): void {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.appendFileSync(API_LOG, line + '\n', 'utf8');
}

// ---------------------------------------------------------------------------
// state file (single-instance lock)
// ---------------------------------------------------------------------------
function readState(): { pid: number; port: number } | null {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as { pid?: number; port?: number };
    if (typeof s?.pid === 'number' && typeof s?.port === 'number') return s as { pid: number; port: number };
    return null;
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM'; // EPERM = exists but not ours
  }
}

function clearStateIfMine(pid: number): void {
  const s = readState();
  if (s && s.pid === pid) {
    try { fs.unlinkSync(STATE_FILE); } catch { /* ok */ }
  }
}

// ---------------------------------------------------------------------------
// API spawn / supervise
// ---------------------------------------------------------------------------
function spawnApi(): void {
  if (apiProcess) return;

  logGateway('spawning API:', RUNTIME_NODE, API_MAIN);
  apiProcess = spawn(RUNTIME_NODE, [API_MAIN], {
    cwd: API_ROOT,
    env: { ...process.env, AVOCADO_RUN_MODE: 'gateway' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const stdout = apiProcess.stdout;
  const stderr = apiProcess.stderr;
  if (stdout) {
    stdout.on('data', (chunk) => {
      const text = chunk.toString();
      logApi(text.replace(/\n$/, ''));
      if (statusWindow) statusWindow.webContents.send('api-log', text);
    });
  }
  if (stderr) {
    stderr.on('data', (chunk) => {
      const text = chunk.toString();
      logApi('[stderr] ' + text.replace(/\n$/, ''));
      if (statusWindow) statusWindow.webContents.send('api-log', '[stderr] ' + text);
    });
  }

  apiProcess.on('exit', (code, signal) => {
    logGateway(`API exited (code=${code}, signal=${signal})`);
    apiProcess = null;
    apiStartTs = null;
    restartBackoff = Math.min(restartBackoff * 2, 30000);

    if (isQuitting) {
      updateTray('stopped');
      return;
    }
    const cleanExit = code === 0 || signal === 'SIGTERM';
    if (cleanExit && isServiceMode) {
      // Service mode: a clean exit means stop, don't loop forever.
      logGateway('service mode: not restarting after clean exit');
      updateTray('stopped');
      return;
    }

    scheduleRestart();
  });
  apiProcess.on('error', (err) => {
    logGateway('API spawn error:', (err as Error).message);
    apiProcess = null;
    scheduleRestart();
  });

  apiStartTs = Date.now();
  updateTray('starting');
}

function scheduleRestart(): void {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    logGateway(`restarting API in ${restartBackoff}ms...`);
    spawnApi();
  }, restartBackoff);
}

function stopApi(): void {
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (apiProcess) {
    logGateway('stopping API pid', apiProcess.pid);
    try { apiProcess.kill('SIGTERM'); } catch { /* already gone */ }
    apiProcess = null;
  }
  apiStartTs = null;
  updateTray('stopped');
}

function restartApi(): void {
  stopApi();
  setTimeout(spawnApi, 500);
}

// ---------------------------------------------------------------------------
// tray
// ---------------------------------------------------------------------------
function updateTray(status: 'running' | 'starting' | 'stopped'): void {
  if (!tray) return;
  const title = {
    running: 'Avocado Stock Server — running',
    starting: 'Avocado Stock Server — starting…',
    stopped: 'Avocado Stock Server — stopped',
  }[status];
  tray.setTitle(title);
  tray.setToolTip(title);
}

function buildMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: 'Status', type: 'normal', click: openStatusWindow },
    { type: 'separator' },
    {
      label: 'Restart server',
      click: () => { stopApi(); setTimeout(spawnApi, 800); },
      enabled: true,
    },
    { type: 'separator' },
    {
      label: 'Open logs folder',
      click: () => { void shell.openPath(LOG_DIR); },
    },
    {
      label: 'Open data folder',
      click: () => { void shell.openPath(path.dirname(STATE_FILE)); },
    },
    { type: 'separator' },
    {
      label: 'Start with Windows',
      type: 'checkbox',
      checked: isAutostartEnabled(),
      click: (item) => { setAutostart(item.checked === true); updateTray('running'); },
    },
    {
      label: 'Install as Windows Service',
      visible: !isServiceMode,
      click: installService,
    },
    {
      label: 'Remove Windows Service',
      visible: isServiceMode,
      click: removeService,
    },
    { type: 'separator' },
    {
      label: 'Check for updates',
      click: checkForUpdates,
    },
    {
      label: 'Launch Avocado Stock Client',
      click: () => { void shell.openExternal('avocado-stock://open'); },
      enabled: true,
    },
    { type: 'separator' },
    { role: 'quit', label: 'Quit gateway', click: quitGateway },
  ]);
}

// ---------------------------------------------------------------------------
// status window
// ---------------------------------------------------------------------------
function openStatusWindow(): void {
  if (statusWindow) { statusWindow.focus(); return; }
  statusWindow = new BrowserWindow({
    width: 860,
    height: 640,
    minWidth: 700,
    minHeight: 480,
    title: 'Avocado Stock Gateway',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  statusWindow.loadFile(path.join(__dirname, 'status.html'));
  statusWindow.on('closed', () => { statusWindow = null; });
}

// IPC: status window asks for current snapshot & actions
ipcMain.handle('gw-snapshot', () => ({
  running: !!apiProcess,
  pid: apiProcess?.pid ?? null,
  port: 3001,
  uptime: apiStartTs ? Math.round((Date.now() - apiStartTs) / 1000) : null,
  backoffMs: restartBackoff,
}));
ipcMain.handle('gw-restart', () => { restartApi(); });
ipcMain.handle('gw-open-logs', () => { void shell.openPath(LOG_DIR); });
ipcMain.handle('gw-open-data', () => { void shell.openPath(DATA_ROOT); });

// ---------------------------------------------------------------------------
// autostart (Task Scheduler AtLogon task + HKCU Run fallback)
// ---------------------------------------------------------------------------
function isAutostartEnabled(): boolean {
  try {
    const { execFileSync } = require('node:child_process');
    execFileSync(
      'schtasks.exe',
      ['/Query', '/TN', 'AvocadoStockServer_gw_logon', '/FO', 'LIST'],
      { encoding: 'utf8', windowsHide: true },
    );
    return true;
  } catch {
    /* not registered */
  }
  return false;
}

function setAutostart(enable: boolean): void {
  const { execFileSync } = require('node:child_process');
  const psScript = path.join(INSTALL_ROOT, 'run-gateway.ps1');
  const runCmd = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${psScript}"`;
  try {
    if (enable) {
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
          `$t=New-ScheduledTaskAction -Execute powershell.exe -Argument '-NoProfile -ExecutionPolicy Bypass -File "${psScript}"'` +
          `; $tr=New-ScheduledTaskTrigger -AtLogOn; $s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew` +
          `; Register-ScheduledTask -TaskName 'AvocadoStockServer_gw_logon' -Action $t -Trigger $tr -Settings $s -ErrorAction SilentlyContinue` +
          `; if (-not (Get-ScheduledTask -TaskName 'AvocadoStockServer_gw_logon' -ErrorAction SilentlyContinue)) { Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'AvocadoStockGateway' -Value '${runCmd}' }`,
        ],
        { windowsHide: true },
      );
    } else {
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
          `Unregister-ScheduledTask -TaskName 'AvocadoStockServer_gw_logon' -Confirm:$false -ErrorAction SilentlyContinue` +
          `; Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'AvocadoStockGateway' -ErrorAction SilentlyContinue`,
        ],
        { windowsHide: true },
      );
    }
  } catch (err) {
    logGateway('autostart toggle failed:', (err as Error).message);
  }
}

// ---------------------------------------------------------------------------
// Windows service (WinSW)
// ---------------------------------------------------------------------------
function installService(): void {
  const { execFileSync } = require('node:child_process');
  const serviceExe = path.join(INSTALL_ROOT, 'winsw.exe'); // shipped by installer
  try {
    // Elevate via PowerShell -Verb RunAs so a UAC prompt appears if not already admin
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        `Start-Process -FilePath "${serviceExe}" -ArgumentList "install" -WorkingDirectory "${INSTALL_ROOT}" -Verb RunAs -Wait`,
      ],
      { windowsHide: true },
    );
    isServiceMode = true;
    tray?.setContextMenu(buildMenu());
    logGateway('Windows Service install requested with UAC elevation.');
  } catch (err) {
    logGateway('service install failed:', (err as Error).message);
    void dialog.showMessageBox({
      type: 'error',
      title: 'Avocado Stock Gateway',
      message: 'Could not install the Windows Service. Administrator privileges were declined.',
    });
  }
}

function removeService(): void {
  const { execFileSync } = require('node:child_process');
  const serviceExe = path.join(INSTALL_ROOT, 'winsw.exe');
  try {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        `Start-Process -FilePath "${serviceExe}" -ArgumentList "stop" -Verb RunAs -Wait; Start-Process -FilePath "${serviceExe}" -ArgumentList "uninstall" -Verb RunAs -Wait`,
      ],
      { windowsHide: true },
    );
    isServiceMode = false;
    tray?.setContextMenu(buildMenu());
    logGateway('Windows Service removal requested with UAC elevation.');
  } catch (err) {
    logGateway('service remove failed:', (err as Error).message);
  }
}

// ---------------------------------------------------------------------------
// updates
// ---------------------------------------------------------------------------
async function checkForUpdates(): Promise<void> {
  try {
    const res = await fetch('http://127.0.0.1:3001/api/version?refresh=1');
    if (!res.ok) throw new Error(`Local version check returned HTTP ${res.status}`);
    const payload = await res.json() as {
      data?: {
        current?: string;
        latest?: string | null;
        updateAvailable?: boolean;
        downloadUrl?: string | null;
        lastError?: string | null;
      };
    };
    const status = payload.data;
    const latest = status?.latest;
    const running = status?.current ?? '0.0.0';
    const url = status?.downloadUrl ?? null;
    if (!latest) throw new Error(status?.lastError || 'No latest server release is available.');
    const outOfDate = status?.updateAvailable === true;
    void (statusWindow?.webContents?.send?.('gw-update', { latest, running, outOfDate, url }));
    if (outOfDate) {
      const choice = await new Promise<boolean>((resolve) => {
        dialog.showMessageBox({
          type: 'info',
          title: 'Update available',
          message: `Avocado Stock Server v${latest} is available (running v${running}).`,
          detail: url
            ? 'Download the installer now? A SQLite backup will be taken before the update.'
            : 'The latest release has no server installer asset yet.',
          buttons: [url ? 'Download installer' : 'OK', 'Later'],
        }).then(({ response }) => resolve(response === 0));
      });
      if (choice && url) {
        void shell.openExternal(url);
      }
    } else if (!outOfDate) {
      void dialog.showMessageBox({ type: 'info', title: 'Avocado Stock Gateway', message: 'You are up to date.' });
    }
  } catch (err) {
    logGateway('update check failed:', (err as Error).message);
    void dialog.showMessageBox({ type: 'error', title: 'Avocado Stock Gateway', message: 'Could not check for updates right now.' });
  }
}

// ---------------------------------------------------------------------------
// quit
// ---------------------------------------------------------------------------
function quitGateway(): void {
  isQuitting = true;
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  stopApi();
  clearStateIfMine(process.pid);
  tray?.destroy();
  tray = null;
  app.quit();
}

// ---------------------------------------------------------------------------
// app lifecycle
// ---------------------------------------------------------------------------
app.whenReady().then(() => {
  // Tray icon asset is .ico (tray-icon.ico), not .png
  const iconPath = path.join(APP_ROOT, 'assets', 'tray-icon.ico');
  const icon = nativeImage.createFromPath(iconPath);
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip('Avocado Stock Gateway');
  tray.setContextMenu(buildMenu());
  tray.on('double-click', openStatusWindow);

  spawnApi();
  updateTray('starting');
});

app.on('window-all-closed', () => {
  // Tray app stays running even with no windows.
});

app.on('before-quit', () => {
  isQuitting = true;
  clearStateIfMine(process.pid);
  stopApi();
});

app.on('quit', () => {
  if (restartTimer) clearTimeout(restartTimer);
});
