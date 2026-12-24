import type { Deps } from '../../deps.ts';
import { keys, recordPing } from '../../infra/redis.ts';
import { computeEta } from '../tracking/eta.ts';
import type { Db } from '../../infra/db.ts';
import { config } from '../../config.ts';

/**
 * Location ingestion hot path. Per ping:
 *   1 Redis round trip (Lua: GEOADD + ZADD last-seen + HSET + SMEMBERS active orders)
 *   1 pipelined HGETALL per active order (≤ capacity, usually 0-2)
 *   1 PUBLISH per active order
 * and ZERO Postgres statements. Positions reach Postgres via PositionFlusher, batched.
 */
export async function ingestPing(deps: Deps, flusher: PositionFlusher | null, riderId: string, lat: number, lng: number, ts?: number) {
  const res = await recordPing(deps.redis, riderId, lat, lng, ts);
  if (!res.accepted) return { accepted: false, reason: 'STALE_PING', online: res.wasOnline };
  flusher?.record(riderId, lat, lng);

  if (res.activeOrderIds.length) {
    const pipe = deps.redis.pipeline();
    for (const id of res.activeOrderIds) pipe.hgetall(keys.orderRoute(id));
    const routes = (await pipe.exec()) ?? [];
    const now = Date.now();
    await Promise.all(
      res.activeOrderIds.map((orderId, i) => {
        const route = routes[i]?.[1] as Record<string, string> | undefined;
        if (!route || !route.status) return null;
        const eta = computeEta({
          status: route.status,
          riderAssigned: true,
          pickup: { lat: Number(route.plat), lng: Number(route.plng) },
          dropoff: { lat: Number(route.dlat), lng: Number(route.dlng) },
          rider: { lat, lng },
          riderSpeedMps: res.speedMps,
          now,
        });
        return Promise.all([
          deps.bus.publishOrder(orderId, 'location', { rider_id: riderId, lat, lng, at: new Date(now).toISOString(), speed_kmh: Math.round(res.speedMps * 36) / 10 }),
          deps.bus.publishOrder(orderId, 'eta', eta),
        ]);
      }),
    );
  }
  return { accepted: true, online: true, came_online: !res.wasOnline, active_orders: res.activeOrderIds.length };
}

/**
 * Buffers the latest position per rider in memory and writes them to Postgres in ONE
 * statement every POSITION_FLUSH_MS. 5,000 riders pinging every 5 s = 1,000 pings/s, but
 * Postgres sees one upsert of ≤5,000 rows every 10 s.
 */
export class PositionFlusher {
  private buf = new Map<string, { lat: number; lng: number; at: Date }>();
  private timer: NodeJS.Timeout | null = null;
  private db: Db;
  constructor(db: Db) {
    this.db = db;
  }
  record(riderId: string, lat: number, lng: number): void {
    this.buf.set(riderId, { lat, lng, at: new Date() });
  }
  start(): void {
    this.timer = setInterval(() => this.flush().catch((e) => console.error('[positions] flush failed', e.message)), config.riders.positionFlushMs);
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.flush().catch(() => {});
  }
  async flush(): Promise<number> {
    if (this.buf.size === 0) return 0;
    const entries = [...this.buf.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    this.buf.clear();
    await this.db.query(
      `INSERT INTO rider_positions (rider_id, lat, lng, online, updated_at)
       SELECT u.* FROM unnest($1::uuid[], $2::float8[], $3::float8[], $4::bool[], $5::timestamptz[]) AS u(rider_id, lat, lng, online, updated_at)
       WHERE EXISTS (SELECT 1 FROM riders r WHERE r.id = u.rider_id)
       ON CONFLICT (rider_id) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, online = true, updated_at = EXCLUDED.updated_at
       WHERE rider_positions.updated_at < EXCLUDED.updated_at`,
      [entries.map((e) => e[0]), entries.map((e) => e[1].lat), entries.map((e) => e[1].lng), entries.map(() => true), entries.map((e) => e[1].at)],
    );
    return entries.length;
  }
}
