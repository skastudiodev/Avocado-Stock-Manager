// ============================================================================
// Container Import route.
// ============================================================================

import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, adminOnly, operatorOrAdmin, anyAuth } from '../middleware/auth.js';
import {
  recordImport, correctImportReceipt, voidImportReceipt,
  listImportReceipts, getImportReceiptDetail,
} from '../services/ledger.js';
import type { ImportInput } from '../types/inventory.js';

const importSchema = z.object({
  brand_id: z.number().int().positive(),
  container_code: z.string().min(1).max(100),
  arrival_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  notes: z.string().nullable().optional(),
  branch_id: z.number().int().positive(),
  storage_location_id: z.number().int().positive(),
  lines: z.array(z.object({
    count_code: z.string(),
    pack_type: z.enum(['BOX_4KG', 'CRATE_10KG', 'LOOSE_KG', 'REPACK_MIX']),
    pack_qty: z.number().nullable().optional(),
    loose_kg: z.number().nullable().optional(),
    pcs: z.number().positive(),
  })).min(1),
});

export async function importRoutes(app: FastifyInstance) {
  // GET /api/import/receipts?search=… — one row per import (receipt); the
  // client expands a receipt to read its individual lines.
  app.get('/api/import/receipts', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const q = req.query as any;
    const data = listImportReceipts({
      search: q.search ? String(q.search) : undefined,
      limit: q.limit ? Number(q.limit) : undefined,
    });
    return reply.send({ ok: true, data });
  });

  app.get('/api/import/receipts/:id', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const receipt = getImportReceiptDetail((req.params as any).id);
    if (!receipt) return reply.code(404).send({ ok: false, error: 'Import receipt not found.' });
    return reply.send({ ok: true, data: receipt });
  });

  // POST /api/import
  app.post('/api/import', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        required: ['brand_id', 'container_code', 'arrival_date', 'branch_id', 'storage_location_id', 'lines'],
        properties: {
          brand_id: { type: 'integer' },
          container_code: { type: 'string' },
          arrival_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          notes: { type: ['string', 'null'] },
          branch_id: { type: 'integer' },
          storage_location_id: { type: 'integer' },
          lines: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['count_code', 'pack_type', 'pcs'],
              properties: {
                count_code: { type: 'string' },
                pack_type: { type: 'string', enum: ['BOX_4KG', 'CRATE_10KG', 'LOOSE_KG', 'REPACK_MIX'] },
                pack_qty: { type: ['number', 'null'] },
                loose_kg: { type: ['number', 'null'] },
                pcs: { type: 'number', minimum: 1 },
              },
            },
          },
        },
      },
    },
  }, async (req, reply) => {
    const input = importSchema.parse(req.body) as ImportInput;
    const authReq = req as any;
    const result = recordImport(input, authReq.user.id);
    if (!result.ok) {
      return reply.code(400).send({ ok: false, error: result.error });
    }
    return reply.send({ ok: true, data: result });
  });

  app.patch('/api/import/receipts/:id', {
    preHandler: [authenticate, operatorOrAdmin],
  }, async (req, reply) => {
    const input = importSchema.parse(req.body) as ImportInput;
    const authReq = req as any;
    const result = correctImportReceipt((req.params as any).id, input, authReq.user.id, authReq.user.role);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  app.delete('/api/import/receipts/:id', {
    preHandler: [authenticate, adminOnly],
  }, async (req, reply) => {
    const authReq = req as any;
    const result = voidImportReceipt((req.params as any).id, authReq.user.id, authReq.user.role);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });
}