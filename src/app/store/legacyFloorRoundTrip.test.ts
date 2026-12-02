// Phase 2 write round-trip: every legacy room/partition edit rebuilds the
// canonical floor from legacy rooms, and the floor it wrote must read back
// (legacyRoomsView) as exactly those rooms, with each room's anchor still
// inside its own polygon.
import { beforeEach, describe, expect, it } from "vitest";
import { createRectangularRoomPlacement } from "../../domain/geometry/createRoom";
import { isPointInPolygon } from "../../domain/geometry/polygon";
import { createSampleProject } from "../../domain/sample/sampleProject";
import { floorPlanFromLegacyRooms, selectLegacyFloor, writtenLegacyRooms } from "../../domain/floorplan/legacyFloor";
import { legacyRoomsView } from "../../domain/floorplan/legacyRoomsView";
import { createTestAppStore } from "../../test/testAppStore";

type Store = ReturnType<typeof createTestAppStore>["store"];

// Two rooms (the sample room at the origin and a second one 10 m east) plus a
// partition in the first room.
async function twoRoomsWithPartition(store: Store): Promise<string> {
  await store.getState().boot();
  const sample = createSampleProject();
  const second = createRectangularRoomPlacement({
    roomId: "room-2",
    name: "Gallery 2",
    widthMm: 4000,
    depthMm: 3000,
    heightMm: 3000,
    offsetXMm: 10_000,
    offsetYMm: 500
  });
  store.setState({
    project: {
      ...store.getState().project!,
      floor: floorPlanFromLegacyRooms([...selectLegacyFloor(sample).rooms, second])
    }
  });
  await store.getState().addFreestandingWall({ xMm: 3000, yMm: 2700 }, { xMm: 5000, yMm: 2700 });
  return selectLegacyFloor(store.getState().project!).rooms[0].room.freestandingWalls[0].id;
}

function expectRoundTrip(store: Store) {
  const project = store.getState().project!;
  const floor = project.floor;
  const written = writtenLegacyRooms(floor);
  expect(written).toBeDefined();
  expect(legacyRoomsView(floor)).toEqual(written);
  selectLegacyFloor(project).rooms.forEach((r, i) => {
    const planRoom = floor.rooms[i];
    if (!planRoom || planRoom.id !== r.roomId) return;
    const vertexById = new Map(r.room.vertices.map((v) => [v.id, v]));
    const polygon = r.room.walls.map((w) => vertexById.get(w.startVertexId)!);
    expect(isPointInPolygon(planRoom.anchor, polygon)).toBe(true);
  });
}

describe("legacy floor write round-trip", () => {
  let store: Store;
  let partitionId: string;

  beforeEach(async () => {
    store = createTestAppStore().store;
    partitionId = await twoRoomsWithPartition(store);
  });

  const rooms = () => selectLegacyFloor(store.getState().project!).rooms;

  it("move room", async () => {
    const before = rooms()[1].room.vertices[0];
    await store.getState().moveRoom("room-2", 700, -300);
    const after = rooms()[1].room.vertices[0];
    expect(after.xMm).toBeCloseTo(before.xMm + 700);
    expect(after.yMm).toBeCloseTo(before.yMm - 300);
    expectRoundTrip(store);
  });

  it("reshape: move a room vertex", async () => {
    await store.getState().moveRoomVertex("room-main", "v-ne", { xMm: 8000, yMm: 400 });
    const vertex = rooms()[0].room.vertices.find((v) => v.id === "v-ne")!;
    expect(vertex.xMm).toBeCloseTo(8000);
    expect(vertex.yMm).toBeCloseTo(400);
    expectRoundTrip(store);
  });

  it("split wall", async () => {
    await store.getState().splitWall("wall-north", 3000);
    expect(rooms()[0].room.walls).toHaveLength(5);
    expectRoundTrip(store);
  });

  it("delete vertex", async () => {
    await store.getState().deleteRoomVertex("room-main", "v-ne");
    expect(rooms()[0].room.vertices).toHaveLength(3);
    expectRoundTrip(store);
  });

  it("create room", async () => {
    await store.getState().addDrawnRectangleRoom({
      offsetXMm: 20_000,
      offsetYMm: 1000,
      widthMm: 3000,
      depthMm: 2000
    });
    expect(rooms()).toHaveLength(3);
    expectRoundTrip(store);
  });

  it("delete room", async () => {
    await store.getState().deleteRoom("room-2");
    expect(rooms()).toHaveLength(1);
    expectRoundTrip(store);
  });

  it("move partition", async () => {
    const before = rooms()[0].room.freestandingWalls.find((w) => w.id === partitionId)!;
    await store.getState().moveFreestandingWall(partitionId, { xMm: 400, yMm: 250 });
    const after = rooms()[0].room.freestandingWalls.find((w) => w.id === partitionId)!;
    expect(after.startXMm).toBeCloseTo(before.startXMm + 400);
    expect(after.startYMm).toBeCloseTo(before.startYMm + 250);
    expectRoundTrip(store);
  });
});
