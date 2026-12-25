import { loadRoads, roadGraph } from './roads.js';
import { createCity } from './sim.js';
import { streetMap, toPoint, toWorld } from './streets.js';
import { h } from './ui.js';

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const picture = (file) => { const i = new Image(); i.src = `/img/${file}.webp`; return i; };
const [LIMIT_X, LIMIT_Y] = [1650, 1000]; // the street file ends a little further out

/**
 * The simulated city, drawn on real streets. `region(width, height)` says which part of the box the city may use.
 * Its orders are real API calls. On the server each visitor's city lies in an empty place of its own, so two visitors never share riders.
 */
export function cityMap({ tiles, label, region = (w, ht) => [30, 34, w - 30, ht - 44], onLog = () => {}, onChange = () => {}, ...size }) {
  const canvas = h('canvas', { class: 'city', role: 'img', 'aria-label': label });
  const ground = h('canvas', { class: 'city', 'aria-hidden': 'true' });
  const map = streetMap(tiles, () => {}, canvas, !tiles && h('a', { class: 'map-credit', href: 'https://www.openstreetmap.org/copyright', target: '_blank', rel: 'noopener' }, '© OpenStreetMap contributors'));
  const el = map.el;
  el.classList.add('city-view');
  el.prepend(ground); // the roads as plain lines: seen while the pictures load, or when they do not come
  const life = new AbortController();
  const ctx = canvas.getContext('2d');
  const photos = {};
  const scooter = picture('scooter');
  let W = 0, H = 0, scale = 1, origin = [0, 0], ink = {};
  let roads = null, area = null, city = null, opening = null, seen = true;
  const at = (p) => [origin[0] + p.x * scale, origin[1] - p.y * scale];
  const metresPerPixel = (z) => (156_543.034 * Math.cos((roads.centre.lat * Math.PI) / 180)) / 2 ** z;

  /** Finds the closest zoom that shows the whole city in its region, and paints what does not move. */
  function place() {
    [W, H] = [el.clientWidth, el.clientHeight];
    if (!roads || !W || !H) return;
    const [x1, y1, x2, y2] = region(W, H);
    if (!area) {
      const m = metresPerPixel(W < 760 ? 15 : 16);
      const [a, b] = [Math.min(LIMIT_X, ((x2 - x1) / 2) * m), Math.min(LIMIT_Y, ((y2 - y1) / 2) * m)];
      area = { x1: -a, x2: a, y1: -b, y2: b };
    }
    let z = 16;
    while (z > 12 && (2 * area.x2 > (x2 - x1) * metresPerPixel(z) * 1.03 || 2 * area.y2 > (y2 - y1) * metresPerPixel(z) * 1.03)) z--;
    scale = 1 / metresPerPixel(z);
    origin = [(x1 + x2) / 2, (y1 + y2) / 2];
    const [wx, wy] = toWorld(roads.centre, z);
    map.look(toPoint([wx + W / 2 - origin[0], wy + H / 2 - origin[1]], z), z);

    const dpr = Math.min(2, devicePixelRatio || 1);
    for (const c of [canvas, ground]) { c.width = W * dpr; c.height = H * dpr; c.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0); }
    ink = Object.fromEntries(['street', 'ink', 'card', 'accent', 'on-accent', 'bg'].map((k) => [k, css(`--${k}`)]));
    const g = ground.getContext('2d');
    g.strokeStyle = ink.street;
    g.lineCap = 'round';
    for (const wide of [0, 1]) {
      g.lineWidth = wide ? 7 : 4;
      g.beginPath();
      for (const [a, b, w] of roads.roads) if (w === wide) { const [p, q] = [roads.points[a], roads.points[b]]; g.moveTo(...at({ x: p[0], y: p[1] })); g.lineTo(...at({ x: q[0], y: q[1] })); }
      g.stroke();
    }
    draw();
  }

  const disc = (x, y, r, fill, stroke, width = 2) => { ctx.beginPath(); ctx.arc(x, y, r, 0, 7); if (fill) { ctx.fillStyle = fill; ctx.fill(); } if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = width; ctx.stroke(); } };
  function round(img, x, y, r) {
    if (!img.complete || !img.naturalWidth) return;
    ctx.save(); ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.clip(); ctx.drawImage(img, x - r, y - r, 2 * r, 2 * r); ctx.restore();
  }
  function words(text, x, y, size = 13, weight = 650) {
    ctx.font = `${weight} ${size}px Geist, system-ui, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round'; ctx.lineWidth = 5; ctx.strokeStyle = ink.bg; ctx.strokeText(text, x, y);
    ctx.fillStyle = ink.ink; ctx.fillText(text, x, y);
  }
  function line(points, color, width, dash = []) {
    ctx.beginPath(); points.forEach((p, i) => (i ? ctx.lineTo(...p) : ctx.moveTo(...p)));
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.setLineDash(dash); ctx.stroke(); ctx.setLineDash([]);
  }

  function draw() {
    if (!W || !city) return;
    const small = W < 600;
    const [kr, rr] = small ? [15, 13] : [23, 17];
    ctx.clearRect(0, 0, W, H);
    for (const r of city.riders) {
      const way = city.path(r);
      if (way) {
        const points = [at(r), ...way.points.map(at)];
        line(points, ink.bg, small ? 6 : 8);
        line(points, ink.accent, small ? 3 : 4, way.o.status === 'PICKED_UP' ? [] : [1, 8]);
      }
      if (r.offer) line([at(r.offer.order.kitchen), at(r)], ink.ink, 2, [6, 6]);
    }
    for (const o of city.orders.values()) {
      const [x, y] = at(o.home);
      const done = o.status === 'DELIVERED';
      const s = small ? 6 : 8;
      ctx.beginPath(); ctx.roundRect(x - s, y - s, 2 * s, 2 * s, 3);
      ctx.fillStyle = done || o.status === 'PICKED_UP' ? ink.accent : ink.card; ctx.fill(); ctx.strokeStyle = ink.ink; ctx.lineWidth = 2; ctx.stroke();
      if (done && o.doneAt) { const t = Math.min(1, (Date.now() - o.doneAt) / 900); ctx.globalAlpha = 1 - t; disc(x, y, s + t * 26, null, ink.accent, 3); ctx.globalAlpha = 1; }
      if (o === city.followed) words('This customer', Math.max(48, Math.min(W - 48, x)), y + s + 13, 12);
    }
    for (const k of city.kitchens) {
      const [x, y] = at(k);
      const open = [...city.orders.values()].filter((o) => o.kitchen === k && ['ACCEPTED', 'READY'].includes(o.status)).length;
      disc(x, y, kr + 3, ink.card, ink.ink, 2);
      round(photos[k.photo] ??= picture(k.photo), x, y, kr);
      words(k.name, x, y + kr + 14, small ? 12 : 14);
      if (open) { disc(x + kr, y - kr, 10, ink.ink); ctx.font = '700 12px Geist, system-ui'; ctx.fillStyle = ink.bg; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(open, x + kr, y - kr + 0.5); }
    }
    for (const r of city.riders) {
      const [x, y] = at(r);
      ctx.globalAlpha = r.off ? 0.45 : 1;
      disc(x, y, rr, r.tasks.length ? ink.accent : ink.card, ink.ink, 2);
      round(scooter, x, y, rr - 4);
      ctx.globalAlpha = 1;
      const [bx, by] = [x + rr * 0.8, y - rr * 0.8];
      disc(bx, by, 8, ink.bg, ink.ink, 1.5);
      ctx.font = '700 11px Geist, system-ui'; ctx.fillStyle = ink.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(r.n, bx, by + 0.5);
      if (r.off) words('Offline', x, y + rr + 11, 12);
      if (r.offer?.ignored) {
        const left = Math.max(0, r.offer.until - Date.now()) / 30_000;
        ctx.beginPath(); ctx.arc(x, y, rr + 6, -Math.PI / 2, -Math.PI / 2 + left * 2 * Math.PI); ctx.strokeStyle = ink.accent; ctx.lineWidth = 4; ctx.stroke();
        words(`${Math.ceil(left * 30)} s`, x, y + rr + 16, 13, 700);
      }
    }
    if (city.verdict) reasons(rr, small);
  }

  /** Boxes above the riders: why this one was chosen, and why the others were not. A box that finds no free space is left out. */
  function reasons(rr, small) {
    const { order, notes, at: since } = city.verdict;
    const taken = [];
    // Later only the chosen rider keeps the box, so the map stays readable.
    for (const n of [...notes].sort((a, b) => b.won - a.won).slice(0, order.status === 'READY' || Date.now() - since < 7000 ? (small ? 3 : 5) : 1)) {
      const r = city.riders.find((x) => x.id === n.id);
      if (!r) continue;
      const [x, y] = at(r);
      ctx.font = '700 13px Geist, system-ui, sans-serif';
      const w1 = ctx.measureText(n.title).width;
      ctx.font = '500 13px Geist, system-ui, sans-serif';
      const [w, ht] = [Math.max(w1, ctx.measureText(n.text).width) + 20, 44];
      const spots = [[x - w / 2, y - rr - 12 - ht], [x + rr + 14, y - ht / 2], [x - rr - 14 - w, y - ht / 2], [x - w / 2, y + rr + 12]];
      const spot = spots.map(([a, b]) => [Math.max(6, Math.min(W - w - 6, a)), Math.max(6, Math.min(H - ht - 6, b))])
        .find(([a, b]) => !taken.some((t) => a < t[2] + 4 && a + w + 4 > t[0] && b < t[3] + 4 && b + ht + 4 > t[1])) ?? (n.won ? spots[0] : null);
      if (!spot) continue;
      const [bx, by] = spot;
      taken.push([bx, by, bx + w, by + ht]);
      line([[x, y], [bx + w / 2, by + ht / 2]], ink.ink, 1.5);
      disc(x, y, rr, r.tasks.length ? ink.accent : ink.card, ink.ink, 2); round(scooter, x, y, rr - 4);
      ctx.beginPath(); ctx.roundRect(bx, by, w, ht, 8);
      ctx.fillStyle = n.won ? ink.accent : ink.card; ctx.fill(); ctx.strokeStyle = n.won ? ink.accent : ink.ink; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.fillStyle = n.won ? ink['on-accent'] : ink.ink; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.font = '700 13px Geist, system-ui, sans-serif'; ctx.fillText(n.title, bx + 10, by + 14);
      ctx.font = '500 13px Geist, system-ui, sans-serif'; ctx.fillText(n.text, bx + 10, by + 31);
    }
  }

  let last = performance.now();
  function frame(now) {
    if (life.signal.aborted) return;
    if (seen && city) { city.step((now - last) / 1000); draw(); }
    last = now;
    requestAnimationFrame(frame);
  }
  const sizes = new ResizeObserver(place);
  sizes.observe(el);
  const theme = matchMedia('(prefers-color-scheme: dark)');
  theme.addEventListener('change', place);
  // Scrolled out of view: nothing is drawn and nothing is sent.
  const eye = new IntersectionObserver(([e]) => { seen = e.isIntersecting; if (city) city.paused = !seen; });
  eye.observe(el);
  requestAnimationFrame(frame);

  async function open() {
    roads ??= await loadRoads();
    if (!city) {
      place();
      if (!area) throw new Error('The map has no size yet.');
      city = createCity({ graph: roadGraph(roads, area), area, onLog, onChange, ...size });
    }
    if (!life.signal.aborted) await city.start();
    if (life.signal.aborted) city.stop();
  }
  return {
    el,
    get city() { return city; },
    start: () => (opening ??= open().finally(() => { opening = null; })),
    stop() { life.abort(); city?.stop(); sizes.disconnect(); eye.disconnect(); theme.removeEventListener('change', place); },
  };
}

/** The middle time from "food is cooked" to "a rider is asked", as text. */
export function findTime(stats) {
  const all = [...stats.find].sort((a, b) => a - b);
  return all.length ? `${all[Math.floor(all.length / 2)].toFixed(1)} s` : '-';
}
