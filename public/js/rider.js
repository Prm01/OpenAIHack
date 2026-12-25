import { activeOrders, client } from './api.js';
import { metres } from './map.js';
import { routeMap } from './streets.js';
import { scene } from './pictures.js';
import { button, confirmButton, distance, h, itemText, money, paint, plural, poll, shortId } from './ui.js';

const DEMO_SPEED = 60; // metres per second, about ten times a real scooter
const OFFER_SECONDS = 30;

export function mountRider(root, session, env) {
  const api = client(session, env.onExpired);
  const life = new AbortController();
  const { signal } = life;
  const id = session.id;
  const saved = `tl:pos:${id}`;
  const read = () => { try { return JSON.parse(localStorage.getItem(saved)); } catch { return null; } };
  let me = null;
  let online = false;
  let pos = read()?.pos ?? env.start ?? null;
  let problem = '';
  let offers = [];
  let tasks = [];
  let connected = true;
  let stopMoving = null;
  let lastPing = Promise.resolve();

  const map = routeMap(env.tiles);
  const bar = h('div', { class: 'bar' });
  const main = h('div', { class: 'stack wide' });
  const say = h('p', { class: 'sr', 'aria-live': 'assertive' });
  root.replaceChildren(bar, main, say);

  /** The same rule as the server's ETA: always go to the nearest place that can be visited next. */
  const place = (o) => (o.status === 'PICKED_UP' ? o.dropoff : o.restaurant);
  const route = () => {
    if (!pos) return tasks;
    return [...tasks].sort((a, b) => metres(pos, place(a)) - metres(pos, place(b)));
  };

  const ping = () => (lastPing = sendPing());
  async function sendPing() {
    if (!pos) return;
    try { await api('POST', `/api/riders/${id}/location`, { lat: pos.lat, lng: pos.lng }); connected = true; } catch (err) { connected = err.status !== 0; }
  }
  function goOnline() {
    online = true;
    env.onPresence?.(true);
    problem = '';
    const stop = new AbortController();
    stopMoving = () => stop.abort();
    if (env.simulate) {
      // Two open tabs must not drive the same demo rider in two directions.
      navigator.locks.request(`rider-${id}`, { signal: stop.signal }, () => new Promise((done) => {
        let before = Date.now();
        let sent = 0;
        pos = read()?.pos ?? pos;
        const timer = setInterval(async () => {
          const seconds = Math.min(3, (Date.now() - before) / 1000);
          before = Date.now();
          const target = route()[0];
          let moved = false;
          if (target) {
            const to = place(target);
            const left = metres(pos, to);
            if (left > 5) {
              const f = Math.min(1, (DEMO_SPEED * seconds) / left);
              pos = { lat: pos.lat + (to.lat - pos.lat) * f, lng: pos.lng + (to.lng - pos.lng) * f };
              localStorage.setItem(saved, JSON.stringify({ pos }));
              moved = true;
            }
          }
          if (moved || Date.now() - sent > 5000) { sent = Date.now(); void ping(); draw(); }
        }, 1000);
        void ping();
        stop.signal.addEventListener('abort', () => { clearInterval(timer); done(); });
      })).catch(() => {});
    } else if (navigator.geolocation) {
      const watch = navigator.geolocation.watchPosition(
        (p) => { pos = { lat: p.coords.latitude, lng: p.coords.longitude }; problem = ''; draw(); },
        () => { problem = 'We cannot read your location, so you get no offers. Allow location for this site.'; draw(); },
        { enableHighAccuracy: true, maximumAge: 5000 });
      const timer = setInterval(ping, 5000);
      stop.signal.addEventListener('abort', () => { navigator.geolocation.clearWatch(watch); clearInterval(timer); });
    } else problem = 'This browser has no location service.';
    if (!env.demo) localStorage.setItem('tl:rider-online', id);
    draw();
  }
  async function goOffline() {
    stopMoving?.();
    online = false;
    env.onPresence?.(false);
    localStorage.removeItem('tl:rider-online');
    offers = [];
    draw();
    await lastPing; // a ping still on its way would bring the rider back online
    if (online) return;
    try { await api('POST', `/api/riders/${id}/offline`); } catch { throw new Error('We could not reach the server. You go offline within a minute.'); }
  }

  const directions = (p) => h('a', { class: 'button', target: '_blank', rel: 'noreferrer', href: `https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lng}` }, 'Directions');
  const away = (p) => (pos ? (metres(pos, p) < 60 ? 'You are here' : `${distance(metres(pos, p))} away`) : '');

  const offerCard = (o) => {
    const left = Math.max(0, Math.ceil((new Date(o.expires_at) - Date.now()) / 1000));
    return h('section', { class: 'offer' },
      h('p', { class: 'eyebrow' }, o.batched ? 'Second order from the same place' : 'New delivery'),
      h('h2', null, `Collect ${distance(o.distance_m)} away`),
      h('p', null, `Then ${distance(metres(o.pickup, o.dropoff))} to the customer.`),
      o.bonus > 0 && h('p', { class: 'bonus' }, `Busy area: ${money(o.bonus)} extra`),
      h('div', { class: 'timer', 'aria-hidden': 'true' }, h('i', { 'data-until': o.expires_at, style: { transform: `scaleX(${left / OFFER_SECONDS})` } })),
      h('p', { class: 'num', 'data-count': o.expires_at }, `${plural(left, 'second')} to answer`),
      h('div', { class: 'actions' },
        button('Accept', () => answer(o, 'accept'), { kind: 'main big', k: `ok-${o.offer_id}` }),
        button('Pass', () => answer(o, 'reject'), { k: `no-${o.offer_id}` })));
  };
  const answer = async (o, what) => { try { await api('POST', `/api/riders/${id}/offers/${o.offer_id}/${what}`); } finally { await refresh(); } };

  const taskCard = (o, first) => {
    const carrying = o.status === 'PICKED_UP';
    const next = carrying ? 'DELIVERED' : 'PICKED_UP';
    return h('section', { class: `task${first ? ' first' : ''}` },
      h('p', { class: 'eyebrow' }, first ? 'Next stop' : 'After that'),
      h('h2', null, carrying ? 'Customer' : o.restaurant.name),
      h('p', { class: 'num' }, `Order ${shortId(o.id)}. ${away(place(o))}`),
      carrying && o.dropoff.address && h('p', null, h('b', null, o.dropoff.address)),
      h('p', { class: 'soft' }, itemText(o)),
      first && h('div', { class: 'actions' },
        button(carrying ? 'Delivered' : 'Picked up', async () => { await api('POST', `/api/orders/${o.id}/status`, { status: next }); await refresh(); }, { kind: 'main big', k: `next-${o.id}-${next}` }),
        directions(place(o)),
        !carrying && confirmButton('Give back', 'Yes, give back', async () => { await api('POST', `/api/riders/${id}/orders/${o.id}/release`); await refresh(); }, `back-${o.id}`)));
  };

  function draw() {
    if (signal.aborted) return;
    paint(bar, h('span', { class: `presence${online ? ' on' : ''}` }, online ? 'Online' : 'Offline'),
      button(online ? 'Go offline' : 'Go online', online ? goOffline : goOnline, { kind: online ? '' : 'main', k: 'presence' }));
    const list = route();
    if (list[0] && pos) map.update({ from: list[0].restaurant, to: list[0].dropoff, rider: pos, live: true, collecting: list[0].status !== 'PICKED_UP' });
    paint(main,
      (problem || !connected) && h('p', { class: 'notice' }, problem || 'No connection. We keep trying.'),
      offers.map(offerCard), list.length > 0 && taskCard(list[0], true), list.length > 0 && pos && map, list.slice(1).map((o) => taskCard(o, false)),
      !offers.length && !list.length && h('div', { class: 'empty' }, scene('rider'), h('h2', null, online ? 'Waiting for orders' : 'You are offline'),
        h('p', { class: 'soft' }, online ? `Offers show here. You can carry ${me ? plural(me.capacity, 'order') : '…'} at once.` : 'You get no new orders. Go online to get offers near you.'),
        env.test && online && button('Send me a test order', async () => { await api('POST', '/api/sample/order'); env.toast('A test order is on its way to you.'); }, { kind: 'main big', k: 'test-order' })));
  }

  let shown = '';
  const refresh = poll(signal, 1500, async () => {
    try {
      me ??= await api('GET', '/api/me');
      const [{ offers: open }, active] = await Promise.all([api('GET', `/api/riders/${id}/offers`), activeOrders(api)]);
      const full = await Promise.all(active.map((o) => api('GET', `/api/orders/${o.id}`)));
      if (online && open.some((o) => !offers.find((x) => x.offer_id === o.offer_id))) { say.textContent = 'New delivery offer'; if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.([200, 100, 200]); }
      offers = online ? open : [];
      tasks = full;
      connected = true;
    } catch (err) { connected = err.status !== 0; }
    const now = JSON.stringify([offers, tasks.map((t) => [t.id, t.status]), connected, me]);
    if (now !== shown) { shown = now; draw(); }
  });
  const second = setInterval(() => {
    if (offers.some((o) => new Date(o.expires_at) <= Date.now())) { offers = offers.filter((o) => new Date(o.expires_at) > Date.now()); draw(); }
    for (const el of main.querySelectorAll('[data-until]')) el.style.transform = `scaleX(${Math.max(0, (new Date(el.dataset.until) - Date.now()) / 1000 / OFFER_SECONDS)})`;
    for (const el of main.querySelectorAll('[data-count]')) el.textContent = `${plural(Math.max(0, Math.ceil((new Date(el.dataset.count) - Date.now()) / 1000)), 'second')} to answer`;
  }, 1000);
  signal.addEventListener('abort', () => { clearInterval(second); stopMoving?.(); });
  if (env.autoOnline || localStorage.getItem('tl:rider-online') === id) goOnline(); else draw();
  return () => life.abort();
}
