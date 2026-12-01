import { Blob as NodeBlob } from "node:buffer";
import { describe, expect, it } from "vitest";
import { readPackageManifest } from "../schema/packageSchema";
import {
  buildSightlinesPackage,
  createSightlinesPackage,
  hashBytes,
  type BuildPackageInput
} from "./buildPackage";
import { openSightlinesPackage } from "./importPackage";
import { makeFixture } from "./packageTestFixtures";
import {
  assembleThinPackage,
  buildThinPackage,
  parseThinPackage,
  ThinPackageIncompleteError,
  THIN_PACKAGE_SCHEMA_VERSION
} from "./thinPackage";
import { readSightlinesZip, writeSightlinesZip } from "./zipPackage";

const EXPORTED_AT = "2026-01-01T00:00:00.000Z";
const MAX = 256 * 1024 * 1024;

function makeInput(): BuildPackageInput {
  const { project, library, getAsset, getBlob } = makeFixture();
  return { project, libraryArtworks: library, mode: "display", getAsset, getBlob, exportedAt: EXPORTED_AT };
}

function thinZip(manifest: Record<string, unknown>): Promise<Uint8Array> {
  return writeSightlinesZip([
    {
      path: "manifest.json",
      bytes: new TextEncoder().encode(JSON.stringify(manifest)),
      compression: "deflate"
    }
  ]);
}

function manifestWithTiers(
  tiers: Array<{ sha256: string; path: string; byteSize: number }>
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    assets: [
      {
        assetId: "a1",
        mimeType: "image/webp",
        tiers: tiers.map((t) => ({ tier: "display", mimeType: "image/webp", ...t }))
      }
    ]
  };
}

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

describe("buildThinPackage", () => {
  it("emits a manifest-only zip with schemaVersion 2 and one blob per distinct tier hash", async () => {
    const built = await buildThinPackage(makeInput());
    const entries = await readSightlinesZip(built.zip);
    expect(Object.keys(entries)).toEqual(["manifest.json"]);

    const manifest = JSON.parse(new TextDecoder().decode(entries["manifest.json"]));
    expect(manifest.schemaVersion).toBe(THIN_PACKAGE_SCHEMA_VERSION);

    const shas = built.blobs.map((b) => b.sha256);
    expect(new Set(shas).size).toBe(shas.length);
    for (const blob of built.blobs) expect(blob.sha256).toBe(await hashBytes(blob.bytes));

    const tierShas = new Set<string>();
    for (const asset of manifest.assets) for (const tier of asset.tiers) tierShas.add(tier.sha256);
    expect(new Set(shas)).toEqual(tierShas);
  });

  it("dedupes tiers with identical bytes", async () => {
    const input = makeInput();
    const fixture = makeFixture();
    const bytesByAsset = (key: string) => fixture.blobs.get(`${key.split(":")[0]}:display`)!;
    input.getBlob = async (key) => {
      const bytes = bytesByAsset(key);
      return new NodeBlob([bytes.slice()], { type: "image/webp" }) as unknown as Blob;
    };
    const built = await buildThinPackage(input);
    // two referenced assets, each with identical display + thumbnail bytes
    expect(built.blobs).toHaveLength(2);
    const manifest = JSON.parse(
      new TextDecoder().decode((await readSightlinesZip(built.zip))["manifest.json"])
    );
    expect(manifest.assets[0].tiers).toHaveLength(2);
  });

  it("round-trips through parse and assemble into an openable v1 package", async () => {
    const sameInput = makeInput();
    const built = await buildThinPackage(sameInput);
    const parsed = await parseThinPackage(built.zip, MAX);
    expect(parsed).not.toBeNull();
    expect(parsed!.refs).toHaveLength(built.blobs.length);
    expect(parsed!.totalBytes).toBe(built.blobs.reduce((s, b) => s + b.bytes.byteLength, 0));

    const assembled = await assembleThinPackage(
      parsed!,
      new Map(built.blobs.map((b) => [b.sha256, b.bytes]))
    );
    const opened = await openSightlinesPackage(assembled);
    const reference = await buildSightlinesPackage(sameInput);
    expect(opened.manifest).toEqual(reference.manifest);
    for (const asset of reference.manifest.assets) {
      for (const tier of asset.tiers) expect(opened.files.has(tier.path)).toBe(true);
    }
  });
});

describe("parseThinPackage", () => {
  it("returns null for an ordinary v1 package", async () => {
    const { zip } = await createSightlinesPackage(makeInput());
    expect(await parseThinPackage(zip, MAX)).toBeNull();
  });

  it("rejects a traversal sha256", async () => {
    const zip = await thinZip(
      manifestWithTiers([{ sha256: "../../etc", path: "assets/../../etc.webp", byteSize: 1 }])
    );
    await expect(parseThinPackage(zip, MAX)).rejects.toThrow();
  });

  it("rejects an uppercase digest", async () => {
    const upper = "A".repeat(64);
    const zip = await thinZip(
      manifestWithTiers([{ sha256: upper, path: `assets/${upper}.webp`, byteSize: 1 }])
    );
    await expect(parseThinPackage(zip, MAX)).rejects.toThrow();
  });

  it("rejects a path naming a different sha", async () => {
    const zip = await thinZip(
      manifestWithTiers([{ sha256: SHA_A, path: `assets/${SHA_B}.webp`, byteSize: 1 }])
    );
    await expect(parseThinPackage(zip, MAX)).rejects.toThrow();
  });

  it("rejects the same sha with conflicting sizes", async () => {
    const zip = await thinZip(
      manifestWithTiers([
        { sha256: SHA_A, path: `assets/${SHA_A}.webp`, byteSize: 1 },
        { sha256: SHA_A, path: `assets/${SHA_A}.webp`, byteSize: 2 }
      ])
    );
    await expect(parseThinPackage(zip, MAX)).rejects.toThrow(/conflicting/);
  });

  it("rejects a manifest over maxTotalBytes", async () => {
    const zip = await thinZip(
      manifestWithTiers([{ sha256: SHA_A, path: `assets/${SHA_A}.webp`, byteSize: 100 }])
    );
    await expect(parseThinPackage(zip, 1)).rejects.toThrow(/too large/);
  });
});

describe("assembleThinPackage", () => {
  async function parsedFixture() {
    const built = await buildThinPackage(makeInput());
    const parsed = (await parseThinPackage(built.zip, MAX))!;
    const map = new Map(built.blobs.map((b) => [b.sha256, b.bytes]));
    return { parsed, map, built };
  }

  it("throws when a referenced blob is absent", async () => {
    const { parsed, map, built } = await parsedFixture();
    map.delete(built.blobs[0].sha256);
    await expect(assembleThinPackage(parsed, map)).rejects.toBeInstanceOf(ThinPackageIncompleteError);
  });

  it("throws when a blob has a flipped byte", async () => {
    const { parsed, map, built } = await parsedFixture();
    const bad = built.blobs[0].bytes.slice();
    bad[bad.length - 1] ^= 0xff;
    map.set(built.blobs[0].sha256, bad);
    await expect(assembleThinPackage(parsed, map)).rejects.toBeInstanceOf(ThinPackageIncompleteError);
  });

  it("throws when a blob has the wrong length", async () => {
    const { parsed, map, built } = await parsedFixture();
    map.set(built.blobs[0].sha256, built.blobs[0].bytes.slice(0, -1));
    await expect(assembleThinPackage(parsed, map)).rejects.toBeInstanceOf(ThinPackageIncompleteError);
  });
});

describe("older-app guard", () => {
  it("readPackageManifest refuses schemaVersion 2 pointing at Projects in Dropbox", () => {
    expect(() =>
      readPackageManifest({
        schemaVersion: 2,
        exportedAt: EXPORTED_AT,
        mode: "display",
        project: {},
        artworks: [],
        assets: []
      })
    ).toThrow(/Projects in Dropbox/);
  });

  it("openSightlinesPackage rejects a thin zip the same way", async () => {
    const built = await buildThinPackage(makeInput());
    await expect(openSightlinesPackage(built.zip)).rejects.toThrow(/Projects in Dropbox/);
  });
});
