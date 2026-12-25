import { distanceM, type Point } from '../lib/geo.js';
import { routeSeconds, type Stop } from '../tracking/eta.js';

const SAME_PICKUP_M = 300;
const MAX_ADDED_DELAY_SEC = 480;
const BATCH_BONUS_M = 500;
const BUSY_PENALTY_M = 1500;

export interface Candidate extends Point { riderId: string; distanceM: number; stops: Stop[] }
export interface Ranked extends Candidate { batched: boolean; score: number }

/** Two orders fit one trip when pickups are together and no earlier customer waits much longer. */
export function fitsBatch(c: Candidate, order: Stop): boolean {
  if (!c.stops.length) return false;
  if (!c.stops.every((s) => !s.pickedUp && distanceM(s.pickup, order.pickup) <= SAME_PICKUP_M)) return false;
  const both = [...c.stops, order];
  return c.stops.every((s) => routeSeconds(c, both, s.orderId) - routeSeconds(c, c.stops, s.orderId) <= MAX_ADDED_DELAY_SEC);
}

/** Nearest first. A good batch counts as closer; a rider busy elsewhere counts as further, less so in a surge. */
export function rank(candidates: Candidate[], order: Stop, surge: number): Ranked[] {
  return candidates.map((c) => {
    const batched = fitsBatch(c, order);
    const adjust = batched ? -BATCH_BONUS_M : c.stops.length ? BUSY_PENALTY_M / surge : 0;
    return { ...c, batched, score: c.distanceM + adjust };
  }).sort((a, b) => a.score - b.score);
}
