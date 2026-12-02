import type { Floor, RoomPlacement } from "../project";
import { legacyRoomsView } from "./legacyRoomsView";
import { migrateFloorV8ToV9 } from "./migrateV9";
import type { FloorPlan } from "./types";

// The Phase 2 seam (docs/wall-model-plan.md §6). `Project.floor` stores the
// canonical FloorPlan (schema v9); code not yet moved to the floorplan API reads
// and writes the legacy per-room shape through these two functions. Phase 3
// deletes both.

const legacyFloorCache = new WeakMap<FloorPlan, Floor>();
// What floorPlanFromLegacyRooms was handed, baked to floor space. Read only
// when the derived view fails: a drag preview may briefly hold a shape the
// floor graph cannot express (a self-intersecting vertex drag), and it must
// still draw. Never consulted for a stored floor — schema validation, which
// runs on every save and load, sees a fresh object and stays strict.
const writtenRooms = new WeakMap<FloorPlan, RoomPlacement[]>();
// Floors whose cached view came from writtenRooms rather than the derivation.
const fallbackFloors = new WeakSet<FloorPlan>();

// The legacy per-room view of a stored floor: every placement has zero offsets
// and floor-space coordinates. Memoised on the floor object, so the result is
// referentially stable for as long as the floor is unchanged.
export function selectLegacyFloor(project: { floor: FloorPlan }): Floor {
  const cached = legacyFloorCache.get(project.floor);
  if (cached) return cached;
  try {
    return selectLegacyFloorStrict(project.floor);
  } catch (error) {
    const written = writtenRooms.get(project.floor);
    if (!written) throw error;
    fallbackFloors.add(project.floor);
    return cacheLegacy(project.floor, { rooms: written });
  }
}

// The derived view only, never the preview fallback: throws when the floor has
// no legacy view. Schema validation uses this, so its strictness does not
// depend on whether the floor object it sees was the one a writer produced.
export function selectLegacyFloorStrict(floor: FloorPlan): Floor {
  const cached = legacyFloorCache.get(floor);
  if (cached && !fallbackFloors.has(floor)) return cached;
  return cacheLegacy(floor, { rooms: legacyRoomsView(floor) });
}

function cacheLegacy(floor: FloorPlan, legacy: Floor): Floor {
  // The view is shared by every reader of this floor, so mutating it would
  // change what they see without changing what is stored. Dev and test builds
  // freeze it so such a write throws instead of silently not saving.
  if (import.meta.env?.DEV) deepFreeze(legacy);
  legacyFloorCache.set(floor, legacy);
  return legacy;
}

// The stored floor for legacy-shaped rooms: the v9 restructure, re-run in full,
// so offsets are baked in and every anchor is recomputed with the migration's
// rule. Reads derive the view from what is stored, not from the input rooms, so
// a write that does not round-trip shows up at once, not on the next reload;
// the input is kept only as the preview fallback above.
export function floorPlanFromLegacyRooms(rooms: readonly RoomPlacement[]): FloorPlan {
  const floor = migrateFloorV8ToV9({ rooms: [...rooms] }).floor;
  writtenRooms.set(floor, rooms.map(bakePlacement));
  return floor;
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

// Test hook for the Phase 2 write round-trip tests: what the last legacy writer
// handed floorPlanFromLegacyRooms for this floor, baked to floor space.
export function writtenLegacyRooms(floor: FloorPlan): RoomPlacement[] | undefined {
  return writtenRooms.get(floor);
}

function deepFreeze(value: unknown): void {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
}
