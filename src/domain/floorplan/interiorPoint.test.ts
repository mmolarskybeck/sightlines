import { describe, expect, it } from "vitest";
import { isPointInPolygon, type Point } from "../geometry/polygon";
import { findInteriorPoint, interiorPoint } from "./interiorPoint";

const pts = (...c: Array<[number, number]>): Point[] => c.map(([xMm, yMm]) => ({ xMm, yMm }));

describe("interiorPoint", () => {
  it("returns the centroid of a rectangle", () => {
    const rect = pts([0, 0], [4000, 0], [4000, 2000], [0, 2000]);
    expect(interiorPoint(rect)).toEqual({ xMm: 2000, yMm: 1000 });
  });

  it("finds an interior point of a U shape whose centroid is outside", () => {
    const u = pts([0, 0], [6000, 0], [6000, 4000], [4000, 4000], [4000, 1000], [2000, 1000], [2000, 4000], [0, 4000]);
    expect(isPointInPolygon(interiorPoint(u), u)).toBe(true);
  });

  it("avoids holes", () => {
    const rect = pts([0, 0], [4000, 0], [4000, 4000], [0, 4000]);
    const hole = pts([1000, 1000], [3000, 1000], [3000, 3000], [1000, 3000]);
    const p = interiorPoint(rect, [hole]);
    expect(isPointInPolygon(p, rect)).toBe(true);
    expect(isPointInPolygon(p, hole)).toBe(false);
  });

  it("finds a point in a narrow strip between two holes", () => {
    const outer = pts([0, 0], [10000, 0], [10000, 10000], [0, 10000]);
    const lower = pts([-10, -10], [10010, -10], [10010, 1234], [-10, 1234]);
    const upper = pts([-10, 1236], [10010, 1236], [10010, 10010], [-10, 10010]);
    const p = interiorPoint(outer, [lower, upper]);
    expect(p.yMm).toBeGreaterThan(1234);
    expect(p.yMm).toBeLessThan(1236);
  });

  it("tolerates a duplicate first vertex", () => {
    const poly = pts([0, 0], [0, 0], [100, 0], [100, 100], [0, 100]);
    const p = interiorPoint(poly);
    expect(Number.isFinite(p.xMm) && Number.isFinite(p.yMm)).toBe(true);
    expect(isPointInPolygon(p, poly)).toBe(true);
  });

  it("returns null when fully covered and falls back to the hole-less point", () => {
    const square = pts([0, 0], [100, 0], [100, 100], [0, 100]);
    const cover = pts([-10, -10], [110, -10], [110, 110], [-10, 110]);
    expect(findInteriorPoint(square, [cover])).toBeNull();
    expect(interiorPoint(square, [cover])).toEqual({ xMm: 50, yMm: 50 });
  });
});
