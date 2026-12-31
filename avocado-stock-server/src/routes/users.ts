// ============================================================================
// User management routes (Admin only).
// ============================================================================

import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, adminOnly, hashPassword } from '../middleware/auth.js';
import { getDb, transact, clearUserAuditReferences } from '../db/database.js';
import { dropPresence } from '../services/sync.js';
import type { User, UserUpdateInput } from '../types/inventory.js';

const updateUserSchema = z.object({
  role: z.enum(['ADMIN', 'OPERATOR', 'VIEWER']).optional(),
  full_name: z.string().max(100).nullable().optional(),
  is_active: z.union([z.literal(0), z.literal(1)]).optional(),
  password: z.string().min(8).max(128).optional(),
});

export async function usersRoutes(app: FastifyInstance) {
  // GET /api/users - List all users (Admin only)
  app.get('/api/users', {
    preHandler: [authenticate, adminOnly],
  }, async (req, reply) => {
    const users = getDb().prepare(
      `SELECT id, username, role, full_name, is_active, created_at, last_login
       FROM users ORDER BY created_at DESC`
    ).all() as User[];

    return reply.send({ ok: true, data: users });
  });

  // PATCH /api/users/:id - Update user (Admin only)
  app.patch('/api/users/:id', {
    preHandler: [authenticate, adminOnly],
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      body: {
        type: 'object',
        properties: {
          role: { type: 'string', enum: ['ADMIN', 'OPERATOR', 'VIEWER'] },
          full_name: { type: ['string', 'null'], maxLength: 100 },
          is_active: { type: 'integer', enum: [0, 1] },
          password: { type: 'string', minLength: 8, maxLength: 128 },
        },
      },
    },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const updates = updateUserSchema.parse(req.body);
    const userId = Number(id);

    // Prevent self-demotion from admin
    const authReq = req as any;
    if (userId === authReq.user.id && updates.role && updates.role !== 'ADMIN') {
      return reply.code(400).send({ ok: false, error: 'Cannot change your own admin role' });
    }

    // Prevent deactivating the last admin
    if (updates.is_active === 0) {
      const adminCount = getDb().prepare(`SELECT COUNT(*) as n FROM users WHERE role = 'ADMIN' AND is_active = 1`).get() as { n: number };
      const target = getDb().prepare(`SELECT role, is_active FROM users WHERE id = ?`).get(userId) as { role: string; is_active: number } | undefined;
      if (target?.role === 'ADMIN' && target.is_active === 1 && adminCount.n <= 1) {
        return reply.code(400).send({ ok: false, error: 'Cannot deactivate the last active admin' });
      }
    }

    const setParts: string[] = [];
    const params: any[] = [];

    if (updates.role !== undefined) { setParts.push('role = ?'); params.push(updates.role); }
    if (updates.full_name !== undefined) { setParts.push('full_name = ?'); params.push(updates.full_name); }
    if (updates.is_active !== undefined) { setParts.push('is_active = ?'); params.push(updates.is_active); }
    if (updates.password !== undefined) {
      setParts.push('password_hash = ?');
      params.push(await hashPassword(updates.password));
    }

    if (setParts.length === 0) {
      return reply.code(400).send({ ok: false, error: 'No valid fields to update' });
    }

    params.push(userId);
    getDb().prepare(`UPDATE users SET ${setParts.join(', ')} WHERE id = ?`).run(...params);

    const updated = getDb().prepare(
      `SELECT id, username, role, full_name, is_active, created_at, last_login FROM users WHERE id = ?`
    ).get(userId);

    return reply.send({ ok: true, data: updated });
  });

  // DELETE /api/users/:id - Soft delete (deactivate) user (Admin only)
  app.delete('/api/users/:id', {
    preHandler: [authenticate, adminOnly],
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const userId = Number(id);
    const authReq = req as any;

    if (userId === authReq.user.id) {
      return reply.code(400).send({ ok: false, error: 'Cannot delete yourself' });
    }

    const adminCount = getDb().prepare(`SELECT COUNT(*) as n FROM users WHERE role = 'ADMIN' AND is_active = 1`).get() as { n: number };
    const target = getDb().prepare(`SELECT role, is_active FROM users WHERE id = ?`).get(userId) as { role: string; is_active: number } | undefined;
    if (target?.role === 'ADMIN' && target.is_active === 1 && adminCount.n <= 1) {
      return reply.code(400).send({ ok: false, error: 'Cannot delete the last active admin' });
    }

    getDb().prepare(`UPDATE users SET is_active = 0 WHERE id = ?`).run(userId);

    return reply.send({ ok: true, data: { message: 'User deactivated' } });
  });

  // DELETE /api/users/:id/hard - Hard delete user (Admin only).
  // Removes the row after clearing audit FKs that reference it.
  app.delete('/api/users/:id/hard', {
    preHandler: [authenticate, adminOnly],
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const userId = Number(id);
    const authReq = req as any;

    if (userId === authReq.user.id) {
      return reply.code(400).send({ ok: false, error: 'Cannot delete yourself' });
    }

    const target = getDb()
      .prepare(`SELECT id, username, role, is_active FROM users WHERE id = ?`)
      .get(userId) as { id: number; username: string; role: string; is_active: number } | undefined;
    if (!target) {
      return reply.code(404).send({ ok: false, error: 'User not found' });
    }

    if (target.role === 'ADMIN' && target.is_active === 1) {
      const adminCount = getDb()
        .prepare(`SELECT COUNT(*) as n FROM users WHERE role = 'ADMIN' AND is_active = 1`)
        .get() as { n: number };
      if (adminCount.n <= 1) {
        return reply.code(400).send({ ok: false, error: 'Cannot delete the last active admin' });
      }
    }

    // Which tables point at users(id) is read from the schema itself, so a
    // hard delete can no longer fail with "FOREIGN KEY constraint failed"
    // because some audit column was missing from a hand-written list.
    const db = getDb();
    try {
      transact(() => {
        const clearedColumns = clearUserAuditReferences(db, userId);
        db.prepare(`DELETE FROM users WHERE id = ?`).run(userId);
        return clearedColumns;
      }, { kind: 'users', summary: `User "${target.username}" deleted` });
    } catch (err) {
      // An FK we somehow did not cover is a data problem, not a crash: say so.
      if ((err as { code?: string })?.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
        return reply.code(409).send({
          ok: false,
          error:
            `Cannot delete ${target.username}: a record still references them and could not be detached. ` +
            'Deactivate the user instead — that blocks the account immediately.',
        });
      }
      throw err;
    }

    dropPresence(userId);
    return reply.send({ ok: true, data: { message: 'User deleted' } });
  });
}