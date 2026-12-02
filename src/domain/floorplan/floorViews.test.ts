import { describe, expect, it } from "vitest";
import { wallModelCorpus } from "../../test/wallModelCorpus";
import {
  getFloorPartitions,
  getFreestandingFaces,
  roomIdContainingPoint
} from "../geometry/freestandingWalls";
import { getFloorWalls, getPlaceableFloorWalls } from "../geometry/planObjects";
import { getRoomPlaceableWalls } from "../geometry/placeableWalls";
import { getFloorBounds } from "../geometry/walls";
import {
  getFloorPlanBounds,
  getHangableSurfaces,
  getPartitions,
  getRoom,
  getRoomSurfaces,
  getRooms,
  getSurface,
  getSurfaceRoom,
  getSurfaces,
  roomIdAt
} from "./floorViews";
import { selectLegacyFloor } from "./legacyFloor";
import type { FloorPlan } from "./types";

// Fields both shapes carry: the facade adds kind/wallId/side (and thickness on
// boundary walls), and the legacy partition faces carry face/freestandingWallId.
function common(wall: object): Record<string, unknown> {
  const { kind, wallId: _w, side: _s, face: _f, freestandingWallId: _fw, ...rest } =
    wall as Record<string, unknown>;
  if (kind === "boundary") delete rest.thicknessMm;
  return rest;
}

// Slice 3a builds the read API over the legacy view: every reader that moves
// onto it must see exactly what it saw before.
describe.each(wallModelCorpus)("floorViews ≡ legacy helpers: $name", ({ project }) => {
  const legacy = selectLegacyFloor(project);
  const floor = project.floor;

  it("surfaces equal getFloorWalls / getProjectPlaceableWalls", () => {
    const surfaces = getSurfaces(floor);
    expect(surfaces.map(common)).toEqual(getFloorWalls(legacy).map(common));
    expect(surfaces.map((s) => s.id)).toEqual(
      legacy.rooms.flatMap((p) => getRoomPlaceableWalls(p.room)).map((w) => w.id)
    );
    expect(getHangableSurfaces(floor).map(common)).toEqual(
      getPlaceableFloorWalls(legacy).map(common)
    );
  });

  it("rooms carry their legacy polygon, boundary and partitions", () => {
    expect(getRooms(floor).map((r) => r.id)).toEqual(legacy.rooms.map((p) => p.roomId));
    for (const placement of legacy.rooms) {
      const room = getRoom(floor, placement.roomId);
      expect(room).not.toBeNull();
      expect(room?.name).toBe(placement.room.name);
      expect(room?.heightMm).toBe(placement.room.heightMm);
      expect(room?.polygon).toEqual(
        placement.room.vertices.map((v) => ({ xMm: v.xMm, yMm: v.yMm }))
      );
      expect(getRoomSurfaces(floor, placement.roomId).map((s) => s.id)).toEqual(
        getRoomPlaceableWalls(placement.room).map((w) => w.id)
      );
      expect(room?.partitionFaces.map(common)).toEqual(
        getFreestandingFaces(placement.room).map((f) => ({
          ...common(f),
          startFloorMm: { xMm: f.start.xMm, yMm: f.start.yMm },
          endFloorMm: { xMm: f.end.xMm, yMm: f.end.yMm }
        }))
      );
    }
  });

  it("partitions and bounds equal the legacy helpers", () => {
    expect(getPartitions(floor)).toEqual(getFloorPartitions(legacy));
    expect(getFloorPlanBounds(floor)).toEqual(getFloorBounds(legacy));
  });

  it("surface sides match the stored wall's interior / partition face", () => {
    for (const s of getSurfaces(floor)) {
      expect(getSurface(floor, s.id)).toBe(s);
      expect(getSurfaceRoom(floor, s.id)?.id).toBe(s.roomId);
      const wall = floor.walls.find((w) => w.id === s.wallId);
      expect(wall).toBeDefined();
      if (s.kind === "partition") expect(s.id).toBe(`${s.wallId}#${s.side}`);
      else {
        expect(s.side).toBe(wall?.bodySide === "a" ? "b" : "a");
        expect(s.thicknessMm).toBe(wall?.thicknessMm);
      }
    }
  });

  it("roomIdAt matches roomIdContainingPoint at every anchor", () => {
    for (const room of floor.rooms) {
      const hit = roomIdAt(floor, room.anchor);
      expect(hit).not.toBeNull();
      expect(hit).toBe(roomIdContainingPoint(project, room.anchor));
    }
  });
});

describe("floorViews edge cases", () => {
  const empty: FloorPlan = { vertices: [], walls: [], rooms: [] };
  const { project } = wallModelCorpus[0];

  it("an empty floor has no rooms, surfaces or partitions and zero bounds", () => {
    expect(getRooms(empty)).toEqual([]);
    expect(getSurfaces(empty)).toEqual([]);
    expect(getHangableSurfaces(empty)).toEqual([]);
    expect(getPartitions(empty)).toEqual([]);
    expect(getFloorPlanBounds(empty)).toEqual({
      minX: 0,
      minY: 0,
      maxX: 0,
      maxY: 0,
      width: 0,
      height: 0
    });
    expect(roomIdAt(empty, { xMm: 0, yMm: 0 })).toBeNull();
  });

  it("unknown ids and points outside every room give null or empty", () => {
    expect(getRoom(project.floor, "nope")).toBeNull();
    expect(getSurface(project.floor, "nope")).toBeNull();
    expect(getSurfaceRoom(project.floor, "nope")).toBeNull();
    expect(getRoomSurfaces(project.floor, "nope")).toEqual([]);
    expect(roomIdAt(project.floor, { xMm: -1e7, yMm: -1e7 })).toBeNull();
  });

  it("the views are memoised and frozen in dev/test", () => {
    expect(getSurfaces(project.floor)).toBe(getSurfaces(project.floor));
    expect(Object.isFrozen(getSurfaces(project.floor))).toBe(true);
    expect(Object.isFrozen(getRooms(project.floor)[0].polygon)).toBe(true);
  });
});
