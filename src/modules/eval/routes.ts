import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { Deps } from '../../deps.ts';
import { withTx } from '../../infra/db.ts';
import { config } from '../../config.ts';
import { signToken } from '../../lib/auth.ts';
import { randomPointNear } from '../../lib/geo.ts';
import { keys } from '../../infra/redis.ts';
import { zLat, zLng } from '../../lib/validate.ts';

/**
 * Test hooks for the automated evaluation. Disabled unless EVAL_HOOKS_ENABLED=true
 * (then they 404 like any unknown route).
 */
const Actors = z.object({
  riders: z.coerce.number().int().min(0).max(2000).default(0),
  restaurants: z.coerce.number().int().min(0).max(500).default(0),
  customers: z.coerce.number().int().min(0).max(5000).default(0),
  near: z.object({ lat: zLat, lng: zLng }).default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.coerce.number().int().min(1).max(10).default(2),
});

const MENU = [
  ['Margherita pizza', 899],
  ['Paneer tikka bowl', 749],
  ['Chicken biryani', 1099],
  ['Veg burger', 549],
  ['Masala fries', 299],
] as const;

export const evalRoutes = (deps: Deps): FastifyPluginAsyncZod => async (app) => {
  app.post('/api/eval/actors', {
    schema: {
      tags: ['eval'],
      security: [],
      summary: 'Create test actors near a point (EVAL_HOOKS_ENABLED only)',
      description: 'Riders are placed within 1.5 km and start online at that position; restaurants within 1 km; customers within 3 km.',
      body: Actors,
    },
  }, async (req, reply) => {
    if (!config.evalHooksEnabled) return reply.callNotFound();
    const b = req.body;
    const center = b.near;
    const riders = Array.from({ length: b.riders }, (_, i) => ({ id: randomUUID(), name: `Rider ${i + 1}`, ...randomPointNear(center, 1500) }));
    const restaurants = Array.from({ length: b.restaurants }, (_, i) => ({ id: randomUUID(), name: `Restaurant ${i + 1}`, ...randomPointNear(center, 1000) }));
    const customers = Array.from({ length: b.customers }, (_, i) => ({ id: randomUUID(), name: `Customer ${i + 1}`, ...randomPointNear(center, 3000) }));

    await withTx(deps.db, async (tx) => {
      const all = [
        ...riders.map((r) => ({ ...r, role: 'rider' })),
        ...restaurants.map((r) => ({ ...r, role: 'restaurant' })),
        ...customers.map((r) => ({ ...r, role: 'customer' })),
      ];
      if (all.length) {
        await tx.query(`INSERT INTO users (id, role, name) SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[])`, [
          all.map((a) => a.id), all.map((a) => a.role), all.map((a) => a.name),
        ]);
      }
      if (riders.length) {
        await tx.query(`INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2`, [riders.map((r) => r.id), b.rider_capacity]);
      }
      if (restaurants.length) {
        await tx.query(
          `INSERT INTO restaurants (id, name, lat, lng) SELECT * FROM unnest($1::uuid[], $2::text[], $3::float8[], $4::float8[])`,
          [restaurants.map((r) => r.id), restaurants.map((r) => r.name), restaurants.map((r) => r.lat), restaurants.map((r) => r.lng)],
        );
        const rid: string[] = [], nm: string[] = [], pr: number[] = [];
        for (const r of restaurants) for (const [n, p] of MENU) { rid.push(r.id); nm.push(n); pr.push(p); }
        await tx.query(`INSERT INTO menu_items (restaurant_id, name, price_cents) SELECT * FROM unnest($1::uuid[], $2::text[], $3::int[])`, [rid, nm, pr]);
      }
      if (customers.length) {
        await tx.query(`INSERT INTO customers (id, lat, lng) SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[])`, [
          customers.map((c) => c.id), customers.map((c) => c.lat), customers.map((c) => c.lng),
        ]);
      }
    });

    if (riders.length) {
      // Riders start online at their seeded position (as if they had just pinged).
      const now = Date.now();
      const m = deps.redis.multi();
      for (const r of riders) {
        m.geoadd(keys.geo, r.lng, r.lat, r.id);
        m.zadd(keys.seen, now, r.id);
        m.hset(keys.riderLoc(r.id), 'lat', String(r.lat), 'lng', String(r.lng), 'ts', String(now));
      }
      await m.exec();
    }

    return reply.status(201).send({
      riders: riders.map((r) => ({ id: r.id, token: signToken({ id: r.id, role: 'rider' }), capacity: b.rider_capacity, location: { lat: r.lat, lng: r.lng } })),
      restaurants: restaurants.map((r) => ({ id: r.id, token: signToken({ id: r.id, role: 'restaurant' }), location: { lat: r.lat, lng: r.lng } })),
      customers: customers.map((c) => ({ id: c.id, token: signToken({ id: c.id, role: 'customer' }), location: { lat: c.lat, lng: c.lng } })),
    });
  });

  app.post('/api/eval/admin-token', {
    schema: { tags: ['eval'], security: [], summary: 'Get an admin token (EVAL_HOOKS_ENABLED only)' },
  }, async (_req, reply) => {
    if (!config.evalHooksEnabled) return reply.callNotFound();
    const { rows } = await deps.db.query<{ id: string }>(
      `INSERT INTO users (role, name, email) VALUES ('admin', 'Eval admin', 'eval-admin@tomato.local')
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    );
    return { id: rows[0].id, token: signToken({ id: rows[0].id, role: 'admin' }) };
  });
};
