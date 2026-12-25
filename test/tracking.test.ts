import { afterAll, beforeAll, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { offset } from '../src/lib/geo.js';
import { boot, client, sleep, type Who } from './helpers.js';

let app: App;
let c: ReturnType<typeof client>;
let base: string;
beforeAll(async () => { app = await boot(); c = client(app); base = await app.http.listen({ port: 0, host: '127.0.0.1' }); });
afterAll(() => app.close());

interface Ev { type: string; status: string; rider: { lat: number } | null; eta: { seconds: number; basis: string } | null }
async function follow(id: string, who: Who, viaQuery = false) {
  const stop = new AbortController();
  const res = await fetch(`${base}/api/orders/${id}/track${viaQuery ? `?token=${who.token}` : ''}`,
    { signal: stop.signal, headers: viaQuery ? {} : { authorization: `Bearer ${who.token}` } });
  const events: Ev[] = [];
  const done = (async () => {
    let buf = '';
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      buf += chunk;
      for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
        const data = buf.slice(0, i).split('\n').find((l) => l.startsWith('data: '));
        if (data) events.push(JSON.parse(data.slice(6)));
      }
    }
  })().catch(() => {});
  const until = async (ok: (e: Ev) => boolean) => {
    for (const end = Date.now() + 5000; Date.now() < end; await sleep(20)) { const e = events.find(ok); if (e) return e; }
    throw new Error(`event missing, got ${JSON.stringify(events.map((e) => [e.type, e.status]))}`);
  };
  return { res, events, done, until, stop: () => stop.abort() };
}

it('streams status, moving rider and a falling ETA, then ends', async () => {
  const a = await c.actors({ riders: 1 });
  const [cu, re, ri] = [a.customers[0]!, a.restaurants[0]!, a.riders[0]!];
  const { body: o } = await c.create(cu, re, undefined, { dropoff: offset(a.near, 3000, 0) });
  const s = await follow(o.id, cu);
  const viaQuery = await follow(o.id, cu, true);
  expect(s.res.headers.get('content-type')).toContain('text/event-stream');
  expect(await s.until((e) => e.type === 'snapshot')).toMatchObject({ status: 'PLACED', rider: null });
  await c.paid(o);
  await c.status(o.id, re, 'ACCEPTED');
  await s.until((e) => e.type === 'status' && e.status === 'ACCEPTED');
  await c.ping(ri, a.near);
  await c.status(o.id, re, 'READY');
  await c.accept(ri, (await c.waitOffer(ri)).offer_id);
  await s.until((e) => e.rider !== null);
  await c.status(o.id, ri, 'PICKED_UP');
  await s.until((e) => e.status === 'PICKED_UP');
  s.events.length = 0;
  for (const n of [500, 1200, 2000, 2800]) { await c.ping(ri, offset(a.near, n, 0)); await sleep(30); }
  await s.until((e) => Boolean(e.rider && Math.abs(e.rider.lat - offset(a.near, 2800, 0).lat) < 1e-6));
  const eta = s.events.filter((e) => e.type === 'location').map((e) => e.eta!.seconds);
  expect(eta.length).toBe(4);
  expect(eta).toEqual([...eta].sort((x, y) => y - x));
  await c.status(o.id, ri, 'DELIVERED');
  await s.done; // the server closes the stream
  expect(s.events.at(-1)).toMatchObject({ type: 'end', status: 'DELIVERED', rider: null, eta: null });
  await viaQuery.done;
  expect(viaQuery.events.at(-1)!.type).toBe('end');
});

it('sends a full snapshot after a reconnect', async () => {
  const a = await c.actors({});
  const { body: o } = await c.create(a.customers[0]!, a.restaurants[0]!);
  const first = await follow(o.id, a.customers[0]!);
  await first.until((e) => e.type === 'snapshot');
  first.stop();
  await c.paid(o);
  await c.status(o.id, a.restaurants[0]!, 'ACCEPTED');
  const again = await follow(o.id, a.customers[0]!);
  expect((await again.until((e) => e.type === 'snapshot')).status).toBe('ACCEPTED');
  again.stop();
});
