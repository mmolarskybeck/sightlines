import { describe, expect, it } from "vitest";
import { createRectangularRoomPlacement } from "../geometry/createRoom";
import { createBlankProject } from "../newProject";
import type { RoomPlacement } from "../project";
import { parseProject } from "../schema/projectSchema";
import { getRoom, getRoomsStrict } from "./floorViews";
import {
  floorPlanFromLegacyRooms,
  selectLegacyFloor,
  selectLegacyFloorStrict,
  writeLegacyRooms
} from "./legacyFloor";
import type { FloorPlan, PlanWall } from "./types";

function rect(roomId: string, offsetXMm = 0): RoomPlacement {
  return createRectangularRoomPlacement({
    roomId,
    name: roomId,
    widthMm: 4000,
    depthMm: 3000,
    heightMm: 3000,
    offsetXMm,
    offsetYMm: 0
  });
}

// A rectangle whose second and third corners are swapped: its walls cross.
function bowtie(roomId: string): RoomPlacement {
  const placement = rect(roomId);
  const [nw, ne, se, sw] = placement.room.vertices;
  return {
    ...placement,
    room: {
      ...placement.room,
      vertices: [nw, { ...ne, xMm: se.xMm, yMm: se.yMm }, { ...se, xMm: ne.xMm, yMm: ne.yMm }, sw]
    }
  };
}

describe("legacy floor seam", () => {
  it("keeps each of two identical-footprint rooms on its own walls", () => {
    const floor = floorPlanFromLegacyRooms([rect("A"), rect("B")]);
    const rooms = selectLegacyFloor({ floor }).rooms;
    expect(rooms.map((r) => r.roomId)).toEqual(["A", "B"]);
    expect(rooms[0].room.walls.map((w) => w.id)).toEqual(rect("A").room.walls.map((w) => w.id));
    expect(rooms[1].room.walls.map((w) => w.id)).toEqual(rect("B").room.walls.map((w) => w.id));
  });

  it("rejects a v9 floor with two rooms anchored in one face", () => {
    const floor = floorPlanFromLegacyRooms([rect("A")]);
    const crowded = {
      ...floor,
      rooms: [...floor.rooms, { id: "B", name: "B", heightMm: 3000, anchor: floor.rooms[0].anchor }]
    };
    expect(() => selectLegacyFloorStrict(crowded)).toThrow(/no enclosed area/);
    const project = { ...createBlankProject("Crowded"), floor: crowded };
    expect(() => parseProject(project)).toThrow(/no enclosed area/);
  });

  it("falls back to the written rooms for a self-crossing preview, but never in strict mode", () => {
    const floor = floorPlanFromLegacyRooms([bowtie("A")]);
    expect(selectLegacyFloor({ floor }).rooms[0].room.vertices).toEqual(bowtie("A").room.vertices);
    expect(() => selectLegacyFloorStrict(floor)).toThrow(/no enclosed area/);
    const project = { ...createBlankProject("Bowtie"), floor };
    expect(() => parseProject(project)).toThrow(/no enclosed area/);
  });

  it("freezes the shared view in dev and test builds", () => {
    const floor = floorPlanFromLegacyRooms([rect("A")]);
    const view = selectLegacyFloor({ floor });
    expect(() => (view.rooms as RoomPlacement[]).push(rect("B"))).toThrow(TypeError);
    expect(() => {
      (view.rooms[0].room as { name: string }).name = "Renamed";
    }).toThrow(TypeError);
  });
});

// Two 4 m × 3 m rooms side by side, sharing the wall s at x = 4000 (a floor
// only v10's twin merge can make). s is 200 mm thick, body on side b.
function twoRooms(): FloorPlan {
  const v = (id: string, xMm: number, yMm: number) => ({ id, xMm, yMm });
  const w = (id: string, s: string, e: string, extra: Partial<PlanWall> = {}): PlanWall => ({
    id,
    name: id,
    sideNames: { a: id },
    startVertexId: s,
    endVertexId: e,
    heightMm: 3000,
    thicknessMm: 0,
    bodySide: "b",
    ...extra
  });
  return {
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
      w("s", "p1", "p4", { thicknessMm: 200, sideNames: { a: "East", b: "West" } }),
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
  };
}

function editRoom(
  floor: FloorPlan,
  roomId: string,
  edit: (room: RoomPlacement["room"]) => RoomPlacement["room"]
): RoomPlacement[] {
  return selectLegacyFloor({ floor }).rooms.map((p) =>
    p.roomId === roomId ? { ...p, room: edit(p.room) } : p
  );
}

describe("legacy view and writer over a shared wall", () => {
  it("reads the far face of a shared wall as W#b, running end to start, in loop order", () => {
    const room = selectLegacyFloor({ floor: twoRooms() }).rooms[1].room;
    expect(room.walls.map((w) => [w.id, w.startVertexId, w.endVertexId, w.name])).toEqual([
      ["s#b", "p4", "p1", "West"],
      ["e1", "p1", "p2", "e1"],
      ["e2", "p2", "p3", "e2"],
      ["e3", "p3", "p4", "e3"]
    ]);
    expect(room.vertices.map((v) => v.id)).toEqual(["p4", "p1", "p2", "p3"]);
  });

  it("leaves a shared wall's thickness, body side and names alone on an unrelated edit", () => {
    const floor = twoRooms();
    const next = writeLegacyRooms(
      floor,
      editRoom(floor, "A", (r) => ({ ...r, name: "Gallery" }))
    );
    expect(next.walls).toEqual(floor.walls);
    expect(next.vertices).toEqual(floor.vertices);
    expect(next.rooms.map((r) => r.name)).toEqual(["Gallery", "B"]);
    expect(getRoom(next, "B")?.boundary.map((s) => s.id)).toEqual(["s#b", "e1", "e2", "e3"]);
  });

  it("moves a shared vertex for both rooms", () => {
    const floor = twoRooms();
    const next = writeLegacyRooms(
      floor,
      editRoom(floor, "A", (r) => ({
        ...r,
        vertices: r.vertices.map((v) => (v.id === "p1" ? { ...v, yMm: -500 } : v))
      }))
    );
    expect(next.vertices.find((v) => v.id === "p1")).toEqual({ id: "p1", xMm: 4000, yMm: -500 });
    expect(getRoom(next, "B")?.polygon).toContainEqual({ xMm: 4000, yMm: -500 });
    expect(next.walls.find((w) => w.id === "s")?.thicknessMm).toBe(200);
  });

  it("renames only the face a room sees", () => {
    const floor = twoRooms();
    const next = writeLegacyRooms(
      floor,
      editRoom(floor, "B", (r) => ({
        ...r,
        walls: r.walls.map((w) => (w.id === "s#b" ? { ...w, name: "Long wall" } : w))
      }))
    );
    const s = next.walls.find((w) => w.id === "s");
    expect(s?.sideNames).toEqual({ a: "East", b: "Long wall" });
    expect(s?.name).toBe("s");
  });

  it("keeps the shared wall when one of its rooms is deleted", () => {
    const floor = twoRooms();
    const rooms = selectLegacyFloor({ floor }).rooms.filter((p) => p.roomId !== "A");
    const next = writeLegacyRooms(floor, rooms);
    expect(next.walls.map((w) => w.id)).toEqual(["s", "e1", "e2", "e3"]);
    expect(next.vertices.map((v) => v.id)).toEqual(["p1", "p2", "p3", "p4"]);
    expect(next.rooms.map((r) => r.id)).toEqual(["B"]);
    // The survivor still reads side b, so its face keeps id and frame: a loop.
    const [survivor] = selectLegacyFloor({ floor: next }).rooms;
    const walls = survivor!.room.walls;
    expect(walls.map((w) => w.id)).toContain("s#b");
    walls.forEach((w, i) => {
      expect(w.endVertexId).toBe(walls[(i + 1) % walls.length]!.startVertexId);
    });
  });

  it("refuses to drop one face of a shared wall from a room that stays", () => {
    const floor = twoRooms();
    const rooms = editRoom(floor, "B", (r) => ({
      ...r,
      walls: r.walls.filter((w) => w.id !== "s#b")
    }));
    expect(() => writeLegacyRooms(floor, rooms)).toThrow(/shared wall/);
  });
  it("refuses to split a shared wall", () => {
    const floor = twoRooms();
    const rooms = editRoom(floor, "A", (r) => ({
      ...r,
      vertices: [...r.vertices, { id: "n1", xMm: 4000, yMm: 1500 }],
      walls: r.walls.flatMap((w) =>
        w.id === "s"
          ? [
              { ...w, endVertexId: "n1" },
              { ...w, id: "A-split", startVertexId: "n1", endVertexId: "p4" }
            ]
          : [w]
      )
    }));
    expect(() => writeLegacyRooms(floor, rooms)).toThrow(/split or merged/);
  });

  it("refuses to merge a shared wall with its neighbour", () => {
    const floor = twoRooms();
    const rooms = editRoom(floor, "A", (r) => ({
      ...r,
      vertices: r.vertices.filter((v) => v.id !== "p4"),
      walls: r.walls
        .filter((w) => w.id !== "w2")
        .map((w) => (w.id === "s" ? { ...w, endVertexId: "p5" } : w))
    }));
    expect(() => writeLegacyRooms(floor, rooms)).toThrow(/split or merged/);
  });

  it("anchors the other room from the floor as written when a shared wall moves past its anchor", () => {
    const floor = twoRooms();
    const next = writeLegacyRooms(
      floor,
      editRoom(floor, "A", (r) => ({
        ...r,
        vertices: r.vertices.map((v) => (v.id === "p1" || v.id === "p4" ? { ...v, xMm: 7000 } : v))
      }))
    );
    expect(() => getRoomsStrict(next)).not.toThrow();
    const anchorB = next.rooms[1].anchor;
    expect(anchorB.xMm).toBeGreaterThan(7000);
    expect(anchorB.xMm).toBeLessThan(8000);
  });

  it("removes a shared wall when both of its rooms are deleted", () => {
    const next = writeLegacyRooms(twoRooms(), []);
    expect(next).toEqual({ vertices: [], walls: [], rooms: [] });
  });

  it("does not let one room's unchanged copy undo the other room's edit of a shared wall", () => {
    const floor = twoRooms();
    const rooms = selectLegacyFloor({ floor }).rooms.map((p) => {
      if (p.roomId === "A") {
        return {
          ...p,
          room: {
            ...p.room,
            vertices: p.room.vertices.map((v) => (v.id === "p1" ? { ...v, yMm: -500 } : v)),
            walls: p.room.walls.map((w) => (w.id === "s" ? { ...w, heightMm: 2500 } : w))
          }
        };
      }
      return {
        ...p,
        room: {
          ...p.room,
          vertices: p.room.vertices.map((v) => ({ ...v })),
          walls: p.room.walls.map((w) => (w.id === "s#b" ? { ...w, name: "Long wall" } : { ...w }))
        }
      };
    });
    const next = writeLegacyRooms(floor, rooms);
    expect(next.vertices.find((v) => v.id === "p1")?.yMm).toBe(-500);
    const s = next.walls.find((w) => w.id === "s");
    expect(s?.heightMm).toBe(2500);
    expect(s?.sideNames).toEqual({ a: "East", b: "Long wall" });
  });
});
