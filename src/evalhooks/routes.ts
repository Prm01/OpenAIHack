import { randomUUID } from 'node:crypto';
import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { signToken, type Role } from '../auth/auth.js';
import type { Ctx } from '../context.js';
import { tx } from '../lib/db.js';
import { offset, type Point } from '../lib/geo.js';
import { doc, LatLng } from '../lib/schemas.js';

const Actors = Type.Object({
  riders: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000, default: 0 })),
  restaurants: Type.Optional(Type.Integer({ minimum: 0, maximum: 200, default: 0 })),
  customers: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000, default: 0 })),
  near: LatLng,
  restaurant_name: Type.Optional(Type.String({ minLength: 1, maxLength: 80, default: 'Test Kitchen' })),
  rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 2 })),
});
const MENU: [string, number][] = [['Margherita Pizza', 29900], ['Paneer Tikka Bowl', 24900], ['Masala Dosa', 12900],
  ['Chicken Biryani', 27900], ['Veg Burger and Fries', 17900], ['Gulab Jamun', 9900]];

/** Spreads points in a sunflower pattern, so they are repeatable and never on top of each other. */
const around = (c: Point, i: number, n: number, radiusM: number): Point => {
  const r = radiusM * Math.sqrt(i / Math.max(1, n));
  const a = i * 2.399963;
  return offset(c, r * Math.cos(a), r * Math.sin(a));
};

/** Test hook. Registered only when EVAL_MODE is on, because it hands out tokens without a login. */
export function evalRoutes(app: FastifyInstance, ctx: Ctx) {
  app.post<{ Body: Static<typeof Actors> }>('/api/eval/actors', {
    schema: doc('Test hooks', 'Create test riders, restaurants and customers', {
      body: Actors, public: true, okStatus: 200,
      description: 'Only with EVAL_MODE=true. The first restaurant is exactly at near, others within 1 km. Riders come online with their first location ping.',
    }),
  }, async (req) => {
    const { riders = 0, restaurants = 0, customers = 0, near, restaurant_name: shop = 'Test Kitchen', rider_capacity: capacity = 2 } = req.body;
    const make = (n: number, radius: number) => Array.from({ length: n }, (_, i) => ({ id: randomUUID(), ...around(near, i, n, radius) }));
    const rs = make(restaurants, 1000);
    const cs = make(customers, 2500);
    const ds = Array.from({ length: riders }, () => ({ id: randomUUID() }));
    const col = <T, K extends keyof T>(list: T[], k: K) => list.map((x) => x[k]);

    await tx(ctx.db, async (t) => {
      for (const [role, list, name] of [['rider', ds, 'Test rider'], ['restaurant', rs, shop], ['customer', cs, 'Test customer']] as const) {
        await t.query(`INSERT INTO users (id, role, name) SELECT id, $2, CASE WHEN $4 THEN $3 ELSE $3 || ' ' || n END FROM unnest($1::uuid[]) WITH ORDINALITY AS x(id, n)`,
          [col(list as { id: string }[], 'id'), role, name, name !== 'Test Kitchen' && role === 'restaurant' && list.length === 1]);
      }
      await t.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [col(ds, 'id'), capacity]);
      const geo = (l: typeof rs) => [col(l, 'id'), col(l, 'lat'), col(l, 'lng')];
      await t.query('INSERT INTO restaurants (id, lat, lng, is_eval) SELECT *, true FROM unnest($1::uuid[], $2::float8[], $3::float8[])', geo(rs));
      await t.query('INSERT INTO customers (id, lat, lng) SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[])', geo(cs));
      for (const [name, price] of MENU) {
        await t.query('INSERT INTO menu_items (restaurant_id, name, price) SELECT unnest($1::uuid[]), $2, $3', [col(rs, 'id'), name, price]);
      }
    });
    const withTokens = (list: { id: string }[], role: Role) =>
      Promise.all(list.map(async ({ id }) => ({ id, token: await signToken(ctx.config, { id, role }) })));
    return {
      riders: (await withTokens(ds, 'rider')).map((r) => ({ ...r, capacity })),
      restaurants: await withTokens(rs, 'restaurant'),
      customers: await withTokens(cs, 'customer'),
    };
  });
}
