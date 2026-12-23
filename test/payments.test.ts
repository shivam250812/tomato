import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { actors, placeOrder, setup, webhook, type Actors, type Ctx } from './helpers.ts';
import { signPayload, verifySignature } from '../src/modules/payments/service.ts';

let ctx: Ctx;
let a: Actors;
beforeAll(async () => {
  ctx = await setup('api');
  a = await actors(ctx, { restaurants: 1, customers: 1 });
});
afterAll(() => ctx.rt.stop());

const succeeded = (orderId: string, amount: number, id = `evt_${Math.random()}`) => ({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
const orderPayment = async (id: string) => (await ctx.api('GET', `/api/orders/${id}`, { token: ctx.adminToken })).body.payment_status;

describe('payment webhook', () => {
  it('accepts a correctly signed event exactly once (replays are no-ops)', async () => {
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    const ev = succeeded(o.id, o.total, 'evt_once');
    const first = await webhook(ctx, ev);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ received: true, duplicate: false, payment_status: 'PAID', order_status: 'ACCEPTED' });
    expect(await orderPayment(o.id)).toBe('PAID');
    // replay the exact same signed request 5x in parallel: all rejected, nothing applied twice
    const replays = await Promise.all(Array.from({ length: 5 }, () => webhook(ctx, ev)));
    for (const r of replays) {
      expect(r.status).toBe(409);
      expect(r.body.error).toMatchObject({ code: 'WEBHOOK_REPLAYED', details: { duplicate: true } });
    }
    const { rows } = await ctx.rt.deps.db.query(`SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND type = 'PAYMENT_SUCCEEDED'`, [o.id]);
    expect(rows[0].n).toBe(1);
  });

  it('payment accepts the order; an unpaid order cannot be accepted', async () => {
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    const early = await ctx.api('POST', `/api/orders/${o.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('PAYMENT_REQUIRED');
    await webhook(ctx, succeeded(o.id, o.total));
    const after = await ctx.api('GET', `/api/orders/${o.id}`, { token: a.customers[0].token });
    expect(after.body).toMatchObject({ status: 'ACCEPTED', payment_status: 'PAID' });
    // restaurant confirming afterwards is a harmless no-op
    const confirm = await ctx.api('POST', `/api/orders/${o.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
    expect(confirm.status).toBe(200);
    expect(confirm.body.status).toBe('ACCEPTED');
    const { rows } = await ctx.rt.deps.db.query(`SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND type = 'ACCEPTED'`, [o.id]);
    expect(rows[0].n).toBe(1);
  });

  it('rejects a signature made with the wrong secret (forged)', async () => {
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    const r = await webhook(ctx, succeeded(o.id, o.total), { secret: 'whsec_attacker' });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('INVALID_SIGNATURE');
    expect(await orderPayment(o.id)).toBe('PENDING');
  });

  it('rejects a tampered body', async () => {
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    const r = await webhook(ctx, succeeded(o.id, o.total), { tamper: (raw) => raw.replace(`${o.total}`, '0.01') });
    expect(r.body.error.code).toBe('INVALID_SIGNATURE');
    expect(await orderPayment(o.id)).toBe('PENDING');
  });

  it('rejects stale and future timestamps (replay window = 300 s)', async () => {
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    const now = Math.floor(Date.now() / 1000);
    const stale = await webhook(ctx, succeeded(o.id, o.total), { t: now - 301 });
    expect(stale.status).toBe(400);
    expect(stale.body.error.code).toBe('SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE');
    const future = await webhook(ctx, succeeded(o.id, o.total), { t: now + 301 });
    expect(future.body.error.code).toBe('SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE');
    expect(await orderPayment(o.id)).toBe('PENDING');
  });

  it('rejects missing or malformed signature headers', async () => {
    const raw = JSON.stringify({ id: 'e', type: 'payment.succeeded', data: { order_id: '00000000-0000-0000-0000-000000000000', amount: 1 } });
    expect((await ctx.api('POST', '/api/payments/webhook', { raw })).body.error.code).toBe('MISSING_SIGNATURE');
    expect((await ctx.api('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': 'garbage' } })).body.error.code).toBe('INVALID_SIGNATURE');
    expect((await ctx.api('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': 't=abc,v1=zz' } })).body.error.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects an amount that does not match the order total', async () => {
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    const r = await webhook(ctx, succeeded(o.id, o.total - 1, 'evt_wrong_amount'));
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('AMOUNT_MISMATCH');
    expect(await orderPayment(o.id)).toBe('PENDING');
    // amount in minor units is accepted
    const ok = await webhook(ctx, succeeded(o.id, o.total_cents, 'evt_cents'));
    expect(ok.body.payment_status).toBe('PAID');
  });

  it('unknown order → 404, and the event id is not burned', async () => {
    const r = await webhook(ctx, succeeded('00000000-0000-0000-0000-000000000000', 5, 'evt_unknown'));
    expect(r.status).toBe(404);
    const { rows } = await ctx.rt.deps.db.query(`SELECT 1 FROM payment_events WHERE id = 'evt_unknown'`);
    expect(rows).toHaveLength(0);
  });

  it('verifySignature unit checks', () => {
    const raw = '{"a":1}';
    const t = Math.floor(Date.now() / 1000);
    expect(verifySignature(signPayload(raw, 's', t), raw, 's', t)).toBe(t);
    expect(() => verifySignature(signPayload(raw, 's', t), raw + ' ', 's', t)).toThrow(/verification failed/);
    // multiple v1 values (secret rotation): any match passes
    const h = `${signPayload(raw, 'old', t)},v1=${signPayload(raw, 's', t).split('v1=')[1]}`;
    expect(verifySignature(h, raw, 's', t)).toBe(t);
  });
});
