import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { CircleNotchIcon } from "@phosphor-icons/react/dist/csr/CircleNotch";
import type { StorageFile, StorageInventory, StorageProjectGroup } from "../../cloud/provider";
import {
  BACKUPS_PER_PROJECT_CHOICES,
  DEFAULT_BACKUPS_PER_PROJECT,
  planBackupTrim,
  resettableStoredBytes,
  sightlinesStoredBytes,
  storageGroupTotals
} from "../../cloud/storagePlan";
import { useAppStore } from "../../store";
import { isGroupOnDevice, type CloudStorageCleanupResult } from "../../store/cloudStorageSlice";
import { pluralize } from "../shared/pluralize";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { DialogDescription } from "../ui/dialog";
import { Progress } from "../ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { formatStorageBytes } from "./formatStorageBytes";

type LocalProject = { id: string; title: string };
type Busy = "trim" | "share" | "project" | "sync" | "reset" | null;

// What Sightlines keeps in the user's Dropbox, by project (docs/dropbox-
// storage-plan.md phase 2): space used, the account-wide backup limit with a
// trim preview, and per-share removal. Synced copies are shown, never offered
// for deletion.
//
// A sub-view of the project manager, not a dialog of its own: it renders the
// scrolling body under the manager's header (back button + title), so the
// storage screen replaces the project list in place instead of stacking a
// second modal on top of it. Mounting is the "open": it refreshes once.
export function CloudStoragePanel({ localProjects }: { localProjects: LocalProject[] | null }) {
  const inventory = useAppStore((state) => state.cloudStorage);
  const status = useAppStore((state) => state.cloudStorageStatus);
  const error = useAppStore((state) => state.cloudStorageError);
  const settings = useAppStore((state) => state.cloudStorageSettings);
  const busy = useAppStore((state) => state.cloudStorageBusy);
  const lastResult = useAppStore((state) => state.cloudStorageLastResult);
  const refreshCloudStorage = useAppStore((state) => state.refreshCloudStorage);
  const applyBackupTrim = useAppStore((state) => state.applyBackupTrim);
  const removeCloudShare = useAppStore((state) => state.removeCloudShare);
  const removeCloudProject = useAppStore((state) => state.removeCloudProject);
  const turnOffCloudSync = useAppStore((state) => state.turnOffCloudSync);
  const syncedIds = useAppStore((state) => state.cloudStorageSyncedIds);
  const resetCloudStorage = useAppStore((state) => state.resetCloudStorage);
  const clearCloudStorageResult = useAppStore((state) => state.clearCloudStorageResult);
  const connectCloudBackup = useAppStore((state) => state.connectCloudBackup);

  useEffect(() => {
    clearCloudStorageResult();
    void refreshCloudStorage();
  }, [clearCloudStorageResult, refreshCloudStorage]);

  let body: ReactNode;
  if (status === "reauth-required") {
    body = (
      <p className="cloud-storage-state">
        Reconnect Dropbox to manage storage.
        <Button size="sm" variant="outline" onClick={() => void connectCloudBackup()}>
          Reconnect Dropbox
        </Button>
      </p>
    );
  } else if (inventory === null && status === "error") {
    body = (
      <p className="cloud-storage-state">
        {error}
        <Button size="sm" variant="outline" onClick={() => void refreshCloudStorage()}>
          Try again
        </Button>
      </p>
    );
  } else if (inventory === null) {
    body = (
      <p className="cloud-storage-state">
        <CircleNotchIcon aria-hidden="true" className="animate-spin" size={14} />
        <span>Reading your Dropbox…</span>
      </p>
    );
  } else {
    body = (
      <>
        {status === "error" ? (
          // A failed refresh keeps the last rows, but must not pass them off as
          // current — this is also how a failed post-cleanup refresh surfaces.
          <p className="cloud-storage-state" role="alert">
            {error} The figures below may be out of date.
            <Button size="sm" variant="outline" onClick={() => void refreshCloudStorage()}>
              Try again
            </Button>
          </p>
        ) : null}
        <UsageSection inventory={inventory} updating={status === "loading"} />
        <BackupHistorySection
          busy={busy}
          currentLimit={settings?.backupsPerProject ?? DEFAULT_BACKUPS_PER_PROJECT}
          inventory={inventory}
          lastResult={lastResult}
          onApply={(plan) => void applyBackupTrim(plan)}
        />
        <ProjectsSection
          busy={busy}
          groups={inventory.groups}
          lastResult={lastResult}
          localProjects={localProjects}
          syncedIds={syncedIds}
          onRemoveProject={removeCloudProject}
          onRemoveShare={removeCloudShare}
          onTurnOffSync={turnOffCloudSync}
        />
        {inventory.blobs.count > 0 ? (
          <p className="cloud-storage-muted">
            Images used by synced copies: {pluralize(inventory.blobs.count, "image")},{" "}
            {formatStorageBytes(inventory.blobs.sizeBytes)}. Each image is stored once for all your
            projects.
          </p>
        ) : null}
        {inventory.otherFiles.length > 0 ? (
          <p className="cloud-storage-muted">
            Other files in the Sightlines folder: {pluralize(inventory.otherFiles.length, "file")},{" "}
            {formatStorageBytes(
              inventory.otherFiles.reduce((sum, file) => sum + file.sizeBytes, 0)
            )}
            . Sightlines doesn't manage these.
          </p>
        ) : null}
        <DangerZoneSection
          busy={busy}
          bytes={resettableStoredBytes(inventory)}
          lastResult={lastResult}
          onReset={resetCloudStorage}
        />
      </>
    );
  }

  return (
    <div className="cloud-storage-body">
      <DialogDescription className="cloud-storage-intro">
        Free up space in your Dropbox by removing older backups and shared links. This only deletes
        files in Dropbox; projects saved on this device aren't affected.
      </DialogDescription>
      {body}
    </div>
  );
}

function UsageSection({ inventory, updating }: { inventory: StorageInventory; updating: boolean }) {
  const usage = inventory.usage;
  const summary =
    usage === null
      ? "Couldn't read your Dropbox space usage."
      : usage.allocatedBytes !== null && usage.allocatedBytes > 0
        ? `${formatStorageBytes(usage.usedBytes)} of ${formatStorageBytes(usage.allocatedBytes)} used`
        : `${formatStorageBytes(usage.usedBytes)} used`;
  return (
    <section aria-label="Space used" className="cloud-storage-section">
      {/* The refresh indicator rides the usage line, the figure it qualifies,
          so it never pushes the rows below it around. */}
      <div className="cloud-storage-usage-row">
        <p className="cloud-storage-usage">{summary}</p>
        {updating ? <span className="cloud-storage-updating">Updating…</span> : null}
      </div>
      {usage !== null && usage.allocatedBytes !== null && usage.allocatedBytes > 0 ? (
        <>
          <Progress
            aria-label="Dropbox space used"
            className="cloud-storage-progress"
            value={Math.round((usage.usedBytes / usage.allocatedBytes) * 100)}
          />
        </>
      ) : null}
      <p className="cloud-storage-muted">
        Sightlines files: {formatStorageBytes(sightlinesStoredBytes(inventory))}. Space used counts
        everything in your Dropbox, not only Sightlines.
      </p>
    </section>
  );
}

function BackupHistorySection({
  busy,
  currentLimit,
  inventory,
  lastResult,
  onApply
}: {
  busy: Busy;
  currentLimit: number;
  inventory: StorageInventory;
  lastResult: CloudStorageCleanupResult | null;
  onApply: (plan: ReturnType<typeof planBackupTrim>) => void;
}) {
  const [keep, setKeep] = useState(currentLimit);
  useEffect(() => {
    setKeep(currentLimit);
  }, [currentLimit]);

  const choices = useMemo(() => {
    const values = new Set<number>(BACKUPS_PER_PROJECT_CHOICES);
    values.add(currentLimit);
    return [...values].sort((a, b) => a - b);
  }, [currentLimit]);

  const plan = useMemo(() => planBackupTrim(inventory, keep), [inventory, keep]);
  const isTrimming = busy === "trim";

  return (
    <section
      aria-labelledby="cloud-storage-backups-heading"
      className="cloud-storage-section is-divided"
    >
      <h3 className="cloud-storage-heading" id="cloud-storage-backups-heading">
        Backup history
      </h3>
      {/* A setting row: label and its explanation on the left, the value on
          the right, and the row's outcome directly beneath it. */}
      <div className="cloud-storage-setting">
        <div className="cloud-storage-setting-text">
          <span className="cloud-storage-label">Keep per project</span>
          <p className="cloud-storage-muted">
            After each backup, older backups of that project beyond this number are removed. The
            limit applies on every device.
          </p>
        </div>
        <Select value={String(keep)} onValueChange={(value) => setKeep(Number(value))}>
          <SelectTrigger aria-label="Backups to keep per project" className="cloud-storage-select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {choices.map((value) => (
              <SelectItem key={value} value={String(value)}>
                Newest {pluralize(value, "backup")}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {plan.removeCount > 0 ? (
        <div className="cloud-storage-action-row">
          <p className="cloud-storage-text">
            Removes {pluralize(plan.removeCount, "older backup")} from{" "}
            {pluralize(plan.folders.length, "project folder")}, about{" "}
            {formatStorageBytes(plan.reclaimableBytes)}. Synced copies and shared links are not
            touched.
          </p>
          <Button
            aria-busy={isTrimming}
            disabled={busy !== null}
            size="sm"
            variant="destructive"
            onClick={() => onApply(plan)}
          >
            {isTrimming ? (
              <CircleNotchIcon aria-hidden="true" className="animate-spin" size={14} />
            ) : null}
            <span>Remove {pluralize(plan.removeCount, "older backup")}</span>
          </Button>
        </div>
      ) : keep !== currentLimit ? (
        <div className="cloud-storage-action-row">
          <p className="cloud-storage-text">
            Nothing to remove now. Future backups will keep the newest {keep}.
          </p>
          <Button
            aria-busy={isTrimming}
            disabled={busy !== null}
            size="sm"
            onClick={() => onApply(plan)}
          >
            {isTrimming ? (
              <CircleNotchIcon aria-hidden="true" className="animate-spin" size={14} />
            ) : null}
            <span>Save limit</span>
          </Button>
        </div>
      ) : (
        <p className="cloud-storage-status">
          <CheckIcon aria-hidden="true" size={14} />
          <span>Every project is within this limit.</span>
        </p>
      )}

      {lastResult?.kind === "trim" ? (
        <p className="cloud-storage-result" role="status">
          {trimResultMessage(lastResult, currentLimit)}
        </p>
      ) : null}
    </section>
  );
}

function trimResultMessage(result: CloudStorageCleanupResult, currentLimit: number): string {
  let message =
    result.removedCount > 0
      ? `Removed ${pluralize(result.removedCount, "backup")} (${formatStorageBytes(result.removedBytes)}).`
      : "No backups removed.";
  if (result.skippedCount > 0) {
    message += ` ${pluralize(result.skippedCount, "backup")} changed since the preview and ${
      result.skippedCount === 1 ? "was" : "were"
    } left alone.`;
  }
  if (result.failedCount > 0) {
    message += ` ${pluralize(result.failedCount, "backup")} couldn't be removed. Try again.`;
  }
  if (!result.settingSaved) {
    message += ` The new limit couldn't be saved to Dropbox, so future backups still keep the newest ${currentLimit}.`;
  }
  return message;
}

function ProjectsSection({
  busy,
  groups,
  lastResult,
  localProjects,
  syncedIds,
  onRemoveProject,
  onRemoveShare,
  onTurnOffSync
}: {
  busy: Busy;
  groups: StorageProjectGroup[];
  lastResult: CloudStorageCleanupResult | null;
  localProjects: LocalProject[] | null;
  syncedIds: string[] | null;
  onRemoveProject: (
    group: StorageProjectGroup,
    options: { includeShares: boolean; title: string }
  ) => Promise<unknown>;
  onRemoveShare: (file: StorageFile) => Promise<unknown>;
  onTurnOffSync: (projectId: string) => Promise<unknown>;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [confirmingPath, setConfirmingPath] = useState<string | null>(null);
  const [confirmingProject, setConfirmingProject] = useState<string | null>(null);
  const [includeShares, setIncludeShares] = useState(false);

  const askRemoveProject = (key: string) => {
    setIncludeShares(false);
    setConfirmingProject(key);
  };

  const removeShare = async (file: StorageFile) => {
    await onRemoveShare(file);
    setConfirmingPath(null);
  };

  return (
    <section
      aria-labelledby="cloud-storage-projects-heading"
      className="cloud-storage-section is-divided"
    >
      <div className="cloud-storage-heading-block">
        <h3 className="cloud-storage-heading" id="cloud-storage-projects-heading">
          Files by project
        </h3>
        <p className="cloud-storage-muted">
          To remove a project that’s on this device, delete it from Projects first.
        </p>
      </div>
      {lastResult?.kind === "share" ? (
        <p className="cloud-storage-result" role="status">
          {shareResultMessage(lastResult)}
        </p>
      ) : lastResult?.kind === "project" ? (
        <p className="cloud-storage-result" role="status">
          {projectResultMessage(lastResult)}
        </p>
      ) : null}

      {groups.length === 0 ? (
        <p className="cloud-storage-text">Sightlines hasn't stored anything in this Dropbox yet.</p>
      ) : (
        <div aria-label="Stored projects" className="cloud-storage-list" role="list">
          {groups.map((group) => {
            const totals = storageGroupTotals(group);
            const local = localProjects?.find((project) => project.id === group.projectId);
            const title = group.title ?? local?.title ?? `Synced project ${group.idPrefix}`;
            const onThisDevice = isOnThisDevice(group, localProjects);
            const meta = [formatStorageBytes(totals.totalBytes)];
            if (group.head) meta.push(`Synced copy ${formatStorageBytes(totals.headBytes)}`);
            if (totals.backupCount > 0) {
              meta.push(
                `${pluralize(totals.backupCount, "backup")}, ${formatStorageBytes(totals.backupBytes)}`
              );
            }
            if (totals.shareCount > 0) {
              meta.push(
                `${pluralize(totals.shareCount, "shared link")}, ${formatStorageBytes(totals.shareBytes)}`
              );
            }
            const isExpanded = expanded[group.key] === true;
            // Removal needs proof the project is NOT here: an unread device
            // list offers nothing, and the stricter prefix rule refuses any
            // possible owner (the store re-checks before deleting).
            const removable =
              localProjects !== null &&
              !isGroupOnDevice(
                group,
                localProjects.map((project) => project.id)
              );
            const canTurnOffSync =
              onThisDevice &&
              group.head !== null &&
              group.projectId !== null &&
              (syncedIds?.includes(group.projectId) ?? false);
            const isConfirmingRemove = confirmingProject === group.key;

            return (
              <div className="cloud-storage-group" key={group.key} role="listitem">
                <div className="project-manager-row">
                  <div className="project-manager-cloud-summary">
                    <span className="project-manager-title">
                      {title}
                      {onThisDevice ? (
                        <span className="project-manager-cloud-tag">On this device</span>
                      ) : null}
                    </span>
                    <span className="project-manager-meta">
                      {/* Each figure wraps whole: never "3.0 / MB". */}
                      {meta.map((part, index) => (
                        <Fragment key={part}>
                          {index > 0 ? " · " : null}
                          <span className="cloud-storage-nowrap">{part}</span>
                        </Fragment>
                      ))}
                    </span>
                  </div>
                  {group.shares.length > 0 || removable || canTurnOffSync ? (
                    <div className="project-manager-actions">
                      {group.shares.length > 0 ? (
                        <Button
                          aria-expanded={isExpanded}
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setExpanded((current) => ({
                              ...current,
                              [group.key]: !isExpanded
                            }))
                          }
                        >
                          Shared links ({group.shares.length})
                        </Button>
                      ) : null}
                      {canTurnOffSync ? (
                        <Button
                          aria-busy={busy === "sync"}
                          aria-label={`Turn off sync for ${title}`}
                          disabled={busy !== null}
                          size="sm"
                          variant="ghost"
                          onClick={() => void onTurnOffSync(group.projectId!)}
                        >
                          Turn off sync
                        </Button>
                      ) : null}
                      {removable ? (
                        <Button
                          aria-expanded={isConfirmingRemove}
                          aria-label={`Remove ${title} from Dropbox`}
                          className="cloud-storage-remove"
                          disabled={busy !== null}
                          size="sm"
                          variant="ghost"
                          onClick={() => askRemoveProject(group.key)}
                        >
                          Remove…
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {isConfirmingRemove ? (
                  <RemoveProjectConfirm
                    busy={busy}
                    group={group}
                    includeShares={includeShares}
                    title={title}
                    onCancel={() => setConfirmingProject(null)}
                    onConfirm={async () => {
                      await onRemoveProject(group, { includeShares, title });
                      setConfirmingProject(null);
                    }}
                    onIncludeSharesChange={setIncludeShares}
                  />
                ) : null}

                {isExpanded ? (
                  <div className="cloud-storage-shares" role="list">
                    {group.shares.map((share) => {
                      const date = formatShareDate(share.serverModifiedIso);
                      const label = share.name.replace(/\.sightlines$/i, "");
                      const isConfirming = confirmingPath === share.path;
                      return (
                        <div className="cloud-storage-share" key={share.path} role="listitem">
                          {isConfirming ? (
                            <div className="cloud-storage-confirm">
                              <p className="cloud-storage-text">
                                Remove the link to “{label}”, shared {date}? It stops working for
                                anyone you sent it to. Copies they already saved are unaffected.
                              </p>
                              <div className="cloud-storage-confirm-actions">
                                <Button
                                  aria-busy={busy === "share"}
                                  disabled={busy !== null}
                                  size="sm"
                                  variant="destructive"
                                  onClick={() => void removeShare(share)}
                                >
                                  {busy === "share" ? (
                                    <CircleNotchIcon
                                      aria-hidden="true"
                                      className="animate-spin"
                                      size={14}
                                    />
                                  ) : null}
                                  <span>Remove link</span>
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => setConfirmingPath(null)}
                                >
                                  Cancel
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <span className="cloud-storage-share-label">
                                <span className="cloud-storage-share-date">{date}</span>
                                <span className="project-manager-meta">
                                  {label} · {formatStorageBytes(share.sizeBytes)}
                                </span>
                              </span>
                              <Button
                                aria-label={`Remove shared link ${label}`}
                                className="cloud-storage-share-remove"
                                disabled={busy !== null}
                                size="sm"
                                variant="ghost"
                                onClick={() => setConfirmingPath(share.path)}
                              >
                                Remove…
                              </Button>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

// The inline "Remove from Dropbox" confirm under a project row: says exactly
// what goes and what stays, with shared links opt-in (USER DECISION
// 2026-11-30) because removing one breaks a link someone else was sent.
function RemoveProjectConfirm({
  busy,
  group,
  includeShares,
  title,
  onCancel,
  onConfirm,
  onIncludeSharesChange
}: {
  busy: Busy;
  group: StorageProjectGroup;
  includeShares: boolean;
  title: string;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
  onIncludeSharesChange: (value: boolean) => void;
}) {
  const totals = storageGroupTotals(group);
  const parts: string[] = [];
  if (group.head) parts.push("synced copy");
  if (totals.backupCount > 0) parts.push(pluralize(totals.backupCount, "backup"));
  if (includeShares && totals.shareCount > 0) {
    parts.push(pluralize(totals.shareCount, "shared link"));
  }
  const bytes = totals.headBytes + totals.backupBytes + (includeShares ? totals.shareBytes : 0);
  const what = parts.length > 0 ? `its ${joinList(parts)}` : "nothing yet";
  const checkboxId = `cloud-storage-include-shares-${group.key}`;
  // The confirm opens under its row, often below the scroll fold; bring its
  // buttons into view rather than leave the decision half-hidden.
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: "nearest" });
  }, []);

  return (
    <div
      ref={ref}
      aria-label={`Remove ${title} from Dropbox`}
      className="cloud-storage-project-confirm"
      role="group"
    >
      <p className="cloud-storage-confirm-title">Remove “{title}” from Dropbox?</p>
      <p className="cloud-storage-muted">
        Deletes {what} ({formatStorageBytes(bytes)}). It isn’t on this device: if another device
        still has it, that device will ask whether to put it back; otherwise it’s gone for good. Its
        images stay in the shared image store.
      </p>
      {totals.shareCount > 0 ? (
        <label className="cloud-storage-checkbox" htmlFor={checkboxId}>
          <Checkbox
            checked={includeShares}
            id={checkboxId}
            onCheckedChange={(value) => onIncludeSharesChange(value === true)}
          />
          <span>
            Also remove {pluralize(totals.shareCount, "shared link")}. Anyone you sent{" "}
            {totals.shareCount === 1 ? "it" : "them"} to loses access.
          </span>
        </label>
      ) : null}
      <div className="cloud-storage-confirm-actions">
        <Button
          aria-busy={busy === "project"}
          disabled={busy !== null || parts.length === 0}
          size="sm"
          variant="destructive"
          onClick={() => void onConfirm()}
        >
          {busy === "project" ? (
            <CircleNotchIcon aria-hidden="true" className="animate-spin" size={14} />
          ) : null}
          <span>Remove from Dropbox</span>
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

// The last section: one reset that deletes everything this app stores in
// Dropbox (USER DECISION 2026-11-30). Images are never offered on their own —
// synced copies reference them, so deleting images alone breaks every synced
// project. Typed confirmation, because nothing here can be undone in-app.
const RESET_CONFIRM_WORD = "DELETE";

function DangerZoneSection({
  busy,
  bytes,
  lastResult,
  onReset
}: {
  busy: Busy;
  bytes: number;
  lastResult: CloudStorageCleanupResult | null;
  onReset: () => Promise<unknown>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const boxRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // Focus follows the swap: into the field on open, back to the trigger on
  // cancel. Skipped on mount.
  const swapped = useRef(false);
  useEffect(() => {
    if (!swapped.current) return;
    swapped.current = false;
    if (confirming) {
      boxRef.current?.scrollIntoView?.({ block: "nearest" });
      inputRef.current?.focus({ preventScroll: true });
    } else {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [confirming]);

  const open = () => {
    swapped.current = true;
    setConfirming(true);
  };
  const cancel = () => {
    swapped.current = true;
    setConfirming(false);
    setTyped("");
  };
  const armed = busy === null && typed.trim() === RESET_CONFIRM_WORD;

  return (
    <section
      ref={boxRef}
      aria-labelledby="cloud-storage-danger-heading"
      className="cloud-storage-section cloud-storage-danger"
    >
      <h3 className="cloud-storage-heading" id="cloud-storage-danger-heading">
        Danger zone
      </h3>
      {/* One box, two states: the confirm REPLACES the row rather than
          nesting a second card under it that repeats the same facts. */}
      {confirming ? (
        <form
          aria-label="Delete everything Sightlines stores in Dropbox"
          className="cloud-storage-danger-confirm"
          role="group"
          onSubmit={(event) => {
            event.preventDefault();
            if (!armed) return;
            void onReset().then(cancel);
          }}
        >
          <p className="cloud-storage-confirm-title">
            Are you sure you want to delete everything in your Sightlines Dropbox storage?
          </p>
          <ul className="cloud-storage-consequences">
            <li>
              This deletes every Sightlines file in your Dropbox ({formatStorageBytes(bytes)}): your
              backups, the copies your devices sync with, their images, and any links you’ve shared.
              People you sent a link to won’t be able to open it anymore.
            </li>
            <li>
              Your projects on this device and your other devices stay exactly as they are. Nothing
              on them is deleted.
            </li>
            <li>
              This device will stop syncing. To sync a project again, open it and turn sync on from
              the Dropbox button. You’ll need to do this for each project. If another device was
              syncing a project, it will ask you before uploading it again.
            </li>
            <li>
              Sightlines starts backing up again the next time you edit a project. To stop that,
              disconnect Dropbox in Settings.
            </li>
          </ul>
          <p className="cloud-storage-confirm-note">Sightlines can’t undo this.</p>
          <div className="cloud-storage-typed-confirm">
            <label htmlFor="cloud-storage-reset-word">
              Type <strong>{RESET_CONFIRM_WORD}</strong> to confirm
            </label>
            <div className="cloud-storage-typed-row">
              <Input
                ref={inputRef}
                autoCapitalize="characters"
                autoComplete="off"
                className="cloud-storage-typed-input"
                size="compact"
                id="cloud-storage-reset-word"
                spellCheck={false}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
              />
              <Button
                aria-busy={busy === "reset"}
                disabled={!armed}
                size="sm"
                type="submit"
                variant="destructive"
              >
                {busy === "reset" ? (
                  <CircleNotchIcon aria-hidden="true" className="animate-spin" size={14} />
                ) : null}
                <span>Delete everything from Dropbox</span>
              </Button>
              <Button size="sm" type="button" variant="ghost" onClick={cancel}>
                Cancel
              </Button>
            </div>
          </div>
        </form>
      ) : (
        <div className="cloud-storage-setting">
          <div className="cloud-storage-setting-text">
            <span className="cloud-storage-label">Delete everything in Dropbox</span>
            <p className="cloud-storage-muted">
              Every Sightlines file in your Dropbox ({formatStorageBytes(bytes)}). Your projects on
              your devices stay as they are.
            </p>
          </div>
          <Button
            ref={triggerRef}
            className="cloud-storage-remove"
            disabled={busy !== null}
            size="sm"
            variant="outline"
            onClick={open}
          >
            Delete everything…
          </Button>
        </div>
      )}

      {lastResult?.kind === "reset" ? (
        <p className="cloud-storage-result" role="status">
          {resetResultMessage(lastResult)}
        </p>
      ) : null}
    </section>
  );
}

function resetResultMessage(result: CloudStorageCleanupResult): string {
  if (result.failedCount === 0) {
    return `Deleted everything Sightlines stored in your Dropbox (${formatStorageBytes(result.removedBytes)}). Sync is off on this device.`;
  }
  const failed = result.failedPaths ?? [];
  if (failed.includes("everything") || result.removedCount === 0) {
    return "Couldn’t reach Dropbox, so nothing was deleted. Try again.";
  }
  return `Some folders couldn’t be deleted (${failed.join(", ")}). Try again to finish.`;
}

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function projectResultMessage(result: CloudStorageCleanupResult): string {
  const title = result.title ?? "the project";
  if (result.removedCount === 0) {
    return result.skippedCount > 0
      ? `“${title}” changed since this list was read, so nothing was removed. Check it and try again.`
      : `Couldn’t remove “${title}” from Dropbox. Try again.`;
  }
  let message = `Removed “${title}” from Dropbox (${formatStorageBytes(result.removedBytes)}).`;
  if (result.skippedCount > 0) {
    message += ` ${pluralize(result.skippedCount, "file")} changed since this list was read and ${
      result.skippedCount === 1 ? "was" : "were"
    } left alone.`;
  }
  if (result.failedCount > 0) {
    message += ` ${pluralize(result.failedCount, "file")} couldn’t be removed. Try again.`;
  }
  return message;
}

function shareResultMessage(result: CloudStorageCleanupResult): string {
  if (result.removedCount > 0) {
    return `Shared link removed (${formatStorageBytes(result.removedBytes)}).`;
  }
  if (result.skippedCount > 0) {
    return "That shared link changed since this list was read, so it was left alone.";
  }
  return "That shared link couldn't be removed. Try again.";
}

// A full id match is proof; a bare 8-char prefix counts only when exactly one
// local project could own it.
function isOnThisDevice(group: StorageProjectGroup, localProjects: LocalProject[] | null): boolean {
  if (!localProjects) return false;
  if (group.projectId !== null) {
    return localProjects.some((project) => project.id === group.projectId);
  }
  if (group.idPrefix === "") return false;
  return localProjects.filter((project) => project.id.startsWith(group.idPrefix)).length === 1;
}

function formatShareDate(iso: string | null): string {
  if (!iso) return "Unknown date";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Unknown date";
  // Time included: two snapshots shared the same day must not look identical.
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}
