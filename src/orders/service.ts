import { createHash } from 'node:crypto';
import type { Actor } from '../auth/auth.js';
import type { Ctx } from '../context.js';
import { ApiError, notFound } from '../lib/errors.js';
import { tx, type Tx } from '../lib/db.js';
import { distanceM, type Point } from '../lib/geo.js';
import { enqueueDispatch, publishOrder } from '../dispatch/events.js';
import { settle, refundIfPaid } from '../payments/ledger.js';
import { firstPromiseSeconds } from '../tracking/eta.js';
import { assertTransition, type ActorRole, type OrderStatus } from './machine.js';

export interface OrderItem { menu_item_id: string | null; name: string; quantity: number; unit_price: number }
export interface OrderRow {
  id: string; customer_id: string; restaurant_id: string; restaurant_name: string;
  status: OrderStatus; version: number; items: OrderItem[]; total: number; currency: string;
  pickup_lat: number; pickup_lng: number; drop_lat: number; drop_lng: number; drop_address: string | null; prep_minutes: number;
  placed_at: Date; accepted_at: Date | null; ready_at: Date | null; picked_up_at: Date | null;
  delivered_at: Date | null; cancelled_at: Date | null; cancel_reason: string | null; promised_at: Date | null;
  payment_status: 'pending' | 'failed' | 'succeeded' | 'refunded'; paid_at: Date | null;
  delivery_status: string | null; rider_id: string | null; assigned_at: Date | null; test_run: boolean;
}

export const ORDER_SELECT = `
  SELECT o.*, u.name AS restaurant_name, p.status AS payment_status, p.paid_at,
         d.status AS delivery_status, d.rider_id, d.assigned_at, s.is_eval AS test_run
    FROM orders o
    JOIN users u ON u.id = o.restaurant_id
    JOIN restaurants s ON s.id = o.restaurant_id
    JOIN payments p ON p.order_id = o.id
    LEFT JOIN deliveries d ON d.order_id = o.id`;

/** Orders that are not yours look the same as orders that do not exist, so ids cannot be probed. */
export function canSee(o: Pick<OrderRow, 'customer_id' | 'restaurant_id' | 'rider_id'>, actor: Actor): boolean {
  return actor.role === 'admin'
    || (actor.role === 'customer' && o.customer_id === actor.id)
    || (actor.role === 'restaurant' && o.restaurant_id === actor.id)
    || (actor.role === 'rider' && o.rider_id === actor.id);
}

export async function getOrder(ctx: Ctx, id: string, actor: Actor): Promise<OrderRow> {
  const { rows } = await ctx.db.query<OrderRow>(`${ORDER_SELECT} WHERE o.id = $1`, [id]);
  if (!rows[0] || !canSee(rows[0], actor)) throw notFound('Order');
  return rows[0];
}

const stable = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${stable(x)}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
};

export interface NewOrder {
  restaurant_id: string;
  items: { menu_item_id?: string; name?: string; quantity: number }[];
  dropoff?: Point & { address?: string };
}

const EVAL_ITEM_PRICE = 19_900;

/** Prices always come from our menu. A price in the request is ignored. */
async function priceItems(t: Tx, restaurantId: string, isEval: boolean, wanted: NewOrder['items']): Promise<OrderItem[]> {
  const { rows: menu } = await t.query('SELECT id, name, price FROM menu_items WHERE restaurant_id = $1 AND available', [restaurantId]);
  return wanted.map((w, i) => {
    const byName = () => menu.find((m) => m.name.toLowerCase() === w.name?.toLowerCase());
    // A wrong id is an error at a real restaurant. A test client may send its own ids, so there the name still counts.
    const hit = w.menu_item_id ? menu.find((m) => m.id === w.menu_item_id) ?? (isEval ? byName() : undefined) : byName();
    if (hit) return { menu_item_id: hit.id, name: hit.name, quantity: w.quantity, unit_price: hit.price };
    // Test restaurants accept any item name at a fixed price, because test clients do not know our menu.
    if (isEval) return { menu_item_id: null, name: w.name ?? w.menu_item_id ?? 'Test item', quantity: w.quantity, unit_price: EVAL_ITEM_PRICE };
    throw new ApiError(422, 'item_unavailable', `Item ${i + 1} is not on this restaurant's menu.`);
  });
}

export async function createOrder(ctx: Ctx, customer: Actor, key: string, body: NewOrder, rawBody: unknown) {
  const hash = createHash('sha256').update(stable(rawBody)).digest('hex');
  const result = await tx(ctx.db, async (t) => {
    // A second request with the same key waits here until the first one commits, then finds its row.
    const claim = await t.query(
      'INSERT INTO idempotency_keys (user_id, key, body_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [customer.id, key, hash]);
    if (!claim.rowCount) {
      const { rows: [old] } = await t.query('SELECT body_hash, order_id FROM idempotency_keys WHERE user_id = $1 AND key = $2', [customer.id, key]);
      if (old.body_hash !== hash) {
        throw new ApiError(422, 'idempotency_key_reused', 'This Idempotency-Key was used with a different body.');
      }
      return { id: old.order_id as string, replayed: true };
    }
    const { rows: [r] } = await t.query('SELECT id, lat, lng, prep_minutes, is_eval FROM restaurants WHERE id = $1', [body.restaurant_id]);
    if (!r) throw new ApiError(422, 'restaurant_not_found', 'There is no restaurant with this id.');
    const { rows: [c] } = await t.query('SELECT lat, lng FROM customers WHERE id = $1', [customer.id]);
    const drop = body.dropoff ?? (c?.lat != null ? { lat: c.lat, lng: c.lng } : null);
    if (!drop) throw new ApiError(422, 'dropoff_required', 'Send a dropoff, or save a home location first.');
    // Test restaurants are exempt, because a test client may put the drop-off anywhere.
    const km = distanceM(r, drop) / 1000;
    if (!r.is_eval && km > ctx.config.maxDeliveryKm) {
      throw new ApiError(422, 'too_far', `This address is ${Math.round(km)} km from the restaurant, which delivers up to ${ctx.config.maxDeliveryKm} km.`, { max_delivery_km: ctx.config.maxDeliveryKm });
    }
    const items = await priceItems(t, r.id, r.is_eval, body.items);
    const total = items.reduce((s, i) => s + i.unit_price * i.quantity, 0);
    const { rows: [o] } = await t.query(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, pickup_lat, pickup_lng, drop_lat, drop_lng, prep_minutes, drop_address, deadline_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() + make_interval(secs => $11)) RETURNING id`,
      [customer.id, r.id, JSON.stringify(items), total, r.lat, r.lng, drop.lat, drop.lng, r.prep_minutes, body.dropoff?.address?.trim() || null, ctx.config.unpaidExpirySec]);
    await t.query('INSERT INTO payments (order_id, amount) VALUES ($1,$2)', [o.id, total]);
    await addEvent(t, o.id, 'ORDER_PLACED', customer, { to: 'PLACED' });
    await t.query('UPDATE idempotency_keys SET order_id = $3 WHERE user_id = $1 AND key = $2', [customer.id, key, o.id]);
    return { id: o.id as string, replayed: false };
  });
  return { order: await getOrder(ctx, result.id, customer), replayed: result.replayed };
}

export type Who = Actor | { id: null; role: 'system' };
export function addEvent(t: Tx, orderId: string, type: string, who: Who, o: { from?: string; to?: string; data?: object } = {}) {
  return t.query(
    'INSERT INTO order_events (order_id, type, from_status, to_status, actor_role, actor_id, data) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [orderId, type, o.from ?? null, o.to ?? null, who.role, who.id, JSON.stringify(o.data ?? {})]);
}

const TIME_COLUMN: Record<OrderStatus, string> = {
  PLACED: 'placed_at', ACCEPTED: 'accepted_at', READY: 'ready_at',
  PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

/**
 * The only code that changes orders.status.
 * Lock order everywhere is orders, deliveries, offers, riders, so transactions cannot deadlock.
 * NO KEY UPDATE lets other transactions still insert rows that reference the locked row.
 */
export async function changeStatus(ctx: Ctx, id: string, to: OrderStatus, who: Who, reason?: string): Promise<void> {
  await tx(ctx.db, async (t) => {
    const { rows: [o] } = await t.query('SELECT * FROM orders WHERE id = $1 FOR NO KEY UPDATE', [id]);
    const { rows: [d] } = await t.query('SELECT * FROM deliveries WHERE order_id = $1 FOR NO KEY UPDATE', [id]);
    if (!o) throw notFound('Order');
    if (who.role !== 'system' && !canSee({ ...o, rider_id: d?.rider_id ?? null }, who)) throw notFound('Order');
    assertTransition(o.status, to, who.role as ActorRole);
    if (to === 'ACCEPTED') {
      const { rows: [p] } = await t.query('SELECT status FROM payments WHERE order_id = $1', [id]);
      if (p.status !== 'succeeded') {
        throw new ApiError(409, 'payment_required', 'The order can be accepted only after payment succeeds.', { payment_status: p.status });
      }
    }
    await t.query(`UPDATE orders SET status = $2, version = version + 1, ${TIME_COLUMN[to]} = now() WHERE id = $1`, [id, to]);

    if (to === 'ACCEPTED') {
      await t.query('INSERT INTO deliveries (order_id) VALUES ($1)', [id]);
      await t.query('UPDATE orders SET promised_at = now() + make_interval(secs => $2) WHERE id = $1', [id, firstPromiseSeconds(o)]);
    } else if (to === 'READY') {
      await t.query("UPDATE deliveries SET status = 'unassigned', next_dispatch_at = now() WHERE order_id = $1", [id]);
    } else if (to === 'PICKED_UP') {
      await t.query("UPDATE deliveries SET status = 'picked_up' WHERE order_id = $1", [id]);
    } else if (to === 'DELIVERED') {
      await t.query("UPDATE deliveries SET status = 'delivered' WHERE order_id = $1", [id]);
      await t.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1', [d.rider_id]);
      await settle(t, id, o.total);
    } else if (to === 'CANCELLED') {
      await t.query('UPDATE orders SET cancel_reason = $2 WHERE id = $1', [id, reason ?? `cancelled_by_${who.role}`]);
      if (d) await cancelDelivery(t, id, d);
      await refundIfPaid(t, id);
    }
    await addEvent(t, id, 'STATUS_CHANGED', who, { from: o.status, to, data: reason ? { reason } : {} });
  });
  await publishOrder(ctx, id);
  if (to === 'READY') await enqueueDispatch(ctx, [id]);
}

async function cancelDelivery(t: Tx, id: string, d: { status: string; rider_id: string | null }) {
  const { rows: [offer] } = await t.query(
    `UPDATE offers SET status = CASE status WHEN 'open' THEN 'withdrawn' ELSE 'released' END, responded_at = now()
      WHERE order_id = $1 AND status IN ('open','accepted') RETURNING rider_id`, [id]);
  await t.query("UPDATE deliveries SET status = 'cancelled' WHERE order_id = $1", [id]);
  if (offer) {
    const column = d.status === 'offered' ? 'open_offers' : 'active_orders';
    await t.query(`UPDATE riders SET ${column} = ${column} - 1 WHERE id = $1`, [offer.rider_id]);
  }
}
