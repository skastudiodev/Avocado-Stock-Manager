// ============================================================================
// Shared UI primitives — Windows 11 Fluent Design buttons, inputs, selects,
// cards, badges, modal, toast notifications and table helpers.
// ============================================================================

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react'

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost'
type ButtonSize = 'sm' | 'md' | 'lg'

export function Button({
  variant = 'primary',
  size = 'md',
  className = '',
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: ButtonSize }) {
  const styles: Record<ButtonVariant, string> = {
    primary:
      'bg-avocado-600 text-white hover:bg-avocado-700 active:bg-avocado-800 disabled:bg-avocado-300 shadow-fluent',
    secondary:
      'bg-fluent-card text-avocado-800 border border-fluent-strokeStrong hover:bg-fluent-bgSubtle active:bg-fluent-bg disabled:opacity-50',
    danger: 'bg-red-600 text-white hover:bg-red-700 active:bg-red-800 disabled:bg-red-300 shadow-fluent',
    ghost: 'text-avocado-700 hover:bg-avocado-100 active:bg-avocado-200 disabled:opacity-40',
  }
  const sizes: Record<ButtonSize, string> = {
    sm: 'px-2.5 py-1.5 text-xs',
    md: 'px-3.5 py-2 text-sm',
    lg: 'px-5 py-3 text-base',
  }
  return (
    <button
      className={`inline-flex items-center justify-center gap-1.5 rounded-fluent font-semibold transition-colors disabled:cursor-not-allowed ${styles[variant]} ${sizes[size]} ${className}`}
      {...props}
    />
  )
}

// ---------------------------------------------------------------------------
// Form fields
// ---------------------------------------------------------------------------

export function Field({
  label,
  hint,
  required,
  children,
  className = '',
}: {
  label: string
  hint?: string
  required?: boolean
  children: React.ReactNode
  className?: string
}) {
  return (
    <label className={`block ${className}`}>
      <span className="mb-1 block text-xs font-semibold text-avocado-800">
        {label} {required && <span className="text-red-500">*</span>}
      </span>
      {children}
      {hint && <span className="mt-1 block text-xs text-fluent-textSecondary">{hint}</span>}
    </label>
  )
}

const inputCls =
  'w-full rounded-fluent border border-fluent-strokeStrong bg-fluent-card px-3 py-2 text-sm text-fluent-text ' +
  'hover:border-avocado-400 focus:border-avocado-500 focus:outline-none focus:ring-2 focus:ring-avocado-200 ' +
  'disabled:bg-fluent-bg disabled:text-fluent-textTertiary placeholder:text-fluent-textTertiary transition-colors'

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`${inputCls} ${props.className ?? ''}`} />
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={`${inputCls} ${props.className ?? ''}`} />
}

export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea rows={2} {...props} className={`${inputCls} ${props.className ?? ''}`} />
}

// ---------------------------------------------------------------------------
// Layout / display
// ---------------------------------------------------------------------------

export function Card({
  title,
  actions,
  children,
  className = '',
  tone = 'default',
}: {
  title?: React.ReactNode
  actions?: React.ReactNode
  children: React.ReactNode
  className?: string
  tone?: 'default' | 'subtle'
}) {
  const toneStyles = {
    default: 'border-fluent-stroke bg-fluent-card',
    subtle: 'border-amber-200 bg-amber-50',
  }
  return (
    <section className={`rounded-fluent-lg border shadow-fluent ${toneStyles[tone]} ${className}`}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-3 border-b border-fluent-stroke px-4 py-3">
          <h3 className="text-sm font-bold text-avocado-900">{title}</h3>
          <div className="flex items-center gap-2">{actions}</div>
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  )
}

export function StatCard({
  label,
  value,
  sub,
  tone = 'default',
}: {
  label: string
  value: React.ReactNode
  sub?: string
  tone?: 'default' | 'warn' | 'bad' | 'good'
}) {
  const tones = {
    default: 'border-fluent-stroke',
    warn: 'border-amber-300',
    bad: 'border-red-300',
    good: 'border-emerald-300',
  }
  return (
    <div className={`card-hover rounded-fluent-lg border bg-fluent-card p-4 shadow-fluent ${tones[tone]}`}>
      <div className="text-xs font-semibold uppercase tracking-wide text-fluent-textSecondary">{label}</div>
      <div className="mt-1 text-2xl font-bold text-avocado-950">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-fluent-textSecondary">{sub}</div>}
    </div>
  )
}

export function Badge({
  children,
  tone = 'neutral',
}: {
  children: React.ReactNode
  tone?: 'neutral' | 'green' | 'amber' | 'red' | 'blue' | 'slate'
}) {
  const tones = {
    neutral: 'bg-fluent-bg text-fluent-textSecondary',
    green: 'bg-avocado-100 text-avocado-800',
    amber: 'bg-amber-100 text-amber-800',
    red: 'bg-red-100 text-red-700',
    blue: 'bg-sky-100 text-sky-800',
    slate: 'bg-fluent-bg text-fluent-textSecondary',
  }
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ${tones[tone]}`}>
      {children}
    </span>
  )
}

export function Table({ headers, children }: { headers: string[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-fluent-lg border border-fluent-stroke bg-fluent-card">
      <table className="min-w-full divide-y divide-fluent-stroke text-sm">
        <thead className="bg-fluent-bgSubtle">
          <tr>
            {headers.map((h) => (
              <th
                key={h}
                className="whitespace-nowrap px-3 py-2 text-left text-xs font-bold uppercase tracking-wide text-avocado-900"
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-fluent-stroke bg-fluent-card">{children}</tbody>
      </table>
    </div>
  )
}

export function EmptyState({ message }: { message: string }) {
  return (
    <div className="rounded-fluent-lg border border-dashed border-fluent-strokeStrong bg-fluent-bgSubtle px-4 py-8 text-center text-sm text-fluent-textSecondary">
      {message}
    </div>
  )
}

export function Modal({
  open,
  title,
  onClose,
  children,
  wide,
}: {
  open: boolean
  title: string
  onClose: () => void
  children: React.ReactNode
  wide?: boolean
}) {
  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm" onMouseDown={onClose}>
      <div
        className={`max-h-[85vh] w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} overflow-y-auto rounded-fluent-lg border border-fluent-stroke bg-fluent-card p-5 shadow-fluent-lg`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-base font-bold text-avocado-950">{title}</h3>
          <button onClick={onClose} className="rounded-fluent p-1 text-fluent-textTertiary hover:bg-fluent-bg hover:text-fluent-text">
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

interface Toast {
  id: number
  kind: 'success' | 'error' | 'info'
  message: string
}

const ToastCtx = createContext<(kind: Toast['kind'], message: string) => void>(() => {})

export function useToast() {
  return useContext(ToastCtx)
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])

  const push = useCallback((kind: Toast['kind'], message: string) => {
    const id = Date.now() + Math.random()
    setToasts((t) => [...t, { id, kind, message }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 7000 : 4000)
  }, [])

  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[100] flex w-96 flex-col gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`pointer-events-auto rounded-fluent-lg px-4 py-3 text-sm font-medium text-white shadow-fluent-lg ${
              t.kind === 'success' ? 'bg-emerald-600' : t.kind === 'error' ? 'bg-red-600' : 'bg-sky-600'
            }`}
          >
            {t.message}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  )
}

/** Simple async action wrapper: show loading, toast success/error. */
export function useAsyncAction() {
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const run = useCallback(
    async (fn: () => Promise<unknown>, successMsg?: string): Promise<boolean> => {
      setBusy(true)
      try {
        await fn()
        if (successMsg) toast('success', successMsg)
        return true
      } catch (err) {
        toast('error', err instanceof Error ? err.message : String(err))
        return false
      } finally {
        setBusy(false)
      }
    },
    [toast],
  )
  return { busy, run }
}

/** Spinner component for loading states. */
export function Spinner({ size = 'md', className = '' }: { size?: 'sm' | 'md' | 'lg'; className?: string }) {
  const sizes = { sm: 'w-4 h-4', md: 'w-6 h-6', lg: 'w-8 h-8' };
  return (
    <svg className={`animate-spin text-avocado-600 ${sizes[size]} ${className}`} xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
    </svg>
  );
}

/** Refresh-on-demand hook: returns { data, refresh } that (re)loads via fn. */
export function useReload<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null)
  const [tick, setTick] = useState(0)
  const refresh = useCallback(() => setTick((t) => t + 1), [])
  useEffect(() => {
    let alive = true
    fn().then((d) => alive && setData(d)).catch(() => undefined)
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, ...deps])
  return { data, refresh, setData }
}
