import type { Ctx } from '../context.js';
import type { Db } from '../lib/db.js';
import type { RiderPosition } from '../locations/store.js';
import type { OrderRow } from '../orders/service.js';
import { estimate, type Eta, type Stop } from './eta.js';

/** `withOffers` also counts orders the rider is being offered now. Dispatch needs that; a customer's ETA must not. */
export async function riderStops(db: Db, riderIds: string[], withOffers = false): Promise<Map<string, Stop[]>> {
  const map = new Map<string, Stop[]>();
  if (!riderIds.length) return map;
  const { rows } = await db.query(
    `SELECT s.rider_id, s.status, o.id, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng
       FROM (SELECT rider_id, status, order_id FROM deliveries WHERE rider_id = ANY($1) AND status IN ('assigned','picked_up')
             UNION ALL
             SELECT rider_id, 'offered', order_id FROM offers WHERE $2 AND rider_id = ANY($1) AND status = 'open') s
       JOIN orders o ON o.id = s.order_id`, [riderIds, withOffers]);
  for (const r of rows) {
    const list = map.get(r.rider_id) ?? [];
    list.push({
      orderId: r.id, pickedUp: r.status === 'picked_up',
      pickup: { lat: r.pickup_lat, lng: r.pickup_lng }, drop: { lat: r.drop_lat, lng: r.drop_lng },
    });
    map.set(r.rider_id, list);
  }
  return map;
}

export const riderIsActive = (o: OrderRow) => Boolean(o.rider_id) && ['assigned', 'picked_up'].includes(o.delivery_status ?? '');

export interface Tracking { rider: { id: string; lat: number; lng: number; at: string; live: boolean } | null; eta: Eta | null }

export function trackingFrom(ctx: Ctx, o: OrderRow, pos: RiderPosition | null, stops: Stop[]): Tracking {
  const fresh = pos ? ctx.locations.isFresh(pos.at) : false;
  return {
    rider: pos && riderIsActive(o)
      ? { id: o.rider_id!, lat: pos.lat, lng: pos.lng, at: new Date(pos.at).toISOString(), live: fresh } : null,
    eta: estimate(o, pos ? { ...pos, fresh } : null, stops),
  };
}

export async function loadTracking(ctx: Ctx, o: OrderRow): Promise<{ pos: RiderPosition | null; stops: Stop[] }> {
  if (!riderIsActive(o)) return { pos: null, stops: [] };
  const [pos, stops] = await Promise.all([
    ctx.locations.position(o.rider_id!).catch(() => null), // Redis down: no position, still a valid order
    riderStops(ctx.db, [o.rider_id!]),
  ]);
  return { pos, stops: stops.get(o.rider_id!) ?? [] };
}

export async function orderView(ctx: Ctx, o: OrderRow) {
  const { pos, stops } = await loadTracking(ctx, o);
  return {
    id: o.id, status: o.status, total: o.total, currency: o.currency, version: o.version,
    payment_status: o.payment_status, customer_id: o.customer_id,
    restaurant: { id: o.restaurant_id, name: o.restaurant_name, lat: o.pickup_lat, lng: o.pickup_lng },
    restaurant_id: o.restaurant_id, rider_id: riderIsActive(o) || o.status === 'DELIVERED' ? o.rider_id : null,
    dropoff: { lat: o.drop_lat, lng: o.drop_lng, ...(o.drop_address && { address: o.drop_address }) }, items: o.items,
    ...trackingFrom(ctx, o, pos, stops),
    placed_at: o.placed_at, accepted_at: o.accepted_at, ready_at: o.ready_at, assigned_at: o.assigned_at,
    picked_up_at: o.picked_up_at, delivered_at: o.delivered_at, cancelled_at: o.cancelled_at,
    cancel_reason: o.cancel_reason, promised_at: o.promised_at,
  };
}
