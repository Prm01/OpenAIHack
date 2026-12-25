import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { requireRole } from '../auth/auth.js';
import type { Ctx } from '../context.js';
import { ApiError } from '../lib/errors.js';
import { doc } from '../lib/schemas.js';
import { ORDER_SELECT, type OrderRow } from '../orders/service.js';
import { DELAY_REASONS } from '../support/delay.js';
import { delayFor } from '../support/tools.js';

export function opsRoutes(app: FastifyInstance, ctx: Ctx) {
  const admin = requireRole(ctx.config, 'admin');

  app.get('/api/ops/overview', {
    schema: doc('Ops', 'Live health of the city', { roles: ['admin'] }), preValidation: admin,
  }, async () => {
    const [{ rows: [m] }, { rows: byStatus }, { rows: stuck }, online] = await Promise.all([
      ctx.db.query(
        `SELECT count(*)::int AS assigned_last_hour,
                round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM d.assigned_at - o.ready_at)))::numeric, 1)::float AS median_seconds_to_assign,
                round((percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM d.assigned_at - o.ready_at)))::numeric, 1)::float AS p95_seconds_to_assign
           FROM deliveries d JOIN orders o ON o.id = d.order_id WHERE d.assigned_at > now() - interval '1 hour'`),
      ctx.db.query("SELECT status, count(*)::int AS n FROM orders WHERE placed_at > now() - interval '24 hours' GROUP BY status"),
      ctx.db.query(
        `SELECT o.id, o.status, d.status AS delivery_status,
                CASE o.status WHEN 'ACCEPTED' THEN o.accepted_at WHEN 'READY' THEN o.ready_at ELSE o.picked_up_at END AS since
           FROM orders o JOIN deliveries d ON d.order_id = o.id
          WHERE (o.status = 'ACCEPTED' AND o.accepted_at < now() - interval '60 minutes')
             OR (o.status = 'READY' AND d.status IN ('unassigned','offered') AND o.ready_at < now() - interval '5 minutes')
             OR (o.status = 'READY' AND o.ready_at < now() - interval '20 minutes')
             OR (o.status = 'PICKED_UP' AND o.picked_up_at < now() - interval '90 minutes')
          ORDER BY since LIMIT 100`),
      ctx.locations.onlineCount(),
    ]);
    return { riders_online: online, orders_24h: Object.fromEntries(byStatus.map((r) => [r.status, r.n])), dispatch: m, stuck_orders: stuck };
  });

  app.get('/api/ops/riders', {
    schema: doc('Ops', 'Riders online now, up to 500', { roles: ['admin'] }), preValidation: admin,
  }, async () => {
    const online = await ctx.locations.online();
    const { rows } = await ctx.db.query(
      'SELECT u.id, u.name, u.email IS NULL AS test_run, r.capacity, r.active_orders, r.open_offers FROM riders r JOIN users u ON u.id = r.id WHERE r.id = ANY($1)',
      [online.map((r) => r.riderId)]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    return { riders: online.flatMap((p) => { const r = byId.get(p.riderId); return r ? [{ ...r, lat: p.lat, lng: p.lng, at: new Date(p.at).toISOString() }] : []; }) };
  });

  app.get<{ Querystring: { hours?: string } }>('/api/ops/delays', {
    schema: doc('Ops', 'Why orders are late', {
      roles: ['admin'], querystring: Type.Object({ hours: Type.Optional(Type.String({ pattern: '^\\d{1,2}$' })) }),
      description: 'Classifies the last 500 late orders by their main measured reason.',
    }),
    preValidation: admin,
  }, async (req) => {
    const hours = Number(req.query.hours ?? 6);
    if (hours < 1 || hours > 48) throw new ApiError(400, 'validation_failed', 'hours must be 1 to 48.');
    const { rows } = await ctx.db.query<OrderRow>(
      `${ORDER_SELECT} WHERE o.placed_at > now() - make_interval(hours => $1) AND o.status <> 'CANCELLED'
          AND coalesce(o.delivered_at, now()) > o.promised_at ORDER BY o.placed_at DESC LIMIT 500`, [hours]);
    const orders = [];
    const totals: Record<string, number> = {};
    for (const o of rows) {
      const d = await delayFor(ctx, o);
      if (!d.is_late) continue;
      const reason = d.primary_reason ?? 'unknown';
      totals[reason] = (totals[reason] ?? 0) + 1;
      orders.push({ order_id: o.id, status: o.status, late_minutes: d.late_minutes, reason, causes: d.causes });
    }
    return { hours, late_orders: orders.length, by_reason: totals, reasons: DELAY_REASONS, orders };
  });
}
