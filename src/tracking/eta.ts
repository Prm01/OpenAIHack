import { distanceM, type Point } from '../lib/geo.js';

const ROAD_FACTOR = 1.3; // roads are longer than a straight line
const SPEED_MPS = 6; // about 22 km/h door to door in city traffic
const PICKUP_SEC = 60;
const DROP_SEC = 90; // parking and stairs
const ASSIGN_SEC = 60;
const FIRST_MILE_SEC = 420; // used until a rider is known

export const travelSeconds = (a: Point, b: Point) => (distanceM(a, b) * ROAD_FACTOR) / SPEED_MPS;

/** One order the rider is carrying or collecting. */
export interface Stop { orderId: string; pickup: Point; drop: Point; pickedUp: boolean }

/** Seconds until the target order is dropped, going to the nearest possible stop each time. */
export function routeSeconds(from: Point, stops: Stop[], target: string): number {
  const todo = stops.map((s) => ({ ...s }));
  let at = from;
  let total = 0;
  while (todo.length) {
    let best = todo[0]!;
    let bestSec = Infinity;
    for (const s of todo) {
      const sec = travelSeconds(at, s.pickedUp ? s.drop : s.pickup);
      if (sec < bestSec) { best = s; bestSec = sec; }
    }
    total += bestSec;
    if (best.pickedUp) {
      if (best.orderId === target) return Math.round(total + DROP_SEC);
      total += DROP_SEC;
      at = best.drop;
      todo.splice(todo.indexOf(best), 1);
    } else {
      total += PICKUP_SEC;
      at = best.pickup;
      best.pickedUp = true;
    }
  }
  throw new Error(`Order ${target} is not on this route`);
}

interface Timing { pickup_lat: number; pickup_lng: number; drop_lat: number; drop_lng: number; prep_minutes: number }
const lastMile = (o: Timing) =>
  travelSeconds({ lat: o.pickup_lat, lng: o.pickup_lng }, { lat: o.drop_lat, lng: o.drop_lng }) + PICKUP_SEC + DROP_SEC;

/** Dispatch starts when food is ready, so here the first mile comes after cooking, not during it. */
const beforeRider = (o: Timing, prepLeftSec: number) => Math.round(prepLeftSec + ASSIGN_SEC + FIRST_MILE_SEC + lastMile(o));

/** The first promise includes a 5 minute buffer. Lateness is measured against it. */
export const firstPromiseSeconds = (o: Timing) => beforeRider(o, o.prep_minutes * 60) + 300;

export interface Eta {
  seconds: number; minutes: number; low_minutes: number; high_minutes: number; arrives_at: string;
  /** rider_position is live, last_known_position is old, typical_times means no rider yet */
  basis: 'rider_position' | 'last_known_position' | 'typical_times';
}

export interface EtaInput extends Timing { id: string; status: string; accepted_at: Date | null }
export function estimate(
  o: EtaInput, rider: (Point & { fresh: boolean }) | null, stops: Stop[], now = Date.now(),
): Eta | null {
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return null;
  let seconds: number;
  let basis: Eta['basis'] = 'typical_times';
  if (rider && stops.some((s) => s.orderId === o.id)) {
    seconds = routeSeconds(rider, stops, o.id);
    basis = rider.fresh ? 'rider_position' : 'last_known_position';
  } else {
    const prep = o.prep_minutes * 60;
    // Overdue cooking still needs some time, so never claim the food is about to be ready.
    const left = o.status === 'PLACED' ? prep : o.status === 'ACCEPTED'
      ? Math.max(120, prep - (now - o.accepted_at!.getTime()) / 1000) : 0;
    seconds = beforeRider(o, left);
  }
  const spread = Math.max(60, seconds * (basis === 'rider_position' ? 0.15 : 0.25));
  return {
    seconds,
    minutes: Math.max(1, Math.ceil(seconds / 60)),
    low_minutes: Math.max(1, Math.floor((seconds - spread) / 60)),
    high_minutes: Math.max(2, Math.ceil((seconds + spread) / 60)),
    arrives_at: new Date(now + seconds * 1000).toISOString(),
    basis,
  };
}
