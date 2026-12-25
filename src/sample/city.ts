import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { hashPassword, requireRole, signToken, type Role } from '../auth/auth.js';
import { createUser } from '../auth/routes.js';
import type { Ctx } from '../context.js';
import { isTestAccount, TEST_LOGINS, TEST_PASSWORD } from '../auth/test-accounts.js';
import { ApiError } from '../lib/errors.js';
import { rateLimit, byUser } from '../lib/rate-limit.js';
import { doc } from '../lib/schemas.js';
import { distanceM, offset, type Point } from '../lib/geo.js';
import { SYSTEM } from '../dispatch/service.js';
import { changeStatus, createOrder } from '../orders/service.js';

/** Name, cooking minutes, metres north and east of the centre, menu in rupees. */
const KITCHENS: [string, number, number, number, Record<string, number>][] = [
  ['Saffron House', 18, 900, 700, { 'Lamb Biryani': 349.5, 'Chicken Biryani': 279, 'Butter Chicken': 329, 'Mango Lassi': 99, 'Gulab Jamun': 89 }],
  ['Dosa Corner', 10, -600, 1100, { 'Masala Dosa': 129, 'Paneer Dosa': 159, 'Idli Sambar': 89, 'Cold Coffee': 109 }],
  ['Tandoor Lane', 20, 1500, -900, { 'Paneer Tikka': 249, 'Chicken Tikka': 289, 'Butter Chicken': 339, 'Mango Lassi': 95 }],
  ['Slice Street', 15, -1300, -700, { 'Margherita Pizza': 299, 'Farmhouse Pizza': 379, 'Penne Arrabbiata': 269, 'Chocolate Brownie': 149 }],
  ['Burger Yard', 12, 300, -1600, { 'Veg Burger': 149, 'Chicken Burger': 199, 'Cold Coffee': 119, 'Chocolate Brownie': 139 }],
  ['Momo Station', 12, -1900, 600, { 'Veg Momos': 119, 'Chicken Momos': 149, 'Hakka Noodles': 169 }],
  ['Punjab Rasoi', 16, 2100, 500, { 'Chole Bhature': 139, 'Paneer Tikka': 239, 'Mango Lassi': 79, 'Gulab Jamun': 79 }],
  ['Roll and Bowl', 11, -400, -2300, { 'Paneer Kathi Roll': 139, 'Green Salad Bowl': 199, 'Hakka Noodles': 159, 'Cold Coffee': 99 }],
];
const RIDERS = 4;
/** The kitchen behind the test login. The city takes over only when nobody works in it. */
const TEST_KITCHEN = { name: 'Your Test Kitchen', prep: 10, north: 500, east: -300, menu: { 'Masala Dosa': 129, 'Veg Momos': 119, 'Paneer Tikka': 239, 'Cold Coffee': 99 } };
const PATIENCE = { acceptMs: 60_000, cookMs: 120_000 };

export interface CityOptions { tickMs: number; acceptMs: number; cookMs: number; speedMps: number; awayMs: number }
const DEFAULTS: CityOptions = { tickMs: 2000, acceptMs: 4000, cookMs: 20_000, speedMps: 60, awayMs: 90_000 };
export interface City { testOrder: (role: Role) => Promise<string>; stop: () => Promise<void> }

interface Who { id: string; token: string }
interface RiderOrder { id: string; status: string; restaurant: Point; dropoff: Point }

/**
 * Test hook, off unless SAMPLE_CITY is set. Fills the app with restaurants around one point and plays their kitchens
 * and riders, so one person can order and watch the food arrive. They use the public API like everyone else.
 * Also makes the four test logins. Sample riders carry only sample orders, so tests running beside it are not disturbed.
 */
export async function startCity(app: FastifyInstance, ctx: Ctx, centre: Point, options: Partial<CityOptions> = {}): Promise<City> {
  const o = { ...DEFAULTS, ...options };
  const account = async (role: Role, name: string, location: Point, more: { prep_minutes?: number; email?: string; password?: string } = {}): Promise<string> => {
    const email = more.email ?? `${name.toLowerCase().replace(/\W+/g, '-')}@sample.invalid`;
    const isTest = Boolean(more.email);
    try {
      // Without a password of its own nobody can sign in as this account.
      return await createUser(ctx.db, { role, name, email, password: more.password ?? randomUUID(), home: location, location, prep_minutes: more.prep_minutes, is_sample: true, is_test: isTest });
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'email_taken')) throw err;
      const { rows: [u] } = await ctx.db.query('UPDATE users SET name = $2, is_test = $3, password_hash = coalesce($4, password_hash) WHERE email = $1 AND role = $5 RETURNING id',
        [email, name, isTest, more.password ? await hashPassword(more.password) : null, role]);
      if (!u) throw new Error(`${email} already exists with another role`);
      await ctx.db.query('UPDATE restaurants SET lat = $2, lng = $3, prep_minutes = $4, is_sample = true WHERE id = $1', [u.id, location.lat, location.lng, more.prep_minutes ?? 15]);
      await ctx.db.query('UPDATE riders SET is_sample = true WHERE id = $1', [u.id]);
      await ctx.db.query('UPDATE customers SET lat = $2, lng = $3 WHERE id = $1', [u.id, location.lat, location.lng]);
      return u.id;
    }
  };
  const fillMenu = (id: string, menu: Record<string, number>) => ctx.db.query(
    `INSERT INTO menu_items (restaurant_id, name, price) SELECT $1, n, p FROM unnest($2::text[], $3::int[]) AS x(n, p)
      WHERE NOT EXISTS (SELECT 1 FROM menu_items m WHERE m.restaurant_id = $1 AND m.name = n)`,
    [id, Object.keys(menu), Object.values(menu).map((p) => Math.round(p * 100))]);
  const kitchens = await Promise.all(KITCHENS.map(async ([name, prep, north, east, menu]) => {
    const id = await account('restaurant', name, offset(centre, north, east), { prep_minutes: prep });
    await fillMenu(id, menu);
    return id;
  }));
  const riders = await Promise.all(Array.from({ length: RIDERS }, async (_, i) => {
    const home = offset(centre, 1200 * Math.cos(i * 1.6), 1200 * Math.sin(i * 1.6));
    const id = await account('rider', `Sample rider ${i + 1}`, home);
    const last = await ctx.locations.position(id).catch(() => null); // after a restart, carry on from the same place
    return { id, at: last && distanceM(last, centre) < 30_000 ? { lat: last.lat, lng: last.lng } : home };
  }));

  const testKitchenAt = offset(centre, TEST_KITCHEN.north, TEST_KITCHEN.east);
  const login = (role: Role) => ({ email: TEST_LOGINS.find((l) => l.role === role)!.email, password: TEST_PASSWORD });
  const [, testKitchen, testRider] = await Promise.all([
    account('customer', 'Test customer', offset(centre, -900, 400), login('customer')),
    account('restaurant', TEST_KITCHEN.name, testKitchenAt, { ...login('restaurant'), prep_minutes: TEST_KITCHEN.prep }),
    account('rider', 'Test rider', centre, login('rider')),
    account('admin', 'Test admin', centre, login('admin')),
  ]) as [string, string, string, string];
  await fillMenu(testKitchen, TEST_KITCHEN.menu);
  // Two guests who order only when a visitor asks for a test order.
  const [guest, riderGuest] = await Promise.all([
    account('customer', 'Guest of the test kitchen', offset(centre, 1400, 300)), account('customer', 'Guest of the test rider', offset(centre, -300, 900))]);

  const call = async (who: Who, method: 'GET' | 'POST', url: string, body?: object) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${who.token}` }, ...(body && { payload: body }) });
    // A conflict is normal: the customer may have cancelled a moment ago.
    if (res.statusCode >= 400 && res.statusCode !== 409) ctx.log.warn({ url, status: res.statusCode }, 'sample city call failed');
    return res.json();
  };
  const as = async (id: string, role: Role): Promise<Who> => ({ id, token: await signToken(ctx.config, { id, role }) });

  const cook = async (ids: string[], wait: { acceptMs: number; cookMs: number }) => {
    const { rows } = await ctx.db.query<{ id: string; restaurant_id: string; status: string }>(
      `SELECT o.id, o.restaurant_id, o.status FROM orders o JOIN payments p ON p.order_id = o.id
        JOIN restaurants r ON r.id = o.restaurant_id AND r.lat = o.pickup_lat AND r.lng = o.pickup_lng -- not orders from before the city moved
        WHERE o.restaurant_id = ANY($1) AND ((o.status = 'PLACED' AND p.status = 'succeeded' AND p.paid_at < now() - make_interval(secs => $2))
           OR (o.status = 'ACCEPTED' AND o.accepted_at < now() - make_interval(secs => $3))) LIMIT 50`, [ids, wait.acceptMs / 1000, wait.cookMs / 1000]);
    await Promise.all(rows.map(async (r) =>
      call(await as(r.restaurant_id, 'restaurant'), 'POST', `/api/orders/${r.id}/status`, { status: r.status === 'PLACED' ? 'ACCEPTED' : 'READY' })));
  };
  const ride = async (r: { id: string; at: Point }) => {
    const me = await as(r.id, 'rider');
    const { orders } = await call(me, 'GET', '/api/orders?active=true') as { orders?: { id: string }[] };
    const tasks = await Promise.all((orders ?? []).map((x) => call(me, 'GET', `/api/orders/${x.id}`) as Promise<RiderOrder>));
    const goal = (t: RiderOrder) => (t.status === 'PICKED_UP' ? t.dropoff : t.restaurant);
    const next = tasks.filter((t) => t.status === 'READY' || t.status === 'PICKED_UP')
      .sort((a, b) => distanceM(r.at, goal(a)) - distanceM(r.at, goal(b)))[0];
    if (next) {
      const to = goal(next);
      const share = Math.min(1, (o.speedMps * o.tickMs) / 1000 / Math.max(1, distanceM(r.at, to)));
      r.at = { lat: r.at.lat + (to.lat - r.at.lat) * share, lng: r.at.lng + (to.lng - r.at.lng) * share };
    }
    await call(me, 'POST', `/api/riders/${r.id}/location`, r.at);
    if (next && distanceM(r.at, goal(next)) < 30) {
      await call(me, 'POST', `/api/orders/${next.id}/status`, { status: next.status === 'READY' ? 'PICKED_UP' : 'DELIVERED' });
    }
    const { offers } = await call(me, 'GET', `/api/riders/${r.id}/offers`) as { offers?: { offer_id: string; order_id: string }[] };
    if (!offers?.length) return;
    const { rows } = await ctx.db.query('SELECT id FROM orders WHERE id = ANY($1) AND customer_id = $2', [offers.map((f) => f.order_id), riderGuest]);
    const forTheVisitor = new Set(rows.map((x) => x.id));
    for (const f of offers) await call(me, 'POST', `/api/riders/${r.id}/offers/${f.offer_id}/${forTheVisitor.has(f.order_id) ? 'reject' : 'accept'}`);
  };

  /** Visitors close the tab in the middle of an order. Nobody else should wait for them. */
  const tidy = async () => {
    const { rows: waiting } = await ctx.db.query(
      `SELECT o.id FROM orders o JOIN deliveries d ON d.order_id = o.id
        WHERE o.customer_id = ANY($1) AND o.status = 'READY' AND d.status IN ('unassigned','offered') AND o.ready_at < now() - interval '3 minutes'`, [[guest, riderGuest]]);
    for (const x of waiting) await changeStatus(ctx, x.id, 'CANCELLED', SYSTEM, 'test_order_not_taken').catch((err) => ctx.log.warn({ err, orderId: x.id }, 'guest order not closed'));
    const seen = await ctx.locations.position(testRider);
    if (seen && Date.now() - seen.at < o.awayMs) return;
    const { rows: left } = await ctx.db.query("SELECT order_id, status FROM deliveries WHERE rider_id = $1 AND status IN ('assigned','picked_up')", [testRider]);
    const me = await as(testRider, 'rider');
    for (const x of left) {
      if (x.status === 'assigned') await call(me, 'POST', `/api/riders/${testRider}/orders/${x.order_id}/release`);
      else await call(me, 'POST', `/api/orders/${x.order_id}/status`, { status: 'DELIVERED' });
    }
  };

  /** Sample riders say no at once, so the visitor does not wait for each of them. */
  const passOn = async (orderId: string) => {
    for (const end = Date.now() + 8000; running && Date.now() < end; await new Promise((r) => setTimeout(r, 150))) {
      const { rows: [f] } = await ctx.db.query("SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'open'", [orderId]);
      if (!f) continue;
      if (f.rider_id === testRider) return;
      await call(await as(f.rider_id, 'rider'), 'POST', `/api/riders/${f.rider_id}/offers/${f.id}/reject`);
    }
  };
  const testOrder = async (role: Role): Promise<string> => {
    const customer = await as(role === 'rider' ? riderGuest : guest, 'customer');
    const dish = Object.keys(TEST_KITCHEN.menu)[Math.floor(Math.random() * 4)]!;
    const { order } = await createOrder(ctx, { id: customer.id, role: 'customer' }, randomUUID(),
      { restaurant_id: testKitchen, items: [{ name: dish, quantity: 1 + Math.floor(Math.random() * 2) }] }, { test: true });
    await call(customer, 'POST', `/api/orders/${order.id}/test-payment`);
    if (role === 'rider') {
      const chef = await as(testKitchen, 'restaurant');
      for (const status of ['ACCEPTED', 'READY']) await call(chef, 'POST', `/api/orders/${order.id}/status`, { status });
      void passOn(order.id).catch((err) => ctx.log.warn({ err }, 'sample riders did not pass'));
    }
    return order.id;
  };

  let running = true;
  let wake = () => {};
  const loop = (async () => {
    while (running) {
      await Promise.all([cook(kitchens, o), cook([testKitchen], PATIENCE), tidy(), ...riders.map(ride)]).catch((err) => ctx.log.warn({ err }, 'sample city step failed'));
      if (running) await new Promise<void>((done) => { wake = done; setTimeout(done, o.tickMs); });
    }
  })();
  return { testOrder, stop: async () => { running = false; wake(); await loop; } };
}

/** Lets a visitor at a test login start an order alone. Routes must exist before the server is ready, the city starts after. */
export function sampleRoutes(app: FastifyInstance, ctx: Ctx, city: () => City | null) {
  app.post('/api/sample/order', {
    schema: doc('Test hooks', 'Send a test order to the test kitchen or the test rider', {
      roles: ['restaurant', 'rider'], errors: [403], okStatus: 201, description: 'Only for the published test logins, and only with SAMPLE_CITY.',
    }),
    preValidation: requireRole(ctx.config, 'restaurant', 'rider'), preHandler: [rateLimit(ctx, 'sample', 6, 60, byUser)],
  }, async (req, reply) => {
    const running = city();
    if (!running || !(await isTestAccount(ctx, req.actor.id))) throw new ApiError(403, 'forbidden', 'Only the test logins can do this.');
    return reply.code(201).send({ order_id: await running.testOrder(req.actor.role) });
  });
}
