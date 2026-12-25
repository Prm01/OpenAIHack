import type { Actor } from '../auth/auth.js';
import type { Ctx } from '../context.js';
import { travelSeconds } from '../tracking/eta.js';
import { getOrder, ORDER_SELECT, type OrderRow } from '../orders/service.js';
import { loadTracking, trackingFrom } from '../tracking/view.js';
import { classifyDelay, type DelayReport } from './delay.js';

/** What the assistant may know. No ids of other people, addresses or raw rows. */
export interface StatusFacts {
  as_of: string; order_id: string; status: string; payment_status: string; restaurant: string;
  items: string[]; rider_assigned: boolean; rider_location_live: boolean | null;
  eta_minutes: { low: number; high: number } | null; cancel_reason: string | null; can_cancel: boolean;
}

/** Every tool goes through the same access check as the public API, with the caller's own identity. */
export async function orderStatus(ctx: Ctx, actor: Actor, orderId: string): Promise<StatusFacts> {
  const o = await getOrder(ctx, orderId, actor);
  const { pos, stops } = await loadTracking(ctx, o);
  const { rider, eta } = trackingFrom(ctx, o, pos, stops);
  return {
    as_of: new Date().toISOString(), order_id: o.id, status: o.status, payment_status: o.payment_status,
    restaurant: o.restaurant_name, items: o.items.map((i) => `${i.quantity} x ${i.name}`),
    rider_assigned: ['assigned', 'picked_up'].includes(o.delivery_status ?? ''), rider_location_live: rider?.live ?? null,
    eta_minutes: eta && { low: eta.low_minutes, high: eta.high_minutes },
    cancel_reason: o.cancel_reason, can_cancel: o.status === 'PLACED',
  };
}

export async function delayReport(ctx: Ctx, actor: Actor, orderId: string): Promise<DelayReport> {
  return delayFor(ctx, await getOrder(ctx, orderId, actor));
}

export async function delayFor(ctx: Ctx, o: OrderRow): Promise<DelayReport> {
  const { pos, stops } = await loadTracking(ctx, o);
  const { rows: [f] } = await ctx.db.query(
    "SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status IN ('expired','rejected')", [o.id]);
  return classifyDelay({
    order: o, offersUnanswered: f.n, riderSeenAt: pos?.at ?? null,
    plannedDropSec: travelSeconds({ lat: o.pickup_lat, lng: o.pickup_lng }, { lat: o.drop_lat, lng: o.drop_lng }) + 150,
    etaSec: trackingFrom(ctx, o, pos, stops).eta?.seconds ?? null,
  });
}

export async function latestOrderId(ctx: Ctx, actor: Actor): Promise<string | null> {
  const own = { customer: 'o.customer_id', restaurant: 'o.restaurant_id', rider: 'd.rider_id', admin: null }[actor.role];
  if (!own) return null;
  const { rows } = await ctx.db.query(
    `${ORDER_SELECT} WHERE ${own} = $1 ORDER BY (o.status NOT IN ('DELIVERED','CANCELLED')) DESC, o.placed_at DESC LIMIT 1`, [actor.id]);
  return rows[0]?.id ?? null;
}
