// ============================================================================
// Transfer routes: bulk transfer + history + transfer notes.
//
// Transfer-note workflow:
//   POST   /api/transfer/note                       create (stock goes in transit)
//   GET    /api/transfer/notes                      list (filters: status/open_only/branch)
//   GET    /api/transfer/notes/summary              in-transit + on-hold totals
//   GET    /api/transfer/note/:id                   one note with lines + photos
//   PATCH  /api/transfer/note/:id                   edit header (owner 3d / admin)
//   POST   /api/transfer/note/:id/confirm           receive: all-ok tick or actual qty
//   POST   /api/transfer/note/:id/complete          "received correctly" → TRANSFER_IN
//   POST   /api/transfer/note/:id/resolve-hold      settle the difference
//   DELETE /api/transfer/note/:id                   void the note (admin / owner 3d)
//   POST   /api/transfer/note/:id/photo             attach the signed transfer copy
//   GET    /api/transfer/note/:id/photo/:filename   serve an attached photo
//   DELETE /api/transfer/note/photo/:photo_id       remove an attached photo
// ============================================================================

import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../middleware/auth.js';
import { anyAuth, operatorOrAdmin } from '../middleware/roleGuard.js';
import {
  recordBulkTransfer, recordTransfer, transferHistory, listInventory, availableContainers,
  convertMixPackStock,
} from '../services/ledger.js';
import {
  createTransferNote, confirmTransferNote, completeTransferNote, resolveTransferHold,
  updateTransferNote, cancelTransferNote, deleteTransferNotePhoto,
  listTransferNotes, getTransferNote, transferHoldSummary,
  uploadTransferNotePhoto, getTransferNotePhoto,
} from '../services/transfer-notes.js';
import type {
  TransferInput, BulkTransferInput, StockFilters,
  CreateTransferNoteInput, ConfirmTransferNoteInput,
  ResolveTransferHoldInput, UpdateTransferNoteInput, TransferNoteStatus,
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

function noteIdOf(req: { params: unknown }): number {
  return Number((req.params as { note_id: string | number }).note_id);
}

export async function transferRoutes(app: FastifyInstance) {
  app.addContentTypeParser('multipart/form-data', (req, payload, done) => {
    done(null, payload);
  });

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
  app.get('/api/transfer/history', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const history = transferHistory(300);
    return reply.send({ ok: true, data: history });
  });

  // GET /api/stock/available-containers?branchId=1&storageId=2
  app.get('/api/stock/available-containers', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const query = req.query as { branchId?: string; storageId?: string };
    const branchId = Number(query.branchId);
    const storageId = query.storageId ? Number(query.storageId) : null;
    if (!branchId) return reply.code(400).send({ ok: false, error: 'branchId required' });
    const containers = availableContainers(branchId, storageId);
    return reply.send({ ok: true, data: containers });
  });

  // GET /api/stock/container-lines?containerId=1&branchId=1&storageId=2
  app.get('/api/stock/container-lines', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const query = req.query as { containerId?: string; branchId?: string; storageId?: string };
    const containerId = Number(query.containerId);
    const branchId = Number(query.branchId);
    const storageId = query.storageId ? Number(query.storageId) : null;
    if (!containerId || !branchId) return reply.code(400).send({ ok: false, error: 'containerId and branchId required' });
    const lines = listInventory({ container_id: containerId, branch_id: branchId, storage_location_id: storageId, include_zero: false });
    return reply.send({ ok: true, data: lines });
  });

  // GET /api/stock/inventory (with filters)
  app.get('/api/stock/inventory', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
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

    const inventory = listInventory(filters);
    return reply.send({ ok: true, data: inventory });
  });

  // POST /api/stock/mix-convert — convert MIX stock between pcs and boxes/crates.
  app.post('/api/stock/mix-convert', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        required: ['inventory_id', 'direction', 'movement_date'],
        properties: {
          inventory_id: { type: 'integer' },
          direction: { type: 'string', enum: ['TO_PACKS', 'TO_PCS'] },
          pcs_per_pack: { type: ['number', 'null'] },
          packs: { type: ['number', 'null'] },
          pcs: { type: ['number', 'null'] },
          pack_type: { type: 'string', enum: ['MIX_BOX', 'MIX_CRATE'] },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          notes: { type: ['string', 'null'] },
        },
      },
    },
  }, async (req, reply) => {
    const input = req.body as any;
    const authReq = req as any;
    const result = convertMixPackStock(
      {
        inventory_id: Number(input.inventory_id),
        direction: input.direction,
        pcs_per_pack: input.pcs_per_pack == null ? null : Number(input.pcs_per_pack),
        packs: input.packs == null ? null : Number(input.packs),
        pcs: input.pcs == null ? null : Number(input.pcs),
        pack_type: input.pack_type,
        movement_date: input.movement_date,
        notes: input.notes ?? null,
      },
      authReq.user.id,
    );
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // -------- Transfer Note routes --------

  // POST /api/transfer/note — create a transfer note (stock goes in transit)
  app.post('/api/transfer/note', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      body: {
        type: 'object',
        required: ['lines', 'from_branch_id', 'from_storage_location_id', 'to_branch_id', 'to_storage_location_id', 'movement_date', 'vehicle_no'],
        properties: {
          lines: { type: 'array', minItems: 1, items: { type: 'object', required: ['inventory_id', 'qty_pcs'], properties: { inventory_id: { type: 'integer' }, qty_pcs: { type: 'number', minimum: 1 } } } },
          from_branch_id: { type: 'integer' },
          from_storage_location_id: { type: 'integer' },
          to_branch_id: { type: 'integer' },
          to_storage_location_id: { type: 'integer' },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          notes: { type: ['string', 'null'] },
          vehicle_no: { type: 'string', minLength: 1 },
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

  // GET /api/transfer/notes/summary — in-transit + on-hold totals
  app.get('/api/transfer/notes/summary', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    return reply.send({ ok: true, data: transferHoldSummary() });
  });

  // GET /api/transfer/notes — list transfer notes
  app.get('/api/transfer/notes', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const q = req.query as any;
    const filters = {
      status: (q.status as TransferNoteStatus | undefined) ?? null,
      branch_id: q.branch_id ? Number(q.branch_id) : null,
      direction: q.direction ?? null,
      open_only: q.open_only === 'true' || q.open_only === true,
      limit: q.limit ? Number(q.limit) : 500,
    };
    const notes = listTransferNotes(filters);
    return reply.send({ ok: true, data: notes });
  });

  // GET /api/transfer/note/:note_id — get a single note with lines and photos
  app.get('/api/transfer/note/:note_id', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const note = getTransferNote(noteIdOf(req));
    if (!note) return reply.code(404).send({ ok: false, error: 'Transfer note not found' });
    return reply.send({ ok: true, data: note });
  });

  // PATCH /api/transfer/note/:note_id — edit the note header (owner within 3 days, admin anytime)
  app.patch('/api/transfer/note/:note_id', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      params: { type: 'object', required: ['note_id'], properties: { note_id: { type: 'integer' } } },
      body: {
        type: 'object',
        properties: {
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          notes: { type: ['string', 'null'] },
          vehicle_no: { type: 'string', minLength: 1 },
          driver_name: { type: ['string', 'null'] },
          // Optimistic-concurrency token from GET /api/transfer/note/:id.
          rev: { type: ['integer', 'null'] },
        },
      },
    },
  }, async (req, reply) => {
    const authReq = req as any;
    const body = req.body as UpdateTransferNoteInput & { rev?: number | null };
    const result = updateTransferNote(
      noteIdOf(req),
      body,
      authReq.user.id,
      authReq.user.role,
      body.rev ?? null,
    );
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // POST /api/transfer/note/:note_id/confirm — destination confirms what arrived
  app.post('/api/transfer/note/:note_id/confirm', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      params: { type: 'object', required: ['note_id'], properties: { note_id: { type: 'integer' } } },
      body: {
        type: 'object',
        required: ['received_by_name', 'movement_date'],
        properties: {
          received_by_name: { type: 'string', minLength: 1 },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          all_ok: { type: 'boolean' },
          received_notes: { type: ['string', 'null'] },
          lines: { type: 'array', items: { type: 'object', required: ['inventory_id', 'received_pcs'], properties: { inventory_id: { type: 'integer' }, received_pcs: { type: 'number', minimum: 0 } } } },
        },
      },
    },
  }, async (req, reply) => {
    const authReq = req as any;
    const input = {
      ...(req.body as ConfirmTransferNoteInput),
      note_id: noteIdOf(req),
    };
    const result = confirmTransferNote(input, authReq.user.id, authReq.user.role);
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // POST /api/transfer/note/:note_id/complete — "received correctly" tick
  app.post('/api/transfer/note/:note_id/complete', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      params: { type: 'object', required: ['note_id'], properties: { note_id: { type: 'integer' } } },
      body: {
        type: 'object',
        properties: {
          received_by_name: { type: ['string', 'null'] },
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        },
      },
    },
  }, async (req, reply) => {
    const authReq = req as any;
    const body = (req.body ?? {}) as { received_by_name?: string | null; movement_date?: string };
    const result = completeTransferNote(
      noteIdOf(req),
      authReq.user.id,
      authReq.user.role,
      body.received_by_name ?? undefined,
      body.movement_date,
    );
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // POST /api/transfer/note/:note_id/resolve-hold — settle the on-hold difference
  app.post('/api/transfer/note/:note_id/resolve-hold', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      params: { type: 'object', required: ['note_id'], properties: { note_id: { type: 'integer' } } },
      body: {
        type: 'object',
        required: ['lines', 'movement_date'],
        properties: {
          movement_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          lines: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['line_id'],
              properties: {
                line_id: { type: 'integer' },
                returned_pcs: { type: 'number', minimum: 0 },
                damaged_pcs: { type: 'number', minimum: 0 },
                notes: { type: ['string', 'null'] },
              },
            },
          },
        },
      },
    },
  }, async (req, reply) => {
    const authReq = req as any;
    const result = resolveTransferHold(
      noteIdOf(req),
      req.body as ResolveTransferHoldInput,
      authReq.user.id,
      authReq.user.role,
    );
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // DELETE /api/transfer/note/:note_id — void the note and put stock back
  app.delete('/api/transfer/note/:note_id', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      params: { type: 'object', required: ['note_id'], properties: { note_id: { type: 'integer' } } },
    },
  }, async (req, reply) => {
    const authReq = req as any;
    const q = req.query as { reason?: string };
    const result = cancelTransferNote(
      noteIdOf(req),
      authReq.user.id,
      authReq.user.role,
      q.reason ?? undefined,
    );
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true, data: result });
  });

  // POST /api/transfer/note/:note_id/photo — attach the signed transfer copy
  app.post('/api/transfer/note/:note_id/photo', {
    preHandler: [authenticate, operatorOrAdmin],
  }, async (req, reply) => {
    const note_id = noteIdOf(req);
    const storage = multer.memoryStorage();
    const upload = multer({ storage, limits: { fileSize: 15 * 1024 * 1024 } }).single('photo');

    return new Promise((resolve) => {
      upload(req.raw as any, reply.raw as any, async (err: any) => {
        if (err) {
          resolve(reply.code(400).send({ ok: false, error: err.message }));
          return;
        }
        const file = (req.raw as any).file;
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
  app.get('/api/transfer/note/:note_id/photo/:filename', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const params = req.params as any;
    const note_id = Number(params.note_id);
    const filename = params.filename as string;
    const photo = getTransferNotePhoto(note_id, filename);
    if (!photo) return reply.code(404).send({ ok: false, error: 'Photo not found' });
    const fs = await import('fs');
    const stream = fs.createReadStream(photo.filePath);
    reply.type(photo.content_type);
    return reply.send(stream);
  });

  // DELETE /api/transfer/note/photo/:photo_id — remove an attached photo
  app.delete('/api/transfer/note/photo/:photo_id', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: {
      params: { type: 'object', required: ['photo_id'], properties: { photo_id: { type: 'integer' } } },
    },
  }, async (req, reply) => {
    const authReq = req as any;
    const result = deleteTransferNotePhoto(
      Number((req.params as any).photo_id),
      authReq.user.id,
      authReq.user.role,
    );
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error });
    return reply.send({ ok: true });
  });
}
