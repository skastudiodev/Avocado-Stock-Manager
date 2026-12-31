// ============================================================================
// Modern Trade PO routes: dispatch → Receiving → GRN reconciliation.
// ============================================================================

import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, adminOnly, operatorOrAdmin } from '../middleware/auth.js';
import {
  dispatchAgainstPo, editDispatchedPo, recordPoReceiving, editPoReceiving, deletePoReceiving,
  recordPoGrn, resolvePoGrnDifference,
  listPurchaseOrders, listPoLines, deleteDispatchedPo,
} from '../services/ledger.js';
import type {
  PoDispatchInput, PoReceivingInput, PoGrnInput, StockFilters, GrnComponent, GrnResolution,
} from '../types/inventory.js';

const poDispatchLineSchema = z.object({
  inventory_id: z.number().int().positive(),
  qty_pcs: z.number().positive(),
});

const poDispatchSchema = z.object({
  po_number: z.string().min(1).max(100),
  invoice_number: z.string().nullable().optional(),
  party_id: z.number().int().positive(),
  lines: z.array(poDispatchLineSchema).min(1).optional(),
  inventory_id: z.number().int().positive().optional(),
  qty_pcs: z.number().positive().optional(),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const poReceivingSchema = z.object({
  po_id: z.number().int().positive(),
  received_pcs: z.number().int().nonnegative(),
  qc_loss_pcs: z.number().int().nonnegative(),
  returned_pcs: z.number().int().nonnegative(),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  invoice_number: z.string().nullable().optional(),
});
const poReceivingCorrectionSchema = poReceivingSchema.omit({ po_id: true }).extend({
  /** Optimistic-concurrency token from GET /api/po/list (optional). */
  rev: z.number().int().nonnegative().nullable().optional(),
});

const poGrnSchema = z.object({
  po_id: z.number().int().positive(),
  grn_number: z.string().max(100).nullable().optional(),
  received_pcs: z.number().int().nonnegative(),
  qc_loss_pcs: z.number().int().nonnegative(),
  returned_pcs: z.number().int().nonnegative(),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const poEditSchema = z.object({
  po_number: z.string().min(1).max(100),
  invoice_number: z.string().nullable().optional(),
  party_id: z.number().int().positive(),
  lines: z.array(poDispatchLineSchema).min(1),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Optimistic-concurrency token from GET /api/po/list (optional). */
  rev: z.number().int().nonnegative().nullable().optional(),
});

const grnDifferenceSchema = z.object({
  component: z.enum(['ACCEPTED', 'QC', 'RETURNED']),
  resolution: z.enum(['ACCEPTED', 'WASTAGE']),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

export async function poRoutes(app: FastifyInstance) {
  // POST /api/po/dispatch — step 1: goods leave for the party.
  app.post('/api/po/dispatch', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        required: ['po_number', 'party_id', 'movement_date'],
        properties: {
          po_number: { type: 'string' },
          invoice_number: { type: ['string', 'null'] },
          party_id: { type: 'integer' },
          lines: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['inventory_id', 'qty_pcs'],
              properties: { inventory_id: { type: 'integer' }, qty_pcs: { type: 'number', minimum: 1 } },
            },
          },
          inventory_id: { type: 'integer' },
          qty_pcs: { type: 'number', minimum: 1 },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        },
      },
    },
  }, async (req, reply) => {
    const input = poDispatchSchema.parse(req.body) as PoDispatchInput;
    const authReq = req as any;
    const result = dispatchAgainstPo(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // POST /api/po/receiving — step 2: what our operator physically received back.
  app.post('/api/po/receiving', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        required: ['po_id', 'received_pcs', 'qc_loss_pcs', 'returned_pcs', 'movement_date'],
        properties: {
          po_id: { type: 'integer' },
          received_pcs: { type: 'integer', minimum: 0 },
          qc_loss_pcs: { type: 'integer', minimum: 0 },
          returned_pcs: { type: 'integer', minimum: 0 },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          invoice_number: { type: ['string', 'null'] },
        },
      },
    },
  }, async (req, reply) => {
    const input = poReceivingSchema.parse(req.body) as PoReceivingInput;
    const authReq = req as any;
    const result = recordPoReceiving(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // POST /api/po/grn — step 3: verify the party's GRN against our Receiving.
  app.post('/api/po/grn', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        required: ['po_id', 'received_pcs', 'qc_loss_pcs', 'returned_pcs', 'movement_date'],
        properties: {
          po_id: { type: 'integer' },
          grn_number: { type: ['string', 'null'] },
          received_pcs: { type: 'integer', minimum: 0 },
          qc_loss_pcs: { type: 'integer', minimum: 0 },
          returned_pcs: { type: 'integer', minimum: 0 },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        },
      },
    },
  }, async (req, reply) => {
    const input = poGrnSchema.parse(req.body) as PoGrnInput;
    const authReq = req as any;
    const result = recordPoGrn(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // POST /api/po/:id/grn/difference — accept or waste one pending variance.
  app.post('/api/po/:id/grn/difference', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        required: ['component', 'resolution', 'movement_date'],
        properties: {
          component: { type: 'string', enum: ['ACCEPTED', 'QC', 'RETURNED'] },
          resolution: { type: 'string', enum: ['ACCEPTED', 'WASTAGE'] },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        },
      },
    },
  }, async (req, reply) => {
    const poId = Number((req.params as any).id);
    const input = grnDifferenceSchema.parse(req.body);
    const authReq = req as any;
    const result = resolvePoGrnDifference(
      poId,
      input.component as GrnComponent,
      input.resolution as GrnResolution,
      input.movement_date,
      authReq.user.id,
      authReq.user.role,
    );
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // GET /api/po/list
  app.get('/api/po/list', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {    const filters: StockFilters = {};
    const q = req.query as any;
    if (q.brand_id) filters.brand_id = Number(q.brand_id);
    if (q.container_id) filters.container_id = Number(q.container_id);
    if (q.party_id) filters.party_id = Number(q.party_id);
    if (q.branch_id) filters.branch_id = Number(q.branch_id);
    if (q.status) filters.status = q.status;
    if (q.search) filters.search = q.search;
    const pos = listPurchaseOrders(filters);
    return reply.send({ ok: true, data: pos });
  });

  // GET /api/po/:id/lines
  app.get('/api/po/:id/lines', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const poId = Number((req.params as any).id);
    const lines = listPoLines(poId);
    return reply.send({ ok: true, data: lines });
  });

  // Correct a Receiving record; operators may correct only their own recent entry.
  app.patch('/api/po/:id/receiving', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const poId = Number((req.params as any).id);
    const input = poReceivingCorrectionSchema.parse(req.body);
    const authReq = req as any;
    const result = editPoReceiving(poId, input, authReq.user.id, authReq.user.role, input.rev ?? null);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  app.delete('/api/po/:id/receiving', { preHandler: [authenticate, adminOnly] }, async (req, reply) => {
    const poId = Number((req.params as any).id);
    const authReq = req as any;
    const result = deletePoReceiving(poId, authReq.user.id, authReq.user.role);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // PATCH /api/po/:id — owner/admin edit within the window; admins may also correct a reconciled PO
  app.patch('/api/po/:id', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const poId = Number((req.params as any).id);
    const input = poEditSchema.parse(req.body);
    const authReq = req as any;
    const result = editDispatchedPo(poId, input, authReq.user.id, authReq.user.role, input.rev ?? null);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // DELETE /api/po/:id — admin void; reverses Receiving/GRN only when ledger-safe
  app.delete('/api/po/:id', { preHandler: [authenticate, adminOnly] }, async (req, reply) => {
    const poId = Number((req.params as any).id);
    const authReq = req as any;
    const result = deleteDispatchedPo(poId, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // --------------------------------------------------------------------------
  // Legacy /api/po/receipt aliases. The receipt step is now two steps, so these
  // map onto Receiving for any client that has not updated yet: a new receipt
  // records Receiving, and a correction edits Receiving. Reading a PO that has
  // already reached the GRN stage is refused rather than silently rewritten.
  // --------------------------------------------------------------------------

  const legacyReceiptSchema = poReceivingSchema;

  app.post('/api/po/receipt', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const input = legacyReceiptSchema.parse(req.body) as PoReceivingInput;
    const authReq = req as any;
    const result = recordPoReceiving(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  app.patch('/api/po/:id/receipt', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const poId = Number((req.params as any).id);
    const input = poReceivingCorrectionSchema.parse(req.body);
    const authReq = req as any;
    const result = editPoReceiving(poId, input, authReq.user.id, authReq.user.role, input.rev ?? null);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  app.delete('/api/po/:id/receipt', { preHandler: [authenticate, adminOnly] }, async (req, reply) => {
    const poId = Number((req.params as any).id);
    const authReq = req as any;
    const result = deletePoReceiving(poId, authReq.user.id, authReq.user.role);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });
}
