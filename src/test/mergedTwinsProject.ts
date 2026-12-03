// The corpus "twins-full" pair after the v10 merge: rooms A and B share one
// 150 mm wall, "A-wall-east" (room A reads face "A-wall-east", room B reads
// "A-wall-east#b"; length 4000). Door "tf-door-a" (x 2000) and artwork
// "twins-full-art-a" (x 700) hang on A's face, "twins-full-art-b" (x 700) on B's.
// Corners "A-v-ne" and "A-v-se" each join three walls.
import type { Project } from "../domain/project";
import { selectLegacyFloor } from "../domain/floorplan/legacyFloor";
import { mergeTwins } from "../domain/floorplan/mergeTwins";
import { migrateFloorV8ToV9 } from "../domain/floorplan/migrateV9";
import { normalizeSurfaceIds } from "../domain/floorplan/tapeMeasure";
import { wallModelCorpus } from "./wallModelCorpus";

export function mergedTwinsProject(): Project {
  const entry = wallModelCorpus.find((e) => e.name === "twins-full");
  if (!entry) throw new Error("corpus entry twins-full missing");
  const p = entry.project;
  const { doc } = mergeTwins(
    normalizeSurfaceIds({
      floor: migrateFloorV8ToV9(selectLegacyFloor(p)).floor,
      wallObjects: p.wallObjects,
      referenceMeasurements: p.referenceMeasurements ?? []
    })
  );
  return {
    ...p,
    floor: doc.floor,
    wallObjects: doc.wallObjects,
    referenceMeasurements: doc.referenceMeasurements
  };
}
