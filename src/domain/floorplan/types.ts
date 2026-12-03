// Canonical wall-centric floor model (docs/wall-model-plan.md §3). Not yet
// wired into Project — Phase 1 builds and tests the pure domain against these
// types; Phase 2 makes them the stored shape (schema v9). Names carry a Plan
// prefix only to avoid colliding with the legacy Floor/Wall/Room in
// domain/project.ts; Phase 3 renames them when the legacy types are deleted.
import type { Point } from "../geometry/polygon";
import type { ReferenceMeasurement, WallObject } from "../project";

export type PlanVertex = {
  id: string;
  xMm: number;
  yMm: number;
};

export type WallSide = "a" | "b";

export type PlanWall = {
  id: string;
  name: string;
  // The reference line. Side a is LEFT of start -> end, side b is right.
  startVertexId: string;
  endVertexId: string;
  heightMm: number;
  // >= 0. 0 is a hairline (every legacy perimeter wall migrates as 0).
  thicknessMm: number;
  // Which side of the reference line the body occupies; absent = centered.
  // Room walls reference their INTERIOR face, so their body is outward.
  bodySide?: WallSide;
  // Virtual boundary: bounds rooms, has no body and no surfaces.
  isOpenSide?: true;
  defaultCenterlineHeightMm?: number;
  // Per-side names for a wall shared by two rooms; absent side = `name`.
  sideNames?: { a?: string; b?: string };
};

export type PlanRoom = {
  id: string;
  name: string;
  heightMm: number;
  // A point inside the room's derived face; boundaries are never stored.
  anchor: Point;
};

export type FloorPlan = {
  vertices: PlanVertex[];
  walls: PlanWall[];
  rooms: PlanRoom[];
};

// Two points closer than this are the same node; a point this close to a
// line lies on it.
export const NODE_EPSILON_MM = 0.5;

// Enclosed areas smaller than this are never auto-roomed (plan §4).
export const MIN_AUTO_ROOM_AREA_MM2 = 1_000_000;

// The slice of a project the floorplan edits read and write. Wall objects
// (doors and windows included) and elevation measurements reference a face:
// `surfaceId(W, side)`, the bare id for side a and `W#b` for side b (plan §3).
export type FloorDoc = {
  floor: FloorPlan;
  wallObjects: WallObject[];
  referenceMeasurements: ReferenceMeasurement[];
};
