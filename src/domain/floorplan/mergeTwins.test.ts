import { describe, expect, it } from "vitest";
import { wallModelCorpus } from "../../test/wallModelCorpus";
import { joinTwinWalls, mergeTwins, twinMergeCheck } from "./mergeTwins";
import { migrateFloorV8ToV9 } from "./migrateV9";
import { floorTapeMeasure, normalizeSurfaceIds, type TapeMeasureEntry } from "./tapeMeasure";
import type { FloorDoc } from "./types";
import { selectLegacyFloor } from "./legacyFloor";

function docOf(name: string): FloorDoc {
  const p = wallModelCorpus.find((e) => e.name === name)?.project;
  if (!p) throw new Error(`no corpus entry ${name}`);
  return normalizeSurfaceIds({
    floor: migrateFloorV8ToV9(selectLegacyFloor(p)).floor,
    wallObjects: p.wallObjects,
    referenceMeasurements: p.referenceMeasurements ?? []
  });
}

function expectSurvivorsUnchanged(before: FloorDoc, after: FloorDoc, tol: number) {
  const afterById = new Map(floorTapeMeasure(after).map((e) => [e.objectId, e]));
  const survivors = new Set(after.wallObjects.map((o) => o.id));
  for (const a of floorTapeMeasure(before)) {
    if (!survivors.has(a.objectId)) continue;
    const b = afterById.get(a.objectId) as TapeMeasureEntry;
    expect(b, a.objectId).toBeDefined();
    expect(b.roomName, a.objectId).toBe(a.roomName);
    expect(b.surfaceName, a.objectId).toBe(a.surfaceName);
    for (const key of [
      "surfaceLengthMm",
      "surfaceHeightMm",
      "leftEdgeFromUsableStartMm",
      "bottomMm"
    ] as const) {
      expect(Math.abs(a[key] - b[key]), `${a.objectId} ${key}`).toBeLessThanOrEqual(tol);
    }
    expect(Math.abs(a.centerFloorMm.xMm - b.centerFloorMm.xMm)).toBeLessThanOrEqual(tol);
    expect(Math.abs(a.centerFloorMm.yMm - b.centerFloorMm.yMm)).toBeLessThanOrEqual(tol);
  }
}

describe("mergeTwins", () => {
  it("merges twins-full into one thick wall", () => {
    const before = docOf("twins-full");
    const result = mergeTwins(before);
    expect(result.merged).toHaveLength(1);
    expect(result.merged[0].gapMm).toBeCloseTo(150, 2);
    const { w1 } = result.merged[0];
    const ids = result.doc.wallObjects.map((o) => o.id);
    expect(ids).not.toContain("tf-door-b");
    const doorA = result.doc.wallObjects.find((o) => o.id === "tf-door-a") as unknown as Record<
      string,
      unknown
    >;
    expect(doorA.leaf).toBeDefined();
    expect(doorA.connectsToObjectId).toBeUndefined();
    const artB = result.doc.wallObjects.find((o) => o.id === "twins-full-art-b");
    expect(artB?.wallId).toBe(`${w1}#b`);
    expectSurvivorsUnchanged(before, result.doc, 0.01);
  });

  it("collapses a legacy door pair that was never linked, by overlap", () => {
    const linked = docOf("twins-full");
    const before: FloorDoc = {
      ...linked,
      wallObjects: linked.wallObjects.map((o) => {
        const { connectsToObjectId: _link, ...rest } = o as typeof o & { connectsToObjectId?: string };
        return rest as typeof o;
      })
    };
    const result = mergeTwins(before);
    expect(result.merged).toHaveLength(1);
    const ids = result.doc.wallObjects.map((o) => o.id);
    expect(ids).toContain("tf-door-a");
    expect(ids).not.toContain("tf-door-b");
    expectSurvivorsUnchanged(before, result.doc, 0.01);
  });

  it.each([
    ["one-sided (only room 1's door points across)", { "tf-door-a": "tf-door-b" }],
    ["one-sided (only room 2's door points across)", { "tf-door-b": "tf-door-a" }],
    ["dangling (room 1's door points at a deleted opening)", { "tf-door-a": "ghost" }]
  ])("collapses a door pair whose links are %s", (_label, links) => {
    const linked = docOf("twins-full");
    const before: FloorDoc = {
      ...linked,
      wallObjects: linked.wallObjects.map((o) => {
        const { connectsToObjectId: _link, ...rest } = o as typeof o & { connectsToObjectId?: string };
        const link = (links as Record<string, string>)[o.id];
        return (link ? { ...rest, connectsToObjectId: link } : rest) as typeof o;
      })
    };
    const result = mergeTwins(before);
    expect(result.merged).toHaveLength(1);
    const doors = result.doc.wallObjects.filter((o) => o.kind === "door").map((o) => o.id);
    expect(doors).toEqual(["tf-door-a"]);
    expectSurvivorsUnchanged(before, result.doc, 0.01);
  });

  const reasons: [string, string][] = [
    ["twins-partial", "partial"],
    ["twins-unequal-height", "unequal-height"],
    ["twins-splayed", "not-parallel"],
    ["twins-oblique-neighbour", "oblique-neighbour"]
  ];
  for (const [name, reason] of reasons) {
    it(`leaves ${name} as ${reason}`, () => {
      const result = mergeTwins(docOf(name));
      expect(result.merged).toHaveLength(0);
      expect(result.leftovers.map((l) => l.reason)).toEqual([reason]);
    });
  }

  it("leaves A's contested pairs ambiguous and merges the touching B/C pair at zero gap", () => {
    const result = mergeTwins(docOf("twins-ambiguous"));
    expect(result.leftovers).toHaveLength(2);
    expect(result.leftovers.every((l) => l.w1 === "A-wall-east" && l.reason === "ambiguous")).toBe(
      true
    );
    expect(result.merged).toHaveLength(1);
    expect(result.merged[0].gapMm).toBeCloseTo(0, 6);
  });

  it("does not mutate its input when joining", () => {
    const doc = docOf("twins-full");
    const snapshot = JSON.stringify(doc);
    const { merged } = mergeTwins(doc);
    joinTwinWalls(doc, merged[0].w1, merged[0].w2, merged[0].gapMm);
    expect(JSON.stringify(doc)).toBe(snapshot);
  });

  for (const entry of wallModelCorpus) {
    it(`keeps every object in place for ${entry.name}`, () => {
      const before = docOf(entry.name);
      const result = mergeTwins(before);
      expectSurvivorsUnchanged(before, result.doc, 0.5);
      for (const o of result.doc.wallObjects) {
        expect("connectsToObjectId" in o).toBe(false);
      }
    });
  }

  describe("twinMergeCheck", () => {
    function pair(w2Start: [number, number], w2End: [number, number]): FloorDoc {
      const wall = (id: string, s: string, e: string) => ({
        id,
        name: id,
        startVertexId: s,
        endVertexId: e,
        heightMm: 3000,
        thicknessMm: 0,
        bodySide: "b" as const
      });
      return {
        floor: {
          vertices: [
            { id: "a", xMm: 0, yMm: 0 },
            { id: "b", xMm: 6000, yMm: 0 },
            { id: "c", xMm: w2Start[0], yMm: w2Start[1] },
            { id: "d", xMm: w2End[0], yMm: w2End[1] },
            { id: "e", xMm: w2Start[0], yMm: -3000 },
            { id: "f", xMm: w2End[0], yMm: -3000 }
          ],
          // Room B's side walls: check (e) needs one neighbour at each w2 end.
          walls: [
            wall("w1", "a", "b"),
            wall("w2", "c", "d"),
            wall("nb1", "e", "c"),
            wall("nb2", "d", "f")
          ],
          rooms: []
        },
        wallObjects: [],
        referenceMeasurements: []
      };
    }

    it("rejects a shallow crossing as not-parallel", () => {
      expect(twinMergeCheck(pair([6000, 100], [0, -100]), "w1", "w2")).toEqual({
        ok: false,
        reason: "not-parallel"
      });
    });

    it("accepts a twin on side b with its gap", () => {
      const r = twinMergeCheck(pair([6000, -150], [0, -150]), "w1", "w2");
      expect(r).toEqual({ ok: true, gapMm: 150 });
      if (r.ok) expect(r.gapMm).toBeCloseTo(150, 6);
    });

    it("rejects a twin on side a as wrong-side", () => {
      expect(twinMergeCheck(pair([6000, 150], [0, 150]), "w1", "w2")).toEqual({
        ok: false,
        reason: "wrong-side"
      });
    });
  });
});
