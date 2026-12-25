import type { Ctx } from '../context.js';
import { SYSTEM } from '../dispatch/service.js';
import { ApiError } from '../lib/errors.js';
import { changeStatus } from '../orders/service.js';

/**
 * Test runs stop in the middle and leave orders behind. Two hours later they are closed the normal way,
 * so counters, refunds and history stay right, and old tests do not fill the ops screen or the dispatch queue.
 */
export async function closeOldTestOrders(ctx: Ctx, olderThanMinutes = 120): Promise<number> {
  const { rows } = await ctx.db.query<{ id: string; status: string; rider_id: string | null }>(
    `SELECT o.id, o.status, d.rider_id FROM orders o JOIN restaurants r ON r.id = o.restaurant_id LEFT JOIN deliveries d ON d.order_id = o.id
      WHERE r.is_eval AND o.status IN ('ACCEPTED','READY','PICKED_UP') AND o.placed_at < now() - make_interval(mins => $1)
      ORDER BY o.placed_at LIMIT 500`, [olderThanMinutes]);
  for (const o of rows) {
    // Food that a rider already has can only be delivered, by that rider.
    const [to, who] = o.status === 'PICKED_UP' ? ['DELIVERED', { id: o.rider_id!, role: 'rider' }] as const : ['CANCELLED', SYSTEM] as const;
    await changeStatus(ctx, o.id, to, who, 'left_by_a_test').catch((err) => { if (!(err instanceof ApiError)) throw err; }); // it moved a moment ago
  }
  return rows.length;
}
