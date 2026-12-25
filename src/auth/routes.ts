import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx } from '../context.js';
import { ApiError } from '../lib/errors.js';
import { tx, type Db } from '../lib/db.js';
import { rateLimit } from '../lib/rate-limit.js';
import { doc, LatLng } from '../lib/schemas.js';
import { isTestAccount, TEST_LOGINS } from './test-accounts.js';
import { checkPassword, hashPassword, requireRole, signToken, type Role } from './auth.js';

const Email = Type.String({ minLength: 3, maxLength: 254, pattern: '^[^@\\s]+@[^@\\s]+$' });
const Password = Type.String({ minLength: 10, maxLength: 200 });
const Name = Type.String({ minLength: 1, maxLength: 100 });
const Register = Type.Object({ name: Name, email: Email, password: Password, home: Type.Optional(LatLng) });
const Login = Type.Object({ email: Email, password: Type.String({ minLength: 1, maxLength: 200 }) });
const CreateUser = Type.Object({
  role: Type.Union([Type.Literal('restaurant'), Type.Literal('rider'), Type.Literal('admin')]),
  name: Name, email: Email, password: Password,
  location: Type.Optional(LatLng),
  prep_minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 180 })),
  capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
});

interface NewUser {
  role: Role; name: string; email: string; password: string;
  home?: { lat: number; lng: number }; location?: { lat: number; lng: number };
  prep_minutes?: number; capacity?: number;
  is_eval?: boolean; is_sample?: boolean; is_test?: boolean;
}

export async function createUser(db: Db, u: NewUser): Promise<string> {
  const hash = await hashPassword(u.password);
  return tx(db, async (t) => {
    const { rows } = await t.query(
      `INSERT INTO users (role, name, email, password_hash, is_test) VALUES ($1,$2,lower($3),$4,$5)
       ON CONFLICT (email) DO NOTHING RETURNING id`, [u.role, u.name, u.email, hash, u.is_test ?? false]);
    if (!rows[0]) throw new ApiError(409, 'email_taken', 'An account with this email already exists.');
    const id: string = rows[0].id;
    if (u.role === 'customer') {
      await t.query('INSERT INTO customers (id, lat, lng) VALUES ($1,$2,$3)', [id, u.home?.lat, u.home?.lng]);
    } else if (u.role === 'restaurant') {
      if (!u.location) throw new ApiError(400, 'validation_failed', 'A restaurant needs a location.');
      await t.query('INSERT INTO restaurants (id, lat, lng, prep_minutes, is_eval, is_sample) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, u.location.lat, u.location.lng, u.prep_minutes ?? 15, u.is_eval ?? false, u.is_sample ?? false]);
    } else if (u.role === 'rider') {
      await t.query('INSERT INTO riders (id, capacity, is_sample) VALUES ($1,$2,$3)', [id, u.capacity ?? 2, u.is_sample ?? false]);
    }
    return id;
  });
}

export function authRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, config } = ctx;
  const emailOf = (r: FastifyRequest) => (r.body as { email: string }).email.toLowerCase();
  const loginLimit = rateLimit(ctx, 'login', 10, 60, emailOf);

  app.post<{ Body: Static<typeof Register> }>('/api/auth/register', {
    schema: doc('Auth', 'Create a customer account', { body: Register, errors: [409, 429], public: true }),
    preHandler: rateLimit(ctx, 'auth', 30, 60, (r) => r.ip),
  }, async (req, reply) => {
    const id = await createUser(db, { ...req.body, role: 'customer' });
    return reply.code(201).send({ id, role: 'customer', name: req.body.name, token: await signToken(config, { id, role: 'customer' }) });
  });

  app.post<{ Body: Static<typeof Login> }>('/api/auth/login', {
    schema: doc('Auth', 'Log in with email and password', { body: Login, errors: [401, 429], public: true }),
    // Per address and per account, so guessing one password from many addresses is slow too.
    preHandler: [
      rateLimit(ctx, 'auth', 30, 60, (r) => r.ip),
      // The test passwords are public, so guessing them is no risk, and one visitor must not lock the others out.
      async (req, reply) => { if (!config.sampleCity || !TEST_LOGINS.some((l) => l.email === emailOf(req))) await loginLimit(req, reply); },
    ],
  }, async (req) => {
    const { rows: [u] } = await db.query('SELECT id, role, name, password_hash FROM users WHERE email = lower($1)', [req.body.email]);
    if (!(await checkPassword(req.body.password, u?.password_hash))) {
      throw new ApiError(401, 'invalid_credentials', 'The email or password is wrong.');
    }
    return { id: u.id, role: u.role, name: u.name, token: await signToken(config, { id: u.id, role: u.role }) };
  });

  app.post<{ Body: Static<typeof CreateUser> }>('/api/admin/users', {
    schema: doc('Admin', 'Create a restaurant, rider or admin account', { body: CreateUser, errors: [409], roles: ['admin'] }),
    preValidation: requireRole(config, 'admin'),
  }, async (req, reply) => {
    // Everybody knows the test admin's password: no new admins, and new restaurants stay off the public list.
    const test = await isTestAccount(ctx, req.actor.id);
    if (test && req.body.role === 'admin') throw new ApiError(403, 'test_admin_limit', 'The test admin cannot create other admins.');
    return reply.code(201).send({ id: await createUser(db, { ...req.body, is_eval: test }), role: req.body.role });
  });
}
