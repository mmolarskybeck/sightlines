// Split one wall in two at a point along its reference line (plan §5, Appendix A).
// Pure: the input doc is never mutated. Objects the new junction would bury are
// shoved clear first, then every object and elevation measurement is reassigned
// to whichever half now carries its x.
import type { Point } from "../geometry/polygon";
import { cross, dot } from "../geometry/vector";
import type { ReferenceMeasurement, WallObject } from "../project";
import { parseSurfaceId, surfaceId } from "./surfaceId";
import { deriveSurfaces } from "./surfaces";
import { NODE_EPSILON_MM, type FloorDoc, type PlanWall, type WallSide } from "./types";
import { wallFrame } from "./wallFrame";

export type SplitWallOptions = {
  newWallId: string;
  newVertexId: string;
  attachWallIds?: string[];
};

export type SplitWallResult = {
  doc: FloorDoc;
  newWallId: string;
  movedObjectIds: string[];
  splitFrom: Record<string, string>;
};

type Interval = [number, number];

// Parallel limit for attach walls, in degrees.
const MIN_ATTACH_ANGLE_DEG = 5;

function offsets(wall: PlanWall): { offA: number; offB: number } {
  // An open side has no body, so it blocks nothing beyond its own line.
  const t = wall.isOpenSide ? 0 : wall.thicknessMm;
  const offA = wall.bodySide === "a" ? t : wall.bodySide === "b" ? 0 : t / 2;
  return { offA, offB: t - offA };
}

// Origin of a wall's face line (direction u); side a is offset along +n.
function faceLineOrigin(start: Point, n: Point, wall: PlanWall, side: WallSide): Point {
  const { offA, offB } = offsets(wall);
  return side === "a"
    ? { xMm: start.xMm + n.xMm * offA, yMm: start.yMm + n.yMm * offA }
    : { xMm: start.xMm - n.xMm * offB, yMm: start.yMm - n.yMm * offB };
}

export function splitWallAt(
  doc: FloorDoc,
  wallId: string,
  dRefMm: number,
  options: SplitWallOptions
): SplitWallResult {
  const { newWallId, newVertexId } = options;
  const attachWallIds = options.attachWallIds ?? [];
  const frame = wallFrame(doc.floor, wallId);
  const { wall, start: S, lengthMm: L, u, n } = frame;

  if (dRefMm <= NODE_EPSILON_MM || dRefMm >= L - NODE_EPSILON_MM) {
    throw new Error("Split point is too close to the wall's end.");
  }
  const P: Point = { xMm: S.xMm + u.xMm * dRefMm, yMm: S.yMm + u.yMm * dRefMm };

  // Blocked intervals per side, in W's reference frame.
  const blocked: Record<WallSide, Interval> = { a: [dRefMm, dRefMm], b: [dRefMm, dRefMm] };
  const touched: Record<WallSide, number[]> = { a: [], b: [] };
  const attachMeta: { id: string; endpoint: "start" | "end" }[] = [];

  for (const nId of attachWallIds) {
    const nf = wallFrame(doc.floor, nId);
    const startMeets = Math.hypot(nf.start.xMm - P.xMm, nf.start.yMm - P.yMm) <= NODE_EPSILON_MM;
    const endMeets = Math.hypot(nf.end.xMm - P.xMm, nf.end.yMm - P.yMm) <= NODE_EPSILON_MM;
    if (startMeets === endMeets) throw new Error(`Wall ${nId} does not meet the split point.`);
    const far = startMeets ? nf.end : nf.start;
    attachMeta.push({ id: nId, endpoint: startMeets ? "start" : "end" });

    const sin = Math.abs(cross(nf.u, u));
    const angleDeg = (Math.asin(Math.min(1, sin)) * 180) / Math.PI;
    if (angleDeg < MIN_ATTACH_ANGLE_DEG) {
      throw new Error(`Wall ${nId} is too close to parallel to split against.`);
    }

    const nSide: WallSide = cross(u, { xMm: far.xMm - S.xMm, yMm: far.yMm - S.yMm }) > 0 ? "a" : "b";
    const p = faceLineOrigin(S, n, wall, nSide);
    const denom = cross(u, nf.u);
    for (const nFace of ["a", "b"] as const) {
      const q = faceLineOrigin(nf.start, nf.n, nf.wall, nFace);
      const k = cross({ xMm: q.xMm - p.xMm, yMm: q.yMm - p.yMm }, nf.u) / denom;
      const x = { xMm: p.xMm + u.xMm * k, yMm: p.yMm + u.yMm * k };
      touched[nSide].push(dot({ xMm: x.xMm - S.xMm, yMm: x.yMm - S.yMm }, u));
    }
  }
  for (const side of ["a", "b"] as const) {
    if (touched[side].length > 0) blocked[side] = [Math.min(...touched[side]), Math.max(...touched[side])];
  }

  // Usable extents before the split.
  const surfaces = deriveSurfaces(doc.floor);
  const usable: Record<WallSide, Interval> = { a: [0, L], b: [0, L] };
  for (const side of ["a", "b"] as const) {
    const s = surfaces.find((surface) => surface.wallId === wallId && surface.side === side);
    if (s) usable[side] = [s.usableStartRefMm, s.usableEndRefMm];
  }
  // Face frames: side a is the reference frame, side b is mirrored.
  const faceBlocked: Record<WallSide, Interval> = {
    a: blocked.a,
    b: [L - blocked.b[1], L - blocked.b[0]]
  };
  const faceUsable: Record<WallSide, Interval> = {
    a: usable.a,
    b: [L - usable.b[1], L - usable.b[0]]
  };
  const bareBlocked: Interval = [
    Math.min(blocked.a[0], blocked.b[0]),
    Math.max(blocked.a[1], blocked.b[1])
  ];
  // A door or window needs room on both faces.
  const bareUsable: Interval = [
    Math.max(usable.a[0], usable.b[0]),
    Math.min(usable.a[1], usable.b[1])
  ];
  // Objects stay with the half that holds the midpoint of the blocked interval.
  const mid = (i: Interval): number => (i[0] + i[1]) / 2;
  const midA = mid(blocked.a);
  const midB = mid(blocked.b);
  const midBare = mid(bareBlocked);

  function shove(x: number, widthMm: number, [lo, hi]: Interval, [us, ue]: Interval): number | null {
    const half = widthMm / 2;
    if (!(x - half < hi - 0.5 && x + half > lo + 0.5)) return null;
    const left: Interval = [us, lo];
    const right: Interval = [hi, ue];
    const leftTarget = x < (lo + hi) / 2;
    const target = leftTarget ? left : right;
    const other = leftTarget ? right : left;
    const fits = (seg: Interval) => widthMm <= seg[1] - seg[0] + 1e-9;
    const flush = (seg: Interval) => (seg === left ? lo - half : hi + half);
    if (fits(target)) return flush(target);
    if (fits(other)) return flush(other);
    return flush(target);
  }

  const movedObjectIds: string[] = [];
  // Every object sits on a face (a bare id is side a). A door or window cuts
  // both faces, so it needs the union of both blocked intervals and room on
  // both faces, mirrored into its own face's frame.
  const inFace = (side: WallSide, [lo, hi]: Interval): Interval =>
    side === "a" ? [lo, hi] : [L - hi, L - lo];
  const wallObjects: WallObject[] = doc.wallObjects.map((object) => {
    const parsed = parseSurfaceId(object.wallId);
    if (parsed.wallId !== wallId) return object;
    const side: WallSide = parsed.side ?? "a";
    const isOpening = object.kind === "door" || object.kind === "window";

    let x = object.xMm;
    const shoved = isOpening
      ? shove(x, object.widthMm, inFace(side, bareBlocked), inFace(side, bareUsable))
      : shove(x, object.widthMm, faceBlocked[side], faceUsable[side]);
    if (shoved !== null) {
      x = shoved;
      movedObjectIds.push(object.id);
    }

    // Halves split at the blocked interval's midpoint, in the reference frame.
    const midRef = isOpening ? midBare : side === "a" ? midA : midB;
    if (side === "b") {
      if (L - x <= midRef) return { ...object, xMm: x - (L - dRefMm) };
      return { ...object, wallId: surfaceId(newWallId, "b"), xMm: x };
    }
    if (x <= midRef) return { ...object, xMm: x };
    return { ...object, wallId: surfaceId(newWallId, "a"), xMm: x - dRefMm };
  });

  const referenceMeasurements: ReferenceMeasurement[] = doc.referenceMeasurements.map((m) => {
    if (m.kind !== "elevation") return m;
    const parsed = parseSurfaceId(m.wallId);
    if (parsed.wallId !== wallId) return m;
    const side: WallSide = parsed.side ?? "a";
    const midX = (m.start.xMm + m.end.xMm) / 2;
    const shift = (dx: number): ReferenceMeasurement => ({
      ...m,
      start: { ...m.start, xMm: m.start.xMm + dx },
      end: { ...m.end, xMm: m.end.xMm + dx }
    });
    if (side === "a") {
      if (midX <= midA) return m;
      return { ...shift(-dRefMm), wallId: surfaceId(newWallId, "a") } as ReferenceMeasurement;
    }
    if (L - midX <= midB) return shift(-(L - dRefMm));
    return { ...m, wallId: surfaceId(newWallId, "b") } as ReferenceMeasurement;
  });

  // Geometry.
  const attachById = new Map(attachMeta.map((a) => [a.id, a.endpoint]));
  const newWall: PlanWall = {
    ...wall,
    id: newWallId,
    startVertexId: newVertexId,
    endVertexId: wall.endVertexId,
    name: `${wall.name} (2)`
  };
  if (wall.sideNames) {
    const sideNames: NonNullable<PlanWall["sideNames"]> = {};
    if (wall.sideNames.a !== undefined) sideNames.a = `${wall.sideNames.a} (2)`;
    if (wall.sideNames.b !== undefined) sideNames.b = `${wall.sideNames.b} (2)`;
    newWall.sideNames = sideNames;
  }
  const walls: PlanWall[] = [];
  for (const w of doc.floor.walls) {
    const endpoint = attachById.get(w.id);
    let next: PlanWall = w;
    if (w.id === wallId) next = { ...w, endVertexId: newVertexId };
    else if (endpoint === "start") next = { ...w, startVertexId: newVertexId };
    else if (endpoint === "end") next = { ...w, endVertexId: newVertexId };
    walls.push(next);
    if (w.id === wallId) walls.push(newWall);
  }
  const used = new Set<string>();
  for (const w of walls) {
    used.add(w.startVertexId);
    used.add(w.endVertexId);
  }
  const vertices = [...doc.floor.vertices, { id: newVertexId, xMm: P.xMm, yMm: P.yMm }].filter(
    (v) => used.has(v.id)
  );

  return {
    doc: { floor: { ...doc.floor, vertices, walls }, wallObjects, referenceMeasurements },
    newWallId,
    movedObjectIds,
    splitFrom: { [newWallId]: wallId }
  };
}
