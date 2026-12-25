import { Hub } from '../src/tracking/hub.js';
import { describe, expect, it } from 'vitest';
import { fitsBatch, rank } from '../src/dispatch/ranking.js';
import { surgeMultiplier } from '../src/dispatch/surge.js';
import { offset } from '../src/lib/geo.js';
import { allowedFrom, assertTransition, STATUSES, type ActorRole } from '../src/orders/machine.js';
import { checkSignature, sign } from '../src/payments/signature.js';
import { checkAnswer, templateAnswer, topicOf } from '../src/support/answer.js';
import { classifyDelay, type DelayFacts } from '../src/support/delay.js';
import type { StatusFacts } from '../src/support/tools.js';
import { estimate, routeSeconds, type Stop } from '../src/tracking/eta.js';

const code = (fn: () => void) => { try { fn(); return 'ok'; } catch (e) { return (e as { code: string }).code; } };

describe('state machine: every pair of states and every role', () => {
  const legal: Record<string, ActorRole[]> = {
    'PLACED>ACCEPTED': ['restaurant', 'admin'], 'PLACED>CANCELLED': ['customer', 'restaurant', 'admin', 'system'],
    'ACCEPTED>READY': ['restaurant', 'admin'], 'ACCEPTED>CANCELLED': ['restaurant', 'admin', 'system'],
    'READY>PICKED_UP': ['rider'], 'READY>CANCELLED': ['admin', 'system'], 'PICKED_UP>DELIVERED': ['rider'],
  };
  const roles: ActorRole[] = ['customer', 'restaurant', 'rider', 'admin', 'system'];
  for (const from of STATUSES) for (const to of STATUSES) {
    it(`${from} to ${to}`, () => {
      const allowed = legal[`${from}>${to}`];
      for (const role of roles) {
        const want = !allowed ? 'invalid_transition' : allowed.includes(role) ? 'ok' : 'forbidden_transition';
        expect(code(() => assertTransition(from, to, role))).toBe(want);
      }
    });
  }
  it('final states allow nothing', () => { expect([...allowedFrom('DELIVERED'), ...allowedFrom('CANCELLED')]).toEqual([]); });
});

const base = { lat: 12.97, lng: 77.59 };
const stop = (orderId: string, pickup = base, drop = offset(base, 2000, 0), pickedUp = false): Stop => ({ orderId, pickup, drop, pickedUp });

describe('eta', () => {
  it('shrinks as the rider gets closer', () => {
    const s = [stop('a', base, offset(base, 3000, 0), true)];
    const times = [0, 1000, 2000, 2900].map((n) => routeSeconds(offset(base, n, 0), s, 'a'));
    expect(times).toEqual([...times].sort((x, y) => y - x));
  });
  it('counts another drop on the way', () => {
    const mine = stop('mine', base, offset(base, 3000, 0), true);
    const other = stop('other', base, offset(base, 1000, 0), true);
    expect(routeSeconds(base, [mine, other], 'mine')).toBeGreaterThan(routeSeconds(base, [mine], 'mine'));
  });
  const o = { id: 'a', pickup_lat: base.lat, pickup_lng: base.lng, drop_lat: base.lat + 0.02, drop_lng: base.lng, prep_minutes: 15, accepted_at: new Date() };
  it('says when it is only a typical time or an old position', () => {
    expect(estimate({ ...o, status: 'ACCEPTED' }, null, [])!.basis).toBe('typical_times');
    expect(estimate({ ...o, status: 'READY' }, { ...base, fresh: false }, [stop('a')])!.basis).toBe('last_known_position');
  });
  it('has no value after the end', () => { expect(estimate({ ...o, status: 'DELIVERED' }, null, [])).toBeNull(); });
});

describe('ranking', () => {
  const c = (riderId: string, distanceM: number, stops: Stop[] = []) => ({ riderId, distanceM, ...offset(base, distanceM, 0), stops });
  it('puts the nearest free rider first', () => {
    expect(rank([c('far', 900), c('near', 200), c('mid', 500)], stop('n'), 1).map((r) => r.riderId)).toEqual(['near', 'mid', 'far']);
  });
  it('batches two orders from one place going the same way', () => {
    const r = rank([c('free', 100), c('same', 300, [stop('x', base, offset(base, 2100, 100))])], stop('n'), 1);
    expect(r[0]).toMatchObject({ riderId: 'same', batched: true });
  });
  it('does not batch opposite directions or after pickup', () => {
    const goesSouth = c('r', 300, [stop('x', base, offset(base, -6000, 0))]);
    expect(fitsBatch(goesSouth, stop('n', base, offset(base, 5900, 0)))).toBe(false);
    expect(fitsBatch(c('r', 300, [stop('x', base, base, true)]), stop('n'))).toBe(false);
  });
  it('surge rises with waiting orders and stops at 2', () => {
    expect([surgeMultiplier(0, 0), surgeMultiplier(3, 3), surgeMultiplier(6, 2), surgeMultiplier(500, 1)]).toEqual([1, 1, 1.5, 2]);
  });
});

describe('webhook signature', () => {
  const raw = Buffer.from('{"id":"e1"}');
  const t = 1_800_000_000;
  const at = (h: string | undefined, body = raw, now = t * 1000) => checkSignature(body, h, ['old', 'new'], 300, now);
  it('accepts any current secret', () => { for (const s of ['old', 'new']) expect(at(`t=${t},v1=${sign(s, t, raw)}`)).toBeNull(); });
  it('rejects forged, changed, missing and old', () => {
    expect(at(`t=${t},v1=${sign('wrong', t, raw)}`)).toBe('invalid_signature');
    expect(at(`t=${t},v1=${sign('new', t, raw)}`, Buffer.from('{"id":"e2"}'))).toBe('invalid_signature');
    expect(at(`t=${t + 1},v1=${sign('new', t, raw)}`)).toBe('invalid_signature');
    expect(at(undefined)).toBe('missing_signature');
    expect(at('garbage')).toBe('invalid_signature');
    expect(at(`t=${t},v1=${sign('new', t, raw)}`, raw, (t + 301) * 1000)).toBe('timestamp_outside_tolerance');
  });
});

const min = (n: number) => new Date(Date.now() - n * 60_000);
const order = (over: object) => ({
  status: 'ACCEPTED', prep_minutes: 15, placed_at: min(60), paid_at: min(59), accepted_at: min(58), ready_at: null,
  assigned_at: null, picked_up_at: null, delivered_at: null, cancelled_at: null, promised_at: min(5), ...over,
}) as unknown as DelayFacts['order'];
const facts = (o: object, f: Partial<DelayFacts> = {}): DelayFacts =>
  ({ order: order(o), offersUnanswered: 0, riderSeenAt: null, plannedDropSec: 600, etaSec: 300, ...f });

describe('delay reasons', () => {
  it('finds the main one from timestamps', () => {
    expect(classifyDelay(facts({})).primary_reason).toBe('kitchen_delay');
    expect(classifyDelay(facts({ ready_at: min(44), status: 'READY' })).primary_reason).toBe('no_rider_available');
    expect(classifyDelay(facts({ ready_at: min(44), status: 'READY' }, { offersUnanswered: 3 })).primary_reason).toBe('riders_not_responding');
    expect(classifyDelay(facts({ ready_at: min(44), assigned_at: min(43), status: 'READY' })).primary_reason).toBe('rider_slow_to_pickup');
    expect(classifyDelay(facts({ accepted_at: min(20), paid_at: min(50), ready_at: min(6), assigned_at: min(5) })).primary_reason).toBe('restaurant_slow_to_accept');
  });
  it('reports minutes late against the promise', () => {
    expect(classifyDelay(facts({}))).toMatchObject({ is_late: true, late_minutes: 10 });
    expect(classifyDelay(facts({ promised_at: new Date(Date.now() + 9e5) }))).toMatchObject({ is_late: false, late_minutes: 0 });
  });
});

describe('support answers', () => {
  const s: StatusFacts = {
    as_of: '', order_id: 'x', status: 'READY', payment_status: 'succeeded', restaurant: 'Test Kitchen', items: ['2 x Dosa'],
    rider_assigned: true, rider_location_live: true, eta_minutes: { low: 9, high: 15 }, cancel_reason: null, can_cancel: false,
  };
  const d = classifyDelay(facts({ promised_at: new Date(Date.now() + 9e5) }));
  const check = (text: string, status = 'READY') => checkAnswer({ text, status }, s, d).length === 0;
  it('lets true sentences through', () => {
    expect(check('Your food is ready and should arrive in 9 to 15 minutes.')).toBe(true);
    expect(check('It has not been delivered yet.')).toBe(true);
  });
  it('does not let digits in the order id, names or quantities vouch for a time', () => {
    const f = { ...s, order_id: 'a3b0c4d5-0000-4000-8000-00000000000e', restaurant: 'Kitchen 7', items: ['4 x Dosa'] };
    const ok = (text: string) => checkAnswer({ text, status: f.status }, f, d).length === 0;
    expect(ok(`Order ${f.order_id} from Kitchen 7 with 4 x Dosa is ready.`)).toBe(true);
    for (const n of ['3', '4', '7', '8000', 'three', '\u0969']) expect(ok(`It arrives in ${n} minutes.`)).toBe(false);
  });
  it('blocks a wrong status and invented numbers', () => {
    expect(check('It has been delivered.')).toBe(false);
    expect(check('Your order was cancelled.')).toBe(false);
    expect(check('It arrives in 5 minutes.')).toBe(false);
    expect(check('All good.', 'DELIVERED')).toBe(false);
  });
  it('every template passes its own check', () => {
    for (const status of STATUSES) for (const topic of ['status', 'delay', 'human'] as const) {
      const f = { ...s, status, eta_minutes: ['DELIVERED', 'CANCELLED'].includes(status) ? null : s.eta_minutes };
      expect(checkAnswer({ text: templateAnswer(topic, f, d), status }, f, d)).toEqual([]);
    }
  });
  it('sorts questions', () => {
    expect([topicOf('Where is my order?'), topicOf('why is it late?'), topicOf('I want a refund')]).toEqual(['status', 'delay', 'human']);
  });
});

it('starts a live stream even while Redis does not answer', async () => {
  const silent = { on() {}, subscribe: () => new Promise(() => {}), unsubscribe: async () => {} };
  const began = Date.now();
  const off = await new Hub(silent as never).on('order:1', () => {});
  expect(Date.now() - began).toBeLessThan(2000);
  off();
});
