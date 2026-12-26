import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { doc } from '../lib/schemas.js';

/**
 * What if dispatch planned a whole rush together, instead of order by order? This file answers that with numbers.
 * It does not change real dispatch: the brief asks for the nearest free rider, and a joint plan sometimes gives an
 * order to the second nearest, so that another customer does not get a rider from far away.
 */
export interface Spot { x: number; y: number } // metres
export interface Plan { pairs: number[]; total_m: number; longest_m: number }

const metres = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.y - b.y);
const describe = (pairs: number[], cost: number[][]): Plan => {
  const each = pairs.map((r, o) => cost[o]![r]!);
  return { pairs, total_m: Math.round(each.reduce((s, m) => s + m, 0)), longest_m: Math.round(Math.max(...each)) };
};

/** What the live system does: orders in the sequence they became ready, each takes the nearest rider still free. */
export function nearestFirst(cost: number[][]): number[] {
  const taken = new Set<number>();
  return cost.map((row) => {
    let best = -1;
    row.forEach((m, r) => { if (!taken.has(r) && (best < 0 || m < row[best]!)) best = r; });
    taken.add(best);
    return best;
  });
}

/**
 * The Hungarian method: the pairs with the smallest possible total. Needs at least as many riders as orders.
 * It adds one order at a time. If that order wants a rider who is taken, it finds the cheapest chain of swaps.
 * The two price lists (u for orders, v for riders) keep every reduced cost at zero or more, so the first free
 * rider that the search reaches is the cheapest one. Work: orders² x riders.
 */
export function bestTogether(cost: number[][]): number[] {
  const n = cost.length;
  const m = cost[0]?.length ?? 0;
  if (n > m) throw new Error('More orders than riders');
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(m + 1).fill(0);
  const orderOf = new Array<number>(m + 1).fill(0); // which order each rider has, 0 for none. Both lists count from 1
  for (let i = 1; i <= n; i++) {
    const cameFrom = new Array<number>(m + 1).fill(0);
    const least = new Array<number>(m + 1).fill(Infinity);
    const seen = new Array<boolean>(m + 1).fill(false);
    let r = 0;
    orderOf[0] = i;
    do {
      seen[r] = true;
      const o = orderOf[r]!;
      let step = Infinity;
      let next = 0;
      for (let j = 1; j <= m; j++) {
        if (seen[j]) continue;
        const extra = cost[o - 1]![j - 1]! - u[o]! - v[j]!;
        if (extra < least[j]!) { least[j] = extra; cameFrom[j] = r; }
        if (least[j]! < step) { step = least[j]!; next = j; }
      }
      for (let j = 0; j <= m; j++) {
        if (seen[j]) { u[orderOf[j]!]! += step; v[j]! -= step; } else least[j]! -= step;
      }
      r = next;
    } while (orderOf[r] !== 0);
    for (; r; r = cameFrom[r]!) orderOf[r] = orderOf[cameFrom[r]!]!; // do the swaps
  }
  const pairs = new Array<number>(n);
  orderOf.forEach((o, r) => { if (r && o) pairs[o - 1] = r - 1; });
  return pairs;
}

/** Repeatable random numbers (mulberry32), so everybody who asks for rush 7 gets the same rush 7. */
function dice(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const SIZE_M = 4000;
const SAMPLE = 50;

export function rush(orders: number, riders: number, seed: number) {
  const next = dice(seed);
  const spots = (n: number): Spot[] => Array.from({ length: n }, () => ({ x: Math.round(next() * SIZE_M), y: Math.round(next() * SIZE_M) }));
  const kitchens = spots(orders);
  const crew = spots(riders);
  const cost = kitchens.map((k) => crew.map((r) => metres(k, r)));
  return { kitchens, riders: crew, nearest: describe(nearestFirst(cost), cost), together: describe(bestTogether(cost), cost) };
}

export function compare(orders: number, riders: number, seed: number) {
  const sum = { nearest: 0, together: 0, nearestLongest: 0, togetherLongest: 0 };
  for (let i = 0; i < SAMPLE; i++) {
    const r = rush(orders, riders, 1000 + i); // always the same 50, so the average cannot be picked
    sum.nearest += r.nearest.total_m; sum.together += r.together.total_m;
    sum.nearestLongest += r.nearest.longest_m; sum.togetherLongest += r.together.longest_m;
  }
  const per = (n: number) => Math.round(n / SAMPLE);
  return {
    size_m: SIZE_M, ...rush(orders, riders, seed),
    average: {
      rushes: SAMPLE, nearest_m: Math.round(sum.nearest / SAMPLE / orders), together_m: Math.round(sum.together / SAMPLE / orders),
      nearest_longest_m: per(sum.nearestLongest), together_longest_m: per(sum.togetherLongest),
    },
  };
}

const Body = Type.Object({
  orders: Type.Integer({ minimum: 1, maximum: 30 }), riders: Type.Integer({ minimum: 1, maximum: 40 }),
  seed: Type.Integer({ minimum: 1, maximum: 999 }),
});

export function plannerRoutes(app: FastifyInstance) {
  app.post<{ Body: Static<typeof Body> }>('/api/eval/plan', {
    schema: doc('Test hooks', 'Compare nearest-first with one plan for the whole rush', {
      body: Body, public: true, description: 'A calculation on made-up places. Each rider takes one order, so riders may not be fewer than orders. Real dispatch is not touched.',
    }),
  }, async (req) => compare(req.body.orders, Math.max(req.body.orders, req.body.riders), req.body.seed));
}
