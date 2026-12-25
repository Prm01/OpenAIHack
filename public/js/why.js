import { distance, h, plural } from './ui.js';

const RESULT = {
  asked: 'Asked', next_best: 'Next in line', full: 'Hands full', filled_up_meanwhile: 'Filled up a moment before',
  said_no: 'Said no', did_not_answer: 'Did not answer in time', gave_it_back: 'Gave the order back',
};
const ANSWER = { open: 'Waiting for the answer', accepted: 'Accepted', rejected: 'Said no', expired: 'No answer in 30 seconds', cancelled: 'Offer withdrawn' };

/** The reason for one rider in a few words, for the map. */
export function shortReason(c, asked) {
  if (c === asked) return c.batched ? 'Already going to this kitchen' : c.orders ? `Best choice, ${distance(c.distance_m)} away` : `Nearest free rider, ${distance(c.distance_m)}`;
  return { full: `Hands full, ${c.orders} of ${c.capacity} orders`, filled_up_meanwhile: 'Just took another order', said_no: 'Said no',
    did_not_answer: 'Did not answer in 30 s', gave_it_back: 'Gave the order back' }[c.result]
    ?? (c.distance_m >= asked.distance_m ? `Farther away, ${distance(c.distance_m)}` : asked.batched ? 'Another rider is going there already' : `Busy with ${plural(c.orders, 'order')}`);
}

/** The written record of one search: who was near, and why this rider was asked. nameOf turns a rider id into a name. */
export function decisionView(d, nameOf) {
  const asked = d.candidates.find((c) => c.result === 'asked');
  const nearest = d.candidates[0];
  const reason = !asked ? '' : asked === nearest ? (asked.batched ? 'Nearest, and already going to this kitchen.' : 'Nearest with a free place.')
    : asked.batched ? 'Already going to this kitchen, so both orders share one trip.' : `${plural(d.candidates.indexOf(asked), 'nearer rider')} could not take it or had a worse score.`;
  return h('div', { class: 'why' },
    h('p', null, h('b', null, `${nameOf(d.rider_id) ?? d.rider_name} was asked. `), reason),
    h('ol', { class: 'why-list' }, d.candidates.slice(0, 5).map((c) => h('li', { class: c.result === 'asked' ? 'won' : '' },
      h('span', null, nameOf(c.rider_id) ?? 'Rider'), h('span', { class: 'num' }, distance(c.distance_m)),
      h('span', { class: 'num' }, `${c.orders} of ${c.capacity}`), h('span', null, c.batched && c.result === 'asked' ? 'Asked, same trip' : RESULT[c.result])))),
    h('p', { class: 'soft num' }, `${plural(d.riders_seen, 'rider')} within ${distance(d.radius_m)}. ${ANSWER[d.answer] ?? ''}${d.answered_after_seconds != null && d.answer !== 'expired' ? ` after ${Number(d.answered_after_seconds).toFixed(1)} s` : ''}.${d.surge > 1 ? ` Busy area, bonus × ${d.surge}.` : ''} The middle number is orders in hand.`));
}
