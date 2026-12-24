import Fastify, { type FastifyInstance, type FastifyError } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializerCompiler, validatorCompiler, jsonSchemaTransform, hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import type { Deps } from './deps.ts';
import { AppError } from './lib/errors.ts';
import { config } from './config.ts';
import { rateLimitHook } from './lib/rateLimit.ts';
import { authRoutes } from './modules/auth/routes.ts';
import { orderRoutes } from './modules/orders/routes.ts';
import { riderRoutes } from './modules/riders/routes.ts';
import { paymentRoutes } from './modules/payments/routes.ts';
import { supportRoutes } from './modules/support/routes.ts';
import { evalRoutes } from './modules/eval/routes.ts';
import { adminRoutes } from './modules/admin/routes.ts';
import type { PositionFlusher } from './modules/riders/location.ts';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export const redactToken = (url: string) => url.replace(/([?&]token=)[^&]*/gi, '$1[redacted]');

export interface AppOptions {
  flusher?: PositionFlusher | null;
  logger?: boolean;
}

export async function buildApp(deps: Deps, opts: AppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger
      ? {
          level: process.env.LOG_LEVEL ?? 'info',
          // SSE clients pass their JWT as ?token=; it must not end up in the logs
          serializers: { req: (r) => ({ method: r.method, url: redactToken(r.url), remoteAddress: r.ip }) },
        }
      : false,
    genReqId: (req) => (req.headers['x-request-id'] as string) || randomUUID(),
    bodyLimit: 256 * 1024,
    trustProxy: (_addr: string, hop: number) => hop < config.trustProxyHops,
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Keep the raw body: webhook signatures are computed over the exact bytes.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body as string;
    if (!body || (body as string).trim() === '') return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON'), undefined);
    }
  });

  // ---- one error format everywhere ----
  app.setErrorHandler((err: FastifyError | AppError | Error, req, reply) => {
    const requestId = req.id;
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details }, request_id: requestId });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: err.validation.map((v) => ({ path: v.instancePath || '/', message: v.message })),
        },
        request_id: requestId,
      });
    }
    const fe = err as FastifyError;
    if (fe.statusCode && fe.statusCode < 500) {
      const code = fe.statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : fe.statusCode === 415 ? 'UNSUPPORTED_MEDIA_TYPE' : 'BAD_REQUEST';
      return reply.status(fe.statusCode).send({ error: { code, message: fe.message }, request_id: requestId });
    }
    req.log?.error(err);
    if (!opts.logger) console.error('[unhandled]', err);
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Internal server error' }, request_id: requestId });
  });
  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ error: { code: 'ROUTE_NOT_FOUND', message: `${req.method} ${req.url.split('?')[0]} does not exist` }, request_id: req.id }),
  );

  // ---- OpenAPI at /docs ----
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Dispatch API',
        version: '1.0.0',
        description:
          'Orders, payments, rider dispatch and live tracking. Authenticate with `Authorization: Bearer <JWT>` ' +
          '(SSE endpoints also accept `?token=`). Errors always look like `{"error":{"code","message","details"},"request_id"}`.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      security: [{ bearer: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.addHook('onRequest', rateLimitHook(deps.redis));

  app.addHook('preClose', async () => deps.bus.closeStreams());

  app.get('/health', { schema: { hide: true } }, async (_req, reply) => {
    const [pg, rd] = await Promise.allSettled([deps.db.query('SELECT 1'), deps.redis.ping()]);
    const ok = pg.status === 'fulfilled' && rd.status === 'fulfilled';
    return reply.status(ok ? 200 : 503).send({ ok, postgres: pg.status, redis: rd.status });
  });

  const here = path.dirname(fileURLToPath(import.meta.url));
  const demo = (() => {
    try {
      return readFileSync(path.join(here, '..', 'public', 'track.html'), 'utf8');
    } catch {
      return null;
    }
  })();
  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/docs'));
  if (demo) app.get('/demo/track', { schema: { hide: true } }, async (_req, reply) => reply.type('text/html').send(demo));

  await app.register(authRoutes(deps));
  await app.register(orderRoutes(deps));
  await app.register(riderRoutes(deps, opts.flusher ?? null));
  await app.register(paymentRoutes(deps));
  await app.register(supportRoutes(deps));
  await app.register(evalRoutes(deps));
  await app.register(adminRoutes(deps));
  return app;
}
