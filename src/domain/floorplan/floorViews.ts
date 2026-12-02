// The floorplan read API (docs/wall-model-plan.md §6 Phase 3). Readers ask
// these functions for rooms, surfaces and partitions instead of walking the
// legacy per-room shape. Slice 3b derives them natively from the floor's faces
// (plan Appendix A1/A3), so a room's boundary may run along side b of a wall
// another room also uses; on every legacy-representable floor the result is
// exactly what the Phase 2 legacy view gives (corpus test floorViews.test.ts).
//
// Everything is floor space and memoised on the floor object.
import type { Point } from "../geometry/polygon";
import { isPointInPolygon } from "../geometry/polygon";
import type { FloorPartition } from "../geometry/freestandingWalls";
import { unitLeftNormalOrZero } from "../geometry/vector";
import { getWallsWithGeometry, type WallWithGeometry } from "../geometry/walls";
import { claimRoomFaces, deriveFaces, partitionRoomIndex, type PlanFace } from "./faces";
import { writtenRoomsOf } from "./writtenRooms";
import { parseSurfaceId, surfaceId } from "./surfaceId";
import type { FloorPlan, PlanWall, WallSide } from "./types";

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
// Floors whose rooms came from what a writer handed over, not from the faces.
const fallbackFloors = new WeakSet<FloorPlan>();

function views(floor: FloorPlan): FloorViews {
  const cached = cache.get(floor);
  if (cached) return cached;
  const native = nativeRooms(floor);
  if (!native) fallbackFloors.add(floor);
  const rooms = native ?? writtenRoomViews(floor);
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

// A wall's centerline in floor space, for partitions.
// How far a wall's face on `side` lies from its reference line, along the
// reference line's left normal (A3): side a at +offA, side b at offA − t. Open
// walls have no body, so both faces sit on the line.
function faceOffsetMm(
  wall: Pick<PlanWall, "thicknessMm" | "bodySide" | "isOpenSide">,
  side: WallSide
): number {
  const t = wall.isOpenSide ? 0 : wall.thicknessMm;
  const offA = wall.bodySide === "a" ? t : wall.bodySide === "b" ? 0 : t / 2;
  return side === "a" ? offA : offA - t;
}

type PartitionInput = {
  wall: Pick<
    PlanWall,
    | "id"
    | "name"
    | "heightMm"
    | "thicknessMm"
    | "bodySide"
    | "isOpenSide"
    | "defaultCenterlineHeightMm"
  >;
  roomId: string;
  start: Point;
  end: Point;
};

// Rooms derived from the floor's faces, or null when some room's anchor lies
// in no face. That happens only for a vertex-drag preview the face graph
// cannot express (a self-intersecting room); such a floor falls back to the
// rooms as written (writtenRoomViews).
function nativeRooms(floor: FloorPlan): RoomView[] | null {
  const floorFaces = deriveFaces(floor);
  const claims = claimRoomFaces(floor, floorFaces);
  if (claims.some((face) => face === null)) return null;
  const roomFaces = claims as PlanFace[];

  const wallById = new Map(floor.walls.map((w) => [w.id, w]));
  const wallIndex = new Map(floor.walls.map((w, i) => [w.id, i]));
  const pointById = new Map(floor.vertices.map((v) => [v.id, { xMm: v.xMm, yMm: v.yMm }]));

  // Which face each half-edge bounds. A wall with both sides on one face is an
  // antenna (it pokes into the face from its boundary): a partition, not part
  // of the boundary. A wall on no face is a partition or freestanding wall.
  const faceOfHalfEdge = new Map<string, string>();
  for (const face of floorFaces.faces) {
    for (const h of face.halfEdges) faceOfHalfEdge.set(surfaceId(h.wallId, h.side), face.id);
  }
  const isAntenna = (wallId: string) => {
    const a = faceOfHalfEdge.get(surfaceId(wallId, "a"));
    return a !== undefined && a === faceOfHalfEdge.get(surfaceId(wallId, "b"));
  };
  // Sides of each wall that bound a room. A wall bounding rooms on both sides
  // is shared, and its two faces need distinct ids.
  const roomSidesOf = new Map<string, number>();
  for (const face of roomFaces) {
    for (const h of face.halfEdges) {
      if (!isAntenna(h.wallId)) roomSidesOf.set(h.wallId, (roomSidesOf.get(h.wallId) ?? 0) + 1);
    }
  }

  // A partition's room: an antenna belongs to the face it pokes into, so one
  // in an unroomed face belongs to no room (and an overlapping legacy room's
  // face cannot take it). A wall on no face goes by its midpoint, with
  // orphans going to the nearest room.
  const roomIndexByFaceId = new Map(roomFaces.map((face, i) => [face.id, i]));
  const partitionsByRoom = roomFaces.map((): PartitionInput[] => []);
  for (const wall of floor.walls) {
    const faceId =
      faceOfHalfEdge.get(surfaceId(wall.id, "a")) ?? faceOfHalfEdge.get(surfaceId(wall.id, "b"));
    const antenna = isAntenna(wall.id);
    if (faceId !== undefined && !antenna) continue;
    const start = pointById.get(wall.startVertexId);
    const end = pointById.get(wall.endVertexId);
    if (!start || !end) continue;
    const mid = {
      xMm: (start.xMm + end.xMm) / 2,
      yMm: (start.yMm + end.yMm) / 2
    };
    const owner = antenna
      ? (roomIndexByFaceId.get(faceId as string) ?? -1)
      : partitionRoomIndex(mid, floorFaces, roomFaces);
    if (owner >= 0) {
      partitionsByRoom[owner].push({
        wall,
        roomId: floor.rooms[owner].id,
        start,
        end
      });
    }
  }

  return floor.rooms.map((room, roomIndex): RoomView => {
    const face = roomFaces[roomIndex];
    // The face's cycle without antennas, starting at its first-stored wall so
    // the order (and the polygon's first vertex) matches the stored wall order.
    const cycle = face.halfEdges
      .map((h, i) => ({ h, origin: face.polygon[i] }))
      .filter(({ h }) => !isAntenna(h.wallId));
    const first = cycle.reduce(
      (best, { h }, i) =>
        (wallIndex.get(h.wallId) ?? Infinity) < (wallIndex.get(cycle[best].h.wallId) ?? Infinity)
          ? i
          : best,
      0
    );
    const ordered = [...cycle.slice(first), ...cycle.slice(0, first)];
    const boundary = ordered.map(({ h }) =>
      boundarySurface(
        wallById.get(h.wallId) as PlanWall,
        h.side,
        room.id,
        (roomSidesOf.get(h.wallId) ?? 0) > 1,
        pointById
      )
    );
    const partitions = partitionsByRoom[roomIndex];
    return {
      id: room.id,
      name: room.name,
      heightMm: room.heightMm,
      polygon: ordered.map(({ origin }) => ({
        xMm: origin.xMm,
        yMm: origin.yMm
      })),
      boundary,
      partitionFaces: partitions.flatMap(partitionFacesOf),
      partitions: partitions.map(floorPartition)
    };
  });
}

// The face of `wall` on `side`, as the room on that side sees it. A wall that
// bounds one room keeps the stored spelling: the bare wall id, oriented along
// the reference line, which is the frame its objects' x is stored in. A wall
// two rooms share (none exist before v10's twin merge) gives each side its own
// id, `W#a` / `W#b`, oriented with the viewer on the left (plan §3 face frame).
function boundarySurface(
  wall: PlanWall,
  side: WallSide,
  roomId: string,
  shared: boolean,
  pointById: Map<string, Point>
): SurfaceView {
  const s = pointById.get(wall.startVertexId) as Point;
  const e = pointById.get(wall.endVertexId) as Point;
  const offset = faceOffsetMm(wall, side);
  const n = unitLeftNormalOrZero(s, e);
  const shift = (p: Point): Point => ({
    xMm: p.xMm + n.xMm * offset,
    yMm: p.yMm + n.yMm * offset
  });
  const reversed = shared && side === "b";
  const [startId, endId] = reversed
    ? [wall.endVertexId, wall.startVertexId]
    : [wall.startVertexId, wall.endVertexId];
  const startPoint = shift(reversed ? e : s);
  const endPoint = shift(reversed ? s : e);
  const dx = endPoint.xMm - startPoint.xMm;
  const dy = endPoint.yMm - startPoint.yMm;
  return {
    id: shared ? surfaceId(wall.id, side) : wall.id,
    roomId,
    name: wall.sideNames?.[side] ?? wall.name,
    startVertexId: startId,
    endVertexId: endId,
    heightMm: wall.heightMm,
    ...(wall.isOpenSide ? { isOpenSide: true } : {}),
    ...(wall.defaultCenterlineHeightMm !== undefined
      ? { defaultCenterlineHeightMm: wall.defaultCenterlineHeightMm }
      : {}),
    start: { id: startId, ...startPoint },
    end: { id: endId, ...endPoint },
    lengthMm: Math.hypot(dx, dy),
    angleRad: Math.atan2(dy, dx),
    kind: "boundary",
    wallId: wall.id,
    side,
    thicknessMm: wall.thicknessMm,
    startFloorMm: { ...startPoint },
    endFloorMm: { ...endPoint }
  };
}

function floorPartition({ wall, roomId, start, end }: PartitionInput): FloorPartition {
  return {
    wallId: wall.id,
    roomId,
    startMm: { xMm: start.xMm, yMm: start.yMm },
    endMm: { xMm: end.xMm, yMm: end.yMm },
    thicknessMm: wall.thicknessMm,
    heightMm: wall.heightMm,
    name: wall.name
  };
}

// The rooms a legacy writer handed over (writeLegacyRooms), used only when
// nativeRooms cannot place every room, so a preview holding a self-intersecting
// room still draws. A stored floor never has them, so it throws instead.
function writtenRoomViews(floor: FloorPlan): RoomView[] {
  const written = writtenRoomsOf(floor);
  if (!written) throw new Error(noEnclosedAreaMessage(floor));
  const wallById = new Map(floor.walls.map((w) => [w.id, w]));
  return written.map((placement): RoomView => {
    const { room } = placement;
    const boundary = getWallsWithGeometry(room).map((wall): SurfaceView => {
      // A face of a shared wall is written as `W#a` / `W#b`.
      const parsed = parseSurfaceId(wall.id);
      const stored = wallById.get(parsed.wallId);
      return {
        ...wall,
        kind: "boundary",
        wallId: parsed.wallId,
        side: parsed.side ?? (stored?.bodySide === "a" ? "b" : "a"),
        thicknessMm: stored?.thicknessMm ?? 0,
        startFloorMm: { xMm: wall.start.xMm, yMm: wall.start.yMm },
        endFloorMm: { xMm: wall.end.xMm, yMm: wall.end.yMm }
      };
    });
    const partitions = room.freestandingWalls.map((fw): PartitionInput => ({
      wall: fw,
      roomId: room.id,
      start: { xMm: fw.startXMm, yMm: fw.startYMm },
      end: { xMm: fw.endXMm, yMm: fw.endYMm }
    }));
    return {
      id: room.id,
      name: room.name,
      heightMm: room.heightMm,
      polygon: room.vertices.map((v) => ({ xMm: v.xMm, yMm: v.yMm })),
      boundary,
      partitionFaces: partitions.flatMap(partitionFacesOf),
      partitions: partitions.map(floorPartition)
    };
  });
}

function noEnclosedAreaMessage(floor: FloorPlan): string {
  const lost = claimRoomFaces(floor, deriveFaces(floor)).findIndex((face) => face === null);
  return `Room ${floor.rooms[lost]?.id ?? "?"} is in no enclosed area.`;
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
// is on the left of each face's own direction. Each sits at its A3 offset
// (half the thickness either side for a centered wall, which every partition
// is today) and keeps the reference line's length. Same rule
// as getFreestandingFaces, copied here so this module does not import the
// partition edit module (which will import this one); the corpus equivalence
// test pins the two together until slice 3c deletes the old one.
function partitionFacesOf(input: PartitionInput): SurfaceView[] {
  const { start, end } = input;
  const lengthMm = Math.hypot(end.xMm - start.xMm, end.yMm - start.yMm);
  const offA = faceOffsetMm(input.wall, "a");
  const offB = faceOffsetMm(input.wall, "b");
  const n = unitLeftNormalOrZero(start, end);
  const a0 = { xMm: start.xMm + n.xMm * offA, yMm: start.yMm + n.yMm * offA };
  const a1 = { xMm: end.xMm + n.xMm * offA, yMm: end.yMm + n.yMm * offA };
  const b0 = { xMm: end.xMm + n.xMm * offB, yMm: end.yMm + n.yMm * offB };
  const b1 = { xMm: start.xMm + n.xMm * offB, yMm: start.yMm + n.yMm * offB };
  return [face(input, "a", lengthMm, a0, a1), face(input, "b", lengthMm, b0, b1)];
}

function face(
  { wall, roomId }: PartitionInput,
  side: WallSide,
  lengthMm: number,
  startPoint: Point,
  endPoint: Point
): SurfaceView {
  const id = surfaceId(wall.id, side);
  const start = { id: `${id}:start`, ...startPoint };
  const end = { id: `${id}:end`, ...endPoint };
  return {
    id,
    roomId,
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

// Every room, derived from the faces only: throws when some room is in no
// enclosed area, even for a preview floor that could fall back to the rooms
// as written. Schema validation uses this, so stored floors stay strict.
export function getRoomsStrict(floor: FloorPlan): RoomView[] {
  const rooms = views(floor).rooms;
  if (fallbackFloors.has(floor)) throw new Error(noEnclosedAreaMessage(floor));
  return rooms;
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

// True when the id names a partition face. Ask this, never the id's spelling:
// from v10 every room face is spelled `W#a` / `W#b` as well.
export function isPartitionSurface(floor: FloorPlan, surfaceId: string): boolean {
  return getSurface(floor, surfaceId)?.kind === "partition";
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
