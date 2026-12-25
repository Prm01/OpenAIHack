import { activeOrders, client } from './api.js';
import { metres } from './map.js';
import { ridersMap } from './streets.js';
import { button, clock, confirmButton, h, itemText, paint, plural, poll, shortId, STATUS } from './ui.js';
import { decisionView } from './why.js';

const DELIVERY = { unassigned: 'No rider yet', offered: 'Offer open', assigned: 'Rider assigned', picked_up: 'With rider' };
const EVENT = { ORDER_PLACED: 'Order placed', PAYMENT: 'Payment received', RIDER_ASSIGNED: 'Rider assigned', RIDER_RELEASED: 'Rider gave the order back' };

export function mountOps(root, session, env) {
  const api = client(session, env.onExpired);
  const life = new AbortController();
  const { signal } = life;
  let tab = 'live';
  let data = null;
  let delays = null;
  let online = true;
  let picked = null;
  let tests = false; // orders and riders of test runs, apart from the real ones
  let events = [];
  let decisions = [];
  const streets = ridersMap(env.tiles);
  const bar = h('div', { class: 'bar' });
  const box = h('div', { class: 'stack wide' });
  root.replaceChildren(bar, box);

  const stat = (label, value) => h('div', null, h('dt', null, label), h('dd', { class: 'num' }, value));
  const pick = async (id) => {
    picked = picked === id ? null : id;
    events = [];
    decisions = [];
    draw();
    if (picked) { await story(id); if (picked === id) draw(); }
  };
  const story = async (id) => {
    const [e, d] = await Promise.all([api('GET', `/api/orders/${id}/events`), api('GET', `/api/orders/${id}/dispatch`)]);
    if (picked === id) { events = e.events; decisions = d.decisions; }
  };
  const nameOf = (id) => data?.riders.find((r) => r.id === id)?.name;
  const act = async (path, body) => { await api('POST', path, body); await refresh(); };

  function riderMap(riders) {
    if (!riders.length) return h('p', { class: 'soft' }, 'No rider is online.');
    // Centre on the busiest spot, so one far rider does not squeeze everyone else into a dot.
    const mid = (k) => riders.map((r) => r[k]).sort((a, b) => a - b)[Math.floor(riders.length / 2)];
    const centre = { lat: mid('lat'), lng: mid('lng') };
    const near = riders.filter((r) => metres(centre, r) < 15_000);
    streets.update(near);
    return h('figure', null, streets,
    h('figcaption', { class: 'soft' }, `Filled: carrying an order. Ring: free.${riders.length > near.length ? ` ${riders.length - near.length} more are outside this area.` : ''}`));
  }

  function detail(o) {
    const waiting = o.status === 'READY' && ['unassigned', 'offered'].includes(o.delivery_status);
    const free = data.riders.filter((r) => r.active_orders + r.open_offers < r.capacity && (!env.demo || r.test_run === tests)).slice(0, 50);
    const select = h('select', { id: 'rider-pick', 'data-k': 'rider-pick' }, free.map((r) => h('option', { value: r.id }, `${r.name}, ${shortId(r.id)} (${r.active_orders} of ${r.capacity})`)));
    return h('div', { class: 'detail' },
      h('p', null, itemText(o)),
      h('ol', { class: 'timeline' }, events.map((e) => h('li', null, h('time', { class: 'num' }, clock(e.at)),
        h('span', null, EVENT[e.type] ?? (e.to_status ? STATUS[e.to_status] : e.type.toLowerCase().replaceAll('_', ' '))), h('small', null, `by ${e.actor_role}`)))),
      decisions.length > 0 && h('section', null, h('h3', null, 'Why this rider?'), decisionView(decisions.at(-1), nameOf),
        decisions.length > 1 && h('p', { class: 'soft' }, `Asked ${decisions.length} times: ${decisions.map((d) => d.rider_name).join(', then ')}.`)),
      waiting && (free.length ? h('div', { class: 'inline' }, h('div', null, h('label', { for: 'rider-pick' }, 'Give it to a rider'), select),
        button('Assign', () => act(`/api/admin/orders/${o.id}/assign`, { rider_id: select.value }), { kind: 'main' })) : h('p', null, 'No online rider has a free slot.')),
      h('div', { class: 'actions' },
        o.rider_id && o.status === 'READY' && confirmButton('Take back from rider', 'Yes, take back', () => act(`/api/riders/${o.rider_id}/orders/${o.id}/release`), `rel-${o.id}`),
        o.status !== 'PICKED_UP' && confirmButton('Cancel order', 'Yes, cancel', () => act(`/api/orders/${o.id}/status`, { status: 'CANCELLED' }), `can-${o.id}`)));
  }

  function live() {
    const { overview: v } = data;
    const [orders, riders] = [data.orders, data.riders].map((l) => l.filter((x) => !env.demo || x.test_run === tests));
    const stuck = new Set(v.stuck_orders.map((s) => s.id));
    const late = orders.filter((o) => stuck.has(o.id)).length;
    const count = (on) => data.orders.filter((o) => o.test_run === on).length;
    const list = [...orders].sort((a, b) => stuck.has(b.id) - stuck.has(a.id) || new Date(a.placed_at) - new Date(b.placed_at));
    const reasons = Object.entries(delays?.by_reason ?? {}).sort((a, b) => b[1] - a[1]);
    const secs = (n) => (n == null ? 'None yet' : `${n} s`);
    return [
      !online && h('p', { class: 'notice' }, 'Connection lost. These numbers may be old.'),
      env.demo && h('div', { class: 'tabs', role: 'group', 'aria-label': 'Which orders' }, [[false, 'Restaurant orders'], [true, 'Test runs']].map(([on, label]) =>
        h('button', { type: 'button', 'aria-pressed': String(tests === on), 'data-k': `t-${on}`, onclick: () => { tests = on; picked = null; draw(); } }, label, h('span', { class: 'count num' }, count(on))))),
      h('dl', { class: 'stats' }, stat('Riders online', env.demo ? riders.length : v.riders_online), stat('Active orders', orders.length), stat('Stuck orders', late),
        stat('Time to find a rider, median', secs(v.dispatch.median_seconds_to_assign)), stat('Slowest 5%', secs(v.dispatch.p95_seconds_to_assign))),
      h('div', { class: 'split' },
        h('section', null, h('h2', null, 'Active orders'),
          list.length ? h('ul', { class: 'lines' }, list.slice(0, 200).map((o) => h('li', null,
            h('button', { type: 'button', class: 'row', 'aria-expanded': String(picked === o.id), 'data-k': `o-${o.id}`, onclick: () => pick(o.id).catch((err) => env.toast(err.message)) },
              h('span', null, h('b', null, `${shortId(o.id)} `, STATUS[o.status]), h('small', null, `${o.restaurant.name}, placed ${clock(o.placed_at)}`)),
              h('span', { class: stuck.has(o.id) ? 'late' : 'soft' }, `${stuck.has(o.id) ? 'Stuck: ' : ''}${o.status === 'PLACED' ? (o.payment_status === 'succeeded' ? 'Paid' : 'Unpaid') : DELIVERY[o.delivery_status] ?? ''}`)),
            picked === o.id && detail(o)))) : h('p', { class: 'soft' }, 'No active orders right now.'),
          list.length > 200 && h('p', { class: 'soft' }, `Showing the first 200 of ${list.length}.`)),
        h('div', { class: 'stack' },
          h('section', null, h('h2', null, 'Riders'), riderMap(riders)),
          h('section', null, h('h2', null, 'Why orders were late, last 6 hours'),
            reasons.length ? h('ul', { class: 'bars' }, reasons.map(([r, n]) => h('li', null, h('span', null, delays.reasons[r] ?? 'Reason not known'), h('b', { class: 'num' }, n),
              h('i', { style: { width: `${(n / reasons[0][1]) * 100}%` } })))) : h('p', { class: 'soft' }, delays ? 'No late orders.' : 'Loading…')))),
    ];
  }

  function accounts() {
    const role = h('select', { id: 'role', name: 'role', onchange: () => sync() }, ['restaurant', 'rider', ...(env.test ? [] : ['admin'])].map((r) => h('option', { value: r }, r[0].toUpperCase() + r.slice(1))));
    const field = (label, name, props) => h('div', null, h('label', { for: name }, label), h('input', { id: name, name, required: true, ...props }));
    const place = h('div', { class: 'pair' }, field('Latitude', 'lat', { type: 'number', step: 'any', min: -85, max: 85 }), field('Longitude', 'lng', { type: 'number', step: 'any', min: -180, max: 180 }), field('Cooking minutes', 'prep', { type: 'number', min: 1, max: 180, value: 15 }));
    const carry = field('Orders at once', 'capacity', { type: 'number', min: 1, max: 10, value: 2 });
    const form = h('form', { class: 'stack narrow', onsubmit: async (ev) => {
      ev.preventDefault();
      const f = Object.fromEntries(new FormData(form));
      const save = form.querySelector('button');
      save.disabled = true;
      try {
        await api('POST', '/api/admin/users', { role: f.role, name: f.name, email: f.email, password: f.password,
          ...(f.role === 'restaurant' && { location: { lat: Number(f.lat), lng: Number(f.lng) }, prep_minutes: Number(f.prep) }),
          ...(f.role === 'rider' && { capacity: Number(f.capacity) }) });
        env.toast(`Account for ${f.name} created. They can log in now.`);
        form.reset();
        sync();
      } catch (err) { env.toast(err.message); }
      save.disabled = false;
    } }, h('h2', null, 'Add an account'), h('div', null, h('label', { for: 'role' }, 'Role'), role),
    field('Name', 'name', { maxlength: 100 }), field('Email', 'email', { type: 'email', autocomplete: 'off' }),
    field('Password, 10 characters or more', 'password', { type: 'password', minlength: 10, autocomplete: 'new-password' }), place, carry, h('button', { class: 'main' }, 'Create account'));
    const sync = () => {
      for (const [el, on] of [[place, role.value === 'restaurant'], [carry, role.value === 'rider']]) {
        el.hidden = !on;
        for (const i of el.querySelectorAll('input')) i.disabled = !on;
      }
    };
    sync();
    return form;
  }

  function draw() {
    paint(bar, h('nav', { class: 'tabs', 'aria-label': 'Ops' }, [['live', 'Live'], ['accounts', 'Accounts']].map(([id, label]) =>
      h('button', { type: 'button', 'aria-current': tab === id && 'page', 'data-k': id, onclick: () => { tab = id; draw(); if (id === 'accounts') paint(box, accounts()); } }, label))));
    if (tab === 'live') paint(box, data ? live() : h('p', { class: 'soft' }, online ? 'Loading…' : 'No connection. Trying again.'));
  }

  let shown = '';
  const refresh = poll(signal, 4000, async () => {
    try {
      const [overview, orders, { riders }] = await Promise.all([api('GET', '/api/ops/overview'), activeOrders(api), api('GET', '/api/ops/riders')]);
      data = { overview, orders, riders };
      online = true;
      if (picked && !orders.some((o) => o.id === picked)) picked = null;
      if (picked) await story(picked);
    } catch { online = false; }
    const now = JSON.stringify([data, online, events, decisions]);
    // A redraw would close an open rider list under the pointer.
    if (now !== shown && !signal.aborted && tab === 'live' && document.activeElement?.tagName !== 'SELECT') { shown = now; draw(); }
  });
  poll(signal, 30_000, async () => { delays = await api('GET', '/api/ops/delays'); if (tab === 'live' && data) draw(); });
  draw();
  return () => life.abort();
}
