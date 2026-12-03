import { describe, expect, it } from "vitest";
import { mergedTwinsProject } from "../../test/mergedTwinsProject";
import { getRoomsStrict } from "../floorplan/floorViews";
import { selectLegacyFloor } from "../floorplan/legacyFloor";
import { wallFrame } from "../floorplan/wallFrame";
import type { Project } from "../project";
import { parseProject } from "../schema/projectSchema";
import { deleteRoomVertex, splitWall } from "./reshapeRoom";

const obj = (p: Project, id: string) => p.wallObjects.find((o) => o.id === id)!;

describe("shared wall reshape", () => {
  it("splits a shared wall with both faces and objects", () => {
    const p = mergedTwinsProject();
    const result = splitWall(p, "A-wall-east", 1000);
    const q = result.project;
    expect(result.newWallId).toBe("A-wall-east-split");
    expect(q.floor.walls.some((w) => w.id === "A-wall-east-split")).toBe(true);
    expect(q.floor.vertices.some((v) => v.id === "A-wall-east-v-split")).toBe(true);
    expect(obj(q, "tf-door-a").wallId).toBe("A-wall-east-split");
    expect(obj(q, "tf-door-a").xMm).toBeCloseTo(1000, 6);
    expect(obj(q, "twins-full-art-a").wallId).toBe("A-wall-east");
    // art-a straddles the split, so the junction shove (D7) puts it flush left of it.
    expect(obj(q, "twins-full-art-a").xMm).toBeCloseTo(600, 6);
    expect(obj(q, "twins-full-art-b").wallId).toBe("A-wall-east-split#b");
    expect(obj(q, "twins-full-art-b").xMm).toBeCloseTo(700, 6);
    const rooms = selectLegacyFloor(q).rooms;
    const ids = (i: number) => rooms[i].room.walls.map((w) => w.id);
    const aIds = ids(0).includes("A-wall-east") ? ids(0) : ids(1);
    const bIds = ids(0).includes("A-wall-east#b") ? ids(0) : ids(1);
    expect(aIds).toContain("A-wall-east");
    expect(aIds).toContain("A-wall-east-split");
    expect(bIds).toContain("A-wall-east#b");
    expect(bIds).toContain("A-wall-east-split#b");
  });

  it("splits from the b face", () => {
    const p = mergedTwinsProject();
    const f = wallFrame(p.floor, "A-wall-east");
    const result = splitWall(p, "A-wall-east#b", 1000);
    expect(result.newWallId).toBe("A-wall-east-split#b");
    const wall = result.project.floor.walls.find((w) => w.id === "A-wall-east")!;
    expect(wall.endVertexId).toBe("A-wall-east-v-split");
    const v = result.project.floor.vertices.find((x) => x.id === "A-wall-east-v-split")!;
    expect(v.xMm).toBeCloseTo(f.start.xMm + f.u.xMm * 3000, 6);
    expect(v.yMm).toBeCloseTo(f.start.yMm + f.u.yMm * 3000, 6);
  });

  it("refuses to delete a corner joining three walls", () => {
    const p = mergedTwinsProject();
    const roomAId = selectLegacyFloor(p).rooms[0].roomId;
    expect(() => deleteRoomVertex(p, roomAId, "A-v-ne")).toThrow(/shared with another room/);
  });

  it("round-trips split then delete", () => {
    const p = mergedTwinsProject();
    const roomAId = selectLegacyFloor(p).rooms[0].roomId;
    const s = splitWall(p, "A-wall-east", 1000).project;
    const d = deleteRoomVertex(s, roomAId, "A-wall-east-v-split").project;
    expect(d.floor.walls.some((w) => w.id === "A-wall-east-split")).toBe(false);
    expect(d.floor.vertices.some((v) => v.id === "A-wall-east-v-split")).toBe(false);
    expect(obj(d, "tf-door-a").wallId).toBe("A-wall-east");
    expect(obj(d, "tf-door-a").xMm).toBeCloseTo(2000, 6);
    expect(obj(d, "twins-full-art-b").wallId).toBe("A-wall-east#b");
    expect(obj(d, "twins-full-art-b").xMm).toBeCloseTo(700, 6);
    expect(getRoomsStrict(d.floor)).toHaveLength(2);
    expect(() => parseProject(d)).not.toThrow();
  });

  it("lists both faces of both pieces as changed, and near/far in the face frame", () => {
    const p = mergedTwinsProject();
    const a = splitWall(p, "A-wall-east", 1000);
    expect(new Set(a.changedWallIds)).toEqual(
      new Set(["A-wall-east", "A-wall-east-split", "A-wall-east#b", "A-wall-east-split#b"])
    );
    expect([a.nearWallId, a.farWallId]).toEqual(["A-wall-east", "A-wall-east-split"]);
    // Side b: the stored wall keeps reference [0, 3000], the face's far end.
    const b = splitWall(p, "A-wall-east#b", 1000);
    expect([b.nearWallId, b.farWallId]).toEqual(["A-wall-east-split#b", "A-wall-east#b"]);
    expect(new Set(b.changedWallIds).size).toBe(4);
  });

  it("puts the edited room's face first after a shared corner merge", () => {
    const p = mergedTwinsProject();
    const roomB = selectLegacyFloor(p).rooms.find((r) =>
      r.room.walls.some((w) => w.id === "A-wall-east#b")
    )!.roomId;
    const s = splitWall(p, "A-wall-east", 1000).project;
    const d = deleteRoomVertex(s, roomB, "A-wall-east-v-split");
    expect(d.changedWallIds[0]).toBe("A-wall-east#b");
  });
});
