import { describe, expect, it } from "vitest";
import { mergedTwinsProject } from "../../test/mergedTwinsProject";
import { selectLegacyFloor } from "../floorplan/legacyFloor";
import { throughCopyOf } from "../floorplan/throughOpenings";
import { parseProject } from "../schema/projectSchema";
import { deleteRoomFromProject, getRoomCascadeScope } from "./roomCascade";
import { getWallOpenEligibility, openWallInProject } from "./wallCascade";

function setup() {
  const p = mergedTwinsProject();
  const rooms = selectLegacyFloor(p).rooms;
  const a = rooms.find((r) => r.room.walls.some((w) => w.id === "A-wall-east"))!;
  const b = rooms.find((r) => r.room.walls.some((w) => w.id === "A-wall-east#b"))!;
  return { p, roomA: a.roomId, roomB: b.roomId, nameB: b.room.name };
}

describe("shared wall cascades", () => {
  it("deleting room A moves its through door to room B's face", () => {
    const { p, roomA } = setup();
    const expected = throughCopyOf(p.floor, p.wallObjects, "tf-door-a");
    const scope = getRoomCascadeScope(p, roomA);
    expect(scope.throughOpeningIds.has("tf-door-a")).toBe(true);
    expect(scope.cascadedWallObjectIds.has("tf-door-a")).toBe(false);
    const result = deleteRoomFromProject(p, roomA);
    const door = result.project.wallObjects.find((o) => o.id === "tf-door-a");
    expect(door).toEqual({ ...expected });
    expect(door?.wallId).toBe("A-wall-east#b");
    expect(result.project.wallObjects.some((o) => o.id === "twins-full-art-a")).toBe(false);
    expect(result.removedObjectIds.has("twins-full-art-a")).toBe(true);
    expect(result.removedObjectIds.has("tf-door-a")).toBe(false);
    expect(result.project.wallObjects.find((o) => o.id === "twins-full-art-b")).toEqual(
      p.wallObjects.find((o) => o.id === "twins-full-art-b")
    );
    expect(() => parseProject(result.project)).not.toThrow();
  });

  it("deleting room B leaves the door alone", () => {
    const { p, roomB } = setup();
    const scope = getRoomCascadeScope(p, roomB);
    expect(scope.throughOpeningIds.size).toBe(0);
    const result = deleteRoomFromProject(p, roomB);
    expect(result.project.wallObjects.find((o) => o.id === "tf-door-a")).toBe(
      p.wallObjects.find((o) => o.id === "tf-door-a")
    );
    expect(result.project.wallObjects.some((o) => o.id === "twins-full-art-b")).toBe(false);
  });

  it("opening the merged wall opens both faces", () => {
    const { p, nameB } = setup();
    const result = openWallInProject(p, "A-wall-east");
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.scope.wallIds.has("A-wall-east")).toBe(true);
    expect(result.scope.wallIds.has("A-wall-east#b")).toBe(true);
    const ids = new Set(result.project.wallObjects.map((o) => o.id));
    for (const id of ["tf-door-a", "twins-full-art-a", "twins-full-art-b"]) {
      expect(ids.has(id)).toBe(false);
      expect(result.scope.removedObjectIds.has(id)).toBe(true);
    }
    expect(result.scope.sharedRoomNames).toEqual([nameB]);
  });

  it("opens the other face regardless of wall thickness", () => {
    const { p } = setup();
    const thick = {
      ...p,
      floor: {
        ...p.floor,
        walls: p.floor.walls.map((w) =>
          w.id === "A-wall-east" ? { ...w, thicknessMm: 600 } : w
        )
      }
    };
    const eligibility = getWallOpenEligibility(thick, "A-wall-east");
    expect(eligibility.status).toBe("ready");
    if (eligibility.status !== "ready") return;
    expect(eligibility.scope.wallIds.has("A-wall-east#b")).toBe(true);
    expect(eligibility.scope.removedObjectIds.has("twins-full-art-b")).toBe(true);
  });
});
