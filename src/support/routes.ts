import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { requireRole } from '../auth/auth.js';
import type { Ctx } from '../context.js';
import { acceptAliases } from '../lib/aliases.js';
import { ApiError, notFound } from '../lib/errors.js';
import { byUser, rateLimit } from '../lib/rate-limit.js';
import { doc, Uuid } from '../lib/schemas.js';
import { SupportAssistant } from './assistant.js';
import { latestOrderId } from './tools.js';

const Ask = Type.Object({
  question: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
  message: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, description: 'Same as question' })),
  order_id: Type.Optional(Uuid),
}, { examples: [{ order_id: '3f2b8a52-6c1e-4a0f-9a7e-0d6f5b1c2e11', question: 'Where is my order?' }] });
const ORDER_ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

export function supportRoutes(app: FastifyInstance, ctx: Ctx) {
  const assistant = new SupportAssistant(ctx);
  app.post<{ Body: Static<typeof Ask> }>('/api/support/ask', {
    schema: doc('Support', 'Ask about an order', {
      body: Ask, errors: [404],
      description: 'Without order_id it uses an id found in the question, else your latest open order. Answers come from live order data and are checked by code before they are sent.',
    }),
    preValidation: [requireRole(ctx.config), acceptAliases({ order_id: ['orderId'], question: ['query', 'text'] })],
    preHandler: [rateLimit(ctx, 'support', 30, 60, byUser)],
  }, async (req) => {
    const question = req.body.question ?? req.body.message;
    if (!question) throw new ApiError(400, 'validation_failed', 'Send a question.');
    const orderId = req.body.order_id ?? question.match(ORDER_ID)?.[0].toLowerCase() ?? await latestOrderId(ctx, req.actor);
    if (!orderId) throw notFound('Order');
    return assistant.ask(req.actor, orderId, question);
  });
}
