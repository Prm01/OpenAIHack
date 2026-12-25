import { randomUUID } from 'node:crypto';
import { buildApp, type App } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { sign } from '../src/payments/signature.js';

export interface Who { id: string; token: string }
export const SECRET = 'whsec_aiopen_r2_test';
export const boot = (over: Partial<ReturnType<typeof loadConfig>> = {}) => buildApp({ ...loadConfig(), ...over });
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Each test uses its own part of the map, so riders of parallel tests never meet. */
export const area = () => ({ lat: -60 + Math.random() * 120, lng: -170 + Math.random() * 340 });

export function client(app: App) {
  const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, who?: Who | null, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.http.inject({
      method, url, headers: { ...(who && { authorization: `Bearer ${who.token}` }), ...headers },
      ...(body !== undefined && { payload: body as object }),
    });
    return { status: res.statusCode, body: res.body ? res.json() : null, headers: res.headers };
  };
  const actors = async (n: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number }, near = area()) =>
    ({ near, ...(await call('POST', '/api/eval/actors', null, { restaurants: 1, customers: 1, ...n, near })).body }) as
      { near: { lat: number; lng: number }; riders: Who[]; restaurants: Who[]; customers: Who[] };
  const create = (customer: Who, restaurant: Who, key: string = randomUUID(), extra: object = {}) =>
    call('POST', '/api/orders', customer, { restaurant_id: restaurant.id, items: [{ name: 'Masala Dosa', quantity: 2 }], ...extra }, { 'idempotency-key': key });
  const webhook = (event: object, o: { secret?: string; t?: number; header?: string } = {}) => {
    const raw = JSON.stringify(event);
    const t = o.t ?? Math.floor(Date.now() / 1000);
    return call('POST', '/api/payments/webhook', null, raw,
      { 'content-type': 'application/json', 'x-signature': o.header ?? `t=${t},v1=${sign(o.secret ?? SECRET, t, raw)}` });
  };
  const paid = (order: { id: string; total: number }, id = `evt_${randomUUID()}`) =>
    webhook({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const status = (id: string, who: Who, s: string) => call('POST', `/api/orders/${id}/status`, who, { status: s });
  const ready = async (customer: Who, restaurant: Who): Promise<string> => {
    const { body } = await create(customer, restaurant);
    await paid(body);
    await status(body.id, restaurant, 'ACCEPTED');
    const r = await status(body.id, restaurant, 'READY');
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    return body.id;
  };
  const ping = (rider: Who, p: { lat: number; lng: number }, at?: string) =>
    call('POST', `/api/riders/${rider.id}/location`, rider, { lat: p.lat, lng: p.lng, ...(at && { at }) });
  const offers = async (rider: Who): Promise<{ offer_id: string; order_id: string }[]> =>
    (await call('GET', `/api/riders/${rider.id}/offers`, rider)).body.offers;
  const accept = (rider: Who, offerId: string) => call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, rider);
  const waitOffer = async (rider: Who, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
      const [o] = await offers(rider);
      if (o) return o;
    }
    throw new Error('no offer arrived');
  };
  return { call, actors, create, webhook, paid, status, ready, ping, offers, accept, waitOffer };
}
