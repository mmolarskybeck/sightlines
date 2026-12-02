import { PDFDocument } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";
import type {
  Artwork,
  ArtworkFloorObject,
  Asset,
  SavedView
} from "../../domain/project";
import { createSampleProject } from "../../domain/sample/sampleProject";
import { createFloorCase, createWallCase } from "../../domain/placement/createCase";
import { createWallTextPlacement } from "../../domain/placement/createWallText";
import { DEFAULT_WALL_CASE_CENTER_Y_MM } from "../../domain/geometry/caseGlyphs";
import {
  caseElevationGlyph,
  casePlanGlyph
} from "../../domain/geometry/caseGlyphs";
import {
  doorElevationGlyph,
  doorSwingPlanGlyph
} from "../../domain/geometry/doorGlyphs";
import {
  reconcileDocumentExportPreferences,
  type EffectiveDocumentSettings
} from "../../domain/export/documentSettings";
import { deriveDocumentPageManifest } from "../../domain/export/pageComposition";
import { loadPdfFonts } from "./pdf/embedFonts";
import { textWidth } from "./pdf/primitives";
import { createPolygonRoomPlacement } from "../../domain/geometry/createRoom";
import { buildPlanScene } from "../../domain/scene2d/planScene";
import {
  artworkPlaceholderLabel,
  createDocumentPdf,
  fitHeaderTitles,
  formatDocumentDimension,
  resolveWallDimensionOutwardMm,
  type RenderSavedView
} from "./createDocumentPdf";
import { floorPlanFromLegacyRooms, selectLegacyFloor } from "../../domain/floorplan/legacyFloor";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function pngBlob(): Blob {
  const binary = atob(ONE_PIXEL_PNG_BASE64);
  return new Blob(
    [Uint8Array.from(binary, (character) => character.charCodeAt(0))],
    { type: "image/png" }
  );
}

function settingsFor(project = createSampleProject()): EffectiveDocumentSettings {
  return reconcileDocumentExportPreferences(project, undefined, "en-US")
    .settings;
}

describe("createDocumentPdf", () => {
  it("uses document-friendly eighth-inch precision for imperial dimensions", () => {
    expect(formatDocumentDimension(41.0625 * 25.4, "ft")).toBe(
      "3' 5 1/8\""
    );
    expect(formatDocumentDimension(3.0625 * 25.4, "in")).toBe("3 1/8\"");
    expect(formatDocumentDimension(1_234, "cm")).toBe("123.4 cm");
  });

  it("uses deterministic page-local labels for metadata-free placeholders", () => {
    expect(artworkPlaceholderLabel(undefined, 1)).toBe("Untitled work 1");
    expect(
      artworkPlaceholderLabel(
        {
          id: "art-1",
          schemaVersion: 1,
          accessionNumber: "2026.4",
          dimensions: { status: "unknown" },
          metadata: {}
        },
        3
      )
    ).toBe("2026.4");
  });

  it("assembles ordered vector drawing pages with metadata and auto-oriented sizes", async () => {
    const project = createSampleProject();
    project.title = "Summer Rotation";
    const settings = settingsFor(project);
    settings.sections = {
      overview: true,
      roomPlans: false,
      elevations: true,
      threeDViews: false
    };
    settings.rooms[0]!.walls = settings.rooms[0]!.walls.map((wall, index) => ({
      ...wall,
      included: index === 0
    }));

    const result = await createDocumentPdf({
      project,
      settings,
      artworks: [],
      exportedAt: new Date("2026-07-16T12:00:00.000Z"),
      locale: "en-US"
    });
    const loaded = await PDFDocument.load(result.bytes);

    expect(result.pageCount).toBe(2);
    expect(result.manifest.map((page) => page.kind)).toEqual([
      "overview",
      "elevation"
    ]);
    expect(loaded.getPageCount()).toBe(2);
    expect(loaded.getTitle()).toBe("Summer Rotation");
    expect(loaded.getCreator()).toBe("Sightlines");
    for (const page of loaded.getPages()) {
      expect(page.getWidth()).toBeGreaterThan(page.getHeight());
    }
    expect(result.warnings).toEqual([]);
  });

  it("uses a vector placeholder and warning when a display image is missing", async () => {
    const project = createSampleProject();
    const artwork: Artwork = {
      id: "art-1",
      schemaVersion: 1,
      title: "Blue Field",
      dimensions: { widthMm: 1_000, heightMm: 800, status: "known" },
      assetId: "asset-missing",
      metadata: {}
    };
    project.wallObjects.push({
      id: "placed-1",
      kind: "artwork",
      artworkId: artwork.id,
      wallId: "wall-north",
      xMm: 2_000,
      yMm: 1_450,
      widthMm: 1_000,
      heightMm: 800
    });
    const settings = settingsFor(project);
    settings.sections = {
      overview: false,
      roomPlans: false,
      elevations: true,
      threeDViews: false
    };
    settings.rooms[0]!.walls = settings.rooms[0]!.walls.map((wall) => ({
      ...wall,
      included: wall.wallId === "wall-north"
    }));

    const result = await createDocumentPdf({
      project,
      settings,
      artworks: [artwork],
      getAsset: vi.fn(async () => {
        throw new Error("missing");
      }),
      getBlob: vi.fn(async () => pngBlob())
    });

    expect(result.pageCount).toBe(1);
    expect(result.warnings).toEqual(["Image unavailable for Blue Field."]);
    await expect(PDFDocument.load(result.bytes)).resolves.toBeDefined();
  });

  it("does not warn for deliberately image-less artwork", async () => {
    const project = createSampleProject();
    const artwork: Artwork = {
      id: "art-1",
      schemaVersion: 1,
      artist: "Unknown maker",
      dimensions: { widthMm: 1_000, heightMm: 800, status: "known" },
      metadata: {}
    };
    project.wallObjects.push({
      id: "placed-1",
      kind: "artwork",
      artworkId: artwork.id,
      wallId: "wall-north",
      xMm: 2_000,
      yMm: 1_450,
      widthMm: 1_000,
      heightMm: 800
    });
    const settings = settingsFor(project);
    settings.sections = {
      overview: false,
      roomPlans: false,
      elevations: true,
      threeDViews: false
    };
    settings.rooms[0]!.walls = settings.rooms[0]!.walls.map((wall) => ({
      ...wall,
      included: wall.wallId === "wall-north"
    }));

    const result = await createDocumentPdf({
      project,
      settings,
      artworks: [artwork]
    });

    expect(result.warnings).toEqual([]);
  });

  it("renders selected Saved views at document resolution through the injected renderer", async () => {
    const project = createSampleProject();
    const view: SavedView = {
      id: "view-1",
      ordinal: 1,
      title: "Entrance",
      roomId: "room-main",
      pose: {
        position: { x: 4, y: 3, z: 4 },
        target: { x: 0, y: 1, z: 0 }
      },
      createdAt: "2026-07-16T00:00:00.000Z"
    };
    project.savedViews = [view];
    const settings = settingsFor(project);
    settings.sections = {
      overview: false,
      roomPlans: false,
      elevations: false,
      threeDViews: true
    };
    const renderSavedView = vi.fn<RenderSavedView>(async () => pngBlob());

    const result = await createDocumentPdf({
      project,
      settings,
      artworks: [],
      renderSavedView
    });

    expect(result.pageCount).toBe(1);
    expect(renderSavedView).toHaveBeenCalledWith(
      view,
      expect.objectContaining({
        widthPx: expect.any(Number),
        heightPx: expect.any(Number)
      })
    );
    const size = renderSavedView.mock.calls[0]![1];
    expect(size.widthPx).toBeGreaterThan(1_000);
    expect(size.heightPx).toBeGreaterThan(700);
  });

  it("keeps the document and warns when a Saved view fails to render", async () => {
    const project = createSampleProject();
    const view: SavedView = {
      id: "view-1",
      ordinal: 1,
      title: "Entrance",
      roomId: "room-main",
      pose: {
        position: { x: 4, y: 3, z: 4 },
        target: { x: 0, y: 1, z: 0 }
      },
      createdAt: "2026-07-16T00:00:00.000Z"
    };
    project.savedViews = [view];
    const settings = settingsFor(project);
    settings.sections = {
      overview: true,
      roomPlans: false,
      elevations: false,
      threeDViews: true
    };
    const renderSavedView = vi.fn<RenderSavedView>(async () => {
      throw new Error("The 3D renderer is not ready to render Saved views.");
    });

    const result = await createDocumentPdf({
      project,
      settings,
      artworks: [],
      renderSavedView
    });

    expect(result.pageCount).toBe(2);
    expect(result.warnings).toContain(
      'Saved view "Entrance" could not be rendered.'
    );
  });

  it("embeds a valid display PNG when repositories resolve it", async () => {
    const project = createSampleProject();
    const artwork: Artwork = {
      id: "art-1",
      schemaVersion: 1,
      title: "Red Square",
      dimensions: { widthMm: 1_000, heightMm: 1_000, status: "known" },
      assetId: "asset-1",
      metadata: {}
    };
    const asset: Asset = {
      id: "asset-1",
      schemaVersion: 1,
      mimeType: "image/png",
      originalKey: "asset-1:original",
      displayKey: "asset-1:display",
      thumbnailKey: "asset-1:thumbnail"
    };
    project.wallObjects.push({
      id: "placed-1",
      kind: "artwork",
      artworkId: artwork.id,
      wallId: "wall-north",
      xMm: 2_000,
      yMm: 1_450,
      widthMm: 1_000,
      heightMm: 1_000
    });
    const settings = settingsFor(project);
    settings.sections = {
      overview: false,
      roomPlans: false,
      elevations: true,
      threeDViews: false
    };
    settings.rooms[0]!.walls = settings.rooms[0]!.walls.map((wall) => ({
      ...wall,
      included: wall.wallId === "wall-north"
    }));

    const result = await createDocumentPdf({
      project,
      settings,
      artworks: [artwork],
      getAsset: async () => asset,
      getBlob: async () => pngBlob()
    });

    expect(result.warnings).toEqual([]);
    await expect(PDFDocument.load(result.bytes)).resolves.toBeDefined();
  });

  it("substitutes unsupported standard-font glyphs without failing silently", async () => {
    const project = createSampleProject();
    project.title = "夏の展示";
    const settings = settingsFor(project);
    settings.sections = {
      overview: true,
      roomPlans: false,
      elevations: false,
      threeDViews: false
    };

    const result = await createDocumentPdf({
      project,
      settings,
      artworks: []
    });

    expect(result.warnings).toContain(
      "Some text used fallback characters because the PDF font did not include every glyph."
    );
    await expect(PDFDocument.load(result.bytes)).resolves.toBeDefined();
  });

  describe("resolveWallDimensionOutwardMm", () => {
    // A concave L: the six-vertex loop bites a rectangular notch out of the
    // bottom-right corner, so the notch's two inner walls meet at a reflex
    // angle. A bbox/vertex-average centroid sits inside the rectangle the
    // notch was cut from — on the wrong side of both inner walls — which is
    // exactly the bug class this room shape catches (mirrors the fixture in
    // domain/geometry/walls.test.ts's outwardWallNormal coverage).
    function lShapeProject() {
      const project = createSampleProject();
      const placement = createPolygonRoomPlacement({
        roomId: "room-l",
        name: "L Room",
        heightMm: 3000,
        pointsFloorMm: [
          { xMm: 0, yMm: 0 },
          { xMm: 6000, yMm: 0 },
          { xMm: 6000, yMm: 3000 },
          { xMm: 3000, yMm: 3000 },
          { xMm: 3000, yMm: 6000 },
          { xMm: 0, yMm: 6000 }
        ]
      });
      project.floor = floorPlanFromLegacyRooms([placement]);
      return project;
    }

    it("puts the notch's inner walls on the true outward side, not the centroid side", () => {
      const project = lShapeProject();
      const scene = buildPlanScene(project);
      const room = scene.rooms[0]!;

      // Vertex-average centroid of the L is (3000, 3000) — sitting exactly on
      // the notch's inner corner and inside the rectangle the notch was cut
      // from. The old heuristic compared each wall's midpoint to that
      // centroid, which mis-signs both inner walls (indices 2 and 3, matching
      // pointsFloorMm above: wall i runs vertex i -> vertex i+1).
      const innerHorizontal = room.walls[2]!; // (6000,3000) -> (3000,3000)
      const innerVertical = room.walls[3]!; // (3000,3000) -> (3000,6000)

      const outwardHorizontal = resolveWallDimensionOutwardMm(room, innerHorizontal);
      const outwardVertical = resolveWallDimensionOutwardMm(room, innerVertical);

      expect(outwardHorizontal).not.toBeNull();
      expect(outwardVertical).not.toBeNull();
      // Outward from the inner horizontal wall is +y (away from the room,
      // toward the notch) — the centroid heuristic would instead pick -y,
      // pointing back into the room's interior.
      expect(outwardHorizontal!.xMm).toBeCloseTo(0);
      expect(outwardHorizontal!.yMm).toBeCloseTo(1);
      // Outward from the inner vertical wall is +x, for the same reason.
      expect(outwardVertical!.xMm).toBeCloseTo(1);
      expect(outwardVertical!.yMm).toBeCloseTo(0);
    });

    it("still renders an L-shaped room plan page without warnings", async () => {
      const project = lShapeProject();
      const settings = settingsFor(project);
      settings.sections = {
        overview: false,
        roomPlans: true,
        elevations: false,
        threeDViews: false
      };

      const result = await createDocumentPdf({
        project,
        settings,
        artworks: []
      });

      expect(result.warnings).toEqual([]);
      await expect(PDFDocument.load(result.bytes)).resolves.toBeDefined();
    });
  });

  describe("display-case glyph parity", () => {
    it("exports a wall case, floor case, and wall text without warnings", async () => {
      const project = createSampleProject();
      project.wallObjects = [
        createWallCase("wall-north", 2000),
        createWallTextPlacement("wall-north", 5000, DEFAULT_WALL_CASE_CENTER_Y_MM)
      ];
      project.floorObjects = [createFloorCase(4000, 3000)];
      const settings = settingsFor(project);
      settings.sections = {
        overview: false,
        roomPlans: true,
        elevations: true,
        threeDViews: false
      };

      const result = await createDocumentPdf({
        project,
        settings,
        artworks: []
      });

      expect(result.warnings).toEqual([]);
      await expect(PDFDocument.load(result.bytes)).resolves.toBeDefined();
    });

    it("exports a suspended floor artwork's elevation ghost without warnings", async () => {
      // A projection board hung from ceiling wires (baseHeightMm > 0), placed
      // where createFloorCase(4000, 3000) sits above — known to project onto
      // wall-north's elevation in the test above. Exercises the full path
      // wired up for this feature: the room-filtered floorArtworks pass-
      // through in createDocumentPdf.ts, buildElevationScene's baseHeightMm
      // gate, and drawElevationSuspendedArtworkGhost — nothing here asserted
      // the ghost's own geometry, which elevationPage.test.ts covers
      // directly; this only pins that the wiring doesn't throw or warn.
      const project = createSampleProject();
      const suspendedBoard: ArtworkFloorObject = {
        id: "floor-board",
        kind: "artwork",
        artworkId: "board-art",
        xMm: 4000,
        yMm: 3000,
        widthMm: 2400,
        depthMm: 40,
        rotationDeg: 0,
        heightMm: 1800,
        wallYMm: 1450,
        baseHeightMm: 900
      };
      project.floorObjects = [suspendedBoard];
      const settings = settingsFor(project);
      settings.sections = {
        overview: false,
        roomPlans: false,
        elevations: true,
        threeDViews: false
      };

      const result = await createDocumentPdf({
        project,
        settings,
        artworks: []
      });

      expect(result.warnings).toEqual([]);
      await expect(PDFDocument.load(result.bytes)).resolves.toBeDefined();
    });

    it("renders room-plan object/floor spacing dimensions without warnings", async () => {
      const project = createSampleProject();
      // Two artworks along one wall (a spacing chain: two ends + one gap) plus
      // two floor cases (an object↔object gap and object↔wall strip gaps).
      project.wallObjects = [
        {
          id: "w1",
          kind: "artwork",
          artworkId: "art-a",
          wallId: "wall-north",
          xMm: 1_500,
          yMm: 1_450,
          widthMm: 600,
          heightMm: 500
        },
        {
          id: "w2",
          kind: "artwork",
          artworkId: "art-b",
          wallId: "wall-north",
          xMm: 3_500,
          yMm: 1_450,
          widthMm: 600,
          heightMm: 500
        }
      ];
      project.floorObjects = [createFloorCase(2_000, 2_000), createFloorCase(4_000, 2_000)];
      const settings = settingsFor(project);
      settings.sections = {
        overview: false,
        roomPlans: true,
        elevations: false,
        threeDViews: false
      };
      settings.dimensions = true;
      settings.rooms = settings.rooms.map((room) => ({
        ...room,
        planIncluded: true
      }));

      const result = await createDocumentPdf({
        project,
        settings,
        artworks: [
          {
            id: "art-a",
            schemaVersion: 1,
            title: "A",
            dimensions: { widthMm: 600, heightMm: 500, status: "known" },
            metadata: {}
          },
          {
            id: "art-b",
            schemaVersion: 1,
            title: "B",
            dimensions: { widthMm: 600, heightMm: 500, status: "known" },
            metadata: {}
          }
        ]
      });

      expect(result.manifest.some((page) => page.kind === "room-plan")).toBe(true);
      expect(result.warnings).toEqual([]);
      await expect(PDFDocument.load(result.bytes)).resolves.toBeDefined();
    });

    it("derives its plan/elevation case marks from the shared glyph module", () => {
      // The export imports the exact glyph functions the screen uses, so parity
      // is by construction — pin the structure the PDF consumes so a drift back
      // to a generic inset (the old bug) would fail here.
      const plan = casePlanGlyph({ widthMm: 1800, depthMm: 600, includeLegs: true });
      expect(plan.glass).not.toBeNull();
      expect(plan.legs.length).toBe(4);
      const elevation = caseElevationGlyph({ widthMm: 1500, heightMm: 180 });
      expect(elevation.showMarks).toBe(true);
    });
  });

  describe("door glyph parity", () => {
    // Same pin as the case-mark test above, now for hinged doors: planPage.ts
    // (drawPlanObject), elevationPage.ts (drawElevationOpening) and
    // ExportPdfPreview.tsx all import these exact functions from
    // doorGlyphs.ts rather than hand-drawing their own door marks, so
    // screen/PDF/preview parity is by construction — this only needs to pin
    // the STRUCTURE every surface consumes, so a future drift back to a
    // bespoke per-surface swing/leaf (the old bug class the case-mark test
    // above already guards against) would fail here first.
    it("derives its plan swing and elevation leaf/knob from the shared glyph module", () => {
      const plan = doorSwingPlanGlyph({
        widthMm: 915,
        depthMm: 150,
        hingeAtStart: true,
        swingsToLeft: true
      });
      // The leaf line's open tip and the arc's start point are the SAME
      // coordinate by construction (doorGlyphs.ts) — every consumer draws
      // them as one continuous path on that assumption, with no seam.
      expect(plan.leaf.x2Mm).toBeCloseTo(plan.arc.startXMm);
      expect(plan.leaf.y2Mm).toBeCloseTo(plan.arc.startYMm);
      // pdf-lib has no arc primitive, so planPage.ts prints the flattened
      // polyline instead of the SVG `A` command the screen uses — pin that
      // the same module still produces one.
      expect(plan.arcPolyline().length).toBeGreaterThan(0);

      const elevation = doorElevationGlyph({
        widthMm: 915,
        heightMm: 2030,
        hingeAtStart: true
      });
      expect(elevation.showMarks).toBe(true);
      expect(elevation.knob).not.toBeNull();
    });
  });
});

// A wall name is free text and reaches the PDF as the tail of every elevation
// page title, so the running header has to survive a long one.
describe("running header with a long wall name", () => {
  // 57 characters — a realistic worst case for a wall someone describes rather
  // than numbers.
  const LONG_WALL_NAME = "Long wall beside the freight elevator and loading dock";
  // US Letter portrait less the header's 36pt margins: the narrowest page an
  // elevation can land on.
  const CONTENT_WIDTH_PT = 612 - 72;

  async function measureWith(): Promise<
    (text: string, sizePt: number) => number
  > {
    const pdf = await PDFDocument.create();
    const fonts = await loadPdfFonts(pdf);
    return (text, sizePt) => textWidth(fonts, text, sizePt, true);
  }

  function elevationPageTitle(wallName: string): string {
    const project = createSampleProject();
    const rooms = structuredClone(selectLegacyFloor(project).rooms);
    rooms[0]!.room.walls[0]!.name = wallName;
    project.floor = floorPlanFromLegacyRooms(rooms);
    const settings = settingsFor(project);
    settings.sections = {
      overview: false,
      roomPlans: false,
      elevations: true,
      threeDViews: false
    };
    settings.rooms[0]!.walls = settings.rooms[0]!.walls.map((wall, index) => ({
      ...wall,
      included: index === 0
    }));
    const manifest = deriveDocumentPageManifest(project, settings);
    return manifest[0]!.title;
  }

  it("composes the page title from the room and the wall's live name", () => {
    expect(elevationPageTitle(LONG_WALL_NAME)).toBe(`Main Gallery · ${LONG_WALL_NAME}`);
  });

  it("prints a long wall name in full — it still fits the narrowest page", async () => {
    const measure = await measureWith();
    const title = elevationPageTitle(LONG_WALL_NAME);

    const fitted = fitHeaderTitles(
      {
        projectTitle: "Summer Rotation",
        pageTitle: title,
        contentWidthPt: CONTENT_WIDTH_PT,
        dateWidthPt: 60
      },
      measure
    );

    expect(fitted.pageTitle).toBe(title);
    expect(fitted.projectTitle).toBe("Summer Rotation");
    expect(measure(fitted.pageTitle, 14)).toBeLessThanOrEqual(CONTENT_WIDTH_PT);
  });

  it("truncates a name past that rather than letting it run off the page", async () => {
    const measure = await measureWith();
    const title = elevationPageTitle(`${LONG_WALL_NAME} and the service corridor behind it`);
    // The premise: this title really would overflow if drawn as-is.
    expect(measure(title, 14)).toBeGreaterThan(CONTENT_WIDTH_PT);

    const fitted = fitHeaderTitles(
      {
        projectTitle: "Summer Rotation",
        pageTitle: title,
        contentWidthPt: CONTENT_WIDTH_PT,
        dateWidthPt: 60
      },
      measure
    );

    expect(fitted.pageTitle.endsWith("...")).toBe(true);
    expect(fitted.pageTitle).toContain("Main Gallery · Long wall");
    expect(measure(fitted.pageTitle, 14)).toBeLessThanOrEqual(CONTENT_WIDTH_PT);
  });

  // The project line yields width to the date beside it, so it fits sooner.
  it("keeps the project title clear of the date on its row", async () => {
    const measure = await measureWith();
    const projectTitle = "A rotation whose title nobody thought to keep short, at all, ever";

    const fitted = fitHeaderTitles(
      {
        projectTitle,
        pageTitle: "Main Gallery · North wall",
        contentWidthPt: CONTENT_WIDTH_PT,
        dateWidthPt: 400
      },
      measure
    );

    expect(fitted.projectTitle.endsWith("...")).toBe(true);
    expect(measure(fitted.projectTitle, 9)).toBeLessThanOrEqual(CONTENT_WIDTH_PT - 400);
  });
});
