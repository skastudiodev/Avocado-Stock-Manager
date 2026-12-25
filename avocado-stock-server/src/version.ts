// ============================================================================
// version — the single source of "which server version is running".
//
// main.ts previously referenced an undefined `pkg` in the /health handler, so
// /health threw a ReferenceError and every consumer of it (installer health
// loop, launcher idempotency probe, and release-version status check) silently failed.
// Version resolution now happens once, here.
//
// Order:
//   1. SERVER_VERSION env  (the gateway passes it explicitly)
//   2. the owning package.json  (walks up from src/ or dist/, dev or installed)
//   3. VERSION file next to the app root (written by the packaging scripts)
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { SERVER_PACKAGE_NAMES, gatewayPaths } from './paths.js';

const FALLBACK = '0.0.0';

function fromPackageFile(): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(gatewayPaths.packageFile, 'utf8')) as {
      name?: string;
      version?: string;
    };
    if (typeof pkg.version === 'string' && (!pkg.name || SERVER_PACKAGE_NAMES.has(pkg.name))) {
      return pkg.version;
    }
  } catch {
    /* fall through */
  }
  return null;
}

function fromVersionFile(): string | null {
  try {
    const v = fs.readFileSync(path.join(gatewayPaths.appRoot, 'VERSION'), 'utf8').trim();
    return v || null;
  } catch {
    return null;
  }
}

function resolveVersion(): string {
  return (
    process.env.SERVER_VERSION?.trim() ||
    fromPackageFile() ||
    fromVersionFile() ||
    FALLBACK
  );
}

/** Version of the server code actually running in this process. */
export const SERVER_VERSION: string = resolveVersion();

export const IS_UNKNOWN_VERSION: boolean = SERVER_VERSION === FALLBACK;

export interface HealthPayload {
  status: 'ok';
  version: string;
  mode: string;
  node: string;
  pid: number;
  port: number;
  uptime_seconds: number;
  started_at: string;
  data_dir: string;
  timestamp: string;
}

/** Body for GET /health — includes version so clients can compare and warn. */
export function healthPayload(): HealthPayload {
  return {
    status: 'ok',
    version: SERVER_VERSION,
    mode: configMode(),
    node: process.versions.node,
    pid: process.pid,
    port: configPort(),
    uptime_seconds: Math.round(process.uptime()),
    started_at: STARTED_AT.toISOString(),
    data_dir: gatewayPaths.dataDir,
    timestamp: new Date().toISOString(),
  };
}

const STARTED_AT = new Date();

// Read lazily through a getter-style indirection so version.ts does not need to
// import config.ts at module scope (config.ts imports paths.ts, which is fine,
// but keeping this file dependency-free avoids any import-cycle risk).
function configMode(): string {
  return process.env.AVOCADO_RUN_MODE || 'script';
}
function configPort(): number {
  return Number(process.env.PORT) || 3001;
}
