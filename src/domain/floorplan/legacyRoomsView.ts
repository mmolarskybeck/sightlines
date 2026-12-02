import type { FreestandingWall, RoomPlacement, Wall } from "../project";
import { claimRoomFaces, componentIdByWallId, deriveFaces, partitionRoomIndex } from "./faces";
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

  // A legacy room's face is bounded by one side of every one of its walls:
  // side a for a CCW room, side b for a legacy CW one (migrateFloorV8ToV9).
  // A room left with no such face is an invalid floor.
  const roomFaces = claimRoomFaces(floor, floorFaces).map((face, i) => {
    const side = face?.halfEdges[0]?.side;
    if (!face || !side || face.halfEdges.some((h) => h.side !== side)) {
      throw new Error(`Room ${floor.rooms[i].id} has no legacy-representable face.`);
    }
    return face;
  });

  // Each single-wall partition belongs to the room whose face holds its
  // midpoint, or (an orphan) to the nearest room face.
  const partitionOwner = new Map<string, number>();
  for (const w of floor.walls) {
    if (faced.has(w.id)) continue;
    if (componentSize.get(componentOf.get(w.id) as string) !== 1) continue;
    const a = vertexById.get(w.startVertexId);
    const b = vertexById.get(w.endVertexId);
    if (!a || !b) continue;
    const mid = { xMm: (a.xMm + b.xMm) / 2, yMm: (a.yMm + b.yMm) / 2 };
    const owner = partitionRoomIndex(mid, floorFaces, roomFaces);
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
      room: {
        id: r.id,
        name: r.name,
        heightMm: r.heightMm,
        vertices,
        walls,
        freestandingWalls
      }
    };
  });
}
