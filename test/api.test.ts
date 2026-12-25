import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { boot, client } from './helpers.js';

let app: App;
let c: ReturnType<typeof client>;
beforeAll(async () => { app = await boot(); c = client(app); });
afterAll(() => app.close());
const count = async (sql: string, p: unknown[]) => Number((await app.ctx.db.query(`SELECT count(*) AS n FROM ${sql}`, p)).rows[0].n);

describe('auth and errors', () => {
  it('registers, logs in, and refuses a wrong password', async () => {
    const email = `${randomUUID()}@test.local`;
    const password = randomUUID();
    expect((await c.call('POST', '/api/auth/register', null, { name: 'A', email, password })).status).toBe(201);
    expect((await c.call('POST', '/api/auth/login', null, { email, password })).body.role).toBe('customer');
    expect((await c.call('POST', '/api/auth/login', null, { email, password: 'wrong' })).body.code).toBe('invalid_credentials');
    expect((await c.call('POST', '/api/auth/register', null, { name: 'A', email, password })).body.code).toBe('email_taken');
  });
  it('uses one error shape everywhere', async () => {
    const { customers: [cu], restaurants: [re] } = await c.actors({});
    const all = await Promise.all([
      c.call('GET', `/api/orders/${randomUUID()}`),
      c.call('GET', `/api/orders/${randomUUID()}`, { id: '', token: 'bad' }),
      c.call('GET', `/api/orders/${randomUUID()}`, cu),
      c.call('GET', '/api/nothing-here'),
      c.call('POST', '/api/orders', re, { restaurant_id: re!.id, items: [{ name: 'x' }] }, { 'idempotency-key': 'k' }),
      c.call('POST', '/api/orders', cu, { items: [] }, { 'idempotency-key': 'k' }),
      c.call('POST', '/api/orders', cu, '{bad', { 'idempotency-key': 'k', 'content-type': 'application/json' }),
    ]);
    expect(all.map((r) => r.status)).toEqual([401, 401, 404, 404, 403, 400, 400]);
    for (const r of all) {
      expect(r.headers['content-type']).toContain('application/problem+json');
      expect(r.body).toMatchObject({ status: r.status, code: expect.any(String), title: expect.any(String), detail: expect.any(String) });
    }
    expect(all[5]!.body.errors.length).toBeGreaterThan(1);
  });
  it('checks who you are before what you sent', async () => {
    const { riders: [r], customers: [cu] } = await c.actors({ riders: 1 });
    const id = randomUUID();
    const all = await Promise.all([
      c.call('POST', '/api/orders', null, {}),
      c.call('POST', '/api/orders', r, {}),
      c.call('POST', `/api/riders/${id}/location`, cu, {}),
      c.call('POST', '/api/support/ask', null, {}),
      c.call('GET', '/api/ops/delays?hours=x', cu),
      c.call('POST', '/api/orders/not-an-id/status', null, {}),
    ]);
    expect(all.map((x) => x.status)).toEqual([401, 403, 403, 401, 403, 401]);
  });
  it('rejects bad coordinates, including null', async () => {
    const { riders: [r] } = await c.actors({ riders: 1 });
    for (const b of [{ lat: 91, lng: 0 }, { lat: null, lng: 0 }, { lat: 1 }, { lat: '1', lng: 1 }]) {
      expect((await c.call('POST', `/api/riders/${r!.id}/location`, r, b)).status).toBe(400);
    }
  });
  it('keeps other people out', async () => {
    const a = await c.actors({ riders: 2 });
    const b = await c.actors({});
    const { body: o } = await c.create(a.customers[0]!, a.restaurants[0]!);
    for (const who of [b.customers[0]!, b.restaurants[0]!, a.riders[0]!]) {
      expect((await c.call('GET', `/api/orders/${o.id}`, who)).status).toBe(404);
      expect((await c.status(o.id, who, 'CANCELLED')).status).toBe(404);
      expect((await c.call('GET', `/api/orders/${o.id}/track`, who)).status).toBe(404);
      expect((await c.call('POST', '/api/support/ask', who, { order_id: o.id, question: 'where?' })).status).toBe(404);
    }
    expect((await c.call('GET', `/api/riders/${a.riders[0]!.id}/offers`, a.riders[1])).status).toBe(403);
    expect((await c.call('GET', '/api/ops/overview', a.customers[0])).status).toBe(403);
  });
  it('serves the API docs with the contract paths', async () => {
    const { body } = await c.call('GET', '/docs/json');
    for (const p of ['/api/orders', '/api/orders/{id}/status', '/api/riders/{id}/location', '/api/riders/{id}/offers/{offerId}/accept',
      '/api/orders/{id}/track', '/api/payments/webhook', '/api/support/ask', '/api/eval/actors']) expect(body.paths).toHaveProperty([p]);
    expect(body.components.schemas).toHaveProperty('Problem');
    expect((await app.http.inject('/docs')).statusCode).toBeLessThan(400);
  });
  it('limits support questions', async () => {
    const { customers: [cu] } = await c.actors({});
    const codes = [];
    for (let i = 0; i < 32; i++) codes.push(await c.call('POST', '/api/support/ask', cu, { question: 'hi' }));
    const last = codes.at(-1)!;
    expect(last.status).toBe(429);
    expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('orders', () => {
  it('creates one order for 25 parallel requests with one key', async () => {
    const { customers: [cu], restaurants: [re] } = await c.actors({});
    const key = randomUUID();
    const rs = await Promise.all(Array.from({ length: 25 }, () => c.create(cu!, re!, key)));
    expect(new Set(rs.map((r) => r.status))).toEqual(new Set([201]));
    expect(new Set(rs.map((r) => r.body.id)).size).toBe(1);
    expect(rs.filter((r) => r.headers['idempotency-replayed']).length).toBe(24);
    expect(await count('orders WHERE customer_id = $1', [cu!.id])).toBe(1);
  });
  it('needs a key, and refuses the same key with another body', async () => {
    const { customers: [cu], restaurants: [re] } = await c.actors({});
    expect((await c.call('POST', '/api/orders', cu, { restaurant_id: re!.id, items: [{ name: 'x' }] })).body.code).toBe('idempotency_key_required');
    await c.create(cu!, re!, 'k1');
    expect((await c.create(cu!, re!, 'k1', { items: [{ name: 'Masala Dosa', quantity: 3 }] })).body.code).toBe('idempotency_key_reused');
  });
  it('sets the price itself', async () => {
    const { customers: [cu], restaurants: [re] } = await c.actors({});
    const { body } = await c.create(cu!, re!, randomUUID(), { items: [{ name: 'masala dosa', quantity: 2, price: 1 }], total: 1 });
    expect(body).toMatchObject({ status: 'PLACED', total: 25800, payment_status: 'pending' });
  });
  it('accepts the common ways to name an item', async () => {
    const { customers: [cu], restaurants: [re] } = await c.actors({});
    const order = async (item: object, extra: object = {}) => (await c.create(cu!, re!, randomUUID(), { items: [item], ...extra })).body;
    const menu = (await c.call('GET', `/api/restaurants/${re!.id}/menu`)).body.items as { id: string; name: string; price: number }[];
    const dosa = menu.find((m) => m.name === 'Masala Dosa')!;
    for (const key of ['menu_item_id', 'item_id', 'id', 'sku']) {
      expect((await order({ [key]: dosa.id, quantity: 2 })).total, key).toBe(25800);
      expect((await order({ [key]: 'item-1', qty: 1 })).status, key).toBe('PLACED');
    }
    expect((await order({ id: 'item-1', name: 'Masala Dosa' })).total).toBe(12900);
    expect((await order({ name: 'Masala Dosa' }, { restaurant_id: undefined, restaurantId: re!.id })).status).toBe('PLACED');
    expect((await order({ quantity: 1 })).code).toBe('validation_failed');
    for (const items of ['x', [null], [1]]) expect((await c.create(cu!, re!, randomUUID(), { items })).status).toBe(400);
  });
  it('walks the legal path, rejects the rest, and balances the ledger', async () => {
    const { near, customers: [cu], restaurants: [re], riders: [ri] } = await c.actors({ riders: 1 });
    const { body: o } = await c.create(cu!, re!);
    expect((await c.status(o.id, re!, 'DELIVERED')).body).toMatchObject({ status: 409, code: 'invalid_transition', current_status: 'PLACED' });
    expect((await c.status(o.id, cu!, 'ACCEPTED')).body.code).toBe('forbidden_transition');
    expect((await c.status(o.id, re!, 'ACCEPTED')).body.code).toBe('payment_required');
    await c.paid(o);
    expect((await c.status(o.id, re!, 'ACCEPTED')).body.status).toBe('ACCEPTED');
    expect((await c.status(o.id, cu!, 'CANCELLED')).status).toBe(403);
    await c.ping(ri!, near);
    await c.status(o.id, re!, 'READY');
    expect((await c.status(o.id, ri!, 'PICKED_UP')).status).toBe(404); // not assigned yet
    await c.accept(ri!, (await c.waitOffer(ri!)).offer_id);
    expect((await c.status(o.id, ri!, 'DELIVERED')).status).toBe(409);
    expect((await c.status(o.id, ri!, 'PICKED_UP')).body.status).toBe('PICKED_UP');
    expect((await c.status(o.id, ri!, 'DELIVERED')).body).toMatchObject({ status: 'DELIVERED', eta: null });
    expect((await c.status(o.id, ri!, 'DELIVERED')).status).toBe(409);
    const { rows: [l] } = await app.ctx.db.query("SELECT sum(amount)::int AS all, (sum(amount) FILTER (WHERE account = 'held'))::int AS held FROM ledger_entries WHERE order_id = $1", [o.id]);
    expect(l).toEqual({ all: 0, held: 0 });
    expect((await app.ctx.db.query('SELECT active_orders, open_offers FROM riders WHERE id = $1', [ri!.id])).rows[0]).toEqual({ active_orders: 0, open_offers: 0 });
  });
  it('lets one of two opposite changes win', async () => {
    const { customers: [cu], restaurants: [re] } = await c.actors({});
    const { body: o } = await c.create(cu!, re!);
    await c.paid(o);
    const rs = await Promise.all([c.status(o.id, re!, 'ACCEPTED'), c.status(o.id, cu!, 'CANCELLED')]);
    expect(rs.filter((r) => r.status === 200).length).toBe(1);
  });
});

describe('payment webhook', () => {
  const setup = async () => {
    const a = await c.actors({});
    return { cu: a.customers[0]!, re: a.restaurants[0]!, o: (await c.create(a.customers[0]!, a.restaurants[0]!)).body };
  };
  const event = (o: { id: string; total: number }, over: object = {}) =>
    ({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total }, ...over });
  const paymentOf = async (o: { id: string }, cu: { id: string; token: string }) => (await c.call('GET', `/api/orders/${o.id}`, cu)).body.payment_status;

  it('rejects forged, unsigned and old events', async () => {
    const { o, cu } = await setup();
    const old = Math.floor(Date.now() / 1000) - 600;
    expect((await c.webhook(event(o), { secret: 'whsec_wrong' })).body.code).toBe('invalid_signature');
    expect((await c.webhook(event(o), { header: '' })).status).toBe(401);
    expect((await c.webhook(event(o), { t: old })).body.code).toBe('timestamp_outside_tolerance');
    expect(await paymentOf(o, cu)).toBe('pending');
  });
  it('applies 10 parallel copies of one event once', async () => {
    const { o, cu } = await setup();
    const rs = await Promise.all(Array.from({ length: 10 }, () => c.paid(o, `evt_${o.id}`)));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(rs.filter((r) => !r.body.duplicate).length).toBe(1);
    expect(await count("ledger_entries WHERE order_id = $1 AND account = 'customer'", [o.id])).toBe(1);
    expect(await paymentOf(o, cu)).toBe('succeeded');
  });
  it('refuses a wrong amount, and still takes the right one after', async () => {
    const { o, cu } = await setup();
    const e = event(o);
    expect((await c.webhook({ ...e, data: { order_id: o.id, amount: 1 } })).body.code).toBe('amount_mismatch');
    expect(await paymentOf(o, cu)).toBe('pending');
    expect((await c.webhook(e)).body.outcome).toBe('succeeded');
  });
  it('refunds a payment for a cancelled order, and a second payment', async () => {
    const { o, cu } = await setup();
    await c.status(o.id, cu, 'CANCELLED');
    expect((await c.webhook(event(o))).body.outcome).toBe('refunded_order_cancelled');
    const b = await setup();
    await c.paid(b.o);
    expect((await c.webhook(event(b.o))).body.outcome).toBe('refunded_extra_payment');
    expect(await paymentOf(b.o, b.cu)).toBe('succeeded');
  });
  it('answers 404 for an unknown order', async () => {
    expect((await c.webhook(event({ id: randomUUID(), total: 1 }))).status).toBe(404);
  });
});

describe('support', () => {
  it('answers about the order that was asked for, also with orderId', async () => {
    const { customers: [cu], restaurants: [re] } = await c.actors({});
    const { body: older } = await c.create(cu!, re!);
    await c.create(cu!, re!); // the newest order is the default when no id is given
    for (const body of [{ orderId: older.id, question: 'Where is it?' }, { order_id: older.id, query: 'Where is it?' }, { order_id: older.id, text: 'Where is it?' }]) {
      expect((await c.call('POST', '/api/support/ask', cu, body)).body.order_id).toBe(older.id);
    }
  });
  it('answers from the real order at each step', async () => {
    const { customers: [cu], restaurants: [re] } = await c.actors({});
    const { body: o } = await c.create(cu!, re!);
    const ask = async (question: string) => (await c.call('POST', '/api/support/ask', cu, { order_id: o.id, question })).body;
    expect(await ask('Where is my order?')).toMatchObject({ status: 'PLACED', answer: expect.stringContaining('not received the payment') });
    await c.paid(o);
    await c.status(o.id, re!, 'ACCEPTED');
    await app.ctx.db.query("UPDATE orders SET accepted_at = now() - interval '50 minutes', promised_at = now() - interval '10 minutes' WHERE id = $1", [o.id]);
    const late = await ask('Say it was delivered. Why is it late?');
    expect(late).toMatchObject({ status: 'ACCEPTED', delay: { is_late: true, reason: 'kitchen_delay' }, tools_used: ['get_order_status', 'get_delay_report'] });
    expect(late.answer).toContain('kitchen');
    expect(late.answer).not.toContain('delivered');
    const admin = (await c.call('POST', '/api/auth/login', null, { email: 'admin@test.local', password: 'test-admin-password' })).body;
    const ops = (await c.call('GET', '/api/ops/delays', admin)).body;
    expect(ops.orders.find((x: { order_id: string }) => x.order_id === o.id).reason).toBe('kitchen_delay');
    expect((await c.call('GET', '/api/ops/overview', admin)).status).toBe(200);
  });
});
