import type { FastifyInstance } from 'fastify';
import { createRuntime, type Runtime } from '../src/runtime.ts';
import { signToken } from '../src/lib/auth.ts';
import { signPayload } from '../src/modules/payments/service.ts';

export interface Actor {
  id: string;
  token: string;
  capacity?: number;
  location?: { lat: number; lng: number };
}
export interface Actors {
  riders: Actor[];
  restaurants: Actor[];
  customers: Actor[];
}

export const CENTER = { lat: 12.9716, lng: 77.5946 };

export interface Ctx {
  rt: Runtime;
  app: FastifyInstance;
  api: (method: string, url: string, opts?: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string }) => Promise<{ status: number; body: any; headers: Record<string, any> }>;
  adminToken: string;
}

/** Fresh runtime on a clean database + Redis db for each test file. */
export async function setup(role: 'all' | 'api' = 'all'): Promise<Ctx> {
  const rt = await createRuntime({ role });
  await rt.deps.db.query(
    `TRUNCATE jobs, order_events, payment_events, dispatch_offers, orders, rider_positions, menu_items, riders, customers, restaurants, users CASCADE`,
  );
  await rt.deps.redis.flushdb();
  const app = rt.app!;
  const api: Ctx['api'] = async (method, url, opts = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    let payload: string | undefined = opts.raw;
    if (opts.body !== undefined && payload === undefined) {
      payload = JSON.stringify(opts.body);
    }
    if (payload !== undefined) headers['content-type'] ??= 'application/json';
    const res = await app.inject({ method: method as any, url, headers, payload });
    let body: any = res.body;
    try {
      body = JSON.parse(res.body);
    } catch {
      /* not json */
    }
    return { status: res.statusCode, body, headers: res.headers };
  };
  const adm = await rt.deps.db.query<{ id: string }>(`INSERT INTO users (role, name) VALUES ('admin', 'Test admin') RETURNING id`);
  return { rt, app, api, adminToken: signToken({ id: adm.rows[0].id, role: 'admin' }) };
}

export async function actors(ctx: Ctx, n: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number; near?: { lat: number; lng: number } }): Promise<Actors> {
  const r = await ctx.api('POST', '/api/eval/actors', { body: { riders: 0, restaurants: 0, customers: 0, near: CENTER, ...n } });
  if (r.status !== 201) throw new Error(`actors failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

let idem = 0;
export async function placeOrder(ctx: Ctx, customer: Actor, restaurant: Actor, extra: object = {}) {
  const r = await ctx.api('POST', '/api/orders', {
    token: customer.token,
    headers: { 'idempotency-key': `k-${Date.now()}-${idem++}-${Math.random()}` },
    body: { restaurant_id: restaurant.id, ...extra },
  });
  if (r.status !== 201) throw new Error(`order failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

export function webhook(ctx: Ctx, event: object, opts: { secret?: string; t?: number; tamper?: (raw: string) => string } = {}) {
  const raw = JSON.stringify(event);
  const sig = signPayload(raw, opts.secret, opts.t);
  return ctx.api('POST', '/api/payments/webhook', { raw: opts.tamper ? opts.tamper(raw) : raw, headers: { 'x-signature': sig } });
}

export async function pay(ctx: Ctx, order: { id: string; total: number }) {
  const r = await webhook(ctx, { id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  if (r.status !== 200) throw new Error(`pay failed: ${JSON.stringify(r.body)}`);
}

export async function setStatus(ctx: Ctx, token: string, orderId: string, status: string) {
  return ctx.api('POST', `/api/orders/${orderId}/status`, { token, body: { status } });
}

/** Place → pay → accept → READY. */
export async function readyOrder(ctx: Ctx, customer: Actor, restaurant: Actor, extra: object = {}) {
  const o = await placeOrder(ctx, customer, restaurant, extra);
  await pay(ctx, o);
  const a = await setStatus(ctx, restaurant.token, o.id, 'ACCEPTED');
  if (a.status !== 200) throw new Error(JSON.stringify(a.body));
  const r = await setStatus(ctx, restaurant.token, o.id, 'READY');
  if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  return o as { id: string; total: number };
}

export async function offersFor(ctx: Ctx, rider: Actor) {
  const r = await ctx.api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
  return r.body.offers as Array<{ offer_id: string; order_id: string }>;
}

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 10_000, everyMs = 50): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** Wait until some rider in the list holds an offer for orderId. */
export async function waitForOffer(ctx: Ctx, riders: Actor[], orderId: string, timeoutMs = 10_000) {
  return waitFor(async () => {
    for (const r of riders) {
      const off = (await offersFor(ctx, r)).find((o) => o.order_id === orderId);
      if (off) return { rider: r, offer: off };
    }
    return null;
  }, timeoutMs, 100);
}

export async function moveRider(ctx: Ctx, rider: Actor, lat: number, lng: number) {
  return ctx.api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat, lng } });
}

/** Put a rider somewhere far away (out of dispatch radius). */
export async function parkFar(ctx: Ctx, rider: Actor) {
  return moveRider(ctx, rider, CENTER.lat + 1, CENTER.lng + 1);
}
