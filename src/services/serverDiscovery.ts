// ============================================================================
// Server auto-discovery via mDNS/Bonjour + manual fallback.
// Makes Windows clients "just work" on LAN without manual IP entry.
// ============================================================================

import { BrowserWindow } from 'electron';

// Bonjour/mDNS service type for our API
const SERVICE_TYPE = '_avocado-stock-api._tcp';
const SERVICE_NAME = 'Avocado Stock Manager';

export interface DiscoveredServer {
  url: string;
  name: string;
  host: string;
  port: number;
  version?: string;
}

let mdnsBrowser: any = null;

/** Start browsing for Avocado Stock API servers on the network. */
export async function discoverServers(timeoutMs = 5000): Promise<DiscoveredServer[]> {
  // Dynamic import to avoid bundling dns-sd on Linux build
  const Bonjour = (await import('bonjour-service')).default;
  const bonjour = new Bonjour();

  const found: DiscoveredServer[] = [];
  let resolved = false;

  // mDNS discovery
  const browser = bonjour.find({ type: SERVICE_TYPE }, (service: any) => {
    if (resolved) return;
    const url = `http://${service.host}:${service.port}`;
    found.push({
      url,
      name: service.name || SERVICE_NAME,
      host: service.host,
      port: service.port,
      version: service.txt?.version,
    });
  });

  // Also try common local IPs as fallback
  const commonIps = [
    '192.168.1.100', '192.168.1.50', '192.168.0.100',
    '10.0.0.100', '172.16.0.100',
  ];
  for (const ip of commonIps) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1000);
      const res = await fetch(`http://${ip}:3001/health`, { signal: controller.signal });
      clearTimeout(timeout);
      if (res.ok) {
        found.push({ url: `http://${ip}:3001`, name: SERVICE_NAME, host: ip, port: 3001 });
      }
    } catch {
      // ignore
    }
  }

  return new Promise((resolve) => {
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        browser.stop();
        bonjour.destroy();
        // Deduplicate by URL
        const unique = found.filter((s, i, arr) => arr.findIndex(x => x.url === s.url) === i);
        resolve(unique);
      }
    }, timeoutMs);
  });
}

/** Stop any ongoing discovery. */
export function stopDiscovery() {
  if (mdnsBrowser) {
    mdnsBrowser.stop();
    mdnsBrowser = null;
  }
}

/** Advertise this server via mDNS (run on Linux server). */
export function advertiseServer(port: number, version?: string) {
  const Bonjour = require('bonjour-service').default;
  const bonjour = new Bonjour();

  bonjour.publish({
    name: SERVICE_NAME,
    type: SERVICE_TYPE,
    port,
    txt: { version: version || '1.0.0' },
  });

  return () => {
    bonjour.unpublishAll(() => bonjour.destroy());
  };
}

/** Test if a server URL is reachable and healthy. */
export async function testServer(url: string): Promise<{ ok: boolean; version?: string; error?: string }> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`${url.replace(/\/$/, '')}/health`, { signal: controller.signal });
    clearTimeout(timeout);
    if (res.ok) {
      const data = await res.json();
      return { ok: true, version: data.version };
    }
    return { ok: false, error: `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Unreachable' };
  }
}

// Single canonical key — authStore uses the same one.
const SERVER_URL_KEY = 'avocado-server-url';

/** Get saved server URL from localStorage. */
export function getSavedServerUrl(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(SERVER_URL_KEY);
}

/** Save server URL to localStorage. */
export function saveServerUrl(url: string) {
  if (typeof window !== 'undefined') {
    localStorage.setItem(SERVER_URL_KEY, url.replace(/\/$/, ''));
  }
}

/** Clear saved server URL. */
export function clearSavedServerUrl() {
  if (typeof window !== 'undefined') {
    localStorage.removeItem(SERVER_URL_KEY);
  }
}