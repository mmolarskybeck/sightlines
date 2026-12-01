import type { CloudBackupProvider } from "../app/cloud/provider";

// Shared no-op defaults for the ~13-method CloudBackupProvider interface.
// Individual tests override only the methods they exercise; a test that needs
// stateful behavior (counters, a rev-conditional write, a parameterized
// status) should keep that override explicit at its call site rather than
// bending these defaults to fit one file.
const FAKE_SHARE_URL =
  "https://www.dropbox.com/scl/fi/share/project.sightlines?rlkey=test&dl=0";

export function makeFakeCloudBackupProvider(
  overrides: Partial<CloudBackupProvider> = {}
): CloudBackupProvider {
  return {
    id: "fake",
    label: "Fake",
    remotePathFor: (projectId) => `/fake/${projectId}.sightlines`,
    maxDownloadBytes: 50 * 1024 * 1024,
    async startConnect() {},
    async completeConnect() {
      return false;
    },
    disconnect() {},
    getStatus() {
      return "connected";
    },
    accountLabel() {
      return "Tester";
    },
    accountId() {
      return "dbid:tester";
    },
    async uploadBackup() {},
    async createShareLink() {
      return FAKE_SHARE_URL;
    },
    async listCloudProjects() {
      return [];
    },
    async downloadBackup() {
      return new Uint8Array();
    },
    async getSyncHead() {
      return null;
    },
    async downloadSyncHead() {
      return { bytes: new Uint8Array(), rev: "rev-1" };
    },
    async uploadSyncHead() {
      return { rev: "rev-1", serverModifiedIso: null, sizeBytes: null };
    },
    async listSyncHeads() {
      return [];
    },
    async getStorageInventory() {
      return { groups: [], blobs: { count: 0, sizeBytes: 0 }, otherFiles: [], usage: null, listedAtIso: "2026-01-01T00:00:00.000Z" };
    },
    async deleteStorageFiles(files) {
      return files.map((file) => ({ path: file.path, outcome: "deleted" as const }));
    },
    async deleteEmptyStorageFolders(paths) {
      return paths;
    },
    async deleteAllStorage() {
      return ["/projects", "/shares", "/backups", "/blobs", "/settings"].map((path) => ({
        path,
        outcome: "deleted" as const
      }));
    },
    async readStorageSettings() {
      return null;
    },
    async writeStorageSettings() {},
    async listBlobHashes() {
      return new Set<string>();
    },
    async uploadBlobs() {},
    async downloadBlob() {
      throw new Error("fake provider has no blobs");
    },
    async readSyncIndex() {
      return null;
    },
    async writeSyncIndex() {},
    ...overrides
  };
}
