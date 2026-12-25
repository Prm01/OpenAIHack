import type { Ctx } from '../context.js';
import type { Point } from '../lib/geo.js';
import { offset } from '../lib/geo.js';

const RADIUS_M = 5000;
const BASE_BONUS = 2000; // paise

export interface Surge { multiplier: number; waiting_orders: number; free_slots: number; rider_bonus: number }

/** 1.0 while there is at least one free slot per waiting order, rising to 2.0 at five orders per slot. */
export const surgeMultiplier = (waiting: number, free: number) =>
  Math.round(Math.min(2, 1 + Math.max(0, waiting / Math.max(1, free) - 1) * 0.25) * 100) / 100;

const cache = new Map<string, { until: number; value: Promise<Surge> }>();

/** Demand against supply around a point, cached for 3 s per cell of about 1 km. */
export function surgeAt(ctx: Ctx, p: Point, sample = false): Promise<Surge> {
  const key = `${ctx.config.databaseUrl}|${p.lat.toFixed(2)}|${p.lng.toFixed(2)}|${sample}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.until > now) return hit.value;
  if (cache.size > 5000) cache.clear();
  const value = measure(ctx, p, sample);
  cache.set(key, { until: now + 3000, value });
  value.catch(() => cache.delete(key));
  return value;
}

async function measure(ctx: Ctx, p: Point, sample: boolean): Promise<Surge> {
  const ne = offset(p, RADIUS_M, RADIUS_M);
  const sw = offset(p, -RADIUS_M, -RADIUS_M);
  const riders = await ctx.locations.nearby(p, RADIUS_M, 1000);
  const { rows: [r] } = await ctx.db.query(
    `SELECT (SELECT count(*)::int FROM deliveries d JOIN orders o ON o.id = d.order_id JOIN restaurants s ON s.id = o.restaurant_id
              WHERE s.is_sample = $6 AND d.status IN ('unassigned','offered') AND o.pickup_lat BETWEEN $1 AND $2 AND o.pickup_lng BETWEEN $3 AND $4) AS waiting,
            (SELECT coalesce(sum(capacity - active_orders), 0)::int FROM riders WHERE id = ANY($5) AND is_sample = $6) AS free`,
    [sw.lat, ne.lat, sw.lng, ne.lng, riders.map((x) => x.riderId), sample]);
  const multiplier = surgeMultiplier(r.waiting, r.free);
  return { multiplier, waiting_orders: r.waiting, free_slots: r.free, rider_bonus: Math.round(BASE_BONUS * (multiplier - 1)) };
}
