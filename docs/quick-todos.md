# Quick Todos

Small, actionable scraps that don't fit the roadmap (`docs/plan.md` §9) or the Near-Term Order in `docs/status.md`. Cross an item off by deleting it — shipped work is recorded in `docs/status.md`, not here.

## UI / UX

* Polish the single-artwork inspector view and move Arrange higher up so it is easier to reach.
* Plan-view placement rectangles are still hard to see; petrol may be the wrong wall-select color (not enough contrast against black).
* Dimension lines only appear on selection. Add an always-visible option (elevation: spacing between every object on the visible wall, with intelligent changes on drag), and a switchable floor-to-bottom-of-work dimension family — noisy most of the time, wanted on PDF/PNG export.
* Hand tool for plan/elevation: 2D pan is gesture-only (space-drag, middle/right-drag). If the 3D hand tool tests well, add the same button for consistency.

## Upcoming (filed 2026-11-09, after the checklist-management round)

* Salon/gallery hang spacing: make X and Y gaps match across a selected group; nudge works the same amount up/down from the eyeline. Builds on `arrangeSlice`/`SelectionInspector`; "Select on canvas" from checked works is the entry point.
* 3D "walls up / walls down" mode that hides foreground walls (and their frames).
* 3D: keep a wall up so a sightline through an open door into the room reads from outside.
* 3D: cm/ft toggle; move/nudge wall text and other objects, not just artworks; add doors and windows (parity with plan/elevation); a rotate control next to the hand tool for selected objects.

## Cold-user test findings (2026-11-30)

The top three items from this pass (unit hints, non-drag placement, clearing the room to start over) are Near-Term Order #1 in `docs/status.md`. The rest:

* Eyeline toggle state: the tester turned the eyeline *off* while thinking it was on. Check that the button's pressed state matches the canvas, and consider labeling the line with its height (e.g. 57").
* Backup nudge: when Dropbox isn't connected, prompt to export a `.sightlines` file after N days of edits without a backup ("Some browsers clear local data after inactivity" in Settings alarmed a user planning three weeks of work).
* Live segment readout while drawing walls is too fussy (9' 10 13/16"): round the display to the nearest 1/8" while snapping stays precise.
* Export menu: alongside the share-link rewrite (Near-Term #1d), make it clear that PDFs are the way to send a plan without Dropbox.
* Help dialog says "Drag from the checklist straight onto a wall"; once the Place action exists, mention it there too.

## Project management

* Bulk edit of projects in the project manager.
* Preview image per project row (overhead 3D or plan-view thumbnail).
* Turn sync back on for many projects at once. Sync is enabled one open project at a time, so after a Dropbox storage reset (which turns sync off on this device) each project has to be re-enabled by hand. Options: a "Sync again" list in the reset result, or a "sync all my projects" setting; either needs enabling sync for a project that isn't open.

## Display types and floor objects (deferred from the 2026-08-28 feedback round)

* Pedestal options: colors/materials; a bonnet footprint distinct from the pedestal's. Stretch: a support standing on another support (e.g. a pedestal on a shelf) — explicitly out of scope for the 2026-09-18 floor-supports round.
* More display types: wall-mounted flatscreen (slim black bezel, no frame options), projection with a soft-edged image or projector-beam glyph. Both are approximable today as plain wall works — build only when the approximation falls short.
* Medium auto-detect nudge: a one-time "Looks like a video work — display as monitor?" suggestion. Rejected as the primary mechanism; fine as a discoverability nudge.
* CRT niceties: screen glow/emissive so a "playing" monitor reads as lit in 3D; multi-monitor stacks and video walls.
* Elevation ghosts for floor-resting works (`baseHeightMm = 0`) with nothing under them — monitors and supported works now draw one; generalize to the remaining bare-floor artworks.

## Mobile / phone view

* Room-drawing tool needs better touch feedback and a way to undo or move a point; iOS currently seems to need one gesture to draw the line and another to place the point.
* No Backspace on touch: a floating delete button, or a long-press context menu with delete.
* If the scale dropdown moves to the main nav, the whole toolbar may fit.
* Consider a narrower left rail.
* On phones or very small viewports, make checklist, rooms & walls, and the inspector into sheets/drawers.
