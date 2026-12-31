// ============================================================================
// Error taxonomy — the single place that decides what an operator sees.
//
// Before this existed every business rule threw a plain LedgerError and the
// global Fastify handler answered 500 "Internal server error", which is
// useless: "Insufficient stock", "this note is already completed" and
// "this PO already has a Receiving" are rules the operator can act on, not
// crashes. They now map to 400 / 409 / 404 with the real message.
//
// LedgerError stays the name every service already imports; ConflictError and
// NotFoundError are subclasses so `catch (err instanceof LedgerError)` keeps
// working everywhere it does today.
// ============================================================================

/** Business-rule violation the client can act on. HTTP 400. */
export class LedgerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LedgerError'
  }
}

/**
 * The record is not in the state the edit assumes — almost always because
 * another user got there first. HTTP 409.
 * Client behaviour should be: "reload this record", not "retry the write".
 */
export class ConflictError extends LedgerError {
  constructor(message: string) {
    super(message)
    this.name = 'ConflictError'
  }
}

/** Row does not exist (or was deleted by someone else). HTTP 404. */
export class NotFoundError extends LedgerError {
  constructor(message: string) {
    super(message)
    this.name = 'NotFoundError'
  }
}

/**
 * Optimistic-concurrency failure: the caller sent an expected `rev` that no
 * longer matches the stored row. HTTP 409 with `current_rev` so the client can
 * re-fetch and re-apply instead of silently overwriting the other user.
 */
export class StaleEditError extends ConflictError {
  readonly current_rev: number
  constructor(entity: string, expectedRev: number, currentRev: number) {
    super(
      `Someone else changed ${entity} while you were editing it ` +
        `(you expected version ${expectedRev}, it is now version ${currentRev}). ` +
        'Reload the record and apply your change again.',
    )
    this.name = 'StaleEditError'
    this.current_rev = currentRev
  }
}

export interface ClassifiedError {
  status: number
  error: string
  /** Set for StaleEditError so the client can resync without a guess. */
  current_rev?: number
  /** Marks an unexpected server fault, whose detail must not leak to clients. */
  internal?: boolean
}

/**
 * True when a message describes a state that changed underneath us. Kept as an
 * explicit list so the mapping is auditable rather than inferred from prose.
 */
const CONFLICT_HINTS = [
  'already completed',
  'already closed',
  'already cancelled',
  'already voided',
  'already has a receiving',
  'already has a grn',
  'is already resolved',
  'no pending grn difference',
  'cannot cancel',
]

/** Map any thrown value to an HTTP status + a message safe to show. */
export function classifyError(err: unknown): ClassifiedError {
  if (err instanceof StaleEditError) {
    return { status: 409, error: err.message, current_rev: err.current_rev }
  }
  if (err instanceof ConflictError) {
    return { status: 409, error: err.message }
  }
  if (err instanceof NotFoundError) {
    return { status: 404, error: err.message }
  }
  if (err instanceof LedgerError) {
    // Older call sites throw a plain LedgerError for what is really a
    // state conflict. Catch those so the client still gets 409 semantics.
    const lower = err.message.toLowerCase()
    if (CONFLICT_HINTS.some((h) => lower.includes(h))) {
      return { status: 409, error: err.message }
    }
    return { status: 400, error: err.message }
  }

  // Fastify schema validation and zod both signal "your request was wrong".
  const anyErr = err as { code?: string; name?: string; statusCode?: number }
  if (anyErr?.code === 'VALIDATION' || anyErr?.name === 'ZodError') {
    return { status: 400, error: describeValidation(err) }
  }
  if (typeof anyErr?.statusCode === 'number' && anyErr.statusCode >= 400 && anyErr.statusCode < 500) {
    return { status: anyErr.statusCode, error: err instanceof Error ? err.message : 'Bad request' }
  }

  // Anything else is a genuine server fault: keep the detail in the log only.
  return { status: 500, error: 'Internal server error', internal: true }
}

/** Turn a validation error into one readable sentence. */
export function describeValidation(err: unknown): string {
  const issues = (err as { issues?: Array<{ path: (string | number)[]; message: string }> })?.issues
  if (Array.isArray(issues) && issues.length) {
    return issues
      .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
      .join('; ')
  }
  const validationError = (err as { validationError?: { message?: string } })?.validationError
  if (validationError?.message) return `Invalid request: ${validationError.message}`
  return 'Invalid request'
}
