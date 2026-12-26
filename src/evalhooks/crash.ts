import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../context.js';
import { tx, type Db, type Tx } from '../lib/db.js';
import { ApiError, notFound } from '../lib/errors.js';
import { rateLimit } from '../lib/rate-limit.js';
import { doc, Uuid } from '../lib/schemas.js';

/** offer: while the worker gives the order to a rider. accept: while a rider says yes. */
export type Moment = 'offer' | 'accept';
interface Seen { offers: number; reserved: number; carried: number }

const look = async (q: Db | Tx, orderId: string, riderId: string): Promise<Seen> => (await q.query(
  `SELECT (SELECT count(*)::int FROM offers WHERE order_id = $1 AND status IN ('open','accepted')) AS offers,
          open_offers AS reserved, active_orders AS carried FROM riders WHERE id = $2`, [orderId, riderId])).rows[0];

/**
 * Breaks the server on purpose, to prove that a crash loses nothing. For one chosen order, it cuts the database
 * connection of the running transaction after all its writes and just before COMMIT. That is the worst moment:
 * the work is done but not saved. PostgreSQL then has to undo it, and the normal retry has to do it again.
 *
 * Called as the last step of the transaction t, only for orders with deliveries.crash_test. The notes are written over
 * other connections (db), because everything written on t is about to disappear.
 */
export async function crashNow(db: Db, t: Tx, moment: Moment, orderId: string, riderId: string): Promise<void> {
  const before = await look(t, orderId, riderId);
  const { rowCount } = await db.query( // once only, so the retry can succeed
    'UPDATE crash_tests SET crashed_at = clock_timestamp(), before = $3 WHERE order_id = $1 AND moment = $2 AND crashed_at IS NULL',
    [orderId, moment, before]);
  if (!rowCount) return;
  const died = await t.query('SELECT pg_terminate_backend(pg_backend_pid())').then(() => null, (err: Error) => err);
  // What everybody else sees now: the state that was really saved.
  await db.query('UPDATE crash_tests SET after = $2 WHERE order_id = $1', [orderId, await look(db, orderId, riderId)]);
  throw died ?? new Error('The connection survived');
}

const Body = Type.Object({ order_id: Uuid, moment: Type.Union([Type.Literal('offer'), Type.Literal('accept')]) });
const Params = Type.Object({ orderId: Uuid });

export function crashRoutes(app: FastifyInstance, ctx: Ctx) {
  app.post<{ Body: Static<typeof Body> }>('/api/eval/crash', {
    schema: doc('Test hooks', 'Crash the server work on one order', {
      body: Body, public: true, okStatus: 201, errors: [404, 409, 429],
      description: 'Cuts the database connection just before the commit, once. offer: while a rider is being chosen. accept: while the rider accepts. Only for accepted orders of test restaurants that have no rider yet.',
    }),
    preHandler: rateLimit(ctx, 'crash', 60, 60, (r) => r.ip),
  }, async (req, reply) => {
    const { order_id: id, moment } = req.body;
    await tx(ctx.db, async (t) => {
      const { rows: [o] } = await t.query(
        `SELECT d.status FROM orders o JOIN restaurants r ON r.id = o.restaurant_id LEFT JOIN deliveries d ON d.order_id = o.id
          WHERE o.id = $1 AND r.is_eval`, [id]);
      if (!o) throw notFound('Test order');
      const { rowCount } = await t.query("UPDATE deliveries SET crash_test = true WHERE order_id = $1 AND status IN ('waiting','unassigned')", [id]);
      if (!rowCount) throw new ApiError(409, 'too_late_to_crash', 'Send this after the restaurant accepts, and before a rider is asked.');
      await t.query('INSERT INTO crash_tests (order_id, moment) VALUES ($1,$2) ON CONFLICT (order_id) DO UPDATE SET moment = $2, crashed_at = NULL, before = NULL, after = NULL', [id, moment]);
    });
    return reply.code(201).send({ order_id: id, moment, state: 'armed' });
  });

  app.get<{ Params: Static<typeof Params> }>('/api/eval/crash/:orderId', {
    schema: doc('Test hooks', 'What the crash left behind', { params: Params, public: true, errors: [404] }),
  }, async (req) => {
    const { rows: [c] } = await ctx.db.query('SELECT moment, crashed_at, before, after FROM crash_tests WHERE order_id = $1', [req.params.orderId]);
    if (!c) throw notFound('Crash');
    return { state: c.crashed_at ? 'crashed' : 'armed', ...c };
  });
}
