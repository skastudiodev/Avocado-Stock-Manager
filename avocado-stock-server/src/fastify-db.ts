// ============================================================================
// Fastify instance augmentation for the shared SQLite handle.
//
// main.ts decorates the app with the database so routes can use `app.db`
// (routes/sale.ts does). Declaring it here means TypeScript actually knows the
// property exists instead of the decorate being an unchecked `any` hole.
//
// Import this file once from main.ts; module augmentation is global.
// ============================================================================

import type { Db } from './db/database.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** The single better-sqlite3 connection opened by db/database.ts. */
    db: Db;
  }
}
