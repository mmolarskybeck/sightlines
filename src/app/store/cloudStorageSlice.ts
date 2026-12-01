// Dropbox storage manager (docs/dropbox-storage-plan.md phase 2): lists what
// this app stores per project, trims old backups to an account-wide "keep the
// newest N" limit, and removes individual shared snapshots. Sync heads are
// never deletable by retention — the trim plan only ever names backup files.
// The one path that removes a head is deliberate whole-project removal
// (USER DECISION 2026-11-30), offered only for a project that is NOT on this
// device and re-checked here against the device's project list.

import {
  CloudBackupError,
  type CloudBackupProvider,
  type StorageDeleteResult,
  type StorageFile,
  type StorageInventory,
  type StorageProjectGroup,
  type StorageSettings
} from "../cloud/provider";
import {
  confirmTrimAgainstFresh,
  planBackupTrim,
  resettableStoredBytes,
  type BackupTrimPlan
} from "../cloud/storagePlan";
import type { AppState, AppStoreDeps } from "../store";
import { providerStatusPatch } from "./cloudBackupSlice";

export type CloudStorageStatus = "idle" | "loading" | "loaded" | "error" | "reauth-required";

export type CloudStorageCleanupResult = {
  kind: "trim" | "share" | "project" | "reset";
  // Outcomes "deleted" + "gone".
  removedCount: number;
  // sizeBytes of those files.
  removedBytes: number;
  // Previewed-but-not-confirmed files + outcome "changed".
  skippedCount: number;
  // Outcome "failed" (+ every previewed file if the fresh inventory could not
  // be read).
  failedCount: number;
  // trim: writeStorageSettings succeeded; share/project: always true.
  settingSaved: boolean;
  // project: the row's display title, for the result message.
  title?: string;
  // reset: the folders that could not be deleted.
  failedPaths?: string[];
};

export type CloudStorageSliceState = {
  // null = never listed.
  cloudStorage: StorageInventory | null;
  cloudStorageStatus: CloudStorageStatus;
  cloudStorageError: string | null;
  // null = none saved / unknown → the UI uses DEFAULT_BACKUPS_PER_PROJECT.
  cloudStorageSettings: StorageSettings | null;
  cloudStorageBusy: "trim" | "share" | "project" | "sync" | "reset" | null;
  cloudStorageLastResult: CloudStorageCleanupResult | null;
  // Project ids this device syncs (its sync bookkeeping), read with each
  // refresh; null until read. Drives "Turn off sync" on on-device rows.
  cloudStorageSyncedIds: string[] | null;
};

export type CloudStorageSliceActions = {
  refreshCloudStorage: () => Promise<void>;
  applyBackupTrim: (previewed: BackupTrimPlan) => Promise<CloudStorageCleanupResult | null>;
  removeCloudShare: (file: StorageFile) => Promise<CloudStorageCleanupResult | null>;
  // Delete everything stored for one project that is no longer on this
  // device: its synced copy and backups, plus its shared links when asked.
  // Images stay in the shared store. Refuses a project still on this device.
  removeCloudProject: (
    group: StorageProjectGroup,
    options: { includeShares: boolean; title: string }
  ) => Promise<CloudStorageCleanupResult | null>;
  // Stop this device syncing a project (any project, not just the open one).
  // Deletes nothing in Dropbox.
  turnOffCloudSync: (projectId: string) => Promise<void>;
  // Danger zone: delete everything this app stores in Dropbox and turn off
  // sync on this device. Never touches projects or images on any device.
  resetCloudStorage: () => Promise<CloudStorageCleanupResult | null>;
  clearCloudStorageResult: () => void;
};

export const CLOUD_STORAGE_SLICE_INITIAL: CloudStorageSliceState = {
  cloudStorage: null,
  cloudStorageStatus: "idle",
  cloudStorageError: null,
  cloudStorageSettings: null,
  cloudStorageBusy: null,
  cloudStorageLastResult: null,
  cloudStorageSyncedIds: null
};

export type CloudStorageSliceInternals = {
  deps: AppStoreDeps;
};

const READ_FAILED_MESSAGE = "Couldn't read your Dropbox.";

function isReauth(error: unknown): boolean {
  return error instanceof CloudBackupError && error.kind === "reauth";
}

function isRemoved(result: StorageDeleteResult): boolean {
  return result.outcome === "deleted" || result.outcome === "gone";
}

export function createCloudStorageSlice(
  set: (partial: Partial<AppState>) => void,
  get: () => AppState,
  internals: CloudStorageSliceInternals
): { actions: CloudStorageSliceActions } {
  const { deps } = internals;

  function provider(): CloudBackupProvider | null {
    return deps.cloudBackupProvider ?? null;
  }

  function markReauth(active: CloudBackupProvider): void {
    set({
      cloudStorageStatus: "reauth-required",
      ...providerStatusPatch(active)
    });
  }

  // Per-file delete, with a thrown call (the provider refusing a path, or a
  // transport failure before any result) read as every file failing.
  async function deleteFiles(
    active: CloudBackupProvider,
    files: StorageFile[],
    options?: { allowSyncHeads?: boolean }
  ): Promise<StorageDeleteResult[]> {
    if (files.length === 0) return [];
    try {
      return await active.deleteStorageFiles(
        files.map((file) => ({ path: file.path, rev: file.rev })),
        options
      );
    } catch {
      return files.map((file) => ({ path: file.path, outcome: "failed" as const }));
    }
  }

  // Stop this device syncing every project it syncs. The open project goes
  // through its own action, which fences off in-flight sync work first; the
  // rest have nothing running against them.
  async function turnOffAllSync(): Promise<void> {
    const openId = get().project?.id;
    if (openId && get().syncMeta?.projectId === openId) {
      await get().disableProjectSync();
    }
    const metas = await deps.syncMetaRepository.list().catch(() => []);
    for (const meta of metas) {
      await deps.syncMetaRepository.delete(meta.projectId).catch(() => undefined);
    }
    set({ cloudStorageSyncedIds: [] });
  }

  const actions: CloudStorageSliceActions = {
    async refreshCloudStorage() {
      const active = provider();
      if (!active || active.getStatus() !== "connected") {
        set({ ...CLOUD_STORAGE_SLICE_INITIAL });
        return;
      }

      // The previous inventory stays on screen while this one loads.
      set({ cloudStorageStatus: "loading" });
      const [inventory, settings, synced] = await Promise.allSettled([
        active.getStorageInventory(),
        active.readStorageSettings(),
        deps.syncMetaRepository.list()
      ]);
      if (synced.status === "fulfilled") {
        set({ cloudStorageSyncedIds: synced.value.map((meta) => meta.projectId) });
      }

      // A settings read failure is not a reason to forget a saved limit.
      if (settings.status === "fulfilled") {
        set({ cloudStorageSettings: settings.value });
      }

      if (inventory.status === "fulfilled") {
        set({
          cloudStorage: inventory.value,
          cloudStorageStatus: "loaded",
          cloudStorageError: null
        });
        return;
      }
      if (isReauth(inventory.reason)) {
        markReauth(active);
        return;
      }
      set({
        cloudStorageStatus: "error",
        cloudStorageError:
          inventory.reason instanceof Error ? inventory.reason.message : READ_FAILED_MESSAGE,
        ...providerStatusPatch(active)
      });
    },

    async applyBackupTrim(previewed) {
      const active = provider();
      if (!active || get().cloudStorageBusy !== null) return null;

      set({ cloudStorageBusy: "trim", cloudStorageLastResult: null });
      let result: CloudStorageCleanupResult | null = null;
      let reauth = false;
      try {
        // The limit first: it is what future backups obey, and it is worth
        // saving even when nothing is removed today.
        const settingSaved = await active
          .writeStorageSettings({ backupsPerProject: previewed.keep })
          .then(
            () => true,
            () => false
          );
        if (settingSaved) {
          set({ cloudStorageSettings: { backupsPerProject: previewed.keep } });
        }

        if (previewed.removeCount === 0) {
          result = {
            kind: "trim",
            removedCount: 0,
            removedBytes: 0,
            skippedCount: 0,
            failedCount: 0,
            settingSaved
          };
        } else {
          let fresh: StorageInventory | null = null;
          try {
            fresh = await active.getStorageInventory();
          } catch (error) {
            if (isReauth(error)) {
              reauth = true;
              markReauth(active);
            }
          }

          if (fresh === null) {
            // Without a fresh read nothing can be confirmed, so nothing is
            // deleted.
            result = {
              kind: "trim",
              removedCount: 0,
              removedBytes: 0,
              skippedCount: 0,
              failedCount: previewed.removeCount,
              settingSaved
            };
          } else {
            const confirmed = confirmTrimAgainstFresh(
              previewed,
              planBackupTrim(fresh, previewed.keep)
            );
            const results = await deleteFiles(active, confirmed);
            const sizeByPath = new Map(confirmed.map((file) => [file.path, file.sizeBytes]));
            const removed = results.filter(isRemoved);
            result = {
              kind: "trim",
              removedCount: removed.length,
              removedBytes: removed.reduce(
                (sum, entry) => sum + (sizeByPath.get(entry.path) ?? 0),
                0
              ),
              skippedCount:
                previewed.removeCount -
                confirmed.length +
                results.filter((entry) => entry.outcome === "changed").length,
              failedCount: results.filter((entry) => entry.outcome === "failed").length,
              settingSaved
            };
            if (results.some((entry) => entry.errorKind === "reauth")) {
              reauth = true;
              markReauth(active);
            }
          }
        }

        set({ cloudStorageLastResult: result, cloudStorageBusy: null });
      } finally {
        set({ cloudStorageBusy: null });
      }

      if (!reauth) await get().refreshCloudStorage();
      return result;
    },

    async removeCloudShare(file) {
      const active = provider();
      if (!active || get().cloudStorageBusy !== null) return null;

      set({ cloudStorageBusy: "share", cloudStorageLastResult: null });
      let result: CloudStorageCleanupResult | null = null;
      let reauth = false;
      try {
        const [entry] = await deleteFiles(active, [file]);
        const removed = entry !== undefined && isRemoved(entry);
        result = {
          kind: "share",
          removedCount: removed ? 1 : 0,
          removedBytes: removed ? file.sizeBytes : 0,
          skippedCount: entry?.outcome === "changed" ? 1 : 0,
          failedCount: entry === undefined || entry.outcome === "failed" ? 1 : 0,
          settingSaved: true
        };
        if (entry?.errorKind === "reauth") {
          reauth = true;
          markReauth(active);
        }
        set({ cloudStorageLastResult: result, cloudStorageBusy: null });
      } finally {
        set({ cloudStorageBusy: null });
      }

      if (!reauth) await get().refreshCloudStorage();
      return result;
    },

    async removeCloudProject(group, { includeShares, title }) {
      const active = provider();
      if (!active || get().cloudStorageBusy !== null) return null;

      set({ cloudStorageBusy: "project", cloudStorageLastResult: null });
      let result: CloudStorageCleanupResult | null = null;
      let reauth = false;
      const previewed = projectFiles(group, includeShares);
      const failAll = (): CloudStorageCleanupResult => ({
        kind: "project",
        removedCount: 0,
        removedBytes: 0,
        skippedCount: 0,
        failedCount: previewed.length,
        settingSaved: true,
        title
      });
      try {
        // The UI only offers this for a project not on this device; prove it
        // again here, against the device's own list, before deleting the
        // synced copy it would otherwise depend on.
        const local = await deps.projectRepository.list().catch(() => null);
        if (
          local === null ||
          isGroupOnDevice(
            group,
            local.map((summary) => summary.id)
          )
        ) {
          result = failAll();
        } else {
          let fresh: StorageInventory | null = null;
          try {
            fresh = await active.getStorageInventory();
          } catch (error) {
            if (isReauth(error)) {
              reauth = true;
              markReauth(active);
            }
          }
          if (fresh === null) {
            result = failAll();
          } else {
            // Only what is still exactly as previewed (path + rev). A backup
            // another device wrote since the preview is not in the plan, so it
            // stays — and keeps its folder, which is only removed when empty.
            const freshGroup = fresh.groups.find((candidate) => candidate.key === group.key);
            const freshRevs = new Map(
              (freshGroup ? projectFiles(freshGroup, includeShares) : []).map((file) => [
                file.path.toLowerCase(),
                file.rev
              ])
            );
            const confirmed = previewed.filter(
              (file) => freshRevs.get(file.path.toLowerCase()) === file.rev
            );
            const results = await deleteFiles(active, confirmed, { allowSyncHeads: true });
            const sizeByPath = new Map(confirmed.map((file) => [file.path, file.sizeBytes]));
            const removed = results.filter(isRemoved);
            if (results.some((entry) => entry.errorKind === "reauth")) {
              reauth = true;
              markReauth(active);
            } else {
              await active
                .deleteEmptyStorageFolders(projectFolders(group, includeShares))
                .catch(() => []);
            }
            result = {
              kind: "project",
              removedCount: removed.length,
              removedBytes: removed.reduce(
                (sum, entry) => sum + (sizeByPath.get(entry.path) ?? 0),
                0
              ),
              skippedCount:
                previewed.length -
                confirmed.length +
                results.filter((entry) => entry.outcome === "changed").length,
              failedCount: results.filter((entry) => entry.outcome === "failed").length,
              settingSaved: true,
              title
            };
          }
        }
        set({ cloudStorageLastResult: result, cloudStorageBusy: null });
      } finally {
        set({ cloudStorageBusy: null });
      }

      if (!reauth) await get().refreshCloudStorage();
      return result;
    },

    async turnOffCloudSync(projectId) {
      if (get().cloudStorageBusy !== null) return;
      set({ cloudStorageBusy: "sync" });
      try {
        if (get().project?.id === projectId) {
          // The open project has sync work in flight; its own action fences
          // that off before deleting the record.
          await get().disableProjectSync();
        } else {
          // A project that is not open has no sync running against it.
          await deps.syncMetaRepository.delete(projectId).catch(() => undefined);
        }
        const synced = await deps.syncMetaRepository.list().catch(() => null);
        if (synced) set({ cloudStorageSyncedIds: synced.map((meta) => meta.projectId) });
      } finally {
        set({ cloudStorageBusy: null });
      }
    },

    async resetCloudStorage() {
      const active = provider();
      if (!active || get().cloudStorageBusy !== null) return null;

      set({ cloudStorageBusy: "reset", cloudStorageLastResult: null });
      const listed = get().cloudStorage;
      const bytes = listed ? resettableStoredBytes(listed) : 0;
      let result: CloudStorageCleanupResult | null = null;
      let reauth = false;
      try {
        const results = await active.deleteAllStorage().catch(() => null);
        const failedPaths =
          results === null
            ? ["everything"]
            : results.filter((entry) => entry.outcome === "failed").map((entry) => entry.path);
        reauth = results?.some((entry) => entry.errorKind === "reauth") ?? false;
        if (reauth) markReauth(active);

        // Once the synced copies are gone, this device must stop syncing, or
        // its next check reads the reset as "your synced copy is missing".
        // Only then: a reset that never reached Dropbox changes nothing here.
        const deleted = (path: string) =>
          results?.some((entry) => entry.path === path && entry.outcome === "deleted") ?? false;
        if (deleted("/projects")) await turnOffAllSync();
        if (deleted("/settings")) set({ cloudStorageSettings: null });

        result = {
          kind: "reset",
          removedCount: results?.filter((entry) => entry.outcome === "deleted").length ?? 0,
          removedBytes: failedPaths.length === 0 ? bytes : 0,
          skippedCount: 0,
          failedCount: failedPaths.length,
          settingSaved: true,
          failedPaths
        };
        set({ cloudStorageLastResult: result, cloudStorageBusy: null });
      } finally {
        set({ cloudStorageBusy: null });
      }

      if (!reauth) await get().refreshCloudStorage();
      return result;
    },

    clearCloudStorageResult() {
      set({ cloudStorageLastResult: null });
    }
  };

  return { actions };
}

// Every file whole-project removal would delete for a group.
function projectFiles(group: StorageProjectGroup, includeShares: boolean): StorageFile[] {
  return [
    ...(group.head ? [group.head] : []),
    ...group.backupFolders.flatMap((folder) => folder.backups),
    ...(includeShares ? group.shares : [])
  ];
}

// The per-project folders those files live in, removed afterwards only if empty.
function projectFolders(group: StorageProjectGroup, includeShares: boolean): string[] {
  const folders = new Set<string>(group.backupFolders.map((folder) => folder.path));
  const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
  if (group.head) folders.add(parentOf(group.head.path));
  if (includeShares) for (const share of group.shares) folders.add(parentOf(share.path));
  return [...folders];
}

// Same rule as the panel's "On this device" tag: a full id match is proof; a
// bare 8-char prefix counts as present whenever ANY local project could own it
// (stricter than the tag, which needs exactly one — refusing is the safe side).
export function isGroupOnDevice(group: StorageProjectGroup, localIds: string[]): boolean {
  if (group.projectId !== null) return localIds.includes(group.projectId);
  if (group.idPrefix === "") return false;
  return localIds.some((id) => id.startsWith(group.idPrefix));
}
