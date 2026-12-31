// ============================================================================
// Fastify server bootstrap — registers all routes, middleware, and starts HTTP.
//
// Designed to run in three modes without changing anything about the API:
//   * script   : tsx/node from a git clone (install-windows.ps1, install-linux.sh)
//   * gateway  : spawned by AvocadoStockGateway.exe (tray supervisor)
//   * service  : WinSW Windows service, starts before anyone logs on
// The mode arrives via AVOCADO_RUN_MODE and is reported on /health.
// ============================================================================

import net from 'node:net';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { config, logConfigSummary } from './config.js';
import { openDatabase, closeDatabase, getDb } from './db/database.js';
import './fastify-db.js';
import { authRoutes } from './routes/auth.js';
import { usersRoutes } from './routes/users.js';
import { mastersRoutes } from './routes/masters.js';
import { importRoutes } from './routes/import.js';
import { transferRoutes } from './routes/transfer.js';
import { poRoutes } from './routes/po.js';
import { saleRoutes } from './routes/sale.js';
import { wastageRoutes } from './routes/wastage.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { backupRoutes } from './routes/backups.js';
import { versionRoutes } from './routes/version.js';
import { startPowerGuard } from './services/powerGuard.js';
import { startUpdateGuard } from './services/updateGuard.js';
import { finalizePendingUpdate } from './services/autoUpdater.js';
import { cleanupExpiredTransferNotePhotos } from './services/transfer-notes.js';
import { advertiseServer } from './services/mdns.js';
import { getDataVersion, changesSince, subscribeChanges, listPresence } from './services/sync.js';
import type { ChangeEvent } from './services/sync.js';
import { classifyError } from './services/errors.js';
import type { ClassifiedError } from './services/errors.js';
import {
  clearGatewayState,
  readGatewayState,
  statePidAlive,
  writeGatewayState,
} from './paths.js';
import { healthPayload, IS_UNKNOWN_VERSION, SERVER_VERSION } from './version.js';

/**
 * Is something already listening on this port?
 * Used to turn "the watchdog fired while the server was healthy" from a crash
 * loop into a clean, explainable exit.
 */
function probePort(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: host === '0.0.0.0' ? '127.0.0.1' : host });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1500);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function main() {
  logConfigSummary();
  console.log(`[API] version ${SERVER_VERSION}`);
  if (IS_UNKNOWN_VERSION) {
    console.warn('[API] could not resolve the installed version (package.json / VERSION missing) - reporting 0.0.0');
  }

  // ---------------------------------------------------------------- startup lock
  // If the previous boot handed the machine to a self-update installer, decide
  // here whether that installer actually replaced the code (and log success or
  // failure into update.state.json) before clearing the marker.
  finalizePendingUpdate();

  // A stale state file (recorded PID no longer alive) is simply overwritten.
  const existing = readGatewayState(config.stateFile);
  if (statePidAlive(existing) && existing!.pid !== process.pid) {
    const alreadyUp = await probePort(existing!.port || config.port, config.host);
    if (alreadyUp) {
      console.log(
        `[API] another server is already running (pid ${existing!.pid}, port ${existing!.port}) - this process exits. ` +
          'This is expected when a watchdog/logon task fires while the API is healthy.',
      );
      process.exit(0);
    }
    console.warn(`[API] stale lock for pid ${existing!.pid} but port ${config.port} is free - taking over.`);
  }

  // ------------------------------------------------------------------ database
  // Single call: openDatabase() also applies schema + idempotent migrations.
  openDatabase(config.dbPath);

  const cleanupTransferNotePhotos = () => {
    try {
      const deleted = cleanupExpiredTransferNotePhotos();
      if (deleted > 0) console.info(`[transfer-notes] deleted ${deleted} photo(s) older than 30 days`);
    } catch (err) {
      console.warn('[transfer-notes] expired-photo cleanup failed:', (err as Error).message);
    }
  };
  cleanupTransferNotePhotos();
  const transferPhotoCleanupTimer = setInterval(cleanupTransferNotePhotos, 24 * 60 * 60 * 1000);
  transferPhotoCleanupTimer.unref?.();

  // ------------------------------------------------------------------- fastify
  const app = Fastify({
    // Fastify's own logger writes JSON to stdout, which the gateway/service
    // captures into api.log. Disabled only for tests.
    logger: config.nodeEnv === 'test' ? false : { level: process.env.LOG_LEVEL || 'info' },
    ajv: { customOptions: { strict: false } },
  });

  // CORS for Vite dev clients on LAN
  await app.register(cors, {
    origin: config.corsOrigin === '*' ? true : config.corsOrigin,
    credentials: true,
  });

  // Share the single open connection with routes (routes/sale.ts uses app.db).
  // getDb() returns the singleton opened above — never a second openDatabase(),
  // which would re-run the whole schema + migration block.
  app.decorate('db', getDb());

  // Global error handler — map our domain errors to friendly HTTP codes.
  // LedgerError (business rule): 400 for invalid state, 409 for conflict.
  // Validation errors: 400 with readable field description.
  // Everything else: 500, but hide internal details from the operator.
  app.setErrorHandler((error, req, reply) => {
    const classified = classifyError(error);
    console.error('[ERROR]', classified.internal ? error : classified.error);
    reply.code(classified.status).send({ ok: false, error: classified.error });
  });

  // Health check — includes the version so clients can compare and warn.
  // This must never touch the DB: the installer and the gateway supervisor both
  // treat a non-200 /health as "server is down".
  app.get('/health', async () => healthPayload());

  // ----------------------------------------------------------------------
  // Live sync — the multi-user half.
  // GET /api/events      : SSE push. Every committed change is broadcast here.
  // GET /api/changes?since: same answer over plain JSON, for clients whose SSE
  //                         connection dropped. Both are the "tell me when the
  //                         data changed" primitive the rest of the app uses.
  // All other endpoints set X-Data-Version so any fetch can learn the version
  // and decide whether its screen is stale.
  // ----------------------------------------------------------------------
  app.get('/api/events', (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.write('retry: 3000\n\n');

    const send = (event: ChangeEvent) => {
      try {
        reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        // socket closed
      }
    };
    const off = subscribeChanges(send);
    reply.raw.on('close', off);

    // Heartbeat so proxies and the browser know the stream is alive even when
    // nothing has changed for a while.
    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(`: ping\n\n`);
      } catch {
        clearInterval(heartbeat);
        off();
      }
    }, 25000);
    heartbeat.unref?.();

    // 60s max idle is plenty for a LAN; if the client needs more it reconnects
    // and catches up via /api/changes?since=N.
    setTimeout(() => {
      clearInterval(heartbeat);
      off();
      try { reply.raw.end(); } catch { /* closed */ }
    }, 60000).unref?.();
  });

  // Catch-up endpoint for a reconnecting client: every change after `since`,
  // plus the current version so it can store the watermark.
  app.get('/api/changes', async (req) => {
    const since = Number((req.query as { since?: string }).since ?? 0);
    return { ok: true, data: { version: getDataVersion(), changes: changesSince(Number.isFinite(since) ? since : 0) } };
  });

  // Presence: who is on this database right now. A background request every
  // ~30s keeps this current without any client work.
  app.get('/api/presence', async (req) => {
    return { ok: true, data: listPresence() };
  });

  // Register routes
  await app.register(authRoutes);
  await app.register(usersRoutes);
  await app.register(mastersRoutes);
  await app.register(importRoutes);
  await app.register(transferRoutes);
  await app.register(poRoutes);
  await app.register(saleRoutes);
  await app.register(wastageRoutes);
  await app.register(dashboardRoutes);
  await app.register(backupRoutes);
  await app.register(versionRoutes);

  // Start server
  try {
    await app.listen({ port: config.port, host: config.host });
    const shown = config.host === '0.0.0.0' ? `<this-pc-ip>:${config.port}` : `${config.host}:${config.port}`;
    console.log(`[API] Server listening on http://${shown}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
      console.error(
        `[FATAL] Port ${config.port} is already in use. Either another Avocado Stock Server is running ` +
          `(check the tray icon / gateway.state.json) or a different program owns the port. ` +
          `To move: set PORT=<new port> in ${config.envFile} and restart the server.`,
      );
    } else {
      console.error('[FATAL] Failed to start server:', err);
    }
    closeDatabase();
    process.exit(1);
  }

  // Publish the lock only once we are really listening.
  writeGatewayState(config.stateFile, {
    pid: process.pid,
    port: config.port,
    host: config.host,
    version: SERVER_VERSION,
    startedAt: new Date().toISOString(),
    dataDir: config.dataDir,
    mode: config.runMode,
  });

  // mDNS advertisement: lets the Windows client find this server on the LAN
  // without manual IP entry. Best-effort, never fatal.
  const stopMdns = config.mdns ? await advertiseServer({ port: config.port }) : () => undefined;

  // Cross-platform power/shutdown guard: toasts + log on battery-unplug and on
  // OS shutdown, so operators know the server is about to go offline.
  const stopPowerGuard = startPowerGuard();

  // Update guard: detects a newer published version and, unless AUTO_UPDATE=off,
  // downloads the installer, backs up the database, runs the installer silently
  // and asks THIS process to shut down so the new build can take over.
  const stopUpdateGuard = startUpdateGuard((reason) => {
    // onExit is declared below in this same scope; this callback only ever runs
    // after that assignment, during a poll or an operator trigger.
    onExit(reason);
  });

  // --------------------------------------------------------- graceful shutdown
  // The gateway/service needs this to be prompt and clean: a hard kill leaves
  // SQLite WAL files behind and makes the supervisor's restart slower.
  let shuttingDown = false;
  const onExit = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[API] received ${signal}, shutting down gracefully...`);

    const finish = (code: number) => {
      clearInterval(transferPhotoCleanupTimer);
      try {
        stopPowerGuard();
      } catch { /* ignore */ }
      try {
        stopUpdateGuard();
      } catch { /* ignore */ }
      try {
        stopMdns();
      } catch { /* ignore */ }
      try {
        clearGatewayState(config.stateFile, process.pid);
      } catch { /* ignore */ }
      try {
        closeDatabase();
      } catch (err) {
        console.warn('[API] error closing database:', (err as Error)?.message);
      }
      process.exit(code);
    };

    app
      .close()
      .then(() => finish(0))
      .catch((err) => {
        console.warn('[API] error closing server:', (err as Error)?.message);
        finish(0);
      });

    // Never let a hung close block an OS shutdown past the service timeout.
    setTimeout(() => {
      console.warn('[API] graceful shutdown timed out after 8s, forcing exit');
      finish(1);
    }, 8000).unref?.();
  };

  process.on('SIGTERM', () => onExit('SIGTERM'));
  process.on('SIGINT', () => onExit('SIGINT'));
  // Windows service / gateway supervisor may use a message instead of a signal.
  process.on('message', (msg: unknown) => {
    if (msg === 'shutdown') onExit('IPC-shutdown');
  });

  // A stray rejection must not silently kill a background server that clients
  // depend on; log it loudly and keep serving.
  process.on('unhandledRejection', (reason) => {
    console.error('[API] UNHANDLED REJECTION:', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[API] UNCAUGHT EXCEPTION:', err);
    onExit('uncaughtException');
  });
}

main().catch((err) => {
  console.error('[FATAL] startup failed:', err);
  process.exit(1);
});
