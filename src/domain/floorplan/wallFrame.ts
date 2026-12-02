// A wall's reference frame and the two coordinate rules every floorplan edit
// shares (plan Appendix A notation). One home so split, join and the tape
// measure cannot disagree about which way a face's x runs.
import type { Point } from "../geometry/polygon";
import type { FloorPlan, PlanWall, WallSide } from "./types";

export type WallFrame = {
  wall: PlanWall;
  start: Point; // S
  end: Point; // E
  lengthMm: number; // L
  u: Point; // unit S -> E
  n: Point; // unit left normal (side a)
};

export function wallFrame(floor: FloorPlan, wallId: string): WallFrame {
  const wall = floor.walls.find((candidate) => candidate.id === wallId);
  if (!wall) throw new Error(`Wall ${wallId} not found.`);
  const start = floor.vertices.find((vertex) => vertex.id === wall.startVertexId);
  const end = floor.vertices.find((vertex) => vertex.id === wall.endVertexId);
  if (!start || !end) throw new Error(`Wall ${wallId} references a missing vertex.`);
  const dx = end.xMm - start.xMm;
  const dy = end.yMm - start.yMm;
  const lengthMm = Math.hypot(dx, dy);
  if (lengthMm === 0) throw new Error(`Wall ${wallId} has zero length.`);
  const u = { xMm: dx / lengthMm, yMm: dy / lengthMm };
  return {
    wall,
    start: { xMm: start.xMm, yMm: start.yMm },
    end: { xMm: end.xMm, yMm: end.yMm },
    lengthMm,
    u,
    n: { xMm: -u.yMm, yMm: u.xMm }
  };
}

// A face's x origin and direction: side a runs from S along u, side b from E
// along -u (x_b = L - x_ref).
export function faceOrigin(frame: WallFrame, side: WallSide): { origin: Point; direction: Point } {
  return side === "a"
    ? { origin: frame.start, direction: frame.u }
    : { origin: frame.end, direction: { xMm: -frame.u.xMm, yMm: -frame.u.yMm } };
}

// Origin-shift rule: when a face's origin moves from `from` to `to` along an
// unchanged direction, x' = x + dot(from - to, direction) keeps the object's
// floor position.
export function shiftFaceX(xMm: number, from: Point, to: Point, direction: Point): number {
  return xMm + (from.xMm - to.xMm) * direction.xMm + (from.yMm - to.yMm) * direction.yMm;
}
