import type { NearbyRider } from '../locations/store.js';
import type { Ranked } from './ranking.js';

export interface RiderState { id: string; load: number; capacity: number; answered: 'rejected' | 'released' | 'expired' | null }
export type Result = 'asked' | 'next_best' | 'full' | 'filled_up_meanwhile' | 'said_no' | 'did_not_answer' | 'gave_it_back';
export interface Candidate {
  rider_id: string; distance_m: number; orders: number; capacity: number;
  /** Metres after the bonus for a shared trip or the penalty for being busy elsewhere. Lowest wins. */
  score: number | null; batched: boolean; result: Result;
}

const SHOWN = 8;
const ANSWER = { rejected: 'said_no', released: 'gave_it_back', expired: 'did_not_answer' } as const;

/** The nearest riders and what happened to each. Always includes the rider who was asked. */
export function explain(seen: NearbyRider[], state: Map<string, RiderState>, ranked: Ranked[], winner: Ranked): Candidate[] {
  const place = new Map(ranked.map((r, i) => [r.riderId, i]));
  const won = place.get(winner.riderId)!;
  const list = seen.map((n): Candidate => {
    const s = state.get(n.riderId)!;
    const i = place.get(n.riderId);
    const r = i === undefined ? null : ranked[i]!;
    const result: Result = i === undefined ? (s.answered ? ANSWER[s.answered] : 'full')
      : i === won ? 'asked' : i < won ? 'filled_up_meanwhile' : 'next_best';
    return {
      rider_id: n.riderId, distance_m: Math.round(n.distanceM), orders: s.load, capacity: s.capacity,
      score: r && Math.round(r.score), batched: r?.batched ?? false, result,
    };
  });
  const top = list.slice(0, SHOWN);
  return top.some((c) => c.result === 'asked') ? top : [...top.slice(0, SHOWN - 1), list.find((c) => c.result === 'asked')!];
}
