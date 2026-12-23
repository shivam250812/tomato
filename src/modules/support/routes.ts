import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Deps } from '../../deps.ts';
import { authenticate } from '../../lib/auth.ts';
import { IdParams } from '../../lib/validate.ts';
import { askSupport } from './agent.ts';
import { supportTools } from './tools.ts';

export const supportRoutes = (deps: Deps): FastifyPluginAsyncZod => async (app) => {
  app.post('/api/support/ask', {
    schema: {
      tags: ['support'],
      summary: 'Ask about an order ("where is my order?", "why is it late?")',
      description:
        'Answers come only from live order data via tool calls (get_order, get_rider_eta, get_order_timeline, classify_delay). ' +
        'Response includes `status`, `eta`, `delay` (classified reasons), `grounding.tool_calls` and `mode` (llm | deterministic). ' +
        'If order_id is omitted, the most recent active order of the caller is used.',
      body: z.object({ question: z.string().min(1).max(1000), order_id: z.string().uuid().optional() }),
    },
  }, async (req) => askSupport(deps, authenticate(req), req.body));

  app.get('/api/orders/:id/delay', {
    schema: { tags: ['support'], summary: 'Delay classification for one order', params: IdParams },
  }, async (req) => supportTools(deps, authenticate(req)).classify_delay(req.params.id));
};
