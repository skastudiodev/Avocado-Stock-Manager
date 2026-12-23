// ============================================================================
// Auth store — Zustand + localStorage persistence for JWT token and user.
// ============================================================================

import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

export interface User {
  id: number;
  username: string;
  role: 'ADMIN' | 'OPERATOR' | 'VIEWER';
  full_name: string | null;
  is_active: number;
  created_at: string;
  last_login: string | null;
}

interface AuthState {
  token: string | null;
  user: User | null;
  serverUrl: string | null;
  hydrated: boolean;

  setServerUrl: (url: string) => Promise<void>;
  getServerUrl: () => Promise<string | null>;
  login: (username: string, password: string) => Promise<{ token: string; user: User }>;
  logout: () => void;
  setAuth: (token: string, user: User) => void;
  hasRole: (...roles: User['role'][]) => boolean;
  isAdmin: () => boolean;
  isOperatorOrAdmin: () => boolean;
}

const STORAGE_KEY = 'avocado-auth-v2';

export const useAuth = create<AuthState>()(
  persist(
    (set, get) => ({
      token: null,
      user: null,
      serverUrl: null,
      hydrated: false,

      async setServerUrl(url: string) {
        const cleanUrl = url.replace(/\/+$/, ''); // strip trailing slashes
        localStorage.setItem('avocado-server-url', cleanUrl);
        set({ serverUrl: cleanUrl });
      },

      async getServerUrl() {
        const stored = localStorage.getItem('avocado-server-url');
        if (stored && !get().serverUrl) {
          set({ serverUrl: stored });
        }
        return get().serverUrl;
      },

      async login(username: string, password: string) {
        const serverUrl = await get().getServerUrl();
        if (!serverUrl) throw new Error('Server URL not configured');

        const res = await fetch(`${serverUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        });

        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: 'Login failed' }));
          throw new Error(err.error || 'Login failed');
        }

        const json = await res.json();
        const { token, user } = json.data;
        set({ token, user });
        return { token, user };
      },

      logout() {
        set({ token: null, user: null });
      },

      setAuth(token: string, user: User) {
        set({ token, user });
      },

      hasRole(...roles: User['role'][]) {
        const user = get().user;
        return user ? roles.includes(user.role) : false;
      },

      isAdmin() {
        return get().user?.role === 'ADMIN';
      },

      isOperatorOrAdmin() {
        const role = get().user?.role;
        return role === 'ADMIN' || role === 'OPERATOR';
      },
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        token: state.token,
        user: state.user,
        serverUrl: state.serverUrl,
      }),
      onRehydrateStorage: () => (state) => {
        if (state) state.hydrated = true;
      },
    }
  )
);

// Helper functions for httpClient
export async function getToken(): Promise<string | null> {
  return useAuth.getState().token;
}

export function setToken(token: string | null) {
  if (token) useAuth.getState().setAuth(token, useAuth.getState().user!);
  else useAuth.getState().logout();
}

export function clearToken() {
  useAuth.getState().logout();
}

export async function getServerUrl(): Promise<string | null> {
  return useAuth.getState().getServerUrl();
}