// Cloud project browser (docs/cloud-sync-plan.md stage 1-2): lists the
// provider's backup folders plus sync heads for the project manager, and
// restores/links one into this device. Read-only — nothing here ever replaces
// a local project; a folder that looks like one already on this device only
// ever opens as a copy.

import { toast } from "sonner";
import {
  CLOUD_PROJECT_NO_BACKUP_MESSAGE,
  CLOUD_SYNC_LOCAL_CHECK_FAILED_MESSAGE,
  CLOUD_SYNC_PROJECT_ALREADY_HERE_MESSAGE,
  getCloudProjectOpenErrorMessage,
  getCloudSyncOpenErrorMessage,
  getCloudSyncRowKey,
  matchOneSyncHead,
  type CloudProjectOpenErrorKind
} from "../cloud/cloudBackupCopy";
import {
  CloudBackupError,
  toStandaloneArrayBuffer,
  type CloudBackupProvider,
  type CloudProjectFolder,
  type SyncHeadListing
} from "../cloud/provider";
import {
  resolveSyncHeadSummaries,
  updateSyncIndex,
  type HeadSummaryCache
} from "../cloud/syncIndex";
import { hydrateSyncHeadBytes } from "../cloud/thinHead";
import type { AppState, AppStoreDeps } from "../store";
import { providerStatusPatch } from "./cloudBackupSlice";

export type CloudProjectsStatus =
  | "idle"
  | "loading"
  | "loaded"
  | "error"
  | "reauth-required";

export type CloudProjectsSliceState = {
  // null means "never listed" — distinct from a successful empty listing, which
  // is the only thing allowed to say there are no cloud backups.
  cloudProjects: CloudProjectFolder[] | null;
  cloudProjectsStatus: CloudProjectsStatus;
  // The account's sync heads, listed alongside the backup folders so a row can
  // tell which folders have a canonical copy behind them. Also null-means-never-
  // listed, and deliberately its own failure domain: heads are an enhancement of
  // this listing, so losing them must never blank the backups the user came for.
  cloudSyncHeads: SyncHeadListing[] | null;
  // Row key of the open in flight, so that row can disable and spin: a folder
  // name for a backup folder's row, getCloudSyncRowKey(projectId) for a row that
  // exists only because a head does. One field, because only one open runs.
  cloudProjectOpening: string | null;
};

export type CloudProjectsSliceActions = {
  // Re-list the provider's backup folders (and its sync heads). Inert unless a
  // provider is connected.
  refreshCloudProjects: () => Promise<void>;
  // Open a cloud project into this device. A folder with a sync head and no
  // local counterpart opens FROM THE HEAD and links this device to it (the
  // device-handoff path); everything else downloads the folder's newest backup,
  // identity-preserving when no local project matches the folder's id prefix
  // and a forced copy when one does. Resolves true once the import pipeline has
  // accepted the package (which may mean it parked in the artwork conflict
  // dialog) so the caller can close the project manager.
  openCloudProjectBackup: (folder: CloudProjectFolder) => Promise<boolean>;
  // Open a project that exists in this account ONLY as a sync head — no backup
  // folder to restore from, which is the ordinary shape of a project synced
  // moments after it was created. Same head-open implementation the folder rows
  // reach through, minus the folder: there is no backup to fall back to, so
  // anything that makes linking unsafe refuses outright.
  openCloudSyncedProject: (head: SyncHeadListing) => Promise<boolean>;
};

export const CLOUD_PROJECTS_SLICE_INITIAL: CloudProjectsSliceState = {
  cloudProjects: null,
  cloudProjectsStatus: "idle",
  cloudSyncHeads: null,
  cloudProjectOpening: null
};

export type CloudProjectsSliceInternals = {
  deps: AppStoreDeps;
};

export function createCloudProjectsSlice(
  set: (partial: Partial<AppState>) => void,
  get: () => AppState,
  internals: CloudProjectsSliceInternals
): { actions: CloudProjectsSliceActions } {
  const { deps } = internals;

  function provider(): CloudBackupProvider | null {
    return deps.cloudBackupProvider ?? null;
  }

  // Narrow a provider's classification to the kinds this surface words
  // differently; a provider-specific kind with no restore meaning is transient.
  function openErrorKind(error: unknown): CloudProjectOpenErrorKind {
    if (!(error instanceof CloudBackupError)) return "transient";
    switch (error.kind) {
      case "reauth":
      case "not-found":
      case "rate-limit":
      case "quota":
      case "too-large":
        return error.kind;
      default:
        return "transient";
    }
  }

  function downloadCeiling(active: CloudBackupProvider): number {
    return active.maxDownloadBytes;
  }

  // Shared tail of a failed backup/head download: mirror provider status
  // (flipping into reauth-required on that kind), toast the surface-specific
  // message, and refresh the listing when the file it claimed existed is gone.
  // Summaries read from heads this session, keyed by project id + rev.
  const headSummaryCache: HeadSummaryCache = new Map();

  // Attach titles/counts to the listed heads from the synced-project index,
  // reading a bounded number of small heads the index lacks, then write those
  // back as a repair. Display only: every failure leaves rows unlabeled.
  async function labelSyncHeads(
    active: CloudBackupProvider,
    headList: SyncHeadListing[]
  ): Promise<void> {
    const { heads, repairs } = await resolveSyncHeadSummaries(
      active,
      headList,
      headSummaryCache
    );
    // A newer listing (or a disconnect) replaced this one meanwhile.
    if (get().cloudSyncHeads !== headList) return;
    set({ cloudSyncHeads: heads });
    try {
      await updateSyncIndex(active, repairs);
    } catch (error) {
      console.warn("Could not update the synced-project index", error);
    }
  }

  async function reportOpenFailure(
    active: CloudBackupProvider,
    error: unknown,
    messageFor: (kind: CloudProjectOpenErrorKind) => string
  ): Promise<void> {
    const kind = openErrorKind(error);
    set({
      ...providerStatusPatch(active),
      ...(kind === "reauth" ? { cloudProjectsStatus: "reauth-required" as const } : {})
    });
    toast.error(messageFor(kind));
    if (kind === "not-found") await actions.refreshCloudProjects();
  }

  // null means the device's projects could not be read — never "there are
  // none". Treating a failed read as an empty device is the direction that
  // could turn a copy into an identity-preserving import.
  async function localProjectIds(): Promise<string[] | null> {
    try {
      const summaries = await deps.projectRepository.list();
      return summaries.map((summary) => summary.id);
    } catch {
      return null;
    }
  }

  // The head whose project id starts with this folder's id prefix, if the
  // account has one. The prefix is the same 8-char display heuristic the rest
  // of this file distrusts — it only decides WHICH file to download, and the
  // import pipeline still reads identity from the manifest.
  //
  // Two heads under one prefix means the guess cannot pick between them, and
  // matchOneSyncHead answers null: fall back to the backup path rather than
  // linking this device to whichever one happened to be listed first. The row
  // model reads it the same way, from the same helper, so the label a row shows
  // and the file this action fetches can never disagree.
  function findSyncHead(prefix: string): SyncHeadListing | null {
    return matchOneSyncHead(get().cloudSyncHeads, prefix);
  }

  // Open the project's canonical copy and link this device to it. The import
  // preserves identity and records the rev, which is the whole handoff: from
  // the next check on, this device and the one that created the head are
  // syncing the same project.
  async function openFromSyncHead(
    active: CloudBackupProvider,
    head: SyncHeadListing
  ): Promise<boolean> {
    // Same ceiling, same reason as a backup download (this tab has to buffer
    // the whole file), answered from the listing before spending the bytes.
    if (typeof head.sizeBytes === "number" && head.sizeBytes > downloadCeiling(active)) {
      toast.error(getCloudSyncOpenErrorMessage("too-large"));
      return false;
    }

    let downloaded: { bytes: Uint8Array; rev: string };
    try {
      downloaded = await active.downloadSyncHead(head.projectId);
    } catch (error) {
      await reportOpenFailure(active, error, getCloudSyncOpenErrorMessage);
      return false;
    }

    // A thin head's images come from this device where it has them, then
    // from the account's /blobs store; a v1 head passes through.
    let hydrated: Uint8Array;
    try {
      hydrated = await hydrateSyncHeadBytes(active, deps.assetRepository, downloaded.bytes);
    } catch (error) {
      if (error instanceof CloudBackupError) {
        await reportOpenFailure(active, error, getCloudSyncOpenErrorMessage);
      } else {
        toast.error(
          error instanceof Error && error.message
            ? error.message
            : getCloudSyncOpenErrorMessage("transient")
        );
      }
      return false;
    }

    const buffer = toStandaloneArrayBuffer(hydrated);

    // `link`, never `replace`: there is no local project to supersede here, so
    // the commit only seeds the sync bookkeeping (rev + fingerprint) that makes
    // this device a participant.
    return await get().importSyncHeadPackage(buffer, {
      link: { projectId: head.projectId, rev: downloaded.rev }
    });
  }

  // The stage-1 restore path, unchanged: the folder's newest backup file,
  // identity-preserving unless a local project looks like this one.
  async function openFromNewestBackup(
    active: CloudBackupProvider,
    folder: CloudProjectFolder,
    // Passed only when the head branch already had to ask; otherwise this path
    // reads it after the download, exactly as it always has.
    knownMatchesLocalProject?: boolean
  ): Promise<boolean> {
    const latest = folder.latestBackup;
    if (!latest) {
      toast.error(CLOUD_PROJECT_NO_BACKUP_MESSAGE);
      return false;
    }

    // Uploads are deliberately uncapped (a backup that silently stops is the
    // worse failure), while a download has to fit in this tab's memory — so a
    // backup can legitimately exist that this surface can never open. Say so
    // from the listing's own size, before spending the bytes: the download
    // would only fail the same way after a long wait.
    if (typeof latest.sizeBytes === "number" && latest.sizeBytes > downloadCeiling(active)) {
      toast.error(getCloudProjectOpenErrorMessage("too-large"));
      return false;
    }

    let bytes: Uint8Array;
    try {
      bytes = await active.downloadBackup(latest.path);
    } catch (error) {
      await reportOpenFailure(active, error, getCloudProjectOpenErrorMessage);
      return false;
    }

    const matches =
      knownMatchesLocalProject ?? (await matchesLocalProject(folder.projectIdPrefix));

    const buffer = toStandaloneArrayBuffer(bytes);

    // lastBackupIso is the timestamp of the very file being restored: on a
    // commit that preserves identity, the import seeds this device's
    // cloud-backup meta with it, so the scheduler doesn't immediately
    // re-upload content Dropbox already holds. Telemetry for a restore
    // fires at that commit too, never here — an import that only parks in
    // the conflict dialog may still be cancelled.
    return await get().importCloudBackupPackage(buffer, {
      asCopy: matches,
      lastBackupIso: latest.serverModifiedIso
    });
  }

  // Does a project on this device look like this folder's? An unreadable device
  // answers "yes", which is the fail-closed direction: it costs a redundant
  // copy, where a "no" could turn a copy into an identity-preserving import —
  // or, now, into a link this device has no business making.
  async function matchesLocalProject(prefix: string): Promise<boolean> {
    if (prefix.length === 0) return false;
    const localIds = await localProjectIds();
    return localIds === null || localIds.some((id) => id.startsWith(prefix));
  }

  const actions: CloudProjectsSliceActions = {
    async refreshCloudProjects() {
      const active = provider();
      if (!active || active.getStatus() !== "connected") {
        set({ ...CLOUD_PROJECTS_SLICE_INITIAL });
        return;
      }
      // One listing at a time; the dialog can ask on every open.
      if (get().cloudProjectsStatus === "loading") return;

      set({ cloudProjectsStatus: "loading" });
      // One round trip each, in parallel and settled independently: the heads
      // decide how a row OPENS, but the folders are the listing itself. A heads
      // failure therefore costs the handoff affordance for this pass, never the
      // backups the user opened this dialog to see.
      const [folders, heads] = await Promise.allSettled([
        active.listCloudProjects(),
        active.listSyncHeads()
      ]);

      // A failed heads listing reads as "not listed", not as "no project is
      // synced": claiming the latter would quietly offer a plain restore for
      // a project this device could have linked to.
      const headList = heads.status === "fulfilled" ? heads.value : null;
      set({ cloudSyncHeads: headList });

      if (folders.status === "fulfilled") {
        set({ cloudProjects: folders.value, cloudProjectsStatus: "loaded" });
        // Titles arrive after the rows: the list is usable from the listing
        // alone, and labels are a display cache (syncIndex.ts).
        if (headList && headList.length > 0) await labelSyncHeads(active, headList);
        return;
      }
      const kind =
        folders.reason instanceof CloudBackupError ? folders.reason.kind : "transient";
      set({
        cloudProjectsStatus: kind === "reauth" ? "reauth-required" : "error",
        ...providerStatusPatch(active)
      });
    },

    async openCloudProjectBackup(folder) {
      const active = provider();
      if (!active || active.getStatus() !== "connected") return false;
      if (get().cloudProjectOpening !== null) return false;

      // Claimed synchronously, before the first await: the row has to disable
      // immediately, and a second click must lose the race no matter which
      // branch below this one takes.
      set({ cloudProjectOpening: folder.folderName });
      try {
        // Device handoff: a project with a canonical copy in Dropbox that this
        // device does not have opens from the HEAD, not from a backup file —
        // that is what leaves the two devices editing one project. A prefix
        // match with something already here keeps the copy path untouched:
        // copies are never linked, and the prefix is a display guess besides.
        //
        // The local-projects read happens here only when a head is actually in
        // play; on the plain restore path it stays where it was, after the
        // download, so nothing about that path's timing changed.
        const head = findSyncHead(folder.projectIdPrefix);
        if (head) {
          const matches = await matchesLocalProject(folder.projectIdPrefix);
          if (!matches) return await openFromSyncHead(active, head);
          return await openFromNewestBackup(active, folder, matches);
        }

        return await openFromNewestBackup(active, folder);
      } finally {
        set({ cloudProjectOpening: null });
      }
    },

    async openCloudSyncedProject(head) {
      const active = provider();
      if (!active || active.getStatus() !== "connected") return false;
      if (get().cloudProjectOpening !== null) return false;

      set({ cloudProjectOpening: getCloudSyncRowKey(head.projectId) });
      try {
        // The row model already withheld this row for a project that is here,
        // but it read a list the dialog fetched once, minutes ago, and a head
        // open writes under the package's OWN id — an id already in use would be
        // overwritten with no snapshot behind it. So the device is re-read here,
        // authoritatively, exactly as the folder path re-reads it. Full id
        // against full id: a head's file name IS the project id, so there is no
        // prefix guess to make and none to forgive.
        const localIds = await localProjectIds();
        if (localIds === null) {
          toast.error(CLOUD_SYNC_LOCAL_CHECK_FAILED_MESSAGE);
          return false;
        }
        if (localIds.includes(head.projectId)) {
          toast.error(CLOUD_SYNC_PROJECT_ALREADY_HERE_MESSAGE);
          return false;
        }
        return await openFromSyncHead(active, head);
      } finally {
        set({ cloudProjectOpening: null });
      }
    }
  };

  return { actions };
}
