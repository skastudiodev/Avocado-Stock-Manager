// ============================================================================
// Live sync — the multi-user half of the app.
//
// Problem this solves: three operators share one SQLite database, but a client
// only refreshed after ITS OWN write. Operator A sells 500 pcs at Mumbai and
// Operator B, staring at the same container dropdown, still sees 500 available
// until they switch tabs. There was no channel telling B anything changed.
//
// Design:
//   1. `data_version` in app_settings is bumped inside the SAME transaction as
//      the data change, so version and rows commit atomically — a client can
//      never read a version without the rows that produced it.
//   2. After commit, transact() publishes one event on this in-process bus.
//   3. GET /api/events (SSE) fans that event out to every logged-in client.
//   4. GET /api/changes?since=N answers the same question for a client whose
//      SSE connection dropped, so it can catch up in one request.
//
// SSE is used instead of polling because on a LAN the push is ~instant and
// costs nothing while a screen is idle; the polling route is only the fallback.
// ============================================================================

import { getDb } from '../db/database.js';

/** What changed, in one word. Clients mostly just need "something did". */
export type ChangeKind =
  | 'import'
  | 'transfer'
  | 'po'
  | 'sale'
  | 'wastage'
  | 'masters'
  | 'users'
  | 'stock'
  | 'backup';

export interface ChangeEvent {
  version: number;
  kind: ChangeKind;
  /** Human-readable line for an activity feed ("Sale booked by op2"). */
  summary: string;
  actor: string | null;
  at: string;
}

export interface PresenceInfo {
  username: string;
  role: string;
  at: string;
}

// ---------------------------------------------------------------------------
// data_version
// ---------------------------------------------------------------------------

/**
 * Read the current version. Cheap: one indexed primary-key lookup.
 * Returns 0 before the first write on a fresh database.
 */
export function getDataVersion(): number {
  const row = getDb()
    .prepare(`SELECT value FROM app_settings WHERE key = 'data_version'`)
    .get() as { value: string | null } | undefined;
  const n = Number(row?.value ?? '0');
  return Number.isFinite(n) ? n : 0;
}

/**
 * Bump the version INSIDE an open transaction.
 * Call this from transact() only — the atomicity is the whole point.
 */
export function bumpDataVersion(): number {
  const db = getDb();
  db.prepare(
    `INSERT INTO app_settings (key, value) VALUES ('data_version', '1')
     ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
  ).run();
  return getDataVersion();
}

// ---------------------------------------------------------------------------
// Change log (small, ring-buffered, for reconnecting clients)
// ---------------------------------------------------------------------------

const HISTORY_LIMIT = 300;
const history: ChangeEvent[] = [];

/** Changes strictly after `since`. Used by GET /api/changes. */
export function changesSince(since: number): ChangeEvent[] {
  return history.filter((e) => e.version > since);
}

// ---------------------------------------------------------------------------
// Event bus
// ---------------------------------------------------------------------------

type Listener = (event: ChangeEvent) => void;
const listeners = new Set<Listener>();

/**
 * Announce an already-committed change to every listener.
 * `version` must have been produced by bumpDataVersion() INSIDE the
 * transaction that changed the rows — announcing a version the transaction
 * later rolls back would leave clients chasing a change that never happened.
 */
export function recordChange(event: ChangeEvent): ChangeEvent {
  history.push(event);
  if (history.length > HISTORY_LIMIT) history.splice(0, history.length - HISTORY_LIMIT);

  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // A dead SSE socket must never break the write that produced it.
      listeners.delete(listener);
    }
  }
  return event;
}

/** Resolve a username for the activity line; null when the user was deleted. */
export function usernameOf(userId: number | null | undefined): string | null {
  if (userId == null) return null;
  const row = getDb().prepare(`SELECT username FROM users WHERE id = ?`).get(userId) as
    | { username: string }
    | undefined;
  return row?.username ?? null;
}

/** Subscribe to changes. Returns the unsubscribe function. */
export function subscribeChanges(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function listenerCount(): number {
  return listeners.size;
}

// ---------------------------------------------------------------------------
// Presence: "who else is on this database right now"
// ---------------------------------------------------------------------------

const PRESENCE_TTL_MS = 60_000;
const presence = new Map<number, PresenceInfo>();

/** Called by the auth middleware on every authenticated request. */
export function touchPresence(userId: number, username: string, role: string): void {
  presence.set(userId, { username, role, at: new Date().toISOString() });
}

/** Users seen within the TTL, i.e. effectively logged in and awake. */
export function listPresence(): PresenceInfo[] {
  const cutoff = Date.now() - PRESENCE_TTL_MS;
  const live: PresenceInfo[] = [];
  for (const [id, info] of presence) {
    if (Date.parse(info.at) < cutoff) presence.delete(id);
    else live.push(info);
  }
  return live.sort((a, b) => a.username.localeCompare(b.username));
}

export function dropPresence(userId: number): void {
  presence.delete(userId);
}
