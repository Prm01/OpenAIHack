import { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Ctx } from '../context.js';
import { ApiError } from '../lib/errors.js';
import { closeOldTestOrders } from '../evalhooks/cleanup.js';
import { changeStatus } from '../orders/service.js';
import { recount } from '../ops/auditor.js';
import { enqueueDispatch } from './events.js';
import { dispatchOrder, expireDueOffers, SYSTEM } from './service.js';

export const QUEUE = 'dispatch';

/** Runs a task again and again, never two at a time, and survives errors. */
function every(ms: number, ctx: Ctx, name: string, task: () => Promise<unknown>) {
  let stopped = false;
  let timer: NodeJS.Timeout;
  let current: Promise<unknown> = Promise.resolve();
  const tick = () => {
    current = task()
      .catch((err) => ctx.log.error({ err, task: name }, 'background task failed'))
      .finally(() => { if (!stopped) timer = setTimeout(tick, ms); });
  };
  tick();
  return async () => { stopped = true; clearTimeout(timer); await current; };
}

export function startWorker(ctx: Ctx, connection: Redis) {
  const worker = new Worker(QUEUE, (job) => dispatchOrder(ctx, job.data.orderId), {
    connection, concurrency: ctx.config.workerConcurrency, prefix: ctx.dispatchQueue.opts.prefix,
  });
  worker.on('error', (err) => ctx.log.error({ err }, 'queue error'));
  worker.on('failed', (job, err) => ctx.log.error({ err, orderId: job?.data.orderId }, 'dispatch failed, the sweeper will retry'));

  // Deadlines live in PostgreSQL, not in timers, so a restart loses nothing.
  const stops = [
    every(400, ctx, 'offers', async () => {
      await expireDueOffers(ctx);
      const { rows } = await ctx.db.query(
        `SELECT d.order_id FROM deliveries d JOIN orders o ON o.id = d.order_id
          WHERE d.status = 'unassigned' AND d.next_dispatch_at <= now() ORDER BY o.ready_at LIMIT 500`);
      await enqueueDispatch(ctx, rows.map((r) => r.order_id));
    }),
    every(5000, ctx, 'unanswered orders', async () => {
      const { rows } = await ctx.db.query(
        `SELECT o.id, p.status AS paid FROM orders o JOIN payments p ON p.order_id = o.id
          WHERE o.status = 'PLACED' AND o.deadline_at <= now() LIMIT 100`);
      for (const o of rows) {
        await changeStatus(ctx, o.id, 'CANCELLED', SYSTEM, o.paid === 'succeeded' ? 'restaurant_did_not_answer' : 'payment_not_received')
          .catch((err) => { if (!(err instanceof ApiError)) throw err; }); // accepted a moment ago
      }
    }),
    every(300_000, ctx, 'audit', async () => {
      const report = await recount(ctx.db);
      if (!report.ok) ctx.log.error({ broken: report.rules.filter((r) => r.broken) }, 'AUDIT FAILED: a promise is broken');
    }),
    every(5000, ctx, 'silent riders', () => ctx.locations.evictSilent()),
    ...(ctx.config.evalMode ? [every(60_000, ctx, 'old test orders', () => closeOldTestOrders(ctx))] : []),
  ];
  return async () => { await Promise.all(stops.map((s) => s())); await worker.close(); };
}
