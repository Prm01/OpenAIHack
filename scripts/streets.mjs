/**
 * Makes public/data/streets.json: the roads the riders of the live city drive on. Run it only to change the area.
 *   node scripts/streets.mjs
 * Data © OpenStreetMap contributors, ODbL. The map on the page shows this credit.
 */
import { writeFile } from 'node:fs/promises';

const centre = { lat: 12.9735, lng: 77.6405 };
const [HALF_X, HALF_Y] = [1750, 1100]; // metres
const kLat = 111_320, kLng = kLat * Math.cos((centre.lat * Math.PI) / 180);
const box = [centre.lat - HALF_Y / kLat, centre.lng - HALF_X / kLng, centre.lat + HALF_Y / kLat, centre.lng + HALF_X / kLng].map((v) => v.toFixed(5)).join(',');
const query = `[out:json][timeout:60];way[highway~"^(primary|secondary|tertiary|unclassified|residential|living_street|primary_link|secondary_link|tertiary_link)$"](${box});out body;>;out skel qt;`;

// Public servers with the same data. The next one is asked when one is down.
const SERVERS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
let res = null;
for (const url of SERVERS) {
  res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(40_000), headers: { 'user-agent': 'street-file-builder/1.0', accept: 'application/json' }, body: new URLSearchParams({ data: query }) }).catch(() => null);
  if (res?.ok) break;
  console.log(`${url}: ${res?.status ?? 'no answer'}`);
}
if (!res?.ok) throw new Error('No server answered. Try again later.');
const { elements } = await res.json();
const place = new Map(elements.filter((e) => e.type === 'node').map((n) => [n.id, [Math.round((n.lon - centre.lng) * kLng), Math.round((n.lat - centre.lat) * kLat)]]));
const inside = (id) => { const [x, y] = place.get(id); return Math.abs(x) <= HALF_X && Math.abs(y) <= HALF_Y; };

const next = new Map();
const wide = new Set();
const link = (a, b) => { if (!next.has(a)) next.set(a, new Set()); next.get(a).add(b); };
for (const way of elements.filter((e) => e.type === 'way')) for (let i = 1; i < way.nodes.length; i++) {
  const [a, b] = [way.nodes[i - 1], way.nodes[i]];
  if (a === b || !inside(a) || !inside(b)) continue;
  link(a, b); link(b, a);
  if (/primary|secondary|tertiary/.test(way.tags.highway)) wide.add(`${a} ${b}`).add(`${b} ${a}`);
}
// Keep the largest connected part, so there is a way from every corner to every other.
let best = [];
const seen = new Set();
for (const start of next.keys()) {
  if (seen.has(start)) continue;
  const part = [start];
  seen.add(start);
  for (let i = 0; i < part.length; i++) for (const n of next.get(part[i])) if (!seen.has(n)) { seen.add(n); part.push(n); }
  if (part.length > best.length) best = part;
}
const index = new Map(best.map((id, i) => [id, i]));
const roads = [];
for (const a of best) for (const b of next.get(a)) if (index.get(a) < index.get(b)) roads.push([index.get(a), index.get(b), wide.has(`${a} ${b}`) ? 1 : 0]);
await writeFile(new URL('../public/data/streets.json', import.meta.url), JSON.stringify({ credit: '© OpenStreetMap contributors, ODbL', centre, points: best.map((id) => place.get(id)), roads }));
console.log(`${best.length} points, ${roads.length} road pieces`);
