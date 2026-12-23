import type { Redis } from 'ioredis';
import type { Queryable } from '../../infra/db.ts';
import { keys, getRiderLoc, getLastSeen } from '../../infra/redis.ts';
import { computeEta } from '../tracking/eta.ts';
import { config } from '../../config.ts';
import type { Principal } from '../../lib/auth.ts';
import { errors } from '../../lib/errors.ts';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: string;
  payment_status: string;
  items: Array<{ menu_item_id: string | null; name: string; unit_price_cents: number; quantity: number }>;
  subtotal_cents: number;
  delivery_fee_cents: number;
  total_cents: number;
  surge_multiplier: number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  delivery_address: string | null;
  notes: string | null;
  idempotency_key: string;
  request_hash: string;
  dispatch_attempts: number;
  dispatch_note: string | null;
  promised_at: Date;
  created_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  prep_minutes?: number;
  has_pending_offer?: boolean;
}

export const ORDER_SELECT = `
  SELECT o.*, r.prep_minutes,
         EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.status = 'PENDING') AS has_pending_offer
  FROM orders o JOIN restaurants r ON r.id = o.restaurant_id`;

export async function loadOrder(q: Queryable, id: string): Promise<OrderRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { rows } = await q.query<OrderRow>(`${ORDER_SELECT} WHERE o.id = $1`, [id]);
  return rows[0] ?? null;
}

/** Who may read an order. Non-owners get 404 so order ids can't be probed. */
export function assertCanView(p: Principal, o: OrderRow): void {
  const ok =
    p.role === 'admin' ||
    (p.role === 'customer' && o.customer_id === p.id) ||
    (p.role === 'restaurant' && o.restaurant_id === p.id) ||
    (p.role === 'rider' && o.rider_id === p.id);
  if (!ok) throw errors.notFound('order');
}

export const money = (cents: number) => Math.round(cents) / 100;

export function dispatchState(o: OrderRow): string {
  if (o.status === 'PLACED' || o.status === 'ACCEPTED') return 'NOT_STARTED';
  if (o.status === 'CANCELLED') return 'CANCELLED';
  if (o.rider_id) return 'ASSIGNED';
  if (o.has_pending_offer) return 'OFFERED';
  return 'SEARCHING';
}

/** Public JSON shape of an order (includes live rider position + ETA from Redis). */
export async function orderView(redis: Redis, o: OrderRow) {
  let rider: null | { id: string; location: null | { lat: number; lng: number; updated_at: string }; online: boolean } = null;
  let riderLoc = null;
  if (o.rider_id) {
    const [loc, seen] = await Promise.all([getRiderLoc(redis, o.rider_id), getLastSeen(redis, o.rider_id)]);
    riderLoc = loc;
    rider = {
      id: o.rider_id,
      location: loc ? { lat: loc.lat, lng: loc.lng, updated_at: new Date(loc.ts).toISOString() } : null,
      online: seen !== null && Date.now() - seen < config.riders.offlineAfterSeconds * 1000,
    };
  }
  const eta = computeEta({
    status: o.status,
    paymentStatus: o.payment_status,
    riderAssigned: !!o.rider_id,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    rider: riderLoc,
    riderSpeedMps: riderLoc?.speedMps,
    prepMinutes: o.prep_minutes,
    acceptedAt: o.accepted_at,
  });
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  return {
    id: o.id,
    status: o.status,
    total: money(o.total_cents),
    total_cents: o.total_cents,
    subtotal: money(o.subtotal_cents),
    delivery_fee: money(o.delivery_fee_cents),
    surge_multiplier: Number(o.surge_multiplier),
    currency: 'USD',
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items.map((i) => ({ ...i, unit_price: money(i.unit_price_cents) })),
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    delivery_address: o.delivery_address,
    notes: o.notes,
    dispatch: { state: dispatchState(o), attempts: o.dispatch_attempts, note: o.dispatch_note },
    rider,
    eta,
    promised_at: iso(o.promised_at),
    created_at: iso(o.created_at),
    timestamps: {
      paid_at: iso(o.paid_at),
      accepted_at: iso(o.accepted_at),
      ready_at: iso(o.ready_at),
      assigned_at: iso(o.assigned_at),
      picked_up_at: iso(o.picked_up_at),
      delivered_at: iso(o.delivered_at),
      cancelled_at: iso(o.cancelled_at),
    },
    cancel_reason: o.cancel_reason,
  };
}

export type OrderView = Awaited<ReturnType<typeof orderView>>;

/** Redis cache used by the ping hot path to compute ETA without touching Postgres. */
export async function cacheActiveRoute(redis: Redis, o: Pick<OrderRow, 'id' | 'rider_id' | 'status' | 'pickup_lat' | 'pickup_lng' | 'dropoff_lat' | 'dropoff_lng'>): Promise<void> {
  if (!o.rider_id) return;
  await redis
    .multi()
    .sadd(keys.riderOrders(o.rider_id), o.id)
    .hset(keys.orderRoute(o.id), {
      plat: o.pickup_lat,
      plng: o.pickup_lng,
      dlat: o.dropoff_lat,
      dlng: o.dropoff_lng,
      status: o.status,
    })
    .expire(keys.orderRoute(o.id), 6 * 3600)
    .exec();
}

export async function uncacheRoute(redis: Redis, orderId: string, riderId: string | null): Promise<void> {
  const m = redis.multi().del(keys.orderRoute(orderId));
  if (riderId) m.srem(keys.riderOrders(riderId), orderId);
  await m.exec();
}

export async function addEvent(q: Queryable, orderId: string, type: string, actor: string | null, data: object = {}): Promise<void> {
  await q.query(`INSERT INTO order_events (order_id, type, actor, data) VALUES ($1, $2, $3, $4)`, [
    orderId,
    type,
    actor,
    JSON.stringify(data),
  ]);
}
