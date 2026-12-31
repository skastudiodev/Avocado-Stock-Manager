// ============================================================================
// Electron main process entry — renderer shell + self-updater.
// All data is stored on the Linux/Windows server (Fastify + SQLite).
// No local DB, no IPC data handlers. The renderer talks to the server
// via HTTP using window.api = legacyApi (assigned in src/main.tsx).
//
// The only IPC bridge here is the client updater: the renderer asks, this
// process downloads the installer, runs it silently and restarts the app.
// ============================================================================

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'

let mainWindow: BrowserWindow | null = null

// ---------------------------------------------------------------------------
// Client self-update
// ---------------------------------------------------------------------------
type ClientUpdatePhase = 'idle' | 'downloading' | 'verifying' | 'installing' | 'failed'

interface ClientUpdateEvent {
  phase: ClientUpdatePhase
  downloadedBytes: number
  totalBytes: number | null
  version: string | null
  error: string | null
}

const clientUpdate: ClientUpdateEvent = {
  phase: 'idle',
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  error: null,
}

let updateAbort: AbortController | null = null
let updateRunning = false

function emitClientUpdate(): void {
  try {
    mainWindow?.webContents.send('client-update:event', { ...clientUpdate })
  } catch {
    /* window is gone */
  }
}

function resetClientUpdate(version: string | null): void {
  clientUpdate.phase = 'idle'
  clientUpdate.downloadedBytes = 0
  clientUpdate.totalBytes = null
  clientUpdate.version = version
  clientUpdate.error = null
  emitClientUpdate()
}

function failClientUpdate(error: string): void {
  clientUpdate.phase = 'failed'
  clientUpdate.error = error
  updateRunning = false
  emitClientUpdate()
}

/** Only accept an https download from the release host we already trust. */
function isAllowedInstallerUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:') return false
    // GitHub release assets are served from github.com and
    // objects.githubusercontent.com (the signed redirect target).
    return (
      url.hostname === 'github.com' ||
      url.hostname.endsWith('.githubusercontent.com') ||
      url.hostname === 'api.github.com'
    )
  } catch {
    return false
  }
}

function installerTempPath(version: string): string {
  const safe = version.replace(/[^0-9A-Za-z._-]/g, '_').slice(0, 40) || 'latest'
  return path.join(app.getPath('temp'), `AvocadoStockManager-${safe}-Setup.exe`)
}

async function downloadInstaller(url: string, version: string): Promise<string> {
  const target = installerTempPath(version)
  const tmp = `${target}.part`

  clientUpdate.phase = 'downloading'
  clientUpdate.downloadedBytes = 0
  clientUpdate.totalBytes = null
  clientUpdate.error = null
  clientUpdate.version = version
  emitClientUpdate()

  updateAbort = new AbortController()
  const res = await fetch(url, {
    redirect: 'follow',
    signal: updateAbort.signal,
    headers: { 'user-agent': 'Avocado-Stock-Manager-Client' },
  })
  if (!res.ok || !res.body) throw new Error(`Download failed with HTTP ${res.status}.`)

  const declared = Number(res.headers.get('content-length') ?? '')
  clientUpdate.totalBytes = Number.isFinite(declared) && declared > 0 ? declared : null

  // Throttle progress IPC to ~10/s so a fast download cannot flood the window.
  let lastEmit = 0
  const source = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream)
  source.on('data', (chunk: Buffer) => {
    clientUpdate.downloadedBytes += chunk.length
    const now = Date.now()
    if (now - lastEmit > 100) {
      lastEmit = now
      emitClientUpdate()
    }
  })

  try {
    await pipeline(source, fs.createWriteStream(tmp))
    clientUpdate.phase = 'verifying'
    emitClientUpdate()

    // A truncated or non-PE file would fail mid-install and leave the app
    // uninstalled, so reject it before running anything.
    const size = fs.statSync(tmp).size
    if (clientUpdate.totalBytes && size !== clientUpdate.totalBytes) {
      throw new Error(`Download incomplete (${size} of ${clientUpdate.totalBytes} bytes).`)
    }
    const head = Buffer.alloc(2)
    const fd = fs.openSync(tmp, 'r')
    try {
      fs.readSync(fd, head, 0, 2, 0)
    } finally {
      fs.closeSync(fd)
    }
    if (head.toString('binary') !== 'MZ') {
      throw new Error('Downloaded file is not a Windows executable.')
    }

    fs.rmSync(target, { force: true })
    fs.renameSync(tmp, target)
    return target
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    throw err
  } finally {
    updateAbort = null
  }
}

/**
 * Run the NSIS installer silently and exit so it can replace our files.
 * `/S` is NSIS silent mode; `--updated` is electron-builder's flag that tells
 * the installer to keep the existing install directory and relaunch the app
 * afterwards (it is what electron-updater passes for NSIS).
 */
function launchInstallerAndQuit(installerPath: string): void {
  clientUpdate.phase = 'installing'
  emitClientUpdate()

  const args = process.platform === 'win32' ? ['/S', '--updated'] : []
  const child = spawn(installerPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.on('error', (err) => {
    failClientUpdate(`Could not start the installer: ${err.message}`)
    void dialog.showMessageBox({
      type: 'error',
      title: 'Update failed',
      message: 'Could not start the installer.',
      detail: err.message,
    })
  })
  child.unref()

  // Give the helper a moment to take the file lock, then step aside so the
  // installer can overwrite this app's files. It relaunches us at the end.
  setTimeout(() => app.quit(), 1200)
}

ipcMain.handle('client-update:start', async (_event, payload: { url?: string; version?: string }) => {
  if (updateRunning) return { ok: false, error: 'An update is already in progress.' }

  const url = String(payload?.url ?? '')
  const version = String(payload?.version ?? 'latest')
  if (!url) return { ok: false, error: 'No installer download URL was provided.' }
  if (!isAllowedInstallerUrl(url)) {
    return { ok: false, error: 'Refusing to download an installer from an untrusted host.' }
  }
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Silent client updates are only supported on Windows.' }
  }

  updateRunning = true
  try {
    const installerPath = await downloadInstaller(url, version)
    launchInstallerAndQuit(installerPath)
    return { ok: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const aborted = (err as { name?: string })?.name === 'AbortError'
    failClientUpdate(aborted ? 'Update cancelled.' : message)
    updateRunning = false
    return { ok: false, error: aborted ? 'Update cancelled.' : message }
  }
})

ipcMain.handle('client-update:cancel', () => {
  updateAbort?.abort()
  updateRunning = false
  resetClientUpdate(clientUpdate.version)
  return { ok: true }
})

ipcMain.handle('client-update:status', () => ({ ...clientUpdate }))

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
function createWindow(): void {
  const iconPath = path.join(app.getAppPath(), 'dist', 'favicon.png')
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    backgroundColor: '#f3f3f3',
    title: 'Avocado Stock Manager',
    icon: iconPath,
    // Native Windows 11 title bar: hide the OS chrome, let Windows draw the
    // caption buttons (min/max/close) as an overlay on the web content so the
    // app feels like a first-class native Windows application.
    titleBarStyle: 'hidden',
    ...(process.platform === 'win32'
      ? {
          titleBarOverlay: {
            color: '#f3f3f3',
            symbolColor: '#1b1b1b',
            height: 40,
          },
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())

  // Open external links in the system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env.VITE_DEV_SERVER_URL
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(path.join(app.getAppPath(), 'dist', 'index.html'))
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

app.whenReady().then(() => {
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
