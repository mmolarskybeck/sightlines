import { describe, expect, it } from "vitest";
import { doorSwingPlanGlyphFor } from "../geometry/doorGlyphs";
import { WALL_OBJECT_PLAN_DEPTH_MM } from "../geometry/planObjects";
import type {
  Artwork,
  ArtworkFloorObject,
  ArtworkWallObject,
  BlockedZoneWallObject,
  CaseFloorObject,
  CaseWallObject,
  DoorWallObject,
  Project,
  ShelfWallObject,
  SupportFloorObject,
  WindowWallObject
} from "../project";
import { createSampleProject } from "../sample/sampleProject";
import { feetToMm } from "../units/length";
import {
  buildPlanScene,
  getPlanSceneObjectIdsIntersectingRect,
  getRenderedWallObjectPlanRect,
  planScenePaintOrder,
  svgPolygonPoints
} from "./planScene";
import { floorPlanFromLegacyRooms, selectLegacyFloor } from "../floorplan/legacyFloor";

function artworkRecord(overrides: Partial<Artwork> = {}): Artwork {
  return {
    id: "art-1",
    schemaVersion: 1,
    dimensions: { widthMm: 1000, heightMm: 800, status: "known" },
    metadata: {},
    ...overrides
  };
}

function placedArtwork(overrides: Partial<ArtworkWallObject> = {}): ArtworkWallObject {
  return {
    id: "wo-artwork",
    kind: "artwork",
    artworkId: "art-1",
    wallId: "wall-north",
    xMm: 2000,
    yMm: 1450,
    widthMm: 1000,
    heightMm: 800,
    ...overrides
  };
}

function door(overrides: Partial<DoorWallObject> = {}): DoorWallObject {
  return {
    id: "wo-door",
    kind: "door",
    blocksPlacement: true,
    wallId: "wall-north",
    xMm: 5000,
    yMm: 1000,
    widthMm: 900,
    heightMm: 2100,
    ...overrides
  };
}

describe("svgPolygonPoints", () => {
  it("encodes a loop exactly like the view's old inline formatter (x,y pairs space-joined)", () => {
    expect(
      svgPolygonPoints([
        { xMm: 0, yMm: 0 },
        { xMm: 100, yMm: 0 },
        { xMm: 100, yMm: 250.5 }
      ])
    ).toBe("0,0 100,0 100,250.5");
  });
});

describe("buildPlanScene rooms", () => {
  it("lifts each room's vertex loop and walls into floor space by the placement offset", () => {
    const project = createSampleProject();
    const rooms = structuredClone(selectLegacyFloor(project).rooms);
    rooms[0]!.offsetXMm = 1000;
    rooms[0]!.offsetYMm = 2000;
    project.floor = floorPlanFromLegacyRooms(rooms);
    const placement = selectLegacyFloor(project).rooms[0]!;

    const scene = buildPlanScene(project);

    expect(scene.rooms).toHaveLength(1);
    const room = scene.rooms[0]!;
    expect(room.roomId).toBe(placement.roomId);
    expect(room.placement).toBe(placement);
    expect(room.polygonMm[0]).toEqual({ xMm: 1000, yMm: 2000 });
    expect(room.polygonMm[2]).toEqual({
      xMm: 1000 + feetToMm(28),
      yMm: 2000 + feetToMm(18)
    });

    const north = room.walls.find((wall) => wall.wallId === "wall-north")!;
    expect(north.startMm).toEqual({ xMm: 1000, yMm: 2000 });
    expect(north.endMm).toEqual({ xMm: 1000 + feetToMm(28), yMm: 2000 });
    expect(room.walls.map((wall) => wall.wallId)).toEqual([
      "wall-north",
      "wall-east",
      "wall-south",
      "wall-west"
    ]);
  });

});

describe("buildPlanScene open walls", () => {
  it("keeps the wall entry and flags it, so every painter can branch", () => {
    // The segment must survive: measurement geometry and all three plan
    // painters (interactive layer, PDF page, export preview) need to know
    // WHERE the opening is, not merely that one exists.
    const project = createSampleProject();
    const rooms = structuredClone(selectLegacyFloor(project).rooms);
    rooms[0].room.walls = rooms[0].room.walls.map((wall) =>
      wall.id === "wall-north" ? { ...wall, isOpenSide: true } : wall
    );
    project.floor = floorPlanFromLegacyRooms(rooms);

    const scene = buildPlanScene(project, { artworksById: new Map() });
    const room = scene.rooms[0];

    expect(room.walls).toHaveLength(4);
    const north = room.walls.find((wall) => wall.wallId === "wall-north")!;
    expect(north.isOpenSide).toBe(true);
    expect(north.startMm).toBeDefined();
    expect(north.endMm).toBeDefined();
    // Only that wall.
    expect(room.walls.filter((wall) => wall.isOpenSide)).toHaveLength(1);
    // The floor polygon comes from vertices, so the room keeps its shape.
    expect(room.polygonMm).toHaveLength(4);
  });
});

describe("buildPlanScene partitions", () => {
  it("lifts each free-standing wall's centerline to a floor-space slab rect at its own thickness", () => {
    const project = createSampleProject();
    const rooms = structuredClone(selectLegacyFloor(project).rooms);
    const placement = rooms[0]!;
    placement.offsetXMm = 500;
    placement.room.freestandingWalls.push({
      id: "fw-1",
      roomId: placement.roomId,
      name: "Partition 1",
      startXMm: 1000,
      startYMm: 1000,
      endXMm: 3000,
      endYMm: 1000,
      heightMm: 3000,
      thicknessMm: 100
    });
    project.floor = floorPlanFromLegacyRooms(rooms);

    const scene = buildPlanScene(project);

    expect(scene.partitions).toHaveLength(1);
    const { partition, rect } = scene.partitions[0]!;
    expect(partition.wallId).toBe("fw-1");
    expect(rect).toEqual({
      centerXMm: 2500,
      centerYMm: 1000,
      widthMm: 2000,
      depthMm: 100,
      angleDeg: 0
    });
  });
});

describe("getRenderedWallObjectPlanRect", () => {
  const restRect = {
    centerXMm: 2000,
    centerYMm: 0,
    widthMm: 1000,
    depthMm: WALL_OBJECT_PLAN_DEPTH_MM,
    angleDeg: 0
  };

  it("widens an artwork to its mat+frame outer width and shifts it to the viewer's side", () => {
    const rendered = getRenderedWallObjectPlanRect(
      restRect,
      "artwork",
      { matWidthMm: 50, frame: { widthMm: 25, finish: "black" } },
      0
    );

    // 50mm mat + 25mm frame per side → +150mm along the wall; the left
    // normal of an angle-0 wall is (0, 1), so the center shifts +depth/2 in y.
    expect(rendered.widthMm).toBe(1150);
    expect(rendered.centerXMm).toBe(2000);
    expect(rendered.centerYMm).toBeCloseTo(WALL_OBJECT_PLAN_DEPTH_MM / 2);
    expect(rendered.depthMm).toBe(WALL_OBJECT_PLAN_DEPTH_MM);
  });

  it("keeps doors centered on the wall line and applies the min-depth floor to every kind", () => {
    const renderedDoor = getRenderedWallObjectPlanRect(restRect, "door", undefined, 400);
    expect(renderedDoor.centerYMm).toBe(0);
    expect(renderedDoor.widthMm).toBe(1000);
    expect(renderedDoor.depthMm).toBe(400);

    // The viewer-side shift stays at the PRE-clamp half-depth: zoom (which is
    // what drives minDepthMm) must never move an artwork's center.
    const renderedArtwork = getRenderedWallObjectPlanRect(restRect, "artwork", undefined, 400);
    expect(renderedArtwork.centerYMm).toBeCloseTo(WALL_OBJECT_PLAN_DEPTH_MM / 2);
    expect(renderedArtwork.depthMm).toBe(400);
  });

  // The rect's provenance is a fact independent of whether the artwork is
  // framed: an already-outer rect (what resolvePlanPlacement hands a single-drag
  // preview) must not be widened a second time, but it still needs the
  // viewer-side offset and the min-depth clamp — so it cannot simply skip this
  // transform.
  it("widens an image-sized rect but not an already-outer one, offsetting and clamping both", () => {
    const artwork = { matWidthMm: 50, frame: { widthMm: 25, finish: "black" as const } };

    const fromImage = getRenderedWallObjectPlanRect(restRect, "artwork", artwork, 400, "image");
    const fromOuter = getRenderedWallObjectPlanRect(restRect, "artwork", artwork, 400, "outer");

    // Same framed artwork, same rect: only the provenance differs.
    expect(fromImage.widthMm).toBe(restRect.widthMm + 2 * (50 + 25));
    expect(fromOuter.widthMm).toBe(restRect.widthMm);

    // Both still get the viewer-side shift (pre-clamp half-depth) and the floor.
    expect(fromImage.centerYMm).toBeCloseTo(WALL_OBJECT_PLAN_DEPTH_MM / 2);
    expect(fromOuter.centerYMm).toBeCloseTo(WALL_OBJECT_PLAN_DEPTH_MM / 2);
    expect(fromImage.depthMm).toBe(400);
    expect(fromOuter.depthMm).toBe(400);
  });
});

describe("buildPlanScene wall objects", () => {
  it("joins the artwork record and precomputes rest + rendered rects", () => {
    const project = createSampleProject();
    project.wallObjects.push(placedArtwork(), door());
    const artwork = artworkRecord({ matWidthMm: 50, frame: { widthMm: 25, finish: "black" } });

    const scene = buildPlanScene(project, {
      artworksById: new Map([[artwork.id, artwork]]),
      minWallObjectDepthMm: 300
    });

    expect(scene.wallObjects).toHaveLength(2);
    const [artEntry, doorEntry] = scene.wallObjects;
    expect(artEntry!.object.id).toBe("wo-artwork");
    expect(artEntry!.artwork).toBe(artwork);
    expect(artEntry!.restRect).toEqual({
      centerXMm: 2000,
      centerYMm: 0,
      widthMm: 1000,
      depthMm: WALL_OBJECT_PLAN_DEPTH_MM,
      angleDeg: 0
    });
    expect(artEntry!.renderedRect.widthMm).toBe(1150);
    expect(artEntry!.renderedRect.centerYMm).toBeCloseTo(WALL_OBJECT_PLAN_DEPTH_MM / 2);
    expect(artEntry!.renderedRect.depthMm).toBe(300);

    expect(doorEntry!.artwork).toBeUndefined();
    expect(doorEntry!.renderedRect.centerYMm).toBe(0);
    expect(doorEntry!.renderedRect.depthMm).toBe(300);
  });

  it("defaults to true model depth (no clamp) and leaves objects on dangling walls out of the scene", () => {
    const project = createSampleProject();
    project.wallObjects.push(door(), door({ id: "wo-dangling", wallId: "wall-gone" }));

    const scene = buildPlanScene(project);

    expect(scene.wallObjects.map((entry) => entry.object.id)).toEqual(["wo-door"]);
    expect(scene.wallObjects[0]!.renderedRect.depthMm).toBe(WALL_OBJECT_PLAN_DEPTH_MM);
  });

  it("emits a wall case with its real protrusion depth rather than the nominal plan depth", () => {
    const project = createSampleProject();
    const wallCase: CaseWallObject = {
      id: "wo-case",
      kind: "case",
      wallId: "wall-north",
      xMm: 2000,
      yMm: 950,
      widthMm: 1500,
      heightMm: 180,
      depthMm: 450
    };
    project.wallObjects.push(wallCase);

    const scene = buildPlanScene(project);

    const caseEntry = scene.wallObjects.find((entry) => entry.object.id === "wo-case");
    expect(caseEntry).toBeDefined();
    expect(caseEntry!.restRect.widthMm).toBe(1500);
    // The case's depthMm (protrusion), not WALL_OBJECT_PLAN_DEPTH_MM.
    expect(caseEntry!.restRect.depthMm).toBe(450);
  });

  it("emits a deep wall artwork with its real protrusion depth, offset flush to the viewer side", () => {
    const project = createSampleProject();
    project.wallObjects.push(placedArtwork());
    const artwork = artworkRecord({
      dimensions: { widthMm: 1000, heightMm: 800, depthMm: 220, status: "known" },
      placementForm: "wall"
    });

    const scene = buildPlanScene(project, { artworksById: new Map([[artwork.id, artwork]]) });
    const entry = scene.wallObjects.find((candidate) => candidate.object.id === "wo-artwork")!;

    // The work's own depth, not the nominal band — same treatment as a case.
    expect(entry.restRect.depthMm).toBe(220);
    expect(entry.renderedRect.depthMm).toBe(220);
    // Rendered center shifts off the wall line by exactly HALF the real depth,
    // so the body sits flush on the wall and protrudes into the room.
    const shiftMm = Math.hypot(
      entry.renderedRect.centerXMm - entry.restRect.centerXMm,
      entry.renderedRect.centerYMm - entry.restRect.centerYMm
    );
    expect(shiftMm).toBeCloseTo(110, 6);
  });

  it("lets a placement's displayDimensionsOverride depth drive the plan protrusion", () => {
    const project = createSampleProject();
    project.wallObjects.push(
      placedArtwork({
        displayDimensionsOverride: { widthMm: 1000, heightMm: 800, depthMm: 500, status: "known" }
      })
    );
    const artwork = artworkRecord({
      dimensions: { widthMm: 1000, heightMm: 800, depthMm: 220, status: "known" }
    });

    const scene = buildPlanScene(project, { artworksById: new Map([[artwork.id, artwork]]) });
    const entry = scene.wallObjects.find((candidate) => candidate.object.id === "wo-artwork")!;

    expect(entry.restRect.depthMm).toBe(500);
  });

  it("keeps a flat artwork on the nominal plan depth (no depth, zero depth, or no record)", () => {
    const project = createSampleProject();
    project.wallObjects.push(placedArtwork());

    for (const dimensions of [
      { widthMm: 1000, heightMm: 800, status: "known" as const },
      { widthMm: 1000, heightMm: 800, depthMm: 0, status: "known" as const }
    ]) {
      const artwork = artworkRecord({ dimensions });
      const scene = buildPlanScene(project, { artworksById: new Map([[artwork.id, artwork]]) });
      const entry = scene.wallObjects.find((candidate) => candidate.object.id === "wo-artwork")!;
      expect(entry.restRect.depthMm).toBe(WALL_OBJECT_PLAN_DEPTH_MM);
      expect(entry.renderedRect.centerYMm).toBeCloseTo(WALL_OBJECT_PLAN_DEPTH_MM / 2);
    }

    // No artwork records supplied at all — the pre-deep-artwork default path.
    const bare = buildPlanScene(project);
    expect(bare.wallObjects[0]!.restRect.depthMm).toBe(WALL_OBJECT_PLAN_DEPTH_MM);
  });

  it("offsets a wall case's rendered rect to the viewer side (flush against the wall), keeping the anchor centered", () => {
    const project = createSampleProject();
    const wallCase: CaseWallObject = {
      id: "wo-case",
      kind: "case",
      wallId: "wall-north",
      xMm: 2000,
      yMm: 950,
      widthMm: 1500,
      heightMm: 180,
      depthMm: 450
    };
    project.wallObjects.push(wallCase);

    const scene = buildPlanScene(project);
    const caseEntry = scene.wallObjects.find((entry) => entry.object.id === "wo-case")!;

    // Width/depth are unchanged (no mat/frame widening for a case)...
    expect(caseEntry.renderedRect.widthMm).toBe(1500);
    expect(caseEntry.renderedRect.depthMm).toBe(450);
    // ...but the rendered center is shifted off the wall-centered anchor by
    // exactly half the protrusion depth (the box now sits flush ON the wall
    // line, protruding into the room), unlike a door which stays centered.
    const shiftMm = Math.hypot(
      caseEntry.renderedRect.centerXMm - caseEntry.restRect.centerXMm,
      caseEntry.renderedRect.centerYMm - caseEntry.restRect.centerYMm
    );
    expect(shiftMm).toBeCloseTo(225, 6);
  });

  it("emits a shelf with its real protrusion depth, offset flush to the viewer side", () => {
    const project = createSampleProject();
    const shelf: ShelfWallObject = {
      id: "wo-shelf",
      kind: "shelf",
      wallId: "wall-north",
      xMm: 2000,
      yMm: 1180,
      widthMm: 1200,
      heightMm: 40,
      depthMm: 300
    };
    project.wallObjects.push(shelf);

    const scene = buildPlanScene(project);
    const entry = scene.wallObjects.find((candidate) => candidate.object.id === "wo-shelf")!;

    // The shelf's own protrusion, not WALL_OBJECT_PLAN_DEPTH_MM.
    expect(entry.restRect.widthMm).toBe(1200);
    expect(entry.restRect.depthMm).toBe(300);
    // And shifted off the wall-centered anchor by half the protrusion, exactly
    // like a wall case: the slab is cantilevered INTO the room, not through
    // the wall.
    expect(entry.renderedRect.widthMm).toBe(1200);
    const shiftMm = Math.hypot(
      entry.renderedRect.centerXMm - entry.restRect.centerXMm,
      entry.renderedRect.centerYMm - entry.restRect.centerYMm
    );
    expect(shiftMm).toBeCloseTo(150, 6);
  });
});

describe("buildPlanScene door swing", () => {
  it("computes doorSwing only for a hinged door — a plain doorway, a window and a blocked zone get none", () => {
    const project = createSampleProject();
    const windowObj: WindowWallObject = {
      id: "wo-window",
      kind: "window",
      blocksPlacement: true,
      wallId: "wall-north",
      xMm: 6000,
      yMm: 1200,
      widthMm: 900,
      heightMm: 1200
    };
    const blockedZone: BlockedZoneWallObject = {
      id: "wo-blocked",
      kind: "blocked-zone",
      blocksPlacement: true,
      wallId: "wall-north",
      xMm: 7000,
      yMm: 1000,
      widthMm: 900,
      heightMm: 2100
    };
    project.wallObjects.push(
      door({ id: "wo-plain" }),
      door({ id: "wo-hinged", leaf: { hingeAtStart: true, swingsToLeft: true } }),
      windowObj,
      blockedZone
    );

    const scene = buildPlanScene(project);
    const byId = new Map(scene.wallObjects.map((entry) => [entry.object.id, entry]));

    expect(byId.get("wo-plain")!.doorSwing).toBeUndefined();
    expect(byId.get("wo-window")!.doorSwing).toBeUndefined();
    expect(byId.get("wo-blocked")!.doorSwing).toBeUndefined();

    const hingedEntry = byId.get("wo-hinged")!;
    expect(hingedEntry.doorSwing).toBeDefined();
    // doorSwing must match doorSwingPlanGlyphFor called with restRect's TRUE
    // width/depth (planScene.ts's field comment: never renderedRect's, which
    // this call leaves unclamped anyway since minWallObjectDepthMm is 0 here).
    // arcPolyline is a fresh closure on each call, so it is compared by type,
    // not by reference — everything else is compared exactly.
    const expectedSwing = doorSwingPlanGlyphFor(
      { hingeAtStart: true, swingsToLeft: true },
      { widthMm: hingedEntry.restRect.widthMm, depthMm: hingedEntry.restRect.depthMm }
    );
    const { arcPolyline: actualArcPolyline, ...actualRest } = hingedEntry.doorSwing!;
    const { arcPolyline: _expectedArcPolyline, ...expectedRest } = expectedSwing;
    expect(actualRest).toEqual(expectedRest);
    expect(typeof actualArcPolyline).toBe("function");
  });

  it("leaves restRect and renderedRect byte-identical whether or not the door is hinged", () => {
    const project = createSampleProject();
    project.wallObjects.push(
      door({ id: "wo-plain" }),
      door({ id: "wo-hinged", leaf: { hingeAtStart: false, swingsToLeft: false } })
    );

    const scene = buildPlanScene(project, { minWallObjectDepthMm: 300 });
    const [plainEntry, hingedEntry] = scene.wallObjects;

    // Hinging is drawn-only (plan §4): it must never perturb the thin
    // interaction rect that plan-object-hit, the marquee's
    // planRectIntersectsRect, and the wall's own drag geometry all key off.
    expect(hingedEntry!.restRect).toEqual(plainEntry!.restRect);
    expect(hingedEntry!.renderedRect).toEqual(plainEntry!.renderedRect);
  });
});

describe("getPlanSceneObjectIdsIntersectingRect", () => {
  it("selects a wall artwork when the marquee grazes only its frame band", () => {
    const project = createSampleProject();
    project.wallObjects.push(placedArtwork());
    const artwork = artworkRecord({
      matWidthMm: 50,
      frame: { widthMm: 25, finish: "black" }
    });
    const scene = buildPlanScene(project, {
      artworksById: new Map([[artwork.id, artwork]])
    });

    // Stored image width spans x [1500, 2500], while the rendered framed
    // width spans [1425, 2575]. This marquee touches only the right frame band.
    expect(
      getPlanSceneObjectIdsIntersectingRect(scene, {
        minXMm: 2520,
        maxXMm: 2560,
        minYMm: 1,
        maxYMm: 100
      })
    ).toEqual(["wo-artwork"]);

    // A marquee just beyond the rendered outer edge must not select it.
    expect(
      getPlanSceneObjectIdsIntersectingRect(scene, {
        minXMm: 2576,
        maxXMm: 2600,
        minYMm: 1,
        maxYMm: 100
      })
    ).toEqual([]);
  });
});

describe("buildPlanScene floor objects", () => {
  it("carries the floor object's own center/footprint/rotation and joins the artwork record", () => {
    const project = createSampleProject();
    const floorArtwork: ArtworkFloorObject = {
      id: "fo-1",
      kind: "artwork",
      artworkId: "art-1",
      xMm: 1234,
      yMm: 2345,
      widthMm: 600,
      depthMm: 400,
      heightMm: 800,
      rotationDeg: 30,
      wallYMm: 1450
    };
    project.floorObjects.push(floorArtwork);
    const artwork = artworkRecord();

    const scene = buildPlanScene(project, { artworksById: new Map([[artwork.id, artwork]]) });

    expect(scene.floorObjects).toHaveLength(1);
    expect(scene.floorObjects[0]!.artwork).toBe(artwork);
    expect(scene.floorObjects[0]!.rect).toEqual({
      centerXMm: 1234,
      centerYMm: 2345,
      widthMm: 600,
      depthMm: 400,
      angleDeg: 30
    });
  });

  it("emits a support as its own entry, before the works standing on it", () => {
    const project = createSampleProject();
    const support: SupportFloorObject = {
      id: "fo-pedestal",
      kind: "support",
      supportKind: "pedestal",
      xMm: 1000,
      yMm: 2000,
      widthMm: 600,
      depthMm: 500,
      rotationDeg: 90,
      heightMm: 1100,
      wallYMm: 0,
      bonnetHeightMm: 975
    };
    const rider: ArtworkFloorObject = {
      id: "fo-rider",
      kind: "artwork",
      artworkId: "art-1",
      xMm: 1000,
      yMm: 2000,
      widthMm: 400,
      depthMm: 300,
      heightMm: 900,
      rotationDeg: 90,
      wallYMm: 1450,
      baseHeightMm: 1100
    };
    // Stored the WRONG way round on purpose: draw order is the scene's job.
    project.floorObjects.push(rider, support);

    const scene = buildPlanScene(project);
    const ids = scene.floorObjects.map((entry) => entry.object.id);
    expect(ids.indexOf("fo-pedestal")).toBeLessThan(ids.indexOf("fo-rider"));

    const entry = scene.floorObjects.find((candidate) => candidate.object.id === "fo-pedestal");
    expect(entry!.rect).toEqual({
      centerXMm: 1000,
      centerYMm: 2000,
      widthMm: 600,
      depthMm: 500,
      angleDeg: 90
    });
    expect(entry!.supportKind).toBe("pedestal");
    expect(entry!.hasBonnet).toBe(true);

    // The WORK's entry keeps exactly the key set every other placement has.
    const riderEntry = scene.floorObjects.find((candidate) => candidate.object.id === "fo-rider");
    expect(riderEntry).not.toHaveProperty("supportKind");
    expect(riderEntry).not.toHaveProperty("hasBonnet");
    expect(riderEntry!.rect.widthMm).toBe(400);
  });

  it("marks a bonnet-less support and never synthesises one for a monitor", () => {
    const project = createSampleProject();
    project.floorObjects.push({
      id: "fo-plinth",
      kind: "support",
      supportKind: "plinth",
      xMm: 0,
      yMm: 0,
      widthMm: 900,
      depthMm: 900,
      rotationDeg: 0,
      heightMm: 150,
      wallYMm: 0
    } satisfies SupportFloorObject);
    // A box monitor is now an ordinary floor artwork: nothing is resolved under
    // it, because whatever it stands on is its own object.
    project.floorObjects.push({
      id: "fo-monitor",
      kind: "artwork",
      artworkId: "art-monitor",
      xMm: 1000,
      yMm: 2000,
      widthMm: 500,
      depthMm: 450,
      heightMm: 375,
      rotationDeg: 0,
      wallYMm: 1450
    } satisfies ArtworkFloorObject);
    const monitor = artworkRecord({ id: "art-monitor", displayAs: "monitor" });

    const scene = buildPlanScene(project, {
      artworksById: new Map([[monitor.id, monitor]])
    });
    expect(
      scene.floorObjects.find((entry) => entry.object.id === "fo-plinth")!.hasBonnet
    ).toBe(false);
    expect(
      scene.floorObjects.find((entry) => entry.object.id === "fo-monitor")
    ).not.toHaveProperty("supportKind");
  });

  it("emits a freestanding floor case with its own center/footprint/rotation", () => {
    const project = createSampleProject();
    const floorCase: CaseFloorObject = {
      id: "fo-case",
      kind: "case",
      xMm: 3000,
      yMm: 2000,
      widthMm: 1800,
      depthMm: 600,
      heightMm: 950,
      rotationDeg: 0,
      wallYMm: 950
    };
    project.floorObjects.push(floorCase);

    const scene = buildPlanScene(project);

    const caseEntry = scene.floorObjects.find((entry) => entry.object.id === "fo-case");
    expect(caseEntry).toBeDefined();
    expect(caseEntry!.artwork).toBeUndefined();
    expect(caseEntry!.rect).toEqual({
      centerXMm: 3000,
      centerYMm: 2000,
      widthMm: 1800,
      depthMm: 600,
      angleDeg: 0
    });
  });
});

describe("buildPlanScene opening connections", () => {
  function projectWithConnectedPair(): Project {
    const project = createSampleProject();
    project.wallObjects.push(
      door({ id: "wo-a", wallId: "wall-north", connectsToObjectId: "wo-b" }),
      door({ id: "wo-b", wallId: "wall-south", connectsToObjectId: "wo-a" })
    );
    return project;
  }

  it("emits exactly one glyph per pair, owned by the lexically smaller id", () => {
    const scene = buildPlanScene(projectWithConnectedPair());

    expect(scene.openingConnections).toHaveLength(1);
    const connection = scene.openingConnections[0]!;
    expect(connection.id).toBe("wo-a:wo-b");
    // North wall runs +x from (0,0); south wall runs -x from (28ft,18ft) —
    // both doors sit at xMm=5000 along their own wall, so the midpoint's y is
    // the room's half-depth and its x averages the two centers.
    expect(connection.aCenterMm).toEqual({ xMm: 5000, yMm: 0 });
    expect(connection.bCenterMm).toEqual({ xMm: feetToMm(28) - 5000, yMm: feetToMm(18) });
    expect(connection.midMm.yMm).toBeCloseTo(feetToMm(18) / 2);
    expect(connection.status).toBe("misaligned");
  });

  it("drops a pair whose partner or wall no longer resolves", () => {
    const project = projectWithConnectedPair();
    project.wallObjects = project.wallObjects.filter((object) => object.id !== "wo-b");

    expect(buildPlanScene(project).openingConnections).toHaveLength(0);
  });
});

describe("planScenePaintOrder", () => {
  const wall = (id: string, kind: string) => ({ object: { id, kind } });
  const floor = (id: string, kind: string) => ({ object: { id, kind } });

  it("paints cases and shelves first across both groups, then everything else", () => {
    // Stored order deliberately interleaves: an artwork stored BEFORE the
    // case it overlaps must still paint after it (the artwork hangs above
    // the case's glass top, so its rect covers the case seen from above) —
    // and a work STANDING ON a shelf covers the slab the same way.
    const wallObjects = [
      wall("art-1", "artwork"),
      wall("case-w", "case"),
      wall("shelf-w", "shelf"),
      wall("door-1", "door")
    ];
    const floorObjects = [floor("ped-1", "pedestal"), floor("case-f", "case")];

    const order = planScenePaintOrder(wallObjects, floorObjects).map(
      (painted) => `${painted.group}:${painted.entry.object.id}`
    );

    expect(order).toEqual([
      "wall:case-w",
      "wall:shelf-w",
      "floor:case-f",
      "wall:art-1",
      "wall:door-1",
      "floor:ped-1"
    ]);
  });

  it("is stable within each phase and handles empty groups", () => {
    const wallObjects = [wall("a", "artwork"), wall("b", "artwork")];
    expect(
      planScenePaintOrder(wallObjects, []).map((painted) => painted.entry.object.id)
    ).toEqual(["a", "b"]);
    expect(planScenePaintOrder([], [])).toEqual([]);
  });
});
