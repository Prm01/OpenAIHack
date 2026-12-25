import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { jwtVerify, SignJWT } from 'jose';
import type { Config } from '../config.js';
import { ApiError } from '../lib/errors.js';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];
export interface Actor { id: string; role: Role }

declare module 'fastify' {
  interface FastifyRequest { actor: Actor }
}

const ISSUER = 'tomato-live';
const secretKey = (config: Config) => new TextEncoder().encode(config.jwtSecret);

export function signToken(config: Config, actor: Actor): Promise<string> {
  return new SignJWT({ role: actor.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(actor.id)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${config.tokenTtlHours}h`)
    .sign(secretKey(config));
}

export async function verifyToken(config: Config, token: string): Promise<Actor> {
  try {
    const { payload } = await jwtVerify(token, secretKey(config), { issuer: ISSUER, algorithms: ['HS256'] });
    if (!payload.sub || !ROLES.includes(payload.role as Role)) throw new Error('bad claims');
    return { id: payload.sub, role: payload.role as Role };
  } catch {
    throw new ApiError(401, 'invalid_token', 'The token is invalid or has expired.');
  }
}

/** Route guard. With no roles listed, any signed-in user passes. */
export function requireRole(config: Config, ...roles: Role[]) {
  return async (req: FastifyRequest) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      throw new ApiError(401, 'missing_token', 'Send an Authorization: Bearer <token> header.');
    }
    req.actor = await verifyToken(config, header.slice(7).trim());
    if (roles.length && !roles.includes(req.actor.role)) {
      throw new ApiError(403, 'forbidden', `This needs one of these roles: ${roles.join(', ')}.`);
    }
  };
}

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scryptAsync(password, salt, 32)).toString('hex')}`;
}
const DUMMY = `${'00'.repeat(16)}:${'00'.repeat(32)}`;
/** Does the same work when the account does not exist, so timing does not reveal emails. */
export async function checkPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const [salt, hash] = (stored ?? DUMMY).split(':') as [string, string];
  const same = timingSafeEqual(await scryptAsync(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
  return same && Boolean(stored);
}
