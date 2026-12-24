import type { FastifyRequest, FastifyReply } from 'fastify';
import type { Redis } from 'ioredis';
import { config } from '../config.ts';
import { keys } from '../infra/redis.ts';
import { AppError } from './errors.ts';
import { extractToken, verifyToken } from './auth.ts';

/**
 * Redis fixed-window rate limiting (per principal, else per IP), per route class.
 * Shared across instances. Responds 429 RATE_LIMITED with Retry-After.
 * Location pings get their own budget: a rider at 1 ping/5 s uses 12 of 600/min.
 */
function classify(url: string, method: string): { cls: string; limit: number } | null {
  if (url.startsWith('/docs') || url === '/health' || url.startsWith('/api/eval/') || url.endsWith('/track') || url.endsWith('/stream')) return null;
  if (url === '/api/payments/webhook') return null; // authenticated by signature; provider retries must not be throttled
  if (method === 'POST' && /^\/api\/riders\/[^/]+\/location$/.test(url)) return { cls: 'loc', limit: config.rateLimit.locationPerMinute };
  if (url.startsWith('/api/support/')) return { cls: 'support', limit: config.rateLimit.supportPerMinute };
  if (url.startsWith('/api/auth/')) return { cls: 'auth', limit: 60 };
  return { cls: 'api', limit: config.rateLimit.defaultPerMinute };
}

/** Caps password guesses against one account, however many IPs they come from. */
export async function limitLogin(redis: Redis, email: string): Promise<void> {
  if (!config.rateLimit.enabled) return;
  const key = keys.rate(`login:${email}:${Math.floor(Date.now() / 60_000)}`);
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, 65);
  if (count > config.rateLimit.loginPerMinute) throw new AppError(429, 'RATE_LIMITED', 'Too many login attempts for this account; retry in a minute');
}

export function rateLimitHook(redis: Redis) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!config.rateLimit.enabled) return;
    const url = req.url.split('?')[0];
    const c = classify(url, req.method);
    if (!c) return;
    let who = `ip:${req.ip}`;
    const tok = extractToken(req);
    if (tok) {
      try {
        who = `u:${verifyToken(tok).id}`;
      } catch {
        /* auth fails later with 401; limit by IP */
      }
    }
    const windowS = 60;
    const bucket = Math.floor(Date.now() / 1000 / windowS);
    const key = keys.rate(`${c.cls}:${who}:${bucket}`);
    const [[, count]] = (await redis.multi().incr(key).expire(key, windowS + 5).exec()) as [[null, number], [null, number]];
    reply.header('X-RateLimit-Limit', c.limit);
    reply.header('X-RateLimit-Remaining', Math.max(0, c.limit - count));
    if (count > c.limit) {
      const retry = windowS - (Math.floor(Date.now() / 1000) % windowS);
      reply.header('Retry-After', retry);
      return reply.status(429).send({ error: { code: 'RATE_LIMITED', message: `Too many requests; retry in ${retry}s` }, request_id: req.id });
    }
  };
}
