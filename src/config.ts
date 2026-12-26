const env = process.env;

function required(name: string): string {
  const v = env[name];
  if (!v) throw new Error(`Missing environment variable ${name}. See .env.example.`);
  return v;
}
const int = (name: string, fallback: number) => {
  const v = env[name] === undefined || env[name] === '' ? fallback : Number(env[name]);
  if (!Number.isInteger(v) || v < 0) throw new Error(`${name} must be a whole number`);
  return v;
};
const flag = (name: string) => env[name] === 'true' || env[name] === '1';

function point(name: string): { lat: number; lng: number } | null {
  if (!env[name]) return null;
  const [lat, lng, ...rest] = env[name]!.split(',').map(Number);
  if (rest.length || !(Math.abs(lat!) <= 85) || !(Math.abs(lng!) <= 180)) throw new Error(`${name} must look like 12.97,77.59`);
  return { lat: lat!, lng: lng! };
}

export function loadConfig() {
  const jwtSecret = required('JWT_SECRET');
  if (jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
  const mode = env.RUN_MODE || 'all';
  if (!['all', 'api', 'worker'].includes(mode)) throw new Error('RUN_MODE must be all, api or worker');
  return {
    port: int('PORT', 3000),
    host: env.HOST || '0.0.0.0',
    mode: mode as 'all' | 'api' | 'worker',
    logLevel: env.LOG_LEVEL || 'info',
    databaseUrl: required('DATABASE_URL'),
    dbPoolSize: int('DB_POOL_SIZE', 20),
    redisUrl: required('REDIS_URL'),
    jwtSecret,
    tokenTtlHours: int('TOKEN_TTL_HOURS', 12),
    // Comma separated, so a new secret can be added before the old one is removed.
    webhookSecrets: required('PAYMENT_WEBHOOK_SECRET').split(',').map((s) => s.trim()).filter(Boolean),
    webhookToleranceSec: 300,
    evalMode: flag('EVAL_MODE'),
    sampleCity: flag('EVAL_MODE') ? point('SAMPLE_CITY') : null,
    // The street map behind an order. Any server with {z}, {x} and {y} works. Empty turns it off.
    mapTiles: env.MAP_TILES ?? 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    loadTest: { orders: 300, riders: 100, seconds: 120 }, // the numbers in the brief
    trustProxy: flag('TRUST_PROXY'),
    // Render sets RENDER_EXTERNAL_URL to the public address of the site.
    keepAwakeUrl: flag('KEEP_AWAKE') ? env.RENDER_EXTERNAL_URL || null : null,
    adminEmail: env.ADMIN_EMAIL || null,
    adminPassword: env.ADMIN_PASSWORD || null,
    offerTtlMs: int('OFFER_TTL_MS', 30_000),
    riderOfflineMs: int('RIDER_OFFLINE_MS', 60_000),
    dispatchRadiiM: (env.DISPATCH_RADII_M || '3000,5000,8000').split(',').map(Number),
    maxDeliveryKm: int('MAX_DELIVERY_KM', 15),
    workerConcurrency: int('WORKER_CONCURRENCY', 12),
    unpaidExpirySec: int('UNPAID_EXPIRY_SEC', 900),
    acceptExpirySec: int('ACCEPT_EXPIRY_SEC', 600),
    supportModel: env.SUPPORT_MODEL || 'claude-opus-5-6',
    supportLlm: Boolean(env.ANTHROPIC_API_KEY),
  };
}
export type Config = ReturnType<typeof loadConfig>;
