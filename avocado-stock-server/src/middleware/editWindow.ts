// ============================================================================
// 3-day edit window enforcement middleware for sales & wastage.
// ============================================================================

import { FastifyRequest, FastifyReply } from 'fastify';
import { AuthenticatedRequest } from './auth.js';
import { getDb } from '../db/database.js';

const EDIT_WINDOW_DAYS = 3;

/** Check if a record is within the edit window and owned by the user (or admin). */
export async function enforceEditWindow(
  table: 'sale_records' | 'wastage_records',
  req: FastifyRequest,
  reply: FastifyReply,
) {
  const authReq = req as AuthenticatedRequest;
  const user = authReq.user;
  if (!user) {
    return reply.code(401).send({ ok: false, error: 'Not authenticated' });
  }

  const txnGroup = (req.params as any).id || (req.params as any).txnGroup;
  if (!txnGroup) {
    return reply.code(400).send({ ok: false, error: 'Transaction group ID required' });
  }

  const record = getDb().prepare(
    `SELECT id, created_at, created_by_user_id, status FROM ${table} WHERE id = ?`
  ).get(txnGroup) as { id: string; created_at: string; created_by_user_id: number | null; status: string } | undefined;

  if (!record) {
    return reply.code(404).send({ ok: false, error: 'Record not found' });
  }

  if (record.status === 'VOIDED') {
    return reply.code(400).send({ ok: false, error: 'Record is voided' });
  }

  const isOwner = record.created_by_user_id === user.id;
  const createdAt = new Date(record.created_at);
  const now = new Date();
  const diffDays = (now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24);
  const withinWindow = diffDays <= EDIT_WINDOW_DAYS;

  if (user.role !== 'ADMIN' && (!isOwner || !withinWindow)) {
    return reply.code(403).send({
      ok: false,
      error: `Edit window expired (${EDIT_WINDOW_DAYS} days) or not the record owner. Only admin can modify.`,
    });
  }

  // Attach record info to request for use in handler
  (req as any).editRecord = record;
}