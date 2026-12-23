import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Deps } from '../../deps.ts';
import { authenticate, type Principal } from '../../lib/auth.ts';
import { errors } from '../../lib/errors.ts';
import { parseOr400, zLat, zLng } from '../../lib/validate.ts';
import { getLastSeen, getRiderLoc, keys } from '../../infra/redis.ts';
import { config } from '../../config.ts';
import { acceptOffer, listOffers, rejectOffer } from '../dispatch/service.ts';
import { ingestPing, type PositionFlusher } from './location.ts';
import { openSse } from '../tracking/sse.ts';

const RiderParams = z.object({ id: z.string().min(1).max(64) });
const OfferParams = z.object({ id: z.string().min(1).max(64), offerId: z.string().min(1).max(64) });

function assertSelfOrAdmin(p: Principal, riderId: string) {
  if (p.role === 'admin') return;
  if (p.role !== 'rider') throw errors.forbidden('Rider endpoints require a rider token');
  if (p.id !== riderId) throw errors.forbidden('You can only act as yourself');
}

const Ping = z.object({
  lat: zLat.describe('latitude (also accepted: latitude)'),
  lng: zLng.describe('longitude (also accepted: lon, lng, longitude)'),
  ts: z.union([z.number(), z.string()]).optional().describe('client timestamp (ms or ISO); out-of-order pings are ignored'),
  heading: z.number().optional(),
  speed: z.number().optional(),
  accuracy: z.number().optional(),
}).passthrough();

function parseTs(ts: number | string | undefined): number | undefined {
  if (ts === undefined) return undefined;
  const n = typeof ts === 'number' ? ts : /^\d+$/.test(ts) ? Number(ts) : Date.parse(ts);
  if (!Number.isFinite(n)) return undefined;
  const ms = n < 1e12 ? n * 1000 : n; // seconds → ms
  // Never trust a client clock that's in the future (would block later pings).
  return Math.min(ms, Date.now());
}

export const riderRoutes = (deps: Deps, flusher: PositionFlusher | null): FastifyPluginAsyncZod => async (app) => {
  app.post('/api/riders/:id/location', {
    schema: {
      tags: ['riders'],
      summary: 'Location ping (every ~5 s). Redis-only hot path; 60 s of silence = offline.',
      params: RiderParams,
      body: Ping,
    },
    // Ping documents the body; it is validated after alias normalization below.
    validatorCompiler: () => (data: unknown) => ({ value: data }),
  }, async (req, reply) => {
    const p = authenticate(req);
    assertSelfOrAdmin(p, req.params.id);
    const raw: any = req.body && typeof req.body === 'object' ? req.body : {};
    const body = parseOr400(Ping, {
      ...raw,
      lat: raw.lat ?? raw.latitude,
      lng: raw.lng ?? raw.lon ?? raw.longitude,
      ts: raw.ts ?? raw.timestamp,
    });
    if (p.role === 'admin') {
      const exists = await deps.db.query(`SELECT 1 FROM riders WHERE id::text = $1`, [req.params.id]);
      if (!exists.rowCount) throw errors.notFound('rider');
    }
    const r = await ingestPing(deps, flusher, req.params.id, body.lat, body.lng, parseTs(body.ts));
    return reply.status(202).send(r);
  });

  app.get('/api/riders/:id/offers', { schema: { tags: ['riders'], summary: 'Open offers for this rider', params: RiderParams } }, async (req) => {
    const p = authenticate(req);
    assertSelfOrAdmin(p, req.params.id);
    return { offers: await listOffers(deps, req.params.id) };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    schema: {
      tags: ['riders'],
      summary: 'Accept an offer (within 30 s). Idempotent. Late → 409 OFFER_EXPIRED.',
      params: OfferParams,
    },
  }, async (req) => acceptOffer(deps, authenticate(req), req.params.id, req.params.offerId));

  app.post('/api/riders/:id/offers/:offerId/reject', {
    schema: { tags: ['riders'], summary: 'Decline an offer; the order moves to the next rider immediately', params: OfferParams },
  }, async (req) => rejectOffer(deps, authenticate(req), req.params.id, req.params.offerId));

  app.get('/api/riders/:id', { schema: { tags: ['riders'], summary: 'Rider state: capacity, load, online, position', params: RiderParams } }, async (req) => {
    const p = authenticate(req);
    assertSelfOrAdmin(p, req.params.id);
    const { rows } = await deps.db.query(`SELECT id, capacity, active_count, reserved_count FROM riders WHERE id::text = $1`, [req.params.id]);
    if (!rows[0]) throw errors.notFound('rider');
    const [loc, seen, active] = await Promise.all([
      getRiderLoc(deps.redis, req.params.id),
      getLastSeen(deps.redis, req.params.id),
      deps.db.query(`SELECT id, status FROM orders WHERE rider_id = $1 AND status IN ('READY','PICKED_UP')`, [req.params.id]),
    ]);
    return {
      ...rows[0],
      online: seen !== null && Date.now() - seen < config.riders.offlineAfterSeconds * 1000,
      last_seen_at: seen ? new Date(seen).toISOString() : null,
      location: loc ? { lat: loc.lat, lng: loc.lng, speed_kmh: loc.speedMps ? Math.round(loc.speedMps * 36) / 10 : null } : null,
      active_orders: active.rows,
    };
  });

  app.get('/api/riders/:id/stream', {
    schema: { tags: ['riders'], summary: 'SSE stream of offers for a rider (`offer`, `offer_expired`)', params: RiderParams, querystring: z.object({ token: z.string().optional() }) },
  }, async (req, reply) => {
    const p = authenticate(req);
    assertSelfOrAdmin(p, req.params.id);
    const offers = await listOffers(deps, req.params.id);
    await openSse(req, reply, deps.bus, keys.riderChannel(req.params.id), offers.map((o) => ({ event: 'offer', data: o })));
  });
};
