import { describe, expect, it } from "vitest";
import { createRectangularRoomPlacement } from "../geometry/createRoom";
import { deriveScene3d } from "../geometry/scene3d";
import { createBlankProject } from "../newProject";
import { isOpeningSlotFree } from "../placement/openingSlots";
import { validateWallObjectPlacements } from "../placement/validatePlacement";
import type { Project, WallObject } from "../project";
import { buildElevationScene } from "../scene2d/elevationScene";
import { getSurface } from "./floorViews";
import { floorPlanFromLegacyRooms } from "./legacyFloor";
import {
  sameSurfaceObjects,
  throughCopyOf,
  throughOpenings,
  throughOpeningsBySurface
} from "./throughOpenings";
import type { FloorPlan, PlanWall } from "./types";

// Rooms A (x 0–4000) and B (x 4000–8000) share wall s (p1 → p4, 3000 long).
// A reads its side a as `s#a`; B reads side b as `s#b`, running p4 → p1.
function sharedFloor(): FloorPlan {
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

const door = (id: string, wallId: string, xMm: number): WallObject => ({
  id,
  kind: "door",
  wallId,
  xMm,
  yMm: 1050,
  widthMm: 900,
  heightMm: 2100,
  blocksPlacement: true,
  leaf: { hingeAtStart: true, swingsToLeft: true }
});

const artwork = (id: string, wallId: string, xMm: number): WallObject => ({
  id,
  kind: "artwork",
  artworkId: `${id}-work`,
  wallId,
  xMm,
  yMm: 1450,
  widthMm: 600,
  heightMm: 800
});

const blockedZone = (id: string, wallId: string, xMm: number): WallObject => ({
  id,
  kind: "blocked-zone",
  wallId,
  xMm,
  yMm: 1000,
  widthMm: 1000,
  heightMm: 2000,
  blocksPlacement: true
});

const window_ = (id: string, wallId: string, xMm: number): WallObject => ({
  id,
  kind: "window",
  wallId,
  xMm,
  yMm: 1500,
  widthMm: 800,
  heightMm: 1000,
  blocksPlacement: true
});

function project(floor: FloorPlan, wallObjects: WallObject[]): Project {
  return { ...createBlankProject("Through"), floor, wallObjects };
}

describe("throughOpenings", () => {
  it("shows a door on the other face of a shared wall, mirrored", () => {
    const floor = sharedFloor();
    const objects = [door("d1", "s#a", 1000), artwork("art", "s#a", 2000)];

    expect(throughOpenings(floor, objects, "s#b")).toEqual([
      { ...objects[0], wallId: "s#b", xMm: 2000, leaf: { hingeAtStart: false, swingsToLeft: false } }
    ]);
    // Artworks hang on one face only, and a face never shows its own openings.
    expect(throughOpenings(floor, objects, "s#a")).toEqual([]);
    expect(throughCopyOf(floor, objects, "d1")?.wallId).toBe("s#b");
    expect(throughCopyOf(floor, objects, "art")).toBeNull();
  });

  it("puts the mirrored copy at the same floor point", () => {
    const floor = sharedFloor();
    const objects = [door("d1", "s#b", 700)];
    const copy = throughOpenings(floor, objects, "s#a")[0];
    const at = (id: string, xMm: number) => {
      const s = getSurface(floor, id)!;
      const t = xMm / s.lengthMm;
      return {
        xMm: s.startFloorMm.xMm + (s.endFloorMm.xMm - s.startFloorMm.xMm) * t,
        yMm: s.startFloorMm.yMm + (s.endFloorMm.yMm - s.startFloorMm.yMm) * t
      };
    };
    expect(at("s#a", copy.xMm)).toEqual(at("s#b", 700));
  });

  it("is empty on a floor without shared walls", () => {
    const floor = floorPlanFromLegacyRooms([
      createRectangularRoomPlacement({
        roomId: "r",
        name: "R",
        widthMm: 4000,
        depthMm: 3000,
        heightMm: 3000,
        offsetXMm: 0,
        offsetYMm: 0
      })
    ]);
    const objects = floor.walls.map((wall, i) => door(`d${i}`, wall.id, 1500));
    expect(throughOpeningsBySurface(floor, objects).size).toBe(0);
  });

  it("lists a face's own objects, then the openings through it", () => {
    const floor = sharedFloor();
    const objects = [door("d1", "s#a", 1000), artwork("art", "s#b", 500), door("d2", "e1", 900)];
    expect(sameSurfaceObjects(floor, objects, "s#b").map((o) => [o.id, o.xMm])).toEqual([
      ["art", 500],
      ["d1", 2000]
    ]);
  });
});

describe("through openings in placement checks", () => {
  it("blocks an opening slot on one face with a door stored on the other", () => {
    const p = project(sharedFloor(), [door("d1", "s#a", 1000)]);
    const faceB = getSurface(p.floor, "s#b")!;
    const size = { widthMm: 900, heightMm: 2100 };
    expect(isOpeningSlotFree(p, faceB, size, 1050, 2000, null)).toBe(false);
    expect(isOpeningSlotFree(p, faceB, size, 1050, 500, null)).toBe(true);
  });

  it("reports an artwork over a door from either face", () => {
    const p = project(sharedFloor(), [door("d1", "s#a", 1000), artwork("art", "s#b", 2000)]);
    const fromArtwork = validateWallObjectPlacements(p, ["art"]);
    expect(fromArtwork.map((w) => w.id)).toEqual(["art:collision:d1"]);
    const fromDoor = validateWallObjectPlacements(p, ["d1"]);
    expect(fromDoor.map((w) => [w.id, w.wallId])).toEqual([["d1:collision:art", "s#a"]]);
  });

  it("keeps a door clear of a blocked zone on the other face, but not a blocked zone", () => {
    const p = project(sharedFloor(), [blockedZone("bz", "s#b", 1500)]);
    const faceA = getSurface(p.floor, "s#a")!;
    const size = { widthMm: 900, heightMm: 2100 };
    expect(isOpeningSlotFree(p, faceA, size, 1050, 1500, null)).toBe(false);
    expect(sameSurfaceObjects(p.floor, p.wallObjects, "s#a", "door").map((o) => o.id)).toEqual([
      "bz"
    ]);
    expect(sameSurfaceObjects(p.floor, p.wallObjects, "s#a", "blocked-zone")).toEqual([]);
  });

  it("reports a door over a far-face blocked zone once, from either side", () => {
    const p = project(sharedFloor(), [door("d1", "s#a", 1500), blockedZone("bz", "s#b", 1500)]);
    expect(validateWallObjectPlacements(p, ["d1"]).map((w) => [w.id, w.overridable])).toEqual([
      ["d1:collision:bz", false]
    ]);
    expect(validateWallObjectPlacements(p, ["bz"]).map((w) => w.id)).toEqual(["bz:collision:d1"]);
  });

  it("reports two doors on opposite faces once from each side", () => {
    const p = project(sharedFloor(), [door("d1", "s#a", 1000), door("d2", "s#b", 2000)]);
    expect(validateWallObjectPlacements(p, ["d1"]).map((w) => w.id)).toEqual([
      "d1:collision:d2"
    ]);
  });
});

describe("through openings in derived scenes", () => {
  it("draws the door on the other face's elevation, flagged as through", () => {
    const floor = sharedFloor();
    const objects = [door("d1", "s#a", 1000)];
    const scene = buildElevationScene(objects, {
      wallId: "s#b",
      wallLengthMm: 3000,
      wallHeightMm: 3000,
      centerlineMm: 1450,
      throughOpenings: throughOpenings(floor, objects, "s#b")
    });
    expect(scene.openings.map((o) => [o.object.id, o.centerMm.xMm, o.through])).toEqual([
      ["d1", 2000, true]
    ]);
  });

  it("cuts the door through both faces' 3D panels, open into the other room", () => {
    const p = project(sharedFloor(), [door("d1", "s#a", 1000)]);
    const panels = deriveScene3d(p).rooms.flatMap((room) => room.walls);
    const holes = (wallId: string) =>
      panels
        .find((panel) => panel.wallId === wallId)!
        .holes.map((h) => [h.xMinMm, h.xMaxMm, h.treatment, h.connectedRoomId, h.leaf]);
    // The stored face draws the one hinged leaf; the through face only opens.
    expect(holes("s#a")).toEqual([[550, 1450, "open", "B", { hingeAtMinX: true }]]);
    expect(holes("s#b")).toEqual([[1550, 2450, "open", "A", undefined]]);
  });

  it("leaves a window through a shared wall open, not capped, on both faces", () => {
    const p = project(sharedFloor(), [window_("w", "s#b", 600)]);
    const panels = deriveScene3d(p).rooms.flatMap((room) => room.walls);
    const hole = (wallId: string) => panels.find((panel) => panel.wallId === wallId)!.holes[0];
    expect([hole("s#a").treatment, hole("s#a").connectedRoomId]).toEqual(["open", "B"]);
    expect([hole("s#b").treatment, hole("s#b").connectedRoomId]).toEqual(["open", "A"]);
  });
});
