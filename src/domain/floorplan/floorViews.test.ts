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
import { createRectangularRoomPlacement } from "../geometry/createRoom";
import type { RoomPlacement } from "../project";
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
import { claimRoomFaces, deriveFaces } from "./faces";
import { floorPlanFromLegacyRooms, selectLegacyFloor } from "./legacyFloor";
import { legacyRoomsView } from "./legacyRoomsView";
import type { FloorPlan, PlanWall } from "./types";

// Fields both shapes carry: the facade adds kind/wallId/side (and thickness on
// boundary walls), and the legacy partition faces carry face/freestandingWallId.
function common(wall: object): Record<string, unknown> {
  const {
    kind,
    wallId: _w,
    side: _s,
    face: _f,
    freestandingWallId: _fw,
    ...rest
  } = wall as Record<string, unknown>;
  if (kind === "boundary") delete rest.thicknessMm;
  return rest;
}

// The read API derives natively (slice 3b) but must give every reader exactly
// what the legacy view gave on every legacy-representable floor.
describe.each(wallModelCorpus)("floorViews ≡ legacy helpers: $name", ({ project }) => {
  const legacy = selectLegacyFloor(project);
  const floor = project.floor;

  it("derives every room natively, with no legacy fallback", () => {
    expect(claimRoomFaces(floor, deriveFaces(floor)).every((face) => face !== null)).toBe(true);
  });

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

// Slice 3b: shapes the legacy view cannot express, derived natively.
describe("floorViews native derivation", () => {
  const v = (id: string, xMm: number, yMm: number) => ({ id, xMm, yMm });
  const w = (
    id: string,
    startVertexId: string,
    endVertexId: string,
    extra: Partial<PlanWall> = {}
  ): PlanWall => ({
    id,
    name: id,
    startVertexId,
    endVertexId,
    heightMm: 3000,
    thicknessMm: 0,
    bodySide: "b",
    ...extra
  });
  // Two 4 m × 3 m rooms side by side, sharing the wall s at x = 4000.
  const twoRooms = (shared: Partial<PlanWall> = {}): FloorPlan => ({
    vertices: [
      v("p0", 0, 0),
      v("p1", 4000, 0),
      v("p2", 8000, 0),
      v("p3", 8000, 3000),
      v("p4", 4000, 3000),
      v("p5", 0, 3000)
    ],
    walls: [
      w("w1", "p0", "p1"),
      w("s", "p1", "p4", shared),
      w("w2", "p4", "p5"),
      w("w3", "p5", "p0"),
      w("e1", "p1", "p2"),
      w("e2", "p2", "p3"),
      w("e3", "p3", "p4")
    ],
    rooms: [
      { id: "A", name: "A", heightMm: 3000, anchor: { xMm: 2000, yMm: 1500 } },
      { id: "B", name: "B", heightMm: 3000, anchor: { xMm: 6000, yMm: 1500 } }
    ]
  });

  it("gives each room its own face of a shared wall, with distinct ids", () => {
    const floor = twoRooms({ sideNames: { a: "East", b: "West" } });
    expect(() => legacyRoomsView(floor)).toThrow(/legacy-representable/);
    expect(getRoom(floor, "A")?.boundary.map((s) => s.id)).toEqual(["w1", "s#a", "w2", "w3"]);
    expect(getRoom(floor, "B")?.boundary.map((s) => s.id)).toEqual(["s#b", "e1", "e2", "e3"]);
    expect(getRoom(floor, "B")?.polygon).toEqual([
      { xMm: 4000, yMm: 3000 },
      { xMm: 4000, yMm: 0 },
      { xMm: 8000, yMm: 0 },
      { xMm: 8000, yMm: 3000 }
    ]);
    const a = getSurface(floor, "s#a");
    const b = getSurface(floor, "s#b");
    expect([a?.roomId, a?.name, a?.side, a?.startVertexId]).toEqual(["A", "East", "a", "p1"]);
    // Side b runs end -> start, so its viewer (in B) is on its left.
    expect([b?.roomId, b?.name, b?.side, b?.startVertexId]).toEqual(["B", "West", "b", "p4"]);
    expect([b?.start.xMm, b?.start.yMm, b?.end.xMm, b?.end.yMm]).toEqual([4000, 3000, 4000, 0]);
    expect(getSurfaceRoom(floor, "s#b")?.id).toBe("B");
    expect(getPartitions(floor)).toEqual([]);
  });

  it("puts a thick shared wall's side-b face on the far side of its body", () => {
    const floor = twoRooms({ thicknessMm: 200, bodySide: "b" });
    const a = getSurface(floor, "s#a");
    const b = getSurface(floor, "s#b");
    expect([a?.start.xMm, a?.end.xMm, a?.lengthMm]).toEqual([4000, 4000, 3000]);
    expect([b?.start.xMm, b?.end.xMm, b?.lengthMm]).toEqual([4200, 4200, 3000]);
    expect(b?.startFloorMm).toEqual({ xMm: 4200, yMm: 3000 });
  });

  it("treats a wall poking in from the boundary as a partition, not boundary", () => {
    const base = twoRooms();
    const floor: FloorPlan = {
      vertices: [...base.vertices, v("q", 2000, 1500)],
      walls: [...base.walls, w("x", "p0", "q", { thicknessMm: 100, bodySide: undefined })],
      rooms: base.rooms
    };
    const room = getRoom(floor, "A");
    expect(room?.boundary.map((s) => s.id)).toEqual(["w1", "s#a", "w2", "w3"]);
    expect(room?.polygon).toHaveLength(4);
    expect(room?.partitions.map((p) => p.wallId)).toEqual(["x"]);
    expect(room?.partitionFaces.map((f) => f.id)).toEqual(["x#a", "x#b"]);
    expect(getPartitions(floor).map((p) => p.roomId)).toEqual(["A"]);
  });

  it("gives an antenna in an unroomed face to no room", () => {
    const base = twoRooms();
    const floor: FloorPlan = {
      vertices: [...base.vertices, v("q", 6000, 1500)],
      walls: [...base.walls, w("x", "p2", "q", { thicknessMm: 100, bodySide: undefined })],
      rooms: base.rooms.filter((r) => r.id === "A")
    };
    expect(getRoom(floor, "A")?.partitions).toEqual([]);
    expect(getPartitions(floor)).toEqual([]);
    expect(getSurface(floor, "x#a")).toBeNull();
  });

  it("keeps an antenna with its own room when a smaller overlapping room holds its midpoint", () => {
    const base = twoRooms();
    // A separate 1 m square room (its own component) over A's interior, and an
    // antenna from A's corner whose midpoint lies inside that square.
    const floor: FloorPlan = {
      vertices: [
        ...base.vertices,
        v("q", 2000, 1600),
        v("c0", 500, 400),
        v("c1", 1500, 400),
        v("c2", 1500, 1400),
        v("c3", 500, 1400)
      ],
      walls: [
        ...base.walls,
        w("x", "p0", "q", { thicknessMm: 100, bodySide: undefined }),
        w("k1", "c0", "c1"),
        w("k2", "c1", "c2"),
        w("k3", "c2", "c3"),
        w("k4", "c3", "c0")
      ],
      rooms: [...base.rooms, { id: "C", name: "C", heightMm: 3000, anchor: { xMm: 700, yMm: 600 } }]
    };
    expect(getRoom(floor, "A")?.partitions.map((p) => p.wallId)).toEqual(["x"]);
    expect(getRoom(floor, "C")?.partitions).toEqual([]);
  });

  it("offsets an off-center partition's faces by its body side", () => {
    const base = twoRooms();
    const floor: FloorPlan = {
      vertices: [...base.vertices, v("q", 2000, 1500)],
      walls: [...base.walls, w("x", "p0", "q", { thicknessMm: 100, bodySide: "a" })],
      rooms: base.rooms
    };
    const a = getSurface(floor, "x#a");
    const b = getSurface(floor, "x#b");
    // Body on side a: face a 100 mm off the line, face b on it (b runs q -> p0).
    expect(b?.start).toMatchObject({ xMm: 2000, yMm: 1500 });
    expect(b?.end).toMatchObject({ xMm: 0, yMm: 0 });
    expect(Math.hypot(a?.start.xMm ?? 0, a?.start.yMm ?? 0)).toBeCloseTo(100, 6);
  });

  const rect = (roomId: string): RoomPlacement =>
    createRectangularRoomPlacement({
      roomId,
      name: roomId,
      widthMm: 4000,
      depthMm: 3000,
      heightMm: 3000,
      offsetXMm: 0,
      offsetYMm: 0
    });

  it("keeps a legacy clockwise room's surfaces as the legacy view gives them", () => {
    const ccw = rect("A");
    const cw: RoomPlacement = {
      ...ccw,
      room: {
        ...ccw.room,
        walls: ccw.room.walls.map((wall) => ({
          ...wall,
          startVertexId: wall.endVertexId,
          endVertexId: wall.startVertexId
        }))
      }
    };
    const floor = floorPlanFromLegacyRooms([cw]);
    const byId = (list: object[]) =>
      Object.fromEntries(list.map((s) => [(s as { id: string }).id, common(s)]));
    expect(byId(getSurfaces(floor))).toEqual(byId(getFloorWalls(selectLegacyFloor({ floor }))));
    expect(getSurfaces(floor).every((s) => s.side === "b")).toBe(true);
  });

  it("falls back to the rooms as written for a self-crossing preview", () => {
    const placement = rect("A");
    const [nw, ne, se, sw] = placement.room.vertices;
    const bowtie: RoomPlacement = {
      ...placement,
      room: {
        ...placement.room,
        vertices: [nw, { ...ne, xMm: se.xMm, yMm: se.yMm }, { ...se, xMm: ne.xMm, yMm: ne.yMm }, sw]
      }
    };
    const floor = floorPlanFromLegacyRooms([bowtie]);
    expect(getRooms(floor)[0].polygon).toEqual(
      bowtie.room.vertices.map((p) => ({ xMm: p.xMm, yMm: p.yMm }))
    );
    expect(getRoomSurfaces(floor, "A").map((s) => s.id)).toEqual(
      bowtie.room.walls.map((x) => x.id)
    );
  });
});
