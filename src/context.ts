import type { FastifyBaseLogger } from 'fastify';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Config } from './config.js';
import type { Db } from './lib/db.js';
import type { LocationStore } from './locations/store.js';

/** Everything a module needs, passed in explicitly. */
export interface Ctx {
  config: Config;
  db: Db;
  redis: Redis;
  dispatchQueue: Queue;
  locations: LocationStore;
  log: FastifyBaseLogger;
}
