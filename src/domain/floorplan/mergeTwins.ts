// Collapses coincident twin walls (two rooms' hairline walls a hand apart) into
// one thick wall with a face per room (plan §3). Every merge is verified against
// the tape measure, so a merge that would move any object is left alone.
import { cross, dot } from "../geometry/vector";
import type { Point } from "../geometry/polygon";
import { mirrorDoorLeaf } from "../geometry/sharedWalls";
import type { DoorLeaf, ReferenceMeasurement, WallObject } from "../project";
import { componentIdByWallId } from "./faces";
import { surfaceId } from "./surfaceId";
import { floorTapeMeasure, makeRoomResolver, type TapeMeasureEntry } from "./tapeMeasure";
import { NODE_EPSILON_MM, type FloorDoc, type PlanWall } from "./types";
import { shiftFaceX, wallFrame, type WallFrame } from "./wallFrame";

export type TwinLeftoverReason =
  | "ambiguous"
  | "no-room"
  | "not-parallel"
  | "wrong-side"
  | "partial"
  | "unequal-height"
  | "oblique-neighbour"
  | "occupied-gap-face"
  | "tape-measure";

export type MergeTwinsResult = {
  doc: FloorDoc;
  merged: { w1: string; w2: string; gapMm: number }[];
  leftovers: { w1: string; w2: string; reason: TwinLeftoverReason }[];
};

const MAX_ANGLE_RAD = (2 * Math.PI) / 180;
const MAX_GAP_MM = 250;
const MIN_OVERLAP_MM = 1;
const EPS_MM = 0.5;

const sub = (a: Point, b: Point): Point => ({ xMm: a.xMm - b.xMm, yMm: a.yMm - b.yMm });
const neg = (p: Point): Point => ({ xMm: -p.xMm, yMm: -p.yMm });
const proj = (p: Point, f: WallFrame): number => dot(sub(p, f.start), f.u);
const dist = (p: Point, f: WallFrame): number => Math.abs(cross(f.u, sub(p, f.start)));

function vertexPoint(doc: FloorDoc, id: string): Point {
  const v = doc.floor.vertices.find((candidate) => candidate.id === id);
  if (!v) throw new Error(`Vertex ${id} not found.`);
  return { xMm: v.xMm, yMm: v.yMm };
}

function isOpening(o: WallObject): boolean {
  return o.kind === "door" || o.kind === "window";
}

export function joinTwinWalls(
  doc: FloorDoc,
  w1Id: string,
  w2Id: string,
  gapMm: number
): { doc: FloorDoc; deletedObjectIds: string[] } {
  const floor = doc.floor;
  // All frames come from the input doc, before anything moves.
  const f1 = wallFrame(floor, w1Id);
  const f2 = wallFrame(floor, w2Id);
  const w1 = f1.wall;
  const w2 = f2.wall;

  const walls: PlanWall[] = floor.walls.map((w) => ({ ...w }));
  const wallById = (id: string) => walls.find((w) => w.id === id) as PlanWall;
  let objects: WallObject[] = doc.wallObjects.map((o) => ({ ...o }) as WallObject);
  let measurements: ReferenceMeasurement[] = doc.referenceMeasurements.map((m) => ({ ...m }));
  const deletedObjectIds: string[] = [];

  const mine = wallById(w1Id);
  mine.thicknessMm = gapMm;
  mine.bodySide = "b";
  mine.sideNames = { a: w1.sideNames?.a ?? w1.name, b: w2.sideNames?.a ?? w2.name };

  const shiftMeasurements = (faceId: string, shift: (x: number) => number) => {
    measurements = measurements.map((m) =>
      m.kind === "elevation" && m.wallId === faceId
        ? {
            ...m,
            start: { ...m.start, xMm: shift(m.start.xMm) },
            end: { ...m.end, xMm: shift(m.end.xMm) }
          }
        : m
    );
  };

  // Neighbours of w2 re-attach to w1's vertices; their faces re-origin.
  for (const P of [w2.startVertexId, w2.endVertexId]) {
    const other = floor.walls.find(
      (w) => w.id !== w2Id && (w.startVertexId === P || w.endVertexId === P)
    );
    if (!other) continue;
    const pPoint = vertexPoint(doc, P);
    const candidates = [w1.startVertexId, w1.endVertexId].map((id) => ({
      id,
      point: vertexPoint(doc, id)
    }));
    const near = candidates.reduce((best, c) =>
      Math.hypot(sub(c.point, pPoint).xMm, sub(c.point, pPoint).yMm) <
      Math.hypot(sub(best.point, pPoint).xMm, sub(best.point, pPoint).yMm)
        ? c
        : best
    );
    const fn = wallFrame(floor, other.id);
    const target = wallById(other.id);
    // Moving a start re-origins side a (x runs from start); moving an end
    // re-origins side b (x runs from end). The other face keeps its origin.
    const movedSide = other.startVertexId === P ? "a" : "b";
    if (movedSide === "a") target.startVertexId = near.id;
    else target.endVertexId = near.id;
    const face = surfaceId(other.id, movedSide);
    const direction = movedSide === "a" ? fn.u : neg(fn.u);
    const shift = (x: number) => shiftFaceX(x, pPoint, near.point, direction);
    objects = objects.map((o) => (o.wallId === face ? { ...o, xMm: shift(o.xMm) } : o));
    shiftMeasurements(face, shift);
  }

  const w1a = surfaceId(w1Id, "a");
  const w1b = surfaceId(w1Id, "b");
  const w2a = surfaceId(w2Id, "a");

  // An opening pair is one hole in the merged wall: room 2's copy goes, room
  // 1's stays and shows through. A pair is room 2's opening on w2 side a and
  // room 1's on w1 side a. Linked pairs match first (a pointer either way is
  // enough, since pre-v10 links may be one-sided or dangling: the pre-parse
  // repair runs after the migrations). Then the rest pair by overlap, links
  // ignored: two openings may never overlap on one wall, so same-kind copies
  // that overlap once both are on w1's line can only be the same hole.
  // A hinged leaf wins, mirrored because the two copies face opposite rooms.
  const linkOf = (o: WallObject): string | undefined =>
    (o as { connectsToObjectId?: string }).connectsToObjectId;
  const onW1Line = (o: WallObject): [number, number] => {
    const x = dot(
      sub({ xMm: f2.start.xMm + f2.u.xMm * o.xMm, yMm: f2.start.yMm + f2.u.yMm * o.xMm }, f1.start),
      f1.u
    );
    return [x - o.widthMm / 2, x + o.widthMm / 2];
  };
  const mine1 = objects.filter((c) => c.wallId === w1a && isOpening(c));
  const theirs2 = objects.filter((o) => o.wallId === w2a && isOpening(o));
  const twinOf = new Map<string, WallObject>();
  const taken = new Set<string>();
  const pair = (o: WallObject, c: WallObject) => {
    twinOf.set(o.id, c);
    taken.add(c.id);
  };
  for (const o of theirs2) {
    const c = mine1.find(
      (candidate) =>
        !taken.has(candidate.id) && (linkOf(o) === candidate.id || linkOf(candidate) === o.id)
    );
    if (c) pair(o, c);
  }
  for (const o of theirs2) {
    if (twinOf.has(o.id)) continue;
    const [lo, hi] = onW1Line(o);
    const c = mine1.find(
      (candidate) =>
        !taken.has(candidate.id) &&
        candidate.kind === o.kind &&
        candidate.xMm - candidate.widthMm / 2 < hi - EPS_MM &&
        candidate.xMm + candidate.widthMm / 2 > lo + EPS_MM
    );
    if (c) pair(o, c);
  }
  const next: WallObject[] = [];
  for (const o of objects) {
    const twin = twinOf.get(o.id);
    if (!twin) {
      next.push(o);
      continue;
    }
    deletedObjectIds.push(o.id);
    delete (twin as { connectsToObjectId?: string }).connectsToObjectId;
    const leaf = (o as { leaf?: DoorLeaf }).leaf;
    if (leaf && !(twin as { leaf?: DoorLeaf }).leaf) {
      (twin as { leaf?: DoorLeaf }).leaf = mirrorDoorLeaf(leaf);
    }
  }
  objects = next;

  // w2's side a becomes w1's side b. Both run the same way (w1 end -> start),
  // so x only re-origins, by dot(S_w2 - E_w1, -u_w1); a leaf is unchanged.
  const toW1b = (x: number) => x + dot(sub(f2.start, f1.end), neg(f1.u));
  objects = objects.map((o) => (o.wallId === w2a ? { ...o, wallId: w1b, xMm: toW1b(o.xMm) } : o));
  measurements = measurements.map((m) =>
    m.kind === "elevation" && m.wallId === w2a
      ? {
          ...m,
          wallId: w1b,
          start: { ...m.start, xMm: toW1b(m.start.xMm) },
          end: { ...m.end, xMm: toW1b(m.end.xMm) }
        }
      : m
  );

  // Partner links die with a collapsed pair or a deleted partner.
  const collapsedTwinIds = new Set(deletedObjectIds);
  const dropLink = (o: WallObject): WallObject => {
    const { connectsToObjectId: _dropped, ...rest } = o as WallObject & {
      connectsToObjectId?: string;
    };
    return rest as WallObject;
  };
  objects = objects.map((o) => {
    const partner = (o as { connectsToObjectId?: string }).connectsToObjectId;
    return partner !== undefined && collapsedTwinIds.has(partner) ? dropLink(o) : o;
  });

  const remainingWalls = walls.filter((w) => w.id !== w2Id);
  const used = new Set(remainingWalls.flatMap((w) => [w.startVertexId, w.endVertexId]));
  return {
    doc: {
      floor: {
        ...floor,
        walls: remainingWalls,
        vertices: floor.vertices.filter((v) => used.has(v.id))
      },
      wallObjects: objects,
      referenceMeasurements: measurements
    },
    deletedObjectIds
  };
}

type Candidate = { x: string; y: string };

function discover(doc: FloorDoc): Candidate[] {
  const floor = doc.floor;
  const component = componentIdByWallId(floor);
  const frames = new Map<string, WallFrame>();
  for (const wall of floor.walls) {
    try {
      frames.set(wall.id, wallFrame(floor, wall.id));
    } catch {
      // Degenerate walls cannot be twins.
    }
  }
  const eligible = floor.walls.filter(
    (w) => frames.has(w.id) && !w.isOpenSide && w.thicknessMm === 0
  );
  const pairs: Candidate[] = [];
  for (let i = 0; i < eligible.length; i += 1) {
    for (let j = i + 1; j < eligible.length; j += 1) {
      const X = frames.get(eligible[i].id) as WallFrame;
      const Y = frames.get(eligible[j].id) as WallFrame;
      if (component.get(eligible[i].id) === component.get(eligible[j].id)) continue;
      const cos = Math.max(-1, Math.min(1, -dot(X.u, Y.u)));
      if (Math.acos(cos) > MAX_ANGLE_RAD) continue;
      const a = proj(Y.start, X);
      const b = proj(Y.end, X);
      const overlap = Math.min(Math.max(a, b), X.lengthMm) - Math.max(Math.min(a, b), 0);
      if (overlap < MIN_OVERLAP_MM) continue;
      if (Math.max(dist(Y.start, X), dist(Y.end, X)) > MAX_GAP_MM) continue;
      pairs.push({ x: eligible[i].id, y: eligible[j].id });
    }
  }
  return pairs;
}

function sameEntries(
  before: TapeMeasureEntry[],
  after: TapeMeasureEntry[],
  deletedObjectIds: string[]
): boolean {
  const afterById = new Map(after.map((e) => [e.objectId, e]));
  const deleted = new Set(deletedObjectIds);
  for (const a of before) {
    if (deleted.has(a.objectId)) continue;
    const b = afterById.get(a.objectId);
    if (!b) return false;
    if (
      a.kind !== b.kind ||
      a.roomName !== b.roomName ||
      a.surfaceName !== b.surfaceName ||
      Math.abs(a.surfaceLengthMm - b.surfaceLengthMm) > EPS_MM ||
      Math.abs(a.surfaceHeightMm - b.surfaceHeightMm) > EPS_MM ||
      Math.abs(a.leftEdgeFromUsableStartMm - b.leftEdgeFromUsableStartMm) > EPS_MM ||
      Math.abs(a.bottomMm - b.bottomMm) > EPS_MM ||
      Math.abs(a.centerFloorMm.xMm - b.centerFloorMm.xMm) > EPS_MM ||
      Math.abs(a.centerFloorMm.yMm - b.centerFloorMm.yMm) > EPS_MM
    ) {
      return false;
    }
  }
  return true;
}

// The first failing check (a)-(e), (g) for merging w2 into w1, or the gap on success.
export function twinMergeCheck(
  doc: FloorDoc,
  w1Id: string,
  w2Id: string
): { ok: true; gapMm: number } | { ok: false; reason: TwinLeftoverReason } {
  const f1 = wallFrame(doc.floor, w1Id);
  const f2 = wallFrame(doc.floor, w2Id);
  // Signed distance from w1's reference line; positive on w1's side b.
  const signed = (p: Point): number => -cross(f1.u, sub(p, f1.start));
  const s1 = signed(f2.start);
  const s2 = signed(f2.end);
  if (Math.abs(s1 - s2) > EPS_MM) return { ok: false, reason: "not-parallel" };
  if (s1 < -NODE_EPSILON_MM || s2 < -NODE_EPSILON_MM) return { ok: false, reason: "wrong-side" };
  const gapMm = Math.max(0, (s1 + s2) / 2);
  const [lo, hi] = [proj(f2.start, f1), proj(f2.end, f1)].sort((p, q) => p - q);
  if (Math.abs(lo) > 1 || Math.abs(hi - f1.lengthMm) > 1) return { ok: false, reason: "partial" };
  if (f1.wall.heightMm !== f2.wall.heightMm) return { ok: false, reason: "unequal-height" };

  const w1Points = [f1.start, f1.end];
  for (const vertexId of [f2.wall.startVertexId, f2.wall.endVertexId]) {
    const P = vertexPoint(doc, vertexId);
    const others = doc.floor.walls.filter(
      (w) => w.id !== w2Id && (w.startVertexId === vertexId || w.endVertexId === vertexId)
    );
    if (others.length !== 1) return { ok: false, reason: "oblique-neighbour" };
    const near = w1Points.reduce((best, c) => {
      const dc = Math.hypot(c.xMm - P.xMm, c.yMm - P.yMm);
      const db = Math.hypot(best.xMm - P.xMm, best.yMm - P.yMm);
      return dc < db ? c : best;
    });
    if (dist(near, wallFrame(doc.floor, others[0].id)) > EPS_MM) {
      return { ok: false, reason: "oblique-neighbour" };
    }
  }

  const gapFaces = new Set([surfaceId(w1Id, "b"), surfaceId(w2Id, "b")]);
  if (
    doc.wallObjects.some((o) => gapFaces.has(o.wallId)) ||
    doc.referenceMeasurements.some((m) => m.kind === "elevation" && gapFaces.has(m.wallId))
  ) {
    return { ok: false, reason: "occupied-gap-face" };
  }
  return { ok: true, gapMm };
}

export function mergeTwins(input: FloorDoc): MergeTwinsResult {
  let doc = input;
  const merged: MergeTwinsResult["merged"] = [];
  const leftovers: MergeTwinsResult["leftovers"] = [];

  const candidates = discover(input);
  const counts = new Map<string, number>();
  for (const c of candidates) {
    counts.set(c.x, (counts.get(c.x) ?? 0) + 1);
    counts.set(c.y, (counts.get(c.y) ?? 0) + 1);
  }

  const resolver = makeRoomResolver(input.floor);
  const queue: { w1: string; w2: string; index: number }[] = [];
  for (const c of candidates) {
    if ((counts.get(c.x) ?? 0) > 1 || (counts.get(c.y) ?? 0) > 1) {
      leftovers.push({ w1: c.x, w2: c.y, reason: "ambiguous" });
      continue;
    }
    const ix = resolver.roomIndexOfSurface(c.x, "a");
    const iy = resolver.roomIndexOfSurface(c.y, "a");
    if (ix < 0 || iy < 0) {
      leftovers.push({ w1: c.x, w2: c.y, reason: "no-room" });
      continue;
    }
    // The lower room index keeps its wall (w1).
    queue.push(ix <= iy ? { w1: c.x, w2: c.y, index: ix } : { w1: c.y, w2: c.x, index: iy });
  }
  queue.sort((p, q) => p.index - q.index || (p.w1 < q.w1 ? -1 : p.w1 > q.w1 ? 1 : 0));

  for (const { w1, w2 } of queue) {
    const result = twinMergeCheck(doc, w1, w2);
    if (!result.ok) {
      leftovers.push({ w1, w2, reason: result.reason });
      continue;
    }
    // Check (f): every object must read the same on the tape after the join.
    const { doc: trial, deletedObjectIds } = joinTwinWalls(doc, w1, w2, result.gapMm);
    if (!sameEntries(floorTapeMeasure(doc), floorTapeMeasure(trial), deletedObjectIds)) {
      leftovers.push({ w1, w2, reason: "tape-measure" });
      continue;
    }
    doc = trial;
    merged.push({ w1, w2, gapMm: result.gapMm });
  }

  // Opening pairs no longer exist after a merge; leftover pairs drift (accepted).
  doc = {
    ...doc,
    wallObjects: doc.wallObjects.map((o) => {
      if (!("connectsToObjectId" in o)) return o;
      const { connectsToObjectId: _dropped, ...rest } = o as WallObject & {
        connectsToObjectId?: string;
      };
      return rest as WallObject;
    })
  };
  return { doc, merged, leftovers };
}
