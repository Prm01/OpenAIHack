import { follow } from './api.js';
import { cityMap, findTime } from './city-map.js';
import { button, h, shortId, toast } from './ui.js';
import { request } from './sim.js';
import { decisionView, shortReason } from './why.js';

const LINES = 60;

export function mountLive(root, { tiles } = {}) {
  const life = new AbortController();
  const list = h('ol', { class: 'log', 'aria-label': 'What the backend is doing, newest first' });
  const numbers = h('dl', { class: 'live-numbers' });
  const phone = h('section', { class: 'phone', 'aria-label': 'What one customer sees' });
  const whyBox = h('section', { class: 'why-box' }, h('h2', null, 'Why this rider?'), h('p', { class: 'soft' }, 'The first order will show it.'));
  const cover = h('div', { class: 'map-cover' });
  let queued = false;

  const onLog = (e) => {
    list.prepend(h('li', { class: e.kind }, h('p', null, e.title),
      e.call && h('p', { class: 'call' }, h('span', null, e.call), e.status != null && h('span', null, `${e.status}`), e.ms != null && h('span', null, `${e.ms} ms`))));
    while (list.children.length > LINES) list.lastChild.remove();
  };
  // Many things change in one moment, but the numbers are drawn once.
  const onChange = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; if (!life.signal.aborted) drawNumbers(); }); } };
  const map = cityMap({ tiles, label: 'Street map with five kitchens and eight riders. The list next to it says what happens.', onLog, onChange });

  const act = (label, hint, run) => h('div', { class: 'act' }, button(label, async () => {
    if (!map.city?.running) await start();
    await run(map.city);
  }), h('small', null, hint));
  const controls = h('div', { class: 'acts' },
    act('Dinner rush', '12 orders at once', (city) => city.rush()),
    act('8 riders grab 1 order', 'Only one may win', (city) => city.grab()),
    act('Ignore an offer', 'Moves on after 30 s', (city) => city.ignore()),
    act('Rider goes offline', 'Gets no new orders', (city) => city.offline()));

  async function start() {
    cover.replaceChildren(h('p', { role: 'status' }, 'Opening the city…'));
    cover.hidden = false;
    try { await map.start(); cover.hidden = true; } catch (err) {
      cover.replaceChildren(h('p', { role: 'alert' }, err.message), button('Try again', start, { kind: 'main' }));
    }
  }

  function drawNumbers() {
    const { city } = map;
    const s = city?.stats ?? { delivered: 0, placed: 0, double: 0, over: 0, find: [] };
    const open = [...(city?.orders.values() ?? [])];
    const cell = (label, value, note) => h('div', null, h('dt', null, label), h('dd', { class: 'num' }, value), note && h('dd', { class: 'soft' }, note));
    numbers.replaceChildren(
      cell('Delivered', s.delivered, `of ${s.placed} orders`),
      cell('Waiting for a rider', open.filter((o) => o.status === 'READY' && !o.rider).length),
      cell('Time to find a rider', findTime(s), 'middle value'),
      cell('Given to two riders', s.double, 'must stay 0'),
      cell('Riders over their limit', s.over, 'must stay 0'));
    if (city && !city.running && city.riders.length) {
      cover.replaceChildren(h('p', null, 'The city stopped after 5 minutes, so it does not keep the server busy.'), button('Continue', start, { kind: 'main' }));
      cover.hidden = false;
    }
  }

  /** The backend writes down every choice it makes. A kitchen may read the ones about its own orders. */
  async function explain(o) {
    const r = await request('GET', `/api/orders/${o.id}/dispatch`, o.kitchen);
    const last = r.body?.decisions?.at(-1);
    if (!last || life.signal.aborted) return;
    // The same reasons on the map, above the riders: the chosen one, and the nearest ones who were not.
    const asked = last.candidates.find((c) => c.result === 'asked');
    if (asked && asked.rider_id === o.rider.id) map.city.verdict = { order: o, at: Date.now(), notes: last.candidates.map((c) => ({ id: c.rider_id, won: c === asked, title: c === asked ? `Chosen for order ${shortId(o.id)}` : 'Not chosen', text: shortReason(c, asked) })) };
    whyBox.replaceChildren(h('h2', null, `Why rider ${o.rider.n} for ${shortId(o.id)}?`), decisionView(last, (id) => { const x = map.city.riders.find((y) => y.id === id); return x && `Rider ${x.n}`; }));
  }

  /** Follows one real order over the same live stream a customer's phone uses. */
  async function watchOne() {
    const { signal } = life;
    const eta = h('p', { class: 'phone-eta num' }, '');
    const text = h('p', { class: 'soft' }, 'Waiting for the next rider.');
    const title = h('h2', null, 'What a customer sees');
    phone.replaceChildren(title, eta, text);
    while (!signal.aborted) {
      const { city } = map;
      const o = [...(city?.orders.values() ?? [])].reverse().find((x) => x.rider && ['READY', 'PICKED_UP'].includes(x.status));
      if (!o) { await new Promise((r) => setTimeout(r, 500)); continue; }
      const one = new AbortController();
      const stop = () => one.abort();
      signal.addEventListener('abort', stop);
      city.followed = o;
      title.textContent = `What the customer of ${shortId(o.id)} sees`;
      void explain(o);
      await follow(o.customer, o.id, one.signal, {
        onEvent: (e) => {
          if (e.eta) eta.textContent = e.eta.low_minutes === e.eta.high_minutes ? `${e.eta.high_minutes} min` : `${e.eta.low_minutes} to ${e.eta.high_minutes} min`;
          text.textContent = { READY: `Rider ${o.rider.n} is going to ${o.kitchen.name}.`, PICKED_UP: `Rider ${o.rider.n} is on the way to you.`, DELIVERED: 'Delivered. Enjoy your food.' }[e.status] ?? '';
          if (e.status === 'DELIVERED') { eta.textContent = 'Delivered'; }
        },
        onLost: () => { text.textContent = 'Connection lost. Trying again.'; },
        onGone: stop,
      });
      signal.removeEventListener('abort', stop);
      city.followed = city.verdict = null;
      await new Promise((r) => setTimeout(r, 1800));
    }
  }

  root.replaceChildren(
    numbers,
    h('div', { class: 'map-box' }, map.el, cover),
    h('aside', { class: 'side' },
      h('div', { class: 'stack' }, h('h1', null, 'A city, running live'),
        h('p', { class: 'soft' }, 'This page plays 5 kitchens, 8 riders and their customers, so you can watch how orders find riders. Every move is a real call to the real backend. Riders follow real streets, about 20 times faster than real life. The boxes on the map say why a rider was chosen or not.'),
        h('ul', { class: 'legend' }, h('li', null, h('i', { class: 'l-dots' }), 'Going to the kitchen'), h('li', null, h('i', { class: 'l-line' }), 'Bringing the food'), h('li', null, h('i', { class: 'l-home' }), 'Customer'), h('li', null, h('i', { class: 'l-ask' }), 'Rider is being asked'))),
      phone, whyBox,
      h('section', { class: 'log-box' }, h('h2', null, 'What the backend is doing'), list)),
    h('section', { class: 'try', 'aria-label': 'Try to break it' }, h('h2', null, 'Try to break it'), controls));
  drawNumbers();
  void start();
  void watchOne().catch((err) => toast(err.message));
  return () => { life.abort(); map.stop(); };
}
