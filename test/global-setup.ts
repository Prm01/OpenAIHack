import { Redis } from 'ioredis';
import pg from 'pg';

/** Fresh test database and a clean Redis database 1. Never touches the development data. */
export default async function setup({ config }: { config: { env: Record<string, string> } }) {
  const url = new URL(config.env.DATABASE_URL!);
  const name = url.pathname.slice(1);
  if (!/_test$/.test(name)) throw new Error('The test database name must end in _test');
  url.pathname = '/postgres';
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await client.query(`CREATE DATABASE ${name}`);
  await client.end();
  const redis = new Redis(config.env.REDIS_URL!);
  if ((redis.options.db ?? 0) === 0) throw new Error('Tests must not use Redis database 0');
  await redis.flushdb();
  redis.disconnect();
}
