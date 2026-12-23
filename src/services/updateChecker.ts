// ============================================================================
// updateChecker — checks the server version against the client version
// and reports if an update is available.
// ============================================================================

import { getServerUrl } from './authStore';

export interface UpdateInfo {
  available: boolean;
  currentVersion: string;
  serverVersion: string;
}

/** Fetch the server version from /health and compare with client version. */
export async function checkForUpdate(): Promise<UpdateInfo | null> {
  const serverUrl = await getServerUrl();
  if (!serverUrl) return null;

  const currentVersion = import.meta.env?.VITE_APP_VERSION || 'unknown';

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const res = await fetch(`${serverUrl.replace(/\/$/, '')}/health`, {
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!res.ok) return null;

    const data = await res.json();
    const serverVersion: string = data?.version ?? 'unknown';

    return {
      available: serverVersion !== 'unknown' && serverVersion !== currentVersion,
      currentVersion,
      serverVersion,
    };
  } catch {
    return null;
  }
}
