import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { dispatchOrder } from '../src/dispatch/service.js';
import { offset } from '../src/lib/geo.js';
import { boot, client, sleep, type Who } from './helpers.js';

let app: App;
let second: App; // a second instance on the same database, like a scaled deployment
let c: ReturnType<typeof client>;
beforeAll(async () => { [app, second] = await Promise.all([boot(), boot()]); c = client(app); });
afterAll(async () => { await Promise.all([app.close(), second.close()]); });
const q = async (sql: string, p: unknown[] = []) => (await app.ctx.db.query(sql, p)).rows;

describe.concurrent('dispatch', () => {
  it('has a default timeout of 30 seconds and offline limit of 60', async () => {
    const { OFFER_TTL_MS: a, RIDER_OFFLINE_MS: b } = process.env;
    delete process.env.OFFER_TTL_MS; delete process.env.RIDER_OFFLINE_MS;
    const { loadConfig } = await import('../src/config.js');
    expect(loadConfig()).toMatchObject({ offerTtlMs: 30_000, riderOfflineMs: 60_000 });
    Object.assign(process.env, { OFFER_TTL_MS: a, RIDER_OFFLINE_MS: b });
  });

  it('offers to the nearest rider, then to the next after the timeout, and refuses a late accept', async () => {
    const a = await c.actors({ riders: 3 });
    const [near, far, away] = a.riders as [Who, Who, Who];
    await Promise.all([c.ping(near, offset(a.near, 300, 0)), c.ping(far, offset(a.near, 4000, 0)), c.ping(away, offset(a.near, 60_000, 0))]);
    await c.ready(a.customers[0]!, a.restaurants[0]!);
    const first = await c.waitOffer(near);
    expect(await c.offers(far)).toEqual([]);
    const keep = setInterval(() => { void c.ping(near, offset(a.near, 300, 0)); void c.ping(far, offset(a.near, 4000, 0)); }, 1500);
    const next = await c.waitOffer(far).finally(() => clearInterval(keep));
    expect(next.order_id).toBe(first.order_id);
    const late = await c.accept(near, first.offer_id);
    expect(late.body).toMatchObject({ status: 409, code: 'offer_expired' });
    expect((await c.accept(far, next.offer_id)).status).toBe(200);
    expect(await c.offers(away)).toEqual([]);
  });

  it('moves on at once after a reject, and after a release', async () => {
    const a = await c.actors({ riders: 2 });
    const [r1, r2] = a.riders as [Who, Who];
    await Promise.all([c.ping(r1, a.near), c.ping(r2, offset(a.near, 500, 0))]);
    const id = await c.ready(a.customers[0]!, a.restaurants[0]!);
    const o1 = await c.waitOffer(r1);
    expect((await c.call('POST', `/api/riders/${r1.id}/offers/${o1.offer_id}/reject`, r1)).status).toBe(200);
    const o2 = await c.waitOffer(r2, 2000);
    await c.accept(r2, o2.offer_id);
    expect((await c.call('POST', `/api/riders/${r2.id}/orders/${id}/release`, r1)).status).toBe(403);
    expect((await c.call('POST', `/api/riders/${r2.id}/orders/${id}/release`, r2)).status).toBe(200);
    expect((await q('SELECT status, rider_id FROM deliveries WHERE order_id = $1', [id]))[0]).toMatchObject({ rider_id: null });
    expect((await q('SELECT active_orders FROM riders WHERE id = $1', [r2.id]))[0].active_orders).toBe(0);
  });

  it('does not offer to a silent rider, and drops old pings', async () => {
    const a = await c.actors({ riders: 1 });
    const r = a.riders[0]!;
    expect((await c.ping(r, a.near, new Date(Date.now() - 7000).toISOString())).body).toEqual({ stored: true, online: false });
    await c.ready(a.customers[0]!, a.restaurants[0]!);
    await sleep(1200);
    expect(await c.offers(r)).toEqual([]);
    expect((await c.ping(r, a.near)).body).toEqual({ stored: true, online: true });
    expect((await c.ping(r, offset(a.near, 9000, 0), new Date(Date.now() - 3000).toISOString())).body.stored).toBe(false);
    await c.waitOffer(r);
  });

  it('goes offline at once, passes the open offer on, and can get the order again later', async () => {
    const a = await c.actors({ riders: 2 });
    const [r1, r2] = a.riders as [Who, Who];
    const off = (r: Who, as = r) => c.call('POST', `/api/riders/${r.id}/offline`, as);
    await Promise.all([c.ping(r1, a.near), c.ping(r2, offset(a.near, 500, 0))]);
    const id = await c.ready(a.customers[0]!, a.restaurants[0]!);
    const o1 = await c.waitOffer(r1);
    expect((await off(r1, r2)).status).toBe(403);
    const before = new Date(Date.now() - 500).toISOString();
    expect((await off(r1)).body).toEqual({ online: false });
    expect((await off(r1)).status).toBe(200); // pressing twice is harmless
    expect((await c.ping(r1, a.near, before)).body.stored).toBe(false); // a late ping must not bring them back
    const o2 = await c.waitOffer(r2, 2000);
    expect(o2.order_id).toBe(id);
    expect((await c.accept(r1, o1.offer_id)).status).toBe(409);
    await off(r2);
    await sleep(1000);
    expect([...await c.offers(r1), ...await c.offers(r2)]).toEqual([]);
    await c.ping(r1, a.near);
    const again = await c.waitOffer(r1);
    expect((await c.accept(r1, again.offer_id)).status).toBe(200);
    await off(r1); // an accepted order stays
    expect(await q('SELECT status, rider_id FROM deliveries WHERE order_id = $1', [id])).toEqual([{ status: 'assigned', rider_id: r1.id }]);
    expect(await q('SELECT active_orders, open_offers FROM riders WHERE id = $1', [r1.id])).toEqual([{ active_orders: 1, open_offers: 0 }]);
  });

  it('gives one winner when an accept is sent 30 times at once, by two riders', async () => {
    const a = await c.actors({ riders: 2 });
    const [r, thief] = a.riders as [Who, Who];
    await c.ping(r, a.near);
    const id = await c.ready(a.customers[0]!, a.restaurants[0]!);
    const o = await c.waitOffer(r);
    const rs = await Promise.all(Array.from({ length: 30 }, (_, i) => c.accept(i % 2 ? thief : r, o.offer_id)));
    expect(rs.filter((x) => x.status === 200 && !x.body.already_accepted).length).toBe(1);
    expect(rs.filter((_, i) => i % 2).every((x) => x.status === 404)).toBe(true);
    expect(await q('SELECT active_orders, open_offers FROM riders WHERE id = $1', [r.id])).toEqual([{ active_orders: 1, open_offers: 0 }]);
    expect((await q('SELECT rider_id FROM deliveries WHERE order_id = $1', [id]))[0].rider_id).toBe(r.id);
  });

  it('makes one offer when 20 dispatches of one order run at once', async () => {
    const a = await c.actors({ riders: 5 });
    await Promise.all(a.riders.map((r) => c.ping(r, a.near)));
    const id = await c.ready(a.customers[0]!, a.restaurants[0]!);
    await Promise.all(Array.from({ length: 20 }, (_, i) => dispatchOrder(i % 2 ? app.ctx : second.ctx, id)));
    expect((await q("SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status = 'open'", [id]))[0].n).toBe(1);
  });

  it('never passes capacity when 12 orders want one rider with capacity 2', async () => {
    const a = await c.actors({ riders: 1, rider_capacity: 2 });
    const r = a.riders[0]!;
    await c.ping(r, a.near);
    const ids = await Promise.all(Array.from({ length: 12 }, () => c.ready(a.customers[0]!, a.restaurants[0]!)));
    await Promise.all(ids.map((id, i) => dispatchOrder(i % 2 ? app.ctx : second.ctx, id)));
    await c.waitOffer(r);
    const offers = await c.offers(r);
    expect(offers.length).toBeLessThanOrEqual(2);
    await Promise.all(offers.map((o) => c.accept(r, o.offer_id)));
    await c.ping(r, a.near);
    await sleep(1500);
    const [s] = await q('SELECT active_orders + open_offers AS load FROM riders WHERE id = $1', [r.id]);
    expect(s.load).toBe(2);
    expect((await c.offers(r)).length + offers.length).toBeLessThanOrEqual(2);
  });

  it('lets ops assign by hand, with one winner when it races with an accept', async () => {
    const admin = (await c.call('POST', '/api/auth/login', null, { email: 'admin@test.local', password: 'test-admin-password' })).body;
    const a = await c.actors({ riders: 9, rider_capacity: 1 });
    const [picked, full, ...rest] = a.riders as [Who, Who, ...Who[]];
    const assign = (id: string, r: Who, who = admin) => c.call('POST', `/api/admin/orders/${id}/assign`, who, { rider_id: r.id });
    const make = () => c.ready(a.customers[0]!, a.restaurants[0]!);

    const lonely = await make(); // nobody is online, so dispatch cannot help
    expect((await assign(lonely, picked, a.customers[0]!)).status).toBe(403);
    expect((await assign(lonely, a.customers[0]!)).status).toBe(404);
    expect((await assign(lonely, full)).status).toBe(200);
    expect((await assign(lonely, picked)).body.code).toBe('cannot_assign');
    expect((await assign(await make(), full)).body.code).toBe('rider_full');
    expect((await c.status(lonely, full, 'PICKED_UP')).status).toBe(200);

    // Each offered rider accepts at the same moment as ops gives the order to someone else.
    await Promise.all(rest.map((r) => c.ping(r, a.near)));
    await Promise.all(rest.slice(0, 5).map(() => make()));
    const open = (await Promise.all(rest.map(async (r) => ({ r, o: (await c.waitOffer(r, 1500).catch(() => null)) })))).filter((x) => x.o);
    expect(open.length).toBeGreaterThanOrEqual(5);
    await Promise.all(open.map(async ({ r, o }, i) => {
      const [acc, man] = await Promise.all([c.accept(r, o!.offer_id), assign(o!.order_id, open[(i + 1) % open.length]!.r)]);
      expect([200, 409]).toContain(acc.status);
      expect([200, 409]).toContain(man.status);
      expect(acc.status === 200 && man.status === 200).toBe(false);
    }));
    const ids = a.riders.map((r) => r.id);
    expect(await q(
      `SELECT r.id FROM riders r WHERE r.id = ANY($1) AND (r.active_orders + r.open_offers > r.capacity
         OR r.active_orders <> (SELECT count(*) FROM deliveries d WHERE d.rider_id = r.id AND d.status IN ('assigned','picked_up')))`, [ids])).toEqual([]);
    expect(await q("SELECT order_id FROM offers WHERE rider_id = ANY($1) AND status = 'accepted' GROUP BY 1 HAVING count(*) > 1", [ids])).toEqual([]);
  });

  it('batches two orders that are ready together, but not when the first customer would wait too long', async () => {
    const drop = (a: { near: { lat: number; lng: number } }, lat: number) => ({ dropoff: { lat: a.near.lat + lat, lng: a.near.lng } });
    const flags = async (firstLat: number, secondLat: number) => {
      const a = await c.actors({ riders: 1, rider_capacity: 2 });
      await c.ping(a.riders[0]!, a.near);
      for (const lat of [firstLat, secondLat]) {
        const { body: o } = await c.create(a.customers[0]!, a.restaurants[0]!, undefined, drop(a, lat));
        await c.paid(o);
        await c.status(o.id, a.restaurants[0]!, 'ACCEPTED');
        await c.status(o.id, a.restaurants[0]!, 'READY');
        await c.waitOffer(a.riders[0]!);
      }
      for (let i = 0; i < 40; i++) {
        const list = await c.offers(a.riders[0]!);
        if (list.length === 2) return (list as unknown as { batched: boolean }[]).map((x) => x.batched).sort();
        await sleep(50);
      }
      throw new Error('second offer missing');
    };
    expect(await flags(0.01, 0.012)).toEqual([false, true]);
    expect(await flags(0.05, -0.045)).toEqual([false, false]);
  });

  it('keeps counters right when accept races with cancel and with expiry', async () => {
    const admin = (await c.call('POST', '/api/auth/login', null, { email: 'admin@test.local', password: 'test-admin-password' })).body;
    const a = await c.actors({ riders: 6, rider_capacity: 1 });
    await Promise.all(a.riders.map((r) => c.ping(r, a.near)));
    const ids = await Promise.all(a.riders.map(() => c.ready(a.customers[0]!, a.restaurants[0]!)));
    // All six offers first: a cancel frees its rider, who could then rightly get the order meant for another one.
    const offers = await Promise.all(a.riders.map((r) => c.waitOffer(r)));
    await Promise.all(a.riders.map(async (r, i) => {
      const o = offers[i]!;
      if (i % 2) await sleep(2400); // about when the offer expires
      await Promise.all([c.accept(r, o.offer_id), i % 2 ? null : c.status(o.order_id, admin, 'CANCELLED')]);
    }));
    await sleep(600);
    const bad = await q(
      `SELECT r.id FROM riders r WHERE r.id = ANY($1) AND (
         r.active_orders <> (SELECT count(*) FROM deliveries d WHERE d.rider_id = r.id AND d.status IN ('assigned','picked_up'))
         OR r.open_offers <> (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'open'))`, [a.riders.map((r) => r.id)]);
    expect(bad).toEqual([]);
    expect(ids.length).toBe(6);
  });
});
