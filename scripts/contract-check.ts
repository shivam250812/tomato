/**
 * Black-box contract check against a running deployment, using only the public API with the
 * real timeouts (30 s offers). Prints PASS/FAIL per requirement; exits non-zero on any failure.
 *
 *   BASE_URL=https://your-app.example.com node scripts/contract-check.ts
 *   SKIP_TIMEOUT=1 …   skip the 30 s "accept after timeout" check
 */
import { createHmac } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const results: Array<[boolean, string, string]> = [];
const check = (ok: boolean, name: string, detail = '') => {
  results.push([ok, name, detail]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? `  → ${detail}` : ''}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(method: string, path: string, opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const payload = opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers, body: payload });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body };
}
const sign = (raw: string, t = Math.floor(Date.now() / 1000), secret = SECRET) =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
const isErr = (r: { body: any }) => typeof r.body?.error?.code === 'string' && typeof r.body?.error?.message === 'string';

async function sseEvents(path: string, token: string, until: (evs: string[]) => boolean, timeoutMs: number, during?: () => Promise<void>) {
  const ac = new AbortController();
  const evs: string[] = [];
  const res = await fetch(`${BASE}${path}?token=${encodeURIComponent(token)}`, { signal: ac.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const reading = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const m of dec.decode(value).matchAll(/^event: (.+)$/gm)) evs.push(m[1]);
        if (until(evs)) break;
      }
    } catch { /* aborted */ }
  })();
  if (during) await during();
  await reading;
  clearTimeout(timer);
  ac.abort();
  return { status: res.status, type: res.headers.get('content-type') ?? '', evs };
}

async function main() {
  console.log(`Contract check against ${BASE}\n`);
  check((await call('GET', '/docs/json')).status === 200, 'OpenAPI docs served at /docs');

  // ---- eval hook
  const near = { lat: 12.9716, lng: 77.5946 };
  const ar = await call('POST', '/api/eval/actors', { body: { riders: 3, restaurants: 1, customers: 2, near, rider_capacity: 2 } });
  const a = ar.body;
  check(ar.status < 300 && Array.isArray(a?.riders) && a.riders.length === 3 && a.riders.every((r: any) => r.id && r.token && r.capacity === 2)
    && a.restaurants?.[0]?.id && a.restaurants[0].token && a.customers?.length === 2 && a.customers[0].token,
    'POST /api/eval/actors returns {riders:[{id,token,capacity}], restaurants:[{id,token}], customers:[{id,token}]}', JSON.stringify(ar.body).slice(0, 200));
  if (ar.status >= 300) return;
  const [c1, c2] = a.customers;
  const [rest] = a.restaurants;
  const riders = a.riders as Array<{ id: string; token: string }>;

  // ---- auth + errors
  const noAuth = await call('GET', '/api/orders/00000000-0000-0000-0000-000000000000');
  check(noAuth.status === 401 && isErr(noAuth), 'M1 missing token → 401 in the error format');
  const wrongRole = await call('POST', '/api/orders', { token: riders[0].token, headers: { 'idempotency-key': 'x' }, body: { restaurant_id: rest.id } });
  check(wrongRole.status === 403 && isErr(wrongRole), 'M1 wrong role → 403');
  const invalid = await call('POST', `/api/riders/${riders[0].id}/location`, { token: riders[0].token, body: { lat: 999, lng: 'x' } });
  check(invalid.status === 400 && invalid.body.error.code === 'VALIDATION_ERROR', 'M1 invalid input → 400 VALIDATION_ERROR');

  // ---- orders + idempotency
  const noKey = await call('POST', '/api/orders', { token: c1.token, body: { restaurant_id: rest.id } });
  check(noKey.status === 400 && isErr(noKey), 'M2 order without Idempotency-Key → 400');
  const key = `cc-${Date.now()}`;
  const [o1, o1b] = await Promise.all([0, 1].map(() => call('POST', '/api/orders', { token: c1.token, headers: { 'idempotency-key': key }, body: { restaurant_id: rest.id } })));
  const order = o1.body;
  check(o1.status < 300 && o1b.status < 300 && order.id === o1b.body.id, 'M2 concurrent same Idempotency-Key → one order', `${o1.status}/${o1b.status}`);
  check(typeof order.id === 'string' && order.status === 'PLACED' && typeof order.total === 'number', 'Order JSON includes id, status, total');
  const got = await call('GET', `/api/orders/${order.id}`, { token: c1.token });
  check(got.status === 200 && got.body.id === order.id && 'status' in got.body && 'total' in got.body, 'GET /api/orders/:id');
  check((await call('GET', `/api/orders/${order.id}`, { token: c2.token })).status === 404, "M1 other customer can't read the order");
  const illegal = await call('POST', `/api/orders/${order.id}/status`, { token: rest.token, body: { status: 'READY' } });
  check(illegal.status === 409 && isErr(illegal), 'M2 illegal transition PLACED → READY rejected (409)');
  const unpaid = await call('POST', `/api/orders/${order.id}/status`, { token: rest.token, body: { status: 'ACCEPTED' } });
  check(unpaid.status === 409, 'M6 order cannot be accepted before payment');

  // ---- payment webhook
  const evt = JSON.stringify({ id: `evt_cc_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const forged = await call('POST', '/api/payments/webhook', { raw: evt, headers: { 'x-signature': sign(evt, undefined, 'whsec_wrong') } });
  check(forged.status >= 400 && forged.status < 500, 'M6 forged webhook rejected', String(forged.status));
  const stale = await call('POST', '/api/payments/webhook', { raw: evt, headers: { 'x-signature': sign(evt, Math.floor(Date.now() / 1000) - 3600) } });
  check(stale.status >= 400 && stale.status < 500, 'M6 old (replayed) timestamp rejected', String(stale.status));
  check((await call('GET', `/api/orders/${order.id}`, { token: c1.token })).body.payment_status === 'PENDING', 'M6 rejected webhooks changed nothing');
  const sig = sign(evt);
  const paid = await call('POST', '/api/payments/webhook', { raw: evt, headers: { 'x-signature': sig } });
  check(paid.status === 200, 'M6 valid signed webhook accepted', JSON.stringify(paid.body));
  const replay = await call('POST', '/api/payments/webhook', { raw: evt, headers: { 'x-signature': sig } });
  check(replay.status >= 400 && replay.status < 500, 'M6 identical replay rejected', String(replay.status));
  const afterPay = (await call('GET', `/api/orders/${order.id}`, { token: c1.token })).body;
  check(afterPay.payment_status === 'PAID' && afterPay.status === 'ACCEPTED', 'M6 order accepted after payment succeeds', `${afterPay.status}/${afterPay.payment_status}`);

  // ---- dispatch + tracking
  for (const r of riders) await call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: near.lat + 0.001, lng: near.lng } });
  const ready = await call('POST', `/api/orders/${order.id}/status`, { token: rest.token, body: { status: 'READY' } });
  check(ready.status === 200 && ready.body.status === 'READY', 'M2 restaurant marks READY');
  const t0 = Date.now();
  let offer: { offer_id: string; order_id: string } | undefined;
  let offeredRider: { id: string; token: string } | undefined;
  while (!offer && Date.now() - t0 < 10_000) {
    for (const r of riders) {
      const res = await call('GET', `/api/riders/${r.id}/offers`, { token: r.token });
      const f = res.body?.offers?.find((x: any) => x.order_id === order.id);
      if (f && f.offer_id) { offer = f; offeredRider = r; break; }
    }
    if (!offer) await sleep(200);
  }
  check(!!offer, `M4 offer appears in GET /api/riders/:id/offers as {offer_id, order_id} (${Date.now() - t0} ms)`);
  if (!offer || !offeredRider) return finish();

  const stream = sseEvents(`/api/orders/${order.id}/track`, c1.token, (evs) => evs.includes('location') && evs.filter((e) => e === 'eta').length >= 2 && evs.includes('status'), 15_000, async () => {
    await sleep(500);
    const [x, y] = await Promise.all([0, 1].map(() => call('POST', `/api/riders/${offeredRider!.id}/offers/${offer!.offer_id}/accept`, { token: offeredRider!.token })));
    check(x.status === 200 && y.status === 200 && [x, y].filter((r) => r.body.idempotent === false).length === 1, 'M4 accept (two concurrent taps → one assignment)');
    const other = riders.find((r) => r.id !== offeredRider!.id)!;
    const steal = await call('POST', `/api/riders/${other.id}/offers/${offer!.offer_id}/accept`, { token: other.token });
    check(steal.status >= 400, "M4 another rider can't accept that offer");
    await sleep(1200);
    await call('POST', `/api/riders/${offeredRider!.id}/location`, { token: offeredRider!.token, body: { lat: near.lat + 0.0005, lng: near.lng } });
  });
  const s = await stream;
  check(s.status === 200 && s.type.includes('text/event-stream'), 'M5 GET /api/orders/:id/track is SSE');
  check(s.evs.includes('snapshot') && s.evs.includes('status') && s.evs.includes('location') && s.evs.includes('eta'), 'M5 snapshot, status, location and eta events arrive', s.evs.join(','));
  const view = (await call('GET', `/api/orders/${order.id}`, { token: c1.token })).body;
  check(view.rider_id === offeredRider.id && typeof view.eta?.eta_seconds === 'number' && view.eta.eta_seconds > 0 && view.eta.eta_seconds < 3600, 'M5 order shows assigned rider and a sensible ETA', JSON.stringify(view.eta));

  const ask = await call('POST', '/api/support/ask', { token: c1.token, body: { question: 'Where is my order?', order_id: order.id } });
  check(ask.status === 200 && typeof ask.body.answer === 'string' && ask.body.status === view.status && ask.body.grounding?.tool_calls?.length > 0, 'M7 support answer grounded in the real status', ask.body.answer);
  const late = await call('POST', '/api/support/ask', { token: c1.token, body: { question: 'Why is my order late?', order_id: order.id } });
  check(late.status === 200 && typeof late.body.delay?.is_late === 'boolean', 'M7 "why is it late" returns a delay classification');

  check((await call('POST', `/api/orders/${order.id}/status`, { token: riders.find((r) => r.id !== offeredRider!.id)!.token, body: { status: 'PICKED_UP' } })).status === 403, 'M2 only the assigned rider can pick up');
  check((await call('POST', `/api/orders/${order.id}/status`, { token: offeredRider.token, body: { status: 'PICKED_UP' } })).body.status === 'PICKED_UP', 'M2 READY → PICKED_UP');
  check((await call('POST', `/api/orders/${order.id}/status`, { token: offeredRider.token, body: { status: 'DELIVERED' } })).body.status === 'DELIVERED', 'M2 PICKED_UP → DELIVERED');
  check((await call('POST', `/api/orders/${order.id}/status`, { token: rest.token, body: { status: 'CANCELLED' } })).status >= 400, 'M2 cannot cancel a delivered order');

  // ---- timeout → next rider, late accept rejected (real 30 s)
  if (!process.env.SKIP_TIMEOUT) {
    const k2 = `cc2-${Date.now()}`;
    const o2 = (await call('POST', '/api/orders', { token: c2.token, headers: { 'idempotency-key': k2 }, body: { restaurant_id: rest.id } })).body;
    const e2 = JSON.stringify({ id: `evt_cc2_${o2.id}`, type: 'payment.succeeded', data: { order_id: o2.id, amount: o2.total } });
    await call('POST', '/api/payments/webhook', { raw: e2, headers: { 'x-signature': sign(e2) } });
    await call('POST', `/api/orders/${o2.id}/status`, { token: rest.token, body: { status: 'READY' } });
    let first: any, firstRider: any;
    for (let i = 0; i < 50 && !first; i++) {
      for (const r of riders) {
        const f = (await call('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers?.find((x: any) => x.order_id === o2.id);
        if (f) { first = f; firstRider = r; break; }
      }
      await sleep(200);
    }
    console.log('      (waiting 32 s for the offer to time out…)');
    const keepAlive = setInterval(() => riders.forEach((r) => call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: near.lat + 0.001, lng: near.lng } })), 5000);
    await sleep(32_000);
    clearInterval(keepAlive);
    const lateAccept = await call('POST', `/api/riders/${firstRider.id}/offers/${first.offer_id}/accept`, { token: firstRider.token });
    check(lateAccept.status === 409 && lateAccept.body.error?.code === 'OFFER_EXPIRED', 'M4 accept after 30 s → 409 OFFER_EXPIRED', String(lateAccept.status));
    let moved = false;
    for (const r of riders.filter((x) => x.id !== firstRider.id)) {
      if ((await call('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers?.some((x: any) => x.order_id === o2.id)) moved = true;
    }
    check(moved, 'M4 after timeout the order moved to the next rider');
    // don't leave a READY order behind for the next run's riders to pick up
    await call('POST', `/api/orders/${o2.id}/status`, { token: rest.token, body: { status: 'CANCELLED' } });
  }
  return finish();
}

function finish() {
  const failed = results.filter(([ok]) => !ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
