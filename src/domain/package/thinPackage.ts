// Thin packages (docs/dropbox-storage-plan.md phase 3): the internal cloud
// representation of a sync head. A thin package is a zip holding ONLY
// manifest.json — the ordinary v1 manifest with `schemaVersion: 2` — whose tier
// entries name image bytes by SHA-256 instead of carrying them. The bytes live
// once per account in the provider's blob store.
//
// Thin packages never leave the app's own cloud storage: portable exports and
// shares stay self-contained v1. Reading one means resolving every referenced
// blob, verifying it, and assembling an in-memory v1 package that the existing
// import pipeline consumes unchanged — so every import guard (zip caps, staged
// manifest migration, per-tier re-hash, MIME and dimension checks) still runs.
//
// An app that predates this format refuses a thin head through the ordinary
// "newer version" guard in readPackageManifest and replaces nothing.

import { z } from "zod";
import { packageAssetEntrySchema, PACKAGE_SCHEMA_VERSION } from "../schema/packageSchema";
import {
  buildSightlinesPackage,
  hashBytes,
  MANIFEST_PATH,
  type BuildPackageInput,
  type PackageZipFile
} from "./buildPackage";
import { extractPackageEntries, MAX_PACKAGE_ENTRY_BYTES, MAX_PACKAGE_ENTRY_COUNT } from "./extractPackage";
import { writeSightlinesZip } from "./zipPackage";

export const THIN_PACKAGE_SCHEMA_VERSION = 2;

// A blob reference is only ever a lowercase 64-hex digest; the provider path is
// derived from it, so nothing in a manifest can steer a read elsewhere.
export const BLOB_HASH_PATTERN = /^[0-9a-f]{64}$/;

// The in-package path a v1 package gives a tier: `assets/<sha256>.<ext>`.
const TIER_PATH_PATTERN = /^assets\/([0-9a-f]{64})\.[a-z0-9]+$/;

export type ThinBlob = {
  sha256: string;
  bytes: Uint8Array;
};

export type BuiltThinPackage = {
  // The manifest-only zip to upload as the head.
  zip: Uint8Array;
  // Every distinct tier blob the manifest references, each exactly once.
  blobs: ThinBlob[];
  warnings: string[];
};

// Build the ordinary package, then split it: manifest to a thin zip, bytes to
// the blob list. Building through buildSightlinesPackage keeps one derivation
// (and its strict manifest validation) for both representations.
export async function buildThinPackage(input: BuildPackageInput): Promise<BuiltThinPackage> {
  const built = await buildSightlinesPackage(input);
  const filesByPath = new Map<string, PackageZipFile>();
  for (const file of built.files) filesByPath.set(file.path, file);

  const blobs: ThinBlob[] = [];
  const seen = new Set<string>();
  for (const asset of built.manifest.assets) {
    for (const tier of asset.tiers) {
      if (seen.has(tier.sha256)) continue;
      const file = filesByPath.get(tier.path);
      if (!file) throw new Error(`the package is missing ${tier.path}.`);
      seen.add(tier.sha256);
      blobs.push({ sha256: tier.sha256, bytes: file.bytes });
    }
  }

  const manifestBytes = new TextEncoder().encode(
    JSON.stringify({ ...built.manifest, schemaVersion: THIN_PACKAGE_SCHEMA_VERSION })
  );
  const zip = await writeSightlinesZip([
    { path: MANIFEST_PATH, bytes: manifestBytes, compression: "deflate" }
  ]);
  return { zip, blobs, warnings: built.warnings };
}

export type ThinBlobRef = {
  sha256: string;
  byteSize: number;
  // The v1 in-package path the assembled package will use for these bytes.
  path: string;
};

export type ParsedThinPackage = {
  // The raw manifest object (schemaVersion 2), kept unparsed beyond its asset
  // inventory: the import pipeline does the full staged parse after assembly.
  manifest: Record<string, unknown>;
  // Distinct blobs to resolve.
  refs: ThinBlobRef[];
  // Asset ids the manifest names, for a local-by-hash lookup.
  assetIds: string[];
  totalBytes: number;
};

// Thrown when a thin head cannot be completed. Nothing is imported, so local
// data is untouched.
export class ThinPackageIncompleteError extends Error {
  constructor(message = "Some images in the Dropbox copy are missing or damaged. Nothing on this device was changed. Try again later.") {
    super(message);
    this.name = "ThinPackageIncompleteError";
  }
}

const thinEnvelopeSchema = z.object({
  schemaVersion: z.literal(THIN_PACKAGE_SCHEMA_VERSION),
  assets: z.array(packageAssetEntrySchema)
});

function readManifestJson(files: Map<string, Uint8Array>): Record<string, unknown> {
  const manifestBytes = files.get(MANIFEST_PATH);
  if (!manifestBytes) {
    throw new Error("The package has no manifest.json. This is not a Sightlines package.");
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(manifestBytes));
  } catch {
    throw new Error("the package manifest is not valid JSON.");
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new Error("this file is not a Sightlines package.");
  }
  return json as Record<string, unknown>;
}

// Returns null for anything that is not a thin package (a v1 head, a newer
// version this app will refuse through the ordinary import guard, or bytes
// that are not a readable package at all) so the
// caller passes those bytes through unchanged. Throws on a malformed thin
// manifest or one over the caps — bounds are enforced BEFORE any download.
export async function parseThinPackage(
  bytes: Uint8Array,
  maxTotalBytes: number
): Promise<ParsedThinPackage | null> {
  // Anything unreadable is not a thin package: hand it to the import
  // pipeline unchanged, which rejects it with its usual, specific message.
  let manifest: Record<string, unknown>;
  try {
    manifest = readManifestJson(await extractPackageEntries(bytes));
  } catch {
    return null;
  }
  if (manifest.schemaVersion !== THIN_PACKAGE_SCHEMA_VERSION) return null;

  const parsed = thinEnvelopeSchema.safeParse(manifest);
  if (!parsed.success) {
    throw new Error("the synced copy in Dropbox is not in a format this app can read.");
  }

  const bySha = new Map<string, ThinBlobRef>();
  const assetIds: string[] = [];
  for (const asset of parsed.data.assets) {
    assetIds.push(asset.assetId);
    for (const tier of asset.tiers) {
      const match = TIER_PATH_PATTERN.exec(tier.path);
      if (!BLOB_HASH_PATTERN.test(tier.sha256) || !match || match[1] !== tier.sha256) {
        throw new Error("the synced copy in Dropbox has an invalid image reference.");
      }
      if (tier.byteSize > MAX_PACKAGE_ENTRY_BYTES) {
        throw new Error("the synced copy in Dropbox references an image that is too large.");
      }
      const known = bySha.get(tier.sha256);
      if (known) {
        if (known.byteSize !== tier.byteSize) {
          throw new Error("the synced copy in Dropbox has conflicting image sizes.");
        }
        continue;
      }
      bySha.set(tier.sha256, { sha256: tier.sha256, byteSize: tier.byteSize, path: tier.path });
    }
  }

  const refs = [...bySha.values()];
  // One slot is the manifest itself.
  if (refs.length > MAX_PACKAGE_ENTRY_COUNT - 1) {
    throw new Error("the synced copy in Dropbox references too many images.");
  }
  const totalBytes = refs.reduce((sum, ref) => sum + ref.byteSize, 0);
  if (totalBytes > maxTotalBytes) {
    throw new Error(
      `the synced copy in Dropbox is too large to open here (over ${Math.floor(maxTotalBytes / (1024 * 1024))} MB of images).`
    );
  }
  return { manifest, refs, assetIds, totalBytes };
}

// Verify every referenced blob and zip an ordinary v1 package. Any missing,
// mis-sized, or mis-hashed blob throws ThinPackageIncompleteError: a thin head
// is never imported partially.
export async function assembleThinPackage(
  parsed: ParsedThinPackage,
  blobsBySha: Map<string, Uint8Array>
): Promise<Uint8Array> {
  const files: PackageZipFile[] = [];
  const seenPaths = new Set<string>();
  for (const ref of parsed.refs) {
    const bytes = blobsBySha.get(ref.sha256);
    if (!bytes || bytes.byteLength !== ref.byteSize || (await hashBytes(bytes)) !== ref.sha256) {
      throw new ThinPackageIncompleteError();
    }
    if (seenPaths.has(ref.path)) continue;
    seenPaths.add(ref.path);
    files.push({ path: ref.path, bytes, compression: "store" });
  }
  // Tiers sharing one hash can carry different extensions in a hand-made
  // manifest; every path the manifest names must exist in the assembled zip.
  const assets = (parsed.manifest.assets ?? []) as Array<{ tiers: Array<{ path: string; sha256: string }> }>;
  for (const asset of assets) {
    for (const tier of asset.tiers) {
      if (seenPaths.has(tier.path)) continue;
      seenPaths.add(tier.path);
      files.push({ path: tier.path, bytes: blobsBySha.get(tier.sha256)!, compression: "store" });
    }
  }

  const manifestBytes = new TextEncoder().encode(
    JSON.stringify({ ...parsed.manifest, schemaVersion: PACKAGE_SCHEMA_VERSION })
  );
  return writeSightlinesZip([
    { path: MANIFEST_PATH, bytes: manifestBytes, compression: "deflate" },
    ...files
  ]);
}
