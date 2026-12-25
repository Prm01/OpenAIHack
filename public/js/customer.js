import { decisionView, shortReason } from './why.js';
import { activeOrders, client, follow } from './api.js';
import { metres } from './map.js';
import { cover, dishFile, dishPhoto, kinds, scene } from './pictures.js';
import { askPlace, here } from './place.js';
import { routeMap } from './streets.js';
import { button, clock, confirmButton, distance, h, itemText, money, paint, plural, poll, shortId, STATUS } from './ui.js';

const TEST_KITCHEN = 'Your Test Kitchen'; // the one whose kitchen and rider a visitor can play
const STEPS = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];

export function mountCustomer(root, session, env) {
  const api = client(session, env.onExpired);
  const life = new AbortController();
  const saved = env.store ?? { get: () => null, set: () => {} };
  let drop = env.dropoff ?? saved.get('tl:place'); // kept on this device only
  let shops = env.restaurants ?? [];
  const kmTo = (r) => (drop && r.lat != null ? metres(drop, r) / 1000 : 0);
  const tooFar = (r) => Boolean(env.maxKm) && kmTo(r) > env.maxKm;
  let page = null; // stops the current page's timers and streams
  /** On the website every page has its own address, so Back, reload and links work. In the demo the pages change in place. */
  const show = (view, ...args) => {
    if (env.open) { env.open(view === menu ? `#/r/${args[0].id}` : view === track ? `#/order/${args[0]}` : '#/'); return; }
    paintPage(view, ...args);
  };
  const paintPage = (view, ...args) => {
    page?.abort();
    page = new AbortController();
    root.scrollTop = 0;
    root.classList.toggle('browse', view !== track && !env.dropoff);
    if (!env.dropoff) window.scrollTo(0, 0);
    view(page.signal, ...args);
  };

  const setPlace = (p) => { drop = p; if (!env.dropoff) saved.set('tl:place', p); };
  const locate = async () => setPlace({ ...(await here()), label: 'your location', address: drop?.address });
  /** Nobody chose a place yet: the saved home, or else the middle of the city, so the restaurants can say how long they need. */
  const guess = (home) => { drop ??= home ? { ...home, label: 'your saved address' } : env.city ? { ...env.city, label: 'the city centre' } : null; };
  /** Asks where to deliver, on a map. */
  const choosePlace = (done) => {
    const start = drop ?? env.city;
    if (!start || !env.tiles) return locate().then(done);
    askPlace({ tiles: env.tiles, city: env.city, maxKm: env.maxKm, start, title: 'Where should we deliver?', action: 'Deliver here',
      onPick: (p) => { setPlace({ ...p, label: 'the place you chose', address: drop?.address }); done(); } });
    return undefined;
  };
  /** Cooking, a rider getting there, and the ride to you. The same sums as the server, before an order exists. */
  const minutes = (r) => {
    const mid = r.prep_minutes + 10.5 + (kmTo(r) * 1300) / 6 / 60;
    return drop ? `${Math.floor(mid * 0.75)} to ${Math.ceil(mid * 1.25)} min` : `Cooks in about ${r.prep_minutes} min`;
  };

  function home(signal) {
    let data = null;
    let shown = '';
    let kind = '';
    const list = h('div', { class: 'stack wide' }, h('p', { class: 'soft' }, 'Loading…'));
    const search = h('input', { type: 'search', placeholder: 'Search a dish or restaurant', 'aria-label': 'Search a dish or restaurant', maxlength: 60, oninput: () => draw() });
    const where = h('div', { class: 'where' });
    const finder = h('form', { class: 'finder', role: 'search', hidden: Boolean(env.dropoff), onsubmit: (e) => { e.preventDefault(); list.scrollIntoView({ block: 'start', behavior: 'smooth' }); } },
      where, h('div', { class: 'search' }, search, h('button', { class: 'main' }, 'Search')));
    if (env.frame) root.replaceChildren(...env.frame(finder, list)); else root.replaceChildren(h('div', { class: 'stack wide' }, finder, list));

    const card = (r) => {
      const far = tooFar(r);
      return h('button', { type: 'button', class: `row shop${far ? ' far' : ''}`, 'data-k': r.id, onclick: () => show(menu, r) }, cover(r.dishes ?? []),
        h('span', { class: 'grow' }, h('b', { class: 'name' }, r.name), h('small', { class: 'dishes' }, (r.dishes ?? []).join(', ')),
          h('span', { class: 'facts num' }, far ? `Too far to deliver to you, ${Math.round(kmTo(r))} km away`
            : [minutes(r), drop && distance(kmTo(r) * 1000), r.price_from && `from ${money(r.price_from)}`].filter(Boolean).join('  ·  '))));
    };
    const draw = () => {
      if (!data) return;
      const [active, { restaurants }, recent] = data;
      shops = restaurants;
      const past = recent.orders.filter((o) => ['DELIVERED', 'CANCELLED'].includes(o.status)).slice(0, 6);
      const near = restaurants.filter((r) => !tooFar(r));
      const words = search.value.trim().toLowerCase();
      const found = restaurants.filter((r) => (!kind || (r.dishes ?? []).some((d) => dishFile(d) === kind))
        && (!words || [r.name, ...(r.dishes ?? [])].some((t) => t.toLowerCase().includes(words))))
        .sort((a, b) => (a.name === TEST_KITCHEN) - (b.name === TEST_KITCHEN) || kmTo(a) - kmTo(b)); // nobody cooks there by themselves, so it stands last
      const foods = kinds(near);
      search.parentElement.hidden = restaurants.length < 2;
      paint(where, h('p', null, h('b', null, drop ? `Delivering to ${drop.label ?? 'your location'}` : 'Where are you?'),
        h('small', null, drop ? `${plural(near.length, 'restaurant')} can deliver to you` : 'We use your location to show what can reach you.')),
      button(drop ? 'Change' : 'Use my location', () => choosePlace(draw), { kind: drop ? '' : 'main', k: 'locate' }));
      paint(list,
        active.length > 0 && h('section', { class: 'stack' }, h('h2', null, 'On now'), active.map((o) => orderRow(o, true))),
        restaurants.length > 1 && foods.length > 2 && h('section', { class: 'stack' }, h('h2', null, 'What would you like?'),
          h('div', { class: 'kinds' }, foods.map((f) => h('button', { type: 'button', 'data-k': `kind-${f.file}`, 'aria-pressed': String(kind === f.file), onclick: () => { kind = kind === f.file ? '' : f.file; draw(); } },
            h('img', { src: `/img/${f.file}.webp`, alt: '', width: 84, height: 84, decoding: 'sync' }), f.label)))),
        h('section', { class: 'stack' }, h('div', { class: 'head' }, h('h2', null, kind ? foods.find((f) => f.file === kind)?.label ?? 'Restaurants' : drop && !env.dropoff ? 'Restaurants near you' : 'Restaurants'),
          kind && h('button', { type: 'button', class: 'link', 'data-k': 'all', onclick: () => { kind = ''; draw(); } }, 'Show all')),
        found.length ? h('div', { class: 'shops' }, found.map(card))
          : h('p', { class: 'soft', role: 'status' }, restaurants.length ? 'Nothing matches. Try another dish or restaurant.' : 'No restaurant has a menu yet. An admin can add one under Ops, Accounts.'),
        ),
        past.length > 0 && h('section', { class: 'stack' }, h('h2', null, 'Past orders'), h('div', { class: 'pasts' }, past.map((o) => orderRow(o, false)))));
    };
    poll(signal, 10_000, async () => {
      let fresh;
      try {
        fresh = await Promise.all([
          session ? activeOrders(api) : [],
          env.restaurants ? Promise.resolve({ restaurants: env.restaurants }) : api('GET', '/api/restaurants'),
          session ? api('GET', '/api/orders') : { orders: [] },
          drop || !session ? null : api('GET', '/api/me'),
        ]);
      } catch (err) {
        if (!shown) paint(list, h('p', { class: 'notice' }, err.message), button('Try again', () => paintPage(home)));
        return;
      }
      if (signal.aborted) return;
      guess(fresh[3]?.location);
      // Someone who already allowed it is not asked again.
      if (!drop && !shown && (await navigator.permissions?.query({ name: 'geolocation' }).catch(() => null))?.state === 'granted') await locate().catch(() => {});
      if (signal.aborted || JSON.stringify(fresh) === shown) return;
      shown = JSON.stringify(fresh);
      data = fresh;
      draw();
    });
  }
  const orderRow = (o, active) => h('button', { type: 'button', class: `row${active ? ' active' : ''}`, 'data-k': o.id, onclick: () => show(track, o.id) },
    dishPhoto(o.items[0].name, 56), h('span', { class: 'grow' },  h('b', null, active && o.payment_status === 'pending' ? 'Waiting for payment' : STATUS[o.status]),
      h('small', null, `${o.restaurant.name}: ${itemText(o)}`)), h('span', { class: 'num' }, money(o.total)));

  async function menu(signal, r, again = []) {
    // The website keeps the basket on this device, with its key, so a reload or a sign-in in between loses nothing.
    const kept = saved.get('tl:cart');
    const cart = new Map(kept?.shop === r.id ? kept.items : []);
    let key = (kept?.shop === r.id && kept.key) || crypto.randomUUID();
    let sent = (kept?.shop === r.id && kept.sent) || '';
    const keep = () => { saved.set('tl:cart', cart.size ? { shop: r.id, name: r.name, items: [...cart], key, sent } : null); env.onCart?.(); };
    root.replaceChildren(back(), h('h1', null, r.name ?? 'Menu'), h('p', { class: 'soft' }, 'Loading the menu…'));
    let items;
    try {
      const [m, me, shop] = await Promise.all([api('GET', `/api/restaurants/${r.id}/menu`), session && api('GET', '/api/me'), r.name ? r : api('GET', `/api/restaurants/${r.id}`)]);
      r = shop;
      items = m.items.filter((i) => i.available);
      guess(me?.location);
      for (const i of again) cart.set(i.menu_item_id, i.quantity);
      for (const id of cart.keys()) if (!items.some((m) => m.id === id)) cart.delete(id);
    } catch (err) {
      if (!signal.aborted) root.replaceChildren(back(), h('h1', null, r.name ?? 'Menu'), h('p', { class: 'notice' }, err.message), button('Try again', () => paintPage(menu, r)));
      return;
    }
    if (signal.aborted) return;
    if (env.open) document.title = `${r.name} | Tomato Live`;
    const box = h('div', { class: 'stack' });
    root.replaceChildren(back(), h('header', { class: 'shop-head' }, cover(r.dishes ?? []) || '', h('h1', null, r.name),
      h('p', { class: 'soft num' }, [minutes(r), drop && distance(kmTo(r) * 1000)].filter(Boolean).join('  ·  ')), !env.dropoff && h('p', { class: 'soft' }, 'Add dishes, check your basket, then place the order.')), box);

    const change = (i, by) => {
      const n = Math.min(50, Math.max(0, (cart.get(i.id) ?? 0) + by));
      if (n) cart.set(i.id, n); else cart.delete(i.id);
      keep();
      draw();
    };
    const place = async () => {
      const { lat, lng, address } = drop;
      const body = { restaurant_id: r.id, items: [...cart].map(([id, quantity]) => ({ menu_item_id: id, quantity })), dropoff: { lat, lng, ...(address && { address }) } };
      // The same basket keeps its key, so trying again after a lost answer cannot order twice.
      if (sent && sent !== JSON.stringify(body)) key = crypto.randomUUID();
      sent = JSON.stringify(body);
      keep();
      const o = await api('POST', '/api/orders', body, { 'idempotency-key': key });
      cart.clear();
      keep();
      show(track, o.id);
    };
    const relocate = () => choosePlace(() => { if (!signal.aborted) draw(); });
    const where = () => (env.dropoff ? 'Delivering to the demo address, about 3 km away.' : drop ? `Delivering to ${drop.label ?? 'your location'}.` : 'We need to know where to deliver.');
    const tooFarBox = () => h('div', { class: 'basket' },
      h('p', { role: 'status' }, `${r.name} is ${Math.round(kmTo(r))} km from you. It delivers up to ${env.maxKm} km, so you cannot order from here.`),
      button('Choose another restaurant', () => show(home), { kind: 'main', k: 'other' }), button('Change the place', relocate, { k: 'locate' }));
    /** One bar in the demo panes. A full basket next to the menu on the website. */
    const basket = (count, total) => {
      if (tooFar(r)) return tooFarBox();
      const order = session ? button(`Place order, ${money(total)}`, place, { kind: 'main', k: 'place' }) : h('button', { type: 'button', class: 'main', 'data-k': 'place', onclick: () => env.signIn() }, `Continue, ${money(total)}`);
      if (!env.open) {
        return h('div', { class: 'basket' }, h('p', { class: 'soft' }, where()),
          drop ? count > 0 ? order : h('p', null, 'Add something to your basket.') : button('Use my location', relocate, { kind: 'main', k: 'locate' }));
      }
      return h('aside', { class: 'checkout', 'aria-label': 'Your basket' }, h('h2', null, 'Your basket'),
        count ? h('ul', { class: 'bill' }, items.filter((i) => cart.has(i.id)).map((i) => h('li', null, h('span', { class: 'grow' }, `${cart.get(i.id)} × ${i.name}`), h('span', { class: 'num' }, money(i.price * cart.get(i.id))))),
          h('li', { class: 'sum' }, h('span', { class: 'grow' }, 'Total'), h('span', { class: 'num' }, money(total))))
          : h('p', { class: 'soft' }, 'Empty. Add a dish from the menu.'),
        count > 0 && h('div', { class: 'to' }, h('span', { class: 'grow' }, where()), button(drop ? 'Change' : 'Set the place', relocate, { k: 'locate' })),
        count > 0 && drop && h('div', null, h('label', { for: 'address' }, 'Flat, floor or landmark (optional)'),
          h('input', { id: 'address', 'data-k': 'address', maxlength: 200, autocomplete: 'off', value: drop.address ?? '', oninput: (e) => setPlace({ ...drop, address: e.target.value }) })),
        count > 0 && drop && order);
    };
    const draw = () => {
      const count = [...cart.values()].reduce((a, b) => a + b, 0);
      const total = items.reduce((s, i) => s + i.price * (cart.get(i.id) ?? 0), 0);
      paint(box,
        h('div', { class: env.open ? 'order-grid' : 'stack' }, h('ul', { class: 'menu' }, items.map((i) => {
          const n = cart.get(i.id) ?? 0;
          return h('li', null, dishPhoto(i.name), h('span', { class: 'grow' }, h('b', null, i.name), h('small', { class: 'num' }, money(i.price))),
            h('span', { class: 'stepper' },
              n > 0 && h('button', { type: 'button', 'aria-label': `One less ${i.name}`, 'data-k': `less-${i.id}`, onclick: () => change(i, -1) }, '−'),
              n > 0 && h('output', { class: 'num', 'aria-label': `${n} in basket` }, n),
              h('button', { type: 'button', 'aria-label': `Add ${i.name}`, 'data-k': `more-${i.id}`, onclick: () => change(i, 1) }, n ? '+' : 'Add')));
        })), basket(count, total)),
        env.open && count > 0 && !tooFar(r) && h('div', { class: 'basket-bar' }, h('button', { type: 'button', class: 'main', 'data-k': 'see', onclick: () => box.querySelector('.checkout').scrollIntoView({ block: 'end', behavior: 'smooth' }) }, `See basket, ${money(total)}`)));
    };
    if (cart.size) keep(); // looking at another menu does not empty the basket
    draw();
  }
  const back = () => h('button', { type: 'button', class: 'link', onclick: () => show(home) }, '‹ All restaurants');

  function track(signal, id) {
    let order;
    let last;
    let online = true;
    let shownEta = null;
    const map = routeMap(env.tiles);
    const store = h('p', { class: 'soft' });
    const eta = h('h1', { class: 'eta num' }, 'Loading…');
    const message = h('p', { class: 'message', 'aria-live': 'polite' });
    const notice = h('p', { class: 'notice', role: 'status', hidden: true });
    const steps = h('ol', { class: 'steps', 'aria-label': 'Order progress' });
    const actions = h('div', { class: 'actions' });
    const details = h('details', { 'data-k': 'details' });
    const reply = h('p', { class: 'card', role: 'status', hidden: true });
    const question = h('input', { id: `q-${id}`, maxlength: 1000, value: 'Where is my order?', required: true });
    const ask = h('form', { class: 'ask', onsubmit: async (ev) => {
      ev.preventDefault();
      reply.hidden = false;
      reply.textContent = 'Checking your order…';
      try { reply.textContent = (await api('POST', '/api/support/ask', { order_id: id, question: question.value })).answer; } catch (err) { reply.textContent = err.message; }
      reply.hidden = false; // a status change may have hidden it while we waited
    } }, h('label', { for: `q-${id}` }, 'Ask about this order'), question, h('button', null, 'Ask'));
    const mapBox = h('div', { class: 'media', hidden: true }, map);
    const picture = h('div', { class: 'media', hidden: true });
    const reason = h('section', { class: 'why-box', hidden: true });
    let reasonFor = null;
    let whyShort = ''; // the same reason in a few words, above the rider on the map
    let pictured = '';
    root.replaceChildren(...[!env.single && back(),
      h('div', { class: 'stack wide track-grid' }, h('header', null, store, eta, message), notice, actions, steps, mapBox, picture, reason, ask, reply, details)].filter(Boolean));

    const headline = (e) => {
      if (e.status === 'DELIVERED' || e.status === 'CANCELLED') return STATUS[e.status];
      if (order.payment_status !== 'succeeded') return 'Waiting for payment';
      // The shown time moves only when it changes by 2 minutes or more, so it does not flicker.
      if (e.eta && (!shownEta || Math.abs(e.eta.minutes - shownEta.minutes) >= 2)) shownEta = e.eta;
      return shownEta ? `${shownEta.low_minutes} to ${shownEta.high_minutes} min` : 'Working out your time';
    };
    const sentence = (e) => ({
      PLACED: order.payment_status === 'failed' ? 'The payment did not go through. Nothing was charged. You can pay again.'
        : order.payment_status === 'pending' ? 'We send your order to the kitchen as soon as the payment arrives.' : 'Paid. Waiting for the restaurant to accept.',
      ACCEPTED: 'Your food is being made.',
      READY: e.rider ? 'Your food is ready. A rider is on the way to collect it.' : 'Your food is ready. We are finding a rider.',
      PICKED_UP: 'Your rider is on the way to you.',
      DELIVERED: `Arrived at ${clock(order.delivered_at ?? e.at)}. Enjoy your meal.`,
      CANCELLED: order.payment_status === 'refunded' ? 'This order was cancelled. Your payment was refunded.' : 'This order was cancelled. You were not charged.',
    })[e.status];
    const warning = (e) => {
      if (!online) return 'Connection lost. Reconnecting. This may be out of date.';
      if (e.rider && !e.rider.live) return `The rider was last seen ${plural(Math.max(1, Math.round((Date.now() - new Date(e.rider.at)) / 60_000)), 'minute')} ago. The time is an estimate.`;
      const late = e.eta && order.promised_at ? Math.round((new Date(e.eta.arrives_at) - new Date(order.promised_at)) / 60_000) : 0;
      return late >= 2 ? `Running about ${late} minutes later than we promised. New time: around ${clock(e.eta.arrives_at)}.` : '';
    };
    const draw = (e) => {
      last = e;
      store.textContent = `${order.restaurant.name}, order ${shortId(id)}`;
      eta.textContent = headline(e);
      const m = sentence(e);
      if (message.textContent !== m) message.textContent = m;
      notice.textContent = warning(e);
      notice.hidden = !notice.textContent;
      const at = STEPS.indexOf(e.status);
      steps.hidden = at < 0;
      steps.replaceChildren(...STEPS.map((s, i) => h('li', { class: i < at ? 'done' : i === at ? 'now' : '', 'aria-current': i === at && 'step' }, STATUS[s])));
      // A photo while the food is made and when it has arrived. The map for the rest.
      const file = e.rider ? '' : e.status === 'DELIVERED' ? 'door' : e.status === 'ACCEPTED' ? 'kitchen' : '';
      if (file !== pictured) { pictured = file; picture.replaceChildren(...(file ? [scene(file)] : [])); }
      picture.hidden = !file;
      mapBox.hidden = Boolean(file) || e.status === 'CANCELLED';
      if (!mapBox.hidden) map.update({ from: order.restaurant, to: order.dropoff, rider: e.rider, live: e.rider?.live, collecting: e.status === 'READY', note: whyShort });
    };
    const drawOrder = () => {
      const unpaid = order.status === 'PLACED' && order.payment_status !== 'succeeded';
      paint(actions,
        unpaid && env.demo && button(`Pay ${money(order.total)}`, () => api('POST', `/api/orders/${id}/test-payment`), { kind: 'main', k: 'pay' }),
        unpaid && env.demo && h('small', { class: 'soft' }, 'Test payment. No real money moves.'),
        ['DELIVERED', 'CANCELLED'].includes(order.status) && !env.single && (env.open || shops.some((x) => x.id === order.restaurant.id))
          && button('Order again', () => {
            const shop = shops.find((x) => x.id === order.restaurant.id) ?? { id: order.restaurant.id };
            if (env.open) saved.set('tl:cart', { shop: shop.id, name: order.restaurant.name, items: order.items.map((i) => [i.menu_item_id, i.quantity]) });
            show(menu, shop, order.items);
          }, { kind: 'main', k: 'again' }),
        order.status === 'PLACED' && confirmButton('Cancel order', 'Yes, cancel', () => api('POST', `/api/orders/${id}/status`, { status: 'CANCELLED' }), 'cancel'));
      paint(details, h('summary', null, h('span', null, 'Order details'), h('span', { class: 'num' }, money(order.total))),
        h('ul', null, order.items.map((i) => h('li', null, dishPhoto(i.name, 44), h('span', { class: 'grow' }, `${i.quantity} × ${i.name}`), h('span', { class: 'num' }, money(i.quantity * i.unit_price))))),
        order.dropoff?.address && h('p', { class: 'soft' }, `Deliver to: ${order.dropoff.address}`));
    };
    /** Dispatch writes down each choice it makes. The customer may read it too, without the names of other riders. */
    const explain = async () => {
      if (!order.rider_id) { reason.hidden = true; reasonFor = null; whyShort = ''; return; }
      if (reasonFor === order.rider_id) return;
      const rider = reasonFor = order.rider_id;
      const choice = await api('GET', `/api/orders/${id}/dispatch`).then((r) => r.decisions.findLast((d) => d.answer === 'accepted' && d.rider_id === rider), () => null);
      if (signal.aborted || reasonFor !== rider) return;
      const asked = choice?.candidates.find((c) => c.result === 'asked');
      whyShort = asked ? `Chosen: ${shortReason(asked, asked).replace(/^./, (c) => c.toLowerCase())}` : '';
      if (last) draw(last);
      reason.hidden = !choice; // a rider who was chosen by hand has no search behind the choice
      if (choice) reason.replaceChildren(h('h2', null, 'Why this rider?'), decisionView(choice, (r) => (r ? 'Your rider' : 'Another rider')));
    };
    follow(session, id, signal, {
      onEvent: async (e) => {
        if (!order || e.type === 'snapshot' || e.type === 'status') {
          order = await api('GET', `/api/orders/${id}`);
          if (signal.aborted) return;
          drawOrder();
          void explain();
          if (e.type === 'status') reply.hidden = true; // an old answer may no longer be true
        }
        online = true;
        draw(e);
      },
      onLost: () => { online = false; if (last) draw(last); else eta.textContent = 'Connecting…'; },
      onGone: (text) => { eta.textContent = 'Order not found'; message.textContent = text; ask.hidden = true; },
    });
    const tick = setInterval(() => last && draw(last), 15_000);
    signal.addEventListener('abort', () => clearInterval(tick));
  }

  life.signal.addEventListener('abort', () => page?.abort());
  if (env.track) paintPage(track, env.track); else if (env.shop) paintPage(menu, { id: env.shop }); else paintPage(home);
  return () => life.abort();
}
