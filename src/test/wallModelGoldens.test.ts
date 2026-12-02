import { describe, expect, it } from "vitest";
import { buildChecklistExportRows } from "../domain/checklistExport/rows";
import { getProjectPlaceableWalls } from "../domain/geometry/placeableWalls";
import { deriveScene3d } from "../domain/geometry/scene3d";
import { buildPlanScene } from "../domain/scene2d/planScene";
import { parseProject } from "../domain/schema/projectSchema";
import { buildElevationForPage } from "../app/export/preview/elevationPageMarks";
import { tapeMeasureReport } from "./tapeMeasureReport";
import { wallModelCorpus } from "./wallModelCorpus";

function replacer(_key: string, value: unknown): unknown {
  if (typeof value === "function") return undefined;
  if (typeof value === "number") {
    const rounded = Math.round(value * 1e4) / 1e4;
    return Object.is(rounded, -0) ? 0 : rounded;
  }
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value.entries()].sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))
    );
  }
  if (value instanceof Set) return [...value].sort();
  return value;
}

describe.each(wallModelCorpus)("$name", (entry) => {
  const { project, artworks } = entry;

  it("validates", () => {
    expect(() => parseProject(project)).not.toThrow();
  });

  it("derived outputs match goldens", async () => {
    const artworksById = new Map(artworks.map((artwork) => [artwork.id, artwork]));
    const placeable = getProjectPlaceableWalls(project);
    const elevations: Record<string, unknown> = {};
    for (const w of placeable) {
      elevations[w.id] = buildElevationForPage(
        project,
        { kind: "elevation", roomId: w.roomId, wallId: w.id } as unknown as Parameters<
          typeof buildElevationForPage
        >[1],
        artworksById
      );
    }
    // The benchmark omits scene3d and elevations for size; plan, checklist and tape measure cover it.
    const heavy =
      entry.name === "benchmark"
        ? {}
        : { scene3d: deriveScene3d(project, artworksById), elevations };
    const value = {
      plan: buildPlanScene(project),
      ...heavy,
      placeableWalls: placeable.map((w) => ({
        id: w.id,
        roomId: w.roomId,
        name: w.name,
        start: w.start,
        end: w.end,
        lengthMm: w.lengthMm,
        heightMm: w.heightMm,
        isOpenSide: w.isOpenSide ?? false
      })),
      checklistRows: buildChecklistExportRows(project, artworks),
      tapeMeasure: tapeMeasureReport(project)
    };
    const json = JSON.stringify(value, replacer, 2);
    await expect(json).toMatchFileSnapshot(`./__goldens__/${entry.name}.json`);
  });
});
