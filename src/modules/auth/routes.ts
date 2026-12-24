import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Deps } from '../../deps.ts';
import { withTx } from '../../infra/db.ts';
import { authenticate, hashPassword, signToken, verifyPassword } from '../../lib/auth.ts';
import { errors } from '../../lib/errors.ts';
import { limitLogin } from '../../lib/rateLimit.ts';
import { zLat, zLng } from '../../lib/validate.ts';
import { seedRiderOnline } from '../../infra/redis.ts';

const Register = z.object({
  role: z.enum(['customer', 'restaurant', 'rider']),
  name: z.string().min(1).max(100),
  email: z.string().email().max(200),
  password: z.string().min(8).max(200),
  location: z.object({ lat: zLat, lng: zLng }).optional().describe('home (customer) or kitchen (restaurant) location'),
  capacity: z.number().int().min(1).max(10).optional().describe('riders only, default 2'),
  prep_minutes: z.number().int().min(1).max(180).optional().describe('restaurants only, default 12'),
});

export const authRoutes = (deps: Deps): FastifyPluginAsyncZod => async (app) => {
  app.post('/api/auth/register', { schema: { tags: ['auth'], security: [], body: Register, summary: 'Create a customer, restaurant or rider account' } }, async (req, reply) => {
    const b = req.body;
    if (b.role === 'restaurant' && !b.location) throw errors.badRequest('VALIDATION_ERROR', 'restaurants need a location');
    const id = await withTx(deps.db, async (tx) => {
      const exists = await tx.query(`SELECT 1 FROM users WHERE email = $1`, [b.email.toLowerCase()]);
      if (exists.rowCount) throw errors.conflict('EMAIL_TAKEN', 'An account with this email already exists');
      const u = await tx.query<{ id: string }>(`INSERT INTO users (role, name, email, password_hash) VALUES ($1,$2,$3,$4) RETURNING id`, [
        b.role, b.name, b.email.toLowerCase(), hashPassword(b.password),
      ]);
      const uid = u.rows[0].id;
      if (b.role === 'customer') await tx.query(`INSERT INTO customers (id, lat, lng) VALUES ($1,$2,$3)`, [uid, b.location?.lat ?? null, b.location?.lng ?? null]);
      if (b.role === 'rider') await tx.query(`INSERT INTO riders (id, capacity) VALUES ($1,$2)`, [uid, b.capacity ?? 2]);
      if (b.role === 'restaurant') {
        await tx.query(`INSERT INTO restaurants (id, name, lat, lng, prep_minutes) VALUES ($1,$2,$3,$4,$5)`, [uid, b.name, b.location!.lat, b.location!.lng, b.prep_minutes ?? 12]);
        await tx.query(`INSERT INTO menu_items (restaurant_id, name, price_cents) VALUES ($1,'House special',1299),($1,'Side salad',499)`, [uid]);
      }
      return uid;
    });
    if (b.role === 'rider' && b.location) await seedRiderOnline(deps.redis, id, b.location.lat, b.location.lng);
    return reply.status(201).send({ id, role: b.role, token: signToken({ id, role: b.role }) });
  });

  app.post('/api/auth/login', {
    schema: { tags: ['auth'], security: [], body: z.object({ email: z.string().email(), password: z.string().min(1) }), summary: 'Exchange email + password for a JWT' },
  }, async (req) => {
    await limitLogin(deps.redis, req.body.email.toLowerCase());
    const { rows } = await deps.db.query<{ id: string; role: any; password_hash: string | null }>(
      `SELECT id, role, password_hash FROM users WHERE email = $1`,
      [req.body.email.toLowerCase()],
    );
    const u = rows[0];
    if (!u || !verifyPassword(req.body.password, u.password_hash)) throw errors.unauthorized('Invalid email or password');
    return { id: u.id, role: u.role, token: signToken({ id: u.id, role: u.role }) };
  });

  app.get('/api/auth/me', { schema: { tags: ['auth'], summary: 'Who am I' } }, async (req) => {
    const p = authenticate(req);
    const { rows } = await deps.db.query(`SELECT id, role, name, email, created_at FROM users WHERE id = $1`, [p.id]);
    if (!rows[0]) throw errors.unauthorized('Account no longer exists');
    return rows[0];
  });
};
