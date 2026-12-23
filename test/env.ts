// Test configuration: fast timeouts so timeout/offline behaviour is testable in seconds.
Object.assign(process.env, {
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_test',
  REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1',
  REDIS_PREFIX: 'tt:',
  EVAL_HOOKS_ENABLED: 'true',
  RATE_LIMIT_ENABLED: 'false',
  OFFER_TTL_SECONDS: '2',
  RIDER_OFFLINE_SECONDS: '3',
  SWEEP_MS: '250',
  DISPATCH_RETRY_MS: '250',
  WORKER_POLL_MS: '50',
  POSITION_FLUSH_MS: '500',
  SUPPORT_LLM_ENABLED: 'false',
  JWT_SECRET: 'test-secret',
  PG_POOL_MAX: '60',
});
