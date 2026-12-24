import { config } from './config.ts';
import { createRuntime } from './runtime.ts';

const rt = await createRuntime({ role: config.role, logger: process.env.LOG_REQUESTS !== 'false' });
if (rt.app) {
  await rt.app.listen({ port: config.port, host: config.host });
}
console.log(
  `[tomato] role=${config.role} port=${config.port} eval_hooks=${config.evalHooksEnabled} llm_support=${config.ai.provider ?? 'off'} offer_ttl=${config.dispatch.offerTtlSeconds}s`,
);

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    console.log(`[tomato] ${sig}: draining`);
    setTimeout(() => process.exit(1), 20_000).unref(); // never outlive the platform's kill timeout
    await rt.stop().catch((e) => console.error(e));
    process.exit(0);
  });
}
