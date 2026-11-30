---
name: Sightlines
description: A private-by-design exhibition planning tool for room layouts, wall elevations, and artwork placement.
register: product
system:
  css: "Tailwind CSS 4 with @theme inline tokens in src/styles/global.css"
  primitives: "Local Radix/shadcn-style wrappers in src/app/components/ui"
colors:
  background: "oklch(1 0 0)"
  foreground: "oklch(0.155 0.004 240)"
  surface: "oklch(0.975 0.004 230)"
  surface-strong: "oklch(0.925 0.006 230)"
  border: "oklch(0.865 0.006 230)"
  input: "oklch(0.84 0.006 230)"
  muted-foreground: "oklch(0.39 0.007 230)"
  subtle: "oklch(0.55 0.008 230)"
  primary: "oklch(0.42 0.07 200)"
  primary-strong: "oklch(0.3 0.065 200)"
  primary-soft: "oklch(0.94 0.022 200)"
  selection: "oklch(0.55 0.11 200)"
  destructive: "oklch(0.47 0.15 22)"
  destructive-strong: "oklch(0.4 0.13 22)"
  caution: "oklch(0.5 0.13 75)"
typography:
  display: '"Figtree Variable", Figtree, ui-sans-serif, system-ui, sans-serif'
  ui: '"Geist Variable", Geist, ui-sans-serif, system-ui, -apple-system, sans-serif'
radii:
  control: "8px"
  fill: "10px"
  panel: "0"
  overlay: "12px"
  seg: "7px"
  track: "10px"
---

# Design System: Sightlines

## North Star

A crisp museum planning instrument: quiet, exact, professional. White workspace, thin architectural borders, compact controls, restrained petrol accents. Not a CAD tool, a SaaS dashboard, or a marketing surface. The bones are fixed: left rail, topbar, central canvas, left checklist/rooms pane, right inspector.

The workspace chrome is square and drafting-like. Surfaces that float above it (dialogs, wizards, menus, popovers) are deliberately softer: rounded, shadowed, spacious, closer to Notion than to the canvas beneath. Heavy tasks like importing a checklist should feel calm, not like a form inside a spreadsheet.

## Color

White, near-black, graphite, petrol. Tokens live in `src/styles/global.css`.

- `--background` (white) is the workspace and panel ground; `--foreground` is text and structural drawing.
- `--border` / `--input` hairlines separate panes and controls.
- `--primary` (petrol) is the interaction signal: active modes, focus rings, snap guides, high-commitment toggles. It is not wallpaper; the UI must not become teal-themed.
- Solid petrol fills always carry `--primary-foreground` text, in every state.
- `--primary-soft` is the selected-row and pressed-toggle wash.
- Canvas selection strokes use `--selection` (lighter petrol, legible against ink walls), not `--primary`.
- Caution amber and destructive red are semantic only: approximate data, invalid state, warnings, failures.

## Shape And Elevation

Square where the app is a drafting instrument; rounded where something floats above the work.

- **Panes and layout divisions are square**, separated by 1px borders, flat, no shadow. Polish comes from spacing and alignment, never from adding cards.
- **Controls** (inputs, buttons, selects, toolbar controls) use 8px; borderless selected fills, rail buttons, and menu rows use 10px.
- **Overlays** (dialogs, wizards, popovers, dropdown menus) use 12px (`--radius-overlay`) with a soft, diffuse drop shadow for depth and at most a whisper of border. Inside them, structure comes from spacing, not full-bleed hairline rules; no edge-to-edge bordered tab strips, stat cells, or per-field boxes.
- **Pills: avoid unless the form really earns it.** A fully rounded shape is right where the shape itself is the affordance: switch tracks and thumbs, the sliding underline's rounded caps. Do not reach for pills for tags, badges, buttons, or filters by default.
- **Shadows** are for overlays, canvas chips, and the raised/pressed control grammar below. Normal panels never get them.
- Never use a left-edge accent stripe on a rounded card or button.

### Control grammar

- **Navigation** (topbar Plan/Elevation/3D): transparent tabs with a 3px petrol underline that slides between tabs (220ms `--ease-soft`, off under reduced motion).
- **Value pickers** (checklist filters, units, arrange modes, wall/floor placement): a recessed grey track (`--track`, `--radius-track`) with one raised white chip (`--chip`, `--shadow-chip`) sliding to the active choice. Tracks only for sets where something is always chosen. Auxiliary controls dock inside the track behind a hairline (the checklist sort trigger is the reference), never beside it.
- **Latching toggles** (Grid, Snap, Overlap, rail modes): depress with the petrol wash plus `--shadow-pressed`. Raised means a choice within a set; pressed means a mode is engaged.
- **Armed tools** (Insert and Draw segments, and a cluster's compact trigger while armed) also carry `--ring-armed`: a mode that changes what the next canvas click does reads one step stronger than a display toggle.
- **Sub-choice tabs** ("Measured from", help-dialog groups): the same sliding underline, smaller, riding the row's hairline.
- **Floating canvas controls** (zoom cluster, inspector toggle): borderless raised chips (white + `--shadow-chip`). A floating chip that latches flips raised/pressed between states. The inspector toggle is the panel's only collapse affordance; it hugs the seam, and the rail governs the left pane alone.

## Typography

- Geist carries all functional UI: labels, body, rows, forms, metrics, menus, headings, tabs.
- Figtree is only the wordmark and rail monogram.
- Tabular numerals wherever numbers align. No large display type inside panes.

## Layout

- Left rail picks the left-pane context (checklist, rooms, issues, data). Left pane is task inventory; right pane is inspection and numeric editing.
- Topbar owns project identity, view mode, persistence state, import/export.
- **Canvas toolbar**: creation tools left, view options right (grid, snap, precision, overlap, units).
  - Two captioned clusters: **Draw creates structure** (rectangle room, room outline, partition; Plan only, never disabled) and leads; **Insert decorates existing geometry** (door, window, blocked zone; same in Plan and Elevation, disabled only when Elevation has no selected wall). A hairline separates them.
  - Each cluster is one joined soft group: a single `--surface` fill with the caption docked as a leading cell, then flush icon segments split by hairlines. Not a track, because tool arming is usually empty. An armed segment presses in as a rounded petrol chip; focus rings draw inset.
  - One 30px control lane (40px under the touch container query). Captions that name a control are 12px medium muted, one step below 13px semibold button labels.
  - The row never wraps. `toolbarDensity.ts` picks a density tier from measured widths (comfortable, trimmed, condensed, compact, tight), shedding labels and then collapsing clusters into caret menus. Units stays a two-segment control: `ft / m` in Plan, `in / cm` in Elevation.

## Inspector

State-aware density: stable identity compacts after completion, active spatial controls stay in reach, incomplete records expand enough to say what is missing.

- A persistent tombstone (thumbnail, title, artist/date, dimensions, edit affordance) stays visible while details are edited.
- Dimensions sit near the top because they govern scale. Width and height pair on one row; depth may take the next.
- Missing width or height is derived as missing scale. With both present, an **Approximate** checkbox qualifies them; never a three-option status menu. Language: approximate dimensions produce **estimated scale**; known dimensions produce **true scale**, which needs no header decoration.
- Proportion lock is a pressed toggle (it changes behavior); Approximate is a checkbox (it qualifies data).
- Conversion previews are transient: no reserved blank rows, and never push a paired input out of alignment.
- Collapsed headers show recognizable values first; status decoration yields before the summary truncates.
- Derived measurements read as summaries with an edit icon that reveals an inline editor. Avoid "Set…" or "Done" when edits save on blur.
- Everything stays reachable at the 260px minimum width: no horizontal scroll, no clipping.
- Microcopy is brief, literal, and plain-language. Prefer a period to an em dash.

## Components

Use the wrappers in `src/app/components/ui` first; add bespoke CSS only for canvas-specific or domain layouts. Compose classes with `cn()` (clsx + tailwind-merge).

- `Button` variants: `default`, `primary`, `ghost`, `subtle`, `outline`, `destructive`, `rail`, `tab`, `inspector`. Petrol-filled primary buttons are rare; `Import` is the main solid CTA.
- `src/app/components/ui/segmented.tsx`: `UnderlineTabsList` / `UnderlineToggleGroup` for navigation and sub-choices; `SegmentedTabsList` / `SegmentedToggleGroup` for value pickers.
- `Toggle` / `ToggleGroupItem` for pressed behaviors and modes; `Checkbox` for persistent boolean data; `Switch` only when a switch genuinely fits (units is intentionally a two-label segmented control).
- `Select`, `DropdownMenu`, `Tabs`, `Popover`, `Combobox` keep Radix semantics with Sightlines defaults.
- `Field` + `Input` for labeled controls; `LengthField` adds unit parsing, conversion hints, and commit-on-blur.
- `Collapsible` is bare behavior; `InspectorSection` gives it the hairline, summary-bearing inspector look.
- `Tooltip` for icon-only controls and explanations: ink chip, white text; rich placement previews stay white. Never a native `title`.
- Every interactive control has hover, active, disabled, and focus-visible states. Icon buttons carry accessible labels.
- Toolbar shortcuts (2D only, never 3D where WASD travels) live in `useToolbarShortcuts.ts`, suppressed while typing or in a dialog. Tooltips echo the key in a `Kbd` chip; an armed tool's tooltip teaches its gesture and `Esc` instead. Disabled toolbar controls use `aria-disabled`, stay focusable, and explain why in the tooltip.
- Dialogs and wizards: 12px shell, soft shadow, a compact inline stepper for multi-step flows (never a full-width bordered tab grid), centered rounded drop targets, one subtle top rule above the footer actions.

## Canvas

- Grid is lines only, no dots: pale 1px minors (`--grid-minor`), heavier 1.3px majors (`--grid-major`), always quieter than walls and objects.
- Plan grids fill the whole viewport; elevation grids clip to the wall rectangle with y=0 at the floor.
- Intervals are semantic minor/major pairs (`docs/plan.md` §5.5), zoom-adaptive. Defaults: plan 1' / 5' (20cm / 1m), elevation 6" / 2' (10cm / 1m).
- Canvas affordances are selection-scoped: handles and outlines appear on the selected object, sit on its geometry, and never float as resting chrome.
- Custom surfaces (SVG canvases, snap guides, handles, checklist drag/drop and thumbnails, length fields, uncertainty indicators) stay custom but consume the same tokens and focus rules.

## Next Migration Targets

1. `UncertaintyIndicator`, warning panels, and status copy into semantic alert/badge primitives.
2. Checklist and wall rows into shared selectable-row styles.
3. Canvas chips and toolbar groups into reusable overlay/toolbar primitives.
4. Responsive pane behavior and mobile toolbar density.
