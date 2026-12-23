// ============================================================================
// preload — context-bridge between the status window (renderer) and the main
// gateway process. Only the four channels the window needs are exposed.
// ============================================================================

import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('gateway', {
  /** Ask main for a snapshot of the API process. */
  snapshot: () => ipcRenderer.invoke('gw-snapshot'),
  /** Stream of log lines pushed by main. */
  onApiLog: (cb) => {
    const sub = (event, text) => cb(text);
    ipcRenderer.on('api-log', sub);
    return () => ipcRenderer.removeListener('api-log', sub);
  },
  onGwLog: (cb) => {
    const sub = (event, text) => cb(text);
    ipcRenderer.on('gw-log', sub);
    return () => ipcRenderer.removeListener('gw-log', sub);
  },
  onUpdate: (cb) => {
    const sub = (event, data) => cb(data);
    ipcRenderer.on('gw-update', sub);
    return () => ipcRenderer.removeListener('gw-update', sub);
  },
});
