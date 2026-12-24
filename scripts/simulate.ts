/**
 * Load simulator (brief item G2): N orders and M moving riders against a running server,
 * using only the public API + eval hooks. Ends by checking invariants (no double assignment,
 * no over-capacity) and exits non-zero on any violation.
 *
 *   EVAL_HOOKS_ENABLED=true npm start                # in one terminal
 *   npm run simulate                                 # 200 orders, 100 riders
 *   ORDERS=300 RIDERS=100 ORDER_WINDOW_S=120 npm run simulate   # the evaluation's scenario
 *
 * Env: BASE_URL, ORDERS, RIDERS, RESTAURANTS, CUSTOMERS, ORDER_WINDOW_S, PING_MS,
 *      ADMIN_EMAIL, ADMIN_PASSWORD (to also check the server's invariants),
 *      SIM_SPEED_KMH (accelerated rider speed), IGNORE_RATE, REJECT_RATE, WEBHOOK_SECRET, TIMEOUT_S
 */
import { createHmac, randomUUID } from 'node:crypto';
import { haversineM, stepTowards, type LatLng } from '../src/lib/geo.ts';

const env = process.env;
const BASE = env.BASE_URL ?? 'http://localhost:3000';
const ORDERS = Number(env.ORDERS ?? 200);
const RIDERS = Number(env.RIDERS ?? 100);
const RESTAURANTS = Number(env.RESTAURANTS ?? 25);
const CUSTOMERS = Number(env.CUSTOMERS ?? 80);
const WINDOW_S = Number(env.ORDER_WINDOW_S ?? 60);
const PING_MS = Number(env.PING_MS ?? 2000);
const SPEED_KMH = Number(env.SIM_SPEED_KMH ?? 150); // accelerated so a run takes minutes, not hours
const IGNORE_RATE = Number(env.IGNORE_RATE ?? 0.08);
const REJECT_RATE = Number(env.REJECT_RATE ?? 0.05);
const SECRET = env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const TIMEOUT_S = Number(env.TIMEOUT_S ?? 600);
const CENTER = { lat: 12.9716, lng: 77.5946 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

const stats = {
  requests: 0,
  errors5xx: 0,
  placed: 0,
  idempotentReplays: 0,
  paid: 0,
  webhookReplaysRejectedOrNoop: 0,
  ready: 0,
  offersSeen: 0,
  offersIgnored: 0,
  offersRejected: 0,
  acceptOk: 0,
  acceptExpired: 0,
  acceptOther409: 0,
  picked: 0,
  delivered: 0,
  pings: 0,
  sseEvents: 0,
};
const assignedTo = new Map<string, Set<string>>(); // order → riders that got a successful (non-idempotent) accept
const readyAt = new Map<string, number>();
const assignLatency: number[] = [];
let maxLoad = 0; // most orders any rider held at once

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  stats.requests++;
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  if (res.status >= 500) stats.errors5xx++;
  const text = await res.text();
  let json: any = text;
  try {
    json = JSON.parse(text);
  } catch {
    /* empty */
  }
  return { status: res.status, body: json };
}

function signed(event: object) {
  const raw = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  return { raw, sig: `t=${t},v1=${v1}` };
}

interface Actor { id: string; token: string; location: LatLng }
interface Task { orderId: string; pickup: LatLng; dropoff: LatLng; picked: boolean }

class RiderAgent {
  pos: LatLng;
  tasks: Task[] = [];
  handled = new Set<string>();
  alive = true;
  a: Actor;
  constructor(a: Actor) {
    this.a = a;
    this.pos = { ...a.location };
  }

  target(): LatLng | null {
    const unpicked = this.tasks.filter((t) => !t.picked);
    if (unpicked.length) return unpicked.sort((x, y) => haversineM(this.pos, x.pickup) - haversineM(this.pos, y.pickup))[0].pickup;
    const picked = this.tasks.filter((t) => t.picked);
    if (picked.length) return picked.sort((x, y) => haversineM(this.pos, x.dropoff) - haversineM(this.pos, y.dropoff))[0].dropoff;
    return null;
  }

  async moveLoop() {
    let last = Date.now();
    while (this.alive) {
      await sleep(PING_MS * rnd(0.9, 1.1));
      const now = Date.now();
      const dt = (now - last) / 1000;
      last = now;
      const tgt = this.target();
      if (tgt) this.pos = stepTowards(this.pos, tgt, (SPEED_KMH / 3.6) * dt);
      else this.pos = stepTowards(this.pos, { lat: this.pos.lat + rnd(-0.001, 0.001), lng: this.pos.lng + rnd(-0.001, 0.001) }, 20);
      await call('POST', `/api/riders/${this.a.id}/location`, this.a.token, { lat: this.pos.lat, lng: this.pos.lng, ts: now });
      stats.pings++;
      await this.arrive();
    }
  }

  async arrive() {
    for (const t of this.tasks) {
      if (!t.picked && haversineM(this.pos, t.pickup) < 30) {
        const r = await call('POST', `/api/orders/${t.orderId}/status`, this.a.token, { status: 'PICKED_UP' });
        if (r.status === 200) { t.picked = true; stats.picked++; }
      }
    }
    for (const t of [...this.tasks]) {
      if (t.picked && haversineM(this.pos, t.dropoff) < 30) {
        const r = await call('POST', `/api/orders/${t.orderId}/status`, this.a.token, { status: 'DELIVERED' });
        if (r.status === 200) { stats.delivered++; this.tasks = this.tasks.filter((x) => x !== t); }
      }
    }
  }

  async offerLoop() {
    while (this.alive) {
      await sleep(rnd(700, 1300));
      const r = await call('GET', `/api/riders/${this.a.id}/offers`, this.a.token);
      if (r.status !== 200) continue;
      for (const of of r.body.offers as Array<{ offer_id: string; order_id: string; pickup: LatLng; dropoff: LatLng }>) {
        if (this.handled.has(of.offer_id)) continue;
        this.handled.add(of.offer_id);
        stats.offersSeen++;
        const roll = Math.random();
        if (roll < IGNORE_RATE) { stats.offersIgnored++; continue; } // let it time out
        if (roll < IGNORE_RATE + REJECT_RATE) {
          stats.offersRejected++;
          await call('POST', `/api/riders/${this.a.id}/offers/${of.offer_id}/reject`, this.a.token);
          continue;
        }
        void (async () => {
          await sleep(rnd(200, 3000)); // human reaction time
          // double-tap: two concurrent accepts, like a flaky mobile network retry
          const [x, y] = await Promise.all([0, 1].map(() => call('POST', `/api/riders/${this.a.id}/offers/${of.offer_id}/accept`, this.a.token)));
          for (const res of [x, y]) {
            if (res.status === 200 && res.body.idempotent === false) {
              stats.acceptOk++;
              if (!assignedTo.has(of.order_id)) assignedTo.set(of.order_id, new Set());
              assignedTo.get(of.order_id)!.add(this.a.id);
              const ra = readyAt.get(of.order_id);
              if (ra) assignLatency.push((Date.now() - ra) / 1000);
              maxLoad = Math.max(maxLoad, this.tasks.length + 1);
              this.tasks.push({ orderId: of.order_id, pickup: of.pickup, dropoff: of.dropoff, picked: false });
            } else if (res.status === 409 && res.body.error?.code === 'OFFER_EXPIRED') stats.acceptExpired++;
            else if (res.status === 409) stats.acceptOther409++;
          }
        })();
      }
    }
  }
}

async function orderLifecycle(i: number, customers: Actor[], restaurants: Actor[]) {
  const c = customers[i % customers.length];
  const r = restaurants[Math.floor(Math.random() * restaurants.length)];
  const key = randomUUID();
  const body = { restaurant_id: r.id };
  const res = await call('POST', '/api/orders', c.token, body, { 'idempotency-key': key });
  if (res.status !== 201) { console.error('order failed', res.status, res.body); return; }
  stats.placed++;
  if (Math.random() < 0.1) {
    const again = await call('POST', '/api/orders', c.token, body, { 'idempotency-key': key });
    if (again.body.id === res.body.id) stats.idempotentReplays++;
  }
  const o = res.body;
  await sleep(rnd(100, 800));
  const ev = signed({ id: `evt_${o.id}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const pay = await call('POST', '/api/payments/webhook', undefined, ev.raw, { 'x-signature': ev.sig });
  if (pay.status === 200) stats.paid++;
  if (Math.random() < 0.1) {
    const replay = await call('POST', '/api/payments/webhook', undefined, ev.raw, { 'x-signature': ev.sig });
    if (replay.status === 409 && replay.body.error?.code === 'WEBHOOK_REPLAYED') stats.webhookReplaysRejectedOrNoop++;
  }
  await sleep(rnd(300, 1500));
  await call('POST', `/api/orders/${o.id}/status`, r.token, { status: 'ACCEPTED' });
  await sleep(rnd(1000, 5000)); // accelerated prep
  const ready = await call('POST', `/api/orders/${o.id}/status`, r.token, { status: 'READY' });
  if (ready.status === 200) { stats.ready++; readyAt.set(o.id, Date.now()); }
  return o.id as string;
}

async function watchSse(orderId: string, token: string, until: () => boolean) {
  try {
    const ac = new AbortController();
    const res = await fetch(`${BASE}/api/orders/${orderId}/track?token=${token}`, { signal: ac.signal });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const stop = setInterval(() => until() && ac.abort(), 500);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      stats.sseEvents += (dec.decode(value).match(/^event: /gm) ?? []).length;
    }
    clearInterval(stop);
  } catch {
    /* aborted */
  }
}

async function main() {
  console.log(`[sim] ${BASE}: ${ORDERS} orders over ${WINDOW_S}s, ${RIDERS} riders, ${RESTAURANTS} restaurants`);
  const actors = await call('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: RESTAURANTS, customers: CUSTOMERS, near: CENTER, rider_capacity: 2 });
  if (actors.status !== 201) throw new Error(`eval hooks unavailable (${actors.status}); start the server with EVAL_HOOKS_ENABLED=true`);
  // Server-side invariants need an admin login; without one the client-side checks still run.
  const admin: string | null = env.ADMIN_PASSWORD
    ? (await call('POST', '/api/auth/login', undefined, { email: env.ADMIN_EMAIL ?? 'admin@tomato.local', password: env.ADMIN_PASSWORD })).body.token ?? null
    : null;
  if (env.ADMIN_PASSWORD && !admin) throw new Error('admin login failed: check ADMIN_EMAIL / ADMIN_PASSWORD');
  const riders = (actors.body.riders as Actor[]).map((a) => new RiderAgent(a));
  for (const r of riders) { void r.moveLoop(); void r.offerLoop(); }

  const started = Date.now();
  const orderIds: string[] = [];
  const spawning = Array.from({ length: ORDERS }, (_, i) =>
    sleep((i / ORDERS) * WINDOW_S * 1000).then(async () => {
      const id = await orderLifecycle(i, actors.body.customers, actors.body.restaurants);
      if (id) {
        orderIds.push(id);
        if (orderIds.length <= 5) {
          const cust = actors.body.customers[i % actors.body.customers.length];
          void watchSse(id, cust.token, () => stats.delivered >= ORDERS);
        }
      }
    }),
  );

  const report = setInterval(() => {
    const t = Math.round((Date.now() - started) / 1000);
    console.log(`[sim t=${t}s] placed=${stats.placed} ready=${stats.ready} assigned=${stats.acceptOk} picked=${stats.picked} delivered=${stats.delivered} ` +
      `offers=${stats.offersSeen} ignored=${stats.offersIgnored} rejected=${stats.offersRejected} lateAccepts=${stats.acceptExpired} pings=${stats.pings} 5xx=${stats.errors5xx}`);
  }, 5000);

  await Promise.all(spawning);
  while (stats.delivered < stats.ready && Date.now() - started < TIMEOUT_S * 1000) await sleep(1000);
  clearInterval(report);
  for (const r of riders) r.alive = false;

  const inv = admin ? (await call('GET', '/api/admin/invariants', admin)).body : null;
  const serverStats = admin ? (await call('GET', '/api/admin/stats', admin)).body : null;
  const doubles = [...assignedTo.values()].filter((s) => s.size > 1).length;
  const lat = assignLatency.sort((a, b) => a - b);
  const pct = (p: number) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))].toFixed(1) : 'n/a');
  console.log('\n================ SIMULATION SUMMARY ================');
  console.log(JSON.stringify({
    duration_s: Math.round((Date.now() - started) / 1000),
    ...stats,
    client_observed_double_assignments: doubles,
    ready_to_assigned_s: { p50: pct(0.5), p95: pct(0.95), max: lat.length ? lat[lat.length - 1].toFixed(1) : 'n/a' },
    client_observed_max_load: maxLoad,
    server_invariants: inv ?? 'skipped (set ADMIN_PASSWORD)',
    server_stats: serverStats,
  }, null, 2));
  const ok = (inv?.ok ?? true) && maxLoad <= 2 && doubles === 0 && stats.errors5xx === 0 && stats.delivered === stats.ready;
  console.log(ok ? '\nPASS: zero double assignment, zero over-capacity, every READY order delivered' : '\nFAIL: see above');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
