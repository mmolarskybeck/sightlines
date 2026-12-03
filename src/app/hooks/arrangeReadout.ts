import type { Artwork, Project, WallObject, WallObjectBase } from "../../domain/project";
import { withArtworkFootprintFromMap } from "../../domain/framing";
import type { WallWithGeometry } from "../../domain/geometry/walls";
import { getOpeningKindLabel } from "../../domain/placement/createOpening";
import {
  findPartitionNeighborShim,
  type PartitionNeighborShim
} from "../../domain/placement/partitionNeighbors";
import {
  detectBoundary,
  getArrangeReadoutDetailed,
  getOpenSpaceBounds,
  solveEqualArrangement,
  solveEqualArrangementInZone,
  type BoundaryDetection
} from "../../domain/placement/arrangeOnWall";
import type { ArrangeSession } from "../store";

// Display-ready target for one side of "From edges." A projected partition is
// not a wall object, but it bounds the run just as hard as one, so it reports as
// an object under its own "partition" kind rather than collapsing to "wall".
export type ArrangeBoundaryKind = WallObject["kind"] | "partition";

export type ArrangeBoundary =
  | { type: "wall" }
  | { type: "object"; name: string; kind: ArrangeBoundaryKind };

export type ArrangeReadout = {
  mode: "equal" | "inset" | "gap";
  insetAnchor: ArrangeSession["insetAnchor"];
  evenZone: "wall" | "open";
  insetMm: number;
  gapMm: number;
  leftEdgeDistanceMm: number;
  rightEdgeDistanceMm: number;
  leftBoundary: ArrangeBoundary;
  rightBoundary: ArrangeBoundary;
  insetIsMixed: boolean;
  gapIsMixed: boolean;
  equalSpacingMm: number;
  sessionActive: boolean;
};

export type UseArrangeReadoutParams = {
  arrangeWall: WallWithGeometry | null;
  arrangeMembers: WallObject[];
  activeArrangeSession: ArrangeSession | null;
  selectedArtworkMembers: WallObject[];
  wallObjects: Project["wallObjects"];
  selectedObjectIds: string[];
  artworksById: Map<string, Artwork>;
  lastInsetAnchor: ArrangeSession["insetAnchor"];
  lastArrangeMode: ArrangeSession["mode"];
  lastEvenZone: ArrangeSession["evenZone"] | null;
  // Partitions standing at the arrange wall, as spacing shims (from
  // derivePartitionNeighborShimsForFloorWall). Defaults to none so existing
  // callers and tests are unaffected.
  partitionNeighbors?: readonly PartitionNeighborShim[];
  // Doors and windows stored on the arrange wall's other face, already in this
  // face's frame (from throughOpenings). Defaults to none.
  throughWallOpenings?: readonly WallObject[];
};

// Keep display-name lookups out of the geometry domain.
function resolveBoundary(
  detection: BoundaryDetection,
  wallObjects: Project["wallObjects"],
  artworksById: Map<string, Artwork>,
  partitionNeighbors: readonly PartitionNeighborShim[],
  throughWallOpenings: readonly WallObject[]
): ArrangeBoundary {
  if (detection.type === "wall") return { type: "wall" };
  // Partition shims are not wall objects, so they must be resolved BEFORE the
  // wallObjects lookup — otherwise the miss below reports them as bare wall.
  const partition = findPartitionNeighborShim(partitionNeighbors, detection.objectId);
  if (partition) {
    return { type: "object", kind: "partition", name: partition.partitionName };
  }
  const object =
    wallObjects.find((wallObject) => wallObject.id === detection.objectId) ??
    throughWallOpenings.find((wallObject) => wallObject.id === detection.objectId);
  if (!object) return { type: "wall" };
  if (object.kind === "artwork") {
    return {
      type: "object",
      kind: "artwork",
      name: artworksById.get(object.artworkId)?.title || "Untitled artwork"
    };
  }
  const name =
    object.kind === "wall-text"
      ? "Wall text"
      : object.kind === "case"
        ? "Display case"
        : object.kind === "shelf"
          ? "Shelf"
          : getOpeningKindLabel(object.kind);
  return { type: "object", kind: object.kind, name };
}

// Derives the current arrange readout, including live preview positions.
export function deriveArrangeReadout({
  arrangeWall,
  arrangeMembers,
  activeArrangeSession,
  selectedArtworkMembers,
  wallObjects,
  selectedObjectIds,
  artworksById,
  lastInsetAnchor,
  lastArrangeMode,
  lastEvenZone,
  partitionNeighbors = [],
  throughWallOpenings = []
}: UseArrangeReadoutParams): ArrangeReadout | null {
  if (!arrangeWall) return null;

  const withResolvedArtworkFootprint = (wallObject: WallObject): WallObject =>
    withArtworkFootprintFromMap(wallObject, artworksById);
  const footprintArrangeMembers = arrangeMembers.map(withResolvedArtworkFootprint);
  const footprintSelectedArtworkMembers = selectedArtworkMembers.map(
    withResolvedArtworkFootprint
  );
  const detailed = getArrangeReadoutDetailed(
    footprintArrangeMembers,
    arrangeWall.lengthMm
  );
  const equal = solveEqualArrangement(footprintArrangeMembers, arrangeWall.lengthMm);
  // All boundary calculations share the same unselected wall objects, plus the
  // partitions standing at this wall — the same neighbor set beginArrangeSession
  // freezes, so the readout can never describe a zone the session won't use.
  const others: WallObjectBase[] = [
    ...wallObjects
      .filter(
        (wallObject) =>
          wallObject.wallId === arrangeWall.id && !selectedObjectIds.includes(wallObject.id)
      )
      .map(withResolvedArtworkFootprint),
    ...throughWallOpenings.filter((wallObject) => !selectedObjectIds.includes(wallObject.id)),
    ...partitionNeighbors
  ];
  // Freeze open-space bounds during a live preview.
  const openBounds = activeArrangeSession
    ? activeArrangeSession.openZoneBoundsMm
    : getOpenSpaceBounds(footprintSelectedArtworkMembers, others, arrangeWall.lengthMm);
  const equalOpen = solveEqualArrangementInZone(
    footprintArrangeMembers,
    openBounds.startMm,
    openBounds.endMm
  );
  // Freeze edge targets during a live preview so they cannot jump.
  const leftBoundaryDetection = activeArrangeSession
    ? activeArrangeSession.insetBoundary.left
    : detectBoundary(
        "left",
        footprintSelectedArtworkMembers,
        others,
        arrangeWall.lengthMm
      );
  const rightBoundaryDetection = activeArrangeSession
    ? activeArrangeSession.insetBoundary.right
    : detectBoundary(
        "right",
        footprintSelectedArtworkMembers,
        others,
        arrangeWall.lengthMm
      );
  const leftBoundary = resolveBoundary(
    leftBoundaryDetection,
    wallObjects,
    artworksById,
    partitionNeighbors,
    throughWallOpenings
  );
  const rightBoundary = resolveBoundary(
    rightBoundaryDetection,
    wallObjects,
    artworksById,
    partitionNeighbors,
    throughWallOpenings
  );
  // Measure from detected boundaries, which may be neighbouring objects.
  const memberLeftEdgeMm = Math.min(
    ...footprintArrangeMembers.map((member) => member.xMm - member.widthMm / 2)
  );
  const memberRightEdgeMm = Math.max(
    ...footprintArrangeMembers.map((member) => member.xMm + member.widthMm / 2)
  );
  const leftEdgeDistanceMm = memberLeftEdgeMm - leftBoundaryDetection.edgeMm;
  const rightEdgeDistanceMm = rightBoundaryDetection.edgeMm - memberRightEdgeMm;
  // A live session overrides the remembered anchor.
  const insetAnchor = activeArrangeSession
    ? activeArrangeSession.insetAnchor
    : lastInsetAnchor;
  // Whole-wall equality requires symmetric insets; open-zone equality does not.
  const matchesWholeWallEqual =
    !detailed.gapIsMixed &&
    !detailed.insetIsMixed &&
    Math.abs(detailed.insetMm - equal.insetMm) < 0.5 &&
    Math.abs(detailed.gapMm - equal.gapMm) < 0.5;
  const matchesOpenZoneEqual =
    !detailed.gapIsMixed &&
    Math.abs(detailed.insetMm - (openBounds.startMm + equalOpen.insetMm)) < 0.5 &&
    Math.abs(detailed.gapMm - equalOpen.gapMm) < 0.5;
  // Whole wall wins when both equal solves match.
  const idleEqualZone: "wall" | "open" | null = matchesWholeWallEqual
    ? "wall"
    : matchesOpenZoneEqual
      ? "open"
      : null;
  // Default to open space only when neighbours bound the group.
  const smartDefaultZone: "wall" | "open" =
    openBounds.startMm > 0 || openBounds.endMm < arrangeWall.lengthMm
      ? "open"
      : "wall";
  // Idle mode reflects an equal layout or the last choice; displaying it alone
  // never starts a session or moves artwork.
  const mode: "equal" | "inset" | "gap" = activeArrangeSession
    ? activeArrangeSession.mode
    : idleEqualZone !== null
      ? "equal"
      : lastArrangeMode;
  // Prefer live, matched, remembered, then derived zone state.
  const evenZone: "wall" | "open" = activeArrangeSession
    ? activeArrangeSession.evenZone
    : idleEqualZone ?? lastEvenZone ?? smartDefaultZone;
  return {
    mode,
    insetAnchor,
    evenZone,
    insetMm: detailed.insetMm,
    gapMm: detailed.gapMm,
    leftEdgeDistanceMm,
    rightEdgeDistanceMm,
    leftBoundary,
    rightBoundary,
    insetIsMixed: detailed.insetIsMixed,
    gapIsMixed: detailed.gapIsMixed,
    // Equal distance follows the displayed zone.
    equalSpacingMm: evenZone === "open" ? equalOpen.insetMm : equal.insetMm,
    sessionActive: activeArrangeSession !== null
  };
}
