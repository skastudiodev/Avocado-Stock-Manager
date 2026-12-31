// ============================================================================
// Preload — context bridge between the renderer and Electron main.
//
// The renderer talks to the server over HTTP via window.api = legacyApi
// (assigned in src/main.tsx). The only IPC bridge exposed here is the
// client self-updater: download + silent install + restart.
// ============================================================================

import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('electronAPI', {
  /** Ask Electron to download and silently install the client update. */
  startClientUpdate: (payload: { url?: string; version?: string }) =>
    ipcRenderer.invoke('client-update:start', payload),
  /** Abort an in-flight download. */
  cancelClientUpdate: () => ipcRenderer.invoke('client-update:cancel'),
  /** Current self-update progress (phase, bytes, error). */
  clientUpdateStatus: () => ipcRenderer.invoke('client-update:status'),
  /** Subscribe to live self-update events (phase, bytes, error, version). */
  onClientUpdate: (cb: (payload: any) => void) => {
    const sub = (_event: any, payload: any) => cb(payload)
    ipcRenderer.on('client-update:event', sub)
    return () => ipcRenderer.removeListener('client-update:event', sub)
  },
})
