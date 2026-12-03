import type {
  Artwork,
  ArtworkDisplayAs,
  Dimensions,
  FloorObject,
  FloorObjectFace,
  FloorSupportKind,
  Project,
  RoomPlacement,
  WallObject
} from "../project";
import { effectiveDisplayAs, effectiveWallArtworkDepthMm } from "../placement/artworkForm";
import { resolveFloorStandsOn } from "../placement/floorRiders";
import { faceWallId, getFreestandingFaces } from "./freestandingWalls";
import { buildFloorWallsById, evaluateOpeningPairWith } from "./openingConnections";
import { isPointInPolygon, signedAreaMm2 } from "./polygon";
import { unitLeftNormalOrZero } from "./vector";
import { getWallsWithGeometry } from "./walls";
import { getRooms } from "../floorplan/floorViews";
import { selectLegacyFloor } from "../floorplan/legacyFloor";
import { throughCopyOf, throughOpeningsBySurface } from "../floorplan/throughOpenings";

// Pure derivation: Project -> a serializable 3D scene description. NO three.js
// imports live here so the whole thing is unit-testable. The render layer
// (src/app/components/three) consumes this and never does coordinate math.
//
// All coordinates are floor-space millimetres (plan x/y), i.e. the same space
// the Konva plan view draws in. The render layer applies the single mm->world
// scale and the plan(x,y) -> three(x,z) axis mapping.

export type Vec2 = {
  xMm: number;
  yMm: number;
};

// Door/window cutout in wall-local coordinates (x along the wall from `start`,
// y up from the floor). No holes are emitted in M1 — the type and the empty
// `holes` array exist so the scene contract is stable when openings land (M3).
export type Hole3d = {
  kind: "door" | "window";
  // The source WallObject's id. Added for the hinged-door leaf (spec §6): the
  // leaf SELECTS THE DOOR, unlike the flat cap plane which selects the wall,
  // so the render layer needs a real object id to hand to onSelectObject.
  // Always set (every hole comes from a stored WallObject) even though only
  // doors currently consume it, so callers never have to branch on kind first.
  objectId: string;
  xMinMm: number;
  xMaxMm: number;
  yMinMm: number;
  yMaxMm: number;
  clamped: boolean; // true if the source object overflowed wall bounds
  treatment: "open" | "capped";
  connectedRoomId?: string;
  // Present only for a HINGED door (DoorWallObject.leaf set) whose hole wins
  // the shared-connection dedup below. hingeAtMinX is already remapped into
  // PANEL-local x — the render layer never needs to know about authored
  // direction or room winding, only which side of ITS OWN xMin/xMax the
  // hinge sits on. Swing side is deliberately not carried: the door is drawn
  // SHUT in 3D, so only the hinge (which sets the knob's latch-side x)
  // matters — see the derivation site for the swing-is-symmetric argument.
  leaf?: { hingeAtMinX: boolean };
};

// Wall-local axis-aligned rectangle; x along wall, y up.
export type Rect3d = {
  xMinMm: number;
  xMaxMm: number;
  yMinMm: number;
  yMaxMm: number;
};

// A wall blocked zone: the rect plus the id of the WallObject it was derived
// from. The id is what makes the drawn wash SELECTABLE — a zone is a real
// placed object with its own inspector, so clicking it must select the zone
// and not the wall behind it (the same reason Hole3d carries `objectId` for
// the hinged leaf). Without it the render layer had nothing to hand
// onSelectObject and the wash was necessarily inert.
export type WallBlockedZone3d = Rect3d & {
  objectId: string;
};

// Wall-local, center-anchored artwork placement. The placement's stored size
// is already placeholder-resolved (placeArtwork.ts), so no sizing rules live
// here; `status` (from the joined Artwork record) drives only the uncertainty
// treatment. assetId/status are undefined when the artwork record is missing
// — same neutral fallback the elevation view uses.
export type WallArtwork3d = {
  objectId: string;
  artworkId: string;
  assetId?: string;
  status?: Dimensions["status"];
  xMm: number; // wall-local center along the wall, measured from `start`
  yMm: number; // wall-local center, 0 = floor
  widthMm: number;
  heightMm: number;
  // How far the work physically stands off the wall face: a deep canvas, a
  // shadow box, a relief. Resolved by effectiveWallArtworkDepthMm from the
  // placement's override or the joined record (there is no stored depth on the
  // wall object itself), and emitted ONLY when the work is genuinely deep — a
  // flat work's entry keeps exactly the key set it had before deep works
  // existed, so every consumer that never learned about protrusion keeps
  // drawing it flat on the wall. Absence is the encoding, not 0, exactly as it
  // is for FloorObject3d.baseHeightMm.
  depthMm?: number;
};

// A floor-placed object (artwork pedestal-box or blocked zone), floor-space
// center coordinates — floor objects are stored in floor-space already, so no
// placement transform applies. rotationDeg keeps the plan-space convention;
// the render layer owns the single plan->three yaw mapping.
export type FloorObject3d = {
  objectId: string;
  // "case" is a freestanding vitrine: the render layer draws a glass box
  // (FLOOR_CASE_BOX_HEIGHT_MM tall at the top) on legs filling the remainder.
  // "support" is a pedestal or plinth: the render layer draws a plain box to
  // its top face, plus the case-glass bonnet when one is present.
  kind: "artwork" | "blocked-zone" | "case" | "support";
  artworkId?: string;
  assetId?: string;
  status?: Dimensions["status"];
  // Which faces of the box carry the image (artwork only). Passed through
  // VERBATIM, including the difference between absent and empty: absent means
  // "never chosen" and resolves to DEFAULT_FLOOR_OBJECT_IMAGE_FACES, empty
  // means every face deliberately off. Resolving the default here would erase
  // that distinction and hard-code today's default into every derived scene.
  // The render layer resolves it (floorObjectImageFaces.ts).
  imageFaces?: FloorObjectFace[];
  // How this work is displayed — the RESOLVED type (effectiveDisplayAs), same
  // as plan/elevation/PDF, not the raw Artwork.displayAs field: an auto work
  // (medium-derived, or "framed" by mat/frame) resolves here exactly as it
  // does everywhere else, so this key can never disagree with what those views
  // draw. Emitted ONLY when the resolved type is not "framed" — the fallback
  // every record already reads as — so a plain work's scene entry keeps
  // exactly the key set it had before display types existed and the render
  // layer's dispatch (SceneRooms) stays a single equality test. "monitor"
  // makes the render layer draw a CRT cabinet instead of the neutral image box.
  displayAs?: ArtworkDisplayAs;
  // Support-only (kind === "support"), so every other entry keeps exactly the
  // key set it had before supports became objects. `heightMm` below is the
  // support's TOP FACE; the bonnet rises from there.
  //
  // Nothing on a rider says it is a rider: a work standing on a pedestal simply
  // has baseHeightMm equal to the pedestal's heightMm, which is where the
  // render layer already puts it.
  supportKind?: FloorSupportKind;
  bonnetHeightMm?: number;
  // The WORK's own recorded dimensions (artwork only) — deliberately NOT the
  // same numbers as widthMm/heightMm below, which size the OBJECT STANDING ON
  // THE FLOOR (a projection board, a plinth, a sculpture's bounding box). The
  // two coincide at placement, when placeArtworkOnFloor seeds the box from the
  // artwork's effective size, and diverge the moment a curator resizes the
  // board. The render layer draws the image at THIS size, centered on each
  // chosen face, so widening the board can never stretch the image
  // (floorObjectImageFaces.ts owns that rule).
  //
  // Emitted per axis, only when the artwork actually records it: an unmeasured
  // axis has to stay distinguishable from a measured one, because the render
  // layer's fallback for "we don't know" (contain the texture's native aspect
  // in the face) is different from — and better than — any number invented
  // here. Absence is the encoding, as it is for imageFaces and baseHeightMm.
  artworkWidthMm?: number;
  artworkHeightMm?: number;
  xMm: number;
  yMm: number;
  widthMm: number;
  depthMm: number;
  heightMm: number;
  rotationDeg: number;
  // Height of the object's BOTTOM edge above the floor (FloorObjectBase.
  // baseHeightMm — read its TRAP note before touching this: it is not wallYMm).
  // Emitted ONLY when the object is genuinely suspended, so a floor-resting
  // object's scene entry keeps exactly the key set it had before suspension
  // existed and every consumer that never learned about it keeps drawing the
  // object on the floor. Absence is the encoding for "resting", not 0.
  baseHeightMm?: number;
  // Where a suspended object's rigging terminates. THERE IS NO CEILING
  // GEOMETRY IN THIS APP — a room is a floor polygon plus wall panels (Room3d)
  // and nothing renders a lid — so "hung from the ceiling" has to resolve to
  // the only vertical datum that exists: the containing room's `heightMm`
  // (the room-level height, not any one wall's, for the same reason camera
  // framing uses it — an open wall emits no panel at all).
  //
  // Set only alongside baseHeightMm, and only when the object's center
  // actually falls inside some room's floor polygon. A suspended object
  // dragged out onto the bare void between rooms has nothing to hang from, and
  // the render layer must then draw no wires rather than invent a height.
  suspensionAnchorHeightMm?: number;
};

// Wall-local, center-anchored didactic text panel. Like artworks it rides the
// wall face; the render layer draws the shared skeleton look (no real text).
export type WallText3d = {
  objectId: string;
  xMm: number; // wall-local center along the wall, from `start`
  yMm: number; // wall-local center, 0 = floor
  widthMm: number;
  heightMm: number;
};

// A wall-mounted display case (vitrine) riding the wall face: a box
// cantilevered off the wall, protruding into the room by `depthMm`. Wall-local
// center coordinates like the artwork/wall-text entries, plus the protrusion
// the render layer extrudes into the room along the wall's inward normal.
export type WallCase3d = {
  objectId: string;
  xMm: number; // wall-local center along the wall, from `start`
  yMm: number; // wall-local mount center, 0 = floor
  widthMm: number;
  heightMm: number;
  depthMm: number; // protrusion from the wall face into the room
};

// A wall shelf riding the wall face: a slab cantilevered off the wall,
// protruding into the room by `depthMm` — the same construction as WallCase3d
// beside it, and deliberately a SEPARATE entry type rather than a flag on it,
// because the render layer draws a solid slab where the case draws a glass
// box, and because a shelf is selectable-but-not-draggable in 3D this round.
// Wall-local centre coordinates like the artwork/wall-text/case entries.
export type WallShelf3d = {
  objectId: string;
  xMm: number; // wall-local centre along the wall, from `start`
  yMm: number; // wall-local SLAB CENTRE height, 0 = floor (not the top face)
  widthMm: number;
  heightMm: number; // the slab's vertical thickness
  depthMm: number; // protrusion from the wall face into the room
};

export type WallPanel3d = {
  wallId: string;
  // Floor-space endpoints. ORIENTATION CONVENTION: walls are wound so the room
  // interior is on the LEFT of `start -> end`, so the inward normal is always
  // rotate(end - start, +90°) = (-dy, dx). See `wallInwardNormal`. The single-
  // sided dollhouse walls (spec §5.3) depend on this holding for every wall.
  start: Vec2;
  end: Vec2;
  heightMm: number;
  holes: Hole3d[];
  artworks: WallArtwork3d[];
  blockedZones: WallBlockedZone3d[];
  wallTexts: WallText3d[];
  cases: WallCase3d[];
  shelves: WallShelf3d[];
};

// A partition slab (spec §7.1): two single-sided face panels (reusing
// WallPanel3d, so the render layer needs no new mesh logic) plus a cap outline
// the render layer thickens into top + 2 end caps so the slab reads solid.
export type FreestandingWall3d = {
  freestandingWallId: string;
  faces: [WallPanel3d, WallPanel3d];
  capOutline: { start: Vec2; end: Vec2; thicknessMm: number; heightMm: number };
};

export type Room3d = {
  roomId: string;
  floorPolygon: Vec2[]; // floor-space, wound counter-clockwise
  walls: WallPanel3d[];
  freestandingWalls: FreestandingWall3d[];
  // The room's height, independent of `walls`. Open walls emit no panel, so a
  // fully-open room has `walls: []` — camera framing must not derive its
  // vertical extent by reducing over panels or the bounding box collapses flat
  // onto the floor plane.
  heightMm: number;
};

export type Scene3d = {
  rooms: Room3d[];
  floorObjects: FloorObject3d[];
};

const EMPTY_ARTWORKS: ReadonlyMap<string, Artwork> = new Map();

type OpenConnections = ReadonlyMap<string, ReadonlyMap<string, OpenConnection3d>>;

// An opening that leads into another room: an aligned legacy pair, or a door
// or window on a shared wall seen from either face (throughOpenings).
type OpenConnection3d = {
  // The clear span both halves share (pairs only; a through opening is one
  // object, so its own extent is already the clear span).
  clearX?: { xMinMm: number; xMaxMm: number };
  clearY?: { yMinMm: number; yMaxMm: number };
  connectedRoomId?: string;
  // Exactly one side of a connection draws a hinged leaf: one thin box reads
  // correctly from both rooms, and two would z-fight.
  drawsLeaf: boolean;
};

export function deriveScene3d(
  project: Project,
  artworksById: ReadonlyMap<string, Artwork> = EMPTY_ARTWORKS
): Scene3d {
  const wallObjectsByWallId = new Map<string, WallObject[]>();
  for (const object of project.wallObjects) {
    const list = wallObjectsByWallId.get(object.wallId);
    if (list) {
      list.push(object);
    } else {
      wallObjectsByWallId.set(object.wallId, [object]);
    }
  }
  // A door or window cuts the wall's other face too (throughOpenings).
  for (const [surfaceId, through] of throughOpeningsBySurface(
    project.floor,
    project.wallObjects
  )) {
    wallObjectsByWallId.set(surfaceId, [...(wallObjectsByWallId.get(surfaceId) ?? []), ...through]);
  }

  const roomIdByWallId = new Map(
    getRooms(project.floor).flatMap((room) =>
      room.boundary.map((wall) => [wall.id, room.id] as const)
    )
  );
  // Built once for the whole derivation: evaluateOpeningPair would otherwise
  // rebuild every floor wall per pair.
  const floorWallsById = buildFloorWallsById(project);
  // Keyed by surface id, then object id: a through copy shares the stored
  // object's id but sits on the other face, leading into the other room.
  const openConnectionsBySurface = new Map<string, Map<string, OpenConnection3d>>();
  const connect = (wallId: string, objectId: string, connection: OpenConnection3d) => {
    const perWall = openConnectionsBySurface.get(wallId);
    if (perWall) perWall.set(objectId, connection);
    else openConnectionsBySurface.set(wallId, new Map([[objectId, connection]]));
  };
  for (const a of project.wallObjects) {
    if (
      (a.kind !== "door" && a.kind !== "window") ||
      !a.connectsToObjectId ||
      a.id > a.connectsToObjectId
    ) {
      continue;
    }
    const b = project.wallObjects.find((candidate) => candidate.id === a.connectsToObjectId);
    if (
      !b ||
      (b.kind !== "door" && b.kind !== "window") ||
      b.connectsToObjectId !== a.id
    ) {
      continue;
    }
    const alignment = evaluateOpeningPairWith(project, floorWallsById, a.id, b.id);
    if (alignment.status !== "aligned") continue;

    const verticalA = openingVerticalExtent(a);
    const verticalB = openingVerticalExtent(b);
    const clearY = {
      yMinMm: Math.max(verticalA.yMinMm, verticalB.yMinMm),
      yMaxMm: Math.min(verticalA.yMaxMm, verticalB.yMaxMm)
    };
    // The lexically smaller id draws the leaf (the loop skips a.id > b.id), a
    // rule that agrees with itself from either side.
    connect(a.wallId, a.id, {
      clearX: alignment.clearA,
      clearY,
      connectedRoomId: roomIdByWallId.get(b.wallId),
      drawsLeaf: true
    });
    connect(b.wallId, b.id, {
      clearX: alignment.clearB,
      clearY,
      connectedRoomId: roomIdByWallId.get(a.wallId),
      drawsLeaf: false
    });
  }
  // A door or window on a shared wall: the stored face draws the leaf, both
  // faces open into the room behind.
  for (const object of project.wallObjects) {
    const copy = throughCopyOf(project.floor, project.wallObjects, object.id);
    if (!copy) continue;
    connect(object.wallId, object.id, {
      connectedRoomId: roomIdByWallId.get(copy.wallId),
      drawsLeaf: true
    });
    connect(copy.wallId, object.id, {
      connectedRoomId: roomIdByWallId.get(object.wallId),
      drawsLeaf: false
    });
  }

  // Derived up front rather than inline in the returned literal: floor objects
  // now need the rooms' floor-space polygons to resolve a suspension anchor
  // (see suspensionFields), and re-deriving them per object would be quadratic.
  const rooms = selectLegacyFloor(project).rooms.map((placement) =>
    deriveRoom(placement, wallObjectsByWallId, artworksById, openConnectionsBySurface)
  );

  return {
    rooms,
    floorObjects: project.floorObjects.map((object) => {
      const artwork =
        object.kind === "artwork" ? artworksById.get(object.artworkId) : undefined;
      // Resolved, not raw: plan, elevation and PDF all read displayAs through
      // effectiveDisplayAs (it settles the auto case — a medium-derived or
      // mat/frame-implied type — the same way), so the 3D scene must resolve
      // it too rather than seeing only an explicit curator choice. "framed" is
      // excluded because it is the fallback every record already reads as
      // (effectiveDisplayAs's own last resort) and the render layer has no
      // separate treatment for it — only a resolved type that actually
      // changes SceneRooms's dispatch (monitor today) is worth stating.
      const resolvedDisplayAs = artwork ? effectiveDisplayAs(artwork) : undefined;
      return {
        objectId: object.id,
        kind: object.kind,
        ...(object.kind === "artwork"
          ? {
              artworkId: object.artworkId,
              assetId: artwork?.assetId,
              status: artwork?.dimensions.status,
              // Spread only when the object actually stores a choice, so an
              // untouched object's scene entry keeps exactly the key set it
              // had before image faces existed — same "absence is the
              // encoding" rule baseHeightMm follows below.
              ...(object.imageFaces ? { imageFaces: object.imageFaces } : {}),
              // Same absence discipline: only a stated (non-"framed") display
              // type reaches the scene.
              ...(resolvedDisplayAs && resolvedDisplayAs !== "framed"
                ? { displayAs: resolvedDisplayAs }
                : {}),
              // Per axis, and only when recorded — see artworkWidthMm's note.
              ...(artwork?.dimensions.widthMm !== undefined
                ? { artworkWidthMm: artwork.dimensions.widthMm }
                : {}),
              ...(artwork?.dimensions.heightMm !== undefined
                ? { artworkHeightMm: artwork.dimensions.heightMm }
                : {})
            }
          : {}),
        ...(object.kind === "support"
          ? {
              supportKind: object.supportKind,
              ...(object.bonnetHeightMm !== undefined
                ? { bonnetHeightMm: object.bonnetHeightMm }
                : {})
            }
          : {}),
        xMm: object.xMm,
        yMm: object.yMm,
        widthMm: object.widthMm,
        depthMm: object.depthMm,
        heightMm: object.heightMm,
        rotationDeg: object.rotationDeg,
        ...suspensionFields(object, rooms, project.floorObjects)
      };
    })
  };
}

// The suspension half of a floor object's scene entry — an empty object for the
// overwhelmingly common floor-resting case, so those entries stay exactly what
// this file emitted before suspension existed (see FloorObject3d.baseHeightMm
// for why absence rather than 0 is the encoding).
function suspensionFields(
  object: FloorObject,
  rooms: Room3d[],
  floorObjects: readonly FloorObject[]
): { baseHeightMm?: number; suspensionAnchorHeightMm?: number } {
  const baseHeightMm = object.baseHeightMm ?? 0;
  if (baseHeightMm <= 0) return {};

  // A RIDER is lifted, not hung: its bottom edge is a pedestal's top face, so it
  // gets its height and deliberately NO anchor — planSuspensionWires reads the
  // missing anchor as "nothing to hang from" and draws no wires over the
  // pedestal holding it up.
  if (resolveFloorStandsOn(object, floorObjects).kind === "support") {
    return { baseHeightMm };
  }

  // First containing room wins. Room footprints may overlap in floor space
  // (nothing forbids it, and a doorway-joined pair shares a boundary), so a
  // "which room owns this point" tiebreak would be a brand-new domain rule
  // invented here for what is only a visual anchor. Placement order is
  // deterministic and every candidate is a room the object genuinely stands
  // in, so the first hit is honest as well as stable.
  //
  // The polygons are already placement-transformed (deriveRoom transforms the
  // room's vertices), and floor objects are stored in floor space, so both
  // sides of this test are in the same space — do not "simplify" it to the
  // untransformed room.vertices, which are room-local.
  const room = rooms.find((candidate) =>
    isPointInPolygon({ xMm: object.xMm, yMm: object.yMm }, candidate.floorPolygon)
  );
  return room
    ? { baseHeightMm, suspensionAnchorHeightMm: room.heightMm }
    : { baseHeightMm };
}

// The inward-facing unit normal for a wall panel: the left normal of
// `start -> end`. Walls are normalised (see `deriveRoom`) so this always points
// into the room. This is the documented orientation contract the render layer
// relies on (WallPanel derives its yaw from the same start->end convention);
// asserted directly in tests via point-in-polygon probes.
export function wallInwardNormal(panel: WallPanel3d): Vec2 {
  return unitLeftNormalOrZero(panel.start, panel.end);
}

function deriveRoom(
  placement: RoomPlacement,
  wallObjectsByWallId: ReadonlyMap<string, WallObject[]>,
  artworksById: ReadonlyMap<string, Artwork>,
  openConnectionsBySurface: OpenConnections
): Room3d {
  const { room } = placement;

  // Floor polygon in floor-space, wound to a canonical CCW so the left-normal
  // convention holds. Winding is invariant under the placement transform, so
  // measuring it after transforming is safe.
  let floorPolygon = room.vertices.map((vertex) => transformPoint(vertex, placement));
  const isCounterClockwise = signedAreaMm2(floorPolygon) > 0;
  if (!isCounterClockwise) {
    floorPolygon = floorPolygon.slice().reverse();
  }

  // An open wall contributes no panel: the room is open on that side. The
  // floor polygon above comes from room.vertices, so the floor is unaffected,
  // and isCounterClockwise was measured from that polygon rather than from the
  // wall list — skipping a panel cannot change the winding decision or any
  // other wall's toPanelLocalX.
  const walls: WallPanel3d[] = getWallsWithGeometry(room).flatMap((wall) => {
    if (wall.isOpenSide === true) return [];
    const start = transformPoint(wall.start, placement);
    const end = transformPoint(wall.end, placement);
    // For a clockwise loop the interior sits on the right of each edge, so
    // swapping endpoints flips the left-normal to point inward. This keeps the
    // convention identical for every room regardless of authored winding.
    const oriented = isCounterClockwise ? { start, end } : { start: end, end: start };
    const lengthMm = Math.hypot(end.xMm - start.xMm, end.yMm - start.yMm);
    // Domain wall-local x is measured from the AUTHORED start vertex. When the
    // endpoints were swapped above, panel-local x runs the other way — this is
    // the single place that remap happens (holes reuse it in M3).
    const toPanelLocalX = (xMm: number) =>
      isCounterClockwise ? xMm : lengthMm - xMm;

    const contents = derivePanelContents(
      wallObjectsByWallId.get(wall.id) ?? [],
      lengthMm,
      wall.heightMm,
      toPanelLocalX,
      artworksById,
      true,
      openConnectionsBySurface,
      isCounterClockwise
    );

    return [
      {
        wallId: wall.id,
        start: oriented.start,
        end: oriented.end,
        heightMm: wall.heightMm,
        ...contents
      }
    ];
  });

  // Partition faces (spec §7.1). Each face keeps its DERIVED start→end (its
  // outward normal already points away from the slab, independent of room
  // winding), so no isCounterClockwise swap and panel-local x = object.xMm.
  // No holes in v1 (openings on partitions are disallowed, §2); blocked zones
  // and artworks are allowed. The centerline (unoffset) drives the cap outline.
  const faceById = new Map(getFreestandingFaces(room).map((face) => [face.id, face]));
  const freestandingWalls: FreestandingWall3d[] = room.freestandingWalls.map((partition) => {
    const faces = (["a", "b"] as const).map((side) => {
      const face = faceById.get(faceWallId(partition.id, side))!;
      const start = transformPoint(face.start, placement);
      const end = transformPoint(face.end, placement);
      const lengthMm = Math.hypot(end.xMm - start.xMm, end.yMm - start.yMm);
      const contents = derivePanelContents(
        wallObjectsByWallId.get(face.id) ?? [],
        lengthMm,
        face.heightMm,
        (xMm) => xMm,
        artworksById,
        false,
        openConnectionsBySurface,
        // Never consulted: allowHoles is false (openings are disallowed on
        // partitions, spec §2) so the leaf branch below is unreachable here.
        // `true` is passed only to match the identity mapping `(xMm) => xMm`
        // just above it (the isCounterClockwise=true branch of toPanelLocalX).
        true
      );
      return {
        wallId: face.id,
        start,
        end,
        heightMm: face.heightMm,
        ...contents
      };
    }) as [WallPanel3d, WallPanel3d];

    return {
      freestandingWallId: partition.id,
      faces,
      capOutline: {
        start: transformPoint({ xMm: partition.startXMm, yMm: partition.startYMm }, placement),
        end: transformPoint({ xMm: partition.endXMm, yMm: partition.endYMm }, placement),
        thicknessMm: partition.thicknessMm,
        heightMm: partition.heightMm
      }
    };
  });

  return {
    roomId: placement.roomId,
    floorPolygon,
    walls,
    freestandingWalls,
    heightMm: room.heightMm
  };
}

// The wall-local artworks/blockedZones/holes for one panel. Shared by perimeter
// walls (which may punch door/window holes) and partition faces (allowHoles
// false — openings on partitions are disallowed in v1, spec §2).
function derivePanelContents(
  objects: WallObject[],
  lengthMm: number,
  heightMm: number,
  toLocalX: (xMm: number) => number,
  artworksById: ReadonlyMap<string, Artwork>,
  allowHoles: boolean,
  openConnectionsBySurface: OpenConnections,
  // Same flag deriveRoom used to decide whether to swap wall endpoints (and
  // therefore build toLocalX as the identity vs. `lengthMm - xMm`). A hinged
  // door's `hingeAtStart` is authored-direction relative (DoorLeaf, project.ts)
  // while everything this function emits is PANEL-local — this is the one
  // extra bit needed to remap the former into the latter (see the leaf branch
  // below). Threaded through rather than re-derived from toLocalX because a
  // reversed wall's toLocalX is `lengthMm - xMm`, which is not distinguishable
  // from the identity by probing it at a single point when lengthMm is 0.
  isCounterClockwise: boolean
): {
  holes: Hole3d[];
  artworks: WallArtwork3d[];
  blockedZones: WallBlockedZone3d[];
  wallTexts: WallText3d[];
  cases: WallCase3d[];
  shelves: WallShelf3d[];
} {
  const artworks: WallArtwork3d[] = [];
  const blockedZones: WallBlockedZone3d[] = [];
  const holes: Hole3d[] = [];
  const wallTexts: WallText3d[] = [];
  const cases: WallCase3d[] = [];
  const shelves: WallShelf3d[] = [];
  for (const object of objects) {
    if (object.kind === "artwork") {
      const artwork = artworksById.get(object.artworkId);
      const depthMm = effectiveWallArtworkDepthMm(object, artwork);
      artworks.push({
        objectId: object.id,
        artworkId: object.artworkId,
        assetId: artwork?.assetId,
        status: artwork?.dimensions.status,
        xMm: toLocalX(object.xMm),
        yMm: object.yMm,
        widthMm: object.widthMm,
        heightMm: object.heightMm,
        // Spread, not `depthMm: undefined`: a flat work must emit no key at all
        // (see the field's note above).
        ...(depthMm === undefined ? {} : { depthMm })
      });
    } else if (object.kind === "wall-text") {
      wallTexts.push({
        objectId: object.id,
        xMm: toLocalX(object.xMm),
        yMm: object.yMm,
        widthMm: object.widthMm,
        heightMm: object.heightMm
      });
    } else if (object.kind === "case") {
      cases.push({
        objectId: object.id,
        xMm: toLocalX(object.xMm),
        yMm: object.yMm,
        widthMm: object.widthMm,
        heightMm: object.heightMm,
        depthMm: object.depthMm
      });
    } else if (object.kind === "shelf") {
      shelves.push({
        objectId: object.id,
        xMm: toLocalX(object.xMm),
        yMm: object.yMm,
        widthMm: object.widthMm,
        heightMm: object.heightMm,
        depthMm: object.depthMm
      });
    } else if (object.kind === "blocked-zone") {
      const centerX = toLocalX(object.xMm);
      blockedZones.push({
        objectId: object.id,
        xMinMm: centerX - object.widthMm / 2,
        xMaxMm: centerX + object.widthMm / 2,
        yMinMm: object.yMm - object.heightMm / 2,
        yMaxMm: object.yMm + object.heightMm / 2
      });
    } else if (allowHoles) {
      // Door/window -> cutout. Doors run floor-to-top regardless of the stored
      // center (spec §5.1); windows keep their floating extent. The render layer
      // punches these through the wall verbatim.
      const openConnection = openConnectionsBySurface.get(object.wallId)?.get(object.id);
      const ownVertical = openingVerticalExtent(object);
      const rawAuthoredXMin = openConnection?.clearX?.xMinMm ?? object.xMm - object.widthMm / 2;
      const rawAuthoredXMax = openConnection?.clearX?.xMaxMm ?? object.xMm + object.widthMm / 2;
      const panelX1 = toLocalX(rawAuthoredXMin);
      const panelX2 = toLocalX(rawAuthoredXMax);
      const rawXMin = Math.min(panelX1, panelX2);
      const rawXMax = Math.max(panelX1, panelX2);
      const rawYMin = openConnection?.clearY?.yMinMm ?? ownVertical.yMinMm;
      const rawYMax = openConnection?.clearY?.yMaxMm ?? ownVertical.yMaxMm;

      const xMinMm = Math.max(rawXMin, 0);
      const xMaxMm = Math.min(rawXMax, lengthMm);
      const yMinMm = Math.max(rawYMin, 0);
      const yMaxMm = Math.min(rawYMax, heightMm);

      // A hole clamped to nothing (entirely off the wall) would be a degenerate
      // Shape hole — drop it rather than break triangulation.
      if (xMinMm >= xMaxMm || yMinMm >= yMaxMm) continue;

      // ── Hinged-door leaf (spec §6) ──────────────────────────────────────
      // Only a door can carry `leaf`, and only when the user has actually
      // hinged it (a plain doorway has none — see DoorWallObject, project.ts).
      let leaf: { hingeAtMinX: boolean } | undefined;
      if (object.kind === "door" && object.leaf) {
        // THE remap this file exists to get right: DoorLeaf.hingeAtStart is
        // relative to the wall's AUTHORED start->end direction (project.ts),
        // but for a clockwise-wound room deriveRoom swaps the panel's
        // endpoints so the left-normal still points inward (see the comment
        // at the toPanelLocalX call site above) — panel-local x then runs
        // OPPOSITE authored x. So the hinge is at panel-local xMin exactly
        // when hingeAtStart holds for a CCW room, and exactly when it does
        // NOT hold for a CW (swapped) room.
        const hingeAtMinX = isCounterClockwise
          ? object.leaf.hingeAtStart
          : !object.leaf.hingeAtStart;

        // Dedup: a real shared boundary is a coincident pair of TWIN walls
        // (sharedWalls.ts), so one thin leaf box already reads correctly from
        // both rooms — drawing the partner's leaf too would put two coplanar
        // boxes in the same spot, z-fighting while orbiting. `openConnection`
        // is only set for a geometrically ALIGNED, OPEN pair (populated
        // above from evaluateOpeningPairWith), so it is exactly the "real
        // shared boundary" test — NOT the mere presence of connectsToObjectId,
        // which `isStructurallyValidPair` (openingPairs.ts) deliberately also
        // allows for unrelated, non-facing walls as a legacy state. For that
        // legacy case `openConnection` is undefined and each half is treated
        // as its own independent door, hinge and all.
        //
        // Which half is canonical must agree with itself from either side, so
        // it is decided once where the connection is built (drawsLeaf): the
        // smaller id of a pair, the stored face of a through opening.
        if (!openConnection || openConnection.drawsLeaf) {
          leaf = { hingeAtMinX };
        }
      }

      holes.push({
        kind: object.kind,
        objectId: object.id,
        xMinMm,
        xMaxMm,
        yMinMm,
        yMaxMm,
        clamped:
          xMinMm !== rawXMin ||
          xMaxMm !== rawXMax ||
          yMinMm !== rawYMin ||
          yMaxMm !== rawYMax,
        // A hinged leaf physically fills the opening in place of the flat
        // backing plane the render layer draws for "capped" holes — drawing
        // both would coincide at the same recessed depth (WallPanel.tsx,
        // OPENING_CAP_RECESS_MM). So `leaf` forces "open" even with no
        // connected room on the other side: "open" here means "the render
        // layer must not paint its own cap for this hole", which is exactly
        // as true for an unconnected hinged door (the leaf is its cap) as it
        // is for a real aligned pair.
        treatment: openConnection || leaf ? "open" : "capped",
        ...(openConnection?.connectedRoomId
          ? { connectedRoomId: openConnection.connectedRoomId }
          : {}),
        ...(leaf ? { leaf } : {})
      });
    }
  }
  return { holes, artworks, blockedZones, wallTexts, cases, shelves };
}

function openingVerticalExtent(
  opening: Extract<WallObject, { kind: "door" | "window" }>
): { yMinMm: number; yMaxMm: number } {
  return {
    yMinMm: opening.kind === "door" ? 0 : opening.yMm - opening.heightMm / 2,
    yMaxMm: opening.yMm + opening.heightMm / 2
  };
}

// Room-local (x, y) -> floor-space (x, y): rotate about the room origin by
// `rotationDeg`, then translate by the placement offset.
function transformPoint(point: Vec2, placement: RoomPlacement): Vec2 {
  const rad = (placement.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    xMm: point.xMm * cos - point.yMm * sin + placement.offsetXMm,
    yMm: point.xMm * sin + point.yMm * cos + placement.offsetYMm
  };
}
