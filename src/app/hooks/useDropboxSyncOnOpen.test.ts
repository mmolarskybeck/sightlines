import { StrictMode, createElement } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { Project } from "../../domain/project";
import { useAppStore } from "../store";
import { readSyncOnlyNoticeShown, writeCloudBackupMeta } from "../store/cloudBackupMeta";
import {
  rememberSyncAfterConnect,
  SYNC_AFTER_CONNECT_MAX_AGE_MS,
  takeSyncAfterConnect,
  useDropboxSyncOnOpen
} from "./useDropboxSyncOnOpen";

vi.mock("sonner", () => ({ toast: vi.fn() }));

const KEY = "sightlines:syncAfterConnect";

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.mocked(toast).mockClear();
});

describe("rememberSyncAfterConnect / takeSyncAfterConnect", () => {
  it("returns true once for the project that asked, then forgets it", () => {
    rememberSyncAfterConnect("p1", 1_000);
    expect(takeSyncAfterConnect("p1", 61_000)).toBe(true);
    expect(takeSyncAfterConnect("p1", 61_000)).toBe(false);
  });

  it("drops a request that names another project", () => {
    rememberSyncAfterConnect("p1", 1_000);
    expect(takeSyncAfterConnect("p2", 1_000)).toBe(false);
    expect(takeSyncAfterConnect("p1", 1_000)).toBe(false);
  });

  it("drops an expired request", () => {
    rememberSyncAfterConnect("p1", 0);
    expect(takeSyncAfterConnect("p1", SYNC_AFTER_CONNECT_MAX_AGE_MS + 1)).toBe(false);
  });

  it("drops a request stamped in the future", () => {
    rememberSyncAfterConnect("p1", 5_000);
    expect(takeSyncAfterConnect("p1", 1_000)).toBe(false);
  });

  it("survives malformed storage", () => {
    window.sessionStorage.setItem(KEY, "not json");
    expect(takeSyncAfterConnect("p1")).toBe(false);
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
  });
});

function linkedSyncMeta(projectId: string) {
  return {
    projectId,
    provider: "dropbox",
    accountId: "dbid:test",
    remotePath: `/projects/${projectId}/current.sightlines`,
    lastAcceptedRev: "rev-1",
    fingerprintAtRev: "fp-1",
    lastPullAtIso: null,
    lastPushAtIso: null,
    protocolVersion: 1,
    paused: false
  };
}

function fakeProject(id: string): Project {
  return { id, title: id } as unknown as Project;
}

const initialStoreState = useAppStore.getState();

describe("useDropboxSyncOnOpen", () => {
  let refresh: ReturnType<typeof vi.fn>;
  let enable: ReturnType<typeof vi.fn>;

  function seed(status: "connected" | "disconnected", linkedAfterRefresh = false) {
    refresh = linkedAfterRefresh
      ? vi.fn(async () => {
          useAppStore.setState({ syncMeta: linkedSyncMeta("p1") } as never);
        })
      : vi.fn().mockResolvedValue(undefined);
    enable = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState(
      {
        ...initialStoreState,
        cloudBackupProviderStatus: status,
        project: fakeProject("p1"),
        syncMeta: null,
        refreshProjectSyncState: refresh,
        enableProjectSync: enable
      } as never,
      true
    );
  }

  const backedUp = () =>
    writeCloudBackupMeta("p1", {
      lastCloudBackupAt: "2026-11-01T00:00:00Z",
      backedUpFingerprint: "fp"
    });

  it("turns sync on after sign-in for the project that asked", async () => {
    seed("connected");
    rememberSyncAfterConnect("p1");
    renderHook(() => useDropboxSyncOnOpen());
    await waitFor(() => expect(enable).toHaveBeenCalledTimes(1));
    expect(toast).not.toHaveBeenCalled();
    expect(readSyncOnlyNoticeShown("p1")).toBe(true);
  });

  it("still turns sync on under React StrictMode double-invocation", async () => {
    seed("connected");
    rememberSyncAfterConnect("p1");
    renderHook(() => useDropboxSyncOnOpen(), {
      wrapper: ({ children }) => createElement(StrictMode, null, children)
    });
    await waitFor(() => expect(enable).toHaveBeenCalledTimes(1));
    expect(toast).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
  });

  it("does not re-link a project that is already linked", async () => {
    seed("connected", true);
    rememberSyncAfterConnect("p1");
    renderHook(() => useDropboxSyncOnOpen());
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    await act(async () => {});
    expect(enable).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("waits for the connection before using the request", async () => {
    seed("disconnected");
    rememberSyncAfterConnect("p1");
    renderHook(() => useDropboxSyncOnOpen());
    await act(async () => {});
    expect(refresh).not.toHaveBeenCalled();
    expect(enable).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(KEY)).not.toBeNull();
  });

  it("tells a formerly backed-up project once that backups are part of sync", async () => {
    seed("connected");
    backedUp();
    const first = renderHook(() => useDropboxSyncOnOpen());
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    const [title, options] = vi.mocked(toast).mock.calls[0] as unknown as [
      string,
      { action: { label: string } }
    ];
    expect(title).toBe("Dropbox backups are now part of sync");
    expect(options.action.label).toBe("Turn on sync");
    expect(readSyncOnlyNoticeShown("p1")).toBe(true);

    first.unmount();
    renderHook(() => useDropboxSyncOnOpen());
    await act(async () => {});
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("the notice's action turns sync on only for the same project", async () => {
    seed("connected");
    backedUp();
    renderHook(() => useDropboxSyncOnOpen());
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    const options = vi.mocked(toast).mock.calls[0][1] as unknown as {
      action: { onClick: () => void };
    };
    options.action.onClick();
    expect(enable).toHaveBeenCalledTimes(1);
    act(() => {
      useAppStore.setState({ project: fakeProject("p2") } as never);
    });
    options.action.onClick();
    expect(enable).toHaveBeenCalledTimes(1);
  });

  it("stays quiet for a project never backed up", async () => {
    seed("connected");
    renderHook(() => useDropboxSyncOnOpen());
    await act(async () => {});
    expect(refresh).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("stays quiet for a backed-up project that is already synced", async () => {
    seed("connected", true);
    backedUp();
    renderHook(() => useDropboxSyncOnOpen());
    await waitFor(() => expect(readSyncOnlyNoticeShown("p1")).toBe(true));
    expect(toast).not.toHaveBeenCalled();
  });
});
