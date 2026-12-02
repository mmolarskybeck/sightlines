import { signedAreaMm2, type Point } from "../geometry/polygon";
import { deriveFaces, isPointInFace, type FloorFaces, type PlanFace } from "./faces";
import { interiorPoint } from "./interiorPoint";
import { MIN_AUTO_ROOM_AREA_MM2, type FloorPlan, type PlanRoom } from "./types";

export type ReconcileOptions = {
  splitFrom?: Record<string, string>; // new wall id -> the wall id it was split from
  defaultRoomHeightMm: number;
  newRoomId: () => string;
};

export type ReconcileResult = {
  floor: FloorPlan;
  createdRoomIds: string[];
  removedRoomIds: string[];
  unenclosedRoomIds: string[];
};

// The smallest face containing the point: a nested loop's face wins over the
// face that surrounds it.
export function faceOfPoint(floorFaces: FloorFaces, point: Point): PlanFace | null {
  let best: PlanFace | null = null;
  for (const face of floorFaces.faces) {
    if (!isPointInFace(point, face, floorFaces)) continue;
    if (best === null || face.areaMm2 < best.areaMm2) best = face;
  }
  return best;
}

function wallLength(floor: FloorPlan, wallId: string): number {
  const wall = floor.walls.find((w) => w.id === wallId);
  if (!wall) return 0;
  const a = floor.vertices.find((v) => v.id === wall.startVertexId);
  const b = floor.vertices.find((v) => v.id === wall.endVertexId);
  if (!a || !b) return 0;
  return Math.hypot(b.xMm - a.xMm, b.yMm - a.yMm);
}

function holesOf(face: PlanFace, floorFaces: FloorFaces): Point[][] {
  return face.holeComponentIds
    .map((h) => floorFaces.outerPolygonByComponent[h])
    .filter((p): p is Point[] => Boolean(p));
}

function areaMinusHoles(face: PlanFace, floorFaces: FloorFaces): number {
  let area = face.areaMm2;
  for (const h of face.holeComponentIds) {
    const poly = floorFaces.outerPolygonByComponent[h];
    if (!poly || poly.length < 3) continue;
    const a = Math.abs(signedAreaMm2(poly));
    if (a < 1) continue;
    area -= a;
  }
  return area;
}

// Rooms are anchors into derived faces; after a geometry edit this re-seats
// each anchor, removes rooms that merged away and names newly enclosed faces.
export function reconcileRooms(
  before: FloorPlan,
  after: FloorPlan,
  options: ReconcileOptions
): ReconcileResult {
  const splitFrom = options.splitFrom ?? {};
  const origin = (wallId: string): string => {
    let id = wallId;
    for (let i = 0; i < 100 && Object.prototype.hasOwnProperty.call(splitFrom, id); i += 1) {
      id = splitFrom[id];
    }
    return id;
  };
  const bf = deriveFaces(before);
  const af = deriveFaces(after);

  const sharedLength = (beforeFace: PlanFace, afterFace: PlanFace): number => {
    let total = 0;
    for (const h of afterFace.halfEdges) {
      const matches = beforeFace.halfEdges.some(
        (g) => origin(g.wallId) === origin(h.wallId) && g.side === h.side
      );
      if (matches) total += wallLength(after, h.wallId);
    }
    return total;
  };
  const beforeAnchor = (room: PlanRoom): Point =>
    before.rooms.find((b) => b.id === room.id)?.anchor ?? room.anchor;
  const beforeArea = (room: PlanRoom): number =>
    faceOfPoint(bf, beforeAnchor(room))?.areaMm2 ?? 0;

  const unenclosedRoomIds: string[] = [];
  const claims = new Map<number, PlanFace>();
  after.rooms.forEach((room, index) => {
    let claim = faceOfPoint(af, room.anchor);
    if (!claim) {
      const bFace = faceOfPoint(bf, beforeAnchor(room));
      if (bFace) {
        let bestLength = 0;
        for (const face of af.faces) {
          const length = sharedLength(bFace, face);
          if (length <= 0) continue;
          const better =
            claim === null ||
            length > bestLength ||
            (length === bestLength &&
              (face.areaMm2 > claim.areaMm2 ||
                (face.areaMm2 === claim.areaMm2 && face.id < claim.id)));
          if (better) {
            claim = face;
            bestLength = length;
          }
        }
      }
    }
    if (claim) claims.set(index, claim);
    else unenclosedRoomIds.push(room.id);
  });

  const byFace = new Map<string, number[]>();
  for (const [index, face] of claims) {
    byFace.set(face.id, [...(byFace.get(face.id) ?? []), index]);
  }
  const removed = new Set<number>();
  for (const indices of byFace.values()) {
    if (indices.length < 2) continue;
    let winner = indices[0];
    for (const index of indices) {
      if (beforeArea(after.rooms[index]) > beforeArea(after.rooms[winner])) winner = index;
    }
    for (const index of indices) if (index !== winner) removed.add(index);
  }

  const claimedFaceIds = new Set<string>();
  const rooms: PlanRoom[] = [];
  const removedRoomIds: string[] = [];
  after.rooms.forEach((room, index) => {
    if (removed.has(index)) {
      removedRoomIds.push(room.id);
      return;
    }
    const face = claims.get(index);
    if (!face) {
      rooms.push(room);
      return;
    }
    claimedFaceIds.add(face.id);
    rooms.push(
      isPointInFace(room.anchor, face, af)
        ? room
        : { ...room, anchor: interiorPoint(face.polygon, holesOf(face, af)) }
    );
  });
  // Removed rooms still claimed their face; it is not a new enclosure.
  for (const face of claims.values()) claimedFaceIds.add(face.id);

  // Which room owned each before-face; the first room wins.
  const beforeOwner = new Map<string, string>();
  for (const r of before.rooms) {
    const f = faceOfPoint(bf, r.anchor);
    if (f && !beforeOwner.has(f.id)) beforeOwner.set(f.id, r.id);
  }
  const afterRoomIds = new Set(after.rooms.map((r) => r.id));
  const usedNames = new Set(rooms.map((r) => r.name));
  const created: PlanRoom[] = [];
  for (const face of af.faces) {
    if (claimedFaceIds.has(face.id)) continue;
    if (areaMinusHoles(face, af) < MIN_AUTO_ROOM_AREA_MM2) continue;
    // Only areas that were open (unnamed, or a hole) or still belong to a room that exists after the edit are
    // named; faces inside an unnamed area or a deleted room's area stay unnamed.
    const p = interiorPoint(face.polygon, holesOf(face, af));
    const owner = faceOfPoint(bf, p);
    if (owner !== null) {
      const ownerRoomId = beforeOwner.get(owner.id);
      if (ownerRoomId === undefined || !afterRoomIds.has(ownerRoomId)) continue;
    }
    let n = 1;
    while (usedNames.has(`Gallery ${n}`)) n += 1;
    const name = `Gallery ${n}`;
    usedNames.add(name);
    created.push({
      id: options.newRoomId(),
      name,
      heightMm: options.defaultRoomHeightMm,
      anchor: p
    });
  }

  return {
    floor: { ...after, rooms: [...rooms, ...created] },
    createdRoomIds: created.map((r) => r.id),
    removedRoomIds,
    unenclosedRoomIds
  };
}
