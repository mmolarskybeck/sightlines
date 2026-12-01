// The account-wide synced-project index: one small JSON file listing each
// synced project's title and counts, so the "In Dropbox" list can label head
// rows without downloading every head.
//
// It is a CACHE, never authority. An entry is trusted only when its `headRev`
// equals the head's revision in the same listing; anything else (missing
// index, unreadable index, an entry written by a delayed push, a head last
// written by an app that predates the index) falls back to reading that one
// head — bounded, and only for small (thin) heads — and the result repairs the
// index. Nothing is ever opened, linked, or deleted because of what it says.
//
// Writes are revision-conditional read-modify-write with a short retry, so two
// devices pushing different projects merge instead of losing an entry. Index
// failures never affect sync status: callers run them after a push has been
// recorded and swallow any error.

import { z } from "zod";
import { extractPackageEntries } from "../../domain/package/extractPackage";
import { MANIFEST_PATH } from "../../domain/package/buildPackage";
import type { Project } from "../../domain/project";
import {
  CloudBackupError,
  type CloudBackupProvider,
  type SyncHeadListing,
  type SyncHeadSummary
} from "./provider";

export const SYNC_INDEX_VERSION = 1;
// Heads larger than this are legacy self-contained packages; reading one for a
// title would mean downloading its images. Those rows keep the fallback label.
export const SYNC_SUMMARY_MAX_HEAD_BYTES = 1024 * 1024;
export const SYNC_SUMMARY_FALLBACK_CONCURRENCY = 4;
// At most this many heads are read per listing; the rest keep the fallback
// label this pass and are repaired on later passes (or on their next push).
export const SYNC_SUMMARY_MAX_FALLBACKS = 24;
const WRITE_ATTEMPTS = 3;

export type SyncIndexEntry = SyncHeadSummary & {
  headRev: string;
  // Dropbox's server_modified for that head revision. Server-clock, so it is
  // the ordering a delayed write is checked against.
  headServerModifiedIso: string | null;
};

export type SyncIndex = {
  version: typeof SYNC_INDEX_VERSION;
  projects: Record<string, SyncIndexEntry>;
};

const entrySchema = z.object({
  title: z.string(),
  roomCount: z.number().int().nonnegative(),
  artworkCount: z.number().int().nonnegative(),
  headRev: z.string().min(1),
  headServerModifiedIso: z.string().nullable()
});

const indexSchema = z.object({
  version: z.literal(SYNC_INDEX_VERSION),
  projects: z.record(z.string(), z.unknown())
});

export function emptySyncIndex(): SyncIndex {
  return { version: SYNC_INDEX_VERSION, projects: {} };
}

// null for anything unreadable or of another version: callers treat that as
// an empty cache (and a later write replaces it). Individually invalid entries
// are dropped rather than failing the whole index.
export function parseSyncIndex(text: string): SyncIndex | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = indexSchema.safeParse(json);
  if (!parsed.success) return null;
  const projects: Record<string, SyncIndexEntry> = {};
  for (const [projectId, value] of Object.entries(parsed.data.projects)) {
    const entry = entrySchema.safeParse(value);
    if (entry.success) projects[projectId] = entry.data;
  }
  return { version: SYNC_INDEX_VERSION, projects };
}

export function serializeSyncIndex(index: SyncIndex): string {
  return JSON.stringify(index);
}

export function summarizeProject(project: Project): SyncHeadSummary {
  return {
    title: project.title,
    roomCount: project.floor.rooms.length,
    artworkCount: project.checklistArtworkIds.length
  };
}

// Merge one entry, refusing to let an OLDER head revision's entry replace a
// newer one (a delayed write from an earlier push). Same rev always replaces.
// Returns the same object when nothing changed.
export function upsertSyncIndexEntry(
  index: SyncIndex,
  projectId: string,
  entry: SyncIndexEntry
): SyncIndex {
  const existing = index.projects[projectId];
  if (existing && existing.headRev !== entry.headRev) {
    const existingTime = existing.headServerModifiedIso;
    const nextTime = entry.headServerModifiedIso;
    if (existingTime !== null && (nextTime === null || nextTime < existingTime)) return index;
  }
  if (
    existing &&
    existing.headRev === entry.headRev &&
    existing.title === entry.title &&
    existing.roomCount === entry.roomCount &&
    existing.artworkCount === entry.artworkCount &&
    existing.headServerModifiedIso === entry.headServerModifiedIso
  ) {
    return index;
  }
  return { ...index, projects: { ...index.projects, [projectId]: entry } };
}

// Read-modify-write with retry on a lost race. Throws on any other failure;
// callers swallow it.
export async function updateSyncIndex(
  provider: CloudBackupProvider,
  entries: Array<{ projectId: string; entry: SyncIndexEntry }>
): Promise<void> {
  if (entries.length === 0) return;
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const stored = await provider.readSyncIndex();
    const base = (stored && parseSyncIndex(stored.text)) ?? emptySyncIndex();
    let next = base;
    for (const { projectId, entry } of entries) {
      next = upsertSyncIndexEntry(next, projectId, entry);
    }
    // Nothing to change, and the stored file is already a valid index.
    if (next === base && stored && parseSyncIndex(stored.text)) return;
    try {
      await provider.writeSyncIndex(serializeSyncIndex(next), stored?.rev ?? null);
      return;
    } catch (error) {
      if (error instanceof CloudBackupError && error.kind === "conflict") continue;
      throw error;
    }
  }
}

// Title and counts from a head's manifest (v1 or thin v2), read leniently:
// display only, so anything missing yields null rather than an error.
export async function readHeadSummary(bytes: Uint8Array): Promise<SyncHeadSummary | null> {
  try {
    const files = await extractPackageEntries(bytes);
    const manifestBytes = files.get(MANIFEST_PATH);
    if (!manifestBytes) return null;
    const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as {
      project?: { title?: unknown; floor?: { rooms?: unknown }; checklistArtworkIds?: unknown };
    };
    const project = manifest.project;
    if (!project || typeof project.title !== "string") return null;
    return {
      title: project.title,
      roomCount: Array.isArray(project.floor?.rooms) ? project.floor.rooms.length : 0,
      artworkCount: Array.isArray(project.checklistArtworkIds)
        ? project.checklistArtworkIds.length
        : 0
    };
  } catch {
    return null;
  }
}

// Session cache of summaries read from heads, keyed by project id and rev, so
// reopening the list does not re-read a head the index still lacks.
export type HeadSummaryCache = Map<string, SyncHeadSummary>;

function cacheKey(head: SyncHeadListing): string {
  return `${head.projectId}@${head.rev}`;
}

// Attach a summary to every head the index (or a bounded fallback read) can
// label. Returns the labeled heads plus the entries a fallback discovered, for
// the caller to write back as a repair. Never throws: an unreadable index or
// a failed head read just leaves that row unlabeled.
export async function resolveSyncHeadSummaries(
  provider: CloudBackupProvider,
  heads: SyncHeadListing[],
  cache: HeadSummaryCache
): Promise<{
  heads: SyncHeadListing[];
  repairs: Array<{ projectId: string; entry: SyncIndexEntry }>;
}> {
  if (heads.length === 0) return { heads, repairs: [] };

  let index: SyncIndex | null = null;
  try {
    const stored = await provider.readSyncIndex();
    index = stored ? parseSyncIndex(stored.text) : null;
  } catch {
    index = null;
  }

  const summaries = new Map<string, SyncHeadSummary>();
  const repairs: Array<{ projectId: string; entry: SyncIndexEntry }> = [];
  const repair = (head: SyncHeadListing, summary: SyncHeadSummary): void => {
    repairs.push({
      projectId: head.projectId,
      entry: { ...summary, headRev: head.rev, headServerModifiedIso: head.serverModifiedIso }
    });
  };

  const needsRead: SyncHeadListing[] = [];
  for (const head of heads) {
    const entry = index?.projects[head.projectId];
    if (entry && entry.headRev === head.rev) {
      summaries.set(head.projectId, {
        title: entry.title,
        roomCount: entry.roomCount,
        artworkCount: entry.artworkCount
      });
      continue;
    }
    // The index lacks a current entry. A summary this session already read
    // labels the row and repairs the index; otherwise read the head if it is
    // small enough. A legacy head too large to read keeps the fallback label.
    const cached = cache.get(cacheKey(head));
    if (cached) {
      summaries.set(head.projectId, cached);
      repair(head, cached);
    } else if (
      typeof head.sizeBytes === "number" &&
      head.sizeBytes <= SYNC_SUMMARY_MAX_HEAD_BYTES
    ) {
      needsRead.push(head);
    }
  }

  const toRead = needsRead.slice(0, SYNC_SUMMARY_MAX_FALLBACKS);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(SYNC_SUMMARY_FALLBACK_CONCURRENCY, toRead.length) }, async () => {
      while (next < toRead.length) {
        const head = toRead[next++];
        try {
          const downloaded = await provider.downloadSyncHead(head.projectId);
          // The head may have moved since the listing; label it only if the
          // bytes are the revision the row describes.
          if (downloaded.rev !== head.rev) continue;
          const summary = await readHeadSummary(downloaded.bytes);
          if (!summary) continue;
          cache.set(cacheKey(head), summary);
          summaries.set(head.projectId, summary);
          repair(head, summary);
        } catch {
          // Unlabeled this pass.
        }
      }
    })
  );

  return {
    heads: heads.map((head) => {
      const summary = summaries.get(head.projectId);
      return summary ? { ...head, summary } : head;
    }),
    repairs
  };
}
