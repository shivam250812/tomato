import type { Deps } from '../../deps.ts';
import type { Principal } from '../../lib/auth.ts';
import { getLastSeen } from '../../infra/redis.ts';
import { errors } from '../../lib/errors.ts';
import { assertCanView, loadOrder, orderView, type OrderRow } from '../orders/model.ts';
import { classifyDelay } from './delay.ts';

/**
 * Data-access tools for the support assistant. Authorization comes from the caller's JWT
 * (bound here), never from the model's arguments: a model asking for someone else's
 * order gets "not found".
 */
export function supportTools(deps: Deps, p: Principal) {
  const loadOwned = async (orderId: string): Promise<OrderRow> => {
    const o = await loadOrder(deps.db, orderId);
    if (!o) throw errors.notFound('order');
    assertCanView(p, o);
    return o;
  };

  const delayFor = async (o: OrderRow) => {
    const offers = await deps.db.query<{ expired: number; rejected: number; total: number; first_distance_m: number | null }>(
      `SELECT count(*) FILTER (WHERE status = 'EXPIRED')::int AS expired,
              count(*) FILTER (WHERE status = 'REJECTED')::int AS rejected,
              count(*)::int AS total,
              (SELECT distance_m FROM dispatch_offers WHERE order_id = $1 AND status = 'ACCEPTED' LIMIT 1) AS first_distance_m
       FROM dispatch_offers WHERE order_id = $1`,
      [o.id],
    );
    const nr = await deps.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND type = 'NO_RIDER'`, [o.id]);
    const view = await orderView(deps.redis, o);
    return classifyDelay({
      order: o,
      offers: offers.rows[0],
      noRiderEvents: nr.rows[0].n,
      riderLastSeenMs: o.rider_id ? await getLastSeen(deps.redis, o.rider_id) : null,
      etaAt: view.eta.eta_at,
    });
  };

  return {
    async list_my_orders() {
      const { rows } = await deps.db.query<{ id: string; status: string; created_at: Date; total_cents: number }>(
        p.role === 'admin'
          ? `SELECT id, status, created_at, total_cents FROM orders ORDER BY created_at DESC LIMIT 10`
          : `SELECT id, status, created_at, total_cents FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 10`,
        p.role === 'admin' ? [] : [p.id],
      );
      return rows.map((r) => ({ order_id: r.id, status: r.status, placed_at: r.created_at, total: r.total_cents / 100 }));
    },
    async get_order(orderId: string) {
      const o = await loadOwned(orderId);
      const v = await orderView(deps.redis, o);
      return {
        order_id: v.id,
        status: v.status,
        payment_status: v.payment_status,
        total: v.total,
        items: v.items.map((i) => `${i.quantity}x ${i.name}`),
        dispatch_state: v.dispatch.state,
        rider_assigned: !!v.rider_id,
        promised_at: v.promised_at,
        timestamps: { placed_at: v.created_at, ...v.timestamps },
        cancel_reason: v.cancel_reason,
      };
    },
    async get_rider_eta(orderId: string) {
      const o = await loadOwned(orderId);
      const v = await orderView(deps.redis, o);
      return { order_id: v.id, status: v.status, rider: v.rider, eta: v.eta };
    },
    async get_order_timeline(orderId: string) {
      await loadOwned(orderId);
      const { rows } = await deps.db.query(`SELECT type, created_at, data FROM order_events WHERE order_id = $1 ORDER BY id`, [orderId]);
      return rows.map((r) => ({ event: r.type, at: r.created_at, ...(r.type === 'NO_RIDER' || r.type === 'OFFER_EXPIRED' ? { detail: r.data } : {}) }));
    },
    async classify_delay(orderId: string) {
      return delayFor(await loadOwned(orderId));
    },
  };
}

export type SupportTools = ReturnType<typeof supportTools>;
