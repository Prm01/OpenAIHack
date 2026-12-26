import { createHmac, randomUUID } from 'node:crypto';

export interface SimulationOptions {
  base: string; orders: number; riders: number; seconds: number; capacity: number; secret: string;
  /** Share of offers that riders never answer. */
  ignore: number;
  /** For tests that kill the server: keep trying for this long while nobody answers, like an app on a bad connection. */
  patienceMs?: number;
  onProgress?: (p: Progress) => void;
}
/** Seconds since the start, how many orders have come this far, and one digit per rider: the orders each carries now. */
export interface Progress { t: number; placed: number; cooked: number; assigned: number; delivered: number; loads: string }
export interface Report {
  passed: boolean; orders: number; riders: number; capacity: number; seconds: number;
  assigned: number; delivered: number; double_assignments: number; over_capacity: number;
  wait_seconds: { median: number; p95: number; longest: number } | null;
  offers_ignored: number; offers_refused: number; streams: number; stream_events: number; location_events: number;
  api_calls: number; took_seconds: number; problems: string[]; order_ids: string[]; rider_ids: string[];
}
interface Who { id: string; token: string }
interface Point { lat: number; lng: number }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const between = (a: number, b: number) => a + Math.random() * (b - a);

/** Plays a busy city over HTTP, the way real apps would, and checks the promises from outside. */
export async function simulate(o: SimulationOptions): Promise<Report> {
  const NEAR = { lat: 12.9716 + (Math.random() - 0.5) * 0.4, lng: 77.5946 + (Math.random() - 0.5) * 0.4 };
  const problems: string[] = [];
  let calls = 0;

  async function call(method: string, path: string, who?: Who, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    calls++;
    const began = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(o.base + path, {
          method, signal: AbortSignal.timeout(20_000),
          headers: { ...(who && { authorization: `Bearer ${who.token}` }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
          body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        });
        const parsed = await res.json().catch(() => null);
        if (res.status >= 500) problems.push(`${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} returned ${res.status}`);
        return { status: res.status, body: parsed };
      } catch (err) {
        if (attempt >= 2 && Date.now() - began > (o.patienceMs ?? 0)) throw err;
        await sleep(Math.min(1000, 300 * (attempt + 1)));
      }
    }
  }

  /** A repeated step answers 409 when the first try was saved but its answer got lost. The order is where it should be. */
  const move = async (orderId: string, who: Who, status: string) => {
    const r = await call('POST', `/api/orders/${orderId}/status`, who, { status });
    return { ok: r.status === 200 || (Boolean(o.patienceMs) && r.body?.current_status === status), text: `${status} refused ${r.status} ${r.body?.code}` };
  };

  const made = await call('POST', '/api/eval/actors', undefined, { riders: o.riders, restaurants: 20, customers: 100, near: NEAR, rider_capacity: o.capacity });
  if (made.status !== 200) throw new Error(`Could not create test actors. Is EVAL_MODE=true? ${made.status} ${JSON.stringify(made.body)}`);
  const { riders, restaurants, customers } = made.body as Record<'riders' | 'restaurants' | 'customers', Who[]>;

  const placed: string[] = [];
  const readyAt = new Map<string, number>();
  const assigned = new Map<string, { rider: string; at: number }>();
  const delivered = new Set<string>();
  const count = { ignored: 0, refused: 0, streams: 0, streamEvents: 0, locationEvents: 0 };
  const loads = riders.map(() => 0);
  let running = true;

  async function rider(me: Who, i: number) {
    let at: Point = { lat: NEAR.lat + between(-0.025, 0.025), lng: NEAR.lng + between(-0.025, 0.025) };
    let target: Point | null = null;
    const seen = new Set<string>();
    const ping = () => call('POST', `/api/riders/${me.id}/location`, me, at);
    await ping();

    const drive = async () => {
      while (running) {
        await sleep(between(1500, 2500));
        const to: Point = target ?? { lat: at.lat + between(-0.001, 0.001), lng: at.lng + between(-0.001, 0.001) };
        at = { lat: at.lat + (to.lat - at.lat) * 0.5, lng: at.lng + (to.lng - at.lng) * 0.5 };
        await ping();
      }
    };
    const deliver = async (orderId: string, pickup: Point, drop: Point) => {
      target = pickup;
      await sleep(between(1500, 4000));
      const p = await move(orderId, me, 'PICKED_UP');
      if (!p.ok) problems.push(p.text);
      target = drop;
      await sleep(between(3000, 7000));
      loads[i]!--; // count it free before telling the server, so a new offer cannot look like an overload
      const d = await move(orderId, me, 'DELIVERED');
      if (!d.ok) problems.push(d.text);
      delivered.add(orderId);
      target = null;
    };
    const work = async () => {
      while (running) {
        const { body } = await call('GET', `/api/riders/${me.id}/offers`, me);
        await Promise.all((body?.offers ?? []).filter((f: { offer_id: string }) => !seen.has(f.offer_id)).map(async (offer: any) => {
          seen.add(offer.offer_id);
          if (Math.random() < o.ignore) { count.ignored++; return; }
          // Send the accept twice at once, like a nervous double tap.
          const rs = await Promise.all([0, 1].map(() => call('POST', `/api/riders/${me.id}/offers/${offer.offer_id}/accept`, me)));
          if (!rs.some((r) => r.status === 200)) { count.refused++; return; }
          const before = assigned.get(offer.order_id);
          if (before) problems.push(`DOUBLE ASSIGNMENT of ${offer.order_id}: ${before.rider} and ${me.id}`);
          assigned.set(offer.order_id, { rider: me.id, at: Date.now() });
          const load = ++loads[i]!;
          if (load > o.capacity) problems.push(`OVER CAPACITY: rider ${me.id} carries ${load}`);
          void deliver(offer.order_id, offer.pickup, offer.dropoff).catch((e) => problems.push(String(e)));
        }));
        await sleep(between(600, 1000));
      }
    };
    await Promise.all([drive(), work()]);
  }

  /** The page opens a lost stream again. The first event then holds the full state, so nothing is missed. */
  async function follow(id: string, who: Who) {
    while (running) {
      try { await watch(id, who); return; } catch (err) { if (!o.patienceMs) throw err; await sleep(1000); }
    }
  }
  async function watch(id: string, who: Who) {
    const res = await fetch(`${o.base}/api/orders/${id}/track`, { headers: { authorization: `Bearer ${who.token}` } });
    if (!res.ok) throw new Error(`stream answered ${res.status}`);
    count.streams++;
    let last = '';
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      count.streamEvents += chunk.split('\ndata: ').length - 1;
      count.locationEvents += chunk.split('event: location').length - 1;
      last = chunk;
      if (!running) return;
    }
    if (!last.includes('event: end')) problems.push(`stream of ${id} closed without an end event`);
  }

  async function order(i: number) {
    const customer = customers[i % customers.length]!;
    const kitchen = restaurants[Math.floor(Math.random() * restaurants.length)]!;
    await sleep(Math.random() * o.seconds * 1000);
    const key = randomUUID();
    const send = () => call('POST', '/api/orders', customer, { restaurant_id: kitchen.id, items: [{ name: 'Masala Dosa', quantity: 1 + (i % 3) }] }, { 'idempotency-key': key });
    const [a, b] = await Promise.all([send(), send()]);
    if (a.status !== 201 || a.body.id !== b.body.id) { problems.push(`create gave ${a.status} and two ids`); return; }
    const id: string = a.body.id;
    placed.push(id);
    if (i % 10 === 0) void follow(id, customer).catch((e) => problems.push(`stream: ${e}`));
    const raw = JSON.stringify({ id: `evt_${id}`, type: 'payment.succeeded', data: { order_id: id, amount: a.body.total } });
    const t = Math.floor(Date.now() / 1000);
    const headers = { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${createHmac('sha256', o.secret).update(`${t}.${raw}`).digest('hex')}` };
    await Promise.all([0, 1].map(() => call('POST', '/api/payments/webhook', undefined, raw, headers)));
    for (const status of ['ACCEPTED', 'READY']) {
      const r = await move(id, kitchen, status);
      if (!r.ok) { problems.push(r.text); return; }
    }
    readyAt.set(id, Date.now());
  }

  const started = Date.now();
  const deadline = started + (o.seconds + 100) * 1000;
  const elapsed = () => (Date.now() - started) / 1000;
  const report = () => o.onProgress?.({ t: Math.round(elapsed()), placed: placed.length, cooked: readyAt.size, assigned: assigned.size, delivered: delivered.size, loads: loads.join('') });
  const crew = riders.map((r, i) => rider(r, i).catch((e) => problems.push(`rider: ${e}`)));
  const progress = setInterval(report, 1000);
  try {
    await Promise.all(Array.from({ length: o.orders }, (_, i) => order(i).catch((e) => problems.push(`order: ${e}`))));
    while (delivered.size < o.orders && Date.now() < deadline) await sleep(250);
  } finally {
    running = false;
    clearInterval(progress);
  }
  await Promise.all(crew);
  report();

  const waits = [...assigned].map(([id, a]) => Math.max(0, a.at - (readyAt.get(id) ?? a.at)) / 1000).sort((x, y) => x - y);
  const pct = (p: number) => Math.round(waits[Math.min(waits.length - 1, Math.floor(waits.length * p))]! * 10) / 10;
  if (assigned.size !== o.orders) problems.push(`${o.orders - assigned.size} orders were never assigned`);
  if (delivered.size !== o.orders) problems.push(`${o.orders - delivered.size} orders were never delivered`);
  return {
    passed: problems.length === 0, orders: o.orders, riders: o.riders, capacity: o.capacity, seconds: o.seconds,
    assigned: assigned.size, delivered: delivered.size,
    double_assignments: problems.filter((p) => p.startsWith('DOUBLE')).length, over_capacity: problems.filter((p) => p.startsWith('OVER')).length,
    wait_seconds: waits.length ? { median: pct(0.5), p95: pct(0.95), longest: pct(1) } : null,
    offers_ignored: count.ignored, offers_refused: count.refused,
    streams: count.streams, stream_events: count.streamEvents, location_events: count.locationEvents,
    api_calls: calls, took_seconds: Math.round(elapsed()), problems: [...new Set(problems)].slice(0, 20),
    order_ids: placed, rider_ids: riders.map((r) => r.id),
  };
}
