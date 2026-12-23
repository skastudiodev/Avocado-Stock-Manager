// ============================================================================
// Authentication routes: login, me, change-password, register (admin only).
// ============================================================================

import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, generateToken, verifyPassword, hashPassword, type UserRow } from '../middleware/auth.js';
import { adminOnly, anyAuth } from '../middleware/roleGuard.js';
import { getDb } from '../db/database.js';
import type { User, UserCreateInput } from '../types/inventory.js';

const loginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});

const changePasswordSchema = z.object({
  oldPassword: z.string().min(1),
  newPassword: z.string().min(8).max(128),
});

const registerSchema = z.object({
  username: z.string().min(3).max(50),
  password: z.string().min(8).max(128),
  role: z.enum(['ADMIN', 'OPERATOR', 'VIEWER']),
  full_name: z.string().max(100).optional(),
});

export async function authRoutes(app: FastifyInstance) {
  // POST /api/auth/login
  app.post('/api/auth/login', {
    schema: {
      body: {
        type: 'object',
        required: ['username', 'password'],
        properties: { username: { type: 'string' }, password: { type: 'string' } },
      },
    },
  }, async (req, reply) => {
    const { username, password } = loginSchema.parse(req.body);
    const user = getDb().prepare(
      `SELECT id, username, password_hash, role, full_name, is_active, created_at, last_login
       FROM users WHERE username = ? COLLATE NOCASE`
    ).get(username) as User | undefined;

    if (!user || !user.is_active) {
      return reply.code(401).send({ ok: false, error: 'Invalid credentials' });
    }

    const row = user as UserRow;
    const valid = await verifyPassword(password, row.password_hash);
    if (!valid) {
      return reply.code(401).send({ ok: false, error: 'Invalid credentials' });
    }

    // Update last_login
    getDb().prepare(`UPDATE users SET last_login = datetime('now') WHERE id = ?`).run(row.id);

    const token = generateToken(row);
    const { password_hash, ...safeUser } = row;
    return reply.send({ ok: true, data: { token, user: safeUser } });
  });

  // GET /api/auth/me
  app.get('/api/auth/me', {
    preHandler: [authenticate],
  }, async (req, reply) => {
    const authReq = req as any;
    const { password_hash, ...safeUser } = authReq.user;
    return reply.send({ ok: true, data: safeUser });
  });

  // POST /api/auth/change-password
  app.post('/api/auth/change-password', {
    preHandler: [authenticate],
    schema: {
      body: {
        type: 'object',
        required: ['oldPassword', 'newPassword'],
        properties: { oldPassword: { type: 'string' }, newPassword: { type: 'string' } },
      },
    },
  }, async (req, reply) => {
    const authReq = req as any;
    const user = authReq.user;
    const { oldPassword, newPassword } = changePasswordSchema.parse(req.body);

    const valid = await verifyPassword(oldPassword, user.password_hash);
    if (!valid) {
      return reply.code(400).send({ ok: false, error: 'Current password is incorrect' });
    }

    const newHash = await hashPassword(newPassword);
    getDb().prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(newHash, user.id);

    return reply.send({ ok: true, data: { message: 'Password changed successfully' } });
  });

  // POST /api/auth/register (Admin only - create new user)
  app.post('/api/users', {
    preHandler: [authenticate, adminOnly],
    schema: {
      body: {
        type: 'object',
        required: ['username', 'password', 'role'],
        properties: {
          username: { type: 'string', minLength: 3, maxLength: 50 },
          password: { type: 'string', minLength: 8, maxLength: 128 },
          role: { type: 'string', enum: ['ADMIN', 'OPERATOR', 'VIEWER'] },
          full_name: { type: 'string', maxLength: 100 },
        },
      },
    },
  }, async (req, reply) => {
    const { username, password, role, full_name } = registerSchema.parse(req.body);

    const existing = getDb().prepare(`SELECT id FROM users WHERE username = ? COLLATE NOCASE`).get(username);
    if (existing) {
      return reply.code(400).send({ ok: false, error: 'Username already exists' });
    }

    const passwordHash = await hashPassword(password);
    const res = getDb().prepare(
      `INSERT INTO users (username, password_hash, role, full_name) VALUES (?, ?, ?, ?)`
    ).run(username, passwordHash, role, full_name ?? null);

    return reply.code(201).send({
      ok: true,
      data: { id: Number(res.lastInsertRowid), username, role, full_name: full_name ?? null },
    });
  });
}