import type { Actor } from '../auth/auth.js';
import type { Ctx } from '../context.js';
import { ApiError, notFound } from '../lib/errors.js';
import { tx, type Tx } from '../lib/db.js';
import { distanceM } from '../lib/geo.js';
import { crashNow } from '../evalhooks/crash.js';
import { addEvent } from '../orders/service.js';
import { riderStops } from '../tracking/view.js';
import { enqueueDispatch, publishOrder } from './events.js';
import { rank, type Ranked } from './ranking.js';
import { surgeAt } from './surge.js';
import { explain, type RiderState } from './decision.js';

/** Enough for almost every order. Only when all of them are full does dispatch look at everybody in range. */
const NEAREST = 60;
const EVERYBODY = 2000;

const SYSTEM = { id: null, role: 'system' } as const;

/**
 * One dispatch attempt for one READY order. Runs in the queue worker only.
 * Ranking reads Redis and is a suggestion. The transaction below decides, and it is safe
 * even if many workers run it for the same order or the same rider at once.
 */
export async function dispatchOrder(ctx: Ctx, orderId: string): Promise<'offered' | 'retry' | 'skipped'> {
  const { rows: [d] } = await ctx.db.query(
    `SELECT d.attempts, d.round, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng, r.is_sample
       FROM deliveries d JOIN orders o ON o.id = d.order_id JOIN restaurants r ON r.id = o.restaurant_id WHERE d.order_id = $1 AND d.status = 'unassigned'`, [orderId]);
  if (!d) return 'skipped';
  const pickup = { lat: d.pickup_lat, lng: d.pickup_lng };
  const order = { orderId, pickup, drop: { lat: d.drop_lat, lng: d.drop_lng }, pickedUp: false };

  const surge = await surgeAt(ctx, pickup, d.is_sample);
  const radii = ctx.config.dispatchRadiiM;
  // Widen after each failed attempt, and start one step wider in a surge.
  const step = Math.min(d.attempts + (surge.multiplier >= 1.5 ? 1 : 0), radii.length - 1);
  const radius = radii[step]!;
  const look = async (limit: number) => {
    const near = await ctx.locations.nearby(pickup, radius, limit);
    const { rows } = await ctx.db.query<RiderState>(
      `SELECT r.id, r.active_orders + r.open_offers AS load, r.capacity,
              (SELECT f.status FROM offers f WHERE f.order_id = $2 AND f.rider_id = r.id
                  AND (f.status IN ('rejected','released') OR (f.status = 'expired' AND f.round = $3)) LIMIT 1) AS answered
         FROM riders r WHERE r.id = ANY($1) AND r.is_sample = $4`,
      [near.map((n) => n.riderId), orderId, d.round, d.is_sample]);
    const state = new Map(rows.map((r) => [r.id, r]));
    const known = near.filter((n) => state.has(n.riderId));
    const free = known.filter((n) => { const r = state.get(n.riderId)!; return r.load < r.capacity && !r.answered; });
    return { near, known, free, state };
  };
  let seen = await look(NEAREST);
  if (!seen.free.length && seen.near.length > NEAREST / 2) seen = await look(EVERYBODY);
  const stops = await riderStops(ctx.db, seen.free.map((n) => n.riderId), true);
  const ranked = rank(seen.free.map((n) => ({ ...n, stops: stops.get(n.riderId) ?? [] })), order, surge.multiplier);

  return tx(ctx.db, async (t) => {
    const { rows: [now] } = await t.query('SELECT status, round FROM deliveries WHERE order_id = $1 FOR NO KEY UPDATE', [orderId]);
    if (now?.status !== 'unassigned') return 'skipped'; // another worker, or a cancel, got here first
    const winner = now.round === d.round ? await reserveFirst(t, ranked) : null;
    if (!winner) {
      await scheduleRetry(t, orderId, { round: d.round, canWiden: step < radii.length - 1, lostRace: ranked.length > 0 });
      return 'retry';
    }
    const { rows: [offer] } = await t.query(
      `INSERT INTO offers (order_id, rider_id, round, distance_m, batched, bonus, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6, clock_timestamp() + make_interval(secs => $7)) RETURNING id`,
      [orderId, winner.riderId, d.round, Math.round(winner.distanceM), winner.batched, surge.rider_bonus, ctx.config.offerTtlMs / 1000]);
    const { rows: [saved] } = await t.query("UPDATE deliveries SET status = 'offered', next_dispatch_at = NULL WHERE order_id = $1 RETURNING crash_test", [orderId]);
    await t.query(
      `INSERT INTO dispatch_decisions (order_id, offer_id, round, radius_m, surge, riders_seen, candidates) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [orderId, offer.id, d.round, radius, surge.multiplier, seen.known.length, JSON.stringify(explain(seen.known, seen.state, ranked, winner))]);
    if (saved.crash_test && ctx.config.evalMode) await crashNow(ctx.db, t, 'offer', orderId, winner.riderId);
    return 'offered';
  });
}

/** An open offer takes a capacity slot at once, so an accept can never overfill a rider. */
async function reserveFirst(t: Tx, ranked: Ranked[]): Promise<Ranked | null> {
  for (const c of ranked) {
    const res = await t.query(
      'UPDATE riders SET open_offers = open_offers + 1 WHERE id = $1 AND active_orders + open_offers < capacity', [c.riderId]);
    if (res.rowCount === 1) return c;
  }
  return null;
}

async function scheduleRetry(t: Tx, orderId: string, o: { round: number; canWiden: boolean; lostRace: boolean }) {
  // Look further away before asking anyone twice. Only when the search is at its widest, and
  // everyone in it let the offer time out, does a new round ask the same riders again.
  const { rows: [tried] } = await t.query(
    "SELECT 1 FROM offers WHERE order_id = $1 AND round = $2 AND status = 'expired' LIMIT 1", [orderId, o.round]);
  const newRound = !o.lostRace && !o.canWiden && Boolean(tried);
  await t.query(
    `UPDATE deliveries SET attempts = attempts + $2, round = round + $3, next_dispatch_at = now() + make_interval(secs => $4)
      WHERE order_id = $1`, [orderId, o.lostRace ? 0 : 1, newRound ? 1 : 0, o.lostRace || o.canWiden || newRound ? 0.3 : 2]);
}

interface OfferRow { id: string; order_id: string; rider_id: string; status: string; live: boolean }

/** Locks delivery, then offer. Same order as everywhere else. */
async function lockOffer(t: Tx, offerId: string, orderId: string): Promise<{ offer: OfferRow; delivery: { status: string; rider_id: string | null } }> {
  const { rows: [delivery] } = await t.query('SELECT status, rider_id FROM deliveries WHERE order_id = $1 FOR NO KEY UPDATE', [orderId]);
  // clock_timestamp() and not now(): waiting for the lock may have used up the last moments.
  const { rows: [offer] } = await t.query('SELECT *, expires_at > clock_timestamp() AS live FROM offers WHERE id = $1 FOR NO KEY UPDATE', [offerId]);
  return { offer, delivery };
}

async function findOffer(ctx: Ctx, riderId: string, offerId: string): Promise<string> {
  const { rows: [o] } = await ctx.db.query('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
  if (!o) throw notFound('Offer');
  return o.order_id;
}

export async function acceptOffer(ctx: Ctx, rider: Actor, offerId: string) {
  const orderId = await findOffer(ctx, rider.id, offerId);
  const repeated = await tx(ctx.db, async (t) => {
    const { offer } = await lockOffer(t, offerId, orderId);
    if (offer.status === 'accepted') return true; // double tap or a retry after a lost response
    if (offer.status === 'expired' || (offer.status === 'open' && !offer.live)) {
      throw new ApiError(409, 'offer_expired', 'This offer has expired and moves to another rider.');
    }
    if (offer.status !== 'open') throw new ApiError(409, 'offer_closed', `This offer was already ${offer.status}.`);
    await t.query("UPDATE offers SET status = 'accepted', responded_at = clock_timestamp() WHERE id = $1", [offerId]);
    const { rows: [saved] } = await t.query("UPDATE deliveries SET status = 'assigned', rider_id = $2, assigned_at = now() WHERE order_id = $1 RETURNING crash_test", [orderId, rider.id]);
    await t.query('UPDATE riders SET open_offers = open_offers - 1, active_orders = active_orders + 1 WHERE id = $1', [rider.id]);
    await addEvent(t, orderId, 'RIDER_ASSIGNED', rider, { data: { offer_id: offerId } });
    if (saved.crash_test && ctx.config.evalMode) await crashNow(ctx.db, t, 'accept', orderId, rider.id);
    return false;
  });
  if (!repeated) await publishOrder(ctx, orderId);
  return { offer_id: offerId, order_id: orderId, status: 'accepted', already_accepted: repeated };
}

/** Closes an open offer and puts the order back in the queue. */
async function closeOffer(ctx: Ctx, offerId: string, orderId: string, to: 'expired' | 'rejected' | 'withdrawn'): Promise<boolean> {
  const closed = await tx(ctx.db, async (t) => {
    const { offer } = await lockOffer(t, offerId, orderId);
    if (offer.status !== 'open' || (to === 'expired' && offer.live)) return false;
    await t.query('UPDATE offers SET status = $2, responded_at = clock_timestamp() WHERE id = $1', [offerId, to]);
    await t.query("UPDATE deliveries SET status = 'unassigned', next_dispatch_at = now() WHERE order_id = $1", [orderId]);
    await t.query('UPDATE riders SET open_offers = open_offers - 1 WHERE id = $1', [offer.rider_id]);
    return true;
  });
  if (closed) await enqueueDispatch(ctx, [orderId]);
  return closed;
}

export async function rejectOffer(ctx: Ctx, rider: Actor, offerId: string) {
  const orderId = await findOffer(ctx, rider.id, offerId);
  if (!(await closeOffer(ctx, offerId, orderId, 'rejected'))) throw new ApiError(409, 'offer_closed', 'This offer is no longer open.');
  return { offer_id: offerId, order_id: orderId, status: 'rejected' };
}

/**
 * The rider pressed Go offline. Open offers move on now instead of after 30 seconds. They count as withdrawn and
 * not as rejected, so the same rider can get the order again after coming back. Accepted orders stay with them.
 */
export async function goOffline(ctx: Ctx, rider: Actor) {
  await ctx.locations.goOffline(rider.id); // first, so the order is not offered to the same rider again
  const { rows } = await ctx.db.query("SELECT id, order_id FROM offers WHERE rider_id = $1 AND status = 'open'", [rider.id]);
  await Promise.all(rows.map((o) => closeOffer(ctx, o.id, o.order_id, 'withdrawn')));
  return { online: false };
}

/** Takes a not yet collected order back from a rider: at their own request, or by ops when they vanish. */
export async function releaseOrder(ctx: Ctx, actor: Actor, riderId: string, orderId: string) {
  await tx(ctx.db, async (t) => {
    const { rows: [d] } = await t.query('SELECT status, rider_id FROM deliveries WHERE order_id = $1 FOR NO KEY UPDATE', [orderId]);
    if (!d || d.rider_id !== riderId) throw notFound('Order');
    if (d.status !== 'assigned') throw new ApiError(409, 'cannot_release', 'Only an order that is not picked up yet can be given back.');
    await t.query("UPDATE offers SET status = 'released', responded_at = now() WHERE order_id = $1 AND status = 'accepted'", [orderId]);
    await t.query("UPDATE deliveries SET status = 'unassigned', rider_id = NULL, assigned_at = NULL, next_dispatch_at = now() WHERE order_id = $1", [orderId]);
    await t.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1', [riderId]);
    await addEvent(t, orderId, 'RIDER_RELEASED', actor);
  });
  await publishOrder(ctx, orderId);
  await enqueueDispatch(ctx, [orderId]);
  return { order_id: orderId, status: 'released' };
}

/**
 * Ops picks the rider by hand. It obeys the same rules as an offer: one rider per order, never over capacity.
 * An open offer to someone else is withdrawn, so their later accept gets 409.
 */
export async function assignManually(ctx: Ctx, admin: Actor, orderId: string, riderId: string) {
  const pos = await ctx.locations.position(riderId).catch(() => null);
  await tx(ctx.db, async (t) => {
    const { rows: [d] } = await t.query('SELECT status, round FROM deliveries WHERE order_id = $1 FOR NO KEY UPDATE', [orderId]);
    if (!d) throw notFound('A delivery for this order');
    if (d.status !== 'unassigned' && d.status !== 'offered') {
      throw new ApiError(409, 'cannot_assign', `The delivery is ${d.status}. Only a ready order without a rider can be assigned.`, { delivery_status: d.status });
    }
    const { rows: [open] } = await t.query(
      "UPDATE offers SET status = 'withdrawn', responded_at = clock_timestamp() WHERE order_id = $1 AND status = 'open' RETURNING rider_id", [orderId]);
    // Two riders can change here, the only place where that happens. Locking them by id order avoids a deadlock.
    const { rows: riders } = await t.query('SELECT id FROM riders WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE', [[riderId, open?.rider_id].filter(Boolean)]);
    if (!riders.some((r) => r.id === riderId)) throw notFound('Rider');
    if (open) await t.query('UPDATE riders SET open_offers = open_offers - 1 WHERE id = $1', [open.rider_id]);
    const taken = await t.query(
      'UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1 AND active_orders + open_offers < capacity', [riderId]);
    if (!taken.rowCount) throw new ApiError(409, 'rider_full', 'This rider has no free capacity.');
    const { rows: [o] } = await t.query('SELECT pickup_lat AS lat, pickup_lng AS lng FROM orders WHERE id = $1', [orderId]);
    await t.query(
      `INSERT INTO offers (order_id, rider_id, status, round, distance_m, expires_at, responded_at)
       VALUES ($1,$2,'accepted',$3,$4, clock_timestamp(), clock_timestamp())`, [orderId, riderId, d.round, pos ? Math.round(distanceM(pos, o)) : 0]);
    await t.query("UPDATE deliveries SET status = 'assigned', rider_id = $2, assigned_at = now(), next_dispatch_at = NULL WHERE order_id = $1", [orderId, riderId]);
    await addEvent(t, orderId, 'RIDER_ASSIGNED', admin, { data: { rider_id: riderId, manual: true } });
  });
  await publishOrder(ctx, orderId);
  return { order_id: orderId, rider_id: riderId, status: 'assigned' };
}

export async function expireDueOffers(ctx: Ctx): Promise<number> {
  const { rows } = await ctx.db.query(
    "SELECT id, order_id FROM offers WHERE status = 'open' AND expires_at <= clock_timestamp() ORDER BY expires_at LIMIT 200");
  let n = 0;
  for (let i = 0; i < rows.length; i += 5) {
    const done = await Promise.all(rows.slice(i, i + 5).map((o) => closeOffer(ctx, o.id, o.order_id, 'expired')));
    n += done.filter(Boolean).length;
  }
  return n;
}
export { SYSTEM };
