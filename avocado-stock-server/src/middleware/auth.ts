// ============================================================================
// JWT authentication middleware for Fastify.
// ============================================================================

import { FastifyRequest, FastifyReply } from 'fastify';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { getDb } from '../db/database.js';
import type { User } from '../types/inventory.js';

/** Row coming out of the users table — includes password_hash, which User omits. */
export type UserRow = User & { password_hash: string };

export interface AuthenticatedRequest extends FastifyRequest {
  user: UserRow;
}

/** Verify JWT and attach user to request. */
export async function authenticate(req: FastifyRequest, reply: FastifyReply) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return reply.code(401).send({ ok: false, error: 'Missing or invalid Authorization header' });
  }

  const token = authHeader.slice(7);
  try {
    const payload = jwt.verify(token, config.jwtSecret) as { userId: number; username: string; role: string };
    const user = getDb().prepare(
      `SELECT id, username, password_hash, role, full_name, is_active, created_at, last_login
       FROM users WHERE id = ? AND is_active = 1`
    ).get(payload.userId) as UserRow | undefined;

    if (!user) {
      return reply.code(401).send({ ok: false, error: 'User not found or inactive' });
    }

    (req as AuthenticatedRequest).user = user;
  } catch (err) {
    return reply.code(401).send({ ok: false, error: 'Invalid or expired token' });
  }
}

/** Generate JWT for a user. */
export function generateToken(user: UserRow): string {
  return jwt.sign(
    { userId: user.id, username: user.username, role: user.role },
    config.jwtSecret as string,
    { expiresIn: config.jwtExpiresIn } as import('jsonwebtoken').SignOptions,
  ) as string;
}

/** Verify password against bcrypt hash. */
export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  const bcrypt = await import('bcrypt');
  return bcrypt.compare(plain, hash);
}

/** Hash password with bcrypt. */
export async function hashPassword(plain: string): Promise<string> {
  const bcrypt = await import('bcrypt');
  return bcrypt.hash(plain, 10);
}

export type UserRole = 'ADMIN' | 'OPERATOR' | 'VIEWER';

/** Require specific role(s). */
export function requireRole(...allowedRoles: UserRole[]) {
  return async function roleGuard(req: FastifyRequest, reply: FastifyReply) {
    const authReq = req as AuthenticatedRequest;
    if (!authReq.user) {
      return reply.code(401).send({ ok: false, error: 'Not authenticated' });
    }
    if (!allowedRoles.includes(authReq.user.role)) {
      return reply.code(403).send({ ok: false, error: `Requires role: ${allowedRoles.join(' or ')}` });
    }
  };
}

/** Admin only. */
export const adminOnly = requireRole('ADMIN');

/** Admin or Operator (can write data). */
export const operatorOrAdmin = requireRole('ADMIN', 'OPERATOR');

/** Any authenticated user (Viewer can read). */
export const anyAuth = requireRole('ADMIN', 'OPERATOR', 'VIEWER');
