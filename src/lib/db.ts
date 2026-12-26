import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';

pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createDb(url: string, max: number): Db {
  return new pg.Pool({
    connectionString: url,
    max,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 15_000,
  });
}

export async function tx<T>(db: Db, fn: (t: Tx) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let broken: Error | undefined;
  // A connection that drops between two queries emits an error. Without a listener that would stop the whole server.
  const dropped = (err: Error) => { broken = err; };
  client.on('error', dropped);
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e: Error) => { broken = e; });
    throw err;
  } finally {
    client.off('error', dropped);
    client.release(broken); // a broken connection is thrown away, not reused
  }
}

/** Applies new files from db/migrations once each. The lock lets several instances start together. */
export async function migrate(db: Db, dir = join(process.cwd(), 'db', 'migrations')) {
  await tx(db, async (t) => {
    await t.query('SELECT pg_advisory_xact_lock(7201944)');
    await t.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, at timestamptz DEFAULT now())');
    const done = new Set((await t.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const name of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      await t.query(await readFile(join(dir, name), 'utf8'));
      await t.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    }
  });
}
