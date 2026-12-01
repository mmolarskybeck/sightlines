// Cloud-backup store slice: connects the provider seam to the document, owns
// the auto-backup upload, and mirrors provider status into observable state for
// the UI. Backups are part of sync: only a project linked to Dropbox sync gets
// timestamped copies in /backups. A project with sync off never leaves this
// device (USER DECISION 2026-12-01) — the guard lives inside the writers, not
// only in the scheduler, so no future caller can upload an unsynced project. The scheduler (useCloudBackupScheduler) decides WHEN to call
// runCloudBackup; this slice decides WHAT gets uploaded and how success is
// recorded.
//
// The fingerprint is captured at upload START; after a successful upload the
// project is marked backed-up ONLY if its current fingerprint still matches the
// captured one — so an edit made during a long upload correctly leaves the
// project dirty for the next cycle.

import { toast } from "sonner";
import { formatBackupRelativeTime } from "../cloud/cloudBackupCopy";
import {
  CloudBackupError,
  type CloudBackupProvider,
  type CloudBackupProviderStatus
} from "../cloud/provider";
import {
  collectReferencedAssetIds,
  computeBackupFingerprint
} from "../../domain/backup/fingerprint";
import { selectReferencedArtworks } from "../../domain/package/buildPackage";
import { buildProjectPackage } from "../../domain/package/packageService";
import type { Artwork, Project } from "../../domain/project";
import type { AppState, AppStoreDeps } from "../store";
import { readCloudBackupMeta, writeCloudBackupMeta } from "./cloudBackupMeta";
import { telemetry } from "../telemetry/telemetry";

export type CloudBackupUploadStatus = "idle" | "uploading" | "error";

export type CloudBackupSliceState = {
  // Provider link status, mirrored from the provider for the UI.
  cloudBackupProviderStatus: CloudBackupProviderStatus;
  cloudBackupAccountLabel: string | null;
  // The upload lifecycle (distinct from link status).
  cloudBackupStatus: CloudBackupUploadStatus;
  // ISO time of the current project's last successful upload, or null.
  lastCloudBackupAt: string | null;
  // Human-readable last upload error, or null.
  cloudBackupError: string | null;
};

export type CloudBackupSliceActions = {
  // Begin linking (full-page redirect for Dropbox).
  connectCloudBackup: () => Promise<void>;
  // Forget the local link. Remote backups are untouched.
  disconnectCloudBackup: () => void;
  // Finish a connect redirect on boot; refreshes status when it handled one.
  completeCloudBackupConnect: () => Promise<void>;
  // Build + upload a backup of the open project (see fingerprint semantics above).
  runCloudBackup: () => Promise<void>;
  // User-triggered backup with its own feedback (toasts). Short-circuits when
  // nothing has changed since the last backup, guards against concurrent runs,
  // and guarantees a manual failure gives feedback even when the reactive error
  // toast would dedupe it.
  runCloudBackupNow: () => Promise<void>;
  // Upload a frozen Standard package and ask the connected provider for a
  // view-only file link. This does not affect automatic-backup bookkeeping.
  createCloudShareLink: () => Promise<{ url: string; warnings: string[] }>;
  // Re-read provider status/account + this project's stored meta into state.
  refreshCloudBackupStatus: () => void;
};

export const CLOUD_BACKUP_SLICE_INITIAL: CloudBackupSliceState = {
  cloudBackupProviderStatus: "disconnected",
  cloudBackupAccountLabel: null,
  cloudBackupStatus: "idle",
  lastCloudBackupAt: null,
  cloudBackupError: null
};

// The backup fingerprint of a project + its library, the same derivation the
// snapshot layer uses. Shared with the scheduler's dirty check so both agree.
export function selectBackupFingerprint(
  project: Project,
  libraryArtworks: Artwork[]
): string {
  const artworks = selectReferencedArtworks(project, libraryArtworks);
  const assetIds = collectReferencedAssetIds(artworks);
  return computeBackupFingerprint({ project, artworks, assetIds });
}

export type CloudBackupSliceInternals = {
  deps: AppStoreDeps;
};

// The provider link status + account label, mirrored into observable state.
// Shared by every cloud slice so a paint after a provider call always uses
// the same two fields, in the same shape.
export function providerStatusPatch(active: CloudBackupProvider): {
  cloudBackupProviderStatus: CloudBackupProviderStatus;
  cloudBackupAccountLabel: string | null;
} {
  return {
    cloudBackupProviderStatus: active.getStatus(),
    cloudBackupAccountLabel: active.accountLabel()
  };
}

export function createCloudBackupSlice(
  set: (partial: Partial<AppState>) => void,
  get: () => AppState,
  internals: CloudBackupSliceInternals
): { actions: CloudBackupSliceActions } {
  const { deps } = internals;

  function provider(): CloudBackupProvider | null {
    return deps.cloudBackupProvider ?? null;
  }

  // Fold the provider's link status + the open project's stored meta into
  // observable state. Called on boot, after connect/disconnect/upload, and by
  // the wiring when the project changes.
  // Sync metadata naming this project is what makes it eligible for backup.
  // Same rule as hooks/useSyncLink.ts (inlined: a slice must not import a hook
  // module that imports the store).
  function syncLinked(projectId: string): boolean {
    const meta = get().syncMeta;
    return meta !== null && meta.projectId === projectId;
  }

  function refreshCloudBackupStatus(): void {
    const active = provider();
    if (!active) {
      set({ ...CLOUD_BACKUP_SLICE_INITIAL });
      return;
    }
    const project = get().project;
    const meta = project
      ? readCloudBackupMeta(project.id)
      : { lastCloudBackupAt: null, backedUpFingerprint: null };
    set({
      ...providerStatusPatch(active),
      lastCloudBackupAt: meta.lastCloudBackupAt
    });
  }

  const actions: CloudBackupSliceActions = {
    async connectCloudBackup() {
      const active = provider();
      if (!active) return;
      await active.startConnect();
    },

    disconnectCloudBackup() {
      const active = provider();
      if (!active) return;
      active.disconnect();
      set({
        cloudBackupProviderStatus: "disconnected",
        cloudBackupAccountLabel: null,
        cloudBackupStatus: "idle",
        cloudBackupError: null
      });
      // Re-read the open project's link: with no account, its sync record no
      // longer counts (the record stays, so reconnecting the same account picks
      // sync back up). Without this, Settings and the popover kept showing a
      // live link after a disconnect.
      void get().refreshProjectSyncState();
    },

    async completeCloudBackupConnect() {
      const active = provider();
      if (!active) return;
      const handled = await active.completeConnect();
      if (handled) {
        refreshCloudBackupStatus();
        telemetry.track("cloud_backup_connected", { provider: "dropbox" });
      }
    },

    refreshCloudBackupStatus,

    async runCloudBackup() {
      const active = provider();
      const project = get().project;
      if (!active || !project) return;
      if (!syncLinked(project.id)) return;
      if (active.getStatus() !== "connected") {
        // Surface a reauth link state if that's why we can't upload.
        refreshCloudBackupStatus();
        return;
      }
      // One upload at a time.
      if (get().cloudBackupStatus === "uploading") return;

      const capturedFingerprint = selectBackupFingerprint(
        project,
        get().libraryArtworks
      );

      set({ cloudBackupStatus: "uploading", cloudBackupError: null });
      try {
        const { blob } = await buildProjectPackage({
          project,
          libraryArtworks: get().libraryArtworks,
          mode: "display",
          getAsset: (assetId) => deps.assetRepository.getAsset(assetId),
          getBlob: (key) => deps.assetRepository.getBlob(key)
        });
        const timestampIso = new Date().toISOString();
        await active.uploadBackup({
          projectId: project.id,
          projectTitle: project.title,
          blob,
          timestampIso
        });

        // Mark backed-up only if the project hasn't changed since we captured
        // the fingerprint. The upload itself always counts (records the time).
        const currentProject = get().project;
        const stillSame =
          currentProject !== null &&
          currentProject.id === project.id &&
          selectBackupFingerprint(currentProject, get().libraryArtworks) ===
            capturedFingerprint;

        const existing = readCloudBackupMeta(project.id);
        writeCloudBackupMeta(project.id, {
          lastCloudBackupAt: timestampIso,
          backedUpFingerprint: stillSame
            ? capturedFingerprint
            : existing.backedUpFingerprint
        });

        set({
          cloudBackupStatus: "idle",
          cloudBackupError: null,
          lastCloudBackupAt: timestampIso,
          ...providerStatusPatch(active)
        });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Cloud backup failed.";
        const kind =
          error instanceof CloudBackupError ? error.kind : "transient";
        // Rate limiting is expected backpressure, not a failure to surface: go
        // quiet (still pending) and let the next cycle retry. Everything else —
        // a reauth (the provider already flipped its internal flag), a quota
        // problem, or a transient network error — is a real failure the user
        // should see, on the cloud-backup toast surface.
        if (kind === "rate-limit") {
          set({ cloudBackupStatus: "idle", ...providerStatusPatch(active) });
          return;
        }
        set({
          cloudBackupStatus: "error",
          cloudBackupError: message,
          ...providerStatusPatch(active)
        });
      }
    },

    async runCloudBackupNow() {
      const active = provider();
      const project = get().project;
      if (!active || !project) return;
      if (!syncLinked(project.id)) return;
      if (active.getStatus() !== "connected") {
        // Not connected (e.g. reauth required): surface the link state; the
        // reconnect affordance in the UI handles the actual fix.
        refreshCloudBackupStatus();
        return;
      }
      // Concurrent-run guard (runCloudBackup enforces it too, but short-circuit
      // here so we never toast over an upload already in flight).
      if (get().cloudBackupStatus === "uploading") return;

      // Up-to-date short circuit: if the current fingerprint already matches the
      // one on record, there's nothing to upload — just reassure the user.
      const meta = readCloudBackupMeta(project.id);
      const currentFingerprint = selectBackupFingerprint(
        project,
        get().libraryArtworks
      );
      if (
        meta.backedUpFingerprint !== null &&
        meta.backedUpFingerprint === currentFingerprint &&
        meta.lastCloudBackupAt
      ) {
        toast.success(
          `Already backed up — no changes since ${formatBackupRelativeTime(
            meta.lastCloudBackupAt
          )}.`
        );
        return;
      }

      const prevError = get().cloudBackupError;
      const prevTimestamp = get().lastCloudBackupAt;
      await actions.runCloudBackup();
      const next = get();

      if (next.cloudBackupStatus === "error") {
        // The reactive error toast (useCloudBackupErrorToast) only fires on a
        // transition to a NEW error message, so a manual retry that fails again
        // with the SAME message would be silent. Give it its own feedback in
        // exactly that case, and never double up when the message changed (the
        // reactive toast already fired).
        if (next.cloudBackupError && next.cloudBackupError === prevError) {
          toast.error(next.cloudBackupError, {
            action: {
              label: "Retry",
              onClick: () => {
                void actions.runCloudBackupNow();
              }
            }
          });
        }
        return;
      }

      if (next.lastCloudBackupAt !== prevTimestamp) {
        toast.success("Backed up to Dropbox.");
        return;
      }

      // No error and no new timestamp: the upload was rate-limited (expected
      // backpressure). Don't claim success — the scheduler will retry.
      toast.success("Backup queued — Dropbox is busy, it'll finish shortly.");
    },

    async createCloudShareLink() {
      const active = provider();
      const project = get().project;
      if (!active || !project) {
        throw new Error("Dropbox is not connected.");
      }
      if (active.getStatus() !== "connected") {
        refreshCloudBackupStatus();
        throw new Error("Reconnect Dropbox to share this project.");
      }

      try {
        const { blob, warnings } = await buildProjectPackage({
          project,
          libraryArtworks: get().libraryArtworks,
          mode: "display",
          getAsset: (assetId) => deps.assetRepository.getAsset(assetId),
          getBlob: (key) => deps.assetRepository.getBlob(key)
        });
        const url = await active.createShareLink({
          projectId: project.id,
          projectTitle: project.title,
          blob,
          timestampIso: new Date().toISOString()
        });
        set({ ...providerStatusPatch(active), cloudBackupError: null });
        return { url, warnings };
      } catch (error) {
        set(providerStatusPatch(active));
        throw error;
      }
    }
  };

  return { actions };
}
