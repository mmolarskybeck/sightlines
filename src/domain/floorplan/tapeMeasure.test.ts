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
  const base = { widthMm: 100, heightMm: 100, xMm: 0, yMm: 0 };
  const doc = (objects: unknown[]): FloorDoc => ({
    floor: { vertices: [], walls: [], rooms: [] },
    wallObjects: objects as WallObject[],
    referenceMeasurements: []
  });

  it("leaves a door on a bare id bare", () => {
    const out = normalizeSurfaceIds(doc([{ ...base, id: "d", kind: "door", wallId: "w1" }]));
    expect(out.wallObjects[0].wallId).toBe("w1");
  });

  it("turns an artwork on a bare id into side a and does not mutate", () => {
    const input = doc([{ ...base, id: "a", kind: "artwork", wallId: "w1" }]);
    const out = normalizeSurfaceIds(input);
    expect(out.wallObjects[0].wallId).toBe("w1#a");
    expect(input.wallObjects[0].wallId).toBe("w1");
  });
});
