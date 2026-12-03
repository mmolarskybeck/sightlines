# Wall-Centric Spatial Model — Refactor Plan

Status: **ACCEPTED 2026-12-01** (revised after a Codex review the same day). **Phases 0–2 committed 2026-12-01 (707a14f)** (`src/test/wallModelCorpus.ts` + goldens; `src/domain/floorplan/`; schema v9 with `src/domain/floorplan/legacyFloor.ts`). Phase 3 in progress: slice 3a (read facade) committed (aae7e11); slice 3b (native derivation) committed (338ce9f, d5febf5); slice 3c (writers land by id) committed (bafe38f); slice 3d-1 (through openings & partition checks) committed (e1f58b3); its neighbour follow-up built 2026-12-02, committed. This doc owns the walls/rooms refactor until it ships. When it ships, `docs/plan.md` §4.2 and `docs/decisions.md` take over and this file moves to `docs/archive/`.

Inputs: four design conversations (“rooms and walls”, “wall model 1/2”, “wall thickness”). Each one said it had not checked its claims against the repository. §1 does that check. Settled user decisions are tagged USER DECISION (§9).

---

## 0. The goal in one paragraph

Walls become first-class floor objects that exist with or without rooms. A room becomes a named enclosed area that is **derived** from the walls around it. It keeps a persistent identity, but it does not own its walls. This gives Sims-style construction (draw walls, close a loop and get a room, subdivide by drawing a wall across, freestanding walls anywhere, walls split where other walls meet them) with museum-grade precision for the measurements that matter: interior faces, hanging surfaces, artwork positions. The acceptance test, from the wall-thickness conversation: **if a preparator takes an elevation into the gallery with a tape measure, every artwork position is right.** Building envelope, construction detail and BIM accuracy are out of scope.

---

## 1. Verified current state, and corrections to the conversations

| Claim / assumption | Reality in the repo (2026-12-01, `main` @ ead7015) |
| --- | --- |
| “Freestanding walls can already exist with zero rooms; just expose them” (*rooms and walls*) | **False.** Partitions are room-owned: `Room.freestandingWalls`, `FreestandingWall.roomId` required (`project.ts:271`, schema checks it at `projectSchema.ts:385`). `createFreestandingWall` takes a room, and `usePlanPartitionTool` gates on `roomIdContainingPoint` (`freestandingWalls.ts:219`). A wall outside a room cannot be stored. |
| Perimeter walls have thickness / centerlines | **No thickness at all.** Perimeter walls are zero-thickness lines between room vertices; 3D draws single-sided zero-depth panels (`scene3d.ts` `deriveRoom`). **Room vertices are already the finished interior faces**, so “interior dimensions are authoritative” already holds, and migrating it is exact by construction. |
| Winding is arbitrary | Every room is normalised to CCW at creation and never reversed again (`createRoom.ts:253`). **So a perimeter wall’s interior is always its left side.** The CW branches in `scene3d.ts` (`isCounterClockwise`) are dead defensive code. |
| Rooms are positioned/rotated on the floor | `RoomPlacement` has offsets; `rotationDeg` is schema-locked to 0 (`projectSchema.ts:413`). Lifting to floor coords is a pure translation. |
| Floor objects are room-owned, room-local (*plan.md §4.2 says so*) | **Stale doc.** `FloorObjectBase` is floor-space with no `roomId` (`project.ts:534`). Floor objects need no migration. |
| Adjacent rooms share a wall | They don’t. Each room has its own **coincident twin wall**, and doors/windows on a shared boundary are **two stored openings** paired by `connectsToObjectId`, with reconciliation, adoption, repair and issue UI: `sharedWalls.ts`, `sharedOpeningStatus.ts`, `openingConnections.ts`, `openingPairs.ts`, `sharedOpeningAnalysis.ts`, `sharedOpeningSlice.ts`, `openingEdits.ts` — about 1.5k lines plus about 1.2k test lines. Auto-merging twins (D5) lets all of it go. |
| Two-sided surfaces exist | Only for partitions, via derived face ids `${id}#a` / `${id}#b` (`freestandingWalls.ts:37`), side a = left of start→end, with the schema banning `#` in real ids. **This convention generalises directly to every wall.** |
| Split / merge / vertex edit / open boundaries exist | Yes, room-scoped: `reshapeRoom.ts` (`moveRoomWall`, `moveRoomVertex`, `splitWall` with placement remap, `deleteRoomVertex` merges), `editRoom.ts`, `wallCascade.ts` (`isOpenSide`, full-span only). All reusable once they stop assuming a room. |
| Doors on partitions | Explicitly refused today (`openingPlacementSlice.ts:233/682/789`). The new model makes this fall out naturally. |
| Wall-object positions | Wall-local, x from the wall’s **authored start**, center-anchored. Door handing is already stated against authored start→end (decisions 2026-08-09), which is exactly the frame a two-sided wall needs. |
| Blast radius | About 90 non-test files read the room-owned shape (`floor.rooms`, `room.walls`, `freestandingWalls`, offsets, `parseFaceWallId`). The heaviest are `roomGeometrySlice.ts` (54 refs), `reshapeRoom.ts`, `freestandingWalls.ts`, `projectSchema.ts`, `walls.ts`, `createRoom.ts`, `scene3d.ts`, `editRoom.ts`, `usePlanPartitionTool.ts` and `planScene.ts`. Choke points already exist (`getFloorWalls`, `getRoomPlaceableWalls`, `getFloorPartitions`, `deriveRoom`, `buildPlanScene`, `buildElevationScene`), and §6 leans on them. |

**Where the conversations were right:** walls independent of rooms; two sides on every wall; rooms detected from enclosure but with persistent identity; open/virtual boundaries kept; interior dims authoritative; rectangle and outline tools kept as shortcuts; one undo step per gesture; artworks attached to surfaces, not rooms.

**Where this plan deliberately departs from them:**
1. **No persisted room boundaries and no DCEL in the schema.** A room is `{ id, name, heightMm, anchor }`. Its boundary is derived every time, the way Revit rooms work: a placed point bounded by walls.
2. **No constraint solver and no centerline-only convention.** Each wall stores a reference line and a `bodySide` (which side the thickness grows toward). Room walls keep their reference on the interior face, so changing thickness *cannot* change interior dimensions. Partitions stay centered.
3. **No geometry library.** Every junction an edit creates is a shared vertex (walls split where others meet them, D7), so each connected component is explicitly noded. Faces are found **per component**, so legacy rooms that overlap or cross each other, with different vertex ids, still each yield their own face. Noding is something edits establish; current data does not guarantee it. Face finding takes about 150 lines and stays within the bundle budget.

---

## 2. Product rules (accuracy hierarchy)

Exact means faithful to what the user typed. Sightlines does not verify the real world.

| Exact | Accurate | Approximate / secondary | Out of scope |
| --- | --- | --- | --- |
| Hanging-surface length and height; artwork and frame dims; spacing and hang heights; room interior dims | Interior angles; openings; partition positions; floor clearances | Wall thickness (configurable, defaulted); distance between disconnected galleries; building exterior | Wall assemblies and layers, structure, construction joints, building-wide constraint solving |

Measurement conventions:
- A rectangle room’s W×D is **clear interior**. Every dimension shown in plan, elevation, inspector and export is a **finished-face** dimension, derived from surfaces and never from reference lines.
- Each wall has two surfaces (side a, side b); **one surface is one elevation.** A surface’s usable extent is its face line trimmed at the junctions at both ends. Elevation dimensions run from the usable edges.
- Artwork x is stored in the wall’s reference frame. Dragging, attaching or thickening *other* walls never moves an artwork. The only geometry edit that moves artworks is a split *through* one (D7 shove policy, always reported).
- Changing thickness never moves a wall’s reference line. Room walls keep their interior face fixed (body grows outward). Freestanding walls keep their centerline. When one wall is shared by two rooms, one room’s interior changes. The affected dimension is shown, and nothing is silently solved.

---

## 3. Target model

```ts
type Floor = {
  vertices: FloorVertex[];
  walls: Wall[];      // perimeter walls, partitions and freestanding walls are ONE type
  rooms: Room[];      // named enclosed areas; boundaries derived, never stored
};

type FloorVertex = { id: string; xMm: number; yMm: number };   // floor space; no per-room offsets anywhere

type Wall = {
  id: string;
  name: string;
  startVertexId: string; endVertexId: string;   // the reference line
  heightMm: number;
  thicknessMm: number;                 // >= 0; 0 = hairline (legacy perimeter walls migrate as 0)
  bodySide?: "a" | "b";                // where the body lies relative to the reference line; absent = centered
  isOpenSide?: true;                   // virtual boundary: bounds rooms, has no body, no surfaces (unchanged semantics)
  defaultCenterlineHeightMm?: number;
  sideNames?: { a?: string; b?: string };   // per-room names for a shared wall's two faces; absent = `name`
};

type Room = {
  id: string;
  name: string;
  heightMm: number;
  anchor: { xMm: number; yMm: number };     // a point inside the room's face; identity on load, re-seated after edits
};
```

Unchanged: `wallObjects` (flat, wall-local), `floorObjects` (already floor-space), `savedViews.roomId` (dangling tolerated), artwork/asset records.

**Surface ids.** Side a is left of start→end and side b is right; this is today’s partition convention, applied to every wall.
- **Labels are room-relative** (USER DECISION D12). A face is named by the room it looks into, so one wall can be Gallery 1’s “North wall” and Gallery 2’s “South wall”. One derived function, `surfaceLabels(floor)`, applies these rules in order:
  1. A face bordering a room uses its stored `sideNames[side]`, the name it carries in that room (set by rename or by “Use as North wall”).
  2. A room face with no stored name takes a compass default from its inward normal in that room: N/E/S/W by nearest direction, plan-up = north, numbered in boundary order when the room has two of the same.
  3. A face bordering no room whose other face borders room R reads “<R’s name for the other face> (outside <R>)”.
  4. Partitions (both faces in the same room) and freestanding walls keep “Name · Side A/B”.
  - `Wall.name` is the physical wall’s name and is only used by rule 4.
  - The v9 migration copies each legacy perimeter wall’s name into `sideNames.a` (its interior face). The legacy view reads it back.
- Surface-attached objects (artwork, wall text, case, shelf, blocked zone, elevation measurement) and openings sit on a face. **Spelling (revised 2026-12-02, built in 3d-2a):** side a is the bare wall id `W` and side b is `W#b`, for every wall: room, shared, partition or freestanding. The rule depends only on (wall, side), so no topology edit renames a face. The first version spelled side a `W#a`, which would have rewritten every one-room wall's objects and about 66 test files for no change in behaviour. Side-a x runs from the reference start; side-b x runs from the reference end, exactly as partition face B does today.
- **Doors and windows cut both faces but are stored on one** (D3, revised 2026-12-02). Like every other wall object, an opening is stored on the face it was placed from, in that face's frame. The wall's other face shows it *through*, at `L − x` with `mirrorDoorLeaf(leaf)` (`throughOpenings.ts`). This replaces opening pairs entirely. The first version of this plan stored openings on the bare wall id. That would have broken every "objects on this wall" filter (about 30 files compare `object.wallId === surface.id`) and every edit path, because after v10 no surface is spelled bare.
- One parser, `parseSurfaceId(id) → { wallId, side | null }`, replaces `parseFaceWallId`. Call sites never split strings.

**Invariants (validated at the schema boundary):**
1. Every wall references two distinct existing vertices; zero-length walls are rejected.
2. **Each connected component is noded.** Within a component (walls linked by shared vertex ids), no wall’s interior passes through a vertex or crosses another wall (`NODE_EPSILON_MM = 0.5`). Edit commands enforce this by splitting (D7). Different components may overlap, cross or run coincident; that is legacy data (overlapping rooms, leftover twins). It is tolerated, not repaired, and listed in the migration report.
3. No face holds two rooms. A room whose anchor lies in no face is **kept**: its record and contents are never dropped. It shows as “Not enclosed” in the Rooms panel, the Revit pattern, and gets ordinary rename/delete. When several faces contain an anchor, the smallest wins.
4. Wall-object ids reference existing surfaces (or walls, for openings). Nothing sits on open sides (existing rule).

**Derived, never stored** (memoised per `floor` object identity):
- `deriveFaces(floor)` → half-edge faces: bounded faces with ordered (wallId, side) boundary, reference polygon, area and island holes.
- `deriveRooms(floor)` → room ↔ face, ordered boundary surfaces per room, and walls inside each room (partitions / islands).
- `deriveSurfaces(floor)` → per wall side: face line, usable extent (junction-trimmed), owning room (or none = freestanding/outside).
- `deriveWallBodies(floor)` → body polygons for plan fill, 3D and hit-testing (square ends in Phase 3; true mitres in Phase 7).

---

## 4. Behaviour rules

| User action | Result |
| --- | --- |
| Draw one wall / an open chain | Independent wall(s), centered body, default thickness 12″ (existing partition default, USER DECISION). No room. |
| Draw a chain that closes a loop | A room is created automatically (“Gallery N”) — USER DECISION D6. Walls created **in this gesture** have no art yet. Their drawn line becomes the interior face, and `bodySide` points outward. **Pre-existing walls the loop reuses keep their `bodySide`**, so their hanging faces never shift. Interior dims are always measured face to face, so mixed walls are fine. |
| Rectangle room / room outline tools | Kept as shortcuts: they create walls plus a room in one commit, with the same interior-dims rule. |
| Draw a wall inside a room, or touching its boundary at one end | A partition: same room, no new face (the half-edge traversal treats dangling walls as antennas). A touched boundary wall is split at the contact. |
| Draw a wall across a room, touching the boundary at both ends | Subdivision. Both boundary walls are split. The face holding the old anchor keeps the identity; the other becomes a new room. |
| Wall endpoint lands on another wall, or a drawn wall crosses one | **The existing wall is split there (Sims-style)** — USER DECISION D7. Both walls share the new vertex. |
| Split through a placed object | **Shove policy (D7):** an object overlapping the junction — the split point plus the attaching wall’s body on that face — moves wholly onto the segment holding its center if it fits there, otherwise onto the other segment if it fits, otherwise stays on its center’s segment, flush against the junction, with overlap temporarily allowed. Doors and windows follow the same rule. One toast: “N works moved where walls now meet — check their placement”, with selection set to them. Undo restores. |
| Explicit “Split wall” | The same split operation and shove policy as above (replaces today’s `splitWall` remap). |
| Drag vertex | Moves every wall sharing it. |
| Drag wall (push/pull) | The existing `moveRoomWall` rule, generalised: neighbours keep their lines and stretch; surface objects ride along (wall-local). |
| Move room | Translates its boundary walls’ vertices, its anchor, the floor objects inside it, and walls wholly inside it. Walls of other rooms that share those vertices stretch. |
| Open wall / restore | Unchanged: an open wall still bounds the room. |
| Delete wall | Openings on it are removed and surface objects return to the checklist (existing cascade). If that **merges** rooms, a confirmation comes first (the “Remove dividing wall?” copy from *wall model 2*), because the smaller room’s record is removed. If it **un-encloses** a room, the room is kept as “Not enclosed” with a toast, since nothing is lost. Redrawing the enclosure re-claims it. Collinear leftovers are not auto-merged (explicit Merge = existing delete-vertex). |
| Delete room | Removes the room record, walls that bound *only* this room, their objects, and the floor objects inside it. Shared walls stay. Existing confirm dialog. If shared walls still enclose the area, it stays as an unnamed area and is **not** re-roomed (reconcile step 5 only names faces the edit created). |
| Change thickness | Reference line fixed (§2). No geometry solve. |
| Enclosed area < 1 m² | Not auto-roomed (avoids slivers). |

**Room reconciliation** runs once per committed geometry edit, inside the `applyEdit` producer, never during drag previews. It is pure and deterministic:
1. Each room claims the smallest face whose area, minus holes, contains its anchor.
2. A room with no face claims the after-face that shares the most boundary *length* with its before-face. If there is none, it stays unenclosed: kept, anchor unchanged, reported in `unenclosedRoomIds`. Shared length is measured on wall ids, with split walls traced to their pre-split id through the edit’s `splitFrom` map.
3. When a face is claimed twice, the room whose before-face was larger wins and the others are removed. This is the merge, and it was confirmed before the commit.
4. Matched rooms whose anchor fell outside their face get it re-seated with `interiorPoint(face)`.
5. Unclaimed faces of at least 1 m² **that the edit created** become new rooms. A face is created by the edit when no before-face had the same boundary wall-id set, with split walls mapped to their origin through `splitFrom`. Load never creates rooms.

The store dry-runs this before committing. If any room would be removed and the gesture was not pre-confirmed, it asks first. Undo restores everything because it is one commit.

- **Auto-create test (as built).** An unclaimed face is auto-named only if its interior point was outside every face before the edit, or inside a face whose room still exists. It is never auto-named if it fell in an unnamed area or in a room removed by the same edit. This replaces “the face’s wall set is new”, which mis-fired when a dangling wall touched an unnamed area.
- **Same-side rule.** Shared-boundary matching (step 3) only counts half-edges on the SAME side of a wall, so an orphaned room cannot claim its neighbour’s face across a shared wall.
- **Anchor sweep (Phase 5/6).** Dragging a dividing wall past a neighbour room’s anchor would put that anchor in the growing room’s face and look like a merge. The wall-drag gesture re-seats any anchor its swept area covers into the room’s surviving face before reconciling.

---

## 5. Migrations

**v9 — lossless restructure** (Phase 2). Deterministic, in the existing chain (`projectSchema.ts` `migrateProjectWithReport`):
- For each `RoomPlacement p` in order:
  - Vertices: copy with `x + p.offsetXMm`, `y + p.offsetYMm`, same ids.
  - Walls: copy with `thicknessMm: 0`, `bodySide: "b"` (outward, since every room is CCW), same ids, `isOpenSide` and centerline carried over.
  - Each partition `fw`: vertices `${fw.id}-start` / `${fw.id}-end`, and wall `{ id: fw.id, name, heightMm, thicknessMm }` with `bodySide` absent (centered).
  - Room `{ id, name, heightMm, anchor: interiorPoint(polygon) }`.
- Vertex-id collisions across rooms get re-id’d and their references rewritten (counted in the report).
- Anchors avoid every other room’s polygon where possible, because a legacy room may overlap or cross another, and a room claims the smallest face holding its anchor. `interiorPoint` treats the other rooms as exclusions.
- `wallObjects`, `floorObjects`, measurements and saved views stay byte-identical. Twins stay twins for now. v9 exists so the transitional legacy view (§6 Phase 2) can be exact.

**v10 — normalise and merge twins automatically** (end of Phase 3). USER DECISION D5 is auto-merge at upgrade. USER DECISION D11 sets the goal: Sightlines has one primary user, so the goal is **practical, not universally lossless**. Merge wherever the checks below prove it is safe. Report every exception. Keep the original reopenable. Manual cleanup of the rest is acceptable.
1. Surface-id normalisation: every wall object on a perimeter wall `W`, doors and windows included, moves to the face its room reads (`W#a`, or `W#b` for a legacy CW room). Elevation measurements are normalised the same way.
2. **Find candidates** with the current discovery (`findSharedBoundary` reports `confirmed`). Its 2° / 250 mm tolerances are for *discovery only*.
3. **Preservation check.** Merge only if every check passes:
   - (a) Parallel: both W2 endpoints are the same distance g from W1’s line, within 0.5 mm.
   - (b) W2 lies on W1’s side b (signed, with tolerance). A coincident zero-gap twin passes and merges into a hairline shared wall.
   - Known limit (accepted under D11): in a 2×2 cluster of rooms, the first two merges stretch the neighbouring walls, so the last two pairs are left as “partial” and need the explicit Join (D10). Covered by corpus `twins-grid-2x2`.
   - (c) Full span: W2’s endpoints project onto W1’s endpoints within 1 mm. Partial twins are left for the explicit Join (D10).
   - (d) Equal heights.
   - (e) Each room-2 neighbour wall at a W2 endpoint, extended along **its own line**, hits the matching W1 vertex within 0.5 mm. This rejects oblique neighbours, whose rewiring would rotate them.
   - (f) After the trial merge (A6), `tapeMeasureReport` is unchanged within 0.5 mm for every object that survives the merge. The room-2 half of a collapsed opening pair is excluded.
4. Each passing pair is merged by `joinTwinWalls` (A6). Wall 1 is the earlier room’s wall; it gets `thicknessMm = g`, `bodySide: "b"` and `sideNames`; W2 is deleted; each opening pair becomes one wall-level opening (hinged wins).
5. **Leftover pairs** (any check failed, or ambiguous) stay as two walls with two independent openings, and their links are dropped. They can drift apart on later edits; that is an **accepted regression** (D11). The report names each one and why, and the explicit Join walls action (Phase 7) is the fix.
6. **Recovery.** The migration context gets a `mergeTwins: false` switch, used by an import option (“Open without merging walls”, settings → advanced). An original pre-upgrade document, from a snapshot or an exported `.sightlines`, can then be reopened in the current schema with every twin left apart. The restore does not just repeat the merge. Before releasing Phase 3, export `.sightlines` backups of the real projects.

**D10, decided: partial-overlap twins** stay separate at upgrade and get an explicit, previewed **Join walls** action (Phase 7), which resolves their split and opening behaviour at that point.

The migration functions double as the **test fixture builder**. `storeFixtures.ts` and the thousands of tests keep authoring legacy-shaped rooms and pass them through the chain. Test churn stays small.

---

## 6. Phases

Each phase leaves `main`-quality code: green `check`, `test`, `build` and e2e. Phases 0–1 are additive and carry no user-visible change. Phases 2–3 should ship as **one release**, so users see a single upgrade (v8→v10).

### Phase 0 — Safety net (S)
Two kinds of evidence for a fixed corpus.
- **Corpus:** benchmark 10-room/200-work, sample project, plus hand-built fixtures: rectangle, L, polygon after split, partitions (free and near a wall), open wall, twin rooms with a paired hinged door (full-span, partial, unequal heights, ambiguous three-wall, splayed 1°, oblique neighbour wall), two overlapping legacy rooms, a room crossing another room’s wall, shelf with riders, wall text, wall case, floor objects incl. a support with riders, plan and elevation measurements, saved view.
- **Goldens:** derived-output snapshots (`buildPlanScene`, `buildElevationScene` per placeable wall, `deriveScene3d`, `getProjectPlaceableWalls`, checklist rows, PDF page composition), stable JSON rounded to 0.0001 mm. They must stay byte-identical through Phase 2.
- **Tape-measure report:** `tapeMeasureReport(project)` lists, per artwork and opening, its surface’s owning room and name, the usable surface length and height, the distance from the usable start edge to the object’s left edge, its bottom height, and its floor-space center. It is implemented once against the legacy model now, and again against the canonical model in Phase 3. **Equality across the v10 merge is the acceptance test for D5.**

### Phase 1 — Pure floorplan domain (M)
New `src/domain/floorplan/` with no app imports and no wiring: types; `migrateFloorV8ToV9`; `legacyRoomsView` (A5); `deriveFaces` and `interiorPoint` (A1, A2); `deriveSurfaces` with junction trimming (A3); `reconcileRooms` (A4); `joinTwinWalls` (A6); `splitWallAt` with the shove policy (A7); `parseSurfaceId`.
Exit: unit tests; round-trip `legacyRoomsView(migrateV9(f)) ≡ bake(f)` on the corpus; t=0 surface lengths equal today’s wall lengths exactly; for every merge-eligible fixture, the join preserves the tape-measure report.

### Phase 2 — Canonical storage behind a legacy view (M)
- Schema v9: `Project.floor` is the canonical `Floor`, with the migration in the chain and downgrade refused as usual. Update `docs/package-format.md` (version only).
- **Reads:** a mechanical replacement of `project.floor.rooms` with `selectLegacyRooms(project)`, which returns memoised, legacy-shaped `RoomPlacement[]` with zero offsets. Ids and wall order are preserved.
- **Writes:** every site that writes `floor: { rooms }` (19 of them) goes through `commitLegacyRooms(project, nextRooms)`. It re-runs the v9 restructure and copies thickness and `bodySide` by wall id. **It recomputes every anchor with the migration’s own rule: `findInteriorPoint` of the room’s loop, excluding the loops of other rooms no larger than it, then of strictly smaller ones, then none.** In Phase 2, identity comes from `roomId` in the legacy view, so anchors only need to be inside. A copied anchor would be left behind when a room moves or is reshaped. A partition whose midpoint lies outside every room face stays with the room whose face is nearest (`legacyRoomsView`), so an unrelated edit never drops it.
- **Write round-trip tests:** move room, reshape, split, delete vertex, create, delete, partition move. After each one, the legacy view re-read from the committed floor deep-equals what the writer produced, and every anchor is inside its room.
- Exit: goldens byte-identical and the full suite green. Nothing user-visible.
- **As built (2026-12-01):**
  - The seam is `selectLegacyFloor(project)` (memoised legacy `Floor`) and `floorPlanFromLegacyRooms(rooms)` in `src/domain/floorplan/legacyFloor.ts`. There is no thickness/`bodySide` copy: nothing in Phase 2 can set them, so re-running the restructure is exact. Room counts read `project.floor.rooms.length` directly.
  - Legacy **clockwise** rooms are kept: their interior is side b, so they migrate with `bodySide: "a"` and `sideNames.b`, and the legacy view reads whichever side bounds the room.
  - Each room claims the smallest *unclaimed* face holding its anchor, so two rooms with identical footprints keep their own walls (ties go to room order), and a v9 file with two rooms in one face is rejected.
  - A floor written by `floorPlanFromLegacyRooms` remembers its input. `selectLegacyFloor` falls back to it only when the derived view throws, which happens only for a self-intersecting vertex-drag preview. Stored floors stay strict: `floorPlanSchema` validates with `selectLegacyFloorStrict`, which never uses the fallback, and every save and load validates.
  - The v8→v9 step validates the legacy floor with the v8 schema first and reports failures in the usual message format.
  - Goldens: every floor-space output is byte-identical. The only diffs are room-local fields: placement offsets are now 0, and room vertices and `getProjectPlaceableWalls` start/end are now floor space.

### Phase 3 — Readers and writers move to the floorplan API; merge ships (L)
- Surface API (memoised): `getSurfaces`, `getSurface(id)`, `getRoomBoundary(roomId)` (ordered surfaces), `getRoomSurfaces(roomId)` (boundary, then interior walls), `getWalls`, `getWallBodies`, `roomIdAt(point)`.
- Collapse the three copies of elevation-input assembly (`ElevationView.tsx`, `createDocumentPdf.ts`, `elevationPageMarks.tsx` `buildElevationForPage`) into one domain `elevationSceneInputs(project, surfaceId)`.
- Re-implement the choke points on it first: `getFloorWalls`, `getRoomPlaceableWalls`, `getProjectPlaceableWalls`, `getFloorPartitions`, `deriveRoom`, plan scene, elevation scene. **The elevation scene draws from a surface’s usable extent**, which may start past 0 once walls are trimmed by a thick shared wall. 3D renders every wall with thickness > 0 the way partitions render today (two face panels plus a cap; openings cut through). Plan fills thick bodies with square ends.
- Then migrate one feature folder at a time with an explicit old→new expression table. Port the writers to `src/domain/floorplan/edits.ts`: create rect/polygon room, create wall, move vertex, move wall, split (A7), delete vertex (merge), set length / height / thickness, move room, open/restore, delete wall, delete room. Each port keeps its existing tests through the fixture builder.
- Ship v10 (§5) with its import switch. **Delete the pairing machinery** (reconciliation, adoption, repair, issue UI, `connectsToObjectId`). Also delete `FreestandingWall`, `Room.walls/vertices/freestandingWalls`, `RoomPlacement`, offsets, the dead CW branches in `scene3d.ts`, and the partition-vs-perimeter branching (about 40 `parseFaceWallId` call sites).
- Exit: goldens identical except intended changes, which get line-by-line review (id spelling, merged twins); tape-measure reports identical across v8→v10 for every merged pair and every non-twin fixture; `selectLegacyRooms` gone; the user’s own projects opened and spot-checked in the browser before merge.
- **Slices** (each leaves the suite and goldens green):
  - **3a Read facade.** `src/domain/floorplan/floorViews.ts`: `getRooms`/`getRoom` (`RoomView`: id, name, height, polygon, boundary surfaces, partition faces, partitions), `getSurfaces`/`getHangableSurfaces`/`getSurface`/`getRoomSurfaces`/`getSurfaceRoom` (`SurfaceView`, a superset of `WallWithGeometry` and `FloorWall` with `kind`, `wallId`, `side`, `thicknessMm`), `getPartitions`, `getFloorPlanBounds`, `roomIdAt`. Built over the legacy view, so it is exactly equivalent (corpus test `floorViews.test.ts`). Readers that only need these move off `selectLegacyFloor`; sites that hand a legacy `Room` to a room helper (`isRectangleRoom`, `outwardWallNormal`, `getOrthogonalQuadWallPair`, the plan scene’s `placement`) wait for 3c.
  - **3b Native derivation.** The facade’s internals derive rooms and surfaces from faces (A1/A3) instead of the legacy view, so a room boundary can include side b of a shared wall. Callers do not change. Until 3c removes the legacy writers, a vertex-drag preview can hand the facade a self-intersecting floor: the native derivation must fall back to the written rooms (as `selectLegacyFloor` does) rather than throw. The cached views stay deep-frozen in dev/test.
    - *As built:* `nativeRooms` in `floorViews.ts` claims faces with the legacy view’s rule (`claimRoomFaces`, now in `faces.ts` with `faceOfPoint` and `partitionRoomIndex`), so both agree on every stored floor. Boundary order is the face cycle without antennas, rotated to start at the first-stored wall. A wall with both sides on one face (an antenna) is a partition of that face’s room, or of none if the face is unroomed; only walls on no face go by midpoint. Partition faces use the same A3 offsets as boundary faces. **Surface ids:** a wall bounding one room keeps the bare id in the reference orientation, which is the frame its objects’ x is stored in (legacy CW rooms included). A wall bounding two rooms (unreachable before v10) gives `W#a`/`W#b` in the face frame, with side b running end→start. Face lines use the A3 offsets, so a thick wall’s side-b face sits beyond its body; extents are not yet junction-trimmed (the elevation scene change in Phase 3 does that). When any room’s anchor is in no face, the facade falls back to the 3a builder over `selectLegacyFloor`. Native derivation costs about 0.2 ms per floor change on the benchmark.
  - **3c Writers and room helpers.** Edits move to `src/domain/floorplan/edits.ts` on the canonical floor; room helpers take `RoomView`; `selectLegacyFloor`, `floorPlanFromLegacyRooms` and `legacyRoomsView` are deleted. With the `legacyRooms` fallback gone, `nativeRooms` must handle an anchor in no face per room: keep the room as “Not enclosed” with an empty polygon and boundary (§3 invariant 3), not fail the whole floor.
    - *As built (deliberately smaller):* the blocker for v10 was that every edit **rebuilt** the floor from legacy rooms, which would erase shared walls, thickness and side-b names. Now `writeLegacyRooms(base, rooms)` (`legacyFloor.ts`) lands an edit on the canonical floor **by id**: vertices move/appear/disappear by id (a moved vertex moves every wall on it), wall fields land on the wall (a name in `sideNames[side]`, plus `name` when the wall bounds one room), partitions move their two vertices, added rooms go through the v9 restructure, a removed room drops only its own walls (a wall it shared stays), every anchor is recomputed with the migration rule (`legacyAnchors`). New walls/vertices are inserted next to their loop neighbour so stored order stays loop order. Splitting, merging or dropping one face of a shared wall throws: those edits must go native in 3d. `selectLegacyFloor` is now derived from the floor views (so a room can hold `W#b`, end→start, listed in loop order), `legacyRoomsView` is deleted (corpus-equal before deletion), `floorPlanFromLegacyRooms` remains only as the fresh-floor builder (fixtures, sample project). The preview fallback (rooms as written, for a self-crossing vertex drag) lives in `writtenRooms.ts` and is used by the facade; `getRoomsStrict`/`selectLegacyFloorStrict` never use it.
    - *Deferred:* the legacy readers (≈35 files) still take legacy `Room`s through `selectLegacyFloor`; moving them to `RoomView` is mechanical, has no user-visible effect, and can go folder by folder whenever a folder is touched. Per-room “Not enclosed” handling waits for the first edit that can un-enclose a room (Phase 4/5); until then a room in no face is still a schema error.
  - **3d v10.** Surface-id normalisation, twin merge with the import switch, then delete the pairing machinery and the legacy types. `boundarySurface` then drops its `shared` condition: every boundary face is `surfaceId(wall, side)` and side b always runs end→start. Otherwise deleting one room of a shared wall would flip the other room’s face from `s#b` (end→start) to bare `s` (start→end) and mirror its objects.
    - *Sliced after a read-site survey (2026-12-01):* room-wall doors/windows are already stored bare (wall id = surface id today), and doors/windows cannot be placed on partitions (`openingPlacementSlice` guards at three sites; `scene3d` derives partition faces with `allowHoles=false`), so wall-level openings need no data change, only readers that also show an opening on side b.
      - **3d-1 Through openings and partition checks** *(committed e1f58b3; neighbour follow-up built 2026-12-02)*.
        - Every non-pairing `parseFaceWallId(id) !== null` test now asks the surface: `isPartitionSurface(floor, id)` (`floorViews.ts`) or `surface.kind`. That covers the opening guards, rename/north wall, `wallCascade`, `App` switcher kind, `InspectorPane`, the `PlanView` opening tool, and `drawSnapping`, which now takes `SurfaceView[]`. `sceneCamera`, `usePlanPartitionTool` and `partitionNeighbors` only needed the owning wall, so they use `parseSurfaceId(id).wallId`. What remains is the pairing code's own checks and `projectSchema`'s pair check, which go in 3d-3.
        - `throughOpenings.ts`: `throughOpeningsBySurface`, `throughOpenings`, `throughCopyOf` and `sameSurfaceObjects`, memoised per (floor, wallObjects). Each is routed into the opening free-slot search (`isOpeningSlotFree`, `resolveFreeOpeningXMm`), `resolveOpeningSpan`, collision validation (both ways: the door's copy is also checked against the far face's objects via `!isBlockingKind`), arrange/center boundaries (`arrangeSlice`, `arrangeReadout`, `WallPlacementFields` / `InspectorPane` center targets), and plan-view wall snapping (`PlanView` `snappingWallObjects`). A door or window being checked also stays clear of the other face's blocked zones (`sameSurfaceObjects(…, forKind)`); a blocked zone or furniture does not see the other face's blocked zones. The elevation scene gains a `throughOpenings` option whose entries carry `through: true`. The canvas draws them but never selects or drags them. PDF and preview pass them in too (and `elevationDimensions.ts` picks them up automatically via `scene.openings`). `scene3d` cuts the hole in both faces' panels; its open connections (`openConnectionsBySurface`) are keyed by face and then object id, so both faces open into the room behind and only the stored face draws the hinged leaf. Plan rendering needed nothing, because an opening is drawn on its own face line.
        - All of these lists are empty on any floor without a shared wall, so nothing changes visibly before v10. Tests: `throughOpenings.test.ts` (hand-built two-room shared-wall floor), plus through-opening boundary cases in `arrangeReadout.test.ts`, `WallPlacementFields.test.ts` and `store.test.ts` (arrange session and Center on the same floor, from `src/test/sharedWallFloor.ts`).
        - *Notes for future agents (invariants & remaining follow-ups once v10 makes shared walls real):*
          - **Contract for new `wallId === surface.id` sites:** use `sameSurfaceObjects(floor, wallObjects, surfaceId, forKind?)` (pass `forKind` whenever checking architectural placement/collision so doors/windows see far-face blocked zones; omit `forKind` for furniture spacing/boundaries so only far-face doors/windows are included). Keep `through` copies read-only — they retain the stored object's `id` so lookups/dedup work, and their `xMm`/`leaf` are already mirrored into the viewed face's frame (`L − x`, `mirrorDoorLeaf`).
          - **Remaining elevation-canvas follow-ups:** (1) editing a through opening from the far face currently does nothing — fix with one conversion at the elevation→store boundary (`x → L − x`, mirrored leaf); (2) elevation canvas snap, measurement, and live dimension neighbours still filter `wallObjectsOnThisWall` with `!entry.through` (PDF/preview dimensions already include them via `scene.openings`). (3) the plan door/window tool ghost reads `snappingWallObjects`, which has far-face openings but not far-face blocked zones, while the commit uses `sameSurfaceObjects(…, forKind)`; the ghost can sit over a far-face blocked zone and the door then lands elsewhere. Give the opening tools a `forKind` neighbour list.
      - **3d-2a v10 migration** *(built 2026-12-02, uncommitted)*. `surfaceId(w, "a")` is now the bare id (see §3 Surface ids), so `boundarySurface` is unconditional (side b always runs end→start) and partition side a is the bare partition id. Schema v10 (`migrateV9ToV10` in `projectSchema.ts`): `normalizeSurfaceIds` respells `X#a` → `X`, and moves a bare object or elevation measurement on a legacy clockwise room's wall (`bodySide: "a"`) to `X#b` at `L − x` with a mirrored leaf. Then `mergeTwins` runs, unless the context says `mergeTwins: false`. A merge that throws opens the document unmerged. Every `connectsToObjectId` is then stripped. `migrateProjectWithReport` returns `wallMerge: { merged, leftovers, error? } | null` (null when the document was already v10). `joinTwinWalls` now collapses an opening pair, meaning room 2's copy on `w2` side a and room 1's on `w1` side a: linked pairs first (a pointer either way, since pre-v10 links can be one-sided or dangling), then the rest by same kind and overlap on w1's line, links ignored, since two openings can never overlap on one wall (hinged wins, mirrored). It moves the rest of w2's side a to `w1#b` without mirroring (same viewing side), and re-origins a neighbour's moved face whatever the object kind. `splitWallAt` treats a bare id as side a, and a door or window uses both faces' blocked/usable intervals in its own face frame. The schema's elevation-measurement wall check reads `getSurfaces(floor)`. `migrateV9ToV10` validates floor/wallObjects/measurements with the current schemas first (as v8→v9 does). `parseFaceWallId` is deleted: every partition test, pairing code included, asks `isPartitionSurface(floor, id)`, which is safe on unvalidated floors; `isStructurallyValidPair` takes the floor. Goldens: only partition side-a ids changed (`A-p1#a` → `A-p1`). Opening a project does not write the migrated document back; the next save does (e2e `storage-safety` "v10 twin-wall merge on open", which replaces the load-repair durability spec). Not yet wired: the import switch UI and any display of the report.
      - **3d-2b-1 shared-wall edits** *(built 2026-12-02, uncommitted)*. `reshapeRoom.splitWall` on a wall two rooms read goes native (`splitWallAt`, face x → reference x, ids `W-split`/`W-v-split`), so both faces split together and objects over the junction are shoved (D7). `deleteRoomVertex` refuses a corner that joins more than two walls ("shared with another room's walls"); a corner between two shared walls merges natively (`mergeWallsAtVertex`, new `src/domain/floorplan/mergeWalls.ts`: first-stored wall keeps id and direction, objects and elevation measurements reprojected by floor position onto the same physical face, thickness/body must match), every affected room checked (≥3 corners, simple), anchors recomputed with `legacyAnchors`. Deleting a room keeps its doors/windows on a wall it shares: they move to the other room's face (`throughCopyOf`, `RoomCascadeScope.throughOpeningIds`). Opening a wall also opens every other room's face of the same stored wall whatever its thickness (`getCounterpartBackings`). Fixture: `src/test/mergedTwinsProject.ts`. Review round the same day: a shared split lists all four faces as changed (placement warnings reach the neighbour) and returns `nearWallId`/`farWallId` in the edited face's frame (on side b the stored id is the FAR piece), which `openWallInProject` now follows; an opened piece of a shared wall opens on both faces. The corner merge puts the edited room's face first (store wall-context fallback), reads loops from `getRooms`, refuses a new wall that crosses another wall or duplicates an existing one, merges hairlines whatever their body side, and drops an elevation measurement that collapses to a point. Remaining shared-wall gaps go to Phase 5 (D13, D14): drags validate only the dragged room (`canMoveRoomVertex`, `moveRoomWall`, `resizeWall`, `setPolygonWallLength`) and report only its faces; `moveRoom` drags shared vertices and stretches the neighbour.
      - **3d-2b-2 import switch and notice** *(next)*: add "Open without merging walls" (settings → advanced) and a one-line notice of `wallMerge` on open/import; surface `splitWallAt`'s `movedObjectIds` as the D7 shove toast (a split from room A can shove an artwork in room B). Until 3d-3 deletes it, `repairSharedOpeningsOnLoad` (store `setDocument`) still runs after the migration: on merged walls it finds no twins, but on leftover twins (or a `mergeTwins: false` open) it re-links the doors v10 just unlinked and writes back. Disable it when the switch is wired, or land 3d-3 first.
      - **3d-2 v10 (original slice text).** Normalise ids (`normalizeSurfaceIds` exists, but must now move doors and windows to their face too; `tapeMeasure`, `mergeTwins` and `splitWall` still treat a bare-id opening as wall-level and switch to the face rule), make `boundarySurface` unconditional (then `writeLegacyRooms` decides "shared" by how many rooms read a face of the wall, never by id spelling, which it already does), run `mergeTwins` in the chain with the `mergeTwins: false` import switch and a report, and port the three shared-wall edits `writeLegacyRooms` refuses (split, delete vertex, drop a face) to native `splitWallAt`/merge.
        - *Shared-wall gaps the v10 port must close (review 2026-12-02):*
          - **One face of a shared wall retires** (delete room, or a face dropped). Doors and windows stored on that face move, mirrored, to the surviving face, and the other objects there go to the checklist. Today the room cascade treats `s#a` as the deleted room's wall, so a door survives or not depending on which room it was placed from.
          - **Open wall on a shared wall.** `getWallOpenEligibility`/`openWallInProject` find the other room through `findSharedBoundary` (separate twin walls). On one shared wall, opening `s#a` sets `isOpenSide` on `s` and so opens `s#b` too. It must count and clear `s#b`'s objects and measurements and name the neighbour room in `sharedRoomNames`.
          - **Pair links.** `projectSchema`'s pair check rejects `connectsToObjectId` on any `#` id until 3d-3. v10 must strip every link (merged, leftover, and `mergeTwins: false` documents, if they are normalised) before that check runs.
      - **3d-3 Delete pairing.** Remove `openingPairs`, `sharedOpeningAnalysis`, `sharedOpeningLoadRepair`, `sharedOpeningStatus`, `sharedOpeningSlice`, `sharedOpeningIssues`/`IssueCopy`, `openingConnections`, the pairing parts of `sharedWalls`, the `connectsToObjectId` schema field (about 28 files) and the `parseFaceWallId` checks that only the pairing code still uses.

### Phase 4 — Freestanding walls anywhere: first user-visible win (S–M)
- The partition tool works outside rooms. Its wall is “freestanding” when no room contains it.
- **Add wall…** with numeric length, height and thickness, from the Elevation wall picker *and* its empty state. It is placed centered at the origin for the first wall, otherwise offset clear of existing bounds, and is selected and shown. No coordinates are asked for.
- Wall picker, Rooms panel, PDF and checklist group surfaces by room, plus a “Freestanding walls” group.
- Doors and windows allowed on any wall, including freestanding ones (the three refusals in `openingPlacementSlice.ts` are removed).
- New projects start with no room (Near-Term #1 tie-in). Empty states offer Add room / Draw outline / Add wall.

### Phase 5 — Draw Walls tool and floor-scoped reshaping (L)
- **Draw walls**: click to click; Enter or double-click finishes; Esc cancels; Backspace drops the last point. Live length shows the finished-face value, read out to the nearest ⅛″ (quick-todos); typing a length commits the segment (numeric/tactile parity, plan.md §2). Angle snap, vertex snap (join), wall snap (split there, A7), and grid. Closing a loop auto-creates a room.
- Generalise the reshape handles (vertex drag, wall slide, split, merge) from room-scoped to floor-scoped. Rectangle resize handles stay whenever a room’s face is a 4-wall rectangle. A corner drag or wall slide validates EVERY room on a moved vertex (simple polygon, min wall length, no crossing, anchor sweep) and reports every affected face as changed, so the neighbour gets placement warnings; a slide tilts a non-collinear neighbour (D14).
- **Move room = detach** (D13): a dedicated `detachRoom` op, never `writeLegacyRooms` translating shared vertices. The moving room gets its own copy of each shared wall on its interior face (body outward, the inverse of `joinTwinWalls`, so its interior dims stay exact); doors and windows on the shared wall are duplicated onto both walls; every other object stays with the room whose face it hangs on; open walls stay open on both. Dropping back flush against a room re-joins (A7/D7); an overlapping drop is refused, never carved. Floor objects inside the room move with it (§4; `moveRoom` does not do this today).

### Phase 6 — Room topology UX (M)
Subdivision and merge flows, with the “Remove dividing wall?” confirmation; “Name this area” for unroomed sub-1 m² faces; live face-to-face clearances while placing a dividing wall, reusing `partitionSpacing`; room membership shown in the inspector.

### Phase 7 — Thickness polish (M)
True mitred corners where thick walls meet (miter limit, then bevel), in plan, 3D and surface trimming; inspector thickness for every wall, plus “Set for all walls of this room”; default thickness for new room walls (D9); the explicit **Join walls** action for partial twins if D10 lands that way.

### Final step — Bundle-size pass (S)
When the phases are done, bring the eager `index` chunk back toward its baseline before calling the refactor finished. On 2026-12-02, after 3d-2a, it was 769.7 kB against a 718.1 kB baseline (+7.2%; `npm run build` fails at +10%, `scripts/assert-bundle-size.mjs`). Most of the growth is the old and new models shipping side by side (legacy view and writers, pairing machinery, native floor views). So measure after 3d-3 and the legacy-type deletion have landed, not before.
- Find what grew with the chunk-graph output: which floorplan modules are in the eager graph and could load lazily instead (for example migrations and `mergeTwins`, which only an old document needs).
- Delete any dead legacy code that remains.
- Only then rebase `scripts/bundle-size-baseline.json` with `--update`, and record the final number in `docs/status.md`.

### Later (not in this plan)
Drawing walls in 3D on the same `edits.ts` commands via ground-plane hits; per-surface finishes; multi-storey.

**Onboarding coupling.** Near-Term #1(a) unit hints and (b) non-drag Place don’t depend on this work and can ship now. Empty-state “Add wall” waits for Phase 4.

---

## 7. Regression test matrix (minimum)

| Area | Cases |
| --- | --- |
| Migration | Every corpus fixture round-trips through v9; offsets baked; vertex-id collision re-id; overlapping and crossing legacy rooms each keep their own face and anchor; v10 rewrites wall objects and elevation measurements; full-span twin merged with the tape-measure report unchanged; splayed, oblique-neighbour, unequal-height, ambiguous and partial twins left apart with links dropped and reasons reported; `mergeTwins: false` leaves every twin apart. |
| Topology | Rect, L, concave, room with island, antenna partition, subdivision, crossing walls, open side still bounding, nested room inside a hall, legacy overlapping rooms (no false faces), collinear chains. |
| Surfaces | t=0 lengths equal legacy lengths; centered/a/b offsets; free-end caps; trimming against a thick neighbour at a shared vertex; side-b x reversal; opening mirrored on side b. |
| Split (D7) | Split between objects (no moves); through an artwork (moves to its center’s segment); too wide for that segment (moves to the other); fits neither (stays flush, overlap allowed, reported); door through the junction; far face shoved too; one undo restores. |
| Rooms | Move keeps id; wall dragged past anchor keeps id; split keeps id on anchor side; merge keeps the larger and reports the removal; delete wall that un-encloses keeps the room as “Not enclosed” (toast, no prompt); delete wall that merges is confirmed; deleting a room enclosed by shared walls leaves an unnamed area, not a new room; sliver faces skipped; anchor in no face, room kept as “Not enclosed”; closing a loop onto an existing centered wall leaves its faces put. |
| Placement stability | Moving or thickening *another* wall never changes any artwork’s floor position; thickness change never changes interior dims of the wall’s own room. |
| Openings | Wall-level door on a freestanding wall renders on both faces; handing mirrors on side b; merged pair keeps the hinged leaf. |
| Undo | One commit per gesture, including reconcile, shove and confirmations; redo identical; drag previews never reconcile. |
| Persistence | IDB load, `.sightlines` import/export, Dropbox thin heads, snapshots, cross-tab refresh at v10; older-client refusal. |
| E2E | Draw a closed chain gives a room; draw across gives a split with a shove toast; Add wall from Elevation; door on a freestanding wall; open a fixture with twins and see one shared wall. |

---

## 8. Risks

1. **Upgrade rewrites real files (D5).** Mitigated by a strict preservation check per pair (§5.3), a per-merge and per-leftover report, a `mergeTwins: false` reopen path, `.sightlines` backups, and checking the user’s own projects in the browser before release. Residual imperfections are accepted (D11).
2. **Phase 3 breadth (about 90 files).** Mitigated by the legacy view (any folder can stay on it while others move), goldens, folder-sized delegations with explicit expression tables, and the full suite per folder.
3. **Floating-point topology.** Mitigated by explicit noding through shared vertex ids, exact coordinate copies on split and join, and one `NODE_EPSILON_MM`.
4. **Room identity surprises.** Mitigated by deterministic reconcile, dry-run confirmation for every removal, and the test matrix rows.
5. **Per-render derivation cost.** Mitigated by WeakMap memoisation keyed on `floor`, with the benchmark fixture checked in Phase 3.
6. **Agent traps (from memory).** Agents have embedded NUL bytes (`npm run check:nuls`), applied prettier defaults instead of the repo config, used `git stash` in a shared checkout, and started worktrees from a stale branch. Every delegation prompt restates these.
7. **Sync and old clients.** A v10 head is refused by a stale tab, the same posture as v5/v8.

---

## 9. Decision register

| # | Decision | Status |
| --- | --- | --- |
| D1 | Rooms are named anchors; boundaries are derived, never stored (Revit-style) | Proposed (technical) |
| D2 | Reference line + `bodySide`; room walls reference their interior face | Proposed (technical) |
| D3 | Every wall object is surface-level (`W#a`/`W#b`). Doors and windows also show through, mirrored, on the other face. Opening pairs are retired. (Revised 2026-12-02 from "openings stored on the bare wall".) | Technical, built in 3d-1 |
| D4 | Custom half-edge face finding, no geometry library | Proposed (technical) |
| D5 | Twin walls auto-merge into shared walls at upgrade | **USER DECISION 2026-12-01** |
| D6 | Closed loops and subdivisions auto-create rooms (≥ 1 m², net of holes); merging asks first; un-enclosing keeps the room “Not enclosed” | **USER DECISION 2026-12-01** |
| D7 | Walls split where another wall meets or crosses them (Sims-style); objects at the junction are shoved to whichever side fits, overlap temporarily allowed, one toast | **USER DECISION 2026-12-01** |
| D8 | Both faces of every physical wall are hangable. Exterior faces of room walls are listed under “Outside”; walls in no room under “Freestanding walls” | **USER DECISION 2026-12-01** |
| D9 | Default thickness for new room walls (Phase 7) | Open |
| D10 | Partial-overlap twins stay separate at upgrade; an explicit, previewed Join walls action merges them | **USER DECISION 2026-12-01** |
| D12 | Face names are room-relative: stored per side (`sideNames`), compass default from the room the face looks into | **USER DECISION 2026-12-01** |
| D13 | Moving a room detaches it from its neighbours (Sims 4): shared walls are copied, doors/windows duplicated onto both walls, artwork and other objects stay with the room whose face they hang on | **USER DECISION 2026-12-02** |
| D14 | Sliding a wall or dragging a corner reshapes every room on it; a non-collinear neighbour wall tilts (no refusal, no jog) as long as every room stays valid | **USER DECISION 2026-12-02** (provisional: “I think”) |
| D11 | Migration goal is practical, not universally lossless: merge where proven safe, report exceptions, keep the original reopenable; leftover-twin opening drift accepted | **USER DECISION 2026-12-01** |

---

## Appendix A — Algorithms (the spec delegated implementers follow verbatim)

Notation: for wall W, `S`/`E` = start/end points, `L = |E − S|`, `u = (E − S)/L`, `n = (−u.y, u.x)` (left normal), `t = thicknessMm`. Side a is left of S→E. **Face-frame rule:** a side-a x is measured from S along u; a side-b x is measured from E along −u (`x_b = L − x_ref`). **Origin-shift rule:** when a face’s origin O moves to O′ with direction d unchanged, every object on that face gets `x′ = x + dot(O − O′, d)`.

**A1 Faces (per component).**
1. Components are the walls connected through shared vertex **ids** (union-find over each wall’s two vertex ids).
2. Within each component, each wall with L > 0 yields two half-edges: S→E carries `side: "a"` (its left is side a); E→S carries `side: "b"`. Open-side walls participate.
3. At each vertex, sort that component’s outgoing half-edges by `atan2(dy, dx)` ascending. `next(h: u→v)` = the outgoing half-edge at v whose sorted index is index(twin(h)) − 1, wrapping. Walk the unvisited half-edges into cycles.
4. A cycle with signed area > 0 is a bounded face. A cycle with area ≤ 0 is the component’s outer cycle; keep it for step 5.
5. **Holes:** component C is a hole of a bounded face F from another component only if every vertex of C lies strictly inside F’s polygon and no segment of C intersects any edge of F. Partly overlapping legacy rooms are therefore not holes. If several faces qualify, take the smallest.
6. Point-in-face = inside F’s polygon and not inside any hole’s outer-cycle polygon.
7. Output per face: `{ id (stable: sorted boundary half-edge keys joined), componentId, halfEdges: { wallId, side }[] (cycle order), polygon, areaMm2, holeComponentIds }`.

**A2 interiorPoint(face).**
1. Use the polygon’s area centroid if point-in-face holds.
2. Otherwise, take a horizontal line at the bbox mid-y, intersect it with every polygon and hole edge, sort the x values, pair them into inside intervals, and return the midpoint of the widest.
3. If that fails, use the midpoint of the face’s first edge, moved 1 mm along the inward direction (left normal of the half-edge).

**A3 Surfaces.**
- **Offsets:** `offA = bodySide==="a" ? t : bodySide==="b" ? 0 : t/2`, `offB = t − offA`. The face-a line is `S + n·offA` along u; the face-b line is `S − n·offB` along u. Open walls have no surfaces.
- **Junctions:** at each vertex V, take the walls having V as an endpoint (same component). Give each its out-direction `o` (u if V is its start, −u if V is its end) and sort by `atan2(o)` ascending. For each consecutive pair (P, Q), with Q next CCW after P and wrapping, skipping the case P = Q:
  - The sector from o_P CCW to o_Q is bordered by P’s **left-of-o_P** face and Q’s **right-of-o_Q** face.
  - Left-of-o_P = side a if V is P’s start, side b if V is P’s end.
  - Right-of-o_Q = side b if V is Q’s start, side a if V is Q’s end.
  - Intersect those two face lines to get X. If |cross(o_P, o_Q)| < 1e−9 (parallel), use no trim.
  - If |X − V| > 4·max(t_P, t_Q) + 1 mm (acute), replace X with V’s perpendicular projection onto each face line (bevel).
  - X trims the matching end of each of those two faces.
- **Extent** of each face, in the reference frame along u: [trim at S or 0, trim at E or L], where a trim value = `dot(X − S, u)`. Free ends keep 0 or L. Trims may lengthen as well as shorten a face.
- A zero-thickness wall keeps its length only when every wall at both its vertices also has t = 0. A thick neighbour trims it, and that is correct.
- **Room:** the face (A1) containing that side’s half-edge. None means outside (room walls) or freestanding.

**A4 reconcileRooms(before, after, splitFrom)** follows §4 steps 1–5. “Shared boundary length” = sum, over wall ids present in both faces after mapping through `splitFrom`, of the overlap of their reference intervals. A face counts as **created by the edit** when no before-face has the same mapped boundary wall-id set. New room: `newId()`, name = next unused “Gallery N”, `heightMm = project.defaultWallHeightMm`, anchor = `interiorPoint`. Returns `{ floor, createdRoomIds, removedRoomIds, unenclosedRoomIds }`.

**A5 legacyRoomsView (Phase 2 only).**
- For each room in `floor.rooms` order, take the face that contains its anchor (A1 step 6, smallest if several).
- Its walls are the face’s side-a walls (every v9 room wall is CCW, side a), **in `floor.walls` array order**.
- Its vertices are those walls’ vertices **in `floor.vertices` array order**. The migration preserves both orders, so the round trip is exact even after splits.
- Emit `{ roomId, offsetXMm: 0, offsetYMm: 0, rotationDeg: 0, room: { id, name, heightMm, vertices, walls (with roomId), freestandingWalls } }`.
- `freestandingWalls` = single-wall components not on any boundary whose midpoint lies in this room’s face, in `floor.walls` order, as `{ id, roomId, name, startXMm, startYMm, endXMm, endYMm, heightMm, thicknessMm, defaultCenterlineHeightMm }`.

**A6 joinTwinWalls(doc, w1Id, w2Id)** runs on surface-id-normalised documents (v10 step 1 runs first), and only on pairs that pass §5 step 3 checks (a)–(e); check (f) runs on its output. With g = the gap:
1. W1 gets `thicknessMm = g`, `bodySide = "b"`, `sideNames = { a: W1.name, b: W2.name }`.
2. For each W2 endpoint P, the room-2 neighbour N sharing P has that endpoint re-pointed to the W1 vertex P′ (check (e) guarantees P′ is on N’s line). Apply the origin-shift rule to N’s face whose origin moved: side a if P was N’s start (O = old S, d = u_N); side b if P was N’s end (O = old E, d = −u_N). Wall-level openings on N use the side-a rule.
3. Objects on `W2#a` move to `W1#b` with `x′ = x + dot(W2.S − W1.E, −u_W1)`. Elevation measurements on `W2#a` get the same transform on both points.
4. Openings (as revised for D3, 2026-12-02): an unlinked opening on `W2#a` moves to `W1#b` by step 3's rule, and its leaf is unchanged, because `W1#b` runs the same way as `W2#a`. For a linked pair, keep the W1 opening (it shows through on `W1#b`); if it has no leaf and W2’s has one, take `mirrorDoorLeaf(W2.leaf)` (hinged wins), and delete W2’s opening. Clear `connectsToObjectId` on the survivor. (`mergeTwins.ts`, as built, still uses the bare-id spelling; 3d-2 updates it.)
5. Delete W2, then delete any vertex no wall references.

**A7 splitWallAt(project, wallId, dRef, attach?)**
- `0 < dRef < L` and `attach` = the id(s) of the wall(s) meeting there. A crossing wall is split first into two halves, each a separate attaching wall on one side.
- **Refused** if any attaching wall is within 5° of parallel to W.
- **Blocked interval per face s of W, in the reference frame:** for each attaching wall N on side s (sign of `cross(u_W, N.farEnd − S_W)`), intersect N’s face-a and face-b lines with W’s face-s line, project both points onto u_W, and take [min, max]. Union over every N on side s. If no wall attaches on s, the interval is [dRef, dRef].
- **Shove**, for each object on face s, converted to that face’s frame. Doors and windows test both faces’ intervals, unioned, because they cut the whole wall.
  - The object’s span is [x − w/2, x + w/2]. If its overlap with the blocked interval [lo, hi] is greater than 0.5 mm, it must move.
  - Segments: left = [usableStart, lo], right = [hi, usableEnd], with usable extents from A3 before the split.
  - target = left if x < (lo + hi)/2, else right. Place it flush against the interval in target if w ≤ target length (left: x = lo − w/2; right: x = hi + w/2). Otherwise flush in the other segment if it fits there. Otherwise flush in target, overlapping.
  - Record each moved id.
- **Split:** W keeps its id and [0, dRef]; a new wall (`newId()`, same height, thickness and bodySide, name + “ (2)”) takes [dRef, L] with a new shared vertex at the split point.
  - Side-a objects and wall-level openings with x ≤ dRef stay; the rest move to the new wall with x − dRef.
  - Side-b objects with x_b ≥ L − dRef stay on W with x_b − (L − dRef); the rest move with x_b unchanged.
  - Elevation measurements follow the same rule as surface objects.
- Returns `{ project, newWallId, movedObjectIds, splitFrom: { [newWallId]: wallId } }`.
