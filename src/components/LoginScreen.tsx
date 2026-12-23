// ============================================================================
// Login screen — Windows 11 Fluent Design styled username/password, server URL
// setup on first launch.
// ============================================================================

import { useEffect, useState } from 'react'
import { useAuth } from '../services/authStore'
import { httpClient } from '../services/httpClient'
import { Button, Card, Field, Input, useToast } from './ui'

export function LoginScreen() {
  const { login, serverUrl, setServerUrl, hydrated } = useAuth()
  const toast = useToast()
  const [username, setUsername] = useState('admin')
  const [password, setPassword] = useState('')
  const [serverUrlInput, setServerUrlInput] = useState('')
  const [showServerSetup, setShowServerSetup] = useState(false)
  const [busy, setBusy] = useState(false)
  const [editingServer, setEditingServer] = useState(false)

  // Initialize httpClient with server URL once hydrated
  useEffect(() => {
    if (hydrated && serverUrl) {
      httpClient.init().catch(console.error)
    }
  }, [hydrated, serverUrl])

  // First launch: no server URL configured — pre-fill the panel with whatever
  // is currently saved so the user can easily edit the IP and re-test.
  useEffect(() => {
    if (hydrated && !serverUrl) {
      setShowServerSetup(true)
    }
  }, [hydrated, serverUrl])

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault()
    if (!username.trim() || !password) return
    setBusy(true)
    try {
      await login(username.trim(), password)
      toast('success', `Welcome, ${username}!`)
      // Force a small delay to allow state to propagate before UI updates
      await new Promise(resolve => setTimeout(resolve, 100))
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Login failed')
    } finally {
      setBusy(false)
    }
  }

  async function handleServerSetup() {
    if (!serverUrlInput.trim()) return
    try {
      const url = serverUrlInput.trim().replace(/\/+$/, '')
      // Test connection
      const res = await fetch(`${url}/health`)
      if (!res.ok) throw new Error('Server unreachable')
      await setServerUrl(url)
      httpClient.init().catch(console.error)
      setShowServerSetup(false)
      setEditingServer(false)
      setServerUrlInput('')
      toast('success', 'Server connected!')
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Connection failed')
    }
  }

  useEffect(() => {
    if (editingServer) setServerUrlInput(serverUrl ?? '')
  }, [editingServer, serverUrl])

  const serverPanel = (
    <div className="mb-4 rounded-fluent-lg border border-avocado-300 bg-avocado-50 p-3 space-y-2">
      <p className="text-xs text-fluent-textSecondary">
        Currently connected to <code className="text-avocado-700 break-all">{serverUrl}</code>.
        Enter a new address if the server moved.
      </p>
      <div className="flex gap-2">
        <Input
          type="url"
          value={serverUrlInput}
          onChange={(e) => setServerUrlInput(e.target.value)}
          placeholder="http://192.168.1.50:3001"
          className="flex-1"
        />
        <Button type="button" variant="primary" onClick={handleServerSetup} disabled={serverUrlInput === serverUrl}>
          Test & Save
        </Button>
      </div>
    </div>
  )

  if (!hydrated) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="animate-pulse text-avocado-700">Loading…</div>
      </div>
    )
  }

  if (showServerSetup) {
    return (
      <div className="flex h-full items-center justify-center p-4">
        <Card className="w-full max-w-md" title="First Launch — Server Setup">
          <p className="mb-4 text-sm text-fluent-textSecondary">
            Enter the URL of your Avocado Stock API server (running on the Linux laptop).
            Example: <code className="text-avocado-700">http://192.168.1.50:3001</code>
          </p>
          <form onSubmit={handleServerSetup} className="space-y-4">
            <Field label="Server URL" required>
              <Input
                type="url"
                value={serverUrlInput}
                onChange={(e) => setServerUrlInput(e.target.value)}
                placeholder="http://192.168.1.50:3001"
                autoFocus
              />
            </Field>
            <div className="flex justify-end gap-2">
              <Button type="submit" variant="primary">
                Test & Save
              </Button>
            </div>
          </form>
        </Card>
      </div>
    )
  }

  return (
    <div className="flex h-full items-center justify-center p-4">
      <div className="w-full max-w-md rounded-fluent-lg border border-fluent-stroke bg-fluent-card p-6 shadow-fluent-lg">
        <div className="mb-5 flex flex-col items-center text-center">
          <img src="./favicon.png" alt="logo" className="mb-3 h-16 w-16 rounded-2xl" draggable={false} />
          <h1 className="text-xl font-bold text-fluent-text">🥑 Avocado Stock Manager</h1>
          <p className="mt-1 text-xs text-fluent-textTertiary">Open-source stock management</p>
        </div>

        {editingServer && serverPanel}
        <form onSubmit={handleLogin} className="space-y-4">
          <Field label="Username">
            <Input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="admin"
              autoFocus
            />
          </Field>
          <Field label="Password">
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? 'Signing in…' : 'Sign In'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setEditingServer(v => !v)}
            >
              🖧 {editingServer ? 'Cancel' : 'Change server'}
            </Button>
          </div>
          <p className="text-xs text-fluent-textTertiary text-center">
            Default: <code>admin</code> / <code>admin123</code> (change on first login)
          </p>
        </form>
      </div>
    </div>
  )
}
