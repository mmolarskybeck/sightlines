import { Blob as NodeBlob } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { buildThinPackage, ThinPackageIncompleteError, type ThinBlob } from "../../domain/package/thinPackage";
import { hashBytes } from "../../domain/package/buildPackage";
import { openSightlinesPackage } from "../../domain/package/importPackage";
import { createSightlinesPackage } from "../../domain/package/buildPackage";
import { makeFixture } from "../../domain/package/packageTestFixtures";
import { writeSightlinesZip } from "../../domain/package/zipPackage";
import { makeFakeCloudBackupProvider } from "../../test/fakeCloudBackupProvider";
import { CloudBackupError, type CloudBackupProvider } from "./provider";
import { BLOB_DOWNLOAD_CONCURRENCY, ensureBlobsStored, hydrateSyncHeadBytes } from "./thinHead";

const EXPORTED_AT = "2026-01-01T00:00:00.000Z";

function input() {
  const { project, library, getAsset, getBlob } = makeFixture();
  return { project, libraryArtworks: library, mode: "display" as const, getAsset, getBlob, exportedAt: EXPORTED_AT };
}

const emptyRepo = () => ({
  getAsset: vi.fn(async () => {
    throw new Error("no asset");
  }),
  getBlob: vi.fn(async () => {
    throw new Error("no blob");
  })
});

function downloadFrom(blobs: ThinBlob[]) {
  const map = new Map(blobs.map((b) => [b.sha256, b.bytes]));
  return vi.fn(async (sha: string) => map.get(sha)!);
}

describe("ensureBlobsStored", () => {
  const A: ThinBlob = { sha256: "a".repeat(64), bytes: new Uint8Array([1]) };
  const B: ThinBlob = { sha256: "b".repeat(64), bytes: new Uint8Array([2]) };

  it("uploads only the missing blobs", async () => {
    const uploadBlobs = vi.fn(async () => {});
    const provider = makeFakeCloudBackupProvider({
      listBlobHashes: vi.fn(async () => new Set([A.sha256])),
      uploadBlobs
    });
    await ensureBlobsStored(provider, [A, B]);
    expect(uploadBlobs).toHaveBeenCalledTimes(1);
    expect(uploadBlobs).toHaveBeenCalledWith([B]);
  });

  it("does not upload when everything is stored", async () => {
    const uploadBlobs = vi.fn(async () => {});
    const provider = makeFakeCloudBackupProvider({
      listBlobHashes: vi.fn(async () => new Set([A.sha256, B.sha256])),
      uploadBlobs
    });
    await ensureBlobsStored(provider, [A, B]);
    expect(uploadBlobs).not.toHaveBeenCalled();
  });

  it("does nothing for an empty list", async () => {
    const listBlobHashes = vi.fn(async () => new Set<string>());
    const uploadBlobs = vi.fn(async () => {});
    await ensureBlobsStored(makeFakeCloudBackupProvider({ listBlobHashes, uploadBlobs }), []);
    expect(listBlobHashes).not.toHaveBeenCalled();
    expect(uploadBlobs).not.toHaveBeenCalled();
  });
});

describe("hydrateSyncHeadBytes", () => {
  it("passes a v1 package through untouched", async () => {
    const { zip } = await createSightlinesPackage(input());
    const downloadBlob = vi.fn();
    const repo = emptyRepo();
    const provider = makeFakeCloudBackupProvider({ downloadBlob });
    const out = await hydrateSyncHeadBytes(provider, repo, zip);
    expect(out).toBe(zip);
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(repo.getAsset).not.toHaveBeenCalled();
  });

  it("downloads each distinct blob once for an empty local repo and opens", async () => {
    const built = await buildThinPackage(input());
    const downloadBlob = downloadFrom(built.blobs);
    const provider = makeFakeCloudBackupProvider({ downloadBlob });
    const out = await hydrateSyncHeadBytes(provider, emptyRepo(), built.zip);
    expect(downloadBlob).toHaveBeenCalledTimes(built.blobs.length);
    await expect(openSightlinesPackage(out)).resolves.toBeDefined();
  });

  it("uses local bytes instead of downloading", async () => {
    const fixture = makeFixture();
    const built = await buildThinPackage(input());
    const localDisplaySha = await hashBytes(fixture.blobs.get("asset-1:display")!);
    expect(built.blobs.some((b) => b.sha256 === localDisplaySha)).toBe(true);
    const repo = {
      getAsset: vi.fn(async (id: string) => {
        if (id !== "asset-1") throw new Error("no asset");
        return fixture.assets.get(id)!;
      }),
      getBlob: vi.fn(async (key: string) => {
        if (key !== "asset-1:display") throw new Error("no blob");
        const bytes = fixture.blobs.get(key)!;
        return new NodeBlob([bytes.slice()]) as unknown as Blob;
      })
    };
    const downloadBlob = downloadFrom(built.blobs);
    const provider = makeFakeCloudBackupProvider({ downloadBlob });
    const out = await hydrateSyncHeadBytes(provider, repo, built.zip);
    const requested = downloadBlob.mock.calls.map((c) => c[0]);
    expect(requested).not.toContain(localDisplaySha);
    expect(requested.length).toBe(built.blobs.length - 1);
    await expect(openSightlinesPackage(out)).resolves.toBeDefined();
  });

  it("maps a not-found blob to ThinPackageIncompleteError", async () => {
    const built = await buildThinPackage(input());
    const provider = makeFakeCloudBackupProvider({
      downloadBlob: vi.fn(async () => {
        throw new CloudBackupError("not-found", "x");
      })
    });
    await expect(hydrateSyncHeadBytes(provider, emptyRepo(), built.zip)).rejects.toBeInstanceOf(
      ThinPackageIncompleteError
    );
  });

  it("propagates other provider errors unchanged", async () => {
    const built = await buildThinPackage(input());
    const provider = makeFakeCloudBackupProvider({
      downloadBlob: vi.fn(async () => {
        throw new CloudBackupError("rate-limit", "x");
      })
    });
    await expect(hydrateSyncHeadBytes(provider, emptyRepo(), built.zip)).rejects.toMatchObject({
      kind: "rate-limit"
    });
  });

  it("bounds download concurrency", async () => {
    const blobs: ThinBlob[] = [];
    for (let i = 0; i < 10; i++) {
      const bytes = new Uint8Array(16).map((_, j) => (i * 31 + j * 7) & 0xff);
      bytes[0] = i;
      blobs.push({ sha256: await hashBytes(bytes), bytes });
    }
    const manifest = {
      schemaVersion: 2,
      assets: blobs.map((b, i) => ({
        assetId: `a${i}`,
        mimeType: "image/webp",
        tiers: [
          {
            tier: "display",
            path: `assets/${b.sha256}.webp`,
            sha256: b.sha256,
            byteSize: b.bytes.byteLength,
            mimeType: "image/webp"
          }
        ]
      }))
    };
    const zip = await writeSightlinesZip([
      { path: "manifest.json", bytes: new TextEncoder().encode(JSON.stringify(manifest)), compression: "deflate" }
    ]);
    const map = new Map(blobs.map((b) => [b.sha256, b.bytes]));
    let inFlight = 0;
    let maxInFlight = 0;
    const downloadBlob = vi.fn(async (sha: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return map.get(sha)!;
    });
    const provider = makeFakeCloudBackupProvider({ downloadBlob });
    await expect(hydrateSyncHeadBytes(provider, emptyRepo(), zip)).resolves.toBeInstanceOf(Uint8Array);
    expect(downloadBlob).toHaveBeenCalledTimes(10);
    expect(maxInFlight).toBeLessThanOrEqual(BLOB_DOWNLOAD_CONCURRENCY);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("rejects before downloading when images exceed maxDownloadBytes", async () => {
    const built = await buildThinPackage(input());
    const downloadBlob = downloadFrom(built.blobs);
    const provider: CloudBackupProvider = makeFakeCloudBackupProvider({ maxDownloadBytes: 1, downloadBlob });
    await expect(hydrateSyncHeadBytes(provider, emptyRepo(), built.zip)).rejects.toThrow(/too large/);
    expect(downloadBlob).not.toHaveBeenCalled();
  });
});
