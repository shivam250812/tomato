import { createHash } from 'node:crypto';
import type { Deps } from '../../deps.ts';
import { withTx, type Tx } from '../../infra/db.ts';
import { keys } from '../../infra/redis.ts';
import { config } from '../../config.ts';
import { errors } from '../../lib/errors.ts';
import type { Principal, Role } from '../../lib/auth.ts';
import { addEvent, assertCanView, cacheActiveRoute, loadOrder, orderView, uncacheRoute, type OrderRow } from './model.ts';
import { enqueueDispatch, expireKey } from '../dispatch/service.ts';
import { promisedSeconds } from '../tracking/eta.ts';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

/**
 * The state machine. transitions[from][to] = roles allowed to make that move.
 * Anything not listed is illegal (409 INVALID_TRANSITION), including same-state "transitions".
 *
 * Cancellation rules:
 *   customer   – while PLACED or ACCEPTED (before food is ready)
 *   restaurant – until the rider picks the food up
 *   admin      – any time before DELIVERED
 */
export const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'], CANCELLED: ['admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

const MAX_SUBTOTAL_CENTS = 10_000_000;

export interface CreateOrderInput {
  restaurant_id: string;
  items?: Array<{ menu_item_id?: string; name?: string; price?: number; quantity: number }>;
  delivery_location?: { lat: number; lng: number };
  delivery_address?: string;
  notes?: string;
}

function canonicalHash(v: unknown): string {
  const canon = (x: any): any =>
    Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x;
  return createHash('sha256').update(JSON.stringify(canon(v))).digest('hex');
}

/** Surge multiplier: open unassigned orders vs online riders near the restaurant. */
export async function computeSurge(deps: Deps, lat: number, lng: number): Promise<{ multiplier: number; demand: number; supply: number }> {
  const supply = ((await deps.redis.call('GEOSEARCH', keys.geo, 'FROMLONLAT', String(lng), String(lat), 'BYRADIUS', '3', 'km', 'ASC', 'COUNT', '500')) as string[]).length;
  const dLat = 3 / 111.32;
  const dLng = 3 / (111.32 * Math.cos((lat * Math.PI) / 180));
  const { rows } = await deps.db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM orders
     WHERE status IN ('PLACED','ACCEPTED','READY') AND rider_id IS NULL
       AND pickup_lat BETWEEN $1 AND $2 AND pickup_lng BETWEEN $3 AND $4`,
    [lat - dLat, lat + dLat, lng - dLng, lng + dLng],
  );
  const demand = rows[0].n;
  const ratio = demand / Math.max(1, supply);
  const multiplier = ratio <= 1 ? 1 : Math.min(2, Math.round((1 + (ratio - 1) * 0.5) * 4) / 4);
  return { multiplier, demand, supply };
}

export async function createOrder(deps: Deps, p: Principal, idemKey: string, input: CreateOrderInput) {
  if (p.role !== 'customer') throw errors.forbidden('Only customers can place orders');
  const requestHash = canonicalHash(input);

  // Fast path for retries: same key → same order, no side effects.
  const existing = await deps.db.query<{ id: string; request_hash: string }>(
    `SELECT id, request_hash FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
    [p.id, idemKey],
  );
  if (existing.rows[0]) return replay(deps, existing.rows[0], requestHash);

  const rest = await deps.db.query<{ id: string; lat: number; lng: number; prep_minutes: number }>(
    `SELECT id, lat, lng, prep_minutes FROM restaurants WHERE id = $1`,
    [input.restaurant_id],
  );
  const r = rest.rows[0];
  if (!r) throw errors.unprocessable('RESTAURANT_NOT_FOUND', 'restaurant_id does not exist');

  // Price lines from the menu (authoritative); free-form lines need an explicit price.
  const menu = await deps.db.query<{ id: string; name: string; price_cents: number }>(
    `SELECT id, name, price_cents FROM menu_items WHERE restaurant_id = $1 ORDER BY price_cents, name`,
    [r.id],
  );
  const byId = new Map(menu.rows.map((m) => [m.id, m]));
  const byName = new Map(menu.rows.map((m) => [m.name.toLowerCase(), m]));
  let requested = input.items ?? [];
  if (requested.length === 0) {
    if (!menu.rows[0]) throw errors.badRequest('VALIDATION_ERROR', 'items is required');
    requested = [{ menu_item_id: menu.rows[0].id, quantity: 1 }];
  }
  const lines = requested.map((it, idx) => {
    if (it.menu_item_id) {
      const m = byId.get(it.menu_item_id);
      if (!m) throw errors.unprocessable('MENU_ITEM_NOT_FOUND', `items[${idx}].menu_item_id is not on this restaurant's menu`);
      return { menu_item_id: m.id, name: m.name, unit_price_cents: m.price_cents, quantity: it.quantity };
    }
    const named = it.name && byName.get(it.name.trim().toLowerCase());
    if (named) return { menu_item_id: named.id, name: named.name, unit_price_cents: named.price_cents, quantity: it.quantity };
    // Customers must not set their own prices. Test clients don't know the menu, so eval mode allows it.
    if (it.name && !config.evalHooksEnabled) throw errors.unprocessable('MENU_ITEM_NOT_FOUND', `items[${idx}].name is not on this restaurant's menu`);
    if (it.price === undefined || !it.name) {
      throw errors.badRequest('VALIDATION_ERROR', `items[${idx}] needs menu_item_id, or name and price`);
    }
    return { menu_item_id: null, name: it.name, unit_price_cents: Math.round(it.price * 100), quantity: it.quantity };
  });
  const subtotal = lines.reduce((s, l) => s + l.unit_price_cents * l.quantity, 0);

  if (subtotal > MAX_SUBTOTAL_CENTS) throw errors.unprocessable('ORDER_TOO_LARGE', `Order subtotal cannot exceed ${MAX_SUBTOTAL_CENTS / 100}`);

  let drop = input.delivery_location;
  if (!drop) {
    const c = await deps.db.query<{ lat: number | null; lng: number | null }>(`SELECT lat, lng FROM customers WHERE id = $1`, [p.id]);
    if (c.rows[0]?.lat == null) throw errors.badRequest('VALIDATION_ERROR', 'delivery_location {lat,lng} is required');
    drop = { lat: c.rows[0].lat!, lng: c.rows[0].lng! };
  }

  const surge = await computeSurge(deps, r.lat, r.lng);
  const fee = Math.round(config.pricing.deliveryFeeCents * surge.multiplier);
  const promisedIn = promisedSeconds({ lat: r.lat, lng: r.lng }, drop, r.prep_minutes);

  const created = await withTx(deps.db, async (tx) => {
    const ins = await tx.query<{ id: string }>(
      `INSERT INTO orders (customer_id, restaurant_id, items, subtotal_cents, delivery_fee_cents, total_cents,
         surge_multiplier, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, delivery_address, notes,
         idempotency_key, request_hash, promised_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now() + make_interval(secs => $16))
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [p.id, r.id, JSON.stringify(lines), subtotal, fee, subtotal + fee, surge.multiplier, r.lat, r.lng, drop.lat, drop.lng,
        input.delivery_address ?? null, input.notes ?? null, idemKey, requestHash, Math.round(promisedIn)],
    );
    if (!ins.rows[0]) return null; // lost a race with a concurrent request using the same key
    await addEvent(tx, ins.rows[0].id, 'PLACED', `customer:${p.id}`, { total_cents: subtotal + fee, surge: surge.multiplier });
    return ins.rows[0].id;
  });

  if (!created) {
    const again = await deps.db.query<{ id: string; request_hash: string }>(
      `SELECT id, request_hash FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
      [p.id, idemKey],
    );
    return replay(deps, again.rows[0], requestHash);
  }
  const order = (await loadOrder(deps.db, created))!;
  return { created: true, order: await orderView(deps.redis, order) };
}

async function replay(deps: Deps, row: { id: string; request_hash: string }, requestHash: string) {
  if (row.request_hash !== requestHash) {
    throw errors.unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body', { order_id: row.id });
  }
  const order = (await loadOrder(deps.db, row.id))!;
  return { created: false, order: await orderView(deps.redis, order) };
}

/** Apply a status transition. All checks run under the order row lock. */
export async function transitionOrder(deps: Deps, p: Principal, orderId: string, to: Status, reason?: string) {
  const { db, redis, bus } = deps;
  const effects = await withTx(db, async (tx) => {
    const { rows } = await tx.query<OrderRow>(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
    const o = rows[0];
    if (!o) throw errors.notFound('order');
    // Ownership first: a stranger learns nothing about the order.
    const owns =
      p.role === 'admin' ||
      (p.role === 'customer' && o.customer_id === p.id) ||
      (p.role === 'restaurant' && o.restaurant_id === p.id) ||
      (p.role === 'rider' && o.rider_id === p.id);
    if (!owns) {
      if (p.role === 'rider' && (to === 'PICKED_UP' || to === 'DELIVERED')) {
        throw errors.forbidden('Only the rider assigned to this order can update it');
      }
      throw errors.notFound('order');
    }
    const from = o.status as Status;
    if (from === 'ACCEPTED' && to === 'ACCEPTED' && (p.role === 'restaurant' || p.role === 'admin') && config.payments.autoAcceptOnPayment) {
      // Payment already accepted it; the restaurant confirming is a harmless no-op, not an error.
      return { releasedRider: null, riderId: o.rider_id, noop: true };
    }
    const allowed = TRANSITIONS[from][to];
    if (!allowed) {
      throw errors.conflict('INVALID_TRANSITION', `Cannot move order from ${from} to ${to}`, {
        from,
        to,
        allowed: Object.keys(TRANSITIONS[from]),
      });
    }
    if (!allowed.includes(p.role)) {
      throw errors.forbidden(`Role '${p.role}' cannot move an order from ${from} to ${to}`);
    }
    if (to === 'ACCEPTED' && o.payment_status !== 'PAID') {
      throw errors.conflict('PAYMENT_REQUIRED', 'The order can only be accepted after payment succeeds', { payment_status: o.payment_status });
    }
    if (to === 'PICKED_UP' && !o.rider_id) {
      throw errors.conflict('RIDER_NOT_ASSIGNED', 'No rider has accepted this order yet');
    }

    const stamp: Partial<Record<Status, string>> = {
      ACCEPTED: 'accepted_at',
      READY: 'ready_at',
      PICKED_UP: 'picked_up_at',
      DELIVERED: 'delivered_at',
      CANCELLED: 'cancelled_at',
    };
    let releasedRider: string | null = null;

    if (to === 'CANCELLED') {
      // Withdraw any open offer and free the rider's slot.
      const pend = await tx.query<{ id: string; rider_id: string }>(
        `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = now()
         WHERE order_id = $1 AND status = 'PENDING' RETURNING id, rider_id`,
        [orderId],
      );
      for (const off of pend.rows) {
        await tx.query(`UPDATE riders SET reserved_count = reserved_count - 1 WHERE id = $1`, [off.rider_id]);
        await tx.query(`DELETE FROM jobs WHERE dedupe_key = $1`, [expireKey(off.id)]);
      }
      if (o.rider_id) {
        await tx.query(`UPDATE riders SET active_count = active_count - 1 WHERE id = $1`, [o.rider_id]);
        releasedRider = o.rider_id;
      }
      await tx.query(`DELETE FROM jobs WHERE dedupe_key = $1`, [`dispatch:${orderId}`]);
      await tx.query(
        `UPDATE orders SET status = 'CANCELLED', cancelled_at = now(), cancel_reason = $2,
           payment_status = CASE WHEN payment_status = 'PAID' THEN 'REFUND_PENDING' ELSE payment_status END
         WHERE id = $1`,
        [orderId, reason ?? `cancelled by ${p.role}`],
      );
    } else {
      await tx.query(`UPDATE orders SET status = $2, ${stamp[to]} = now() WHERE id = $1`, [orderId, to]);
      if (to === 'READY') await enqueueDispatch(tx, orderId); // dispatch happens in the worker, never here
      if (to === 'DELIVERED') {
        await tx.query(`UPDATE riders SET active_count = active_count - 1 WHERE id = $1`, [o.rider_id]);
        releasedRider = o.rider_id;
      }
    }
    await addEvent(tx, orderId, to, `${p.role}:${p.id}`, reason ? { reason } : {});
    return { releasedRider, riderId: o.rider_id, noop: false };
  });

  const order = (await loadOrder(db, orderId))!;
  if (effects.noop) return orderView(redis, order);
  if (to === 'DELIVERED' || to === 'CANCELLED') await uncacheRoute(redis, orderId, effects.riderId);
  else if (to === 'PICKED_UP') await cacheActiveRoute(redis, order);
  const view = await orderView(redis, order);
  await Promise.all([
    bus.publishOrder(orderId, 'status', { status: view.status, dispatch: view.dispatch, rider: view.rider, eta: view.eta, at: new Date().toISOString() }),
    bus.publishOrder(orderId, 'eta', view.eta),
  ]).catch(() => {});
  return view;
}

export async function getOrder(deps: Deps, p: Principal, orderId: string) {
  const o = await loadOrder(deps.db, orderId);
  if (!o) throw errors.notFound('order');
  assertCanView(p, o);
  return orderView(deps.redis, o);
}

export async function listOrders(deps: Deps, p: Principal, limit = 20) {
  const col = p.role === 'customer' ? 'customer_id' : p.role === 'restaurant' ? 'restaurant_id' : p.role === 'rider' ? 'rider_id' : null;
  const where = col ? `WHERE o.${col} = $2` : '';
  const params: unknown[] = [Math.min(Math.max(limit, 1), 100)];
  if (col) params.push(p.id);
  const { rows } = await deps.db.query<OrderRow>(
    `SELECT o.*, r.prep_minutes,
       EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.status = 'PENDING') AS has_pending_offer
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id ${where}
     ORDER BY o.created_at DESC LIMIT $1`,
    params,
  );
  return Promise.all(rows.map((o) => orderView(deps.redis, o)));
}

export async function orderTimeline(deps: Deps, orderId: string) {
  const { rows } = await deps.db.query(
    `SELECT type, actor, data, created_at FROM order_events WHERE order_id = $1 ORDER BY id`,
    [orderId],
  );
  return rows;
}

export type { Tx };
