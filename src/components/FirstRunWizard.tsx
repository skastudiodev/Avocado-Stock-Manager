// ============================================================================
// First-Run Wizard: Auto-discovery → Saved URL → Manual entry.
// Non-tech friendly: "Install, connect, done."
// ============================================================================

import { useEffect, useState } from 'react'
import { useAuth } from '../services/authStore'
import { httpClient } from '../services/httpClient'
import { discoverServers, testServer, getSavedServerUrl, saveServerUrl } from '../services/serverDiscovery'
import { Button, Card, Field, Input, Select, useToast, Spinner } from './ui'

// Local Spinner removed - now imported from ./ui

type Step = 'discovering' | 'select' | 'manual' | 'login' | 'done';

export function FirstRunWizard({ onComplete }: { onComplete: () => void }) {
  const { login, serverUrl, setServerUrl, hydrated } = useAuth()
  const toast = useToast()
  const [step, setStep] = useState<Step>('discovering')
  const [servers, setServers] = useState<Array<{url: string; name: string; host: string}>>([])
  const [selectedUrl, setSelectedUrl] = useState('')
  const [manualUrl, setManualUrl] = useState('')
  const [testing, setTesting] = useState(false)
  const [username, setUsername] = useState('admin')
  const [password, setPassword] = useState('')
  const [loggingIn, setLoggingIn] = useState(false)
  const [error, setError] = useState('')

  // Auto-start discovery on mount
  useEffect(() => {
    if (!hydrated) return;
    startDiscovery();
  }, [hydrated]);

  async function startDiscovery() {
    setStep('discovering');
    setError('');
    try {
      const found = await discoverServers(5000);
      if (found.length > 0) {
        setServers(found);
        setStep('select');
      } else {
        // No auto-discovered servers, check saved
        const saved = getSavedServerUrl();
        if (saved) {
          const test = await testServer(saved);
          if (test.ok) {
            await setServerUrl(saved);
            httpClient.init().catch(console.error);
            setStep('login');
            return;
          }
        }
        setStep('manual');
      }
    } catch {
      setStep('manual');
    }
  }

  async function handleSelectServer(url: string) {
    setTesting(true);
    setError('');
    const test = await testServer(url);
    setTesting(false);
    if (test.ok) {
      await setServerUrl(url);
      saveServerUrl(url);
      httpClient.init().catch(console.error);
      setStep('login');
    } else {
      setError(`Could not connect to ${url}: ${test.error}`);
    }
  }

  async function handleManualConnect() {
    if (!manualUrl.trim()) return;
    const url = manualUrl.trim().replace(/\/+$/, '');
    setTesting(true);
    setError('');
    const test = await testServer(url);
    setTesting(false);
    if (test.ok) {
      await setServerUrl(url);
      saveServerUrl(url);
      httpClient.init().catch(console.error);
      setStep('login');
    } else {
      setError(`Could not connect: ${test.error}. Check IP/port and that server is running.`);
    }
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    if (!username.trim() || !password) return;
    setLoggingIn(true);
    setError('');
    try {
      await login(username.trim(), password);
      await saveServerUrl(serverUrl || '');
      setStep('done');
      setTimeout(onComplete, 500);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setLoggingIn(false);
    }
  }

  if (!hydrated) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size="lg" /> Loading…
      </div>
    );
  }

  return (
    <div className="flex h-full items-center justify-center p-4">
      <Card className="w-full max-w-md" title="🥑 Welcome to Avocado Stock Manager">
        {/* Progress indicator */}
        <div className="mb-6 flex items-center justify-center gap-2">
          {['discovering', 'select', 'manual', 'login'].map((s, i) => (
            <div key={s} className="flex items-center gap-1">
              <div className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold ${
                ['discovering', 'select', 'manual', 'login'].indexOf(step) >= i
                  ? 'bg-avocado-600 text-white'
                  : 'bg-slate-200 text-slate-500'
              }`}>
                {i + 1}
              </div>
              {i < 3 && <div className="w-12 h-1 bg-slate-200" />}
            </div>
          ))}
        </div>

        {error && (
          <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
            ⚠ {error}
          </div>
        )}

        {step === 'discovering' && (
          <div className="text-center py-8">
            <Spinner size="lg" className="mx-auto mb-3" />
            <p className="text-slate-600">Looking for Avocado Stock server on your network…</p>
            <p className="text-xs text-slate-400 mt-2">Make sure the Linux laptop is on and connected to Wi-Fi.</p>
            <Button variant="ghost" className="mt-4" onClick={() => setStep('manual')}>
              Enter server address manually
            </Button>
          </div>
        )}

        {step === 'select' && (
          <div className="space-y-3">
            <p className="text-sm text-slate-600">Found server(s) on your network:</p>
            {servers.map((s) => (
              <Button
                key={s.url}
                variant="secondary"
                className="w-full justify-start gap-3"
                onClick={() => handleSelectServer(s.url)}
                disabled={testing}
              >
                <span>🟢</span>
                <div className="text-left flex-1">
                  <div className="font-medium">{s.name}</div>
                  <div className="text-xs text-slate-500">{s.url}</div>
                </div>
                {testing && <Spinner size="sm" />}
              </Button>
            ))}
            <Button variant="ghost" className="w-full" onClick={() => setStep('manual')}>
              Not listed? Enter manually
            </Button>
          </div>
        )}

        {step === 'manual' && (
          <div className="space-y-4">
            <p className="text-sm text-slate-600">
              Enter the server address from your Linux laptop.<br/>
              It looks like: <code className="bg-slate-100 px-1 rounded">http://192.168.1.50:3001</code>
            </p>
            <Field label="Server URL" required>
              <Input
                type="url"
                value={manualUrl}
                onChange={(e) => setManualUrl(e.target.value)}
                placeholder="http://192.168.1.50:3001"
                autoFocus
              />
            </Field>
            <div className="text-xs text-slate-500">
              Tip: On the Linux laptop, run <code className="bg-slate-100 px-1 rounded">ip addr</code> or <code className="bg-slate-100 px-1 rounded">tailscale ip</code> to find its IP.
            </div>
            <Button variant="primary" className="w-full" onClick={handleManualConnect} disabled={testing || !manualUrl.trim()}>
              {testing ? <Spinner size="sm" /> : null} {testing ? 'Testing...' : 'Test & Connect'}
            </Button>
            <Button variant="ghost" className="w-full" onClick={startDiscovery}>
              🔍 Search again
            </Button>
          </div>
        )}

        {step === 'login' && (
          <div className="space-y-4">
            <div className="p-3 rounded-lg bg-avocado-50 border border-avocado-200 text-sm text-avocado-800">
              ✅ Connected to <strong>{serverUrl}</strong>
            </div>
            <p className="text-sm text-slate-600">Sign in to access your stock data.</p>
            <form onSubmit={handleLogin} className="space-y-3">
              <Field label="Username">
                <Input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="admin" autoFocus />
              </Field>
              <Field label="Password">
                <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" />
              </Field>
              <Button type="submit" variant="primary" className="w-full" disabled={loggingIn}>
                {loggingIn ? <Spinner size="sm" /> : null} {loggingIn ? 'Signing in...' : 'Sign In'}
              </Button>
            </form>
            <p className="text-xs text-slate-500 text-center">
              Default: <code>admin</code> / <code>admin123</code> — change after first login.
            </p>
          </div>
        )}

        {step === 'done' && (
          <div className="text-center py-8">
            <div className="w-16 h-16 rounded-full bg-avocado-100 flex items-center justify-center mx-auto mb-3 text-2xl">✅</div>
            <h3 className="text-lg font-bold text-avocado-900">You're all set!</h3>
            <p className="text-slate-600 mt-1">Opening your stock dashboard…</p>
          </div>
        )}
      </Card>
    </div>
  )
}