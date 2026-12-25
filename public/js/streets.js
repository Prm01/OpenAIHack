import { h } from './ui.js';

// A small street map: square pictures of 256 pixels from a tile server, placed side by side. No map library.
const SIZE = 256;
const [NEAREST, FURTHEST] = [17, 11];

/** Where a point is on the flat world map, in pixels, at one zoom level (Web Mercator, as every tile server uses it). */
export const toWorld = ({ lat, lng }, z) => {
  const s = Math.sin((lat * Math.PI) / 180);
  return [((lng + 180) / 360) * SIZE * 2 ** z, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * SIZE * 2 ** z];
};
export const toPoint = ([x, y], z) => {
  const n = Math.PI * (1 - (2 * y) / (SIZE * 2 ** z));
  return { lat: (Math.atan(Math.sinh(n)) * 180) / Math.PI, lng: (x / (SIZE * 2 ** z)) * 360 - 180 };
};

/** The street pictures in a box. `onDraw` gets a function from a point to its x,y in the box, to put things on top. */
export function streetMap(tiles, onDraw, ...top) {
  const pictures = h('div', { class: 'tiles-layer', 'aria-hidden': 'true' });
  const credit = tiles && h('a', { class: 'map-credit', href: 'https://www.openstreetmap.org/copyright', target: '_blank', rel: 'noopener' }, '© OpenStreetMap contributors');
  const el = h('div', { class: 'streets' }, pictures, top, credit);
  const shown = new Map();
  let view = null;

  const box = () => [el.clientWidth, el.clientHeight];
  const corner = () => { const [w, ht] = box(); const [x, y] = toWorld(view, view.z); return [Math.round(x - w / 2), Math.round(y - ht / 2)]; };
  const at = (p) => { const [ox, oy] = corner(); const [x, y] = toWorld(p, view.z); return [x - ox, y - oy]; };

  function draw() {
    const [w, ht] = box();
    if (!view || !w) return;
    const [ox, oy] = corner();
    const wanted = new Set();
    for (let x = Math.floor(ox / SIZE); tiles && x * SIZE < ox + w; x++) {
      for (let y = Math.floor(oy / SIZE); y * SIZE < oy + ht; y++) {
        const key = `${view.z}/${x}/${y}`;
        wanted.add(key);
        if (!shown.has(key)) {
          const img = h('img', { alt: '', width: SIZE, height: SIZE, draggable: 'false', src: tiles.replace('{z}', view.z).replace('{x}', x).replace('{y}', y) });
          img.addEventListener('error', () => { img.hidden = true; }); // no picture: the route on a plain background still works
          shown.set(key, img);
          pictures.append(img);
        }
        shown.get(key).style.transform = `translate(${x * SIZE - ox}px, ${y * SIZE - oy}px)`;
      }
    }
    for (const [key, img] of shown) if (!wanted.has(key)) { img.remove(); shown.delete(key); }
    onDraw(at, w, ht);
  }
  new ResizeObserver(() => draw()).observe(el);

  return {
    el, at, draw,
    get view() { return view; },
    look(point, z = view?.z ?? 14) { view = { lat: point.lat, lng: point.lng, z: Math.min(NEAREST, Math.max(FURTHEST, z)) }; draw(); },
    /** The closest zoom at which all points are in the box. */
    fit(points, pad = 48) {
      const [w, ht] = box();
      if (!w) return false;
      for (let z = NEAREST; z >= 2; z--) {
        const all = points.map((p) => toWorld(p, z));
        const [xs, ys] = [all.map((p) => p[0]), all.map((p) => p[1])];
        const [x1, x2, y1, y2] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
        if ((x2 - x1 > w - 2 * pad || y2 - y1 > ht - 2 * pad) && z > 2) continue;
        view = { ...toPoint([(x1 + x2) / 2, (y1 + y2) / 2], z), z };
        draw();
        return true;
      }
      return false;
    },
    move(dx, dy) { const [x, y] = toWorld(view, view.z); this.look(toPoint([x + dx, y + dy], view.z)); },
  };
}

/** Restaurant, home and the moving rider on the streets. */
export function routeMap(tiles) {
  const line = (c) => h('line', { class: c });
  const [leg, next] = [line('road'), line('next')];
  const [shop, home] = [h('circle', { class: 'pin', r: 8 }), h('circle', { class: 'pin', r: 8 })];
  const dot = h('g', { class: 'mover' }, h('circle', { class: 'dot', r: 21 }), h('image', { href: '/img/scooter.webp', x: -18, y: -18, width: 36, height: 36 }));
  const label = (t) => h('text', { 'text-anchor': 'middle' }, t);
  const [shopText, homeText, note, title] = [label('Restaurant'), label('Home'), label(''), h('title')];
  const svg = h('svg', { class: 'route', role: 'img' }, title, leg, next, shop, home, dot, shopText, homeText, note);
  const set = (n, o) => { for (const [k, v] of Object.entries(o)) n.setAttribute(k, v); };
  let now = null;
  const map = streetMap(tiles, (at) => {
    const [a, b] = [at(now.from), at(now.to)];
    set(leg, { x1: a[0], y1: a[1], x2: b[0], y2: b[1] });
    set(shop, { cx: a[0], cy: a[1] });
    set(home, { cx: b[0], cy: b[1] });
    // The upper pin has its name above and the lower one below, so the route never crosses a name.
    const up = a[1] < b[1];
    set(shopText, { x: a[0], y: a[1] + (up ? -16 : 26) });
    set(homeText, { x: b[0], y: b[1] + (up ? 26 : -16) });
    for (const x of [dot, next, note]) x.style.display = now.rider ? '' : 'none';
    if (!now.rider) return;
    const [r, target] = [at(now.rider), now.collecting ? a : b];
    set(next, { x1: r[0], y1: r[1], x2: target[0], y2: target[1] });
    dot.style.transform = `translate(${r[0]}px, ${r[1]}px)`;
    note.textContent = now.note ?? '';
    const half = note.textContent.length * 4 + 8; // about half its width, so it stays inside the box
    set(note, { x: Math.max(half, Math.min(map.el.clientWidth - half, r[0])), y: r[1] - 30 });
  }, svg);
  const inside = (p) => { const [x, y] = map.at(p); return x > 20 && y > 20 && x < map.el.clientWidth - 20 && y < map.el.clientHeight - 20; };
  map.el.update = (state) => {
    now = state;
    svg.classList.toggle('stale', Boolean(state.rider && !state.live));
    title.textContent = !state.rider ? 'The restaurant and your home' : state.collecting ? 'The rider is going to the restaurant' : 'The rider is going to the customer';
    // The view stays still while the rider crosses it, and moves only when somebody would leave it.
    const points = [state.from, state.to, state.rider].filter(Boolean);
    if (!map.view || !points.every(inside)) map.fit(points); else map.draw();
  };
  // Shown for the first time, or turned to landscape: fit again for the new size.
  let width = 0;
  new ResizeObserver(() => { if (now && map.el.clientWidth !== width) { width = map.el.clientWidth; map.fit([now.from, now.to, now.rider].filter(Boolean)); } }).observe(map.el);
  return map.el;
}

/** Many riders on the streets, for ops. A filled circle carries an order, a ring is free. */
export function ridersMap(tiles) {
  const svg = h('svg', { class: 'route', role: 'img' });
  let riders = [];
  let width = 0;
  const map = streetMap(tiles, (at) => {
    svg.replaceChildren(h('title', null, `${riders.length} riders on the map`), ...riders.map((r) => {
      const [cx, cy] = at(r);
      return h('circle', { cx, cy, r: 9, class: r.active_orders ? 'busy' : 'free' }, h('title', null, `${r.name}: ${r.active_orders} of ${r.capacity} orders`));
    }));
  }, svg);
  const fit = () => { if (riders.length > 1) map.fit(riders); else if (riders.length) map.look(riders[0], 14); };
  new ResizeObserver(() => { if (map.el.clientWidth !== width) { width = map.el.clientWidth; fit(); } }).observe(map.el);
  const inside = (r) => { const [x, y] = map.at(r); return x > 10 && y > 10 && x < map.el.clientWidth - 10 && y < map.el.clientHeight - 10; };
  // The view moves only when a rider would leave it.
  map.el.update = (list) => { riders = list; if (!map.view || !riders.every(inside)) fit(); else map.draw(); };
  return map.el;
}

/** Choose a place: the pin stays in the middle and the map moves under it. */
export function placePicker(tiles, start) {
  const pin = h('span', { class: 'place-pin', 'aria-hidden': 'true' });
  const zoom = (by, text, name) => h('button', { type: 'button', 'aria-label': name, onclick: () => map.look(map.view, map.view.z + by) }, text);
  const map = streetMap(tiles, () => {}, pin, h('div', { class: 'zoom' }, zoom(1, '+', 'Zoom in'), zoom(-1, '−', 'Zoom out')));
  const el = map.el;
  el.classList.add('picker');
  el.tabIndex = 0;
  el.setAttribute('role', 'application');
  el.setAttribute('aria-label', 'Map. Drag it, or use the arrow keys, until the pin is at your door.');
  let last = null;
  el.addEventListener('pointerdown', (e) => { if (!e.target.closest('button, a')) { last = [e.clientX, e.clientY]; el.setPointerCapture(e.pointerId); } });
  el.addEventListener('pointermove', (e) => { if (last) { map.move(last[0] - e.clientX, last[1] - e.clientY); last = [e.clientX, e.clientY]; } });
  for (const t of ['pointerup', 'pointercancel']) el.addEventListener(t, () => { last = null; });
  el.addEventListener('keydown', (e) => {
    const by = { ArrowLeft: [-40, 0], ArrowRight: [40, 0], ArrowUp: [0, -40], ArrowDown: [0, 40] }[e.key];
    if (by && e.target === el) { e.preventDefault(); map.move(...by); }
  });
  map.look(start, 15);
  return { el, look: (p) => map.look(p, 16), get point() { const { lat, lng } = map.view; return { lat: +lat.toFixed(6), lng: +lng.toFixed(6) }; } };
}
