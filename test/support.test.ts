import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { actors, placeOrder, pay, readyOrder, setStatus, setup, waitForOffer, type Actors, type Ctx } from './helpers.ts';
import { askSupport, contradictedClaims, detectIntent } from '../src/modules/support/agent.ts';
import { classifyDelay } from '../src/modules/support/delay.ts';

let ctx: Ctx;
let a: Actors;
beforeAll(async () => {
  ctx = await setup('all');
  a = await actors(ctx, { riders: 1, restaurants: 1, customers: 2 });
});
afterAll(() => ctx.rt.stop());

const ask = (token: string, question: string, order_id?: string) => ctx.api('POST', '/api/support/ask', { token, body: { question, order_id } });

describe('AI support: grounded answers', () => {
  it('answers "where is my order?" from real data at every stage, never inventing a status', async () => {
    const [c] = a.customers;
    const [rest] = a.restaurants;
    const [rider] = a.riders;
    const o = await placeOrder(ctx, c, rest);

    let r = await ask(c.token, 'Where is my order?', o.id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ order_id: o.id, status: 'PLACED', intent: 'where' });
    expect(r.body.answer).toMatch(/payment/i);
    expect(r.body.grounding.tool_calls.map((t: any) => t.name)).toEqual(expect.arrayContaining(['get_order', 'get_rider_eta']));
    expect(contradictedClaims(r.body.answer, 'PLACED')).toEqual([]);

    await pay(ctx, o);
    await setStatus(ctx, rest.token, o.id, 'ACCEPTED');
    r = await ask(c.token, 'where is my food', o.id);
    expect(r.body.status).toBe('ACCEPTED');
    expect(r.body.answer).toMatch(/preparing/i);
    expect(r.body.answer).not.toMatch(/picked up|delivered/i);

    await setStatus(ctx, rest.token, o.id, 'READY');
    const { offer } = await waitForOffer(ctx, [rider], o.id);
    await ctx.api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
    await setStatus(ctx, rider.token, o.id, 'PICKED_UP');
    r = await ask(c.token, 'where is my order?'); // no order id → most recent active order
    expect(r.body).toMatchObject({ order_id: o.id, status: 'PICKED_UP' });
    expect(r.body.answer).toMatch(/picked up/i);
    expect(r.body.answer).toMatch(/minute/);
    expect(r.body.eta.phase).toBe('RIDER_TO_CUSTOMER');
    expect(contradictedClaims(r.body.answer, 'PICKED_UP')).toEqual([]);

    await setStatus(ctx, rider.token, o.id, 'DELIVERED');
    r = await ask(c.token, 'where is it', o.id);
    expect(r.body.answer).toMatch(/delivered/i);
  });

  it('explains lateness with classified reasons (no rider available)', async () => {
    const [c] = a.customers;
    // no riders anywhere near this order's restaurant
    const far = await actors(ctx, { restaurants: 1, near: { lat: 40.7, lng: -74 } });
    const o = await readyOrder(ctx, c, far.restaurants[0], { delivery_location: { lat: 40.71, lng: -74 } });
    // pretend it became ready 20 minutes ago and was promised 5 minutes ago
    await ctx.rt.deps.db.query(
      `UPDATE orders SET created_at = now() - interval '40 min', paid_at = now() - interval '39 min', accepted_at = now() - interval '38 min',
         ready_at = now() - interval '20 min', promised_at = now() - interval '5 min' WHERE id = $1`,
      [o.id],
    );
    const r = await ask(c.token, 'Why is my order late?', o.id);
    expect(r.body.intent).toBe('why_late');
    expect(r.body.delay).toMatchObject({ is_late: true, primary_reason: 'NO_RIDER_AVAILABLE' });
    expect(r.body.delay.reasons.map((x: any) => x.code)).toContain('KITCHEN_PREP_DELAY');
    expect(r.body.answer).toMatch(/behind the promised time/);
    expect(r.body.answer).toMatch(/no free rider/i);

    // ops view lists it
    const ops = await ctx.api('GET', '/api/admin/delays', { token: ctx.adminToken });
    expect(ops.body.orders.find((x: any) => x.order_id === o.id)?.primary_reason).toBe('NO_RIDER_AVAILABLE');
    expect(ops.body.by_primary_reason.NO_RIDER_AVAILABLE).toBeGreaterThanOrEqual(1);
  });

  it("says an on-time order is not late", async () => {
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    await pay(ctx, o);
    await setStatus(ctx, a.restaurants[0].token, o.id, 'ACCEPTED');
    const r = await ask(a.customers[0].token, 'why is it taking so long?', o.id);
    expect(r.body.delay.is_late).toBe(false);
    expect(r.body.answer).toMatch(/not late/i);
  });

  it("cannot read another customer's order", async () => {
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    const r = await ask(a.customers[1].token, 'where is my order', o.id);
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('ORDER_NOT_FOUND');
  });

  it('LLM path: tool calls are wired, and a hallucinated status is caught by the guardrail', async () => {
    const o = await placeOrder(ctx, a.customers[0], a.restaurants[0]);
    const p = { id: a.customers[0].id, role: 'customer' as const };
    const fakeClient = (reply: string) => ({
      beta: {
        messages: {
          toolRunner: async (params: any) => {
            // behave like the model: call get_order + get_rider_eta through the real tools
            for (const name of ['get_order', 'get_rider_eta']) {
              const t = params.tools.find((x: any) => x.name === name);
              JSON.parse(await t.run({ order_id: o.id }));
            }
            return { stop_reason: 'end_turn', model: 'fake', content: [{ type: 'text', text: reply }] };
          },
        },
      },
    });
    const good: any = await askSupport(ctx.rt.deps, p, { question: 'where is my order?', order_id: o.id }, fakeClient('Your order is placed and we are waiting for payment.') as any);
    expect(good.mode).toBe('llm');
    expect(good.grounding.tool_calls.map((t: any) => t.name)).toEqual(['get_order', 'get_rider_eta']);

    const lie: any = await askSupport(ctx.rt.deps, p, { question: 'where is my order?', order_id: o.id }, fakeClient('Great news, your order has been delivered!') as any);
    expect(lie.mode).toBe('deterministic');
    expect(lie.guardrail_triggered).toBe(true);
    expect(lie.answer).not.toMatch(/delivered/i);

    const ungrounded = (await askSupport(ctx.rt.deps, p, { question: 'where?', order_id: o.id }, {
      beta: { messages: { toolRunner: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'It is on the way!' }] }) } },
    } as any)) as any;
    expect(ungrounded.mode).toBe('deterministic');
  });
});

describe('unit: intent, guardrail, delay classifier', () => {
  it('detects intents', () => {
    expect(detectIntent('Where is my order?')).toBe('where');
    expect(detectIntent('why is it late')).toBe('why_late');
    expect(detectIntent('its taking so long!!')).toBe('why_late');
    expect(detectIntent('hello')).toBe('other');
  });

  it('flags only claims of stages the order has not reached', () => {
    expect(contradictedClaims('Your order has been delivered.', 'PICKED_UP')).toEqual(['DELIVERED']);
    expect(contradictedClaims('The restaurant has accepted your order and it was picked up.', 'PICKED_UP')).toEqual([]);
    expect(contradictedClaims('The rider has picked it up', 'ACCEPTED')).toEqual(['PICKED_UP']);
    expect(contradictedClaims('Your order was cancelled', 'READY')).toEqual(['CANCELLED']);
    expect(contradictedClaims('It will be delivered in about 10 minutes', 'PICKED_UP')).toEqual([]);
  });

  it('classifies a slow rider in transit', () => {
    const now = Date.now();
    const min = (m: number) => new Date(now - m * 60000);
    const d = classifyDelay({
      order: {
        status: 'PICKED_UP', created_at: min(60), paid_at: min(59), accepted_at: min(58), ready_at: min(46), assigned_at: min(45),
        picked_up_at: min(40), delivered_at: null, cancelled_at: null, promised_at: min(10), prep_minutes: 12, rider_id: 'r',
        pickup_lat: 12.97, pickup_lng: 77.59, dropoff_lat: 12.98, dropoff_lng: 77.59,
      } as any,
      offers: { expired: 0, rejected: 0, total: 1, first_distance_m: 500 },
      noRiderEvents: 0,
      riderLastSeenMs: now - 2000,
      etaAt: new Date(now + 5 * 60000).toISOString(),
      now,
    });
    expect(d.is_late).toBe(true);
    expect(d.primary_reason).toBe('RIDER_SLOW_IN_TRANSIT');
    expect(d.minutes_late).toBe(15);
  });

  it('flags an offline rider first', () => {
    const now = Date.now();
    const d = classifyDelay({
      order: { status: 'PICKED_UP', created_at: new Date(now - 600000), paid_at: new Date(now - 590000), accepted_at: new Date(now - 580000), ready_at: new Date(now - 300000), assigned_at: new Date(now - 290000), picked_up_at: new Date(now - 100000), promised_at: new Date(now + 600000), rider_id: 'r', pickup_lat: 1, pickup_lng: 1, dropoff_lat: 1.01, dropoff_lng: 1 } as any,
      offers: { expired: 0, rejected: 0, total: 1, first_distance_m: 300 },
      noRiderEvents: 0,
      riderLastSeenMs: now - 5 * 60000,
      etaAt: null,
      now,
    });
    expect(d.primary_reason).toBe('RIDER_OFFLINE');
  });
});
