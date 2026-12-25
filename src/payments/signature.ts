import { createHmac, timingSafeEqual } from 'node:crypto';

export const sign = (secret: string, t: number, raw: Buffer | string) =>
  createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');

export type SignatureProblem = 'missing_signature' | 'invalid_signature' | 'timestamp_outside_tolerance';

/** Checks the untouched request bytes. Parsing first and re-encoding would change them. */
export function checkSignature(
  raw: Buffer, header: string | undefined, secrets: string[], toleranceSec: number, nowMs = Date.now(),
): SignatureProblem | null {
  if (!header) return 'missing_signature';
  const parts = header.split(',').map((p) => p.trim().split('=', 2) as [string, string | undefined]);
  const t = parts.find(([k]) => k === 't')?.[1];
  if (!t || !/^\d{1,12}$/.test(t)) return 'invalid_signature';
  const given = parts.filter(([k, v]) => k === 'v1' && v && /^[0-9a-f]{64}$/i.test(v)).map(([, v]) => Buffer.from(v!, 'hex'));
  const ok = secrets.some((s) => {
    const expected = Buffer.from(sign(s, Number(t), raw), 'hex');
    return given.some((g) => timingSafeEqual(expected, g));
  });
  if (!ok) return 'invalid_signature';
  return Math.abs(nowMs / 1000 - Number(t)) > toleranceSec ? 'timestamp_outside_tolerance' : null;
}
