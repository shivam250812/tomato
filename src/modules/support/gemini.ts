import { config } from '../../config.ts';

/**
 * Gemini tool loop over the Interactions API (plain fetch, no SDK).
 * Stateless: store=false, so Google keeps no conversation, and we resend the full history each
 * turn. The model's own steps must go back exactly as received (they carry thought signatures).
 */
export interface LlmTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments */
  parameters: object;
  run: (args: any) => Promise<string>;
}

interface Step {
  type: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string }>;
}

const MAX_TURNS = 6;
const TOTAL_TIMEOUT_MS = 25_000;
const REQUEST_TIMEOUT_MS = 8_000;
/** Busy, rate limited or retired: another model may still answer. A bad key or request won't improve. */
const TRY_NEXT_MODEL = new Set([404, 408, 429, 500, 502, 503, 504]);

export class GeminiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface RunOptions {
  system: string;
  user: string;
  tools: LlmTool[];
}

/** Free-tier models are often overloaded, so try each configured model in turn. */
export async function runGemini(opts: RunOptions): Promise<{ text: string; model: string }> {
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  let lastError: unknown;
  for (const model of config.ai.geminiModels) {
    if (Date.now() >= deadline) break;
    try {
      return await runModel(model, deadline, opts);
    } catch (e: any) {
      const retryable = e?.name === 'TimeoutError' || (e instanceof GeminiError && TRY_NEXT_MODEL.has(e.status));
      if (!retryable) throw e;
      console.error(`[support] ${model} unavailable: ${e.message}`);
      lastError = e;
    }
  }
  throw lastError ?? new Error('no Gemini model configured');
}

async function runModel(model: string, deadline: number, opts: RunOptions): Promise<{ text: string; model: string }> {
  const history: unknown[] = [{ type: 'user_input', content: opts.user }];
  const tools = opts.tools.map(({ name, description, parameters }) => ({ type: 'function', name, description, parameters }));

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': config.ai.geminiApiKey },
      body: JSON.stringify({ model, store: false, system_instruction: opts.system, generation_config: { thinking_level: 'low' }, tools, input: history }),
      signal: AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now()))),
    });
    if (!res.ok) throw new GeminiError(res.status, (await res.text()).slice(0, 300));
    const steps = ((await res.json()) as { steps?: Step[] }).steps ?? [];
    const calls = steps.filter((s) => s.type === 'function_call');
    if (calls.length === 0) {
      const text = steps
        .filter((s) => s.type === 'model_output')
        .flatMap((s) => s.content ?? [])
        .flatMap((c) => (c.type === 'text' && c.text ? [c.text] : []))
        .join(' ')
        .trim();
      return { text, model };
    }
    const results = await Promise.all(
      calls.map(async (c) => {
        const tool = opts.tools.find((t) => t.name === c.name);
        // A failed lookup (e.g. someone else's order) is told to the model, not thrown.
        const text = tool
          ? await tool.run(c.arguments ?? {}).catch((e: any) => JSON.stringify({ error: e?.message ?? 'tool failed' }))
          : JSON.stringify({ error: `unknown tool ${c.name}` });
        return { type: 'function_result', name: c.name, call_id: c.id, result: [{ type: 'text', text }] };
      }),
    );
    history.push(...steps, ...results);
  }
  return { text: '', model }; // never settled on an answer: the caller falls back
}
