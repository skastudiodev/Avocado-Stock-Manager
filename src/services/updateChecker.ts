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

function isOlder(current: string, latest: string): boolean {
  const parse = (value: string) => value.replace(/^[v=]+/, '').split(/[.-]/).map(Number)
  const a = parse(current)
  const b = parse(latest)
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const currentPart = Number.isFinite(a[index]) ? a[index] : 0
    const latestPart = Number.isFinite(b[index]) ? b[index] : 0
    if (currentPart !== latestPart) return currentPart < latestPart
  }
  return false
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
      clientAvailable: clientLatest !== null && clientCurrent !== 'unknown' && isOlder(clientCurrent, clientLatest),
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
