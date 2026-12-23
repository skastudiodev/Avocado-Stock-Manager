// ============================================================================
// Renderer-side API client: unwraps { ok, data | error } IPC results and
// throws friendly Error messages so components can try/catch uniformly.
// ============================================================================

import type { IpcResult } from '../types/inventory'

export async function call<T>(promise: Promise<IpcResult<T>>): Promise<T> {
  const res = await promise
  if (!res.ok) throw new Error(res.error)
  return res.data
}

export class ApiError extends Error {}

/** Today as 'YYYY-MM-DD' (local). */
export function today(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
