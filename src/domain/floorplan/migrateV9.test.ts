import { describe, expect, it } from "vitest";
import { isPointInPolygon } from "../geometry/polygon";
import type { Floor, FreestandingWall, RoomPlacement } from "../project";
import { deriveFaces, isPointInFace } from "./faces";
import { migrateFloorV8ToV9 } from "./migrateV9";

function legacyRoom(
  id: string,
  offsetXMm: number,
  offsetYMm: number,
  opts: {
    vertexPrefix?: string;
    open?: boolean;
    centerline?: number;
    partitions?: FreestandingWall[];
    size?: [number, number];
  } = {}
): RoomPlacement {
  const prefix = opts.vertexPrefix ?? "v";
  const [w, h] = opts.size ?? [4000, 3000];
  const coords: Array<[number, number]> = [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h]
  ];
  const vertices = coords.map(([xMm, yMm], i) => ({ id: `${prefix}-${i}`, xMm, yMm }));
  const walls = vertices.map((v, i) => ({
    id: `${id}-w${i}`,
    roomId: id,
    name: `Wall ${i}`,
    startVertexId: v.id,
    endVertexId: vertices[(i + 1) % 4].id,
    heightMm: 3000,
    ...(i === 0 && opts.centerline !== undefined ? { defaultCenterlineHeightMm: opts.centerline } : {}),
    ...(i === 1 && opts.open ? { isOpenSide: true } : {})
  }));
  return {
    roomId: id,
    offsetXMm,
    offsetYMm,
    rotationDeg: 0,
    room: {
      id,
      name: `Room ${id}`,
      heightMm: 3200,
      vertices,
      walls,
      freestandingWalls: opts.partitions ?? []
    }
  };
}

describe("migrateFloorV8ToV9", () => {
  it("shifts vertices by the placement offset", () => {
    const { floor } = migrateFloorV8ToV9({ rooms: [legacyRoom("r1", 1000, 2000)] });
    expect(floor.vertices.map((v) => [v.xMm, v.yMm])).toEqual([
      [1000, 2000],
      [5000, 2000],
      [5000, 5000],
      [1000, 5000]
    ]);
  });

  it("migrates perimeter walls as hairlines with bodySide b", () => {
    const { floor } = migrateFloorV8ToV9({
      rooms: [legacyRoom("r1", 0, 0, { open: true, centerline: 1500 })]
    });
    expect(floor.walls).toHaveLength(4);
    for (const wall of floor.walls) {
      expect(wall.thicknessMm).toBe(0);
      expect(wall.bodySide).toBe("b");
    }
    expect(floor.walls[0].defaultCenterlineHeightMm).toBe(1500);
    expect(floor.walls[1].isOpenSide).toBe(true);
    expect("isOpenSide" in floor.walls[0]).toBe(false);
    expect("defaultCenterlineHeightMm" in floor.walls[1]).toBe(false);
  });

  it("turns a partition into two vertices and a wall without bodySide", () => {
    const partition: FreestandingWall = {
      id: "p1",
      roomId: "r1",
      name: "Partition",
      startXMm: 1000,
      startYMm: 1000,
      endXMm: 3000,
      endYMm: 1000,
      heightMm: 2500,
      thicknessMm: 120
    };
    const { floor } = migrateFloorV8ToV9({
      rooms: [legacyRoom("r1", 500, 700, { partitions: [partition] })]
    });
    expect(floor.vertices.find((v) => v.id === "p1-start")).toEqual({
      id: "p1-start",
      xMm: 1500,
      yMm: 1700
    });
    expect(floor.vertices.find((v) => v.id === "p1-end")).toEqual({
      id: "p1-end",
      xMm: 3500,
      yMm: 1700
    });
    const wall = floor.walls.find((w) => w.id === "p1")!;
    expect(wall.startVertexId).toBe("p1-start");
    expect(wall.endVertexId).toBe("p1-end");
    expect(wall.thicknessMm).toBe(120);
    expect(wall.heightMm).toBe(2500);
    expect("bodySide" in wall).toBe(false);
    expect("defaultCenterlineHeightMm" in wall).toBe(false);
  });

  it("anchors rooms inside the shifted polygon", () => {
    const { floor } = migrateFloorV8ToV9({ rooms: [legacyRoom("r1", 1000, 2000)] });
    const polygon = floor.vertices.map((v) => ({ xMm: v.xMm, yMm: v.yMm }));
    expect(isPointInPolygon(floor.rooms[0].anchor, polygon)).toBe(true);
  });

  it("re-ids colliding vertex ids", () => {
    const { floor, reIdVertexCount } = migrateFloorV8ToV9({
      rooms: [legacyRoom("r1", 0, 0), legacyRoom("r2", 10000, 0)]
    });
    expect(reIdVertexCount).toBe(4);
    expect(floor.vertices.some((v) => v.id === "v-0-r2")).toBe(true);
    const r2Wall = floor.walls.find((w) => w.id === "r2-w0")!;
    expect(r2Wall.startVertexId).toBe("v-0-r2");
  });

  it("counts a single collision once", () => {
    const first = legacyRoom("r1", 0, 0);
    const second = legacyRoom("r2", 10000, 0);
    second.room.vertices[1].id = "unique";
    second.room.vertices[2].id = "unique2";
    second.room.vertices[3].id = "unique3";
    second.room.walls[0].endVertexId = "unique";
    const { floor, reIdVertexCount } = migrateFloorV8ToV9({ rooms: [first, second] });
    expect(reIdVertexCount).toBe(1);
    expect(floor.vertices.some((v) => v.id === "v-0-r2")).toBe(true);
    expect(floor.walls.find((w) => w.id === "r2-w0")!.startVertexId).toBe("v-0-r2");
  });

  it("preserves input order", () => {
    const { floor } = migrateFloorV8ToV9({
      rooms: [legacyRoom("rb", 0, 0, { vertexPrefix: "x" }), legacyRoom("ra", 9000, 0, { vertexPrefix: "y" })]
    });
    expect(floor.rooms.map((r) => r.id)).toEqual(["rb", "ra"]);
    expect(floor.walls.map((w) => w.id)).toEqual([
      "rb-w0",
      "rb-w1",
      "rb-w2",
      "rb-w3",
      "ra-w0",
      "ra-w1",
      "ra-w2",
      "ra-w3"
    ]);
    expect(floor.vertices.map((v) => v.id).slice(0, 4)).toEqual(["x-0", "x-1", "x-2", "x-3"]);
  });

  it("produces a floor that derives one face per room", () => {
    const legacy: Floor = {
      rooms: [legacyRoom("r1", 0, 0), legacyRoom("r2", 10000, 0, { size: [5000, 5000] })]
    };
    const { floor } = migrateFloorV8ToV9(legacy);
    const result = deriveFaces(floor);
    expect(result.faces).toHaveLength(2);
    for (const room of floor.rooms) {
      expect(result.faces.some((f) => isPointInFace(room.anchor, f, result))).toBe(true);
    }
  });

  it("records the interior face name as sideNames.a on perimeter walls", () => {
    const { floor } = migrateFloorV8ToV9({ rooms: [legacyRoom("r1", 0, 0)] });
    expect(floor.walls.map((w) => w.sideNames)).toEqual([
      { a: "Wall 0" },
      { a: "Wall 1" },
      { a: "Wall 2" },
      { a: "Wall 3" }
    ]);
    expect(floor.walls.map((w) => w.name)).toEqual(["Wall 0", "Wall 1", "Wall 2", "Wall 3"]);
  });

  it("keeps partition vertex ids unique against room vertex ids", () => {
    const a = legacyRoom("A", 0, 0);
    a.room.vertices[0].id = "A-p1-start";
    a.room.walls[0].startVertexId = "A-p1-start";
    a.room.walls[3].endVertexId = "A-p1-start";
    const b = legacyRoom("B", 10000, 0, {
      vertexPrefix: "b",
      partitions: [
        {
          id: "A-p1",
          roomId: "B",
          name: "P",
          startXMm: 1000,
          startYMm: 1000,
          endXMm: 2000,
          endYMm: 1000,
          heightMm: 2500,
          thicknessMm: 100
        }
      ]
    });
    const { floor, reIdVertexCount } = migrateFloorV8ToV9({ rooms: [a, b] });
    const wall = floor.walls.find((w) => w.id === "A-p1")!;
    expect(wall.startVertexId).toBe("A-p1-start-2");
    expect(wall.endVertexId).toBe("A-p1-end");
    expect(reIdVertexCount).toBe(1);
    expect(new Set(floor.vertices.map((v) => v.id)).size).toBe(floor.vertices.length);
  });

  it("keeps re-id'd room vertex ids unique", () => {
    const a = legacyRoom("A", 0, 0);
    a.room.vertices[1].id = "v-0-B";
    a.room.walls[0].endVertexId = "v-0-B";
    a.room.walls[1].startVertexId = "v-0-B";
    const b = legacyRoom("B", 10000, 0);
    const { floor } = migrateFloorV8ToV9({ rooms: [a, b] });
    expect(floor.walls.find((w) => w.id === "B-w0")!.startVertexId).toBe("v-0-B-2");
    expect(new Set(floor.vertices.map((v) => v.id)).size).toBe(floor.vertices.length);
  });

  it("anchors from the wall loop even when the vertices array is shuffled", () => {
    const r = legacyRoom("r1", 0, 0);
    const [v0, v1, v2, v3] = r.room.vertices;
    r.room.vertices = [v2, v0, v3, v1];
    const { floor } = migrateFloorV8ToV9({ rooms: [r] });
    const polygon = [v0, v1, v2, v3].map((v) => ({ xMm: v.xMm, yMm: v.yMm }));
    expect(isPointInPolygon(floor.rooms[0].anchor, polygon)).toBe(true);
  });

  it("anchors a hall outside the room nested inside it", () => {
    const hall = legacyRoom("H", 0, 0, { vertexPrefix: "h", size: [10000, 10000] });
    const inner = legacyRoom("I", 4000, 4000, { vertexPrefix: "i", size: [2000, 2000] });
    const { floor } = migrateFloorV8ToV9({ rooms: [hall, inner] });
    const sq = (x0: number, y0: number, x1: number, y1: number) => [
      { xMm: x0, yMm: y0 },
      { xMm: x1, yMm: y0 },
      { xMm: x1, yMm: y1 },
      { xMm: x0, yMm: y1 }
    ];
    const hallPoly = sq(0, 0, 10000, 10000);
    const innerPoly = sq(4000, 4000, 6000, 6000);
    const [h, i] = floor.rooms;
    expect(isPointInPolygon(i.anchor, innerPoly)).toBe(true);
    expect(isPointInPolygon(h.anchor, hallPoly)).toBe(true);
    expect(isPointInPolygon(h.anchor, innerPoly)).toBe(false);
  });
});
