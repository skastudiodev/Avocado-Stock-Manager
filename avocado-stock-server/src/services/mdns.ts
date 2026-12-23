// ============================================================================
// mdns — advertise this server so Windows clients can find it without typing an
// IP.
//
// The client already browses for `_avocado-stock-api._tcp`
// (src/services/serverDiscovery.ts) but nothing on the server ever published it,
// so auto-discovery silently degraded to five hardcoded IPs + manual entry.
//
// Best-effort by design: mDNS needs multicast, which is blocked on some VLANs,
// in Tailscale-by-default setups, and by some Wi-Fi APs. Failing to advertise
// must never stop the API from listening.
// ============================================================================

import { SERVER_VERSION } from '../version.js';

// MUST stay byte-identical to SERVICE_TYPE in the client
// (src/services/serverDiscovery.ts). Verified empirically against
// bonjour-service 1.x: publish({type:'avocado-stock-api'}) registers
// 'avocado-stock-api._tcp.local', which a browse for
// '_avocado-stock-api._tcp' does NOT match. The library does not normalize the
// leading underscores, so the full form is the only one that works.
const SERVICE_TYPE = '_avocado-stock-api._tcp';
const SERVICE_NAME = 'Avocado Stock Manager';

export interface AdvertiseOptions {
  port: number;
  /** Extra TXT fields, e.g. the LAN/tailscale host the operator should use. */
  txt?: Record<string, string>;
}

/**
 * Publish the service. Returns a disposer that unpublishes and tears the
 * responder down. Returns a no-op when publishing is unavailable.
 */
export async function advertiseServer({ port, txt = {} }: AdvertiseOptions): Promise<() => void> {
  let bonjour: any;
  try {
    // Dynamic import keeps the dependency optional at runtime and mirrors how
    // the client loads it, so a broken/absent bonjour never blocks startup.
    const mod = await import('bonjour-service');
    const Bonjour = (mod as any).default ?? mod;
    bonjour = new Bonjour();
  } catch (err) {
    console.warn(`[mdns] unavailable, auto-discovery disabled: ${(err as Error)?.message}`);
    return () => undefined;
  }

  try {
    const publisher = bonjour.publish({
      name: SERVICE_NAME,
      type: SERVICE_TYPE,
      port,
      txt: { version: SERVER_VERSION, ...txt },
    });

    publisher?.on?.('error', (err: Error) => {
      console.warn(`[mdns] publish error: ${err?.message}`);
    });

    console.log(`[mdns] advertising "${SERVICE_NAME}" as ${SERVICE_TYPE} on port ${port} (v${SERVER_VERSION})`);

    return () => {
      try {
        bonjour.unpublishAll(() => {
          try {
            bonjour.destroy();
          } catch {
            /* already gone */
          }
        });
        console.log('[mdns] unpublished.');
      } catch {
        /* best effort */
      }
    };
  } catch (err) {
    console.warn(`[mdns] could not publish: ${(err as Error)?.message}`);
    try {
      bonjour.destroy();
    } catch {
      /* ignore */
    }
    return () => undefined;
  }
}
