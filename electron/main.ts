// ============================================================================
// Electron main process entry — pure renderer shell.
// All data is stored on the Linux server (Fastify + SQLite).
// No local DB, no IPC data handlers. The renderer talks to the server
// via HTTP using window.api = legacyApi (assigned in src/main.tsx).
// ============================================================================

import { app, BrowserWindow, shell } from 'electron'
import path from 'path'

let mainWindow: BrowserWindow | null = null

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
