// Two Dropbox prompts for the open project, folded into one hook so they can
// never race each other:
//
// 1. Finish "Turn on sync" from the status popover while Dropbox is not
//    connected. That gesture leaves the page for Dropbox's sign-in, so the
//    project id is remembered in sessionStorage (it survives the redirect in
//    the same tab) and sync is turned on once the account is connected and that
//    project is open again.
// 2. Tell a curator, once per project, that automatic Dropbox backups are now
//    part of sync (USER DECISION 2026-12-01: a project goes to Dropbox only
//    when sync is on for it). Only projects this device backed up while their
//    sync was off get the notice — those are the ones whose Dropbox copies
//    stopped.

import { useEffect } from "react";
import { toast } from "sonner";
import { useAppStore } from "../store";
import {
  markSyncOnlyNoticeShown,
  readCloudBackupMeta,
  readSyncOnlyNoticeShown
} from "../store/cloudBackupMeta";
import { selectLinkedSyncMeta } from "./useSyncLink";

const SYNC_AFTER_CONNECT_KEY = "sightlines:syncAfterConnect";
// A sign-in abandoned and finished much later must not surprise anyone.
export const SYNC_AFTER_CONNECT_MAX_AGE_MS = 30 * 60_000;

export function rememberSyncAfterConnect(projectId: string, now: number = Date.now()): void {
  try {
    window.sessionStorage.setItem(
      SYNC_AFTER_CONNECT_KEY,
      JSON.stringify({ projectId, at: now })
    );
  } catch {
    // Storage blocked: the gesture degrades to connect-only, and the row then
    // offers "Turn on sync" again.
  }
}

export function clearSyncAfterConnect(): void {
  try {
    window.sessionStorage.removeItem(SYNC_AFTER_CONNECT_KEY);
  } catch {
    // Ignore storage errors.
  }
}

// Inspects the remembered request without consuming a match for THIS project,
// so React StrictMode's double-invoke (or a cancelled async refresh) cannot
// swallow it before enableProjectSync runs. A stale, malformed, or
// other-project request is dropped immediately — sync is never turned on for a
// project nobody picked.
export function peekSyncAfterConnect(projectId: string, now: number = Date.now()): boolean {
  try {
    const raw = window.sessionStorage.getItem(SYNC_AFTER_CONNECT_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { projectId?: unknown; at?: unknown };
    const valid =
      typeof parsed.at === "number" &&
      now - parsed.at >= 0 &&
      now - parsed.at <= SYNC_AFTER_CONNECT_MAX_AGE_MS &&
      parsed.projectId === projectId;
    if (!valid) {
      window.sessionStorage.removeItem(SYNC_AFTER_CONNECT_KEY);
      return false;
    }
    return true;
  } catch {
    clearSyncAfterConnect();
    return false;
  }
}

// Reads and clears the remembered request. True only when it is fresh and
// names THIS project; a request for any other project is dropped rather than
// applied later — sync is never turned on for a project nobody picked.
export function takeSyncAfterConnect(projectId: string, now: number = Date.now()): boolean {
  const matches = peekSyncAfterConnect(projectId, now);
  clearSyncAfterConnect();
  return matches;
}

export function useDropboxSyncOnOpen(): void {
  const connected = useAppStore((state) => state.cloudBackupProviderStatus === "connected");
  const projectId = useAppStore((state) => state.project?.id ?? null);

  useEffect(() => {
    if (!connected || !projectId) return;
    const wantsSync = peekSyncAfterConnect(projectId);
    const owesNotice =
      !wantsSync &&
      !readSyncOnlyNoticeShown(projectId) &&
      readCloudBackupMeta(projectId).lastCloudBackupAt !== null;
    if (!wantsSync && !owesNotice) return;

    let cancelled = false;
    void (async () => {
      // The link status must be read for THIS project before deciding: on open
      // or right after the redirect, the store can still describe the previous
      // project or none at all.
      await useAppStore.getState().refreshProjectSyncState();
      if (cancelled) return;
      const state = useAppStore.getState();
      if (state.project?.id !== projectId) return;
      const shouldEnableSync = wantsSync && takeSyncAfterConnect(projectId);
      // Either way this project is settled: already linked, or about to be
      // offered (or given) the switch. Never ask twice.
      markSyncOnlyNoticeShown(projectId);
      if (selectLinkedSyncMeta(state)) return;
      if (shouldEnableSync) {
        await state.enableProjectSync();
        return;
      }
      if (!owesNotice) return;
      toast("Dropbox backups are now part of sync", {
        description:
          "This project’s earlier backups stay in your Dropbox. Turn on sync to keep it there and open it on your other devices.",
        duration: 15_000,
        action: {
          label: "Turn on sync",
          onClick: () => {
            const current = useAppStore.getState();
            // The toast can outlive a project switch; never link another one.
            if (current.project?.id === projectId) void current.enableProjectSync();
          }
        }
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [connected, projectId]);
}
