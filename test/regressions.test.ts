import { beforeAll, describe, expect, it } from 'vitest';
import { actors, moveRider, offersFor, pay, placeOrder, readyOrder, setStatus, setup, waitFor, waitForOffer, type Ctx } from './helpers.ts';
import { config } from '../src/config.ts';
import { redactToken } from '../src/app.ts';

let ctx: Ctx;
beforeAll(async () => {
  // These tests are not about timeouts: keep offers open and riders online throughout.
  config.dispatch.offerTtlSeconds = 60;
  config.riders.offlineAfterSeconds = 120;
  ctx = await setup('all');
});

const post = (url: string, token: string | undefined, body: unknown, headers = {}) => ctx.api('POST', url, { token, body, headers });
const at = (lat: number, lng: number) => ({ near: { lat, lng } });

describe('dispatch search', () => {
  it('finds free riders beyond the first page of candidates', async () => {
    const n = config.dispatch.candidateCount + 20;
    const a = await actors(ctx, { riders: n, restaurants: 1, customers: 1, rider_capacity: 1, ...at(20, 20) });
    await Promise.all(Array.from({ length: n }, () => readyOrder(ctx, a.customers[0], a.restaurants[0])));
    await waitFor(async () => {
      const { rows } = await ctx.rt.deps.db.query(`SELECT count(*)::int AS n FROM dispatch_offers WHERE status = 'PENDING' AND rider_id = ANY($1::uuid[])`, [a.riders.map((r) => r.id)]);
      return rows[0].n === n;
    }, 15_000);
  });

  it('surge reaches riders outside the normal radius', async () => {
    const a = await actors(ctx, { riders: 1, restaurants: 1, customers: 1, ...at(30, 30) });
    const rest = a.restaurants[0].location!;
    await moveRider(ctx, a.riders[0], rest.lat + 0.11, rest.lng); // ~12 km; the normal maximum is 10
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    await pay(ctx, o);
    await setStatus(ctx, a.restaurants[0].token, o.id, 'READY');
    await new Promise((r) => setTimeout(r, 700));
    expect(await offersFor(ctx, a.riders[0])).toHaveLength(0);
    await ctx.rt.deps.db.query(`UPDATE orders SET surge_multiplier = 1.5 WHERE id = $1`, [o.id]);
    await waitForOffer(ctx, a.riders, o.id, 3000);
  });
});

describe('input edge cases', () => {
  it('rejects unusable coordinates with 400 instead of failing or reading them as 0', async () => {
    const { riders: [r] } = await actors(ctx, { riders: 1, ...at(40, 40) });
    for (const body of [{ lat: 89, lng: 1 }, { lat: '', lng: 1 }, { lat: 1, lng: true }]) {
      expect((await post(`/api/riders/${r.id}/location`, r.token, body)).status).toBe(400);
    }
    expect((await post(`/api/riders/${r.id}/location`, r.token, { lat: '40.5', lng: '-1.25' })).status).toBe(202);
  });

  it('accepts pings from a phone whose clock is slow, or gets corrected backwards', async () => {
    const { riders: [r] } = await actors(ctx, { riders: 1, ...at(40, 40) });
    const ping = async (ts?: number) => (await post(`/api/riders/${r.id}/location`, r.token, { lat: 40, lng: 40, ts })).body.accepted;
    const now = Date.now();
    expect(await ping(now - 90_000)).toBe(true);
    expect(await ping()).toBe(true);
    expect(await ping(now - 85_000)).toBe(true);
    expect(await ping(now - 86_000)).toBe(false); // genuinely out of order
    expect(await ping(now - 300_000)).toBe(true); // clock corrected
  });

  it('prices items from the menu, not from the customer', async () => {
    const a = await actors(ctx, { restaurants: 1, customers: 1, ...at(50, 50) });
    const order = (items: unknown[], key: string) => post('/api/orders', a.customers[0].token, { restaurant_id: a.restaurants[0].id, items }, { 'idempotency-key': key });
    expect((await order([{ name: 'veg burger', price: 0.01, quantity: 1 }], 'p1')).body.subtotal).toBe(5.49);
    expect((await order([{ name: 'x', price: 0, quantity: 1 }], 'p2')).status).toBe(400);
    const huge = await order(Array.from({ length: 50 }, () => ({ name: 'x', price: 10000, quantity: 50 })), 'p3');
    expect(huge.body.error.code).toBe('ORDER_TOO_LARGE');
    config.evalHooksEnabled = false;
    try {
      expect((await order([{ name: 'x', price: 1, quantity: 1 }], 'p4')).body.error.code).toBe('MENU_ITEM_NOT_FOUND');
    } finally {
      config.evalHooksEnabled = true;
    }
  });
});

describe('support', () => {
  it('answers about the order named in the question', async () => {
    const a = await actors(ctx, { restaurants: 1, customers: 2, ...at(50, 50) });
    const [c, stranger] = a.customers;
    const older = await placeOrder(ctx, c, a.restaurants[0]);
    await setStatus(ctx, c.token, older.id, 'CANCELLED');
    await placeOrder(ctx, c, a.restaurants[0]);
    for (const ref of [older.id, older.id.slice(0, 8)]) {
      const r = await post('/api/support/ask', c.token, { question: `Where is order ${ref}?` });
      expect(r.body).toMatchObject({ order_id: older.id, status: 'CANCELLED' });
    }
    expect((await post('/api/support/ask', stranger.token, { question: `Where is order ${older.id}?` })).status).toBe(404);
  });
});

describe('security', () => {
  it('does not hand out admin tokens', async () => {
    expect((await ctx.api('POST', '/api/eval/admin-token')).status).toBe(404);
  });

  it('limits login attempts per account', async () => {
    config.rateLimit.enabled = true;
    try {
      const codes = [];
      for (let i = 0; i < 25; i++) codes.push((await post('/api/auth/login', undefined, { email: 'victim@example.com', password: 'guess' })).status);
      expect(codes).toContain(429);
    } finally {
      config.rateLimit.enabled = false;
    }
  });

  it('keeps tokens out of logged URLs', () => {
    expect(redactToken('/api/orders/1/track?a=1&token=abc.def&b=2')).toBe('/api/orders/1/track?a=1&token=[redacted]&b=2');
  });
});

// Keep last: these break connections and stop the runtime.
describe('resilience', () => {
  it('survives losing every Postgres connection and keeps dispatching', async () => {
    const a = await actors(ctx, { riders: 1, restaurants: 1, customers: 1, ...at(60, 60) });
    await ctx.rt.deps.db.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`);
    await new Promise((r) => setTimeout(r, 1000));
    const o = await readyOrder(ctx, a.customers[0], a.restaurants[0]);
    await waitForOffer(ctx, a.riders, o.id);
    await waitFor(async () => (await ctx.rt.deps.db.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 777001 AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)).rowCount);
  });

  it('shuts down promptly while a customer is tracking', async () => {
    const a = await actors(ctx, { restaurants: 1, customers: 1 });
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = ctx.app.server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/api/orders/${o.id}/track?token=${a.customers[0].token}`);
    expect(new TextDecoder().decode((await res.body!.getReader().read()).value)).toMatch(/retry|snapshot/);
    const t0 = Date.now();
    await ctx.rt.stop();
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 15_000);
});
