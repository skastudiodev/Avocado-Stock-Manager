// ============================================================================
// Server configuration.
//
// Precedence, highest first:
//   1. the real environment the process was launched with
//   2. <dataDir>/gateway.env   (operator-editable, survives reinstalls)
//   3. .env next to the server (used by install-windows.ps1 / install-linux.sh)
//   4. the defaults below
//
// Defaults now come from the gateway layout in paths.ts, so the same code runs
// as a tray-supervised gateway, a Windows service, a PM2 process, or plain tsx
// in development.
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { applyEnvFile, gatewayPaths } from './paths.js';

// Capture the launch environment before any file is applied: it always wins.
const REAL_ENV_KEYS = new Set(Object.keys(process.env));

// gateway.env first, then the legacy per-install .env (dotenv never overrides,
// and applyEnvFile never overrides REAL_ENV_KEYS either).
const appliedGatewayEnv = applyEnvFile(gatewayPaths.envFile, REAL_ENV_KEYS);
const appliedLocalEnv = applyEnvFile(path.join(gatewayPaths.appRoot, '.env'), REAL_ENV_KEYS);

// ---------------------------------------------------------------------------
// JWT secret
// ---------------------------------------------------------------------------
// A background gateway that dies at boot because a variable is missing is worse
// for the operator than a generated one, so in production we persist a random
// secret in the data dir instead of throwing. It is written once and reused, so
// tokens stay valid across restarts, and it is never shipped in the installer.
function resolveJwtSecret(): string {
  const fromEnv = process.env.JWT_SECRET?.trim();
  if (fromEnv && fromEnv !== 'dev-secret-change-in-production') return fromEnv;

  if (process.env.NODE_ENV !== 'production') return 'dev-secret-change-in-production';

  const secretFile = path.join(gatewayPaths.dataDir, 'jwt.secret');
  try {
    const existing = fs.readFileSync(secretFile, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {
    /* not created yet */
  }

  const generated = randomBytes(48).toString('base64url');
  try {
    fs.writeFileSync(secretFile, generated, { encoding: 'utf8', mode: 0o600 });
    console.warn(
      `[config] JWT_SECRET was not set - generated and stored a secret at ${secretFile}. ` +
        'Keep it out of backups that leave the building.',
    );
  } catch (err) {
    console.warn(
      `[config] JWT_SECRET was not set and could not be persisted (${(err as Error)?.message}). ` +
        'Using an in-memory secret: every restart will invalidate logged-in sessions.',
    );
  }
  return generated;
}

export const config = {
  // Server
  port: Number(process.env.PORT) || 3001,
  host: process.env.HOST || '0.0.0.0',

  // Gateway layout
  appRoot: gatewayPaths.appRoot,
  dataDir: gatewayPaths.dataDir,
  logDir: gatewayPaths.logDir,
  envFile: gatewayPaths.envFile,
  stateFile: gatewayPaths.stateFile,
  packageFile: gatewayPaths.packageFile,

  // Database
  dbPath: process.env.DB_PATH
    ? path.resolve(process.env.DB_PATH)
    : path.join(gatewayPaths.dataDir, 'avocado-stock.db'),

  // Auth
  jwtSecret: resolveJwtSecret(),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '24h',

  // CORS (for Vite dev server on clients)
  corsOrigin: process.env.CORS_ORIGIN || '*',

  // Environment
  nodeEnv: process.env.NODE_ENV || 'development',

  // How the process was started: reported on /health and in gateway.state.json
  // so an operator can tell gateway / service / script mode apart.
  runMode: (process.env.AVOCADO_RUN_MODE || 'script') as 'gateway' | 'service' | 'script',

  // Backup
  backupDir: process.env.BACKUP_DIR
    ? path.resolve(process.env.BACKUP_DIR)
    : gatewayPaths.backupDir,
  backupRetentionDays: Number(process.env.BACKUP_RETENTION_DAYS) || 30,

  // mDNS advertisement so client apps auto-discover this server on the LAN.
  mdns: process.env.MDNS !== 'off',
} as const;

// ---------------------------------------------------------------------------
// Startup banner: make the effective layout obvious in every log file.
// ---------------------------------------------------------------------------
export function logConfigSummary(): void {
  console.log(
    `[config] mode=${config.runMode} node=${process.versions.node} ` +
      `env=${config.nodeEnv} port=${config.port} host=${config.host}`,
  );
  console.log(`[config] appRoot=${config.appRoot}`);
  console.log(`[config] dataDir=${config.dataDir}`);
  console.log(`[config] dbPath=${config.dbPath} backups=${config.backupDir}`);
  if (gatewayPaths.migratedFrom) {
    console.warn(
      `[config] data was copied forward from ${gatewayPaths.migratedFrom} ` +
        `(originals left in place; see MIGRATED-FROM.txt)`,
    );
  }
  if (appliedGatewayEnv) console.log(`[config] applied ${appliedGatewayEnv} setting(s) from ${config.envFile}`);
  if (appliedLocalEnv) console.log(`[config] applied ${appliedLocalEnv} setting(s) from ${path.join(config.appRoot, '.env')}`);
}

// ---------------------------------------------------------------------------
// Production sanity checks (non-fatal: a gateway must stay autostartable).
// ---------------------------------------------------------------------------
if (config.nodeEnv === 'production') {
  if (config.corsOrigin === '*') {
    console.warn('[WARN] CORS_ORIGIN is "*" in production — restrict to client origins');
  }
  if (config.host === '0.0.0.0') {
    console.warn('[WARN] HOST is 0.0.0.0 — the API is reachable from the whole network. Intended for LAN/Tailscale use.');
  }
}
