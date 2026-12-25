import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { TEST_LOGINS } from '../src/auth/test-accounts.js';
import { audit } from '../src/evalhooks/loadtest.js';
import { closeOldTestOrders } from '../src/evalhooks/cleanup.js';
import { startCity } from '../src/sample/city.js';
import { area, boot, client, sleep, type Who } from './helpers.js';

let app: App;
let c: ReturnType<typeof client>;
const centre = area();
beforeAll(async () => {
  app = await boot({ sampleCity: centre, loadTest: { orders: 24, riders: 12, seconds: 2 } });
  await app.http.listen({ port: 0, host: '127.0.0.1' });
  c = client(app);
});
afterAll(() => app.close());
const as = async (role: string): Promise<Who> => (await c.call('POST', '/api/auth/login', null, TEST_LOGINS.find((l) => l.role === role))).body;
const until = async <T>(read: () => Promise<T>, good: (x: T) => boolean, ms = 12_000): Promise<T> => {
  for (const end = Date.now() + ms; ; await sleep(100)) { const x = await read(); if (good(x) || Date.now() > end) return x; }
};

describe('why this rider', () => {
  it('records the choice, and why the nearer riders were passed over', async () => {
    const a = await c.actors({ riders: 3, customers: 2, rider_capacity: 1 });
    const [near, mid, far] = a.riders as [Who, Who, Who];
    const at = (km: number) => ({ lat: a.near.lat + km / 111.32, lng: a.near.lng });
    await c.ping(near, at(0.1));
    const first = await c.ready(a.customers[0]!, a.restaurants[0]!);
    await c.accept(near, (await c.waitOffer(near)).offer_id);
    await Promise.all([c.ping(mid, at(0.5)), c.ping(far, at(1.5))]);
    const id = await c.ready(a.customers[1]!, a.restaurants[0]!);
    const offer = await c.waitOffer(mid);
    await c.call('POST', `/api/riders/${mid.id}/offers/${offer.offer_id}/reject`, mid);
    await c.accept(far, (await c.waitOffer(far)).offer_id);

    const { body } = await c.call('GET', `/api/orders/${id}/dispatch`, a.restaurants[0]);
    expect(body.decisions).toHaveLength(2);
    const seen = body.decisions.map((d: { candidates: { rider_id: string; result: string }[] }) => Object.fromEntries(d.candidates.map((x) => [x.rider_id, x.result])));
    expect(seen[0]).toEqual({ [near.id]: 'full', [mid.id]: 'asked', [far.id]: 'next_best' });
    expect(seen[1]).toEqual({ [near.id]: 'full', [mid.id]: 'said_no', [far.id]: 'asked' });
    expect(body.decisions.map((d: { answer: string }) => d.answer)).toEqual(['rejected', 'accepted']);
    expect(first).not.toBe(id);
    // The customer may read the reasons too, but not who the other riders are. Somebody else's order stays hidden.
    const mine = (await c.call('GET', `/api/orders/${id}/dispatch`, a.customers[1])).body.decisions;
    expect(mine).toHaveLength(body.decisions.length);
    expect(mine.every((d: object) => !('rider_name' in d))).toBe(true);
    const order = (await c.call('GET', `/api/orders/${id}`, a.customers[1])).body;
    const shown = mine.flatMap((d: { rider_id: string | null; candidates: { rider_id: string | null }[] }) => [d.rider_id, ...d.candidates.map((x) => x.rider_id)]);
    expect(shown.filter((x: string | null) => x && x !== order.rider_id)).toEqual([]);
    expect(shown.length).toBeGreaterThan(1);
    expect((await c.call('GET', `/api/orders/${id}/dispatch`, a.customers[0])).status).toBe(404);
    const other = await c.actors({});
    expect((await c.call('GET', `/api/orders/${id}/dispatch`, other.restaurants[0])).status).toBe(404);
  });

  it('finds a free rider behind 70 full ones', async () => {
    const a = await c.actors({ riders: 71, rider_capacity: 1 });
    const free = a.riders[70]!;
    await Promise.all(a.riders.slice(0, 70).map((r) => c.ping(r, a.near)));
    await c.ping(free, { lat: a.near.lat + 0.01, lng: a.near.lng });
    await app.ctx.db.query('UPDATE riders SET active_orders = 1 WHERE id = ANY($1) AND id <> $2', [a.riders.map((r) => r.id), free.id]);
    const id = await c.ready(a.customers[0]!, a.restaurants[0]!);
    expect((await c.waitOffer(free)).order_id).toBe(id);
  });
});

describe('sample city beside a test', () => {
  it('sample riders never get an order of a test, and test riders never get a sample order', async () => {
    const a = await c.actors({ riders: 1 }, centre);
    const mine = await c.ready(a.customers[0]!, a.restaurants[0]!); // the only riders online here are sample riders
    const cook = await as('restaurant');
    const { rows: [guest] } = await app.ctx.db.query("SELECT id FROM users WHERE email = 'guest-of-the-test-kitchen@sample.invalid'");
    await c.ping(a.riders[0]!, centre);
    expect((await c.waitOffer(a.riders[0]!)).order_id).toBe(mine);
    const sent = await c.call('POST', '/api/sample/order', cook);
    expect(sent).toMatchObject({ status: 201 });
    const theirs = sent.body.order_id;
    for (const s of ['ACCEPTED', 'READY']) expect((await c.status(theirs, cook, s)).status).toBe(200);
    const { rows } = await until(() => app.ctx.db.query('SELECT r.is_sample FROM offers f JOIN riders r ON r.id = f.rider_id WHERE f.order_id = $1', [theirs]), (r) => r.rows.length > 0);
    expect(rows.every((r) => r.is_sample)).toBe(true);
    expect((await app.ctx.db.query('SELECT r.is_sample FROM offers f JOIN riders r ON r.id = f.rider_id WHERE f.order_id = $1', [mine])).rows.every((r) => !r.is_sample)).toBe(true);
    expect(guest).toBeTruthy();
  });

  it('sends the test rider an order when asked, even with other riders nearer', async () => {
    const rider = await as('rider');
    const me = (await c.call('GET', '/api/me', rider)).body;
    expect(me).toMatchObject({ is_test: true, role: 'rider' });
    await c.ping(rider, { lat: centre.lat + 0.009, lng: centre.lng });
    const { status, body } = await c.call('POST', '/api/sample/order', rider);
    expect(status).toBe(201);
    const o = await c.waitOffer(rider, 15_000);
    expect(o.order_id).toBe(body.order_id);
    expect((await c.accept(rider, o.offer_id)).status).toBe(200);
  });

  it('shows the test logins, and only a test login may send test orders', async () => {
    const { body } = await c.call('GET', '/api/config');
    expect(body.test_logins.map((l: { role: string }) => l.role)).toEqual(['customer', 'restaurant', 'rider', 'admin']);
    const a = await c.actors({});
    expect((await c.call('POST', '/api/sample/order', a.restaurants[0])).status).toBe(403);
    expect((await c.call('GET', '/api/restaurants')).body.restaurants.map((r: { name: string }) => r.name)).toContain('Your Test Kitchen');
  });

  it('shows the address to the rider, but a public test login never sees that of a real customer', async () => {
    const [kitchen, rider, tester] = [await as('restaurant'), await as('rider'), await as('customer')];
    const email = `${randomUUID()}@test.local`;
    const { body: real } = await c.call('POST', '/api/auth/register', null, { name: 'Real one', email, password: randomUUID() });
    const orderOf = async (who: { id: string; token: string }) => {
      const { status, body } = await c.call('POST', '/api/orders', who, { restaurant_id: kitchen.id, items: [{ name: 'Masala Dosa' }], dropoff: { ...centre, address: ' Flat 4B ' } }, { 'idempotency-key': randomUUID() });
      expect([status, body.dropoff.address]).toEqual([201, 'Flat 4B']);
      // A finished delivery, so the sample city leaves it alone.
      await app.ctx.db.query("INSERT INTO deliveries (order_id, rider_id, status) VALUES ($1, $2, 'delivered')", [body.id, rider.id]);
      return body.id as string;
    };
    const [mine, theirs] = [await orderOf(tester), await orderOf(real)];
    expect((await c.call('GET', `/api/orders/${mine}`, kitchen)).body.dropoff).toEqual(centre);
    expect((await c.call('GET', `/api/orders/${mine}`, rider)).body.dropoff.address).toBe('Flat 4B');
    expect((await c.call('GET', `/api/orders/${theirs}`, rider)).body.dropoff).toEqual(centre);
    expect((await c.call('GET', `/api/orders/${theirs}`, real)).body.dropoff.address).toBe('Flat 4B');
  });

  it('limits what the published admin login can do', async () => {
    const admin = await as('admin');
    const a = await c.actors({});
    const { body: o } = await c.create(a.customers[0]!, a.restaurants[0]!);
    expect((await c.status(o.id, admin, 'CANCELLED')).body).toMatchObject({ status: 403, code: 'test_admin_limit' });
    expect((await c.call('GET', `/api/orders/${o.id}`, admin)).body).toMatchObject({ id: o.id, dropoff: null });
    const user = (role: string) => ({ role, name: 'New one', email: `${randomUUID()}@test.local`, password: randomUUID(), location: centre });
    expect((await c.call('POST', '/api/admin/users', admin, user('admin'))).status).toBe(403);
    const { status, body: { id } } = await c.call('POST', '/api/admin/users', admin, user('restaurant'));
    expect(status).toBe(201);
    expect((await app.ctx.db.query('SELECT is_eval FROM restaurants WHERE id = $1', [id])).rows).toEqual([{ is_eval: true }]);
    expect((await c.call('POST', `/api/restaurants/${(await as('restaurant')).id}/menu`, await as('restaurant'), { name: 'X', price: 1 })).status).toBe(403);
    const { body: { order_id } } = await c.call('POST', '/api/sample/order', await as('restaurant'));
    expect((await c.status(order_id, admin, 'CANCELLED')).status).toBe(200);
  });
});

describe('load test', () => {
  it('runs one at a time over HTTP, and the database agrees with the outside view', async () => {
    const start = await Promise.all([1, 2, 3].map(() => c.call('POST', '/api/eval/load-test')));
    expect(start.map((r) => r.status).sort()).toEqual([202, 409, 409]);
    const { run } = await until(async () => (await c.call('GET', '/api/eval/load-test')).body, (b) => b.run.state !== 'running', 60_000);
    expect(run).toMatchObject({
      state: 'done', error: null, report: { passed: true, assigned: 24, delivered: 24, double_assignments: 0, over_capacity: 0, problems: [] },
      audit: { orders_checked: 24, orders_with_two_riders: 0, riders_over_capacity: 0, payments_counted_twice: 0, ledger_sum: 0 },
    });
    expect(run.progress.at(-1).delivered).toBe(24);
    expect(run.progress.at(-1).loads).toMatch(/^[0-2]{12}$/);
    expect(run.report).not.toHaveProperty('order_ids');
  }, 70_000);

  it('the audit notices a double assignment and an overloaded rider', async () => {
    const a = await c.actors({ riders: 1, rider_capacity: 1 });
    const ids = [];
    for (let i = 0; i < 2; i++) ids.push((await c.create(a.customers[0]!, a.restaurants[0]!)).body.id as string);
    for (const id of ids) {
      await app.ctx.db.query("INSERT INTO deliveries (order_id, status, rider_id, assigned_at) VALUES ($1, 'assigned', $2, now())", [id, a.riders[0]!.id]);
      await app.ctx.db.query("INSERT INTO order_events (order_id, type, actor_role) VALUES ($1, 'RIDER_ASSIGNED', 'rider')", [id]);
    }
    await app.ctx.db.query("INSERT INTO order_events (order_id, type, actor_role) VALUES ($1, 'RIDER_ASSIGNED', 'rider')", [ids[0]]);
    expect(await audit(app.ctx.db, ids)).toMatchObject({ orders_with_two_riders: 1, riders_over_capacity: 1, most_orders_at_once: 2 });
  });
});

it('closes orders that a test left behind two hours ago, and frees their riders', async () => {
    const a = await c.actors({ riders: 2, rider_capacity: 1 });
    const [one, two] = a.riders as [Who, Who];
    const [customer, kitchen] = [a.customers[0]!, a.restaurants[0]!];
    await c.ping(one, a.near);
    const carried = await c.ready(customer, kitchen);
    await c.accept(one, (await c.waitOffer(one)).offer_id);
    await c.status(carried, one, 'PICKED_UP');
    await c.ping(two, a.near);
    const taken = await c.ready(customer, kitchen);
    await c.accept(two, (await c.waitOffer(two)).offer_id);
    const waiting = await c.ready(customer, kitchen);
    const fresh = await c.ready(customer, kitchen);
    await app.ctx.db.query("UPDATE orders SET placed_at = placed_at - interval '3 hours' WHERE id = ANY($1)", [[carried, taken, waiting]]);
    // The app's own worker does the same every minute, so only the outcome counts.
    await closeOldTestOrders(app.ctx);
    const { rows } = await app.ctx.db.query('SELECT id, status FROM orders WHERE id = ANY($1)', [[carried, taken, waiting, fresh]]);
    const status = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    expect([status[carried], status[taken], status[waiting], status[fresh]]).toEqual(['DELIVERED', 'CANCELLED', 'CANCELLED', 'READY']);
    const { rows: riders } = await app.ctx.db.query('SELECT active_orders FROM riders WHERE id = ANY($1)', [[one.id, two.id]]);
    expect(riders.every((r) => r.active_orders === 0)).toBe(true);
  }, 30_000);

  // One file holds every test that needs the city: all of them share its accounts.
it('cooks and delivers an order by itself in the sample city', async () => {
  const city = await startCity(app.http, app.ctx, centre, { tickMs: 100, acceptMs: 0, cookMs: 100, speedMps: 10_000 });
  try {
    const { rows: [shop] } = await app.ctx.db.query("SELECT id FROM users WHERE email = 'saffron-house@sample.invalid'");
    const { customers: [cu] } = await c.actors({ restaurants: 0 }, centre);
    const { body: o } = await c.create(cu!, shop, randomUUID(), { items: [{ name: 'Lamb Biryani' }] });
    expect(o).toMatchObject({ total: 34950, status: 'PLACED' });
    await sleep(400);
    const status = async () => (await c.call('GET', `/api/orders/${o.id}`, cu)).body.status;
    expect(await status()).toBe('PLACED'); // the kitchen waits for the payment, like a real one
    await c.paid(o);
    for (const end = Date.now() + 15_000; Date.now() < end && (await status()) !== 'DELIVERED';) await sleep(100);
    expect(await status()).toBe('DELIVERED');
  } finally { await city.stop(); }
});
it('starts the sample city twice without making anything twice', async () => {
  for (let i = 0; i < 2; i++) await (await startCity(app.http, app.ctx, centre, { tickMs: 50 })).stop();
  const { rows: [n] } = await app.ctx.db.query("SELECT count(*)::int AS shops, (SELECT count(*)::int FROM menu_items m JOIN users u ON u.id = m.restaurant_id WHERE u.email LIKE '%@sample.invalid') AS dishes FROM users WHERE role = 'restaurant' AND email LIKE '%@sample.invalid'");
  expect(n).toEqual({ shops: 8, dishes: 32 });
});
it('finds its way after the queue is lost, because the plan is in the database', async () => {
  const a = await c.actors({ riders: 1 });
  await c.ping(a.riders[0]!, a.near);
  const id = await c.ready(a.customers[0]!, a.restaurants[0]!);
  await app.ctx.dispatchQueue.obliterate({ force: true }).catch(() => {}); // as if Redis had lost everything it held
  expect((await c.waitOffer(a.riders[0]!)).order_id).toBe(id);
});
