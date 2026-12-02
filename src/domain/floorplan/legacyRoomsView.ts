import type { Point } from "../geometry/polygon";
import type { FreestandingWall, RoomPlacement, Wall } from "../project";
import { componentIdByWallId, deriveFaces, isPointInFace, type PlanFace } from "./faces";
import { faceOfPoint } from "./reconcileRooms";
import type { FloorPlan } from "./types";

// Projects the wall-centric floor back to the legacy per-room shape so
// not-yet-migrated consumers keep working. Coordinates are floor-space, so
// every placement is the identity.
export function legacyRoomsView(floor: FloorPlan): RoomPlacement[] {
  const floorFaces = deriveFaces(floor);
  const componentOf = componentIdByWallId(floor);
  const faced = new Set<string>();
  for (const face of floorFaces.faces) for (const h of face.halfEdges) faced.add(h.wallId);
  const componentSize = new Map<string, number>();
  for (const id of componentOf.values()) componentSize.set(id, (componentSize.get(id) ?? 0) + 1);
  const vertexById = new Map(floor.vertices.map((v) => [v.id, v]));

  // Each room claims the smallest face holding its anchor that no earlier room
  // claimed: no face holds two rooms (plan §3 invariant 3), and two rooms with
  // identical footprints (separate components, same polygon, same anchor) each
  // get their own. Equal areas go to the face whose walls come first in
  // floor.walls, which is room order, since the migration writes walls room by
  // room. A room left with no face is an invalid floor.
  // A legacy room's face is bounded by one side of every one of its walls:
  // side a for a CCW room, side b for a legacy CW one (migrateFloorV8ToV9).
  const wallIndex = new Map(floor.walls.map((w, i) => [w.id, i]));
  const firstWallIndex = (f: PlanFace) =>
    Math.min(...f.halfEdges.map((h) => wallIndex.get(h.wallId) ?? Infinity));
  const claimed = new Set<string>();
  const roomFaces = floor.rooms.map((r) => {
    const face = floorFaces.faces
      .filter((f) => !claimed.has(f.id) && isPointInFace(r.anchor, f, floorFaces))
      .sort((p, q) => p.areaMm2 - q.areaMm2 || firstWallIndex(p) - firstWallIndex(q))[0];
    const side = face?.halfEdges[0]?.side;
    if (!face || !side || face.halfEdges.some((h) => h.side !== side)) {
      throw new Error(`Room ${r.id} has no legacy-representable face.`);
    }
    claimed.add(face.id);
    return face;
  });

  // Each single-wall partition belongs to the room whose face holds its midpoint;
  // a partition outside every room face (an orphan) goes to the nearest room face.
  const partitionOwner = new Map<string, number>();
  for (const w of floor.walls) {
    if (faced.has(w.id)) continue;
    if (componentSize.get(componentOf.get(w.id) as string) !== 1) continue;
    const a = vertexById.get(w.startVertexId);
    const b = vertexById.get(w.endVertexId);
    if (!a || !b) continue;
    const mid = { xMm: (a.xMm + b.xMm) / 2, yMm: (a.yMm + b.yMm) / 2 };
    const holder = faceOfPoint(floorFaces, mid);
    let owner = holder ? roomFaces.findIndex((f) => f.id === holder.id) : -1;
    if (owner < 0) {
      let bestDistance = Infinity;
      roomFaces.forEach((f, index) => {
        const d = distanceToPolygonEdges(mid, f.polygon);
        if (d < bestDistance) {
          bestDistance = d;
          owner = index;
        }
      });
    }
    if (owner >= 0) partitionOwner.set(w.id, owner);
  }

  return floor.rooms.map((r, roomIndex) => {
    const face = roomFaces[roomIndex];
    const interiorSide = face.halfEdges[0].side;
    const faceWallIds = new Set(face.halfEdges.map((h) => h.wallId));
    const faceWalls = floor.walls.filter((w) => faceWallIds.has(w.id));
    const walls: Wall[] = faceWalls.map((w) => {
      const wall: Wall = {
        id: w.id,
        roomId: r.id,
        name: w.sideNames?.[interiorSide] ?? w.name,
        startVertexId: w.startVertexId,
        endVertexId: w.endVertexId,
        heightMm: w.heightMm
      };
      if (w.isOpenSide) wall.isOpenSide = true;
      if (w.defaultCenterlineHeightMm !== undefined) {
        wall.defaultCenterlineHeightMm = w.defaultCenterlineHeightMm;
      }
      return wall;
    });
    const usedVertexIds = new Set(faceWalls.flatMap((w) => [w.startVertexId, w.endVertexId]));
    const vertices = floor.vertices
      .filter((v) => usedVertexIds.has(v.id))
      .map((v) => ({ id: v.id, xMm: v.xMm, yMm: v.yMm }));

    const freestandingWalls: FreestandingWall[] = [];
    for (const w of floor.walls) {
      if (partitionOwner.get(w.id) !== roomIndex) continue;
      const a = vertexById.get(w.startVertexId);
      const b = vertexById.get(w.endVertexId);
      if (!a || !b) continue;
      const fw: FreestandingWall = {
        id: w.id,
        roomId: r.id,
        name: w.name,
        startXMm: a.xMm,
        startYMm: a.yMm,
        endXMm: b.xMm,
        endYMm: b.yMm,
        heightMm: w.heightMm,
        thicknessMm: w.thicknessMm
      };
      if (w.defaultCenterlineHeightMm !== undefined) {
        fw.defaultCenterlineHeightMm = w.defaultCenterlineHeightMm;
      }
      freestandingWalls.push(fw);
    }

    return {
      roomId: r.id,
      offsetXMm: 0,
      offsetYMm: 0,
      rotationDeg: 0,
      room: { id: r.id, name: r.name, heightMm: r.heightMm, vertices, walls, freestandingWalls }
    };
  });
}

function distanceToPolygonEdges(p: Point, polygon: Point[]): number {
  let best = Infinity;
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const dx = b.xMm - a.xMm;
    const dy = b.yMm - a.yMm;
    const lenSq = dx * dx + dy * dy;
    const t =
      lenSq === 0
        ? 0
        : Math.max(0, Math.min(1, ((p.xMm - a.xMm) * dx + (p.yMm - a.yMm) * dy) / lenSq));
    best = Math.min(best, Math.hypot(p.xMm - (a.xMm + t * dx), p.yMm - (a.yMm + t * dy)));
  }
  return best;
}
