import type { Ctx } from '../context.js';

export const orderChannel = (id: string) => `order:${id}`;

/**
 * Both calls run after commit and may fail without harm: PostgreSQL already holds the truth.
 * The sweeper re-queues due deliveries, and open tracking streams re-read their order regularly.
 */
export async function publishOrder(ctx: Ctx, id: string): Promise<void> {
  try { await ctx.redis.publish(orderChannel(id), 'changed'); }
  catch (err) { ctx.log.warn({ err, orderId: id }, 'could not publish order change'); }
}

export async function enqueueDispatch(ctx: Ctx, orderIds: string[]): Promise<void> {
  if (!orderIds.length) return;
  try {
    // The job id makes repeated enqueues of a waiting order collapse into one job.
    await ctx.dispatchQueue.addBulk(orderIds.map((orderId) => ({
      name: 'dispatch', data: { orderId }, opts: { jobId: `order-${orderId}`, removeOnComplete: true, removeOnFail: true },
    })));
  } catch (err) { ctx.log.warn({ err }, 'could not enqueue dispatch, the sweeper will retry'); }
}
