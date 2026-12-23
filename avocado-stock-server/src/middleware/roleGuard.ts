// ============================================================================
// Role-based access control middleware.
// ============================================================================

import { FastifyRequest, FastifyReply } from 'fastify';
import { AuthenticatedRequest } from './auth.js';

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