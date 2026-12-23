import jwt from 'jsonwebtoken';
import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { config } from '../config.ts';
import { errors } from './errors.ts';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Principal {
  id: string;
  role: Role;
}

export function signToken(p: Principal, ttlSeconds = config.jwtTtlSeconds): string {
  return jwt.sign({ role: p.role }, config.jwtSecret, {
    subject: p.id,
    expiresIn: ttlSeconds,
    algorithm: 'HS256',
    issuer: 'tomato',
  });
}

export function verifyToken(token: string): Principal {
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'], issuer: 'tomato' }) as jwt.JwtPayload;
    const role = payload.role as Role;
    if (!payload.sub || !['customer', 'restaurant', 'rider', 'admin'].includes(role)) throw new Error('bad claims');
    return { id: payload.sub, role };
  } catch {
    throw errors.unauthorized('Invalid or expired token');
  }
}

/** Bearer header, or ?token= (EventSource cannot set headers). */
export function extractToken(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  if (h && /^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  const q = (req.query as Record<string, unknown> | undefined)?.token;
  return typeof q === 'string' && q ? q : undefined;
}

export function authenticate(req: FastifyRequest): Principal {
  const token = extractToken(req);
  if (!token) throw errors.unauthorized();
  return verifyToken(token);
}

export function requireRole(p: Principal, ...roles: Role[]): void {
  if (!roles.includes(p.role)) {
    throw errors.forbidden(`This action requires role: ${roles.join(' or ')}`);
  }
}

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(pw: string, stored: string | null): boolean {
  if (!stored) return false;
  const [scheme, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const hash = scryptSync(pw, Buffer.from(saltHex, 'hex'), 32);
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === hash.length && timingSafeEqual(hash, expected);
}
