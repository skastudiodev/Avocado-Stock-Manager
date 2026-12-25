import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'

// Renderer (React) build. Electron main/preload are compiled separately
// via tsconfig.electron.json into dist-electron/.
//
// VITE_APP_VERSION is baked in at build time from package.json so the client's
// update check (src/services/updateChecker.ts) compares its version against the
// latest client installer returned by the server's GitHub release check.
const appVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || '0.0.0'

export default defineConfig({
  plugins: [react()],
  base: './',
  define: {
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(appVersion),
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
