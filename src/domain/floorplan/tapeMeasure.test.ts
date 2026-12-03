import { mirrorDoorLeaf } from "../geometry/sharedWalls";
import { describe, expect, it } from "vitest";
import { tapeMeasureReport } from "../../test/tapeMeasureReport";
import { wallModelCorpus } from "../../test/wallModelCorpus";
import type { WallObject } from "../project";
import { migrateFloorV8ToV9 } from "./migrateV9";
import {
  floorTapeMeasure,
  normalizeSurfaceIds,
  type TapeMeasureEntry
} from "./tapeMeasure";
import type { FloorDoc } from "./types";
import { selectLegacyFloor } from "./legacyFloor";

function toDoc(p: (typeof wallModelCorpus)[number]["project"]): FloorDoc {
  return normalizeSurfaceIds({
    floor: migrateFloorV8ToV9(selectLegacyFloor(p)).floor,
    wallObjects: p.wallObjects,
    referenceMeasurements: p.referenceMeasurements ?? []
  });
}

function compare(actual: TapeMeasureEntry, expected: TapeMeasureEntry) {
  const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThanOrEqual(0.01);
  expect(actual.objectId).toBe(expected.objectId);
  expect(actual.kind).toBe(expected.kind);
  expect(actual.roomName).toBe(expected.roomName);
  expect(actual.surfaceName).toBe(expected.surfaceName);
  near(actual.surfaceLengthMm, expected.surfaceLengthMm);
  near(actual.surfaceHeightMm, expected.surfaceHeightMm);
  near(actual.leftEdgeFromUsableStartMm, expected.leftEdgeFromUsableStartMm);
  near(actual.bottomMm, expected.bottomMm);
  near(actual.centerFloorMm.xMm, expected.centerFloorMm.xMm);
  near(actual.centerFloorMm.yMm, expected.centerFloorMm.yMm);
}

describe("floorTapeMeasure", () => {
  for (const entry of wallModelCorpus) {
    it(`matches the legacy tape measure for ${entry.name}`, () => {
      const expected = tapeMeasureReport(entry.project);
      const actual = floorTapeMeasure(toDoc(entry.project));
      expect(actual.map((e) => e.objectId)).toEqual(expected.map((e) => e.objectId));
      actual.forEach((e, i) => compare(e, expected[i]));
    });
  }
});

describe("normalizeSurfaceIds", () => {
  const base = { widthMm: 100, heightMm: 100, xMm: 1000, yMm: 0 };
  // w1 bounds a CCW room (interior side a); w2 a legacy CW room (bodySide "a").
  const floor: FloorDoc["floor"] = {
    vertices: [
      { id: "v1", xMm: 0, yMm: 0 },
      { id: "v2", xMm: 4000, yMm: 0 }
    ],
    walls: [
      { id: "w1", startVertexId: "v1", endVertexId: "v2", heightMm: 3000, thicknessMm: 0, bodySide: "b", name: "W1" },
      { id: "w2", startVertexId: "v2", endVertexId: "v1", heightMm: 3000, thicknessMm: 0, bodySide: "a", name: "W2" }
    ],
    rooms: []
  };
  const doc = (objects: unknown[]): FloorDoc => ({
    floor,
    wallObjects: objects as WallObject[],
    referenceMeasurements: []
  });

  it("leaves a bare id on a side-a room wall alone, doors included", () => {
    const out = normalizeSurfaceIds(
      doc([
        { ...base, id: "d", kind: "door", wallId: "w1" },
        { ...base, id: "a", kind: "artwork", wallId: "w1" }
      ])
    );
    expect(out.wallObjects.map((o) => o.wallId)).toEqual(["w1", "w1"]);
  });

  it("respells a pre-v10 partition face W#a as the bare id and does not mutate", () => {
    const input = doc([{ ...base, id: "a", kind: "artwork", wallId: "p1#a" }]);
    const out = normalizeSurfaceIds(input);
    expect(out.wallObjects[0].wallId).toBe("p1");
    expect(input.wallObjects[0].wallId).toBe("p1#a");
  });

  it("moves a clockwise room's door to side b, mirrored", () => {
    const out = normalizeSurfaceIds(
      doc([
        {
          ...base,
          id: "d",
          kind: "door",
          wallId: "w2",
          leaf: { hingeAtStart: true, swingsToLeft: true }
        }
      ])
    );
    expect(out.wallObjects[0]).toMatchObject({
      wallId: "w2#b",
      xMm: 3000,
      leaf: mirrorDoorLeaf({ hingeAtStart: true, swingsToLeft: true })
    });
  });
});
