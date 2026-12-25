/** Runs one order slowly and prints a link to watch it live. Needs EVAL_MODE=true on the server. */
import { createHmac, randomUUID } from 'node:crypto';

const URL_ = process.env.BASE_URL ?? 'http://127.0.0.1:3000';
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const call = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<any> => {
  const res = await fetch(URL_ + path, {
    method, headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${json.detail}`);
  return json;
};
const near = { lat: 12.9716 + Math.random() * 0.1, lng: 77.5946 + Math.random() * 0.1 };
const { riders: [rider], restaurants: [shop], customers: [customer] } =
  await call('POST', '/api/eval/actors', undefined, { riders: 1, restaurants: 1, customers: 1, near });
const home = { lat: near.lat + 0.018, lng: near.lng + 0.022 };
let at = { lat: near.lat - 0.006, lng: near.lng + 0.012 };
const ping = () => call('POST', `/api/riders/${rider.id}/location`, rider.token, at);
const ride = async (to: typeof at, steps: number) => {
  const from = at;
  for (let i = 1; i <= steps; i++) {
    at = { lat: from.lat + ((to.lat - from.lat) * i) / steps, lng: from.lng + ((to.lng - from.lng) * i) / steps };
    await ping();
    await sleep(1);
  }
};
const status = (who: any, s: string) => call('POST', `/api/orders/${order.id}/status`, who.token, { status: s }).then(() => console.log(s));

const order = await call('POST', '/api/orders', customer.token,
  { restaurant_id: shop.id, items: [{ name: 'Margherita Pizza', quantity: 1 }, { name: 'Masala Dosa', quantity: 2 }], dropoff: home }, { 'idempotency-key': randomUUID() });
console.log(`Watch it: ${URL_}/#order=${order.id}&token=${customer.token}\n`);
await sleep(Number(process.env.DEMO_WAIT ?? 8));
const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
const t = Math.floor(Date.now() / 1000);
await call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}` });
console.log('PAID');
await sleep(3);
await status(shop, 'ACCEPTED');
await sleep(4);
await ping();
await status(shop, 'READY');
let offer: any;
while (!offer) { await sleep(0.5); [offer] = (await call('GET', `/api/riders/${rider.id}/offers`, rider.token)).offers; }
await sleep(2);
await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
console.log('RIDER ACCEPTED');
await ride(near, 10);
await status(rider, 'PICKED_UP');
await ride(home, 20);
await status(rider, 'DELIVERED');
