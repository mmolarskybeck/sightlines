import { describe, expect, it } from "vitest";
import { wallModelCorpus } from "../../test/wallModelCorpus";
import type { Floor, RoomPlacement } from "../project";
import { legacyRoomsView } from "./legacyRoomsView";
import { migrateFloorV8ToV9 } from "./migrateV9";
import type { FloorPlan } from "./types";
import { selectLegacyFloor } from "./legacyFloor";

// What the view should return: offsets baked into coordinates, placements zeroed.
function bake(floor: Floor): RoomPlacement[] {
  return floor.rooms.map((p) => ({
    roomId: p.roomId,
    offsetXMm: 0,
    offsetYMm: 0,
    rotationDeg: 0,
    room: {
      ...p.room,
      vertices: p.room.vertices.map((v) => ({
        ...v,
        xMm: v.xMm + p.offsetXMm,
        yMm: v.yMm + p.offsetYMm
      })),
      freestandingWalls: p.room.freestandingWalls.map((w) => ({
        ...w,
        startXMm: w.startXMm + p.offsetXMm,
        startYMm: w.startYMm + p.offsetYMm,
        endXMm: w.endXMm + p.offsetXMm,
        endYMm: w.endYMm + p.offsetYMm
      }))
    }
  }));
}

describe("legacyRoomsView", () => {
  describe.each(wallModelCorpus.map((entry) => [entry.name, entry] as const))(
    "round trip: %s",
    (_name, entry) => {
      it("matches the baked legacy floor", () => {
        expect(legacyRoomsView(migrateFloorV8ToV9(selectLegacyFloor(entry.project)).floor)).toEqual(
          bake(selectLegacyFloor(entry.project))
        );
      });
    }
  );

  describe.each([
    ["orphan partition", [7000, 1000, 7000, 3000]],
    ["diagonal partition", [1234.567, 987.654, 4321.123, 3210.987]]
  ] as const)("%s", (_label, [sx, sy, ex, ey]) => {
    it("round trips into room A", () => {
      const coords: Array<[number, number]> = [
        [0, 0],
        [6000, 0],
        [6000, 4000],
        [0, 4000]
      ];
      const vertices = coords.map(([xMm, yMm], i) => ({ id: `v${i}`, xMm, yMm }));
      const legacy: Floor = {
        rooms: [
          {
            roomId: "A",
            offsetXMm: 0,
            offsetYMm: 0,
            rotationDeg: 0,
            room: {
              id: "A",
              name: "Room A",
              heightMm: 3200,
              vertices,
              walls: vertices.map((v, i) => ({
                id: `A-w${i}`,
                roomId: "A",
                name: `Wall ${i}`,
                startVertexId: v.id,
                endVertexId: vertices[(i + 1) % 4].id,
                heightMm: 3000
              })),
              freestandingWalls: [
                {
                  id: "A-p1",
                  roomId: "A",
                  name: "Partition",
                  startXMm: sx,
                  startYMm: sy,
                  endXMm: ex,
                  endYMm: ey,
                  heightMm: 2500,
                  thicknessMm: 100
                }
              ]
            }
          }
        ]
      };
      expect(legacyRoomsView(migrateFloorV8ToV9(legacy).floor)).toEqual(bake(legacy));
    });
  });

  it("throws when a room anchor is outside every face", () => {
    const floor: FloorPlan = {
      vertices: [
        { id: "a", xMm: 0, yMm: 0 },
        { id: "b", xMm: 4000, yMm: 0 },
        { id: "c", xMm: 4000, yMm: 4000 },
        { id: "d", xMm: 0, yMm: 4000 }
      ],
      walls: [
        ["w1", "a", "b"],
        ["w2", "b", "c"],
        ["w3", "c", "d"],
        ["w4", "d", "a"]
      ].map(([id, s, e]) => ({
        id,
        name: id,
        startVertexId: s,
        endVertexId: e,
        heightMm: 3000,
        thicknessMm: 0,
        bodySide: "b" as const
      })),
      rooms: [{ id: "r1", name: "R", heightMm: 3000, anchor: { xMm: 9000, yMm: 9000 } }]
    };
    expect(() => legacyRoomsView(floor)).toThrow("Room r1 has no legacy-representable face.");
  });
});
