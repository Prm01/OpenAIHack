import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { requireRole } from '../auth/auth.js';
import type { Ctx } from '../context.js';
import { ApiError, notFound } from '../lib/errors.js';
import { tx } from '../lib/db.js';
import { doc, Uuid } from '../lib/schemas.js';
import { addEvent, getOrder } from '../orders/service.js';
import { publishOrder } from '../dispatch/events.js';
import { recordExtraPayment, recordPayment } from './ledger.js';
import { checkSignature, sign } from './signature.js';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SYSTEM = { id: null, role: 'system' } as const;

interface Outcome { outcome: string; duplicate: boolean }

async function applyPayment(ctx: Ctx, eventId: string, type: string, orderId: string, amount: unknown): Promise<Outcome> {
  return tx(ctx.db, async (t) => {
    const { rows: [o] } = await t.query('SELECT id, status, total FROM orders WHERE id = $1 FOR NO KEY UPDATE', [orderId]);
    if (!o) throw notFound('Order');
    const { rows: [seen] } = await t.query('SELECT outcome FROM payment_events WHERE event_id = $1', [eventId]);
    if (seen) return { outcome: seen.outcome, duplicate: true };
    if (amount !== o.total) {
      throw new ApiError(422, 'amount_mismatch', 'The amount does not match the order total.', { expected: o.total });
    }
    const { rows: [p] } = await t.query('SELECT status FROM payments WHERE order_id = $1', [orderId]);
    let outcome: string;
    if (type === 'payment.failed') {
      outcome = p.status === 'pending' ? 'failed' : 'ignored';
      if (outcome === 'failed') await t.query("UPDATE payments SET status = 'failed' WHERE order_id = $1", [orderId]);
    } else if (p.status === 'succeeded' || p.status === 'refunded') {
      outcome = 'refunded_extra_payment';
      await recordExtraPayment(t, orderId, eventId, o.total);
    } else if (o.status === 'CANCELLED') {
      outcome = 'refunded_order_cancelled';
      await t.query("UPDATE payments SET status = 'refunded', paid_at = now(), refunded_at = now() WHERE order_id = $1", [orderId]);
      await recordExtraPayment(t, orderId, eventId, o.total);
    } else {
      outcome = 'succeeded';
      await t.query("UPDATE payments SET status = 'succeeded', paid_at = now() WHERE order_id = $1", [orderId]);
      await t.query('UPDATE orders SET deadline_at = now() + make_interval(secs => $2) WHERE id = $1', [orderId, ctx.config.acceptExpirySec]);
      await recordPayment(t, orderId, o.total);
    }
    // The unique event id also stops the same id being used at the same moment for two different orders.
    const saved = await t.query(
      'INSERT INTO payment_events (event_id, type, order_id, amount, outcome) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [eventId, type, orderId, o.total, outcome]);
    if (!saved.rowCount) throw new ApiError(409, 'event_conflict', 'This event id is being processed for another order.');
    await addEvent(t, orderId, 'PAYMENT', SYSTEM, { data: { outcome } });
    return { outcome, duplicate: false };
  });
}

/**
 * Plays the payment provider for the web app. Registered only when EVAL_MODE is on, because nobody is charged.
 * It takes no shortcut: it signs an event and sends it to the same webhook a real provider would call.
 */
export function mockProviderRoutes(app: FastifyInstance, ctx: Ctx) {
  const Params = Type.Object({ id: Uuid });
  app.post<{ Params: { id: string } }>('/api/orders/:id/test-payment', {
    schema: doc('Test hooks', 'Pay for your order with test money', {
      params: Params, roles: ['customer'], errors: [404], description: 'Only with EVAL_MODE=true. Sends a signed payment.succeeded event to the webhook.',
    }),
    preValidation: requireRole(ctx.config, 'customer'),
  }, async (req, reply) => {
    const o = await getOrder(ctx, req.params.id, req.actor);
    // One event id per order, so a double tap is a duplicate and not a second payment.
    const raw = JSON.stringify({ id: `test_${o.id}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
    const t = Math.floor(Date.now() / 1000);
    const res = await app.inject({
      method: 'POST', url: '/api/payments/webhook', payload: raw,
      headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sign(ctx.config.webhookSecrets[0]!, t, raw)}` },
    });
    return reply.code(res.statusCode).type(String(res.headers['content-type'])).send(res.json());
  });
}

export function paymentRoutes(app: FastifyInstance, ctx: Ctx) {
  // Own scope: here the JSON body stays as raw bytes until the signature has been checked.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    scope.post('/api/payments/webhook', {
      schema: {
        tags: ['Payments'], summary: 'Signed payment events from the provider',
        description: 'Header X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. '
          + 'Signatures older than 5 minutes are rejected. A repeated event id returns 200 with duplicate: true and changes nothing. '
          + 'Body: {"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}.',
        response: {
          200: { description: 'Handled', type: 'object', additionalProperties: true },
          ...Object.fromEntries([[400, 'Not valid JSON or missing fields'], [401, 'Bad, missing or old signature'], [404, 'No such order'], [422, 'Wrong amount']]
            .map(([c, d]) => [c, { description: d, content: { 'application/problem+json': { schema: { $ref: 'Problem#' } } } }])),
        },
      },
    }, async (req) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const header = req.headers['x-signature'];
      const bad = checkSignature(raw, Array.isArray(header) ? header[0] : header, ctx.config.webhookSecrets, ctx.config.webhookToleranceSec);
      if (bad) throw new ApiError(401, bad, 'The webhook signature was not accepted.');

      let event: { id?: unknown; type?: unknown; data?: { order_id?: unknown; amount?: unknown } };
      try { event = JSON.parse(raw.toString('utf8')); } catch { throw new ApiError(400, 'invalid_json', 'The body is not valid JSON.'); }
      if (typeof event?.id !== 'string' || !event.id || event.id.length > 200 || typeof event.type !== 'string') {
        throw new ApiError(400, 'validation_failed', 'The event needs an id and a type.');
      }
      if (event.type !== 'payment.succeeded' && event.type !== 'payment.failed') return { received: true, ignored: true };
      const orderId = event.data?.order_id;
      if (typeof orderId !== 'string') throw new ApiError(400, 'validation_failed', 'data.order_id is required.');
      if (!UUID.test(orderId)) throw notFound('Order');

      const result = await applyPayment(ctx, event.id, event.type, orderId, event.data?.amount);
      if (!result.duplicate) await publishOrder(ctx, orderId);
      return { received: true, ...result, order_id: orderId };
    });
  });
}
