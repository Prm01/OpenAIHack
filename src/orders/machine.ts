import type { Role } from '../auth/auth.js';
import { ApiError } from '../lib/errors.js';
import chart from './order.statechart.json' with { type: 'json' };

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof STATUSES)[number];
export type ActorRole = Role | 'system';
interface Rule { to: string; actors: string[] }

const rulesFor = (from: OrderStatus): Rule[] => {
  const state = chart.states[from] as { on?: Record<string, Rule> };
  return Object.values(state.on ?? {});
};
export const allowedFrom = (from: OrderStatus) => [...new Set(rulesFor(from).map((r) => r.to))];

/** Legality first (409), then who may do it (403). The JSON chart is the only source of both. */
export function assertTransition(from: OrderStatus, to: OrderStatus, role: ActorRole): void {
  const rules = rulesFor(from).filter((r) => r.to === to);
  if (!rules.length) {
    throw new ApiError(409, 'invalid_transition', `${to} is not allowed while ${from}.`,
      { current_status: from, allowed: allowedFrom(from) });
  }
  if (!rules.some((r) => r.actors.includes(role))) {
    throw new ApiError(403, 'forbidden_transition', `Role ${role} may not move an order from ${from} to ${to}.`);
  }
}
