// The floorplan read API (docs/wall-model-plan.md §6 Phase 3). Readers ask
// these functions for rooms, surfaces and partitions instead of walking the
// legacy per-room shape. Slice 3a builds them over the Phase 2 legacy view, so
// they are exactly equivalent to the helpers they replace; slice 3b swaps the
// internals for native face derivation without touching any caller.
//
// Everything is floor space and memoised on the floor object.
import type { Point } from "../geometry/polygon";
import { isPointInPolygon } from "../geometry/polygon";
import type { FloorPartition } from "../geometry/freestandingWalls";
import { unitLeftNormalOrZero } from "../geometry/vector";
import { getWallsWithGeometry, type WallWithGeometry } from "../geometry/walls";
import type { FreestandingWall } from "../project";
import { selectLegacyFloor } from "./legacyFloor";
import type { FloorPlan, WallSide } from "./types";

// One hangable (or open) face of a wall, oriented with the viewer on its left
// (start -> end). `id` is the id wall objects store for it. It is a superset of
// both WallWithGeometry and FloorWall, so it drops into code typed for either.
export type SurfaceView = WallWithGeometry & {
  kind: "boundary" | "partition";
  wallId: string;
  side: WallSide;
  thicknessMm: number;
  startFloorMm: Point;
  endFloorMm: Point;
  // The legacy partition-face fields (FreestandingFace), on partition faces
  // only, for code that still reads them. Slice 3c removes them.
  face?: WallSide;
  freestandingWallId?: string;
};

export type RoomView = {
  id: string;
  name: string;
  heightMm: number;
  // The room's floor polygon, in boundary-vertex order.
  polygon: Point[];
  // The surfaces bounding the room, in boundary order. Open walls included.
  boundary: SurfaceView[];
  // Both faces of every partition inside the room, face a then face b.
  partitionFaces: SurfaceView[];
  // The partitions inside the room, as centerlines.
  partitions: FloorPartition[];
};

export type FloorBounds = {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
};

type FloorViews = {
  rooms: RoomView[];
  roomById: Map<string, RoomView>;
  surfaces: SurfaceView[];
  hangable: SurfaceView[];
  surfaceById: Map<string, SurfaceView>;
  partitions: FloorPartition[];
  bounds: FloorBounds;
};

const cache = new WeakMap<FloorPlan, FloorViews>();

function views(floor: FloorPlan): FloorViews {
  const cached = cache.get(floor);
  if (cached) return cached;

  const wallById = new Map(floor.walls.map((w) => [w.id, w]));
  const rooms = selectLegacyFloor({ floor }).rooms.map((placement): RoomView => {
    const { room } = placement;
    const boundary = getWallsWithGeometry(room).map(
      (wall): SurfaceView => ({
        ...wall,
        kind: "boundary",
        wallId: wall.id,
        side: wallById.get(wall.id)?.bodySide === "a" ? "b" : "a",
        thicknessMm: wallById.get(wall.id)?.thicknessMm ?? 0,
        startFloorMm: { xMm: wall.start.xMm, yMm: wall.start.yMm },
        endFloorMm: { xMm: wall.end.xMm, yMm: wall.end.yMm }
      })
    );
    const partitionFaces = room.freestandingWalls.flatMap(partitionFacesOf);
    const partitions = room.freestandingWalls.map(
      (wall): FloorPartition => ({
        wallId: wall.id,
        roomId: room.id,
        startMm: { xMm: wall.startXMm, yMm: wall.startYMm },
        endMm: { xMm: wall.endXMm, yMm: wall.endYMm },
        thicknessMm: wall.thicknessMm,
        heightMm: wall.heightMm,
        name: wall.name
      })
    );
    return {
      id: room.id,
      name: room.name,
      heightMm: room.heightMm,
      polygon: room.vertices.map((v) => ({ xMm: v.xMm, yMm: v.yMm })),
      boundary,
      partitionFaces,
      partitions
    };
  });

  const surfaces = rooms.flatMap((r) => [...r.boundary, ...r.partitionFaces]);
  const result: FloorViews = {
    rooms,
    roomById: new Map(rooms.map((r) => [r.id, r])),
    surfaces,
    hangable: surfaces.filter((s) => s.isOpenSide !== true),
    surfaceById: new Map(surfaces.map((s) => [s.id, s])),
    partitions: rooms.flatMap((r) => r.partitions),
    bounds: boundsOf(rooms)
  };
  // Every reader of this floor shares these objects, so a write to one would
  // change what the others see. Dev and test builds freeze them so such a
  // write throws.
  if (import.meta.env?.DEV) deepFreeze(result);
  cache.set(floor, result);
  return result;
}

function deepFreeze(value: unknown): void {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of value instanceof Map ? value.values() : Object.values(value)) {
    deepFreeze(child);
  }
}

// The two faces of a partition: face a on the left normal of start -> end,
// running start -> end; face b on the right, running end -> start, so the viewer
// is on the left of each face's own direction. Each is offset half the
// thickness from the centerline and keeps the centerline's length. Same rule
// as getFreestandingFaces, copied here so this module does not import the
// partition edit module (which will import this one); the corpus equivalence
// test pins the two together until slice 3c deletes the old one.
function partitionFacesOf(wall: FreestandingWall): SurfaceView[] {
  const lengthMm = Math.hypot(wall.endXMm - wall.startXMm, wall.endYMm - wall.startYMm);
  const half = wall.thicknessMm / 2;
  const n = unitLeftNormalOrZero(
    { xMm: wall.startXMm, yMm: wall.startYMm },
    { xMm: wall.endXMm, yMm: wall.endYMm }
  );
  const a0 = { xMm: wall.startXMm + n.xMm * half, yMm: wall.startYMm + n.yMm * half };
  const a1 = { xMm: wall.endXMm + n.xMm * half, yMm: wall.endYMm + n.yMm * half };
  const b0 = { xMm: wall.endXMm - n.xMm * half, yMm: wall.endYMm - n.yMm * half };
  const b1 = { xMm: wall.startXMm - n.xMm * half, yMm: wall.startYMm - n.yMm * half };
  return [face(wall, "a", lengthMm, a0, a1), face(wall, "b", lengthMm, b0, b1)];
}

function face(
  wall: FreestandingWall,
  side: WallSide,
  lengthMm: number,
  startPoint: Point,
  endPoint: Point
): SurfaceView {
  const id = `${wall.id}#${side}`;
  const start = { id: `${id}:start`, ...startPoint };
  const end = { id: `${id}:end`, ...endPoint };
  return {
    id,
    roomId: wall.roomId,
    name: `${wall.name} · Side ${side === "a" ? "A" : "B"}`,
    startVertexId: start.id,
    endVertexId: end.id,
    heightMm: wall.heightMm,
    ...(wall.defaultCenterlineHeightMm !== undefined
      ? { defaultCenterlineHeightMm: wall.defaultCenterlineHeightMm }
      : {}),
    start,
    end,
    lengthMm,
    angleRad: Math.atan2(end.yMm - start.yMm, end.xMm - start.xMm),
    face: side,
    freestandingWallId: wall.id,
    kind: "partition",
    wallId: wall.id,
    side,
    thicknessMm: wall.thicknessMm,
    startFloorMm: { ...startPoint },
    endFloorMm: { ...endPoint }
  };
}

function boundsOf(rooms: RoomView[]): FloorBounds {
  const points = rooms.flatMap((r) => r.polygon);
  if (points.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  const xs = points.map((p) => p.xMm);
  const ys = points.map((p) => p.yMm);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

// Every room, in stored order.
export function getRooms(floor: FloorPlan): RoomView[] {
  return views(floor).rooms;
}

export function getRoom(floor: FloorPlan, roomId: string): RoomView | null {
  return views(floor).roomById.get(roomId) ?? null;
}

// Every surface: per room, its boundary then its partition faces. Open walls
// included; filter on `isOpenSide` for hangable surfaces only.
export function getSurfaces(floor: FloorPlan): SurfaceView[] {
  return views(floor).surfaces;
}

// The surfaces something can hang on: every surface except open walls.
export function getHangableSurfaces(floor: FloorPlan): SurfaceView[] {
  return views(floor).hangable;
}

export function getSurface(floor: FloorPlan, surfaceId: string): SurfaceView | null {
  return views(floor).surfaceById.get(surfaceId) ?? null;
}

// The surfaces of one room: its boundary, then its partition faces.
export function getRoomSurfaces(floor: FloorPlan, roomId: string): SurfaceView[] {
  const room = getRoom(floor, roomId);
  return room ? [...room.boundary, ...room.partitionFaces] : [];
}

// The room a surface belongs to, or null.
export function getSurfaceRoom(floor: FloorPlan, surfaceId: string): RoomView | null {
  const surface = getSurface(floor, surfaceId);
  return surface ? getRoom(floor, surface.roomId) : null;
}

export function getPartitions(floor: FloorPlan): FloorPartition[] {
  return views(floor).partitions;
}

// The bounding box of every room polygon; all zeros for an empty floor.
export function getFloorPlanBounds(floor: FloorPlan): FloorBounds {
  return views(floor).bounds;
}

// The first room (in stored order) whose polygon contains the point.
export function roomIdAt(floor: FloorPlan, point: Point): string | null {
  for (const room of getRooms(floor)) {
    if (isPointInPolygon(point, room.polygon)) return room.id;
  }
  return null;
}
