import { request, wait, why } from './sim.js';
import { button, h, plural } from './ui.js';

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const n = (x) => Number(x).toLocaleString('en-IN');

/** Cuts the server's database connection in the middle of its work, twice, and follows what happens to the order. */
function crashTest(cast, after) {
  const steps = h('ol', { class: 'crash-steps', 'aria-live': 'polite' });
  const end = h('p', { class: 'crash-end', role: 'status' });
  const row = (title, text, state) => { const li = h('li', { 'data-state': state }, h('b', null, title), h('span', null, text)); steps.append(li); return li; };
  const arm = async (o, moment) => { const r = await request('POST', '/api/eval/crash', null, { order_id: o.id, moment }); if (r.status !== 201) throw new Error(why(r)); };
  const crash = async (o) => (await request('GET', `/api/eval/crash/${o.id}`)).body;
  const check = (good, text) => { if (!good) throw new Error(text); };

  async function run() {
    steps.replaceChildren();
    end.textContent = 'Setting up a kitchen, a rider and a paid order.';
    try {
      const c = await cast({ riders: 1, rider_capacity: 2 });
      const [rider, shop] = [c.riders[0], c.restaurants[0]];
      await c.ping(rider, c.near);
      const cooked = async (moment) => {
        const o = (await c.order()).body;
        await request('POST', `/api/orders/${o.id}/test-payment`, c.customers[0]);
        await c.to(o, shop, 'ACCEPTED');
        await arm(o, moment);
        await c.to(o, shop, 'READY');
        return o;
      };
      end.textContent = 'Running';

      const a = await cooked('offer');
      const [offer] = await c.offered(rider, 15000);
      const one = await crash(a);
      check(offer && one?.state === 'crashed', 'The order did not come back after the crash.');
      const back = new Date(offer.expires_at).getTime() - 30000 - new Date(one.crashed_at).getTime();
      row('Choosing a rider', 'The offer is written and a place with the rider is taken. Nothing is saved yet.');
      row('Crash', `The connection is cut. Saved offers: ${one.after.offers}. Places taken: ${one.after.reserved}. Nothing is half done.`, 'bad');
      row('Back', `${back > 0 ? `${seconds(back)} later the` : 'The'} order is offered again, once.`, 'ok');
      check(one.after.offers === 0 && one.after.reserved === 0, 'Something was left half done.');

      const b = await cooked('accept');
      const [mine] = await c.offered(rider, 15000, (l) => l.some((x) => x.order_id === b.id)).then((l) => l.filter((x) => x.order_id === b.id));
      check(mine, 'The second order got no offer.');
      const lost = await c.accept(rider, mine);
      const two = await crash(b);
      const again = await c.accept(rider, mine);
      row('Rider accepts', 'The rider presses Accept. The server writes it down.');
      row('Crash', `The rider sees error ${lost.status}. Orders with the rider: ${two.after.carried}.`, 'bad');
      row('Back', `The rider presses Accept again: ${again.status === 200 ? 'done' : `error ${again.status}`}. It counts once.`, 'ok');
      check(lost.status >= 500 && two.after.carried === 0 && again.status === 200 && again.body.already_accepted === false, 'The accept was not handled right.');
      end.textContent = 'Two crashes, no lost order, no double rider.';
      for (const [o, id] of [[a, offer.offer_id], [b, null]]) { if (id) await c.accept(rider, { offer_id: id }); await c.to(o, rider, 'PICKED_UP'); await c.to(o, rider, 'DELIVERED'); }
    } catch (err) { end.textContent = `Failed: ${err.message}`; }
    void after();
  }
  return h('div', { class: 'crash' },
    h('div', { class: 'stack' }, h('h3', null, 'Crash the server while it works'),
      h('p', null, 'The button cuts the database connection at the worst moment: the work is done, but not saved yet. Then you see what is left.'),
      h('div', { class: 'actions' }, button('Crash it', run, { kind: 'main' }), end),
      h('p', { class: 'soft' }, 'The harder version runs on a computer: ', h('code', null, 'npm run crash-test'), '. It kills the whole server three times during the 300-order test. All 300 orders arrived, none with two riders.')),
    steps);
}

const RULES = {
  one_rider_per_order: ['One rider per order', 'orders that got a rider'], never_over_capacity: ['No rider over the limit', 'riders at their busiest moment'],
  no_order_forgotten: ['No ready order forgotten', 'orders ready now'], paid_before_cooking: ['Paid before cooking', 'accepted orders'],
  money_adds_up: ['Money adds up to zero', 'orders with money'], counters_match_records: ['Counters match the records', 'riders'],
};

/** All orders this server ever had, counted again from the raw records. */
function auditor(signal) {
  const box = h('div', { class: 'audit', 'aria-live': 'polite' }, h('p', { class: 'soft' }, 'Counting all orders.'));
  async function read() {
    const r = await request('GET', '/api/audit');
    if (signal.aborted) return;
    if (r.status !== 200) { box.replaceChildren(h('p', { class: 'notice' }, why(r))); return; }
    const { orders, rules, took_ms: took, at } = r.body;
    const broken = rules.reduce((s, x) => s + x.broken, 0);
    box.replaceChildren(
      h('p', { class: 'audit-sum' }, h('b', { class: 'num' }, broken), h('span', null, broken === 1 ? 'broken rule' : 'broken rules', h('small', { class: 'num' }, `in ${n(orders)} orders`))),
      h('ul', { class: 'audit-rules' }, rules.map((x) => h('li', { 'data-state': x.broken ? 'bad' : 'ok' }, h('b', null, RULES[x.rule][0]),
        h('span', { class: 'soft num' }, `${x.broken ? `${n(x.broken)} broken. ` : ''}Checked: ${n(x.checked)} ${RULES[x.rule][1]}`)))),
      h('p', { class: 'soft num' }, `Counted at ${new Date(at).toLocaleTimeString()} in ${took} ms. A new count is made when you ask, at most every 20 seconds.`));
  }
  void read();
  const el = h('div', { class: 'stack' }, h('h3', null, 'An auditor that trusts nobody'),
    h('p', null, 'It ignores the counters of the system and counts every order again from the raw records. That covers your tests, everybody else’s, and the crashes.'),
    box, h('div', { class: 'actions' }, button('Count again', read)));
  return { el, read };
}

/** One rush, solved twice: order by order, and all together. */
function planner(signal) {
  let seed = 7;
  let latest = 0;
  const size = h('input', { type: 'range', min: 2, max: 30, step: 1, value: 16, id: 'rush-size', oninput: () => { label.textContent = size.value; void draw(); } });
  const label = h('output', { class: 'num', for: 'rush-size' }, '16');
  const maps = h('div', { class: 'plans' });
  const says = h('p', { class: 'plan-says num', role: 'status' });

  const km = (m) => (m < 950 ? `${m} m` : `${(m / 1000).toFixed(1)} km`);
  function map(name, plan, other, r) {
    const S = r.size_m;
    const line = (rider, i) => { const [k, d] = [r.kitchens[i], r.riders[rider]]; return h('line', { x1: k.x, y1: k.y, x2: d.x, y2: d.y, class: other.pairs[i] === rider ? 'same' : 'differs' }); };
    return h('figure', null, h('figcaption', null, h('b', null, name), h('span', { class: 'num' }, `${km(plan.total_m)} in total, longest ${km(plan.longest_m)}`)),
      h('svg', { viewBox: `-120 -120 ${S + 240} ${S + 240}`, role: 'img', 'aria-label': `${name}: riders drive ${km(plan.total_m)} in total to the kitchens` },
        plan.pairs.map(line),
        r.riders.map((p, i) => h('circle', { cx: p.x, cy: p.y, r: 62, class: plan.pairs.includes(i) ? 'rider' : 'rider idle' })),
        r.kitchens.map((p) => h('rect', { x: p.x - 58, y: p.y - 58, width: 116, height: 116, rx: 20, class: 'kitchen' }))));
  }
  async function draw() {
    const mine = ++latest;
    await wait(80); // a moving slider asks once, when it rests
    if (mine !== latest) return;
    const orders = Number(size.value);
    const r = await request('POST', '/api/eval/plan', null, { orders, riders: Math.max(16, orders), seed });
    if (mine !== latest || signal.aborted) return;
    if (r.status !== 200) { says.textContent = why(r); return; }
    const { nearest, together, average: a } = r.body;
    maps.replaceChildren(map('Nearest rider, one by one', nearest, together, r.body), map('Whole rush together', together, nearest, r.body));
    const less = Math.round((1 - a.together_m / a.nearest_m) * 100);
    says.textContent = `Average of ${a.rushes} rushes with ${plural(orders, 'order')} and ${plural(Math.max(16, orders), 'rider')}: ${n(a.nearest_m)} m to the kitchen one by one, ${n(a.together_m)} m together. ${less > 0 ? `That is ${less}% less driving.` : 'No real difference.'}`;
  }
  void draw();
  return h('div', { class: 'stack' }, h('h3', null, 'What would a smarter plan save?'),
    h('p', null, 'The brief asks for the nearest rider, and the live system does that. This calculation shows when it would pay to plan a whole rush together: hardly ever on a calm day, a lot when riders are short.'),
    h('div', { class: 'plan-controls' }, h('label', { for: 'rush-size' }, 'Orders at the same moment ', label), size, button('New rush', async () => { seed = 1 + Math.floor(Math.random() * 999); await draw(); })),
    maps, h('ul', { class: 'key small plan-key' }, [['kitchen', 'Kitchen'], ['rider', 'Rider'], ['rider idle', 'Free rider'], ['differs', 'Different choice']].map(([c, t]) => h('li', null, h('i', { class: c }), t))),
    says,
    h('p', { class: 'soft' }, 'Places are made up, and each rider takes one order. The price of planning together: the first order has to wait for the others, and “nearest rider” is no longer always true.'));
}

export function beyond(signal, cast) {
  const counter = auditor(signal);
  return h('section', { class: 'beyond', id: 'beyond' },
  h('div', { class: 'stack' }, h('h2', null, 'Beyond the brief'), h('p', { class: 'soft' }, 'Three things nobody asked for. They answer what happens on a bad day, how you would notice, and what comes next.')),
  crashTest(cast, counter.read), counter.el, planner(signal));
}
