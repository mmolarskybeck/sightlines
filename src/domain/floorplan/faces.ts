import {
  isPointInPolygon,
  segmentsIntersect,
  signedAreaMm2,
  type Point
} from "../geometry/polygon";
import type { FloorPlan, WallSide } from "./types";

export type HalfEdgeRef = { wallId: string; side: WallSide };

export type PlanFace = {
  id: string; // sorted `${wallId}#${side}` keys joined with "|"
  componentId: string;
  halfEdges: HalfEdgeRef[]; // cycle order
  polygon: Point[]; // origin point of each half-edge, cycle order
  areaMm2: number; // positive
  holeComponentIds: string[]; // sorted
};

export type FloorFaces = {
  faces: PlanFace[];
  outerPolygonByComponent: Record<string, Point[]>;
};

type HalfEdge = {
  key: string;
  wallId: string;
  side: WallSide;
  fromId: string;
  toId: string;
  from: Point;
  angle: number;
  twinKey: string;
};

const MIN_FACE_AREA_MM2 = 1e-6;

export function componentIdByWallId(floor: FloorPlan): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) as string;
    parent.set(id, root);
    return root;
  };
  const union = (a: string, b: string) => {
    parent.set(find(a), find(b));
  };
  // Nodes are vertex ids; walls join their two endpoints.
  for (const wall of floor.walls) {
    for (const id of [wall.startVertexId, wall.endVertexId]) {
      if (!parent.has(id)) parent.set(id, id);
    }
    union(wall.startVertexId, wall.endVertexId);
  }
  const smallest = new Map<string, string>();
  for (const wall of floor.walls) {
    const root = find(wall.startVertexId);
    const current = smallest.get(root);
    if (current === undefined || wall.id < current) smallest.set(root, wall.id);
  }
  const result = new Map<string, string>();
  for (const wall of floor.walls) {
    result.set(wall.id, smallest.get(find(wall.startVertexId)) as string);
  }
  return result;
}

export function deriveFaces(floor: FloorPlan): FloorFaces {
  const componentOf = componentIdByWallId(floor);
  const pointById = new Map<string, Point>();
  for (const v of floor.vertices) pointById.set(v.id, { xMm: v.xMm, yMm: v.yMm });

  const halfEdges = new Map<string, HalfEdge>();
  const outgoing = new Map<string, HalfEdge[]>();
  const addHalfEdge = (wallId: string, side: WallSide, fromId: string, toId: string) => {
    const from = pointById.get(fromId) as Point;
    const to = pointById.get(toId) as Point;
    const h: HalfEdge = {
      key: `${wallId}#${side}`,
      wallId,
      side,
      fromId,
      toId,
      from,
      angle: Math.atan2(to.yMm - from.yMm, to.xMm - from.xMm),
      twinKey: `${wallId}#${side === "a" ? "b" : "a"}`
    };
    halfEdges.set(h.key, h);
    const list = outgoing.get(fromId) ?? [];
    list.push(h);
    outgoing.set(fromId, list);
  };

  for (const wall of floor.walls) {
    const s = pointById.get(wall.startVertexId);
    const e = pointById.get(wall.endVertexId);
    if (!s || !e || (s.xMm === e.xMm && s.yMm === e.yMm)) continue;
    addHalfEdge(wall.id, "a", wall.startVertexId, wall.endVertexId);
    addHalfEdge(wall.id, "b", wall.endVertexId, wall.startVertexId);
  }
  for (const list of outgoing.values()) list.sort((p, q) => p.angle - q.angle);

  const next = (h: HalfEdge): HalfEdge => {
    const list = outgoing.get(h.toId) as HalfEdge[];
    const i = list.findIndex((x) => x.key === h.twinKey);
    return list[(i - 1 + list.length) % list.length];
  };

  const faces: PlanFace[] = [];
  const outerPolygonByComponent: Record<string, Point[]> = {};
  // Most negative area wins: a component's true outer cycle encloses the most.
  const outerAreaByComponent: Record<string, number> = {};
  const visited = new Set<string>();
  for (const start of halfEdges.values()) {
    if (visited.has(start.key)) continue;
    const cycle: HalfEdge[] = [];
    let h = start;
    while (!visited.has(h.key)) {
      visited.add(h.key);
      cycle.push(h);
      h = next(h);
    }
    const polygon = cycle.map((x) => x.from);
    const componentId = componentOf.get(start.wallId) as string;
    const areaMm2 = signedAreaMm2(polygon);
    if (areaMm2 > MIN_FACE_AREA_MM2) {
      faces.push({
        id: cycle.map((x) => x.key).sort().join("|"),
        componentId,
        halfEdges: cycle.map((x) => ({ wallId: x.wallId, side: x.side })),
        polygon,
        areaMm2,
        holeComponentIds: []
      });
    } else {
      const stored = outerAreaByComponent[componentId];
      if (stored === undefined || areaMm2 < stored) {
        outerPolygonByComponent[componentId] = polygon;
        outerAreaByComponent[componentId] = areaMm2;
      }
    }
  }

  assignHoles(floor, faces, componentOf, pointById);
  faces.sort((p, q) => (p.id < q.id ? -1 : p.id > q.id ? 1 : 0));
  return { faces, outerPolygonByComponent };
}

// A component nested wholly inside another component's face (no crossings) is a
// hole of the smallest such face; crossing components stay independent faces.
function assignHoles(
  floor: FloorPlan,
  faces: PlanFace[],
  componentOf: Map<string, string>,
  pointById: Map<string, Point>
) {
  const wallsByComponent = new Map<string, Array<[Point, Point]>>();
  for (const wall of floor.walls) {
    const s = pointById.get(wall.startVertexId);
    const e = pointById.get(wall.endVertexId);
    if (!s || !e) continue;
    const id = componentOf.get(wall.id) as string;
    const list = wallsByComponent.get(id) ?? [];
    list.push([s, e]);
    wallsByComponent.set(id, list);
  }

  for (const [componentId, segments] of wallsByComponent) {
    let best: PlanFace | null = null;
    for (const face of faces) {
      if (face.componentId === componentId) continue;
      if (best && face.areaMm2 >= best.areaMm2) continue;
      const allInside = segments.every(
        ([s, e]) => isPointInPolygon(s, face.polygon) && isPointInPolygon(e, face.polygon)
      );
      if (!allInside) continue;
      const crosses = segments.some(([s, e]) =>
        face.polygon.some((p, i) =>
          segmentsIntersect(s, e, p, face.polygon[(i + 1) % face.polygon.length])
        )
      );
      if (!crosses) best = face;
    }
    if (best) best.holeComponentIds.push(componentId);
  }
  for (const face of faces) face.holeComponentIds.sort();
}

export function isPointInFace(point: Point, face: PlanFace, floorFaces: FloorFaces): boolean {
  if (!isPointInPolygon(point, face.polygon)) return false;
  return !face.holeComponentIds.some((h) => {
    const outer = floorFaces.outerPolygonByComponent[h];
    // Single-wall partitions stay holes for membership but never exclude area.
    if (outer === undefined || outer.length < 3 || Math.abs(signedAreaMm2(outer)) < 1) {
      return false;
    }
    return isPointInPolygon(point, outer);
  });
}
