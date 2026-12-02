import { describe, expect, it } from "vitest";
import { deriveFaces, isPointInFace } from "./faces";
import { reconcileRooms } from "./reconcileRooms";
import type { FloorPlan, PlanRoom } from "./types";

type V = [string, number, number];
type W = [string, string, string];

function plan(vs: V[], ws: W[], rooms: PlanRoom[]): FloorPlan {
  return {
    vertices: vs.map(([id, xMm, yMm]) => ({ id, xMm, yMm })),
    walls: ws.map(([id, s, e]) => ({
      id,
      name: id,
      startVertexId: s,
      endVertexId: e,
      heightMm: 3000,
      thicknessMm: 0,
      bodySide: "b" as const
    })),
    rooms
  };
}

function room(id: string, name: string, x: number, y: number): PlanRoom {
  return { id, name, heightMm: 3000, anchor: { xMm: x, yMm: y } };
}

function loop(prefix: string, x0: number, y0: number, x1: number, y1: number): [V[], W[]] {
  const vs: V[] = [
    [`${prefix}0`, x0, y0],
    [`${prefix}1`, x1, y0],
    [`${prefix}2`, x1, y1],
    [`${prefix}3`, x0, y1]
  ];
  const ws: W[] = [
    [`${prefix}-bottom`, `${prefix}0`, `${prefix}1`],
    [`${prefix}-right`, `${prefix}1`, `${prefix}2`],
    [`${prefix}-top`, `${prefix}2`, `${prefix}3`],
    [`${prefix}-left`, `${prefix}3`, `${prefix}0`]
  ];
  return [vs, ws];
}

const RV: V[] = [
  ["p0", 0, 0],
  ["p1", 10000, 0],
  ["p2", 10000, 6000],
  ["p3", 0, 6000]
];
const RW: W[] = [
  ["bottom", "p0", "p1"],
  ["right", "p1", "p2"],
  ["top", "p2", "p3"],
  ["left", "p3", "p0"]
];

function ids() {
  let n = 0;
  return () => {
    n += 1;
    return `new-${n}`;
  };
}

const opts = (splitFrom?: Record<string, string>) => ({
  splitFrom,
  defaultRoomHeightMm: 3000,
  newRoomId: ids()
});

const SUBV: V[] = [...RV, ["m0", 4000, 0], ["m1", 4000, 6000]];
const SUBW: W[] = [
  ["bottom", "p0", "m0"],
  ["bottom-2", "m0", "p1"],
  ["right", "p1", "p2"],
  ["top", "p2", "m1"],
  ["top-2", "m1", "p3"],
  ["left", "p3", "p0"],
  ["div", "m0", "m1"]
];
const SPLIT = { "bottom-2": "bottom", "top-2": "top" };

describe("reconcileRooms", () => {
  it("1. leaves an unchanged floor alone", () => {
    const f = plan(RV, RW, [room("G", "Gallery 1", 5000, 3000)]);
    const r = reconcileRooms(f, f, opts());
    expect(r.floor.rooms).toEqual(f.rooms);
    expect(r.createdRoomIds).toEqual([]);
    expect(r.removedRoomIds).toEqual([]);
    expect(r.unenclosedRoomIds).toEqual([]);
  });

  it("2. keeps a room when everything moves", () => {
    const before = plan(RV, RW, [room("G", "Gallery 1", 5000, 3000)]);
    const after = plan(
      RV.map(([id, x, y]) => [id, x + 20000, y] as V),
      RW,
      [room("G", "Gallery 1", 25000, 3000)]
    );
    const r = reconcileRooms(before, after, opts());
    expect(r.floor.rooms.map((x) => x.id)).toEqual(["G"]);
    expect(r.floor.rooms[0].anchor).toEqual({ xMm: 25000, yMm: 3000 });
    expect(r.createdRoomIds).toEqual([]);
  });

  it("3. re-seats an anchor when a wall is dragged past it", () => {
    const before = plan(RV, RW, [room("G", "Gallery 1", 9000, 3000)]);
    const after = plan(
      RV.map(([id, x, y]) => [id, id === "p1" || id === "p2" ? 4000 : x, y] as V),
      RW,
      [room("G", "Gallery 1", 9000, 3000)]
    );
    const r = reconcileRooms(before, after, opts());
    expect(r.floor.rooms.map((x) => x.id)).toEqual(["G"]);
    const faces = deriveFaces(r.floor);
    expect(faces.faces).toHaveLength(1);
    expect(isPointInFace(r.floor.rooms[0].anchor, faces.faces[0], faces)).toBe(true);
    expect(r.createdRoomIds).toEqual([]);
  });

  it("4. subdivision creates a room in the new half", () => {
    const before = plan(RV, RW, [room("G", "Gallery 1", 8000, 3000)]);
    const after = plan(SUBV, SUBW, [room("G", "Gallery 1", 8000, 3000)]);
    const r = reconcileRooms(before, after, opts(SPLIT));
    expect(r.floor.rooms[0]).toEqual(room("G", "Gallery 1", 8000, 3000));
    expect(r.createdRoomIds).toEqual(["new-1"]);
    const created = r.floor.rooms.find((x) => x.id === "new-1");
    expect(created?.name).toBe("Gallery 2");
    const faces = deriveFaces(r.floor);
    const small = faces.faces.find((f) => f.areaMm2 === 24_000_000);
    expect(small).toBeDefined();
    expect(isPointInFace(created!.anchor, small!, faces)).toBe(true);
  });

  const twoRooms = [room("L", "Left", 2000, 3000), room("R", "Right", 8000, 3000)];

  it("5. merge removes the room with the smaller former face", () => {
    const before = plan(SUBV, SUBW, twoRooms);
    const after = plan(
      SUBV,
      SUBW.filter(([id]) => id !== "div"),
      twoRooms
    );
    const r = reconcileRooms(before, after, opts(SPLIT));
    expect(r.removedRoomIds).toEqual(["L"]);
    expect(r.floor.rooms.map((x) => x.id)).toEqual(["R"]);
    expect(r.createdRoomIds).toEqual([]);
  });

  it("6. deleting a room enclosed by shared walls creates nothing", () => {
    const before = plan(SUBV, SUBW, twoRooms);
    const after = plan(SUBV, SUBW, [twoRooms[1]]);
    const r = reconcileRooms(before, after, opts());
    expect(r.createdRoomIds).toEqual([]);
    expect(r.floor.rooms.map((x) => x.id)).toEqual(["R"]);
  });

  it("7. un-enclosing keeps the room unchanged", () => {
    const before = plan(RV, RW, [room("G", "Gallery 1", 5000, 3000)]);
    const after = plan(
      RV,
      RW.filter(([id]) => id !== "right"),
      [room("G", "Gallery 1", 5000, 3000)]
    );
    const r = reconcileRooms(before, after, opts());
    expect(r.unenclosedRoomIds).toEqual(["G"]);
    expect(r.floor.rooms).toEqual([room("G", "Gallery 1", 5000, 3000)]);
    expect(r.removedRoomIds).toEqual([]);
  });

  it("8. ignores slivers below the minimum area", () => {
    const [sv, sw] = loop("s", 20000, 0, 20700, 700);
    const [bv, bw] = loop("b", 30000, 0, 31500, 1500);
    const before = plan(RV, RW, [room("G", "Gallery 1", 5000, 3000)]);
    const after = plan([...RV, ...sv, ...bv], [...RW, ...sw, ...bw], before.rooms);
    const r = reconcileRooms(before, after, opts());
    expect(r.createdRoomIds).toEqual(["new-1"]);
    const created = r.floor.rooms.find((x) => x.id === "new-1");
    expect(created?.name).toBe("Gallery 2");
    expect(created!.anchor.xMm).toBeGreaterThan(30000);
    expect(created!.anchor.xMm).toBeLessThan(31500);
    expect(created!.anchor.yMm).toBeGreaterThan(0);
    expect(created!.anchor.yMm).toBeLessThan(1500);
  });

  it("9. a nested loop gets its own room and leaves the outer anchor alone", () => {
    const [nv, nw] = loop("n", 4000, 2000, 6000, 4000);
    const before = plan(RV, RW, [room("G", "Gallery 1", 500, 500)]);
    const after = plan([...RV, ...nv], [...RW, ...nw], before.rooms);
    const r = reconcileRooms(before, after, opts());
    expect(r.createdRoomIds).toEqual(["new-1"]);
    const created = r.floor.rooms.find((x) => x.id === "new-1")!;
    expect(created.anchor.xMm).toBeGreaterThan(4000);
    expect(created.anchor.xMm).toBeLessThan(6000);
    expect(created.anchor.yMm).toBeGreaterThan(2000);
    expect(created.anchor.yMm).toBeLessThan(4000);
    expect(r.floor.rooms.find((x) => x.id === "G")!.anchor).toEqual({ xMm: 500, yMm: 500 });
  });

  it("10. an antenna into an unnamed area creates nothing", () => {
    const vs: V[] = [...SUBV, ["q", 2000, 0], ["e", 2000, 2000]];
    const ws: W[] = [
      ["bottom", "p0", "q"],
      ["bottom-3", "q", "m0"],
      ["bottom-2", "m0", "p1"],
      ["right", "p1", "p2"],
      ["top", "p2", "m1"],
      ["top-2", "m1", "p3"],
      ["left", "p3", "p0"],
      ["ant", "q", "e"]
    ];
    const rooms = [room("R", "Right", 8000, 3000)];
    const before = plan(
      SUBV,
      SUBW.filter(([id]) => id !== "div"),
      rooms
    );
    const after = plan(vs, ws, rooms);
    const r = reconcileRooms(before, after, opts({ ...SPLIT, "bottom-3": "bottom" }));
    expect(r.createdRoomIds).toEqual([]);
  });

  it("11. a created room reuses the name of a removed room", () => {
    const [nv, nw] = loop("n", 30000, 0, 32000, 2000);
    const rooms = [room("L", "Gallery 2", 2000, 3000), room("R", "Gallery 1", 8000, 3000)];
    const before = plan(SUBV, SUBW, rooms);
    const after = plan(
      [...SUBV, ...nv],
      [...SUBW.filter(([id]) => id !== "div"), ...nw],
      rooms
    );
    const r = reconcileRooms(before, after, opts(SPLIT));
    expect(r.removedRoomIds).toEqual(["L"]);
    expect(r.createdRoomIds).toEqual(["new-1"]);
    expect(r.floor.rooms.find((x) => x.id === "new-1")?.name).toBe("Gallery 2");
  });

  it("12. holes reduce the area that counts toward auto-naming", () => {
    const [ov, ow] = loop("o", 20000, 0, 21300, 1300);
    const [iv, iw] = loop("i", 20150, 150, 21150, 1150);
    const before = plan(RV, RW, [room("G", "Gallery 1", 5000, 3000)]);
    const after = plan([...RV, ...ov, ...iv], [...RW, ...ow, ...iw], before.rooms);
    const r = reconcileRooms(before, after, opts());
    expect(r.createdRoomIds).toEqual(["new-1"]);
    const created = r.floor.rooms.find((x) => x.id === "new-1")!;
    expect(created.anchor.xMm).toBeGreaterThan(20150);
    expect(created.anchor.xMm).toBeLessThan(21150);
    expect(created.anchor.yMm).toBeGreaterThan(150);
    expect(created.anchor.yMm).toBeLessThan(1150);
  });
});
