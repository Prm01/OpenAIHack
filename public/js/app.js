import { mountAccount, mountAuth } from './account.js';
import { client } from './api.js';
import { mountCustomer } from './customer.js';
import { mountGuide } from './guide.js';
import { mountKitchen } from './kitchen.js';
import { mountOps } from './ops.js';
import { mountLive } from './live.js';
import { mountProof } from './proof.js';
import { mountRider } from './rider.js';
import { button, h, toast } from './ui.js';
import { frame, mountHow } from './front.js';

const app = document.getElementById('app');
const MOUNT = { customer: mountCustomer, restaurant: mountKitchen, rider: mountRider, admin: mountOps };
const HOME = { customer: 'Order food', restaurant: 'Restaurant', rider: 'Rider', admin: 'Operations' };
/** One line on top of each partner screen: what it is and what to do here. */
const NOTE = {
  restaurant: 'This is the restaurant screen. Accept paid orders, cook them, then press Food is ready. The rider is found for you.',
  rider: 'This is the rider screen. Go online to get delivery offers. You have 30 seconds to answer each one.',
  admin: 'This is the operations screen. It shows every order and rider, why each rider was chosen, and why an order is late.',
};
const store = {
  get: (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set: (k, v) => (v ? localStorage.setItem(k, JSON.stringify(v)) : localStorage.removeItem(k)),
};
const open = client(null);
let config = { demo: false };
let cleanup = [];

const top = (label, ...actions) => h('header', { class: 'top' },
  h('a', { class: 'brand', href: '#/' }, h('img', { src: '/icon.svg', alt: '', width: 28, height: 28 }), 'Tomato Live'), label && h('span', { class: 'soft' }, label), h('span', { class: 'end' }, actions));
/** The published test logins: one tap signs in, and the bar on top switches between the four sides. */
const isTest = (email) => (config.test_logins ?? []).some((l) => l.email === String(email).toLowerCase());
async function tryAs(role) {
  const { email, password } = config.test_logins.find((l) => l.role === role);
  const { id, name, token } = await open('POST', '/api/auth/login', { email, password });
  store.set('tl:session', { id, role, name, token, test: true });
  goNext();
}
/** After signing in: back to the basket or the order, if one was waiting. */
let next = '#/';
function goNext() {
  const to = next;
  next = '#/';
  if (location.hash === to || (to === '#/' && !location.hash)) route(); else location.hash = to;
}
const switcher = (here) => h('nav', { class: 'links', 'aria-label': 'Test logins' }, Object.entries(HOME).map(([r, label]) =>
  h('button', { type: 'button', 'aria-current': r === here && 'page', onclick: () => tryAs(r).catch((err) => toast(err.message)) }, label)), h('a', { href: '#/judges' }, 'For judges'));
const signOut = () => { store.set('tl:session', null); if (location.hash && location.hash !== '#/') location.hash = '#/'; else route(); };
const expired = () => { if (store.get('tl:session')) { store.set('tl:session', null); toast('You were logged out. Log in again.'); route(); } };

async function role(session, extra = {}) {
  const test = Boolean(session.test && config.test_logins?.length);
  const pane = h('main', { class: `pane solo ${session.role}` });
  app.replaceChildren(...[top(test ? '' : HOME[session.role], test && switcher(session.role), !extra.single && h('button', { type: 'button', onclick: signOut }, 'Log out')), NOTE[session.role] && !extra.single && h('p', { class: 'page-note' }, NOTE[session.role]), pane].filter(Boolean));
  if (test && session.role === 'rider') {
    // The visitor's own position is far from the sample city, so the test rider drives by itself.
    const here = location.hash;
    const { restaurants } = await open('GET', '/api/restaurants').catch(() => ({ restaurants: [] }));
    if (!pane.isConnected || here !== location.hash) return;
    const shop = restaurants.find((r) => r.name === 'Your Test Kitchen');
    extra = { ...extra, simulate: true, autoOnline: true, start: shop && { lat: shop.lat + 0.004, lng: shop.lng + 0.003 } };
  }
  cleanup.push(MOUNT[session.role](pane, session, { toast, demo: config.demo, maxKm: config.max_delivery_km, tiles: config.map_tiles, test, onExpired: extra.single ? undefined : expired, ...extra }));
}

/** The shop: restaurants, one menu, or one order. Guests can look and fill a basket, and log in when they order. */
function shop({ track, shop: id } = {}) {
  const saved = store.get('tl:session');
  const session = saved?.role === 'customer' ? saved : null;
  if (track && !session) { next = location.hash; auth('login', 'Log in to see this order.'); return; }
  const test = Boolean(session?.test && config.test_logins?.length);
  const home = !track && !id;
  const pane = h('main', { class: `pane customer ${home ? 'shopfront' : `solo browse${track ? ' following' : ''}`}` });
  const basket = h('a', { class: 'button basket-link num', hidden: true });
  const onCart = () => {
    const cart = store.get('tl:cart');
    const count = (cart?.items ?? []).reduce((n, [, q]) => n + q, 0);
    basket.hidden = !count || cart.shop === id;
    basket.href = `#/r/${cart?.shop}`;
    basket.textContent = `Basket, ${count}`;
  };
  onCart();
  document.title = home ? 'Tomato Live: food delivery you can follow' : 'Tomato Live';
  app.replaceChildren(top('', test ? switcher('customer') : nav('#/'), basket,
    who()), pane);
  cleanup.push(mountCustomer(pane, session, {
    toast, store, demo: config.demo, maxKm: config.max_delivery_km, city: config.city, tiles: config.map_tiles, track, shop: id, onExpired: expired, onCart,
    frame: home ? frame(config, !session) : undefined, open: (hash) => { if (location.hash === hash || (hash === '#/' && !location.hash)) route(); else location.hash = hash; },
    signIn: () => { next = location.hash; location.hash = '#/log-in'; },
  }));
}

/** The end of the header: the customer's account, or the way in. */
const who = () => (store.get('tl:session')?.role === 'customer' ? h('a', { class: 'button', href: '#/account' }, 'Account')
  : [h('a', { class: 'login-link', href: '#/log-in' }, 'Log in'), h('a', { class: 'button', href: '#/sign-up' }, 'Sign up')]);

/** Log in, sign up, and the partners' door: three pages, one form. */
function auth(kind, why) {
  document.title = `${{ login: 'Log in', register: 'Sign up', partner: 'Partner log in' }[kind]} | Tomato Live`;
  const root = h('main', { class: 'pane auth-page' });
  app.replaceChildren(top('', nav('')), root);
  const place = store.get('tl:place');
  cleanup.push(mountAuth(root, {
    kind, why: why ?? (next.startsWith('#/r/') && kind !== 'partner' ? `${kind === 'login' ? 'Log in' : 'Create an account'} to place your order. Your basket is kept.` : undefined),
    home: place && { lat: place.lat, lng: place.lng }, tries: (config.test_logins ?? []).map((l) => l.role), tryAs,
    onDone: ({ id, role: r, name, token }, email) => { store.set('tl:session', { id, role: r, name, token, test: isTest(email) }); goNext(); },
  }));
}

function account() {
  const session = store.get('tl:session');
  if (session?.role !== 'customer') { next = '#/account'; auth('login'); return; }
  document.title = 'Your account | Tomato Live';
  const root = h('main', { class: 'pane solo browse' });
  app.replaceChildren(top('', nav(''), h('a', { class: 'button', href: '#/account', 'aria-current': 'page' }, 'Account')), root);
  cleanup.push(mountAccount(root, session, {
    toast, tiles: config.map_tiles, city: config.city, maxKm: config.max_delivery_km, signOut, onExpired: expired,
    onName: (name) => { store.set('tl:session', { ...session, name }); route(); }, onPlace: (p) => store.set('tl:place', p),
  }));
}

/** The pages that show the backend. They need the test actors, so they exist only in demo mode. */
const nav = (here) => h('nav', { class: 'links', 'aria-label': 'Pages' }, [['#/', 'Order food'], ['#/how-it-works', 'How it works'], ...(config.demo ? [['#/live', 'Live city'], ['#/judges', 'For judges']] : [])]
  .map(([href, label]) => h('a', { href, 'aria-current': href === here && 'page' }, label)));

function show(hash, mount, name) {
  const root = h('main', { class: name });
  app.replaceChildren(top('', nav(hash)), root);
  if (config.demo) cleanup.push(mount(root, { logins: config.test_logins ?? [], tryAs, model: config.support_model, tiles: config.map_tiles }));
  else root.replaceChildren(h('p', { class: 'notice' }, 'This page is turned off on this server.'));
}

async function startDemo() {
  // Anywhere in central India: far enough from other demos that nobody's rider is offered somebody else's order.
  const near = { lat: 14 + Math.random() * 11, lng: 75 + Math.random() * 8 };
  const a = await open('POST', '/api/eval/actors', { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2, restaurant_name: 'Spice Garden' });
  const shop = await open('GET', `/api/restaurants/${a.restaurants[0].id}`);
  const d = {
    made: Date.now(), shop, dropoff: { lat: near.lat + 0.02, lng: near.lng + 0.018 }, start: { lat: near.lat - 0.004, lng: near.lng + 0.01 },
    customer: { ...a.customers[0], role: 'customer' }, restaurant: { ...a.restaurants[0], role: 'restaurant' }, rider: { ...a.riders[0], role: 'rider' },
  };
  store.set('tl:demo', d);
  return d;
}

async function demo() {
  app.replaceChildren(top('Demo'), h('main', { class: 'pane solo' }, h('p', { class: 'soft' }, 'Setting up a kitchen, a rider and a customer…')));
  let d = store.get('tl:demo');
  try { if (!d || Date.now() - d.made > 10 * 3600_000) d = await startDemo(); } catch (err) {
    app.replaceChildren(top('Demo'), h('main', { class: 'pane solo stack' }, h('p', { class: 'notice' }, config.demo ? err.message : 'The demo is turned off on this server.'), h('a', { href: '#/' }, 'Go back')));
    return;
  }
  if (!location.hash.startsWith('#/demo')) return;
  const panes = [['customer', 'Customer', 'Orders the food'], ['restaurant', 'Kitchen', 'Cooks the food'], ['rider', 'Rider', 'Brings the food']].map(([r, name, hint]) => {
    const body = h('div', { class: 'body' });
    return { r, name, body, el: h('section', { class: `pane ${r}`, 'aria-label': name }, h('header', { class: 'pane-title' }, h('h2', null, name), h('span', { class: 'soft hint' }, hint), h('span', { class: 'your-turn' }, 'Do this next')), body) };
  });
  const tabs = h('nav', { class: 'tabs demo-tabs', 'aria-label': 'Demo screens' });
  const grid = h('main', { class: 'demo' }, panes.map((p) => p.el));
  let turn = '';
  const pick = (r) => {
    grid.dataset.show = r;
    tabs.replaceChildren(...panes.map((p) => h('button', { type: 'button', 'aria-current': p.r === r && 'page', onclick: () => pick(p.r) }, p.name, p.r === turn && h('span', { class: 'turn-dot' }, 'next'))));
  };
  pick('customer');
  const guide = mountGuide(d.customer, {
    onGo: (r) => { pick(r); panes.find((p) => p.r === r).el.scrollTop = 0; },
    onStep: (r, done) => {
      turn = done ? '' : r;
      for (const p of panes) p.el.classList.toggle('turn', p.r === turn);
      pick(grid.dataset.show);
    },
  });
  cleanup.push(guide.stop);
  app.replaceChildren(top('Demo', button('Start over', async () => { await startDemo(); route(); }), h('a', { href: '#/' }, 'Leave')), guide.el, tabs, grid);
  const again = () => { store.set('tl:demo', null); toast('This demo has expired. Starting a new one.'); route(); };
  const env = { toast, demo: true, tiles: config.map_tiles, onExpired: again, restaurants: [d.shop], dropoff: d.dropoff, simulate: true, autoOnline: true, start: d.start, onPresence: guide.setRiderOnline };
  for (const p of panes) cleanup.push(MOUNT[p.r](p.body, d[p.r], env));
}

function route() {
  for (const stop of cleanup) stop();
  cleanup = [];
  scrollTo(0, 0);
  document.querySelector('dialog')?.close();
  document.title = 'Tomato Live';
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get('order')) {
    // npm run demo prints this link. The part after # is never sent to a server.
    history.replaceState(null, '', '/');
    void role({ role: 'customer', token: hash.get('token') }, { single: true, track: hash.get('order') });
  } else if (location.hash.startsWith('#/demo')) void demo();
  else if (location.hash === '#/how-it-works') {
    const root = h('main', { class: 'pane shopfront' });
    document.title = 'How it works | Tomato Live';
    app.replaceChildren(top('', nav('#/how-it-works'), who()), root);
    mountHow(root, config);
  } else if (location.hash === '#/live') show('#/live', mountLive, 'live');
  else if (['#/judges', '#/proof'].includes(location.hash)) show('#/judges', mountProof, 'proof-page');
  else if (['#/log-in', '#/sign-in'].includes(location.hash)) auth('login');
  else if (location.hash === '#/sign-up') auth('register');
  else if (location.hash === '#/partner') auth('partner');
  else if (location.hash === '#/account') account();
  else if (location.hash.startsWith('#/r/')) shop({ shop: location.hash.slice(4) });
  else if (location.hash.startsWith('#/order/')) shop({ track: location.hash.slice(8) });
  else { const s = store.get('tl:session'); if (s && s.role !== 'customer' && MOUNT[s.role]) void role(s); else shop(); }
}

config = await open('GET', '/api/config').catch(() => config);
addEventListener('hashchange', route);
route();
