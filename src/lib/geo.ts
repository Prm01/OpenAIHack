export interface Point { lat: number; lng: number }

const rad = (d: number) => (d * Math.PI) / 180;
export function distanceM(a: Point, b: Point): number {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12_742_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Moves a point by metres north and east. Good enough inside one city. */
export function offset(p: Point, northM: number, eastM: number): Point {
  return {
    lat: p.lat + northM / 111_320,
    lng: p.lng + eastM / (111_320 * Math.max(0.01, Math.cos(rad(p.lat)))),
  };
}
