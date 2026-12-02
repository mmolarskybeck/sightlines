import type { WallSide } from "./types";

export function surfaceId(wallId: string, side: WallSide): string {
  return `${wallId}#${side}`;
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
