import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { actors, pay, placeOrder, setStatus, setup, waitForOffer, type Actors, type Ctx } from './helpers.ts';

let ctx: Ctx;
let a: Actors;
beforeAll(async () => {
  ctx = await setup('all');
  a = await actors(ctx, { riders: 2, restaurants: 2, customers: 2 });
});
afterAll(() => ctx.rt.stop());

describe('idempotent order creation', () => {
  it('requires an Idempotency-Key', async () => {
    const r = await ctx.api('POST', '/api/orders', { token: a.customers[0].token, body: { restaurant_id: a.restaurants[0].id } });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('20 concurrent requests with one key create exactly one order', async () => {
    const body = { restaurant_id: a.restaurants[0].id, items: [{ name: 'Dosa', price: 4.5, quantity: 2 }] };
    const results = await Promise.all(
      Array.from({ length: 20 }, () => ctx.api('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': 'same-key-1' }, body })),
    );
    const ids = new Set(results.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.every((r) => r.status === 201 || r.status === 200)).toBe(true);
    const { rows } = await ctx.rt.deps.db.query(`SELECT count(*)::int AS n FROM orders WHERE idempotency_key = 'same-key-1'`);
    expect(rows[0].n).toBe(1);
    expect(results[0].body.total).toBe(9 + results[0].body.delivery_fee);
  });

  it('the same key with a different body is rejected', async () => {
    await ctx.api('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': 'k2' }, body: { restaurant_id: a.restaurants[0].id } });
    const r = await ctx.api('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': 'k2' }, body: { restaurant_id: a.restaurants[1].id } });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('keys are scoped per customer', async () => {
    const x = await ctx.api('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': 'shared' }, body: { restaurant_id: a.restaurants[0].id } });
    const y = await ctx.api('POST', '/api/orders', { token: a.customers[1].token, headers: { 'idempotency-key': 'shared' }, body: { restaurant_id: a.restaurants[0].id } });
    expect(x.status).toBe(201);
    expect(y.status).toBe(201);
    expect(x.body.id).not.toBe(y.body.id);
  });

  it('accepts string prices and latitude/longitude', async () => {
    const r = await ctx.api('POST', '/api/orders', {
      token: a.customers[0].token,
      headers: { 'idempotency-key': 'strings' },
      body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Tea', price: '1.50', quantity: '2' }], delivery_location: { latitude: 12.99, longitude: 77.61 } },
    });
    expect(r.status).toBe(201);
    expect(r.body.subtotal).toBe(3);
    expect(r.body.dropoff).toEqual({ lat: 12.99, lng: 77.61 });
  });

  it('accepts common field spellings', async () => {
    const menu = await ctx.api('GET', `/api/restaurants/${a.restaurants[0].id}/menu`, { token: a.customers[0].token });
    const item = menu.body.items[0];
    const r = await ctx.api('POST', '/api/orders', {
      token: a.customers[0].token,
      headers: { 'idempotency-key': 'camel' },
      body: { restaurantId: a.restaurants[0].id, items: [{ itemId: item.id, qty: 3 }], dropoff: { lat: 12.98, lng: 77.6 } },
    });
    expect(r.status).toBe(201);
    expect(r.body.subtotal).toBeCloseTo((item.price_cents * 3) / 100);
    expect(r.body.dropoff).toEqual({ lat: 12.98, lng: 77.6 });
  });
});

describe('state machine', () => {
  it('walks the happy path and rejects every illegal transition', async () => {
    const [c] = a.customers;
    const [rest] = a.restaurants;
    const o = await placeOrder(ctx, c, rest);
    expect(o.status).toBe('PLACED');

    // illegal from PLACED
    for (const s of ['READY', 'PICKED_UP', 'DELIVERED', 'PLACED']) {
      const r = await setStatus(ctx, ctx.adminToken, o.id, s);
      expect(r.status, s).toBe(409);
      expect(r.body.error.code).toBe('INVALID_TRANSITION');
    }
    // unpaid → cannot accept
    const early = await setStatus(ctx, rest.token, o.id, 'ACCEPTED');
    expect(early.body.error.code).toBe('PAYMENT_REQUIRED');
    await pay(ctx, o); // payment accepts the order
    expect((await ctx.api('GET', `/api/orders/${o.id}`, { token: c.token })).body.status).toBe('ACCEPTED');
    expect((await setStatus(ctx, c.token, o.id, 'ACCEPTED')).body.error.code).toBe('INVALID_TRANSITION');
    expect((await setStatus(ctx, rest.token, o.id, 'ACCEPTED')).body.status).toBe('ACCEPTED'); // idempotent confirm
    for (const s of ['PLACED', 'PICKED_UP', 'DELIVERED']) {
      expect((await setStatus(ctx, rest.token, o.id, s)).body.error.code, s).toBe('INVALID_TRANSITION');
    }
    expect((await setStatus(ctx, c.token, o.id, 'READY')).status).toBe(403); // wrong role
    expect((await setStatus(ctx, rest.token, o.id, 'READY')).body.status).toBe('READY');
    expect((await setStatus(ctx, rest.token, o.id, 'READY')).body.error.code).toBe('INVALID_TRANSITION');
    // nobody assigned yet → rider can't pick up; restaurant can't pick up
    expect((await setStatus(ctx, ctx.adminToken, o.id, 'PICKED_UP')).body.error.code).toBe('RIDER_NOT_ASSIGNED');
    // a different rider can't pick up
    const { rider, offer } = await waitForOffer(ctx, a.riders, o.id);
    const other = a.riders.find((r) => r.id !== rider.id)!;
    expect((await setStatus(ctx, other.token, o.id, 'PICKED_UP')).status).toBe(403);
    expect((await ctx.api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token })).status).toBe(200);
    expect((await setStatus(ctx, rider.token, o.id, 'DELIVERED')).body.error.code).toBe('INVALID_TRANSITION');
    expect((await setStatus(ctx, rider.token, o.id, 'PICKED_UP')).body.status).toBe('PICKED_UP');
    expect((await setStatus(ctx, rest.token, o.id, 'CANCELLED')).status).toBe(403); // restaurant can't cancel after pickup
    expect((await setStatus(ctx, rider.token, o.id, 'DELIVERED')).body.status).toBe('DELIVERED');
    for (const s of ['CANCELLED', 'PICKED_UP', 'READY']) {
      expect((await setStatus(ctx, ctx.adminToken, o.id, s)).body.error.code).toBe('INVALID_TRANSITION');
    }
    // rider slot released after delivery
    const rs = await ctx.api('GET', `/api/riders/${rider.id}`, { token: rider.token });
    expect(rs.body).toMatchObject({ active_count: 0, reserved_count: 0 });
    // timeline recorded
    const tl = await ctx.api('GET', `/api/orders/${o.id}/timeline`, { token: c.token });
    expect(tl.body.events.map((e: any) => e.type)).toEqual(
      expect.arrayContaining(['PLACED', 'PAYMENT_SUCCEEDED', 'ACCEPTED', 'READY', 'OFFERED', 'ASSIGNED', 'PICKED_UP', 'DELIVERED']),
    );
  });

  it('accepts lowercase statuses and rejects unknown ones', async () => {
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    expect((await setStatus(ctx, a.customers[0].token, o.id, 'cancelled')).body.status).toBe('CANCELLED');
    expect((await setStatus(ctx, ctx.adminToken, o.id, 'FLYING')).body.error.code).toBe('VALIDATION_ERROR');
  });

  it('cancellation rules per role', async () => {
    const [c] = a.customers;
    const [rest] = a.restaurants;
    // customer may cancel while ACCEPTED, not once READY
    const o1 = await placeOrder(ctx, c, rest);
    await pay(ctx, o1);
    await setStatus(ctx, rest.token, o1.id, 'ACCEPTED');
    const cancelled = await setStatus(ctx, c.token, o1.id, 'CANCELLED');
    expect(cancelled.body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_PENDING' });

    const o2 = await placeOrder(ctx, c, rest);
    await pay(ctx, o2);
    await setStatus(ctx, rest.token, o2.id, 'ACCEPTED');
    await setStatus(ctx, rest.token, o2.id, 'READY');
    expect((await setStatus(ctx, c.token, o2.id, 'CANCELLED')).status).toBe(403);
    // restaurant cancel while an offer is pending releases the rider's reserved slot
    await waitForOffer(ctx, a.riders, o2.id);
    expect((await setStatus(ctx, rest.token, o2.id, 'CANCELLED')).body.status).toBe('CANCELLED');
    const { rows } = await ctx.rt.deps.db.query(`SELECT sum(reserved_count)::int AS r FROM riders`);
    expect(rows[0].r).toBe(0);
    const inv = await ctx.api('GET', '/api/admin/invariants', { token: ctx.adminToken });
    expect(inv.body.ok).toBe(true);
  });
});
