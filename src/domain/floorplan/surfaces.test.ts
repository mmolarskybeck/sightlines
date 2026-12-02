import { describe, expect, it } from "vitest";
import { deriveSurfaces } from "./surfaces";
import type { FloorPlan, PlanWall, WallSide } from "./types";

type V = [string, number, number];
type W = [string, string, string, Partial<PlanWall>];

function plan(vs: V[], ws: W[]): FloorPlan {
  return {
    vertices: vs.map(([id, xMm, yMm]) => ({ id, xMm, yMm })),
    walls: ws.map(([id, startVertexId, endVertexId, extra]) => ({
      id,
      name: id,
      startVertexId,
      endVertexId,
      heightMm: 3000,
      thicknessMm: 0,
      ...extra
    })),
    rooms: []
  };
}

function rect(extra: Partial<PlanWall>, openC = false): FloorPlan {
  const vs: V[] = [
    ["a", 0, 0],
    ["b", 6000, 0],
    ["c", 6000, 4000],
    ["d", 0, 4000]
  ];
  return plan(vs, [
    ["ab", "a", "b", extra],
    ["bc", "b", "c", extra],
    ["cd", "c", "d", openC ? { ...extra, isOpenSide: true } : extra],
    ["da", "d", "a", extra]
  ]);
}

function find(floor: FloorPlan, wallId: string, side: WallSide) {
  const s = deriveSurfaces(floor).find((x) => x.wallId === wallId && x.side === side);
  if (!s) throw new Error("missing surface");
  return s;
}

function expectExtent(floor: FloorPlan, wallId: string, side: WallSide, a: number, b: number) {
  const s = find(floor, wallId, side);
  expect(s.usableStartRefMm).toBeCloseTo(a, 6);
  expect(s.usableEndRefMm).toBeCloseTo(b, 6);
  expect(s.usableLengthMm).toBeCloseTo(b - a, 6);
}

describe("deriveSurfaces", () => {
  it("t=0 rect keeps full extents", () => {
    const floor = rect({ thicknessMm: 0, bodySide: "b" });
    expect(deriveSurfaces(floor)).toHaveLength(8);
    for (const [id, len] of [
      ["ab", 6000],
      ["bc", 4000],
      ["cd", 6000],
      ["da", 4000]
    ] as const) {
      expectExtent(floor, id, "a", 0, len);
      expectExtent(floor, id, "b", 0, len);
    }
  });

  it("thick rect with interior reference", () => {
    const floor = rect({ thicknessMm: 200, bodySide: "b" });
    for (const [id, len] of [
      ["ab", 6000],
      ["bc", 4000],
      ["cd", 6000],
      ["da", 4000]
    ] as const) {
      expectExtent(floor, id, "a", 0, len);
      expectExtent(floor, id, "b", -200, len + 200);
    }
    const f = find(floor, "ab", "b");
    expect(f.faceStart.xMm).toBeCloseTo(0, 6);
    expect(f.faceStart.yMm).toBeCloseTo(-200, 6);
  });

  it("free centered wall", () => {
    const floor = plan(
      [
        ["a", 0, 0],
        ["b", 4000, 0]
      ],
      [["w", "a", "b", { thicknessMm: 300 }]]
    );
    expectExtent(floor, "w", "a", 0, 4000);
    expectExtent(floor, "w", "b", 0, 4000);
    expect(find(floor, "w", "a").faceStart.yMm).toBeCloseTo(150, 6);
    expect(find(floor, "w", "b").faceStart.yMm).toBeCloseTo(-150, 6);
  });

  it("L corner, both centered", () => {
    const floor = plan(
      [
        ["a", 0, 0],
        ["b", 4000, 0],
        ["c", 4000, 3000]
      ],
      [
        ["w1", "a", "b", { thicknessMm: 200 }],
        ["w2", "b", "c", { thicknessMm: 200 }]
      ]
    );
    expectExtent(floor, "w1", "a", 0, 3900);
    expectExtent(floor, "w2", "a", 100, 3000);
    expectExtent(floor, "w1", "b", 0, 4100);
    expectExtent(floor, "w2", "b", -100, 3000);
  });

  it("hairline meets thick", () => {
    const floor = plan(
      [
        ["a", 0, 0],
        ["b", 4000, 0],
        ["c", 4000, 3000]
      ],
      [
        ["w1", "a", "b", { thicknessMm: 0, bodySide: "b" }],
        ["w2", "b", "c", { thicknessMm: 200 }]
      ]
    );
    expect(find(floor, "w1", "a").usableEndRefMm).toBeCloseTo(3900, 6);
    expect(find(floor, "w2", "a").usableStartRefMm).toBeCloseTo(0, 6);
  });

  it("bevels an acute junction", () => {
    const r = (10 * Math.PI) / 180;
    const floor = plan(
      [
        ["a", 0, 0],
        ["b", 4000, 0],
        ["c", 4000 - 4000 * Math.cos(r), 4000 * Math.sin(r)]
      ],
      [
        ["w1", "a", "b", { thicknessMm: 200 }],
        ["w2", "b", "c", { thicknessMm: 200 }]
      ]
    );
    expect(find(floor, "w1", "a").usableEndRefMm).toBeCloseTo(4000, 6);
  });

  it("leaves collinear walls untrimmed", () => {
    const floor = plan(
      [
        ["a", 0, 0],
        ["b", 2000, 0],
        ["c", 5000, 0]
      ],
      [
        ["w1", "a", "b", { thicknessMm: 200 }],
        ["w2", "b", "c", { thicknessMm: 200 }]
      ]
    );
    for (const side of ["a", "b"] as const) {
      expectExtent(floor, "w1", side, 0, 2000);
      expectExtent(floor, "w2", side, 0, 3000);
    }
  });

  it("trims a three-way T at a shared vertex", () => {
    const floor = plan(
      [
        ["a", 0, 0],
        ["b", 2000, 0],
        ["c", 4000, 0],
        ["d", 2000, 2000]
      ],
      [
        ["w1", "a", "b", { thicknessMm: 200 }],
        ["w2", "b", "c", { thicknessMm: 200 }],
        ["w3", "b", "d", { thicknessMm: 200 }]
      ]
    );
    expect(find(floor, "w2", "a").usableStartRefMm).toBeCloseTo(100, 6);
    expect(find(floor, "w3", "b").usableStartRefMm).toBeCloseTo(100, 6);
    expect(find(floor, "w3", "a").usableStartRefMm).toBeCloseTo(100, 6);
    expect(find(floor, "w1", "a").usableEndRefMm).toBeCloseTo(1900, 6);
    expect(find(floor, "w1", "b").usableEndRefMm).toBeCloseTo(2000, 6);
    expect(find(floor, "w2", "b").usableStartRefMm).toBeCloseTo(0, 6);
  });

  it("emits no surfaces for open walls", () => {
    const floor = rect({ thicknessMm: 0, bodySide: "b" }, true);
    const surfaces = deriveSurfaces(floor);
    expect(surfaces).toHaveLength(6);
    expect(surfaces.some((s) => s.wallId === "cd")).toBe(false);
    for (const [id, len] of [
      ["ab", 6000],
      ["bc", 4000],
      ["da", 4000]
    ] as const) {
      expectExtent(floor, id, "a", 0, len);
      expectExtent(floor, id, "b", 0, len);
    }
  });

  it("ignores an open wall at a thick corner", () => {
    const floor = plan(
      [
        ["a", 0, 0],
        ["b", 4000, 0],
        ["c", 4000, 3000],
        ["d", 8000, 0]
      ],
      [
        ["w1", "a", "b", { thicknessMm: 200 }],
        ["w2", "b", "c", { thicknessMm: 200 }],
        ["o", "b", "d", { thicknessMm: 200, isOpenSide: true }]
      ]
    );
    expectExtent(floor, "w1", "a", 0, 3900);
    expectExtent(floor, "w2", "a", 100, 3000);
    expectExtent(floor, "w1", "b", 0, 4100);
    expectExtent(floor, "w2", "b", -100, 3000);
  });

  it("floors the usable length at zero for a squeezed short wall", () => {
    const floor = plan(
      [
        ["a", 0, 0],
        ["b", 100, 0],
        ["c", 0, 2000],
        ["d", 100, 2000]
      ],
      [
        ["w", "a", "b", { thicknessMm: 0, bodySide: "b" }],
        ["n1", "a", "c", { thicknessMm: 400 }],
        ["n2", "b", "d", { thicknessMm: 400 }]
      ]
    );
    const s = find(floor, "w", "a");
    expect(s.usableStartRefMm).toBeCloseTo(200, 6);
    expect(s.usableEndRefMm).toBeCloseTo(-100, 6);
    expect(s.usableLengthMm).toBe(0);
  });
});
