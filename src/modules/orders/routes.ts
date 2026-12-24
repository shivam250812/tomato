import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Deps } from '../../deps.ts';
import { authenticate } from '../../lib/auth.ts';
import { errors } from '../../lib/errors.ts';
import { IdParams, parseOr400, zLat, zLng, zNum } from '../../lib/validate.ts';
import { keys } from '../../infra/redis.ts';
import { createOrder, getOrder, listOrders, orderTimeline, STATUSES, transitionOrder, type Status } from './service.ts';
import { assertCanView, loadOrder } from './model.ts';
import type { BusMessage } from '../tracking/bus.ts';
import { openSse } from '../tracking/sse.ts';

const Point = z.object({ lat: zLat, lng: zLng });

/** Canonical create-order body (after alias normalization). */
export const CreateOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z
    .array(
      z.object({
        menu_item_id: z.string().uuid().optional(),
        name: z.string().min(1).max(200).optional(),
        price: zNum.pipe(z.number().min(0.01).max(10000)).optional(),
        quantity: zNum.pipe(z.number().int().min(1).max(50)).default(1),
      }),
    )
    .max(50)
    .optional(),
  delivery_location: Point.optional(),
  delivery_address: z.string().max(500).optional(),
  notes: z.string().max(500).optional(),
});

/** Accept common client spellings (camelCase, item_id, qty, dropoff…) so integrations don't trip on naming. */
function normalizeCreateBody(b: any): unknown {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return b;
  const items = Array.isArray(b.items)
    ? b.items.map((it: any) =>
        it && typeof it === 'object'
          ? {
              menu_item_id: it.menu_item_id ?? it.menuItemId ?? it.item_id ?? it.itemId ?? (typeof it.id === 'string' ? it.id : undefined),
              name: it.name,
              price: it.price ?? it.unit_price ?? it.unitPrice,
              quantity: it.quantity ?? it.qty ?? 1,
            }
          : it,
      )
    : undefined;
  const rawLoc = b.delivery_location ?? b.deliveryLocation ?? b.dropoff ?? b.delivery ?? b.location ??
    (b.lat !== undefined && b.lng !== undefined ? { lat: b.lat, lng: b.lng } : undefined);
  const loc = rawLoc && typeof rawLoc === 'object'
    ? { lat: rawLoc.lat ?? rawLoc.latitude, lng: rawLoc.lng ?? rawLoc.lon ?? rawLoc.longitude }
    : rawLoc;
  return {
    restaurant_id: b.restaurant_id ?? b.restaurantId,
    items,
    delivery_location: loc,
    delivery_address: b.delivery_address ?? b.deliveryAddress ?? b.address,
    notes: b.notes,
  };
}

const CreateOrderDoc = z
  .object({
    restaurant_id: z.string().optional().describe('restaurant (uuid, required; restaurantId also accepted)'),
    items: z
      .array(z.object({ menu_item_id: z.string().optional(), name: z.string().optional(), price: z.number().optional(), quantity: z.number().int().optional() }))
      .optional()
      .describe('menu items by id, or by name (menu price applies). Free-form {name, price, quantity} only while eval hooks are on. Omitted → one default menu item'),
    delivery_location: Point.optional().describe("defaults to the customer's saved location"),
    delivery_address: z.string().optional(),
    notes: z.string().optional(),
  })
  .passthrough();

const StatusBody = z.object({ status: z.string().min(1).max(20), reason: z.string().max(300).optional() }).passthrough();

export const orderRoutes = (deps: Deps): FastifyPluginAsyncZod => async (app) => {
  app.post('/api/orders', {
    schema: {
      tags: ['orders'],
      summary: 'Place an order (customer). Requires an Idempotency-Key header.',
      headers: z.object({ 'idempotency-key': z.string().optional() }).passthrough(),
      body: CreateOrderDoc,
    },
    // CreateOrderDoc documents the body; validation happens after alias normalization (parseOr400 below)
    validatorCompiler: () => (data: unknown) => ({ value: data }),
  }, async (req, reply) => {
    const p = authenticate(req);
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.trim()) throw errors.badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
    if (key.length > 200) throw errors.badRequest('VALIDATION_ERROR', 'Idempotency-Key is too long (max 200)');
    const input = parseOr400(CreateOrderSchema, normalizeCreateBody(req.body));
    const r = await createOrder(deps, p, key.trim(), input);
    reply.header('Idempotent-Replayed', String(!r.created));
    return reply.status(r.created ? 201 : 200).send(r.order);
  });

  app.get('/api/orders', {
    schema: { tags: ['orders'], summary: 'List my orders (scoped by role)', querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }) },
  }, async (req) => ({ orders: await listOrders(deps, authenticate(req), req.query.limit ?? 20) }));

  app.get('/api/orders/:id', { schema: { tags: ['orders'], summary: 'Get an order (id, status, total, rider, eta…)', params: IdParams } }, async (req) =>
    getOrder(deps, authenticate(req), req.params.id),
  );

  app.post('/api/orders/:id/status', {
    schema: {
      tags: ['orders'],
      summary: 'Move an order through its state machine',
      description:
        'PLACED → ACCEPTED (restaurant, only after payment) → READY (restaurant; triggers dispatch) → PICKED_UP (assigned rider) → DELIVERED (assigned rider). ' +
        'CANCELLED: customer while PLACED/ACCEPTED, restaurant until pickup, admin until delivered. Illegal moves → 409 INVALID_TRANSITION.',
      params: IdParams,
      body: StatusBody,
    },
  }, async (req) => {
    const p = authenticate(req);
    const to = req.body.status.trim().toUpperCase().replace(/[\s-]/g, '_') as Status;
    if (!STATUSES.includes(to)) {
      throw errors.badRequest('VALIDATION_ERROR', `status must be one of ${STATUSES.join(', ')}`);
    }
    return transitionOrder(deps, p, req.params.id, to, req.body.reason);
  });

  app.get('/api/orders/:id/timeline', { schema: { tags: ['orders'], summary: 'Event history of an order', params: IdParams } }, async (req) => {
    const p = authenticate(req);
    await getOrder(deps, p, req.params.id);
    return { events: await orderTimeline(deps, req.params.id) };
  });

  app.get('/api/orders/:id/track', {
    schema: {
      tags: ['tracking'],
      summary: 'Live tracking (Server-Sent Events)',
      description:
        'text/event-stream. Auth via Bearer header or ?token=. Events: `snapshot` (full order on connect), `status`, `location` {rider_id,lat,lng,at,speed_kmh}, ' +
        '`eta` {phase,eta_seconds,eta_at,distance_remaining_m}, `dispatch` {state}, `payment`, `rider` {online}. Heartbeat comments every 15 s.',
      params: IdParams,
      querystring: z.object({ token: z.string().optional() }),
    },
  }, async (req, reply) => {
    const p = authenticate(req);
    const o = await loadOrder(deps.db, req.params.id);
    if (!o) throw errors.notFound('order');
    assertCanView(p, o);
    await openSse(req, reply, deps.bus, keys.orderChannel(o.id), async () => {
      const view = await getOrder(deps, p, o.id); // re-read: `o` predates the subscription
      const initial: BusMessage[] = [{ event: 'snapshot', data: view }];
      if (view.rider?.location) initial.push({ event: 'location', data: { rider_id: view.rider.id, ...view.rider.location } });
      initial.push({ event: 'eta', data: view.eta });
      return initial;
    });
  });

  app.get('/api/restaurants/:id/menu', { schema: { tags: ['orders'], summary: "A restaurant's menu", params: IdParams } }, async (req) => {
    authenticate(req);
    const r = await deps.db.query(`SELECT id, name, lat, lng, prep_minutes FROM restaurants WHERE id::text = $1`, [req.params.id]);
    if (!r.rows[0]) throw errors.notFound('restaurant');
    const m = await deps.db.query(`SELECT id, name, price_cents FROM menu_items WHERE restaurant_id = $1 ORDER BY name`, [r.rows[0].id]);
    return { restaurant: r.rows[0], items: m.rows.map((x) => ({ ...x, price: x.price_cents / 100 })) };
  });
};
