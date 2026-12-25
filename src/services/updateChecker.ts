import { getServerUrl } from './authStore'

export interface UpdateInfo {
  clientCurrent: string
  clientLatest: string | null
  clientAvailable: boolean
  clientDownloadUrl: string | null
  serverCurrent: string
  serverLatest: string | null
  serverAvailable: boolean
  serverDownloadUrl: string | null
  releaseName: string | null
  releaseUrl: string | null
  checkError: string | null
}

export function isNewerReleaseAvailable(current: string, latest: string): boolean {
  const normalize = (value: string) => value.trim().replace(/^[v=]+/i, '').toLowerCase()
  const currentVersion = normalize(current)
  const latestVersion = normalize(latest)
  const parseCore = (value: string): number[] | null => {
    const match = value.match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/)
    return match ? match.slice(1, 4).map(Number) : null
  }
  const currentCore = parseCore(currentVersion)
  const latestCore = parseCore(latestVersion)
  if (!currentCore || !latestCore) return false

  for (let index = 0; index < currentCore.length; index++) {
    if (currentCore[index] !== latestCore[index]) {
      return currentCore[index] < latestCore[index]
    }
  }
  return currentVersion !== latestVersion
}

/** Read latest client/server installers from the server's cached GitHub release status. */
export async function checkForUpdate(forceRefresh = false): Promise<UpdateInfo | null> {
  const clientCurrent = import.meta.env?.VITE_APP_VERSION || 'unknown'
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const serverUrl = await getServerUrl()
    if (!serverUrl) return null
    const endpoint = `${serverUrl.replace(/\/$/, '')}/api/version${forceRefresh ? '?refresh=1' : ''}`
    const controller = new AbortController()
    timeout = setTimeout(() => controller.abort(), 10000)
    let status: {
      current?: string
      latest?: string | null
      updateAvailable?: boolean
      downloadUrl?: string | null
      clientLatest?: string | null
      clientDownloadUrl?: string | null
      releaseName?: string | null
      releaseUrl?: string | null
      lastError?: string | null
    } | undefined
    const res = await fetch(endpoint, { signal: controller.signal })
    if (!res.ok) throw new Error(`Release check failed with HTTP ${res.status}.`)
    const payload = await res.json() as {
      data?: typeof status
    }
    status = payload.data
    if (!status?.current) throw new Error('The server returned an invalid release status.')

    const serverLatest = status.latest ?? null
    const clientLatest = status.clientLatest ?? null
    return {
      clientCurrent,
      clientLatest,
      clientAvailable: clientLatest !== null && clientCurrent !== 'unknown' &&
        isNewerReleaseAvailable(clientCurrent, clientLatest),
      clientDownloadUrl: status.clientDownloadUrl ?? null,
      serverCurrent: status.current,
      serverLatest,
      serverAvailable: status.updateAvailable === true,
      serverDownloadUrl: status.downloadUrl ?? null,
      releaseName: status.releaseName ?? null,
      releaseUrl: status.releaseUrl ?? null,
      checkError: status.lastError ?? null,
    }
  } catch (error) {
    return {
      clientCurrent,
      clientLatest: null,
      clientAvailable: false,
      clientDownloadUrl: null,
      serverCurrent: 'unknown',
      serverLatest: null,
      serverAvailable: false,
      serverDownloadUrl: null,
      releaseName: null,
      releaseUrl: null,
      checkError: error instanceof Error ? error.message : String(error),
    }
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}
