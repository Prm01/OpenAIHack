/**
 * A small city that runs in the browser: kitchens, riders and customers that call the public API like real apps would.
 * Every visitor gets their own, in an empty area, so nobody's rider meets somebody else's order.
 */
const SPEED = 110; // metres per second, about 20 times a real scooter
const CAPACITY = 2;
const KITCHENS = [['Spice Garden', 'biryani'], ['Dosa Point', 'dosa'], ['Pizza Lane', 'pizza'], ['Burger Yard', 'burger'], ['Momo House', 'momos']];
const DISHES = ['Chicken Biryani', 'Masala Dosa', 'Margherita Pizza', 'Veg Burger and Fries', 'Paneer Tikka Bowl'];
// Where the kitchens stand, as a part of the width and height of the area.
const SPOTS = [[.5, .48], [.12, .8], [.86, .84], [.16, .16], [.85, .2]];

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (list) => list[Math.floor(Math.random() * list.length)];
export const somewhere = () => ({ lat: 14 + Math.random() * 11, lng: 75 + Math.random() * 8 });

/** One API call that never throws: { status, body, ms, headers }. Status 0 means no connection. */
export async function request(method, path, who, body, headers = {}) {
  const began = performance.now();
  try {
    const res = await fetch(path, {
      method, signal: AbortSignal.timeout(15_000),
      headers: { ...(who && { authorization: `Bearer ${who.token}` }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json, ms: Math.round(performance.now() - began), headers: res.headers };
  } catch { return { status: 0, body: null, ms: Math.round(performance.now() - began), headers: new Headers() }; }
}
export const why = (r) => (r.status === 0 ? 'No connection to the server.' : r.body?.detail ?? `The server answered ${r.status}.`);

/** `graph` holds the roads (roads.js), `area` its size in metres. The rest says how busy the city is. */
export function createCity({ graph, area, riders = 8, kitchens = 5, openOrders = 6, orderEvery = 3500, runFor = 5 * 60_000, onLog, onChange }) {
  const near = somewhere();
  const kLng = 111_320 * Math.cos((near.lat * Math.PI) / 180);
  const toGeo = (p) => ({ lat: near.lat + p.y / 111_320, lng: near.lng + p.x / kLng });
  const corner = () => pick(graph.corners);

  const city = {
    kitchens: [], riders: [], customers: [], orders: new Map(), running: false, paused: false,
    stats: { placed: 0, delivered: 0, double: 0, over: 0, find: [] },
  };
  let life = new AbortController();
  let began = 0;
  let ignoreNext = false;
  let grabNext = false;
  const alive = () => !life.signal.aborted;
  const log = (title, r, call, kind = '') => onLog({ title, call, status: r?.status, ms: r?.ms, kind, at: new Date() });
  const name = (o) => o.id.slice(0, 4).toUpperCase();

  async function build() {
    // The first restaurant of a call lands exactly on the point that was asked for, so each kitchen sits on a street corner.
    const shown = KITCHENS.slice(0, kitchens);
    const spots = shown.map((_, i) => graph.nearest(area.x1 + SPOTS[i][0] * (area.x2 - area.x1), area.y1 + SPOTS[i][1] * (area.y2 - area.y1)));
    const [people, ...shops] = await Promise.all([
      request('POST', '/api/eval/actors', null, { riders, customers: 6, near, rider_capacity: CAPACITY }),
      ...shown.map(([restaurant_name], i) => request('POST', '/api/eval/actors', null, { restaurants: 1, near: toGeo(spots[i]), restaurant_name })),
    ]);
    const bad = [people, ...shops].find((r) => r.status !== 200);
    if (bad) throw new Error(why(bad));
    city.customers = people.body.customers;
    city.kitchens = shops.map((r, i) => ({ ...r.body.restaurants[0], ...spots[i], name: KITCHENS[i][0], photo: KITCHENS[i][1] }));
    city.riders = people.body.riders.map((r, i) => ({ ...r, n: i + 1, ...corner(), way: null, tasks: [], offer: null, busy: false, off: false, sent: 0 }));
    log(`A new city is open: ${kitchens} kitchens, ${riders} riders, 6 customers`, people, 'POST /api/eval/actors');
  }

  async function status(o, who, to) {
    const r = await request('POST', `/api/orders/${o.id}/status`, who, { status: to });
    if (r.status === 200) o.status = to;
    onChange();
    return r;
  }

  async function placeOrder() {
    const kitchen = pick(city.kitchens);
    let home = corner();
    for (let i = 0; i < 20 && far(home, kitchen) < 300; i++) home = corner();
    const customer = pick(city.customers);
    const r = await request('POST', '/api/orders', customer, {
      restaurant_id: kitchen.id, items: [{ name: pick(DISHES), quantity: 1 }], dropoff: toGeo(home),
    }, { 'idempotency-key': crypto.randomUUID() });
    if (r.status !== 201) { log(`An order was not taken: ${why(r)}`, r, 'POST /api/orders', 'bad'); return; }
    const o = { id: r.body.id, status: 'PLACED', kitchen, home, customer, rider: null, readyAt: 0 };
    city.orders.set(o.id, o);
    city.stats.placed++;
    log(`Order ${name(o)} placed at ${kitchen.name}`, r, 'POST /api/orders');
    const paid = await request('POST', `/api/orders/${o.id}/test-payment`, customer);
    log(`Order ${name(o)} paid. The signature was checked`, paid, 'POST /api/payments/webhook');
    await wait(700);
    await status(o, kitchen, 'ACCEPTED');
    await wait(2500 + Math.random() * 3000);
    const ready = await status(o, kitchen, 'READY');
    o.readyAt = Date.now();
    log(`Order ${name(o)} is cooked. Looking for a rider`, ready, 'POST /api/orders/:id/status');
  }

  async function take(rider, offer, o) {
    const path = (r) => `/api/riders/${r.id}/offers/${offer.offer_id}/accept`;
    if (grabNext) {
      grabNext = false;
      const tries = await Promise.all(city.riders.map((r) => request('POST', path(r), r)));
      const won = tries.filter((t) => t.status === 200).length;
      log(`All ${riders} riders pressed Accept for ${name(o)}. ${won} got it, ${riders - won} were refused`, { status: tries.map((t) => t.status).sort().join(' '), ms: Math.max(...tries.map((t) => t.ms)) }, `POST …/accept × ${riders}`, 'key');
      if (tries[city.riders.indexOf(rider)].status !== 200) return;
    } else {
      const r = await request('POST', path(rider), rider);
      if (r.status !== 200) { log(`Rider ${rider.n} was too late for ${name(o)}`, r, 'POST …/accept'); return; }
      log(`Rider ${rider.n} accepted ${name(o)}${offer.batched ? ', on the same trip as another order' : ''}`, r, 'POST …/accept');
    }
    if (o.rider) city.stats.double++;
    o.rider = rider;
    rider.tasks.push(o);
    if (rider.tasks.length > CAPACITY) city.stats.over++;
  }

  async function askOffers(rider) {
    const r = await request('GET', `/api/riders/${rider.id}/offers`, rider);
    const offers = r.body?.offers ?? [];
    if (rider.offer && !offers.some((x) => x.offer_id === rider.offer.offer_id)) {
      if (rider.offer.ignored) log(`30 seconds passed. ${name(rider.offer.order)} goes to the next rider`, r, 'dispatch worker', 'key');
      rider.offer = null;
    }
    for (const offer of offers) {
      const o = city.orders.get(offer.order_id);
      if (!o || rider.offer) continue;
      if (!o.found) { o.found = true; city.stats.find.push((Date.now() - o.readyAt) / 1000); }
      rider.offer = { ...offer, order: o, until: Date.parse(offer.expires_at), ignored: ignoreNext };
      onChange();
      if (ignoreNext) {
        ignoreNext = false;
        log(`Rider ${rider.n} got ${name(o)} and does not answer. The 30 seconds are running`, r, 'GET …/offers', 'key');
        continue;
      }
      await wait(650); // long enough to see who was asked
      await take(rider, offer, o);
      rider.offer = null;
    }
    onChange();
  }

  const goal = (o) => (o.status === 'PICKED_UP' ? o.home : o.kitchen);
  const far = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  /** The road ahead of a rider: the nearest task first. It is worked out again only when the tasks change. */
  city.path = (r) => {
    const key = r.tasks.map((o) => o.id + o.status).join();
    if (r.way?.key !== key) {
      const o = [...r.tasks].sort((a, b) => far(r, goal(a)) - far(r, goal(b)))[0];
      // `node` is the corner the rider stands on or drives to, so the way starts there.
      r.way = { key, o, points: o ? graph.way(r.node, goal(o).node) : [] };
    }
    return r.way.o ? r.way : null;
  };

  async function arrive(r, o) {
    r.busy = true;
    await sendPing(r);
    const to = o.status === 'PICKED_UP' ? 'DELIVERED' : 'PICKED_UP';
    const res = await status(o, r, to);
    log(to === 'DELIVERED' ? `Rider ${r.n} delivered ${name(o)}` : `Rider ${r.n} collected ${name(o)} from ${o.kitchen.name}`, res, 'POST /api/orders/:id/status', to === 'DELIVERED' ? 'good' : '');
    if (to === 'DELIVERED' && res.status === 200) {
      city.stats.delivered++;
      r.tasks = r.tasks.filter((x) => x !== o);
      o.doneAt = Date.now();
      setTimeout(() => { city.orders.delete(o.id); onChange(); }, 2500);
    }
    if (res.status !== 200) await wait(1500);
    r.busy = false;
    onChange();
  }

  function sendPing(r) {
    r.sent = Date.now();
    return request('POST', `/api/riders/${r.id}/location`, r, toGeo(r));
  }

  /** Moves everybody. Called for every frame that is drawn. */
  city.step = (seconds) => {
    if (!city.running) return;
    for (const r of city.riders) {
      const way = r.busy ? null : city.path(r);
      if (!way) continue;
      let left = SPEED * Math.min(seconds, 0.2);
      while (way.points.length && left > 0) {
        const p = way.points[0];
        const d = far(r, p);
        r.node = p.node;
        if (d > left) { r.x += ((p.x - r.x) / d) * left; r.y += ((p.y - r.y) / d) * left; break; }
        r.x = p.x; r.y = p.y; left -= d;
        way.points.shift();
      }
      if (!way.points.length) void arrive(r, way.o);
    }
  };

  /** Repeats a job until the city stops. While the tab is hidden nothing is sent. */
  async function every(ms, job) {
    const { signal } = life;
    while (!signal.aborted) {
      if (!document.hidden && !city.paused) await job();
      await wait(ms);
    }
  }

  city.start = async () => {
    life = new AbortController();
    if (!city.riders.length) await build();
    if (!alive()) return;
    city.running = true;
    began = Date.now();
    await Promise.all(city.riders.map(sendPing));
    for (const r of city.riders) {
      void every(1000, async () => { if (!r.off && (r.tasks.length || Date.now() - r.sent > 10_000)) await sendPing(r); });
      void every(500, async () => {
        const open = [...city.orders.values()].some((o) => o.status === 'READY' && !o.rider);
        if (!r.off && (open || r.offer)) await askOffers(r);
      });
    }
    void every(orderEvery, async () => {
      if (Date.now() - began > runFor) { city.stop(); return; }
      if ([...city.orders.values()].filter((o) => o.status !== 'DELIVERED').length < openOrders) void placeOrder();
    });
    onChange();
  };
  city.stop = () => { life.abort(); city.running = false; onChange(); };

  city.rush = async () => {
    log('Dinner rush: 12 orders at the same moment', null, null, 'key');
    await Promise.all(Array.from({ length: 12 }, placeOrder));
  };
  city.grab = () => { grabNext = true; log('The next order will be grabbed by all riders at once', null, null, 'key'); void placeOrder(); };
  city.ignore = () => { ignoreNext = true; log('The next rider who is asked will not answer', null, null, 'key'); void placeOrder(); };
  city.offline = async () => {
    const r = pick(city.riders.filter((x) => !x.off && !x.tasks.length)) ?? pick(city.riders.filter((x) => !x.off));
    if (!r) return;
    r.off = true;
    const res = await request('POST', `/api/riders/${r.id}/offline`, r);
    r.offer = null;
    log(`Rider ${r.n} went offline. No new orders for 20 seconds`, res, 'POST /api/riders/:id/offline', 'key');
    onChange();
    setTimeout(async () => { r.off = false; if (city.running) log(`Rider ${r.n} is back`, await sendPing(r), 'POST /api/riders/:id/location'); onChange(); }, 20_000);
  };
  return city;
}
