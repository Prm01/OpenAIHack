import { activeOrders, client } from './api.js';
import { dishPhoto } from './pictures.js';
import { button, clock, confirmButton, h, money, paint, plural, poll, shortId } from './ui.js';

const RIDER = { unassigned: 'Finding a rider', offered: 'Asking a rider', assigned: 'Rider on the way here' };

export function mountKitchen(root, session, env) {
  const api = client(session, env.onExpired);
  const life = new AbortController();
  const { signal } = life;
  let me = null;
  let orders = null;
  let online = true;
  let tab = 'orders';
  let sound = null; // AudioContext, made on a tap because browsers block sound before one

  const board = h('div', { class: 'stack wide' });
  const bar = h('div', { class: 'bar' });
  root.replaceChildren(bar, board);

  const isNew = (o) => o.status === 'PLACED' && o.payment_status === 'succeeded';
  const due = (o) => new Date(o.accepted_at).getTime() + o.prep_minutes * 60_000;
  const set = async (o, status) => { await api('POST', `/api/orders/${o.id}/status`, { status }); await refresh(); };

  const ring = () => {
    if (!sound || !orders?.some(isNew)) return;
    for (const [i, hz] of [880, 1175].entries()) {
      const [osc, gain] = [sound.createOscillator(), sound.createGain()];
      const at = sound.currentTime + i * 0.18;
      osc.frequency.value = hz;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.4, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.17);
      osc.connect(gain).connect(sound.destination);
      osc.start(at);
      osc.stop(at + 0.18);
    }
  };

  const ticket = (o, when, ...actions) => h('li', { class: `ticket${isNew(o) ? ' new' : ''}` },
    h('header', null, h('b', { class: 'num' }, shortId(o.id)), when),
    h('ul', null, o.items.map((i) => h('li', null, dishPhoto(i.name, 44), h('span', null, h('b', { class: 'num' }, `${i.quantity}×`), ` ${i.name}`)))),
    h('div', { class: 'actions' }, actions));
  const dueText = (o) => {
    const left = Math.ceil((due(o) - Date.now()) / 60_000);
    return h('span', { class: left < 0 ? 'late' : 'soft' }, left < 0 ? `${plural(-left, 'minute')} over` : `Due ${clock(due(o))}, ${left} min`);
  };
  const column = (title, list, empty) => h('section', null, h('h2', null, title, h('span', { class: 'count num' }, list.length)),
    list.length ? h('ol', { class: 'tickets' }, list) : h('p', { class: 'soft' }, empty));

  function draw() {
    paint(bar,
      h('nav', { class: 'tabs', 'aria-label': 'Kitchen' }, [['orders', 'Orders'], ['menu', 'Menu']].map(([id, label]) =>
        h('button', { type: 'button', 'aria-current': tab === id && 'page', 'data-k': id, onclick: () => { tab = id; draw(); if (id === 'menu') drawMenu(); } }, label))),
      h('button', { type: 'button', 'aria-pressed': String(Boolean(sound)), 'data-k': 'sound', onclick: () => {
        if (sound) { sound.close(); sound = null; } else { sound = new AudioContext(); ring(); }
        draw();
      } }, sound ? 'Sound is on' : 'Turn sound on'));
    if (tab !== 'orders') return;
    if (!orders) { paint(board, h('p', { class: 'soft' }, online ? 'Loading orders…' : 'No connection. Trying again.')); return; }
    const fresh = orders.filter(isNew).sort((a, b) => new Date(a.placed_at) - new Date(b.placed_at));
    const cooking = orders.filter((o) => o.status === 'ACCEPTED').sort((a, b) => due(a) - due(b));
    const ready = orders.filter((o) => o.status === 'READY').sort((a, b) => new Date(a.ready_at) - new Date(b.ready_at));
    const unpaid = orders.filter((o) => o.status === 'PLACED' && !isNew(o)).length;
    paint(board,
      !online && h('p', { class: 'notice' }, 'Connection lost. New orders will not show until it is back.'),
      h('p', { class: 'sr', 'aria-live': 'assertive' }, fresh.length ? `${plural(fresh.length, 'new order')} waiting` : ''),
      env.test && h('div', { class: 'actions test-order' }, button('Send a test order', async () => { await api('POST', '/api/sample/order'); await refresh(); }, { kind: fresh.length + cooking.length ? '' : 'main', k: 'test-order' }),
        h('span', { class: 'soft' }, 'If you leave an order alone, the sample city cooks it after a minute.')),
      h('div', { class: 'columns' },
        column('New', fresh.map((o) => ticket(o, h('span', { class: 'soft' }, `Placed ${clock(o.placed_at)}`),
          button('Accept', () => set(o, 'ACCEPTED'), { kind: 'main', k: `a-${o.id}`, name: `Accept order ${shortId(o.id)}` }),
          confirmButton('Decline', 'Yes, decline', () => set(o, 'CANCELLED'), `d-${o.id}`))),
        unpaid ? `${plural(unpaid, 'order')} waiting for payment.` : 'New orders ring here.'),
        column('Cooking', cooking.map((o) => ticket(o, dueText(o),
          button('Food is ready', () => set(o, 'READY'), { kind: 'main', k: `r-${o.id}`, name: `Order ${shortId(o.id)} is ready` }))), 'Nothing on the stove.'),
        column('Ready to hand over', ready.map((o) => ticket(o, h('span', { class: 'soft' }, `Ready ${clock(o.ready_at)}`),
          h('p', null, RIDER[o.delivery_status] ?? ''))), 'Nothing waiting for a rider.')));
  }

  async function drawMenu() {
    paint(board, h('p', { class: 'soft' }, 'Loading the menu…'));
    let items;
    try { ({ items } = await api('GET', `/api/restaurants/${me.id}/menu`)); } catch (err) { paint(board, h('p', { class: 'notice' }, err.message)); return; }
    if (tab !== 'menu') return;
    const form = h('form', { class: 'inline', onsubmit: async (ev) => {
      ev.preventDefault();
      const f = new FormData(form);
      const save = form.querySelector('button');
      save.disabled = true;
      try {
        await api('POST', `/api/restaurants/${me.id}/menu`, { name: f.get('name').trim(), price: Math.round(Number(f.get('price')) * 100) });
        form.reset();
        await drawMenu();
      } catch (err) { env.toast(err.message); }
      save.disabled = false;
    } },
    h('div', null, h('label', { for: 'dish' }, 'Dish'), h('input', { id: 'dish', name: 'name', required: true, maxlength: 120 })),
    h('div', null, h('label', { for: 'price' }, 'Price in ₹'), h('input', { id: 'price', name: 'price', type: 'number', min: 1, max: 100000, step: 0.01, required: true, inputmode: 'decimal' })),
    h('button', { class: 'main' }, 'Add dish'));
    paint(board, h('ul', { class: 'menu' }, items.map((i) => h('li', null, dishPhoto(i.name, 56), h('b', { class: 'grow' }, i.name), h('span', { class: 'num' }, money(i.price))))),
      !items.length && h('p', null, 'Your menu is empty. Customers see you once you add a dish.'), form);
  }

  let shown = '';
  const refresh = poll(signal, 2500, async () => {
    try {
      me ??= await api('GET', '/api/me');
      orders = await activeOrders(api);
      online = true;
    } catch { online = false; }
    // Minutes are part of the picture, so the board also redraws when one passes.
    const now = JSON.stringify([orders, online, Math.floor(Date.now() / 60_000)]);
    if (now !== shown && !signal.aborted) { shown = now; if (tab === 'orders') draw(); }
  });
  const bell = setInterval(ring, 3000);
  signal.addEventListener('abort', () => { clearInterval(bell); sound?.close(); });
  draw();
  return () => life.abort();
}
