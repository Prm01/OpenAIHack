import type { FastifyRequest } from 'fastify';

export type Aliases = Record<string, string[]>;

/** Fills a missing field from another common spelling of it. The documented name always wins. */
export function rename(body: unknown, aliases: Aliases): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const o = body as Record<string, unknown>;
  for (const [name, others] of Object.entries(aliases)) {
    const found = others.find((k) => o[k] !== undefined);
    if (o[name] === undefined && found) o[name] = o[found];
    for (const k of others) delete o[k];
  }
}

/** Runs before validation. Without it an unknown field is dropped silently, and the caller gets a wrong answer. */
export const acceptAliases = (aliases: Aliases) => async (req: FastifyRequest) => rename(req.body, aliases);
