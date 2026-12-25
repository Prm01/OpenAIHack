import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { requireRole, type Actor } from '../auth/auth.js';
import { isTestAccount, TEST_LOGINS } from '../auth/test-accounts.js';
import type { Ctx } from '../context.js';
import { ApiError, notFound } from '../lib/errors.js';
import { doc, LatLng, Uuid } from '../lib/schemas.js';

/** Small reads that the web app needs and the test contract does not mention. */
export function webRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get('/api/config', { schema: doc('Web app', 'What this deployment offers', { public: true }) },
    async () => ({ demo: ctx.config.evalMode, max_delivery_km: ctx.config.maxDeliveryKm, sample_city: Boolean(ctx.config.sampleCity),
      city: ctx.config.sampleCity, map_tiles: ctx.config.mapTiles, support_model: ctx.config.supportLlm ? ctx.config.supportModel : null,
      test_logins: ctx.config.sampleCity ? TEST_LOGINS : [] }));

  const me = async (actor: Actor) => {
    const { rows: [u] } = await ctx.db.query(
      `SELECT u.id, u.role, u.name, u.email, u.is_test, r.capacity, s.prep_minutes, coalesce(s.lat, c.lat) AS lat, coalesce(s.lng, c.lng) AS lng
         FROM users u LEFT JOIN riders r ON r.id = u.id LEFT JOIN restaurants s ON s.id = u.id LEFT JOIN customers c ON c.id = u.id
        WHERE u.id = $1`, [actor.id]);
    if (!u) throw notFound('Account');
    const { lat, lng, ...rest } = u;
    return { ...rest, location: lat == null ? null : { lat, lng } };
  };
  app.get('/api/me', { schema: doc('Web app', 'The signed-in account'), preValidation: requireRole(ctx.config) }, (req) => me(req.actor));

  const Change = Type.Object({ name: Type.Optional(Type.String({ minLength: 1, maxLength: 100, pattern: '\\S' })), home: Type.Optional(LatLng) });
  app.patch<{ Body: Static<typeof Change> }>('/api/me', {
    schema: doc('Web app', 'Change your name or saved delivery place', { body: Change, roles: ['customer'] }),
    preValidation: requireRole(ctx.config, 'customer'),
  }, async (req) => {
    const { name, home } = req.body;
    if (await isTestAccount(ctx, req.actor.id)) throw new ApiError(403, 'test_account_limit', 'Everybody shares this account, so its details cannot be changed.');
    if (name) await ctx.db.query('UPDATE users SET name = $2 WHERE id = $1', [req.actor.id, name.trim()]);
    if (home) await ctx.db.query('UPDATE customers SET lat = $2, lng = $3 WHERE id = $1', [req.actor.id, home.lat, home.lng]);
    return me(req.actor);
  });

  const FIELDS = `SELECT s.id, u.name, s.lat, s.lng, s.prep_minutes,
    ARRAY(SELECT m.name FROM menu_items m WHERE m.restaurant_id = s.id AND m.available ORDER BY m.name LIMIT 12) AS dishes,
    (SELECT min(m.price) FROM menu_items m WHERE m.restaurant_id = s.id AND m.available) AS price_from
    FROM restaurants s JOIN users u ON u.id = s.id`;
  app.get('/api/restaurants', {
    schema: doc('Restaurants', 'Restaurants with a menu', { public: true, description: 'Leaves out the ones made by POST /api/eval/actors.' }),
  }, async () => {
    const { rows } = await ctx.db.query(
      `${FIELDS} WHERE NOT s.is_eval AND EXISTS (SELECT 1 FROM menu_items m WHERE m.restaurant_id = s.id AND m.available) ORDER BY u.name LIMIT 100`);
    return { restaurants: rows };
  });
  app.get<{ Params: { id: string } }>('/api/restaurants/:id', {
    schema: doc('Restaurants', 'One restaurant', { params: Type.Object({ id: Uuid }), public: true, errors: [404] }),
  }, async (req) => {
    const { rows: [r] } = await ctx.db.query(`${FIELDS} WHERE s.id = $1`, [req.params.id]);
    if (!r) throw notFound('Restaurant');
    return r;
  });
}
