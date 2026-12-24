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

export class GeminiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function runGemini(opts: { system: string; user: string; tools: LlmTool[] }): Promise<{ text: string; model: string }> {
  const signal = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  const model = config.ai.model;
  const history: unknown[] = [{ type: 'user_input', content: opts.user }];
  const tools = opts.tools.map(({ name, description, parameters }) => ({ type: 'function', name, description, parameters }));

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': config.ai.geminiApiKey },
      body: JSON.stringify({ model, store: false, system_instruction: opts.system, generation_config: { thinking_level: 'low' }, tools, input: history }),
      signal,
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
