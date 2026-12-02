import { describe, expect, it } from "vitest";
import { deriveFaces, isPointInFace } from "./faces";
import type { FloorPlan } from "./types";

function floorOf(
  points: Record<string, [number, number]>,
  walls: Array<[id: string, start: string, end: string]>
): FloorPlan {
  return {
    vertices: Object.entries(points).map(([id, [xMm, yMm]]) => ({ id, xMm, yMm })),
    walls: walls.map(([id, startVertexId, endVertexId]) => ({
      id,
      name: id,
      startVertexId,
      endVertexId,
      heightMm: 3000,
      thicknessMm: 0,
      bodySide: "b" as const
    })),
    rooms: []
  };
}

const RECT = { a: [0, 0], b: [6000, 0], c: [6000, 4000], d: [0, 4000] } as Record<
  string,
  [number, number]
>;
const rectWalls: Array<[string, string, string]> = [
  ["w1", "a", "b"],
  ["w2", "b", "c"],
  ["w3", "c", "d"],
  ["w4", "d", "a"]
];

function box(prefix: string, x0: number, y0: number, x1: number, y1: number) {
  const points: Record<string, [number, number]> = {
    [`${prefix}a`]: [x0, y0],
    [`${prefix}b`]: [x1, y0],
    [`${prefix}c`]: [x1, y1],
    [`${prefix}d`]: [x0, y1]
  };
  const walls: Array<[string, string, string]> = [
    [`${prefix}1`, `${prefix}a`, `${prefix}b`],
    [`${prefix}2`, `${prefix}b`, `${prefix}c`],
    [`${prefix}3`, `${prefix}c`, `${prefix}d`],
    [`${prefix}4`, `${prefix}d`, `${prefix}a`]
  ];
  return { points, walls };
}

describe("deriveFaces", () => {
  it("derives one face for a CCW rectangle", () => {
    const { faces } = deriveFaces(floorOf(RECT, rectWalls));
    expect(faces).toHaveLength(1);
    expect(faces[0].areaMm2).toBe(24_000_000);
    expect(faces[0].halfEdges.every((h) => h.side === "a")).toBe(true);
    expect(faces[0].id).toBe("w1#a|w2#a|w3#a|w4#a");
  });

  it("derives one face for a CW rectangle using side b", () => {
    const floor = floorOf(RECT, [
      ["w1", "a", "d"],
      ["w2", "d", "c"],
      ["w3", "c", "b"],
      ["w4", "b", "a"]
    ]);
    const { faces } = deriveFaces(floor);
    expect(faces).toHaveLength(1);
    expect(faces[0].areaMm2).toBe(24_000_000);
    expect(faces[0].halfEdges.every((h) => h.side === "b")).toBe(true);
  });

  it("derives an L-room", () => {
    const floor = floorOf(
      { a: [0, 0], b: [8000, 0], c: [8000, 3000], d: [3000, 3000], e: [3000, 6000], f: [0, 6000] },
      [
        ["w1", "a", "b"],
        ["w2", "b", "c"],
        ["w3", "c", "d"],
        ["w4", "d", "e"],
        ["w5", "e", "f"],
        ["w6", "f", "a"]
      ]
    );
    const { faces } = deriveFaces(floor);
    expect(faces).toHaveLength(1);
    expect(faces[0].areaMm2).toBe(33_000_000);
  });

  it("splits a subdivided rectangle into two faces sharing the divider", () => {
    const floor = floorOf(
      {
        a: [0, 0],
        m: [4000, 0],
        b: [10000, 0],
        c: [10000, 6000],
        n: [4000, 6000],
        d: [0, 6000]
      },
      [
        ["w1", "a", "m"],
        ["w1b", "m", "b"],
        ["w2", "b", "c"],
        ["w3", "c", "n"],
        ["w3b", "n", "d"],
        ["w4", "d", "a"],
        ["div", "m", "n"]
      ]
    );
    const { faces } = deriveFaces(floor);
    expect(faces.map((f) => f.areaMm2).sort((p, q) => p - q)).toEqual([24_000_000, 36_000_000]);
    const sides = faces.flatMap((f) => f.halfEdges.filter((h) => h.wallId === "div"));
    expect(sides.map((h) => h.side).sort()).toEqual(["a", "b"]);
    expect(faces.every((f) => f.halfEdges.some((h) => h.wallId === "div"))).toBe(true);
  });

  it("keeps an antenna wall inside its face with both sides", () => {
    const floor = floorOf({ ...RECT, m: [3000, 0], t: [3000, 2000] }, [
      ["w1", "a", "m"],
      ["w1b", "m", "b"],
      ["w2", "b", "c"],
      ["w3", "c", "d"],
      ["w4", "d", "a"],
      ["p", "m", "t"]
    ]);
    const { faces } = deriveFaces(floor);
    expect(faces).toHaveLength(1);
    expect(faces[0].areaMm2).toBe(24_000_000);
    expect(faces[0].halfEdges).toContainEqual({ wallId: "p", side: "a" });
    expect(faces[0].halfEdges).toContainEqual({ wallId: "p", side: "b" });
  });

  it("records a free-standing island as a hole", () => {
    const floor = floorOf({ ...RECT, q1: [2000, 2000], q2: [4000, 2000] }, [
      ...rectWalls,
      ["q", "q1", "q2"]
    ]);
    const result = deriveFaces(floor);
    expect(result.faces).toHaveLength(1);
    expect(result.faces[0].holeComponentIds).toEqual(["q"]);
    expect(result.outerPolygonByComponent["q"]).toBeDefined();
  });

  it("nests an inner room as a hole of the hall", () => {
    const hall = box("h", 0, 0, 10000, 10000);
    const inner = box("i", 3000, 3000, 5000, 5000);
    const result = deriveFaces(
      floorOf({ ...hall.points, ...inner.points }, [...hall.walls, ...inner.walls])
    );
    expect(result.faces).toHaveLength(2);
    const hallFace = result.faces.find((f) => f.componentId === "h1")!;
    const innerFace = result.faces.find((f) => f.componentId === "i1")!;
    expect(hallFace.holeComponentIds).toEqual(["i1"]);
    expect(isPointInFace({ xMm: 4000, yMm: 4000 }, hallFace, result)).toBe(false);
    expect(isPointInFace({ xMm: 4000, yMm: 4000 }, innerFace, result)).toBe(true);
    expect(isPointInFace({ xMm: 1000, yMm: 1000 }, hallFace, result)).toBe(true);
  });

  it("keeps overlapping legacy rooms as independent faces", () => {
    const a = box("a", 0, 0, 6000, 4000);
    const b = box("b", 4000, 2000, 8000, 6000);
    const { faces } = deriveFaces(floorOf({ ...a.points, ...b.points }, [...a.walls, ...b.walls]));
    expect(faces).toHaveLength(2);
    expect(faces.every((f) => f.holeComponentIds.length === 0)).toBe(true);
  });

  it("keeps crossing legacy rooms as independent faces", () => {
    const a = box("a", 0, 0, 6000, 4000);
    const b = box("b", 2000, -1000, 4000, 5000);
    const { faces } = deriveFaces(floorOf({ ...a.points, ...b.points }, [...a.walls, ...b.walls]));
    expect(faces).toHaveLength(2);
    expect(faces.every((f) => f.holeComponentIds.length === 0)).toBe(true);
  });

  it("still closes a face across an open side", () => {
    const floor = floorOf(RECT, rectWalls);
    floor.walls[2] = { ...floor.walls[2], isOpenSide: true };
    const { faces } = deriveFaces(floor);
    expect(faces).toHaveLength(1);
    expect(faces[0].areaMm2).toBe(24_000_000);
  });

  it("handles a collinear chain", () => {
    const floor = floorOf({ ...RECT, m: [3000, 0] }, [
      ["w1", "a", "m"],
      ["w1b", "m", "b"],
      ["w2", "b", "c"],
      ["w3", "c", "d"],
      ["w4", "d", "a"]
    ]);
    const { faces } = deriveFaces(floor);
    expect(faces).toHaveLength(1);
    expect(faces[0].areaMm2).toBe(24_000_000);
    expect(faces[0].halfEdges).toHaveLength(5);
  });

  it("yields no faces and one outer polygon for a single wall", () => {
    const result = deriveFaces(floorOf({ a: [0, 0], b: [1000, 0] }, [["w", "a", "b"]]));
    expect(result.faces).toHaveLength(0);
    expect(Object.keys(result.outerPolygonByComponent)).toHaveLength(1);
  });

  it("keeps a lone partition as a hole without excluding its midpoint", () => {
    const floor = floorOf(
      { ...RECT, p: [1234.567, 987.654], q: [4321.123, 3210.987] },
      [...rectWalls, ["part", "p", "q"]]
    );
    const result = deriveFaces(floor);
    const face = result.faces[0];
    expect(face.holeComponentIds).toContain("part");
    const mid = { xMm: (1234.567 + 4321.123) / 2, yMm: (987.654 + 3210.987) / 2 };
    expect(isPointInFace(mid, face, result)).toBe(true);
  });
});
