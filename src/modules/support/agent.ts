import Anthropic from '@anthropic-ai/sdk';
import { betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import type { Deps } from '../../deps.ts';
import type { Principal } from '../../lib/auth.ts';
import { config } from '../../config.ts';
import { errors } from '../../lib/errors.ts';
import { runGemini } from './gemini.ts';
import { supportTools, type SupportTools } from './tools.ts';
import type { DelayClassification } from './delay.ts';

/*
 * POST /api/support/ask
 *
 * Grounding strategy:
 *   1. The model (Gemini or Claude) only sees order data through tools (get_order, get_rider_eta, get_order_timeline,
 *      classify_delay, list_my_orders). Tools enforce ownership from the JWT.
 *   2. The system prompt forbids stating anything not returned by a tool.
 *   3. A guardrail scans the final answer for status claims that contradict the database
 *      (e.g. "delivered" while the order is PICKED_UP). If found, or if no order tool was
 *      called, the deterministic, template-based answer is returned instead.
 *   4. Without an API key (or on any LLM error, rate limit or refusal) the same tools drive a deterministic
 *      responder, so the endpoint always answers from real data.
 */

export interface AskInput {
  question: string;
  order_id?: string;
}

interface ToolCall {
  name: string;
  input: unknown;
}

type OrderFacts = Awaited<ReturnType<SupportTools['get_order']>>;
type EtaFacts = Awaited<ReturnType<SupportTools['get_rider_eta']>>;

export type Intent = 'where' | 'why_late' | 'other';

export function detectIntent(q: string): Intent {
  const s = q.toLowerCase();
  if (/\b(late|delay|delayed|slow|taking (so )?long|why|still not|hasn'?t (arrived|come)|overdue)\b/.test(s)) return 'why_late';
  if (/\b(where|status|eta|when|arriv|track|how long|rider|driver|coming)\b/.test(s)) return 'where';
  return 'other';
}

const SYSTEM = `You are Tomato's customer support assistant for food delivery orders.

Rules:
- Answer ONLY from data returned by your tools in this conversation. Never guess or invent an order status, rider position, time, or reason.
- Always call get_order before describing an order. For "where is my order" also call get_rider_eta. For "why is it late" also call classify_delay (and get_order_timeline if useful).
- The question is about the order id given with it. Use list_my_orders only if the customer asks about their other orders.
- Report the status exactly as the tool returned it. If a tool returns null for something (e.g. no ETA, no rider location), say it is not available yet.
- Express times relative to now ("about 12 minutes") using eta_seconds. Use plain language, 2-4 sentences, no markdown, no internal ids except the order id.
- For lateness, explain using the delay reasons from classify_delay; if it says the order is not late, say so and give the promised time.`;

function minutes(sec: number | null | undefined): string | null {
  if (sec === null || sec === undefined) return null;
  const m = Math.max(1, Math.round(sec / 60));
  return `${m} minute${m === 1 ? '' : 's'}`;
}

function km(m: number | null | undefined): string | null {
  if (m === null || m === undefined) return null;
  return m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`;
}

/** Template answer built only from tool results. Used offline, as fallback, and by the guardrail. */
export function deterministicAnswer(intent: Intent, order: OrderFacts, eta: EtaFacts, delay: DelayClassification): string {
  const id = order.order_id.slice(0, 8);
  const etaTxt = minutes(eta.eta.eta_seconds);
  const parts: string[] = [];
  switch (order.status) {
    case 'PLACED':
      parts.push(
        order.payment_status === 'PAID'
          ? `Order ${id} is paid and waiting for the restaurant to accept it.`
          : `Order ${id} is placed, but we have not received a successful payment for it yet (payment status: ${order.payment_status}).`,
      );
      break;
    case 'ACCEPTED':
      parts.push(`The restaurant has accepted order ${id} and is preparing it.`);
      break;
    case 'READY':
      if (!order.rider_assigned) parts.push(`Order ${id} is ready at the restaurant and we are assigning a rider now.`);
      else parts.push(`Order ${id} is ready and your rider is on the way to the restaurant to collect it.`);
      break;
    case 'PICKED_UP':
      parts.push(`Your rider has picked up order ${id} and is heading to you${km(eta.eta.distance_remaining_m) ? `, about ${km(eta.eta.distance_remaining_m)} away` : ''}.`);
      break;
    case 'DELIVERED':
      parts.push(`Order ${id} was delivered${order.timestamps.delivered_at ? ` at ${order.timestamps.delivered_at}` : ''}.`);
      break;
    case 'CANCELLED':
      parts.push(`Order ${id} was cancelled${order.cancel_reason ? ` (${order.cancel_reason})` : ''}.`);
      break;
  }
  const active = !['DELIVERED', 'CANCELLED'].includes(order.status);
  if (active && etaTxt) parts.push(`Estimated arrival: in about ${etaTxt}.`);
  if (active && order.rider_assigned && eta.rider && !eta.rider.online) parts.push(`We haven't received a location update from your rider in the last minute.`);

  if (intent === 'why_late' || delay.is_late) {
    if (delay.is_late) {
      const why = delay.reasons.slice(0, 2).map((r) => r.explanation.toLowerCase());
      parts.push(
        `It is running about ${delay.minutes_late} minute${delay.minutes_late === 1 ? '' : 's'} behind the promised time` +
          (why.length ? ` because ${why.join(', and ')}.` : '.'),
      );
    } else if (intent === 'why_late' && order.status !== 'CANCELLED') {
      parts.push(
        order.status === 'DELIVERED'
          ? `It arrived within the promised time.`
          : `It is not late: it is still expected by the promised time${delay.reasons.length ? `, although ${delay.reasons[0].explanation.toLowerCase()}` : ''}.`,
      );
    }
  }
  return parts.join(' ');
}

const STATUS_CLAIMS: Record<string, RegExp[]> = {
  DELIVERED: [/\bDELIVERED\b/, /\b(has been|was|got|already been|is) delivered\b/i, /\bhas arrived\b/i],
  PICKED_UP: [/\bPICKED_UP\b/, /\b(has been|was|has|already) picked( it)? up\b/i, /\bout for delivery\b/i, /\bheading (to|towards) you\b/i],
  READY: [/\bREADY\b/, /\b(is|was) ready\b/i],
  ACCEPTED: [/\bACCEPTED\b/, /\b(has been|was|has) accepted\b/i, /\bbeing prepared\b/i, /\bis preparing\b/i],
  CANCELLED: [/\bCANCELL?ED\b/, /\b(has been|was|is) cancell?ed\b/i],
};
const ORDER_OF: Record<string, number> = { PLACED: 0, ACCEPTED: 1, READY: 2, PICKED_UP: 3, DELIVERED: 4 };

/** Status words the answer asserts that the real status does not support (reached-or-current only). */
export function contradictedClaims(answer: string, actual: string): string[] {
  const bad: string[] = [];
  for (const [status, patterns] of Object.entries(STATUS_CLAIMS)) {
    if (status === actual) continue;
    if (!patterns.some((re) => re.test(answer))) continue;
    if (status === 'CANCELLED' || actual === 'CANCELLED') {
      // can't claim cancelled unless cancelled; a cancelled order may still mention past steps
      if (status === 'CANCELLED' || ORDER_OF[status] === undefined) bad.push(status);
      continue;
    }
    // Mentioning an earlier stage ("was accepted") is fine; claiming a later one is not.
    if (ORDER_OF[status] > ORDER_OF[actual]) bad.push(status);
  }
  return bad;
}

/** JSON Schema limited to the keywords Gemini documents for function parameters. */
function plainSchema(schema: z.ZodObject): object {
  const { type, properties, required } = z.toJSONSchema(schema);
  return { type, properties, required };
}

/** Explicit id, else the order named in the question (full id, or the 8-character one our answers use), else the latest active one. */
async function resolveOrderId(tools: SupportTools, question: string, given?: string): Promise<string> {
  if (given) return given;
  const full = /\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i.exec(question);
  if (full) return full[0].toLowerCase();
  const mine = await tools.list_my_orders();
  const short = (question.toLowerCase().match(/\b[0-9a-f]{8}\b/g) ?? []).flatMap((s) => mine.filter((o) => o.order_id.startsWith(s)));
  if (short[0]) return short[0].order_id;
  if (mine.length === 0) throw errors.notFound('order');
  return (mine.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)) ?? mine[0]).order_id;
}

export async function askSupport(deps: Deps, p: Principal, input: AskInput, client?: Anthropic | null) {
  if (p.role !== 'customer' && p.role !== 'admin') throw errors.forbidden('Support chat is for customers');
  const tools = supportTools(deps, p);
  const intent = detectIntent(input.question);
  const orderId = await resolveOrderId(tools, input.question, input.order_id);

  // Ground truth, fetched by the same tools the model uses. Also validates access (404 for others' orders).
  const trace: ToolCall[] = [{ name: 'get_order', input: { order_id: orderId } }];
  const order = await tools.get_order(orderId);
  const eta = await tools.get_rider_eta(orderId);
  const delay = await tools.classify_delay(orderId);
  trace.push({ name: 'get_rider_eta', input: { order_id: orderId } }, { name: 'classify_delay', input: { order_id: orderId } });

  const base = {
    order_id: orderId,
    intent,
    status: order.status,
    eta: eta.eta,
    delay,
  };
  const fallback = (why: string, llmTrace: ToolCall[] = []) => ({
    ...base,
    answer: deterministicAnswer(intent, order, eta, delay),
    mode: 'deterministic' as const,
    grounding: { tool_calls: [...llmTrace, ...trace], note: why },
  });

  const provider = client ? 'claude' : client === undefined ? config.ai.provider : null;
  if (!provider) return fallback('LLM not configured; answer generated from tool results by templates');

  const llmTrace: ToolCall[] = [];
  const orderIdSchema = z.object({ order_id: z.string().describe('The order id (uuid)') });
  const tool = <S extends z.ZodObject>(name: string, description: string, inputSchema: S, fn: (input: z.output<S>) => Promise<unknown>) => ({
    name,
    description,
    inputSchema,
    run: async (input: z.output<S>) => {
      llmTrace.push({ name, input });
      return JSON.stringify(await fn(input));
    },
  });
  const toolset = [
    tool('list_my_orders', "List the customer's 10 most recent orders with status.", z.object({}), () => tools.list_my_orders()),
    tool('get_order', 'Get an order: status, payment, items, promised time, timestamps.', orderIdSchema, (i) => tools.get_order(i.order_id)),
    tool('get_rider_eta', "Get the rider's live location (if assigned) and the current ETA for an order.", orderIdSchema, (i) => tools.get_rider_eta(i.order_id)),
    tool('get_order_timeline', 'Get the timeline of events for an order (placed, paid, accepted, ready, offers, assignment, pickup...).', orderIdSchema, (i) => tools.get_order_timeline(i.order_id)),
    tool('classify_delay', 'Determine whether an order is late and why (machine-classified delay reasons).', orderIdSchema, (i) => tools.classify_delay(i.order_id)),
  ];
  const user = `Current time: ${new Date().toISOString()}\nOrder id: ${orderId}\n\nCustomer question: ${input.question}`;

  try {
    let text: string;
    let model: string;
    if (provider === 'gemini') {
      ({ text, model } = await runGemini({
        system: SYSTEM,
        user,
        tools: toolset.map((t) => ({ name: t.name, description: t.description, parameters: plainSchema(t.inputSchema), run: async (args) => t.run(t.inputSchema.parse(args) as any) })),
      }));
    } else {
      const final = await (client ?? new Anthropic()).beta.messages.toolRunner({
        model: config.ai.model,
        max_tokens: 4000,
        max_iterations: 6,
        system: SYSTEM,
        output_config: { effort: 'low' },
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        tools: toolset.map((t) => betaZodTool({ ...t, run: (i) => t.run(i as any) })),
        messages: [{ role: 'user', content: user }],
      });
      if (final.stop_reason === 'refusal') return fallback('model declined; deterministic answer used', llmTrace);
      text = final.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(' ').trim();
      model = final.model;
    }
    const calledOrderTool = llmTrace.some((c) => c.name === 'get_order' || c.name === 'get_rider_eta');
    if (!text || !calledOrderTool) return fallback('model answer was not grounded in a tool call; deterministic answer used', llmTrace);
    const bad = contradictedClaims(text, order.status);
    if (bad.length) {
      return { ...fallback(`guardrail: answer claimed status ${bad.join(', ')} but the order is ${order.status}`, llmTrace), guardrail_triggered: true };
    }
    return { ...base, answer: text, mode: 'llm' as const, model, grounding: { tool_calls: llmTrace } };
  } catch (e: any) {
    console.error(`[support] ${provider} failed: ${e?.status ?? ''} ${e?.message}`);
    return fallback(`LLM unavailable (${e?.status ?? e?.name ?? 'error'}); deterministic answer used`, llmTrace);
  }
}
