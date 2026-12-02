import { describe, expect, it } from "vitest";
import { getFloorWalls } from "../domain/geometry/planObjects";
import { componentIdByWallId, deriveFaces } from "../domain/floorplan/faces";
import { mergeTwins } from "../domain/floorplan/mergeTwins";
import { faceOfPoint } from "../domain/floorplan/reconcileRooms";
import { migrateFloorV8ToV9 } from "../domain/floorplan/migrateV9";
import { parseSurfaceId, surfaceId } from "../domain/floorplan/surfaceId";
import { deriveSurfaces } from "../domain/floorplan/surfaces";
import { floorTapeMeasure, normalizeSurfaceIds } from "../domain/floorplan/tapeMeasure";
import { wallModelCorpus } from "./wallModelCorpus";
import { selectLegacyFloor } from "../domain/floorplan/legacyFloor";

// Phase 1 exit checks run against the whole frozen corpus (wall-model plan §6).
describe.each(wallModelCorpus.map((entry) => [entry.name, entry] as const))(
  "corpus %s through the floorplan domain",
  (_name, entry) => {
    const { floor } = migrateFloorV8ToV9(selectLegacyFloor(entry.project));
    const floorFaces = deriveFaces(floor);
    const componentOf = componentIdByWallId(floor);

    it("gives every room exactly one face of its own component", () => {
      for (const placement of selectLegacyFloor(entry.project).rooms) {
        const room = floor.rooms.find((candidate) => candidate.id === placement.roomId);
        expect(room).toBeDefined();
        const ownComponent = componentOf.get(placement.room.walls[0].id);
        const face = faceOfPoint(floorFaces, room!.anchor);
        expect(face).not.toBeNull();
        expect(face!.componentId).toBe(ownComponent);
      }
    });

    it("keeps every legacy surface length exactly (all perimeter walls are hairlines)", () => {
      const surfaces = new Map(deriveSurfaces(floor).map((surface) => [surface.id, surface]));
      for (const wall of getFloorWalls(selectLegacyFloor(entry.project))) {
        if (wall.isOpenSide) continue;
        const parsed = parseSurfaceId(wall.id);
        const id = parsed.side === null ? surfaceId(wall.id, "a") : wall.id;
        const surface = surfaces.get(id);
        expect(surface, id).toBeDefined();
        expect(surface!.usableLengthMm).toBeCloseTo(wall.lengthMm, 6);
        expect(surface!.usableStartRefMm).toBeCloseTo(0, 6);
      }
    });
  }
);

describe("twins-grid-2x2 merge", () => {
  it("merges chained twins without moving any object", () => {
    const entry = wallModelCorpus.find((candidate) => candidate.name === "twins-grid-2x2")!;
    const doc = normalizeSurfaceIds({
      floor: migrateFloorV8ToV9(selectLegacyFloor(entry.project)).floor,
      wallObjects: entry.project.wallObjects,
      referenceMeasurements: entry.project.referenceMeasurements ?? []
    });
    const merged = mergeTwins(doc);
    expect(merged.merged.length).toBeGreaterThanOrEqual(2);
    // Chained merges can strand a twin as partial or oblique-neighbour (plan D11).
    for (const leftover of merged.leftovers) {
      expect(["partial", "oblique-neighbour"]).toContain(leftover.reason);
    }
    const before = new Map(floorTapeMeasure(doc).map((e) => [e.objectId, e]));
    const after = new Map(floorTapeMeasure(merged.doc).map((e) => [e.objectId, e]));
    for (const [id, b] of before) {
      const a = after.get(id);
      if (!a) continue;
      expect(Math.abs(a.centerFloorMm.xMm - b.centerFloorMm.xMm)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(a.centerFloorMm.yMm - b.centerFloorMm.yMm)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(a.surfaceLengthMm - b.surfaceLengthMm)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(a.leftEdgeFromUsableStartMm - b.leftEdgeFromUsableStartMm)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(a.bottomMm - b.bottomMm)).toBeLessThanOrEqual(0.5);
      expect(a.roomName).toBe(b.roomName);
    }
  });
});
