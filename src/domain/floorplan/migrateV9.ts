import { signedAreaMm2, type Point } from "../geometry/polygon";
import type { Floor } from "../project";
import type { PlanRoom, PlanVertex, PlanWall, FloorPlan } from "./types";
import { findInteriorPoint, interiorPoint } from "./interiorPoint";

// Flattens the legacy room-local floor into one shared vertex/wall graph.
// Rooms stay independent components; vertex ids that collide across rooms are
// renamed so walls never accidentally join.
export function migrateFloorV8ToV9(floor: Floor): { floor: FloorPlan; reIdVertexCount: number } {
  const vertices: PlanVertex[] = [];
  const walls: PlanWall[] = [];
  const rooms: PlanRoom[] = [];
  const usedIds = new Set<string>();
  let reIdVertexCount = 0;

  const uniqueVertexId = (base: string): string => {
    let id = base;
    let k = 2;
    while (usedIds.has(id)) {
      id = `${base}-${k}`;
      k += 1;
    }
    usedIds.add(id);
    return id;
  };

  // Room polygons in floor coordinates, from the wall loop (not the vertices
  // array order, which carries no winding).
  const polygons: Point[][] = floor.rooms.map((placement) => {
    const byId = new Map(placement.room.vertices.map((v) => [v.id, v]));
    const points: Point[] = [];
    for (const w of placement.room.walls) {
      const v = byId.get(w.startVertexId);
      if (v) {
        points.push({ xMm: v.xMm + placement.offsetXMm, yMm: v.yMm + placement.offsetYMm });
      }
    }
    return points;
  });

  floor.rooms.forEach((p, roomIndex) => {
    const r = p.room;
    // Rooms the app creates are CCW, so their interior is side a and the body
    // goes outward on side b. A legacy CW room (still drawable: scene3d
    // normalises it) has its interior on side b instead, so it keeps its walls'
    // direction — and every wall-local x — and flips which side is which.
    const interiorSide = signedAreaMm2(polygons[roomIndex]) >= 0 ? "a" : "b";
    const renames = new Map<string, string>();
    for (const v of r.vertices) {
      let id = v.id;
      if (usedIds.has(id)) {
        id = uniqueVertexId(`${v.id}-${r.id}`);
        renames.set(v.id, id);
        reIdVertexCount += 1;
      } else {
        usedIds.add(id);
      }
      vertices.push({ id, xMm: v.xMm + p.offsetXMm, yMm: v.yMm + p.offsetYMm });
    }

    for (const w of r.walls) {
      const wall: PlanWall = {
        id: w.id,
        name: w.name,
        // D12: the interior face's name, so a later shared wall keeps both names.
        sideNames: interiorSide === "a" ? { a: w.name } : { b: w.name },
        startVertexId: renames.get(w.startVertexId) ?? w.startVertexId,
        endVertexId: renames.get(w.endVertexId) ?? w.endVertexId,
        heightMm: w.heightMm,
        thicknessMm: 0,
        bodySide: interiorSide === "a" ? "b" : "a"
      };
      if (w.isOpenSide === true) wall.isOpenSide = true;
      if (w.defaultCenterlineHeightMm !== undefined) {
        wall.defaultCenterlineHeightMm = w.defaultCenterlineHeightMm;
      }
      walls.push(wall);
    }

    for (const fw of r.freestandingWalls) {
      const startBase = `${fw.id}-start`;
      const endBase = `${fw.id}-end`;
      const startId = uniqueVertexId(startBase);
      const endId = uniqueVertexId(endBase);
      if (startId !== startBase) reIdVertexCount += 1;
      if (endId !== endBase) reIdVertexCount += 1;
      vertices.push({
        id: startId,
        xMm: fw.startXMm + p.offsetXMm,
        yMm: fw.startYMm + p.offsetYMm
      });
      vertices.push({ id: endId, xMm: fw.endXMm + p.offsetXMm, yMm: fw.endYMm + p.offsetYMm });
      const wall: PlanWall = {
        id: fw.id,
        name: fw.name,
        startVertexId: startId,
        endVertexId: endId,
        heightMm: fw.heightMm,
        thicknessMm: fw.thicknessMm
      };
      if (fw.defaultCenterlineHeightMm !== undefined) {
        wall.defaultCenterlineHeightMm = fw.defaultCenterlineHeightMm;
      }
      walls.push(wall);
    }

    rooms.push({
      id: r.id,
      name: r.name,
      heightMm: r.heightMm,
      anchor: { xMm: 0, yMm: 0 }
    });
  });

  legacyAnchors(polygons).forEach((anchor, i) => {
    rooms[i].anchor = anchor;
  });

  return { floor: { vertices, walls, rooms }, reIdVertexCount };
}

// One anchor per legacy room polygon (floor space, wall-loop order). Anchors
// avoid other rooms where possible: legacy rooms may overlap or cross, and a
// room claims the SMALLEST face holding its anchor, so an anchor in an overlap
// would claim the other room's face. Exclude rooms no larger than this one
// first, then strictly smaller ones, then nothing.
export function legacyAnchors(polygons: Point[][]): Point[] {
  const areas = polygons.map((poly) => Math.abs(signedAreaMm2(poly)));
  return polygons.map((polygon, i) => {
    const others = (keep: (area: number) => boolean) =>
      polygons.filter((_, j) => j !== i && keep(areas[j]));
    const tiers = [others((a) => a <= areas[i]), others((a) => a < areas[i]), []];
    for (const tier of tiers) {
      const point = findInteriorPoint(polygon, tier);
      if (point) return point;
    }
    return interiorPoint(polygon);
  });
}
