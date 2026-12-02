import { describe, expect, it } from "vitest";
import { createSampleProject } from "../sample/sampleProject";
import { feetToMm } from "../units/length";
import { getWallsWithGeometry, isRectangleRoom } from "./walls";
import { resizeWallPreservingAngles } from "./editRoom";
import { floorPlanFromLegacyRooms, selectLegacyFloor } from "../floorplan/legacyFloor";

describe("resizeWallPreservingAngles", () => {
  it("resizes a four-wall room without skewing adjacent walls", () => {
    const project = createSampleProject();
    const result = resizeWallPreservingAngles(
      project,
      "wall-north",
      feetToMm(30)
    );
    const walls = getWallsWithGeometry(selectLegacyFloor(result.project).rooms[0].room);
    const northWall = walls.find((wall) => wall.id === "wall-north");
    const eastWall = walls.find((wall) => wall.id === "wall-east");
    const southWall = walls.find((wall) => wall.id === "wall-south");

    expect(result.anchorVertexId).toBe("v-nw");
    expect(result.changedWallIds).toEqual(["wall-north", "wall-south"]);
    expect(northWall?.lengthMm).toBeCloseTo(feetToMm(30));
    expect(southWall?.lengthMm).toBeCloseTo(feetToMm(30));
    expect(eastWall?.lengthMm).toBeCloseTo(feetToMm(18));
    expect(dot(northWall!, eastWall!)).toBeCloseTo(0);
  });

  it("refuses a skewed four-wall room instead of silently squaring it", () => {
    // Regression: deliberate skewed quads must not be rectified into rectangles.
    const project = createSampleProject();
    const rooms = structuredClone(selectLegacyFloor(project).rooms);
    rooms[0].room.vertices = rooms[0].room.vertices.map(
      (vertex) =>
        vertex.id === "v-se" ? { ...vertex, xMm: feetToMm(29) } : vertex
    );
    project.floor = floorPlanFromLegacyRooms(rooms);

    expect(() =>
      resizeWallPreservingAngles(project, "wall-north", feetToMm(30))
    ).toThrow(/isn't a simple rectangle/);
  });

  it("keeps the original project immutable", () => {
    const project = createSampleProject();
    const result = resizeWallPreservingAngles(
      project,
      "wall-north",
      feetToMm(30)
    );

    expect(selectLegacyFloor(project).rooms[0].room.vertices).not.toBe(
      selectLegacyFloor(result.project).rooms[0].room.vertices
    );
    expect(
      selectLegacyFloor(project).rooms[0].room.vertices.find((vertex) => vertex.id === "v-ne")
        ?.xMm
    ).toBeCloseTo(feetToMm(28));
  });

  it("anchor \"end\" holds a width wall's end vertex fixed in world space while the start side moves", () => {
    const project = createSampleProject();
    const worldEndBefore = worldVertex(project, "v-ne");
    const worldStartBefore = worldVertex(project, "v-nw");

    const result = resizeWallPreservingAngles(
      project,
      "wall-north",
      feetToMm(30),
      "end"
    );

    const walls = getWallsWithGeometry(selectLegacyFloor(result.project).rooms[0].room);
    const northWall = walls.find((wall) => wall.id === "wall-north");
    expect(northWall?.lengthMm).toBeCloseTo(feetToMm(30));
    expect(result.anchorVertexId).toBe("v-ne");

    const worldEndAfter = worldVertex(result.project, "v-ne");
    expect(worldEndAfter.xMm).toBeCloseTo(worldEndBefore.xMm);
    expect(worldEndAfter.yMm).toBeCloseTo(worldEndBefore.yMm);
    expect(worldVertex(result.project, "v-nw").xMm).toBeCloseTo(
      worldStartBefore.xMm - feetToMm(2)
    );
    // End anchoring moves room-local geometry without changing placement offset.
    expect(selectLegacyFloor(result.project).rooms[0].offsetXMm).toBe(0);
    expect(selectLegacyFloor(result.project).rooms[0].offsetYMm).toBe(0);
  });

  it("anchor \"end\" holds a depth wall's end vertex fixed in world space too", () => {
    const project = createSampleProject();
    const worldEndBefore = worldVertex(project, "v-se");
    const worldStartBefore = worldVertex(project, "v-ne");

    const result = resizeWallPreservingAngles(
      project,
      "wall-east",
      feetToMm(20),
      "end"
    );

    const walls = getWallsWithGeometry(selectLegacyFloor(result.project).rooms[0].room);
    const eastWall = walls.find((wall) => wall.id === "wall-east");
    expect(eastWall?.lengthMm).toBeCloseTo(feetToMm(20));
    expect(result.anchorVertexId).toBe("v-se");

    const worldEndAfter = worldVertex(result.project, "v-se");
    expect(worldEndAfter.xMm).toBeCloseTo(worldEndBefore.xMm);
    expect(worldEndAfter.yMm).toBeCloseTo(worldEndBefore.yMm);
    expect(worldVertex(result.project, "v-ne").yMm).toBeCloseTo(
      worldStartBefore.yMm - feetToMm(2)
    );
  });

  it("anchor \"start\" is unchanged from the default: end vertex moves, offset untouched", () => {
    const project = createSampleProject();
    const explicit = resizeWallPreservingAngles(
      project,
      "wall-north",
      feetToMm(30),
      "start"
    );
    const defaulted = resizeWallPreservingAngles(project, "wall-north", feetToMm(30));

    expect(explicit.anchorVertexId).toBe("v-nw");
    expect(selectLegacyFloor(explicit.project).rooms[0].offsetXMm).toBe(0);
    expect(selectLegacyFloor(explicit.project).rooms[0].offsetYMm).toBe(0);
    expect(explicit.project).toEqual(defaulted.project);
  });

  it("rejects non-positive lengths", () => {
    const project = createSampleProject();

    expect(() => resizeWallPreservingAngles(project, "wall-north", 0)).toThrow(
      /greater than zero/
    );
  });

  it("rejects numeric resize on a non-rectangular room instead of skewing it", () => {
    const project = createSampleProject();
    const rooms = structuredClone(selectLegacyFloor(project).rooms);
    const room = rooms[0].room;
    // Convert the sample into a schema-valid triangle.
    rooms[0].room = {
      ...room,
      vertices: room.vertices.filter((vertex) => vertex.id !== "v-sw"),
      walls: [
        room.walls[0],
        room.walls[1],
        { ...room.walls[2], endVertexId: "v-nw" }
      ]
    };
    project.floor = floorPlanFromLegacyRooms(rooms);

    expect(() => resizeWallPreservingAngles(project, "wall-north", feetToMm(30))).toThrow(
      /only supports rectangular rooms/
    );
  });
});

// Rectangle resize wrapper contract; core polygon movement is tested separately.
describe("rectangle resize characterization (pipeline-merge gate)", () => {
  it("resizing the width wall keeps the whole quad rectangular, not just the one adjacent corner already checked above", () => {
    const project = createSampleProject();
    const result = resizeWallPreservingAngles(project, "wall-north", feetToMm(30));

    expect(isRectangleRoom(selectLegacyFloor(result.project).rooms[0].room)).toBe(true);
  });

  it("resizing a depth wall (east) changes exactly the two depth walls' lengths, leaves the width walls' lengths unchanged, and keeps all four corners square", () => {
    const project = createSampleProject();
    const result = resizeWallPreservingAngles(project, "wall-east", feetToMm(10));

    expect(result.changedWallIds.slice().sort()).toEqual(
      ["wall-east", "wall-west"].sort()
    );
    expect(isRectangleRoom(selectLegacyFloor(result.project).rooms[0].room)).toBe(true);

    const walls = getWallsWithGeometry(selectLegacyFloor(result.project).rooms[0].room);
    const north = walls.find((wall) => wall.id === "wall-north");
    const east = walls.find((wall) => wall.id === "wall-east");
    const south = walls.find((wall) => wall.id === "wall-south");
    const west = walls.find((wall) => wall.id === "wall-west");

    expect(east?.lengthMm).toBeCloseTo(feetToMm(10));
    expect(west?.lengthMm).toBeCloseTo(feetToMm(10));
    expect(north?.lengthMm).toBeCloseTo(feetToMm(28));
    expect(south?.lengthMm).toBeCloseTo(feetToMm(28));
  });
});

// Convert a room-local vertex to floor space.
function worldVertex(
  project: ReturnType<typeof createSampleProject>,
  vertexId: string
): { xMm: number; yMm: number } {
  const placement = selectLegacyFloor(project).rooms[0];
  const vertex = placement.room.vertices.find((candidate) => candidate.id === vertexId)!;
  return {
    xMm: vertex.xMm + placement.offsetXMm,
    yMm: vertex.yMm + placement.offsetYMm
  };
}

function dot(
  a: { start: { xMm: number; yMm: number }; end: { xMm: number; yMm: number } },
  b: { start: { xMm: number; yMm: number }; end: { xMm: number; yMm: number } }
): number {
  return (
    (a.end.xMm - a.start.xMm) * (b.end.xMm - b.start.xMm) +
    (a.end.yMm - a.start.yMm) * (b.end.yMm - b.start.yMm)
  );
}
