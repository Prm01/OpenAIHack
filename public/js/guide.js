import { client } from './api.js';
import { h, paint, poll } from './ui.js';

const PLACE = { customer: 'Customer', restaurant: 'Kitchen', rider: 'Rider' };
const LAST = 6;

/** What a person has to do next, worked out from the real order and not from what they clicked. */
export function nextStep(o, riderOnline = true) {
  if (!o || o.status === 'CANCELLED') return { n: 1, who: 'customer', title: 'Order some food', text: 'Open the restaurant, add a dish and press Place order.' };
  if (o.status === 'PLACED' && o.payment_status !== 'succeeded') return { n: 2, who: 'customer', title: 'Pay for it', text: 'Press Pay. It is a test, so no real money moves.' };
  if (o.status === 'PLACED') return { n: 3, who: 'restaurant', title: 'Accept the order', text: 'You are the cook now. Press Accept.' };
  if (o.status === 'ACCEPTED') return { n: 4, who: 'restaurant', title: 'Cook the food', text: 'Press Food is ready. The app then looks for the nearest free rider.' };
  if (!riderOnline && (o.status === 'READY' || o.status === 'PICKED_UP')) {
    return { n: o.status === 'READY' ? 5 : 6, who: 'rider', title: 'Put the rider online', text: 'The rider is offline, so the food is not moving. Press Go online.' };
  }
  if (o.status === 'READY' && o.delivery_status === 'assigned') return { n: 5, who: 'rider', title: 'Collect the food', text: 'The rider moves by itself. When it says You are here, press Picked up.' };
  if (o.status === 'READY') return { n: 5, who: 'rider', title: 'Take the delivery', text: 'You are the rider now. Press Accept within 30 seconds.' };
  if (o.status === 'PICKED_UP') return { n: 6, who: 'rider', title: 'Bring it to the customer', text: 'Watch the map under Customer. When it says You are here, press Delivered.' };
  return { n: LAST + 1, who: 'customer', title: 'Delivered. That is the whole journey.', text: 'Press All restaurants under Customer to order again.' };
}

/** The strip above the demo: one instruction at a time, and which screen it is on. */
export function mountGuide(session, { onStep, onGo }) {
  const life = new AbortController();
  const api = client(session);
  const el = h('section', { class: 'guide', 'aria-label': 'What to do next' });
  let shown = '';
  let riderOnline = true;
  const refresh = poll(life.signal, 1500, async () => {
    const { orders } = await api('GET', '/api/orders');
    const s = nextStep(orders[0], riderOnline);
    const now = JSON.stringify(s);
    if (now === shown || life.signal.aborted) return;
    shown = now;
    const done = s.n > LAST;
    paint(el,
      h('div', { class: 'guide-text', role: 'status' },
        h('p', { class: 'soft' }, done ? 'Finished' : `Step ${s.n} of ${LAST}, on the ${PLACE[s.who]} screen`),
        h('p', { class: 'guide-title' }, s.title), h('p', null, s.text)),
      h('button', { type: 'button', class: 'guide-go', 'data-k': 'go', onclick: () => onGo(s.who) }, `Go to ${PLACE[s.who]}`),
      h('div', { class: 'guide-bar', 'aria-hidden': 'true' }, Array.from({ length: LAST }, (_, i) => h('i', { class: i < s.n - 1 ? 'done' : i === s.n - 1 ? 'now' : '' }))));
    onStep(s.who, done);
  });
  return { el, stop: () => life.abort(), setRiderOnline: (on) => { if (on !== riderOnline) { riderOnline = on; void refresh(); } } };
}
