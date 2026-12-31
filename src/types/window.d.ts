// Ambient typing for the preload bridges (window.api + window.electronAPI).
import type { StockApi } from './api'

/** Self-update IPC exposed by electron/preload.ts. */
export interface ElectronUpdateAPI {
  startClientUpdate: (payload: { url?: string; version?: string }) => Promise<{ ok: boolean; error?: string }>
  cancelClientUpdate: () => Promise<{ ok: boolean }>
  clientUpdateStatus: () => Promise<{
    phase: 'idle' | 'downloading' | 'verifying' | 'installing' | 'failed'
    downloadedBytes: number
    totalBytes: number | null
    version: string | null
    error: string | null
  }>
  onClientUpdate: (cb: (payload: any) => void) => () => void
}

declare global {
  interface Window {
    api: StockApi
    /** Present only when running inside the Electron shell. */
    electronAPI?: ElectronUpdateAPI
  }
}

export {}
