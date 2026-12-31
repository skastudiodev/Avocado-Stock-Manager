// ============================================================================
// Transfer Notes — document-driven branch transfers
//
// Lifecycle (matches the shop-floor flow):
//   1. The operator creates a Transfer Note. Stock leaves the source
//      (TRANSFER_OUT) and the note sits IN_TRANSIT. The note can be downloaded /
//      printed at any time — it carries every inventory line plus a receiver
//      signature block.
//   2. The receiver signs the printed copy and the operator uploads the image.
//   3a. If everything arrived exactly as written, the operator ticks
//      "received correctly" → TRANSFER_IN is posted at the destination and the
//      note is COMPLETED.
//   3b. If anything is short, the operator enters what was actually received.
//      The received part is posted at the destination; the difference stays
//      ON_HOLD, i.e. still "in transit".
//   4. A hold is resolved per line: either RETURNED_TO_ORIGIN (stock comes back
//      to the source lot) or DAMAGE_IN_TRANSIT (written off). When every hold is
//      settled the note is CLOSED.
//
// Ledger rule: every stock change is mirrored by a stock_movements row, so the
// movement sum always equals the materialised inventory (runReconcile stays green).
// ============================================================================

import { writeFileSync, mkdirSync, existsSync, unlinkSync } from 'fs';
import path from 'path';
import {
  all, get, run, transact, mutate, bumpRowVersion, getDbFilePath,
} from '../db/database.js';
import { createBackupSafe } from '../db/backup.js';
import { LedgerError, roundPcs, applyDelta, getInventoryById, insertMovement } from './ledger.js';
import type {
  TransferNote, TransferNoteLine, TransferNotePhoto, TransferNoteStatus,
  CreateTransferNoteInput, ConfirmTransferNoteInput,
  ResolveTransferHoldInput, UpdateTransferNoteInput,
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
  status?: TransferNoteStatus
  received_pcs?: number
  hold_pcs?: number
  error?: string
  backup?: string
}

export interface CompleteTransferNoteResult {
  ok: boolean
  status?: TransferNoteStatus
  hold_pcs?: number
  error?: string
  backup?: string
}

export interface ResolveTransferHoldResult {
  ok: boolean
  status?: TransferNoteStatus
  hold_pcs?: number
  returned_pcs?: number
  damaged_pcs?: number
  error?: string
  backup?: string
}

export interface UpdateTransferNoteResult {
  ok: boolean
  error?: string
  backup?: string
}

export interface CancelTransferNoteResult {
  ok: boolean
  restored_pcs?: number
  error?: string
  backup?: string
}

export interface TransferNoteDetail extends TransferNote {
  lines: TransferNoteLine[]
  photos: TransferNotePhoto[]
}

/** Generate note number TN-YYYYMMDD-NNN (per-day sequence, collision-safe). */
function nextNoteNo(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const prefix = `TN-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-`
  // The sequence starts immediately after the prefix, so read from LENGTH(prefix)+1.
  const last = get<{ max_no: number }>(
    `SELECT MAX(CAST(SUBSTR(note_no, $from) AS INTEGER)) AS max_no
       FROM transfer_notes
      WHERE note_no LIKE $prefix`,
    { prefix: `${prefix}%`, from: prefix.length + 1 },
  )
  let nnn = (last?.max_no ?? 0) + 1
  // Guard against a stale/hand-written note_no by skipping any used sequence.
  for (;;) {
    const candidate = `${prefix}${String(nnn).padStart(3, '0')}`
    const taken = get<{ id: number }>(`SELECT id FROM transfer_notes WHERE note_no = $n`, { n: candidate })
    if (!taken) return candidate
    nnn += 1
  }
}

/** Resolve the uploads directory for transfer-note photos. */
function transferNoteUploadDir(noteId: number): string {
  const dataDir = path.dirname(getDbFilePath());
  const dir = path.join(dataDir, 'uploads', 'transfer-notes', String(noteId));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Operators may edit their own note for 3 days; an admin can always edit. */
const EDIT_WINDOW_DAYS = 3;

function canMutateNote(
  note: TransferNote,
  userId: number | undefined,
  role: string | undefined,
  action: string,
): void {
  if (role === 'ADMIN') return;
  const isOwner = note.created_by_user_id != null && note.created_by_user_id === userId;
  // SQLite stores datetime('now') as 'YYYY-MM-DD HH:MM:SS' in UTC.
  const created = new Date(`${note.created_at.replace(' ', 'T')}Z`).getTime();
  const withinWindow = Number.isFinite(created)
    ? (Date.now() - created) / (1000 * 60 * 60 * 24) <= EDIT_WINDOW_DAYS
    : false;
  if (!isOwner || !withinWindow) {
    throw new LedgerError(
      `You can only ${action} your own transfer notes within ${EDIT_WINDOW_DAYS} days. Ask an admin.`,
    );
  }
}

/** Recompute the unsettled in-transit quantity held by a note. */
function refreshNoteHold(note_id: number): number {
  const total = get<{ hold: number }>(
    `SELECT IFNULL(SUM(hold_pcs), 0) AS hold FROM transfer_note_lines WHERE note_id = $note_id`,
    { note_id },
  )?.hold ?? 0;
  run(`UPDATE transfer_notes SET hold_pcs = $hold WHERE id = $id`, { hold: total, id: note_id });
  return total;
}

// ---------------------------------------------------------------------------
// 1. Create — stock leaves the source and goes in transit
// ---------------------------------------------------------------------------

export function createTransferNote(input: CreateTransferNoteInput, userId?: number): TransferNoteCreateResult {
  const backup = createBackupSafe('before-transfer-note');
  return mutate(userId, 'transfer', 'Transfer note created', () => {
    if (!input.vehicle_no || !input.vehicle_no.trim()) {
      throw new LedgerError('Vehicle number is required to create a transfer note.');
    }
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
    if (input.from_branch_id === input.to_branch_id
      && input.from_storage_location_id === input.to_storage_location_id) {
      throw new LedgerError('Source and destination are the same location.');
    }

    const noteNo = nextNoteNo();

    const res = run(
      `INSERT INTO transfer_notes
         (note_no, from_branch_id, from_storage_id, to_branch_id, to_storage_id,
          movement_date, notes, vehicle_no, driver_name, status, created_by_user_id)
       VALUES
         ($note_no, $from_branch_id, $from_storage_id, $to_branch_id, $to_storage_id,
          $movement_date, $notes, $vehicle_no, $driver_name, 'IN_TRANSIT', $created_by_user_id)`,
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

      // Deduct at source → TRANSFER_OUT (the goods are now "in transit")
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
            from_branch_id, from_storage_id, sent_pcs, received_pcs, pack_qty, hold_pcs)
         VALUES
           ($note_id, $inventory_id, $brand_id, $container_id, $count_code, $pack_type,
            $from_branch_id, $from_storage_id, $sent_pcs, NULL, $pack_qty, $sent_pcs)`,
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
        reason: `Transfer note ${noteNo} — dispatched`,
        movement_date: input.movement_date,
        created_by_user_id: userId ?? null,
        txn_group: noteNo,
      });
    }

    refreshNoteHold(noteId);
    return { ok: true, note_id: noteId, note_no: noteNo, backup: backup.name };
  });
}

// ---------------------------------------------------------------------------
// 2. Confirm receipt — tick "received correctly" OR enter what actually arrived
// ---------------------------------------------------------------------------

export function confirmTransferNote(
  input: ConfirmTransferNoteInput & { note_id: number },
  userId?: number,
  role?: string,
): ConfirmTransferNoteResult {
  const backup = createBackupSafe('before-transfer-confirm');
  return mutate(userId, 'transfer', 'Transfer note confirmed', () => {
    const note = get<TransferNote>(
      `SELECT * FROM transfer_notes WHERE id = $id`,
      { id: input.note_id },
    );
    if (!note) throw new LedgerError(`Transfer note #${input.note_id} not found`);
    if (note.status !== 'IN_TRANSIT') {
      throw new LedgerError(`Transfer note ${note.note_no} is already ${note.status.toLowerCase()}.`);
    }
    canMutateNote(note, userId, role, 'confirm');

    const lines = all<TransferNoteLine>(
      `SELECT * FROM transfer_note_lines WHERE note_id = $note_id`,
      { note_id: input.note_id },
    );
    if (!lines.length) throw new LedgerError(`Transfer note ${note.note_no} has no lines.`);

    const entered = new Map<number, number>();
    for (const l of input.lines ?? []) entered.set(l.inventory_id, roundPcs(l.received_pcs));

    // "received correctly" tick → every line arrived exactly as dispatched.
    const allOkTick = input.all_ok === true;

    let receivedTotal = 0;
    let holdTotal = 0;

    for (const line of lines) {
      const received = allOkTick
        ? line.sent_pcs
        : Math.max(0, entered.get(line.inventory_id) ?? 0);

      if (received > line.sent_pcs) {
        throw new LedgerError(
          `Received ${received} pcs for ${line.count_code} cannot exceed the ${line.sent_pcs} pcs dispatched.`,
        );
      }
      const hold = line.sent_pcs - received;

      // Post what physically arrived at the destination.
      if (received > 0) {
        applyDelta(
          {
            brand_id: line.brand_id,
            container_id: line.container_id,
            branch_id: note.to_branch_id,
            storage_location_id: note.to_storage_id,
            count_code: line.count_code,
            pack_type: line.pack_type,
          },
          received,
        );
        insertMovement({
          movement_type: 'TRANSFER_IN',
          brand_id: line.brand_id,
          container_id: line.container_id,
          from_branch_id: note.from_branch_id,
          from_storage_id: note.from_storage_id,
          to_branch_id: note.to_branch_id,
          to_storage_id: note.to_storage_id,
          count_code: line.count_code,
          pack_type: line.pack_type,
          pack_qty: received,
          delta_pcs: received,
          reason: `Transfer note ${note.note_no} — received ${received} of ${line.sent_pcs} pcs`,
          movement_date: input.movement_date,
          created_by_user_id: userId ?? null,
          txn_group: note.note_no,
        });
      }

      run(
        `UPDATE transfer_note_lines
            SET received_pcs = $received, hold_pcs = $hold
          WHERE id = $id`,
        { received, hold, id: line.id },
      );

      receivedTotal += received;
      holdTotal += hold;
    }

    const status: TransferNoteStatus = holdTotal > 0 ? 'ON_HOLD' : 'COMPLETED';

    run(
      `UPDATE transfer_notes
          SET status = $status,
              received_by_name = $rbn,
              received_at = datetime('now'),
              received_movement_date = $rmd,
              received_notes = $rnotes,
              all_ok = $all_ok,
              completed_at = CASE WHEN $status = 'COMPLETED' THEN datetime('now') ELSE completed_at END,
              completed_by_user_id = CASE WHEN $status = 'COMPLETED' THEN $uid ELSE completed_by_user_id END
        WHERE id = $id`,
      {
        status,
        rbn: input.received_by_name.trim(),
        rmd: input.movement_date,
        rnotes: input.received_notes ?? null,
        all_ok: allOkTick && holdTotal === 0 ? 1 : 0,
        uid: userId ?? null,
        id: input.note_id,
      },
    );

    refreshNoteHold(input.note_id);
    return { ok: true, status, received_pcs: receivedTotal, hold_pcs: holdTotal, backup: backup.name };
  });
}

/**
 * "Received correctly" shortcut: tick meaning every line arrived as dispatched.
 * Anything already confirmed simply has the remaining balance posted.
 */
export function completeTransferNote(
  note_id: number,
  userId?: number,
  role?: string,
  receivedBy?: string,
  receivedMovementDate?: string,
): CompleteTransferNoteResult {
  const note = get<TransferNote>(`SELECT * FROM transfer_notes WHERE id = $id`, { id: note_id });
  if (!note) return { ok: false, error: `Transfer note #${note_id} not found` };

  if (note.status === 'COMPLETED' || note.status === 'CLOSED') {
    return { ok: false, error: `Transfer note ${note.note_no} is already ${note.status.toLowerCase()}.` };
  }
  if (note.status === 'CANCELLED') {
    return { ok: false, error: `Transfer note ${note.note_no} was cancelled.` };
  }

  const lines = all<TransferNoteLine>(
    `SELECT * FROM transfer_note_lines WHERE note_id = $note_id`,
    { note_id },
  );

  if (note.status === 'ON_HOLD') {
    // Nothing more arrived — the hold must be resolved (returned / damaged) to close the note.
    const hold = refreshNoteHold(note_id);
    if (hold > 0) {
      return {
        ok: false,
        error:
          `${hold} pcs are still on hold for ${note.note_no}. Settle the difference ` +
          '(returned to origin or damaged in transit) to close the note.',
      };
    }
    run(
      `UPDATE transfer_notes SET status = 'CLOSED', resolved_at = datetime('now'), resolved_by_user_id = $uid WHERE id = $id`,
      { uid: userId ?? null, id: note_id },
    );
    return { ok: true, status: 'CLOSED', hold_pcs: 0, backup: createBackupSafe('before-transfer-complete').name };
  }

  const confirmed = confirmTransferNote(
    {
      note_id,
      received_by_name: (receivedBy ?? note.received_by_name ?? '').trim() || 'Received in full',
      movement_date: receivedMovementDate ?? note.movement_date,
      all_ok: true,
      lines: lines.map((l) => ({ inventory_id: l.inventory_id, received_pcs: l.sent_pcs })),
    },
    userId,
    role,
  );
  if (!confirmed.ok) return { ok: false, error: confirmed.error, backup: confirmed.backup };
  return { ok: true, status: confirmed.status, hold_pcs: confirmed.hold_pcs, backup: confirmed.backup };
}

// ---------------------------------------------------------------------------
// 3. Resolve the on-hold difference: back to origin OR damaged in transit
// ---------------------------------------------------------------------------

export function resolveTransferHold(
  note_id: number,
  input: ResolveTransferHoldInput,
  userId?: number,
  role?: string,
): ResolveTransferHoldResult {
  const backup = createBackupSafe('before-transfer-hold-resolution');
  return mutate(userId, 'transfer', 'Transfer hold settled', () => {
    const note = get<TransferNote>(`SELECT * FROM transfer_notes WHERE id = $id`, { id: note_id });
    if (!note) throw new LedgerError(`Transfer note #${note_id} not found`);
    if (note.status !== 'ON_HOLD') {
      throw new LedgerError(
        note.status === 'IN_TRANSIT'
          ? `Record the receipt for ${note.note_no} first — the difference is settled after the goods are checked in.`
          : `Transfer note ${note.note_no} has no open hold (${note.status}).`,
      );
    }
    canMutateNote(note, userId, role, 'settle');

    const movementDate = input.movement_date || note.movement_date;
    let returned = 0;
    let damaged = 0;

    for (const entry of input.lines ?? []) {
      const line = get<TransferNoteLine>(
        `SELECT * FROM transfer_note_lines WHERE id = $id AND note_id = $note_id`,
        { id: entry.line_id, note_id },
      );
      if (!line) throw new LedgerError(`Transfer note line #${entry.line_id} not found.`);

      const open = line.hold_pcs;
      const ret = roundPcs(entry.returned_pcs ?? 0);
      const dmg = roundPcs(entry.damaged_pcs ?? 0);
      if (ret < 0 || dmg < 0) throw new LedgerError('Settlement quantities cannot be negative.');
      const settled = ret + dmg;
      if (settled <= 0) continue;
      if (settled > open) {
        throw new LedgerError(
          `Cannot settle ${settled} pcs on line #${line.id} (${line.count_code}) — only ${open} pcs are on hold.`,
        );
      }

      // Returned to origin: the goods physically come back to the lot they left from.
      if (ret > 0) {
        applyDelta(
          {
            brand_id: line.brand_id,
            container_id: line.container_id,
            branch_id: line.from_branch_id,
            storage_location_id: line.from_storage_id,
            count_code: line.count_code,
            pack_type: line.pack_type,
          },
          ret,
        );
        insertMovement({
          movement_type: 'TRANSFER_IN',
          brand_id: line.brand_id,
          container_id: line.container_id,
          from_branch_id: note.to_branch_id,
          from_storage_id: note.to_storage_id,
          to_branch_id: line.from_branch_id,
          to_storage_id: line.from_storage_id,
          count_code: line.count_code,
          pack_type: line.pack_type,
          pack_qty: ret,
          delta_pcs: ret,
          reason: `Transfer note ${note.note_no} — ${ret} pcs returned to origin`,
          movement_date: movementDate,
          created_by_user_id: userId ?? null,
          txn_group: note.note_no,
        });
        returned += ret;
      }

      // Damaged in transit: the stock was already deducted at dispatch, so this is a
      // delta-0 audit entry that books the loss against the note (no double deduction).
      if (dmg > 0) {
        insertMovement({
          movement_type: 'WASTAGE',
          brand_id: line.brand_id,
          container_id: line.container_id,
          from_branch_id: line.from_branch_id,
          from_storage_id: line.from_storage_id,
          to_branch_id: note.to_branch_id,
          to_storage_id: note.to_storage_id,
          count_code: line.count_code,
          pack_type: line.pack_type,
          delta_pcs: 0,
          reason: `Transfer note ${note.note_no} — ${dmg} pcs damaged in transit (written off)`,
          movement_date: movementDate,
          created_by_user_id: userId ?? null,
          txn_group: note.note_no,
        });
        damaged += dmg;
      }

      run(
        `UPDATE transfer_note_lines
            SET hold_pcs = $hold,
                returned_pcs = returned_pcs + $ret,
                damaged_pcs = damaged_pcs + $dmg,
                settled_at = datetime('now'),
                settlement_notes = COALESCE($notes, settlement_notes)
          WHERE id = $id`,
        {
          hold: open - settled,
          ret,
          dmg,
          notes: entry.notes ?? null,
          id: line.id,
        },
      );
    }

    const remaining = refreshNoteHold(note_id);
    const status: TransferNoteStatus = remaining === 0 ? 'CLOSED' : 'ON_HOLD';
    run(
      `UPDATE transfer_notes
          SET status = $status,
              resolved_at = CASE WHEN $status = 'CLOSED' THEN datetime('now') ELSE resolved_at END,
              resolved_by_user_id = CASE WHEN $status = 'CLOSED' THEN $uid ELSE resolved_by_user_id END
        WHERE id = $id`,
      { status, uid: userId ?? null, id: note_id },
    );

    return {
      ok: true,
      status,
      hold_pcs: remaining,
      returned_pcs: returned,
      damaged_pcs: damaged,
      backup: backup.name,
    };
  });
}

// ---------------------------------------------------------------------------
// 4. Admin edit / delete of a note
// ---------------------------------------------------------------------------

/** Edit the note header (date, remarks, vehicle, driver) before it is closed. */
export function updateTransferNote(
  note_id: number,
  input: UpdateTransferNoteInput,
  userId?: number,
  role?: string,
  expectedRev?: number | null,
): UpdateTransferNoteResult {
  const backup = createBackupSafe('before-transfer-note-edit');
  return mutate(userId, 'transfer', 'Transfer note edited', () => {
    const note = get<TransferNote>(`SELECT * FROM transfer_notes WHERE id = $id`, { id: note_id });
    if (!note) throw new LedgerError(`Transfer note #${note_id} not found`);
    if (note.status === 'CANCELLED') throw new LedgerError('Transfer note is cancelled.');
    canMutateNote(note, userId, role, 'edit');
    bumpRowVersion('transfer_notes', note_id, expectedRev, `transfer note ${note.note_no}`);

    run(
      `UPDATE transfer_notes
          SET movement_date = $md,
              notes = $notes,
              vehicle_no = $vehicle_no,
              driver_name = $driver_name
        WHERE id = $id`,
      {
        md: input.movement_date ?? note.movement_date,
        notes: input.notes !== undefined ? (input.notes ?? null) : note.notes,
        vehicle_no: input.vehicle_no !== undefined ? (input.vehicle_no ?? null) : note.vehicle_no,
        driver_name: input.driver_name !== undefined ? (input.driver_name ?? null) : note.driver_name,
        id: note_id,
      },
    );
    return { ok: true, backup: backup.name };
  });
}

/**
 * Void a transfer note: every dispatched quantity goes back to the lot it left
 * from (and any quantity already credited at the destination is reversed).
 */
export function cancelTransferNote(
  note_id: number,
  userId: number | undefined,
  role: string | undefined,
  reason?: string,
): CancelTransferNoteResult {
  const backup = createBackupSafe('before-transfer-note-cancel');
  return mutate(userId, 'transfer', 'Transfer note cancelled', () => {
    const note = get<TransferNote>(`SELECT * FROM transfer_notes WHERE id = $id`, { id: note_id });
    if (!note) throw new LedgerError(`Transfer note #${note_id} not found`);
    if (note.status === 'CANCELLED') throw new LedgerError('Transfer note is already cancelled.');
    if (note.status === 'COMPLETED' || note.status === 'CLOSED') {
      throw new LedgerError(
        `Transfer note ${note.note_no} is already ${note.status.toLowerCase()} — ` +
        'stock cannot be pulled back. Record a wastage or a transfer instead.',
      );
    }
    if (role !== 'ADMIN') {
      canMutateNote(note, userId, role, 'cancel');
    }

    const lines = all<TransferNoteLine>(
      `SELECT * FROM transfer_note_lines WHERE note_id = $note_id`,
      { note_id },
    );

    let restored = 0;
    for (const line of lines) {
      const received = line.received_pcs ?? 0;

      // Undo the destination credit, if any.
      if (received > 0) {
        try {
          applyDelta(
            {
              brand_id: line.brand_id,
              container_id: line.container_id,
              branch_id: note.to_branch_id,
              storage_location_id: note.to_storage_id,
              count_code: line.count_code,
              pack_type: line.pack_type,
            },
            -received,
          );
          insertMovement({
            movement_type: 'ADJUSTMENT',
            brand_id: line.brand_id,
            container_id: line.container_id,
            from_branch_id: note.to_branch_id,
            from_storage_id: note.to_storage_id,
            to_branch_id: note.from_branch_id,
            to_storage_id: note.from_storage_id,
            count_code: line.count_code,
            pack_type: line.pack_type,
            delta_pcs: -received,
            reason: `Transfer note ${note.note_no} cancelled — reversed receipt`,
            movement_date: note.movement_date,
            created_by_user_id: userId ?? null,
            txn_group: note.note_no,
          });
        } catch (err) {
          throw new LedgerError(
            `Cannot cancel ${note.note_no}: the ${received} pcs already received at ` +
            `${note.to_branch_id} have been used or moved on. ${(err as Error).message}`,
          );
        }
      }

      // Put everything dispatched back on the source lot.
      applyDelta(
        {
          brand_id: line.brand_id,
          container_id: line.container_id,
          branch_id: line.from_branch_id,
          storage_location_id: line.from_storage_id,
          count_code: line.count_code,
          pack_type: line.pack_type,
        },
        line.sent_pcs,
      );
      insertMovement({
        movement_type: 'TRANSFER_IN',
        brand_id: line.brand_id,
        container_id: line.container_id,
        from_branch_id: note.to_branch_id,
        from_storage_id: note.to_storage_id,
        to_branch_id: line.from_branch_id,
        to_storage_id: line.from_storage_id,
        count_code: line.count_code,
        pack_type: line.pack_type,
        pack_qty: line.sent_pcs,
        delta_pcs: line.sent_pcs,
        reason: `Transfer note ${note.note_no} cancelled — stock returned to origin`,
        movement_date: note.movement_date,
        created_by_user_id: userId ?? null,
        txn_group: note.note_no,
      });
      restored += line.sent_pcs;
    }

    run(
      `UPDATE transfer_note_lines SET hold_pcs = 0 WHERE note_id = $note_id`,
      { note_id },
    );
    run(
      `UPDATE transfer_notes
          SET status = 'CANCELLED', hold_pcs = 0, voided_at = datetime('now'), cancel_reason = $reason
        WHERE id = $id`,
      { reason: reason ?? null, id: note_id },
    );

    return { ok: true, restored_pcs: restored, backup: backup.name };
  });
}

// ---------------------------------------------------------------------------
// Photos of the signed transfer copy
// ---------------------------------------------------------------------------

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

/** Delete transfer-note photos once they are older than 30 days. */
export function cleanupExpiredTransferNotePhotos(): number {
  const expired = all<{ id: number; note_id: number; filename: string }>(
    `SELECT id, note_id, filename
       FROM transfer_note_photos
      WHERE created_at <= datetime('now', '-30 days')
      ORDER BY created_at`,
  );
  let deleted = 0;

  for (const photo of expired) {
    const dir = path.resolve(path.dirname(getDbFilePath()), 'uploads', 'transfer-notes', String(photo.note_id));
    const filePath = path.resolve(dir, photo.filename);
    const relativePath = path.relative(dir, filePath);
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      console.warn(`[transfer-notes] skipped unsafe expired photo path for photo #${photo.id}`);
      continue;
    }

    try {
      try {
        unlinkSync(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      run(`DELETE FROM transfer_note_photos WHERE id = $id`, { id: photo.id });
      deleted += 1;
    } catch (err) {
      console.warn(`[transfer-notes] could not delete expired photo #${photo.id}:`, (err as Error).message);
    }
  }

  return deleted;
}

/** Delete an attached photo (admin or the uploader). */
export function deleteTransferNotePhoto(
  photo_id: number,
  userId: number | undefined,
  role: string | undefined,
): { ok: boolean; error?: string } {
  try {
    const photo = get<TransferNotePhoto & { note_no: string }>(
      `SELECT p.*, tn.note_no FROM transfer_note_photos p
        JOIN transfer_notes tn ON tn.id = p.note_id
       WHERE p.id = $id`,
      { id: photo_id },
    );
    if (!photo) return { ok: false, error: `Photo #${photo_id} not found` };
    if (role !== 'ADMIN' && photo.uploaded_by !== userId) {
      return { ok: false, error: 'Only an admin or the person who uploaded it can remove a photo.' };
    }
    const dir = path.resolve(transferNoteUploadDir(photo.note_id));
    const resolved = path.resolve(dir, photo.filename);
    // Only unlink the file when it is safely inside the note's upload folder.
    if (resolved.startsWith(dir) && existsSync(resolved)) {
      try { unlinkSync(resolved); } catch { /* ignore */ }
    }
    run(`DELETE FROM transfer_note_photos WHERE id = $id`, { id: photo_id });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

const NOTE_SELECT = `
  SELECT tn.*, tn.row_version AS rev, fb.name AS from_branch_name, sl1.name AS from_storage_name,
         tb.name AS to_branch_name, sl2.name AS to_storage_name,
         cu.username AS created_by_username,
         ru.username AS resolved_by_username
    FROM transfer_notes tn
    JOIN branches fb ON fb.id = tn.from_branch_id
    JOIN storage_locations sl1 ON sl1.id = tn.from_storage_id
    JOIN branches tb ON tb.id = tn.to_branch_id
    JOIN storage_locations sl2 ON sl2.id = tn.to_storage_id
    LEFT JOIN users cu ON cu.id = tn.created_by_user_id
    LEFT JOIN users ru ON ru.id = tn.resolved_by_user_id`;

const LINE_SELECT = `
  SELECT tnl.*, b.name AS brand_name, c.container_code
    FROM transfer_note_lines tnl
    JOIN brands b ON b.id = tnl.brand_id
    JOIN containers c ON c.id = tnl.container_id`;

function loadLines(note_id: number): TransferNoteLine[] {
  return all<TransferNoteLine>(
    `${LINE_SELECT} WHERE tnl.note_id = $note_id ORDER BY tnl.id`,
    { note_id },
  );
}

function loadPhotos(note_id: number): TransferNotePhoto[] {
  return all<TransferNotePhoto>(
    `SELECT * FROM transfer_note_photos WHERE note_id = $note_id ORDER BY created_at DESC`,
    { note_id },
  );
}

/** List transfer notes with optional status/branch filters. */
export function listTransferNotes(filters: {
  status?: TransferNoteStatus | null
  branch_id?: number | null        // from or to branch
  direction?: 'from' | 'to' | null
  open_only?: boolean              // IN_TRANSIT or ON_HOLD only
  limit?: number
}): TransferNoteDetail[] {
  const where: string[] = [];
  const p: Record<string, unknown> = { limit: filters.limit ?? 500 };

  if (filters.status) { where.push('tn.status = $status'); p.status = filters.status; }
  if (filters.open_only) where.push(`tn.status IN ('IN_TRANSIT','ON_HOLD')`);
  if (filters.branch_id && filters.direction) {
    if (filters.direction === 'from') { where.push('tn.from_branch_id = $branch_id'); }
    else { where.push('tn.to_branch_id = $branch_id'); }
    p.branch_id = filters.branch_id;
  } else if (filters.branch_id) {
    where.push('(tn.from_branch_id = $branch_id OR tn.to_branch_id = $branch_id)');
    p.branch_id = filters.branch_id;
  }

  const rows = all<TransferNote>(
    `${NOTE_SELECT}
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY tn.created_at DESC, tn.id DESC
     LIMIT $limit`,
    p,
  );

  return rows.map((r) => ({ ...r, lines: loadLines(r.id), photos: loadPhotos(r.id) }));
}

/** Get a single transfer note with lines and photos. */
export function getTransferNote(note_id: number): TransferNoteDetail | null {
  const r = get<TransferNote>(`${NOTE_SELECT} WHERE tn.id = $id`, { id: note_id });
  if (!r) return null;
  return { ...r, lines: loadLines(r.id), photos: loadPhotos(r.id) };
}

/** Totals for the in-transit strip on the transfers screen. */
export function transferHoldSummary(): {
  in_transit_notes: number
  on_hold_notes: number
  in_transit_pcs: number
  on_hold_pcs: number
} {
  const row = get<{
    in_transit_notes: number; on_hold_notes: number; in_transit_pcs: number; on_hold_pcs: number
  }>(
    `SELECT
        COUNT(CASE WHEN status = 'IN_TRANSIT' THEN 1 END) AS in_transit_notes,
        COUNT(CASE WHEN status = 'ON_HOLD' THEN 1 END)    AS on_hold_notes,
        IFNULL(SUM(CASE WHEN status = 'IN_TRANSIT' THEN sent_open ELSE 0 END), 0) AS in_transit_pcs,
        IFNULL(SUM(CASE WHEN status = 'ON_HOLD' THEN hold_pcs ELSE 0 END), 0)     AS on_hold_pcs
      FROM (
        SELECT tn.status, tn.hold_pcs,
               (SELECT IFNULL(SUM(tnl.sent_pcs), 0) FROM transfer_note_lines tnl
                 WHERE tnl.note_id = tn.id AND tnl.received_pcs IS NULL) AS sent_open
          FROM transfer_notes tn
         WHERE tn.status IN ('IN_TRANSIT','ON_HOLD')
      )`,
  );
  return {
    in_transit_notes: row?.in_transit_notes ?? 0,
    on_hold_notes: row?.on_hold_notes ?? 0,
    in_transit_pcs: row?.in_transit_pcs ?? 0,
    on_hold_pcs: row?.on_hold_pcs ?? 0,
  };
}

/** Get a stored photo path and its MIME type (for serving). */
export function getTransferNotePhoto(
  note_id: number,
  filename: string,
): { filePath: string; content_type: string } | null {
  const photo = get<{ content_type: string }>(
    `SELECT content_type FROM transfer_note_photos WHERE note_id = $note_id AND filename = $filename`,
    { note_id, filename },
  );
  if (!photo) return null;
  const dir = transferNoteUploadDir(note_id);
  const filePath = path.resolve(path.join(dir, filename));
  const relativePath = path.relative(path.resolve(dir), filePath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) return null;
  return existsSync(filePath) ? { filePath, content_type: photo.content_type } : null;
}
