import { describe, expect, it } from "vitest";
import type { ReferenceMeasurement, WallObject } from "../project";
import { splitWallAt } from "./splitWall";
import type { FloorDoc, PlanWall } from "./types";

const OPTS = { newWallId: "H2", newVertexId: "hm" };

function art(id: string, wallId: string, xMm: number, widthMm: number): WallObject {
  return {
    id,
    kind: "artwork",
    artworkId: `aw-${id}`,
    wallId,
    xMm,
    yMm: 1450,
    widthMm,
    heightMm: 600
  } as WallObject;
}

function door(id: string, wallId: string, xMm: number, widthMm: number): WallObject {
  return { id, kind: "door", wallId, xMm, yMm: 0, widthMm, heightMm: 2100 } as WallObject;
}

function host(lengthMm = 6000, extra: Partial<FloorDoc> = {}): FloorDoc {
  return {
    floor: {
      vertices: [
        { id: "h0", xMm: 0, yMm: 0 },
        { id: "h1", xMm: lengthMm, yMm: 0 }
      ],
      walls: [
        {
          id: "H",
          name: "H",
          startVertexId: "h0",
          endVertexId: "h1",
          heightMm: 3000,
          thicknessMm: 0,
          bodySide: "b"
        }
      ],
      rooms: []
    },
    wallObjects: [],
    referenceMeasurements: [],
    ...extra
  };
}

function withN(doc: FloorDoc, extra: Partial<PlanWall> = {}, end = { xMm: 3000, yMm: 3000 }): FloorDoc {
  return {
    ...doc,
    floor: {
      ...doc.floor,
      vertices: [
        ...doc.floor.vertices,
        { id: "n0", xMm: 3000, yMm: 0 },
        { id: "n1", ...end }
      ],
      walls: [
        ...doc.floor.walls,
        {
          id: "N",
          name: "N",
          startVertexId: "n0",
          endVertexId: "n1",
          heightMm: 3000,
          thicknessMm: 200,
          ...extra
        }
      ]
    }
  };
}

function find(doc: FloorDoc, id: string) {
  const o = doc.wallObjects.find((x) => x.id === id);
  if (!o) throw new Error(`missing ${id}`);
  return o;
}

describe("splitWallAt", () => {
  it("leaves objects between the halves alone and splits the geometry", () => {
    const input = host(6000, { wallObjects: [art("art1", "H", 1000, 800), art("art2", "H", 4000, 800)] });
    const snapshot = JSON.stringify(input);
    const r = splitWallAt(input, "H", 3000, OPTS);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(find(r.doc, "art1")).toMatchObject({ wallId: "H", xMm: 1000 });
    expect(find(r.doc, "art2")).toMatchObject({ wallId: "H2", xMm: 1000 });
    expect(r.movedObjectIds).toEqual([]);
    expect(r.splitFrom).toEqual({ H2: "H" });
    expect(r.doc.floor.vertices.find((v) => v.id === "hm")).toMatchObject({ xMm: 3000, yMm: 0 });
    expect(r.doc.floor.walls.map((w) => w.id)).toEqual(["H", "H2"]);
    expect(r.doc.floor.walls[0]!.endVertexId).toBe("hm");
    expect(r.doc.floor.walls[1]).toMatchObject({
      startVertexId: "hm",
      endVertexId: "h1",
      name: "H (2)",
      thicknessMm: 0,
      bodySide: "b"
    });
  });

  it("shoves an object cut by the split point", () => {
    const r = splitWallAt(host(6000, { wallObjects: [art("a", "H", 2900, 800)] }), "H", 3000, OPTS);
    expect(find(r.doc, "a")).toMatchObject({ wallId: "H", xMm: 2600 });
    expect(r.movedObjectIds).toEqual(["a"]);
  });

  it("prefers the other segment when the nearer one is too narrow", () => {
    const r = splitWallAt(host(6000, { wallObjects: [art("a", "H", 900, 1500)] }), "H", 1000, OPTS);
    expect(find(r.doc, "a")).toMatchObject({ wallId: "H2", xMm: 750 });
    expect(r.movedObjectIds).toEqual(["a"]);
  });

  it("flushes against the nearer side when neither segment fits", () => {
    const r = splitWallAt(host(2000, { wallObjects: [art("a", "H", 950, 1500)] }), "H", 1000, OPTS);
    expect(find(r.doc, "a")).toMatchObject({ wallId: "H", xMm: 250 });
    expect(r.movedObjectIds).toEqual(["a"]);
  });

  it("reassigns side b with the mirrored rule", () => {
    const r = splitWallAt(
      host(6000, { wallObjects: [art("a", "H#b", 1000, 800), art("b", "H#b", 4000, 800)] }),
      "H",
      3000,
      OPTS
    );
    expect(find(r.doc, "a")).toMatchObject({ wallId: "H2#b", xMm: 1000 });
    expect(find(r.doc, "b")).toMatchObject({ wallId: "H#b", xMm: 1000 });
    expect(r.movedObjectIds).toEqual([]);
  });

  it("clears the body of an attaching wall and re-points it", () => {
    const doc = withN(
      host(6000, { wallObjects: [art("artA", "H", 3050, 400), art("artB", "H#b", 3000, 400)] })
    );
    const r = splitWallAt(doc, "H", 3000, { ...OPTS, attachWallIds: ["N"] });
    expect(find(r.doc, "artA")).toMatchObject({ wallId: "H2", xMm: 300 });
    expect(find(r.doc, "artB")).toMatchObject({ wallId: "H#b", xMm: 200 });
    expect([...r.movedObjectIds].sort()).toEqual(["artA", "artB"]);
    expect(r.doc.floor.walls.find((w) => w.id === "N")!.startVertexId).toBe("hm");
    expect(r.doc.floor.vertices.some((v) => v.id === "n0")).toBe(false);
  });

  it("moves a door on the bare wall past an attaching wall", () => {
    const doc = withN(host(6000, { wallObjects: [door("d", "H", 3000, 900)] }));
    const r = splitWallAt(doc, "H", 3000, { ...OPTS, attachWallIds: ["N"] });
    expect(find(r.doc, "d")).toMatchObject({ wallId: "H2", xMm: 550 });
  });

  it("rejects a near-parallel attaching wall", () => {
    const doc = withN(host(), {}, { xMm: 6000, yMm: 200 });
    expect(() => splitWallAt(doc, "H", 3000, { ...OPTS, attachWallIds: ["N"] })).toThrow(/parallel/);
  });

  it("rejects a split point at the wall end", () => {
    expect(() => splitWallAt(host(), "H", 0.3, OPTS)).toThrow("Split point is too close to the wall's end.");
  });

  it("moves elevation measurements with the half that carries them", () => {
    const m: ReferenceMeasurement = {
      id: "m",
      kind: "elevation",
      wallId: "H",
      visible: true,
      locked: false,
      start: { xMm: 4000, yMm: 1000 },
      end: { xMm: 5000, yMm: 1000 }
    };
    const r = splitWallAt(host(6000, { referenceMeasurements: [m] }), "H", 3000, OPTS);
    const out = r.doc.referenceMeasurements[0]!;
    expect(out).toMatchObject({ wallId: "H2", start: { xMm: 1000 }, end: { xMm: 2000 } });
  });

  it("keeps an object on the half holding the midpoint of an oblique blocked interval", () => {
    const base = host(6000, { wallObjects: [art("art", "H", 3150, 100)] });
    const doc = withN(
      {
        ...base,
        floor: {
          ...base.floor,
          walls: base.floor.walls.map((w) => ({ ...w, thicknessMm: 400, bodySide: undefined }))
        }
      },
      { thicknessMm: 200 },
      { xMm: 5000, yMm: 2000 }
    );
    const r = splitWallAt(doc, "H", 3000, { ...OPTS, attachWallIds: ["N"] });
    const out = find(r.doc, "art");
    expect(out.wallId).toBe("H");
    expect(out.xMm).toBeCloseTo(3008.5786, 3);
    expect(r.movedObjectIds).toContain("art");
  });

  it("copies side names onto the new wall with a (2) suffix", () => {
    const doc = host();
    doc.floor.walls[0]!.sideNames = { a: "North wall" };
    const r = splitWallAt(doc, "H", 3000, OPTS);
    expect(r.doc.floor.walls[1]!.sideNames).toEqual({ a: "North wall (2)" });
  });

  it("treats an open attaching wall as having no body", () => {
    const doc = withN(host(6000, { wallObjects: [art("art", "H", 3050, 200)] }), {
      isOpenSide: true
    });
    const r = splitWallAt(doc, "H", 3000, { ...OPTS, attachWallIds: ["N"] });
    expect(find(r.doc, "art")).toMatchObject({ wallId: "H2", xMm: 100 });
  });
});

describe("splitWallAt openings on side b", () => {
  it("shoves a door on H#b clear of a body that only meets side a", () => {
    // N (200 thick, centred) meets H at x = 3000 from side a: side a is
    // blocked over ref 2900..3100, side b only at the point 3000. A door cuts
    // both faces, so it uses the union, mirrored into side b's frame.
    const doc = withN(
      host(6000, { wallObjects: [door("d", "H#b", 3050, 800), art("a", "H#b", 3050, 100)] })
    );
    const result = splitWallAt(doc, "H", 3000, { ...OPTS, attachWallIds: ["N"] });
    // Face x 3050 is right of the blocked midpoint, so the door goes flush
    // right (face 3100 + 400 = 3500, ref 2500): the first half, re-origined
    // at the new vertex (3500 - (6000 - 3000)).
    expect(find(result.doc, "d")).toMatchObject({ wallId: "H#b", xMm: 500 });
    expect(result.movedObjectIds).toContain("d");
    // The artwork hangs on side b alone, which N does not block there.
    expect(result.movedObjectIds).not.toContain("a");
  });
});
