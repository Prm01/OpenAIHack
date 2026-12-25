import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { boot, client } from './helpers.js';

let app: App;
let c: ReturnType<typeof client>;
beforeAll(async () => { app = await boot(); c = client(app); });
afterAll(() => app.close());
const login = async () => (await c.call('POST', '/api/auth/login', null, { email: 'admin@test.local', password: 'test-admin-password' })).body;

it('lets a customer sign up, and change name and saved place', async () => {
  const email = `${randomUUID()}@test.local`;
  const up = await c.call('POST', '/api/auth/register', null, { name: 'Asha Rao', email, password: 'sample-only-1' });
  expect(up).toMatchObject({ status: 201, body: { role: 'customer', name: 'Asha Rao' } });
  expect((await c.call('POST', '/api/auth/login', null, { email, password: 'sample-only-1' })).body.name).toBe('Asha Rao');
  expect((await c.call('GET', '/api/me', up.body)).body).toMatchObject({ email, name: 'Asha Rao' });
  const change = (body: object, who = up.body) => c.call('PATCH', '/api/me', who, body);
  expect((await change({ name: ' Asha R ', home: { lat: 12.9, lng: 77.6 } })).body).toMatchObject({ name: 'Asha R' });
  expect((await change({ name: '   ' })).status).toBe(400);
  expect((await change({ home: { lat: 200, lng: 0 } })).status).toBe(400);
  expect((await change({ role: 'admin' })).body.role ?? 'refused').not.toBe('admin');
  const a = await c.actors({});
  expect((await change({ name: 'X' }, a.restaurants[0])).status).toBe(403);
});
it('takes a test payment through the signed webhook, once', async () => {
  const a = await c.actors({ customers: 2 });
  const { body: o } = await c.create(a.customers[0]!, a.restaurants[0]!);
  const pay = (who = a.customers[0]!) => c.call('POST', `/api/orders/${o.id}/test-payment`, who);
  expect((await pay(a.customers[1])).status).toBe(404);
  expect((await pay(a.restaurants[0])).status).toBe(403);
  const both = await Promise.all([pay(), pay()]);
  expect(both.map((r) => r.status)).toEqual([200, 200]);
  expect(both.filter((r) => r.body.duplicate)).toHaveLength(1);
  expect((await c.call('GET', `/api/orders/${o.id}`, a.customers[0])).body.payment_status).toBe('succeeded');
});
it('has no test payment or test actors outside test mode', async () => {
  const live = await boot({ evalMode: false });
  try {
    const l = client(live);
    expect((await l.call('GET', '/api/config')).body).toMatchObject({ demo: false, sample_city: false, city: null, test_logins: [] });
    expect((await l.call('POST', `/api/orders/${randomUUID()}/test-payment`)).status).toBe(404);
    expect((await l.call('POST', '/api/eval/actors', null, { near: { lat: 1, lng: 1 } })).status).toBe(404);
  } finally { await live.close(); }
});
it('lists real restaurants with a menu and hides test ones', async () => {
  const admin = await login();
  const a = await c.actors({});
  const email = `${randomUUID()}@test.local`;
  const password = randomUUID();
  const { body: { id } } = await c.call('POST', '/api/admin/users', admin, { role: 'restaurant', name: 'Real Kitchen', email, password, location: a.near });
  const ids = async () => (await c.call('GET', '/api/restaurants')).body.restaurants.map((r: { id: string }) => r.id);
  expect(await ids()).not.toContain(id);
  const named = await c.call('POST', '/api/eval/actors', null, { restaurants: 1, near: a.near, restaurant_name: 'Spice Garden' });
  expect((await c.call('GET', `/api/restaurants/${named.body.restaurants[0].id}`)).body).toMatchObject({ name: 'Spice Garden', dishes: expect.arrayContaining(['Masala Dosa']) });
  const owner = (await c.call('POST', '/api/auth/login', null, { email, password })).body;
  await c.call('POST', `/api/restaurants/${id}/menu`, owner, { name: 'Dosa', price: 100 });
  expect(await ids()).toContain(id);
  expect(await ids()).not.toContain(a.restaurants[0]!.id);
  // Refuses an address the restaurant cannot reach, before an order or a payment exists.
  const orderTo = (dropoff: object) => c.create(a.customers[0]!, { id, token: '' }, randomUUID(), { items: [{ name: 'Dosa' }], dropoff });
  expect((await orderTo({ lat: a.near.lat, lng: a.near.lng > 0 ? a.near.lng - 90 : a.near.lng + 90 })).body).toMatchObject({ status: 422, code: 'too_far', max_delivery_km: 15 });
  expect((await orderTo({ lat: a.near.lat + 0.14, lng: a.near.lng })).body.code).toBe('too_far'); // 15.6 km
  expect((await orderTo({ lat: a.near.lat + 0.13, lng: a.near.lng })).status).toBe(201); // 14.5 km
  expect((await c.call('GET', '/api/me', owner)).body).toMatchObject({ role: 'restaurant', name: 'Real Kitchen', prep_minutes: 15, location: a.near });
});
it('lists active orders with what a kitchen needs, and online riders for ops', async () => {
  const a = await c.actors({ riders: 1 });
  const [cu, re, ri] = [a.customers[0]!, a.restaurants[0]!, a.riders[0]!];
  const { body: gone } = await c.create(cu, re);
  await c.status(gone.id, cu, 'CANCELLED');
  const id = await c.ready(cu, re);
  await c.ping(ri, a.near);
  const { body } = await c.call('GET', '/api/orders?active=true', re);
  expect(body.orders).toHaveLength(1);
  expect(body.orders[0]).toMatchObject({ id, status: 'READY', items: [{ name: 'Masala Dosa', quantity: 2 }], accepted_at: expect.any(String) });
  const riders = (await c.call('GET', '/api/ops/riders', await login())).body.riders;
  const mine = riders.find((r: { id: string }) => r.id === ri.id);
  expect(mine).toMatchObject({ capacity: 2, name: 'Test rider 1' });
  expect(mine.lat).toBeCloseTo(a.near.lat, 3);
  expect((await c.call('GET', '/api/ops/riders', cu)).status).toBe(403);
});
it('serves the web app with a strict content policy', async () => {
  for (const [url, type] of [['/', 'text/html'], ['/js/live.js', 'javascript'], ['/js/proof.js', 'javascript'], ['/font/geist.woff2', 'font/woff2'], ['/img/night.webp', 'image/webp']] as const) {
    const res = await app.http.inject({ url });
    expect([url, res.statusCode]).toEqual([url, 200]);
    expect(res.headers['content-type']).toContain(type);
  }
  expect((await app.http.inject({ url: '/' })).headers['content-security-policy']).toContain("default-src 'self'");
});
it('names no picture, script or font that does not exist', () => {
  const files = ['public/index.html', 'public/css/app.css', ...readdirSync('public/js').map((f) => `public/js/${f}`)];
  const missing = files.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/["'(](\/(?:img|font|js|css)\/[\w./-]+\.\w+)/g)].map((m) => m[1]!)
    .filter((path) => !existsSync(`public${path}`)).map((path) => `${f}: ${path}`));
  expect(missing).toEqual([]);
});
