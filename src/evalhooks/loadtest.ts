import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../context.js';
import type { Db } from '../lib/db.js';
import { ApiError } from '../lib/errors.js';
import { rateLimit } from '../lib/rate-limit.js';
import { doc } from '../lib/schemas.js';
import { simulate, type Progress, type Report } from './simulation.js';

export interface Audit {
  orders_checked: number; orders_with_two_riders: number; riders_over_capacity: number;
  most_orders_at_once: number; payments_counted_twice: number; ledger_sum: number;
}
interface Run {
  state: 'running' | 'done' | 'failed'; started_at: string; orders: number; riders: number; seconds: number;
  progress: Progress[]; report: Omit<Report, 'order_ids' | 'rider_ids'> | null; audit: Audit | null; error: string | null;
}

/**
 * The second opinion. The simulator counts what the riders were told; this reads what PostgreSQL recorded.
 * Overlap is computed from the times of assignment and delivery, not from the counters that dispatch itself uses.
 */
export async function audit(db: Db, orderIds: string[]): Promise<Audit> {
  const [{ rows: [twice] }, { rows: [load] }, { rows: [money] }] = await Promise.all([
    db.query(
      `SELECT count(*)::int AS n FROM (SELECT order_id, sum(CASE type WHEN 'RIDER_ASSIGNED' THEN 1 ELSE -1 END) AS riders
         FROM order_events WHERE order_id = ANY($1) AND type IN ('RIDER_ASSIGNED','RIDER_RELEASED') GROUP BY order_id) x WHERE riders > 1`, [orderIds]),
    db.query(
      `WITH held AS (SELECT d.rider_id, d.assigned_at AS a, coalesce(o.delivered_at, 'infinity') AS b
                       FROM deliveries d JOIN orders o ON o.id = d.order_id WHERE d.order_id = ANY($1) AND d.assigned_at IS NOT NULL),
            peaks AS (SELECT x.rider_id, (SELECT count(*)::int FROM held y WHERE y.rider_id = x.rider_id AND y.a <= x.a AND y.b > x.a) AS n FROM held x)
       SELECT coalesce(max(p.n), 0) AS most, count(DISTINCT p.rider_id) FILTER (WHERE p.n > r.capacity)::int AS over
         FROM peaks p JOIN riders r ON r.id = p.rider_id`, [orderIds]),
    db.query(
      `SELECT coalesce(sum(amount), 0)::int AS total,
              (SELECT count(*)::int FROM (SELECT order_id FROM ledger_entries WHERE order_id = ANY($1) AND account = 'customer' GROUP BY order_id HAVING count(*) > 1) x) AS twice
         FROM ledger_entries WHERE order_id = ANY($1)`, [orderIds]),
  ]);
  return {
    orders_checked: orderIds.length, orders_with_two_riders: twice.n, riders_over_capacity: load.over,
    most_orders_at_once: load.most, payments_counted_twice: money.twice, ledger_sum: money.total,
  };
}

/** One run at a time per server. Everybody who opens the page sees the same run. */
export function loadTestRoutes(app: FastifyInstance, ctx: Ctx) {
  let run: Run | null = null;
  const limit = rateLimit(ctx, 'load-test', 40, 86_400, () => 'all');

  app.get('/api/eval/load-test', {
    schema: doc('Test hooks', 'The running or last load test', { public: true }),
  }, async () => ({ run }));

  app.post('/api/eval/load-test', {
    schema: doc('Test hooks', 'Start the load test of the brief', {
      public: true, okStatus: 202, errors: [409, 429],
      description: '100 riders and 300 orders in 2 minutes, over HTTP against this server, then an audit of the database. One at a time.',
    }),
  }, async (req, reply) => {
    const busy = () => run?.state === 'running';
    if (busy()) throw new ApiError(409, 'already_running', 'A load test is already running. GET the same address to follow it.');
    await limit(req, reply); // after the check above, so pressing twice uses nothing up
    if (busy()) throw new ApiError(409, 'already_running', 'A load test has just started.');
    const { port } = app.server.address() as AddressInfo;
    const options = { ...ctx.config.loadTest, capacity: 2, ignore: 0.03, base: `http://127.0.0.1:${port}`, secret: ctx.config.webhookSecrets[0]! };
    const mine: Run = {
      state: 'running', started_at: new Date().toISOString(), orders: options.orders, riders: options.riders, seconds: options.seconds,
      progress: [], report: null, audit: null, error: null,
    };
    run = mine;
    void simulate({ ...options, onProgress: (p) => { mine.progress.push(p); } }).then(async ({ order_ids, rider_ids: _, ...report }) => {
      mine.audit = await audit(ctx.db, order_ids);
      mine.report = report;
      const a = mine.audit;
      mine.state = report.passed && !a.orders_with_two_riders && !a.riders_over_capacity && !a.payments_counted_twice && !a.ledger_sum ? 'done' : 'failed';
    }).catch((err) => {
      ctx.log.error({ err }, 'load test failed');
      mine.state = 'failed';
      mine.error = ctx.config.evalMode && err instanceof Error ? err.message : 'The test stopped early.';
    });
    return reply.code(202).send({ run: mine });
  });
}
