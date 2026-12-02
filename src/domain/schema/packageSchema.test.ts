import { describe, expect, it } from "vitest";
import { createSampleProject } from "../sample/sampleProject";
import { makeArtwork } from "../package/packageTestFixtures";
import {
  PACKAGE_SCHEMA_VERSION,
  parseSightlinesPackage,
  readPackageManifest,
  type SightlinesPackage
} from "./packageSchema";
import { selectLegacyFloor } from "../floorplan/legacyFloor";

function makeManifest(overrides: Partial<SightlinesPackage> = {}): SightlinesPackage {
  return {
    schemaVersion: PACKAGE_SCHEMA_VERSION,
    exportedAt: "2026-07-12T00:00:00.000Z",
    mode: "display",
    project: createSampleProject(),
    artworks: [],
    assets: [],
    ...overrides
  };
}

describe("sightlinesPackageSchema", () => {
  it("accepts a minimal valid manifest and round-trips", () => {
    const manifest = makeManifest();
    expect(parseSightlinesPackage(manifest)).toMatchObject({
      schemaVersion: 1,
      mode: "display"
    });
  });

  it("validates asset tier entries", () => {
    const manifest = makeManifest({
      assets: [
        {
          assetId: "asset-1",
          mimeType: "image/jpeg",
          sha256: "original-hash",
          tiers: [
            {
              tier: "display",
              path: "assets/abc.webp",
              sha256: "display-hash",
              byteSize: 42,
              mimeType: "image/webp"
            }
          ]
        }
      ]
    });
    expect(() => parseSightlinesPackage(manifest)).not.toThrow();
  });

  it("rejects an unknown export mode", () => {
    const manifest = makeManifest({ mode: "everything" as never });
    expect(() => parseSightlinesPackage(manifest)).toThrow();
  });

  it("rejects an unknown asset tier", () => {
    const manifest = makeManifest({
      assets: [
        {
          assetId: "asset-1",
          mimeType: "image/jpeg",
          tiers: [
            {
              tier: "preview" as never,
              path: "assets/abc.webp",
              sha256: "h",
              byteSize: 1,
              mimeType: "image/webp"
            }
          ]
        }
      ]
    });
    expect(() => parseSightlinesPackage(manifest)).toThrow();
  });

  it("rejects duplicate asset and artwork ids", () => {
    const asset = { assetId: "asset-1", mimeType: "image/jpeg", tiers: [] };
    expect(() => parseSightlinesPackage(makeManifest({ assets: [asset, asset] }))).toThrow();
    const artwork = makeArtwork("art-1");
    expect(() => parseSightlinesPackage(makeManifest({ artworks: [artwork, artwork] }))).toThrow();
  });

  it("rejects duplicate tiers and conflicting checksums for one path", () => {
    const tier = { tier: "display" as const, path: "assets/x.webp", sha256: "a", byteSize: 1, mimeType: "image/webp" };
    expect(() => parseSightlinesPackage(makeManifest({ assets: [{ assetId: "a", mimeType: "image/jpeg", tiers: [tier, tier] }] }))).toThrow();
    expect(() => parseSightlinesPackage(makeManifest({ assets: [
      { assetId: "a", mimeType: "image/jpeg", tiers: [tier] },
      { assetId: "b", mimeType: "image/jpeg", tiers: [{ ...tier, tier: "thumbnail", sha256: "b" }] }
    ] }))).toThrow();
  });

  it("rejects tiers forbidden by the declared mode while allowing degraded subsets", () => {
    const original = { tier: "original" as const, path: "assets/x.webp", sha256: "a", byteSize: 1, mimeType: "image/webp" };
    expect(() => parseSightlinesPackage(makeManifest({ mode: "metadata-only", assets: [{ assetId: "a", mimeType: "image/jpeg", tiers: [original] }] }))).toThrow();
    expect(() => parseSightlinesPackage(makeManifest({ mode: "display", assets: [{ assetId: "a", mimeType: "image/jpeg", tiers: [original] }] }))).toThrow();
    expect(() => parseSightlinesPackage(makeManifest({ mode: "originals", assets: [{ assetId: "a", mimeType: "image/jpeg", tiers: [] }] }))).not.toThrow();
  });
});

describe("readPackageManifest", () => {
  it("accepts a current-version manifest", () => {
    expect(readPackageManifest(makeManifest()).schemaVersion).toBe(1);
  });

  it("rejects a non-object / unversioned payload", () => {
    expect(() => readPackageManifest("not a package")).toThrow(/not a Sightlines package/);
    expect(() => readPackageManifest({})).toThrow(/not a Sightlines package/);
  });

  it("rejects a package from a newer app version", () => {
    // +2: version 2 is reserved for thin sync heads, which have their own message.
    const manifest = { ...makeManifest(), schemaVersion: PACKAGE_SCHEMA_VERSION + 2 };
    expect(() => readPackageManifest(manifest)).toThrow(/newer version/);
  });

  it("surfaces a human-readable path when the shape is wrong", () => {
    const manifest = makeManifest();
    // Corrupt a required field.
    (manifest as unknown as Record<string, unknown>).exportedAt = 12345;
    expect(() => readPackageManifest(manifest)).toThrow(/Sightlines format/);
  });

  // The staged parse (lenient envelope → migrate embedded docs → strict
  // validation): a package written by an older app embeds older-schemaVersion
  // documents, which must run their migration chains BEFORE strict validation
  // (docs/plan.md §2) — the same way the app loads an old file off disk.
  it("migrates an embedded v1-era project document before validating", () => {
    const project = createSampleProject();
    const v1Project: Record<string, unknown> = {
      ...project,
      schemaVersion: 1,
      floor: {
        rooms: selectLegacyFloor(project).rooms.map((placement) => {
          const { freestandingWalls: _dropped, ...room } = placement.room;
          return { ...placement, room };
        })
      }
    };
    delete v1Project.floorObjects;

    const manifest = { ...makeManifest(), project: v1Project };

    const parsed = readPackageManifest(manifest);
    expect(parsed.project.schemaVersion).toBe(project.schemaVersion);
    expect(parsed.project.floorObjects).toEqual([]);
    expect(selectLegacyFloor(parsed.project).rooms[0].room.freestandingWalls).toEqual([]);
  });

  it("rejects an embedded project document newer than the app", () => {
    const project = { ...createSampleProject(), schemaVersion: 99 };
    const manifest = { ...makeManifest(), project };
    expect(() => readPackageManifest(manifest)).toThrow(/newer version/);
  });
});
