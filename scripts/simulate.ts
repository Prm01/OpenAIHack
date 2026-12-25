/**
 * City simulator. Talks only to the public API, the way real apps would, and checks the promises from outside.
 *   npm run simulate                                200 orders, 100 riders, 40 s of ordering
 *   npm run simulate -- --contest                   300 orders, 100 riders, 2 minutes: the test in the brief
 *   npm run simulate -- --contest --url https://…   against a deployment (needs EVAL_MODE=true there)
 */
import { parseArgs } from 'node:util';
import { simulate } from '../src/evalhooks/simulation.js';

const { values: v } = parseArgs({ options: {
  url: { type: 'string', default: process.env.BASE_URL ?? 'http://127.0.0.1:3000' },
  contest: { type: 'boolean', default: false },
  orders: { type: 'string' }, riders: { type: 'string', default: '100' }, seconds: { type: 'string' }, capacity: { type: 'string', default: '2' },
  ignore: { type: 'string', default: '0.03' }, // share of offers riders never answer
  secret: { type: 'string', default: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test' },
} });
const orders = Number(v.orders ?? (v.contest ? 300 : 200));
const seconds = Number(v.seconds ?? (v.contest ? 120 : 40));

console.log(`${orders} orders in ${seconds} s, ${v.riders} riders with capacity ${v.capacity}, against ${v.url}`);
const r = await simulate({
  base: v.url, orders, seconds, riders: Number(v.riders), capacity: Number(v.capacity), ignore: Number(v.ignore), secret: v.secret,
  onProgress: (p) => { if (p.t > 0 && p.t % 10 === 0) console.log(`  ${p.t} s: cooked ${p.cooked}, assigned ${p.assigned}, delivered ${p.delivered}`); },
});
const w = r.wait_seconds;
console.log(`
Assigned            ${r.assigned} / ${orders}
Delivered           ${r.delivered} / ${orders}
Double assignments  ${r.double_assignments}
Over capacity       ${r.over_capacity}
Ready to accepted   ${w ? `median ${w.median} s, 95% ${w.p95} s, longest ${w.longest} s` : '-'}
Offers              ignored ${r.offers_ignored}, refused ${r.offers_refused}
Live streams        ${r.streams}, events ${r.stream_events}, of them location ${r.location_events}
API calls           ${r.api_calls} in ${r.took_seconds} s`);
if (r.problems.length) { console.log(`\nPROBLEMS (${r.problems.length})`); for (const p of r.problems) console.log(` - ${p}`); }
console.log(r.passed ? '\nPASSED' : '\nFAILED');
process.exit(r.passed ? 0 : 1);
