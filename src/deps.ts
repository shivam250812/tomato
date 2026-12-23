import type { Redis } from 'ioredis';
import type { Db } from './infra/db.ts';
import type { Bus } from './modules/tracking/bus.ts';

/** Everything a module needs, passed explicitly (easy to construct in tests). */
export interface Deps {
  db: Db;
  redis: Redis;
  bus: Bus;
}
