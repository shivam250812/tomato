import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Bus, BusMessage } from './bus.ts';

/**
 * Open an SSE stream: subscribe to `channel`, send the events from `loadInitial`, then relay every
 * message until the client disconnects. State is loaded AFTER subscribing, so a change that lands
 * while the stream is opening shows up in the snapshot, the relay, or both, but is never lost.
 * Heartbeat comments keep proxies from closing idle streams.
 */
export async function openSse(
  req: FastifyRequest,
  reply: FastifyReply,
  bus: Bus,
  channel: string,
  loadInitial: () => Promise<BusMessage[]>,
): Promise<void> {
  const buffered: BusMessage[] = [];
  let ready = false;
  let seq = 0;
  const res = reply.raw;
  const send = (m: BusMessage) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`id: ${Date.now()}-${seq++}\nevent: ${m.event}\ndata: ${JSON.stringify(m.data)}\n\n`);
  };

  const unsubscribe = await bus.subscribe(channel, (m) => (ready ? send(m) : buffered.push(m)));
  let initial: BusMessage[];
  try {
    initial = await loadInitial();
  } catch (e) {
    await unsubscribe();
    throw e; // nothing sent yet, so the client gets a normal JSON error
  }
  if (res.destroyed) return unsubscribe(); // client left while we were loading

  reply.hijack();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });
  res.write('retry: 3000\n\n');
  for (const m of initial) send(m);
  ready = true;
  for (const m of buffered) send(m);

  const hb = setInterval(() => !res.writableEnded && res.write(`: ping ${Date.now()}\n\n`), 15000);
  const end = () => res.end(() => res.socket?.destroy());
  bus.streams.add(end);
  const close = () => {
    clearInterval(hb);
    bus.streams.delete(end);
    unsubscribe().catch(() => {});
  };
  res.on('close', close);
  res.on('error', close);
}
