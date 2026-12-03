import { describe, expect, it } from "vitest";
import type { ReferenceMeasurement, WallObject } from "../project";
import { mergeWallsAtVertex } from "./mergeWalls";
import type { FloorDoc } from "./types";

function art(id: string, wallId: string, xMm: number): WallObject {
  return {
    id,
    kind: "artwork",
    artworkId: `aw-${id}`,
    wallId,
    xMm,
    yMm: 1450,
    widthMm: 200,
    heightMm: 600
  } as WallObject;
}

function build(oThickness = 0, extra: Partial<FloorDoc> = {}): FloorDoc {
  return {
    floor: {
      vertices: [
        { id: "v0", xMm: 0, yMm: 0 },
        { id: "v1", xMm: 1000, yMm: 0 },
        { id: "v2", xMm: 3000, yMm: 0 }
      ],
      walls: [
        { id: "K", name: "K", startVertexId: "v0", endVertexId: "v1", heightMm: 3000, thicknessMm: 0, bodySide: "b" },
        { id: "O", name: "O", startVertexId: "v2", endVertexId: "v1", heightMm: 3000, thicknessMm: oThickness, bodySide: "a" }
      ],
      rooms: []
    },
    wallObjects: [art("o1", "O", 500), art("o2", "O#b", 300), art("o3", "K", 200)],
    referenceMeasurements: [],
    ...extra
  };
}

describe("mergeWallsAtVertex", () => {
  it("reprojects objects onto the same physical face", () => {
    const { doc, keptWallId, removedWallId } = mergeWallsAtVertex(build(), "v1");
    expect(keptWallId).toBe("K");
    expect(removedWallId).toBe("O");
    const get = (id: string) => doc.wallObjects.find((o) => o.id === id)!;
    expect(get("o1").wallId).toBe("K#b");
    expect(get("o1").xMm).toBeCloseTo(500, 6);
    expect(get("o2").wallId).toBe("K");
    expect(get("o2").xMm).toBeCloseTo(1300, 6);
    expect(get("o3").wallId).toBe("K");
    expect(get("o3").xMm).toBeCloseTo(200, 6);
    expect(doc.floor.walls.find((w) => w.id === "O")).toBeUndefined();
    expect(doc.floor.vertices.find((v) => v.id === "v1")).toBeUndefined();
    expect(doc.floor.walls.find((w) => w.id === "K")!.endVertexId).toBe("v2");
  });

  it("reprojects elevation measurements", () => {
    const m: ReferenceMeasurement = {
      id: "m1",
      kind: "elevation",
      wallId: "O",
      visible: true,
      locked: false,
      start: { xMm: 100, yMm: 200 },
      end: { xMm: 400, yMm: 200 }
    } as ReferenceMeasurement;
    const { doc } = mergeWallsAtVertex(build(0, { referenceMeasurements: [m] }), "v1");
    const r = doc.referenceMeasurements[0] as Extract<ReferenceMeasurement, { kind: "elevation" }>;
    expect(r.wallId).toBe("K#b");
    expect(r.start.xMm).toBeCloseTo(100, 6);
    expect(r.end.xMm).toBeCloseTo(400, 6);
  });

  it("refuses walls of different thickness", () => {
    expect(() => mergeWallsAtVertex(build(100), "v1")).toThrow(/different thicknesses/);
  });

  it("refuses a vertex with three walls", () => {
    const doc = build();
    doc.floor.vertices.push({ id: "v3", xMm: 1000, yMm: 1000 });
    doc.floor.walls.push({ id: "T", name: "T", startVertexId: "v1", endVertexId: "v3", heightMm: 3000, thicknessMm: 0 });
    expect(() => mergeWallsAtVertex(doc, "v1")).toThrow(/more than two walls/);
  });

  it("merges hairlines whatever their body side says", () => {
    const doc = build();
    doc.floor.walls[1] = { ...doc.floor.walls[1], bodySide: "b" };
    expect(() => mergeWallsAtVertex(doc, "v1")).not.toThrow();
  });

  it("names a vertex on fewer than two walls", () => {
    expect(() => mergeWallsAtVertex(build(), "v0")).toThrow(/not a corner/);
  });

  it("refuses when a wall already joins the two far ends", () => {
    const doc = build();
    doc.floor.walls.push({ id: "X", name: "X", startVertexId: "v2", endVertexId: "v0", heightMm: 3000, thicknessMm: 0 });
    expect(() => mergeWallsAtVertex(doc, "v1")).toThrow(/lay one wall over another/);
  });

  it("drops a level measurement that collapses on a square bend", () => {
    // K is square to the merged wall p0 -> p2, so every point on it projects to x 0.
    const doc: FloorDoc = {
      floor: {
        vertices: [
          { id: "p0", xMm: 0, yMm: 0 },
          { id: "p1", xMm: 0, yMm: 0.0001 },
          { id: "p2", xMm: 2000, yMm: 0 }
        ],
        walls: [
          { id: "K", name: "K", startVertexId: "p0", endVertexId: "p1", heightMm: 3000, thicknessMm: 0 },
          { id: "O", name: "O", startVertexId: "p1", endVertexId: "p2", heightMm: 3000, thicknessMm: 0 }
        ],
        rooms: []
      },
      wallObjects: [],
      referenceMeasurements: [
        { id: "m", kind: "elevation", wallId: "K", start: { xMm: 0, yMm: 1000 }, end: { xMm: 0.0001, yMm: 1000 } } as ReferenceMeasurement
      ]
    };
    const { doc: out } = mergeWallsAtVertex(doc, "p1");
    expect(out.referenceMeasurements).toHaveLength(0);
  });
});
