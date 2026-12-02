import { describe, expect, it } from "vitest";
import { createRectangularRoomPlacement } from "../geometry/createRoom";
import { createBlankProject } from "../newProject";
import type { RoomPlacement } from "../project";
import { parseProject } from "../schema/projectSchema";
import { floorPlanFromLegacyRooms, selectLegacyFloor, selectLegacyFloorStrict } from "./legacyFloor";
import { legacyRoomsView } from "./legacyRoomsView";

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
    room: { ...placement.room, vertices: [nw, { ...ne, xMm: se.xMm, yMm: se.yMm }, { ...se, xMm: ne.xMm, yMm: ne.yMm }, sw] }
  };
}

describe("legacy floor seam", () => {
  it("keeps each of two identical-footprint rooms on its own walls", () => {
    const floor = floorPlanFromLegacyRooms([rect("A"), rect("B")]);
    const rooms = legacyRoomsView(floor);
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
    expect(() => legacyRoomsView(crowded)).toThrow(/legacy-representable/);
    const project = { ...createBlankProject("Crowded"), floor: crowded };
    expect(() => parseProject(project)).toThrow(/legacy-representable/);
  });

  it("falls back to the written rooms for a self-crossing preview, but never in strict mode", () => {
    const floor = floorPlanFromLegacyRooms([bowtie("A")]);
    expect(selectLegacyFloor({ floor }).rooms[0].room.vertices).toEqual(bowtie("A").room.vertices);
    expect(() => selectLegacyFloorStrict(floor)).toThrow(/legacy-representable/);
    const project = { ...createBlankProject("Bowtie"), floor };
    expect(() => parseProject(project)).toThrow(/legacy-representable/);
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
