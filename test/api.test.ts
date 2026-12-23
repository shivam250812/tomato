import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { actors, placeOrder, setup, type Actors, type Ctx } from './helpers.ts';
import { signToken } from '../src/lib/auth.ts';

let ctx: Ctx;
let a: Actors;
beforeAll(async () => {
  ctx = await setup('api');
  a = await actors(ctx, { riders: 1, restaurants: 1, customers: 2 });
});
afterAll(() => ctx.rt.stop());

const expectError = (r: { status: number; body: any }, status: number, code: string) => {
  expect(r.status).toBe(status);
  expect(r.body).toMatchObject({ error: { code, message: expect.any(String) }, request_id: expect.any(String) });
};

describe('auth, roles and the error format', () => {
  it('rejects missing and invalid tokens with 401', async () => {
    expectError(await ctx.api('GET', '/api/orders'), 401, 'UNAUTHORIZED');
    expectError(await ctx.api('GET', '/api/orders', { token: 'garbage' }), 401, 'UNAUTHORIZED');
    const forged = signToken({ id: a.customers[0].id, role: 'admin' }).replace(/\.[^.]+$/, '.AAAA');
    expectError(await ctx.api('GET', '/api/admin/invariants', { token: forged }), 401, 'UNAUTHORIZED');
  });

  it('enforces roles with 403', async () => {
    expectError(await ctx.api('GET', '/api/admin/invariants', { token: a.customers[0].token }), 403, 'FORBIDDEN');
    const r = await ctx.api('POST', '/api/orders', { token: a.riders[0].token, headers: { 'idempotency-key': 'x' }, body: { restaurant_id: a.restaurants[0].id } });
    expectError(r, 403, 'FORBIDDEN');
    expectError(await ctx.api('GET', `/api/riders/${a.riders[0].id}/offers`, { token: a.customers[0].token }), 403, 'FORBIDDEN');
  });

  it('riders cannot act as other riders', async () => {
    const other = await actors(ctx, { riders: 1 });
    const r = await ctx.api('POST', `/api/riders/${other.riders[0].id}/location`, { token: a.riders[0].token, body: { lat: 1, lng: 1 } });
    expectError(r, 403, 'FORBIDDEN');
  });

  it('validates input with VALIDATION_ERROR and details', async () => {
    const r = await ctx.api('POST', `/api/riders/${a.riders[0].id}/location`, { token: a.riders[0].token, body: { lat: 200, lng: 'x' } });
    expectError(r, 400, 'VALIDATION_ERROR');
    expect(Array.isArray(r.body.error.details)).toBe(true);
    const bad = await ctx.api('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': 'v1' }, body: { restaurant_id: 'nope' } });
    expectError(bad, 400, 'VALIDATION_ERROR');
    const badJson = await ctx.api('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': 'v2' }, raw: '{not json' });
    expectError(badJson, 400, 'INVALID_JSON');
  });

  it('unknown routes and resources use the same format', async () => {
    expectError(await ctx.api('GET', '/api/nope'), 404, 'ROUTE_NOT_FOUND');
    expectError(await ctx.api('GET', '/api/orders/00000000-0000-0000-0000-000000000000', { token: a.customers[0].token }), 404, 'ORDER_NOT_FOUND');
  });

  it("customers cannot read other customers' orders", async () => {
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    expectError(await ctx.api('GET', `/api/orders/${o.id}`, { token: a.customers[1].token }), 404, 'ORDER_NOT_FOUND');
    const mine = await ctx.api('GET', `/api/orders/${o.id}`, { token: a.customers[0].token });
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ id: o.id, status: 'PLACED', total: expect.any(Number) });
  });

  it('register + login issue working JWTs', async () => {
    const reg = await ctx.api('POST', '/api/auth/register', { body: { role: 'customer', name: 'Ann', email: 'ann@example.com', password: 'secret-pass', location: { lat: 12.97, lng: 77.59 } } });
    expect(reg.status).toBe(201);
    const dup = await ctx.api('POST', '/api/auth/register', { body: { role: 'customer', name: 'Ann', email: 'ann@example.com', password: 'secret-pass' } });
    expectError(dup, 409, 'EMAIL_TAKEN');
    expectError(await ctx.api('POST', '/api/auth/login', { body: { email: 'ann@example.com', password: 'wrong-pass' } }), 401, 'UNAUTHORIZED');
    const login = await ctx.api('POST', '/api/auth/login', { body: { email: 'ann@example.com', password: 'secret-pass' } });
    expect(login.status).toBe(200);
    const me = await ctx.api('GET', '/api/auth/me', { token: login.body.token });
    expect(me.body).toMatchObject({ role: 'customer', email: 'ann@example.com' });
  });

  it('serves OpenAPI docs at /docs', async () => {
    const r = await ctx.api('GET', '/docs/json');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.paths)).toEqual(
      expect.arrayContaining(['/api/orders', '/api/orders/{id}/status', '/api/riders/{id}/location', '/api/riders/{id}/offers/{offerId}/accept', '/api/orders/{id}/track', '/api/payments/webhook', '/api/support/ask']),
    );
  });
});
