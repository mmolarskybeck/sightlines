import { getFloorWalls } from "../domain/geometry/planObjects";
import type { Project } from "../domain/project";
import { selectLegacyFloor } from "../domain/floorplan/legacyFloor";

export type TapeMeasureEntry = {
  objectId: string;
  kind: string;
  roomName: string;
  surfaceName: string;
  surfaceLengthMm: number;
  surfaceHeightMm: number;
  leftEdgeFromUsableStartMm: number;
  bottomMm: number;
  centerFloorMm: { xMm: number; yMm: number };
};

// Legacy (pre wall-model) tape-measure readout for every wall object.
export function tapeMeasureReport(project: Project): TapeMeasureEntry[] {
  const walls = getFloorWalls(selectLegacyFloor(project));
  const entries: TapeMeasureEntry[] = [];

  for (const wallObject of project.wallObjects) {
    const wall = walls.find((candidate) => candidate.id === wallObject.wallId);
    if (!wall) continue;
    const room = selectLegacyFloor(project).rooms.find((placement) => placement.roomId === wall.roomId);
    const t = wallObject.xMm / wall.lengthMm;
    entries.push({
      objectId: wallObject.id,
      kind: wallObject.kind,
      roomName: room ? room.room.name : "",
      surfaceName: wall.name,
      surfaceLengthMm: wall.lengthMm,
      surfaceHeightMm: wall.heightMm,
      leftEdgeFromUsableStartMm: wallObject.xMm - wallObject.widthMm / 2,
      bottomMm: wallObject.yMm - wallObject.heightMm / 2,
      centerFloorMm: {
        xMm: wall.startFloorMm.xMm + (wall.endFloorMm.xMm - wall.startFloorMm.xMm) * t,
        yMm: wall.startFloorMm.yMm + (wall.endFloorMm.yMm - wall.startFloorMm.yMm) * t
      }
    });
  }

  return entries.sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0));
}
