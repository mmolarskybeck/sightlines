# Sightlines Rebuild Plan

This is the product/architecture plan and roadmap source of truth. For where the build currently stands and what's next, see `docs/status.md` (the single living status doc); the chronological build log through 2026-07-10 is frozen at `docs/archive/progress.md`. Sections that describe shipped behavior are kept current as the contract of record; dated "shipped" notes mark where the roadmap (§9) has caught up with the build. Last reconciled against the app: 2026-09-01.

## 0. Why this rebuild, in one paragraph

The first build had two architectural failures: it wasn't structured for eventual public deployment with accounts, and snapping was unreliable because it wasn't isolated from rendering. This rebuild fixes both by (1) going **local-first** — no hosted user images, no accounts in v1, which also sidesteps most cost and content-liability concerns until there's real demand — and (2) treating **project data as the single source of truth**, with snapping as a pure function and the canvas as a disposable view layer.

---

## 1. Product Positioning

> Sightlines is a super user-friendly, intuitive way to plan exhibition layouts without complex 3D or CAD software. Projects and artwork images stay on your device — no account required. Share a `.sightlines` package or a Dropbox link; a colleague opens it, edits the plan, and sends back a new link or an exported PDF.

The claim is workflow, not technology (`PRODUCT.md`, 2026-08-19): privacy and portability — local-first storage, portable packages, the user's own Dropbox rather than a Sightlines server — support the simplicity; they do not lead it. Not a CAD program, not a SketchUp clone, not a collection-management system. A scaled layout instrument for moving between bird's-eye plan, wall elevation, and simple 3D preview — and, deliberately, *not* a registrar/loan-tracking tool. Institutions keep using their own collections-management software for that; Sightlines is about spatial and curatorial thinking.

---

## 1.5 Core User Flow (north star)

This is the experiential shape every architecture decision below should serve. It's deliberately non-linear — the app should never force a single order of operations.

1. **Start a new project.** Name it. From here, two equally valid paths:
   - Define room layout first (draw shapes in bird's-eye view, set wall lengths), or
   - Skip straight to building the checklist.
2. **Room layout, if done now:** draw simple polygon/rectangular shapes; walls get lengths. Once drawn, walls are adjustable two ways — **draggable handles** for tactile adjustment, **numeric entry** for precision — both always available, both running through the same units module (§5).
3. **Bring in artwork**, via file browser or drag-into-drop-zone, any time, independent of whether rooms exist yet. Each upload creates a library `Artwork` record and is added to *this project's* checklist as unplaced. Metadata is auto-filled where available (filename, embedded EXIF/IPTC) but never required up front — title/artist/dims can all be added later, or never.
4. **Place without waiting for precision.** An artwork can be dragged onto a wall with placeholder dimensions before real ones are known, with a clear, consistent uncertainty indicator wherever it appears (plan, elevation, 3D, checklist).
5. **Keep iterating, in any order:** add more works, move them between walls, remove them, refine metadata, jump into 3D to check sightlines, jump back to plan view, export, reimport, repeat. Nothing is one-way.
6. **Pause and resume freely.** Autosave keeps local work current; explicit export/backup is always one click away and never required to keep working.
7. **Share for review without needing the recipient to have an account** — a self-contained `.sightlines` file, via Dropbox link or direct transfer (§6).

---

## 2. Architecture Principles (non-negotiable)

These are the things that broke last time, plus one added during planning that local-first apps need and cloud apps get for free.

**View layers render the layout; view layers do not own the layout.**
SVG elements, R3F objects, and React components are disposable projections of plain project data. Project data → 2D plan renderer → wall elevation renderer → 3D preview renderer → export renderer. Never the reverse.

**Persistence sits behind a repository interface from day one**, even though there's only one local implementation right now.
```ts
interface ProjectRepository {
  load(id: string): Promise<Project>
  save(project: Project): Promise<void>
  list(): Promise<ProjectSummary[]>
  delete(id: string): Promise<void>
}
interface ArtworkLibraryRepository {
  list(): Promise<Artwork[]>
  get(id: string): Promise<Artwork>
  save(artwork: Artwork): Promise<void>
  delete(id: string): Promise<void>
}
```
Async even though it's local. This is what lets Cloud (if it ever happens) be a second implementation, not a rewrite — see §10.

**Snapping is a pure function, separate from collision.**
```ts
resolveSnap(
  proposed: Point,
  candidates: SnapTarget[],
  opts: SnapOptions & { previousSnapTargetIds?: { x?: string; y?: string } }
): { point: Point, activeGuides: Guide[], snapTargetIds: { x?: string; y?: string } }

validatePlacement(position: Rect, obstacles: Obstacle[]): { ok: true } | { ok: false, reasons: string[] }
```
No canvas access inside either. Operates in wall-local real-world units (x = distance from wall start, y = height from floor — center-anchored, not top-left). Pixel-to-world threshold conversion happens at the call site using current zoom. **Per-axis resolution:** x and y resolve independently. Each axis pools targets with that axis or "both", filters by threshold, sorts by priority → distance → id, and applies its own winner. This allows, for example, an artwork to ride the eyeline (y centerline snap) while simultaneously snapping its x to the grid. Explicit priority order when multiple targets are in range: floor (doors only, rank 0) > shelf-top (rank 0.5) > centerline (rank 1) > floor (other kinds, rank 1.5) > neighbor-center (rank 2) > neighbor-edge (rank 3) > grid (rank 4) with a stable tiebreak. `shelf-top` is offered only for a work whose x-span already overlaps a shelf on the same wall, and it outranks the centerline because a work that is standing on something is standing on it (USER DECISION 2026-09-18). Grid targets come from the shared precision system (§5.5), not from ad hoc renderer math. Hysteresis on break-free so it feels magnetic, not jittery — since hysteresis is inherently stateful (harder to break free of a snap than to enter one), the *caller* tracks the previous targets per axis and passes them in as `previousSnapTargetIds: { x?, y? }`; `resolveSnap` stays pure and testable rather than quietly accumulating state that would otherwise leak canvas/view concerns back into the snapping layer.

**Every persisted document is self-describing and versioned — there's no server to migrate it for you.**
A cloud app can run a migration script once, server-side, and every user is upgraded. A local-first app has files sitting on people's disks indefinitely, opened by whatever app version happens to load them. Every `Project`, `Artwork`, and `.sightlines` package carries a `schemaVersion`, and the app ships a small chain of migration functions (`v1→v2`, `v2→v3`, ...) run on load. This is what makes "add new fields later without breaking old files" (see §4) actually safe rather than aspirational.

Migration alone assumes the input is at least structurally sound — not a safe assumption for a file that arrived via import. Every load path (`.sightlines` import, a future Dropbox-synced file, anything read off disk) should run: parse → validate minimal shape → migrate to current schema → validate current schema → only then write to IndexedDB/OPFS. Zod (or similar) is a reasonable fit for the validation steps in a TypeScript codebase — this is cheap insurance against corrupted zips, half-written files, stale exports, and hand-edited JSON, and it's the same pipeline every import path (§13) needs anyway.

**Every geometry edit has a tactile path and a numeric path, and they always agree.** Draggable handles for rooms, walls, and wall objects exist alongside numeric-entry fields for the same values, both running through the same units module (§5). Neither is the "real" interface — a curator should be able to nudge a wall by eye or type `8'4"` and land in exactly the same place.

**Undo/redo is global across views, not scoped to whichever view triggered the change.** Since the intended workflow bounces constantly between 3D, plan, elevation, and checklist, a single command stack lives at the project level — undoing a metadata edit made in the checklist works the same whether the user is currently looking at the 3D preview or not.

**Window-level keyboard shortcuts stand down for focused widgets.** The workspace has global commands (undo/redo, Delete, Escape, nudging, zoom/pan gestures), but fields, native selects, editable surfaces, SVG focus states, and panel resize handles own their own keys while focused. Keep this as one shared guard rather than copy/pasted checks so a future shortcut does not steal Backspace from a length field, arrows from a separator, or a browser-native edit command from a text input.

---

## 3. Tech Stack (v1, browser-first, local-first)

| Layer | Choice | Notes |
|---|---|---|
| App framework | Vite + React + TypeScript | No Next.js — no server, so no reason to pay its complexity tax. Revisit only if Cloud happens. |
| UI | shadcn/ui + Radix + Tailwind | Tailwind's responsive utilities double as the basis for the tablet/phone layout — see §3.5. |
| 2D rendering | React-rendered SVG surfaces | Plan and elevation are disposable projections of project data; pointer/touch gesture handling lives in app hooks and pure geometry helpers. |
| 3D rendering | React Three Fiber + three.js | `OrbitControls` handles touch orbit/pinch/pan natively — see §3.5. |
| State | Zustand | Drop the TanStack Store hedge — Zustand fits this. |
| Local storage | IndexedDB (project docs, artwork library, metadata, thumbnails, asset blobs) | localStorage only for trivial prefs (theme, last-opened project, default unit). OPFS remains a future optimization seam for larger image blobs, not the current storage backend. |
| Project package format | `.sightlines` (zip: `project.json` + `assets/`) | Export/import/backup format; also the eventual desktop save format. The whole sharing mechanism — see §6. |
| Sync | Dropbox API, OAuth 2.0 + PKCE, no backend | See §6 — shipped: versioned backups, one-way share links, cloud project browser, and canonical cross-device sync. The only server code is the Cloudflare worker's stateless share-link relay plus the same-origin analytics endpoint; the relay serves share-link downloads. |
| Exports | Client-side: SVG→PNG snapshots, pdf-lib + fontkit PDFs, SheetJS xlsx, fflate zips | No server, no function timeouts, no compute cost. All four heavy libraries (three, pdf-lib/fontkit, xlsx) are lazy chunks; `scripts/assert-chunk-graph.mjs` fails the build if any reaches the eager graph. |
| Desktop/mobile-native (optional, not v1) | Tauri | Supports iOS/Android from the same codebase as of Tauri 2.0, if native distribution is ever wanted — but still means App Store review, which cuts against the no-install positioning. PWA stays the primary path on iPad too — see §3.5. |

No Supabase, no R2, no auth, no backend in v1.

---

## 3.5 Platform Tiers: Desktop, Tablet, Phone

Three tiers, not one responsive breakpoint. iPad is a first-class target, not an afterthought — the app is touch-first there, not a shrunk desktop layout.

**Desktop (mouse/keyboard):** the full feature set, primary build-and-validate environment.

**Tablet (iPad, touch-primary):** full editing capability, adapted interaction layer:
- Touch-sized hit targets on handles (44×44pt minimum, well above mouse-precision sizing).
- Explicit gesture disambiguation: single-finger drag on an object moves it; single-finger drag on empty canvas pans; pinch zooms.
- No-hover alternatives for anything currently hover-dependent (snap-guide previews, tooltips) — tap-to-reveal or persistent visibility instead.
- On-screen equivalents for keyboard shortcuts (undo/redo, group/ungroup) rather than assuming ⌘Z exists.
- Side panels (checklist, inspector) become bottom sheets/drawers rather than fixed sidebars.
- Detected via pointer type (`pointer: coarse`) combined with viewport width, not width alone.
- **Dual-mode editing (§2) carries more weight here:** a finger is blunter than a mouse, so numeric entry becomes the primary precision path on tablet, with dragging handling gross positioning — not a new decision, just a reason the existing one matters more.
- **3D preview included, not cut.** `OrbitControls`' touch mapping (drag = orbit, pinch = zoom, two-finger drag = pan) is well-established and arguably more natural on tablet than desktop mouse. The deliberately simple 3D scope (boxes/planes, not photoreal) plus the display-tier image decision (§4.5, ~1600–1800px WebP textures) keeps GPU memory well within modern iPad capability. Validate with real device testing rather than assuming, but there's no architectural reason to exclude it.
- **iOS specifics:** no `beforeinstallprompt` — onboarding needs manual "tap Share → Add to Home Screen" instructions for users who want the storage-eviction protection that installing provides (§8/§11). File System Access API is entirely absent on iOS, so import/export via the native file picker/share sheet is the whole story there — already the planned fallback path regardless.

**Phone:** deliberately reduced — checklist browsing, viewing plan/elevation/3D, light repositioning, not the full precision toolkit. Phone screens don't support serious wall-elevation work regardless of touch quality. This tier's rendering/interaction needs overlap heavily with what a future zero-install viewer export (§6) would need, so building it now is a natural stepping stone toward that feature later, even though it's not a separate export format yet.

**Implementation note:** build the input-handling layer pointer-agnostic from MVP1, even before tablet-specific visual polish exists — retrofitting gesture disambiguation onto mouse-only drag handlers later is real rework, the same category of problem as the original snapping bug.

---

## 4. Data Model

### 4.1 Artwork is decoupled from Project

Artworks live in a **global Artwork Library**, not nested inside a single project. A project places artworks by reference (`artworkId`); it doesn't own them. This is what makes touring exhibitions and recurring permanent-collection pieces work without duplication — the same artwork record can be placed in multiple projects/venues.

There are three distinct concepts here, not two — easy to collapse by accident:
- **Library membership:** every `Artwork` record that has ever been created, project-independent.
- **Checklist membership:** which library artworks belong to *this* project's checklist. Dropping an image while working in a project adds it to the library *and* to that project's checklist as unplaced — this is what makes "upload now, place later, or never" work. Removing a work from a project's checklist unlinks it; it should not delete the library record, since the same artwork may belong to another project or a future tour stop.
- **Placement:** whether, and where, a checklisted artwork currently sits on a wall (a `WallObject` referencing `artworkId`).

```ts
type Dimensions = {
  widthMm?: number
  heightMm?: number
  depthMm?: number
  status: "known" | "approximate" | "unknown"
  displayUnit?: "in" | "ft" | "cm" | "m"   // preferred entry/display unit — not the measurement truth
}

type Artwork = {
  id: string                  // stable, client-generated UUID — never reused, never repurposed
  schemaVersion: number

  // core fields, present from v1
  artist?: string
  title?: string
  date?: string
  accessionNumber?: string
  locationOrLender?: string
  creditLine?: string
  dimensions: Dimensions
  assetId?: string

  // additive presentation fields — all optional, none bumped the schema version
  placementForm?: "wall" | "floor"      // speaks only while the work is unplaced
  displayAs?: "framed" | "projection" | "monitor" | "sculpture"   // absent = derived
  matWidthMm?: number
  frame?: { widthMm: number; finish: "gold" | "white" | "black" | "silver" | "wood" }
  frameIncludedInImage?: boolean

  // open extension point — see 4.4. `metadata.medium` is the free-text Medium
  // field: a §4.4-convention key that never needed promotion.
  metadata: Record<string, string | number | boolean>
}
```

**Display type is derived unless stated (shipped 2026-08-28 → 31).** `effectiveDisplayAs` resolves explicit `displayAs` > any mat/frame set ⇒ `"framed"` (an existing framed work never loses its frame because its medium string happens to match a category) > a category derived from an exact-match Medium (`domain/placement/mediumCategory.ts`: photograph/painting/drawing-print → wall work, film/video → projection, sculpture/installation → sculpture; no substring matching) > `"framed"`. `effectivePlacementForm` then resolves explicit `placementForm` > monitor/sculpture → floor, projection → wall > an *explicit* `"framed"` → wall > the depth heuristic; a merely derived `"framed"` falls through, which is what keeps every project written before display types existed behaving identically. Projection and sculpture render frameless through `effectiveFraming` in `domain/framing.ts`, the single derivation point for 3D, elevation, PDF, tooltips and footprints. A box monitor is a black 4:3 cabinet whose placement `heightMm` is the cabinet only — placing one on the floor **materialises** a pedestal `SupportFloorObject` under it (footprint = cabinet, height 800 mm) rather than resolving one implicitly at render time; "absent choice means pedestal" survives as behavior with the mechanism now an object, not a flag. Any floor-placed work can stand on a **pedestal or plinth**, optionally under a **plexi bonnet** — its own `SupportFloorObject` (schema v8, 2026-09-18), the same kind of thing a wall shelf already is, so one pedestal can carry several works. Nothing on the work says what it stands on: a work is a *rider* when its footprint overlaps a support's top face and its `baseHeightMm` matches that support's `heightMm`, derived at every read (`placement/floorRiders.ts`) and never stored. The inspector reads this as a derived Support summary row with action chips (Put on pedestal/plinth, Select/Center support/Set on floor, Suspend) — never a select, because there is no field for a select to bind to. Floor placements re-seed from record-dimension edits only while undiverged (±0.5 mm) from their seeded size, composed with the wall rebake into one undo entry.

Naming the mm fields explicitly (`widthMm`, not `width` + a separate `unit`) closes off the exact ambiguity the canonical-storage rule in §2 is meant to prevent — a bare `width: 20` field invites the question "20 what?" months later; `widthMm` doesn't. `unit` becomes purely a display/entry preference, never part of the measurement truth. Kept as one status for the whole `Dimensions` object in v1 rather than per-field (height known, depth unknown, etc.) — real museum data sometimes wants that granularity, but the structure doesn't block adding it later; it just isn't solved now.

A project's checklist is therefore: `checklistArtworkIds` (membership) joined against the library (for display) and against current wall placements (for placed/unplaced status) — not an array the project directly owns or duplicates.

### 4.2 Multi-room support, with rooms in a shared coordinate space

To support more than one gallery per exhibition — and eventually doorway sightlines between them — rooms can't be isolated, independently-anchored polygons. They need a shared coordinate system:

```ts
type Project = {
  id: string
  schemaVersion: number
  title: string
  unit: "in" | "ft" | "cm" | "m"
  defaultWallHeightMm: number
  defaultCenterlineHeightMm: number
  floor: Floor
  checklistArtworkIds: string[]   // checklist membership (§4.1) — references into the library
  checklistView?: { sort: ChecklistSort; groupByArtist: boolean }  // absent = live group-show default
  wallObjects: WallObject[]       // all placements, flat at project level — see note below
  floorObjects: FloorObject[]     // floor-standing works, blocked zones, cases — see below
  referenceMeasurements: ReferenceMeasurement[]   // measurement tool (docs/measurement-tool-spec.md)
  savedViews: SavedView[]         // 3D camera bookmarks; thumbnails cached outside the project
  createdAt: string
  updatedAt: string
}

type Floor = {
  rooms: RoomPlacement[]   // each room positioned relative to a shared origin
}

type RoomPlacement = {
  roomId: string
  offsetXMm: number; offsetYMm: number; rotationDeg: number   // room's position within the floor
  room: Room
}

type RoomVertex = {
  id: string
  xMm: number; yMm: number
}

type Room = {
  id: string
  name: string
  heightMm: number
  vertices: RoomVertex[]   // local to the room's own origin
  walls: Wall[]
}

type Wall = {
  id: string
  roomId: string
  name: string
  startVertexId: string
  endVertexId: string
  heightMm: number
  defaultCenterlineHeightMm?: number
  isOpenSide?: boolean     // explicit full-span open wall (schema v5 exists only so downgrades refuse it)
}

type FloorObjectBase = {
  id: string
  roomId: string
  xMm: number; yMm: number; rotationDeg: number   // room-local
  widthMm: number; depthMm: number; heightMm: number   // the object on the floor, not the work
  wallYMm: number          // hang-height centre to restore on a floor → wall conversion
  baseHeightMm?: number    // bottom edge above the floor; absent = resting (blocked zones ignore it)
}

type ArtworkFloorObject = FloorObjectBase & {
  kind: "artwork"
  artworkId: string
  imageFaces?: Face[]                 // absent = front + back; [] = every face deliberately off
  // NOTHING here says what this work stands on: a work is a rider of a support
  // when its footprint overlaps the support's and its baseHeightMm matches the
  // support's heightMm within SUPPORT_SEAT_TOLERANCE_MM — derived at every read
  // (placement/floorRiders.ts), never stored on either side.
  displayDimensionsOverride?: Dimensions
}

// A pedestal or plinth standing on the floor, modelled on the wall shelf: its
// OWN floor object (schema v8, floor-supports spec §2 — USER DECISION
// 2026-09-18, superseding the 2026-09-17 attached-support model), not a block
// on one artwork's placement. One pedestal can therefore carry several works.
// `heightMm` is the TOP FACE height above the floor — the number a rider's
// baseHeightMm matches. `baseHeightMm` is ignored on a support (it never
// hangs) and `wallYMm` is written as 0 — there is no support↔wall conversion,
// exactly as there is none for a case. Relational invariants (a rider's
// footprint stays inside the top face unless overhang is allowed, the bonnet's
// footprint is the support's, the drag clamp) are enforced live at the
// interaction layer, not by a normalizer run at every write.
type SupportFloorObject = FloorObjectBase & {
  kind: "support"
  supportKind: "pedestal" | "plinth"
  bonnetHeightMm?: number      // plexi bonnet rising from the support's top face; absent = none
  bonnetHeightLocked?: boolean // absent/false = height tracks the tallest rider; true = the curator's number
  overhangAllowed?: boolean    // absent/false = a rider's footprint stays inside the top face
}

type FloorObject =
  | ArtworkFloorObject
  | SupportFloorObject
  | (FloorObjectBase & { kind: "blocked-zone" | "case" })
```

(Field names carry their unit — `offsetXMm`, `rotationDeg` — per the same rule as `widthMm` in §4.1: a bare `offsetX: 240` invites "240 what?"; the suffix doesn't.)

**Wall objects live in one flat `Project.wallObjects` array, not nested inside walls or rooms.** Each object references its wall by `wallId` — the same normalization move as walls referencing vertex IDs. Moving an object between walls is a field change, not a splice across two nested arrays, and cross-wall queries (validation after a geometry edit, "everything placed in this project") don't need tree traversal.

**Until room rotation is actually implemented in rendering and bounds math, the schema should constrain `rotationDeg` to 0.** The field exists so the data model doesn't assume rooms are axis-aligned forever, but a schema that accepts values the renderer silently ignores is worse than one that rejects them loudly — an imported file with a rotated room must fail validation, not draw in the wrong place. Relax the constraint in the same change that makes rotation real.

**Walls reference vertex IDs, not point indices.** An earlier draft used `startPointIndex`/`endPointIndex` into the room's points array — fragile, because inserting, deleting, or reordering a vertex silently shifts every index after it, breaking wall identity without any error. Giving each vertex a stable ID and having walls reference those IDs means index churn can't corrupt wall identity. It also defines a clear behavior for editing: dragging an existing vertex moves it in place (walls referencing it just follow); inserting a new vertex on an existing wall segment splits that one wall into two new walls, each still tracing back to real vertex IDs.

**Room shape tools are a dedicated floorplan mode, not an extension of ordinary selection.** The fast rectangle path stays because most rooms are rectangles and should remain easy. Irregular galleries are created through a polygon-drawing mode: click corner by corner in Plan view, preview the next segment as the pointer moves, then close by clicking the first point or pressing Enter. Reshape is designed around real non-rectangular rooms rather than bolted onto the rectangle resize handles: drag vertices, split/delete vertices, and slide whole walls while preserving neighboring wall lines where possible. Outside room-shape mode, clicks keep their current meanings: select walls, select placements, or use an armed placement tool.

**Free-standing partition walls are room-owned, double-sided placement surfaces.** They are not stored as extra loop walls because they do not participate in the closed perimeter invariant. A partition stores inline room-local endpoints, height, and thickness; the app derives two stable face wall IDs from that centerline so existing placement, elevation, validation, and 3D code can treat each side as a wall-like surface without duplicating geometry. See `docs/archive/room-shapes-spec.md` for the detailed schema v3 contract.

**Validate the structural invariants at the boundary, not deep in geometry math.** The geometry code assumes a room's walls form a closed loop in vertex order (`wall[i].endVertexId === wall[i+1].startVertexId`), and the model carries two redundant identity fields (`RoomPlacement.roomId` vs `placement.room.id`, `Wall.roomId` vs containment in `room.walls`). The schema should assert loop closure and identity agreement, so a hand-edited or corrupted file fails at import with a clear message instead of producing a wall-not-found error three function calls into a resize.

Doorway connections are modeled as a property on door-type wall objects:

```ts
type WallObjectBase = {
  id: string
  wallId: string
  xMm: number; yMm: number       // center-anchored — see §2
  widthMm: number; heightMm: number
  rotationDeg?: number
  groupId?: string
}

type ArtworkWallObject = WallObjectBase & {
  kind: "artwork"
  artworkId: string
  // display/provenance metadata only; geometry uses stored width/height
  displayDimensionsOverride?: Dimensions
  // dormant floor-space memory (angle, suspension height, image faces) kept
  // across a floor → wall conversion so the return trip restores what was authored
  floorMemory?: { rotationDeg?: number; baseHeightMm?: number; imageFaces?: Face[] }
}

// Also in the union: `kind: "wall-text"` didactic panels and `kind: "case"`
// wall-mounted vitrines (both schema v4, 2026-07-18), plus `kind: "shelf"`
// (schema v7, 2026-09-18) — a slab works stand on, with yMm the slab CENTRE,
// heightMm its thickness and depthMm its protrusion from the wall face. Their
// construction lives in pure glyph modules (`caseGlyphs.ts`, `doorGlyphs.ts`,
// `monitorGlyphs.ts`, `shelfGlyphs.ts`) so canvas, PDF and the export preview
// cannot drift.

type OpeningWallObject = WallObjectBase & {
  kind: "door" | "window" | "blocked-zone"
  blocksPlacement: true
  connectsToObjectId?: string // v3: present only for paired doors/windows
  leaf?: DoorLeaf            // doors only; absent = a plain doorway
}

type DoorLeaf = {
  hingeAtStart: boolean // hinge at the jamb nearer the wall's AUTHORED start
  swingsToLeft: boolean // opens toward the LEFT of authored start -> end
}
```

**Placement dimensions are the behavioral image footprint; display overrides are metadata.** `displayDimensionsOverride` may preserve a framed, matted, or placeholder provenance/display value without editing the shared library record, but geometry never resolves it. Every persisted or imported wall placement uses its stored `widthMm`/`heightMm` for image footprint; a future writer must explicitly rebake those stored dimensions (including partial/placeholder cases) when that is intended. Wall dimension edits resync matching wall placements without an explicit override; override-bearing placements retain their explicitly stored footprint until deliberately rebaked. Mat/frame-only edits never touch placement geometry. Floor artwork has a separate physical support: its stored box width/depth/height, angle, and optional `baseHeightMm` describe the object on the floor, while the artwork record's dimensions describe the work rendered on selected faces. At placement the support is seeded from the work's effective size; afterward the two may diverge, and selected face images are centered at the work's own aspect without distortion. Tooltips may continue to show display/provenance overrides, but they do not alter geometry.

**A shelf is its own wall object, and what it carries is never stored.** Several works share one slab, so the slab exists independently of any of them (USER DECISION). Its *riders* — the works standing on it — are derived from geometry at move time on every path (elevation drag and nudge, plan drag and nudge, inspector x/top edits): same wall, overlapping x-spans, bottom edge within `SHELF_TOP_SNAP_TOLERANCE_MM` of the slab's top face. `shelfRiders.ts` is the entire definition; `WallObjectBase.groupId` remains dead data and must not be pressed into service as a membership list. In plan a shelf reanchors across walls like artwork but rigidly — one common delta for the whole assembly, refused when the union does not fit — and deleting a shelf leaves its works exactly where they are, saying how many.

A door or window on a boundary shared by two rooms is **one physical opening with two stored faces**, not a pairing the curator manages. Wall topology is derived independently of any opening; on explicitly opted-in, transaction-scoped geometry edits, deterministic reconciliation adopts an aligned exposed counterpart, creates a missing face on an empty shared wall, or realigns an existing pair in the same undo step. Direct opening edits classify the pair before mutation and are refused atomically when both faces cannot remain synchronized. Load repair may link or realign existing faces but never invents a missing one; ambiguous boundaries, occupied mirror slots, legacy one-sided openings, overhangs, and lost boundaries persist as named issues with guarded inspector resolutions. Pair identity survives rooms moving apart until the curator chooses to keep both doors separately or keep only the selected one. `connectsToObjectId` remains the reciprocal storage link because one wall can carry several openings, but healthy pair identity is topology-derived: the inspector shows only `Connects Room A ↔ Room B`, with no connection dropdown or Disconnect action. A healthy aligned pair gives the 3D renderer one true shared clear opening; unresolved or exposed openings remain capped. The `Floor`/`RoomPlacement` structure is the shared coordinate spine.

**A door is a doorway unless the curator says otherwise.** `kind: "door"` remains a floor-to-head void; `leaf` is what adds a hinged panel, and it is absent by default, so every project written before it existed is a project of plain doorways. Both `DoorLeaf` flags are stated against the wall's **authored** `start -> end` direction, never against "the room's interior": interior-ness is only the left normal for counter-clockwise rooms, and clockwise rooms remain supported (`deriveRoom` reverses their 3D panels). Room winding is therefore consulted exactly once — when choosing the default handing at the moment a curator makes a door hinged — and never at render time. This keeps every renderer a pure function of the wall it draws, at the cost that reversing a wall's authored direction would mirror the handing, the same exposure the wall-local `xMm` has always had.

Handing is a property of the physical door, so on a real shared boundary it mirrors to both faces (`hingeAtStart` and `swingsToLeft` both invert — twin walls run opposite directions *and* have opposite interiors). The gate is `areSharedBoundaryWalls`, exactly as position mirroring already uses: a legitimate legacy pair on unrelated, non-facing walls keeps independent leaves, because mirroring across walls that never faced each other is meaningless. Pair formation resolves disagreement by a stated rule rather than by whichever half sorts first — **hinged wins** over a plain doorway, so adopting a pair can never silently erase the only leaf in it; two conflicting hinged halves defer to the one the curator acted on. Handing never becomes a shared-opening *issue*: there is no conflict reason for it and nothing for the curator to resolve.

The leaf is drawn shut everywhere and asserts only what the model knows. Plan shows the swing arc, and it is the only glyph in the app that paints outside its own rect — it is decoration over the thin opening rectangle, never part of it, so hit-testing, marquee selection and `renderedRect` are untouched and the arc is pointer-transparent. Elevation shows a leaf panel and a knob but **no** swing indication, because an elevation cannot honestly show depth perpendicular to the wall. 3D draws one thin leaf per physical door (deduplicated across an aligned pair, which would otherwise z-fight) and suppresses the opening cap that would fight it. Swing clearance is advisory in v1: nothing about the arc blocks or warns on placement.

**A full-span perimeter wall may be explicitly open.** An open wall has no placeable surface: plan and 3D show the gap, artwork and opening tools are disabled for that wall, and PDF elevation omits the wall page while retaining the wall in navigation/list context. The action is all-or-nothing for the wall span; partial-span openings remain ordinary wall objects so a room cannot silently become a half-open surface. Open walls are excluded from shared-opening reconciliation and partition clearance measurements because there is no physical wall face to reconcile against or measure to.

**Performance note:** your own estimate — a few rooms typically, a large show topping out around 10 rooms / 200 works — is comfortably within what React/SVG and R3F can handle, especially once display-tier images are used for 2D/3D rendering (full-resolution originals only touch export, and only when explicitly requested — see §4.5). The one thing worth deferring deliberately is *simultaneously* rendering every connected room's full 3D geometry at once; a reasonable default is to render the current room plus any rooms visible through an open sightline from the active camera, not the entire floor at all times. That's a renderer-level optimization to design for later, not a data-model concern now.

### 4.3 Touring / multi-venue exhibitions (planned for, not built yet)

The artwork-library decoupling in §4.1 is most of what multi-venue support needs. The remaining piece, left as a clean extension point rather than built now: a project today represents one venue's layout. A future `Exhibition` wrapper could hold a shared checklist (a set of artwork IDs) plus multiple `Project`s, one per tour stop, each placing some subset of that shared list in its own room layout. Because artworks are already library-level records referenced by ID, this wrapper is additive — it doesn't require artworks, rooms, or walls to change shape.

### 4.4 Extensible metadata without breaking old files

The `metadata: Record<string, string | number | boolean>` bag on `Artwork` is the answer to "add lux requirements or other fields later without migrating everyone's data." New optional fields can be introduced by convention (e.g., `metadata.luxLimit`) without a schema version bump, as long as the app treats unknown keys as opaque pass-through (read them if present, preserve them on save even if the current UI doesn't render them). Fields that need to become *structural* — validated, typed, shown in dedicated UI — get promoted into the core schema with a version bump and a migration function, per §2's versioning principle.

### 4.5 Image storage: tiered, not one resolution

Local-first changes what "image cost" means: it's the user's own disk and browser storage quota now, not your hosting bill. So this is a file-size/performance decision, not a cost one. Each upload generates three derivatives rather than being stored at one resolution:

```ts
type Asset = {
  id: string
  schemaVersion: number
  mimeType: string
  originalFilename?: string
  originalKey: string    // as uploaded, kept locally by default — not auto-included in exports
  displayKey: string     // ~1600–1800px wide, WebP ~80–85% — canvas/3D rendering, most exports
  thumbnailKey: string    // ~320–400px wide, WebP — checklist rows, fast lists
  widthPx?: number; heightPx?: number
  byteSize?: number      // original file size — supports "this project is getting large" warnings
  sha256?: string        // content hash — what §6's dedupe-on-import rule actually compares against
}
```

- **Display tier (~1600–1800px):** deliberately above a "just a glance" resolution — on a retina display, and especially when a 3D camera moves close to a wall, anything much softer than this undermines the core "judge how it'll actually look" purpose of the tool.
- **Originals** are kept locally (disk is cheap, it's not your bill) but are **not** included in exports by default.
- **Three export modes, not a binary toggle:** *with originals* (archival fidelity — final venue handoff, a press kit), *display tier only* (the default — good balance for backup/sharing), and *metadata/layout only, no images* (the lightest possible handoff — just the checklist and layout structure, useful when even display-tier image weight is more than the moment calls for). Since sharing now happens via full-file export + Dropbox link rather than email attachments (§6), file size from including originals is an acceptable tradeoff when the user actively chooses it.
- **Format:** WebP for thumbnail/display derivatives; originals stay as-uploaded, never force-recompressed.
- **Generation:** client-side via Canvas/OffscreenCanvas, ideally in a Web Worker so batch uploads don't freeze the UI. Thumbnail generates synchronously (the checklist needs it immediately); display-tier generation can defer to idle time.
- **Packaging detail:** when building the `.sightlines` zip, store already-compressed image entries with no additional compression (zip "store" mode) and reserve real deflate compression for the JSON — recompressing WebP/JPEG bytes wastes CPU for no size benefit.
- **`sha256` is what makes the dedupe-on-import rule in §6 actually implementable** — "identical image content already in the library under a different ID" requires something to compare, not just an intention to compare.

---

## 5. Units & Measurement System

This is core infrastructure, not a utility function — build it before the inspector panel or wall-length entry, since most of the editor depends on it.

**Canonical storage:** a single internal unit, stored as a double-precision float — millimeters is fine. Doubles carry far more precision (~15-17 significant digits) than any real fraction-of-an-inch needs; no fixed-point/integer scheme required.

**Parser** — `parseLength(input: string, contextUnit) → mm` — accepts free-form text: `66in`, `66"`, `5'6"`, `5ft 6in`, `24 3/8 in`, `5'6 1/2"`, `60cm`, `1.5m`, and bare numbers that fall back to the contextual default unit. Needs real unit tests, including edge cases like a bare fraction (`3/8"`) with no leading whole number.

**Formatter** — `formatLength(mm, settings) → string` — the reverse, driven by:
- primary display unit (in / ft / cm / m)
- optional secondary unit shown alongside, e.g. `5'6" (167.6 cm)`
- fraction granularity for imperial (nearest 1/4, 1/8, 1/16, 1/32)
- decimal precision for metric (nearest mm, 0.5mm, cm)
- feet-and-inches vs. decimal-inches as the imperial display form

**Two rules to bake in early:**
- **Round for display only, never for storage.** Settings change how a value is *shown*, never the underlying mm value. An explicit "snap this measurement to the nearest 1/8 in" is a deliberate user action, not a side effect of changing display settings.
- **Reformat on blur/Enter, not on keystroke.** Rewriting an input field mid-type causes cursor-jump bugs. Let the user type freely; optionally show a small live preview of the parsed value beside the field, and normalize the field's actual content only once they commit.

**Tie rounding granularity to grid/nudge snap increments** so there's one coherent notion of "how precise is this project," not separate settings that can drift apart.

Build as a small, dedicated, heavily-tested module (`units/length.ts`). The conversion math is trivial and exact (1in = 25.4mm); the parsing/formatting of human input is the bespoke, valuable part.

### 5.5 Precision Grid, Nudge, and Snap

The core principle: **one precision system, not three.** The visual grid, grid snap targets, keyboard nudge increments, and unit-format rounding preference should be different surfaces over the same project precision model. If the user is working to the nearest `1/8"` or nearest `5mm`, the finest zoomed-in grid should bottom out there, grid snap candidates should not offer a finer contradictory interval, and formatting should not imply a different precision than the editing tools use.

The active grid interval now generates actual `resolveSnap()` candidates — the lowest-priority snap tier. Snapping stays pure: the renderer/view computes the currently relevant grid targets from zoom, viewport, active coordinate space, and user precision settings, then passes them into `resolveSnap()` like any other target.

Grid intervals must be **semantic minor/major pairs**, not a flat sequence with inconsistent major-to-minor ratios. Each unit family carries a curated ladder of (minor, major) pairs where every major is a round human value and an exact 4–12× multiple of its minor:

**Imperial:** (½", 6") (1", 6") (3", 1') (6", 2') (1', 5') (2', 10') (5', 20')
**Metric:** (5mm, 5cm) (1cm, 10cm) (2cm, 20cm) (5cm, 50cm) (10cm, 1m) (20cm, 1m) (50cm, 5m) (1m, 5m)

This replaces the old heuristic where minor was the smallest table entry ≥ 32px and major was picked by magnitude thresholds — which at typical plan zoom produced sparse 15ft majors with near-invisible minors.

The grid should be **zoom-adaptive within the pair ladder**. As users zoom out, step upward to a coarser pair; as they zoom in, step downward until hitting the user's chosen precision floor. Selection stays dynamic: find the finest pair whose minor interval is ≥ a target pixel size on screen (shared default 8px, with per-view overrides: PlanView 12px, ElevationView 7px). The choice governs both rendering tiers and snap candidates. Draw two visual tiers at each level: a subtle minor grid at the active pair's base interval, and a stronger major grid at the pair's major (always ≥ 4× and ≤ 12× the minor). Generate or draw only lines that intersect the visible viewport; this matters once rooms and floors get large.

**Per-view density targeting:** Plan view at default zoom reads whole units/meters (1' + 5' imperial, 20cm + 1m metric); elevation reads finer because hang heights are an inches/centimeters activity (6" + 2' imperial, 10cm + 1m metric). The user's precision-floor preference still clamps the minor interval; snap targets and the visual grid still read the same interval (one precision system preserved).

Plan and elevation grids are separate grids in separate coordinate spaces:
- **Plan:** floor/room XY.
- **Elevation:** wall-local horizontal distance by height from floor.

Anchor the grid to geometry, not the screen. In elevation, `x=0` should be the wall start and `y=0` should be floor level. In the overall floorplan, the grid is a single continuous floor-reference grid spanning every visible room, including inactive rooms, so the whole venue reads against one shared coordinate field. When focused room-local editing and rotated rooms are supported via `RoomPlacement.rotationDeg`, a room-local grid can rotate with the active room for precision edits; that should be an intentional focused mode, not the default overall floorplan reference.

**Grid rendering: lines-only drafting style.** Grid is rendered as two-tier line hierarchy with no dots (a dot lattice colliding with major lines reads as awkward, not refined). Minor lines are pale 1px hairlines (`oklch(0.78 0.008 240 / 0.42)`), major lines are heavier 1.3px (`oklch(0.62 0.01 240 / 0.5)`). Grid always reads quieter than walls, keeping it an alignment reference, not a visual distraction.

**Plan view grid fills the entire visible workspace,** not just the wall layout rectangle. The SVG viewBox is letterboxed inside the canvas (preserveAspectRatio meet), so the grid extends to the full container extent in world coordinates (containerSize / pixelsPerMm, centered on the viewBox center), keeping the coordinate space continuous edge-to-edge.

**Elevation view grid is deliberately clipped to the wall rectangle** (0,0 → wallLength × wallHeight), floor-anchored with `y=0` at the bottom. Bare canvas around the wall figure is intentional — the wall reads as the figure, not a cropped view onto an infinite space.

`Show grid` and `Snap to grid` should be independent local app preferences. Sometimes a curator wants the visual reference without magnetic behavior, especially during rough composition. These preferences belong with view/workspace settings rather than `Project` or `.sightlines` data, so importing a shared file does not import someone else's working-style preferences.

The wall **centerline guide** is related but distinct. It is more important than an arbitrary grid interval in elevation view, because it encodes a curatorial installation convention. Keep it as a persistent highlighted guide, eventually with its own visibility/control treatment, rather than treating it as just another gridline that may or may not happen to coincide with the current grid interval.

Resolved floorplan behavior: inactive rooms show the same continuous reference grid as active rooms in overall floorplan view. Do not create disconnected per-room grids in that mode.

---

## 6. Sharing: File Portability + Sync

Kept deliberately simple for a single-user-focused build: sharing means moving `.sightlines` files, not a dedicated review/annotation workflow. Since the app itself is free, install-free, and account-free, a recipient can open a shared file by visiting the site and importing it — no separate zero-friction viewer format is required to serve that need.

**A per-project export needs to be self-contained, not just a reference into the local library.** Because artwork lives in a global library (§4.1), a naive export of `Project` alone would only carry `artworkId` references — meaningless on a different machine with a different (or empty) library. The on-disk package needs to be its own denormalized snapshot:

```ts
type SightlinesPackage = {
  schemaVersion: number
  exportedAt: string
  project: Project
  artworks: Artwork[]      // the subset actually referenced by this project's checklist
  // assets/ folder in the zip holds the corresponding image blobs
}
```

Import needs explicit merge rules against the recipient's own library, not silent overwrite-or-skip:
- same `artworkId`, identical content → reuse the existing library record
- same `artworkId`, differing metadata → prompt (keep mine / keep theirs / keep both as a duplicate)
- referenced asset missing from the package → import as a metadata-only artwork with a visible "missing image" warning, rather than failing the whole import
- identical image content already in the library under a different ID → dedupe by content hash rather than storing a second copy

- **`.sightlines` export/import** (§9, MVP2) is the whole sharing mechanism: attach it, Dropbox-link it, hand someone a USB drive, whatever's convenient. Larger files are fine — see §4.5, exports default to the display image tier, with full-resolution originals as an explicit opt-in; a Dropbox link absorbs any size that would be awkward over email.
- **Dropbox backup**, for keeping versioned editable project packages off-device without hosting anything yourself. The technical-pilot implementation uses OAuth 2.0 with PKCE, offline access, and Dropbox App Folder scope; connecting uploads nothing by itself — a project goes to Dropbox only when sync is turned on for it (or a link is shared), and a synced project also gets complete packages in `/backups` after edits settle, last five kept (USER DECISION 2026-12-01: one per-project switch, no separate backup setting). This is whole-project sync and backup rather than live co-editing. A refresh token in browser storage remains a meaningful XSS risk, so the provider seam must keep the App Folder blast radius small and surface reauthorization explicitly. Real-time multiplayer stays out of scope (§12). Potential Google Drive and OneDrive providers require separate feasibility and approval work.
- **Share links (shipped 2026-08-11):** "Share project…" writes a frozen display-tier snapshot under `/shares` in the app folder and mints a Dropbox shared link; the recipient's app fetches it through a small stateless relay on the Cloudflare worker and always opens it as a new copy. A matching project id in a shared package proves nothing (it is untrusted input), so share links stay fork-only forever. `/shares` is never auto-pruned — the files back live links.
- **Cross-device sync (stages 1–2 shipped 2026-08-19 → 20; stages 3–4 designed):** single-user pull/push sync over the same Dropbox account — a cloud project browser in the project manager (open a project absent locally under its own identity, save-a-copy otherwise), a canonical `/projects/<id>/current.sightlines` head per project, revision-conditional writes, and whole-project conflict choices (no layout merging, ever; the artwork library reconciles separately because works are shared across projects). Backup, share links and sync fold into one "Dropbox" row in the save-status popover. Full design, conflict UX, and the staged roadmap: `docs/cloud-sync-plan.md`.

**Deferred, not designed out:** a standalone zero-install viewer export (embedded JSON in a self-contained HTML file, à la §4's schema) and lightweight comment/annotation pins remain a clean future add if the "recipient shouldn't need to visit the app at all" case becomes a real ask. One constraint to remember if this is revisited: a browser-opened static HTML file can't rewrite itself in place across Safari/Firefox/Chromium — the flow would need to be "reviewer downloads an annotated copy or a separate comments file, curator reimports that," not an assumption that the same file mutates. Nothing in the current architecture blocks any of this later, it's just not being built now.

---

## 7. Undo/Redo

Because layout is one serializable document mutated through defined actions, this is cheap if designed in now and expensive to retrofit. Recommended approach: command pattern over the Zustand store — every mutation (move object, resize, group, delete, snap-commit) is a discrete action object with an inverse; maintain an undo/redo stack of these. Wire it in alongside the first drag-and-snap implementation, not after.

**One `applyEdit(command)` entry point, not N hand-rolled actions.** Every store action that mutates the project should be a thin command constructor feeding a single pipeline that stamps `updatedAt`, pushes onto the undo stack, and triggers save. This is one abstraction paying three rents: it removes the per-action boilerplate (read state → build next project → stamp → save), it *is* the undo/redo stack, and it's the seam where autosave-on-commit attaches. The cheapest moment to introduce it is while there are only a handful of mutating actions; every action added before it exists is a retrofit.

**Commit transactions, not pointer movement.** Dragging an artwork across a wall shouldn't produce hundreds of undo entries, one per `pointermove`. The pattern is `beginDrag` → live transient preview state (not committed, not undoable) → `commitMoveWallObject` on release → exactly one undoable command. Same shape for group drag, wall resize, and room reshape. Autosave should listen to committed document changes, not every transient update, for the same reason — otherwise it's writing to IndexedDB on every frame of a drag.

---

## 8. Things Worth Deciding Now, Cheap to Build In, Expensive to Retrofit

- **Image tiers:** see §4.5 for the full design — thumbnail/display/original, display used for rendering and default exports.
- **Sync conflict safety:** never silently discard a version. Decided and shipped 2026-08-19 (`docs/cloud-sync-plan.md`): conflicts are resolved at whole-project granularity — use the Dropbox version / keep this device's version / keep both / not now — with Dropbox `rev`-conditional writes as the guard, a recovery snapshot before every replacement, and no structural merging of layouts. The artwork library reconciles separately through the existing import conflict dialog.
- **Corruption/recovery baseline:** a partially-corrupted `.sightlines` zip or an interrupted IndexedDB write should fail loudly with a clear error, not silently lose data. Three concrete rules that follow from this: (1) **validate before save** — the repository never writes a document that fails the current schema, so invalid state can't persist and poison the next load; (2) **one corrupt record can't take down the list** — `list()` skips-and-reports a project that fails validation rather than throwing wholesale; (3) **boot never silently substitutes** — if the saved project can't load, say so visibly; don't quietly show a fresh sample while the user's data sits unreachable in IndexedDB.
- **Equal distribution / spacing:** alongside center/edge/neighbor snapping, add "distribute N selected objects evenly across a span" — one of the most common curatorial moves after grouping, and easy to miss if you only build the snap-target list from the original spec.
- **Toggleable visual grids in plan and elevation views.** Grid display is a view-layer alignment aid, not project geometry. It should be available in both bird's-eye plan and wall elevation views, share the same precision vocabulary as snap/nudge increments (§5.5), and be easy to turn on/off independently from snap-to-grid without changing persisted layout data.
- **Scale-accurate printed export:** a distinct export mode from PNG/PDF screenshots — true scale ratio (1:50, 1:25), correct paper size, tiling across multiple pages for walls longer than one sheet. Needed for anyone using a printed elevation with a tape measure on installation day.
- **One shared "approximate/unknown" indicator component, reused everywhere.** Plan view, wall elevation, 3D preview, and the checklist row all need to show dimension uncertainty — easy to implement inconsistently if each view treats it as a local concern. Build one visual language (badge/icon/outline treatment) and reuse it across all four surfaces.
- **Metadata intake assists:** spreadsheet bulk metadata import matched by filename is now part of the import wizard, including review-time image matching and row selection. Auto-fill from embedded EXIF/IPTC on upload remains a future assist where present (cheap, real win — some museum scans already carry artist/title). The extensible `metadata` bag (§4.4) absorbs whatever custom columns an institution's spreadsheet happens to have without forcing a schema change.
- **Room templates (maybe, later):** if curators reuse the same gallery across shows, saving a room as a reusable template avoids redrawing it. Not urgent; the `Floor`/`Room` split in §4.2 doesn't block adding this later.
- **Library-wide export, not just per-project.** Since artwork now lives in a global library shared across projects (§4.1), a single project's `.sightlines` export doesn't capture an artwork sitting in the library but not yet added to any project's checklist. Add `exportAll()`/`importAll()` to the repository interface (§2) alongside the per-project versions — cheap to design in now, painful to retrofit once real libraries exist.
- **PWA update mechanics.** No server to migrate everyone centrally — a browser tab can keep running stale cached app code via its service worker after a schema change ships. Plan an explicit "a new version is available — reload to update" prompt rather than silently swapping code under an open tab, and think through what happens if a migration runs while an old app version is still loaded.
- **Privacy-preserving analytics and observability (shipped 2026-07-19).** Sightlines measures the app rather than the person: external uptime checks (Sentry Uptime), consent-controlled aggregate usage events through a typed gateway (both categories default off), and a separate crash-report preference whose Sentry browser SDK is still deferred — with no project/artwork/Dropbox content, identifiers, replay, or free-form payloads. The policy contract, event allowlist, and public-disclosure obligations live in `docs/privacy-preserving-analytics.md`; any new event must be added to the allowlist and the disclosures before it ships.

---

## 9. Revised MVP Roadmap

### MVP 1 — Spatial editor + checklist core [SHIPPED]
*No auth, no cloud, no export beyond project JSON.*

MVP1 bundles a lot — geometry, artwork/checklist, snapping/collision/undo, and 3D. Sequencing it as three internal sub-phases keeps the "boring" data layer (schema, units, wall identity, import/export semantics) stable *before* 2D drag behavior gets layered on top, rather than debugging both at once:

**1A — Geometry spine.** Units parser/formatter (§5) · versioned project schema + Zod validation (§2) · repository interface (§2) · single-room footprint editing with vertex-ID-based wall identity (§4.2) · wall elevation view (empty, no artwork yet) · toggleable plan/elevation visual grid (§5.5/§8) · local save/load, JSON export/import. No images, no 3D yet — this phase is about the domain model and geometry transforms being correct and boring.

**1B — Artwork placement.** Artwork library + project checklist membership (§4.1) · image intake + thumbnail/display tier generation (§4.5) · drag artwork onto wall, centerline auto-snap and optional grid snap (`resolveSnap`, §2/§5.5) · manual numeric placement · dimension-uncertainty indicator, consistent across views (§8) · undo/redo for placement actions, transaction-bounded (§7) · pointer-agnostic input from the start (§3.5), even before tablet visual polish exists.

**1C — Professional layout behaviors.** Doors/windows/blocked zones + `validatePlacement` collision (§2) · multi-select, grouping, group drag, group-centerline snap · equal-distribution spacing · floor objects (plan view only) · simple derived 3D preview, orbit camera · checklist panel: thumbnail, core fields, sort, artist grouping, and temporary search. **Shipped.**

### MVP 2 — Room shape tools + multi-room flow [SHIPPED, benchmark run]
- **Shipped:** polygon room drawing in Plan view; polygon reshape with vertex drag, wall split/delete, wall-slide reshaping, closed-room validation, and one undo entry per committed gesture.
- **Shipped:** rectangle-room draw gesture (`R` / `⇧R` outline) and the Draw toolbar cluster organized around the Insert-decorates / Draw-creates grammar.
- **Shipped:** free-standing partition walls as room-owned, double-sided placement surfaces, with schema v3 migration and 3D slab projection.
- **Shipped:** topology-derived shared doors/windows with reciprocal stored faces, scoped atomic reconciliation, persistent issue resolution, one-step undo, quiet inspector status, and honest 3D see-through/capped treatment.
- **Shipped:** optional hinged door leaves with authored-direction handing, shared-boundary mirroring, plan swing arcs, elevation leaves, and deduplicated 3D panels.
- **Shipped:** explicit full-span open-wall state, with placement guards, open plan/3D gaps, and PDF elevation omission.
- **Shipped:** partition elevation profiles and PDF projection, plus the floor-object presentation refinements described in §4.2.
- **Shipped:** Multi-room UI polish: place and manage additional rooms in the shared floor coordinate space.
- **Shipped:** 3D navigation overhaul — cursor-directed wheel dolly, WASD travel, double-click focus flights, touch pan (tunables in `cameraNav.ts`).
- **Benchmark run (2026-07-19):** the deterministic 10-room / 200-work fixture in `fixtures/benchmarks/renderer-10-room-200-work.ts` was run on desktop — 2D and 3D were both OK. Tablet run still outstanding. Overview stays whole-floor; if eye-level navigation or texture pressure becomes material on tablet, scope eye-level rendering to the camera's containing room plus one-hop rooms visible through aligned connected openings. Treat this as render-layer filtering only — no project-schema change.

### MVP 3 — Project packages, sharing, polish [IN PROGRESS]
- **Shipped (2026-07-12):** `.sightlines` export/import as a self-contained `SightlinesPackage` (§6) — embeds the artwork snapshot the project actually needs, not just references into the local library — and the import safety pipeline (§13) applied to that path. Library-wide `exportAll()`/`importAll()` (§8) alongside per-project export is not yet built.
- **Shipped (2026-07-16 → 17):** Saved camera views (create in 3D, thumbnail cache, left-rail collection pane); PNG export (Export image) for plan, elevation, and 3D view; Export PDF — multi-page document (Overview, room plans, per-wall elevations, Saved-view 3D pages) with automatic dimension lines and bundled-font text, per `docs/export-spec.md`.
- **Shipped (2026-07-19):** `navigator.storage.persist()` and Settings' "Export backup". The storage-safety follow-up, reshaped from an always-visible status message into **Dropbox cloud backup + silent snapshot recovery** (§11, `docs/cloud-backup-providers.md`), is now fully shipped: spike passed and retired, snapshot layer, package-service/error-provenance, Dropbox provider/scheduler/UI, and e2e (chromium + webkit) all built, verified, and live on app.sightlines.art (technical-pilot stage).
- **Shipped (2026-07-18 → 08-11):** display cases (schema v4), wall-text panels, the measurement tool (slice 1, `docs/measurement-tool-spec.md`), the snapping and dimension-line redesign, frame finishes, deep wall works, suspended floor works with per-face images and back-to-back pairing, the Wall|Floor conversion toggle, 3D selectability and drop-to-place, cross-tab refresh, and Dropbox share links.
- **Shipped (2026-08-19 → 24):** Checklist exports — spreadsheet (xlsx/CSV + optional images folder, `docs/export-spec.md` §3.4) and the PDF checklist sibling slice (§3.5, `src/app/export/checklistPdf/`), sharing one row model in `src/domain/checklistExport/`; the import conflict dialog redesign; the Dropbox cloud project browser and canonical cross-device sync (stages 1–2 of `docs/cloud-sync-plan.md`); the unified Dropbox popover row.
- **Shipped (2026-08-28 → 31):** the first outside feedback round (`docs/archive/feedback-round-2026-08-28.md`) — Windows export-extension fix, PDF dialog discoverability, CRT box monitor and the four-way display model with a Medium combobox, 3D viewport controls and pointer-drag editing — plus checklist sort/grouping stored on the project and the inspector Details stale-draft fix.
- Missing/approximate-data readiness report and library-wide `exportAll()`/`importAll()` (§8) — not yet built. Guided onboarding (sample-project walkthrough) is the next product slice; see `docs/status.md` Near-Term Order.

### MVP 4 — Tablet + professional workflow depth
- **Responsive/touch-adapted layout for iPad** (§3.5): touch-sized handles, gesture disambiguation, bottom-sheet panels, on-screen shortcut equivalents, 3D validated on real tablet hardware
- Dropbox backup (PKCE + offline access, App Folder-scoped — §6) shipped 2026-07-19 and is in technical pilot via the §11 storage-safety slice. Additional providers (Drive/OneDrive/Box): see `docs/cloud-backup-providers.md` for approval landscape + rollout staging.
- **Cross-device Dropbox sync** — staged in `docs/cloud-sync-plan.md`: (1) cloud project browser and (2) canonical `/projects/` head with rev-conditional writes and whole-project conflict choices **shipped 2026-08-19 → 20**; (3) shared-link management + cautious legacy cleanup and (4) optional content-addressed cloud assets remain. No layout merging; v1 syncs display-tier packages with an explicit "originals stay where they were added" promise.
- EXIF/IPTC metadata auto-fill on upload
- Full checklist metadata editing and drag-reorder in custom mode (sort + group-by-artist shipped 2026-08-31 as project data; a custom order would be one more `checklistView.sort` value)
- Scale-accurate PDF wall elevation + floor plan export (true ratio, tiling)
- Project packet export (cover page + checklist + plans + elevations + 3D views)
- Command palette, context menus, better inspector

### MVP 5 — Phone tier + advanced viewing
- Phone tier: checklist browsing, plan/elevation/3D viewing, light repositioning (§3.5) — reuses much of the tablet-viewing groundwork
- Room-visibility-scoped 3D rendering refinements for larger multi-room floors, only after the benchmark demonstrates a material need

### Backlog (not scheduled — revisit only on real demand)
- Objects inside display cases — v1 (schema v4, 2026-07-18) ships floor and wall vitrines empty; placing artworks/ephemera flat inside a case would need per-case slot layout, a top-down mini-arrangement UI, and texture mapping onto the case floor
- Accounts, Supabase/RLS, hosted cloud projects, public snapshot links
- Real-time multiplayer co-editing (explicitly distinct from file sync — see §6)
- Standalone zero-install viewer export + lightweight annotation pins (§6) — clean to add later, not needed while sharing is file-based
- `Exhibition`/multi-venue wrapper UI (data model supports it; no UI yet — §4.3)
- Room templates
- Admin tools, rate limiting, subscriptions
- Registrar-level metadata (lux limits, insurance, condition reports) — left as future `metadata` bag entries, not built now; institutions keep using dedicated collections-management software for this

---

## 10. The Cloud Seam (build for it without building it)

Even though Cloud is backlog, the decisions already made keep that door open without costing anything today:

- The `ProjectRepository`/`ArtworkLibraryRepository` interfaces mean a future Supabase+R2 implementation is additive, not a rewrite.
- The `.sightlines` document shape **is** the shape a hosted project's layout JSON would take.
- Schema versioning (§2) means old local files and a future server-side migration story use the same mechanism.

---

## 11. Two Things to Watch That Aren't Fully Solved by "Local-First"

**Browser storage is a cache, not an archive.** IndexedDB/OPFS can be evicted, and OPFS is invisible to the user — no Finder window to recover from. The concrete mechanism is worse than "eviction under storage pressure": **Safari's ITP deletes all script-writable storage (IndexedDB, localStorage) after ~7 days of Safari use without visiting the site**, and Safari honors `navigator.storage.persist()` weakly — which maps directly onto this tool's audience (Mac/Safari-skewed) and usage rhythm (layout pass, then return weeks later during install week). `navigator.storage.persist()` is still worth calling (shipped), but it is not the answer.

**The answer (decided and shipped 2026-07-19) is off-device backup into the user's own cloud storage.** Dropbox first — a pure browser app gets a secretless PKCE flow with a non-expiring refresh token refreshed by direct POST (spike-verified in the real browser; fully serverless, no Sightlines backend, app-folder-scoped so Sightlines can't see the rest of the account). Auto-backup after edits settle, last 5 copies retained per project — since 2026-12-01 only for projects with sync on: a project stays on the device until its sync is turned on (USER DECISION; the save-status popover says "Only on this device" otherwise). A silent last-5-snapshot layer in IndexedDB complements it, but only against corruption/bad saves — snapshots share the origin, so they do not survive eviction. Future providers (Drive/OneDrive) may require a small **stateless** token-exchange helper on the existing Cloudflare worker; their auth constraints, approval processes, and a staged Dropbox rollout plan are recorded in `docs/cloud-backup-providers.md`.

**The File System Access API (in-place save to a synced folder) is effectively Chromium-only.** Firefox has formally declined it, Safari has no committed timeline. Given the desktop audience skews Mac/Safari, this is the practical argument for keeping Tauri as a live option for a "real save/open" desktop experience — the only path to uniform real-disk access across platforms — even though the recommended path stays browser-first, and iPad specifically stays PWA-first per §3.5 rather than a native wrapper.

**There's a second, independent reason browser-first has to stay the primary path, not just a stepping stone to a desktop app: institutional IT lockdown.** Museum, university, and gallery IT departments frequently block installing unsigned or unapproved desktop software outright — for exactly the audience this tool targets (small institutions, university galleries, independent curators working on shared or managed machines). A browser app is usable immediately regardless of that policy; a Tauri-only app would fail before a curator ever got to try it. This reinforces, rather than changes, the existing browser-first decision — it's just a sharper reason for it than the Safari file-access gap alone.

Put together, the save/open experience should be explicitly designed around three named capability tiers rather than one assumed baseline:
- **Chrome/Edge — enhanced mode:** real file-system pickers, closer to true in-place open/save where the File System Access API is available.
- **Safari/Firefox — portable mode:** import/export `.sightlines` packages as the whole story, autosave to IndexedDB/OPFS between exports. This is graceful degradation, not a second-class experience — it's the same package format either way.
- **Tauri (later) — full file mode:** true native open/save for power users on machines where installing it is actually possible.

---

## 12. Explicitly Deferred

- Real-time multiplayer co-editing — distinct from, and much more expensive than, the file-sync approach in §6
- Standalone zero-install viewer export + annotation pins — clean to add later; not needed while sharing is file-based (§6)
- Cloud accounts/hosting — backlog, revisit only if demand is real
- Registrar-level metadata fields — `metadata` bag supports adding them later without a rewrite; not building the structured UI for them now

Even fully local, a lightweight ToS and privacy policy are still worth having before any public release — local-first reduces legal surface, it doesn't zero it out, especially once a sync feature involving a third-party OAuth provider is added.

---

## 13. Import & File Safety

Local-first doesn't mean no attack surface — it means the attacker model shifts from "network attacker" to "malicious or corrupted file." A `.sightlines` package is a user-supplied zip containing JSON and images; treat it as untrusted input, not a trusted extension of app state, on every import path (file import, a future Dropbox-synced file, anything read off disk):

- Reject zip path traversal (entries that resolve outside the expected extraction target).
- Cap extracted file count and total uncompressed size before extracting, not after — guards against decompression-bomb-style files.
- Reject unsupported MIME types rather than trusting a file extension.
- Validate image dimensions before decoding, so a maliciously huge image can't exhaust memory on decode.
- Sanitize any freeform text before it's ever rendered as HTML (artist/title/notes fields, and any future comment text) — never execute scripts sourced from imported project data.
- Handle a corrupt or missing individual asset by degrading gracefully (missing-image warning, per §6's merge rules) rather than failing the whole import.
- Run every import through the parse → validate → migrate → validate pipeline from §2 before writing anything to IndexedDB/OPFS.

None of this is paranoia for a niche case — every shared `.sightlines` file, by design (§6), is something that arrived from outside the app.
