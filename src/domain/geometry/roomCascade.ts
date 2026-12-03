import type { Project, WallObject } from "../project";
import { clearOpeningPartners } from "../placement/openingPairs";
import { faceWallIdsOf } from "./freestandingWalls";
import { writeLegacyRooms, selectLegacyFloor } from "../floorplan/legacyFloor";
import { parseSurfaceId } from "../floorplan/surfaceId";
import { throughCopyOf } from "../floorplan/throughOpenings";

// The single home for the room-deletion cascade rule. Deleting a room prunes
// every wallObject that hangs on the room — both on its perimeter walls AND on
// its partitions' faces (spec §6.5) — and clears any surviving opening's
// dangling partner ref. store.deleteRoom and roomDeletion.summarizeRoomContents
// both derive scope from here so the rule can't drift between the actual delete
// and the confirm dialog's copy. A door or window on a wall the room SHARES with
// another room is not cascaded: it survives and moves to the other room's face.

export type RoomCascadeScope = {
  wallIds: Set<string>; // perimeter wall ids of the room
  faceIds: Set<string>; // partition face ids (both faces per partition)
  cascadedWallObjectIds: Set<string>; // wallObjects on either set
  throughOpeningIds: Set<string>; // doors/windows on a shared wall's retiring face: they move to the other face
};

// Scope of what a room deletion cascades away, for the given room. Returns
// empty sets when the room is not on the floor.
export function getRoomCascadeScope(project: Project, roomId: string): RoomCascadeScope {
  const roomPlacement = selectLegacyFloor(project).rooms.find(
    (placement) => placement.roomId === roomId
  );
  const wallIds = new Set<string>();
  const faceIds = new Set<string>();
  const cascadedWallObjectIds = new Set<string>();
  const throughOpeningIds = new Set<string>();
  if (!roomPlacement) return { wallIds, faceIds, cascadedWallObjectIds, throughOpeningIds };

  for (const wall of roomPlacement.room.walls) wallIds.add(wall.id);
  // Objects also hang on the room's partition faces — those ids join the
  // cascade so the prune reaches them too.
  for (const partition of roomPlacement.room.freestandingWalls) {
    for (const faceId of faceWallIdsOf(partition.id)) faceIds.add(faceId);
  }
  const otherRoomsWallIds = new Set(
    selectLegacyFloor(project).rooms
      .filter((placement) => placement.roomId !== roomId)
      .flatMap((placement) => placement.room.walls.map((wall) => parseSurfaceId(wall.id).wallId))
  );
  for (const wallObject of project.wallObjects) {
    if (
      wallIds.has(wallObject.wallId) &&
      (wallObject.kind === "door" || wallObject.kind === "window") &&
      otherRoomsWallIds.has(parseSurfaceId(wallObject.wallId).wallId) &&
      throughCopyOf(project.floor, project.wallObjects, wallObject.id) !== null
    ) {
      throughOpeningIds.add(wallObject.id);
      continue;
    }
    if (wallIds.has(wallObject.wallId) || faceIds.has(wallObject.wallId)) {
      cascadedWallObjectIds.add(wallObject.id);
    }
  }
  return { wallIds, faceIds, cascadedWallObjectIds, throughOpeningIds };
}

// Pure core of store.deleteRoom: drop the room from floor.rooms, prune the
// cascaded wallObjects, and clear any surviving partner's connectsToObjectId
// that pointed at a removed opening. Deliberately leaves floorObjects untouched
// — the delete action does not remove floor objects, and this preserves that
// exactly. Returns the removed wallObject ids so the store can run its own
// selection/wallContext bookkeeping against them.
export function deleteRoomFromProject(
  project: Project,
  roomId: string
): { project: Project; removedObjectIds: Set<string> } {
  const scope = getRoomCascadeScope(project, roomId);
  const removedObjectIds = scope.cascadedWallObjectIds;

  const nextRooms = selectLegacyFloor(project).rooms.filter(
    (placement) => placement.roomId !== roomId
  );
  const moved = new Map<string, WallObject>();
  for (const id of scope.throughOpeningIds) {
    const copy = throughCopyOf(project.floor, project.wallObjects, id);
    if (copy) moved.set(id, { ...copy });
  }
  const survivingWallObjects = project.wallObjects
    .filter((wallObject) => !removedObjectIds.has(wallObject.id))
    .map((wallObject) => moved.get(wallObject.id) ?? wallObject);
  const nextProject: Project = {
    ...project,
    floor: writeLegacyRooms(project.floor, nextRooms),
    // Clear any surviving partner's connectsToObjectId that pointed at a
    // removed opening, so no dangling pairing ref persists.
    wallObjects: clearOpeningPartners(survivingWallObjects, removedObjectIds),
    referenceMeasurements: (project.referenceMeasurements ?? []).filter(
      (measurement) =>
        measurement.kind === "plan" ||
        (!scope.wallIds.has(measurement.wallId) && !scope.faceIds.has(measurement.wallId))
    )
  };
  return { project: nextProject, removedObjectIds };
}
