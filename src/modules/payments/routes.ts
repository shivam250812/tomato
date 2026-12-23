import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Deps } from '../../deps.ts';
import { handleWebhook } from './service.ts';
import { config } from '../../config.ts';

export const paymentRoutes = (deps: Deps): FastifyPluginAsyncZod => async (app) => {
  app.post('/api/payments/webhook', {
    schema: {
      tags: ['payments'],
      security: [],
      summary: 'Payment provider webhook (signed)',
      description:
        'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. ' +
        'Forged → 400 INVALID_SIGNATURE; timestamp older/newer than 300 s → 400 SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE; ' +
        'replayed event id → 409 WEBHOOK_REPLAYED with no side effects. Amount must equal the order total. ' +
        'payment.succeeded moves a PLACED order to ACCEPTED (an order is only accepted after payment).',
      headers: z.object({ 'x-signature': z.string().optional() }).passthrough(),
      body: z.object({ id: z.string(), type: z.string(), data: z.object({ order_id: z.string(), amount: z.number() }).passthrough() }).passthrough(),
    },
    // the schema above is documentation; the signature is checked over the raw bytes before parsing
    validatorCompiler: () => (data: unknown) => ({ value: data }),
  }, async (req, reply) => {
    const sig = req.headers['x-signature'];
    const r = await handleWebhook(deps, Array.isArray(sig) ? sig[0] : sig, req.rawBody ?? '');
    if (r.duplicate && config.payments.duplicateStatus !== 200) {
      return reply.status(config.payments.duplicateStatus).send({
        error: { code: 'WEBHOOK_REPLAYED', message: `Event ${r.event_id} was already processed; replay rejected (no side effects)`, details: { event_id: r.event_id, duplicate: true } },
        request_id: req.id,
      });
    }
    return r;
  });
};
