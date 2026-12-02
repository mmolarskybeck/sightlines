import type { RoomPlacement } from "../project";
import type { FloorPlan } from "./types";

// What a legacy writer handed over for a floor, baked to floor space. Read only
// when the floor's faces cannot place every room: a drag preview may briefly
// hold a shape the face graph cannot express (a self-intersecting vertex drag),
// and it must still draw. Never consulted for a stored floor — schema
// validation, which runs on every save and load, sees a fresh object and stays
// strict.
const writtenRooms = new WeakMap<FloorPlan, readonly RoomPlacement[]>();

export function rememberWrittenRooms(floor: FloorPlan, rooms: readonly RoomPlacement[]): void {
  writtenRooms.set(floor, rooms);
}

export function writtenRoomsOf(floor: FloorPlan): readonly RoomPlacement[] | undefined {
  return writtenRooms.get(floor);
}
