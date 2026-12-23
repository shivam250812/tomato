import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Deps } from '../../deps.ts';
import { authenticate, requireRole } from '../../lib/auth.ts';
import { keys } from '../../infra/redis.ts';
import { config } from '../../config.ts';
import { supportTools } from '../support/tools.ts';

/** Database-level invariant checks. Every count must be 0. */
export async function checkInvariants(deps: Deps) {
  const q = async (sql: string) => (await deps.db.query<{ n: number }>(sql)).rows[0].n;
  const result = {
    orders_with_multiple_accepted_offers: await q(
      `SELECT count(*)::int AS n FROM (SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x`,
    ),
    orders_with_multiple_pending_offers: await q(
      `SELECT count(*)::int AS n FROM (SELECT order_id FROM dispatch_offers WHERE status = 'PENDING' GROUP BY order_id HAVING count(*) > 1) x`,
    ),
    orders_rider_mismatch: await q(
      `SELECT count(*)::int AS n FROM orders o JOIN dispatch_offers d ON d.order_id = o.id AND d.status = 'ACCEPTED'
       WHERE o.status <> 'CANCELLED' AND o.rider_id IS DISTINCT FROM d.rider_id`,
    ),
    riders_over_capacity: await q(
      `SELECT count(*)::int AS n FROM riders r
       WHERE (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP')) > r.capacity
          OR r.active_count + r.reserved_count > r.capacity`,
    ),
    rider_counter_drift: await q(
      `SELECT count(*)::int AS n FROM riders r
       WHERE r.active_count <> (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP'))
          OR r.reserved_count <> (SELECT count(*) FROM dispatch_offers d WHERE d.rider_id = r.id AND d.status = 'PENDING')`,
    ),
  };
  return { ok: Object.values(result).every((n) => n === 0), ...result };
}

export const adminRoutes = (deps: Deps): FastifyPluginAsyncZod => async (app) => {
  app.get('/api/admin/invariants', { schema: { tags: ['admin'], summary: 'Prove no double assignment / over-capacity (all counts must be 0)' } }, async (req) => {
    requireRole(authenticate(req), 'admin');
    return checkInvariants(deps);
  });

  app.get('/api/admin/stats', { schema: { tags: ['admin'], summary: 'Live counts' } }, async (req) => {
    requireRole(authenticate(req), 'admin');
    const [orders, offers, jobs] = await Promise.all([
      deps.db.query(`SELECT status, count(*)::int AS n FROM orders GROUP BY status`),
      deps.db.query(`SELECT status, count(*)::int AS n FROM dispatch_offers GROUP BY status`),
      deps.db.query(`SELECT kind, count(*)::int AS n FROM jobs GROUP BY kind`),
    ]);
    const cutoff = Date.now() - config.riders.offlineAfterSeconds * 1000;
    const online = await deps.redis.zcount(keys.seen, cutoff, '+inf');
    const assignLatency = await deps.db.query(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM assigned_at - ready_at)) AS p50,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM assigned_at - ready_at)) AS p95
       FROM orders WHERE assigned_at IS NOT NULL`,
    );
    const firstOffer = await deps.db.query(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY s) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY s) AS p95 FROM (
         SELECT extract(epoch FROM min(d.created_at) - o.ready_at) AS s FROM orders o JOIN dispatch_offers d ON d.order_id = o.id GROUP BY o.id, o.ready_at) x`,
    );
    const toMap = (rows: any[], k: string) => Object.fromEntries(rows.map((r) => [r[k], r.n]));
    return {
      orders_by_status: toMap(orders.rows, 'status'),
      offers_by_status: toMap(offers.rows, 'status'),
      queued_jobs: toMap(jobs.rows, 'kind'),
      riders_online: online,
      ready_to_first_offer_seconds: firstOffer.rows[0],
      ready_to_assigned_seconds: assignLatency.rows[0],
      realtime_subscribers_this_instance: deps.bus.subscriberCount(),
    };
  });

  app.get('/api/admin/riders', {
    schema: { tags: ['admin'], summary: 'Riders with load and online state', querystring: z.object({ limit: z.coerce.number().int().min(1).max(1000).optional() }) },
  }, async (req) => {
    requireRole(authenticate(req), 'admin');
    const { rows } = await deps.db.query(`SELECT r.id, u.name, r.capacity, r.active_count, r.reserved_count FROM riders r JOIN users u ON u.id = r.id ORDER BY u.name LIMIT $1`, [req.query.limit ?? 200]);
    const seen = rows.length ? ((await deps.redis.call('ZMSCORE', keys.seen, ...rows.map((r) => r.id))) as Array<string | null>) : [];
    const cutoff = Date.now() - config.riders.offlineAfterSeconds * 1000;
    return { riders: rows.map((r, i) => ({ ...r, online: seen[i] !== null && Number(seen[i]) >= cutoff, last_seen_at: seen[i] ? new Date(Number(seen[i])).toISOString() : null })) };
  });

  app.get('/api/admin/delays', {
    schema: { tags: ['admin'], summary: 'Ops view: open orders that are late or at risk, with classified delay reasons' },
  }, async (req) => {
    const p = authenticate(req);
    requireRole(p, 'admin');
    const tools = supportTools(deps, p);
    const { rows } = await deps.db.query<{ id: string }>(
      `SELECT id FROM orders WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP') ORDER BY created_at LIMIT 300`,
    );
    const out = [];
    const byReason: Record<string, number> = {};
    for (const r of rows) {
      const d = await tools.classify_delay(r.id);
      if (!d.is_late && !d.at_risk) continue;
      if (d.primary_reason) byReason[d.primary_reason] = (byReason[d.primary_reason] ?? 0) + 1;
      out.push({ order_id: r.id, ...d });
    }
    return { open_orders: rows.length, flagged: out.length, by_primary_reason: byReason, orders: out };
  });
};
