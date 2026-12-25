import { useEffect, useState } from 'react'
import { checkForUpdate } from '../services/updateChecker'
import type { UpdateInfo } from '../services/updateChecker'

export default function UpdateNotifier(): JSX.Element | null {
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null)
  const [dismissedRelease, setDismissedRelease] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const refresh = async (forceRefresh: boolean) => {
      const info = await checkForUpdate(forceRefresh)
      if (!cancelled && info) setUpdateInfo(info)
    }

    void refresh(true)
    const timer = setInterval(() => void refresh(false), 15 * 60 * 1000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  const hasUpdate = !!updateInfo && (updateInfo.clientAvailable || updateInfo.serverAvailable)
  if (!updateInfo || (!hasUpdate && !updateInfo.checkError)) return null
  const releaseKey = updateInfo.releaseName ?? updateInfo.clientLatest ?? updateInfo.serverLatest ?? 'latest'
  if (dismissedRelease === releaseKey) return null

  return (
    <div className="fixed top-4 left-4 z-50 max-w-sm rounded-lg border border-amber-300 bg-amber-50 p-4 shadow-lg">
      <div className="flex items-start gap-3">
        <span className="text-2xl" aria-hidden="true">🔔</span>
        <div className="flex-1">
          <h3 className="text-sm font-bold text-amber-900">
            {hasUpdate ? 'GitHub release available' : 'Release check failed'}
          </h3>
          {updateInfo.checkError && (
            <p className="mt-1 text-xs text-amber-800">Could not check GitHub releases: {updateInfo.checkError}</p>
          )}
          {updateInfo.clientAvailable && (
            <p className="mt-1 text-xs text-amber-800">
              Client: {updateInfo.clientCurrent} → {updateInfo.clientLatest}
            </p>
          )}
          {updateInfo.serverAvailable && (
            <p className="mt-1 text-xs text-amber-800">
              Server: {updateInfo.serverCurrent} → {updateInfo.serverLatest}
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {updateInfo.clientAvailable && updateInfo.clientDownloadUrl && (
              <button
                onClick={() => window.open(updateInfo.clientDownloadUrl!, '_blank', 'noopener,noreferrer')}
                className="rounded bg-amber-700 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-800"
              >
                Download client
              </button>
            )}
            {updateInfo.serverAvailable && updateInfo.serverDownloadUrl && (
              <button
                onClick={() => window.open(updateInfo.serverDownloadUrl!, '_blank', 'noopener,noreferrer')}
                className="rounded border border-amber-700 px-2.5 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100"
              >
                Download server
              </button>
            )}
            {updateInfo.releaseUrl && (
              <a
                href={updateInfo.releaseUrl}
                target="_blank"
                rel="noreferrer"
                className="px-1 py-1.5 text-xs font-semibold text-amber-800 underline"
              >
                Release details
              </a>
            )}
          </div>
        </div>
        <button
          aria-label="Dismiss release notification"
          onClick={() => setDismissedRelease(releaseKey)}
          className="text-amber-600 hover:text-amber-800 underline"
        >
          Dismiss
        </button>
      </div>
    </div>
  )
}
