/** The one error type of the API, rendered as RFC 9457 problem details. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail);
  }
}
export const notFound = (what: string) => new ApiError(404, 'not_found', `${what} not found.`);

export function problem(err: ApiError, instance: string) {
  return {
    ...err.extra,
    type: `https://tomato-live.example/errors/${err.code}`,
    title: err.code.replaceAll('_', ' '),
    status: err.status,
    code: err.code,
    detail: err.message,
    instance,
  };
}
