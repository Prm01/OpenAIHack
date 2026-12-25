import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { requireRole, verifyToken } from '../auth/auth.js';
import type { Ctx } from '../context.js';
import { ApiError } from '../lib/errors.js';
import { doc, Uuid } from '../lib/schemas.js';
import { riderChannel, type RiderPosition } from '../locations/store.js';
import { orderChannel } from '../dispatch/events.js';
import { getOrder, type OrderRow } from '../orders/service.js';
import type { Hub } from './hub.js';
import { loadTracking, riderIsActive, trackingFrom } from './view.js';

const REFRESH_MS = 10_000;
const FINAL = new Set(['DELIVERED', 'CANCELLED']);

export function trackingRoutes(app: FastifyInstance, ctx: Ctx, hub: Hub) {
  const open = new Set<() => void>();
  app.addHook('preClose', async () => { for (const close of [...open]) close(); });

  app.get<{ Params: { id: string }; Querystring: { token?: string } }>('/api/orders/:id/track', {
    schema: doc('Tracking', 'Live order stream (SSE)', {
      params: Type.Object({ id: Uuid }), errors: [404],
      querystring: Type.Object({ token: Type.Optional(Type.String({ description: 'For browser EventSource, which cannot send headers' })) }),
      description: 'Events: snapshot (on connect), status, location, eta, end. Every event has the same JSON: '
        + '{type, seq, order_id, status, rider: {id, lat, lng, at, live} | null, eta: {seconds, minutes, low_minutes, high_minutes, arrives_at, basis} | null, at}. '
        + 'Reconnecting sends a new snapshot, so no state is missed.',
    }),
    preHandler: async (req) => {
      if (!req.headers.authorization && req.query.token) req.actor = await verifyToken(ctx.config, req.query.token);
      else await requireRole(ctx.config)(req);
    },
  }, async (req, reply) => {
    const { id } = req.params;
    const actor = req.actor;
    let order: OrderRow = await getOrder(ctx, id, actor); // 404 here is still a normal JSON error
    if (open.size >= 20_000) throw new ApiError(503, 'too_many_streams', 'Too many open streams. Poll GET /api/orders/:id.');

    let { pos, stops } = await loadTracking(ctx, order);
    let seq = 0;
    let closed = false;
    const offs: (() => void)[] = [];
    let offRider: (() => void) | null = null;
    let riderId: string | null = null;

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });

    const send = (type: string) => {
      if (closed) return;
      if (res.writableLength > 256 * 1024) return close(); // reader stopped reading; it can reconnect
      seq += 1;
      const body = { type, seq, order_id: id, status: order.status, ...trackingFrom(ctx, order, pos, stops), at: new Date().toISOString() };
      res.write(`id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(body)}\n\n`);
    };
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      offRider?.();
      for (const off of offs) off();
      open.delete(close);
      res.end();
    };

    const followRider = async () => {
      const next = riderIsActive(order) ? order.rider_id : null;
      if (next === riderId) return;
      offRider?.();
      offRider = null;
      riderId = next;
      if (!next) return;
      const off = await hub.on(riderChannel(next), (msg) => {
        const p = JSON.parse(msg) as RiderPosition;
        if (pos && p.at < pos.at) return;
        pos = p;
        send('location');
      });
      if (closed || riderId !== next) off(); else offRider = off;
    };

    // Refreshes run one at a time. One that arrives during another is remembered, not dropped.
    let running = true; // true until the snapshot is out, so nothing can arrive before it
    let again = false;
    const refresh = async (periodic: boolean) => {
      if (running) { again = true; return; }
      running = true;
      try {
        do {
          again = false;
          const before = `${order.status}|${order.rider_id}|${order.delivery_status}|${order.payment_status}`;
          order = await getOrder(ctx, id, actor);
          ({ pos, stops } = await loadTracking(ctx, order));
          await followRider();
          const changed = before !== `${order.status}|${order.rider_id}|${order.delivery_status}|${order.payment_status}`;
          if (changed) send('status');
          else if (periodic) send('eta');
          if (FINAL.has(order.status)) { send('end'); close(); }
        } while (again && !closed);
      } catch (err) {
        ctx.log.warn({ err, orderId: id }, 'tracking refresh failed');
        close(); // the client reconnects and gets a fresh snapshot
      } finally { running = false; }
    };

    const timer = setInterval(() => void refresh(true), REFRESH_MS);
    open.add(close);
    res.on('close', close);
    res.on('error', close);

    try {
      // Subscribe first and read again after, so a change in between is not lost.
      offs.push(await hub.on(orderChannel(id), () => void refresh(false)));
      if (closed) { for (const off of offs) off(); return; }
      order = await getOrder(ctx, id, actor);
      ({ pos, stops } = await loadTracking(ctx, order));
      send('snapshot');
      if (FINAL.has(order.status)) { send('end'); close(); return; }
      await followRider();
      running = false;
      if (again) void refresh(false);
    } catch (err) {
      ctx.log.warn({ err, orderId: id }, 'tracking start failed');
      close();
    }
  });
}
