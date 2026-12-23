import type { FastifyInstance } from 'fastify';
import { config } from './config.ts';
import { createDb, migrate } from './infra/db.ts';
import { createRedis } from './infra/redis.ts';
import { hashPassword } from './lib/auth.ts';
import { Bus } from './modules/tracking/bus.ts';
import { PositionFlusher } from './modules/riders/location.ts';
import { createWorker } from './modules/jobs/worker.ts';
import { Sweeper } from './modules/jobs/sweeper.ts';
import type { JobWorker } from './modules/jobs/queue.ts';
import { buildApp } from './app.ts';
import type { Deps } from './deps.ts';

export interface Runtime {
  deps: Deps;
  app: FastifyInstance | null;
  worker: JobWorker | null;
  sweeper: Sweeper | null;
  flusher: PositionFlusher;
  stop(): Promise<void>;
}

/** Wire everything. role: all | api | worker. */
export async function createRuntime(opts: { role?: 'all' | 'api' | 'worker'; logger?: boolean; databaseUrl?: string } = {}): Promise<Runtime> {
  const role = opts.role ?? config.role;
  const db = createDb(opts.databaseUrl ?? config.databaseUrl, Number(process.env.PG_POOL_MAX ?? 40));
  await migrate(db);
  const redis = createRedis();
  const sub = createRedis();
  const deps: Deps = { db, redis, bus: new Bus(redis, sub) };

  if (config.adminPassword) {
    await db.query(
      `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'`,
      [config.adminEmail.toLowerCase(), hashPassword(config.adminPassword)],
    );
  }

  const flusher = new PositionFlusher(db);
  let app: FastifyInstance | null = null;
  let worker: JobWorker | null = null;
  let sweeper: Sweeper | null = null;

  if (role === 'all' || role === 'api') {
    flusher.start();
    app = await buildApp(deps, { flusher, logger: opts.logger });
  }
  if (role === 'all' || role === 'worker') {
    worker = createWorker(deps);
    await worker.start();
    sweeper = new Sweeper(deps);
    await sweeper.start();
  }

  return {
    deps,
    app,
    worker,
    sweeper,
    flusher,
    async stop() {
      await app?.close();
      await worker?.stop();
      await sweeper?.stop();
      await flusher.stop();
      redis.disconnect();
      sub.disconnect();
      await db.end();
    },
  };
}
