// All runtime configuration comes from environment variables, with defaults
// that work for local development.

const env = process.env;

function num(name: string, def: number): number {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`env ${name} must be a number, got "${v}"`);
  return n;
}

function bool(name: string, def: boolean): boolean {
  const v = env[name];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

/** Hosting dashboards may insist on a value for an unused key, so "none" counts as unset. */
function secret(name: string): string {
  const v = (env[name] ?? '').trim();
  return v.toLowerCase() === 'none' ? '' : v;
}

/** LLM behind /api/support/ask. Gemini wins when both keys are set; null = template answers. */
const aiProvider: 'gemini' | 'claude' | null = !bool('SUPPORT_LLM_ENABLED', true)
  ? null
  : secret('GEMINI_API_KEY')
    ? 'gemini'
    : secret('ANTHROPIC_API_KEY') || secret('ANTHROPIC_AUTH_TOKEN')
      ? 'claude'
      : null;

/** A published default secret would let anyone mint admin tokens, so production must set its own. */
function jwtSecret(): string {
  if (env.JWT_SECRET) return env.JWT_SECRET;
  if (env.NODE_ENV === 'production') throw new Error('JWT_SECRET must be set when NODE_ENV=production');
  return 'dev-only-jwt-secret-change-me';
}

export const config = {
  port: num('PORT', 3000),
  host: env.HOST ?? '0.0.0.0',
  /** reverse proxies in front of the app; 0 = ignore X-Forwarded-For, which clients can forge */
  trustProxyHops: num('TRUST_PROXY_HOPS', 0),
  /** all = API + workers + sweeper in one process; api = HTTP only; worker = jobs + sweeper only */
  role: (env.ROLE ?? 'all') as 'all' | 'api' | 'worker',
  databaseUrl: env.DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato',
  redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
  redisPrefix: env.REDIS_PREFIX ?? 'tomato:',
  jwtSecret: jwtSecret(),
  jwtTtlSeconds: num('JWT_TTL_SECONDS', 7 * 24 * 3600),
  webhookSecret: env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  webhookToleranceSeconds: num('WEBHOOK_TOLERANCE_SECONDS', 300),
  evalHooksEnabled: bool('EVAL_HOOKS_ENABLED', false),
  adminEmail: env.ADMIN_EMAIL ?? 'admin@tomato.local',
  adminPassword: env.ADMIN_PASSWORD ?? '',

  dispatch: {
    offerTtlSeconds: num('OFFER_TTL_SECONDS', 30),
    /** radii tried in order, in km */
    radiiKm: (env.DISPATCH_RADII_KM ?? '3,6,10').split(',').map(Number),
    retryDelayMs: num('DISPATCH_RETRY_MS', 2000),
    /** a rider who let an offer expire is skipped for this order for this long */
    expiredCooldownSeconds: num('DISPATCH_EXPIRED_COOLDOWN_S', 120),
    batchBonusKm: num('BATCH_BONUS_KM', 1.5),
    batchMaxDropoffGapKm: num('BATCH_MAX_DROPOFF_GAP_KM', 2.5),
    batchSameRestaurantKm: num('BATCH_SAME_PICKUP_KM', 0.3),
    /** riders looked at first; widened automatically when they are all busy */
    candidateCount: num('DISPATCH_CANDIDATES', 50),
    surgeThreshold: num('SURGE_THRESHOLD', 1.5),
    surgeRadiusFactor: num('SURGE_RADIUS_FACTOR', 1.5),
    surgeBatchFactor: num('SURGE_BATCH_FACTOR', 2),
  },
  riders: {
    offlineAfterSeconds: num('RIDER_OFFLINE_SECONDS', 60),
    positionFlushMs: num('POSITION_FLUSH_MS', 10000),
  },
  worker: {
    concurrency: num('WORKER_CONCURRENCY', 16),
    pollMs: num('WORKER_POLL_MS', 250),
    sweepMs: num('SWEEP_MS', 2000),
    leaseSeconds: num('JOB_LEASE_SECONDS', 30),
  },
  eta: {
    defaultSpeedKmh: num('ETA_DEFAULT_SPEED_KMH', 20),
    roadFactor: num('ETA_ROAD_FACTOR', 1.35),
    handoverSeconds: num('ETA_HANDOVER_S', 60),
  },
  payments: {
    /** payment.succeeded moves a PLACED order to ACCEPTED (the order is accepted once paid) */
    autoAcceptOnPayment: bool('AUTO_ACCEPT_ON_PAYMENT', true),
    /** HTTP status for a replayed (already processed) event id: 409 = rejected, no side effects */
    duplicateStatus: num('WEBHOOK_DUPLICATE_STATUS', 409),
  },
  pricing: {
    deliveryFeeCents: num('DELIVERY_FEE_CENTS', 299),
  },
  rateLimit: {
    enabled: bool('RATE_LIMIT_ENABLED', true),
    defaultPerMinute: num('RATE_LIMIT_DEFAULT_PER_MIN', 1200),
    locationPerMinute: num('RATE_LIMIT_LOCATION_PER_MIN', 600),
    /** login attempts per email, whatever IP they come from */
    loginPerMinute: num('RATE_LIMIT_LOGIN_PER_MIN', 10),
    supportPerMinute: num('RATE_LIMIT_SUPPORT_PER_MIN', 30),
  },
  ai: {
    provider: aiProvider,
    /** Claude model */
    model: env.SUPPORT_MODEL || 'claude-opus-5-5',
    /** tried in order; all on Google's free tier */
    geminiModels: (env.SUPPORT_MODEL || 'gemini-3.5-flash-lite,gemini-helium,gemini-3.1-flash-lite').split(',').map((m) => m.trim()).filter(Boolean),
    geminiApiKey: secret('GEMINI_API_KEY'),
  },
};

export type Config = typeof config;
