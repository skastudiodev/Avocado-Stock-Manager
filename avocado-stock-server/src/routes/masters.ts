// ============================================================================
// Master data routes: brands, branches, storage, parties, counts, containers.
// ============================================================================

import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, adminOnly, anyAuth, operatorOrAdmin } from '../middleware/auth.js';
import { getDb } from '../db/database.js';
import { isValidCountCode } from '../services/conversions.js';
import type { Brand, Branch, StorageLocation, Party, Channel, CountSize, Container, MasterInput } from '../types/inventory.js';

const partyImportSchema = z.object({
  parties: z.array(z.object({
    row_number: z.number().int().positive(),
    name: z.string().max(200),
    channel: z.string().max(20),
    branch_code: z.string().max(64),
  })).max(5000),
});

function normalizePartyChannel(value: string): Channel | null {
  switch (value.trim().toUpperCase()) {
    case 'GT': return 'GT';
    case 'MT': return 'MT';
    case '2NO':
    case 'TWO_NO': return 'TWO_NO';
    default: return null;
  }
}

export async function mastersRoutes(app: FastifyInstance) {
  // ---- Brands ----
  app.get('/api/masters/brands', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const brands = getDb().prepare(
      `SELECT b.*, (SELECT COUNT(*) FROM containers c WHERE c.brand_id = b.id) AS container_count
       FROM brands b ORDER BY b.name`
    ).all() as Brand[];
    return reply.send({ ok: true, data: brands });
  });

  app.post('/api/masters/brands', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: { body: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, id: { type: 'number' } } } },
  }, async (req, reply) => {
    const input = req.body as MasterInput;
    const name = (input.name ?? '').trim();
    if (!name) return reply.code(400).send({ ok: false, error: 'Brand name is required.' });

    let brandId = input.id;
    if (brandId) {
      getDb().prepare(`UPDATE brands SET name = ? WHERE id = ?`).run(name, brandId);
    } else {
      const dup = getDb().prepare(`SELECT id FROM brands WHERE name = ? COLLATE NOCASE`).get(name);
      if (dup) return reply.code(400).send({ ok: false, error: `Brand "${name}" already exists.` });
      const res = getDb().prepare(`INSERT INTO brands (name) VALUES (?)`).run(name);
      brandId = Number(res.lastInsertRowid);
    }
    const brand = getDb().prepare(`SELECT * FROM brands WHERE id = ?`).get(brandId) as Brand;
    return reply.send({ ok: true, data: brand });
  });

  app.delete('/api/masters/brands/:id', { preHandler: [authenticate, adminOnly] }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const used = getDb().prepare(`SELECT COUNT(*) AS n FROM containers WHERE brand_id = ?`).get(id) as { n: number };
    if (used.n > 0) return reply.code(400).send({ ok: false, error: 'Brand has containers and cannot be deleted.' });
    getDb().prepare(`DELETE FROM brands WHERE id = ?`).run(id);
    return reply.send({ ok: true, data: { message: 'Brand deleted' } });
  });

  // ---- Branches ----
  app.get('/api/masters/branches', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const branches = getDb().prepare(`SELECT * FROM branches ORDER BY code`).all() as Branch[];
    return reply.send({ ok: true, data: branches });
  });

  app.post('/api/masters/branches', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: { body: { type: 'object', required: ['name', 'code'], properties: { name: { type: 'string' }, code: { type: 'string' }, id: { type: 'number' } } } },
  }, async (req, reply) => {
    const input = req.body as MasterInput;
    const name = (input.name ?? '').trim();
    const code = (input.code ?? '').trim().toUpperCase();
    if (!name || !code) return reply.code(400).send({ ok: false, error: 'Branch name and code are required.' });

    let branchId = input.id;
    if (branchId) {
      getDb().prepare(`UPDATE branches SET name = ?, code = ? WHERE id = ?`).run(name, code, branchId);
    } else {
      const dup = getDb().prepare(`SELECT id FROM branches WHERE code = ? OR name = ? COLLATE NOCASE`).get(code, name);
      if (dup) return reply.code(400).send({ ok: false, error: 'A branch with that name or code already exists.' });
      const res = getDb().prepare(`INSERT INTO branches (name, code) VALUES (?, ?)`).run(name, code);
      branchId = Number(res.lastInsertRowid);
    }
    const branch = getDb().prepare(`SELECT * FROM branches WHERE id = ?`).get(branchId) as Branch;
    return reply.send({ ok: true, data: branch });
  });

  app.delete('/api/masters/branches/:id', { preHandler: [authenticate, adminOnly] }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const used = getDb().prepare(
      `SELECT (SELECT COUNT(*) FROM inventory WHERE branch_id = ? AND qty_pcs > 0)
              + (SELECT COUNT(*) FROM storage_locations WHERE branch_id = ?) AS n`
    ).get(id, id) as { n: number };
    if (used.n > 0) return reply.code(400).send({ ok: false, error: 'Branch has stock or storage locations; remove those first.' });
    getDb().prepare(`DELETE FROM branches WHERE id = ?`).run(id);
    return reply.send({ ok: true, data: { message: 'Branch deleted' } });
  });

  // ---- Storage Locations ----
  app.get('/api/masters/storage', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const branchId = (req.query as { branchId?: string }).branchId
      ? Number((req.query as { branchId?: string }).branchId)
      : null;
    let storages: StorageLocation[];
    if (branchId) {
      storages = getDb().prepare(`SELECT * FROM storage_locations WHERE branch_id = ? ORDER BY name`).all(branchId) as StorageLocation[];
    } else {
      storages = getDb().prepare(
        `SELECT sl.*, br.name AS branch_name FROM storage_locations sl
         JOIN branches br ON br.id = sl.branch_id ORDER BY br.code, sl.name`
      ).all() as StorageLocation[];
    }
    return reply.send({ ok: true, data: storages });
  });

  app.post('/api/masters/storage', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: { body: { type: 'object', required: ['name', 'branch_id'], properties: { name: { type: 'string' }, branch_id: { type: 'number' }, type: { type: 'string', enum: ['COLD_STORAGE', 'WAREHOUSE'] }, id: { type: 'number' } } } },
  }, async (req, reply) => {
    const input = req.body as MasterInput & { branch_id: number };
    const name = (input.name ?? '').trim();
    if (!name) return reply.code(400).send({ ok: false, error: 'Storage location name is required.' });
    if (!input.branch_id) return reply.code(400).send({ ok: false, error: 'Select a branch first.' });
    const type = input.type ?? 'WAREHOUSE';

    let storageId = input.id;
    if (storageId) {
      getDb().prepare(`UPDATE storage_locations SET name = ?, type = ?, branch_id = ? WHERE id = ?`).run(name, type, input.branch_id, storageId);
    } else {
      const res = getDb().prepare(`INSERT INTO storage_locations (branch_id, name, type) VALUES (?, ?, ?)`).run(input.branch_id, name, type);
      storageId = Number(res.lastInsertRowid);
    }
    const storage = getDb().prepare(`SELECT * FROM storage_locations WHERE id = ?`).get(storageId) as StorageLocation;
    return reply.send({ ok: true, data: storage });
  });

  app.delete('/api/masters/storage/:id', { preHandler: [authenticate, adminOnly] }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const used = getDb().prepare(`SELECT COUNT(*) AS n FROM inventory WHERE storage_location_id = ? AND qty_pcs > 0`).get(id) as { n: number };
    if (used.n > 0) return reply.code(400).send({ ok: false, error: 'Storage location still holds stock.' });
    getDb().prepare(`DELETE FROM storage_locations WHERE id = ?`).run(id);
    return reply.send({ ok: true, data: { message: 'Storage location deleted' } });
  });

  // ---- Parties ----
  app.get('/api/masters/parties', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const parties = getDb().prepare(
      `SELECT p.*, db.name AS default_branch_name, lb.name AS last_branch_name,
              pp.name AS parent_party_name
       FROM parties p
       LEFT JOIN branches db ON db.id = p.default_branch_id
       LEFT JOIN branches lb ON lb.id = p.last_branch_id
       LEFT JOIN parties pp ON pp.id = p.parent_party_id
      ORDER BY p.name`
    ).all() as Party[];
    const ids = parties.map((p) => p.id);
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      const links = getDb().prepare(
        `SELECT party_id, branch_id FROM party_branches WHERE party_id IN (${placeholders})`
      ).all(...ids) as Array<{ party_id: number; branch_id: number }>;
      const byParty = new Map<number, number[]>();
      for (const link of links) {
        const list = byParty.get(link.party_id) ?? [];
        list.push(link.branch_id);
        byParty.set(link.party_id, list);
      }
      for (const party of parties) party.branch_ids = byParty.get(party.id) ?? [];
    }
    return reply.send({ ok: true, data: parties });
  });

  app.post('/api/masters/parties/import', {
    preHandler: [authenticate, operatorOrAdmin],
  }, async (req, reply) => {
    const parsed = partyImportSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        error: `Invalid party import: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
      });
    }
    if (parsed.data.parties.length === 0) {
      return reply.code(400).send({ ok: false, error: 'The import file contains no party rows.' });
    }

    const db = getDb();
    const branchIds = new Map(
      (db.prepare(`SELECT id, code FROM branches`).all() as Array<{ id: number; code: string }>)
        .map((branch) => [branch.code.trim().toUpperCase(), branch.id]),
    );
    const knownNames = new Set(
      (db.prepare(`SELECT name FROM parties`).all() as Array<{ name: string }>)
        .map((party) => party.name.toLocaleLowerCase()),
    );
    const candidates: Array<{ name: string; channel: Channel; branchId: number | null }> = [];
    const duplicateNames: string[] = [];
    const errors: string[] = [];

    for (const row of parsed.data.parties) {
      const name = row.name.trim();
      const channel = normalizePartyChannel(row.channel);
      const branchCode = row.branch_code.trim().toUpperCase();
      const branchId = branchCode ? branchIds.get(branchCode) : null;
      if (!name) errors.push(`Row ${row.row_number}: Party Name is required.`);
      if (!channel) errors.push(`Row ${row.row_number}: Channel must be GT, MT, or 2NO.`);
      if (branchCode && branchId === undefined) errors.push(`Row ${row.row_number}: Branch code "${branchCode}" was not found.`);
      if (!name || !channel || (branchCode && branchId === undefined)) continue;

      const key = name.toLocaleLowerCase();
      if (knownNames.has(key)) {
        duplicateNames.push(name);
        continue;
      }
      knownNames.add(key);
      candidates.push({ name, channel, branchId: branchId ?? null });
    }

    if (errors.length > 0) {
      return reply.code(400).send({
        ok: false,
        error: `No parties were imported. Fix these rows and try again: ${errors.slice(0, 20).join(' ')}` +
          (errors.length > 20 ? ` (+${errors.length - 20} more errors)` : ''),
      });
    }

    const insertParty = db.prepare(
      `INSERT INTO parties (name, channel, default_branch_id) VALUES (?, ?, ?) ON CONFLICT(name) DO NOTHING`,
    );
    let imported = 0;
    const insertAll = db.transaction(() => {
      for (const party of candidates) {
        const result = insertParty.run(party.name, party.channel, party.branchId);
        if (result.changes > 0) imported += 1;
        else duplicateNames.push(party.name);
      }
    });
    insertAll();

    return reply.send({
      ok: true,
      data: {
        imported,
        skipped_duplicates: duplicateNames.length,
        duplicate_names: duplicateNames.slice(0, 20),
      },
    });
  });

  app.post('/api/masters/parties', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: { body: { type: 'object', required: ['name', 'channel'], properties: { name: { type: 'string' }, channel: { type: 'string', enum: ['MT', 'GT', 'TWO_NO'] }, default_branch_id: { type: ['number', 'null'] }, parent_party_id: { type: ['number', 'null'] }, branch_ids: { type: 'array', items: { type: 'number' } }, id: { type: 'number' } } } },
  }, async (req, reply) => {
    const input = req.body as MasterInput & { default_branch_id?: number | null; parent_party_id?: number | null; branch_ids?: number[] };
    const name = (input.name ?? '').trim();
    const channel = input.channel as Channel | undefined;
    if (!name) return reply.code(400).send({ ok: false, error: 'Party name is required.' });
    if (!channel) return reply.code(400).send({ ok: false, error: 'Party channel (MT / GT / 2 No.) is required.' });

    let partyId = input.id;
    if (partyId) {
      getDb().prepare(`UPDATE parties SET name = ?, channel = ?, default_branch_id = ?, parent_party_id = ? WHERE id = ?`).run(name, channel, input.default_branch_id ?? null, input.parent_party_id ?? null, partyId);
    } else {
      const dup = getDb().prepare(`SELECT id FROM parties WHERE name = ? COLLATE NOCASE`).get(name);
      if (dup) return reply.code(400).send({ ok: false, error: `Party "${name}" already exists.` });
      const res = getDb().prepare(`INSERT INTO parties (name, channel, default_branch_id, parent_party_id) VALUES (?, ?, ?, ?)`).run(name, channel, input.default_branch_id ?? null, input.parent_party_id ?? null);
      partyId = Number(res.lastInsertRowid);
    }
    // Explicit Modern Trade branch list (multi-branch parties).
    if (Array.isArray(input.branch_ids)) {
      const db = getDb();
      db.prepare(`DELETE FROM party_branches WHERE party_id = ?`).run(partyId);
      const insert = db.prepare(`INSERT OR IGNORE INTO party_branches (party_id, branch_id) VALUES (?, ?)`);
      const tx = db.transaction((ids: number[]) => {
        for (const branchId of ids) insert.run(partyId, branchId);
      });
      tx([...new Set(input.branch_ids)]);
    }
    const party = getDb().prepare(`SELECT * FROM parties WHERE id = ?`).get(partyId) as Party;
    return reply.send({ ok: true, data: party });
  });

  app.delete('/api/masters/parties/:id', { preHandler: [authenticate, adminOnly] }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const used = getDb().prepare(`SELECT COUNT(*) AS n FROM stock_movements WHERE party_id = ?`).get(id) as { n: number };
    if (used.n > 0) return reply.code(400).send({ ok: false, error: 'Party has transaction history and cannot be deleted.' });
    getDb().prepare(`DELETE FROM parties WHERE id = ?`).run(id);
    return reply.send({ ok: true, data: { message: 'Party deleted' } });
  });

  app.get('/api/masters/parties/:id/branch-hint', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const partyId = Number((req.params as any).id);
    const party = getDb().prepare(`SELECT default_branch_id FROM parties WHERE id = ?`).get(partyId) as { default_branch_id: number | null } | undefined;
    if (!party) return reply.code(404).send({ ok: false, error: 'Party not found' });

    let result: { branch_id: number | null; storage_location_id: number | null; source: 'default' | 'recent' | null };
    if (party.default_branch_id) {
      const last = getDb().prepare(
        `SELECT from_storage_id AS storage_location_id FROM stock_movements
          WHERE party_id = ? AND from_branch_id = ? AND from_storage_id IS NOT NULL
          ORDER BY movement_date DESC, id DESC LIMIT 1`
      ).get(partyId, party.default_branch_id) as { storage_location_id: number | null } | undefined;
      result = { branch_id: party.default_branch_id, storage_location_id: last?.storage_location_id ?? null, source: 'default' };
    } else {
      const recent = getDb().prepare(
        `SELECT from_branch_id AS branch_id, from_storage_id AS storage_location_id
         FROM stock_movements
        WHERE party_id = ? AND from_branch_id IS NOT NULL
        ORDER BY movement_date DESC, id DESC LIMIT 1`
      ).get(partyId) as { branch_id: number; storage_location_id: number | null } | undefined;
      if (recent?.branch_id) {
        result = { branch_id: recent.branch_id, storage_location_id: recent.storage_location_id ?? null, source: 'recent' };
      } else {
        result = { branch_id: null, storage_location_id: null, source: null };
      }
    }
    return reply.send({ ok: true, data: result });
  });

  app.get('/api/masters/parties/:id/branches', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const partyId = Number((req.params as any).id);
    const ids = new Set<number>();
    const explicit = getDb().prepare(`SELECT branch_id FROM party_branches WHERE party_id = ?`).all(partyId) as { branch_id: number }[];
    for (const row of explicit) ids.add(row.branch_id);
    const party = getDb().prepare(`SELECT default_branch_id, last_branch_id FROM parties WHERE id = ?`).get(partyId) as { default_branch_id: number | null; last_branch_id: number | null } | undefined;
    if (party?.default_branch_id) ids.add(party.default_branch_id);
    if (party?.last_branch_id) ids.add(party.last_branch_id);
    const recent = getDb().prepare(`SELECT DISTINCT from_branch_id AS branch_id FROM stock_movements WHERE party_id = ? AND from_branch_id IS NOT NULL`).all(partyId) as { branch_id: number }[];
    for (const r of recent) ids.add(r.branch_id);
    return reply.send({ ok: true, data: [...ids] });
  });

  // ---- Count sizes ----
  app.get('/api/masters/counts', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const counts = getDb().prepare(`SELECT * FROM count_sizes ORDER BY sort_order, code`).all() as CountSize[];
    return reply.send({ ok: true, data: counts });
  });

  app.post('/api/masters/counts', {
    preHandler: [authenticate, operatorOrAdmin],
    schema: { body: { type: 'object', required: ['code'], properties: { code: { type: 'string' } } } },
  }, async (req, reply) => {
    const { code } = req.body as { code: string };
    const c = code.trim().toUpperCase();
    if (!isValidCountCode(c)) return reply.code(400).send({ ok: false, error: 'Count must be a number between 1 and 999 (or MIX).' });
    const dup = getDb().prepare(`SELECT code FROM count_sizes WHERE code = ?`).get(c);
    if (dup) return reply.code(400).send({ ok: false, error: `Count "${c}" already exists.` });
    getDb().prepare(`INSERT INTO count_sizes (code, is_mix, sort_order) VALUES (?, 0, ?)`).run(c, parseInt(c, 10));
    const count = getDb().prepare(`SELECT * FROM count_sizes WHERE code = ?`).get(c) as CountSize;
    return reply.send({ ok: true, data: count });
  });

  app.delete('/api/masters/counts/:code', { preHandler: [authenticate, adminOnly] }, async (req, reply) => {
    const code = (req.params as any).code;
    if (code === 'MIX') return reply.code(400).send({ ok: false, error: 'MIX cannot be removed.' });
    const used = getDb().prepare(
      `SELECT (SELECT COUNT(*) FROM inventory WHERE count_code = ?) + (SELECT COUNT(*) FROM stock_movements WHERE count_code = ?) AS n`
    ).get(code, code) as { n: number };
    if (used.n > 0) return reply.code(400).send({ ok: false, error: 'Count size is in use and cannot be removed.' });
    getDb().prepare(`DELETE FROM count_sizes WHERE code = ?`).run(code);
    return reply.send({ ok: true, data: { message: 'Count size removed' } });
  });

  // ---- Containers ----
  app.get('/api/masters/containers', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const containers = getDb().prepare(
      `SELECT c.*, b.name AS brand_name,
              (SELECT IFNULL(SUM(i.qty_pcs),0) FROM inventory i WHERE i.container_id = c.id) AS stock_pcs
       FROM containers c JOIN brands b ON b.id = c.brand_id
      ORDER BY c.arrival_date DESC, c.container_code`
    ).all() as Container[];
    return reply.send({ ok: true, data: containers });
  });

  app.get('/api/masters/containers/code-status', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const code = (req.query as { code?: string }).code;
    if (!code) return reply.code(400).send({ ok: false, error: 'code query param required' });
    const c = getDb().prepare(
      `SELECT ct.id, b.name AS brand_name, ct.arrival_date,
              (SELECT IFNULL(SUM(i.qty_pcs),0) FROM inventory i WHERE i.container_id = ct.id) AS stock_pcs
       FROM containers ct JOIN brands b ON b.id = ct.brand_id
      WHERE ct.container_code = ? COLLATE NOCASE`
    ).get(code.trim()) as { id: number; brand_name: string; arrival_date: string; stock_pcs: number } | undefined;
    if (!c) return reply.send({ ok: true, data: { exists: false } });
    return reply.send({ ok: true, data: { exists: true, same_brand: true, brand_name: c.brand_name, arrival_date: c.arrival_date, stock_pcs: c.stock_pcs } });
  });
}