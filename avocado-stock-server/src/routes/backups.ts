// ============================================================================
// Backup routes.
// ============================================================================

import { FastifyInstance } from 'fastify';
import { authenticate, operatorOrAdmin } from '../middleware/auth.js';
import { createBackup, listBackups } from '../db/backup.js';

export async function backupRoutes(app: FastifyInstance) {
  // POST /api/backups
  app.post('/api/backups', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        properties: { tag: { type: 'string', default: 'manual' } },
      },
    },
  }, async (req, reply) => {
    const { tag } = req.body as { tag?: string };
    const name = await createBackup(tag || 'manual');
    return reply.send({ ok: true, data: { name } });
  });

  // GET /api/backups
  app.get('/api/backups', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const backups = listBackups();
    return reply.send({ ok: true, data: backups });
  });
}