// ============================================================================
// Modern Trade PO routes: dispatch, receipt (GRN), list, lines, delete.
// ============================================================================

import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, adminOnly, operatorOrAdmin } from '../middleware/auth.js';
import {
  dispatchAgainstPo, editDispatchedPo, recordPoReceipt, editPoReceipt, deletePoReceipt,
  listPurchaseOrders, listPoLines, deleteDispatchedPo,
} from '../services/ledger.js';
import type { PoDispatchInput, PoReceiptInput, StockFilters, PoDispatchLineInput } from '../types/inventory.js';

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

const poReceiptSchema = z.object({
  po_id: z.number().int().positive(),
  received_pcs: z.number().int().nonnegative(),
  qc_loss_pcs: z.number().int().nonnegative(),
  returned_pcs: z.number().int().nonnegative(),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  invoice_number: z.string().nullable().optional(),
});
const poReceiptCorrectionSchema = poReceiptSchema.omit({ po_id: true });

const poEditSchema = z.object({
  po_number: z.string().min(1).max(100),
  invoice_number: z.string().nullable().optional(),
  party_id: z.number().int().positive(),
  lines: z.array(poDispatchLineSchema).min(1),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

export async function poRoutes(app: FastifyInstance) {
  // POST /api/po/dispatch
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

  // POST /api/po/receipt (GRN)
  app.post('/api/po/receipt', {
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
    const input = poReceiptSchema.parse(req.body) as PoReceiptInput;
    const authReq = req as any;
    const result = recordPoReceipt(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // GET /api/po/list
  app.get('/api/po/list', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const filters: StockFilters = {};
    const q = req.query as any;
    if (q.brand_id) filters.brand_id = Number(q.brand_id);
    if (q.container_id) filters.container_id = Number(q.container_id);
    if (q.party_id) filters.party_id = Number(q.party_id);
    if (q.branch_id) filters.branch_id = Number(q.branch_id);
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

  // Correct a reconciled GRN; operators may correct only their own recent receipt.
  app.patch('/api/po/:id/receipt', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const poId = Number((req.params as any).id);
    const input = poReceiptCorrectionSchema.parse(req.body);
    const authReq = req as any;
    const result = editPoReceipt(poId, input, authReq.user.id, authReq.user.role);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  app.delete('/api/po/:id/receipt', { preHandler: [authenticate, adminOnly] }, async (req, reply) => {
    const poId = Number((req.params as any).id);
    const authReq = req as any;
    const result = deletePoReceipt(poId, authReq.user.id, authReq.user.role);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // PATCH /api/po/:id — owner/admin edit within the window; admins may also correct a reconciled PO
  app.patch('/api/po/:id', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const poId = Number((req.params as any).id);
    const input = poEditSchema.parse(req.body);
    const authReq = req as any;
    const result = editDispatchedPo(poId, input, authReq.user.id, authReq.user.role);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // DELETE /api/po/:id — admin void; reconciled GRNs reverse only when ledger-safe
  app.delete('/api/po/:id', { preHandler: [authenticate, adminOnly] }, async (req, reply) => {
    const poId = Number((req.params as any).id);
    const authReq = req as any;
    const result = deleteDispatchedPo(poId, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });
}