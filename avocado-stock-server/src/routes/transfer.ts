// ============================================================================
// Transfer routes: bulk transfer + history + transfer notes.
// ============================================================================

import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, operatorOrAdmin } from '../middleware/auth.js';
import { recordBulkTransfer, recordTransfer, transferHistory, listInventory, availableContainers } from '../services/ledger.js';
import {
  createTransferNote, confirmTransferNote, completeTransferNote,
  listTransferNotes, getTransferNote, uploadTransferNotePhoto,
  getTransferNotePhotoPath,
} from '../services/transfer-notes.js';
import type {
  TransferInput, BulkTransferInput, TransferHistoryRow, StockFilters,
  CreateTransferNoteInput, ConfirmTransferNoteInput,
} from '../types/inventory.js';
import multer from 'multer';

const transferLineSchema = z.object({
  inventory_id: z.number().int().positive(),
  qty_pcs: z.number().positive(),
});

const transferSchema = z.object({
  inventory_id: z.number().int().positive(),
  qty_pcs: z.number().positive(),
  to_branch_id: z.number().int().positive(),
  to_storage_location_id: z.number().int().positive(),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  notes: z.string().nullable().optional(),
});

const bulkTransferSchema = z.object({
  lines: z.array(transferLineSchema).min(1),
  to_branch_id: z.number().int().positive(),
  to_storage_location_id: z.number().int().positive(),
  movement_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  notes: z.string().nullable().optional(),
});

export async function transferRoutes(app: FastifyInstance) {
  // POST /api/transfer (single line - legacy)
  app.post('/api/transfer', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        required: ['inventory_id', 'qty_pcs', 'to_branch_id', 'to_storage_location_id', 'movement_date'],
        properties: {
          inventory_id: { type: 'integer' },
          qty_pcs: { type: 'number', minimum: 1 },
          to_branch_id: { type: 'integer' },
          to_storage_location_id: { type: 'integer' },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          notes: { type: ['string', 'null'] },
        },
      },
    },
  }, async (req, reply) => {
    const input = transferSchema.parse(req.body) as TransferInput;
    const authReq = req as any;
    const result = recordTransfer(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // POST /api/transfer/bulk (multi-line)
  app.post('/api/transfer/bulk', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        required: ['lines', 'to_branch_id', 'to_storage_location_id', 'movement_date'],
        properties: {
          lines: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['inventory_id', 'qty_pcs'],
              properties: {
                inventory_id: { type: 'integer' },
                qty_pcs: { type: 'number', minimum: 1 },
              },
            },
          },
          to_branch_id: { type: 'integer' },
          to_storage_location_id: { type: 'integer' },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          notes: { type: ['string', 'null'] },
        },
      },
    },
  }, async (req, reply) => {
    const input = bulkTransferSchema.parse(req.body) as BulkTransferInput;
    const authReq = req as any;
    const result = recordBulkTransfer(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // GET /api/transfer/history
  app.get('/api/transfer/history', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const history = transferHistory(300);
    return reply.send({ ok: true, data: history });
  });

  // GET /api/stock/available-containers?branchId=1&storageId=2
  app.get('/api/stock/available-containers', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const query = req.query as { branchId?: string; storageId?: string };
    const branchId = Number(query.branchId);
    const storageId = query.storageId ? Number(query.storageId) : null;
    if (!branchId) return reply.code(400).send({ ok: false, error: 'branchId required' });
    const containers = availableContainers(branchId, storageId);
    return reply.send({ ok: true, data: containers });
  });

  // GET /api/stock/container-lines?containerId=1&branchId=1&storageId=2
  app.get('/api/stock/container-lines', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const query = req.query as { containerId?: string; branchId?: string; storageId?: string };
    const containerId = Number(query.containerId);
    const branchId = Number(query.branchId);
    const storageId = query.storageId ? Number(query.storageId) : null;
    if (!containerId || !branchId) return reply.code(400).send({ ok: false, error: 'containerId and branchId required' });
    const lines = listInventory({ container_id: containerId, branch_id: branchId, storage_location_id: storageId, include_zero: false });
    return reply.send({ ok: true, data: lines });
  });

  // GET /api/stock/inventory (with filters)
  app.get('/api/stock/inventory', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const filters: StockFilters = {};
    const q = req.query as any;
    if (q.brand_id) filters.brand_id = Number(q.brand_id);
    if (q.container_id) filters.container_id = Number(q.container_id);
    if (q.branch_id) filters.branch_id = Number(q.branch_id);
    if (q.storage_location_id) filters.storage_location_id = Number(q.storage_location_id);
    if (q.count_code) filters.count_code = q.count_code;
    if (q.channel) filters.channel = q.channel;
    if (q.date_from) filters.date_from = q.date_from;
    if (q.date_to) filters.date_to = q.date_to;
    if (q.search) filters.search = q.search;
    if (q.include_zero) filters.include_zero = q.include_zero === 'true';
    if (q.limit) filters.limit = Number(q.limit);

    const { listInventory } = await import('../services/ledger.js');
    const inventory = listInventory(filters);
    return reply.send({ ok: true, data: inventory });
  });

  // -------- Transfer Note routes --------

  // POST /api/transfer/note — create a transfer note (stock goes in transit)
  app.post('/api/transfer/note', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        required: ['lines', 'from_branch_id', 'from_storage_location_id', 'to_branch_id', 'to_storage_location_id', 'movement_date'],
        properties: {
          lines: { type: 'array', minItems: 1, items: { type: 'object', required: ['inventory_id', 'qty_pcs'], properties: { inventory_id: { type: 'integer' }, qty_pcs: { type: 'number', minimum: 1 } } } },
          from_branch_id: { type: 'integer' },
          from_storage_location_id: { type: 'integer' },
          to_branch_id: { type: 'integer' },
          to_storage_location_id: { type: 'integer' },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          notes: { type: ['string', 'null'] },
          vehicle_no: { type: ['string', 'null'] },
          driver_name: { type: ['string', 'null'] },
        },
      },
    },
  }, async (req, reply) => {
    const input = req.body as CreateTransferNoteInput;
    const authReq = req as any;
    const result = createTransferNote(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // POST /api/transfer/note/:note_id/confirm — destination confirms received qty
  app.post('/api/transfer/note/:note_id/confirm', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      params: { type: 'object', required: ['note_id'], properties: { note_id: { type: 'integer' } } },
      body: {
        type: 'object',
        required: ['received_by_name', 'movement_date', 'lines'],
        properties: {
          received_by_name: { type: 'string' },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          lines: { type: 'array', items: { type: 'object', required: ['inventory_id', 'received_pcs'], properties: { inventory_id: { type: 'integer' }, received_pcs: { type: 'number', minimum: 0 } } } },
        },
      },
    },
  }, async (req, reply) => {
    const params = req.params as any;
    const note_id = Number(params.note_id);
    const input = { ...req.body as ConfirmTransferNoteInput, note_id } as ConfirmTransferNoteInput & { note_id: number };
    const authReq = req as any;
    const result = confirmTransferNote(input, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // POST /api/transfer/note/:note_id/complete — source operator completes the note
  app.post('/api/transfer/note/:note_id/complete', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      params: { type: 'object', required: ['note_id'], properties: { note_id: { type: 'integer' } } },
    },
  }, async (req, reply) => {
    const params = req.params as any;
    const note_id = Number(params.note_id);
    const authReq = req as any;
    const result = completeTransferNote(note_id, authReq.user.id);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // GET /api/transfer/notes — list transfer notes
  app.get('/api/transfer/notes', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const q = req.query as any;
    const filters = {
      status: q.status ?? null,
      branch_id: q.branch_id ? Number(q.branch_id) : null,
      direction: q.direction ?? null,
      limit: q.limit ? Number(q.limit) : 500,
    };
    const notes = listTransferNotes(filters);
    return reply.send({ ok: true, data: notes });
  });

  // GET /api/transfer/note/:note_id — get a single note with lines and photos
  app.get('/api/transfer/note/:note_id', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const params = req.params as any;
    const note_id = Number(params.note_id);
    const note = getTransferNote(note_id);
    if (!note) return reply.code(404).send({ ok: false, error: 'Transfer note not found' });
    return reply.send({ ok: true, data: note });
  });

  // POST /api/transfer/note/:note_id/photo — upload a photo for a note
  app.post('/api/transfer/note/:note_id/photo', {
    preHandler: [authenticate, operatorOrAdmin],
  }, async (req, reply) => {
    const params = req.params as any;
    const note_id = Number(params.note_id);
    const storage = multer.memoryStorage();
    const upload = multer({ storage }).single('photo');
    
    return new Promise((resolve) => {
      upload(req as any, reply.raw as any, async (err: any) => {
        if (err) {
          resolve(reply.code(400).send({ ok: false, error: err.message }));
          return;
        }
        const file = (req as any).file;
        if (!file) {
          resolve(reply.code(400).send({ ok: false, error: 'No photo uploaded' }));
          return;
        }
        const authReq = req as any;
        const result = uploadTransferNotePhoto(
          note_id,
          file.originalname,
          file.mimetype,
          file.buffer,
          authReq.user.id,
        );
        if (!result.ok) {
          resolve(reply.code(400).send({ ok: false, error: result.error }));
        } else {
          resolve(reply.send({ ok: true, data: result }));
        }
      });
    });
  });

  // GET /api/transfer/note/:note_id/photo/:filename — serve a stored photo
  app.get('/api/transfer/note/:note_id/photo/:filename', { preHandler: [authenticate, operatorOrAdmin] }, async (req, reply) => {
    const params = req.params as any;
    const note_id = Number(params.note_id);
    const filename = params.filename as string;
    const filePath = getTransferNotePhotoPath(note_id, filename);
    if (!filePath) return reply.code(404).send({ ok: false, error: 'Photo not found' });
    const fs = await import('fs');
    const stream = fs.createReadStream(filePath);
    reply.type('image/*');
    return reply.send(stream);
  });
}
