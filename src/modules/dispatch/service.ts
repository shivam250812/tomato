import type { Redis } from 'ioredis';
import type { Deps } from '../../deps.ts';
import { withTx, type Tx } from '../../infra/db.ts';
import { keys } from '../../infra/redis.ts';
import { config } from '../../config.ts';
import { haversineM } from '../../lib/geo.ts';
import { errors } from '../../lib/errors.ts';
import type { Principal } from '../../lib/auth.ts';
import { enqueue, type JobResult } from '../jobs/queue.ts';
import { addEvent, cacheActiveRoute, loadOrder, orderView } from '../orders/model.ts';

/*
 * DISPATCH: correctness rules (see docs/PLAN.md v3/v4)
 *
 *   Lock order everywhere: orders row  →  dispatch_offers row  →  riders row.
 *
 *   - The order row lock (SELECT … FOR UPDATE) serializes everything about one order:
 *     duplicate dispatch jobs, accept vs expire, accept vs cancel.
 *   - A rider slot is RESERVED when an offer is created
 *       UPDATE riders SET reserved_count = reserved_count + 1
 *       WHERE id = $1 AND active_count + reserved_count < capacity
 *     That single conditional UPDATE is the arbiter between orders racing for the same rider.
 *   - The DB enforces: one PENDING and one ACCEPTED offer per order (partial unique indexes),
 *     active + reserved <= capacity (CHECK). A bug would raise an error, never double-assign.
 *   - Offer expiry is judged by the DATABASE clock inside the accept transaction, so an accept
 *     after the deadline fails even if the expiry job hasn't run yet.
 */

export const dispatchKey = (orderId: string) => `dispatch:${orderId}`;
export const expireKey = (offerId: string) => `expire:${offerId}`;

export function enqueueDispatch(tx: Tx, orderId: string, delayMs = 0): Promise<void> {
  return enqueue(tx, 'dispatch', { orderId }, { dedupeKey: dispatchKey(orderId), delayMs });
}

interface Candidate {
  riderId: string;
  distM: number;
}

/**
 * Nearest online riders from the Redis GEO index, filtered by last-seen freshness.
 * `truncated` means COUNT cut the list short: there may be more riders further out in the radius.
 */
export async function nearbyOnlineRiders(redis: Redis, lat: number, lng: number, radiusKm: number, count: number): Promise<{ candidates: Candidate[]; truncated: boolean }> {
  const raw = (await redis.call(
    'GEOSEARCH', keys.geo, 'FROMLONLAT', String(lng), String(lat),
    'BYRADIUS', String(radiusKm), 'km', 'ASC', 'COUNT', String(count), 'WITHDIST',
  )) as Array<[string, string]>;
  if (raw.length === 0) return { candidates: [], truncated: false };
  const ids = raw.map((r) => r[0]);
  const seen = (await redis.call('ZMSCORE', keys.seen, ...ids)) as Array<string | null>;
  const cutoff = Date.now() - config.riders.offlineAfterSeconds * 1000;
  const out: Candidate[] = [];
  raw.forEach(([id, dist], i) => {
    const s = seen[i];
    if (s !== null && Number(s) >= cutoff) out.push({ riderId: id, distM: Number(dist) * 1000 });
  });
  return { candidates: out, truncated: raw.length >= count };
}

interface OfferCreated {
  offerId: string;
  riderId: string;
  expiresAt: Date;
  distanceM: number;
  batched: boolean;
}

/**
 * Job handler: try to offer a READY order to the best available rider.
 * Returns {retryInMs} when nobody is available (the job reschedules itself).
 *
 * Looks at the nearest few riders first. If all of them are full, looks at 4x as many, until
 * someone is free or the radius is exhausted, so a crowd of busy riders never hides a free one.
 */
export async function dispatchOrder(deps: Deps, orderId: string): Promise<JobResult> {
  for (let count = config.dispatch.candidateCount; ; count *= 4) {
    const r = await tryDispatch(deps, orderId, count);
    if (r !== 'widen') return r;
  }
}

async function tryDispatch(deps: Deps, orderId: string, count: number): Promise<JobResult | 'widen'> {
  const { db, redis, bus } = deps;
  const snap = await db.query<{ status: string; rider_id: string | null; pickup_lat: number; pickup_lng: number; surge_multiplier: number }>(
    `SELECT status, rider_id, pickup_lat, pickup_lng, surge_multiplier FROM orders WHERE id = $1`,
    [orderId],
  );
  const o0 = snap.rows[0];
  if (!o0 || o0.status !== 'READY' || o0.rider_id) return;

  // Surge: when demand outstrips supply nearby, pull riders in from beyond the normal radius,
  // and batch harder (a bigger bonus, not limited to one ring) so fewer riders cover more orders.
  const surging = Number(o0.surge_multiplier) >= config.dispatch.surgeThreshold;
  const normalMax = Math.max(...config.dispatch.radiiKm);
  const radii = surging ? [normalMax * config.dispatch.surgeRadiusFactor] : config.dispatch.radiiKm;
  const batchBonusM = config.dispatch.batchBonusKm * 1000 * (surging ? config.dispatch.surgeBatchFactor : 1);
  const { candidates, truncated } = await nearbyOnlineRiders(redis, o0.pickup_lat, o0.pickup_lng, Math.max(...radii), count);

  const result = await withTx(db, async (tx) => {
    const { rows } = await tx.query(
      `SELECT id, status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, dispatch_attempts, dispatch_note
       FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    const o = rows[0];
    if (!o || o.status !== 'READY' || o.rider_id) return { done: true as const };
    const pending = await tx.query(`SELECT 1 FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    if (pending.rowCount) return { done: true as const }; // an offer is out; its expiry will re-dispatch

    let note: string | null = null;
    let ranked: Array<Candidate & { batched: boolean }> = [];
    if (candidates.length === 0) {
      note = 'NO_RIDER_IN_RADIUS';
    } else {
      const ids = candidates.map((c) => c.riderId);
      const excluded = await tx.query<{ rider_id: string }>(
        `SELECT DISTINCT rider_id FROM dispatch_offers
         WHERE order_id = $1 AND (status = 'REJECTED'
            OR (status IN ('EXPIRED','CANCELLED') AND responded_at > now() - make_interval(secs => $2)))`,
        [orderId, config.dispatch.expiredCooldownSeconds],
      );
      const excludedSet = new Set(excluded.rows.map((r) => r.rider_id));
      const free = await tx.query<{ id: string }>(
        `SELECT id FROM riders WHERE id = ANY($1::uuid[]) AND active_count + reserved_count < capacity`,
        [ids],
      );
      const freeSet = new Set(free.rows.map((r) => r.id).filter((id) => !excludedSet.has(id)));
      // Batching: riders already carrying an un-picked order from (nearly) the same pickup,
      // with a drop-off close to ours, are preferred: two orders on one route.
      const carried = await tx.query<{ rider_id: string; pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number }>(
        `SELECT rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng FROM orders
         WHERE rider_id = ANY($1::uuid[]) AND status = 'READY'`,
        [[...freeSet]],
      );
      const batchable = new Set<string>();
      for (const c of carried.rows) {
        const samePickup = haversineM({ lat: c.pickup_lat, lng: c.pickup_lng }, { lat: o.pickup_lat, lng: o.pickup_lng }) <= config.dispatch.batchSameRestaurantKm * 1000;
        const closeDrop = haversineM({ lat: c.dropoff_lat, lng: c.dropoff_lng }, { lat: o.dropoff_lat, lng: o.dropoff_lng }) <= config.dispatch.batchMaxDropoffGapKm * 1000;
        if (samePickup && closeDrop) batchable.add(c.rider_id);
      }
      const eligible = candidates.filter((c) => freeSet.has(c.riderId));
      for (const r of radii) {
        const ring = eligible.filter((c) => c.distM <= r * 1000);
        if (ring.length) {
          const bonus = batchBonusM;
          ranked = ring
            .map((c) => ({ ...c, batched: batchable.has(c.riderId) }))
            .sort((a, b) => (a.distM - (a.batched ? bonus : 0)) - (b.distM - (b.batched ? bonus : 0)));
          break;
        }
      }
      if (ranked.length === 0) note = eligible.length === 0 && freeSet.size === 0 ? 'ALL_NEARBY_RIDERS_BUSY' : 'NO_RIDER_IN_RADIUS';
    }

    for (const c of ranked) {
      // Atomic reservation: succeeds only if the rider still has a free slot right now.
      const reserved = await tx.query(
        `UPDATE riders SET reserved_count = reserved_count + 1
         WHERE id = $1 AND active_count + reserved_count < capacity RETURNING id`,
        [c.riderId],
      );
      if (!reserved.rowCount) continue; // another order grabbed this rider's last slot
      const ins = await tx.query<{ id: string; expires_at: Date }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, distance_m, batched, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5)) RETURNING id, expires_at`,
        [orderId, c.riderId, Math.round(c.distM), c.batched, config.dispatch.offerTtlSeconds],
      );
      const offer = ins.rows[0];
      await enqueue(tx, 'expire_offer', { offerId: offer.id, orderId }, { dedupeKey: expireKey(offer.id), at: offer.expires_at });
      await tx.query(`UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, dispatch_note = NULL WHERE id = $1`, [orderId]);
      await addEvent(tx, orderId, 'OFFERED', 'system', { rider_id: c.riderId, offer_id: offer.id, distance_m: Math.round(c.distM), batched: c.batched });
      return { done: false as const, offer: { offerId: offer.id, riderId: c.riderId, expiresAt: offer.expires_at, distanceM: Math.round(c.distM), batched: c.batched } satisfies OfferCreated };
    }

    if (truncated) return { done: false as const, widen: true as const };

    note ??= 'ALL_NEARBY_RIDERS_BUSY';
    const firstOrChanged = o.dispatch_note !== note || o.dispatch_attempts % 15 === 0;
    await tx.query(`UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, dispatch_note = $2 WHERE id = $1`, [orderId, note]);
    if (firstOrChanged) await addEvent(tx, orderId, 'NO_RIDER', 'system', { reason: note, candidates_online: candidates.length });
    return { done: false as const, retry: true, note };
  });

  if (result.done) return;
  if ('widen' in result) return 'widen';
  if ('offer' in result && result.offer) {
    const of = result.offer;
    await Promise.all([
      bus.publishRider(of.riderId, 'offer', { offer_id: of.offerId, order_id: orderId, expires_at: of.expiresAt, distance_m: of.distanceM, batched: of.batched }),
      bus.publishOrder(orderId, 'dispatch', { state: 'OFFERED' }),
    ]).catch(() => {});
    return;
  }
  await bus.publishOrder(orderId, 'dispatch', { state: 'SEARCHING', note: (result as any).note }).catch(() => {});
  return { retryInMs: config.dispatch.retryDelayMs };
}

/** Release the slot a pending offer was holding. Caller holds the order lock. */
async function releaseReservation(tx: Tx, riderId: string): Promise<void> {
  await tx.query(`UPDATE riders SET reserved_count = reserved_count - 1 WHERE id = $1`, [riderId]);
}

async function lockOfferForOrder(tx: Tx, offerId: string) {
  const { rows } = await tx.query<{ id: string; order_id: string; rider_id: string; status: string; expired: boolean; expires_at: Date }>(
    `SELECT id, order_id, rider_id, status, expires_at, (now() >= expires_at) AS expired
     FROM dispatch_offers WHERE id = $1 FOR UPDATE`,
    [offerId],
  );
  return rows[0];
}

/**
 * Rider accepts an offer. Idempotent: accepting an already-accepted offer returns the same result.
 * After the deadline → 409 OFFER_EXPIRED (and the order moves on immediately).
 */
export async function acceptOffer(deps: Deps, p: Principal, riderId: string, offerId: string) {
  if (p.role === 'rider' && p.id !== riderId) throw errors.forbidden('Riders can only accept their own offers');
  if (p.role !== 'rider' && p.role !== 'admin') throw errors.forbidden('Only riders can accept offers');
  if (!/^[0-9a-f-]{36}$/i.test(offerId)) throw errors.notFound('offer');
  const { db, redis, bus } = deps;
  const head = await db.query<{ order_id: string; rider_id: string }>(`SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1`, [offerId]);
  const h = head.rows[0];
  if (!h || h.rider_id !== riderId) throw errors.notFound('offer');

  const outcome = await withTx(db, async (tx) => {
    const ord = await tx.query(`SELECT id, status, rider_id FROM orders WHERE id = $1 FOR UPDATE`, [h.order_id]);
    const o = ord.rows[0];
    const offer = await lockOfferForOrder(tx, offerId);
    if (offer.status === 'ACCEPTED') return { kind: 'ok' as const, idempotent: true };
    if (offer.status !== 'PENDING') return { kind: 'error' as const, err: errors.conflict(`OFFER_${offer.status}`, `Offer is ${offer.status.toLowerCase()}`, { offer_status: offer.status }) };
    if (offer.expired) {
      await tx.query(`UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1`, [offerId]);
      await releaseReservation(tx, riderId);
      await addEvent(tx, h.order_id, 'OFFER_EXPIRED', 'system', { rider_id: riderId, offer_id: offerId, late_accept: true });
      await enqueueDispatch(tx, h.order_id);
      return { kind: 'error' as const, err: errors.conflict('OFFER_EXPIRED', 'The offer expired before it was accepted; the order has been offered to another rider', { expired_at: offer.expires_at }) };
    }
    if (!o || o.status !== 'READY' || o.rider_id) {
      await tx.query(`UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = now() WHERE id = $1`, [offerId]);
      await releaseReservation(tx, riderId);
      return { kind: 'error' as const, err: errors.conflict('ORDER_NOT_AVAILABLE', 'This order is no longer available', { order_status: o?.status }) };
    }
    // Convert the reservation into an active assignment.
    await tx.query(`UPDATE riders SET reserved_count = reserved_count - 1, active_count = active_count + 1 WHERE id = $1`, [riderId]);
    const upd = await tx.query(
      `UPDATE orders SET rider_id = $2, assigned_at = now(), dispatch_note = NULL
       WHERE id = $1 AND rider_id IS NULL AND status = 'READY'`,
      [h.order_id, riderId],
    );
    if (upd.rowCount !== 1) throw new Error('invariant: order changed under lock');
    await tx.query(`UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1`, [offerId]);
    await tx.query(`DELETE FROM jobs WHERE dedupe_key = $1`, [expireKey(offerId)]);
    await addEvent(tx, h.order_id, 'ASSIGNED', `rider:${riderId}`, { rider_id: riderId, offer_id: offerId });
    return { kind: 'ok' as const, idempotent: false };
  });

  if (outcome.kind === 'error') throw outcome.err;
  const order = (await loadOrder(db, h.order_id))!;
  if (!outcome.idempotent) {
    await cacheActiveRoute(redis, order);
    const view = await orderView(redis, order);
    await Promise.all([
      bus.publishOrder(order.id, 'status', { status: order.status, dispatch: view.dispatch, rider: view.rider, eta: view.eta }),
      bus.publishOrder(order.id, 'eta', view.eta),
    ]).catch(() => {});
    return { accepted: true, idempotent: false, offer_id: offerId, order: view };
  }
  return { accepted: true, idempotent: true, offer_id: offerId, order: await orderView(redis, order) };
}

export async function rejectOffer(deps: Deps, p: Principal, riderId: string, offerId: string) {
  if (!(p.role === 'admin' || (p.role === 'rider' && p.id === riderId))) throw errors.forbidden();
  if (!/^[0-9a-f-]{36}$/i.test(offerId)) throw errors.notFound('offer');
  const head = await deps.db.query<{ order_id: string; rider_id: string }>(`SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1`, [offerId]);
  const h = head.rows[0];
  if (!h || h.rider_id !== riderId) throw errors.notFound('offer');
  await withTx(deps.db, async (tx) => {
    await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [h.order_id]);
    const offer = await lockOfferForOrder(tx, offerId);
    if (offer.status !== 'PENDING') throw errors.conflict(`OFFER_${offer.status}`, `Offer is ${offer.status.toLowerCase()}`);
    await tx.query(`UPDATE dispatch_offers SET status = 'REJECTED', responded_at = now() WHERE id = $1`, [offerId]);
    await releaseReservation(tx, riderId);
    await tx.query(`DELETE FROM jobs WHERE dedupe_key = $1`, [expireKey(offerId)]);
    await addEvent(tx, h.order_id, 'OFFER_REJECTED', `rider:${riderId}`, { rider_id: riderId, offer_id: offerId });
    await enqueueDispatch(tx, h.order_id);
  });
  return { rejected: true, offer_id: offerId };
}

/**
 * Expire a pending offer (job at expires_at, sweeper, or rider going offline with force=true).
 * Releases the rider's slot and re-dispatches the order in the same transaction.
 */
export async function expireOffer(deps: Deps, offerId: string, opts: { force?: boolean; reason?: string } = {}): Promise<JobResult> {
  const head = await deps.db.query<{ order_id: string }>(`SELECT order_id FROM dispatch_offers WHERE id = $1`, [offerId]);
  const orderId = head.rows[0]?.order_id;
  if (!orderId) return;
  const r = await withTx(deps.db, async (tx) => {
    await tx.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
    const offer = await lockOfferForOrder(tx, offerId);
    if (offer.status !== 'PENDING') return { changed: false };
    if (!offer.expired && !opts.force) {
      const ms = new Date(offer.expires_at).getTime() - Date.now();
      return { changed: false, retryInMs: Math.max(50, ms) };
    }
    await tx.query(`UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1`, [offerId]);
    await releaseReservation(tx, offer.rider_id);
    await addEvent(tx, orderId, 'OFFER_EXPIRED', 'system', { rider_id: offer.rider_id, offer_id: offerId, reason: opts.reason ?? 'TIMEOUT' });
    await enqueueDispatch(tx, orderId);
    return { changed: true, riderId: offer.rider_id };
  });
  if (r.changed) {
    await deps.bus.publishRider(r.riderId!, 'offer_expired', { offer_id: offerId, order_id: orderId }).catch(() => {});
  }
  if (r.retryInMs) return { retryInMs: r.retryInMs };
}

/** Pending offers for a rider (GET /api/riders/:id/offers). */
export async function listOffers(deps: Deps, riderId: string) {
  const { rows } = await deps.db.query(
    `SELECT d.id AS offer_id, d.order_id, d.status, d.created_at, d.expires_at, d.distance_m, d.batched,
            o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.total_cents, o.restaurant_id
     FROM dispatch_offers d JOIN orders o ON o.id = d.order_id
     WHERE d.rider_id = $1 AND d.status = 'PENDING' AND d.expires_at > now()
     ORDER BY d.created_at`,
    [riderId],
  );
  return rows.map((r) => ({
    offer_id: r.offer_id,
    order_id: r.order_id,
    status: r.status,
    created_at: r.created_at,
    expires_at: r.expires_at,
    expires_in_seconds: Math.max(0, Math.round((new Date(r.expires_at).getTime() - Date.now()) / 1000)),
    distance_to_pickup_m: r.distance_m,
    batched: r.batched,
    restaurant_id: r.restaurant_id,
    pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
    dropoff: { lat: r.dropoff_lat, lng: r.dropoff_lng },
    order_total: r.total_cents / 100,
  }));
}

