// ============================================================================
// Dashboard & Movements routes.
// ============================================================================

import { FastifyInstance } from 'fastify';
import { authenticate, anyAuth } from '../middleware/auth.js';
import { dashboard, listMovements, listInventory, runReconcile } from '../services/ledger.js';
import type { StockFilters } from '../types/inventory.js';

export async function dashboardRoutes(app: FastifyInstance) {
  // GET /api/dashboard
  app.get('/api/dashboard', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const filters: StockFilters = {};
    const q = req.query as any;
    if (q.brand_id) filters.brand_id = Number(q.brand_id);
    if (q.container_id) filters.container_id = Number(q.container_id);
    if (q.party_id) filters.party_id = Number(q.party_id);
    if (q.branch_id) filters.branch_id = Number(q.branch_id);
    if (q.storage_location_id) filters.storage_location_id = Number(q.storage_location_id);
    if (q.count_code) filters.count_code = q.count_code;
    if (q.channel) filters.channel = q.channel;
    if (q.date_from) filters.date_from = q.date_from;
    if (q.date_to) filters.date_to = q.date_to;
    if (q.search) filters.search = q.search;

    const data = dashboard(filters);
    return reply.send({ ok: true, data });
  });

  // GET /api/movements
  app.get('/api/movements', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const filters: StockFilters = {};
    const q = req.query as any;
    if (q.brand_id) filters.brand_id = Number(q.brand_id);
    if (q.container_id) filters.container_id = Number(q.container_id);
    if (q.party_id) filters.party_id = Number(q.party_id);
    if (q.branch_id) filters.branch_id = Number(q.branch_id);
    if (q.storage_location_id) filters.storage_location_id = Number(q.storage_location_id);
    if (q.count_code) filters.count_code = q.count_code;
    if (q.movement_type) filters.movement_type = q.movement_type;
    if (q.channel) filters.channel = q.channel;
    if (q.date_from) filters.date_from = q.date_from;
    if (q.date_to) filters.date_to = q.date_to;
    if (q.search) filters.search = q.search;
    if (q.limit) filters.limit = Number(q.limit);

    const movements = listMovements(filters, filters.limit ?? 1000);
    return reply.send({ ok: true, data: movements });
  });

  // GET /api/reconcile
  app.get('/api/reconcile', { preHandler: [authenticate, anyAuth] }, async (req, reply) => {
    const result = runReconcile();
    return reply.send({ ok: true, data: result });
  });
}