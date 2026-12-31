// ============================================================================
// preload — context-bridge between the status window (renderer) and the main
// gateway process. Only the four channels the window needs are exposed.
// ============================================================================

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gateway', {
  /** Ask main for a snapshot of the API process. */
  snapshot: () => ipcRenderer.invoke('gw-snapshot'),
  restart: () => ipcRenderer.invoke('gw-restart'),
  openLogs: () => ipcRenderer.invoke('gw-open-logs'),
  openData: () => ipcRenderer.invoke('gw-open-data'),
  /** Make the server download + install its own update immediately. */
  updateNow: () => ipcRenderer.invoke('gw-update-now'),
  /** Ask the server for its current release + self-update state. */
  updateStatus: () => ipcRenderer.invoke('gw-update-status'),
  openUpdateLog: () => ipcRenderer.invoke('gw-open-update-log'),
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
