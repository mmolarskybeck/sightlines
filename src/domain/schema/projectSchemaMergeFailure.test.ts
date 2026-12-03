import { describe, expect, it, vi } from "vitest";
import { wallModelCorpus } from "../../test/wallModelCorpus";
import { migrateProjectWithReport } from "./projectSchema";

// The v9 -> v10 twin merge must never make a document unopenable: if it throws,
// the document opens unmerged and the report carries the error.
vi.mock("../floorplan/mergeTwins", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../floorplan/mergeTwins")>()),
  mergeTwins: () => {
    throw new Error("simulated merge failure");
  }
}));

describe("v9 -> v10 when the twin merge throws", () => {
  it("opens the document unmerged, links dropped, and reports the error", () => {
    const entry = wallModelCorpus.find((e) => e.name === "twins-full")!;
    const doc = { ...structuredClone(entry.project), schemaVersion: 9 };
    const { project, wallMerge } = migrateProjectWithReport(doc);
    expect(project.schemaVersion).toBe(10);
    expect(project.floor.walls).toHaveLength(doc.floor.walls.length);
    expect(project.wallObjects.filter((o) => "connectsToObjectId" in o)).toEqual([]);
    expect(wallMerge).toEqual({ merged: [], leftovers: [], error: "simulated merge failure" });
  });
});
