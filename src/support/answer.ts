import type { DelayReport } from './delay.js';
import type { StatusFacts } from './tools.js';

const STATUS_TEXT: Record<string, string> = {
  PLACED: 'has been placed', ACCEPTED: 'was accepted and is being prepared', READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on its way to you', DELIVERED: 'has been delivered', CANCELLED: 'was cancelled',
};
const CANCEL_TEXT: Record<string, string> = {
  payment_not_received: 'because payment was not received in time',
  restaurant_did_not_answer: 'because the restaurant did not answer in time',
  cancelled_by_customer: 'at your request', cancelled_by_restaurant: 'by the restaurant', cancelled_by_admin: 'by our team',
};

export type Topic = 'status' | 'delay' | 'human';
export function topicOf(question: string): Topic {
  const q = question.toLowerCase();
  if (/\b(refund|allerg|sick|accident|unsafe|police|lawyer|missing|wrong|human|agent|person|complain)/.test(q)) return 'human';
  if (/\b(late|delay|delayed|slow|why|taking so long|so long)\b/.test(q)) return 'delay';
  return 'status';
}

/** The fallback answer. Every word comes from the facts. */
export function templateAnswer(topic: Topic, s: StatusFacts, d: DelayReport): string {
  const out = [`Your order from ${s.restaurant} ${STATUS_TEXT[s.status]}.`];
  if (s.status === 'CANCELLED') {
    const why = s.cancel_reason && CANCEL_TEXT[s.cancel_reason];
    if (why) out[0] = `Your order from ${s.restaurant} was cancelled ${why}.`;
    if (s.payment_status === 'refunded') out.push('Your payment was refunded.');
  } else if (s.status !== 'DELIVERED') {
    if (s.status === 'PLACED') out.push(s.payment_status === 'succeeded' ? 'We are waiting for the restaurant to accept it.' : 'We have not received the payment yet.');
    if (s.status === 'READY') out.push(s.rider_assigned ? 'A rider is on the way to collect it.' : 'We are finding a rider.');
    if (s.eta_minutes) out.push(`It should arrive in about ${s.eta_minutes.low} to ${s.eta_minutes.high} minutes.`);
    if (s.rider_location_live === false) out.push('The rider location is not live right now, so this time may change.');
  }
  if (topic === 'delay') {
    if (d.is_late) out.push(`It is running about ${d.late_minutes} minutes late.`);
    else out.push(s.status === 'CANCELLED' ? '' : d.promised_at ? 'It is not late against the time we promised.' : 'We give a promised time once the restaurant accepts.');
    if (d.explanation && (d.is_late || s.status !== 'DELIVERED')) out.push(`Main reason: ${d.explanation.charAt(0).toLowerCase()}${d.explanation.slice(1)}.`);
    else if (d.is_late) out.push('We do not have a confirmed reason for the delay.');
  }
  if (topic === 'human') out.push('This needs a person, so please contact our support team.');
  return out.filter(Boolean).join(' ');
}

const CLAIMS: [RegExp, string[]][] = [
  [/\b(has|have|was|is) (already |just |now )?(been )?delivered\b/i, ['DELIVERED']],
  [/\b(has|have|was|is) (already |just |now )?(been )?cancell?ed\b/i, ['CANCELLED']],
  [/\b(has|have|was) (already |just |now )?(been )?picked up\b|\bout for delivery\b/i, ['PICKED_UP', 'DELIVERED']],
  [/\b(has|was|is) (already |just |now )?(been )?refunded\b/i, ['CANCELLED']],
];
const numbers = (text: string) => text.match(/\p{Nd}+/gu) ?? [];
const TIME_IN_WORDS = /\b(one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|fifty|sixty|half an?|an)[ -](minutes?|mins?|hours?)\b/i;

/** Takes out the order id, names and "2 x Dosa", so digits in them cannot vouch for an invented time. */
function withoutNames(text: string, s: StatusFacts): string {
  const items = s.items.flatMap((i) => [i, i.replace(/^(\d+) x /, '$1 '), i.replace(/^\d+ x /, '')]);
  return [s.order_id, s.order_id.slice(0, 8), s.restaurant, ...items]
    .sort((a, b) => b.length - a.length)
    .reduce((t, name) => (name ? t.replaceAll(name, ' ') : t), text);
}

/** Code checks what the model wrote. Any problem means the template is used instead. */
export function checkAnswer(a: { text: string; status: string }, s: StatusFacts, d: DelayReport): string[] {
  const problems: string[] = [];
  if (!a.text.trim()) problems.push('empty');
  if (a.status !== s.status) problems.push(`status claimed ${a.status}, real ${s.status}`);
  for (const [pattern, ok] of CLAIMS) if (pattern.test(a.text) && !ok.includes(s.status)) problems.push(`text contradicts status: ${pattern.source}`);
  const known = new Set([
    ...(s.eta_minutes ? [s.eta_minutes.low, s.eta_minutes.high] : []), d.late_minutes, ...d.causes.map((c) => c.extra_minutes),
  ].map(String));
  if (TIME_IN_WORDS.test(a.text)) problems.push('time written in words');
  for (const n of numbers(withoutNames(a.text, s))) if (!known.has(n)) problems.push(`number without evidence: ${n}`);
  return problems;
}
