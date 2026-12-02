// Doors and windows cut the whole wall (docs/wall-model-plan.md §3, D3 as
// revised 2026-12-02). One is stored on the face it was placed from, in that
// face's frame, like every other wall object. The wall's other face shows it
// "through", mirrored into its own frame: x runs the other way and the leaf's
// handing flips (mirrorDoorLeaf keeps the leaf in the same physical quadrant).
// A wall has a through face only when both its faces are surfaces: a wall
// between two rooms, or a partition (where doors and windows are not allowed
// yet, Phase 4). On a floor without shared walls every list here is empty.
//
// The copies keep the stored object's id so a selection can find it, but they
// are read-only: an edit goes to the stored object, in its own face's frame.
import type { WallObject } from "../project";
import { mirrorDoorLeaf } from "../geometry/sharedWalls";
import { getSurfaces } from "./floorViews";
import { surfaceId } from "./surfaceId";
import type { FloorPlan } from "./types";

type BySurface = ReadonlyMap<string, readonly WallObject[]>;
type Far = {
  // Doors and windows from the other face, by the surface that shows them.
  openings: BySurface;
  // Blocked zones from the other face, by surface. A door or window there
  // would cut through them, so the opening checks count them; nothing else does.
  blockedZones: BySurface;
  // The through copy of each stored door or window, by its id.
  openingCopyById: ReadonlyMap<string, WallObject>;
};

const cache = new WeakMap<FloorPlan, WeakMap<readonly WallObject[], Far>>();
const NONE: readonly WallObject[] = Object.freeze([]);

// Every through opening on the floor, keyed by the surface that shows it.
export function throughOpeningsBySurface(
  floor: FloorPlan,
  wallObjects: readonly WallObject[]
): BySurface {
  return far(floor, wallObjects).openings;
}

// The openings stored on this surface's other face, in this surface's frame.
export function throughOpenings(
  floor: FloorPlan,
  wallObjects: readonly WallObject[],
  surfaceId: string
): readonly WallObject[] {
  return far(floor, wallObjects).openings.get(surfaceId) ?? NONE;
}

// The copy of a stored door or window that its wall's other face shows, or
// null when the other face is not a surface (or the object is no opening).
export function throughCopyOf(
  floor: FloorPlan,
  wallObjects: readonly WallObject[],
  objectId: string
): WallObject | null {
  return far(floor, wallObjects).openingCopyById.get(objectId) ?? null;
}

// What an object of `forKind` on this surface must be checked against: the
// objects stored on it, then the openings showing through from its other face,
// then, for a door or window only, the other face's blocked zones, which it
// would cut through. Use it wherever "objects on this wall" decides a
// collision or a free slot.
export function sameSurfaceObjects(
  floor: FloorPlan,
  wallObjects: readonly WallObject[],
  surfaceId: string,
  forKind?: WallObject["kind"]
): WallObject[] {
  const other = far(floor, wallObjects);
  const cutsWall = forKind === "door" || forKind === "window";
  return [
    ...wallObjects.filter((object) => object.wallId === surfaceId),
    ...(other.openings.get(surfaceId) ?? NONE),
    ...(cutsWall ? (other.blockedZones.get(surfaceId) ?? NONE) : NONE)
  ];
}

function far(floor: FloorPlan, wallObjects: readonly WallObject[]): Far {
  let perFloor = cache.get(floor);
  if (!perFloor) {
    perFloor = new WeakMap();
    cache.set(floor, perFloor);
  }
  const cached = perFloor.get(wallObjects);
  if (cached) return cached;

  const surfaces = new Map(getSurfaces(floor).map((surface) => [surface.id, surface]));
  const openings = new Map<string, WallObject[]>();
  const blockedZones = new Map<string, WallObject[]>();
  const openingCopyById = new Map<string, WallObject>();
  for (const object of wallObjects) {
    const isOpening = object.kind === "door" || object.kind === "window";
    if (!isOpening && object.kind !== "blocked-zone") continue;
    const own = surfaces.get(object.wallId);
    if (!own) continue;
    const otherId = surfaceId(own.wallId, own.side === "a" ? "b" : "a");
    if (!surfaces.has(otherId)) continue;
    // Both faces span the wall's full reference length (extents are not
    // junction-trimmed yet), so mirroring is L − x on either side.
    const xMm = own.lengthMm - object.xMm;
    const copy: WallObject =
      object.kind === "door" && object.leaf
        ? { ...object, wallId: otherId, xMm, leaf: mirrorDoorLeaf(object.leaf) }
        : { ...object, wallId: otherId, xMm };
    const into = isOpening ? openings : blockedZones;
    const list = into.get(otherId);
    if (list) list.push(copy);
    else into.set(otherId, [copy]);
    if (isOpening) openingCopyById.set(object.id, copy);
  }
  const built = { openings, blockedZones, openingCopyById };
  perFloor.set(wallObjects, built);
  return built;
}
