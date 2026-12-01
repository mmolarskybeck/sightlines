import { type ReactElement, type RefObject, useEffect, useRef, useState } from "react";
import { CaretLeftIcon } from "@phosphor-icons/react/dist/csr/CaretLeft";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { CircleNotchIcon } from "@phosphor-icons/react/dist/csr/CircleNotch";
import { CopyIcon } from "@phosphor-icons/react/dist/csr/Copy";
import { DownloadSimpleIcon } from "@phosphor-icons/react/dist/csr/DownloadSimple";
import { PencilSimpleIcon } from "@phosphor-icons/react/dist/csr/PencilSimple";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { TrashIcon } from "@phosphor-icons/react/dist/csr/Trash";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import type { ProjectSummary } from "../../../domain/project";
import {
  buildCloudProjectRows,
  CLOUD_SYNC_HEADS_UNAVAILABLE_NOTICE,
  getCloudProjectsSectionState,
  shouldWarnSyncHeadsUnavailable,
  type CloudProjectRow
} from "../../cloud/cloudBackupCopy";
import type {
  CloudBackupProviderStatus,
  CloudProjectFolder,
  SyncHeadListing
} from "../../cloud/provider";
import type { CloudProjectsStatus } from "../../store/cloudProjectsSlice";
import { pluralize } from "../shared/pluralize";
import { Button } from "../ui/button";
import { deferredModule } from "../shared/DeferredDialog";
import type { CloudStoragePanel } from "./CloudStoragePanel";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

// Its own chunk, fetched when "Manage storage" is first used (warmed on
// hover/focus of that button), not with the project manager.
const cloudStoragePanelModule = deferredModule<Parameters<typeof CloudStoragePanel>[0]>(() =>
  import("./CloudStoragePanel").then((module) => module.CloudStoragePanel)
);
const preloadCloudStoragePanel = () => {
  cloudStoragePanelModule.preload().catch(() => {});
};

// Matches DeferredDialog: a quick chunk load shows nothing, a slow one a
// loading line.
const STORAGE_LOADING_DELAY_MS = 300;

// The project switcher's list role, upgraded from a caret dropdown into a
// modal: same open/rename/delete verbs as before, plus per-project counts and
// a quick export, none of which fit a DropdownMenuItem. Rename and delete
// follow the same row-level, no-window.confirm idioms as RoomsPanel (rename:
// icon swaps the row for an input; delete: icon swaps the row for an inline
// "Delete?" confirm) so this reads as the same family rather than a new one.
export function ProjectManager({
  open,
  onOpenChange,
  currentProjectId,
  listProjectSummaries,
  onCreateProject,
  onDuplicateProject,
  onRenameProject,
  onDeleteProject,
  onOpenProject,
  onExportProject,
  cloudBackupConfigured,
  cloudBackupProviderStatus,
  cloudProjects,
  cloudProjectsStatus,
  cloudSyncHeads,
  cloudProjectOpening,
  onRefreshCloudProjects,
  onOpenCloudProject,
  onOpenSyncedCloudProject,
  onReconnectCloudBackup
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentProjectId: string;
  listProjectSummaries: () => Promise<ProjectSummary[]>;
  onCreateProject: (title: string) => Promise<void>;
  onDuplicateProject: (id: string) => Promise<void>;
  onRenameProject: (id: string, title: string) => Promise<void>;
  onDeleteProject: (id: string) => Promise<void>;
  onOpenProject: (id: string) => Promise<void>;
  onExportProject: (id: string) => Promise<void>;
  cloudBackupConfigured: boolean;
  cloudBackupProviderStatus: CloudBackupProviderStatus;
  cloudProjects: CloudProjectFolder[] | null;
  cloudProjectsStatus: CloudProjectsStatus;
  // The account's synced projects. A folder backed by one of these opens the
  // canonical copy instead of a timestamped backup, so the row says so — and a
  // head with no folder behind it is a row in its own right.
  cloudSyncHeads: SyncHeadListing[] | null;
  cloudProjectOpening: string | null;
  onRefreshCloudProjects: () => Promise<void>;
  // Resolves true once the backup has been imported (or parked in the artwork
  // review dialog), which is when this modal should get out of the way.
  onOpenCloudProject: (folder: CloudProjectFolder) => Promise<boolean>;
  // The same contract for a row that exists only because a head does.
  onOpenSyncedCloudProject: (head: SyncHeadListing) => Promise<boolean>;
  onReconnectCloudBackup: () => Promise<void>;
}) {
  const [summaries, setSummaries] = useState<ProjectSummary[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  // "storage" swaps the dialog's contents for the Dropbox storage screen,
  // with a back button, instead of stacking a second modal over this one.
  const [view, setView] = useState<"projects" | "storage">("projects");
  const [wasOpen, setWasOpen] = useState(open);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const manageStorageRef = useRef<HTMLButtonElement>(null);
  // Focus follows the view swap: into the back button going forward, back to
  // "Manage storage" on return. Skipped on the first render of each open.
  const focusAfterSwap = useRef(false);

  // Every open starts on the project list. Reset during render on the open
  // transition (not in an effect on close), so a closing dialog fades out
  // showing what it showed and a reopened one never paints a stale frame.
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setView("projects");
  }

  useEffect(() => {
    if (!focusAfterSwap.current) return;
    focusAfterSwap.current = false;
    (view === "storage" ? backButtonRef : manageStorageRef).current?.focus();
  }, [view]);

  const showView = (next: "projects" | "storage") => {
    focusAfterSwap.current = true;
    setView(next);
    // Storage may have removed projects from Dropbox; the "In Dropbox" rows
    // must not keep offering them.
    if (next === "projects" && showCloudProjects) void onRefreshCloudProjects();
  };

  // Disconnected users see nothing new here — Settings owns connecting. A grant
  // that needs reauthorization still shows the section, because that state has
  // its own one-click fix and hiding it would just look like nothing is there.
  const showCloudProjects =
    cloudBackupConfigured &&
    (cloudBackupProviderStatus === "connected" ||
      cloudBackupProviderStatus === "reauthorization-required");

  useEffect(() => {
    if (!open) {
      // Nothing carries across a close/reopen — a stale rename draft or
      // delete confirm from the last visit would otherwise resurface armed.
      setEditingId(null);
      setConfirmingDeleteId(null);
      return;
    }

    let cancelled = false;
    void listProjectSummaries().then((result) => {
      if (!cancelled) setSummaries(result);
    });
    if (showCloudProjects) void onRefreshCloudProjects();

    return () => {
      cancelled = true;
    };
  }, [open, listProjectSummaries, showCloudProjects, onRefreshCloudProjects]);

  const refresh = () => {
    void listProjectSummaries().then((result) => setSummaries(result));
  };

  const handleCreate = async () => {
    setBusy(true);
    try {
      await onCreateProject(nextUntitledName(summaries ?? []));
      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };

  const handleOpen = async (id: string) => {
    if (id === currentProjectId) {
      onOpenChange(false);
      return;
    }

    setBusy(true);
    try {
      await onOpenProject(id);
      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };

  const startRename = (summary: ProjectSummary) => {
    setConfirmingDeleteId(null);
    setEditingId(summary.id);
    setDraftTitle(summary.title);
  };

  const cancelRename = () => {
    setEditingId(null);
    setDraftTitle("");
  };

  const commitRename = async (id: string) => {
    const trimmed = draftTitle.trim();
    if (trimmed.length === 0) return;
    cancelRename();
    setBusy(true);
    try {
      await onRenameProject(id, trimmed);
      refresh();
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: string) => {
    setConfirmingDeleteId(null);
    setBusy(true);
    try {
      await onDeleteProject(id);
      setSummaries((current) => (current ?? []).filter((candidate) => candidate.id !== id));
    } finally {
      setBusy(false);
    }
  };

  const handleExport = async (id: string) => {
    setExportingId(id);
    try {
      await onExportProject(id);
    } finally {
      setExportingId(null);
    }
  };

  const handleOpenCloudRow = async (row: CloudProjectRow) => {
    // The import commit opens the document itself; this modal only has to step
    // aside once the package has been accepted. Which action to call is the
    // row's own business — a folder still routes through the folder path, which
    // re-reads this device before choosing the head over a backup.
    const accepted =
      row.target.kind === "folder"
        ? await onOpenCloudProject(row.target.folder)
        : await onOpenSyncedCloudProject(row.target.head);
    if (accepted) onOpenChange(false);
  };

  const handleDuplicate = async (id: string) => {
    setBusy(true);
    setDuplicatingId(id);
    try {
      await onDuplicateProject(id);
      onOpenChange(false);
    } finally {
      setDuplicatingId(null);
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="project-manager-dialog">
        {view === "storage" ? (
          <>
            <DialogHeader className="dialog-header-with-back">
              {/* No tooltip: focus lands here on every swap, and a Radix tooltip
                  opens on focus. The chevron beside the title reads as "back". */}
              <button
                ref={backButtonRef}
                aria-label="Back to Projects"
                className="dialog-back"
                type="button"
                onClick={() => showView("projects")}
              >
                <CaretLeftIcon aria-hidden="true" size={16} />
              </button>
              <DialogTitle>Manage Dropbox storage</DialogTitle>
            </DialogHeader>
            <CloudStorageView
              localProjects={
                summaries?.map((summary) => ({
                  id: summary.id,
                  title: summary.title
                })) ?? null
              }
            />
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Projects</DialogTitle>
            </DialogHeader>

            <div className="project-manager-toolbar">
              <span className="project-manager-count">
                {summaries ? pluralize(summaries.length, "project") : ""}
              </span>
              <Button
                disabled={busy}
                size="sm"
                variant="outline"
                onClick={() => void handleCreate()}
              >
                <PlusIcon aria-hidden="true" size={14} />
                <span>New project</span>
              </Button>
            </div>

            <div className="project-manager-list" aria-label="Saved projects">
              {summaries === null ? (
                <p className="project-manager-empty">Loading…</p>
              ) : summaries.length === 0 ? (
                <p className="project-manager-empty">No saved projects yet.</p>
              ) : (
                summaries.map((summary) => {
                  const isCurrent = summary.id === currentProjectId;
                  const isEditing = editingId === summary.id;
                  const isConfirmingDelete = confirmingDeleteId === summary.id;
                  const isExporting = exportingId === summary.id;
                  const isDuplicating = duplicatingId === summary.id;
                  const draftIsValid = draftTitle.trim().length > 0;

                  return (
                    <div
                      className={
                        isCurrent ? "project-manager-row is-current" : "project-manager-row"
                      }
                      key={summary.id}
                    >
                      {isEditing ? (
                        <form
                          className="project-manager-rename-form"
                          onSubmit={(event) => {
                            event.preventDefault();
                            void commitRename(summary.id);
                          }}
                        >
                          <Input
                            aria-label={`Rename ${summary.title}`}
                            autoFocus
                            size="compact"
                            value={draftTitle}
                            onChange={(event) => setDraftTitle(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") {
                                event.preventDefault();
                                cancelRename();
                              }
                            }}
                          />
                          <IconTooltip disabled={!draftIsValid} label="Save name">
                            <Button
                              aria-label="Save project name"
                              className="icon-button compact"
                              disabled={!draftIsValid}
                              size="icon-sm"
                              type="submit"
                              variant="ghost"
                            >
                              <CheckIcon aria-hidden="true" size={14} />
                            </Button>
                          </IconTooltip>
                          <IconTooltip label="Cancel">
                            <Button
                              aria-label="Cancel rename"
                              className="icon-button compact"
                              size="icon-sm"
                              variant="ghost"
                              onClick={cancelRename}
                            >
                              <XIcon aria-hidden="true" size={14} />
                            </Button>
                          </IconTooltip>
                        </form>
                      ) : (
                        <>
                          <button
                            className="project-manager-open"
                            disabled={busy}
                            type="button"
                            onClick={() => void handleOpen(summary.id)}
                          >
                            <span className="project-manager-title">
                              {summary.title}
                              {isCurrent ? (
                                <span className="project-manager-current-tag">Current</span>
                              ) : null}
                            </span>
                            <span className="project-manager-meta">
                              {formatUpdatedAt(summary.updatedAt)} ·{" "}
                              {pluralize(summary.roomCount, "room")} ·{" "}
                              {pluralize(summary.artworkCount, "work")}
                            </span>
                          </button>

                          {isConfirmingDelete ? (
                            <div className="project-manager-delete-confirm">
                              <span>Delete?</span>
                              <Button
                                disabled={busy}
                                size="sm"
                                variant="destructive"
                                onClick={() => void handleDelete(summary.id)}
                              >
                                Delete
                              </Button>
                              <IconTooltip label="Cancel">
                                <Button
                                  aria-label="Cancel delete"
                                  className="icon-button compact"
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() => setConfirmingDeleteId(null)}
                                >
                                  <XIcon aria-hidden="true" size={14} />
                                </Button>
                              </IconTooltip>
                            </div>
                          ) : (
                            <div className="project-manager-actions">
                              <IconTooltip disabled={busy} label="Duplicate project">
                                <Button
                                  aria-busy={isDuplicating}
                                  aria-label={`Duplicate ${summary.title}`}
                                  className="icon-button compact"
                                  disabled={busy}
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() => void handleDuplicate(summary.id)}
                                >
                                  {isDuplicating ? (
                                    <CircleNotchIcon
                                      aria-hidden="true"
                                      className="animate-spin"
                                      size={14}
                                    />
                                  ) : (
                                    <CopyIcon aria-hidden="true" size={14} />
                                  )}
                                </Button>
                              </IconTooltip>
                              <IconTooltip
                                disabled={busy || isExporting}
                                label="Export project backup"
                              >
                                <Button
                                  aria-busy={isExporting}
                                  aria-label={`Export ${summary.title}`}
                                  className="icon-button compact"
                                  disabled={busy || isExporting}
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() => void handleExport(summary.id)}
                                >
                                  {isExporting ? (
                                    <CircleNotchIcon
                                      aria-hidden="true"
                                      className="animate-spin"
                                      size={14}
                                    />
                                  ) : (
                                    <DownloadSimpleIcon aria-hidden="true" size={14} />
                                  )}
                                </Button>
                              </IconTooltip>
                              <IconTooltip disabled={busy} label="Rename project">
                                <Button
                                  aria-label={`Rename ${summary.title}`}
                                  className="icon-button compact"
                                  disabled={busy}
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() => startRename(summary)}
                                >
                                  <PencilSimpleIcon aria-hidden="true" size={14} />
                                </Button>
                              </IconTooltip>
                              <IconTooltip disabled={busy} label="Delete project">
                                <Button
                                  aria-label={`Delete ${summary.title}`}
                                  className="icon-button compact"
                                  disabled={busy}
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() => {
                                    setEditingId(null);
                                    setConfirmingDeleteId(summary.id);
                                  }}
                                >
                                  <TrashIcon aria-hidden="true" size={14} />
                                </Button>
                              </IconTooltip>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {showCloudProjects ? (
              <CloudProjectsSection
                busy={busy}
                folders={cloudProjects}
                syncHeads={cloudSyncHeads}
                // null, not [], while this device's own list is still loading: an
                // unread device is not an empty one, and the row model withholds
                // rows it cannot prove are absent from here.
                localProjectIds={summaries?.map((summary) => summary.id) ?? null}
                openingRowKey={cloudProjectOpening}
                providerStatus={cloudBackupProviderStatus}
                status={cloudProjectsStatus}
                manageStorageRef={manageStorageRef}
                onManageStorage={() => showView("storage")}
                onOpenRow={handleOpenCloudRow}
                onReconnect={onReconnectCloudBackup}
                onRetry={onRefreshCloudProjects}
              />
            ) : null}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

// The storage screen's body: the panel once its chunk is in, a loading line if
// that takes a moment, and DeferredDialog's reload advice if it fails (a chunk
// that failed once won't refetch in place; see DeferredDialog).
function CloudStorageView({
  localProjects
}: {
  localProjects: { id: string; title: string }[] | null;
}) {
  const [Panel, setPanel] = useState(() => cloudStoragePanelModule.loaded());
  const [phase, setPhase] = useState<"waiting" | "slow" | "failed">("waiting");

  useEffect(() => {
    if (Panel) return;
    let cancelled = false;
    const timer = window.setTimeout(() => setPhase("slow"), STORAGE_LOADING_DELAY_MS);
    cloudStoragePanelModule.preload().then(
      (component) => {
        if (cancelled) return;
        window.clearTimeout(timer);
        setPanel(() => component);
      },
      () => {
        if (cancelled) return;
        window.clearTimeout(timer);
        setPhase("failed");
      }
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [Panel]);

  if (Panel) return <Panel localProjects={localProjects} />;
  if (phase === "failed") {
    return (
      <div className="deferred-dialog-state" role="alert">
        <p>
          This couldn’t load, usually because the connection dropped or Sightlines was updated since
          this page opened. Reload the page to try again.
        </p>
        <div className="deferred-dialog-actions">
          <Button size="sm" onClick={() => window.location.reload()}>
            Reload page
          </Button>
        </div>
      </div>
    );
  }
  if (phase === "slow") {
    return (
      <p aria-busy="true" className="deferred-dialog-state">
        <CircleNotchIcon aria-hidden="true" className="animate-spin" size={14} />
        <span>Loading…</span>
      </p>
    );
  }
  return null;
}

// The account's projects in Dropbox, listed under the ones on this device: the
// backup folders and the sync heads, merged into one row list (a project can be
// in either). Read-only in the stage-1 sense — a row can be restored, copied, or
// linked in, never written back and never used to replace a local project.
//
// The list's accessible name is "Projects in Dropbox", not "Cloud backups": a
// row here may be a backup folder or a project the account holds only as a
// synced copy, and the second has no backup to name.
function CloudProjectsSection({
  busy,
  folders,
  syncHeads,
  localProjectIds,
  openingRowKey,
  providerStatus,
  status,
  manageStorageRef,
  onManageStorage,
  onOpenRow,
  onReconnect,
  onRetry
}: {
  busy: boolean;
  folders: CloudProjectFolder[] | null;
  syncHeads: SyncHeadListing[] | null;
  localProjectIds: string[] | null;
  openingRowKey: string | null;
  providerStatus: CloudBackupProviderStatus;
  status: CloudProjectsStatus;
  manageStorageRef: RefObject<HTMLButtonElement>;
  onManageStorage: () => void;
  onOpenRow: (row: CloudProjectRow) => Promise<void>;
  onReconnect: () => Promise<void>;
  onRetry: () => Promise<void>;
}) {
  const rows = buildCloudProjectRows({ folders, syncHeads, localProjectIds });
  const section = getCloudProjectsSectionState({
    providerStatus,
    status,
    // The rows, not the folders: an account whose only synced project has no
    // backup folder yet still has something here, and must not be told there is
    // nothing.
    count: rows.length
  });
  const headsUnavailable = shouldWarnSyncHeadsUnavailable({
    status,
    syncHeads
  });

  return (
    <section className="project-manager-cloud">
      {/* Heading and notice share the section's ONE pinned row: the grid's
          second row is the scroll region, so a third child would take it and
          the heading would scroll away with the rows. */}
      <div className="project-manager-cloud-header">
        <div className="project-manager-cloud-heading-row">
          <h3 className="project-manager-cloud-heading">{section.heading}</h3>
          {providerStatus === "connected" ? (
            <Button
              ref={manageStorageRef}
              className="project-manager-cloud-inline-action"
              size="sm"
              variant="ghost"
              onClick={onManageStorage}
              onFocus={preloadCloudStoragePanel}
              onPointerEnter={preloadCloudStoragePanel}
            >
              Manage storage
            </Button>
          ) : null}
        </div>
        {/* Above the rows, not inside them: what failed is the section's
            knowledge of syncing, and every row below is affected by it. */}
        {headsUnavailable ? (
          <p className="project-manager-cloud-notice">{CLOUD_SYNC_HEADS_UNAVAILABLE_NOTICE}</p>
        ) : null}
      </div>

      {section.message ? (
        <p className="project-manager-empty">
          {section.message}
          {section.action ? (
            <Button
              className="project-manager-cloud-inline-action"
              size="sm"
              variant="ghost"
              onClick={() => {
                void (section.action === "reconnect" ? onReconnect() : onRetry());
              }}
            >
              {section.actionLabel}
            </Button>
          ) : null}
        </p>
      ) : (
        <div className="project-manager-cloud-list" aria-label="Projects in Dropbox">
          {rows.map((row) => {
            const isOpening = openingRowKey === row.key;

            return (
              <div className="project-manager-row" key={row.key}>
                <div className="project-manager-cloud-summary">
                  <span className="project-manager-title">
                    {row.title}
                    {row.tag ? <span className="project-manager-cloud-tag">{row.tag}</span> : null}
                  </span>
                  <span className="project-manager-meta">{row.meta}</span>
                </div>

                <div className="project-manager-actions">
                  <Button
                    aria-busy={isOpening}
                    aria-label={row.actionAriaLabel}
                    disabled={busy || openingRowKey !== null}
                    size="sm"
                    variant="ghost"
                    onClick={() => void onOpenRow(row)}
                  >
                    {isOpening ? (
                      <CircleNotchIcon aria-hidden="true" className="animate-spin" size={14} />
                    ) : null}
                    <span>{row.actionLabel}</span>
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function IconTooltip({
  children,
  disabled = false,
  label
}: {
  children: ReactElement;
  disabled?: boolean;
  label: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {disabled ? <span className="inline-flex">{children}</span> : children}
      </TooltipTrigger>
      <TooltipContent className="toolbar-tooltip" side="bottom">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

function nextUntitledName(summaries: ProjectSummary[]): string {
  const takenTitles = new Set(summaries.map((summary) => summary.title));
  if (!takenTitles.has("Untitled Exhibition")) return "Untitled Exhibition";

  let suffix = 2;
  while (takenTitles.has(`Untitled Exhibition ${suffix}`)) {
    suffix += 1;
  }

  return `Untitled Exhibition ${suffix}`;
}

function formatUpdatedAt(updatedAt: string): string {
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return "";

  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
