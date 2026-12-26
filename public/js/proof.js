import { follow } from './api.js';
import { beyond } from './beyond.js';
import { ANSWERS, EXTRAS, REQUIREMENTS, SIDES, supportHow } from './brief.js';
import { contestTest } from './contest.js';
import { request, somewhere, wait, why } from './sim.js';
import { button, h, money, plural } from './ui.js';

// The brief publishes this test secret, so that anybody can play the payment provider.
const TEST_SECRET = 'whsec_aiopen_r2_test';
const uuid = () => crypto.randomUUID();
const post = (path, who, body, headers) => request('POST', path, who, body, headers);
const get = (path, who) => request('GET', path, who);

async function sign(raw, { secret = TEST_SECRET, age = 0 } = {}) {
  const t = Math.floor(Date.now() / 1000) - age;
  const text = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', text.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, text.encode(`${t}.${raw}`));
  return `t=${t},v1=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}
const paid = (o, id = uuid()) => JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
const hook = (raw, signature) => post('/api/payments/webhook', null, raw, signature && { 'x-signature': signature });

/** People of its own for every check, in an empty area. */
async function cast(want = {}) {
  const near = somewhere();
  const r = await post('/api/eval/actors', null, { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2, ...want });
  if (r.status !== 200) throw new Error(why(r));
  const { riders, customers, restaurants } = r.body;
  const by = (km, i = 0) => ({ lat: near.lat + km / 111.32, lng: near.lng + i * 0.002 });
  const order = (key = uuid(), extra = {}) => post('/api/orders', customers[0], { restaurant_id: restaurants[0].id, items: [{ name: 'Masala Dosa', quantity: 2 }], dropoff: by(1.5), ...extra }, key ? { 'idempotency-key': key } : {});
  const to = (o, who, status) => post(`/api/orders/${o.id}/status`, who, { status });
  const ready = async (extra) => {
    const o = (await order(uuid(), extra)).body;
    await post(`/api/orders/${o.id}/test-payment`, customers[0]);
    await to(o, restaurants[0], 'ACCEPTED');
    await to(o, restaurants[0], 'READY');
    return o;
  };
  const ping = (who, p) => post(`/api/riders/${who.id}/location`, who, p);
  const offers = async (who) => (await get(`/api/riders/${who.id}/offers`, who)).body?.offers ?? [];
  const offered = async (who, ms = 6000, test = (l) => l.length > 0) => {
    for (const end = Date.now() + ms; ; await wait(250)) { const l = await offers(who); if (test(l) || Date.now() > end) return l; }
  };
  const accept = (who, offer) => post(`/api/riders/${who.id}/offers/${offer.offer_id}/accept`, who);
  return { near, by, riders, customers, restaurants, order, to, ready, ping, offers, offered, accept };
}
const codes = (list) => list.map((r) => r.status).join(', ');
const cents = (paise) => money(paise);

/* Each check gets see(text, good, detail): one line of proof. */
const CHECKS = [
  { req: 'M2', title: 'The same order sent 10 times makes 1 order', why: 'A phone with bad signal sends again. Nobody should pay twice.', run: async (see) => {
    const c = await cast(); const key = uuid();
    const all = await Promise.all(Array.from({ length: 10 }, () => c.order(key)));
    const ids = new Set(all.map((r) => r.body?.id));
    see(`10 requests at the same moment, ${plural(ids.size, 'order')} made`, ids.size === 1 && all.every((r) => r.status < 300), codes(all));
  } },
  { req: 'M2', title: 'An order cannot skip a step', why: 'Placed, preparing, ready, on the way, delivered. Always in this sequence.', run: async (see) => {
    const c = await cast(); const o = (await c.order()).body;
    const skip = await c.to(o, c.restaurants[0], 'READY'); see('Ready before it was accepted: refused', skip.status === 409, `409 ${skip.body?.code}`);
    const unpaid = await c.to(o, c.restaurants[0], 'ACCEPTED'); see('Accepted before it was paid: refused', unpaid.status === 409, `${unpaid.status} ${unpaid.body?.code}`);
    const role = await c.to(o, c.customers[0], 'ACCEPTED'); see('A customer plays the kitchen: refused', role.status === 403, `${role.status} ${role.body?.code}`);
    const stop = await c.to(o, c.customers[0], 'CANCELLED'); see('The customer cancels in time: allowed', stop.status === 200, stop.status);
  } },
  { req: 'M1', title: 'Strangers cannot see your order', why: 'An order holds a home address.', run: async (see) => {
    const c = await cast({ customers: 2 }); const o = (await c.order()).body;
    const mine = await get(`/api/orders/${o.id}`, c.customers[0]); see('You open your order', mine.status === 200, mine.status);
    const other = await get(`/api/orders/${o.id}`, c.customers[1]); see('Another customer: it does not exist for them', other.status === 404, other.status);
    const nobody = await get(`/api/orders/${o.id}`); see('Without signing in: refused', nobody.status === 401, nobody.status);
  } },
  { req: 'M1', title: 'Every mistake gets a clear answer', why: 'All errors have one shape, so an app can explain them.', run: async (see) => {
    const c = await cast(); const id = uuid();
    const list = [['No Idempotency-Key', await c.order(null)], ['An empty basket', await c.order(uuid(), { items: [] })], ['An order that does not exist', await get(`/api/orders/${id}`, c.customers[0])], ['A rider tries to order', await post('/api/orders', c.riders[0], {}, { 'idempotency-key': id })]];
    for (const [name, r] of list) see(name, (name === 'A rider tries to order' ? r.status === 403 : r.status >= 400 && r.status < 500) && Boolean(r.body?.code && r.body?.detail), `${r.status} ${r.body?.code}`);
  } },
  { req: 'M6', title: 'A forged payment is refused', why: 'Without this check, anybody could mark an order as paid.', run: async (see) => {
    const c = await cast(); const o = (await c.order()).body; const raw = paid(o);
    const tries = [['Signed with a wrong secret', await hook(raw, await sign(raw, { secret: 'wrong' }))], ['Not signed', await hook(raw)], ['Signed one hour ago', await hook(raw, await sign(raw, { age: 3600 }))], ['Changed after signing', await hook(`${raw} `, await sign(raw))]];
    for (const [name, r] of tries) see(`${name}: refused`, r.status === 401, `${r.status} ${r.body?.code}`);
    const now = (await get(`/api/orders/${o.id}`, c.customers[0])).body; see('The order is still not paid', now.payment_status !== 'succeeded', now.payment_status);
  } },
  { req: 'M6', title: 'The same payment sent 5 times counts once', why: 'Payment companies repeat their messages on purpose.', run: async (see) => {
    const c = await cast(); const o = (await c.order()).body; const raw = paid(o); const s = await sign(raw);
    const all = await Promise.all(Array.from({ length: 5 }, () => hook(raw, s)));
    const first = all.filter((r) => r.status === 200 && !r.body.duplicate).length;
    see(`5 messages arrived together, ${first} was counted`, first === 1, codes(all));
    see(`The order of ${cents(o.total)} is paid`, (await get(`/api/orders/${o.id}`, c.customers[0])).body.payment_status === 'succeeded');
  } },
  { req: 'M4', big: true, title: '30 orders at once, 15 riders, none given twice', why: 'The hardest moment for this kind of system: a dinner rush.', run: async (see) => {
    const c = await cast({ riders: 15, customers: 1 });
    await Promise.all(c.riders.map((r, i) => c.ping(r, c.by(0.1 + i * 0.08))));
    const orders = await Promise.all(Array.from({ length: 30 }, () => c.ready()));
    see('30 orders are cooked at the same time', orders.every((o) => o?.id));
    const owner = new Map(); let twice = 0; let most = 0; const began = Date.now();
    const load = new Map(c.riders.map((r) => [r.id, 0]));
    while (owner.size < 30 && Date.now() - began < 40_000) {
      await Promise.all(c.riders.map(async (r) => {
        const list = await c.offers(r);
        most = Math.max(most, list.length + load.get(r.id));
        for (const f of list) {
          if ((await c.accept(r, f)).status !== 200) continue;
          if (owner.has(f.order_id)) twice++;
          owner.set(f.order_id, r.id); load.set(r.id, load.get(r.id) + 1);
        }
      }));
      await wait(200);
    }
    see(`${owner.size} of 30 orders have a rider`, owner.size === 30, `${((Date.now() - began) / 1000).toFixed(1)} s`);
    see(`Orders given to two riders: ${twice}`, twice === 0);
    see(`Most orders one rider had: ${most}. The limit is 2`, most <= 2);
  } },
  { req: 'M4', title: 'The nearest rider is asked first', why: 'Hot food, less petrol.', run: async (see) => {
    const c = await cast({ riders: 3 }); const [a, b, d] = c.riders;
    await Promise.all([c.ping(a, c.by(2)), c.ping(b, c.by(0.3)), c.ping(d, c.by(1.2))]);
    const o = await c.ready(); const [f] = await c.offered(b);
    see('Riders wait at 300 m, 1.2 km and 2 km', true);
    see('The one at 300 m is asked', f?.order_id === o.id, f && `${Math.round(f.distance_m)} m`);
    see('The others are not', !(await c.offers(a)).length && !(await c.offers(d)).length);
  } },
  { req: 'M4', title: 'Every choice can be explained', why: 'Why this rider and not that one? The answer is saved with the offer.', run: async (see) => {
    const c = await cast({ riders: 3 }); const [a, b, d] = c.riders;
    await Promise.all([c.ping(a, c.by(0.3)), c.ping(b, c.by(1)), c.ping(d, c.by(2))]);
    const o = await c.ready(); const [f] = await c.offered(a); if (f) await c.accept(a, f);
    const r = await get(`/api/orders/${o.id}/dispatch`, c.restaurants[0]); const [one] = r.body?.decisions ?? [];
    see('The record names the rider who was asked', one?.rider_id === a.id, one && plural(one.riders_seen, 'rider seen').replace('rider seens', 'riders seen'));
    see('It says what became of the others', one?.candidates.filter((x) => x.result === 'next_best').length === 2, one?.candidates.map((x) => `${x.distance_m} m`).join(', '));
    see('It keeps the answer', one?.answer === 'accepted', one?.answer);
    const x = await get(`/api/orders/${o.id}/dispatch`, c.customers[0]); see('The customer reads it without the other riders\' ids', x.status === 200 && x.body.decisions[0].candidates.filter((y) => y.rider_id).length === 1, x.status);
  } },
  { req: 'M3', title: 'Go offline, and orders move on', why: 'A rider goes home. The food should not wait for them.', run: async (see) => {
    const c = await cast({ riders: 2 }); const [a, b] = c.riders;
    await Promise.all([c.ping(a, c.by(0.2)), c.ping(b, c.by(1))]);
    const o = await c.ready(); const [f] = await c.offered(a); see('The near rider is asked', f?.order_id === o.id);
    const began = Date.now(); const r = await post(`/api/riders/${a.id}/offline`, a); see('They go offline', r.status === 200, r.status);
    const [n] = await c.offered(b); see('The other rider is asked instead', n?.order_id === o.id, `${((Date.now() - began) / 1000).toFixed(1)} s`);
  } },
  { req: 'M4', slow: 35, title: 'No answer in 30 seconds: the next rider', why: 'A rider may not see the phone. An answer that comes too late must not count.', run: async (see) => {
    const c = await cast({ riders: 2 }); const [a, b] = c.riders;
    const pings = () => Promise.all([c.ping(a, c.by(0.2)), c.ping(b, c.by(1))]);
    await pings(); const o = await c.ready(); const began = Date.now(); const [f] = await c.offered(a);
    see('The near rider is asked and does not answer', f?.order_id === o.id);
    const keep = setInterval(pings, 8000);
    try {
      const [n] = await c.offered(b, 40_000); const s = (Date.now() - began) / 1000;
      see('The next rider is asked', n?.order_id === o.id && s > 28 && s < 35, `${s.toFixed(1)} s`);
      const late = await c.accept(a, f); see('The first rider accepts now: too late', late.status === 409, `${late.status} ${late.body?.code}`);
      const ok = await c.accept(b, n); see('The next rider gets the order', ok.status === 200, ok.status);
    } finally { clearInterval(keep); }
  } },
  { req: 'M3', slow: 70, title: 'Silent for 60 seconds: no new orders', why: 'An empty phone battery looks like this.', run: async (see) => {
    const c = await cast(); const [a] = c.riders; await c.ping(a, c.near); see('A rider sends one position, then nothing', true);
    await wait(62_000); await c.ready(); see('After 62 seconds an order is ready: not offered', !(await c.offered(a, 3000)).length);
    await c.ping(a, c.near); see('The rider is back: offered', (await c.offered(a, 8000)).length === 1);
  } },
  { req: 'M5', title: 'The customer sees the rider move', why: 'The time left must shrink as the rider comes closer.', run: async (see) => {
    const c = await cast(); const [a] = c.riders; await c.ping(a, c.near); const o = await c.ready();
    const seen = []; const life = new AbortController();
    void follow(c.customers[0], o.id, life.signal, { onEvent: (e) => { seen.push(e); }, onLost() {}, onGone() {} });
    try {
      const [f] = await c.offered(a); await c.accept(a, f); await c.to(o, a, 'PICKED_UP');
      for (let i = 1; i <= 5; i++) { await c.ping(a, c.by(0.3 * i)); await wait(1100); }
      await c.to(o, a, 'DELIVERED'); await wait(400);
      const places = seen.filter((e) => e.type === 'location').length; see('The live stream sent the position', places >= 3, plural(places, 'time'));
      const left = seen.filter((e) => e.status === 'PICKED_UP' && e.eta).map((e) => e.eta.seconds); see('The time left went down', left.at(-1) < left[0], `${left[0]} s to ${left.at(-1)} s`);
      see('The stream said Delivered', seen.some((e) => e.status === 'DELIVERED'));
    } finally { life.abort(); }
  } },
  { req: 'M7', title: 'Support answers only with facts', why: 'An assistant that guesses is worse than none.', run: async (see) => {
    const c = await cast({ customers: 2 }); await c.ping(c.riders[0], c.near); const o = await c.ready(); const [f] = await c.offered(c.riders[0]); await c.accept(c.riders[0], f);
    for (const question of ['Where is my order?', 'Why is it late?']) {
      const r = await post('/api/support/ask', c.customers[0], { order_id: o.id, question });
      see(`"${question}" ${r.body?.answer ?? why(r)}`, r.status === 200 && r.body.status === 'READY', r.body?.source === 'claude' ? 'written by Claude, checked by code' : 'written from order data');
    }
    const x = await post('/api/support/ask', c.customers[1], { order_id: o.id, question: 'Where is it?' }); see('A stranger asks about it: refused', x.status === 404, x.status);
  } },
  { req: 'Bonus', title: 'Two orders, one trip', why: 'A rider who is already going there takes the second order too.', run: async (see) => {
    const c = await cast({ riders: 2 }); const [a, b] = c.riders; await Promise.all([c.ping(a, c.by(0.6)), c.ping(b, c.by(0.4))]);
    await c.ready(); await c.offered(b); await c.ready(); const l = await c.offered(b, 6000, (x) => x.length === 2);
    see('Two orders from one kitchen go to the same rider', l.length === 2, plural(l.length, 'offer'));
    see('The second is marked as the same trip', l.some((x) => x.batched), 'batched: true');
  } },
  { req: 'Bonus', title: 'Riders earn more when it is busy', why: 'More orders than riders raises the bonus and searches further away.', run: async (see) => {
    const c = await cast({ riders: 2, rider_capacity: 1 }); const [a, b] = c.riders; await c.ping(a, c.near);
    await Promise.all(Array.from({ length: 8 }, () => c.ready())); await wait(3300);
    const s = (await get(`/api/surge?lat=${c.near.lat}&lng=${c.near.lng}`, a)).body; see(`${s.waiting_orders} orders wait for ${plural(s.free_slots, 'free place')}`, s.multiplier > 1, `× ${s.multiplier}`);
    await c.ping(b, c.near); const l = await c.offered(b, 12_000); see('The next rider gets a bonus', l.some((x) => x.bonus > 0), l[0] && cents(l[0].bonus));
  } },
  { req: 'Bonus', title: 'Password guessing is stopped', why: 'After 10 tries in a minute the account is protected.', run: async (see) => {
    const email = `nobody-${uuid().slice(0, 8)}@example.test`;
    const all = []; for (let i = 0; i < 12; i++) all.push(await post('/api/auth/login', null, { email, password: 'wrong-password' }));
    const n = all.findIndex((r) => r.status === 429); see(`Try ${n + 1} is blocked`, n > 0 && n <= 10, codes(all.slice(-4)));
    see('The answer says when to try again', n > 0 && Number(all[n].headers.get('retry-after')) > 0, n > 0 && `${all[n].headers.get('retry-after')} s`);
  } },
  { req: 'M2', title: 'Every step is written down', why: 'When something goes wrong, you can see who did what and when.', run: async (see) => {
    const c = await cast(); const o = await c.ready(); const r = await get(`/api/orders/${o.id}/events`, c.customers[0]);
    const list = Array.isArray(r.body) ? r.body : r.body?.events ?? []; see('The order keeps its full history', list.length >= 3, plural(list.length, 'entry').replace('entrys', 'entries'));
  } },
];

/** The page for judges: every point of the brief, how it is built, and buttons that prove it on this server. */
export function mountProof(root, { logins = [], tryAs, model } = {}) {
  const state = CHECKS.map(() => 'idle');
  const life = new AbortController();
  const total = h('p', { class: 'proof-count num' });
  const says = h('p', { class: 'soft', role: 'status' });
  const all = h('button', { type: 'button', class: 'main', onclick: () => runAll() }, 'Run all');
  const cards = CHECKS.map((c, i) => {
    const mark = h('p', { class: 'mark' });
    const lines = h('ul', { class: 'proof-lines' });
    const go = h('button', { type: 'button', 'aria-label': `Run: ${c.title}`, onclick: () => run(i) }, 'Run');
    const el = h('li', { class: `proof ${c.big ? 'big' : ''}` }, h('h3', null, c.title), h('p', { class: 'soft' }, c.why), lines, h('div', { class: 'proof-end' }, go, mark));
    return { el, mark, lines, go };
  });

  function count() {
    const done = state.filter((s) => s === 'ok').length;
    const bad = state.filter((s) => s === 'bad').length;
    const busy = state.filter((s) => s === 'run').length;
    total.textContent = `${done} of ${CHECKS.length} proved`;
    says.textContent = bad ? `${bad} failed. Open the lines marked Failed.` : busy ? `${plural(busy, 'check')} running. The slowest takes about 70 seconds.` : done === CHECKS.length ? 'Everything works.' : 'Each check makes its own test people and calls the real backend from your browser.';
    all.disabled = busy > 0;
    for (const r of REQUIREMENTS) {
      const mine = state.filter((_, i) => CHECKS[i].req === r.id);
      const good = mine.filter((x) => x === 'ok').length;
      marks[r.id].textContent = !mine.length ? 'See below' : mine.includes('bad') ? 'Failed' : mine.includes('run') ? 'Running' : good === mine.length ? 'Proved' : `${plural(mine.length, 'check')}`;
      marks[r.id].parentElement.dataset.state = mine.includes('bad') ? 'bad' : mine.length && good === mine.length ? 'ok' : '';
    }
  }

  async function run(i) {
    if (state[i] === 'run') return;
    const { el, mark, lines, go } = cards[i];
    state[i] = 'run';
    el.dataset.state = 'run';
    lines.replaceChildren();
    go.disabled = true;
    const began = Date.now();
    const clock = setInterval(() => tick(), 1000);
    const tick = () => { const s = Math.round((Date.now() - began) / 1000); mark.textContent = CHECKS[i].slow ? `Running, ${s} of about ${CHECKS[i].slow} s` : `Running, ${s} s`; };
    tick(); count();
    let ok = true;
    let seen = 0;
    const see = (text, good = true, detail = '') => {
      seen++; ok &&= Boolean(good);
      lines.append(h('li', { class: good ? 'yes' : 'no' }, h('span', { class: 'grow' }, !good && h('b', null, 'Failed: '), text), detail !== '' && detail != null && detail !== false && h('span', { class: 'num detail-code' }, String(detail))));
    };
    try { await CHECKS[i].run(see); ok &&= seen > 0; } catch (err) { see(err.message, false); }
    clearInterval(clock);
    if (life.signal.aborted) return;
    state[i] = ok ? 'ok' : 'bad';
    el.dataset.state = state[i];
    mark.textContent = `${ok ? 'Proved' : 'Failed'} in ${((Date.now() - began) / 1000).toFixed(1)} s`;
    go.textContent = 'Run again';
    go.disabled = false;
    count();
  }

  /** Slow checks mostly wait, so they start at once. The others go three at a time, so they do not slow each other down. */
  async function runAll() {
    const order = CHECKS.map((_, i) => i);
    const queue = order.filter((i) => !CHECKS[i].slow);
    await Promise.all([...order.filter((i) => CHECKS[i].slow).map(run), ...[1, 2, 3].map(async () => { while (queue.length && !life.signal.aborted) await run(queue.shift()); })]);
  }

  const go = (id) => document.getElementById(id).scrollIntoView({ block: 'start', behavior: 'smooth' });
  const marks = Object.fromEntries(REQUIREMENTS.map((r) => [r.id, h('span', { class: 'soft state' })]));
  const section = (r) => h('section', { class: 'req', id: `req-${r.id}` },
    h('div', { class: 'req-text' }, h('h2', null, `${r.id === 'Bonus' ? 'Bonus' : r.id}. ${r.name}`),
      h('p', null, h('b', null, 'Asked: '), r.asked), h('p', null, h('b', null, 'Built: '), r.how || supportHow(model)),
      r.code && h('p', null, h('code', null, r.code)),
      (r.links || r.ops) && h('p', { class: 'req-links' }, (r.links ?? []).map(([href, text]) => h('a', { href }, text)),
        r.ops && logins.length > 0 && button('See delay reasons in Ops', () => tryAs('admin'))),
      r.id === 'G2' && h('button', { type: 'button', onclick: () => go('contest') }, 'Go to the big test')),
    CHECKS.some((c) => c.req === r.id) && h('ul', { class: 'proofs' }, cards.filter((_, i) => CHECKS[i].req === r.id).map((c) => c.el)));

  root.replaceChildren(
    h('div', { class: 'stack' }, h('h1', null, 'Everything the brief asks for'), h('p', { class: 'lead' }, 'This page is for the contest judges. Press a button and this server proves the point, live in your browser.')),
    h('section', { class: 'proof-top' },
      h('ul', { class: 'index' }, REQUIREMENTS.map((r) => h('li', null, h('button', { type: 'button', onclick: () => go(`req-${r.id}`) },
        h('b', null, r.id), h('span', { class: 'grow' }, r.name, r.points && h('small', null, `${r.id === 'Bonus' ? '+' : ''}${r.points} points`)), marks[r.id])))),
      h('div', { class: 'proof-total' }, total, all, says)),
    h('div', { id: 'contest' }, contestTest(life.signal)),
    beyond(life.signal, cast),
    logins.length > 0 && h('section', { class: 'sides' }, h('div', { class: 'stack' }, h('h2', null, 'Try all four sides'),
      h('p', { class: 'soft' }, 'One tap logs you in. Everybody shares these test logins, so do not type real personal details.'),
      h('details', null, h('summary', null, 'Emails and password'), h('ul', { class: 'logins' }, logins.map((l) => h('li', null, l.email))), h('p', null, 'Password for all four: ', h('code', null, logins[0].password))),
      h('p', null, h('a', { href: '#/demo' }, 'Or see customer, kitchen and rider side by side'))),
    h('ul', { class: 'side-list' }, SIDES.map(([role, name, file, text]) => h('li', null, h('img', { src: `/img/${file}.webp`, alt: '', width: 480, height: 360, loading: 'lazy' }), h('div', null, h('h3', null, name), h('p', { class: 'soft' }, text)), button('Try it', () => tryAs(role), { name: `Try the ${name} side` }))))),
    ...REQUIREMENTS.map(section),
    h('section', { class: 'answers' }, h('h2', null, 'The three hard questions'),
      h('div', { class: 'answer-list' }, ANSWERS.map(([q, a, example], i) => h('details', { open: i === 0 }, h('summary', null, q), h('p', null, a), h('p', { class: 'example' }, example))))),
    h('section', null, h('h2', null, 'More than was asked'), h('ul', { class: 'extras' }, EXTRAS.map(([t, d]) => h('li', null, h('h3', null, t), h('p', { class: 'soft' }, d))))));
  count();
  return () => life.abort();
}
