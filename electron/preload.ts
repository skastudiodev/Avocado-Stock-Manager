// ============================================================================
// Preload — minimal shell. window.api is assigned in the renderer (main.tsx)
// to an HTTP-backed client that talks to the Linux server. No IPC data bridge.
// ============================================================================

// No-op: the renderer assigns (window as any).api = legacyApi in src/main.tsx
// before React mounts, so all data access goes over HTTP.
