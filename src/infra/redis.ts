import { Redis } from 'ioredis';
import { config } from '../config.ts';

export type RedisClient = Redis;

export function createRedis(url = config.redisUrl): Redis {
  const r = new Redis(url, { maxRetriesPerRequest: 3, enableAutoPipelining: true, lazyConnect: false });
  r.on('error', (e: Error) => console.error('[redis]', e.message));
  return r;
}

const P = config.redisPrefix;

/** Every Redis key and channel the app uses, in one place. */
export const keys = {
  geo: `${P}riders:geo`, // GEO set of online riders
  seen: `${P}riders:seen`, // ZSET rider -> last ping (server ms)
  riderLoc: (id: string) => `${P}rider:${id}:loc`, // HASH lat,lng,ts,speed
  riderOrders: (id: string) => `${P}rider:${id}:orders`, // SET of active order ids
  orderRoute: (id: string) => `${P}order:${id}:route`, // HASH used for ETA without touching Postgres
  rate: (bucket: string) => `${P}rl:${bucket}`,
  orderChannel: (id: string) => `${P}ch:order:${id}`,
  riderChannel: (id: string) => `${P}ch:rider:${id}`,
};

/**
 * Location ping, atomically:
 *   - reject out-of-order pings. Client timestamps are only compared with earlier CLIENT timestamps
 *     (cts), never with our clock, so a phone with a slow clock isn't ignored. A jump back of more
 *     than 60 s means the phone's clock was corrected, so it is accepted.
 *   - update GEO index, last-seen ZSET (server clock) and the location hash
 *   - maintain an EWMA of observed speed (m/s), only while actually moving
 *   - return the rider's active order ids so the caller can publish to them
 * One round trip, no Postgres.
 */
const PING_LUA = `
local geo, seen, loc, orders = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local id = ARGV[1]
local lat, lng = tonumber(ARGV[2]), tonumber(ARGV[3])
local ts = tonumber(ARGV[4])
local defSpeed, minSpeed, maxSpeed = tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7])
local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
if ts ~= nil and ts <= 0 then ts = nil end

local prev = redis.call('HMGET', loc, 'lat', 'lng', 'ts', 'speed', 'cts')
local speed = tonumber(prev[4]) or defSpeed
if prev[3] then
  local cts = tonumber(prev[5])
  if ts and cts and ts < cts and cts - ts <= 60000 then
    return {0, tostring(speed), redis.call('ZSCORE', seen, id) and 1 or 0}
  end
  local dt = (nowMs - tonumber(prev[3])) / 1000
  if ts and cts and ts >= cts then dt = (ts - cts) / 1000 end
  if dt >= 1 and dt <= 120 then
    local rad = math.pi / 180
    local plat, plng = tonumber(prev[1]), tonumber(prev[2])
    local dLat, dLng = (lat - plat) * rad, (lng - plng) * rad
    local a = math.sin(dLat/2)^2 + math.cos(plat*rad) * math.cos(lat*rad) * math.sin(dLng/2)^2
    local d = 2 * 6371000 * math.asin(math.min(1, math.sqrt(a)))
    local inst = d / dt
    if inst > 0.5 then
      if inst > maxSpeed then inst = maxSpeed end
      if inst < minSpeed then inst = minSpeed end
      speed = 0.3 * inst + 0.7 * speed
    end
  end
end

redis.call('GEOADD', geo, lng, lat, id)
local wasOnline = redis.call('ZSCORE', seen, id)
redis.call('ZADD', seen, nowMs, id)
redis.call('HSET', loc, 'lat', ARGV[2], 'lng', ARGV[3], 'ts', nowMs, 'speed', tostring(speed))
if ts then redis.call('HSET', loc, 'cts', ts) end
redis.call('EXPIRE', loc, 86400)
local res = {1, tostring(speed), wasOnline and 1 or 0}
local ids = redis.call('SMEMBERS', orders)
for i = 1, #ids do res[#res + 1] = ids[i] end
return res
`;

export interface PingResult {
  accepted: boolean;
  speedMps: number;
  wasOnline: boolean;
  activeOrderIds: string[];
}

export async function recordPing(
  redis: Redis,
  riderId: string,
  lat: number,
  lng: number,
  clientTsMs: number | undefined,
): Promise<PingResult> {
  const kmh = (v: number) => v / 3.6;
  const res = (await redis.eval(
    PING_LUA,
    4,
    keys.geo,
    keys.seen,
    keys.riderLoc(riderId),
    keys.riderOrders(riderId),
    riderId,
    String(lat),
    String(lng),
    String(clientTsMs ?? 0),
    String(kmh(config.eta.defaultSpeedKmh)),
    String(kmh(8)),
    String(kmh(45)),
  )) as [number, string, number, ...string[]];
  const [ok, speed, was, ...ids] = res;
  return { accepted: ok === 1, speedMps: Number(speed), wasOnline: was === 1, activeOrderIds: ids };
}

/** Seed a rider as online at a position (used when actors are created for evaluation). */
export async function seedRiderOnline(redis: Redis, riderId: string, lat: number, lng: number): Promise<void> {
  const now = Date.now();
  await redis
    .multi()
    .geoadd(keys.geo, lng, lat, riderId)
    .zadd(keys.seen, now, riderId)
    .hset(keys.riderLoc(riderId), 'lat', String(lat), 'lng', String(lng), 'ts', String(now))
    .exec();
}

export interface RiderLoc {
  lat: number;
  lng: number;
  ts: number;
  speedMps: number | null;
}

export async function getRiderLoc(redis: Redis, riderId: string): Promise<RiderLoc | null> {
  const h = await redis.hgetall(keys.riderLoc(riderId));
  if (!h.lat) return null;
  return { lat: Number(h.lat), lng: Number(h.lng), ts: Number(h.ts), speedMps: h.speed ? Number(h.speed) : null };
}

export async function getLastSeen(redis: Redis, riderId: string): Promise<number | null> {
  const s = await redis.zscore(keys.seen, riderId);
  return s === null ? null : Number(s);
}
