import { toast } from "sonner";
import { isMonitorArtwork, monitorBoxSizeMm } from "../../domain/geometry/monitorGlyphs";
import {
  findNearestWall,
  getFloorWalls,
  getPlaceableFloorWalls,
  getWallObjectPlanRect
} from "../../domain/geometry/planObjects";
import {
  getPlacementFootprintMm,
  withArtworkFootprintFromMap
} from "../../domain/framing";
import { clamp } from "../../domain/geometry/scalar";
import { isHangableWall } from "../../domain/geometry/wallCascade";
import { newId } from "../../domain/id";
import { effectiveFloorDepthMm, type PlacementForm } from "../../domain/placement/artworkForm";
import { createFloorCase, createWallCase } from "../../domain/placement/createCase";
import { createShelf } from "../../domain/placement/createShelf";
import { monitorPedestalForPlacement } from "../../domain/placement/createSupport";
import { getShelfRiders } from "../../domain/placement/shelfRiders";
import {
  getSupportRiders,
  resolveFloorStandsOn,
  seatOnAnyOverlappingSupport
} from "../../domain/placement/floorRiders";
import {
  clearOpeningPartners,
  includePairedOpenings,
  normalizeOpeningPairs
} from "../../domain/placement/openingPairs";
import {
  createArtworkPlacement,
  getEffectivePlacementSizeMm
} from "../../domain/placement/placeArtwork";
import type { PlacementWarning } from "../../domain/placement/validatePlacement";
import {
  DEFAULT_FLOOR_OBJECT_DEPTH_MM,
  type Artwork,
  type ArtworkFloorMemory,
  type ArtworkFloorObject,
  type ArtworkWallObject,
  type CaseWallObject,
  type FloorMemory,
  type FloorObject,
  type Project,
  type ShelfWallObject,
  SHELF_END_MARGIN_MM,
  type SupportFloorObject,
  type WallObject
} from "../../domain/project";
import { shelfCenterYMmForTop, shelfTopYMm } from "../../domain/geometry/shelfGlyphs";
import type { PlanPlacement } from "../../domain/snapping/planSnapTargets";
import type { PixelAspect } from "../../domain/units/aspectFill";
// A pure string helper with no React in it — the one thing this slice borrows
// from the components tree, so the shelf-removal notice counts works the way
// every other count in the app is worded.
import { pluralize } from "../components/shared/pluralize";
import { getProjectWalls } from "../projectWalls";
import type { AppState, EditEntry, EditExtras } from "../store";
import { moveObjectNoun, syncMovedPairHalves, syncPartnerMove } from "./openingEdits";
import {
  createOpeningPlacementSlice,
  type OpeningPlacementSliceActions
} from "./openingPlacementSlice";
import {
  FORBIDDEN_OVERLAP_MESSAGE,
  OVERLAP_BLOCKED_MESSAGE,
  sharedOpeningRefusalMessage
} from "./placementMessages";
import { NO_SELECTION, objectIdsOf, selectionWrite } from "./selectionSlice";

export {
  OVERLAP_BLOCKED_MESSAGE,
  FORBIDDEN_OVERLAP_MESSAGE,
  SHARED_OPENING_SLOT_BLOCKED_MESSAGE,
  SHARED_OPENING_OFF_BOUNDARY_MESSAGE,
  sharedOpeningRefusalMessage
} from "./placementMessages";
import { selectLegacyFloor } from "../../domain/floorplan/legacyFloor";

// Enforce one placement only when adding; preserve duplicates already loaded.
const ALREADY_PLACED_MESSAGE =
  "This artwork is already placed. To try another arrangement, duplicate the project and experiment there.";

// Only architecture opts a transaction into reconciliation. Artwork, wall
// text and display cases also live in wallObjects, but moving one says
// nothing about where a room's boundaries are.
function isOpeningKind(kind: WallObject["kind"]): boolean {
  return kind === "door" || kind === "window" || kind === "blocked-zone";
}

export type PlacementSliceActions = OpeningPlacementSliceActions & {
  placeArtwork: (
    artworkId: string,
    wallId: string,
    xMm: number,
    yMm: number,
    allowOverlap?: boolean,
    opts?: { seatOnShelfId?: string }
  ) => Promise<void>;
  moveArtworkPlacement: (
    wallObjectId: string,
    xMm: number,
    yMm: number,
    allowOverlap?: boolean
  ) => Promise<void>;
  // Move a wall object in BOTH wall axes AND (optionally) onto another wall, in
  // one undo entry. The 3D pointer drag's commit: neither existing action fits
  // it alone, because moveArtworkPlacement moves x/y but can't change walls and
  // commitPlanMove changes walls but has no hang height (plan can't see one).
  // Routes through the same wall→wall handler commitPlanMove uses, so the
  // open-wall refusal, shared-opening partner sync and pair normalization are
  // the drag's too rather than a second copy.
  moveWallObjectPlacement: (
    wallObjectId: string,
    wallId: string,
    xMm: number,
    yMm: number,
    allowOverlap?: boolean
  ) => Promise<void>;
  removePlacement: (wallObjectId: string) => Promise<void>;
  // `opts.bypassSeating` is the ⌘/Ctrl precision bypass, carried from the drop
  // gesture: held, a work dropped over a pedestal hangs free instead of
  // standing on it, exactly as it already skips the grid and the neighbour
  // snap. Absent/false, a floor drop that lands on a support STANDS ON IT —
  // always, not opt-in (floor-supports spec §4), which is why there is no
  // `seatOnSupportId` twin of the shelf's opt-in seam: plan has no vertical
  // axis to get wrong, so the store can resolve the seat itself once the real
  // size is baked.
  placeArtworkOnFloor: (
    artworkId: string,
    xMm: number,
    yMm: number,
    opts?: { bypassSeating?: boolean }
  ) => Promise<void>;
  // The artwork inspector's Wall|Floor "Type" control. For a PLACED work this
  // converts the placement itself — off the wall onto the floor in front of it,
  // or off the floor onto the nearest wall — reusing the same round-tripping
  // machinery a plan drag across the boundary uses, so a mis-click is one undo
  // away and nothing surface-specific is lost either way.
  //
  // It deliberately does NOT write the library's `placementForm` when it
  // converts: updateArtwork pushes an undo entry of its own, so writing both
  // would make one click two undo steps. For a placed work the PLACEMENT is the
  // source of truth (App derives the control's displayed value from it), and the
  // flag's only remaining job is deciding where an UNPLACED work lands when it's
  // dropped in from the checklist — which is exactly the case this still writes.
  setArtworkPlacementForm: (
    artworkId: string,
    form: PlacementForm,
    allowOverlap?: boolean
  ) => Promise<void>;
  // The single armed "Case" insert tool: a wall anchor creates a wall case, a
  // floor anchor creates a freestanding floor case (capture-any at the plan
  // layer decides which). Selects the new object; one undo step.
  placeCaseFromPlan: (placement: PlanPlacement) => Promise<void>;
  // The wall inspector's "Wall case" chip. Freestanding cases have no wall to
  // belong to, so they stay a plan-tool placement. Selects the new case; one
  // undo step.
  addWallCase: (wallId: string) => Promise<void>;
  // Numeric edits to a wall case (its own fields, including the new depthMm
  // protrusion). Separate from resizeOpening because a case carries depthMm and
  // is never an opening/does not pair.
  updateWallCase: (
    wallObjectId: string,
    changes: Partial<Pick<CaseWallObject, "xMm" | "yMm" | "widthMm" | "heightMm" | "depthMm">>
  ) => Promise<void>;
  // The artwork inspector's one-click "Add shelf under this work": a slab as
  // wide as the work plus SHELF_END_MARGIN_MM at each end, with its TOP at the
  // work's bottom edge — so the work is standing on it by the rider test's own
  // definition the moment it exists. Selects BOTH the work and the shelf, so
  // the next drag moves the little assembly together. One undo step.
  addShelfUnderWallArtwork: (wallObjectId: string) => Promise<void>;
  // Numeric edits to a shelf, and the one edit path where the rider rule has
  // to be applied by hand rather than by a move path's expanded moving set:
  //
  // - xMm / yMm (position) move the shelf's RIDERS by the same Δx and Δtop, in
  //   the same applyEdit — a shelf that slides out from under its works would
  //   leave them floating, and one undo must put everything back.
  // - widthMm / depthMm / heightMm (thickness) keep the TOP face fixed — yMm is
  //   recomputed from it — and leave the riders exactly where they are. Making
  //   a slab thicker grows it DOWNWARD; the works standing on it never move.
  //
  // `heightMm` is the slab's thickness and `yMm` its centre (WallObjectBase's
  // convention), so a caller that wants to set the TOP converts through
  // shelfCenterYMmForTop — see ShelfInspector.
  updateShelf: (
    wallObjectId: string,
    changes: Partial<Pick<ShelfWallObject, "xMm" | "yMm" | "widthMm" | "heightMm" | "depthMm">>
  ) => Promise<void>;
  // `bypassSeating` is the ⌘/Ctrl precision bypass. Without it, a floor artwork
  // that lands over a support stands on it and one that was a rider and now
  // overlaps nothing is set back on the floor (floor-supports spec §4); a work
  // that was deliberately SUSPENDED over nothing keeps its height. Plan and 3D
  // both pass the modifier straight through, so the rule is the surfaces'
  // shared one rather than each surface's own.
  commitPlanMove: (
    objectId: string,
    placement: PlanPlacement,
    allowOverlap?: boolean,
    bypassSeating?: boolean
  ) => Promise<void>;
  // A group of wall objects moved in BOTH wall axes in one undo entry. `wallId`
  // re-anchors a member onto another wall (the 3D shelf-assembly drag's hop);
  // absent, the member stays on its own wall.
  moveWallObjectsGroup: (
    moves: { id: string; xMm: number; yMm: number; wallId?: string }[],
    allowOverlap?: boolean
  ) => Promise<void>;
  // The group twin of commitPlanMove's seating rule, with one exception that
  // makes an assembly an assembly: a support moved together with its riders
  // CARRIES them, so those riders are not re-evaluated — they travelled, they
  // did not land somewhere new. Riders of a moved support that are not in the
  // batch are carried too (the 3D drag commits the support alone).
  movePlanObjectsGroup: (
    moves: { id: string; xMm: number; yMm?: number; wallId?: string }[],
    allowOverlap?: boolean,
    bypassSeating?: boolean
  ) => Promise<void>;
  removeSelectedPlacements: () => Promise<void>;
};

// Gate and persist one placement edit, optionally with a floor-object change.
// Shared with the slices that also commit through the placement gate.
export type CommitWallObjectEdit = (
  label: string,
  project: Project,
  nextWallObjects: WallObject[],
  validateIds: string[],
  allowOverlap: boolean,
  options?: {
    nextFloorObjects?: FloorObject[];
    extras?: EditExtras;
    reconcileWallIds?: string[];
  }
) => Promise<boolean>;

export type CommitWallObjectMoves = (
  moves: { id: string; xMm: number; yMm: number }[],
  label: string | ((movedCount: number) => string),
  allowOverlap: boolean,
  extras?: EditExtras
) => { status: "committed"; project: Project } | { status: "no-op" } | { status: "blocked" };

export type PlacementSliceInternals = {
  applyEdit: (
    label: string,
    buildNextProject: (project: Project) => Project,
    extras?: EditExtras
  ) => Promise<void>;
  // Batch commits build their own undo entry so arrange can settle state
  // synchronously before awaiting persistence.
  pushEditEntry: (entry: EditEntry, extras?: EditExtras) => void;
  persist: (project: Project) => Promise<void>;
  // Framing-aware placement validation (the store widens artwork footprints
  // at its own boundary before calling the pure validator).
  validateWallObjectPlacements: (
    project: Project,
    wallObjectIds: string[],
    artworks?: Artwork[]
  ) => PlacementWarning[];
  reconcileSharedOpenings: (
    project: Project,
    candidateWallObjects: WallObject[],
    touchedWallIds: string[]
  ) => { wallObjects: WallObject[]; validateIds: string[]; scopeWallIds?: string[] };
  loadArtworkAspect: (artwork: Artwork) => Promise<PixelAspect | undefined>;
};

export function createPlacementSlice(
  set: (partial: Partial<AppState>) => void,
  get: () => AppState,
  internals: PlacementSliceInternals
): {
  actions: PlacementSliceActions;
  commitWallObjectEdit: CommitWallObjectEdit;
  commitWallObjectMoves: CommitWallObjectMoves;
} {
  const {
    applyEdit,
    pushEditEntry,
    persist,
    validateWallObjectPlacements,
    reconcileSharedOpenings,
    loadArtworkAspect
  } = internals;

  // id→Artwork for the framing helpers. The shelf-rider test measures the
  // FRAMED outer footprint (shelfRiders.ts), so every rider derivation in this
  // slice has to hand it the library records or a matted/framed work silently
  // stops being carried by the slab it is standing on.
  function artworksById(): ReadonlyMap<string, Artwork> {
    return new Map(get().libraryArtworks.map((artwork) => [artwork.id, artwork]));
  }

  // Placement commit gate. Forbidden collisions always block; artwork
  // collisions block unless allowOverlap is true. null means do not commit.
  function gatePlacementWarnings(
    project: Project,
    candidateWallObjects: WallObject[],
    validateIds: string[],
    allowOverlap: boolean
  ): PlacementWarning[] | null {
    const placementWarnings = validateWallObjectPlacements(
      { ...project, wallObjects: candidateWallObjects },
      validateIds
    );

    const blocking = placementWarnings.filter(
      (warning) =>
        warning.type === "collision" && (warning.overridable === false || !allowOverlap)
    );
    if (blocking.length > 0) {
      const hasForbidden = blocking.some((warning) => warning.overridable === false);
      set({ error: hasForbidden ? FORBIDDEN_OVERLAP_MESSAGE : OVERLAP_BLOCKED_MESSAGE });
      return null;
    }
    return placementWarnings;
  }

  // Gate and persist one placement edit, optionally with a floor-object change.
  async function commitWallObjectEdit(
    label: string,
    project: Project,
    nextWallObjects: WallObject[],
    validateIds: string[],
    allowOverlap: boolean,
    options: {
      nextFloorObjects?: FloorObject[];
      extras?: EditExtras;
      // OPT-IN, by name. Present only on transactions whose intent is to
      // change architecture — opening create/move/resize/re-anchor. Never on
      // artwork, cases, wall text or partitions, which also rewrite
      // wallObjects but say nothing about where a room's boundaries are.
      reconcileWallIds?: string[];
    } = {}
  ): Promise<boolean> {
    // Reconcile BEFORE the gate, so a twin this edit creates is bounds- and
    // collision-validated like anything else, and rides the same commit —
    // one undo step covers the edit and its reconciliation, or neither
    // happens.
    const reconciled = options.reconcileWallIds
      ? reconcileSharedOpenings(project, nextWallObjects, options.reconcileWallIds)
      : { wallObjects: nextWallObjects, validateIds: [] };

    const placementWarnings = gatePlacementWarnings(
      project,
      reconciled.wallObjects,
      [...validateIds, ...reconciled.validateIds],
      allowOverlap
    );
    if (placementWarnings === null) return false;

    await applyEdit(
      label,
      (current) => ({
        ...current,
        wallObjects: reconciled.wallObjects,
        ...(options.nextFloorObjects ? { floorObjects: options.nextFloorObjects } : {})
      }),
      { placementWarnings, ...options.extras }
    );
    return true;
  }

  // Every path that creates a wall object or re-anchors one onto a different
  // wall funnels through this. An open wall has no surface, so nothing can
  // hang on it — and hiding the affordance is not enough, because these
  // actions are also reachable from drops, group drags and keyboard paths.
  //
  // Reports rather than returning a bare no-op: a click that silently does
  // nothing reads as a broken app, and the user has no way to learn the rule.
  function refuseOpenWall(project: Project, wallId: string): boolean {
    if (isHangableWall(project, wallId)) return false;
    set({ error: "This wall is open, so nothing can hang on it." });
    return true;
  }

  // Deleting a shelf LEAVES the works that were standing on it exactly where
  // they are (USER DECISION), and there is no confirm dialog — nothing is lost,
  // so there is nothing to confirm. But works suddenly hanging in mid-air with
  // no visible support is precisely the thing the curator has to be told, so the
  // removal says what it did. Riders are derived from the PRE-EDIT project, like
  // everywhere else; a rider being deleted in the same breath is not "left in
  // place" and is excluded.
  //
  // It speaks through sonner, NOT `error`: the error banner is for something
  // that went wrong and
  // sticks until the next edit clears it, while this is a calm statement of
  // what a deliberate delete just did. toast.info, because nothing here needs
  // fixing.
  function noticeRemovedShelfRiders(project: Project, removedIds: Set<string>): void {
    const shelves = project.wallObjects.filter(
      (object): object is ShelfWallObject =>
        object.kind === "shelf" && removedIds.has(object.id)
    );
    if (shelves.length === 0) return;

    const riderIds = new Set<string>();
    const artworks = artworksById();
    for (const shelf of shelves) {
      for (const rider of getShelfRiders(shelf, project.wallObjects, artworks)) {
        if (removedIds.has(rider.id)) continue;
        riderIds.add(rider.id);
      }
    }
    if (riderIds.size === 0) return;

    toast.info(
      `${shelves.length === 1 ? "Shelf" : "Shelves"} removed; ${pluralize(
        riderIds.size,
        "work"
      )} left in place.`
    );
  }

  // --- floor support seating ------------------------------------------------

  // The one seating decision every floor move shares (floor-supports spec §4).
  // `object` is the work as it was BEFORE the move (that is what "was it a
  // rider" has to be asked of); `centerMm` is where it is landing; `among` is
  // the floor-object list to look for supports in — the POST-move list when the
  // batch also moved a pedestal, so the work is judged against where that
  // pedestal actually ended up.
  //
  // Returns the baseHeightMm to write, `null` to DELETE the key, or undefined
  // to leave it alone. Three outcomes, not two, because "resting on the floor"
  // is absence in this codebase and a work that was deliberately suspended over
  // nothing must keep its height rather than being dropped by a sideways nudge.
  function resolveFloorSeat(
    object: FloorObject,
    centerMm: { xMm: number; yMm: number },
    among: readonly FloorObject[],
    rotationDeg = object.rotationDeg
  ): number | null | undefined {
    const seat = seatOnAnyOverlappingSupport(
      {
        id: object.id,
        centerMm,
        widthMm: object.widthMm,
        depthMm: object.depthMm,
        rotationDeg
      },
      among
    );
    if (seat) return seat.baseHeightMm;
    const wasRider =
      resolveFloorStandsOn(object, among, artworksById()).kind === "support";
    return wasRider ? null : undefined;
  }

  // Apply resolveFloorSeat's three-way answer to a floor object.
  function withFloorSeat(object: FloorObject, seat: number | null | undefined): FloorObject {
    if (seat === undefined) return object;
    if (seat === null) {
      const next = { ...object };
      delete next.baseHeightMm;
      return next;
    }
    return { ...object, baseHeightMm: seat };
  }

  // Deleting a pedestal sets the works that were standing on it on the floor —
  // nothing is lost, so there is no confirm dialog, but a work left hovering at
  // a height with nothing under it would be a lie about the room.
  function clearRidersOfRemovedSupports(
    project: Project,
    removedIds: ReadonlySet<string>
  ): FloorObject[] {
    const riderIds = removedSupportRiderIds(project, removedIds);
    if (riderIds.size === 0) return project.floorObjects;
    return project.floorObjects.map((object) => {
      if (!riderIds.has(object.id)) return object;
      const next = { ...object };
      delete next.baseHeightMm;
      return next;
    });
  }

  // The SURVIVING works that were standing on a support in `removedIds`.
  // Derived from the PRE-edit project like every other rider question; a rider
  // being deleted in the same breath is not "set on the floor" and drops out.
  function removedSupportRiderIds(
    project: Project,
    removedIds: ReadonlySet<string>
  ): Set<string> {
    const riderIds = new Set<string>();
    const artworks = artworksById();
    for (const support of removedSupports(project, removedIds)) {
      for (const rider of getSupportRiders(support, project.floorObjects, artworks)) {
        if (removedIds.has(rider.id)) continue;
        riderIds.add(rider.id);
      }
    }
    return riderIds;
  }

  function removedSupports(
    project: Project,
    removedIds: ReadonlySet<string>
  ): SupportFloorObject[] {
    return project.floorObjects.filter(
      (object): object is SupportFloorObject =>
        object.kind === "support" && removedIds.has(object.id)
    );
  }

  // The same sonner channel the shelf notice uses, and for the same reason:
  // this is a calm statement of what a deliberate delete just did, not
  // something that went wrong and has to stick until the next edit.
  function noticeRemovedSupportRiders(
    project: Project,
    removedIds: ReadonlySet<string>
  ): void {
    const supports = removedSupports(project, removedIds);
    if (supports.length === 0) return;
    const riderIds = removedSupportRiderIds(project, removedIds);
    if (riderIds.size === 0) return;

    const kinds = new Set(supports.map((support) => support.supportKind));
    const plinths = kinds.size === 1 && kinds.has("plinth");
    const noun =
      kinds.size > 1
        ? "Supports"
        : supports.length === 1
          ? plinths
            ? "Plinth"
            : "Pedestal"
          : plinths
            ? "Plinths"
            : "Pedestals";

    toast.info(`${noun} removed; ${pluralize(riderIds.size, "work")} set on the floor.`);
  }

  // --- commitPlanMove case handlers ----------------------------------------

  // wall → wall: same wall (x only) or re-anchor to another wall. No-op if
  // nothing moved. Runs the shared collision gate via commitWallObjectEdit
  // (identical warnings/label/error).
  //
  // `heightMm` is the OPTIONAL new hang height, and its absence is the plan
  // view's case: plan has no notion of height, so an object dragged there
  // carries its own yMm across a wall change untouched. The 3D drag DOES move
  // in both wall axes at once, so it passes one — reusing this handler rather
  // than growing a parallel one, because everything else about the commit
  // (open-wall refusal, shared-opening partner sync, pair normalization, the
  // wall-context write) is identical whichever surface asked for the move.
  async function planMoveWithinWalls(
    project: Project,
    wallObject: WallObject,
    placement: Extract<PlanPlacement, { anchor: "wall" }>,
    allowOverlap: boolean,
    heightMm?: number
  ): Promise<void> {
    const nextYMm = heightMm ?? wallObject.yMm;
    if (
      wallObject.wallId === placement.wallId &&
      wallObject.xMm === placement.xMm &&
      wallObject.yMm === nextYMm
    ) {
      return;
    }
    // Re-anchoring onto an open wall is refused the same as creating there.
    if (refuseOpenWall(project, placement.wallId)) return;

    const movedWallObjects = project.wallObjects.map((object) =>
      object.id === wallObject.id
        ? { ...object, wallId: placement.wallId, xMm: placement.xMm, yMm: nextYMm }
        : object
    );

    let draftWallObjects = movedWallObjects;
    let validateIds = [wallObject.id];

    // A plan drag of one half of a shared opening drags the other half with
    // it — the pair is one physical hole and cannot be dragged apart. The
    // classification reads the PRE-EDIT project and runs BEFORE
    // normalizeOpeningPairs, so a repair that would sever the pair can never
    // pre-empt the refusal below. A plan drag carries no hang height, so the
    // twin follows at the moved half's existing yMm (cf. movePlanObjectsGroup).
    if (
      (wallObject.kind === "door" || wallObject.kind === "window") &&
      wallObject.connectsToObjectId !== undefined
    ) {
      const synced = syncPartnerMove(
        project,
        movedWallObjects,
        wallObject,
        placement.xMm,
        nextYMm,
        placement.wallId
      );
      if (synced.status === "blocked") {
        set({ error: sharedOpeningRefusalMessage(synced.reason) });
        return;
      }
      // Only `synced` — deliberately NOT appliedPartnerSync. This path never
      // mirrored anything before, so honouring a legacy pair's best-effort
      // draft here would be a NEW behaviour for plan dragging, not a
      // preserved one. Legacy best-effort belongs to the two direct-edit
      // paths that already had it.
      if (synced.status === "synced") {
        draftWallObjects = synced.nextWallObjects;
        validateIds = [wallObject.id, synced.partnerId];
      }
    }

    // A wallId rewrite can invalidate a shared-wall pairing (the moved half is
    // no longer on its partner's coincident twin face). Normalize the FINISHED
    // draft, so the repair never reads a half-applied batch, and let it ride
    // the same commit — one undo step covers the move and the disconnect.
    const nextWallObjects = normalizeOpeningPairs({
      ...project,
      wallObjects: draftWallObjects
    }).project.wallObjects;

    await commitWallObjectEdit(
      `Move ${moveObjectNoun(wallObject.kind)}`,
      project,
      nextWallObjects,
      validateIds,
      allowOverlap,
      {
        // Both walls: a re-anchoring drag leaves one boundary and joins
        // another, and each side needs reconciling.
        ...(isOpeningKind(wallObject.kind)
          ? { reconcileWallIds: [wallObject.wallId, placement.wallId] }
          : {}),
        // The wall the drag ends on becomes the elevation view's wall
        // context, same as a checklist drop — including a same-wall nudge,
        // where this is a harmless no-op (destination equals the current
        // context). Selection itself is untouched: the object stays
        // selected exactly as it was mid-drag.
        extras: selectionWrite(project, get().selection, placement.wallId)
      }
    );
  }

  // The footprint depth a hung work takes on once it is standing on the floor:
  // an explicitly overridden depth, else the work's own recorded depth, else
  // the editable default. Extracted because setArtworkPlacementForm needs the
  // SAME number planMoveWallToFloor is about to commit — it offsets the new
  // floor position by depth/2 to stand the work's back flat against the wall
  // face, and an offset computed from a different depth would leave the object
  // hovering off the wall or sunk into it.
  function floorDepthForWallArtwork(wallObject: ArtworkWallObject): number {
    const artwork = get().libraryArtworks.find(
      (candidate) => candidate.id === wallObject.artworkId
    );
    return (
      wallObject.displayDimensionsOverride?.depthMm ??
      artwork?.dimensions.depthMm ??
      DEFAULT_FLOOR_OBJECT_DEPTH_MM
    );
  }

  // wall → floor conversion. Doors/windows must never leave a wall (throws).
  // No collision gate: floor objects get no bounds/collision validation in v1
  // (see placeArtworkOnFloor), so this keeps its own gate-free applyEdit.
  async function planMoveWallToFloor(
    project: Project,
    wallObject: WallObject,
    placement: Extract<PlanPlacement, { anchor: "floor" }>
  ): Promise<void> {
    if (wallObject.kind !== "artwork" && wallObject.kind !== "blocked-zone") {
      throw new Error(
        `A ${wallObject.kind} cannot be moved onto the floor. It must stay on a wall.`
      );
    }

    // Preserve the wall's floor-space angle so the freed object keeps
    // its orientation at the moment of release (0 if the wall vanished).
    const sourceWall = getFloorWalls(selectLegacyFloor(project)).find(
      (candidate) => candidate.id === wallObject.wallId
    );
    const wallAngleDeg = sourceWall ? (sourceWall.angleRad * 180) / Math.PI : 0;

    // Floor-only state stashed when this object was captured onto a wall (see
    // FloorMemory in domain/project.ts). Absent for an object that has always
    // lived on a wall, which is the whole basis of the rotation rule below.
    const floorMemory = wallObject.floorMemory;

    // Two writers, one field, and the tie-break is about PROVENANCE, not
    // precedence. Wall-angle inheritance is right for a first-ever wall→floor
    // conversion: a work coming off a wall should face the way that wall
    // faced, and it has no authored plan angle of its own to fall back on. It
    // is wrong for a return trip: the wall the object is leaving is one it was
    // captured onto by a stray drag, so inheriting that wall's angle would let
    // an accident overwrite an angle the curator actually chose. A remembered
    // angle therefore wins, and only ever exists when the object came from the
    // floor in the first place.
    //
    // `??`, not `||`: a remembered 0° is a real authored angle — a floor
    // graphic squared to the grid — and must beat the wall's angle exactly as
    // a remembered 45° does.
    const rotationDeg = floorMemory?.rotationDeg ?? wallAngleDeg;

    const base = {
      id: wallObject.id,
      xMm: placement.xMm,
      yMm: placement.yMm,
      widthMm: wallObject.widthMm,
      rotationDeg,
      heightMm: wallObject.heightMm,
      // Remember the hang height so a later floor→wall conversion can
      // restore it.
      wallYMm: wallObject.yMm,
      // Restore suspension, keeping absent absent — see the write side in
      // planMoveFloorToWall. Nothing on a wall can edit this value (there is
      // no wall-side notion of a bottom edge above the floor), so the memory
      // cannot have gone stale while the object was up there; restoring it
      // verbatim is the only reading available and the only one that makes a
      // mis-drag reversible.
      ...(floorMemory?.baseHeightMm !== undefined
        ? { baseHeightMm: floorMemory.baseHeightMm }
        : {})
    };

    let newFloorObject: FloorObject;
    // Declared outside the branch: the monitor-pedestal rule below has to know
    // whether this is a cabinet, and the branch is where that is decided.
    let monitorSizeMm: { widthMm: number; heightMm: number; depthMm: number } | undefined;
    if (wallObject.kind === "artwork") {
      // A monitor work coming down onto the floor re-seeds the CABINET's
      // geometry rather than inheriting the flat wall plane's width/height
      // and a nominal depth — the wall placement was a plain image (the
      // intent-wins drop law lets a monitor work hang), and standing it up
      // means standing up the equipment. Same size source as
      // placeArtworkOnFloor, so both routes onto the floor agree.
      const monitorArtwork = get().libraryArtworks.find(
        (candidate) => candidate.id === wallObject.artworkId
      );
      monitorSizeMm = isMonitorArtwork(monitorArtwork)
        ? monitorBoxSizeMm(monitorArtwork?.dimensions)
        : undefined;

      // NOTHING about a support is restored (schema v8): a pedestal stayed on
      // the floor while the work hung on the wall, and the work's remembered
      // baseHeightMm — carried by floorMemory exactly as before — is what puts
      // it back on top of one. Re-seating is geometric: if the restored
      // footprint overlaps a support at that height it is simply a rider again
      // (floor-supports spec §4, "Wall capture / restore").
      const restoredDepthMm =
        monitorSizeMm?.depthMm ?? floorDepthForWallArtwork(wallObject);

      newFloorObject = {
        ...base,
        ...(monitorSizeMm
          ? {
              widthMm: monitorSizeMm.widthMm,
              heightMm: monitorSizeMm.heightMm
            }
          : {}),
        kind: "artwork",
        artworkId: wallObject.artworkId,
        // `!== undefined` and a copy, mirroring the write side: an empty
        // array means "every face deliberately off" and must come back empty,
        // never collapsing to absent (which would resurrect the front+back
        // default and quietly rewrite a curatorial choice).
        ...(wallObject.floorMemory?.imageFaces !== undefined
          ? { imageFaces: [...wallObject.floorMemory.imageFaces] }
          : {}),
        depthMm: restoredDepthMm,
        ...(wallObject.displayDimensionsOverride
          ? { displayDimensionsOverride: wallObject.displayDimensionsOverride }
          : {})
      };
    } else {
      newFloorObject = {
        ...base,
        kind: "blocked-zone",
        depthMm: DEFAULT_FLOOR_OBJECT_DEPTH_MM
      };
    }

    // A BOX MONITOR coming down onto the floor gets its pedestal back (spec
    // §5): the support stayed on the floor while the work hung on the wall, so
    // an existing one under the landing point takes it — and only when there is
    // none does a fresh one appear. This is the same rule the checklist drop
    // applies, stated once per path because the restored baseHeightMm above is
    // memory and this is geometry: a work restored to 800mm with nothing under
    // it would draw as a cabinet floating in the air.
    let restoredPedestal: SupportFloorObject | null = null;
    if (newFloorObject.kind === "artwork" && monitorSizeMm) {
      const seat = seatOnAnyOverlappingSupport(
        {
          id: newFloorObject.id,
          centerMm: { xMm: newFloorObject.xMm, yMm: newFloorObject.yMm },
          widthMm: newFloorObject.widthMm,
          depthMm: newFloorObject.depthMm,
          rotationDeg: newFloorObject.rotationDeg
        },
        project.floorObjects
      );
      if (seat) {
        newFloorObject = { ...newFloorObject, baseHeightMm: seat.baseHeightMm };
      } else {
        restoredPedestal = monitorPedestalForPlacement({
          xMm: newFloorObject.xMm,
          yMm: newFloorObject.yMm,
          widthMm: newFloorObject.widthMm,
          depthMm: newFloorObject.depthMm,
          rotationDeg: newFloorObject.rotationDeg
        });
        newFloorObject = { ...newFloorObject, baseHeightMm: restoredPedestal.heightMm };
      }
    }

    // Selection survives for free: the id is preserved, and the
    // selection slots store the id (openings) / artworkId (artworks),
    // neither of which changes here.
    await applyEdit(
      `Move ${moveObjectNoun(wallObject.kind)}`,
      (current) => ({
        ...current,
        wallObjects: current.wallObjects.filter((object) => object.id !== wallObject.id),
        floorObjects: [
          ...current.floorObjects,
          ...(restoredPedestal ? [restoredPedestal] : []),
          newFloorObject
        ]
      })
    );
  }

  // floor → floor slide. No-op if nothing moved. No collision gate (floor
  // objects are unvalidated in v1), so it keeps its own applyEdit.
  async function planMoveFloorToFloor(
    project: Project,
    floorObject: FloorObject,
    placement: Extract<PlanPlacement, { anchor: "floor" }>,
    bypassSeating = false
  ): Promise<void> {
    if (floorObject.xMm === placement.xMm && floorObject.yMm === placement.yMm) {
      return;
    }

    // A dropped WORK seats (or unseats) on whatever pedestal it landed over.
    const seat =
      floorObject.kind === "artwork" && !bypassSeating
        ? resolveFloorSeat(floorObject, placement, project.floorObjects)
        : undefined;

    // A dragged SUPPORT carries its works, even when the caller sent only the
    // pedestal: plan expands the moving set before it gets here, but 3D's
    // object drag commits one object, and a pedestal that slid out from under
    // its works would be a lie about the room. Riders are read from the
    // PRE-move project, as everywhere else.
    const deltaMm = { xMm: placement.xMm - floorObject.xMm, yMm: placement.yMm - floorObject.yMm };
    const carriedIds =
      floorObject.kind === "support"
        ? new Set(
            getSupportRiders(floorObject, project.floorObjects, artworksById()).map(
              (rider) => rider.id
            )
          )
        : new Set<string>();

    const nextFloorObjects = project.floorObjects.map((object) => {
      if (object.id === floorObject.id) {
        return withFloorSeat({ ...object, xMm: placement.xMm, yMm: placement.yMm }, seat);
      }
      if (!carriedIds.has(object.id)) return object;
      return { ...object, xMm: object.xMm + deltaMm.xMm, yMm: object.yMm + deltaMm.yMm };
    });

    await applyEdit(`Move ${moveObjectNoun(floorObject.kind)}`, (current) => ({
      ...current,
      floorObjects: nextFloorObjects
    }));
  }

  // floor → wall conversion: restore the remembered hang height and
  // elevation height, reconstruct the kind-specific wall fields, then run the
  // shared collision gate via commitWallObjectEdit (identical to the old
  // inline validate+gate+applyEdit — `current === project` at commit time, so
  // the precomputed nextFloorObjects filter matches the old current-based one).
  async function planMoveFloorToWall(
    project: Project,
    floorObject: FloorObject,
    placement: Extract<PlanPlacement, { anchor: "wall" }>,
    allowOverlap: boolean
  ): Promise<void> {
    // Cases never convert between wall and floor (that machinery is
    // artwork-specific): a floor case that captures a wall must not become a
    // wall object. Refuse the conversion — the case stays on the floor.
    if (floorObject.kind === "case") {
      throw new Error("A display case cannot be moved onto a wall.");
    }
    // Floor → wall conversion is a creation on that wall, so it obeys the
    // same rule.
    if (refuseOpenWall(project, placement.wallId)) return;

    const base = {
      id: floorObject.id,
      wallId: placement.wallId,
      xMm: placement.xMm,
      yMm: floorObject.wallYMm,
      widthMm: floorObject.widthMm,
      heightMm: floorObject.heightMm
    };

    // The floor-only half of the object, parked for the trip. Absence
    // discipline, the unconditional rotationDeg marker and the staleness
    // decision are all documented on FloorMemory in domain/project.ts:295-330.
    const floorMemory: FloorMemory = {
      rotationDeg: floorObject.rotationDeg,
      ...(floorObject.baseHeightMm !== undefined
        ? { baseHeightMm: floorObject.baseHeightMm }
        : {})
    };

    let newWallObject: WallObject;
    if (floorObject.kind === "artwork") {
      // `!== undefined`, deliberately not a truthiness test: `imageFaces: []`
      // is a real curatorial state ("every face off") that is DIFFERENT from
      // absent ("never chosen", meaning front+back), and both must survive
      // verbatim. The array is copied so the memory can never alias the live
      // array held by an undo snapshot.
      const artworkFloorMemory: ArtworkFloorMemory = {
        ...floorMemory,
        ...(floorObject.imageFaces !== undefined
          ? { imageFaces: [...floorObject.imageFaces] }
          : {})
        // No support state is parked here (schema v8): the pedestal is its own
        // floor object and simply keeps standing while the work is on the wall,
        // exactly as a shelf does. `floorMemory.baseHeightMm` (above) is what
        // brings the work back down onto it.
      };
      newWallObject = {
        ...base,
        kind: "artwork",
        artworkId: floorObject.artworkId,
        floorMemory: artworkFloorMemory,
        ...(floorObject.displayDimensionsOverride
          ? { displayDimensionsOverride: floorObject.displayDimensionsOverride }
          : {})
      };
    } else {
      newWallObject = {
        ...base,
        kind: "blocked-zone",
        blocksPlacement: true,
        floorMemory
      };
    }

    const nextWallObjects = [...project.wallObjects, newWallObject];
    const nextFloorObjects = project.floorObjects.filter(
      (object) => object.id !== floorObject.id
    );

    await commitWallObjectEdit(
      `Move ${moveObjectNoun(floorObject.kind)}`,
      project,
      nextWallObjects,
      [floorObject.id],
      allowOverlap,
      {
        nextFloorObjects,
        // Landing on a wall makes it the elevation view's wall context,
        // same as a checklist drop. Selection is preserved as-is.
        extras: selectionWrite(project, get().selection, placement.wallId)
      }
    );
  }

  // Synchronous all-or-nothing batch commit. Persistence stays caller-owned
  // because arrange settling must finish state changes before awaiting.
  function commitWallObjectMoves(
    moves: { id: string; xMm: number; yMm: number; wallId?: string }[],
    label: string | ((movedCount: number) => string),
    allowOverlap: boolean,
    extras: EditExtras = {}
  ):
    | { status: "committed"; project: Project }
    | { status: "no-op" }
    | { status: "blocked" } {
    const project = get().project;
    if (!project) return { status: "no-op" };

    // A stale id (a member removed since the group was selected, e.g. by an
    // undo) is filtered out rather than treated as an error — the rest of
    // the group still moves.
    const applicable = moves.filter((move) =>
      project.wallObjects.some((wallObject) => wallObject.id === move.id)
    );
    if (applicable.length === 0) return { status: "no-op" };

    // A batch can re-anchor several members onto a foreign wall at once (the
    // 3D shelf assembly hopping walls). Refuse the WHOLE batch if any target
    // wall is open — committing the legal half would split the group apart,
    // the same all-or-nothing rule movePlanObjectsGroup applies.
    for (const move of applicable) {
      if (move.wallId && refuseOpenWall(project, move.wallId)) return { status: "blocked" };
    }

    const moveById = new Map(applicable.map((move) => [move.id, move]));
    const movedIds: string[] = [];
    const nextWallObjects = project.wallObjects.map((wallObject) => {
      const move = moveById.get(wallObject.id);
      if (!move) return wallObject;
      const nextWallId = move.wallId ?? wallObject.wallId;
      if (
        wallObject.wallId === nextWallId &&
        wallObject.xMm === move.xMm &&
        wallObject.yMm === move.yMm
      ) {
        return wallObject;
      }
      movedIds.push(wallObject.id);
      return { ...wallObject, wallId: nextWallId, xMm: move.xMm, yMm: move.yMm };
    });
    if (movedIds.length === 0) return { status: "no-op" };

    // Shared openings survive a batch as one opening or not at all: one half
    // in the batch drags the other, both halves in the batch are validated
    // against the finished draft. Classified pre-edit, and a refusal blocks
    // the whole batch — the same all-or-nothing rule as a collision.
    const paired = syncMovedPairHalves(project, nextWallObjects, movedIds);
    if (paired.status === "blocked") {
      set({ error: sharedOpeningRefusalMessage(paired.reason) });
      return { status: "blocked" };
    }

    // Reconcile the batch's own architecture before the gate, scoped to the
    // walls it touched, so a created twin is validated with everything else.
    const touchedOpeningWallIds = [
      ...new Set(
        [...project.wallObjects, ...nextWallObjects]
          .filter((object) => movedIds.includes(object.id) && isOpeningKind(object.kind))
          .map((object) => object.wallId)
      )
    ];
    const reconciled =
      touchedOpeningWallIds.length > 0
        ? reconcileSharedOpenings(project, paired.nextWallObjects, touchedOpeningWallIds)
        : { wallObjects: paired.nextWallObjects, validateIds: [] };

    // One collision blocks the entire batch.
    const placementWarnings = gatePlacementWarnings(
      project,
      reconciled.wallObjects,
      [...movedIds, ...paired.validateIds, ...reconciled.validateIds],
      allowOverlap
    );
    if (placementWarnings === null) return { status: "blocked" };

    const after = {
      ...project,
      wallObjects: reconciled.wallObjects,
      updatedAt: new Date().toISOString()
    };
    const resolvedLabel = typeof label === "function" ? label(movedIds.length) : label;
    pushEditEntry(
      { label: resolvedLabel, project: { before: project, after } },
      { placementWarnings, ...extras }
    );
    return { status: "committed", project: after };
  }

  const openingActions = createOpeningPlacementSlice({
    set,
    get,
    internals,
    commitWallObjectEdit,
    refuseOpenWall
  });

  const actions: PlacementSliceActions = {
    ...openingActions,
    async placeArtwork(artworkId, wallId, xMm, yMm, allowOverlap = false, opts) {
      const project = get().project;
      if (!project) return;

      const artwork = get().libraryArtworks.find((candidate) => candidate.id === artworkId);
      if (!artwork) return;
      if (!getProjectWalls(project).some((wall) => wall.id === wallId)) return;
      if (refuseOpenWall(project, wallId)) return;

      const alreadyPlaced =
        project.wallObjects.some((o) => o.kind === "artwork" && o.artworkId === artworkId) ||
        project.floorObjects.some((o) => o.kind === "artwork" && o.artworkId === artworkId);
      if (alreadyPlaced) {
        set({ error: ALREADY_PLACED_MESSAGE });
        return;
      }

      const aspect = await loadArtworkAspect(artwork);
      let placement = createArtworkPlacement(artwork, wallId, xMm, yMm, aspect);
      // Re-seat after the size is baked: the caller seated a possibly placeholder-sized ghost.
      if (opts?.seatOnShelfId) {
        const shelf = project.wallObjects.find(
          (o): o is ShelfWallObject =>
            o.kind === "shelf" && o.id === opts.seatOnShelfId && o.wallId === wallId
        );
        if (shelf) {
          // The FRAMED outer height: what stands on the slab is the outer edge
          // (mat + frame), and the bands are symmetric, so the stored center
          // sits half the OUTER height above the top face.
          const footprintHeightMm = getPlacementFootprintMm(placement, artwork).heightMm;
          placement = { ...placement, yMm: shelfTopYMm(shelf) + footprintHeightMm / 2 };
        }
      }
      const nextWallObjects = [...project.wallObjects, placement];

      await commitWallObjectEdit(
        "Place artwork",
        project,
        nextWallObjects,
        [placement.id],
        allowOverlap,
        {
          // Replace selection with the new placement, and make the wall it
          // was placed on the elevation view's wall context so toggling to
          // elevation shows this wall.
          extras: selectionWrite(
            { ...project, wallObjects: nextWallObjects },
            { kind: "objects", ids: [placement.id] },
            wallId
          )
        }
      );
    },

    async moveArtworkPlacement(wallObjectId, xMm, yMm, allowOverlap = false) {
      const project = get().project;
      if (!project) return;

      const target = project.wallObjects.find((wallObject) => wallObject.id === wallObjectId);
      if (!target || (target.xMm === xMm && target.yMm === yMm)) return;

      const nextWallObjects = project.wallObjects.map((wallObject) =>
        wallObject.id === wallObjectId ? { ...wallObject, xMm, yMm } : wallObject
      );

      // The UI previews the drag locally and calls this exactly once on
      // release (docs/plan.md §7) — one call here is already one undo
      // entry, nothing extra to batch.
      await commitWallObjectEdit(
        "Move artwork",
        project,
        nextWallObjects,
        [wallObjectId],
        allowOverlap
      );
    },

    async moveWallObjectPlacement(wallObjectId, wallId, xMm, yMm, allowOverlap = false) {
      const project = get().project;
      if (!project) return;

      const target = project.wallObjects.find((wallObject) => wallObject.id === wallObjectId);
      if (!target) return;

      // Same contract as moveArtworkPlacement: the UI previews the drag
      // locally and calls this exactly once on release, so one call here is
      // already one undo entry.
      await planMoveWithinWalls(project, target, { anchor: "wall", wallId, xMm }, allowOverlap, yMm);
    },

    async removePlacement(wallObjectId) {
      const project = get().project;
      if (!project) return;
      const isWallObject = project.wallObjects.some(
        (wallObject) => wallObject.id === wallObjectId
      );
      const isFloorObject = project.floorObjects.some(
        (floorObject) => floorObject.id === wallObjectId
      );
      if (!isWallObject && !isFloorObject) return;

      // Removes the placement only — checklist membership is a separate
      // concept (docs/plan.md §4.1) and is untouched here. Generic over
      // object kind, so this same action deletes an opening or a
      // floor-placed object too (ids are unique across both arrays) —
      // there's no checklist-membership concept to preserve for those.
      //
      // Shared-wall full-sync delete (spec §5.5): removing a paired
      // door/window removes its twin in the same commit, so the two rooms
      // never diverge. (Deleting a whole ROOM only disconnects the neighbor's
      // opening — that cascade is elsewhere and deliberately unchanged.)
      // clearOpeningPartners still clears any other surviving partner's
      // connectsToObjectId that pointed at a removed opening, so no dangling
      // pairing ref persists.
      const removedIds = includePairedOpenings(project.wallObjects, [wallObjectId]);

      const nextProject: Project = {
        ...project,
        wallObjects: clearOpeningPartners(
          project.wallObjects.filter((wallObject) => !removedIds.has(wallObject.id)),
          removedIds
        ),
        // A removed PEDESTAL sets its works on the floor in the same commit, so
        // one undo puts the box and the heights back together.
        floorObjects: clearRidersOfRemovedSupports(project, removedIds).filter(
          (floorObject) => !removedIds.has(floorObject.id)
        )
      };

      await applyEdit("Remove from wall", () => nextProject);
      // AFTER the commit: persist() clears `error` on its way in, so a notice
      // set before this line would be wiped by the very edit it describes.
      noticeRemovedShelfRiders(project, removedIds);
      noticeRemovedSupportRiders(project, removedIds);
    },

    async placeArtworkOnFloor(artworkId, xMm, yMm, opts) {
      const project = get().project;
      if (!project) return;

      const artwork = get().libraryArtworks.find((candidate) => candidate.id === artworkId);
      if (!artwork) return;

      const alreadyPlaced =
        project.wallObjects.some((o) => o.kind === "artwork" && o.artworkId === artworkId) ||
        project.floorObjects.some((o) => o.kind === "artwork" && o.artworkId === artworkId);
      if (alreadyPlaced) {
        set({ error: ALREADY_PLACED_MESSAGE });
        return;
      }

      // A box monitor's floor object is the CABINET, not the work: a 4:3 face
      // scaled off whatever the work records, MONITOR_DEPTH_MM deep. It
      // deliberately does NOT take the flat-artwork path — the image's own
      // aspect and depth describe the video, not the equipment playing it.
      // (A pedestal is not part of this height: it is a separate support floor
      // object — see createSupport.ts's monitorPedestalForPlacement.)
      const isMonitor = isMonitorArtwork(artwork);
      const aspect = isMonitor ? undefined : await loadArtworkAspect(artwork);
      const { widthMm, heightMm, depthMm } = isMonitor
        ? monitorBoxSizeMm(artwork.dimensions)
        : {
            ...getEffectivePlacementSizeMm(artwork.dimensions, aspect),
            // A floor-standing work's real depth if known, else a squarish
            // footprint off its width, else the editable default (see
            // effectiveFloorDepthMm — shared with plan/3D rendering).
            depthMm: effectiveFloorDepthMm(artwork.dimensions)
          };
      const floorObject: ArtworkFloorObject = {
        id: newId(),
        kind: "artwork",
        artworkId,
        xMm,
        yMm,
        widthMm,
        depthMm,
        rotationDeg: 0,
        heightMm,
        // Remembered hang-height center for a later floor→wall conversion.
        wallYMm: project.defaultCenterlineHeightMm
      };

      // The drop's seat, resolved AFTER the real size is baked (the ghost the
      // curator aimed with may have been placeholder-sized). Two outcomes, in
      // this order: a pedestal already under the drop point takes the work, and
      // otherwise a BOX MONITOR brings its own — the 2026-08-28 default stand,
      // now an object rather than an absent field (floor-supports spec §5).
      const seat = opts?.bypassSeating
        ? null
        : seatOnAnyOverlappingSupport(
            { centerMm: { xMm, yMm }, widthMm, depthMm, rotationDeg: 0 },
            project.floorObjects
          );
      const pedestal =
        seat || !isMonitor || opts?.bypassSeating
          ? null
          : monitorPedestalForPlacement({ xMm, yMm, widthMm, depthMm, rotationDeg: 0 });
      const baseHeightMm = seat?.baseHeightMm ?? pedestal?.heightMm;
      const placed: ArtworkFloorObject =
        baseHeightMm === undefined ? floorObject : { ...floorObject, baseHeightMm };
      // The pedestal goes in BEFORE the work: plan and 3D draw floor objects in
      // stored order, so the box has to precede what stands on it.
      const nextFloorObjects = [
        ...project.floorObjects,
        ...(pedestal ? [pedestal] : []),
        placed
      ];

      // Floor objects get no bounds/collision validation in v1 (no wall
      // bounds; 2-D footprint collision is a v2 candidate) — an empty
      // validate-ids list keeps the shared gate a no-op here.
      await commitWallObjectEdit(
        "Place artwork",
        project,
        project.wallObjects,
        [],
        true,
        {
          nextFloorObjects,
          // Replace selection with the new floor placement — the WORK, never
          // the pedestal that came with it.
          extras: selectionWrite(
            { ...project, floorObjects: nextFloorObjects },
            { kind: "objects", ids: [placed.id] },
            get().wallContextId
          )
        }
      );
    },

    async setArtworkPlacementForm(artworkId, form, allowOverlap = false) {
      const project = get().project;
      if (!project) return;

      const wallObject = project.wallObjects.find(
        (object): object is ArtworkWallObject =>
          object.kind === "artwork" && object.artworkId === artworkId
      );
      const floorObject = project.floorObjects.find(
        (object): object is ArtworkFloorObject =>
          object.kind === "artwork" && object.artworkId === artworkId
      );

      // Unplaced: there is no placement to convert, so the library flag is the
      // whole answer — it is what the inspector reads back, and what the work
      // is understood to be until it lands somewhere. It no longer decides
      // where a checklist drop may land: that follows the drop point on both
      // surfaces now (floatPolicyForKind), so the flag is a default, not a
      // gate.
      if (!wallObject && !floorObject) {
        await get().updateArtwork(artworkId, { placementForm: form });
        return;
      }

      // --- wall → floor ---------------------------------------------------
      if (wallObject) {
        if (form === "wall") return;

        const wall = getFloorWalls(selectLegacyFloor(project)).find(
          (candidate) => candidate.id === wallObject.wallId
        );
        if (!wall) {
          set({
            error: "Can’t stand it on the floor. The wall it hangs on can’t be found."
          });
          return;
        }

        // Land it where it already is: same point along the wall, shifted off
        // the centerline into the room by half its own footprint depth, so the
        // work's back sits flat against the wall face it just left. That is
        // what getWallObjectPlanRect's offsetToViewerSide computes, and the
        // depth it is given has to be the depth planMoveWallToFloor commits —
        // hence the shared floorDepthForWallArtwork.
        //
        // The flatness is best-effort, not a guarantee: planMoveWallToFloor
        // prefers a REMEMBERED plan angle over the wall's own when the work
        // has been on the floor before, and an offset derived from the wall's
        // angle no longer squares the object's back to the wall once it turns
        // to face 45°. Accepted deliberately — this is a starting point the
        // curator drags, not a placement anyone should have to accept.
        const planRect = getWallObjectPlanRect(
          wall,
          wallObject,
          floorDepthForWallArtwork(wallObject),
          true
        );
        await planMoveWallToFloor(project, wallObject, {
          anchor: "floor",
          xMm: planRect.centerXMm,
          yMm: planRect.centerYMm
        });
        return;
      }

      // --- floor → wall ---------------------------------------------------
      if (!floorObject) return; // unreachable — narrows the type below.
      if (form === "floor") return;

      // Placeable walls only: an open wall has no surface to hang on, so it
      // must not even be a candidate for "nearest".
      const walls = getPlaceableFloorWalls(selectLegacyFloor(project));
      const nearest = findNearestWall(
        { xMm: floorObject.xMm, yMm: floorObject.yMm },
        walls,
        // No distance limit. Unlike a plan drag — where the capture radius is
        // what tells a deliberate wall grab apart from a slide past one — this
        // is an explicit request to hang the work, and refusing it because the
        // work happens to stand mid-room would be inexplicable.
        Number.POSITIVE_INFINITY
      );
      if (!nearest) {
        set({ error: "Can’t hang it. There’s no wall here it can hang on." });
        return;
      }

      const wall = walls.find((candidate) => candidate.id === nearest.wallId);
      if (!wall) return; // unreachable — findNearestWall only reports these walls.

      // Same clamp resolveOnWall applies to a plan drag (planSnapTargets.ts):
      // keep the work's full width on the wall, and centre it when the wall is
      // shorter than the work and there is no valid range at all. Without it a
      // work standing near a corner would hang half off the end of the wall.
      const halfWidthMm = floorObject.widthMm / 2;
      const maxXMm = wall.lengthMm - halfWidthMm;
      const xMm =
        maxXMm < halfWidthMm
          ? wall.lengthMm / 2
          : clamp(nearest.xAlongMm, halfWidthMm, maxXMm);

      await planMoveFloorToWall(
        project,
        floorObject,
        { anchor: "wall", wallId: nearest.wallId, xMm },
        allowOverlap
      );
    },

    async placeCaseFromPlan(placement) {
      const project = get().project;
      if (!project) return;

      // Wall anchor → wall case; floor anchor → freestanding floor case. Both
      // ride the shared commit path (floor objects and cases carry no wall
      // bounds/collision to validate in v1, so an empty validate-ids list
      // keeps the gate a no-op) and select the new object.
      if (placement.anchor === "wall") {
        if (refuseOpenWall(project, placement.wallId)) return;
        const wallCase = createWallCase(placement.wallId, placement.xMm);
        const nextWallObjects = [...project.wallObjects, wallCase];
        await commitWallObjectEdit("Add display case", project, nextWallObjects, [], true, {
          extras: selectionWrite(
            { ...project, wallObjects: nextWallObjects },
            { kind: "objects", ids: [wallCase.id] },
            get().wallContextId
          )
        });
        return;
      }

      const floorCase = createFloorCase(placement.xMm, placement.yMm);
      await commitWallObjectEdit("Add display case", project, project.wallObjects, [], true, {
        nextFloorObjects: [...project.floorObjects, floorCase],
        extras: selectionWrite(
          { ...project, floorObjects: [...project.floorObjects, floorCase] },
          { kind: "objects", ids: [floorCase.id] },
          get().wallContextId
        )
      });
    },

    // The inspector-side counterpart to placeCaseFromPlan: with a wall already
    // selected there is no click point to classify, so this only ever makes
    // the hung kind (a freestanding case has no wall to belong to — it stays
    // a plan-tool placement). Hangs at the wall's midpoint at the default
    // mount height. Cases never block or pair, so — as in placeCaseFromPlan —
    // there is nothing to validate.
    async addWallCase(wallId) {
      const project = get().project;
      if (!project) return;

      const wall = getProjectWalls(project).find((candidate) => candidate.id === wallId);
      if (!wall) return;
      if (refuseOpenWall(project, wallId)) return;

      const wallCase = createWallCase(wallId, wall.lengthMm / 2);
      const nextWallObjects = [...project.wallObjects, wallCase];
      await commitWallObjectEdit("Add display case", project, nextWallObjects, [], true, {
        extras: selectionWrite(
          { ...project, wallObjects: nextWallObjects },
          { kind: "objects", ids: [wallCase.id] },
          get().wallContextId
        )
      });
    },

    async updateWallCase(wallObjectId, changes) {
      const project = get().project;
      if (!project) return;

      const target = project.wallObjects.find((object) => object.id === wallObjectId);
      if (!target || target.kind !== "case") return;

      const keys = ["xMm", "yMm", "widthMm", "heightMm", "depthMm"] as const;
      const hasChange = keys.some(
        (key) => changes[key] !== undefined && changes[key] !== target[key]
      );
      if (!hasChange) return;

      const nextWallObjects = project.wallObjects.map((object) =>
        object.id === wallObjectId && object.kind === "case"
          ? { ...object, ...changes }
          : object
      );

      // Cases never block placement and never pair, so there is nothing to
      // mirror; the collision gate still runs (a case can overlap other wall
      // objects, treated blocked-zone-style) via the shared commit path.
      await commitWallObjectEdit(
        "Edit display case",
        project,
        nextWallObjects,
        [wallObjectId],
        true
      );
    },

    async addShelfUnderWallArtwork(wallObjectId) {
      const project = get().project;
      if (!project) return;

      const work = project.wallObjects.find(
        (object): object is ArtworkWallObject =>
          object.kind === "artwork" && object.id === wallObjectId
      );
      if (!work) return;
      if (refuseOpenWall(project, work.wallId)) return;

      // The work's FRAMED OUTER footprint, not its stored image box: the frame
      // (and mat) is what physically rests on the slab, and the rider test
      // (shelfRiders.ts) measures that same outer bottom edge against the top
      // face — so seating the slab under the outer edge is what makes this work
      // an actual rider of the shelf it just got, with no frame overlapping the
      // slab. An unframed work resolves to its stored box, unchanged.
      const foot = withArtworkFootprintFromMap(work, artworksById());
      const shelf = createShelf({
        wallId: work.wallId,
        xMm: work.xMm,
        topMm: foot.yMm - foot.heightMm / 2,
        widthMm: foot.widthMm + 2 * SHELF_END_MARGIN_MM
      });
      const nextWallObjects = [...project.wallObjects, shelf];

      // Shelves never block and never pair — nothing to validate, same as a
      // case (allowOverlap: true still surfaces the warning without gating).
      await commitWallObjectEdit("Add shelf", project, nextWallObjects, [shelf.id], true, {
        // BOTH objects: the point of the one-click action is a little assembly
        // the curator can immediately drag as one.
        extras: selectionWrite(
          { ...project, wallObjects: nextWallObjects },
          { kind: "objects", ids: [work.id, shelf.id] },
          get().wallContextId
        )
      });
    },

    async updateShelf(wallObjectId, changes) {
      const project = get().project;
      if (!project) return;

      const target = project.wallObjects.find(
        (object): object is ShelfWallObject =>
          object.kind === "shelf" && object.id === wallObjectId
      );
      if (!target) return;

      const nextXMm = changes.xMm ?? target.xMm;
      const nextThicknessMm = changes.heightMm ?? target.heightMm;
      // What the edit asks the TOP face to be. A yMm edit is read as a move of
      // the whole slab at its CURRENT thickness (so "up 100" is up 100 for the
      // works standing on it); a thickness/width/depth edit names no top at
      // all, so the existing one is kept and yMm is recomputed beneath it.
      const currentTopMm = shelfTopYMm(target);
      const nextTopMm =
        changes.yMm !== undefined ? changes.yMm + target.heightMm / 2 : currentTopMm;
      const nextYMm = shelfCenterYMmForTop(nextTopMm, nextThicknessMm);

      const nextShelf: ShelfWallObject = {
        ...target,
        xMm: nextXMm,
        yMm: nextYMm,
        widthMm: changes.widthMm ?? target.widthMm,
        heightMm: nextThicknessMm,
        depthMm: changes.depthMm ?? target.depthMm
      };
      const keys = ["xMm", "yMm", "widthMm", "heightMm", "depthMm"] as const;
      if (keys.every((key) => nextShelf[key] === target[key])) return;

      // Riders are derived from the PRE-EDIT geometry, exactly as every other
      // move path derives them at gesture start: what the shelf was carrying
      // when the edit was typed is what it carries away.
      const deltaXMm = nextXMm - target.xMm;
      const deltaTopMm = nextTopMm - currentTopMm;
      const riderIds =
        deltaXMm !== 0 || deltaTopMm !== 0
          ? getShelfRiders(target, project.wallObjects, artworksById()).map(
              (rider) => rider.id
            )
          : [];
      const riderIdSet = new Set(riderIds);

      const nextWallObjects = project.wallObjects.map((object) => {
        if (object.id === wallObjectId) return nextShelf;
        if (!riderIdSet.has(object.id)) return object;
        return { ...object, xMm: object.xMm + deltaXMm, yMm: object.yMm + deltaTopMm };
      });

      // One commit — so one undo entry puts the slab and its works back
      // together — and the riders are validated too, because carrying them is
      // what can push one off the end of the wall or onto a neighbour.
      await commitWallObjectEdit(
        "Edit shelf",
        project,
        nextWallObjects,
        [wallObjectId, ...riderIds],
        true
      );
    },

    async commitPlanMove(objectId, placement, allowOverlap = false, bypassSeating = false) {
      const project = get().project;
      if (!project) return;

      const wallObject = project.wallObjects.find((object) => object.id === objectId);
      const floorObject = project.floorObjects.find((object) => object.id === objectId);
      if (!wallObject && !floorObject) return;

      // Classify the drag by source (wall/floor object) × target
      // (placement.anchor) and delegate to the matching case handler.

      // --- Source: wall object -------------------------------------------
      if (wallObject) {
        if (placement.anchor === "wall") {
          await planMoveWithinWalls(project, wallObject, placement, allowOverlap);
          return;
        }
        await planMoveWallToFloor(project, wallObject, placement);
        return;
      }

      // --- Source: floor object ------------------------------------------
      if (!floorObject) return; // unreachable — narrows the type below.

      if (placement.anchor === "floor") {
        await planMoveFloorToFloor(project, floorObject, placement, bypassSeating);
        return;
      }

      await planMoveFloorToWall(project, floorObject, placement, allowOverlap);
    },

    // A direct group drag with no active session: one "Move N objects" undo
    // entry via the shared commit path. (When a session is active the drag
    // routes into setArrangeSessionPreview instead — see App.tsx.)
    async moveWallObjectsGroup(moves, allowOverlap = false) {
      const result = commitWallObjectMoves(
        moves,
        (count) => `Move ${count} objects`,
        allowOverlap
      );
      if (result.status === "committed") await persist(result.project);
    },

    async movePlanObjectsGroup(moves, allowOverlap = false, bypassSeating = false) {
      const project = get().project;
      if (!project) return;

      const wallMoveById = new Map(
        moves
          .filter((move) => project.wallObjects.some((wallObject) => wallObject.id === move.id))
          .map((move) => [move.id, move])
      );
      const floorMoveById = new Map(
        moves
          .filter((move) =>
            project.floorObjects.some((floorObject) => floorObject.id === move.id)
          )
          .map((move) => [move.id, move])
      );
      if (wallMoveById.size === 0 && floorMoveById.size === 0) return;

      // A group drag can re-anchor several members onto a foreign wall at
      // once. Refuse the whole move if ANY member would land on an open wall
      // — committing the legal half would silently split the group apart.
      for (const move of wallMoveById.values()) {
        if (move.wallId && refuseOpenWall(project, move.wallId)) return;
      }

      const movedWallIds: string[] = [];
      const nextWallObjects = project.wallObjects.map((wallObject) => {
        const move = wallMoveById.get(wallObject.id);
        if (!move) return wallObject;
        // A move.wallId re-anchors an artwork member onto a different wall
        // (group drag onto a foreign wall); absent, the member slides along
        // its own wall. Either way the hang height and size carry over
        // unchanged — the plan view has no notion of hang height, so yMm (if
        // present on the move) is ignored — mirroring commitPlanMove's
        // wall→wall branch. The collision gate below validates the new wall.
        const nextWallId = move.wallId ?? wallObject.wallId;
        if (wallObject.wallId === nextWallId && wallObject.xMm === move.xMm) return wallObject;
        movedWallIds.push(wallObject.id);
        return { ...wallObject, wallId: nextWallId, xMm: move.xMm };
      });

      const movedFloorIds: string[] = [];
      // Riders CARRIED by a support in this batch. Two populations, one rule:
      // a rider the caller already listed (plan expands the moving set before
      // it commits) travelled rigidly and must not be re-seated, and a rider the
      // caller did NOT list (the 3D drag commits the pedestal alone) is
      // translated here by its support's delta so it travels anyway. Either way
      // a carried work keeps its baseHeightMm: it moved WITH the top face, it
      // did not land on a new one.
      const carriedDeltaById = new Map<string, { xMm: number; yMm: number }>();
      for (const floorObject of project.floorObjects) {
        if (floorObject.kind !== "support") continue;
        const move = floorMoveById.get(floorObject.id);
        if (!move) continue;
        const deltaMm = {
          xMm: move.xMm - floorObject.xMm,
          yMm: (move.yMm ?? floorObject.yMm) - floorObject.yMm
        };
        for (const rider of getSupportRiders(floorObject, project.floorObjects, artworksById())) {
          if (carriedDeltaById.has(rider.id)) continue;
          carriedDeltaById.set(rider.id, floorMoveById.has(rider.id) ? { xMm: 0, yMm: 0 } : deltaMm);
        }
      }

      const nextFloorObjects = project.floorObjects.map((floorObject) => {
        const move = floorMoveById.get(floorObject.id);
        const carriedDelta = carriedDeltaById.get(floorObject.id);
        if (!move) {
          if (!carriedDelta || (carriedDelta.xMm === 0 && carriedDelta.yMm === 0)) {
            return floorObject;
          }
          return {
            ...floorObject,
            xMm: floorObject.xMm + carriedDelta.xMm,
            yMm: floorObject.yMm + carriedDelta.yMm
          };
        }
        const yMm = move.yMm ?? floorObject.yMm;
        if (floorObject.xMm === move.xMm && floorObject.yMm === yMm) return floorObject;
        movedFloorIds.push(floorObject.id);
        return { ...floorObject, xMm: move.xMm, yMm };
      });

      // Seating runs against the COMPLETED draft, so a work dragged together
      // with the pedestal it is about to stand on is judged against where that
      // pedestal ended up, not where it started.
      const seatedFloorObjects = bypassSeating
        ? nextFloorObjects
        : nextFloorObjects.map((floorObject) => {
            if (floorObject.kind !== "artwork") return floorObject;
            if (!floorMoveById.has(floorObject.id)) return floorObject;
            if (carriedDeltaById.has(floorObject.id)) return floorObject;
            const before = project.floorObjects.find(
              (object) => object.id === floorObject.id
            );
            if (!before) return floorObject;
            return withFloorSeat(
              floorObject,
              resolveFloorSeat(before, floorObject, nextFloorObjects)
            );
          });

      if (movedWallIds.length === 0 && movedFloorIds.length === 0) return;

      // Shared openings first, against the pre-edit classification and the
      // COMPLETED draft: one half in the batch drags its twin, both halves in
      // the batch are validated to still be one aligned opening on the same
      // boundary. This runs BEFORE normalization so a severing repair cannot
      // pre-empt the refusal.
      const paired = syncMovedPairHalves(project, nextWallObjects, movedWallIds);
      if (paired.status === "blocked") {
        set({ error: sharedOpeningRefusalMessage(paired.reason) });
        return;
      }

      // One normalization pass over the COMPLETED draft. Doing it per-object
      // inside the map above would be order-dependent: the first twin's move
      // would be judged against the second twin's not-yet-applied wall and
      // sever a pair that the finished batch leaves perfectly valid (dragging
      // both halves onto a new shared wall together must keep them paired).
      const pairedWallObjects = normalizeOpeningPairs({
        ...project,
        wallObjects: paired.nextWallObjects
      }).project.wallObjects;

      // Floor objects get no bounds/collision validation in v1 (see
      // placeArtworkOnFloor) — only the wall-anchored members are checked.
      // The label counts what the USER moved; a twin dragged along is still
      // validated, so it joins validateIds without inflating the count.
      // Reconcile the batch too: a group drag can carry an UNPAIRED opening
      // onto (or off) a shared boundary just as a single drag can, and this
      // path commits through the same gate. Both the pre-edit and post-edit
      // walls of every moved opening are in scope, because a re-anchor
      // leaves one boundary and joins another.
      const movedOpeningWallIds = [
        ...new Set(
          [...project.wallObjects, ...pairedWallObjects]
            .filter((object) => movedWallIds.includes(object.id) && isOpeningKind(object.kind))
            .map((object) => object.wallId)
        )
      ];

      await commitWallObjectEdit(
        `Move ${movedWallIds.length + movedFloorIds.length} objects`,
        project,
        pairedWallObjects,
        [...movedWallIds, ...paired.validateIds],
        allowOverlap,
        {
          nextFloorObjects: seatedFloorObjects,
          ...(movedOpeningWallIds.length > 0
            ? { reconcileWallIds: movedOpeningWallIds }
            : {})
        }
      );
    },

    async removeSelectedPlacements() {
      const project = get().project;
      const selectedIds = objectIdsOf(get().selection);
      if (!project || selectedIds.length === 0) return;

      const idSet = new Set(selectedIds);
      const removedCount =
        project.wallObjects.filter((wallObject) => idSet.has(wallObject.id)).length +
        project.floorObjects.filter((floorObject) => idSet.has(floorObject.id)).length;
      if (removedCount === 0) return;

      const label = removedCount === 1 ? "Remove 1 object" : `Remove ${removedCount} objects`;

      // Keyboard and multi-selection deletion obey the same shared-wall
      // full-sync contract as removePlacement: selecting either face removes
      // both stored halves of a paired door/window in this one commit. Keep
      // the label based on the user's selected objects; mirrored twins are a
      // storage detail rather than an additional selected object.
      const removedIds = includePairedOpenings(project.wallObjects, idSet);
      const nextProject: Project = {
        ...project,
        wallObjects: clearOpeningPartners(
          project.wallObjects.filter((wallObject) => !removedIds.has(wallObject.id)),
          removedIds
        ),
        floorObjects: clearRidersOfRemovedSupports(project, removedIds).filter(
          (floorObject) => !removedIds.has(floorObject.id)
        )
      };

      await applyEdit(
        label,
        () => nextProject,
        selectionWrite(project, NO_SELECTION, get().wallContextId)
      );
      // Same notices as removePlacement — this is the keyboard Delete path, and
      // a shelf removed here leaves its works behind exactly the same way, a
      // pedestal sets them on the floor exactly the same way.
      noticeRemovedShelfRiders(project, removedIds);
      noticeRemovedSupportRiders(project, removedIds);
    },
  };

  return { actions, commitWallObjectEdit, commitWallObjectMoves };
}
