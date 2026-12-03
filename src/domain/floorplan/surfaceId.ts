import type { WallSide } from "./types";

// Side a of every wall is spelled with the bare wall id and side b as `W#b`
// (v10, plan §3). The rule depends only on (wall, side), never on whether the
// wall bounds a room, is shared or is a partition, so no topology edit ever
// renames a face. `W#a` is the pre-v10 partition spelling; parseSurfaceId still
// reads it so migrations can rewrite it.
export function surfaceId(wallId: string, side: WallSide): string {
  return side === "a" ? wallId : `${wallId}#b`;
}

export function parseSurfaceId(id: string): { wallId: string; side: WallSide | null } {
  const at = id.lastIndexOf("#");
  if (at >= 0) {
    const suffix = id.slice(at + 1);
    if (suffix === "a" || suffix === "b") return { wallId: id.slice(0, at), side: suffix };
  }
  return { wallId: id, side: null };
}

// Face frame x runs along the face; side b is mirrored against the reference.
export function toFaceX(side: WallSide, xRefMm: number, lengthMm: number): number {
  return side === "a" ? xRefMm : lengthMm - xRefMm;
}

export function toRefX(side: WallSide, xFaceMm: number, lengthMm: number): number {
  return side === "a" ? xFaceMm : lengthMm - xFaceMm;
}
