// ============================================================================
// App shell: Windows 11 native-style shell with custom title bar, NavigationView
// sidebar, auth, role-based tabs, and login gate.
// ============================================================================

import { useCallback, useEffect, useState } from 'react'
import { ToastProvider } from './components/ui'
import { loadMasters, type MasterData } from './services/ledgerService'
import { useAuth } from './services/authStore'
import { LoginScreen } from './components/LoginScreen'
import { FirstRunWizard } from './components/FirstRunWizard'
import { getSavedServerUrl } from './services/serverDiscovery'
import DashboardSummary from './components/DashboardSummary'
import BranchStockReport from './components/BranchStockReport'
import ImportContainerForm from './components/ImportContainerForm'
import TransferForm from './components/TransferForm'
import ModernTradeGrnForm from './components/ModernTradeGrnForm'
import SalesForm from './components/SalesForm'
import WastageForm from './components/WastageForm'
import MastersAndBackups from './components/MastersAndBackups'
import UsersManagement from './components/UsersManagement'
import UpdateNotifier from './components/UpdateNotifier'
import { version as APP_VERSION } from '../package.json'

type Tab =
  | 'dashboard'
  | 'branch-stock'
  | 'import'
  | 'transfer'
  | 'po'
  | 'sales'
  | 'wastage'
  | 'users'
  | 'masters'

const ALL_TABS: Array<{ id: Tab; label: string; icon: string; roles: UserRole[] }> = [
  { id: 'dashboard', label: 'Dashboard & Stock', icon: '📊', roles: ['ADMIN', 'OPERATOR', 'VIEWER'] },
  { id: 'branch-stock', label: 'Branch Stock', icon: '🏬', roles: ['ADMIN', 'OPERATOR', 'VIEWER'] },
  { id: 'import', label: 'Container Import', icon: '🚢', roles: ['ADMIN', 'OPERATOR'] },
  { id: 'transfer', label: 'Transfers', icon: '🔄', roles: ['ADMIN', 'OPERATOR'] },
  { id: 'po', label: 'Modern Trade PO / GRN', icon: '🛒', roles: ['ADMIN', 'OPERATOR'] },
  { id: 'sales', label: 'Sales', icon: '💵', roles: ['ADMIN', 'OPERATOR'] },
  { id: 'wastage', label: 'Wastage', icon: '🗑', roles: ['ADMIN', 'OPERATOR'] },
  { id: 'users', label: 'Users', icon: '👥', roles: ['ADMIN'] },
  { id: 'masters', label: 'Masters & Backups', icon: '⚙️', roles: ['ADMIN', 'OPERATOR'] },
]

type UserRole = 'ADMIN' | 'OPERATOR' | 'VIEWER'

export default function App() {
  const { user, hydrated, isAdmin, isOperatorOrAdmin, logout, serverUrl, setServerUrl } = useAuth()
  const [tab, setTab] = useState<Tab>('dashboard')
  const [masters, setMasters] = useState<MasterData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showWizard, setShowWizard] = useState(false)
  const [showAbout, setShowAbout] = useState(false)

  const refreshMasters = useCallback(async () => {
    try {
      setMasters(await loadMasters())
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    if (hydrated && user) {
      void refreshMasters()
    }
  }, [hydrated, user, refreshMasters])

  // When the user switches server, the old token is invalid — force re-login.
  const changeServer = useCallback(() => {
    logout()
    setShowWizard(true)
  }, [logout])

  // Show wizard on first run (no saved server URL)
  useEffect(() => {
    if (hydrated && !user && !getSavedServerUrl()) {
      setShowWizard(true)
    }
  }, [hydrated, user])

  // Filter tabs by role
  const tabs = ALL_TABS.filter((t) => user && t.roles.includes(user.role))

  // Ensure current tab is allowed for role
  useEffect(() => {
    if (user && !tabs.some((t) => t.id === tab)) {
      setTab(tabs[0]?.id ?? 'dashboard')
    }
  }, [user, tabs, tab])

  if (!hydrated) {
    return (
      <ToastProvider>
        <div className="flex h-full items-center justify-center text-avocado-700">
          <div className="animate-pulse text-sm font-semibold">Loading auth…</div>
        </div>
      </ToastProvider>
    )
  }

  if (showWizard) {
    return (
      <ToastProvider>
        <FirstRunWizard onComplete={() => setShowWizard(false)} />
      </ToastProvider>
    )
  }

  if (!user) {
    return (
      <ToastProvider>
        <LoginScreen />
      </ToastProvider>
    )
  }

  if (error) {
    return (
      <ToastProvider>
        <div className="flex h-full items-center justify-center p-8">
          <div className="max-w-md rounded-fluent-lg border border-red-300 bg-fluent-card p-6 text-center shadow-fluent-md">
            <h2 className="text-lg font-bold text-red-700">Could not load data</h2>
            <p className="mt-2 text-sm text-fluent-textSecondary">{error}</p>
            {serverUrl && (
              <p className="mt-2 text-xs text-fluent-textTertiary break-all">Server: {serverUrl}</p>
            )}
            <div className="mt-5 flex flex-col gap-2">
              <button
                onClick={() => { setError(null); void refreshMasters() }}
                className="rounded-fluent bg-avocado-600 px-4 py-2 text-sm font-semibold text-white hover:bg-avocado-700"
              >
                🔁 Retry connection
              </button>
              <button
                onClick={changeServer}
                className="rounded-fluent border border-fluent-stroke px-4 py-2 text-sm font-semibold text-fluent-text hover:bg-fluent-bgSubtle"
              >
                🖧 Change server address
              </button>
            </div>
          </div>
        </div>
      </ToastProvider>
    )
  }

  if (!masters) {
    return (
      <ToastProvider>
        <div className="flex h-full items-center justify-center text-avocado-700">
          <div className="animate-pulse text-sm font-semibold">Loading stock database…</div>
        </div>
      </ToastProvider>
    )
  }

  return (
    <ToastProvider>
      <UpdateNotifier />
      <div className="flex h-full flex-col">
        {/* Windows 11 custom title bar — draggable, leaves room for native caption buttons */}
        <div className="app-titlebar titlebar-drag flex h-10 shrink-0 items-center gap-2 border-b border-fluent-stroke/70 pl-3 pr-[140px]">
          <img src="./favicon.png" alt="" className="h-5 w-5 rounded" draggable={false} />
          <span className="text-[13px] font-semibold text-fluent-text">Avocado Stock Manager</span>
          <span className="ml-1 hidden text-[11px] text-fluent-textTertiary sm:inline">
            {tabs.find((t) => t.id === tab)?.label}
          </span>
        </div>

        <div className="flex min-h-0 flex-1">
          {/* NavigationView sidebar */}
          <aside className="flex w-60 shrink-0 flex-col border-r border-fluent-stroke bg-fluent-bgSubtle">
            <nav className="flex-1 space-y-0.5 overflow-y-auto px-2 py-3">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  onClick={() => setTab(t.id)}
                  className={`group flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-[13px] font-medium transition-colors ${
                    tab === t.id
                      ? 'bg-fluent-accentSubtle text-avocado-800'
                      : 'text-fluent-textSecondary hover:bg-fluent-bg hover:text-fluent-text'
                  }`}
                >
                  <span
                    className={`h-2 w-1 shrink-0 rounded-full transition-colors ${
                      tab === t.id ? 'bg-avocado-600' : 'bg-transparent group-hover:bg-fluent-strokeStrong'
                    }`}
                  />
                  <span className="text-base leading-none">{t.icon}</span>
                  <span className="truncate">{t.label}</span>
                </button>
              ))}
            </nav>

            <div className="space-y-1 border-t border-fluent-stroke px-3 py-3">
              {serverUrl && (
                <div className="flex items-center justify-between gap-2 px-1 pb-1 text-[11px] text-fluent-textTertiary">
                  <span className="truncate" title={serverUrl}>🖧 {serverUrl}</span>
                  <button
                    onClick={changeServer}
                    className="titlebar-no-drag shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-avocado-600 hover:bg-avocado-100"
                  >
                    Change
                  </button>
                </div>
              )}
              <div className="flex items-center gap-2 px-1 pb-1 text-[11px] text-fluent-textTertiary">
                <span className="font-medium text-fluent-textSecondary">{user.username}</span>
                <span className="rounded bg-avocado-100 px-1.5 py-0.5 text-[10px] font-semibold text-avocado-700">
                  {user.role}
                </span>
              </div>
              <button
                onClick={logout}
                className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-[13px] font-medium text-fluent-textSecondary hover:bg-fluent-bg hover:text-fluent-text"
              >
                <span>🚪</span> Sign Out
              </button>
              <button
                onClick={() => setShowAbout(true)}
                className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-[13px] font-medium text-fluent-textSecondary hover:bg-fluent-bg hover:text-fluent-text"
              >
                <span>ℹ️</span> About
              </button>
            </div>
          </aside>

          {/* Main content */}
          <main className="min-w-0 flex-1 overflow-y-auto bg-fluent-bg p-5">
            {tab === 'dashboard' && <DashboardSummary masters={masters} onNavigate={(t) => setTab(t)} />}
            {tab === 'branch-stock' && <BranchStockReport masters={masters} />}
            {tab === 'import' && <ImportContainerForm masters={masters} onSaved={refreshMasters} />}
            {tab === 'transfer' && <TransferForm masters={masters} onSaved={refreshMasters} />}
            {tab === 'po' && <ModernTradeGrnForm masters={masters} onSaved={refreshMasters} />}
            {tab === 'sales' && <SalesForm masters={masters} onSaved={refreshMasters} />}
            {tab === 'wastage' && <WastageForm masters={masters} onSaved={refreshMasters} />}
            {tab === 'users' && <UsersManagement onSaved={refreshMasters} />}
            {tab === 'masters' && <MastersAndBackups masters={masters} onSaved={refreshMasters} />}
          </main>
        </div>

        {/* About modal */}
        {showAbout && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm"
            onMouseDown={() => setShowAbout(false)}
          >
            <div
              className="w-full max-w-md rounded-fluent-lg border border-fluent-stroke bg-fluent-card p-6 shadow-fluent-lg"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="flex items-start gap-3">
                <img src="./favicon.png" alt="logo" className="h-12 w-12 rounded-xl" draggable={false} />
                <div>
                  <h2 className="text-xl font-bold text-fluent-text">🥑 Avocado Stock Manager</h2>
                  <p className="mt-0.5 text-xs text-fluent-textTertiary">Open-source stock management</p>
                </div>
              </div>

              <div className="mt-4 space-y-3 text-sm text-fluent-text">
                <div>
                  <div className="text-xs font-semibold uppercase tracking-wide text-fluent-textTertiary">Developer</div>
                  <div className="mt-0.5 font-medium">skastudiodev</div>
                </div>
                <div>
                  <div className="text-xs font-semibold uppercase tracking-wide text-fluent-textTertiary">License</div>
                  <div className="mt-0.5 font-medium">MIT</div>
                </div>
                <div>
                  <div className="text-xs font-semibold uppercase tracking-wide text-fluent-textTertiary">Version</div>
                  <div className="mt-0.5 font-medium">{APP_VERSION}</div>
                </div>
              </div>

              <p className="mt-4 text-xs text-fluent-textSecondary">
                This project is open source. If it saves you time, consider buying me a coffee! ☕
              </p>

              <a
                href="https://buymeacoffee.com/skastudiodev"
                target="_blank"
                rel="noopener noreferrer"
                className="mt-3 flex w-full items-center justify-center gap-2 rounded-fluent bg-amber-400 px-4 py-2.5 text-sm font-bold text-amber-950 hover:bg-amber-300"
              >
                ☕ Buy me a coffee
              </a>

              <button
                onClick={() => setShowAbout(false)}
                className="mt-3 w-full rounded-fluent border border-fluent-stroke px-4 py-2 text-sm font-semibold text-fluent-text hover:bg-fluent-bgSubtle"
              >
                Close
              </button>
            </div>
          </div>
        )}
      </div>
    </ToastProvider>
  )
}
