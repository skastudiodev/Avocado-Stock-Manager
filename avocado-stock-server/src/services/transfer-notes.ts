// ============================================================================
// Transfer Notes — document-driven branch transfers
// Stock leaves source as TRANSFER_OUT (in transit) when the note is created.
// Destination confirms received qty; source operator completes (TRANSFER_IN)
// or marks discrepancy. Photos stored on server, linked to note.
// ============================================================================

import { writeFileSync, mkdirSync, existsSync } from 'fs';
import path from 'path';
import {
  all, get, run, transact, getDbFilePath, getDb,
} from '../db/database.js';
import { createBackupSafe } from '../db/backup.js';
import { LedgerError, roundPcs, applyDelta, getInventoryById, insertMovement } from './ledger.js';
import type {
  TransferNote, TransferNoteLine, TransferNotePhoto, TransferNoteStatus,
  CreateTransferNoteInput, ConfirmTransferNoteInput,
} from '../types/inventory.js';

export interface TransferNoteCreateResult {
  ok: boolean
  note_id?: number
  note_no?: string
  error?: string
  backup?: string
}

export interface ConfirmTransferNoteResult {
  ok: boolean
  error?: string
  backup?: string
}

export interface CompleteTransferNoteResult {
  ok: boolean
  error?: string
  backup?: string
}

export interface TransferNoteDetail {
  id: number
  note_no: string
  from_branch_id: number
  from_storage_id: number
  to_branch_id: number
  to_storage_id: number
  movement_date: string
  notes: string | null
  status: TransferNoteStatus
  created_at: string
  completed_at: string | null
  created_by_user_id: number | null
  completed_by_user_id: number | null
  received_by_name: string | null
  received_at: string | null
  from_branch_name?: string
  from_storage_name?: string
  to_branch_name?: string
  to_storage_name?: string
  lines: TransferNoteLine[]
  photos: TransferNotePhoto[]
}

/** Generate note number TN-YYYYMMDD-NNN */
function nextNoteNo(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const last = get<{ max_no: number }>(
    `SELECT CAST(SUBSTR(note_no, 14) AS INTEGER) AS max_no FROM transfer_notes
     WHERE note_no LIKE $prefix`,
    { prefix: `TN-${stamp}-%` },
  )
  const nnn = (last?.max_no ?? 0) + 1
  return `TN-${stamp}-${String(nnn).padStart(3, '0')}`
}

/** Resolve the uploads directory for transfer-note photos. */
function transferNoteUploadDir(noteId: number): string {
  const dataDir = path.dirname(getDbFilePath());
  const dir = path.join(dataDir, 'uploads', 'transfer-notes', String(noteId));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Create a transfer note: deduct stock at source (TRANSFER_OUT), insert note + lines. */
export function createTransferNote(input: CreateTransferNoteInput, userId?: number): TransferNoteCreateResult {
  const backup = createBackupSafe('before-transfer-note');
  return transact(() => {
    // Validate source storage belongs to from_branch
    const srcStorage = get<{ branch_id: number }>(
      `SELECT branch_id FROM storage_locations WHERE id = $id`,
      { id: input.from_storage_location_id },
    );
    if (!srcStorage || srcStorage.branch_id !== input.from_branch_id) {
      throw new LedgerError('Source storage location does not belong to the from branch.');
    }
    const dstStorage = get<{ branch_id: number }>(
      `SELECT branch_id FROM storage_locations WHERE id = $id`,
      { id: input.to_storage_location_id },
    );
    if (!dstStorage || dstStorage.branch_id !== input.to_branch_id) {
      throw new LedgerError('Destination storage location does not belong to the to branch.');
    }

    const noteNo = nextNoteNo();

    const res = run(
      `INSERT INTO transfer_notes
         (note_no, from_branch_id, from_storage_id, to_branch_id, to_storage_id,
          movement_date, notes, vehicle_no, driver_name, status, created_by_user_id)
       VALUES
         ($note_no, $from_branch_id, $from_storage_id, $to_branch_id, $to_storage_id,
          $movement_date, $notes, $vehicle_no, $driver_name, 'PENDING', $created_by_user_id)`,
      {
        note_no: noteNo,
        from_branch_id: input.from_branch_id,
        from_storage_id: input.from_storage_location_id,
        to_branch_id: input.to_branch_id,
        to_storage_id: input.to_storage_location_id,
        movement_date: input.movement_date,
        notes: input.notes ?? null,
        vehicle_no: input.vehicle_no ?? null,
        driver_name: input.driver_name ?? null,
        created_by_user_id: userId ?? null,
      },
    );
    const noteId = Number(res.lastInsertRowid);

    let totalPcs = 0;
    for (const line of input.lines) {
      const src = getInventoryById(line.inventory_id);
      const qty = roundPcs(line.qty_pcs);
      if (qty <= 0) {
        throw new LedgerError(`Line for inventory #${line.inventory_id}: quantity must be greater than zero.`);
      }
      if (qty > src.qty_pcs) {
        throw new LedgerError(
          `Insufficient stock on lot #${src.id} (${src.count_code}): have ${src.qty_pcs}, want ${qty} pcs.`,
        );
      }
      if (src.branch_id !== input.from_branch_id || src.storage_location_id !== input.from_storage_location_id) {
        throw new LedgerError(`Inventory #${line.inventory_id} is not in the source branch/storage.`);
      }

      // Deduct at source → TRANSFER_OUT (stock goes "in transit")
      applyDelta(
        {
          brand_id: src.brand_id,
          container_id: src.container_id,
          branch_id: src.branch_id,
          storage_location_id: src.storage_location_id,
          count_code: src.count_code,
          pack_type: src.pack_type,
        },
        -qty,
      );
      run(
        `INSERT INTO transfer_note_lines
           (note_id, inventory_id, brand_id, container_id, count_code, pack_type,
            from_branch_id, from_storage_id, sent_pcs, received_pcs, pack_qty)
         VALUES
           ($note_id, $inventory_id, $brand_id, $container_id, $count_code, $pack_type,
            $from_branch_id, $from_storage_id, $sent_pcs, NULL, $pack_qty)`,
        {
          note_id: noteId,
          inventory_id: line.inventory_id,
          brand_id: src.brand_id,
          container_id: src.container_id,
          count_code: src.count_code,
          pack_type: src.pack_type,
          from_branch_id: src.branch_id,
          from_storage_id: src.storage_location_id,
          sent_pcs: qty,
          pack_qty: null,
        },
      );
      insertMovement({
        movement_type: 'TRANSFER_OUT',
        brand_id: src.brand_id,
        container_id: src.container_id,
        from_branch_id: src.branch_id,
        from_storage_id: src.storage_location_id,
        to_branch_id: input.to_branch_id,
        to_storage_id: input.to_storage_location_id,
        count_code: src.count_code,
        pack_type: src.pack_type,
        pack_qty: qty,
        delta_pcs: -qty,
        reason: `Transfer note ${noteNo}`,
        movement_date: input.movement_date,
        created_by_user_id: userId ?? null,
      });
      totalPcs += qty;
    }

    return { ok: true, note_id: noteId, note_no: noteNo, backup: backup.name };
  });
}

/** Destination confirms received qty per line + uploads photo references. */
export function confirmTransferNote(input: ConfirmTransferNoteInput & { note_id: number; received_by_name: string }, userId?: number): ConfirmTransferNoteResult {
  const backup = createBackupSafe('before-transfer-confirm');
  return transact(() => {
    const note = get<TransferNote & { status: TransferNoteStatus }>(
      `SELECT * FROM transfer_notes WHERE id = $id`,
      { id: input.note_id },
    );
    if (!note) throw new LedgerError(`Transfer note #${input.note_id} not found`);
    if (note.status !== 'PENDING') throw new LedgerError(`Transfer note ${note.note_no} is already ${note.status.toLowerCase()}.`);

    // Validate received lines sum and individual bounds
    const lines = all<TransferNoteLine & { sent_pcs: number }>(
      `SELECT * FROM transfer_note_lines WHERE note_id = $note_id`,
      { note_id: input.note_id },
    );
    const lineMap = new Map<number, { received_pcs: number }>();
    for (const l of input.lines) {
      lineMap.set(l.inventory_id, { received_pcs: l.received_pcs });
    }

    for (const line of lines) {
      const conf = lineMap.get(line.inventory_id);
      if (!conf) {
        throw new LedgerError(`Missing received quantity for line inventory #${line.inventory_id}.`);
      }
      const received = roundPcs(conf.received_pcs);
      if (received < 0 || received > line.sent_pcs) {
        throw new LedgerError(
          `Received qty ${received} for inventory #${line.inventory_id} must be between 0 and sent ${line.sent_pcs}.`,
        );
      }
      run(
        `UPDATE transfer_note_lines SET received_pcs = $r WHERE id = $id`,
        { r: received, id: line.id },
      );
    }

    // Determine status: all matched → COMPLETED, any shortfall → DISCREPANCY
    let allMatch = true;
    for (const line of lines) {
      if (line.received_pcs !== line.sent_pcs) { allMatch = false; break; }
    }

    run(
      `UPDATE transfer_notes
         SET status = $s, received_by_name = $rbn, received_at = datetime('now')
       WHERE id = $id`,
      { s: allMatch ? 'COMPLETED' : 'DISCREPANCY', rbn: input.received_by_name, id: input.note_id },
    );

    return { ok: true, backup: backup.name };
  });
}

/** Source operator completes the note: posts TRANSFER_IN at destination with received qty.
 * Shortfall (sent > received) is left as a visible gap — NOT auto-wastaged.
 */
export function completeTransferNote(note_id: number, userId?: number): CompleteTransferNoteResult {
  const backup = createBackupSafe('before-transfer-complete');
  return transact(() => {
    const note = get<TransferNote & { status: TransferNoteStatus }>(
      `SELECT * FROM transfer_notes WHERE id = $id`,
      { id: note_id },
    );
    if (!note) throw new LedgerError(`Transfer note #${note_id} not found`);
    if (note.status === 'COMPLETED') throw new LedgerError(`Transfer note ${note.note_no} is already completed.`);
    if (note.status !== 'PENDING' && note.status !== 'DISCREPANCY') {
      throw new LedgerError(`Transfer note ${note.note_no} cannot be completed in status ${note.status}.`);
    }

    const lines = all<TransferNoteLine & { sent_pcs: number; received_pcs: number | null }>(
      `SELECT * FROM transfer_note_lines WHERE note_id = $note_id`,
      { note_id },
    );

    for (const line of lines) {
      const received = line.received_pcs ?? 0;
      const src = getInventoryById(line.inventory_id);

      // Post TRANSFER_IN at destination with the RECEIVED quantity only
      if (received > 0) {
        applyDelta(
          {
            brand_id: src.brand_id,
            container_id: src.container_id,
            branch_id: note.to_branch_id,
            storage_location_id: note.to_storage_id,
            count_code: line.count_code,
            pack_type: line.pack_type,
          },
          received,
        );
        insertMovement({
          movement_type: 'TRANSFER_IN',
          brand_id: src.brand_id,
          container_id: src.container_id,
          from_branch_id: note.from_branch_id,
          from_storage_id: note.from_storage_id,
          to_branch_id: note.to_branch_id,
          to_storage_id: note.to_storage_id,
          count_code: line.count_code,
          pack_type: line.pack_type,
          pack_qty: received,
          delta_pcs: received,
          reason: `Transfer note ${note.note_no} — received ${received} of ${line.sent_pcs} pcs`,
          movement_date: note.movement_date,
          created_by_user_id: userId ?? null,
        });
      }
      // Shortfall (sent - received) is intentionally NOT auto-wastaged;
      // it remains a visible gap on the note for manual clearing.
    }

    run(
      `UPDATE transfer_notes
         SET status = 'COMPLETED', completed_at = datetime('now'), completed_by_user_id = $uid
       WHERE id = $id`,
      { uid: userId ?? null, id: note_id },
    );

    return { ok: true, backup: backup.name };
  });
}

/** Upload a photo for a transfer note. Returns the stored filename. */
export function uploadTransferNotePhoto(
  note_id: number,
  filename: string,
  content_type: string,
  buffer: Buffer,
  uploaded_by: number | null,
): { ok: boolean; filename?: string; size_bytes?: number; error?: string } {
  try {
    const note = get<TransferNote>(`SELECT id FROM transfer_notes WHERE id = $id`, { id: note_id });
    if (!note) return { ok: false, error: `Transfer note #${note_id} not found` };

    const dir = transferNoteUploadDir(note_id);
    const safeName = `${Date.now()}_${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const filePath = path.join(dir, safeName);
    writeFileSync(filePath, buffer);

    run(
      `INSERT INTO transfer_note_photos
         (note_id, filename, content_type, size_bytes, uploaded_by)
       VALUES ($note_id, $filename, $content_type, $size_bytes, $uploaded_by)`,
      {
        note_id,
        filename: safeName,
        content_type,
        size_bytes: buffer.length,
        uploaded_by: uploaded_by ?? null,
      },
    );

    return { ok: true, filename: safeName, size_bytes: buffer.length };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/** List transfer notes with optional status/branch filters. */
export function listTransferNotes(filters: {
  status?: TransferNoteStatus | null
  branch_id?: number | null        // from or to branch
  direction?: 'from' | 'to' | null
  limit?: number
}): TransferNoteDetail[] {
  const where: string[] = [];
  const p: Record<string, unknown> = { limit: filters.limit ?? 500 };

  if (filters.status) { where.push('tn.status = $status'); p.status = filters.status; }
  if (filters.branch_id && filters.direction) {
    if (filters.direction === 'from') { where.push('tn.from_branch_id = $branch_id'); }
    else { where.push('tn.to_branch_id = $branch_id'); }
    p.branch_id = filters.branch_id;
  } else if (filters.branch_id) {
    where.push('(tn.from_branch_id = $branch_id OR tn.to_branch_id = $branch_id)');
    p.branch_id = filters.branch_id;
  }

  const rows = all<TransferNoteDetail & { from_branch_name?: string; from_storage_name?: string; to_branch_name?: string; to_storage_name?: string }>(
    `SELECT tn.*, fb.name AS from_branch_name, sl1.name AS from_storage_name,
            tb.name AS to_branch_name, sl2.name AS to_storage_name
       FROM transfer_notes tn
       JOIN branches fb ON fb.id = tn.from_branch_id
       JOIN storage_locations sl1 ON sl1.id = tn.from_storage_id
       JOIN branches tb ON tb.id = tn.to_branch_id
       JOIN storage_locations sl2 ON sl2.id = tn.to_storage_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY tn.created_at DESC, tn.id DESC
      LIMIT $limit`,
    p,
  );

  const result: TransferNoteDetail[] = [];
  for (const r of rows) {
    const lines = all<TransferNoteLine & { brand_name?: string; container_code?: string }>(
      `SELECT tnl.*, b.name AS brand_name, c.container_code
         FROM transfer_note_lines tnl
         JOIN brands b ON b.id = tnl.brand_id
         JOIN containers c ON c.id = tnl.container_id
        WHERE tnl.note_id = $note_id
        ORDER BY tnl.id`,
      { note_id: r.id },
    );
    const photos = all<TransferNotePhoto>(
      `SELECT * FROM transfer_note_photos WHERE note_id = $note_id ORDER BY created_at DESC`,
      { note_id: r.id },
    );
    result.push({ ...r, lines, photos });
  }
  return result;
}

/** Get a single transfer note with lines and photos. */
export function getTransferNote(note_id: number): TransferNoteDetail | null {
  const r = get<TransferNote & { from_branch_name?: string; from_storage_name?: string; to_branch_name?: string; to_storage_name?: string }>(
    `SELECT tn.*, fb.name AS from_branch_name, sl1.name AS from_storage_name,
            tb.name AS to_branch_name, sl2.name AS to_storage_name
       FROM transfer_notes tn
       JOIN branches fb ON fb.id = tn.from_branch_id
       JOIN storage_locations sl1 ON sl1.id = tn.from_storage_id
       JOIN branches tb ON tb.id = tn.to_branch_id
       JOIN storage_locations sl2 ON sl2.id = tn.to_storage_id
      WHERE tn.id = $id`,
    { id: note_id },
  );
  if (!r) return null;

  const lines = all<TransferNoteLine & { brand_name?: string; container_code?: string }>(
    `SELECT tnl.*, b.name AS brand_name, c.container_code
       FROM transfer_note_lines tnl
       JOIN brands b ON b.id = tnl.brand_id
       JOIN containers c ON c.id = tnl.container_id
      WHERE tnl.note_id = $note_id
      ORDER BY tnl.id`,
    { note_id: r.id },
  );
  const photos = all<TransferNotePhoto>(
    `SELECT * FROM transfer_note_photos WHERE note_id = $note_id ORDER BY created_at DESC`,
    { note_id: r.id },
  );
  return { ...r, lines, photos };
}

/** Get the filesystem path for a stored photo (for serving). */
export function getTransferNotePhotoPath(note_id: number, filename: string): string | null {
  const note = get<TransferNote>(`SELECT id FROM transfer_notes WHERE id = $id`, { id: note_id });
  if (!note) return null;
  const dir = transferNoteUploadDir(note_id);
  const filePath = path.join(dir, filename);
  return existsSync(filePath) ? filePath : null;
}
