import type { Redis } from 'ioredis';
import { keys } from '../../infra/redis.ts';

export interface BusMessage {
  event: string; // SSE event name: status | location | eta | dispatch | offer
  data: unknown;
}

type Listener = (msg: BusMessage) => void;

/**
 * Realtime fan-out over Redis pub/sub. Every instance publishes to Redis and holds ONE
 * subscriber connection, ref-counting channels for its local SSE clients. This keeps the
 * gateway horizontally scalable: a ping handled by instance A reaches a customer
 * connected to instance B.
 */
export class Bus {
  private listeners = new Map<string, Set<Listener>>();
  private pub: Redis;
  private sub: Redis;

  constructor(pub: Redis, sub: Redis) {
    this.pub = pub;
    this.sub = sub;
    this.sub.on('message', (channel: string, raw: string) => {
      const set = this.listeners.get(channel);
      if (!set) return;
      let msg: BusMessage;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      for (const l of set) l(msg);
    });
  }

  publishOrder(orderId: string, event: string, data: unknown): Promise<number> {
    return this.pub.publish(keys.orderChannel(orderId), JSON.stringify({ event, data }));
  }

  publishRider(riderId: string, event: string, data: unknown): Promise<number> {
    return this.pub.publish(keys.riderChannel(riderId), JSON.stringify({ event, data }));
  }

  async subscribe(channel: string, listener: Listener): Promise<() => Promise<void>> {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(listener);
    // Every caller waits for the confirmation, including one that joins while the first is in flight.
    await this.sub.subscribe(channel);
    return async () => {
      const s = this.listeners.get(channel);
      if (!s) return;
      s.delete(listener);
      if (s.size === 0) {
        this.listeners.delete(channel);
        await this.sub.unsubscribe(channel).catch(() => {});
      }
    };
  }

  /** Open SSE streams on this instance, so shutdown can end them instead of waiting on them. */
  readonly streams = new Set<() => void>();
  closeStreams(): void {
    for (const end of [...this.streams]) end();
  }

  subscriberCount(): number {
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }
}
