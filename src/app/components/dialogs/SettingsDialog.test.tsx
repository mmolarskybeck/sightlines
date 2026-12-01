import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Project } from "../../../domain/project";
import {
  peekSyncAfterConnect,
  rememberSyncAfterConnect
} from "../../hooks/useDropboxSyncOnOpen";
import { useAppStore } from "../../store";
import { SettingsDialog } from "./SettingsDialog";

// The privacy switches now read the module-level preference store directly.
// Stub the hook so a save can be made to fail on demand without reaching into
// localStorage (whose spies silently no-op on Node 22).
const privacy = vi.hoisted(() => ({
  preferences: { usageAnalytics: false, crashReports: false },
  setPreferences: vi.fn(() => true)
}));
vi.mock("../../telemetry/privacyPreferences", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../telemetry/privacyPreferences")>()),
  usePrivacyPreferences: () => ({
    decision: "unset" as const,
    preferences: privacy.preferences,
    setPreferences: privacy.setPreferences
  })
}));

// The status copy is provided by the storage-persistence hook; stub it so this
// suite is standalone (and independent of the copy's exact wording) and so a
// distinctive per-state string is easy to assert against.
vi.mock("../../hooks/useStoragePersistence", () => ({
  getStorageNoteCopy: (state: string) => `storage-copy:${state}`
}));

// Radix Select portals its listbox OUTSIDE the Radix Dialog's DOM subtree, so
// opening it inside the dialog sets the two libraries' focus scopes fighting
// over focus — an infinite recursion that only manifests in jsdom (real
// browsers are fine). Swap in tiny primitives that keep the same roles and the
// onValueChange contract so the unit-select wiring is testable without the
// focus war. The component's real Radix Select is unchanged in production.
vi.mock("../ui/select", async () => {
  const { createContext, useContext } = await import("react");
  const Ctx = createContext<{
    value?: string;
    onValueChange?: (value: string) => void;
  }>({});
  return {
    Select: ({
      value,
      onValueChange,
      children
    }: {
      value?: string;
      onValueChange?: (value: string) => void;
      children: React.ReactNode;
    }) => <Ctx.Provider value={{ value, onValueChange }}>{children}</Ctx.Provider>,
    SelectTrigger: ({ children, ...props }: React.ComponentProps<"button">) => (
      <button type="button" role="combobox" {...props}>
        {children}
      </button>
    ),
    SelectValue: () => {
      const ctx = useContext(Ctx);
      return <span>{ctx.value}</span>;
    },
    SelectContent: ({ children }: { children: React.ReactNode }) => (
      <div role="listbox">{children}</div>
    ),
    SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => {
      const ctx = useContext(Ctx);
      return (
        <button type="button" role="option" onClick={() => ctx.onValueChange?.(value)}>
          {children}
        </button>
      );
    }
  };
});

// Radix Select drives itself through Pointer Events + scrollIntoView, none of
// which jsdom implements. Stub them so the trigger can open and an item can be
// chosen the way it would in a real browser.
beforeAll(() => {
  const proto = window.HTMLElement.prototype;
  proto.hasPointerCapture = vi.fn();
  proto.setPointerCapture = vi.fn();
  proto.releasePointerCapture = vi.fn();
  proto.scrollIntoView = vi.fn();
});

const initialStoreState = useAppStore.getState();

afterEach(() => {
  cleanup();
  useAppStore.setState(initialStoreState, true);
});

function fakeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "project-1",
    title: "Gallery One",
    unit: "in",
    defaultWallHeightMm: 2743.2,
    defaultCenterlineHeightMm: 1473.2,
    ...overrides
  } as unknown as Project;
}

function seedStore(overrides: Record<string, unknown> = {}) {
  const actions = {
    renameProject: vi.fn().mockResolvedValue(undefined),
    setUnit: vi.fn().mockResolvedValue(undefined),
    setDefaultWallHeightMm: vi.fn().mockResolvedValue(undefined),
    setDefaultCenterlineHeightMm: vi.fn().mockResolvedValue(undefined),
    deleteProject: vi.fn().mockResolvedValue(undefined),
    connectCloudBackup: vi.fn().mockResolvedValue(undefined),
    disconnectCloudBackup: vi.fn()
  };
  useAppStore.setState({
    project: fakeProject(),
    ...actions,
    ...overrides
  });
  return actions;
}

// Everything but `configured` (a build-time env read App still owns) is store
// state the dialog subscribes to itself, so the cloud cases seed the store.
type CloudSetup = {
  cloudBackupConfigured?: boolean;
  cloudBackupProviderStatus?: "disconnected" | "connected" | "reauthorization-required";
  cloudBackupAccountLabel?: string | null;
};

type RenderOverrides = {
  open?: boolean;
  storageState?: "unsupported" | "granted" | "denied" | "pending";
  store?: Record<string, unknown>;
  cloud?: CloudSetup;
};

function renderDialog({
  open = true,
  storageState = "granted",
  store = {},
  cloud = {}
}: RenderOverrides = {}) {
  privacy.setPreferences.mockClear();
  privacy.setPreferences.mockReturnValue(true);
  const actions = seedStore({
    cloudBackupProviderStatus: cloud.cloudBackupProviderStatus ?? "disconnected",
    cloudBackupAccountLabel: cloud.cloudBackupAccountLabel ?? null,
    ...store
  });
  const handlers = {
    onOpenChange: vi.fn(),
    onRetryStorage: vi.fn(),
    resetPreferences: vi.fn(),
    onExport: vi.fn(),
    onImport: vi.fn(),
    onOpenHelp: vi.fn()
  };
  render(
    <SettingsDialog
      open={open}
      storageState={storageState}
      cloudBackupConfigured={cloud.cloudBackupConfigured ?? false}
      {...handlers}
    />
  );
  return {
    ...actions,
    ...handlers,
    setPrivacyPreferences: privacy.setPreferences
  };
}

describe("SettingsDialog", () => {
  it("renders both sections when open and nothing when closed", () => {
    renderDialog();
    expect(screen.getByRole("heading", { name: "Project" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Storage & data" })).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    cleanup();

    renderDialog({ open: false });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("does not delete on the first click, deletes once on confirm, and cancels cleanly", () => {
    const { deleteProject, onOpenChange } = renderDialog();

    // First click only opens the confirmation — nothing is deleted yet.
    fireEvent.click(screen.getByRole("button", { name: "Delete this project" }));
    expect(deleteProject).not.toHaveBeenCalled();
    expect(screen.getByText(/Delete .Gallery One/)).toBeInTheDocument();

    // Cancel dismisses without deleting.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(deleteProject).not.toHaveBeenCalled();

    // Reopen and confirm — exactly one delete with the project id, both dialogs close.
    fireEvent.click(screen.getByRole("button", { name: "Delete this project" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(deleteProject).toHaveBeenCalledTimes(1);
    expect(deleteProject).toHaveBeenCalledWith("project-1");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("offers 'Request durable storage' only when storage was denied", () => {
    renderDialog({ storageState: "granted" });
    expect(
      screen.queryByRole("button", { name: "Request durable storage" })
    ).not.toBeInTheDocument();
    expect(screen.getByText("storage-copy:granted")).toBeInTheDocument();

    cleanup();

    renderDialog({ storageState: "denied" });
    expect(screen.getByRole("button", { name: "Request durable storage" })).toBeInTheDocument();
  });

  it("routes retry to onRetryStorage", () => {
    const { onRetryStorage } = renderDialog({ storageState: "denied" });
    fireEvent.click(screen.getByRole("button", { name: "Request durable storage" }));
    expect(onRetryStorage).toHaveBeenCalledTimes(1);
  });

  it("commits a unit change through setUnit", () => {
    const { setUnit } = renderDialog();

    fireEvent.click(screen.getByRole("option", { name: "Centimeters (cm)" }));

    expect(setUnit).toHaveBeenCalledWith("cm");
  });

  it("resets workspace preferences without confirmation", () => {
    const { resetPreferences } = renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Reset workspace preferences" }));
    expect(resetPreferences).toHaveBeenCalledTimes(1);
  });

  it("changes anonymous usage and crash reporting independently", () => {
    const { setPrivacyPreferences } = renderDialog();

    fireEvent.click(screen.getByRole("switch", { name: "Anonymous usage analytics" }));
    expect(setPrivacyPreferences).toHaveBeenCalledWith({
      usageAnalytics: true,
      crashReports: false
    });

    fireEvent.click(screen.getByRole("switch", { name: "Anonymous crash reports" }));
    expect(setPrivacyPreferences).toHaveBeenLastCalledWith({
      usageAnalytics: false,
      crashReports: true
    });
    expect(screen.getByRole("link", { name: "Read the privacy policy" })).toHaveAttribute(
      "href",
      "https://sightlines.art/privacy"
    );
  });

  it("clears any stale sync-after-connect intent when connecting from Settings", () => {
    window.sessionStorage.clear();
    rememberSyncAfterConnect("proj-1");
    const { connectCloudBackup } = renderDialog({
      cloud: {
        cloudBackupConfigured: true,
        cloudBackupProviderStatus: "disconnected"
      }
    });

    fireEvent.click(screen.getByRole("button", { name: "Connect Dropbox" }));
    expect(connectCloudBackup).toHaveBeenCalledTimes(1);
    expect(peekSyncAfterConnect("proj-1")).toBe(false);
  });

  it("shows the connected Dropbox block without a manual backup", () => {
    const { disconnectCloudBackup } = renderDialog({
      cloud: {
        cloudBackupConfigured: true,
        cloudBackupProviderStatus: "connected",
        cloudBackupAccountLabel: "Test Curator"
      }
    });

    expect(
      screen.getByText("Dropbox", { selector: "strong.settings-action-title" })
    ).toBeInTheDocument();
    expect(screen.getByText("Connected as Test Curator")).toBeInTheDocument();
    expect(
      screen.getByText(
        "A project goes to Dropbox only when you turn on sync for it or share a link."
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back up now" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(disconnectCloudBackup).toHaveBeenCalledTimes(1);
  });

  const connectedCloud: CloudSetup = {
    cloudBackupConfigured: true,
    cloudBackupProviderStatus: "connected",
    cloudBackupAccountLabel: "Test Curator"
  };

  it("offers a Sync this project switch, off, for a connected project with sync off", () => {
    const enableProjectSync = vi.fn().mockResolvedValue(undefined);
    renderDialog({
      cloud: connectedCloud,
      store: { syncMeta: null, syncStatus: "idle", enableProjectSync }
    });
    expect(
      screen.getByText(
        "Keep this project stored in Dropbox. To open it on another device, connect the same Dropbox account in Sightlines there."
      )
    ).toBeInTheDocument();
    const toggle = screen.getByRole("switch", { name: "Sync this project" });
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeEnabled();
    fireEvent.click(toggle);
    expect(enableProjectSync).toHaveBeenCalledTimes(1);
  });

  it("shows the switch on and disabled while an enable is in flight", () => {
    renderDialog({
      cloud: connectedCloud,
      store: {
        syncMeta: null,
        syncStatus: "pushing",
        enableProjectSync: vi.fn().mockResolvedValue(undefined)
      }
    });
    const toggle = screen.getByRole("switch", { name: "Sync this project" });
    expect(toggle).toBeChecked();
    expect(toggle).toBeDisabled();
  });

  it("turns sync off from the switch once the project is linked", () => {
    const disableProjectSync = vi.fn().mockResolvedValue(undefined);
    renderDialog({
      cloud: connectedCloud,
      store: {
        syncStatus: "pushing",
        syncMeta: {
          projectId: "project-1",
          provider: "dropbox",
          accountId: "dbid:test",
          remotePath: "/projects/project-1/current.sightlines",
          lastAcceptedRev: "rev-1",
          fingerprintAtRev: "fp-1",
          lastPullAtIso: null,
          lastPushAtIso: null,
          protocolVersion: 1,
          paused: false
        },
        disableProjectSync
      }
    });
    expect(
      screen.getByText(
        "Stored in your Dropbox and kept up to date on your other devices. Turning sync off leaves the Dropbox copy in place."
      )
    ).toBeInTheDocument();
    // A routine push of a linked project must not lock the switch.
    const toggle = screen.getByRole("switch", { name: "Sync this project" });
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    fireEvent.click(toggle);
    expect(disableProjectSync).toHaveBeenCalledTimes(1);
  });

  it("hides the project switch while Dropbox is disconnected, even with a sync record", () => {
    renderDialog({
      cloud: { cloudBackupConfigured: true, cloudBackupProviderStatus: "disconnected" },
      store: { syncStatus: "idle", syncMeta: {
          projectId: "project-1",
          provider: "dropbox",
          accountId: "dbid:test",
          remotePath: "/projects/project-1/current.sightlines",
          lastAcceptedRev: "rev-1",
          fingerprintAtRev: "fp-1",
          lastPullAtIso: null,
          lastPushAtIso: null,
          protocolVersion: 1,
          paused: false
        } }
    });
    expect(screen.queryByRole("switch", { name: "Sync this project" })).not.toBeInTheDocument();
  });

  it("explains the sync-only promise before connecting", () => {
    renderDialog({
      cloud: {
        cloudBackupConfigured: true,
        cloudBackupProviderStatus: "disconnected"
      }
    });
    expect(
      screen.getByText(
        "Sync projects across your devices and share project links. Nothing goes to Dropbox until you turn on sync for a project. Sightlines never receives a copy."
      )
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect Dropbox" })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Sync this project" })).not.toBeInTheDocument();
  });

  it("offers reconnect with a caution note when reauthorization is required", () => {
    const { connectCloudBackup } = renderDialog({
      cloud: {
        cloudBackupConfigured: true,
        cloudBackupProviderStatus: "reauthorization-required"
      }
    });
    expect(screen.getByText(/Dropbox access expired/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect Dropbox" }));
    expect(connectCloudBackup).toHaveBeenCalledTimes(1);
  });

  it("surfaces preference write failures", () => {
    const { setPrivacyPreferences } = renderDialog();
    setPrivacyPreferences.mockReturnValue(false);
    fireEvent.click(screen.getByRole("switch", { name: "Anonymous usage analytics" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Reporting remains off");
  });
});
