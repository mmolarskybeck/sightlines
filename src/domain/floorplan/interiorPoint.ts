import { isPointInPolygon, type Point } from "../geometry/polygon";

// A point strictly inside the polygon and outside every hole/exclusion, or null
// when the exclusions cover it. Used as a room anchor, so it must survive concave
// shapes where the centroid falls outside, and avoid other rooms that overlap.
export function findInteriorPoint(polygon: Point[], holes: Point[][] = []): Point | null {
  const inside = (p: Point): boolean =>
    isPointInPolygon(p, polygon) && !holes.some((h) => isPointInPolygon(p, h));

  const centroid = areaCentroid(polygon);
  if (centroid && inside(centroid)) return centroid;

  // Mid-slab scanlines between every distinct vertex y cannot graze a vertex, so
  // a thin strip between exclusions is still found. Every gap between consecutive
  // crossings is tested on its own (not paired by parity): exclusions may be
  // real holes OR other rooms that merely overlap this one.
  const rings = [polygon, ...holes];
  const ys = [...new Set(rings.flatMap((ring) => ring.map((p) => p.yMm)))].sort((p, q) => p - q);
  let best: Point | null = null;
  let bestWidth = 0;
  for (let k = 0; k + 1 < ys.length; k += 1) {
    if (ys[k + 1] - ys[k] <= 1e-6) continue;
    const y = (ys[k] + ys[k + 1]) / 2;
    const xs: number[] = [];
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i += 1) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        if (a.yMm <= y !== b.yMm <= y) {
          xs.push(a.xMm + ((y - a.yMm) * (b.xMm - a.xMm)) / (b.yMm - a.yMm));
        }
      }
    }
    xs.sort((p, q) => p - q);
    for (let i = 0; i + 1 < xs.length; i += 1) {
      const width = xs[i + 1] - xs[i];
      const candidate = { xMm: (xs[i] + xs[i + 1]) / 2, yMm: y };
      if (width > bestWidth && inside(candidate)) {
        best = candidate;
        bestWidth = width;
      }
    }
  }
  if (best) return best;

  // Just off each edge, on its left then its right.
  for (let i = 0; i < polygon.length; i += 1) {
    const p0 = polygon[i];
    const p1 = polygon[(i + 1) % polygon.length];
    const dx = p1.xMm - p0.xMm;
    const dy = p1.yMm - p0.yMm;
    const len = Math.hypot(dx, dy);
    if (len <= 0) continue;
    const mx = (p0.xMm + p1.xMm) / 2;
    const my = (p0.yMm + p1.yMm) / 2;
    for (const sign of [1, -1]) {
      const candidate = { xMm: mx + (sign * -dy) / len, yMm: my + (sign * dx) / len };
      if (inside(candidate)) return candidate;
    }
  }
  return null;
}

export function interiorPoint(polygon: Point[], holes: Point[][] = []): Point {
  return findInteriorPoint(polygon, holes) ?? findInteriorPoint(polygon, []) ?? { ...polygon[0] };
}

function areaCentroid(polygon: Point[]): Point | null {
  let twiceArea = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const c = a.xMm * b.yMm - b.xMm * a.yMm;
    twiceArea += c;
    cx += (a.xMm + b.xMm) * c;
    cy += (a.yMm + b.yMm) * c;
  }
  if (Math.abs(twiceArea) < 1e-9) return null;
  return { xMm: cx / (3 * twiceArea), yMm: cy / (3 * twiceArea) };
}
