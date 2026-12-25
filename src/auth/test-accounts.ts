import type { FastifyRequest } from 'fastify';
import type { Ctx } from '../context.js';
import { ApiError } from '../lib/errors.js';

/** Published on purpose: README.md, the front page and GET /api/config show them. They exist only with SAMPLE_CITY. */
export const TEST_PASSWORD = 'tomato-demo-2026';
export const TEST_LOGINS = [
  { role: 'customer', email: 'demo-customer@tomato.test', password: TEST_PASSWORD },
  { role: 'restaurant', email: 'demo-kitchen@tomato.test', password: TEST_PASSWORD },
  { role: 'rider', email: 'demo-rider@tomato.test', password: TEST_PASSWORD },
  { role: 'admin', email: 'demo-ops@tomato.test', password: TEST_PASSWORD },
] as const;

export async function isTestAccount(ctx: Ctx, id: string): Promise<boolean> {
  const { rows: [u] } = await ctx.db.query('SELECT is_test FROM users WHERE id = $1', [id]);
  return Boolean(u?.is_test);
}

/**
 * Anybody can sign in as the test admin. It sees everything, but changes only orders of the sample restaurants,
 * so a visitor cannot cancel or move an order that belongs to somebody else's test.
 */
export const testAdminLimit = (ctx: Ctx) => async (req: FastifyRequest) => {
  if (req.actor.role !== 'admin' || !(await isTestAccount(ctx, req.actor.id))) return;
  const params = req.params as { id: string; orderId?: string };
  const { rows: [o] } = await ctx.db.query(
    'SELECT r.is_sample FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id = $1', [params.orderId ?? params.id]);
  if (o && !o.is_sample) throw new ApiError(403, 'test_admin_limit', 'The test admin can change only orders of the sample restaurants.');
};
