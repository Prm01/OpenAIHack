/** The real roads of one neighbourhood (public/data/streets.json) as a graph, and the shortest way between two corners. */
let file = null;
export const loadRoads = () => (file ??= fetch('/data/streets.json').then((r) => { if (!r.ok) throw new Error('The street file did not load.'); return r.json(); }).catch((err) => { file = null; throw err; }));

/** Keeps only the roads inside `area` (metres from the centre) that are connected, so nobody drives out of the picture. */
export function roadGraph({ points, roads }, area) {
  const inside = ([x, y]) => x >= area.x1 && x <= area.x2 && y >= area.y1 && y <= area.y2;
  const next = points.map(() => []);
  for (const [a, b] of roads) if (inside(points[a]) && inside(points[b])) {
    const d = Math.hypot(points[a][0] - points[b][0], points[a][1] - points[b][1]);
    next[a].push([b, d]); next[b].push([a, d]);
  }
  let part = [];
  const seen = new Set();
  for (let s = 0; s < points.length; s++) {
    if (seen.has(s) || !next[s].length) continue;
    const group = [s];
    seen.add(s);
    for (let i = 0; i < group.length; i++) for (const [n] of next[group[i]]) if (!seen.has(n)) { seen.add(n); group.push(n); }
    if (group.length > part.length) part = group;
  }
  const at = (n) => ({ x: points[n][0], y: points[n][1], node: n });
  const corners = part.filter((n) => next[n].length > 2).map(at);

  // Dijkstra from the goal outwards. It gives the next step towards that goal from everywhere, so it is worth keeping.
  const known = new Map();
  function towards(goal) {
    if (known.has(goal)) return known.get(goal);
    const step = new Int32Array(points.length).fill(-1);
    const dist = new Float64Array(points.length).fill(Infinity);
    const heap = [[0, goal]];
    dist[goal] = 0;
    const swap = (i, j) => { [heap[i], heap[j]] = [heap[j], heap[i]]; };
    while (heap.length) {
      const [d, n] = heap[0];
      const end = heap.pop();
      if (heap.length) {
        heap[0] = end;
        for (let i = 0; ;) { let m = i; for (const c of [2 * i + 1, 2 * i + 2]) if (c < heap.length && heap[c][0] < heap[m][0]) m = c; if (m === i) break; swap(i, m); i = m; }
      }
      if (d > dist[n]) continue;
      for (const [to, length] of next[n]) if (d + length < dist[to]) {
        dist[to] = d + length; step[to] = n;
        heap.push([dist[to], to]);
        for (let i = heap.length - 1; i > 0;) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; swap(i, p); i = p; }
      }
    }
    if (known.size > 80) known.clear();
    known.set(goal, step);
    return step;
  }
  return {
    corners,
    nearest: (x, y) => corners.reduce((a, b) => (Math.hypot(b.x - x, b.y - y) < Math.hypot(a.x - x, a.y - y) ? b : a)),
    /** All points from one node to another, both included. */
    way(from, goal) {
      const step = towards(goal);
      const list = [at(from)];
      for (let n = from; n !== goal && step[n] !== -1;) { n = step[n]; list.push(at(n)); }
      return list;
    },
  };
}
