import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { bestTogether, compare, nearestFirst } from '../src/dispatch/planner.js';
import { tx, type Tx } from '../src/lib/db.js';
import { recount } from '../src/ops/auditor.js';
import { boot, client, sleep } from './helpers.js';

let app: App;
let c: ReturnType<typeof client>;
beforeAll(async () => { app = await boot(); c = client(app); });
afterAll(() => app.close());

/** An order that waits in the kitchen, with the crash already planned. */
async function plan(moment: 'offer' | 'accept') {
  const a = await c.actors({ riders: 1, rider_capacity: 2 });
  const [rider, shop] = [a.riders[0]!, a.restaurants[0]!];
  await c.ping(rider, a.near);
  const { body: order } = await c.create(a.customers[0]!, shop);
  await c.paid(order);
  await c.status(order.id, shop, 'ACCEPTED');
  expect((await c.call('POST', '/api/eval/crash', null, { order_id: order.id, moment })).status).toBe(201);
  await c.status(order.id, shop, 'READY');
  const crash = async () => (await c.call('GET', `/api/eval/crash/${order.id}`)).body;
  const counters = async () => (await app.ctx.db.query('SELECT active_orders, open_offers FROM riders WHERE id = $1', [rider.id])).rows[0];
  return { order, rider, crash, counters };
}

describe('crashes', () => {
  it('survives a database connection that drops between two queries', async () => {
    await expect(tx(app.ctx.db, async (t) => {
      const { rows: [r] } = await t.query('SELECT pg_backend_pid() AS pid');
      await app.ctx.db.query('SELECT pg_terminate_backend($1)', [r.pid]);
      await sleep(200); // no query is running when the bad news arrives
      await t.query('SELECT 1');
    })).rejects.toThrow();
    expect((await c.call('GET', '/readyz')).status).toBe(200);
  });

  it('undoes a half-made offer and makes it again', async () => {
    const { order, rider, crash, counters } = await plan('offer');
    const offer = await c.waitOffer(rider);
    expect(await crash()).toMatchObject({ state: 'crashed', before: { offers: 1, reserved: 1 }, after: { offers: 0, reserved: 0 } });
    expect(await counters()).toEqual({ active_orders: 0, open_offers: 1 });
    expect((await app.ctx.db.query('SELECT 1 FROM offers WHERE order_id = $1', [order.id])).rowCount).toBe(1);
    expect((await c.accept(rider, offer.offer_id)).status).toBe(200);
  });

  it('undoes a half-made accept, and the second try counts once', async () => {
    const { rider, crash, counters } = await plan('accept');
    const offer = await c.waitOffer(rider);
    const first = await c.accept(rider, offer.offer_id);
    expect(first).toMatchObject({ status: 500, body: { code: 'internal_error' } });
    expect(await crash()).toMatchObject({ before: { carried: 1, reserved: 0 }, after: { carried: 0, reserved: 1 } });
    expect((await c.accept(rider, offer.offer_id)).body).toMatchObject({ status: 'accepted', already_accepted: false });
    expect(await counters()).toEqual({ active_orders: 1, open_offers: 0 });
  });

  it('works when another server does the crash', async () => {
    const other = await boot({ mode: 'worker' });
    try {
      for (let i = 0; i < 4; i++) {
        const { rider, crash } = await plan('offer');
        await c.waitOffer(rider);
        expect(await crash()).toMatchObject({ state: 'crashed', after: { offers: 0, reserved: 0 } });
      }
    } finally { await other.close(); }
  });

  it('refuses orders that are not from a test', async () => {
    expect((await c.call('POST', '/api/eval/crash', null, { order_id: crypto.randomUUID(), moment: 'offer' })).status).toBe(404);
    expect((await c.call('POST', '/api/eval/crash', null, { order_id: crypto.randomUUID(), moment: 'lunch' })).status).toBe(400);
  });
});

describe('auditor', () => {
  it('accepts honest orders, and notices each kind of damage', async () => {
    const served = async (capacity: number) => {
      const a = await c.actors({ riders: 1, rider_capacity: capacity });
      await c.ping(a.riders[0]!, a.near);
      const id = await c.ready(a.customers[0]!, a.restaurants[0]!);
      await c.accept(a.riders[0]!, (await c.waitOffer(a.riders[0]!)).offer_id);
      return { id, rider: a.riders[0]! };
    };
    const [one, two] = [await served(1), await served(1)];

    // Other tests damage data in this database on purpose. So count, change something, and count again in one frozen
    // view of the database that is rolled back. The answer is only what this change did.
    const added = async (change: (t: Tx) => Promise<unknown>) => {
      let found: string[] = [];
      await tx(app.ctx.db, async (t) => {
        await t.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const old = new Map((await recount(t)).rules.map((r) => [r.rule, r.broken]));
        await change(t);
        found = (await recount(t)).rules.filter((r) => r.broken > old.get(r.rule)!).map((r) => r.rule);
        throw new Error('undo');
      }).catch((err: Error) => { if (err.message !== 'undo') throw err; });
      return found;
    };
    const total = '(SELECT total FROM orders WHERE id = $1)';
    const pay = (posting: string, sign: string) => (t: Tx) => t.query(
      `INSERT INTO ledger_entries (posting_id, order_id, account, amount) VALUES ('${posting}', $1, 'customer', -(${sign}${total})), ('${posting}', $1, 'held', ${sign}${total})`, [one.id]);
    expect(await added(async (t) => { await pay('again', '')(t); await pay('back', '-')(t); })).toEqual([]); // paid twice, one returned
    expect(await added(pay('again', ''))).toEqual(['money_adds_up']);
    expect(await added((t) => t.query("UPDATE ledger_entries SET amount = amount + 1 WHERE order_id = $1 AND account = 'held'", [one.id]))).toEqual(['money_adds_up']);
    expect(await added((t) => t.query("INSERT INTO order_events (order_id, type, actor_role) VALUES ($1, 'RIDER_ASSIGNED', 'rider')", [one.id]))).toEqual(['one_rider_per_order']);
    expect(await added((t) => t.query('UPDATE riders SET active_orders = 0 WHERE id = $1', [one.rider.id]))).toEqual(['counters_match_records']);
    expect(await added((t) => t.query("UPDATE payments SET status = 'pending' WHERE order_id = $1", [one.id]))).toEqual(['paid_before_cooking']);
    expect(await added((t) => t.query("UPDATE deliveries SET status = 'unassigned', next_dispatch_at = NULL WHERE order_id = $1", [one.id]))).toContain('no_order_forgotten');
    expect(await added((t) => t.query('UPDATE deliveries SET rider_id = $2 WHERE order_id = $1', [two.id, one.rider.id]))).toContain('never_over_capacity');
  });
  it('answers everybody without a login', async () => {
    expect((await c.call('GET', '/api/audit')).body).toMatchObject({ ok: expect.any(Boolean), orders: expect.any(Number), rules: expect.any(Array) });
  });
});

describe('planner', () => {
  it('finds the best plan, checked against every possible plan', () => {
    const all = (n: number, m: number): number[][] => (n === 0 ? [[]] : all(n - 1, m).flatMap((p) => Array.from({ length: m }, (_, r) => r).filter((r) => !p.includes(r)).map((r) => [...p, r])));
    const total = (cost: number[][], pairs: number[]) => pairs.reduce((s, r, o) => s + cost[o]![r]!, 0);
    for (let i = 0; i < 200; i++) {
      const [n, m] = [1 + (i % 4), 4 + (i % 3)];
      const cost = Array.from({ length: n }, () => Array.from({ length: m }, () => Math.floor(Math.random() * 100)));
      const pairs = bestTogether(cost);
      expect(new Set(pairs).size).toBe(n);
      expect(total(cost, pairs)).toBe(Math.min(...all(n, m).map((p) => total(cost, p))));
    }
  });
  it('gives a single order to the nearest rider, both ways', () => {
    expect([nearestFirst([[5, 2, 9]]), bestTogether([[5, 2, 9]])]).toEqual([[1], [1]]);
    expect([nearestFirst([[1, 2], [1, 9]]), bestTogether([[1, 2], [1, 9]])]).toEqual([[0, 1], [1, 0]]); // 1 + 9 against 2 + 1
  });
  it('answers the same rush the same way, and checks its input', async () => {
    expect(compare(12, 16, 7)).toEqual(compare(12, 16, 7));
    const ok = await c.call('POST', '/api/eval/plan', null, { orders: 12, riders: 16, seed: 7 });
    expect(ok.body.together.total_m).toBeLessThanOrEqual(ok.body.nearest.total_m);
    expect((await c.call('POST', '/api/eval/plan', null, { orders: 400, riders: 16, seed: 7 })).status).toBe(400);
  });
});
