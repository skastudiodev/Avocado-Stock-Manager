// ============================================================================
// Version / update route.
//
// GET  /api/version            -> cached update status (no network on this call)
// GET  /api/version?refresh=1  -> force a fresh check against the repository
// POST /api/version/update     -> install the published server update right now
//
// GET is deliberately unauthenticated (like /health) so the Windows app can
// check for an update before the operator logs in.
//
// POST changes the machine, so it accepts exactly two callers:
//   * a signed-in ADMIN (anywhere on the network), or
//   * the gateway tray on the server machine itself, which has no login
//     session and proves itself by being loopback. Whoever sits at that
//     machine can already run the installer by hand; a client across the LAN
//     cannot.
// ============================================================================

import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { checkForServerUpdate, forceServerUpdateNow, getVersionStatus } from '../services/updateGuard.js';

/** Is this request coming from the server machine itself? */
function isLoopback(req: FastifyRequest): boolean {
  const ip = (req.ip || '').replace(/^::ffff:/, '').trim();
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

/**
 * Attach req.user when a valid ADMIN token is present. Absent or invalid
 * tokens are not an error here: the handler still allows the loopback tray.
 */
async function optionalAuth(req: FastifyRequest): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return;
  try {
    const jwt = await import('jsonwebtoken');
    const { config } = await import('../config.js');
    const { getDb } = await import('../db/database.js');
    const payload = jwt.default.verify(header.slice(7), config.jwtSecret) as { userId: number };
    const user = getDb()
      .prepare('SELECT id, username, password_hash, role, full_name, is_active, created_at, last_login FROM users WHERE id = ? AND is_active = 1')
      .get(payload.userId) as { role: string } | undefined;
    if (user) (req as { user?: { role: string } }).user = user;
  } catch {
    /* treated as anonymous */
  }
}

async function triggerUpdate(req: FastifyRequest, reply: FastifyReply) {
  const user = (req as { user?: { role?: string } }).user;
  const fromTray = isLoopback(req);

  if (!user && !fromTray) {
    return reply.code(401).send({
      ok: false,
      error: 'Sign in as ADMIN, or trigger the update from the server machine (gateway tray).',
    });
  }
  if (user && user.role !== 'ADMIN' && !fromTray) {
    return reply.code(403).send({ ok: false, error: 'Only an ADMIN can force a server update.' });
  }

  const { ok, status } = await forceServerUpdateNow();
  return reply.send({
    ok,
    data: status,
    error: ok ? undefined : status.autoUpdate.error ?? 'No newer server release is available.',
  });
}

export async function versionRoutes(app: FastifyInstance) {
  app.get('/api/version', async (req, reply) => {
    const q = req.query as { refresh?: string };
    const refresh = q.refresh === '1' || q.refresh === 'true';
    const data = refresh ? await checkForServerUpdate() : getVersionStatus();
    return reply.send({ ok: true, data });
  });

  // "Update the server now" — used by the gateway tray and by an admin who
  // does not want to wait for the next scheduled check.
  app.post('/api/version/update', { preHandler: [optionalAuth] }, triggerUpdate);
}
