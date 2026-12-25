import { Type, type TSchema } from '@sinclair/typebox';

export const LatLng = Type.Object({
  // Redis GEO cannot store latitudes past 85.05.
  lat: Type.Number({ minimum: -85, maximum: 85, examples: [12.9716] }),
  lng: Type.Number({ minimum: -180, maximum: 180, examples: [77.5946] }),
});
export const Uuid = Type.String({ format: 'uuid' });

export const Problem = Type.Object({
  type: Type.String(), title: Type.String(), status: Type.Integer(),
  code: Type.String({ description: 'Stable value to branch on' }), detail: Type.String(), instance: Type.String(),
}, {
  $id: 'Problem',
  description: 'RFC 9457 problem details. Every error uses this shape.',
  examples: [{
    type: 'https://tomato-live.example/errors/invalid_transition', title: 'invalid transition', status: 409,
    code: 'invalid_transition', detail: 'DELIVERED is not allowed while PLACED.', instance: '/api/orders/…/status',
    current_status: 'PLACED', allowed: ['ACCEPTED', 'CANCELLED'],
  }],
});

const MEANING: Record<number, string> = {
  400: 'Input failed validation', 401: 'Missing or bad token or signature', 403: 'This role may not do this',
  404: 'Not found, or not yours', 409: 'Conflicts with the current state', 422: 'Understood but not acceptable',
  429: 'Too many requests, see Retry-After',
};

interface DocOptions {
  body?: TSchema; params?: TSchema; headers?: TSchema; querystring?: TSchema;
  errors?: number[]; roles?: string[]; public?: boolean; description?: string;
  ok?: TSchema; okStatus?: number;
}
/** Builds a route schema: used for validation and for the OpenAPI page. */
export function doc(tag: string, summary: string, o: DocOptions = {}) {
  const errors = new Set([400, ...(o.errors ?? []), ...(o.public ? [] : [401, 403, 429])]);
  const response: Record<string, unknown> = {
    [o.okStatus ?? 200]: { description: 'Success', ...(o.ok ? { content: { 'application/json': { schema: o.ok } } } : { type: 'object', additionalProperties: true }) },
  };
  for (const code of [...errors].sort()) {
    response[code] = { description: MEANING[code], content: { 'application/problem+json': { schema: { $ref: 'Problem#' } } } };
  }
  const who = o.public ? 'No token needed.' : `Roles: ${(o.roles ?? ['any signed-in user']).join(', ')}.`;
  return {
    tags: [tag], summary, description: [who, o.description].filter(Boolean).join(' '),
    ...(o.public ? {} : { security: [{ bearer: [] }] }),
    ...(o.body && { body: o.body }), ...(o.params && { params: o.params }),
    ...(o.headers && { headers: o.headers }), ...(o.querystring && { querystring: o.querystring }),
    response,
  };
}
