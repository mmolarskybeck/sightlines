// Room-relative face names (plan D12): what a curator calls each face of each wall.
import { deriveFaces, type PlanFace } from "./faces";
import { faceOfPoint } from "./reconcileRooms";
import { surfaceId } from "./surfaceId";
import type { FloorPlan, PlanRoom, WallSide } from "./types";

const COMPASS: Array<{ x: number; y: number; name: string }> = [
  { x: 0, y: 1, name: "North wall" },
  { x: -1, y: 0, name: "East wall" },
  { x: 0, y: -1, name: "South wall" },
  { x: 1, y: 0, name: "West wall" }
];

export function surfaceLabels(floor: FloorPlan): Map<string, string> {
  const ff = deriveFaces(floor);
  const vertexById = new Map(floor.vertices.map((v) => [v.id, v]));
  const roomByFaceId = new Map<string, PlanRoom>();
  for (const room of floor.rooms) {
    const f = faceOfPoint(ff, room.anchor);
    if (f && !roomByFaceId.has(f.id)) roomByFaceId.set(f.id, room);
  }
  const faceOfHalfEdge = new Map<string, PlanFace>();
  for (const face of ff.faces) {
    for (const h of face.halfEdges) faceOfHalfEdge.set(surfaceId(h.wallId, h.side), face);
  }
  const roomOf = (wallId: string, side: WallSide): PlanRoom | null => {
    const face = faceOfHalfEdge.get(surfaceId(wallId, side));
    return face ? (roomByFaceId.get(face.id) ?? null) : null;
  };

  const frameOf = (wallId: string) => {
    const wall = floor.walls.find((w) => w.id === wallId);
    const a = wall && vertexById.get(wall.startVertexId);
    const b = wall && vertexById.get(wall.endVertexId);
    if (!a || !b) return null;
    const len = Math.hypot(b.xMm - a.xMm, b.yMm - a.yMm);
    if (len === 0) return null;
    return { ux: (b.xMm - a.xMm) / len, uy: (b.yMm - a.yMm) / len };
  };
  const compassDefault = (wallId: string, side: WallSide): string => {
    const u = frameOf(wallId) as { ux: number; uy: number };
    // Inward normal of side a is n = (-u.y, u.x); side b is the opposite.
    const sign = side === "a" ? 1 : -1;
    const nx = -u.uy * sign;
    const ny = u.ux * sign;
    let best = COMPASS[0];
    let bestDot = -Infinity;
    for (const c of COMPASS) {
      const dot = nx * c.x + ny * c.y;
      if (dot > bestDot) {
        bestDot = dot;
        best = c;
      }
    }
    return best.name;
  };

  // Per-room stored names, then numbered defaults in each room's face cycle order.
  const roomLabels = new Map<string, string>();
  const usedByRoom = new Map<PlanRoom, Set<string>>();
  const storedName = (wallId: string, side: WallSide): string | undefined =>
    floor.walls.find((w) => w.id === wallId)?.sideNames?.[side];
  for (const [faceId, room] of roomByFaceId) {
    const face = ff.faces.find((f) => f.id === faceId) as PlanFace;
    const used = usedByRoom.get(room) ?? new Set<string>();
    usedByRoom.set(room, used);
    for (const h of face.halfEdges) {
      const stored = storedName(h.wallId, h.side);
      if (stored !== undefined) used.add(stored);
    }
  }
  for (const [faceId, room] of roomByFaceId) {
    const face = ff.faces.find((f) => f.id === faceId) as PlanFace;
    const used = usedByRoom.get(room) as Set<string>;
    for (const h of face.halfEdges) {
      const wall = floor.walls.find((w) => w.id === h.wallId);
      if (!wall || wall.isOpenSide || !frameOf(wall.id)) continue;
      // Partitions inside the room get "Side A/B" names and take no compass number.
      if (roomOf(wall.id, "a") === roomOf(wall.id, "b")) continue;
      const key = surfaceId(h.wallId, h.side);
      const stored = storedName(h.wallId, h.side);
      if (stored !== undefined) {
        roomLabels.set(key, stored);
        continue;
      }
      const base = compassDefault(h.wallId, h.side);
      let name = base;
      for (let n = 2; used.has(name); n += 1) name = `${base} ${n}`;
      used.add(name);
      roomLabels.set(key, name);
    }
  }

  const labels = new Map<string, string>();
  for (const wall of floor.walls) {
    if (wall.isOpenSide || !frameOf(wall.id)) continue;
    const roomA = roomOf(wall.id, "a");
    const roomB = roomOf(wall.id, "b");
    if (roomA === roomB) {
      labels.set(surfaceId(wall.id, "a"), `${wall.name} · Side A`);
      labels.set(surfaceId(wall.id, "b"), `${wall.name} · Side B`);
      continue;
    }
    const own = (side: WallSide) => roomLabels.get(surfaceId(wall.id, side)) as string;
    if (roomA) labels.set(surfaceId(wall.id, "a"), own("a"));
    if (roomB) labels.set(surfaceId(wall.id, "b"), own("b"));
    if (!roomA && roomB) {
      labels.set(surfaceId(wall.id, "a"), `${own("b")} (outside ${roomB.name})`);
    }
    if (!roomB && roomA) {
      labels.set(surfaceId(wall.id, "b"), `${own("a")} (outside ${roomA.name})`);
    }
  }
  return labels;
}
