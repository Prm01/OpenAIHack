import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Ctx } from '../context.js';
import { ApiError } from './errors.js';

/** Counter in Redis whose window starts at the first request, shared by all instances. If Redis is down it lets requests through. */
export function rateLimit(ctx: Ctx, name: string, max: number, windowSec: number, who: (r: FastifyRequest) => string) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const key = `rl:${name}:${who(req)}`;
    let count: number;
    let leftMs: number;
    try {
      const res = await ctx.redis.multi().incr(key).expire(key, windowSec, 'NX').pttl(key).exec();
      count = Number(res?.[0]?.[1] ?? 0);
      leftMs = Number(res?.[2]?.[1] ?? 0);
    } catch {
      return;
    }
    reply.header('RateLimit-Limit', max).header('RateLimit-Remaining', Math.max(0, max - count));
    if (count > max) {
      const retry = Math.max(1, Math.ceil(leftMs / 1000));
      reply.header('Retry-After', retry);
      throw new ApiError(429, 'rate_limited', `Too many requests. Try again in ${retry} s.`);
    }
  };
}
export const byUser = (r: FastifyRequest) => r.actor.id;
