// ============================================================================
// Wastage routes (multi-line, invoice_number optional, reason required, 3-day edit window).
// ============================================================================

import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, operatorOrAdmin } from '../middleware/auth.js';
import {
  recordWastage, recordWastageLegacy, editWastage, voidWastage, listWastage, getWastageEditDetail,
} from '../services/ledger.js';
import type { WastageInput, WastageLineInput, WastageLegacyInput, StockFilters } from '../types/inventory.js';

const wastageLineSchema = z.object({
  inventory_id: z.number().int().positive(),
  qty_pcs: z.number().positive(),
});

const wastageSchema = z.object({
  lines: z.array(wastageLineSchema).min(1),
  reason: z.enum(['RIPENING', 'DAMAGED', 'TRANSIT', 'QC', 'OTHER']),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  invoice_number: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
});

// Legacy single-line schema
const legacyWastageSchema = z.object({
  inventory_id: z.number().int().positive(),
  qty_pcs: z.number().positive(),
  reason: z.enum(['RIPENING', 'DAMAGED', 'TRANSIT', 'QC', 'OTHER']),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  notes: z.string().nullable().optional(),
});

const editWastageSchema = z.object({
  lines: z.array(wastageLineSchema).min(1),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.enum(['RIPENING', 'DAMAGED', 'TRANSIT', 'QC', 'OTHER']),
  invoice_number: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  /** Optimistic-concurrency token from GET /api/wastage/:id (optional). */
  rev: z.number().int().nonnegative().nullable().optional(),
});

export async function wastageRoutes(app: FastifyInstance) {
  // POST /api/wastage (multi-line)
  app.post('/api/wastage', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        required: ['lines', 'reason', 'movement_date'],
        properties: {
          lines: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['inventory_id', 'qty_pcs'],
              properties: { inventory_id: { type: 'integer' }, qty_pcs: { type: 'number', minimum: 1 } },
            },
          },
          reason: { type: 'string', enum: ['RIPENING', 'DAMAGED', 'TRANSIT', 'QC', 'OTHER'] },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          invoice_number: { type: ['string', 'null'] },
          notes: { type: ['string', 'null'] },
        },
      },
    },
  }, async (req, reply) => {
    const input = wastageSchema.parse(req.body) as WastageInput;
    const authReq = req as any;
    const result = recordWastage(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.code(201).send({ ok: true, data: result });
  });

  // POST /api/wastage/legacy (single line - for backward compat)
  app.post('/api/wastage/legacy', {
    preHandler: [authenticate, operatorOrAdmin],
  }, async (req, reply) => {
    const input = legacyWastageSchema.parse(req.body) as WastageLegacyInput;
    const authReq = req as any;
    const result = recordWastageLegacy(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.code(201).send({ ok: true, data: result });
  });

  // GET /api/wastage (list with filters + editability)
  app.get('/api/wastage', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const filters: StockFilters & { limit?: number; uid?: number; reason?: string } = {};
    const q = req.query as any;
    if (q.date_from) filters.date_from = q.date_from;
    if (q.date_to) filters.date_to = q.date_to;
    if (q.search) filters.search = q.search;
    if (q.branch_id) filters.branch_id = Number(q.branch_id);
    if (q.reason) filters.reason = q.reason;
    if (q.limit) filters.limit = Number(q.limit);

    const authReq = req as any;
    filters.uid = authReq.user.id;

    const wastage = listWastage(filters);
    return reply.send({ ok: true, data: wastage });
  });

  // GET /api/wastage/:id — source lots and quantities for safe transaction editing
  app.get('/api/wastage/:id', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const detail = getWastageEditDetail((req.params as any).id);
    if (!detail) return reply.code(404).send({ ok: false, error: 'Wastage record not found.' });
    return reply.send({ ok: true, data: detail });
  });

  // PATCH /api/wastage/:id (edit - 3-day window)
  app.patch('/api/wastage/:id', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      body: {
        type: 'object',
        required: ['lines', 'movement_date', 'reason'],
        properties: {
          lines: {
            type: 'array',
            minItems: 1,
            items: { type: 'object', required: ['inventory_id', 'qty_pcs'], properties: { inventory_id: { type: 'integer' }, qty_pcs: { type: 'number', minimum: 1 } } },
          },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          reason: { type: 'string', enum: ['RIPENING', 'DAMAGED', 'TRANSIT', 'QC', 'OTHER'] },
          invoice_number: { type: ['string', 'null'] },
          notes: { type: ['string', 'null'] },
        },
      },
    },
  }, async (req, reply) => {
    const txnGroup = (req.params as any).id;
    const input = editWastageSchema.parse(req.body);
    const authReq = req as any;

    const result = editWastage(
      txnGroup,
      input.lines,
      input.movement_date,
      input.reason,
      input.invoice_number ?? null,
      input.notes ?? null,
      authReq.user.id,
      authReq.user.role,
      input.rev ?? null,
    );
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // DELETE /api/wastage/:id (void - 3-day window)
  // Pass ?rev=N to make the void fail loudly if someone else changed the record.
  app.delete('/api/wastage/:id', {
    preHandler: [authenticate, operatorOrAdmin],
  }, async (req, reply) => {
    const txnGroup = (req.params as any).id;
    const authReq = req as any;
    const q = req.query as { rev?: string };
    const rev = q.rev !== undefined && q.rev !== '' ? Number(q.rev) : null;

    const result = voidWastage(txnGroup, authReq.user.id, authReq.user.role, rev);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

}