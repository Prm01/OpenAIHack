import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { Queue } from 'bullmq';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { Redis, type RedisOptions } from 'ioredis';
import { createUser, authRoutes } from './auth/routes.js';
import type { Config } from './config.js';
import type { Ctx } from './context.js';
import { riderRoutes } from './dispatch/routes.js';
import { QUEUE, startWorker } from './dispatch/worker.js';
import { plannerRoutes } from './dispatch/planner.js';
import { crashRoutes } from './evalhooks/crash.js';
import { evalRoutes } from './evalhooks/routes.js';
import { createDb, migrate } from './lib/db.js';
import { ApiError, problem } from './lib/errors.js';
import { Problem } from './lib/schemas.js';
import { LocationStore } from './locations/store.js';
import { auditRoutes } from './ops/auditor.js';
import { opsRoutes } from './ops/routes.js';
import { orderRoutes } from './orders/routes.js';
import { mockProviderRoutes, paymentRoutes } from './payments/routes.js';
import { sampleRoutes, startCity, type City } from './sample/city.js';
import { loadTestRoutes } from './evalhooks/loadtest.js';
import { supportRoutes } from './support/routes.js';
import { Hub } from './tracking/hub.js';
import { trackingRoutes } from './tracking/routes.js';
import { webRoutes } from './web/routes.js';

export interface App { http: FastifyInstance; ctx: Ctx; close: () => Promise<void> }

export async function buildApp(config: Config): Promise<App> {
  const http = Fastify({
    logger: {
      level: config.logLevel,
      serializers: {
        // Tracking accepts a token in the query for EventSource. Keep it out of the logs.
        req: (r: { method: string; url: string; id: string }) => ({ method: r.method, url: r.url.split('?')[0], id: r.id }),
      },
    },
    bodyLimit: 64 * 1024,
    trustProxy: config.trustProxy,
    // Longer than a proxy keeps an idle connection. Otherwise the proxy can send a request on one we are just closing.
    keepAliveTimeout: 120_000,
    http: { headersTimeout: 125_000 },
    // No type coercion: null must not silently become latitude 0.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, allErrors: true, keywords: ['example'] } },
  });
  const log = http.log;

  const db = createDb(config.databaseUrl, config.dbPoolSize);
  db.on('error', (err) => log.error({ err }, 'idle database connection failed'));
  await migrate(db);

  const connect = (options: RedisOptions) => {
    const r = new Redis(config.redisUrl, options);
    r.on('error', (err: Error) => log.error({ err: err.message }, 'redis error'));
    return r;
  };
  // API calls fail fast when Redis is down. The worker and the subscriber keep waiting for it.
  const redis = connect({ maxRetriesPerRequest: 1, commandTimeout: 3000, enableOfflineQueue: false });
  if (redis.status !== 'ready') {
    await new Promise<void>((done) => { redis.once('ready', () => done()); setTimeout(done, 10_000).unref(); });
  }
  const subscriber = connect({ maxRetriesPerRequest: null });
  const workerRedis = connect({ maxRetriesPerRequest: null });
  const dispatchQueue = new Queue(QUEUE, { connection: redis });
  dispatchQueue.on('error', (err) => log.error({ err: err.message }, 'queue error'));

  const ctx: Ctx = { config, db, redis, dispatchQueue, log, locations: new LocationStore(redis, config.riderOfflineMs) };

  if (config.adminEmail && config.adminPassword) {
    await createUser(db, { role: 'admin', name: 'Admin', email: config.adminEmail, password: config.adminPassword })
      .catch((err) => { if (!(err instanceof ApiError && err.code === 'email_taken')) throw err; });
  }

  http.addSchema(Problem);
  http.decorateRequest('actor', null as never);
  // Response schemas are documentation only. They must not silently drop fields.
  http.setSerializerCompiler(() => (data) => JSON.stringify(data));

  http.setErrorHandler((err: FastifyError | ApiError, req, reply) => {
    let e: ApiError;
    if (err instanceof ApiError) e = err;
    else if (err.validation) {
      e = new ApiError(400, 'validation_failed', 'The request is not valid.', {
        errors: err.validation.map((v) => ({
          field: [err.validationContext, ...(v.instancePath ?? '').split('/').filter(Boolean), v.params?.missingProperty].filter(Boolean).join('.'),
          message: v.message,
        })),
      });
    } else if (err.statusCode && err.statusCode < 500) {
      e = new ApiError(err.statusCode, (err.code ?? 'bad_request').toLowerCase().replace(/^fst_err_(ctp_)?/, ''), err.message);
    } else {
      req.log.error({ err }, 'request failed');
      e = new ApiError(500, 'internal_error', 'Something failed on our side. It is safe to retry with the same Idempotency-Key.');
    }
    return reply.code(e.status).type('application/problem+json').send(problem(e, req.url.split('?')[0]!));
  });
  http.setNotFoundHandler((req, reply) => reply.code(404).type('application/problem+json')
    .send(problem(new ApiError(404, 'route_not_found', `There is no ${req.method} ${req.url.split('?')[0]}.`), req.url.split('?')[0]!)));

  await http.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato Live API', version: '1.0.0',
        description: 'Order dispatch and live tracking for one city. Money is in whole paise (45000 is ₹450). Times are UTC.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    refResolver: { buildLocalReference: (json, _base, _frag, i) => String(json.$id ?? `def-${i}`) },
  });
  await http.register(swaggerUi, { routePrefix: '/docs' });
  const tiles = config.mapTiles ? ` ${new URL(config.mapTiles).origin}` : '';
  await http.register(fastifyStatic, {
    root: join(process.cwd(), 'public'),
    // The web app keeps its token in the browser, so no script from anywhere else may run on its pages.
    setHeaders: (res) => {
      res.header('Content-Security-Policy', `default-src 'self'; img-src 'self' data:${tiles}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`);
      res.header('X-Content-Type-Options', 'nosniff');
      res.header('Referrer-Policy', 'strict-origin-when-cross-origin'); // OpenStreetMap wants to know which site asks
    },
  });

  let city: City | null = null;
  if (config.mode !== 'worker') {
    const hub = new Hub(subscriber);
    await http.register(async (api) => {
      authRoutes(api, ctx);
      orderRoutes(api, ctx);
      trackingRoutes(api, ctx, hub);
      riderRoutes(api, ctx);
      paymentRoutes(api, ctx);
      supportRoutes(api, ctx);
      opsRoutes(api, ctx);
      webRoutes(api, ctx);
      if (config.evalMode) {
        evalRoutes(api, ctx); mockProviderRoutes(api, ctx); loadTestRoutes(api, ctx);
        crashRoutes(api, ctx); auditRoutes(api, ctx); plannerRoutes(api);
      }
      if (config.sampleCity) sampleRoutes(api, ctx, () => city);
    });
  }
  http.get('/healthz', { schema: { hide: true } }, async () => ({ ok: true }));
  http.get('/readyz', { schema: { hide: true } }, async (_req, reply) => {
    const [pgOk, redisOk] = await Promise.all([
      db.query('SELECT 1').then(() => true, () => false), redis.ping().then(() => true, () => false),
    ]);
    return reply.code(pgOk && redisOk ? 200 : 503).send({ postgres: pgOk, redis: redisOk });
  });

  const stopWorker = config.mode === 'api' ? async () => {} : startWorker(ctx, workerRedis);
  if (config.sampleCity && config.mode !== 'worker') {
    await http.ready();
    city = await startCity(http, ctx, config.sampleCity);
  }
  const close = async () => {
    await city?.stop();
    await http.close(); // stops new requests and ends open streams
    await stopWorker(); // lets running dispatch jobs finish
    await dispatchQueue.close();
    for (const r of [redis, subscriber, workerRedis]) r.disconnect();
    await db.end();
  };
  return { http, ctx, close };
}
