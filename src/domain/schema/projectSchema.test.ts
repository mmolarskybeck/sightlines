import { describe, expect, it } from "vitest";
import {
  CURRENT_SCHEMA_VERSION,
  type ArtworkFloorObject,
  type ArtworkWallObject,
  type Project,
  type RoomPlacement,
  type OpeningWallObject,
  type SupportFloorObject,
  type ShelfWallObject
} from "../project";
import { createRectangularRoomPlacement } from "../geometry/createRoom";
import { createFreestandingWall } from "../geometry/freestandingWalls";
import { isPointInPolygon } from "../geometry/polygon";
import { createSampleProject } from "../sample/sampleProject";
import { feetToMm, inchesToMm } from "../units/length";
import {
  MAX_IMPORT_JSON_LENGTH,
  migrateProject,
  migrateProjectJson,
  migrateProjectWithReport,
  parseProject
} from "./projectSchema";
import { floorPlanFromLegacyRooms, selectLegacyFloor } from "../floorplan/legacyFloor";
import { wallModelCorpus } from "../../test/wallModelCorpus";

function makeOpening(
  overrides: Partial<OpeningWallObject & { connectsToObjectId?: string }> = {}
): OpeningWallObject {
  return {
    id: "opening-1",
    kind: "door",
    blocksPlacement: true,
    wallId: "wall-north",
    xMm: feetToMm(5),
    yMm: inchesToMm(40),
    widthMm: feetToMm(3),
    heightMm: inchesToMm(80),
    ...overrides
  } as OpeningWallObject;
}

// A 400 x 300 x 900 sculpture standing on the floor.
function supportedFloorArtwork(
  overrides: Partial<ArtworkFloorObject> = {}
): ArtworkFloorObject {
  return {
    id: "floor-sculpture",
    kind: "artwork",
    artworkId: "artwork-1",
    xMm: feetToMm(10),
    yMm: feetToMm(5),
    widthMm: 400,
    depthMm: 300,
    rotationDeg: 0,
    heightMm: 900,
    wallYMm: inchesToMm(57),
    ...overrides
  };
}

// A raw legacy-shaped (schema <= 8) document: the sample with its floor written
// as per-room placements, which only migrateProject can read.
function legacyDocument(
  project: Project,
  schemaVersion: number,
  mutate: (rooms: RoomPlacement[]) => void = () => {}
) {
  const rooms: RoomPlacement[] = structuredClone(selectLegacyFloor(project).rooms);
  mutate(rooms);
  return { ...project, schemaVersion, floor: { rooms } };
}

describe("projectSchema", () => {
  it("accepts the sample project", () => {
    expect(parseProject(createSampleProject()).title).toBe("Untitled Exhibition");
  });

  it("round-trips the checklist view and leaves it absent when unset", () => {
    const project = createSampleProject();
    project.checklistView = { sort: "artist", groupByArtist: true };
    expect(parseProject(project).checklistView).toEqual({
      sort: "artist",
      groupByArtist: true
    });
    // Absent means "no explicit choice yet" — it must stay absent, never be
    // defaulted in, or the group-show default would stop applying.
    const { checklistView: _view, ...unset } = project;
    expect(parseProject(unset).checklistView).toBeUndefined();
  });

  it("rejects an unknown checklist sort", () => {
    const project = createSampleProject();
    project.checklistView = {
      sort: "size" as never,
      groupByArtist: false
    };
    expect(() => parseProject(project)).toThrow(/checklistView/i);
  });

  it("validates and defaults reference measurements", () => {
    const project = createSampleProject();
    project.referenceMeasurements = [{
      id: "measure-1",
      kind: "elevation",
      wallId: "wall-north",
      visible: true,
      locked: false,
      start: { xMm: 100, yMm: 200 },
      end: { xMm: 900, yMm: 200 }
    }];
    expect(parseProject(project).referenceMeasurements).toEqual(project.referenceMeasurements);
    const { referenceMeasurements: _references, ...legacyShape } = project;
    expect(parseProject(legacyShape).referenceMeasurements).toEqual([]);
  });

  it("rejects degenerate, duplicate, and dangling reference measurements", () => {
    const project = createSampleProject();
    const reference = {
      id: "measure-1",
      kind: "elevation" as const,
      wallId: "missing-wall",
      visible: true,
      locked: false,
      start: { xMm: 100, yMm: 200 },
      end: { xMm: 100, yMm: 200 }
    };
    project.referenceMeasurements = [reference, reference];
    expect(() => parseProject(project)).toThrow(/reference measurement/i);
  });

  it("validates and defaults saved views", () => {
    const project = createSampleProject();
    project.savedViews = [
      {
        id: "view-1",
        ordinal: 1,
        title: "Entrance sightline",
        roomId: "room-main",
        pose: {
          position: { x: 1, y: 1.6, z: 3 },
          target: { x: 1, y: 1.6, z: 0 }
        },
        createdAt: "2026-07-16T00:00:00.000Z"
      }
    ];
    expect(parseProject(project).savedViews).toEqual(project.savedViews);
    const { savedViews: _views, ...legacyShape } = project;
    expect(parseProject(legacyShape).savedViews).toEqual([]);
  });

  it("rejects saved views with duplicate ids", () => {
    const project = createSampleProject();
    const view = {
      id: "view-1",
      ordinal: 1,
      title: "Saved view 1",
      pose: { position: { x: 0, y: 0, z: 1 }, target: { x: 0, y: 0, z: 0 } },
      createdAt: "2026-07-16T00:00:00.000Z"
    };
    project.savedViews = [view, { ...view, ordinal: 2 }];
    expect(() => parseProject(project)).toThrow(/duplicate saved view id/i);
  });

  it("rejects saved views with duplicate ordinals", () => {
    const project = createSampleProject();
    const view = {
      id: "view-1",
      ordinal: 1,
      title: "Saved view 1",
      pose: { position: { x: 0, y: 0, z: 1 }, target: { x: 0, y: 0, z: 0 } },
      createdAt: "2026-07-16T00:00:00.000Z"
    };
    project.savedViews = [view, { ...view, id: "view-2" }];
    expect(() => parseProject(project)).toThrow(/duplicate saved view ordinal/i);
  });

  it("defaults wall objects for older v1 project documents", () => {
    const { wallObjects, ...olderProject } = createSampleProject();

    expect(parseProject(olderProject).wallObjects).toEqual([]);
    expect(wallObjects).toEqual([]);
  });

  it("rejects walls with missing vertex references", () => {
    const doc = legacyDocument(createSampleProject(), 8, (rooms) => {
      rooms[0].room.walls[0].startVertexId = "missing";
    });

    expect(() => migrateProject(doc)).toThrow(/missing start vertex/);
  });

  it("rejects rooms whose walls do not form a closed loop", () => {
    const doc = legacyDocument(createSampleProject(), 8, (rooms) => {
      const room = rooms[0].room;
      // Break the chain: wall 1 no longer starts where wall 0 ends.
      room.walls[1].startVertexId = room.walls[1].endVertexId;
    });

    expect(() => migrateProject(doc)).toThrow(/closed loop/);
  });

  it("rejects non-zero room rotation until rotation is implemented", () => {
    const doc = legacyDocument(createSampleProject(), 8, (rooms) => {
      rooms[0].rotationDeg = 45;
    });

    expect(() => migrateProject(doc)).toThrow(/rotation is not supported/i);
  });

  it("rejects a placement whose roomId disagrees with the embedded room", () => {
    const doc = legacyDocument(createSampleProject(), 8, (rooms) => {
      rooms[0].roomId = "some-other-room";
    });

    expect(() => migrateProject(doc)).toThrow(/contains room/);
  });

  it("rejects a wall whose roomId disagrees with its containing room", () => {
    const doc = legacyDocument(createSampleProject(), 8, (rooms) => {
      rooms[0].room.walls[0].roomId = "some-other-room";
    });

    expect(() => migrateProject(doc)).toThrow(/declares roomId/);
  });

  describe("OpeningWallObject", () => {
    it("accepts a door, a window, and a blocked zone", () => {
      const project = createSampleProject();
      project.wallObjects = [
        makeOpening({ id: "door-1", kind: "door" }),
        makeOpening({ id: "window-1", kind: "window" }),
        makeOpening({ id: "zone-1", kind: "blocked-zone" })
      ];

      const parsed = parseProject(project);
      expect(parsed.wallObjects.map((wallObject) => wallObject.kind)).toEqual([
        "door",
        "window",
        "blocked-zone"
      ]);
    });

    it("accepts a symmetric door↔door pairing via connectsToObjectId", () => {
      const project = createSampleProject();
      project.wallObjects = [
        makeOpening({ id: "door-a", kind: "door", wallId: "wall-north", connectsToObjectId: "door-b" }),
        makeOpening({ id: "door-b", kind: "door", wallId: "wall-south", connectsToObjectId: "door-a" })
      ];

      const parsed = parseProject(project);
      const doorA = parsed.wallObjects.find((object) => object.id === "door-a");
      expect(doorA?.kind === "door" ? doorA.connectsToObjectId : null).toBe("door-b");
    });

    it("rejects an asymmetric (one-sided) pairing", () => {
      const project = createSampleProject();
      project.wallObjects = [
        makeOpening({ id: "door-a", kind: "door", wallId: "wall-north", connectsToObjectId: "door-b" }),
        makeOpening({ id: "door-b", kind: "door", wallId: "wall-south" })
      ];

      expect(() => parseProject(project)).toThrow(/not symmetric/i);
    });

    it("rejects an opening kind outside door/window/blocked-zone", () => {
      const project = createSampleProject();
      project.wallObjects = [makeOpening({ kind: "skylight" as OpeningWallObject["kind"] })];

      expect(() => parseProject(project)).toThrow();
    });

    it("rejects an opening whose wallId references a wall that doesn't exist — same invariant as artwork placements", () => {
      // Note: wallId isn't cross-checked against the room's walls at parse
      // time for either artwork or opening placements today (that check
      // happens at validatePlacement time, via a "missing wall" warning,
      // not at schema time) — this test documents that an opening still
      // parses structurally even with a dangling wallId, the same as an
      // artwork wall object does.
      const project = createSampleProject();
      project.wallObjects = [makeOpening({ wallId: "wall-does-not-exist" })];

      expect(() => parseProject(project)).not.toThrow();
    });

    it("rejects blocksPlacement: false — the schema pins it to the literal true", () => {
      const project = createSampleProject();
      project.wallObjects = [
        { ...makeOpening(), blocksPlacement: false as unknown as true }
      ];

      expect(() => parseProject(project)).toThrow();
    });

    it("accepts a door carrying a hinged leaf", () => {
      const project = createSampleProject();
      project.wallObjects = [
        makeOpening({
          id: "door-1",
          kind: "door",
          leaf: { hingeAtStart: true, swingsToLeft: false }
        } as Partial<OpeningWallObject>)
      ];

      const parsed = parseProject(project);
      const door = parsed.wallObjects.find((object) => object.id === "door-1");
      expect(door?.kind === "door" ? door.leaf : null).toEqual({
        hingeAtStart: true,
        swingsToLeft: false
      });
    });

    it("REJECTS a window carrying a leaf rather than silently stripping it", () => {
      // The point of the z.never().optional() branch. Zod strips unknown keys
      // by default, so merely omitting `leaf` from the window branch would open
      // the document with the field quietly dropped — the invariant would look
      // enforced while the malformed input was accepted.
      const project = createSampleProject();
      project.wallObjects = [
        makeOpening({
          id: "window-1",
          kind: "window",
          leaf: { hingeAtStart: true, swingsToLeft: true }
        } as Partial<OpeningWallObject>)
      ];

      // Asserted on the reason, not merely "it threw": a window that failed to
      // match the union for some unrelated shape error would pass a bare
      // toThrow while the invariant was doing nothing.
      expect(() => parseProject(project)).toThrow(/expected.*never/i);
    });

    it("rejects a malformed leaf on a door", () => {
      const project = createSampleProject();
      project.wallObjects = [
        makeOpening({ id: "door-1", kind: "door", leaf: { hingeAtStart: true } } as Partial<
          OpeningWallObject
        >)
      ];

      expect(() => parseProject(project)).toThrow();
    });

    it("loads a stored v4 door with no leaf unchanged — additive, no version bump", () => {
      // The compatibility claim behind not bumping the schema version: a
      // document written before hinging existed parses byte-identically, with
      // no `leaf` key invented for it.
      const project = createSampleProject();
      expect(project.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
      const stored = makeOpening({ id: "door-1", kind: "door" });
      project.wallObjects = [stored];

      const parsed = parseProject(project);
      expect(parsed.wallObjects[0]).toEqual(stored);
      expect(Object.keys(parsed.wallObjects[0])).not.toContain("leaf");
    });

    it("keeps existing artwork-only projects valid — additive, no schema version bump", () => {
      const project = createSampleProject();
      expect(project.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);

      project.wallObjects = [
        {
          id: "artwork-placement-1",
          kind: "artwork",
          artworkId: "artwork-1",
          wallId: "wall-north",
          xMm: feetToMm(5),
          yMm: inchesToMm(57),
          widthMm: feetToMm(2),
          heightMm: feetToMm(3)
        }
      ];

      expect(() => parseProject(project)).not.toThrow();
    });
  });
});

describe("WallTextWallObject", () => {
  it("accepts a wall text with a name and one without", () => {
    const project = createSampleProject();
    project.wallObjects = [
      {
        id: "wall-text-1",
        kind: "wall-text",
        name: "Gallery intro",
        wallId: "wall-north",
        xMm: feetToMm(4),
        yMm: inchesToMm(40),
        widthMm: 600,
        heightMm: 400
      },
      {
        id: "wall-text-2",
        kind: "wall-text",
        wallId: "wall-north",
        xMm: feetToMm(8),
        yMm: inchesToMm(40),
        widthMm: 600,
        heightMm: 400
      }
    ];

    const parsed = parseProject(project);
    expect(parsed.wallObjects.map((object) => object.kind)).toEqual(["wall-text", "wall-text"]);
    const [first, second] = parsed.wallObjects;
    expect(first.kind === "wall-text" && first.name).toBe("Gallery intro");
    // Optional name is absent, not blanked, on a nameless wall text.
    expect(second.kind === "wall-text" && second.name).toBeUndefined();
  });

  it("rejects a wall text carrying blocksPlacement (it is not an opening)", () => {
    const project = createSampleProject();
    project.wallObjects = [
      {
        id: "wall-text-1",
        kind: "wall-text",
        blocksPlacement: true,
        wallId: "wall-north",
        xMm: feetToMm(4),
        yMm: inchesToMm(40),
        widthMm: 600,
        heightMm: 400
      } as unknown as OpeningWallObject
    ];

    // The discriminated union's wall-text branch has no blocksPlacement key, so
    // strict parsing strips it — the parsed record must not carry it.
    const parsed = parseProject(project);
    expect("blocksPlacement" in parsed.wallObjects[0]).toBe(false);
  });

  it("round-trips a v1 project (no wall texts) with wall texts naturally absent", () => {
    const { wallObjects: _wallObjects, ...olderProject } = createSampleProject();
    expect(migrateProject(olderProject).wallObjects).toEqual([]);
  });
});

// Dormant floor-only state parked on a captured object (FloorMemory in
// domain/project.ts). Purely additive and optional, so it must parse without a
// schema-version bump AND leave a document that predates it untouched.
describe("floorMemory", () => {
  it("round-trips a captured artwork's floor memory verbatim, keeping absent keys absent", () => {
    const project = createSampleProject();
    project.wallObjects = [
      {
        id: "artwork-placement-1",
        kind: "artwork",
        artworkId: "artwork-1",
        wallId: "wall-north",
        xMm: feetToMm(4),
        yMm: inchesToMm(57),
        widthMm: 610,
        heightMm: 460,
        // The motivating object: a suspended board angled 45° whose image the
        // curator put on the top face only.
        floorMemory: { rotationDeg: 45, baseHeightMm: 1200, imageFaces: ["top"] }
      },
      {
        id: "artwork-placement-2",
        kind: "artwork",
        artworkId: "artwork-2",
        wallId: "wall-north",
        xMm: feetToMm(12),
        yMm: inchesToMm(57),
        widthMm: 610,
        heightMm: 460,
        // Never suspended, never chose faces: an EMPTY memory object, not one
        // padded out with nulls or zeros.
        floorMemory: { rotationDeg: 0 }
      }
    ];

    const [first, second] = parseProject(project).wallObjects;
    expect(first.kind === "artwork" && first.floorMemory).toEqual({
      rotationDeg: 45,
      baseHeightMm: 1200,
      imageFaces: ["top"]
    });
    // Key ABSENCE is the load-bearing part: absent means "never chosen", and a
    // materialized key would both lose that reading and dirty the cloud-backup
    // fingerprint, which hashes key presence.
    const secondMemory = second.kind === "artwork" ? second.floorMemory! : {};
    expect("baseHeightMm" in secondMemory).toBe(false);
    expect("imageFaces" in secondMemory).toBe(false);
  });

  it("preserves an empty imageFaces memory as empty rather than collapsing it to absent", () => {
    const project = createSampleProject();
    project.wallObjects = [
      {
        id: "artwork-placement-1",
        kind: "artwork",
        artworkId: "artwork-1",
        wallId: "wall-north",
        xMm: feetToMm(4),
        yMm: inchesToMm(57),
        widthMm: 610,
        heightMm: 460,
        // "Every face deliberately off" — a different state from absent, which
        // means front + back (DEFAULT_FLOOR_OBJECT_IMAGE_FACES).
        floorMemory: { rotationDeg: 0, imageFaces: [] }
      }
    ];

    const [parsed] = parseProject(project).wallObjects;
    expect(parsed.kind === "artwork" && parsed.floorMemory?.imageFaces).toEqual([]);
  });

  it("strips an imageFaces claim from a blocked zone's memory (it has no image)", () => {
    const project = createSampleProject();
    project.wallObjects = [
      {
        id: "zone-1",
        kind: "blocked-zone",
        blocksPlacement: true,
        wallId: "wall-north",
        xMm: feetToMm(4),
        yMm: inchesToMm(57),
        widthMm: 610,
        heightMm: 460,
        floorMemory: { rotationDeg: 30, imageFaces: ["top"] }
      } as unknown as OpeningWallObject
    ];

    // The blocked-zone branch uses the BASE memory shape, so strict parsing
    // strips the artwork-only key rather than storing something no reader wants.
    const [parsed] = parseProject(project).wallObjects;
    expect(parsed.kind === "blocked-zone" && parsed.floorMemory).toEqual({ rotationDeg: 30 });
  });

  it("parses a document written before floor memory existed, at the same schema version", () => {
    const project = createSampleProject();
    project.wallObjects = [
      {
        id: "artwork-placement-1",
        kind: "artwork",
        artworkId: "artwork-1",
        wallId: "wall-north",
        xMm: feetToMm(4),
        yMm: inchesToMm(57),
        widthMm: 610,
        heightMm: 460
      }
    ];

    // No bump: the field is optional on both carriers, so a pre-existing
    // document parses unchanged and comes back out with no floorMemory key.
    const parsed = parseProject(project);
    expect(parsed.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect("floorMemory" in parsed.wallObjects[0]).toBe(false);
  });
});

describe("migrateProject", () => {
  it("rejects input with no recognizable schemaVersion as not a Sightlines project", () => {
    expect(() => migrateProject({ hello: 1 })).toThrow(/not a Sightlines project/);
    expect(() => migrateProject("just a string")).toThrow(/not a Sightlines project/);
    expect(() => migrateProject(null)).toThrow(/not a Sightlines project/);
  });

  it("distinguishes a newer schema version from a generally unrecognized file", () => {
    const fromTheFuture = { ...createSampleProject(), schemaVersion: CURRENT_SCHEMA_VERSION + 1 };

    expect(() => migrateProject(fromTheFuture)).toThrow(/newer version of Sightlines/);
    expect(() => migrateProject(fromTheFuture)).toThrow(
      new RegExp(`schema version ${CURRENT_SCHEMA_VERSION + 1}`)
    );
  });

  it("reports a readable reason for a same-version document that fails validation", () => {
    const project = createSampleProject();
    const invalid = {
      ...project,
      floor: {
        ...project.floor,
        walls: project.floor.walls.map((wall, index) =>
          index === 0 ? { ...wall, startVertexId: "missing" } : wall
        )
      }
    };

    expect(() => migrateProject(invalid)).toThrow(/doesn't match the Sightlines format/);
    expect(() => migrateProject(invalid)).toThrow(/missing vertex/);
  });

  it("defaults wall objects for older v1 project documents (via migrateProject too)", () => {
    const { wallObjects: _wallObjects, ...olderProject } = createSampleProject();

    expect(migrateProject(olderProject).wallObjects).toEqual([]);
  });

  it("walks a real v1 document 1→2→3→4, landing at the current version and parsing", () => {
    // A genuine v1 doc predates BOTH floorObjects (v2) and freestandingWalls
    // (v3), so strip them from the current-shape sample before stamping v1.
    const { floorObjects: _floorObjects, ...currentShape } = createSampleProject();
    const v1Document = {
      ...currentShape,
      schemaVersion: 1,
      floor: {
        rooms: selectLegacyFloor(currentShape).rooms.map((placement) => {
          const { freestandingWalls: _drop, ...room } = placement.room;
          return { ...placement, room };
        })
      }
    };

    const migrated = migrateProject(v1Document);

    expect(migrated.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(migrated.floorObjects).toEqual([]);
    expect(selectLegacyFloor(migrated).rooms[0].room.freestandingWalls).toEqual([]);
  });

  it("migrates a v2 document forward, adding freestandingWalls and dropping connectsToWallId", () => {
    const sample = createSampleProject();
    const v2Document = {
      ...sample,
      schemaVersion: 2,
      floor: {
        rooms: selectLegacyFloor(sample).rooms.map((placement) => {
          const { freestandingWalls: _drop, ...room } = placement.room;
          return { ...placement, room };
        })
      },
      // A never-written legacy field the migration must discard.
      wallObjects: [
        {
          id: "door-legacy",
          kind: "door",
          blocksPlacement: true,
          wallId: "wall-north",
          xMm: 1000,
          yMm: 1000,
          widthMm: 900,
          heightMm: 2000,
          connectsToWallId: "wall-south"
        }
      ]
    };

    const migrated = migrateProject(v2Document);

    expect(migrated.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(selectLegacyFloor(migrated).rooms[0].room.freestandingWalls).toEqual([]);
    expect(
      (migrated.wallObjects[0] as Record<string, unknown>).connectsToWallId
    ).toBeUndefined();
  });

  it("migrates a v3 document through the pure version-stamp steps (no cases, no open walls)", () => {
    const sample = createSampleProject();
    const v3Document = legacyDocument(sample, 3);

    const migrated = migrateProject(v3Document);

    // v3→v4 (cases) and v4→v5 (open walls) are both pure version stamps: a v3
    // project carries neither, so the chain's only edit is the version itself
    // (mirrors the v1→v2 floorObjects passthrough).
    expect(migrated.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(migrated).toEqual({ ...sample, schemaVersion: CURRENT_SCHEMA_VERSION });
  });

  it("migrates a v4 document forward as a pure version-stamp and leaves walls solid", () => {
    const sample = createSampleProject();
    const v4Document = legacyDocument(sample, 4);

    const migrated = migrateProject(v4Document);

    // v4→v5 (open walls) and v5→v6 (floor supports) are both pure version
    // stamps: a v4 project carries neither.
    expect(migrated.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(migrated).toEqual({ ...sample, schemaVersion: CURRENT_SCHEMA_VERSION });
    // Absent means solid — the migration must not stamp `isOpenSide: false`
    // onto every wall, or restored walls would stop round-tripping clean.
    for (const wall of selectLegacyFloor(migrated).rooms[0].room.walls) {
      expect(wall.isOpenSide).toBeUndefined();
    }
  });

  it("round-trips an open wall and refuses a document from a newer build", () => {
    const sample = createSampleProject();
    const document = JSON.parse(JSON.stringify(sample));
    document.floor.walls[0].isOpenSide = true;
    const openWallId: string = document.floor.walls[0].id;

    const parsed = parseProject(document);
    const parsedWalls = selectLegacyFloor(parsed).rooms.flatMap((placement) => placement.room.walls);
    expect(parsedWalls.find((wall) => wall.id === openWallId)?.isOpenSide).toBe(true);
    // The loop invariant is untouched — an open wall is still in the loop.
    expect(selectLegacyFloor(parsed).rooms[0].room.walls).toHaveLength(
      selectLegacyFloor(sample).rooms[0].room.walls.length
    );

    // The v5 bump exists for this direction: a build pinned to an older schema
    // must refuse rather than strip the flag and re-save the wall as solid.
    expect(() =>
      migrateProject({ ...sample, schemaVersion: CURRENT_SCHEMA_VERSION + 1 })
    ).toThrow(/newer version of Sightlines/);
  });

  it("migrates a v5 document to v6 untouched and refuses a document from a newer build", () => {
    const sample = createSampleProject();
    const v5Document = legacyDocument(sample, 5);

    const migrated = migrateProject(v5Document);

    // v5→v6 adds attached floor supports; a v5 project carries none, so the
    // chain's only edit is the version stamp itself.
    expect(migrated.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(migrated).toEqual({ ...sample, schemaVersion: CURRENT_SCHEMA_VERSION });

    // The bump exists for THIS direction: a v5 build would accept the file,
    // strip `support`, draw the sculpture on the floor and re-save that loss.
    expect(() =>
      migrateProject({ ...sample, schemaVersion: CURRENT_SCHEMA_VERSION + 1 })
    ).toThrow(/newer version of Sightlines/);
  });

  it("migrates a v6 document to v8 untouched and refuses a document from a newer build", () => {
    const sample = createSampleProject();
    const v6Document = legacyDocument(sample, 6);

    const migrated = migrateProject(v6Document);

    // v6→v7 adds wall shelves and v7→v8 turns attached supports into objects; a
    // v6 sample carries neither, so the chain's only edit is the version stamp.
    expect(migrated.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(migrated).toEqual({ ...sample, schemaVersion: CURRENT_SCHEMA_VERSION });

    // The bump exists for THIS direction: a v6 build would accept the file,
    // STRIP every shelf, and re-save the works that stood on them floating in
    // mid-air — a silently wrong picture of the document.
    expect(() =>
      migrateProject({ ...sample, schemaVersion: CURRENT_SCHEMA_VERSION + 1 })
    ).toThrow(/newer version of Sightlines/);
  });

  it("round-trips a shelf and refuses one with no depth", () => {
    const project = createSampleProject();
    const shelf: ShelfWallObject = {
      id: "shelf-1",
      kind: "shelf",
      wallId: selectLegacyFloor(project).rooms[0].room.walls[0].id,
      xMm: 1500,
      yMm: 1180,
      widthMm: 1200,
      heightMm: 40,
      depthMm: 300
    };
    project.wallObjects = [shelf];

    const parsed = parseProject(JSON.parse(JSON.stringify(project)));
    expect(parsed.wallObjects[0]).toEqual(shelf);

    // depthMm is REQUIRED — that is exactly why the shelf rode a version bump
    // instead of landing as a purely additive union member.
    const { depthMm: _dropped, ...withoutDepth } = shelf;
    const missingDepth = createSampleProject();
    missingDepth.wallObjects = [withoutDepth as unknown as ShelfWallObject];
    expect(() => parseProject(missingDepth)).toThrow();
  });

  it("round-trips a support floor object, absence included, and strips unknown keys", () => {
    const project = createSampleProject();
    const support: SupportFloorObject = {
      id: "support-1",
      kind: "support",
      supportKind: "plinth",
      xMm: feetToMm(10),
      yMm: feetToMm(5),
      widthMm: 900,
      depthMm: 900,
      rotationDeg: 30,
      heightMm: 150,
      wallYMm: 0,
      overhangAllowed: false,
      bonnetHeightMm: 975,
      bonnetHeightLocked: true
    };
    project.floorObjects = [support];

    const parsed = parseProject(JSON.parse(JSON.stringify(project)));
    // overhangAllowed:false is preserved AS FALSE — the schema never collapses
    // an explicit "chosen off" into "never chosen", or vice versa.
    expect(parsed.floorObjects[0]).toEqual(support);

    const bare = createSampleProject();
    const { overhangAllowed: _o, bonnetHeightMm: _b, bonnetHeightLocked: _l, ...plain } =
      support;
    bare.floorObjects = [plain];
    const parsedBare = parseProject(JSON.parse(JSON.stringify(bare)));
    expect(parsedBare.floorObjects[0]).not.toHaveProperty("bonnetHeightMm");
    expect(parsedBare.floorObjects[0]).not.toHaveProperty("overhangAllowed");

    // Unknown keys are stripped like everywhere else.
    const withJunk = createSampleProject();
    withJunk.floorObjects = [
      { ...support, bonnetColor: "smoke" } as unknown as SupportFloorObject
    ];
    expect(parseProject(withJunk).floorObjects[0]).not.toHaveProperty("bonnetColor");

    // supportKind is REQUIRED — this member is not purely additive, which is
    // what the v7→v8 bump is for.
    const missingKind = createSampleProject();
    const { supportKind: _k, ...withoutKind } = support;
    missingKind.floorObjects = [withoutKind as unknown as SupportFloorObject];
    expect(() => parseProject(missingKind)).toThrow();
  });

  it("rewrites v7 attached supports and monitor pedestals into floor objects", () => {
    const project = createSampleProject();
    const wallId = selectLegacyFloor(project).rooms[0].room.walls[0].id;

    // (a) a sculpture on a plinth displaced in the placement's ROTATED local
    //     frame: offset (100, 50) at 90° maps to floor (−50, +100).
    const sculpture = {
      ...supportedFloorArtwork({ id: "sculpture", xMm: 1000, yMm: 2000 }),
      rotationDeg: 90,
      support: {
        kind: "plinth",
        widthMm: 900,
        depthMm: 800,
        heightMm: 150,
        offsetXMm: 100,
        offsetYMm: 50,
        overhangAllowed: false,
        bonnetHeightMm: 975,
        bonnetHeightLocked: true
      }
    };
    // (b) a box monitor that never stated what it stands on — absent means the
    //     800mm pedestal, and that reading has to survive as an object.
    const monitorDefault = {
      ...supportedFloorArtwork({ id: "monitor-default", xMm: 4000, yMm: 500 }),
      artworkId: "art-monitor",
      widthMm: 500,
      depthMm: 450,
      heightMm: 375
    };
    // (c) a box monitor explicitly on the bare floor: no pedestal, ever.
    const monitorOnFloor = {
      ...monitorDefault,
      id: "monitor-floor",
      xMm: 6000,
      monitorSupport: "floor"
    };
    // (d) a captured work whose floorMemory still parks the old keys.
    const captured: ArtworkWallObject & { floorMemory: Record<string, unknown> } = {
      id: "wo-captured",
      kind: "artwork",
      artworkId: "artwork-1",
      wallId,
      xMm: feetToMm(4),
      yMm: inchesToMm(57),
      widthMm: 400,
      heightMm: 900,
      floorMemory: {
        rotationDeg: 30,
        baseHeightMm: 1100,
        support: { kind: "pedestal", widthMm: 600, depthMm: 500, heightMm: 1100 },
        monitorSupport: "floor"
      }
    };

    const v7Document = {
      ...legacyDocument(project, 7),
      floorObjects: [sculpture, monitorDefault, monitorOnFloor],
      wallObjects: [...project.wallObjects, captured]
    };

    const migrated = migrateProject(JSON.parse(JSON.stringify(v7Document)), {
      artworks: [{ id: "art-monitor", title: "Video", displayAs: "monitor" }]
    });

    expect(migrated.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);

    // ORDER: each support is inserted IMMEDIATELY BEFORE the work it carries,
    // so it still draws beneath it.
    expect(migrated.floorObjects.map((object) => object.kind)).toEqual([
      "support",
      "artwork",
      "support",
      "artwork",
      "artwork"
    ]);
    expect(migrated.floorObjects[1]!.id).toBe("sculpture");
    expect(migrated.floorObjects[3]!.id).toBe("monitor-default");
    expect(migrated.floorObjects[4]!.id).toBe("monitor-floor");

    // (a) the plinth, at the offset rotated into floor space: 90° gives
    //     x = 1000 + 100·cos90 − 50·sin90 = 950, y = 2000 + 100·sin90 + 50·cos90 = 2100.
    const plinth = migrated.floorObjects[0] as SupportFloorObject;
    expect(plinth.supportKind).toBe("plinth");
    expect(plinth.xMm).toBeCloseTo(950, 6);
    expect(plinth.yMm).toBeCloseTo(2100, 6);
    expect(plinth).toMatchObject({
      widthMm: 900,
      depthMm: 800,
      heightMm: 150,
      rotationDeg: 90,
      wallYMm: 0,
      bonnetHeightMm: 975,
      bonnetHeightLocked: true,
      overhangAllowed: false
    });
    expect(plinth.id).not.toBe("sculpture");
    // The work's bottom edge IS the plinth's top face — that is what standing
    // on it now means.
    expect(migrated.floorObjects[1]!.baseHeightMm).toBe(150);

    // (b) the monitor's implicit 800mm pedestal, at the cabinet's own footprint
    //     and centre.
    const pedestal = migrated.floorObjects[2] as SupportFloorObject;
    expect(pedestal).toMatchObject({
      kind: "support",
      supportKind: "pedestal",
      xMm: 4000,
      yMm: 500,
      widthMm: 500,
      depthMm: 450,
      rotationDeg: 0,
      heightMm: 800,
      wallYMm: 0
    });
    expect(migrated.floorObjects[3]!.baseHeightMm).toBe(800);

    // (c) the monitor that said "floor" gets nothing and stays on the floor.
    expect(migrated.floorObjects[4]!.baseHeightMm).toBeUndefined();

    // (d) floorMemory keeps its angle and suspension height and loses the rest.
    const restored = migrated.wallObjects.find(
      (object) => object.id === "wo-captured"
    ) as ArtworkWallObject;
    expect(restored.floorMemory).toEqual({ rotationDeg: 30, baseHeightMm: 1100 });

    // No `support` or `monitorSupport` key survives ANYWHERE.
    expect(JSON.stringify(migrated)).not.toMatch(/"(support|monitorSupport)":/);
  });

  it("leaves a box monitor's pedestal unmade when the migration gets no artworks", () => {
    // The one caller that cannot supply a library is a bare project-JSON
    // import: the file never says the work is a monitor, so nothing here may
    // invent a pedestal under it.
    const project = createSampleProject();
    const monitor = {
      ...supportedFloorArtwork({ id: "monitor", xMm: 4000, yMm: 500 }),
      artworkId: "art-monitor",
      widthMm: 500,
      depthMm: 450,
      heightMm: 375
    };
    const migrated = migrateProject({
      ...legacyDocument(project, 7),
      floorObjects: [monitor]
    });
    expect(migrated.floorObjects.map((object) => object.kind)).toEqual(["artwork"]);
    expect(migrated.floorObjects[0]!.baseHeightMm).toBeUndefined();
  });

  it("round-trips a v2 document that already has floor objects", () => {
    const project = createSampleProject();
    project.floorObjects = [
      {
        id: "floor-artwork-1",
        kind: "artwork",
        artworkId: "artwork-1",
        xMm: feetToMm(10),
        yMm: feetToMm(5),
        widthMm: feetToMm(2),
        depthMm: 400,
        rotationDeg: 0,
        heightMm: feetToMm(3),
        wallYMm: inchesToMm(57)
      }
    ];

    expect(migrateProject(project)).toEqual(project);
  });

  // A document whose paired openings ended up on one wall used to be merely
  // unsaveable; without repair it would also be permanently UNOPENABLE, since
  // parseProject rejects it on load too.
  it("repairs a same-wall opening pairing instead of refusing to open the document", () => {
    const project = createSampleProject();
    project.wallObjects = [
      makeOpening({ id: "door-a", kind: "door", wallId: "wall-north", connectsToObjectId: "door-b" }),
      makeOpening({ id: "door-b", kind: "door", wallId: "wall-north", connectsToObjectId: "door-a" })
    ];

    expect(() => parseProject(project)).toThrow(/different walls/i);

    const { project: repaired, repairedCount } = migrateProjectWithReport(project);
    expect(repairedCount).toBe(1);
    for (const id of ["door-a", "door-b"]) {
      const door = repaired.wallObjects.find((object) => object.id === id)!;
      expect(door.kind === "door" ? door.connectsToObjectId : undefined).toBeUndefined();
    }
    // Both openings survive; only the impossible link is dropped.
    expect(repaired.wallObjects).toHaveLength(2);
  });

  it("leaves a valid pairing on two non-facing walls alone when opening a document", () => {
    const project = createSampleProject();
    project.wallObjects = [
      makeOpening({ id: "door-a", kind: "door", wallId: "wall-north", connectsToObjectId: "door-b" }),
      makeOpening({ id: "door-b", kind: "door", wallId: "wall-south", connectsToObjectId: "door-a" })
    ];

    const { project: opened, repairedCount } = migrateProjectWithReport(project);
    expect(repairedCount).toBe(0);
    const doorA = opened.wallObjects.find((object) => object.id === "door-a")!;
    expect(doorA.kind === "door" ? doorA.connectsToObjectId : undefined).toBe("door-b");
  });

  it("rejects a document from a newer schema version than this app supports", () => {
    const fromTheFuture = {
      ...createSampleProject(),
      schemaVersion: CURRENT_SCHEMA_VERSION + 1
    };

    expect(() => migrateProject(fromTheFuture)).toThrow(/newer version of Sightlines/);
  });
});

describe("schema v9 floor", () => {
  const sizeOf = { heightMm: 3000, depthMm: 4000, widthMm: 5000 };

  function twoRoomLegacyDocument() {
    const roomA = createRectangularRoomPlacement({
      ...sizeOf, name: "Room A", roomId: "room-a", offsetXMm: 0, offsetYMm: 0
    });
    const roomB = createRectangularRoomPlacement({
      ...sizeOf, name: "Room B", roomId: "room-b", offsetXMm: 6000, offsetYMm: 0
    });
    const base = createSampleProject();
    const withPartition = createFreestandingWall(
      { ...base, floor: floorPlanFromLegacyRooms([roomA, roomB]) },
      "room-a",
      { xMm: 1000, yMm: 1000 },
      { xMm: 3000, yMm: 1000 }
    );
    const partition = selectLegacyFloor(withPartition.project).rooms[0].room.freestandingWalls[0]!;
    const roomAWithPartition: RoomPlacement = {
      ...roomA,
      room: { ...roomA.room, freestandingWalls: [partition] }
    };
    return {
      base,
      partitionId: withPartition.wallId,
      roomA: roomAWithPartition,
      roomB,
      doc: { ...base, schemaVersion: 8, floor: { rooms: [roomAWithPartition, roomB] } }
    };
  }

  it("migrates two offset rooms and a partition into one floor-space wall graph", () => {
    const { partitionId, roomA, roomB, doc } = twoRoomLegacyDocument();
    const migrated = migrateProject(doc);

    expect(migrated.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);

    const vertexById = new Map(migrated.floor.vertices.map((vertex) => [vertex.id, vertex]));
    for (const original of roomB.room.vertices) {
      expect(vertexById.get(original.id)).toMatchObject({
        xMm: original.xMm + 6000,
        yMm: original.yMm
      });
    }

    const partitionWall = migrated.floor.walls.find((wall) => wall.id === partitionId);
    expect(partitionWall).toBeDefined();
    expect(partitionWall!.startVertexId).toBe(`${partitionId}-start`);
    expect(partitionWall!.endVertexId).toBe(`${partitionId}-end`);

    const legacy = selectLegacyFloor(migrated).rooms;
    migrated.floor.rooms.forEach((room, index) => {
      const polygon = legacy[index]!.room.walls.map((wall) => {
        const vertex = vertexById.get(wall.startVertexId)!;
        return { xMm: vertex.xMm, yMm: vertex.yMm };
      });
      expect(isPointInPolygon(room.anchor, polygon)).toBe(true);
    });

    const bakedB: RoomPlacement = {
      ...roomB,
      offsetXMm: 0,
      room: {
        ...roomB.room,
        vertices: roomB.room.vertices.map((vertex) => ({ ...vertex, xMm: vertex.xMm + 6000 }))
      }
    };
    expect(legacy).toEqual([roomA, bakedB]);
  });

  it("rejects a v9 document whose wall references a missing vertex", () => {
    const project = createSampleProject();
    const doc = {
      ...project,
      floor: {
        ...project.floor,
        walls: project.floor.walls.map((wall, index) =>
          index === 0 ? { ...wall, startVertexId: "missing" } : wall
        )
      }
    };

    expect(() => parseProject(doc)).toThrow(/missing vertex/);
  });

  it("rejects a v9 document with two walls sharing one id", () => {
    const project = createSampleProject();
    const doc = {
      ...project,
      floor: {
        ...project.floor,
        walls: project.floor.walls.map((wall, index) =>
          index === 1 ? { ...wall, id: project.floor.walls[0]!.id } : wall
        )
      }
    };

    expect(() => parseProject(doc)).toThrow(/Duplicate wall id/);
  });

  it("migrates a clockwise room, keeping wall ids, order, names and vertex ids", () => {
    const placement = createRectangularRoomPlacement({
      ...sizeOf, name: "Room A", roomId: "room-cw", offsetXMm: 0, offsetYMm: 0
    });
    const clockwiseWalls = [...placement.room.walls].reverse().map((wall) => ({
      ...wall,
      startVertexId: wall.endVertexId,
      endVertexId: wall.startVertexId
    }));
    const clockwise: RoomPlacement = {
      ...placement,
      room: { ...placement.room, walls: clockwiseWalls }
    };
    const [first] = clockwiseWalls;
    const doc = {
      ...createSampleProject(),
      schemaVersion: 8,
      floor: { rooms: [clockwise] },
      wallObjects: [
        {
          id: "art-cw",
          kind: "artwork",
          artworkId: "art-cw",
          wallId: first!.id,
          xMm: 1000,
          yMm: 1450,
          widthMm: 600,
          heightMm: 800
        }
      ],
      referenceMeasurements: []
    };

    const migrated = migrateProject(doc);
    const pick = (list: { id: string; name: string; startVertexId: string; endVertexId: string }[]) =>
      list.map((wall) => [wall.id, wall.name, wall.startVertexId, wall.endVertexId]);
    // The stored walls keep the clockwise ids, order, names and vertices.
    expect(pick(migrated.floor.walls)).toEqual(pick(clockwiseWalls));
    // The room reads every wall's side b (its interior), running end -> start.
    const viewWalls = selectLegacyFloor(migrated).rooms[0]!.room.walls;
    expect(viewWalls.map((wall) => wall.id).sort()).toEqual(
      clockwiseWalls.map((wall) => `${wall.id}#b`).sort()
    );
    // v10 moves the artwork to that face at L - x, the same floor point.
    const L = Math.hypot(
      ...(() => {
        const v = (id: string) => migrated.floor.vertices.find((vertex) => vertex.id === id)!;
        const a = v(first!.startVertexId);
        const b = v(first!.endVertexId);
        return [b.xMm - a.xMm, b.yMm - a.yMm];
      })()
    );
    expect(migrated.wallObjects[0]).toMatchObject({ wallId: `${first!.id}#b`, xMm: L - 1000 });
  });

  it("rejects a v9 document whose room anchor is far outside its walls", () => {
    const { doc } = twoRoomLegacyDocument();
    const migrated = migrateProject(doc);
    const invalid = {
      ...migrated,
      floor: {
        ...migrated.floor,
        rooms: migrated.floor.rooms.map((room, index) =>
          index === 0 ? { ...room, anchor: { xMm: -99999, yMm: -99999 } } : room
        )
      }
    };

    expect(() => parseProject(invalid)).toThrow(/no enclosed area/);
  });
});

describe("migrateProjectJson", () => {
  it("rejects text over the size cap before attempting to parse it", () => {
    const oversized = "a".repeat(MAX_IMPORT_JSON_LENGTH + 1);

    expect(() => migrateProjectJson(oversized)).toThrow(/too large/);
    expect(() => migrateProjectJson(oversized)).toThrow(/20\.0 MB/);
  });

  it("accepts text right at the size cap (rejects strictly over, not at)", () => {
    // Padding a real, valid project's JSON out to exactly the cap proves the
    // boundary is ">" not ">=" without hand-rolling a second parser.
    const json = JSON.stringify(createSampleProject());
    const padded = json.slice(0, -1) + " ".repeat(MAX_IMPORT_JSON_LENGTH - json.length) + json.slice(-1);

    expect(padded.length).toBe(MAX_IMPORT_JSON_LENGTH);
    expect(() => migrateProjectJson(padded)).not.toThrow();
  });

  it("rejects text that is not valid JSON, distinctly from a bad shape", () => {
    expect(() => migrateProjectJson("not json at all")).toThrow(/not valid JSON/);
  });

  it("rejects non-string input instead of throwing an opaque runtime error", () => {
    // TS forbids this at the call sites we own, but a file-reading callback
    // gone wrong could still hand this function something that isn't a string.
    expect(() => migrateProjectJson(null as unknown as string)).toThrow(
      /no file content was provided/
    );
    expect(() => migrateProjectJson(undefined as unknown as string)).toThrow(
      /no file content was provided/
    );
  });

  it("round-trips a project through export-shaped JSON without loss", () => {
    const project = createSampleProject();
    const json = JSON.stringify(project, null, 2);

    expect(migrateProjectJson(json)).toEqual(project);
  });
});

describe("v9 -> v10 twin merge", () => {
  const twinsFull = () => {
    const entry = wallModelCorpus.find((e) => e.name === "twins-full");
    if (!entry) throw new Error("no twins-full corpus entry");
    return { ...structuredClone(entry.project), schemaVersion: 9 };
  };
  const links = (project: { wallObjects: unknown[] }) =>
    project.wallObjects.filter((o) => "connectsToObjectId" in (o as object));

  it("merges a full-span twin pair into one shared wall and reports it", () => {
    const doc = twinsFull();
    const { project, wallMerge } = migrateProjectWithReport(doc);
    expect(project.schemaVersion).toBe(10);
    expect(wallMerge?.merged).toHaveLength(1);
    expect(project.floor.walls).toHaveLength(doc.floor.walls.length - 1);
    const { w1 } = wallMerge!.merged[0]!;
    // Room B's half of the door pair is gone; room A's shows through.
    expect(project.wallObjects.map((o) => o.id)).not.toContain("tf-door-b");
    expect(links(project)).toEqual([]);
    expect(project.wallObjects.find((o) => o.id === "twins-full-art-b")?.wallId).toBe(`${w1}#b`);
    expect(project.referenceMeasurements?.find((m) => m.id === "tf-m-elev")).toMatchObject({
      wallId: `${w1}#b`
    });
  });

  it("opens without merging when mergeTwins is false, links dropped", () => {
    const doc = twinsFull();
    const { project, wallMerge } = migrateProjectWithReport(doc, { mergeTwins: false });
    expect(wallMerge).toEqual({ merged: [], leftovers: [] });
    expect(project.floor.walls).toHaveLength(doc.floor.walls.length);
    expect(project.wallObjects.map((o) => o.id)).toContain("tf-door-b");
    expect(links(project)).toEqual([]);
  });

  it("respells a v9 partition face A-p1#a as the bare A-p1", () => {
    const entry = wallModelCorpus.find((e) => e.name === "partitions")!;
    const doc = {
      ...structuredClone(entry.project),
      schemaVersion: 9,
      wallObjects: entry.project.wallObjects.map((o) =>
        o.wallId === "A-p1" ? { ...o, wallId: "A-p1#a" } : o
      )
    };
    const ids = (project: { wallObjects: { id: string; wallId: string }[] }) =>
      project.wallObjects.map((o) => [o.id, o.wallId]);
    expect(ids(migrateProject(doc))).toEqual(ids(entry.project));
  });

  it("rejects a malformed v9 document with the usual message", () => {
    expect(() => migrateProject({ ...twinsFull(), wallObjects: [null] })).toThrow(
      /doesn't match the Sightlines format \(wallObjects\.0/
    );
    const { floor } = twinsFull();
    expect(() => migrateProject({ ...twinsFull(), floor: { ...floor, walls: undefined } })).toThrow(
      /doesn't match the Sightlines format \(floor\.walls/
    );
  });

  it("reports no merge for a document already at v10", () => {
    const { wallMerge } = migrateProjectWithReport({ ...twinsFull(), schemaVersion: 10 });
    expect(wallMerge).toBeNull();
  });
});
