import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  actors, moveRider, offersFor, readyOrder, setStatus, setup, waitFor, waitForOffer,
  type Actor, type Actors, type Ctx,
} from './helpers.ts';

let ctx: Ctx;
beforeAll(async () => {
  ctx = await setup('all');
});
afterAll(() => ctx.rt.stop());

const accept = (r: Actor, offerId: string) => ctx.api('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, { token: r.token });
const order = async (id: string) => (await ctx.api('GET', `/api/orders/${id}`, { token: ctx.adminToken })).body;
const invariants = async () => (await ctx.api('GET', '/api/admin/invariants', { token: ctx.adminToken })).body;

/** Fresh world: everyone from earlier tests is parked far away so they never interfere. */
async function world(n: { riders: number; capacity?: number }) {
  // Cancel leftovers from earlier tests (through the API, so offers/slots are released properly).
  const open = await ctx.rt.deps.db.query<{ id: string }>(`SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')`);
  for (const o of open.rows) await setStatus(ctx, ctx.adminToken, o.id, 'CANCELLED');
  const all = await ctx.rt.deps.db.query<{ id: string }>(`SELECT id FROM riders`);
  const { keys } = await import('../src/infra/redis.ts');
  if (all.rows.length) await ctx.rt.deps.redis.zrem(keys.geo, ...all.rows.map((r) => r.id));
  const a = await actors(ctx, { riders: n.riders, restaurants: 1, customers: 1, rider_capacity: n.capacity ?? 2 });
  return a;
}

describe('dispatch', () => {
  let a: Actors;
  beforeEach(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });

  it('offers a READY order to the nearest available rider', async () => {
    a = await world({ riders: 3 });
    const rest = a.restaurants[0].location!;
    await moveRider(ctx, a.riders[0], rest.lat + 0.02, rest.lng); // ~2.2 km
    await moveRider(ctx, a.riders[1], rest.lat + 0.002, rest.lng); // ~220 m  ← nearest
    await moveRider(ctx, a.riders[2], rest.lat + 0.01, rest.lng); // ~1.1 km
    const o = await readyOrder(ctx, a.customers[0], a.restaurants[0]);
    const { rider } = await waitForOffer(ctx, a.riders, o.id);
    expect(rider.id).toBe(a.riders[1].id);
  });

  it('moves to the next rider after the offer times out, and a late accept gets 409 OFFER_EXPIRED', async () => {
    a = await world({ riders: 2 });
    const rest = a.restaurants[0].location!;
    await moveRider(ctx, a.riders[0], rest.lat + 0.001, rest.lng);
    await moveRider(ctx, a.riders[1], rest.lat + 0.005, rest.lng);
    const o = await readyOrder(ctx, a.customers[0], a.restaurants[0]);
    const first = await waitForOffer(ctx, a.riders, o.id);
    expect(first.rider.id).toBe(a.riders[0].id);
    // rider 0 ignores the offer (TTL is 2 s in tests) → rider 1 gets it
    const second = await waitForOffer(ctx, [a.riders[1]], o.id, 8000);
    expect(second.rider.id).toBe(a.riders[1].id);
    const late = await accept(a.riders[0], first.offer.offer_id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');
    const ok = await accept(a.riders[1], second.offer.offer_id);
    expect(ok.status).toBe(200);
    expect((await order(o.id)).rider_id).toBe(a.riders[1].id);
  });

  it('accept after the deadline is refused even before the expiry job runs (DB clock decides)', async () => {
    a = await world({ riders: 2 });
    const o = await readyOrder(ctx, a.customers[0], a.restaurants[0]);
    const { rider, offer } = await waitForOffer(ctx, a.riders, o.id);
    // Push the deadline into the past and remove the expiry job, simulating a stalled worker.
    await ctx.rt.deps.db.query(`UPDATE dispatch_offers SET expires_at = now() - interval '1 ms' WHERE id = $1`, [offer.offer_id]);
    await ctx.rt.deps.db.query(`DELETE FROM jobs WHERE dedupe_key = $1`, [`expire:${offer.offer_id}`]);
    const r = await accept(rider, offer.offer_id);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('OFFER_EXPIRED');
    expect((await order(o.id)).rider_id).toBeNull();
    // ...and the order is immediately offered to the other rider
    const other = a.riders.find((x) => x.id !== rider.id)!;
    await waitForOffer(ctx, [other], o.id, 5000);
  });

  it('a rejected offer moves to the next rider immediately', async () => {
    a = await world({ riders: 2 });
    const o = await readyOrder(ctx, a.customers[0], a.restaurants[0]);
    const { rider, offer } = await waitForOffer(ctx, a.riders, o.id);
    const t0 = Date.now();
    const rej = await ctx.api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/reject`, { token: rider.token });
    expect(rej.status).toBe(200);
    const other = a.riders.find((x) => x.id !== rider.id)!;
    await waitForOffer(ctx, [other], o.id, 1500);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('never gives a rider more than capacity (capacity 1, three orders)', async () => {
    a = await world({ riders: 1, capacity: 1 });
    const [r] = a.riders;
    const orders = [];
    for (let i = 0; i < 3; i++) orders.push(await readyOrder(ctx, a.customers[0], a.restaurants[0]));
    await waitFor(async () => (await offersFor(ctx, r)).length > 0);
    await new Promise((x) => setTimeout(x, 600));
    const offers = await offersFor(ctx, r);
    expect(offers).toHaveLength(1); // the reservation blocks a 2nd simultaneous offer
    expect((await accept(r, offers[0].offer_id)).status).toBe(200);
    await new Promise((x) => setTimeout(x, 600));
    expect(await offersFor(ctx, r)).toHaveLength(0); // full
    // deliver → slot frees → next order offered
    await setStatus(ctx, r.token, offers[0].order_id, 'PICKED_UP');
    await setStatus(ctx, r.token, offers[0].order_id, 'DELIVERED');
    await waitFor(async () => (await offersFor(ctx, r)).length === 1, 5000);
    expect((await invariants()).ok).toBe(true);
  });

  it('a rider silent for the offline window loses pending offers and stops getting new ones', async () => {
    a = await world({ riders: 2 });
    const { config } = await import('../src/config.ts');
    const ttl = config.dispatch.offerTtlSeconds;
    config.dispatch.offerTtlSeconds = 30; // longer than the 3 s offline window, so offline (not timeout) ends the offer
    const rest = a.restaurants[0].location!;
    await moveRider(ctx, a.riders[0], rest.lat + 0.001, rest.lng);
    await moveRider(ctx, a.riders[1], rest.lat + 0.004, rest.lng);
    const o = await readyOrder(ctx, a.customers[0], a.restaurants[0]);
    const first = await waitForOffer(ctx, a.riders, o.id);
    expect(first.rider.id).toBe(a.riders[0].id);
    // rider 1 keeps pinging; rider 0 goes silent (RIDER_OFFLINE_SECONDS=3 in tests)
    const keepAlive = setInterval(() => moveRider(ctx, a.riders[1], rest.lat + 0.004, rest.lng), 500);
    try {
      const t0 = Date.now();
      await waitFor(async () => {
        const s = await ctx.api('GET', `/api/riders/${a.riders[0].id}`, { token: a.riders[0].token });
        return s.body.online === false && s.body.reserved_count === 0;
      }, 8000);
      expect(Date.now() - t0).toBeLessThan(6000); // well before the 30 s offer deadline
      const { rows: ev } = await ctx.rt.deps.db.query(
        `SELECT data->>'reason' AS reason FROM order_events WHERE order_id = $1 AND type = 'OFFER_EXPIRED'`, [o.id]);
      expect(ev.map((e) => e.reason)).toContain('RIDER_OFFLINE');
      await waitForOffer(ctx, [a.riders[1]], o.id, 4000);
      // the offline rider is not offered anything new
      expect(await offersFor(ctx, a.riders[0])).toHaveLength(0);
    } finally {
      clearInterval(keepAlive);
      config.dispatch.offerTtlSeconds = ttl;
    }
  });

  it('batches a second order from the same restaurant onto a rider already heading there', async () => {
    a = await world({ riders: 2 });
    const rest = a.restaurants[0].location!;
    // rider A is 1 km away, rider B 300 m away
    await moveRider(ctx, a.riders[0], rest.lat + 0.009, rest.lng);
    await moveRider(ctx, a.riders[1], rest.lat + 0.0027, rest.lng);
    const drop = { lat: rest.lat - 0.01, lng: rest.lng };
    const o1 = await readyOrder(ctx, a.customers[0], a.restaurants[0], { delivery_location: drop });
    const f = await waitForOffer(ctx, [a.riders[1]], o1.id);
    // B declines, so A gets and accepts o1
    await ctx.api('POST', `/api/riders/${a.riders[1].id}/offers/${f.offer.offer_id}/reject`, { token: a.riders[1].token });
    const g = await waitForOffer(ctx, [a.riders[0]], o1.id);
    expect((await accept(a.riders[0], g.offer.offer_id)).status).toBe(200);
    // o2: same restaurant, nearby drop-off. B is nearer, but A is already going there → A is preferred.
    const o2 = await readyOrder(ctx, a.customers[0], a.restaurants[0], { delivery_location: { lat: drop.lat - 0.002, lng: drop.lng } });
    const h = await waitForOffer(ctx, a.riders, o2.id);
    expect(h.rider.id).toBe(a.riders[0].id);
    const { rows } = await ctx.rt.deps.db.query(`SELECT batched FROM dispatch_offers WHERE id = $1`, [h.offer.offer_id]);
    expect(rows[0].batched).toBe(true);
  });
});

describe('dispatch under concurrency', () => {
  it('concurrent accepts of the same offer: exactly one assignment', async () => {
    const a = await world({ riders: 1 });
    const o = await readyOrder(ctx, a.customers[0], a.restaurants[0]);
    const { rider, offer } = await waitForOffer(ctx, a.riders, o.id);
    const results = await Promise.all(Array.from({ length: 15 }, () => accept(rider, offer.offer_id)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.idempotent === false)).toHaveLength(1);
    const { rows } = await ctx.rt.deps.db.query(`SELECT active_count, reserved_count FROM riders WHERE id = $1`, [rider.id]);
    expect(rows[0]).toEqual({ active_count: 1, reserved_count: 0 });
  });

  it('a rider cannot accept an offer made to someone else', async () => {
    const a = await world({ riders: 2 });
    const o = await readyOrder(ctx, a.customers[0], a.restaurants[0]);
    const { rider, offer } = await waitForOffer(ctx, a.riders, o.id);
    const thief = a.riders.find((x) => x.id !== rider.id)!;
    const r = await ctx.api('POST', `/api/riders/${thief.id}/offers/${offer.offer_id}/accept`, { token: thief.token });
    expect(r.status).toBe(404);
  });

  it('120 orders, 40 riders (capacity 2), all READY at once, riders accept in parallel → zero double assignment, zero over-capacity', async () => {
    const a = await world({ riders: 40, capacity: 2 });
    const more = await actors(ctx, { restaurants: 9, customers: 20 });
    const restaurants = [...a.restaurants, ...more.restaurants];
    const customers = [...a.customers, ...more.customers];

    // place + pay + accept sequentially-ish, then flip all to READY concurrently
    const placed = await Promise.all(
      Array.from({ length: 120 }, async (_, i) => {
        const c = customers[i % customers.length];
        const r = restaurants[i % restaurants.length];
        const res = await ctx.api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': `race-${i}` }, body: { restaurant_id: r.id } });
        return { o: res.body, r };
      }),
    );
    const { pay } = await import('./helpers.ts');
    await Promise.all(placed.map(({ o }) => pay(ctx, o)));
    await Promise.all(placed.map(({ o, r }) => setStatus(ctx, r.token, o.id, 'ACCEPTED')));
    await Promise.all(placed.map(({ o, r }) => setStatus(ctx, r.token, o.id, 'READY')));

    // Every rider polls and accepts everything it sees, in parallel, and also fires duplicate accepts.
    const assignedTo = new Map<string, Set<string>>();
    const deadline = Date.now() + 40_000;
    let done = false;
    const riderLoop = async (r: Actor) => {
      while (!done && Date.now() < deadline) {
        const offers = await offersFor(ctx, r);
        await Promise.all(
          offers.flatMap((of) => [accept(r, of.offer_id), accept(r, of.offer_id)].map(async (p) => {
            const res = await p;
            if (res.status === 200 && res.body.idempotent === false) {
              if (!assignedTo.has(of.order_id)) assignedTo.set(of.order_id, new Set());
              assignedTo.get(of.order_id)!.add(r.id);
            }
          })),
        );
        await new Promise((x) => setTimeout(x, 30));
      }
    };
    const loops = a.riders.map(riderLoop);
    // Deliver as riders fill up so the remaining 40 orders can be served.
    const deliverer = (async () => {
      while (!done && Date.now() < deadline) {
        const { rows } = await ctx.rt.deps.db.query<{ id: string; rider_id: string }>(
          `SELECT id, rider_id FROM orders WHERE status = 'READY' AND rider_id IS NOT NULL LIMIT 20`,
        );
        await Promise.all(rows.map(async (row) => {
          const r = a.riders.find((x) => x.id === row.rider_id)!;
          await setStatus(ctx, r.token, row.id, 'PICKED_UP');
          await setStatus(ctx, r.token, row.id, 'DELIVERED');
        }));
        const { rows: left } = await ctx.rt.deps.db.query(`SELECT count(*)::int AS n FROM orders WHERE id = ANY($1::uuid[]) AND status <> 'DELIVERED'`, [placed.map((p) => p.o.id)]);
        if (left[0].n === 0) done = true;
        await new Promise((x) => setTimeout(x, 100));
      }
    })();
    await Promise.all([...loops, deliverer]);
    done = true;

    const { rows } = await ctx.rt.deps.db.query(`SELECT status, rider_id FROM orders WHERE id = ANY($1::uuid[])`, [placed.map((p) => p.o.id)]);
    expect(rows.filter((r) => r.status === 'DELIVERED')).toHaveLength(120);
    // client-side view: no order was ever reported assigned to two riders
    for (const [, riders] of assignedTo) expect(riders.size).toBe(1);
    expect(assignedTo.size).toBe(120);
    // server-side invariants
    const inv = await invariants();
    expect(inv).toMatchObject({ ok: true, orders_with_multiple_accepted_offers: 0, riders_over_capacity: 0, rider_counter_drift: 0 });
  }, 60_000);
});

