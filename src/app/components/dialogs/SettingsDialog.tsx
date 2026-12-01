import { useEffect, useId, useState, type ReactNode } from "react";
import type { DisplayUnit } from "../../../domain/project";
import {
  getStorageNoteCopy,
  type StoragePersistenceState
} from "../../hooks/useStoragePersistence";
import { CloudCheckIcon } from "@phosphor-icons/react/dist/csr/CloudCheck";
import { CloudWarningIcon } from "@phosphor-icons/react/dist/csr/CloudWarning";
import type { CloudBackupProviderStatus } from "../../cloud/provider";
import { clearSyncAfterConnect } from "../../hooks/useDropboxSyncOnOpen";
import { useLinkedSyncMeta } from "../../hooks/useSyncLink";
import { usePrivacyPreferences } from "../../telemetry/privacyPreferences";
import { useAppStore } from "../../store";
import { LengthField } from "../shared/LengthField";
import { getScopedUnitContext } from "../shared/scopedUnits";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "../ui/select";

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  storageState: StoragePersistenceState;
  onRetryStorage: () => void;
  cloudBackupConfigured: boolean;
  resetPreferences: () => void;
  onExport: () => void;
  onImport: () => void;
  onOpenHelp: () => void;
}

// The four display units, spelled out. There's no display-name helper in
// src/domain/units — the app only ever shows the terse unit glyphs elsewhere —
// so the long-form labels live here, the one place they're needed.
const UNIT_OPTIONS: { value: DisplayUnit; label: string }[] = [
  { value: "in", label: "Inches (in)" },
  { value: "ft", label: "Feet & inches (ft)" },
  { value: "cm", label: "Centimeters (cm)" },
  { value: "m", label: "Meters (m)" }
];

// A settings surface, not a wizard: two stacked sections (Project, Storage &
// data) inside the shared .dialog-content overlay. Project data, the store
// actions and the privacy preferences are read straight from their stores;
// everything that reaches back into App (storage retry, export/import, reset,
// help) arrives as a prop so the wiring pass owns those side effects. The
// delete-project confirmation is a sibling Dialog gated by local state — the
// destructive path never fires without a second, explicit click.
export function SettingsDialog({
  open,
  onOpenChange,
  storageState,
  onRetryStorage,
  cloudBackupConfigured,
  resetPreferences,
  onExport,
  onImport,
  onOpenHelp
}: SettingsDialogProps) {
  const project = useAppStore((state) => state.project);
  const renameProject = useAppStore((state) => state.renameProject);
  const setUnit = useAppStore((state) => state.setUnit);
  const setDefaultWallHeightMm = useAppStore((state) => state.setDefaultWallHeightMm);
  const setDefaultCenterlineHeightMm = useAppStore(
    (state) => state.setDefaultCenterlineHeightMm
  );
  const deleteProject = useAppStore((state) => state.deleteProject);
  // Cloud and sync state is read straight from the store like the project
  // fields above — it belongs to the open project, not to anything App has to
  // hand down. Whether this project is linked is the one shared derivation.
  const cloudBackupProviderStatus = useAppStore(
    (state) => state.cloudBackupProviderStatus
  );
  const cloudBackupAccountLabel = useAppStore((state) => state.cloudBackupAccountLabel);
  const connectCloudBackup = useAppStore((state) => state.connectCloudBackup);
  const disconnectCloudBackup = useAppStore((state) => state.disconnectCloudBackup);
  const enableProjectSync = useAppStore((state) => state.enableProjectSync);
  const disableProjectSync = useAppStore((state) => state.disableProjectSync);
  const syncStatus = useAppStore((state) => state.syncStatus);
  const syncMeta = useLinkedSyncMeta();
  // An enable is in flight while the project is not linked yet but a round trip
  // owns the status — the switch shows the intent and waits for the head.
  const syncEnabling =
    syncMeta === null &&
    (syncStatus === "checking" || syncStatus === "pushing" || syncStatus === "pulling");
  // The privacy store is a useSyncExternalStore over a module singleton, so
  // reading it here and in App's consent notice is one source, two readers.
  const { preferences: privacyPreferences, setPreferences: setPrivacyPreferences } =
    usePrivacyPreferences();

  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [privacySaveFailed, setPrivacySaveFailed] = useState(false);

  const wallContext = project ? getScopedUnitContext(project.unit, "wall") : null;
  const eyelineContext = project ? getScopedUnitContext(project.unit, "artwork") : null;

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="settings-dialog">
          <DialogHeader>
            <DialogTitle>Settings</DialogTitle>
          </DialogHeader>

          <div className="settings-body">
            {project && wallContext && eyelineContext ? (
              <SettingsSection title="Project">
                <ProjectTitleRow title={project.title} onCommit={renameProject} />

                <SettingsRow label="Display units">
                  <Select
                    value={project.unit}
                    onValueChange={(value) => void setUnit(value as DisplayUnit)}
                  >
                    <SelectTrigger aria-label="Display units">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {UNIT_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </SettingsRow>

                <div className="settings-field">
                  <LengthField
                    positiveOnly
                    label="Default wall height"
                    valueMm={project.defaultWallHeightMm}
                    displayUnit={wallContext.displayUnit}
                    parseUnit={wallContext.parseUnit}
                    placeholder={wallContext.placeholder}
                    stepMm={wallContext.stepMm}
                    onCommit={setDefaultWallHeightMm}
                    commitErrorFallback="Could not save the default wall height."
                  />
                  <p className="settings-row-hint">
                    Applies to rooms and walls you draw from now on.
                  </p>
                </div>

                <div className="settings-field">
                  <LengthField
                    positiveOnly
                    label="Default eyeline height"
                    valueMm={project.defaultCenterlineHeightMm}
                    displayUnit={eyelineContext.displayUnit}
                    parseUnit={eyelineContext.parseUnit}
                    placeholder={eyelineContext.placeholder}
                    stepMm={eyelineContext.stepMm}
                    onCommit={setDefaultCenterlineHeightMm}
                    commitErrorFallback="Could not save the default eyeline height."
                  />
                  <p className="settings-row-hint">
                    Guides the eyeline in Elevation and 3D and new placements. Hung
                    artworks stay put.
                  </p>
                </div>
              </SettingsSection>
            ) : null}

            <SettingsSection title="Storage &amp; data">
              <div className="settings-action-row">
                <div className="settings-action-text">
                  <strong className="settings-action-title">
                    {getStorageNoteCopy(storageState)}
                  </strong>
                  <p className="settings-action-desc">
                    Some browsers clear local data after inactivity.
                  </p>
                </div>
                {storageState === "denied" ? (
                  <div className="settings-action-buttons">
                    <button
                      className="settings-link"
                      type="button"
                      onClick={onRetryStorage}
                    >
                      Request durable storage
                    </button>
                  </div>
                ) : null}
              </div>

              <div className="settings-action-row">
                <div className="settings-action-text">
                  <strong className="settings-action-title">Backup file</strong>
                  <p className="settings-action-desc">
                    A portable .sightlines file you can store anywhere or hand off.
                  </p>
                </div>
                <div className="settings-action-buttons">
                  <Button size="sm" variant="outline" onClick={onExport}>
                    Export
                  </Button>
                  <Button size="sm" variant="outline" onClick={onImport}>
                    Import…
                  </Button>
                </div>
              </div>

              {cloudBackupConfigured ? (
                <CloudBackupBlock
                  status={cloudBackupProviderStatus}
                  accountLabel={cloudBackupAccountLabel}
                  onConnect={() => {
                    // Plain account connect from Settings must not inherit a
                    // cancelled "Turn on sync" intent from the status popover.
                    clearSyncAfterConnect();
                    return connectCloudBackup();
                  }}
                  onDisconnect={disconnectCloudBackup}
                />
              ) : null}

              {/* The project's one Dropbox switch, shown only while Dropbox is
                  connected: disconnected, nothing syncs, and a switch still
                  reading "on" was the confusing part. The link record itself
                  survives a disconnect on purpose, so reconnecting the same
                  account picks sync back up. Turning sync OFF lives here, not
                  in the status popover: the popover is a glance at where the
                  project stands, and an unlink is a settled decision. */}
              {cloudBackupConfigured && cloudBackupProviderStatus === "connected" ? (
                <div className="settings-switch-group">
                  <SwitchRow
                    checked={syncMeta !== null || syncEnabling}
                    description={syncMeta ? SETTINGS_SYNC_ON_TEXT : SETTINGS_SYNC_OFF_TEXT}
                    disabled={syncEnabling}
                    id="settings-project-sync"
                    label="Sync this project"
                    onCheckedChange={(on) =>
                      void (on ? enableProjectSync() : disableProjectSync())
                    }
                  />
                </div>
              ) : null}
            </SettingsSection>

            <SettingsSection title="Analytics">
              <div className="settings-switch-group">
                <SwitchRow
                  checked={privacyPreferences.usageAnalytics}
                  description="Share anonymous feature-use and performance data. Never includes project or artwork content."
                  note="Turning this off reloads Sightlines."
                  id="settings-usage-analytics"
                  label="Anonymous usage analytics"
                  onCheckedChange={(usageAnalytics) =>
                    setPrivacySaveFailed(
                      !setPrivacyPreferences({ ...privacyPreferences, usageAnalytics })
                    )
                  }
                />
                <SwitchRow
                  checked={privacyPreferences.crashReports}
                  description="Send sanitized error reports when Sightlines stops working. Not active yet — this saves your choice for launch."
                  id="settings-crash-reports"
                  label="Anonymous crash reports"
                  onCheckedChange={(crashReports) =>
                    setPrivacySaveFailed(
                      !setPrivacyPreferences({ ...privacyPreferences, crashReports })
                    )
                  }
                />
              </div>
              <a className="settings-link" href="https://sightlines.art/privacy">
                Read the privacy policy
              </a>
              {privacySaveFailed ? (
                <p className="settings-privacy-error" role="alert">
                  This choice could not be saved. Reporting remains off.
                </p>
              ) : null}
            </SettingsSection>

            {project ? (
              <SettingsSection title="Danger zone">
                <div className="settings-action-row">
                  <div className="settings-action-text">
                    <p className="settings-action-desc">
                      Removes this project from this browser.
                    </p>
                  </div>
                  <div className="settings-action-buttons">
                    <Button
                      size="sm"
                      variant="destructive-ghost"
                      onClick={() => setConfirmDeleteOpen(true)}
                    >
                      Delete this project
                    </Button>
                  </div>
                </div>
                <div className="settings-action-row">
                  <div className="settings-action-text">
                    <p className="settings-action-desc">
                      Restores grid, snap, panel, and layout preferences on this
                      device.
                    </p>
                  </div>
                  <div className="settings-action-buttons">
                    <Button size="sm" variant="outline" onClick={resetPreferences}>
                      Reset workspace preferences
                    </Button>
                  </div>
                </div>
              </SettingsSection>
            ) : null}
          </div>

          <div className="settings-footer">
            <p className="settings-row-hint">
              Keyboard shortcuts and product info are in{" "}
              <button className="settings-link" type="button" onClick={onOpenHelp}>
                Help
              </button>
              .
            </p>
          </div>
        </DialogContent>
      </Dialog>

      {project ? (
        <Dialog
          open={confirmDeleteOpen}
          onOpenChange={(next) => setConfirmDeleteOpen(next)}
        >
          <DialogContent className="dialog-alert" showClose={false}>
            <DialogHeader>
              <DialogTitle>Delete &ldquo;{project.title}&rdquo;?</DialogTitle>
              <DialogDescription>This can&rsquo;t be undone.</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setConfirmDeleteOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                onClick={() => {
                  void deleteProject(project.id);
                  setConfirmDeleteOpen(false);
                  onOpenChange(false);
                }}
              >
                Delete
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}

const SETTINGS_SYNC_OFF_TEXT =
  "Keep this project stored in Dropbox. To open it on another device, connect the same Dropbox account in Sightlines there.";
const SETTINGS_SYNC_ON_TEXT =
  "Stored in your Dropbox and kept up to date on your other devices. Turning sync off leaves the Dropbox copy in place.";

function SwitchRow({
  checked,
  description,
  disabled = false,
  note,
  id,
  label,
  onCheckedChange
}: {
  checked: boolean;
  description: string;
  disabled?: boolean;
  note?: string;
  id: string;
  label: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label className="settings-switch-row" htmlFor={id}>
      <span className="settings-switch-text">
        <strong>{label}</strong>
        <small>{description}</small>
        {note ? <small className="settings-switch-note">{note}</small> : null}
      </span>
      <Switch
        aria-label={label}
        checked={checked}
        className="settings-switch"
        disabled={disabled}
        id={id}
        onCheckedChange={onCheckedChange}
      />
    </label>
  );
}

// The "Dropbox" account block inside the Storage section. Three states, all
// inside the existing settings chrome (no new dialog): disconnected → connect;
// connected → the account + Disconnect; reauth → a caution note + reconnect.
// Connecting uploads nothing by itself: a project goes to Dropbox only when
// sync is turned on for it, or a link to it is shared (USER DECISION
// 2026-12-01). The account never receives a copy of the work — the browser
// talks straight to the user's own Dropbox, said once here.
function CloudBackupBlock({
  status,
  accountLabel,
  onConnect,
  onDisconnect
}: {
  status: CloudBackupProviderStatus;
  accountLabel: string | null;
  onConnect: () => Promise<void>;
  onDisconnect: () => void;
}) {
  return (
    <div className="settings-action-row">
      <div className="settings-action-text">
        <strong className="settings-action-title">Dropbox</strong>
        {status === "connected" ? (
          <>
            <span className="settings-cloud-status-line">
              <CloudCheckIcon aria-hidden="true" size={14} />
              {accountLabel ? `Connected as ${accountLabel}` : "Connected"}
            </span>
            <p className="settings-action-note">
              A project goes to Dropbox only when you turn on sync for it or share a link.
            </p>
          </>
        ) : status === "reauthorization-required" ? (
          <span className="settings-cloud-status-line settings-cloud-status-caution">
            <CloudWarningIcon aria-hidden="true" size={14} />
            Dropbox access expired. Sync is paused.
          </span>
        ) : (
          <p className="settings-action-desc">
            Sync projects across your devices and share project links. Nothing goes to
            Dropbox until you turn on sync for a project. Sightlines never receives a copy.
          </p>
        )}
      </div>
      <div className="settings-action-buttons">
        {status === "connected" ? (
          <button className="settings-link" type="button" onClick={onDisconnect}>
            Disconnect
          </button>
        ) : status === "reauthorization-required" ? (
          <Button size="sm" variant="outline" onClick={() => void onConnect()}>
            Reconnect Dropbox
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={() => void onConnect()}>
            Connect Dropbox
          </Button>
        )}
      </div>
    </div>
  );
}

// Uppercase kicker + a 12px-gap stack, mirroring .help-dialog-kicker so the
// two sections read as one family with the rest of the overlay chrome.
function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="settings-section">
      <h3 className="settings-section-title">{title}</h3>
      {children}
    </section>
  );
}

// One labelled control on a label-left / control-right grid line. LengthField
// brings its own .field-row label, so the measurement rows skip this and sit
// directly in the section instead.
function SettingsRow({
  label,
  htmlFor,
  hint,
  children
}: {
  label: string;
  htmlFor?: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="settings-row">
      <div className="settings-row-labelgroup">
        <label className="settings-row-label" htmlFor={htmlFor}>
          {label}
        </label>
        {hint ? <p className="settings-row-hint">{hint}</p> : null}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}

// Commit-on-blur/Enter, Escape reverts — the same dance as App's
// ProjectTitleInput, with an Escape revert added (this field lives in a dialog
// where abandoning an edit is the natural expectation). Blank titles snap back
// rather than committing an empty name.
function ProjectTitleRow({
  title,
  onCommit
}: {
  title: string;
  onCommit: (title: string) => Promise<void>;
}) {
  const [value, setValue] = useState(title);
  const inputId = useId();

  useEffect(() => {
    setValue(title);
  }, [title]);

  const commit = () => {
    if (value.trim().length === 0) {
      setValue(title);
      return;
    }
    void onCommit(value);
  };

  return (
    <SettingsRow htmlFor={inputId} label="Project title">
      <Input
        aria-label="Project title"
        id={inputId}
        size="compact"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
            return;
          }
          if (event.key === "Escape") {
            event.stopPropagation();
            setValue(title);
          }
        }}
      />
    </SettingsRow>
  );
}
