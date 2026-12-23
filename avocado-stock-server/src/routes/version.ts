// ============================================================================
// Version / update-check route.
//
// GET /api/version            -> cached update status (no network on this call)
// GET /api/version?refresh=1  -> force a fresh check against the repository
//
// Deliberately unauthenticated (like /health) so the Windows app can check for
// an update before the operator logs in.
// ============================================================================

import { FastifyInstance } from 'fastify';
import { checkForServerUpdate, getVersionStatus } from '../services/updateGuard.js';

export async function versionRoutes(app: FastifyInstance) {
  app.get('/api/version', async (req, reply) => {
    const q = req.query as { refresh?: string };
    const refresh = q.refresh === '1' || q.refresh === 'true';
    const data = refresh ? await checkForServerUpdate() : getVersionStatus();
    return reply.send({ ok: true, data });
  });
}
