import { useEffect, useRef, useState } from 'react'
import { checkForUpdate } from '../services/updateChecker'
import type { UpdateInfo } from '../services/updateChecker'
import type { ElectronUpdateAPI } from '../types/window'

type InstallPhase = 'idle' | 'downloading' | 'verifying' | 'installing' | 'failed'

interface InstallProgress {
  phase: InstallPhase
  downloadedBytes: number
  totalBytes: number | null
  version: string | null
  error: string | null
}

export default function UpdateNotifier(): JSX.Element | null {
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null)
  const [dismissedRelease, setDismissedRelease] = useState<string | null>(null)
  const [installProgress, setInstallProgress] = useState<InstallProgress | null>(null)
  const cancelled = useRef(false)

  useEffect(() => {
    cancelled.current = false
    const refresh = async (forceRefresh: boolean) => {
      const info = await checkForUpdate(forceRefresh)
      if (!cancelled.current && info) setUpdateInfo(info)
    }

    void refresh(true)
    const timer = setInterval(() => void refresh(false), 15 * 60 * 1000)
    return () => {
      cancelled.current = true
      clearInterval(timer)
    }
  }, [])

  const hasUpdate = !!updateInfo && updateInfo.clientAvailable
  const clientLatest = updateInfo?.clientLatest
  const clientCurrent = updateInfo?.clientCurrent ?? 'unknown'
  const clientDownloadUrl = updateInfo?.clientDownloadUrl ?? null
  const releaseKey = updateInfo?.releaseName ?? clientLatest ?? 'latest'

  // Live self-update stream from Electron main.
  useEffect(() => {
    const on = (window as any).electronAPI?.onClientUpdate
    if (!on) return
    const unsub = on((payload: any) => setInstallProgress(payload))
    return () => unsub()
  }, [])

  const installing = !!installProgress
  const busy = installing
    ? (installProgress.phase === 'downloading' ||
        installProgress.phase === 'verifying' ||
        installProgress.phase === 'installing')
    : false

  const eAPI = (window as Window & { electronAPI?: ElectronUpdateAPI }).electronAPI

  if (!updateInfo || (!hasUpdate && !busy && !updateInfo.checkError)) return null
  if (dismissedRelease === releaseKey && !busy) return null

  const pct =
    installProgress && installProgress.totalBytes
      ? Math.min(100, Math.round((installProgress.downloadedBytes / installProgress.totalBytes) * 100))
      : undefined

  return (
    <div className="fixed top-4 left-4 z-50 max-w-sm rounded-lg border bg-white p-4 shadow-xl">
      <div className="flex items-start gap-3">
        <span className="text-2xl" aria-hidden="true">
          {busy ? '⬇️' : hasUpdate ? '🔔' : '⚠️'}
        </span>
        <div className="flex-1">
          <h3 className="text-sm font-bold text-gray-900">
            {installing && busy ? 'Installing update…' : hasUpdate ? 'Client update available' : 'Release check failed'}
          </h3>
          {updateInfo.checkError && !busy && (
            <p className="mt-1 text-xs text-gray-600">
              Could not check GitHub releases: {updateInfo.checkError}
            </p>
          )}
          {hasUpdate && !busy && (
            <p className="mt-1 text-xs text-gray-700">
              Client: {clientCurrent} → {clientLatest}
            </p>
          )}
          <div className="mt-3">
            {/* Auto-install flow with progress */}
            {busy && (
              <>
                {pct !== undefined && (
                  <div className="mb-2 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                    <div className="h-full bg-amber-600" style={{ width: `${pct}%` }}></div>
                  </div>
                )}
                <div className="text-xs text-gray-600 mb-2">
                  {installProgress?.phase === 'downloading'
                    ? `Downloading v${installProgress.version ?? '…'} ${pct ?? 0}%`
                    : installProgress?.phase === 'verifying'
                      ? 'Verifying installer…'
                      : 'Installing — Avocado Stock Manager will restart when done.'}
                </div>
                {eAPI && (
                  <button
                    onClick={() => eAPI.cancelClientUpdate()}
                    className="rounded bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-800 hover:bg-amber-200"
                  >
                    Cancel
                  </button>
                )}
                {installProgress?.error && (
                  <div className="mt-2 text-xs text-red-600 bg-red-50 rounded p-2">
                    Failed: {installProgress.error}
                  </div>
                )}
              </>
            )}

            {/* Not installed yet — offer Update now */}
            {!busy && hasUpdate && updateInfo.clientAvailable && clientDownloadUrl && eAPI && (
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={() => {
                    setInstallProgress({ phase: 'downloading', downloadedBytes: 0, totalBytes: null, version: clientLatest ?? null, error: null })
                    void eAPI.startClientUpdate({ url: clientDownloadUrl, version: clientLatest ?? 'latest' })
                  }}
                  className="rounded bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700"
                >
                  Update now
                </button>
                <button
                  onClick={() => window.open(updateInfo.clientDownloadUrl!, '_blank', 'noopener,noreferrer')}
                  className="rounded border px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50"
                >
                  Download instead
                </button>
                <a
                  href={updateInfo.releaseUrl ?? '#'}
                  target="_blank"
                  rel="noreferrer"
                  className="px-1 py-1.5 text-xs font-semibold text-gray-600 underline"
                >
                  Release details
                </a>
              </div>
            )}
          </div>
        </div>
        <button
          aria-label="Dismiss release notification"
          onClick={() => setDismissedRelease(releaseKey)}
          className="text-gray-400 hover:text-gray-600 underline"
        >
          Dismiss
        </button>
      </div>
    </div>
  )
}
