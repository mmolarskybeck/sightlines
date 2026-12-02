import { describe, expect, it } from "vitest";
import { surfaceLabels } from "./surfaceLabels";
import type { FloorPlan, PlanRoom, PlanWall } from "./types";

type P = [string, number, number];

function wall(id: string, s: string, e: string, extra: Partial<PlanWall> = {}): PlanWall {
  return {
    id,
    name: id,
    startVertexId: s,
    endVertexId: e,
    heightMm: 3000,
    thicknessMm: 0,
    ...extra
  };
}

function room(id: string, name: string, x: number, y: number): PlanRoom {
  return { id, name, heightMm: 3000, anchor: { xMm: x, yMm: y } };
}

function floorOf(ps: P[], walls: PlanWall[], rooms: PlanRoom[]): FloorPlan {
  return { vertices: ps.map(([id, xMm, yMm]) => ({ id, xMm, yMm })), walls, rooms };
}

const RECT: P[] = [
  ["v0", 0, 0],
  ["v1", 6000, 0],
  ["v2", 6000, 4000],
  ["v3", 0, 4000]
];

function rectWalls(sideNames?: string[]): PlanWall[] {
  return [
    ["w0", "v0", "v1"],
    ["w1", "v1", "v2"],
    ["w2", "v2", "v3"],
    ["w3", "v3", "v0"]
  ].map(([id, s, e], i) =>
    wall(id, s, e, sideNames ? { sideNames: { a: sideNames[i] } } : {})
  );
}

describe("surfaceLabels", () => {
  it("names a rect's interior by compass and the exterior by the room", () => {
    const labels = surfaceLabels(floorOf(RECT, rectWalls(), [room("r", "Gallery 1", 3000, 2000)]));
    expect(["w0", "w1", "w2", "w3"].map((w) => labels.get(`${w}#a`))).toEqual([
      "North wall",
      "East wall",
      "South wall",
      "West wall"
    ]);
    expect(labels.get("w0#b")).toBe("North wall (outside Gallery 1)");
  });

  it("uses stored side names when present", () => {
    const names = ["Wall A", "Wall B", "Wall C", "Wall D"];
    const labels = surfaceLabels(
      floorOf(RECT, rectWalls(names), [room("r", "Gallery 1", 3000, 2000)])
    );
    expect(["w0", "w1", "w2", "w3"].map((w) => labels.get(`${w}#a`))).toEqual(names);
  });

  it("names a divider's two faces room-relatively", () => {
    const ps: P[] = [
      ["p0", 0, 0],
      ["p1", 10000, 0],
      ["p2", 10000, 6000],
      ["p3", 0, 6000],
      ["m0", 4000, 0],
      ["m1", 4000, 6000]
    ];
    const walls = [
      wall("b1", "p0", "m0"),
      wall("b2", "m0", "p1"),
      wall("r", "p1", "p2"),
      wall("t2", "p2", "m1"),
      wall("t1", "m1", "p3"),
      wall("l", "p3", "p0"),
      wall("div", "m0", "m1")
    ];
    const labels = surfaceLabels(
      floorOf(ps, walls, [room("L", "Left", 2000, 3000), room("R", "Right", 8000, 3000)])
    );
    expect(labels.get("div#a")).toBe("East wall");
    expect(labels.get("div#b")).toBe("West wall");
  });

  it("numbers repeated compass names in an L-room", () => {
    const ps: P[] = [
      ["a", 0, 0],
      ["b", 8000, 0],
      ["c", 8000, 3000],
      ["d", 3000, 3000],
      ["e", 3000, 6000],
      ["f", 0, 6000]
    ];
    const ids = ["a", "b", "c", "d", "e", "f"];
    const walls = ids.map((id, i) => wall(`w-${id}`, id, ids[(i + 1) % ids.length]));
    const labels = surfaceLabels(floorOf(ps, walls, [room("r", "L", 1000, 1000)]));
    const interior = walls.map((w) => labels.get(`${w.id}#a`));
    expect(new Set(interior)).toEqual(
      new Set(["North wall", "East wall", "South wall", "East wall 2", "South wall 2", "West wall"])
    );
    expect(interior).toHaveLength(6);
  });

  it("labels freestanding walls and partitions as sides", () => {
    const ps: P[] = [
      ["x0", 20000, 0],
      ["x1", 22000, 0],
      ...RECT,
      ["q0", 3000, 1000],
      ["q1", 3000, 2000]
    ];
    const walls = [
      ...rectWalls(),
      wall("solo", "x0", "x1", { name: "Wall 7" }),
      wall("ant", "q0", "q1", { name: "Partition 1" })
    ];
    const labels = surfaceLabels(floorOf(ps, walls, [room("r", "Gallery 1", 3500, 2500)]));
    expect(labels.get("solo#a")).toBe("Wall 7 · Side A");
    expect(labels.get("solo#b")).toBe("Wall 7 · Side B");
    expect(labels.get("ant#a")).toBe("Partition 1 · Side A");
  });
});
