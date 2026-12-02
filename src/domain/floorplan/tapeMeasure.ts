// Tape-measure readout over the wall-centric floor: what a curator would read
// off a physical wall for every wall object. Used to prove that migrations and
// twin merges leave every object where it was (plan §3).
import type { Point } from "../geometry/polygon";
import type { ReferenceMeasurement, WallObject } from "../project";
import { deriveFaces, isPointInFace, type PlanFace } from "./faces";
import { parseSurfaceId, surfaceId } from "./surfaceId";
import { surfaceLabels } from "./surfaceLabels";
import { deriveSurfaces } from "./surfaces";
import type { FloorDoc, FloorPlan, WallSide } from "./types";
import { wallFrame } from "./wallFrame";

export type TapeMeasureEntry = {
  objectId: string;
  kind: string;
  roomName: string;
  surfaceName: string;
  surfaceLengthMm: number;
  surfaceHeightMm: number;
  leftEdgeFromUsableStartMm: number;
  bottomMm: number;
  centerFloorMm: { xMm: number; yMm: number };
};

// A bare id on anything but a door or window means side a (the legacy spelling).
function normalizeId(id: string, kind: string): string {
  if (kind === "door" || kind === "window") return id;
  return parseSurfaceId(id).side === null ? `${id}#a` : id;
}

export function normalizeSurfaceIds(doc: FloorDoc): FloorDoc {
  const wallObjects = doc.wallObjects.map((o) => {
    const wallId = normalizeId(o.wallId, o.kind);
    return wallId === o.wallId ? o : ({ ...o, wallId } as WallObject);
  });
  const referenceMeasurements = doc.referenceMeasurements.map((m): ReferenceMeasurement => {
    if (m.kind !== "elevation") return m;
    const wallId = normalizeId(m.wallId, "elevation");
    return wallId === m.wallId ? m : { ...m, wallId };
  });
  return { ...doc, wallObjects, referenceMeasurements };
}

type RoomResolver = (wallId: string, side: WallSide) => string;

function smallestFaceAt(point: Point, faces: PlanFace[], all: ReturnType<typeof deriveFaces>) {
  let best: PlanFace | null = null;
  for (const face of faces) {
    if (!isPointInFace(point, face, all)) continue;
    if (!best || face.areaMm2 < best.areaMm2) best = face;
  }
  return best;
}

// Room-of-surface lookup shared by the tape measure and the twin merge:
// rooms are matched to faces by their anchor, never stored.
export function makeRoomResolver(floor: FloorPlan): {
  roomIndexOfSurface: (wallId: string, side: WallSide) => number;
  roomName: RoomResolver;
} {
  const all = deriveFaces(floor);
  const roomIndexByFace = new Map<string, number>();
  floor.rooms.forEach((room, index) => {
    const face = smallestFaceAt(room.anchor, all.faces, all);
    if (face && !roomIndexByFace.has(face.id)) roomIndexByFace.set(face.id, index);
  });

  const faceOfSurface = (wallId: string, side: WallSide): PlanFace | undefined =>
    all.faces.find((f) => f.halfEdges.some((h) => h.wallId === wallId && h.side === side));

  const roomIndexOfSurface = (wallId: string, side: WallSide): number => {
    const face = faceOfSurface(wallId, side);
    return face ? (roomIndexByFace.get(face.id) ?? -1) : -1;
  };

  const roomName: RoomResolver = (wallId, side) => {
    const direct = roomIndexOfSurface(wallId, side);
    if (direct >= 0) return floor.rooms[direct].name;
    // A wall in some bounded face keeps its own sides: a side with no roomed face has no room.
    if (faceOfSurface(wallId, "a") || faceOfSurface(wallId, "b")) return "";
    const frame = wallFrame(floor, wallId);
    const mid = {
      xMm: (frame.start.xMm + frame.end.xMm) / 2,
      yMm: (frame.start.yMm + frame.end.yMm) / 2
    };
    const face = smallestFaceAt(mid, all.faces, all);
    const index = face ? roomIndexByFace.get(face.id) : undefined;
    return index === undefined ? "" : floor.rooms[index].name;
  };

  return { roomIndexOfSurface, roomName };
}

export function floorTapeMeasure(doc: FloorDoc): TapeMeasureEntry[] {
  const floor = doc.floor;
  const surfaces = deriveSurfaces(floor);
  const resolver = makeRoomResolver(floor);
  const labels = surfaceLabels(floor);
  const entries: TapeMeasureEntry[] = [];

  for (const o of doc.wallObjects) {
    const { wallId, side } = parseSurfaceId(o.wallId);
    const wall = floor.walls.find((w) => w.id === wallId);
    if (!wall) continue;
    const s: WallSide = side ?? "a";
    const surface = surfaces.find((candidate) => candidate.id === surfaceId(wallId, s));
    if (!surface) continue;
    const frame = wallFrame(floor, wallId);
    const L = frame.lengthMm;
    const xRef = s === "a" ? o.xMm : L - o.xMm;
    const usableStartFace = s === "a" ? surface.usableStartRefMm : L - surface.usableEndRefMm;
    entries.push({
      objectId: o.id,
      kind: o.kind,
      roomName: resolver.roomName(wallId, s),
      surfaceName: labels.get(surfaceId(wallId, s)) ?? wall.name,
      surfaceLengthMm: surface.usableLengthMm,
      surfaceHeightMm: surface.heightMm,
      leftEdgeFromUsableStartMm: o.xMm - o.widthMm / 2 - usableStartFace,
      bottomMm: o.yMm - o.heightMm / 2,
      centerFloorMm: {
        xMm: surface.faceStart.xMm + frame.u.xMm * xRef,
        yMm: surface.faceStart.yMm + frame.u.yMm * xRef
      }
    });
  }

  return entries.sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0));
}
