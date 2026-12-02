import { signedAreaMm2, type Point } from "../geometry/polygon";
import type { Floor, FreestandingWall, Room, RoomPlacement, Wall } from "../project";
import { getRooms, getRoomsStrict, getSurface, type RoomView } from "./floorViews";
import { legacyAnchors, migrateFloorV8ToV9 } from "./migrateV9";
import { parseSurfaceId } from "./surfaceId";
import type { FloorPlan, PlanVertex, PlanWall, WallSide } from "./types";
import { rememberWrittenRooms, writtenRoomsOf } from "./writtenRooms";

// The legacy per-room seam (docs/wall-model-plan.md §6). `Project.floor` stores
// the canonical FloorPlan; code not yet moved to the floorplan API reads the
// per-room shape through selectLegacyFloor and writes it back through
// writeLegacyRooms. Since slice 3c both work over the canonical floor rather
// than rebuilding it: the view is derived from the floor views (so a room may
// be bounded by side b of a wall it shares), and a write lands by id, so
// whatever the legacy shape cannot express (a shared wall, thickness, the other
// side's name) survives an edit that does not touch it.

const legacyFloorCache = new WeakMap<FloorPlan, Floor>();

// The legacy per-room view of a floor: every placement has zero offsets and
// floor-space coordinates. Memoised on the floor object, so the result is
// referentially stable for as long as the floor is unchanged. A wall bounding
// one room appears under its bare id in its stored direction; a face of a wall
// two rooms share appears as `W#a` / `W#b`, side b running end -> start.
export function selectLegacyFloor(project: { floor: FloorPlan }): Floor {
  const { floor } = project;
  const cached = legacyFloorCache.get(floor);
  if (cached) return cached;
  const rooms = getRooms(floor);
  let legacy: Floor;
  try {
    getRoomsStrict(floor);
    legacy = { rooms: legacyRoomsFromViews(floor, rooms) };
  } catch (error) {
    // A preview floor the faces cannot express: the rooms as written.
    const written = writtenRoomsOf(floor);
    if (!written) throw error;
    legacy = { rooms: [...written] };
  }
  return cacheLegacy(floor, legacy);
}

// The derived view only, never the preview fallback: throws when some room is
// in no enclosed area. Schema validation uses this, so its strictness does not
// depend on whether the floor object it sees was the one a writer produced.
export function selectLegacyFloorStrict(floor: FloorPlan): Floor {
  getRoomsStrict(floor);
  return selectLegacyFloor({ floor });
}

function legacyRoomsFromViews(floor: FloorPlan, rooms: RoomView[]): RoomPlacement[] {
  const wallIndex = new Map(floor.walls.map((w, i) => [w.id, i]));
  const wallById = new Map(floor.walls.map((w) => [w.id, w]));
  return rooms.map((view): RoomPlacement => {
    // A room bounded by a face of a shared wall lists its walls in face-cycle
    // order and its vertices as their starts, which is its loop. Any other
    // room keeps stored order (plan A5), which writers keep in loop order (a
    // legacy clockwise room's face cycle runs the other way).
    const shared = view.boundary.some((s) => parseSurfaceId(s.id).side !== null);
    const ordered = shared
      ? view.boundary
      : [...view.boundary].sort(
          (p, q) => (wallIndex.get(p.wallId) ?? 0) - (wallIndex.get(q.wallId) ?? 0)
        );
    const walls = ordered.map((s): Wall => {
      const wall: Wall = {
        id: s.id,
        roomId: view.id,
        name: s.name,
        startVertexId: s.startVertexId,
        endVertexId: s.endVertexId,
        heightMm: s.heightMm
      };
      if (s.isOpenSide) wall.isOpenSide = true;
      if (s.defaultCenterlineHeightMm !== undefined) {
        wall.defaultCenterlineHeightMm = s.defaultCenterlineHeightMm;
      }
      return wall;
    });
    const vertexById = new Map(floor.vertices.map((v) => [v.id, v]));
    const used = new Set(walls.flatMap((w) => [w.startVertexId, w.endVertexId]));
    const vertices = (
      shared
        ? walls.map((w) => vertexById.get(w.startVertexId) as PlanVertex)
        : floor.vertices.filter((v) => used.has(v.id))
    ).map((v) => ({ id: v.id, xMm: v.xMm, yMm: v.yMm }));
    const freestandingWalls = view.partitions.map((p): FreestandingWall => {
      const fw: FreestandingWall = {
        id: p.wallId,
        roomId: view.id,
        name: p.name,
        startXMm: p.startMm.xMm,
        startYMm: p.startMm.yMm,
        endXMm: p.endMm.xMm,
        endYMm: p.endMm.yMm,
        heightMm: p.heightMm,
        thicknessMm: p.thicknessMm
      };
      const centerline = wallById.get(p.wallId)?.defaultCenterlineHeightMm;
      if (centerline !== undefined) fw.defaultCenterlineHeightMm = centerline;
      return fw;
    });
    return {
      roomId: view.id,
      offsetXMm: 0,
      offsetYMm: 0,
      rotationDeg: 0,
      room: {
        id: view.id,
        name: view.name,
        heightMm: view.heightMm,
        vertices,
        walls,
        freestandingWalls
      }
    };
  });
}

function cacheLegacy(floor: FloorPlan, legacy: Floor): Floor {
  // The view is shared by every reader of this floor, so mutating it would
  // change what they see without changing what is stored. Dev and test builds
  // freeze it so such a write throws instead of silently not saving.
  if (import.meta.env?.DEV) deepFreeze(legacy);
  legacyFloorCache.set(floor, legacy);
  return legacy;
}

// A fresh floor for legacy-shaped rooms: the v9 restructure, so offsets are
// baked in and anchors follow the migration's rule. For building a floor from
// nothing (fixtures, the sample project); edits go through writeLegacyRooms.
export function floorPlanFromLegacyRooms(rooms: readonly RoomPlacement[]): FloorPlan {
  const floor = migrateFloorV8ToV9({ rooms: [...rooms] }).floor;
  rememberWrittenRooms(floor, rooms.map(bakePlacement));
  return floor;
}

// Writes edited legacy rooms back onto `base`, the floor they were read from
// (selectLegacyFloor), by id:
// - vertices move, appear and disappear by id (a moved vertex moves every wall
//   on it); a new vertex whose id another room already uses is renamed;
// - walls change start/end, name, height, openness and centerline by id; the
//   name lands in the face's `sideNames` (and the wall's own name when it
//   bounds one room); a new wall gets the migration's shape (hairline, body
//   outward); thickness, body side and the other side's name are untouched;
// - partitions move their two vertices and change their fields by id;
// - added rooms are restructured as the migration does and appended; removed
//   rooms drop their own walls and partitions, while a wall they shared stays;
// - every anchor is recomputed with the migration's rule.
// Splitting, merging or removing one face of a shared wall is not expressible
// here and throws (unreachable before v10, which ports those edits natively).
// Only what differs from what the rooms read is written.
export function writeLegacyRooms(base: FloorPlan, nextRooms: readonly RoomPlacement[]): FloorPlan {
  const before = selectLegacyFloor({ floor: base }).rooms;
  const after = nextRooms.map(bakePlacement);
  const beforeById = new Map(before.map((p) => [p.roomId, p.room]));
  const afterIds = new Set(after.map((p) => p.roomId));
  const kept = after.filter((p) => beforeById.has(p.roomId));

  const vertices: PlanVertex[] = base.vertices.map((v) => ({ ...v }));
  const walls: PlanWall[] = base.walls.map((w) => ({ ...w }));
  const vertexById = (id: string) => vertices.find((v) => v.id === id);
  const wallById = (id: string) => walls.find((w) => w.id === id);
  const removeWall = (id: string) => {
    const i = walls.findIndex((w) => w.id === id);
    if (i !== -1) walls.splice(i, 1);
  };
  const takenVertexIds = new Set(vertices.map((v) => v.id));
  const renamesByRoom = new Map<string, Map<string, string>>();

  // Vertices, per kept room. A room's vertex ids are only unique within it, so
  // a new one may collide with another room's. Only coordinates that differ
  // from what the room read are written, so a room that merely copied its
  // arrays cannot undo another room's move of a vertex they share.
  for (const { roomId, room } of kept) {
    const beforeRoom = beforeById.get(roomId) as Room;
    if (beforeRoom.vertices === room.vertices) continue;
    const own = new Map(beforeRoom.vertices.map((v) => [v.id, v]));
    const renames = new Map<string, string>();
    renamesByRoom.set(roomId, renames);
    room.vertices.forEach((v, k) => {
      const read = own.get(v.id);
      if (read) {
        if (v.xMm !== read.xMm || v.yMm !== read.yMm) {
          const stored = vertexById(v.id) as PlanVertex;
          stored.xMm = v.xMm;
          stored.yMm = v.yMm;
        }
        return;
      }
      const id = takenVertexIds.has(v.id) ? uniqueId(`${v.id}-${roomId}`, takenVertexIds) : v.id;
      if (id !== v.id) renames.set(v.id, id);
      takenVertexIds.add(id);
      const prev = room.vertices[k - 1];
      const next = room.vertices.slice(k + 1).map((n) => renames.get(n.id) ?? n.id);
      insertNear(
        vertices,
        { id, xMm: v.xMm, yMm: v.yMm },
        prev && (renames.get(prev.id) ?? prev.id),
        next
      );
    });
  }

  // Boundary walls, across every room: a shared wall's two faces arrive from
  // two rooms and both write to one stored wall. A wall is shared when more
  // than one room read a face of it — never inferred from the id spelling,
  // which v10 makes `W#a` / `W#b` for every room wall.
  const beforeWalls = new Map<string, { wall: Wall; roomId: string }>();
  const faceCount = new Map<string, number>();
  for (const p of before) {
    for (const wall of p.room.walls) {
      beforeWalls.set(wall.id, { wall, roomId: p.roomId });
      const { wallId } = parseSurfaceId(wall.id);
      faceCount.set(wallId, (faceCount.get(wallId) ?? 0) + 1);
    }
  }
  const isShared = (wallId: string) => (faceCount.get(wallId) ?? 0) > 1;
  const afterWallIds = new Set(kept.flatMap((p) => p.room.walls.map((w) => w.id)));
  const keptWallIds = new Set(
    kept.flatMap((p) => p.room.walls.map((w) => parseSurfaceId(w.id).wallId))
  );
  for (const [legacyId, { roomId }] of beforeWalls) {
    if (afterWallIds.has(legacyId)) continue;
    const { wallId } = parseSurfaceId(legacyId);
    if (afterIds.has(roomId)) {
      // A room that stays dropped this face (a merge): only its own wall can go.
      if (isShared(wallId)) {
        throw new Error(`The face ${legacyId} of a shared wall cannot be removed by a room edit.`);
      }
      removeWall(wallId);
    } else if (!keptWallIds.has(wallId)) {
      // A deleted room's wall goes unless a room that stays still uses it.
      removeWall(wallId);
    }
  }
  for (const { roomId, room } of kept) {
    const renames = renamesByRoom.get(roomId);
    const vid = (id: string) => renames?.get(id) ?? id;
    const interior: WallSide = signedAreaMm2(loopPolygon(room)) >= 0 ? "a" : "b";
    room.walls.forEach((aw, k) => {
      const parsed = parseSurfaceId(aw.id);
      const reversed = parsed.side === "b";
      const startOf = (w: Wall) => vid(reversed ? w.endVertexId : w.startVertexId);
      const endOf = (w: Wall) => vid(reversed ? w.startVertexId : w.endVertexId);
      const previous = beforeWalls.get(aw.id);
      if (previous) {
        const was = previous.wall;
        if (was === aw) return;
        // Field by field against what the room read, so one room's edit of a
        // shared wall is not undone by the other room's unchanged copy.
        const stored = wallById(parsed.wallId) as PlanWall;
        const shared = isShared(parsed.wallId);
        if (startOf(aw) !== startOf(was) || endOf(aw) !== endOf(was)) {
          // A split or merge rewires the wall; a shared wall's other face
          // would be left on vertices this room no longer uses.
          if (shared) {
            throw new Error(
              `The shared wall ${parsed.wallId} cannot be split or merged by a room edit.`
            );
          }
          stored.startVertexId = startOf(aw);
          stored.endVertexId = endOf(aw);
        }
        if (aw.name !== was.name) {
          const side = parsed.side ?? getSurface(base, aw.id)?.side ?? interior;
          stored.sideNames = { ...stored.sideNames, [side]: aw.name };
          if (!shared) stored.name = aw.name;
        }
        if (aw.heightMm !== was.heightMm) stored.heightMm = aw.heightMm;
        if (aw.isOpenSide !== was.isOpenSide) {
          if (aw.isOpenSide === true) stored.isOpenSide = true;
          else delete stored.isOpenSide;
        }
        if (aw.defaultCenterlineHeightMm !== was.defaultCenterlineHeightMm) {
          if (aw.defaultCenterlineHeightMm !== undefined) {
            stored.defaultCenterlineHeightMm = aw.defaultCenterlineHeightMm;
          } else delete stored.defaultCenterlineHeightMm;
        }
        return;
      }
      if (wallById(parsed.wallId)) {
        throw new Error(`Wall ${aw.id} cannot be added by a room edit.`);
      }
      const side = parsed.side ?? interior;
      const wall: PlanWall = {
        id: parsed.wallId,
        name: aw.name,
        sideNames: side === "a" ? { a: aw.name } : { b: aw.name },
        startVertexId: startOf(aw),
        endVertexId: endOf(aw),
        heightMm: aw.heightMm,
        thicknessMm: 0,
        bodySide: side === "a" ? "b" : "a"
      };
      if (aw.isOpenSide === true) wall.isOpenSide = true;
      if (aw.defaultCenterlineHeightMm !== undefined) {
        wall.defaultCenterlineHeightMm = aw.defaultCenterlineHeightMm;
      }
      const prev = room.walls[k - 1];
      const next = room.walls.slice(k + 1).map((n) => parseSurfaceId(n.id).wallId);
      insertNear(walls, wall, prev && parseSurfaceId(prev.id).wallId, next);
    });
  }

  // Partitions, across every room: one may change rooms in an edit.
  const beforeParts = new Map<string, FreestandingWall>();
  for (const p of before) for (const fw of p.room.freestandingWalls) beforeParts.set(fw.id, fw);
  const afterParts = kept.flatMap((p) => p.room.freestandingWalls);
  const afterPartIds = new Set(afterParts.map((fw) => fw.id));
  for (const id of beforeParts.keys()) if (!afterPartIds.has(id)) removeWall(id);
  for (const fw of afterParts) {
    const previous = beforeParts.get(fw.id);
    if (previous === fw) continue;
    let stored = previous ? wallById(fw.id) : undefined;
    if (!stored) {
      if (wallById(fw.id)) throw new Error(`Wall ${fw.id} cannot be added by a room edit.`);
      const startId = uniqueId(`${fw.id}-start`, takenVertexIds);
      takenVertexIds.add(startId);
      const endId = uniqueId(`${fw.id}-end`, takenVertexIds);
      takenVertexIds.add(endId);
      vertices.push({ id: startId, xMm: 0, yMm: 0 }, { id: endId, xMm: 0, yMm: 0 });
      stored = {
        id: fw.id,
        name: fw.name,
        startVertexId: startId,
        endVertexId: endId,
        heightMm: 0,
        thicknessMm: 0
      };
      walls.push(stored);
    }
    const start = vertexById(stored.startVertexId) as PlanVertex;
    const end = vertexById(stored.endVertexId) as PlanVertex;
    if (!previous || fw.startXMm !== previous.startXMm || fw.startYMm !== previous.startYMm) {
      start.xMm = fw.startXMm;
      start.yMm = fw.startYMm;
    }
    if (!previous || fw.endXMm !== previous.endXMm || fw.endYMm !== previous.endYMm) {
      end.xMm = fw.endXMm;
      end.yMm = fw.endYMm;
    }
    stored.name = fw.name;
    stored.heightMm = fw.heightMm;
    stored.thicknessMm = fw.thicknessMm;
    if (fw.defaultCenterlineHeightMm !== undefined) {
      stored.defaultCenterlineHeightMm = fw.defaultCenterlineHeightMm;
    } else delete stored.defaultCenterlineHeightMm;
  }

  // Added rooms: the migration's restructure, with vertex ids kept unique.
  for (const placement of after) {
    if (beforeById.has(placement.roomId)) continue;
    const fresh = migrateFloorV8ToV9({
      rooms: [withUniqueVertexIds(placement, takenVertexIds)]
    }).floor;
    for (const v of fresh.vertices) {
      if (takenVertexIds.has(v.id)) throw new Error(`Vertex ${v.id} is already in use.`);
      takenVertexIds.add(v.id);
    }
    if (fresh.walls.some((w) => wallById(w.id))) {
      throw new Error(`Room ${placement.roomId} reuses a wall id.`);
    }
    vertices.push(...fresh.vertices);
    walls.push(...fresh.walls);
  }

  // Drop vertices no wall uses any more.
  const usedVertexIds = new Set(walls.flatMap((w) => [w.startVertexId, w.endVertexId]));
  // Anchors come from the floor as written, not from the rooms handed in: a
  // room that did not change still holds the old position of a vertex another
  // room moved, and an anchor from it could land in the other room.
  const stored = new Map(vertices.map((v) => [v.id, v]));
  const anchors = legacyAnchors(
    after.map((p) => {
      if (!beforeById.has(p.roomId)) return loopPolygon(p.room);
      const renames = renamesByRoom.get(p.roomId);
      return p.room.walls.map((w) => {
        const v = stored.get(renames?.get(w.startVertexId) ?? w.startVertexId) as PlanVertex;
        return { xMm: v.xMm, yMm: v.yMm };
      });
    })
  );
  const floor: FloorPlan = {
    vertices: vertices.filter((v) => usedVertexIds.has(v.id)),
    walls,
    rooms: after.map((p, i) => ({
      id: p.room.id,
      name: p.room.name,
      heightMm: p.room.heightMm,
      anchor: anchors[i]
    }))
  };
  rememberWrittenRooms(floor, after);
  return floor;
}

// A room's polygon from its wall loop (not the vertices array order).
function loopPolygon(room: Room): Point[] {
  const byId = new Map(room.vertices.map((v) => [v.id, v]));
  const points: Point[] = [];
  for (const w of room.walls) {
    const v = byId.get(w.startVertexId);
    if (v) points.push({ xMm: v.xMm, yMm: v.yMm });
  }
  return points;
}

function uniqueId(base: string, taken: ReadonlySet<string>): string {
  let id = base;
  for (let k = 2; taken.has(id); k += 1) id = `${base}-${k}`;
  return id;
}

// Inserts `item` after the entry with id `prevId`; with no previous entry,
// before the first of `nextIds` present; otherwise at the end. Keeps a room's
// new vertex or wall in loop order within the stored arrays.
function insertNear<T extends { id: string }>(
  list: T[],
  item: T,
  prevId: string | undefined,
  nextIds: readonly string[]
): void {
  if (prevId !== undefined) {
    const i = list.findIndex((x) => x.id === prevId);
    if (i !== -1) {
      list.splice(i + 1, 0, item);
      return;
    }
  }
  for (const nextId of nextIds) {
    const i = list.findIndex((x) => x.id === nextId);
    if (i !== -1) {
      list.splice(i, 0, item);
      return;
    }
  }
  list.push(item);
}

// A new room's vertex ids are only unique within it; rename any another room
// already uses, and the walls that reference them.
function withUniqueVertexIds(placement: RoomPlacement, taken: ReadonlySet<string>): RoomPlacement {
  const renames = new Map<string, string>();
  const local = new Set(placement.room.vertices.map((v) => v.id));
  for (const v of placement.room.vertices) {
    if (!taken.has(v.id)) continue;
    const id = uniqueId(
      `${v.id}-${placement.roomId}`,
      new Set([...taken, ...local, ...renames.values()])
    );
    renames.set(v.id, id);
  }
  if (renames.size === 0) return placement;
  const vid = (id: string) => renames.get(id) ?? id;
  return {
    ...placement,
    room: {
      ...placement.room,
      vertices: placement.room.vertices.map((v) => ({ ...v, id: vid(v.id) })),
      walls: placement.room.walls.map((w) => ({
        ...w,
        startVertexId: vid(w.startVertexId),
        endVertexId: vid(w.endVertexId)
      }))
    }
  };
}

function bakePlacement(placement: RoomPlacement): RoomPlacement {
  const { offsetXMm: dx, offsetYMm: dy, room } = placement;
  if (dx === 0 && dy === 0) return placement;
  return {
    ...placement,
    offsetXMm: 0,
    offsetYMm: 0,
    room: {
      ...room,
      vertices: room.vertices.map((v) => ({ ...v, xMm: v.xMm + dx, yMm: v.yMm + dy })),
      freestandingWalls: room.freestandingWalls.map((w) => ({
        ...w,
        startXMm: w.startXMm + dx,
        startYMm: w.startYMm + dy,
        endXMm: w.endXMm + dx,
        endYMm: w.endYMm + dy
      }))
    }
  };
}

// Test hook for the write round-trip tests: what the last legacy writer handed
// over for this floor, baked to floor space.
export function writtenLegacyRooms(floor: FloorPlan): readonly RoomPlacement[] | undefined {
  return writtenRoomsOf(floor);
}

function deepFreeze(value: unknown): void {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
}
