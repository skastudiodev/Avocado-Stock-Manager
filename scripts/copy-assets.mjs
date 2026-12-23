// The Electron main process is now a pure renderer shell: all data lives on
// the Linux server (Fastify + SQLite). There are no local DB assets to copy,
// so this step is intentionally a no-op. Kept as a build hook for future use.
console.log('[copy-assets] no local assets required (server-backed build)')
