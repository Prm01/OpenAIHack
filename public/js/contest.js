import { request, wait, why } from './sim.js';
import { h, plural, toast } from './ui.js';

const PAD = { l: 44, r: 12, t: 12, b: 28 };
const SERIES = [['cooked', 'Cooked'], ['assigned', 'Has a rider'], ['delivered', 'Delivered']];

/** The load test the brief describes, run on the server. Everybody who opens the page follows the same run. */
export function contestTest(signal) {
  const start = h('button', { type: 'button', class: 'main', onclick: begin }, 'Start the test');
  const status = h('p', { class: 'contest-status num', role: 'status' });
  const plot = h('div', { class: 'contest-plot' });
  const crew = h('div', { class: 'crew-box' });
  const verdict = h('div', { class: 'verdict' });
  let run = null;
  let at = null; // the second under the pointer, or null for now
  let latest = 0;
  let [W, H] = [960, 300]; // follows the real width, so the text keeps its size on a phone

  async function begin() {
    start.disabled = true;
    const r = await request('POST', '/api/eval/load-test');
    if (r.status !== 202 && r.status !== 409) { toast(why(r)); start.disabled = false; return; }
    await read();
  }
  async function read() {
    const n = ++latest;
    const r = await request('GET', '/api/eval/load-test');
    if (n !== latest || signal.aborted) return;
    if (r.status === 200) { run = r.body.run; draw(); } else status.textContent = `${why(r)} Trying again.`;
  }

  const total = () => run?.orders ?? 300;
  const span = () => Math.max(run?.seconds ?? 120, run?.progress.at(-1)?.t ?? 0);
  const x = (t) => PAD.l + (t / span()) * (W - PAD.l - PAD.r);
  const y = (n) => H - PAD.b - (n / total()) * (H - PAD.t - PAD.b);
  const path = (key) => run.progress.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)} ${y(p[key]).toFixed(1)}`).join('');

  function chart() {
    W = plot.clientWidth || W;
    H = W < 500 ? 220 : 300;
    const p = run?.progress ?? [];
    const step = total() >= 300 ? 100 : Math.ceil(total() / 3);
    const ticks = []; for (let n = 0; n <= total(); n += step) ticks.push(n);
    const mark = p[at] ?? null;
    const svg = h('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': p.length ? `After ${p.at(-1).t} seconds: ${SERIES.map(([k, n]) => `${n} ${p.at(-1)[k]}`).join(', ')}, of ${total()} orders` : 'The chart is empty until the test starts' },
      ticks.map((n) => [h('line', { class: 'grid', x1: PAD.l, x2: W - PAD.r, y1: y(n), y2: y(n) }), h('text', { x: PAD.l - 8, y: y(n) + 4, 'text-anchor': 'end' }, n)]),
      [0, 30, 60, 90, 120, 150, 180, 210].filter((t) => t <= span() && (W >= 500 || t % 60 === 0)).map((t) => h('text', { x: x(t), y: H - 6, 'text-anchor': !t ? 'start' : x(t) > W - 30 ? 'end' : 'middle' }, `${t} s`)),
      p.length > 1 && [h('path', { class: 'area', d: `${path('cooked')}L${x(p.at(-1).t)} ${y(0)}L${x(p[0].t)} ${y(0)}Z` }), SERIES.map(([k]) => h('path', { class: `curve ${k}`, d: path(k) }))],
      mark && [h('line', { class: 'cross', x1: x(mark.t), x2: x(mark.t), y1: PAD.t, y2: H - PAD.b }), SERIES.map(([k]) => h('circle', { class: `spot ${k}`, cx: x(mark.t), cy: y(mark[k]), r: 5 }))]);
    const seek = (ev) => {
      if (!run?.progress.length) return;
      const box = svg.getBoundingClientRect();
      const t = (((ev.clientX - box.left) / box.width) * W - PAD.l) / (W - PAD.l - PAD.r) * span();
      at = run.progress.reduce((best, q, i) => (Math.abs(q.t - t) < Math.abs(run.progress[best].t - t) ? i : best), 0);
      draw();
    };
    plot.onpointermove = seek;
    plot.onpointerdown = seek;
    plot.onpointerleave = () => { at = null; draw(); };
    const now = mark ?? p.at(-1);
    return [h('ul', { class: 'key' }, SERIES.map(([k, name]) => h('li', null, h('i', { class: k }), name, h('b', { class: 'num' }, now?.[k] ?? 0))),
      h('li', { class: 'soft num' }, now ? `at ${now.t} s` : '')), svg];
  }

  function riders() {
    const p = run?.progress ?? [];
    // When the run is over everybody is free again, so show its busiest second.
    const work = (q) => [...q.loads].filter((n) => n > 0).length;
    const now = p[at] ?? (run?.state === 'running' ? p.at(-1) : p.reduce((best, q) => (best && work(best) >= work(q) ? best : q), undefined));
    const loads = [...(now?.loads ?? '0'.repeat(run?.riders ?? 100))].map(Number);
    const busy = loads.filter(Boolean).length;
    const most = Math.max(...loads);
    return [h('div', { class: 'crew', role: 'img', 'aria-label': `${busy} of ${loads.length} riders carry an order. The most one rider has is ${most}.` },
      loads.map((n) => h('i', { class: n > 2 ? 'n3' : `n${n}` }))),
    h('p', { class: 'num' }, `${now && run.state !== 'running' && at == null ? `Busiest moment, at ${now.t} s: ` : ''}${busy} of ${loads.length} riders carry an order. Most for one rider: ${most}. The limit is 2.`),
    h('ul', { class: 'key small' }, [['n0', 'Free'], ['n1', '1 order'], ['n2', '2 orders'], ['n3', 'Over the limit']].map(([c, t]) => h('li', null, h('i', { class: `cell ${c}` }), t)))];
  }

  function result() {
    if (!run || run.state === 'running') return [];
    if (!run.report) return [h('p', { class: 'notice' }, `The test stopped early. ${run.error ?? ''}`)];
    const { report: r, audit: a } = run;
    const line = (good, text) => h('li', { class: good ? 'yes' : 'no' }, h('span', null, !good && h('b', null, 'Failed: '), text));
    const big = (n, text) => h('div', null, h('dd', { class: 'num' }, n), h('dt', null, text));
    return [
      h('dl', { class: 'verdict-numbers' }, big(a.orders_with_two_riders, 'orders given to two riders'), big(`${r.delivered}/${r.orders}`, 'orders delivered'),
        r.wait_seconds && big(`${r.wait_seconds.median} s`, `to find a rider, middle value. 95% within ${r.wait_seconds.p95} s`)),
      h('div', { class: 'stack' }, h('h3', null, 'What PostgreSQL recorded'), h('ul', { class: 'proof-lines' },
        line(!a.orders_with_two_riders, `${a.orders_checked} orders checked, ${a.orders_with_two_riders} with two riders`),
        line(!a.riders_over_capacity, `Most orders one rider had at once: ${a.most_orders_at_once}. The limit is ${r.capacity}`),
        line(!a.payments_counted_twice, `Every payment was sent twice, ${a.payments_counted_twice} counted twice`),
        line(!a.ledger_sum, `All money entries add up to ${a.ledger_sum}`),
        r.problems.map((p) => line(false, p))),
      h('p', { class: 'soft num' }, `${r.api_calls.toLocaleString('en-IN')} API calls in ${r.took_seconds} s. ${plural(r.offers_ignored, 'offer')} ignored on purpose. The longest wait was ${r.wait_seconds?.longest} s, because each rider who does not answer costs 30 seconds.`)),
      h('details', { 'data-k': 'table' }, h('summary', null, 'The numbers as a table'), h('table', null,
        h('thead', null, h('tr', null, ['Second', ...SERIES.map(([, n]) => n)].map((t) => h('th', { scope: 'col' }, t)))),
        h('tbody', null, run.progress.filter((p, i, all) => p.t % 15 === 0 || i === all.length - 1).map((p) => h('tr', null, [p.t, p.cooked, p.assigned, p.delivered].map((n) => h('td', { class: 'num' }, n)))))))];
  }

  let shown = '';
  function draw() {
    plot.replaceChildren(...chart().flat());
    crew.replaceChildren(...riders());
    const now = `${run?.started_at} ${run?.state}`;
    if (now !== shown) { shown = now; verdict.replaceChildren(...result()); }
    const busy = run?.state === 'running';
    start.disabled = busy;
    start.textContent = busy ? 'Running' : run ? 'Run it again' : 'Start the test';
    const t = run?.progress.at(-1)?.t ?? 0;
    status.textContent = busy ? (t < run.seconds ? `${t} of ${run.seconds} s` : 'Last deliveries') : run ? (run.state === 'done' ? 'Passed' : 'Failed') : 'About 3 minutes, with the last deliveries';
    verdict.dataset.state = run?.state ?? '';
  }

  new ResizeObserver(() => { if ((plot.clientWidth || W) !== W) draw(); }).observe(plot);
  draw();
  void (async () => { while (!signal.aborted) { await read(); await wait(run?.state === 'running' ? 1000 : 5000); } })();
  return h('section', { class: 'contest' },
    h('div', { class: 'contest-head' }, h('h2', null, '300 orders, 100 riders, 2 minutes'),
      h('p', { class: 'soft' }, 'The main test of the brief. It runs on this server over the public API. Then a second program reads the database and counts again.'),
      h('div', { class: 'actions' }, start, status)),
    plot, crew, verdict);
}
