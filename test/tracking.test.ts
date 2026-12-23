import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { actors, moveRider, readyOrder, setStatus, setup, waitForOffer, type Actors, type Ctx } from './helpers.ts';
import { computeEta } from '../src/modules/tracking/eta.ts';

let ctx: Ctx;
let a: Actors;
let base: string;
beforeAll(async () => {
  ctx = await setup('all');
  a = await actors(ctx, { riders: 1, restaurants: 1, customers: 2 });
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = ctx.app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});
afterAll(() => ctx.rt.stop());

interface SseEvent {
  event: string;
  data: any;
}

/** Minimal SSE client over fetch. */
async function openStream(url: string) {
  const ac = new AbortController();
  const res = await fetch(url, { signal: ac.signal });
  const events: SseEvent[] = [];
  const waiters: Array<() => void> = [];
  (async () => {
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(chunk)?.[1];
          const data = /^data: (.*)$/m.exec(chunk)?.[1];
          if (ev && data) {
            events.push({ event: ev, data: JSON.parse(data) });
            waiters.splice(0).forEach((w) => w());
          }
        }
      }
    } catch {
      /* aborted */
    }
  })();
  const next = async (pred: (e: SseEvent) => boolean, timeoutMs = 5000): Promise<SseEvent> => {
    const end = Date.now() + timeoutMs;
    let seen = 0;
    for (;;) {
      for (; seen < events.length; seen++) if (pred(events[seen])) return events[seen];
      if (Date.now() > end) throw new Error(`no matching SSE event; got ${events.map((e) => e.event).join(',')}`);
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 100);
      });
    }
  };
  return { res, events, next, close: () => ac.abort() };
}

describe('live tracking over SSE', () => {
  it('streams snapshot, status, rider location and an updating ETA', async () => {
    const [rider] = a.riders;
    const [c] = a.customers;
    const rest = a.restaurants[0].location!;
    await moveRider(ctx, rider, rest.lat + 0.01, rest.lng);
    const o = await readyOrder(ctx, c, a.restaurants[0], { delivery_location: { lat: rest.lat - 0.02, lng: rest.lng } });

    const s = await openStream(`${base}/api/orders/${o.id}/track?token=${c.token}`);
    expect(s.res.status).toBe(200);
    expect(s.res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const snap = await s.next((e) => e.event === 'snapshot');
    expect(snap.data).toMatchObject({ id: o.id, status: 'READY' });

    const { offer } = await waitForOffer(ctx, [rider], o.id);
    await ctx.api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
    const assigned = await s.next((e) => e.event === 'status' && e.data.rider?.id === rider.id);
    expect(assigned.data.dispatch.state).toBe('ASSIGNED');

    // rider moves toward the restaurant → location + ETA events, ETA shrinks
    await new Promise((r) => setTimeout(r, 1100));
    await moveRider(ctx, rider, rest.lat + 0.008, rest.lng);
    const loc1 = await s.next((e) => e.event === 'location' && Math.abs(e.data.lat - (rest.lat + 0.008)) < 1e-9);
    expect(loc1.data).toMatchObject({ rider_id: rider.id, lng: rest.lng });
    const eta1 = await s.next((e) => e.event === 'eta' && e.data.phase === 'RIDER_TO_RESTAURANT');
    await new Promise((r) => setTimeout(r, 1100));
    await moveRider(ctx, rider, rest.lat + 0.002, rest.lng);
    const eta2 = await s.next((e) => e.event === 'eta' && e.data.phase === 'RIDER_TO_RESTAURANT' && e.data.eta_seconds < eta1.data.eta_seconds);
    expect(eta2.data.distance_remaining_m).toBeLessThan(eta1.data.distance_remaining_m);

    await setStatus(ctx, rider.token, o.id, 'PICKED_UP');
    const picked = await s.next((e) => e.event === 'status' && e.data.status === 'PICKED_UP');
    expect(picked.data.eta.phase).toBe('RIDER_TO_CUSTOMER');
    await new Promise((r) => setTimeout(r, 1100));
    await moveRider(ctx, rider, rest.lat - 0.01, rest.lng);
    const eta3 = await s.next((e) => e.event === 'eta' && e.data.phase === 'RIDER_TO_CUSTOMER' && e.data.distance_remaining_m < 1300);
    expect(eta3.data.eta_seconds).toBeGreaterThan(0);
    expect(eta3.data.eta_seconds).toBeLessThan(15 * 60); // ~1.1 km at city speed: minutes, not hours

    await setStatus(ctx, rider.token, o.id, 'DELIVERED');
    const done = await s.next((e) => e.event === 'status' && e.data.status === 'DELIVERED');
    expect(done.data.eta.eta_seconds).toBe(0);
    s.close();
  });

  it('rejects other customers and missing tokens', async () => {
    const o = await readyOrder(ctx, a.customers[0], a.restaurants[0]);
    const r1 = await fetch(`${base}/api/orders/${o.id}/track?token=${a.customers[1].token}`);
    expect(r1.status).toBe(404);
    const r2 = await fetch(`${base}/api/orders/${o.id}/track`);
    expect(r2.status).toBe(401);
    expect((await r2.json()).error.code).toBe('UNAUTHORIZED');
  });

  it('ignores out-of-order pings', async () => {
    const [rider] = a.riders;
    const now = Date.now();
    await ctx.api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: 12.9, lng: 77.5, ts: now } });
    const stale = await ctx.api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: 13.5, lng: 78, ts: now - 10_000 } });
    expect(stale.status).toBe(202);
    expect(stale.body).toMatchObject({ accepted: false, reason: 'STALE_PING' });
    const st = await ctx.api('GET', `/api/riders/${rider.id}`, { token: rider.token });
    expect(st.body.location.lat).toBeCloseTo(12.9);
  });

  it('accepts latitude/longitude pings and validates them', async () => {
    const [rider] = a.riders;
    const ok = await ctx.api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { latitude: 12.9, longitude: 77.5 } });
    expect(ok.status).toBe(202);
    const bad = await ctx.api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: 'x' } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    const ghost = await ctx.api('POST', `/api/riders/00000000-0000-0000-0000-000000000000/location`, { token: ctx.adminToken, body: { lat: 1, lng: 1 } });
    expect(ghost.status).toBe(404);
  });

  it('flushes positions to Postgres in batches', async () => {
    const n = await ctx.rt.flusher.flush();
    expect(n).toBeGreaterThanOrEqual(0);
    const { rows } = await ctx.rt.deps.db.query(`SELECT lat FROM rider_positions WHERE rider_id = $1`, [a.riders[0].id]);
    expect(rows[0]?.lat).toBeCloseTo(12.9);
  });
});

describe('ETA model', () => {
  const pickup = { lat: 12.97, lng: 77.59 };
  const dropoff = { lat: 12.97 + 0.03, lng: 77.59 }; // ~3.3 km
  it('is sensible by phase', () => {
    const preparing = computeEta({ status: 'ACCEPTED', paymentStatus: 'PAID', riderAssigned: false, pickup, dropoff, prepMinutes: 12, acceptedAt: new Date() });
    expect(preparing.phase).toBe('PREPARING');
    expect(preparing.eta_seconds! / 60).toBeGreaterThan(20);
    expect(preparing.eta_seconds! / 60).toBeLessThan(40);
    const inTransit = computeEta({ status: 'PICKED_UP', riderAssigned: true, pickup, dropoff, rider: { lat: 12.99, lng: 77.59 }, riderSpeedMps: 20 / 3.6 });
    // ~1.1 km * 1.35 road factor at 20 km/h ≈ 4.5 min + 1 min handover
    expect(inTransit.eta_seconds! / 60).toBeGreaterThan(4);
    expect(inTransit.eta_seconds! / 60).toBeLessThan(7);
    const faster = computeEta({ status: 'PICKED_UP', riderAssigned: true, pickup, dropoff, rider: { lat: 12.99, lng: 77.59 }, riderSpeedMps: 35 / 3.6 });
    expect(faster.eta_seconds!).toBeLessThan(inTransit.eta_seconds!);
  });
});
