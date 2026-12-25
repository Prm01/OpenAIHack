import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireRole } from '../auth/auth.js';
import { testAdminLimit } from '../auth/test-accounts.js';
import type { Ctx } from '../context.js';
import { ApiError } from '../lib/errors.js';
import { byUser, rateLimit } from '../lib/rate-limit.js';
import { doc, LatLng, Uuid } from '../lib/schemas.js';
import { acceptOffer, assignManually, goOffline, rejectOffer, releaseOrder } from './service.js';
import { surgeAt } from './surge.js';

const RiderParams = Type.Object({ id: Uuid });
const OfferParams = Type.Object({ id: Uuid, offerId: Uuid });
const PingBody = Type.Object({
  lat: LatLng.properties.lat, lng: LatLng.properties.lng,
  at: Type.Optional(Type.String({ format: 'date-time', description: 'When the phone measured it. Defaults to now.' })),
});

export function riderRoutes(app: FastifyInstance, ctx: Ctx) {
  const rider = requireRole(ctx.config, 'rider');
  const own = async (req: FastifyRequest) => {
    if (req.actor.role !== 'admin' && (req.params as { id: string }).id !== req.actor.id) throw new ApiError(403, 'forbidden', 'You can act only as yourself.');
  };

  app.post<{ Params: { id: string }; Body: Static<typeof PingBody> }>('/api/riders/:id/location', {
    schema: doc('Riders', 'Send the current location', {
      params: RiderParams, body: PingBody, roles: ['rider'],
      description: 'Send every 5 seconds. A rider who is silent for 60 seconds goes offline. A ping older than the stored one is dropped with stored: false.',
    }),
    preValidation: rider, preHandler: [own, rateLimit(ctx, 'ping', 600, 60, byUser)],
  }, async (req) => {
    const now = Date.now();
    const at = req.body.at ? Date.parse(req.body.at) : now;
    if (!(at <= now + 5000)) throw new ApiError(400, 'validation_failed', 'at must not be in the future.');
    const stored = await ctx.locations.ping(req.actor.id, req.body, at);
    return { stored, online: ctx.locations.isFresh(at) };
  });

  app.post<{ Params: { id: string } }>('/api/riders/:id/offline', {
    schema: doc('Riders', 'Go offline now', {
      params: RiderParams, roles: ['rider'],
      description: 'Stops new offers at once and passes open ones on. Accepted orders stay with the rider. The next location ping brings the rider back online.',
    }),
    preValidation: rider, preHandler: [own],
  }, async (req) => goOffline(ctx, req.actor));

  app.get<{ Params: { id: string } }>('/api/riders/:id/offers', {
    schema: doc('Riders', 'Open offers for this rider', {
      params: RiderParams, roles: ['rider'],
      ok: Type.Object({ offers: Type.Array(Type.Object({ offer_id: Uuid, order_id: Uuid }, { additionalProperties: true })) }),
    }),
    preValidation: rider, preHandler: [own],
  }, async (req) => {
    const { rows } = await ctx.db.query(
      `SELECT f.id AS offer_id, f.order_id, f.expires_at, f.distance_m, f.batched, f.bonus,
              json_build_object('lat', o.pickup_lat, 'lng', o.pickup_lng) AS pickup,
              json_build_object('lat', o.drop_lat, 'lng', o.drop_lng) AS dropoff
         FROM offers f JOIN orders o ON o.id = f.order_id
        WHERE f.rider_id = $1 AND f.status = 'open' AND f.expires_at > now() ORDER BY f.created_at`, [req.actor.id]);
    return { offers: rows };
  });

  app.post<{ Params: { id: string; offerId: string } }>('/api/riders/:id/offers/:offerId/accept', {
    schema: doc('Riders', 'Accept an offer', {
      params: OfferParams, roles: ['rider'], errors: [404, 409],
      description: 'After 30 seconds this returns 409 offer_expired. Repeating a successful accept returns 200 again.',
    }),
    preValidation: rider, preHandler: [own],
  }, async (req) => acceptOffer(ctx, req.actor, req.params.offerId));

  app.post<{ Params: { id: string; offerId: string } }>('/api/riders/:id/offers/:offerId/reject', {
    schema: doc('Riders', 'Reject an offer, so it moves on at once', { params: OfferParams, roles: ['rider'], errors: [404, 409] }),
    preValidation: rider, preHandler: [own],
  }, async (req) => rejectOffer(ctx, req.actor, req.params.offerId));

  app.post<{ Params: { id: string; orderId: string } }>('/api/riders/:id/orders/:orderId/release', {
    schema: doc('Riders', 'Give back an order before pickup', {
      params: Type.Object({ id: Uuid, orderId: Uuid }), roles: ['rider', 'admin'], errors: [404, 409],
      description: 'Ops can also use this when a rider disappears.',
    }),
    preValidation: requireRole(ctx.config, 'rider', 'admin'), preHandler: [own, testAdminLimit(ctx)],
  }, async (req) => releaseOrder(ctx, req.actor, req.params.id, req.params.orderId));

  const Assign = Type.Object({ rider_id: Uuid });
  app.post<{ Params: { id: string }; Body: Static<typeof Assign> }>('/api/admin/orders/:id/assign', {
    schema: doc('Admin', 'Assign a ready order to a rider by hand', {
      params: RiderParams, body: Assign, roles: ['admin'], errors: [404, 409],
      description: 'For stuck orders. Withdraws an open offer. Returns 409 rider_full when the rider has no free capacity.',
    }),
    preValidation: requireRole(ctx.config, 'admin'), preHandler: [testAdminLimit(ctx)],
  }, async (req) => assignManually(ctx, req.actor, req.params.id, req.body.rider_id));

  app.get<{ Querystring: { lat: string; lng: string } }>('/api/surge', {
    schema: doc('Riders', 'Demand against supply around a point', {
      querystring: Type.Object({ lat: Type.String({ pattern: '^-?\\d+(\\.\\d+)?$' }), lng: Type.String({ pattern: '^-?\\d+(\\.\\d+)?$' }) }),
      roles: ['rider', 'admin'],
    }),
    preValidation: requireRole(ctx.config, 'rider', 'admin'),
  }, async (req) => {
    const p = { lat: Number(req.query.lat), lng: Number(req.query.lng) };
    if (Math.abs(p.lat) > 85 || Math.abs(p.lng) > 180) throw new ApiError(400, 'validation_failed', 'lat or lng is out of range.');
    return surgeAt(ctx, p);
  });
}
