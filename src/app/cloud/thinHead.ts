// Store-free orchestration for thin sync heads (docs/dropbox-storage-plan.md
// phase 3). The domain half (build / parse / assemble) lives in
// src/domain/package/thinPackage.ts; this file adds the provider and the local
// asset repository.
//
// Publication order: every referenced blob is stored and confirmed BEFORE the
// head that references it is written, and re-checked after (the post-publish
// verify the protocol simulation showed is required once blob collection
// exists). Reading resolves each blob from this device first, then Dropbox,
// and verifies every byte before the import pipeline sees anything.

import { tierBlobKey } from "../../domain/assets/tierBlobKey";
import { hashBytes } from "../../domain/package/buildPackage";
import {
  assembleThinPackage,
  parseThinPackage,
  ThinPackageIncompleteError,
  type ThinBlob
} from "../../domain/package/thinPackage";
import type { AssetRepository } from "../../domain/repositories/assetRepository";
import { CloudBackupError, type CloudBackupProvider } from "./provider";

// Bounded so a first open of a large project does not open hundreds of
// connections at once (plan item 7).
export const BLOB_DOWNLOAD_CONCURRENCY = 4;

// Upload whichever of `blobs` the store does not already hold. Safe to call
// twice (before the head write, and again after it as the post-publish
// verify): a second call with nothing missing is one listing.
export async function ensureBlobsStored(
  provider: CloudBackupProvider,
  blobs: ThinBlob[]
): Promise<void> {
  if (blobs.length === 0) return;
  const stored = await provider.listBlobHashes();
  const missing = blobs.filter((blob) => !stored.has(blob.sha256));
  if (missing.length > 0) await provider.uploadBlobs(missing);
}

// This device's display/thumbnail bytes for the assets a thin head names,
// keyed by hash, limited to the hashes wanted. Asset ids are preserved across
// synced devices, so looking them up by id finds the common case without
// hashing the whole library. Anything unreadable is simply not local.
export async function collectLocalBlobs(
  assetRepository: Pick<AssetRepository, "getAsset" | "getBlob">,
  assetIds: string[],
  wanted: Set<string>
): Promise<Map<string, Uint8Array>> {
  const found = new Map<string, Uint8Array>();
  for (const assetId of assetIds) {
    let asset;
    try {
      asset = await assetRepository.getAsset(assetId);
    } catch {
      continue;
    }
    for (const tier of ["display", "thumbnail"] as const) {
      try {
        const blob = await assetRepository.getBlob(tierBlobKey(asset, tier));
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const sha256 = await hashBytes(bytes);
        if (wanted.has(sha256) && !found.has(sha256)) found.set(sha256, bytes);
      } catch {
        // Not on this device; Dropbox supplies it.
      }
    }
  }
  return found;
}

async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await run(item);
    }
  });
  await Promise.all(workers);
}

// Turn downloaded head bytes into bytes the import pipeline accepts. A v1 head
// (written by an older app, or by a stale tab resolving a conflict) passes
// through untouched. A thin head is resolved and assembled into v1; a blob
// that is missing or fails verification throws ThinPackageIncompleteError and
// nothing is imported.
export async function hydrateSyncHeadBytes(
  provider: CloudBackupProvider,
  assetRepository: Pick<AssetRepository, "getAsset" | "getBlob">,
  bytes: Uint8Array
): Promise<Uint8Array> {
  let parsed;
  try {
    parsed = await parseThinPackage(bytes, provider.maxDownloadBytes);
  } catch (error) {
    // Domain messages are lowercase clauses (the import pipeline prefixes
    // them); this one reaches a toast or the sync row directly.
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not open the synced copy: ${detail}`);
  }
  if (!parsed) return bytes;

  const wanted = new Set(parsed.refs.map((ref) => ref.sha256));
  const blobs = await collectLocalBlobs(assetRepository, parsed.assetIds, wanted);
  const remote = parsed.refs.filter((ref) => !blobs.has(ref.sha256));

  await mapWithConcurrency(remote, BLOB_DOWNLOAD_CONCURRENCY, async (ref) => {
    try {
      blobs.set(ref.sha256, await provider.downloadBlob(ref.sha256));
    } catch (error) {
      if (error instanceof CloudBackupError && error.kind === "not-found") {
        throw new ThinPackageIncompleteError();
      }
      throw error;
    }
  });

  return assembleThinPackage(parsed, blobs);
}
