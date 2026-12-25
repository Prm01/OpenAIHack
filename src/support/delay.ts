import type { OrderRow } from '../orders/service.js';

export const DELAY_REASONS = {
  payment_pending: 'Payment has not been completed yet',
  restaurant_slow_to_accept: 'The restaurant took long to accept the order',
  kitchen_delay: 'The kitchen is taking longer than planned',
  no_rider_available: 'No rider was free nearby when the food was ready',
  riders_not_responding: 'Riders nearby did not accept the delivery',
  rider_slow_to_pickup: 'The rider is taking long to reach the restaurant',
  rider_offline: 'The rider phone has stopped sending its location',
  long_delivery_leg: 'The trip from the restaurant is taking longer than planned',
} as const;
export type DelayReason = keyof typeof DELAY_REASONS;

export interface DelayFacts {
  order: OrderRow;
  offersUnanswered: number;
  riderSeenAt: number | null;
  /** Planned seconds from pickup to drop */
  plannedDropSec: number;
  etaSec: number | null;
}
export interface DelayReport {
  is_late: boolean; late_minutes: number; promised_at: string | null;
  primary_reason: DelayReason | null; explanation: string | null;
  causes: { reason: DelayReason; extra_minutes: number }[];
}

const GRACE_ACCEPT = 180;
const GRACE_ASSIGN = 120;
const GRACE_PICKUP = 600;

/** Plain arithmetic on real timestamps: each stage's time over its allowance. The largest is the main reason. */
export function classifyDelay(f: DelayFacts, now = Date.now()): DelayReport {
  const o = f.order;
  const over = new Map<DelayReason, number>();
  const add = (r: DelayReason, sec: number) => { if (sec >= 60) over.set(r, Math.round(sec)); };
  const end = (o.delivered_at ?? o.cancelled_at)?.getTime() ?? now;
  const span = (from: Date | null, to: Date | null) => (from ? ((to?.getTime() ?? end) - from.getTime()) / 1000 : 0);

  if (!o.paid_at) add('payment_pending', span(o.placed_at, null) - GRACE_ACCEPT);
  else add('restaurant_slow_to_accept', span(o.paid_at, o.accepted_at) - GRACE_ACCEPT);
  add('kitchen_delay', span(o.accepted_at, o.ready_at) - o.prep_minutes * 60);
  add(f.offersUnanswered >= 1 ? 'riders_not_responding' : 'no_rider_available', span(o.ready_at, o.assigned_at) - GRACE_ASSIGN);
  add('rider_slow_to_pickup', span(o.assigned_at, o.picked_up_at) - GRACE_PICKUP);
  add('long_delivery_leg', span(o.picked_up_at, o.delivered_at) - f.plannedDropSec * 1.3);
  const moving = o.status === 'PICKED_UP' || (o.status === 'READY' && o.assigned_at);
  if (moving && f.riderSeenAt && now - f.riderSeenAt > 60_000) add('rider_offline', (now - f.riderSeenAt) / 1000);

  const causes = [...over].sort((a, b) => b[1] - a[1]).map(([reason, s]) => ({ reason, extra_minutes: Math.round(s / 60) }));
  // Late means past the promise already, or expected to be.
  const arrival = o.delivered_at?.getTime() ?? (f.etaSec != null ? now + f.etaSec * 1000 : null);
  const lateSec = o.status !== 'CANCELLED' && o.promised_at && arrival ? (arrival - o.promised_at.getTime()) / 1000 : 0;
  const late = lateSec >= 60;
  const primary = causes[0]?.reason ?? null;
  return {
    is_late: late, late_minutes: late ? Math.round(lateSec / 60) : 0,
    promised_at: o.promised_at?.toISOString() ?? null,
    primary_reason: primary, explanation: primary && DELAY_REASONS[primary], causes,
  };
}
