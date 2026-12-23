import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Bus, BusMessage } from './bus.ts';

/**
 * Open an SSE stream: send `initial` events, then relay every message published on `channel`
 * until the client disconnects. Heartbeat comments keep proxies from closing idle streams.
 */
export async function openSse(
  req: FastifyRequest,
  reply: FastifyReply,
  bus: Bus,
  channel: string,
  initial: BusMessage[],
  opts: { closeAfterInitial?: boolean } = {},
): Promise<void> {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });
  let seq = 0;
  const send = (m: BusMessage) => {
    if (res.writableEnded) return;
    res.write(`id: ${Date.now()}-${seq++}\nevent: ${m.event}\ndata: ${JSON.stringify(m.data)}\n\n`);
  };
  res.write('retry: 3000\n\n');

  // Subscribe BEFORE sending the snapshot, so nothing published in between is lost.
  const buffered: BusMessage[] = [];
  let ready = false;
  const unsubscribe = await bus.subscribe(channel, (m) => (ready ? send(m) : buffered.push(m)));
  for (const m of initial) send(m);
  ready = true;
  for (const m of buffered) send(m);

  if (opts.closeAfterInitial) {
    await unsubscribe();
    res.end();
    return;
  }
  const hb = setInterval(() => !res.writableEnded && res.write(`: ping ${Date.now()}\n\n`), 15000);
  const close = () => {
    clearInterval(hb);
    unsubscribe().catch(() => {});
  };
  req.raw.on('close', close);
  res.on('error', close);
}
