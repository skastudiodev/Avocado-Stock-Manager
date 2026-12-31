// ============================================================================
// Sales routes (multi-line, GT/TWO_NO parties, invoice_number, 3-day edit window).
// ============================================================================

import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, operatorOrAdmin } from '../middleware/auth.js';
import {
  recordSale, recordSaleLegacy, editSale, voidSale, listSales, getSaleEditDetail,
} from '../services/ledger.js';
import type { SaleInput, SaleLineInput, SaleLegacyInput, StockFilters } from '../types/inventory.js';
import type { SaleSummaryRow } from '../services/ledger.js';

const saleLineSchema = z.object({
  inventory_id: z.number().int().positive(),
  qty_pcs: z.number().positive(),
});

const saleSchema = z.object({
  lines: z.array(saleLineSchema).min(1),
  party_id: z.number().int().positive(),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  invoice_number: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
});

// Legacy single-line schema
const legacySaleSchema = z.object({
  inventory_id: z.number().int().positive(),
  qty_pcs: z.number().positive(),
  party_id: z.number().int().positive(),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  notes: z.string().nullable().optional(),
});

const editSaleSchema = z.object({
  lines: z.array(saleLineSchema).min(1),
  party_id: z.number().int().positive().optional(),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  invoice_number: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  /** Optimistic-concurrency token from GET /api/sales/:id. Optional so older
   *  clients keep working; when present a stale edit is rejected with 409. */
  rev: z.number().int().nonnegative().nullable().optional(),
});

export async function saleRoutes(app: FastifyInstance) {
  // POST /api/sales (multi-line)
  app.post('/api/sales', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        required: ['lines', 'party_id', 'movement_date'],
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
          party_id: { type: 'integer' },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          invoice_number: { type: ['string', 'null'] },
          notes: { type: ['string', 'null'] },
        },
      },
    },
  }, async (req, reply) => {
    const input = saleSchema.parse(req.body) as SaleInput;
    const authReq = req as any;

    // Validate party is GT or TWO_NO (not MT)
    const party = app.db.prepare(`SELECT channel FROM parties WHERE id = ?`).get(input.party_id) as { channel: string } | undefined;
    if (!party) return reply.code(400).send({ ok: false, error: 'Party not found' });
    if (party.channel === 'MT') return reply.code(400).send({ ok: false, error: 'Modern Trade parties should use PO/GRN, not Sales.' });

    const result = recordSale(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.code(201).send({ ok: true, data: result });
  });

  // POST /api/sales/legacy (single line - for backward compat)
  app.post('/api/sales/legacy', {
    preHandler: [authenticate, operatorOrAdmin],
  }, async (req, reply) => {
    const input = legacySaleSchema.parse(req.body) as SaleLegacyInput;
    const authReq = req as any;
    const result = recordSaleLegacy(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.code(201).send({ ok: true, data: result });
  });

  // GET /api/sales (list with filters + editability)
  app.get('/api/sales', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const filters: StockFilters & { limit?: number; uid?: number } = {};
    const q = req.query as any;
    if (q.party_id) filters.party_id = Number(q.party_id);
    if (q.date_from) filters.date_from = q.date_from;
    if (q.date_to) filters.date_to = q.date_to;
    if (q.search) filters.search = q.search;
    if (q.branch_id) filters.branch_id = Number(q.branch_id);
    if (q.limit) filters.limit = Number(q.limit);

    // Pass current user ID for editability check
    const authReq = req as any;
    filters.uid = authReq.user.id;

    const sales = listSales(filters);
    return reply.send({ ok: true, data: sales });
  });

  // GET /api/sales/:id — source lots and quantities for safe transaction editing
  app.get('/api/sales/:id', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const detail = getSaleEditDetail((req.params as any).id);
    if (!detail) return reply.code(404).send({ ok: false, error: 'Sale record not found.' });
    return reply.send({ ok: true, data: detail });
  });

  // PATCH /api/sales/:id (edit - 3-day window enforced by middleware)
  app.patch('/api/sales/:id', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      body: {
        type: 'object',
        required: ['lines', 'movement_date'],
        properties: {
          lines: {
            type: 'array',
            minItems: 1,
            items: { type: 'object', required: ['inventory_id', 'qty_pcs'], properties: { inventory_id: { type: 'integer' }, qty_pcs: { type: 'number', minimum: 1 } } },
          },
          party_id: { type: 'integer' },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          invoice_number: { type: ['string', 'null'] },
          notes: { type: ['string', 'null'] },
        },
      },
    },
  }, async (req, reply) => {
    const txnGroup = (req.params as any).id;
    const input = editSaleSchema.parse(req.body);
    const authReq = req as any;

    // A StaleEditError thrown here is answered 409 by the central error handler.
    const result = editSale(
      txnGroup,
      input.lines,
      input.party_id,
      input.movement_date,
      input.invoice_number ?? null,
      input.notes ?? null,
      authReq.user.id,
      authReq.user.role,
      input.rev ?? null,
    );
    return reply.send({ ok: true, data: result });
  });

  // DELETE /api/sales/:id (void - 3-day window enforced by middleware)
  // Pass ?rev=N to make the void fail loudly if someone else changed the record.
  app.delete('/api/sales/:id', {
    preHandler: [authenticate, operatorOrAdmin],
  }, async (req, reply) => {
    const txnGroup = (req.params as any).id;
    const authReq = req as any;
    const q = req.query as { rev?: string };
    const rev = q.rev !== undefined && q.rev !== '' ? Number(q.rev) : null;

    const result = voidSale(txnGroup, authReq.user.id, authReq.user.role, rev);
    return reply.send({ ok: true, data: result });
  });

  // GET /api/masters/parties/gt-two-no (filter for sales dropdown)
  app.get('/api/masters/parties/gt-two-no', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const parties = app.db.prepare(
      `SELECT * FROM parties WHERE channel IN ('GT', 'TWO_NO') ORDER BY name`
    ).all();
    return reply.send({ ok: true, data: parties });
  });
}