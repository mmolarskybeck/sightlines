import { describe, expect, it, vi } from "vitest";
import { writeSightlinesZip } from "../../domain/package/zipPackage";
import { makeFakeCloudBackupProvider } from "../../test/fakeCloudBackupProvider";
import { CloudBackupError, type SyncHeadListing } from "./provider";
import {
  SYNC_SUMMARY_FALLBACK_CONCURRENCY,
  SYNC_SUMMARY_MAX_FALLBACKS,
  SYNC_SUMMARY_MAX_HEAD_BYTES,
  parseSyncIndex,
  readHeadSummary,
  resolveSyncHeadSummaries,
  serializeSyncIndex,
  updateSyncIndex,
  upsertSyncIndexEntry,
  type HeadSummaryCache,
  type SyncIndex,
  type SyncIndexEntry
} from "./syncIndex";

function entry(rev: string, iso: string | null, title = "T"): SyncIndexEntry {
  return { title, roomCount: 1, artworkCount: 2, headRev: rev, headServerModifiedIso: iso };
}

function head(id: string, rev: string, sizeBytes = 2000): SyncHeadListing {
  return {
    projectId: id,
    path: `/projects/${id}/current.sightlines`,
    rev,
    serverModifiedIso: "2026-11-30T10:00:00Z",
    sizeBytes
  };
}

async function zipOf(manifest: unknown): Promise<Uint8Array> {
  return writeSightlinesZip([
    {
      path: "manifest.json",
      bytes: new TextEncoder().encode(JSON.stringify(manifest)),
      compression: "deflate"
    }
  ]);
}

function headZip(title: string): Promise<Uint8Array> {
  return zipOf({
    schemaVersion: 2,
    project: { title, floor: { rooms: [{}, {}] }, checklistArtworkIds: ["a", "b", "c"] },
    assets: []
  });
}

function indexOf(projects: Record<string, SyncIndexEntry>): SyncIndex {
  return { version: 1, projects };
}

describe("parseSyncIndex / serializeSyncIndex", () => {
  it("round trips", () => {
    const index = indexOf({ a: entry("r1", "2026-11-30T10:00:00Z") });
    expect(parseSyncIndex(serializeSyncIndex(index))).toEqual(index);
  });

  it("returns null for unreadable or wrong-version input", () => {
    expect(parseSyncIndex("not json")).toBeNull();
    expect(parseSyncIndex('{"version":2,"projects":{}}')).toBeNull();
    expect(parseSyncIndex('{"version":1}')).toBeNull();
  });

  it("drops an invalid entry and keeps a valid sibling", () => {
    const good = entry("r1", null);
    const text = JSON.stringify({
      version: 1,
      projects: { bad: { ...entry("r1", null), roomCount: -1 }, good }
    });
    expect(parseSyncIndex(text)).toEqual(indexOf({ good }));
  });
});

describe("upsertSyncIndexEntry", () => {
  it("adds a new entry without mutating the input", () => {
    const index = indexOf({});
    const e = entry("r1", "2026-11-30T10:00:00Z");
    const next = upsertSyncIndexEntry(index, "a", e);
    expect(next).not.toBe(index);
    expect(next.projects.a).toEqual(e);
    expect(index.projects).toEqual({});
  });

  it("replaces on same rev with a different title", () => {
    const index = indexOf({ a: entry("r1", "2026-11-30T10:00:00Z", "Old") });
    const next = upsertSyncIndexEntry(index, "a", entry("r1", "2026-11-30T10:00:00Z", "New"));
    expect(next.projects.a.title).toBe("New");
  });

  it("returns the same object for an identical entry", () => {
    const index = indexOf({ a: entry("r1", "2026-11-30T10:00:00Z") });
    expect(upsertSyncIndexEntry(index, "a", entry("r1", "2026-11-30T10:00:00Z"))).toBe(index);
  });

  it("ignores a delayed older write, accepts a newer one", () => {
    const index = indexOf({ a: entry("r2", "2026-11-30T12:00:00Z") });
    const older = upsertSyncIndexEntry(index, "a", entry("r1", "2026-11-30T11:00:00Z"));
    expect(older).toBe(index);
    expect(older.projects.a.headRev).toBe("r2");
    const newer = upsertSyncIndexEntry(index, "a", entry("r3", "2026-11-30T13:00:00Z"));
    expect(newer.projects.a.headRev).toBe("r3");
    expect(upsertSyncIndexEntry(index, "a", entry("r4", null))).toBe(index);
  });
});

describe("updateSyncIndex", () => {
  it("writes a fresh index with null baseRev when none is stored", async () => {
    const writeSyncIndex = vi.fn(async () => {});
    const provider = makeFakeCloudBackupProvider({
      readSyncIndex: async () => null,
      writeSyncIndex
    });
    const e = entry("r1", "2026-11-30T10:00:00Z");
    await updateSyncIndex(provider, [{ projectId: "a", entry: e }]);
    expect(writeSyncIndex).toHaveBeenCalledTimes(1);
    const [text, baseRev] = writeSyncIndex.mock.calls[0] as unknown as [string, string | null];
    expect(baseRev).toBeNull();
    expect(parseSyncIndex(text)?.projects).toEqual({ a: e });
  });

  it("merges into a stored index using its rev", async () => {
    const a = entry("r1", "2026-11-30T10:00:00Z", "A");
    const b = entry("r2", "2026-11-30T10:00:00Z", "B");
    const writeSyncIndex = vi.fn(async () => {});
    const provider = makeFakeCloudBackupProvider({
      readSyncIndex: async () => ({ text: serializeSyncIndex(indexOf({ A: a })), rev: "r1" }),
      writeSyncIndex
    });
    await updateSyncIndex(provider, [{ projectId: "B", entry: b }]);
    const [text, baseRev] = writeSyncIndex.mock.calls[0] as unknown as [string, string | null];
    expect(baseRev).toBe("r1");
    expect(parseSyncIndex(text)?.projects).toEqual({ A: a, B: b });
  });

  it("retries after a conflict by re-reading", async () => {
    const c = entry("rc", "2026-11-30T09:00:00Z", "C");
    const n = entry("rn", "2026-11-30T10:00:00Z", "N");
    const readSyncIndex = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ text: serializeSyncIndex(indexOf({ C: c })), rev: "r2" });
    const writeSyncIndex = vi
      .fn()
      .mockRejectedValueOnce(new CloudBackupError("conflict", "x"))
      .mockResolvedValueOnce(undefined);
    const provider = makeFakeCloudBackupProvider({ readSyncIndex, writeSyncIndex });
    await updateSyncIndex(provider, [{ projectId: "N", entry: n }]);
    expect(writeSyncIndex).toHaveBeenCalledTimes(2);
    const [text, baseRev] = writeSyncIndex.mock.calls[1] as unknown as [string, string | null];
    expect(baseRev).toBe("r2");
    expect(parseSyncIndex(text)?.projects).toEqual({ C: c, N: n });
  });

  it("gives up quietly after three conflicts", async () => {
    const writeSyncIndex = vi.fn(async () => {
      throw new CloudBackupError("conflict", "x");
    });
    const provider = makeFakeCloudBackupProvider({ writeSyncIndex });
    await expect(
      updateSyncIndex(provider, [{ projectId: "a", entry: entry("r1", null) }])
    ).resolves.toBeUndefined();
    expect(writeSyncIndex).toHaveBeenCalledTimes(3);
  });

  it("rejects on a non-conflict error", async () => {
    const provider = makeFakeCloudBackupProvider({
      writeSyncIndex: async () => {
        throw new CloudBackupError("transient", "boom");
      }
    });
    await expect(
      updateSyncIndex(provider, [{ projectId: "a", entry: entry("r1", null) }])
    ).rejects.toThrow("boom");
  });

  it("does not write when nothing changes", async () => {
    const e = entry("r1", "2026-11-30T10:00:00Z");
    const writeSyncIndex = vi.fn(async () => {});
    const provider = makeFakeCloudBackupProvider({
      readSyncIndex: async () => ({ text: serializeSyncIndex(indexOf({ a: e })), rev: "r1" }),
      writeSyncIndex
    });
    await updateSyncIndex(provider, [{ projectId: "a", entry: e }]);
    expect(writeSyncIndex).not.toHaveBeenCalled();
  });

  it("replaces an unreadable stored index", async () => {
    const writeSyncIndex = vi.fn(async () => {});
    const provider = makeFakeCloudBackupProvider({
      readSyncIndex: async () => ({ text: "garbage", rev: "r9" }),
      writeSyncIndex
    });
    const e = entry("r1", null);
    await updateSyncIndex(provider, [{ projectId: "a", entry: e }]);
    expect(writeSyncIndex).toHaveBeenCalledTimes(1);
    const [text, baseRev] = writeSyncIndex.mock.calls[0] as unknown as [string, string | null];
    expect(baseRev).toBe("r9");
    expect(parseSyncIndex(text)?.projects).toEqual({ a: e });
  });

  it("does nothing for an empty entries array", async () => {
    const readSyncIndex = vi.fn(async () => null);
    const provider = makeFakeCloudBackupProvider({ readSyncIndex });
    await updateSyncIndex(provider, []);
    expect(readSyncIndex).not.toHaveBeenCalled();
  });
});

describe("readHeadSummary", () => {
  it("reads title and counts from a head manifest", async () => {
    expect(await readHeadSummary(await headZip("Show"))).toEqual({
      title: "Show",
      roomCount: 2,
      artworkCount: 3
    });
  });

  it("returns null for non-zip bytes and a manifest without a title", async () => {
    expect(await readHeadSummary(new TextEncoder().encode("nope"))).toBeNull();
    expect(await readHeadSummary(await zipOf({ schemaVersion: 2, project: {}, assets: [] }))).toBeNull();
  });
});

describe("resolveSyncHeadSummaries", () => {
  it("uses a matching index entry without downloading", async () => {
    const downloadSyncHead = vi.fn();
    const provider = makeFakeCloudBackupProvider({
      readSyncIndex: async () => ({
        text: serializeSyncIndex(indexOf({ a: entry("r1", null, "Indexed") })),
        rev: "i1"
      }),
      downloadSyncHead
    });
    const result = await resolveSyncHeadSummaries(provider, [head("a", "r1")], new Map());
    expect(result.heads[0].summary).toEqual({ title: "Indexed", roomCount: 1, artworkCount: 2 });
    expect(downloadSyncHead).not.toHaveBeenCalled();
    expect(result.repairs).toEqual([]);
  });

  it("falls back to reading a small head when the index rev differs", async () => {
    const h = head("a", "r2");
    const downloadSyncHead = vi.fn(async () => ({ bytes: await headZip("Fresh"), rev: "r2" }));
    const provider = makeFakeCloudBackupProvider({
      readSyncIndex: async () => ({
        text: serializeSyncIndex(indexOf({ a: entry("r1", null, "Stale") })),
        rev: "i1"
      }),
      downloadSyncHead
    });
    const result = await resolveSyncHeadSummaries(provider, [h], new Map());
    expect(downloadSyncHead).toHaveBeenCalledTimes(1);
    expect(result.heads[0].summary?.title).toBe("Fresh");
    expect(result.repairs).toHaveLength(1);
    expect(result.repairs[0].entry.headRev).toBe(h.rev);
    expect(result.repairs[0].entry.headServerModifiedIso).toBe(h.serverModifiedIso);
  });

  it("does not download oversized heads", async () => {
    const downloadSyncHead = vi.fn();
    const provider = makeFakeCloudBackupProvider({ downloadSyncHead });
    const result = await resolveSyncHeadSummaries(
      provider,
      [head("a", "r1", SYNC_SUMMARY_MAX_HEAD_BYTES + 1)],
      new Map()
    );
    expect(downloadSyncHead).not.toHaveBeenCalled();
    expect(result.heads[0].summary).toBeUndefined();
    expect(result.repairs).toEqual([]);
  });

  it("ignores a download whose rev differs from the listing", async () => {
    const provider = makeFakeCloudBackupProvider({
      downloadSyncHead: async () => ({ bytes: await headZip("Moved"), rev: "other" })
    });
    const result = await resolveSyncHeadSummaries(provider, [head("a", "r1")], new Map());
    expect(result.heads[0].summary).toBeUndefined();
    expect(result.repairs).toEqual([]);
  });

  it("caches summaries across calls", async () => {
    const downloadSyncHead = vi.fn(async () => ({ bytes: await headZip("Cached"), rev: "r1" }));
    const provider = makeFakeCloudBackupProvider({ downloadSyncHead });
    const cache: HeadSummaryCache = new Map();
    await resolveSyncHeadSummaries(provider, [head("a", "r1")], cache);
    const second = await resolveSyncHeadSummaries(provider, [head("a", "r1")], cache);
    expect(downloadSyncHead).toHaveBeenCalledTimes(1);
    expect(second.heads[0].summary?.title).toBe("Cached");
    expect(second.repairs).toHaveLength(1);
  });

  it("bounds fallback reads and concurrency", async () => {
    const heads = Array.from({ length: 30 }, (_, i) => head(`p${i}`, `r${i}`));
    const bytes = await headZip("X");
    let inFlight = 0;
    let maxInFlight = 0;
    let total = 0;
    const provider = makeFakeCloudBackupProvider({
      downloadSyncHead: async (projectId: string) => {
        total++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight--;
        return { bytes, rev: `r${projectId.slice(1)}` };
      }
    });
    await resolveSyncHeadSummaries(provider, heads, new Map());
    expect(total).toBe(SYNC_SUMMARY_MAX_FALLBACKS);
    expect(maxInFlight).toBeLessThanOrEqual(SYNC_SUMMARY_FALLBACK_CONCURRENCY);
  });

  it("survives readSyncIndex rejecting", async () => {
    const provider = makeFakeCloudBackupProvider({
      readSyncIndex: async () => {
        throw new Error("offline");
      },
      downloadSyncHead: async () => ({ bytes: await headZip("Direct"), rev: "r1" })
    });
    const result = await resolveSyncHeadSummaries(provider, [head("a", "r1")], new Map());
    expect(result.heads[0].summary?.title).toBe("Direct");
  });

  it("leaves only the failing head unlabeled", async () => {
    const provider = makeFakeCloudBackupProvider({
      downloadSyncHead: async (projectId: string) => {
        if (projectId === "bad") throw new Error("nope");
        return { bytes: await headZip("Ok"), rev: "r1" };
      }
    });
    const result = await resolveSyncHeadSummaries(
      provider,
      [head("a", "r1"), head("bad", "r1"), head("c", "r1")],
      new Map()
    );
    expect(result.heads.map((h) => h.summary?.title)).toEqual(["Ok", undefined, "Ok"]);
  });

  it("does not read the index for an empty heads array", async () => {
    const readSyncIndex = vi.fn(async () => null);
    const provider = makeFakeCloudBackupProvider({ readSyncIndex });
    const result = await resolveSyncHeadSummaries(provider, [], new Map());
    expect(result).toEqual({ heads: [], repairs: [] });
    expect(readSyncIndex).not.toHaveBeenCalled();
  });
});
