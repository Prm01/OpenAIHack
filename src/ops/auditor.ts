import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../context.js';
import type { Db, Tx } from '../lib/db.js';
import { doc } from '../lib/schemas.js';

export interface Rule { rule: string; checked: number; broken: number }
export interface AuditReport { ok: boolean; at: string; took_ms: number; orders: number; since: string | null; rules: Rule[] }

/**
 * Recounts every promise from the raw records of all orders. It never trusts the counters that dispatch uses.
 * It is one statement, so all rules look at the same moment even while orders are moving.
 */
const RECOUNT = `
WITH held AS (
  -- each order in the hands of a rider, as +1 when it is assigned and -1 when it is over
  SELECT d.rider_id, d.assigned_at AS at, 1 AS change FROM deliveries d WHERE d.rider_id IS NOT NULL AND d.assigned_at IS NOT NULL
  UNION ALL
  SELECT d.rider_id, coalesce(o.delivered_at, o.cancelled_at), -1 FROM deliveries d JOIN orders o ON o.id = d.order_id
   WHERE d.rider_id IS NOT NULL AND d.assigned_at IS NOT NULL AND coalesce(o.delivered_at, o.cancelled_at) IS NOT NULL
), running AS (
  SELECT rider_id, sum(change) OVER (PARTITION BY rider_id ORDER BY at, change) AS carried FROM held
), peak AS (
  SELECT rider_id, max(carried) AS most FROM running GROUP BY rider_id
), turns AS (
  SELECT order_id, sum(CASE type WHEN 'RIDER_ASSIGNED' THEN 1 ELSE -1 END) AS riders
    FROM order_events WHERE type IN ('RIDER_ASSIGNED','RIDER_RELEASED') GROUP BY order_id
), carried AS (
  SELECT rider_id, count(*) AS n FROM deliveries WHERE status IN ('assigned','picked_up') GROUP BY rider_id
), asked AS (
  SELECT rider_id, count(*) AS n FROM offers WHERE status = 'open' GROUP BY rider_id
), money AS (
  -- kept is what the customer paid minus what went back. A second payment is allowed only if it was returned.
  SELECT order_id, sum(amount) AS total, coalesce(-sum(amount) FILTER (WHERE account = 'customer'), 0) AS kept
    FROM ledger_entries GROUP BY order_id
)
SELECT (SELECT count(*) FROM orders) AS orders, (SELECT min(placed_at) FROM orders) AS since,
  (SELECT count(*) FROM turns) AS turns, (SELECT count(*) FROM turns WHERE riders > 1) AS two_riders,
  (SELECT count(*) FROM peak) AS peaks, (SELECT count(*) FROM peak p JOIN riders r ON r.id = p.rider_id WHERE p.most > r.capacity) AS over_capacity,
  (SELECT count(*) FROM riders) AS riders,
  (SELECT count(*) FROM riders r LEFT JOIN carried c ON c.rider_id = r.id LEFT JOIN asked a ON a.rider_id = r.id
    WHERE r.active_orders <> coalesce(c.n, 0) OR r.open_offers <> coalesce(a.n, 0)) AS wrong_counters,
  (SELECT count(*) FROM money) AS paid, (SELECT count(*) FROM money m JOIN orders o ON o.id = m.order_id WHERE m.total <> 0 OR m.kept NOT IN (0, o.total)) AS wrong_money,
  (SELECT count(*) FROM orders WHERE accepted_at IS NOT NULL) AS cooked,
  (SELECT count(*) FROM orders o JOIN payments p ON p.order_id = o.id WHERE o.accepted_at IS NOT NULL AND p.status IN ('pending','failed')) AS unpaid,
  (SELECT count(*) FROM orders WHERE status = 'READY') AS ready,
  (SELECT count(*) FROM orders o JOIN deliveries d ON d.order_id = o.id WHERE o.status = 'READY' AND (
     (d.status = 'unassigned' AND d.next_dispatch_at IS NULL)
     OR (d.status = 'offered' AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'open')))) AS lost`;

export async function recount(db: Db | Tx): Promise<AuditReport> {
  const began = performance.now();
  const { rows: [r] } = await db.query(RECOUNT);
  const rules: Rule[] = [
    { rule: 'one_rider_per_order', checked: r.turns, broken: r.two_riders },
    { rule: 'never_over_capacity', checked: r.peaks, broken: r.over_capacity },
    { rule: 'no_order_forgotten', checked: r.ready, broken: r.lost },
    { rule: 'paid_before_cooking', checked: r.cooked, broken: r.unpaid },
    { rule: 'money_adds_up', checked: r.paid, broken: r.wrong_money },
    { rule: 'counters_match_records', checked: r.riders, broken: r.wrong_counters },
  ];
  return { ok: rules.every((x) => x.broken === 0), at: new Date().toISOString(), took_ms: Math.round(performance.now() - began), orders: r.orders, since: r.since, rules };
}

const KEEP_MS = 20_000;

export function auditRoutes(app: FastifyInstance, ctx: Ctx) {
  let last: { until: number; report: Promise<AuditReport> } | null = null;
  app.get('/api/audit', {
    schema: doc('Test hooks', 'Recount every rule over all orders', {
      public: true, description: 'Counts only, no personal data. One recount serves everybody for 20 seconds.',
    }),
  }, async () => {
    if (!last || last.until < Date.now()) {
      const mine = { until: Date.now() + KEEP_MS, report: recount(ctx.db) };
      last = mine;
      mine.report.catch(() => { if (last === mine) last = null; });
    }
    return last.report;
  });
}
