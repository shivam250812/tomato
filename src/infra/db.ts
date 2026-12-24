import pg from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
/** Anything that can run a query: the pool or a transaction client. */
export type Queryable = pg.Pool | pg.PoolClient;

// bigint (int8) and numeric come back as strings by default; parse the ones we use as numbers.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

export function createDb(url: string, max = 30): Db {
  const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000 });
  pool.on('error', (err) => console.error('[pg] idle client error', err.message));
  // The pool only listens for errors on IDLE clients. A checked-out one (LISTEN, advisory lock, open
  // transaction) that loses its connection would otherwise emit an unhandled 'error' and kill the process.
  pool.on('connect', (client) => {
    client.on('error', (err) => console.error('[pg] connection lost', err.message));
  });
  return pool;
}

/**
 * Run fn inside a transaction. Retries on serialization failures / deadlocks
 * (40001, 40P01), which are safe to retry because the transaction rolled back.
 */
export async function withTx<T>(db: Db, fn: (tx: Tx) => Promise<T>, retries = 3): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      if ((err?.code === '40P01' || err?.code === '40001') && attempt < retries) {
        await new Promise((r) => setTimeout(r, 10 + Math.random() * 40));
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

export async function migrate(db: Db): Promise<void> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sql = readFileSync(path.join(here, 'schema.sql'), 'utf8');
  const client = await db.connect();
  try {
    // Several instances may boot at once: serialize schema application.
    await client.query('SELECT pg_advisory_lock(424242)');
    await client.query(sql);
  } finally {
    await client.query('SELECT pg_advisory_unlock(424242)').catch(() => {});
    client.release();
  }
}
