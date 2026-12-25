import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { requireRole } from '../auth/auth.js';
import { isTestAccount, testAdminLimit } from '../auth/test-accounts.js';
import type { Ctx } from '../context.js';
import { rename } from '../lib/aliases.js';
import { ApiError } from '../lib/errors.js';
import { byUser, rateLimit } from '../lib/rate-limit.js';
import { doc, LatLng, Uuid } from '../lib/schemas.js';
import { orderView } from '../tracking/view.js';
import { changeStatus, createOrder, getOrder, ORDER_SELECT, type OrderRow } from './service.js';
import { STATUSES, type OrderStatus } from './machine.js';

const Item = Type.Object({
  menu_item_id: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: 'id from the menu. item_id, id and sku also work' })),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  quantity: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, default: 1 })),
  qty: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: 'Same as quantity' })),
}, { description: 'Name the item by menu_item_id or by name. Prices come from the menu, never from the request.' });
const NewOrderBody = Type.Object({
  restaurant_id: Uuid,
  items: Type.Array(Item, { minItems: 1, maxItems: 50 }),
  dropoff: Type.Optional(Type.Composite([LatLng, Type.Object({
    address: Type.Optional(Type.String({ maxLength: 200, description: 'Flat, floor or landmark, for the rider' })),
  })])),
}, {
  examples: [{
    restaurant_id: '3f2b8a52-6c1e-4a0f-9a7e-0d6f5b1c2e11',
    items: [{ name: 'Margherita Pizza', quantity: 2 }], dropoff: { lat: 12.9756, lng: 77.6011 },
  }],
});
const StatusBody = Type.Object({
  status: Type.String({ enum: [...STATUSES] }),
  reason: Type.Optional(Type.String({ maxLength: 200 })),
}, { examples: [{ status: 'ACCEPTED' }] });
const IdParams = Type.Object({ id: Uuid });
export const OrderSchema = Type.Object({
  id: Uuid, status: Type.String({ enum: [...STATUSES] }), total: Type.Integer({ description: 'Whole paise. 45000 is ₹450' }),
  currency: Type.String(), payment_status: Type.String(), rider_id: Type.Union([Uuid, Type.Null()]),
}, { additionalProperties: true });

export function orderRoutes(app: FastifyInstance, ctx: Ctx) {
  const { config, db } = ctx;

  app.post<{ Body: Static<typeof NewOrderBody>; Headers: { 'idempotency-key'?: string } }>('/api/orders', {
    schema: doc('Orders', 'Create an order', {
      body: NewOrderBody, ok: OrderSchema, okStatus: 201, errors: [422], roles: ['customer'],
      headers: Type.Object({ 'idempotency-key': Type.Optional(Type.String({ description: 'Required. One per purchase, reused on retry.' })) }),
      description: 'Same key and body returns the first order with Idempotency-Replayed: true. Same key with another body returns 422.',
    }),
    preValidation: [requireRole(config, 'customer'), async (req) => {
      rename(req.body, { restaurant_id: ['restaurantId'] });
      const items = (req.body as { items?: unknown } | null)?.items;
      if (Array.isArray(items)) for (const i of items) rename(i, { menu_item_id: ['menuItemId', 'item_id', 'itemId', 'id', 'sku'] });
    }],
    preHandler: [rateLimit(ctx, 'orders', 600, 60, byUser)],
  }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (!key || key.length > 200) {
      throw new ApiError(400, 'idempotency_key_required', 'Send an Idempotency-Key header of 1 to 200 characters.');
    }
    const items = req.body.items.map((i, n) => {
      if (!i.menu_item_id && !i.name) throw new ApiError(400, 'validation_failed', `Item ${n + 1} needs a menu_item_id or a name.`);
      return { menu_item_id: i.menu_item_id, name: i.name, quantity: i.quantity ?? i.qty ?? 1 };
    });
    const { order, replayed } = await createOrder(ctx, req.actor, key, { ...req.body, items }, req.body);
    if (replayed) reply.header('Idempotency-Replayed', 'true');
    return reply.code(201).send(await orderView(ctx, order));
  });

  app.get<{ Params: { id: string } }>('/api/orders/:id', {
    schema: doc('Orders', 'Get one order with rider position and ETA', { params: IdParams, ok: OrderSchema, errors: [404] }),
    preValidation: requireRole(config),
  }, async (req) => {
    const view = await orderView(ctx, await getOrder(ctx, req.params.id, req.actor));
    const { role, id } = req.actor;
    const isTest = role !== 'customer' && await isTestAccount(ctx, id);
    // The passwords of test accounts are public, so they do not get the address of a real customer.
    if (isTest && role === 'admin') return { ...view, dropoff: null };
    if (role === 'restaurant' || (isTest && !(await isTestAccount(ctx, view.customer_id)))) {
      return { ...view, dropoff: { lat: view.dropoff.lat, lng: view.dropoff.lng } }; // a kitchen does not need it either
    }
    return view;
  });

  app.get<{ Querystring: { status?: OrderStatus; active?: 'true'; before?: string } }>('/api/orders', {
    schema: doc('Orders', 'List your orders, newest first', {
      querystring: Type.Object({
        status: Type.Optional(Type.String({ enum: [...STATUSES] })),
        active: Type.Optional(Type.Literal('true', { description: 'Only orders that are not delivered or cancelled' })),
        before: Type.Optional(Type.String({ format: 'date-time', description: 'next_before from the last page' })),
      }),
    }),
    preValidation: requireRole(config),
  }, async (req) => {
    const { id, role } = req.actor;
    const own = { customer: 'o.customer_id = $1', restaurant: 'o.restaurant_id = $1', rider: 'd.rider_id = $1', admin: '$1::uuid IS NOT NULL' }[role];
    const { rows } = await db.query<OrderRow>(
      `${ORDER_SELECT} WHERE ${own} AND ($2::text IS NULL OR o.status = $2) AND ($3::timestamptz IS NULL OR o.placed_at < $3)
          AND ($4::text IS NULL OR o.status NOT IN ('DELIVERED','CANCELLED'))
       ORDER BY o.placed_at DESC LIMIT 50`, [id, req.query.status ?? null, req.query.before ?? null, req.query.active ?? null]);
    return {
      orders: rows.map((o) => ({
        id: o.id, status: o.status, total: o.total, currency: o.currency, payment_status: o.payment_status, placed_at: o.placed_at,
        restaurant: { id: o.restaurant_id, name: o.restaurant_name }, items: o.items, prep_minutes: o.prep_minutes,
        accepted_at: o.accepted_at, ready_at: o.ready_at, promised_at: o.promised_at, delivery_status: o.delivery_status,
        rider_id: ['assigned', 'picked_up'].includes(o.delivery_status ?? '') ? o.rider_id : null,
        ...(role === 'admin' && { test_run: o.test_run }),
      })),
      next_before: rows.length === 50 ? rows.at(-1)!.placed_at : null,
    };
  });

  app.post<{ Params: { id: string }; Body: Static<typeof StatusBody> }>('/api/orders/:id/status', {
    schema: doc('Orders', 'Move an order to its next status', {
      params: IdParams, body: StatusBody, ok: OrderSchema, errors: [404, 409],
      description: 'Restaurant: ACCEPTED (after payment), READY. Assigned rider: PICKED_UP, DELIVERED. CANCELLED: customer while PLACED, restaurant before READY, admin before pickup.',
    }),
    preValidation: requireRole(config), preHandler: [rateLimit(ctx, 'status', 1200, 60, byUser), testAdminLimit(ctx)],
  }, async (req) => {
    await changeStatus(ctx, req.params.id, req.body.status as OrderStatus, req.actor, req.body.reason);
    return orderView(ctx, await getOrder(ctx, req.params.id, req.actor));
  });

  app.get<{ Params: { id: string } }>('/api/orders/:id/events', {
    schema: doc('Orders', 'Full history of one order', { params: IdParams, errors: [404] }),
    preValidation: requireRole(config),
  }, async (req) => {
    await getOrder(ctx, req.params.id, req.actor);
    const { rows } = await db.query(
      'SELECT id AS seq, type, from_status, to_status, actor_role, at FROM order_events WHERE order_id = $1 ORDER BY id', [req.params.id]);
    return { events: rows };
  });

  app.get<{ Params: { id: string } }>('/api/orders/:id/dispatch', {
    schema: doc('Orders', 'Why each rider was asked', {
      params: IdParams, errors: [404], roles: ['customer', 'restaurant', 'admin'],
      description: 'A customer sees the distances, but not who the other riders are. One entry per offer: the search radius, the surge at that moment, the nearest riders with their score, and what each of them did. Lowest score is asked first.',
    }),
    preValidation: requireRole(config, 'customer', 'restaurant', 'admin'),
  }, async (req) => {
    const order = await getOrder(ctx, req.params.id, req.actor);
    const { rows } = await db.query(
      `SELECT d.at, d.round, d.radius_m, d.surge::float AS surge, d.riders_seen, f.rider_id, u.name AS rider_name,
              CASE WHEN f.status = 'open' AND f.expires_at <= clock_timestamp() THEN 'expired' ELSE f.status END AS answer,
              round(extract(epoch FROM f.responded_at - f.created_at)::numeric, 1)::float AS answered_after_seconds, d.candidates
         FROM dispatch_decisions d JOIN offers f ON f.id = d.offer_id JOIN users u ON u.id = f.rider_id
        WHERE d.order_id = $1 ORDER BY d.id LIMIT 50`, [req.params.id]);
    if (req.actor.role !== 'customer') return { decisions: rows };
    const own = (id: string) => (id === order.rider_id ? id : null);
    return { decisions: rows.map(({ rider_name: _, ...d }) => ({
      ...d, rider_id: own(d.rider_id), candidates: d.candidates.map((c: { rider_id: string }) => ({ ...c, rider_id: own(c.rider_id) })),
    })) };
  });

  app.get<{ Params: { id: string } }>('/api/restaurants/:id/menu', {
    schema: doc('Restaurants', 'Menu with prices in paise', { params: IdParams, public: true }),
  }, async (req) => {
    const { rows } = await db.query('SELECT id, name, price, available FROM menu_items WHERE restaurant_id = $1 ORDER BY name', [req.params.id]);
    return { items: rows };
  });

  const MenuItem = Type.Object({ name: Type.String({ minLength: 1, maxLength: 120 }), price: Type.Integer({ minimum: 1, maximum: 10_000_000 }) });
  app.post<{ Params: { id: string }; Body: Static<typeof MenuItem> }>('/api/restaurants/:id/menu', {
    schema: doc('Restaurants', 'Add a menu item', { params: IdParams, body: MenuItem, okStatus: 201, roles: ['restaurant'] }),
    preValidation: requireRole(config, 'restaurant'),
  }, async (req, reply) => {
    if (req.params.id !== req.actor.id) throw new ApiError(403, 'forbidden', 'You can change only your own menu.');
    if (await isTestAccount(ctx, req.actor.id)) throw new ApiError(403, 'test_account_limit', 'Everybody shares the test kitchen, so its menu cannot be changed.');
    const { rows: [m] } = await db.query('INSERT INTO menu_items (restaurant_id, name, price) VALUES ($1,$2,$3) RETURNING id, name, price, available',
      [req.actor.id, req.body.name, req.body.price]);
    return reply.code(201).send(m);
  });
}
