import type { Point } from "../geometry/polygon";
import { add, cross, dot, scale, subtract } from "../geometry/vector";
import { surfaceId } from "./surfaceId";
import type { FloorPlan, PlanWall, WallSide } from "./types";

export type PlanSurface = {
  id: string;
  wallId: string;
  side: WallSide;
  // The face line at reference x = 0 and x = L.
  faceStart: Point;
  faceEnd: Point;
  // Extent in the reference frame (distance from wall start along u).
  usableStartRefMm: number;
  usableEndRefMm: number;
  usableLengthMm: number;
  heightMm: number;
};

type WallGeom = {
  wall: PlanWall;
  start: Point;
  lengthMm: number;
  u: Point;
  n: Point;
  offA: number;
  offB: number;
  // [startRef, endRef] per side.
  extent: { a: [number, number]; b: [number, number] };
};

function faceOrigin(g: WallGeom, side: WallSide): Point {
  return side === "a" ? add(g.start, scale(g.n, g.offA)) : subtract(g.start, scale(g.n, g.offB));
}

function intersect(g1: WallGeom, s1: WallSide, g2: WallGeom, s2: WallSide): Point {
  const p = faceOrigin(g1, s1);
  const q = faceOrigin(g2, s2);
  const denom = cross(g1.u, g2.u);
  const k = cross(subtract(q, p), g2.u) / denom;
  return add(p, scale(g1.u, k));
}

export function deriveSurfaces(floor: FloorPlan): PlanSurface[] {
  const vertexById = new Map(floor.vertices.map((v) => [v.id, v]));
  const geoms = new Map<string, WallGeom>();
  for (const wall of floor.walls) {
    const s = vertexById.get(wall.startVertexId);
    const e = vertexById.get(wall.endVertexId);
    if (!s || !e) continue;
    const dx = e.xMm - s.xMm;
    const dy = e.yMm - s.yMm;
    const lengthMm = Math.hypot(dx, dy);
    if (lengthMm === 0) continue;
    const t = wall.thicknessMm;
    let offA = wall.bodySide === "a" ? t : wall.bodySide === "b" ? 0 : t / 2;
    let offB = t - offA;
    if (wall.isOpenSide) {
      offA = 0;
      offB = 0;
    }
    const u = { xMm: dx / lengthMm, yMm: dy / lengthMm };
    geoms.set(wall.id, {
      wall,
      start: { xMm: s.xMm, yMm: s.yMm },
      lengthMm,
      u,
      n: { xMm: -u.yMm, yMm: u.xMm },
      offA,
      offB,
      extent: { a: [0, lengthMm], b: [0, lengthMm] }
    });
  }

  const atVertex = new Map<string, WallGeom[]>();
  for (const wall of floor.walls) {
    const g = geoms.get(wall.id);
    // An open side has no body, so it takes no part in junctions.
    if (!g || wall.isOpenSide) continue;
    for (const id of [wall.startVertexId, wall.endVertexId]) {
      const list = atVertex.get(id);
      if (list) list.push(g);
      else atVertex.set(id, [g]);
    }
  }

  for (const [vertexId, list] of atVertex) {
    if (list.length < 2) continue;
    const v = vertexById.get(vertexId);
    if (!v) continue;
    const vPoint = { xMm: v.xMm, yMm: v.yMm };
    const entries = list
      .map((g) => {
        const isStart = g.wall.startVertexId === vertexId;
        const o = isStart ? g.u : scale(g.u, -1);
        return { g, isStart, o, angle: Math.atan2(o.yMm, o.xMm) };
      })
      .sort((p, q) => p.angle - q.angle);

    for (let i = 0; i < entries.length; i += 1) {
      const P = entries[i];
      const Q = entries[(i + 1) % entries.length];
      if (Math.abs(cross(P.o, Q.o)) < 1e-9) continue;
      const sP: WallSide = P.isStart ? "a" : "b";
      const sQ: WallSide = Q.isStart ? "b" : "a";
      const x = intersect(P.g, sP, Q.g, sQ);
      const reach = 4 * Math.max(P.g.wall.thicknessMm, Q.g.wall.thicknessMm) + 1;
      const miter = Math.hypot(x.xMm - vPoint.xMm, x.yMm - vPoint.yMm) <= reach;
      for (const [entry, side] of [
        [P, sP],
        [Q, sQ]
      ] as const) {
        const g = entry.g;
        const trim = miter
          ? dot(subtract(x, g.start), g.u)
          : entry.isStart
            ? 0
            : g.lengthMm;
        g.extent[side][entry.isStart ? 0 : 1] = trim;
      }
    }
  }

  const surfaces: PlanSurface[] = [];
  for (const wall of floor.walls) {
    const g = geoms.get(wall.id);
    if (!g || wall.isOpenSide) continue;
    const end = add(g.start, scale(g.u, g.lengthMm));
    for (const side of ["a", "b"] as const) {
      const shift = side === "a" ? scale(g.n, g.offA) : scale(g.n, -g.offB);
      const [startRef, endRef] = g.extent[side];
      surfaces.push({
        id: surfaceId(wall.id, side),
        wallId: wall.id,
        side,
        faceStart: add(g.start, shift),
        faceEnd: add(end, shift),
        usableStartRefMm: startRef,
        usableEndRefMm: endRef,
        usableLengthMm: Math.max(0, endRef - startRef),
        heightMm: wall.heightMm
      });
    }
  }
  return surfaces;
}
