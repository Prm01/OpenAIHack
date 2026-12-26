/**
 * Runs the contest test and kills the whole server three times in the middle, without a warning (SIGKILL).
 *   npm run crash-test                300 orders, 100 riders, 2 minutes, 3 kills
 *   npm run crash-test -- --quick     60 orders, 30 riders, 30 s, 2 kills
 * It uses its own database (tomato_crash_test) and Redis database 9 next to the ones in .env, and cleans both first.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { parseArgs } from 'node:util';
import { Redis } from 'ioredis';
import pg from 'pg';
import { audit } from '../src/evalhooks/loadtest.js';
import { simulate } from '../src/evalhooks/simulation.js';
import { createDb } from '../src/lib/db.js';
import { recount } from '../src/ops/auditor.js';

const { values: v } = parseArgs({ options: { quick: { type: 'boolean', default: false } } });
const plan = v.quick ? { orders: 60, riders: 30, seconds: 30, kills: [10, 22] } : { orders: 300, riders: 100, seconds: 120, kills: [30, 65, 100] };
const NAME = 'tomato_crash_test';
const PORT = 3199;
const base = `http://127.0.0.1:${PORT}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const dbUrl = new URL(process.env.DATABASE_URL!);
const admin = new pg.Client({ connectionString: Object.assign(new URL(dbUrl), { pathname: '/postgres' }).toString() });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
await admin.query(`CREATE DATABASE ${NAME}`);
await admin.end();
dbUrl.pathname = `/${NAME}`;
const redisUrl = new URL(process.env.REDIS_URL!);
redisUrl.pathname = '/9';
const redis = new Redis(redisUrl.toString());
await redis.flushdb();
redis.disconnect();

const secret = 'whsec_aiopen_r2_test';
const env = { ...process.env, DATABASE_URL: dbUrl.toString(), REDIS_URL: redisUrl.toString(), PORT: String(PORT), HOST: '127.0.0.1',
  EVAL_MODE: 'true', SAMPLE_CITY: '', KEEP_AWAKE: '', RUN_MODE: 'all', LOG_LEVEL: 'fatal', PAYMENT_WEBHOOK_SECRET: secret, ANTHROPIC_API_KEY: '' };
let server!: ChildProcess;
/** Starts the server and returns how many seconds it took until it was ready. */
async function start(): Promise<number> {
  const began = Date.now();
  server = spawn(process.execPath, ['dist/server.js'], { env, stdio: 'inherit' });
  while (!(await fetch(`${base}/readyz`).then((r) => r.ok, () => false))) {
    if (Date.now() - began > 60_000) throw new Error('The server did not start');
    await sleep(50);
  }
  return (Date.now() - began) / 1000;
}

await start();
console.log(`${plan.orders} orders in ${plan.seconds} s, ${plan.riders} riders. The server is killed at ${plan.kills.join(', ')} s.`);
const down: number[] = [];
const killer = (async () => {
  let last = 0;
  for (const at of plan.kills) {
    await sleep((at - last) * 1000);
    last = at;
    const gone = new Promise((r) => server.once('exit', r));
    server.kill('SIGKILL');
    await gone;
    down.push(await start());
    console.log(`  KILLED at ${at} s, back after ${down.at(-1)!.toFixed(1)} s`);
    last += down.at(-1)!;
  }
})();
try {
  const r = await simulate({
    base, orders: plan.orders, riders: plan.riders, seconds: plan.seconds, capacity: 2, ignore: 0.03, secret, patienceMs: 60_000,
    onProgress: (p) => { if (p.t > 0 && p.t % 10 === 0) console.log(`  ${p.t} s: cooked ${p.cooked}, assigned ${p.assigned}, delivered ${p.delivered}`); },
  });
  await killer;
  const db = createDb(dbUrl.toString(), 2);
  const [a, all] = [await audit(db, r.order_ids), await recount(db)];
  await db.end();
  const passed = r.passed && all.ok && !a.orders_with_two_riders && !a.riders_over_capacity && !a.payments_counted_twice && a.ledger_sum === 0;
  console.log(`
Server killed       ${down.length} times
Delivered           ${r.delivered} / ${r.orders}
Two riders          ${a.orders_with_two_riders}
Over capacity       ${a.riders_over_capacity}
Paid twice          ${a.payments_counted_twice}
Ready to accepted   median ${r.wait_seconds?.median} s, 95% ${r.wait_seconds?.p95} s, longest ${r.wait_seconds?.longest} s
Audit of all rules  ${all.ok ? 'nothing broken' : JSON.stringify(all.rules.filter((x) => x.broken))}`);
  for (const p of r.problems) console.log(` - ${p}`);
  console.log(passed ? '\nPASSED' : '\nFAILED');
  process.exitCode = passed ? 0 : 1;
} finally { server.kill('SIGKILL'); }
