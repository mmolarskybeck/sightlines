// Removes a vertex that joins exactly two walls; the first-stored wall keeps its id and direction.
// Objects and elevation measurements are reprojected by floor position onto the same physical face
// (no leaf mirroring: a face's x direction is unchanged when its side spelling flips).
import type { Point } from "../geometry/polygon";
import { dot } from "../geometry/vector";
import type { ReferenceMeasurement } from "../project";
import { parseSurfaceId, surfaceId, toFaceX, toRefX } from "./surfaceId";
import type { FloorDoc, PlanWall, WallSide } from "./types";
import { wallFrame } from "./wallFrame";

export type MergeWallsResult = { doc: FloorDoc; keptWallId: string; removedWallId: string };

export function mergeWallsAtVertex(doc: FloorDoc, vertexId: string): MergeWallsResult {
  const touching = doc.floor.walls.filter((w) => w.startVertexId === vertexId || w.endVertexId === vertexId);
  if (touching.length > 2) throw new Error("That corner joins more than two walls.");
  if (touching.length < 2) throw new Error("That point is not a corner between two walls.");
  const K = touching[0];
  const O = touching[1];
  const agree = (K.endVertexId === vertexId) === (O.startVertexId === vertexId);
  const flip = (s: WallSide): WallSide => (s === "a" ? "b" : "a");

  const oBody = agree || O.bodySide === undefined ? O.bodySide : flip(O.bodySide);
  // A hairline has no body, so its body side means nothing.
  if (K.thicknessMm !== O.thicknessMm || (K.thicknessMm > 0 && K.bodySide !== oBody)) {
    throw new Error("Those two walls have different thicknesses, so the corner between them can’t be removed.");
  }

  const fK = wallFrame(doc.floor, K.id);
  const fO = wallFrame(doc.floor, O.id);
  const oFar = O.startVertexId === vertexId ? O.endVertexId : O.startVertexId;
  const kFar = K.startVertexId === vertexId ? K.endVertexId : K.startVertexId;
  if (
    doc.floor.walls.some(
      (w) =>
        (w.startVertexId === kFar && w.endVertexId === oFar) ||
        (w.startVertexId === oFar && w.endVertexId === kFar)
    )
  ) {
    throw new Error("Removing that corner would lay one wall over another.");
  }

  const { isOpenSide: _open, ...kRest } = K;
  const merged: PlanWall =
    K.endVertexId === vertexId ? { ...kRest, endVertexId: oFar } : { ...kRest, startVertexId: oFar };
  if (K.isOpenSide === true && O.isOpenSide === true) merged.isOpenSide = true;

  const floor = {
    ...doc.floor,
    walls: doc.floor.walls.filter((w) => w.id !== O.id).map((w) => (w.id === K.id ? merged : w)),
    vertices: doc.floor.vertices.filter((v) => v.id !== vertexId)
  };
  const fM = wallFrame(floor, K.id);

  const reproject = (fromWallId: string, side: WallSide, xFace: number): { wallId: string; xMm: number } => {
    const f = fromWallId === K.id ? fK : fO;
    const xRef = toRefX(side, xFace, f.lengthMm);
    const P: Point = { xMm: f.start.xMm + f.u.xMm * xRef, yMm: f.start.yMm + f.u.yMm * xRef };
    const refM = dot({ xMm: P.xMm - fM.start.xMm, yMm: P.yMm - fM.start.yMm }, fM.u);
    const newSide = fromWallId === K.id || agree ? side : flip(side);
    return { wallId: surfaceId(K.id, newSide), xMm: toFaceX(newSide, refM, fM.lengthMm) };
  };

  const wallObjects = doc.wallObjects.map((o) => {
    const parsed = parseSurfaceId(o.wallId);
    if (parsed.wallId !== K.id && parsed.wallId !== O.id) return o;
    const r = reproject(parsed.wallId, parsed.side ?? "a", o.xMm);
    return { ...o, wallId: r.wallId, xMm: r.xMm };
  });

  // A measurement along a wall that ends up square to the merged wall
  // collapses to a point; it measures nothing any more, so it goes.
  const referenceMeasurements = doc.referenceMeasurements.flatMap((m): ReferenceMeasurement[] => {
    if (m.kind !== "elevation") return [m];
    const parsed = parseSurfaceId(m.wallId);
    if (parsed.wallId !== K.id && parsed.wallId !== O.id) return [m];
    const side = parsed.side ?? "a";
    const s = reproject(parsed.wallId, side, m.start.xMm);
    const e = reproject(parsed.wallId, side, m.end.xMm);
    if (Math.abs(s.xMm - e.xMm) < 1e-6 && m.start.yMm === m.end.yMm) return [];
    return [
      { ...m, wallId: s.wallId, start: { ...m.start, xMm: s.xMm }, end: { ...m.end, xMm: e.xMm } } as ReferenceMeasurement
    ];
  });

  return { doc: { floor, wallObjects, referenceMeasurements }, keptWallId: K.id, removedWallId: O.id };
}
