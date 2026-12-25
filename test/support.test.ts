import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { boot, client } from './helpers.js';

/** Stands in for the Claude API: asks for a tool, then gives the reply under test. */
let fake: Server;
let reply: { text: string; status: string } | 'fail';
let useTool = true;
const requests: any[] = [];
let app: App;
let c: ReturnType<typeof client>;

beforeAll(async () => {
  fake = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; }).on('end', () => {
      const body = JSON.parse(raw);
      requests.push(body);
      res.setHeader('content-type', 'application/json');
      if (reply === 'fail') { res.statusCode = 400; res.end('{"type":"error","error":{"type":"invalid_request_error","message":"no"}}'); return; }
      const first = body.messages.length === 1 && useTool;
      res.end(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: body.model, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: first ? 'tool_use' : 'end_turn',
        content: first ? [{ type: 'tool_use', id: 'toolu_1', name: 'get_order_status', input: {} }] : [{ type: 'text', text: JSON.stringify(reply) }],
      }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  app = await boot();
  c = client(app);
});
afterAll(async () => { await app.close(); fake.close(); });

async function ask(r: typeof reply) {
  reply = r;
  requests.length = 0;
  const a = await c.actors({});
  const { body: o } = await c.create(a.customers[0]!, a.restaurants[0]!);
  return (await c.call('POST', '/api/support/ask', a.customers[0], { order_id: o.id, question: 'Where is my order?' })).body;
}

it('sends the model real tool data and uses a true answer', async () => {
  const a = await ask({ text: 'Your order is placed and waiting for payment.', status: 'PLACED' });
  expect(a).toMatchObject({ source: 'claude', answer: 'Your order is placed and waiting for payment.', tools_used: ['get_order_status'] });
  const result = requests[1].messages.at(-1).content[0];
  expect(result.type).toBe('tool_result');
  expect(JSON.stringify(result.content)).toContain('PLACED');
});
it.each([
  ['a wrong status', { text: 'All good.', status: 'DELIVERED' }],
  ['a lie in the text', { text: 'It has been delivered.', status: 'PLACED' }],
  ['an invented time', { text: 'It arrives in 3 minutes.', status: 'PLACED' }],
  ['a model error', 'fail' as const],
])('replaces %s with the template', async (_name, r) => {
  const a = await ask(r);
  expect(a).toMatchObject({ source: 'template', status: 'PLACED' });
  expect(a.answer).toContain('not received the payment');
});
it('does not trust an answer given without a tool call', async () => {
  useTool = false;
  expect((await ask({ text: 'Your order is placed.', status: 'PLACED' })).source).toBe('template');
  useTool = true;
});
