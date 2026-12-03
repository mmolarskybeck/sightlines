import type { FloorPlan, PlanWall } from "../domain/floorplan/types";

// Rooms A (x 0–4000) and B (x 4000–8000) share wall s (p1 → p4, 3000 long).
// A reads its side a as `s#a`; B reads side b as `s#b`, running p4 → p1.
export function sharedFloor(): FloorPlan {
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
      w("s", "p1", "p4", { sideNames: { a: "East", b: "West" } }),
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
