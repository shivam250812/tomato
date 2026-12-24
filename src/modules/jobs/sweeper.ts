import type pg from 'pg';
import type { Deps } from '../../deps.ts';
import { keys } from '../../infra/redis.ts';
import { config } from '../../config.ts';
import { withTx } from '../../infra/db.ts';
import { enqueueDispatch, expireOffer } from '../dispatch/service.ts';

/**
 * Periodic safety net (every SWEEP_MS). Only one instance sweeps at a time (advisory lock);
 * every step is idempotent anyway.
 *   1. Riders silent for RIDER_OFFLINE_SECONDS → offline: out of the GEO index, their pending
 *      offers expire immediately and those orders are re-dispatched.
 *   2. PENDING offers past their deadline whose expiry job hasn't fired (e.g. worker crash) → expire.
 *   3. READY orders with no rider, no pending offer and no queued job → re-enqueue dispatch.
 */
export class Sweeper {
  private timer: NodeJS.Timeout | null = null;
  private lockClient: pg.PoolClient | null = null;
  private leader = false;
  private running = false;
  private busy = false;
  private deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  async start(): Promise<void> {
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        if (!this.busy) {
          this.busy = true;
          if (await this.ensureLeader()) await this.sweepOnce();
        }
      } catch (e: any) {
        console.error('[sweeper]', e.message);
      } finally {
        this.busy = false;
      }
      if (this.running) this.timer = setTimeout(loop, config.worker.sweepMs);
    };
    this.timer = setTimeout(loop, 50);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    while (this.busy) await new Promise((r) => setTimeout(r, 20));
    if (this.lockClient) {
      const client = this.lockClient;
      this.lockClient = null;
      client.release(true); // closing the connection releases the advisory lock
    }
  }

  private async ensureLeader(): Promise<boolean> {
    if (this.leader) return true;
    if (!this.lockClient) {
      const client = await this.deps.db.connect();
      this.lockClient = client;
      // The advisory lock dies with its connection: step down and compete for it again.
      client.once('error', (err) => {
        if (this.lockClient !== client) return;
        this.leader = false;
        this.lockClient = null;
        client.release(err);
      });
    }
    const { rows } = await this.lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(777001) AS ok');
    this.leader = rows[0].ok;
    return this.leader;
  }

  async sweepOnce(): Promise<{ offline: number; expired: number; requeued: number }> {
    const offline = await this.markOfflineRiders();
    const expired = await this.expireOverdueOffers();
    const requeued = await this.requeueOrphans();
    return { offline, expired, requeued };
  }

  async markOfflineRiders(): Promise<number> {
    const { redis, db, bus } = this.deps;
    const cutoff = Date.now() - config.riders.offlineAfterSeconds * 1000;
    const stale = await redis.zrangebyscore(keys.seen, '-inf', String(cutoff), 'LIMIT', 0, 1000);
    let n = 0;
    for (const riderId of stale) {
      // ZREM is the claim: exactly one sweeper wins even without the leader lock. Re-check the
      // score atomically so a ping that just arrived isn't wiped.
      const claimed = (await redis.eval(
        `local s = redis.call('ZSCORE', KEYS[1], ARGV[1])
         if s and tonumber(s) <= tonumber(ARGV[2]) then
           redis.call('ZREM', KEYS[1], ARGV[1]); redis.call('ZREM', KEYS[2], ARGV[1]); return 1
         end
         return 0`,
        2, keys.seen, keys.geo, riderId, String(cutoff),
      )) as number;
      if (!claimed) continue;
      n++;
      await db.query(`UPDATE rider_positions SET online = false WHERE rider_id = $1`, [riderId]);
      const pend = await db.query<{ id: string }>(`SELECT id FROM dispatch_offers WHERE rider_id = $1 AND status = 'PENDING'`, [riderId]);
      for (const off of pend.rows) await expireOffer(this.deps, off.id, { force: true, reason: 'RIDER_OFFLINE' });
      const active = await redis.smembers(keys.riderOrders(riderId));
      for (const orderId of active) await bus.publishOrder(orderId, 'rider', { rider_id: riderId, online: false }).catch(() => {});
    }
    return n;
  }

  async expireOverdueOffers(): Promise<number> {
    const { rows } = await this.deps.db.query<{ id: string }>(
      `SELECT id FROM dispatch_offers WHERE status = 'PENDING' AND expires_at < now() - interval '1 second' LIMIT 500`,
    );
    for (const r of rows) await expireOffer(this.deps, r.id);
    return rows.length;
  }

  async requeueOrphans(): Promise<number> {
    const { rows } = await this.deps.db.query<{ id: string }>(
      `SELECT o.id FROM orders o
       WHERE o.status = 'READY' AND o.rider_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.status = 'PENDING')
         AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'dispatch:' || o.id::text)
       ORDER BY o.ready_at LIMIT 500`,
    );
    if (rows.length) {
      await withTx(this.deps.db, async (tx) => {
        for (const r of rows) await enqueueDispatch(tx, r.id);
      });
    }
    return rows.length;
  }
}
