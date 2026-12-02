import { createBlankProject } from "../domain/newProject";
import { floorPlanFromLegacyRooms, selectLegacyFloor } from "../domain/floorplan/legacyFloor";
import {
  CURRENT_ARTWORK_SCHEMA_VERSION,
  type Artwork,
  type ArtworkFloorObject,
  type ArtworkWallObject,
  type DoorWallObject,
  type FloorObject,
  type Project,
  type ReferenceMeasurement,
  type RoomPlacement,
  type SavedView,
  type WallObject
} from "../domain/project";
import {
  createPolygonRoomPlacement,
  createRectangularRoomPlacement
} from "../domain/geometry/createRoom";
import { createFreestandingWall } from "../domain/geometry/freestandingWalls";
import { splitWall } from "../domain/geometry/reshapeRoom";
import { openWallInProject } from "../domain/geometry/wallCascade";
import { mirrorDoorLeaf, mirrorOpeningXMm } from "../domain/geometry/sharedWalls";
import { getFloorWalls } from "../domain/geometry/planObjects";
import { createSampleProject } from "../domain/sample/sampleProject";
import {
  rendererBenchmarkArtworks,
  rendererBenchmarkProject
} from "../../fixtures/benchmarks/renderer-10-room-200-work";

export type CorpusEntry = { name: string; project: Project; artworks: Artwork[] };

const STAMP = "2026-12-01T00:00:00.000Z";

type Pt = { xMm: number; yMm: number };

function artwork(id: string, widthMm: number, heightMm: number): Artwork {
  return {
    id,
    schemaVersion: CURRENT_ARTWORK_SCHEMA_VERSION,
    title: id,
    artist: "Corpus",
    dimensions: { widthMm, heightMm, status: "known" },
    metadata: {}
  };
}

type Fx = {
  name: string;
  project: Project;
  artworks: Artwork[];
  hang: (
    id: string,
    wallId: string,
    xMm: number,
    artworkW?: number,
    artworkH?: number,
    yMm?: number
  ) => ArtworkWallObject;
  addWall: (object: WallObject) => void;
  addFloor: (object: FloorObject) => void;
  addArtwork: (art: Artwork) => void;
};

function start(name: string, rooms: RoomPlacement[]): Fx {
  const project = createBlankProject(name);
  project.id = `corpus-${name}`;
  project.createdAt = STAMP;
  project.updatedAt = STAMP;
  project.floor = floorPlanFromLegacyRooms(rooms);
  project.wallObjects = [];
  project.floorObjects = [];
  project.referenceMeasurements = [];
  project.savedViews = [];
  const fx: Fx = {
    name,
    project,
    artworks: [],
    hang(id, wallId, xMm, artworkW = 800, artworkH = 600, yMm = 1450) {
      const object: ArtworkWallObject = {
        id,
        kind: "artwork",
        wallId,
        artworkId: id,
        xMm,
        yMm,
        widthMm: artworkW,
        heightMm: artworkH
      };
      fx.project.wallObjects.push(object);
      fx.artworks.push(artwork(id, artworkW, artworkH));
      return object;
    },
    addWall(object) {
      fx.project.wallObjects.push(object);
    },
    addFloor(object) {
      fx.project.floorObjects.push(object);
    },
    addArtwork(art) {
      fx.artworks.push(art);
    }
  };
  return fx;
}

function done(fx: Fx): CorpusEntry {
  fx.project.checklistArtworkIds = fx.artworks.map((art) => art.id);
  return { name: fx.name, project: fx.project, artworks: fx.artworks };
}

function rect(
  roomId: string,
  widthMm: number,
  depthMm: number,
  offsetXMm: number,
  offsetYMm: number,
  heightMm = 3000
): RoomPlacement {
  return createRectangularRoomPlacement({
    roomId,
    name: `Room ${roomId}`,
    widthMm,
    depthMm,
    heightMm,
    offsetXMm,
    offsetYMm
  });
}

function poly(roomId: string, pts: Array<[number, number]>, heightMm = 3000): RoomPlacement {
  return createPolygonRoomPlacement({
    roomId,
    name: `Room ${roomId}`,
    heightMm,
    pointsFloorMm: pts.map(([xMm, yMm]) => ({ xMm, yMm }))
  });
}

function walls(fx: Fx, roomId: string) {
  const placement = selectLegacyFloor(fx.project).rooms.find((candidate) => candidate.roomId === roomId);
  if (!placement) throw new Error(`corpus: missing room ${roomId}`);
  return placement.room.walls;
}

const near = (a: number, b: number) => Math.abs(a - b) < 0.01;

// Finds a room's perimeter wall by its floor-space endpoints (either direction).
function wallBetween(fx: Fx, roomId: string, p: Pt, q: Pt): string {
  const ids = new Set(walls(fx, roomId).map((wall) => wall.id));
  const match = getFloorWalls(selectLegacyFloor(fx.project)).find((wall) => {
    if (!ids.has(wall.id)) return false;
    const s = wall.startFloorMm;
    const e = wall.endFloorMm;
    const hit = (a: Pt, b: Pt) =>
      near(s.xMm, a.xMm) && near(s.yMm, a.yMm) && near(e.xMm, b.xMm) && near(e.yMm, b.yMm);
    return hit(p, q) || hit(q, p);
  });
  if (!match) throw new Error(`corpus: no wall in ${roomId} between given points`);
  return match.id;
}

// The room's wall lying on the vertical line x = xMm (floor space).
function wallOnX(fx: Fx, roomId: string, xMm: number): string {
  const ids = new Set(walls(fx, roomId).map((wall) => wall.id));
  const match = getFloorWalls(selectLegacyFloor(fx.project)).find(
    (wall) =>
      ids.has(wall.id) && near(wall.startFloorMm.xMm, xMm) && near(wall.endFloorMm.xMm, xMm)
  );
  if (!match) throw new Error(`corpus: no wall in ${roomId} on x=${xMm}`);
  return match.id;
}

function door(id: string, wallId: string, xMm: number): DoorWallObject {
  return {
    id,
    kind: "door",
    wallId,
    xMm,
    yMm: 1050,
    widthMm: 900,
    heightMm: 2100,
    blocksPlacement: true
  };
}

// A reciprocal door pair on two facing walls: both sit at the floor y in the middle of the
// walls' common y-range; x is the along-wall distance of that point from each wall's start.
function addReciprocalDoors(fx: Fx, prefix: string, wallAId: string, wallBId: string) {
  const all = getFloorWalls(selectLegacyFloor(fx.project));
  const find = (id: string) => {
    const wall = all.find((candidate) => candidate.id === id);
    if (!wall) throw new Error(`corpus: missing wall ${id}`);
    return wall;
  };
  const wa = find(wallAId);
  const wb = find(wallBId);
  const range = (w: typeof wa) => [
    Math.min(w.startFloorMm.yMm, w.endFloorMm.yMm),
    Math.max(w.startFloorMm.yMm, w.endFloorMm.yMm)
  ];
  const [aLo, aHi] = range(wa);
  const [bLo, bHi] = range(wb);
  const y = (Math.max(aLo, bLo) + Math.min(aHi, bHi)) / 2;
  const alongWall = (w: typeof wa) => {
    const dx = w.endFloorMm.xMm - w.startFloorMm.xMm;
    const dy = w.endFloorMm.yMm - w.startFloorMm.yMm;
    const len = Math.hypot(dx, dy);
    const t = (y - w.startFloorMm.yMm) / dy;
    const px = w.startFloorMm.xMm + dx * t;
    const ux = dx / len;
    const uy = dy / len;
    return (px - w.startFloorMm.xMm) * ux + (y - w.startFloorMm.yMm) * uy;
  };
  fx.addWall({
    ...door(`${prefix}-door-a`, wallAId, alongWall(wa)),
    leaf: { hingeAtStart: true, swingsToLeft: false },
    connectsToObjectId: `${prefix}-door-b`
  });
  fx.addWall({
    ...door(`${prefix}-door-b`, wallBId, alongWall(wb)),
    connectsToObjectId: `${prefix}-door-a`
  });
}

function floorArtwork(
  id: string,
  xMm: number,
  yMm: number,
  widthMm: number,
  depthMm: number,
  heightMm: number,
  extra: { baseHeightMm?: number } = {}
): ArtworkFloorObject {
  return {
    id,
    kind: "artwork",
    artworkId: id,
    xMm,
    yMm,
    widthMm,
    depthMm,
    rotationDeg: 0,
    heightMm,
    wallYMm: 1450,
    ...extra
  };
}

function renamePartition(project: Project, roomId: string, from: string, to: string): Project {
  return {
    ...project,
    floor: floorPlanFromLegacyRooms(
      selectLegacyFloor(project).rooms.map((placement) =>
        placement.roomId !== roomId
          ? placement
          : {
              ...placement,
              room: {
                ...placement.room,
                freestandingWalls: placement.room.freestandingWalls.map((wall) =>
                  wall.id === from ? { ...wall, id: to, roomId } : wall
                )
              }
            }
      )
    )
  };
}

function fixtureRect(): CorpusEntry {
  const fx = start("rect", [rect("A", 6000, 4000, 0, 0)]);
  const w = walls(fx, "A");
  fx.hang("rect-art-1", w[0].id, 1500);
  fx.hang("rect-art-2", w[0].id, 4000);
  fx.addWall(door("rect-door", w[1].id, 2000));
  fx.addWall({
    id: "rect-text",
    kind: "wall-text",
    wallId: w[2].id,
    xMm: 1000,
    yMm: 1500,
    widthMm: 600,
    heightMm: 400
  });
  fx.addArtwork(artwork("rect-floor-art", 600, 600));
  fx.addFloor(floorArtwork("rect-floor-art", 3000, 2000, 600, 600, 1200));
  return done(fx);
}

function fixtureLRoom(): CorpusEntry {
  const fx = start("l-room", [
    poly(
      "A",
      [
        [0, 0],
        [8000, 0],
        [8000, 3000],
        [3000, 3000],
        [3000, 6000],
        [0, 6000]
      ],
      3500
    )
  ]);
  const w = walls(fx, "A");
  fx.hang("l-art-1", w[0].id, 1000);
  fx.hang("l-art-2", w[3].id, 1000);
  return done(fx);
}

function fixtureSplit(): CorpusEntry {
  const fx = start("split", [rect("A", 6000, 4000, 0, 0)]);
  const first = walls(fx, "A")[0].id;
  const result = splitWall(fx.project, first, 3000);
  fx.project = result.project;
  fx.hang("split-art-1", first, 1000);
  fx.hang("split-art-2", result.newWallId, 1000);
  return done(fx);
}

function fixturePartitions(): CorpusEntry {
  const fx = start("partitions", [rect("A", 10000, 8000, 0, 0)]);
  const p1 = createFreestandingWall(
    fx.project,
    "A",
    { xMm: 3000, yMm: 4000 },
    { xMm: 7000, yMm: 4000 }
  );
  const p2 = createFreestandingWall(
    p1.project,
    "A",
    { xMm: 9700, yMm: 2000 },
    { xMm: 9700, yMm: 6000 }
  );
  fx.project = renamePartition(renamePartition(p2.project, "A", p1.wallId, "A-p1"), "A", p2.wallId, "A-p2");
  fx.hang("part-art-1", "A-p1#a", 1000);
  fx.hang("part-art-2", "A-p1#b", 2000);
  fx.hang("part-art-3", "A-p2#a", 1500);
  return done(fx);
}

function fixtureOpenWall(): CorpusEntry {
  const fx = start("open-wall", [rect("A", 6000, 4000, 0, 0)]);
  const w = walls(fx, "A");
  const result = openWallInProject(fx.project, w[2].id);
  if (result.status !== "ready") throw new Error("corpus: open-wall blocked");
  fx.project = result.project;
  fx.hang("open-art-1", w[0].id, 2000);
  return done(fx);
}

function twinPair(name: string, bHeightMm: number, withDoors: boolean): CorpusEntry {
  const fx = start(name, [rect("A", 5000, 4000, 0, 0), rect("B", 5000, 4000, 5150, 0, bHeightMm)]);
  const aEast = wallOnX(fx, "A", 5000);
  const bWest = wallOnX(fx, "B", 5150);
  if (withDoors) {
    const leaf = { hingeAtStart: true, swingsToLeft: false };
    const doorA: DoorWallObject = {
      ...door("tf-door-a", aEast, 2000),
      leaf,
      connectsToObjectId: "tf-door-b"
    };
    const mirroredX = mirrorOpeningXMm(fx.project, aEast, bWest, 2000);
    if (mirroredX === null) throw new Error("corpus: mirrorOpeningXMm returned null");
    const doorB: DoorWallObject = {
      ...door("tf-door-b", bWest, mirroredX),
      leaf: mirrorDoorLeaf(leaf),
      connectsToObjectId: "tf-door-a"
    };
    fx.addWall(doorA);
    fx.addWall(doorB);
    const bNorth = wallBetween(fx, "B", { xMm: 5150, yMm: 0 }, { xMm: 10150, yMm: 0 });
    const bSouth = wallBetween(fx, "B", { xMm: 10150, yMm: 4000 }, { xMm: 5150, yMm: 4000 });
    fx.hang("tf-art-bn", bNorth, 300);
    fx.hang("tf-art-bs", bSouth, 300);
    fx.project.referenceMeasurements = [
      ...(fx.project.referenceMeasurements ?? []),
      {
        id: "tf-m-elev",
        kind: "elevation",
        wallId: bWest,
        visible: true,
        locked: false,
        start: { xMm: 500, yMm: 500 },
        end: { xMm: 1500, yMm: 500 }
      }
    ];
  } else {
    addReciprocalDoors(fx, name, aEast, bWest);
  }
  fx.hang(`${name}-art-a`, aEast, 700);
  fx.hang(`${name}-art-b`, bWest, 700);
  return done(fx);
}

function fixtureTwinsPartial(): CorpusEntry {
  const fx = start("twins-partial", [rect("A", 5000, 6000, 0, 0), rect("B", 4000, 3000, 5150, 1000)]);
  const aEast = wallOnX(fx, "A", 5000);
  const bWest = wallOnX(fx, "B", 5150);
  fx.hang("tp-art-a", aEast, 3000);
  fx.hang("tp-art-b", bWest, 1500);
  addReciprocalDoors(fx, "tp", aEast, bWest);
  return done(fx);
}

function fixtureTwinsAmbiguous(): CorpusEntry {
  const fx = start("twins-ambiguous", [
    rect("A", 5000, 4000, 0, 0),
    rect("B", 5000, 2000, 5150, 0),
    rect("C", 5000, 2000, 5150, 2000)
  ]);
  const aEast = wallOnX(fx, "A", 5000);
  fx.hang("ta-art-a", aEast, 1000);
  addReciprocalDoors(fx, "ta", aEast, wallOnX(fx, "B", 5150));
  return done(fx);
}

function fixtureTwinsSplayed(): CorpusEntry {
  const skew = 5150 + 4000 * Math.tan((1 * Math.PI) / 180);
  const fx = start("twins-splayed", [
    rect("A", 5000, 4000, 0, 0),
    poly("B", [
      [5150, 0],
      [10150, 0],
      [10150, 4000],
      [skew, 4000]
    ])
  ]);
  const aEast = wallOnX(fx, "A", 5000);
  const bWest = wallBetween(fx, "B", { xMm: skew, yMm: 4000 }, { xMm: 5150, yMm: 0 });
  fx.hang("ts-art-a", aEast, 1000);
  fx.hang("ts-art-b", bWest, 1000);
  addReciprocalDoors(fx, "ts", aEast, bWest);
  return done(fx);
}

function fixtureTwinsOblique(): CorpusEntry {
  const fx = start("twins-oblique-neighbour", [
    rect("A", 5000, 4000, 0, 0),
    poly("B", [
      [5150, 0],
      [10150, -1000],
      [10150, 4000],
      [5150, 4000]
    ])
  ]);
  const bWest = wallBetween(fx, "B", { xMm: 5150, yMm: 4000 }, { xMm: 5150, yMm: 0 });
  fx.hang("to-art-west", bWest, 1000);
  addReciprocalDoors(fx, "to", wallOnX(fx, "A", 5000), bWest);
  fx.hang(
    "to-art-south",
    wallBetween(fx, "B", { xMm: 5150, yMm: 0 }, { xMm: 10150, yMm: -1000 }),
    1000
  );
  return done(fx);
}

function fixtureTwinsGrid(): CorpusEntry {
  const fx = start("twins-grid-2x2", [
    rect("A", 5000, 4000, 0, 0),
    rect("B", 5000, 4000, 5150, 0),
    rect("C", 5000, 4000, 0, 4150),
    rect("D", 5000, 4000, 5150, 4150)
  ]);
  for (const id of ["A", "B", "C", "D"]) {
    fx.hang(`grid-art-${id.toLowerCase()}`, walls(fx, id)[0].id, 1000);
  }
  return done(fx);
}

function fixtureOverlapping(): CorpusEntry {
  const fx = start("overlapping-rooms", [rect("A", 6000, 4000, 0, 0), rect("B", 4000, 4000, 4000, 2000)]);
  fx.hang("ov-art-1", walls(fx, "A")[0].id, 1000);
  return done(fx);
}

function fixtureCrossing(): CorpusEntry {
  const fx = start("crossing-rooms", [rect("A", 6000, 4000, 0, 0), rect("B", 2000, 6000, 2000, -1000)]);
  fx.hang("cr-art-1", walls(fx, "A")[0].id, 1000);
  return done(fx);
}

function fixtureShelf(): CorpusEntry {
  const fx = start("shelf", [rect("A", 6000, 4000, 0, 0)]);
  const wallId = walls(fx, "A")[0].id;
  fx.addWall({
    id: "shelf-1",
    kind: "shelf",
    wallId,
    xMm: 2000,
    yMm: 1000,
    widthMm: 1200,
    heightMm: 40,
    depthMm: 250
  });
  const y = 1000 + 20 + 200;
  fx.hang("shelf-art-1", wallId, 1700, 300, 400, y);
  fx.hang("shelf-art-2", wallId, 2300, 300, 400, y);
  return done(fx);
}

function fixtureWallCase(): CorpusEntry {
  const fx = start("wall-case", [rect("A", 6000, 4000, 0, 0)]);
  fx.addWall({
    id: "case-1",
    kind: "case",
    wallId: walls(fx, "A")[1].id,
    xMm: 2000,
    yMm: 1200,
    widthMm: 1000,
    heightMm: 600,
    depthMm: 300
  });
  return done(fx);
}

function fixtureSupport(): CorpusEntry {
  const fx = start("support", [rect("A", 6000, 4000, 0, 0)]);
  fx.addFloor({
    id: "sup-1",
    kind: "support",
    supportKind: "pedestal",
    xMm: 3000,
    yMm: 2000,
    widthMm: 500,
    depthMm: 500,
    heightMm: 900,
    rotationDeg: 0,
    wallYMm: 0
  });
  fx.addArtwork(artwork("sup-art", 300, 300));
  fx.addFloor(floorArtwork("sup-art", 3000, 2000, 300, 300, 400, { baseHeightMm: 900 }));
  return done(fx);
}

function fixtureMeasurements(): CorpusEntry {
  const fx = start("measurements", [rect("A", 6000, 4000, 0, 0)]);
  const measurements: ReferenceMeasurement[] = [
    {
      id: "m-plan",
      kind: "plan",
      visible: true,
      locked: false,
      start: { xMm: 500, yMm: 500 },
      end: { xMm: 5500, yMm: 500 }
    },
    {
      id: "m-elev",
      kind: "elevation",
      wallId: walls(fx, "A")[0].id,
      visible: true,
      locked: false,
      start: { xMm: 1000, yMm: 500 },
      end: { xMm: 3000, yMm: 500 }
    }
  ];
  fx.project.referenceMeasurements = measurements;
  return done(fx);
}

function fixtureSavedView(): CorpusEntry {
  const fx = start("saved-view", [rect("A", 6000, 4000, 0, 0)]);
  const view: SavedView = {
    id: "sv-1",
    ordinal: 0,
    title: "Entry",
    roomId: "A",
    pose: { position: { x: 1, y: 1.6, z: 1 }, target: { x: 3, y: 1.4, z: 2 } },
    createdAt: STAMP
  };
  fx.project.savedViews = [view];
  return done(fx);
}

function fixtureBenchmark(): CorpusEntry {
  return {
    name: "benchmark",
    project: rendererBenchmarkProject,
    artworks: rendererBenchmarkArtworks
  };
}

function fixtureSample(): CorpusEntry {
  const project = createSampleProject();
  project.id = "corpus-sample";
  project.createdAt = STAMP;
  project.updatedAt = STAMP;
  return { name: "sample", project, artworks: [] };
}

export const wallModelCorpus: CorpusEntry[] = [
  fixtureRect(),
  fixtureLRoom(),
  fixtureSplit(),
  fixturePartitions(),
  fixtureOpenWall(),
  twinPair("twins-full", 3000, true),
  fixtureTwinsPartial(),
  twinPair("twins-unequal-height", 3500, false),
  fixtureTwinsAmbiguous(),
  fixtureTwinsSplayed(),
  fixtureTwinsOblique(),
  fixtureTwinsGrid(),
  fixtureOverlapping(),
  fixtureCrossing(),
  fixtureShelf(),
  fixtureWallCase(),
  fixtureSupport(),
  fixtureMeasurements(),
  fixtureSavedView(),
  fixtureBenchmark(),
  fixtureSample()
];
