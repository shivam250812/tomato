import type pg from 'pg';
import type { Db, Queryable } from '../../infra/db.ts';
import { config } from '../../config.ts';

/**
 * Transactional job queue on Postgres.
 *
 * - enqueue() takes the caller's transaction, so "order became READY" and "dispatch job exists"
 *   commit atomically. No lost jobs on crash, no outbox relay needed.
 * - Workers claim with FOR UPDATE SKIP LOCKED and a lease (locked_until); a crashed worker's
 *   lease simply expires and another worker picks the job up.
 * - dedupe_key + version: enqueueing a job that already exists bumps its version and pulls its
 *   run_at earlier. A running job deletes itself only if the version is unchanged, so a
 *   re-enqueue that arrives while it runs is never swallowed.
 * - pg_notify wakes idle workers at commit time, so latency is milliseconds, not the poll interval.
 */

export const JOBS_CHANNEL = 'tomato_jobs';

export interface EnqueueOpts {
  dedupeKey?: string;
  delayMs?: number;
  at?: Date;
}

export async function enqueue(q: Queryable, kind: string, payload: object, opts: EnqueueOpts = {}): Promise<void> {
  await q.query(
    `INSERT INTO jobs (kind, payload, dedupe_key, run_at)
     VALUES ($1, $2, $3, COALESCE($4::timestamptz, now() + make_interval(secs => $5::double precision / 1000)))
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL
     DO UPDATE SET version = jobs.version + 1,
                   run_at  = LEAST(jobs.run_at, EXCLUDED.run_at),
                   payload = EXCLUDED.payload`,
    [kind, JSON.stringify(payload), opts.dedupeKey ?? null, opts.at ?? null, opts.delayMs ?? 0],
  );
  await q.query(`SELECT pg_notify($1, '')`, [JOBS_CHANNEL]);
}

export type JobResult = void | { retryInMs: number };
export type JobHandler = (payload: any, meta: { attempts: number }) => Promise<JobResult>;

interface ClaimedJob {
  id: number;
  kind: string;
  payload: any;
  version: number;
  attempts: number;
}

export class JobWorker {
  private handlers = new Map<string, JobHandler>();
  private inFlight = 0;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private listenClient: pg.PoolClient | null = null;
  private wakePending = false;
  private idle: Array<() => void> = [];
  private db: Db;
  private concurrency: number;

  constructor(db: Db, concurrency = config.worker.concurrency) {
    this.db = db;
    this.concurrency = concurrency;
  }

  on(kind: string, handler: JobHandler): this {
    this.handlers.set(kind, handler);
    return this;
  }

  async start(): Promise<void> {
    this.running = true;
    await this.listen();
    const tick = () => {
      if (!this.running) return;
      this.wake();
      if (!this.listenClient) this.listen().catch(() => {}); // lost it: polling carries on, retry LISTEN
      this.timer = setTimeout(tick, config.worker.pollMs);
    };
    tick();
  }

  private listening = false;
  private async listen(): Promise<void> {
    if (this.listening) return;
    this.listening = true;
    try {
      const client = await this.db.connect();
      try {
        await client.query(`LISTEN ${JOBS_CHANNEL}`);
      } catch (e: any) {
        client.release(e);
        throw e;
      }
      if (!this.running) return client.release(true);
      client.on('notification', () => this.wake());
      client.once('error', (err) => {
        if (this.listenClient !== client) return;
        this.listenClient = null;
        client.release(err);
      });
      this.listenClient = client;
    } finally {
      this.listening = false;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.listenClient) {
      const client = this.listenClient;
      this.listenClient = null;
      client.release(true); // closing the connection ends the LISTEN
    }
    if (this.inFlight > 0) await new Promise<void>((r) => this.idle.push(r));
  }

  private wake(): void {
    if (!this.running) return;
    if (this.wakePending) return;
    this.wakePending = true;
    queueMicrotask(() => {
      this.wakePending = false;
      this.fill().catch((e) => console.error('[jobs] claim failed', e.message));
    });
  }

  private claiming = false;
  private async fill(): Promise<void> {
    if (this.claiming) return;
    this.claiming = true;
    try {
      while (this.running && this.inFlight < this.concurrency) {
        const jobs = await this.claim(this.concurrency - this.inFlight);
        if (jobs.length === 0) break;
        for (const job of jobs) {
          this.inFlight++;
          this.run(job).finally(() => {
            this.inFlight--;
            if (this.inFlight === 0) this.idle.splice(0).forEach((r) => r());
            this.wake();
          });
        }
      }
    } finally {
      this.claiming = false;
    }
  }

  private async claim(limit: number): Promise<ClaimedJob[]> {
    const { rows } = await this.db.query<ClaimedJob>(
      `UPDATE jobs SET locked_until = now() + make_interval(secs => $2), attempts = attempts + 1
       WHERE id IN (
         SELECT id FROM jobs
         WHERE run_at <= now() AND (locked_until IS NULL OR locked_until < now())
         ORDER BY run_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED)
       RETURNING id, kind, payload, version, attempts`,
      [limit, config.worker.leaseSeconds],
    );
    return rows;
  }

  private async run(job: ClaimedJob): Promise<void> {
    const handler = this.handlers.get(job.kind);
    try {
      if (!handler) throw new Error(`no handler for job kind ${job.kind}`);
      const result = await handler(job.payload, { attempts: job.attempts });
      if (result && typeof result === 'object' && 'retryInMs' in result) {
        // Reschedule. If someone re-enqueued meanwhile (version bumped), keep their earlier run_at.
        await this.db.query(
          `UPDATE jobs SET locked_until = NULL, attempts = 0,
             run_at = CASE WHEN version = $2 THEN now() + make_interval(secs => $3::double precision / 1000) ELSE run_at END
           WHERE id = $1`,
          [job.id, job.version, result.retryInMs],
        );
        return;
      }
      const del = await this.db.query(`DELETE FROM jobs WHERE id = $1 AND version = $2`, [job.id, job.version]);
      if (del.rowCount === 0) {
        // re-enqueued while running: release it so it runs again
        await this.db.query(`UPDATE jobs SET locked_until = NULL WHERE id = $1`, [job.id]);
      }
    } catch (err: any) {
      const backoffMs = Math.min(30_000, 100 * 2 ** Math.min(job.attempts, 10));
      console.error(`[jobs] ${job.kind}#${job.id} failed (attempt ${job.attempts}): ${err?.message}`);
      await this.db
        .query(
          `UPDATE jobs SET locked_until = NULL, last_error = $2,
             run_at = now() + make_interval(secs => $3::double precision / 1000)
           WHERE id = $1`,
          [job.id, String(err?.message ?? err).slice(0, 500), backoffMs],
        )
        .catch(() => {});
    }
  }
}
