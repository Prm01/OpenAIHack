import type { Tx } from '../lib/db.js';

/** Double entry: the amounts of one posting always add up to zero. Posting twice is a no-op. */
async function post(t: Tx, postingId: string, orderId: string, entries: Record<string, number>) {
  if (Object.values(entries).reduce((a, b) => a + b, 0) !== 0) throw new Error(`Unbalanced posting ${postingId}`);
  for (const [account, amount] of Object.entries(entries)) {
    await t.query('INSERT INTO ledger_entries (posting_id, order_id, account, amount) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [postingId, orderId, account, amount]);
  }
}
export const recordPayment = (t: Tx, orderId: string, total: number) =>
  post(t, `pay:${orderId}`, orderId, { customer: -total, held: total });

export function settle(t: Tx, orderId: string, total: number) {
  const platform = Math.round(total * 0.15);
  return post(t, `settle:${orderId}`, orderId, { held: -total, restaurant: total - platform, platform });
}

/** The mock provider refunds at once. A real one would set refund_pending and wait for its webhook. */
export async function refundIfPaid(t: Tx, orderId: string): Promise<boolean> {
  const { rows: [p] } = await t.query(
    "UPDATE payments SET status = 'refunded', refunded_at = now() WHERE order_id = $1 AND status = 'succeeded' RETURNING amount", [orderId]);
  if (p) await post(t, `refund:${orderId}`, orderId, { held: -p.amount, customer: p.amount });
  return Boolean(p);
}
/** A second successful payment for the same order: take it in and send it straight back. */
export const recordExtraPayment = async (t: Tx, orderId: string, eventId: string, amount: number) => {
  await post(t, `pay-extra:${eventId}`, orderId, { customer: -amount, held: amount });
  await post(t, `refund-extra:${eventId}`, orderId, { held: -amount, customer: amount });
};
