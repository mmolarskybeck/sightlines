// Dropbox cloud-backup provider — raw fetch, no SDK. Implements the verified
// Phase 0 serverless PKCE flow: full-page redirect authorize, direct token
// exchange, and refresh with client_id only. All the pure math (PKCE, paths,
// retention, error classification) lives in dropboxAuth.ts; this module owns the
// browser side effects (storage, redirect, fetch) and the retention/upload
// orchestration.

import {
  CloudBackupError,
  type CloudBackupProvider,
  type CloudBackupProviderStatus,
  type CloudBlob,
  type CloudErrorKind,
  type CloudProjectBackup,
  type CloudProjectFolder,
  type StorageDeleteResult,
  type StorageInventory,
  type StorageSettings,
  type StorageUsage,
  type SyncHeadListing,
  type SyncHeadMetadata,
  type UploadBackupInput
} from "./provider";
import {
  BLOBS_FOLDER,
  BLOB_UPLOAD_CONCURRENCY,
  blobPath,
  DROPBOX_FINISH_BATCH_MAX_ENTRIES,
  dropboxContentHash,
  isBlobHash,
  base64UrlEncode,
  buildAuthorizationCodeBody,
  buildAuthorizeUrl,
  buildBackupFilename,
  buildSharePath,
  buildRefreshBody,
  classifyApiError,
  computeS256Challenge,
  DROPBOX_API_URL,
  DROPBOX_AUTH_STORAGE_KEY,
  DROPBOX_CONTENT_URL,
  DROPBOX_PKCE_STATE_KEY,
  DROPBOX_PKCE_VERIFIER_KEY,
  DROPBOX_SCOPES,
  DROPBOX_SINGLE_UPLOAD_MAX_BYTES,
  DROPBOX_TOKEN_EXPIRY_SKEW_MS,
  DROPBOX_TOKEN_URL,
  DROPBOX_UPLOAD_CHUNK_BYTES,
  generateRandomString,
  isReauthorizationFailure,
  isBareProjectIdFolderName,
  isProjectFolderName,
  MAX_BACKUP_DOWNLOAD_BYTES,
  parseDropboxApiResultHeader,
  parseProjectFolderName,
  projectFolderPath,
  selectBackupsToPrune,
  serializeDropboxApiArg,
  syncHeadPath,
  SYNC_HEAD_FILENAME,
  SYNC_INDEX_PATH,
  SYNC_PROJECTS_FOLDER,
  type DropboxAuthRecord,
  type DropboxFileEntry
} from "./dropboxAuth";
import {
  buildStorageInventory,
  isDeletableStoragePath,
  isProjectStorageFolderPath,
  isSyncHeadStoragePath,
  parseSpaceUsage,
  parseStorageSettings,
  serializeStorageSettings,
  STORAGE_SETTINGS_PATH
} from "./dropboxInventory";
import { DEFAULT_BACKUPS_PER_PROJECT, isValidBackupsPerProject } from "./storagePlan";

// Re-exported for callers (and this module's own test) that reach it through
// the Dropbox provider file rather than the provider seam directly.
export { CloudBackupError };

function readAuth(): DropboxAuthRecord | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(DROPBOX_AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof (parsed as DropboxAuthRecord).refreshToken !== "string"
    ) {
      return null;
    }
    const record = parsed as DropboxAuthRecord;
    return {
      refreshToken: record.refreshToken,
      accessToken: typeof record.accessToken === "string" ? record.accessToken : "",
      expiresAt: typeof record.expiresAt === "number" ? record.expiresAt : 0,
      accountLabel:
        typeof record.accountLabel === "string" ? record.accountLabel : null,
      ...(typeof record.accountId === "string" ? { accountId: record.accountId } : {}),
      ...(typeof record.scope === "string" ? { scope: record.scope } : {})
    };
  } catch {
    return null;
  }
}

function writeAuth(record: DropboxAuthRecord): void {
  window.localStorage.setItem(DROPBOX_AUTH_STORAGE_KEY, JSON.stringify(record));
}

function clearAuth(): void {
  window.localStorage.removeItem(DROPBOX_AUTH_STORAGE_KEY);
}

function grantedScopes(auth: DropboxAuthRecord): Set<string> {
  return new Set((auth.scope ?? "").split(/\s+/).filter(Boolean));
}

// Which of the scopes this build asks for are absent from a stored grant. An
// older record with no `scope` at all counts as missing everything.
function missingScopes(auth: DropboxAuthRecord): string[] {
  const granted = grantedScopes(auth);
  return DROPBOX_SCOPES.split(/\s+/).filter((scope) => !granted.has(scope));
}

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
};

// The commit fields Dropbox accepts on files/upload and upload_session/finish.
// Backup and share writes keep the historical add + autorename behavior (two
// backups a second apart are two files, by design); sync heads pass a
// revision-conditional update with autorename OFF, so a stale base fails
// loudly instead of forking the canonical file.
type DropboxUploadCommit = {
  mode: "add" | "overwrite" | { ".tag": "update"; update: string };
  autorename: boolean;
  mute: boolean;
  strict_conflict?: boolean;
};

const BACKUP_UPLOAD_COMMIT: DropboxUploadCommit = {
  mode: "add",
  autorename: true,
  mute: true
};

// What both upload routes return about the file they just wrote. `rev` is what
// makes a sync write usable as the next base.
type DropboxUploadResult = {
  path_display?: string;
  rev?: string;
  size?: number;
  server_modified?: string;
};

type DropboxFinishBatchEntry = {
  ".tag": string;
  content_hash?: string;
  failure?: unknown;
};

type DropboxListFolderPage = {
  entries: DropboxFileEntry[];
  has_more: boolean;
  cursor: string;
};

// The shared envelope for every api.dropboxapi.com JSON route: bearer auth,
// JSON content-type, JSON body, ok/error mapping via ensureOk. `on409` lets a
// caller intercept Dropbox's overloaded 409 status before that mapping runs —
// see classify409 for why that parse has to be exact.
async function postJson<T>(
  token: string,
  route: string,
  body: unknown,
  action: string,
  on409?: (response: Response) => Promise<T>
): Promise<T> {
  const response = await fetch(`${DROPBOX_API_URL}${route}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });
  if (on409 && response.status === 409) return on409(response);
  return ensureOk<T>(response, action);
}

// The content.dropboxapi.com sibling: the API argument goes in the
// Dropbox-API-Arg header (byte-string safe via serializeDropboxApiArg)
// instead of the body, and the body carries the raw bytes being written.
async function postContent<T>(
  token: string,
  route: string,
  apiArg: unknown,
  action: string,
  body?: Uint8Array
): Promise<T> {
  const response = await fetch(`${DROPBOX_CONTENT_URL}${route}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Dropbox-API-Arg": serializeDropboxApiArg(apiArg),
      ...(body !== undefined ? { "Content-Type": "application/octet-stream" } : {})
    },
    body: body as BodyInit | undefined
  });
  return ensureOk<T>(response, action);
}

// Dropbox answers EVERY route-level error with 409 — not_found, not_folder, a
// malformed path — so only the body says which one this is. Misreading any
// 409 as not-found would let sync silently recreate a head (or a browse
// silently report "empty") that is actually there; only a body that says
// not_found may return the caller's not-found marker, and only from here.
async function classify409<T>(
  response: Response,
  action: string,
  notFound: T
): Promise<T> {
  const errorBody = await response.json().catch(() => null);
  const summary = errorBody === null ? "" : JSON.stringify(errorBody);
  if (summary.includes("not_found")) return notFound;
  throw classifiedError(response.status, errorBody, action);
}

export class DropboxCloudBackupProvider implements CloudBackupProvider {
  readonly id = "dropbox";
  readonly label = "Dropbox";

  private readonly clientId: string;
  private readonly redirectUri: string;
  // Sticky reauth flag: set when a refresh returns invalid_grant so getStatus()
  // reports "reauthorization-required" while the (now-useless) refresh token
  // record is intentionally kept so the UI can say "Reconnect Dropbox".
  private reauthorizationRequired = false;

  constructor(options: { clientId: string; redirectUri: string }) {
    this.clientId = options.clientId;
    this.redirectUri = options.redirectUri;
  }

  async startConnect(): Promise<void> {
    const existingAuth = readAuth();
    // Any scope added after a grant was stored needs a real approval screen —
    // Dropbox otherwise silently returns the old, narrower grant. Compare the
    // whole set rather than naming one scope, so the next addition needs no
    // change here.
    const forceReapprove =
      this.reauthorizationRequired ||
      (existingAuth !== null && missingScopes(existingAuth).length > 0);
    const verifier = generateRandomString();
    const state = generateRandomString();
    window.sessionStorage.setItem(DROPBOX_PKCE_VERIFIER_KEY, verifier);
    window.sessionStorage.setItem(DROPBOX_PKCE_STATE_KEY, state);
    const codeChallenge = await computeS256Challenge(verifier);
    const url = buildAuthorizeUrl({
      clientId: this.clientId,
      redirectUri: this.redirectUri,
      codeChallenge,
      state,
      forceReapprove
    });
    // Full-page navigation — this document does not continue past here; boot
    // resumes at redirectUri and finishes in completeConnect().
    window.location.assign(url);
  }

  async completeConnect(): Promise<boolean> {
    // The code is only ever delivered to the dedicated callback path.
    if (!isOnDropboxCallbackPath()) return false;
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const returnedState = params.get("state");
    if (!code || !returnedState) {
      // On the callback path with no redirect tail (e.g. reload after a
      // completed exchange): leave the callback URL for the app root.
      cleanRedirectParams();
      return false;
    }

    const expectedState = window.sessionStorage.getItem(DROPBOX_PKCE_STATE_KEY);
    const verifier = window.sessionStorage.getItem(DROPBOX_PKCE_VERIFIER_KEY);
    window.sessionStorage.removeItem(DROPBOX_PKCE_STATE_KEY);
    window.sessionStorage.removeItem(DROPBOX_PKCE_VERIFIER_KEY);

    // Clean the ?code=&state= off the URL regardless of outcome so a reload
    // never re-runs the exchange (single-use code) or leaks the code.
    cleanRedirectParams();

    if (!expectedState || returnedState !== expectedState || !verifier) {
      // State mismatch or a lost verifier: refuse the exchange. Not our flow to
      // complete cleanly — report unhandled.
      return false;
    }

    try {
      const response = await fetch(DROPBOX_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: buildAuthorizationCodeBody({
          code,
          clientId: this.clientId,
          redirectUri: this.redirectUri,
          codeVerifier: verifier
        })
      });
      const body = (await response.json().catch(() => ({}))) as TokenResponse;
      if (!response.ok || !body.refresh_token || !body.access_token) {
        return false;
      }
      this.reauthorizationRequired = false;
      writeAuth({
        refreshToken: body.refresh_token,
        accessToken: body.access_token,
        expiresAt: Date.now() + (body.expires_in ?? 0) * 1000,
        accountLabel: null,
        // A successful authorization-code exchange granted the scopes in the
        // authorize URL. Dropbox may omit `scope` from the token response, so
        // persist the requested set as the reliable fallback.
        scope: body.scope ?? DROPBOX_SCOPES
      });
      // Best-effort display name; a failure here doesn't undo the link.
      await this.fetchAccountLabel().catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  disconnect(): void {
    clearAuth();
    this.reauthorizationRequired = false;
  }

  getStatus(): CloudBackupProviderStatus {
    const auth = readAuth();
    if (!auth) return "disconnected";
    if (this.reauthorizationRequired) return "reauthorization-required";
    return "connected";
  }

  accountLabel(): string | null {
    return readAuth()?.accountLabel ?? null;
  }

  accountId(): string | null {
    // Absent on grants stored before the id was captured; the next token
    // refresh does not backfill it, so sync stays unavailable until the user
    // reconnects rather than binding its bookkeeping to nothing.
    return readAuth()?.accountId ?? null;
  }

  async uploadBackup(input: UploadBackupInput): Promise<void> {
    const token = await this.accessToken();
    const folderPath = await this.reconcileProjectFolder(
      token,
      input.projectId,
      input.projectTitle
    );
    const path = `${folderPath}/${buildBackupFilename(
      input.projectTitle,
      input.timestampIso
    )}`;
    await this.uploadPackage(token, path, input.blob);

    // Retention runs AFTER a confirmed upload and is best-effort: a prune
    // failure must not fail the backup (it retries next cycle).
    try {
      const keep = await this.backupsPerProjectForPrune(token);
      await this.pruneRetention(token, folderPath, keep);
    } catch (error) {
      console.warn("Cloud backup uploaded; pruning old copies failed", error);
    }
  }

  async createShareLink(input: UploadBackupInput): Promise<string> {
    const auth = readAuth();
    if (!auth) throw new CloudBackupError("reauth", "Dropbox is not connected.");
    if (!grantedScopes(auth).has("sharing.write")) {
      this.reauthorizationRequired = true;
      throw new CloudBackupError(
        "reauth",
        "Reconnect Dropbox once to enable project sharing."
      );
    }

    const token = await this.accessToken();
    const requestedPath = buildSharePath(input);
    const uploaded = await this.uploadPackage(token, requestedPath, input.blob);
    // autorename is on for shares, so the written path can differ from the
    // requested one — link the file Dropbox actually created.
    const uploadedPath = uploaded.path_display ?? requestedPath;
    const body = await postJson<{ url?: string }>(
      token,
      "/2/sharing/create_shared_link_with_settings",
      { path: uploadedPath, settings: { requested_visibility: "public" } },
      "create the share link"
    );
    if (!body.url) {
      throw new CloudBackupError("transient", "Dropbox returned no share link.");
    }
    return body.url;
  }

  // --- reading back --------------------------------------------------------

  async listCloudProjects(): Promise<CloudProjectFolder[]> {
    this.requireReadScope();
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      // One recursive listing covers the folders and their files; /backups is
      // two levels deep by construction, so nothing deeper is expected.
      const entries = await this.listFolder(token, "/backups", { recursive: true });
      return groupCloudProjects(entries);
    });
  }

  async downloadBackup(path: string): Promise<Uint8Array> {
    this.requireReadScope();
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      const response = await fetch(`${DROPBOX_CONTENT_URL}/2/files/download`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Dropbox-API-Arg": serializeDropboxApiArg({ path })
        }
      });
      return ensureOkBinary(response, "download the backup");
    });
  }

  // --- cross-device sync ---------------------------------------------------

  async getSyncHead(projectId: string): Promise<SyncHeadMetadata | null> {
    this.requireReadScope(SYNC_READ_SCOPE_PURPOSE);
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      // not_found is the one 409 the state machine acts on ("never synced", or
      // the head is gone); any other 409 must surface as an error rather than
      // be read as "no head" and invite recreating one that does exist.
      const body = await postJson<DropboxFileEntry | null>(
        token,
        "/2/files/get_metadata",
        { path: syncHeadPath(projectId) },
        "check the synced copy",
        (response) => classify409<DropboxFileEntry | null>(response, "check the synced copy", null)
      );
      if (body === null) return null;
      if (!body.rev) {
        throw new CloudBackupError(
          "transient",
          "Could not check the synced copy: Dropbox reported no revision."
        );
      }
      return {
        rev: body.rev,
        serverModifiedIso: body.server_modified ?? null,
        sizeBytes: typeof body.size === "number" ? body.size : null
      };
    });
  }

  async downloadSyncHead(
    projectId: string
  ): Promise<{ bytes: Uint8Array; rev: string }> {
    this.requireReadScope(SYNC_READ_SCOPE_PURPOSE);
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      const response = await fetch(`${DROPBOX_CONTENT_URL}/2/files/download`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Dropbox-API-Arg": serializeDropboxApiArg({ path: syncHeadPath(projectId) })
        }
      });
      // The content endpoint carries the file's metadata in a response header
      // rather than the body; read it before the body is consumed.
      const metadata = parseDropboxApiResultHeader(
        response.headers.get("Dropbox-API-Result")
      );
      const bytes = await ensureOkBinary(response, "download the synced copy");
      // Without the rev this device cannot record what its copy is based on,
      // and an unbased copy would push blind on the next cycle. Fail instead.
      if (!metadata?.rev) {
        throw new CloudBackupError(
          "transient",
          "Could not download the synced copy: Dropbox reported no revision."
        );
      }
      return { bytes, rev: metadata.rev };
    });
  }

  async uploadSyncHead(input: {
    projectId: string;
    blob: Blob;
    baseRev: string | null;
  }): Promise<SyncHeadMetadata> {
    this.requireReadScope(SYNC_READ_SCOPE_PURPOSE);
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      const result = await this.uploadPackage(
        token,
        syncHeadPath(input.projectId),
        input.blob,
        {
          // baseRev null claims the head does not exist yet; strict_conflict
          // makes "add" refuse an existing file instead of quietly deduping,
          // so another device's head is reported as a conflict rather than
          // adopted. A non-null baseRev is the ordinary guarded write.
          mode:
            input.baseRev === null
              ? "add"
              : { ".tag": "update", update: input.baseRev },
          autorename: false,
          mute: true,
          strict_conflict: true
        }
      );
      if (!result.rev) {
        throw new CloudBackupError(
          "transient",
          "Could not upload the synced copy: Dropbox reported no revision."
        );
      }
      return {
        rev: result.rev,
        serverModifiedIso: result.server_modified ?? null,
        sizeBytes: typeof result.size === "number" ? result.size : null
      };
    });
  }

  async listSyncHeads(): Promise<SyncHeadListing[]> {
    this.requireReadScope(SYNC_READ_SCOPE_PURPOSE);
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      // One recursive listing: the sync location is exactly two levels deep by
      // construction, so per-folder listings would only multiply requests.
      const entries = await this.listFolder(token, SYNC_PROJECTS_FOLDER, {
        recursive: true,
        action: "list synced projects"
      });
      return collectSyncHeads(entries);
    });
  }

  // --- storage management ---------------------------------------------------

  async getStorageInventory(): Promise<StorageInventory> {
    this.requireReadScope(STORAGE_SCOPE_PURPOSE);
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      const entries = await this.listFolder(token, "", {
        recursive: true,
        action: "list Dropbox storage"
      });
      let usage: StorageUsage | null = null;
      try {
        usage = parseSpaceUsage(
          await postJson<unknown>(
            token,
            "/2/users/get_space_usage",
            null,
            "read Dropbox space usage"
          )
        );
      } catch {
        usage = null; // best-effort: the inventory stays usable without it
      }
      return buildStorageInventory(entries, usage, new Date().toISOString());
    });
  }

  async deleteStorageFiles(
    files: Array<{ path: string; rev: string | null }>,
    options: { allowSyncHeads?: boolean } = {}
  ): Promise<StorageDeleteResult[]> {
    for (const file of files) {
      const allowed =
        isDeletableStoragePath(file.path) ||
        (options.allowSyncHeads === true && isSyncHeadStoragePath(file.path));
      if (!allowed) {
        throw new Error(
          `Refusing to delete ${file.path}: not a backup or shared snapshot.`
        );
      }
    }
    if (files.length === 0) return [];
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      const results: StorageDeleteResult[] = [];
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        let response: Response;
        try {
          response = await fetch(`${DROPBOX_API_URL}/2/files/delete_v2`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify(
              file.rev ? { path: file.path, parent_rev: file.rev } : { path: file.path }
            )
          });
        } catch {
          results.push({ path: file.path, outcome: "failed", errorKind: "transient" });
          continue;
        }
        if (response.ok) {
          results.push({ path: file.path, outcome: "deleted" });
          continue;
        }
        const body = await response.json().catch(() => null);
        const kind = classifyApiError(response.status, body);
        if (kind === "not-found") {
          results.push({ path: file.path, outcome: "gone" });
        } else if (kind === "conflict") {
          results.push(
            file.rev
              ? { path: file.path, outcome: "changed" }
              : { path: file.path, outcome: "failed", errorKind: "conflict" }
          );
        } else if (response.status === 409 && file.rev) {
          results.push({ path: file.path, outcome: "changed" });
        } else if (kind === "reauth") {
          this.reauthorizationRequired = true;
          for (const rest of files.slice(i)) {
            results.push({ path: rest.path, outcome: "failed", errorKind: "reauth" });
          }
          break;
        } else {
          results.push({ path: file.path, outcome: "failed", errorKind: kind });
        }
      }
      return results;
    });
  }

  async readStorageSettings(): Promise<StorageSettings | null> {
    this.requireReadScope(STORAGE_SCOPE_PURPOSE);
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      const text = await this.downloadText(token, STORAGE_SETTINGS_PATH);
      return text === null ? null : parseStorageSettings(text);
    });
  }

  async writeStorageSettings(settings: StorageSettings): Promise<void> {
    if (!isValidBackupsPerProject(settings.backupsPerProject)) {
      throw new RangeError("backupsPerProject out of range");
    }
    await this.withReauthTracking(async () => {
      const token = await this.accessToken();
      await this.uploadSingle(
        token,
        STORAGE_SETTINGS_PATH,
        new TextEncoder().encode(
          serializeStorageSettings(settings, new Date().toISOString())
        ),
        { mode: "overwrite", autorename: false, mute: true }
      );
    });
  }

  // --- account-wide image store ----------------------------------------------

  async listBlobHashes(): Promise<Set<string>> {
    this.requireReadScope(SYNC_READ_SCOPE_PURPOSE);
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      const entries = await this.listFolder(token, BLOBS_FOLDER, {
        action: "list stored images"
      });
      const hashes = new Set<string>();
      for (const entry of entries) {
        const name = entry.name.toLowerCase();
        if (entry[".tag"] === "file" && isBlobHash(name)) hashes.add(name);
      }
      return hashes;
    });
  }

  async uploadBlobs(blobs: CloudBlob[]): Promise<void> {
    this.requireReadScope(SYNC_READ_SCOPE_PURPOSE);
    // Validate every hash before spending any request.
    for (const blob of blobs) blobPath(blob.sha256);
    const unique = [...new Map(blobs.map((blob) => [blob.sha256, blob])).values()];
    if (unique.length === 0) return;
    await this.withReauthTracking(async () => {
      const token = await this.accessToken();
      for (let start = 0; start < unique.length; start += DROPBOX_FINISH_BATCH_MAX_ENTRIES) {
        const batch = unique.slice(start, start + DROPBOX_FINISH_BATCH_MAX_ENTRIES);
        const sessionIds: string[] = new Array(batch.length);
        let next = 0;
        await Promise.all(
          Array.from({ length: Math.min(BLOB_UPLOAD_CONCURRENCY, batch.length) }, async () => {
            while (next < batch.length) {
              const index = next++;
              sessionIds[index] = await this.uploadClosedSession(token, batch[index].bytes);
            }
          })
        );
        // One commit per batch: Dropbox serializes writes per namespace, so
        // committing blobs one by one would contend for the same lock.
        const result = await postJson<{ entries?: DropboxFinishBatchEntry[] }>(
          token,
          "/2/files/upload_session/finish_batch_v2",
          {
            entries: batch.map((blob, index) => ({
              cursor: { session_id: sessionIds[index], offset: blob.bytes.byteLength },
              commit: {
                path: blobPath(blob.sha256),
                // add + strict_conflict false: identical bytes already stored
                // are a success; different bytes under the same name fail.
                mode: "add",
                autorename: false,
                mute: true,
                strict_conflict: false
              }
            }))
          },
          "store images"
        );
        const entries = result.entries ?? [];
        if (entries.length !== batch.length) {
          throw new CloudBackupError(
            "transient",
            "Could not store images: Dropbox returned an incomplete result."
          );
        }
        for (let index = 0; index < batch.length; index++) {
          const entry = entries[index];
          if (entry[".tag"] !== "success") throw finishBatchFailureError(entry);
          if (entry.content_hash !== (await dropboxContentHash(batch[index].bytes))) {
            throw new CloudBackupError(
              "transient",
              "Could not store images: a stored image does not match its checksum."
            );
          }
        }
      }
    });
  }

  async downloadBlob(sha256: string): Promise<Uint8Array> {
    this.requireReadScope(SYNC_READ_SCOPE_PURPOSE);
    const path = blobPath(sha256);
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      const response = await fetch(`${DROPBOX_CONTENT_URL}/2/files/download`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Dropbox-API-Arg": serializeDropboxApiArg({ path })
        }
      });
      return ensureOkBinary(response, "download a stored image");
    });
  }

  // --- synced-project index ---------------------------------------------------

  async readSyncIndex(): Promise<{ text: string; rev: string } | null> {
    this.requireReadScope(SYNC_READ_SCOPE_PURPOSE);
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      const response = await fetch(`${DROPBOX_CONTENT_URL}/2/files/download`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Dropbox-API-Arg": serializeDropboxApiArg({ path: SYNC_INDEX_PATH })
        }
      });
      const metadata = parseDropboxApiResultHeader(
        response.headers.get("Dropbox-API-Result")
      );
      let bytes: Uint8Array;
      try {
        bytes = await ensureOkBinary(response, "read the synced-project index");
      } catch (error) {
        if (error instanceof CloudBackupError && error.kind === "not-found") return null;
        throw error;
      }
      if (!metadata?.rev) {
        throw new CloudBackupError(
          "transient",
          "Could not read the synced-project index: Dropbox reported no revision."
        );
      }
      return { text: new TextDecoder().decode(bytes), rev: metadata.rev };
    });
  }

  async writeSyncIndex(text: string, baseRev: string | null): Promise<void> {
    this.requireReadScope(SYNC_READ_SCOPE_PURPOSE);
    await this.withReauthTracking(async () => {
      const token = await this.accessToken();
      await this.uploadSingle(token, SYNC_INDEX_PATH, new TextEncoder().encode(text), {
        // Same guarded-write shape as the sync head: create only if absent,
        // otherwise only over the revision this device read.
        mode: baseRev === null ? "add" : { ".tag": "update", update: baseRev },
        autorename: false,
        mute: true,
        strict_conflict: true
      });
    });
  }

  private async downloadText(token: string, path: string): Promise<string | null> {
    const response = await fetch(`${DROPBOX_CONTENT_URL}/2/files/download`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Dropbox-API-Arg": serializeDropboxApiArg({ path })
      }
    });
    let bytes: Uint8Array;
    try {
      bytes = await ensureOkBinary(response, "read storage settings");
    } catch (e) {
      if (e instanceof CloudBackupError && e.kind === "not-found") return null;
      throw e;
    }
    return new TextDecoder().decode(bytes);
  }

  // Fails SAFE: any problem reading the account setting (old grant without the
  // read scope, missing file, network) prunes with the built-in default, which
  // only ever keeps more, never fewer.
  private async backupsPerProjectForPrune(token: string): Promise<number> {
    const auth = readAuth();
    if (!auth || !grantedScopes(auth).has("files.content.read")) return DEFAULT_BACKUPS_PER_PROJECT;
    try {
      const text = await this.downloadText(token, STORAGE_SETTINGS_PATH);
      const settings = text === null ? null : parseStorageSettings(text);
      return settings && isValidBackupsPerProject(settings.backupsPerProject)
        ? settings.backupsPerProject
        : DEFAULT_BACKUPS_PER_PROJECT;
    } catch {
      return DEFAULT_BACKUPS_PER_PROJECT;
    }
  }

  remotePathFor(projectId: string): string {
    return syncHeadPath(projectId);
  }

  readonly maxDownloadBytes = MAX_BACKUP_DOWNLOAD_BYTES;

  // Reading is a scope the first release never asked for, so a stored grant can
  // be complete for backup and still unable to list or download. Mirrors
  // createShareLink's gate: flip the sticky flag so every surface offers the
  // one-time Reconnect, and never spend a request that is certain to fail.
  // Sync gates on the same scope even for its metadata-only calls: a sync that
  // can write but never pull is not sync.
  private requireReadScope(purpose = "browse cloud backups"): void {
    const auth = readAuth();
    if (!auth) throw new CloudBackupError("reauth", "Dropbox is not connected.");
    if (!grantedScopes(auth).has("files.content.read")) {
      this.reauthorizationRequired = true;
      throw new CloudBackupError(
        "reauth",
        `Reconnect Dropbox once to ${purpose}.`
      );
    }
  }

  // A token rejected mid-flight (401) means the grant died between the refresh
  // and the call; make it stick so the UI stops presenting the browser as usable.
  private async withReauthTracking<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof CloudBackupError && error.kind === "reauth") {
        this.reauthorizationRequired = true;
      }
      throw error;
    }
  }

  // --- token lifecycle -----------------------------------------------------

  private async accessToken(): Promise<string> {
    const auth = readAuth();
    if (!auth) throw new CloudBackupError("reauth", "Dropbox is not connected.");
    if (Date.now() <= auth.expiresAt - DROPBOX_TOKEN_EXPIRY_SKEW_MS) {
      return auth.accessToken;
    }
    return this.refresh(auth);
  }

  private async refresh(auth: DropboxAuthRecord): Promise<string> {
    let response: Response;
    try {
      response = await fetch(DROPBOX_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: buildRefreshBody({
          refreshToken: auth.refreshToken,
          clientId: this.clientId
        })
      });
    } catch (error) {
      // A network error is transient — the token is probably still fine.
      throw new CloudBackupError(
        "transient",
        `Could not reach Dropbox to refresh access (${
          error instanceof Error ? error.message : "network error"
        }).`
      );
    }

    const body = (await response.json().catch(() => ({}))) as TokenResponse;
    if (!response.ok) {
      if (isReauthorizationFailure(response.status, body)) {
        // Revoked or evicted: keep the record so the UI can offer "Reconnect".
        this.reauthorizationRequired = true;
        throw new CloudBackupError(
          "reauth",
          "Dropbox access has expired. Reconnect to resume backups."
        );
      }
      throw new CloudBackupError(
        "transient",
        `Dropbox token refresh failed (${response.status}).`
      );
    }
    if (!body.access_token) {
      throw new CloudBackupError("transient", "Dropbox returned no access token.");
    }

    this.reauthorizationRequired = false;
    writeAuth({
      ...auth,
      accessToken: body.access_token,
      expiresAt: Date.now() + (body.expires_in ?? 0) * 1000,
      ...(body.scope ? { scope: body.scope } : {})
    });
    return body.access_token;
  }

  private async fetchAccountLabel(): Promise<void> {
    const auth = readAuth();
    if (!auth) return;
    const token = await this.accessToken();
    const response = await fetch(`${DROPBOX_API_URL}/2/users/get_current_account`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!response.ok) return;
    const body = (await response.json().catch(() => ({}))) as {
      account_id?: string;
      name?: { display_name?: string };
    };
    const label = body.name?.display_name;
    // The account id is captured here so cross-device sync can bind its
    // bookkeeping to the account rather than the (mutable, ambiguous) display
    // name without forcing a second reconnect later.
    const accountId = body.account_id;
    const current = readAuth();
    if (!current || (!label && !accountId)) return;
    writeAuth({
      ...current,
      ...(label ? { accountLabel: label } : {}),
      ...(accountId ? { accountId } : {})
    });
  }

  // --- upload paths --------------------------------------------------------

  private async uploadPackage(
    token: string,
    path: string,
    blob: Blob,
    commit: DropboxUploadCommit = BACKUP_UPLOAD_COMMIT
  ): Promise<DropboxUploadResult> {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return bytes.byteLength <= DROPBOX_SINGLE_UPLOAD_MAX_BYTES
      ? this.uploadSingle(token, path, bytes, commit)
      : this.uploadSession(token, path, bytes, commit);
  }

  private async uploadSingle(
    token: string,
    path: string,
    bytes: Uint8Array,
    commit: DropboxUploadCommit
  ): Promise<DropboxUploadResult> {
    return postContent<DropboxUploadResult>(
      token,
      "/2/files/upload",
      { path, ...commit },
      "upload the package",
      bytes
    );
  }

  private async uploadSession(
    token: string,
    path: string,
    bytes: Uint8Array,
    commit: DropboxUploadCommit
  ): Promise<DropboxUploadResult> {
    // start
    const firstChunk = bytes.subarray(0, DROPBOX_UPLOAD_CHUNK_BYTES);
    const startBody = await postContent<{ session_id: string }>(
      token,
      "/2/files/upload_session/start",
      { close: false },
      "start the upload",
      firstChunk
    );
    const sessionId = startBody.session_id;

    // append the middle chunks
    let offset = firstChunk.byteLength;
    while (offset < bytes.byteLength) {
      const chunk = bytes.subarray(offset, offset + DROPBOX_UPLOAD_CHUNK_BYTES);
      const isLast = offset + chunk.byteLength >= bytes.byteLength;
      if (isLast) break;
      await postContent(
        token,
        "/2/files/upload_session/append_v2",
        { cursor: { session_id: sessionId, offset }, close: false },
        "upload the backup",
        chunk
      );
      offset += chunk.byteLength;
    }

    // finish with the trailing chunk
    const lastChunk = bytes.subarray(offset);
    return postContent<DropboxUploadResult>(
      token,
      "/2/files/upload_session/finish",
      { cursor: { session_id: sessionId, offset }, commit: { path, ...commit } },
      "finish the upload",
      lastChunk
    );
  }

  // An upload session holding exactly `bytes`, closed so finish_batch_v2 can
  // commit it. Returns the session id.
  private async uploadClosedSession(token: string, bytes: Uint8Array): Promise<string> {
    const firstChunk = bytes.subarray(0, DROPBOX_UPLOAD_CHUNK_BYTES);
    const onlyChunk = firstChunk.byteLength === bytes.byteLength;
    const { session_id: sessionId } = await postContent<{ session_id: string }>(
      token,
      "/2/files/upload_session/start",
      { close: onlyChunk },
      "store an image",
      firstChunk
    );
    let offset = firstChunk.byteLength;
    while (offset < bytes.byteLength) {
      const chunk = bytes.subarray(offset, offset + DROPBOX_UPLOAD_CHUNK_BYTES);
      const isLast = offset + chunk.byteLength >= bytes.byteLength;
      await postContent(
        token,
        "/2/files/upload_session/append_v2",
        { cursor: { session_id: sessionId, offset }, close: isLast },
        "store an image",
        chunk
      );
      offset += chunk.byteLength;
    }
    return sessionId;
  }

  // --- retention -----------------------------------------------------------

  private async reconcileProjectFolder(
    token: string,
    projectId: string,
    projectTitle: string
  ): Promise<string> {
    const desiredPath = projectFolderPath(projectId, projectTitle);
    const desiredName = desiredPath.slice("/backups/".length);
    const entries = await this.listFolder(token, "/backups");
    const folders = entries.filter((entry) => entry[".tag"] === "folder");

    const existingDesired = folders.find(
      (entry) => entry.name.toLocaleLowerCase() === desiredName.toLocaleLowerCase()
    );
    // Dropbox does not support case-only renames. Use the existing display
    // spelling in that case; path lookup remains case-insensitive.
    if (existingDesired) return `/backups/${existingDesired.name}`;

    const existing = folders.find((entry) =>
      isProjectFolderName(entry.name, projectId)
    );
    if (!existing) return desiredPath;

    await postJson(
      token,
      "/2/files/move_v2",
      { from_path: `/backups/${existing.name}`, to_path: desiredPath, autorename: false },
      "rename the project backup folder"
    );
    return desiredPath;
  }

  private async pruneRetention(
    token: string,
    folderPath: string,
    keep: number
  ): Promise<void> {
    const entries = await this.listFolder(token, folderPath);
    const toDelete = selectBackupsToPrune(entries, keep);
    for (const path of toDelete) {
      // A prune delete failing (e.g. already gone) doesn't matter — swallow,
      // and keep pruning the rest.
      await postJson(token, "/2/files/delete_v2", { path }, "prune old backups").catch(
        () => {}
      );
    }
  }

  async deleteEmptyStorageFolders(paths: string[]): Promise<string[]> {
    for (const path of paths) {
      if (!isProjectStorageFolderPath(path)) {
        throw new Error(`Refusing to remove ${path}: not a project storage folder.`);
      }
    }
    if (paths.length === 0) return [];
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      const removed: string[] = [];
      for (const path of paths) {
        try {
          // A missing folder lists as [] (classify409), which is the goal state.
          const entries = await this.listFolder(token, path, { action: "check a folder" });
          if (entries.length > 0) continue;
          const response = await fetch(`${DROPBOX_API_URL}/2/files/delete_v2`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ path })
          });
          if (response.ok) {
            removed.push(path);
            continue;
          }
          const body = await response.json().catch(() => null);
          if (classifyApiError(response.status, body) === "not-found") removed.push(path);
        } catch {
          // Best-effort: an empty folder left behind is cosmetic.
        }
      }
      return removed;
    });
  }

  async deleteAllStorage(): Promise<
    Array<{ path: string; outcome: "deleted" | "failed"; errorKind?: CloudErrorKind }>
  > {
    this.requireReadScope(STORAGE_SCOPE_PURPOSE);
    return this.withReauthTracking(async () => {
      const token = await this.accessToken();
      const results: Array<{
        path: string;
        outcome: "deleted" | "failed";
        errorKind?: CloudErrorKind;
      }> = [];
      for (let i = 0; i < STORAGE_RESET_FOLDERS.length; i++) {
        const path = STORAGE_RESET_FOLDERS[i];
        let response: Response;
        try {
          response = await fetch(`${DROPBOX_API_URL}/2/files/delete_v2`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ path })
          });
        } catch {
          results.push({ path, outcome: "failed", errorKind: "transient" });
          continue;
        }
        if (response.ok) {
          results.push({ path, outcome: "deleted" });
          continue;
        }
        const body = await response.json().catch(() => null);
        const kind = classifyApiError(response.status, body);
        if (kind === "not-found") {
          // Never created (or already gone): the goal state.
          results.push({ path, outcome: "deleted" });
        } else if (kind === "reauth") {
          this.reauthorizationRequired = true;
          for (const rest of STORAGE_RESET_FOLDERS.slice(i)) {
            results.push({ path: rest, outcome: "failed", errorKind: "reauth" });
          }
          break;
        } else {
          results.push({ path, outcome: "failed", errorKind: kind });
        }
      }
      return results;
    });
  }

  private async listFolder(
    token: string,
    path: string,
    options: { recursive?: boolean; action?: string } = {}
  ): Promise<DropboxFileEntry[]> {
    const action = options.action ?? "list backups";
    const entries: DropboxFileEntry[] = [];
    // A missing folder (nothing uploaded yet, or all pruned) is genuinely an
    // empty listing; any other 409 is a real rejection and must surface as
    // one, or the browser renders a rejected request as "No cloud backups yet."
    let page = await postJson<DropboxListFolderPage | DropboxFileEntry[]>(
      token,
      "/2/files/list_folder",
      options.recursive ? { path, recursive: true } : { path },
      action,
      (response) => classify409<DropboxFileEntry[]>(response, action, [])
    );
    if (Array.isArray(page)) return page;
    entries.push(...page.entries);
    while (page.has_more) {
      page = await postJson<DropboxListFolderPage>(
        token,
        "/2/files/list_folder/continue",
        { cursor: page.cursor },
        action
      );
      entries.push(...page.entries);
    }
    return entries;
  }
}

// The reconnect reason shown when a stored grant predates the read scope and
// the user asked for sync rather than for the backup browser.
const SYNC_READ_SCOPE_PURPOSE = "sync projects across devices";
const STORAGE_SCOPE_PURPOSE = "manage Dropbox storage";

// Every folder this app writes at the app-folder root, in reset order: synced
// copies first, the images they reference after.
const STORAGE_RESET_FOLDERS = [
  SYNC_PROJECTS_FOLDER,
  "/shares",
  "/backups",
  BLOBS_FOLDER,
  "/settings"
] as const;

// Reject with a classified CloudBackupError on a non-2xx response; otherwise
// return the parsed JSON body. 429s carry Retry-After through the message.
async function ensureOk<T = unknown>(
  response: Response,
  action: string
): Promise<T> {
  if (response.ok) {
    return (await response.json().catch(() => ({}))) as T;
  }
  const body = await response.json().catch(() => null);
  throw classifiedError(response.status, body, action);
}

// The binary sibling of ensureOk for the content endpoints that answer with
// bytes. Content-endpoint errors arrive as plain text rather than JSON, and
// classifyApiError already reads a string body, so the two share one
// classification (and therefore one reauth/quota/not-found vocabulary).
async function ensureOkBinary(
  response: Response,
  action: string
): Promise<Uint8Array> {
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw classifiedError(response.status, text, action);
  }
  const declared = response.headers.get("Content-Length");
  if (declared !== null && Number(declared) > MAX_BACKUP_DOWNLOAD_BYTES) {
    throw oversizeError(action);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  // Content-Length is advisory (absent under chunked transfer), so the real
  // length is the one that decides.
  if (bytes.byteLength > MAX_BACKUP_DOWNLOAD_BYTES) throw oversizeError(action);
  return bytes;
}

function classifiedError(
  status: number,
  body: unknown,
  action: string
): CloudBackupError {
  const kind = classifyApiError(status, body);
  const detail =
    kind === "quota"
      ? "Your Dropbox is out of space."
      : kind === "rate-limit"
        ? "Dropbox is rate-limiting backups; will retry shortly."
        : kind === "reauth"
          ? "Dropbox access has expired. Reconnect to resume backups."
          : kind === "not-found"
            ? "That file is no longer in your Dropbox."
            : kind === "conflict"
              ? "The version in Dropbox has changed since this device last synced."
              : `Dropbox request failed (${status}).`;
  return new CloudBackupError(kind, `Could not ${action}: ${detail}`);
}

function finishBatchFailureError(entry: DropboxFinishBatchEntry): CloudBackupError {
  const detail = JSON.stringify(entry.failure ?? entry);
  if (detail.includes("insufficient_space")) {
    return new CloudBackupError("quota", "Could not store images: Your Dropbox is out of space.");
  }
  if (detail.includes("too_many_write_operations") || detail.includes("too_many_requests")) {
    return new CloudBackupError(
      "rate-limit",
      "Could not store images: Dropbox is rate-limiting backups; will retry shortly."
    );
  }
  if (detail.includes("conflict")) {
    return new CloudBackupError(
      "transient",
      "Could not store images: a stored image in Dropbox does not match its name."
    );
  }
  return new CloudBackupError("transient", "Could not store images: Dropbox rejected the upload.");
}

function oversizeError(action: string): CloudBackupError {
  return new CloudBackupError(
    "too-large",
    `Could not ${action}: that backup is larger than ${
      MAX_BACKUP_DOWNLOAD_BYTES / (1024 * 1024)
    } MB and cannot be opened here.`
  );
}

// Fold a recursive /backups listing into per-project folders. Depth is read
// from the entry path rather than trusted from the order Dropbox returns:
// /backups/<folder> is a project folder, /backups/<folder>/<file> its backup.
// Paths are lowercased by Dropbox, so the folder segment is the join key.
//
// A folder name that doesn't parse is NOT dropped if it actually holds
// backups. Folder naming was migrated once (bare project id → "<Title> —
// <id8>"), so pre-migration folders exist, and they'd be invisible exactly
// when a dead device makes them the only way back to that project. An
// unparseable folder therefore shows under its raw name; only one with no
// .sightlines file in it stays hidden (that is somebody else's folder, not a
// project).
function groupCloudProjects(entries: DropboxFileEntry[]): CloudProjectFolder[] {
  type Group = {
    folder: CloudProjectFolder;
    backups: CloudProjectBackup[];
    // False for a folder recovered by the fallback above: it earns its place
    // only by containing a backup.
    named: boolean;
  };
  const groups = new Map<string, Group>();

  for (const entry of entries) {
    if (entry[".tag"] !== "folder") continue;
    const segments = backupPathSegments(entry);
    if (segments.length !== 2) continue;
    const parsed = parseProjectFolderName(entry.name);
    groups.set(segments[1], {
      folder: {
        folderName: entry.name,
        title: parsed?.title ?? entry.name,
        // A bare project id IS the whole prefix, so `id.startsWith(prefix)`
        // becomes an exact match — a still-local project correctly gets "Save
        // a copy". Any other unparseable name yields "" (matches nothing, so
        // "Open"). Either way this only picks a label: the import pipeline
        // re-ids on collision, so a wrong guess costs a redundant copy.
        projectIdPrefix:
          parsed?.projectIdPrefix ?? (isBareProjectIdFolderName(entry.name) ? entry.name : ""),
        backupCount: 0,
        latestBackup: null
      },
      backups: [],
      named: parsed !== null
    });
  }

  for (const entry of entries) {
    if (entry[".tag"] === "folder") continue;
    if (!entry.name.toLocaleLowerCase().endsWith(".sightlines")) continue;
    const segments = backupPathSegments(entry);
    if (segments.length !== 3) continue;
    const group = groups.get(segments[1]);
    const path = entry.path_lower ?? entry.path_display;
    if (!group || !path) continue;
    group.backups.push({
      path,
      name: entry.name,
      serverModifiedIso: entry.server_modified ?? null,
      sizeBytes: typeof entry.size === "number" ? entry.size : null
    });
  }

  const folders: CloudProjectFolder[] = [];
  for (const group of groups.values()) {
    // An unnamed folder with nothing in it proves nothing; a properly named one
    // is a project whose backups were all pruned, and still belongs in the list.
    if (!group.named && group.backups.length === 0) continue;
    // ISO timestamps compare lexicographically; an entry without one sorts
    // last (its "" loses every comparison), so it is never mistaken for newest.
    group.backups.sort(
      (a, b) =>
        (b.serverModifiedIso ?? "").localeCompare(a.serverModifiedIso ?? "") ||
        a.name.localeCompare(b.name)
    );
    folders.push({
      ...group.folder,
      backupCount: group.backups.length,
      latestBackup: group.backups[0] ?? null
    });
  }

  // Most recently backed-up project first. A folder with no backups at all
  // trails every folder that has one, including one Dropbox gave no timestamp
  // for — "we don't know when" still outranks "there is nothing here".
  return folders.sort(
    (a, b) =>
      Number(b.latestBackup !== null) - Number(a.latestBackup !== null) ||
      (b.latestBackup?.serverModifiedIso ?? "").localeCompare(
        a.latestBackup?.serverModifiedIso ?? ""
      ) ||
      a.folderName.localeCompare(b.folderName)
  );
}

// Fold a recursive /projects listing into the canonical heads. Shape is read
// from the path, never trusted from listing order: only
// /projects/<project id>/current.sightlines is a head. The folder name must
// parse as a project id — sync writes the FULL id, so an unparseable folder is
// something this app did not write and its contents are not a project of ours
// to open. An entry Dropbox gave no rev for is skipped for the same reason a
// download without a rev fails: there would be nothing to base a write on.
function collectSyncHeads(entries: DropboxFileEntry[]): SyncHeadListing[] {
  const heads: SyncHeadListing[] = [];
  for (const entry of entries) {
    if (entry[".tag"] === "folder") continue;
    const path = entry.path_lower ?? entry.path_display;
    if (!path || !entry.rev) continue;
    const segments = path.toLocaleLowerCase().split("/").filter(Boolean);
    if (segments.length !== 3) continue;
    if (`/${segments[0]}` !== SYNC_PROJECTS_FOLDER) continue;
    if (segments[2] !== SYNC_HEAD_FILENAME) continue;
    if (!isBareProjectIdFolderName(segments[1])) continue;
    heads.push({
      projectId: segments[1],
      path,
      rev: entry.rev,
      serverModifiedIso: entry.server_modified ?? null,
      sizeBytes: typeof entry.size === "number" ? entry.size : null
    });
  }
  return heads;
}

function backupPathSegments(entry: DropboxFileEntry): string[] {
  const path = entry.path_lower ?? entry.path_display ?? "";
  return path.toLocaleLowerCase().split("/").filter(Boolean);
}

// Leave the callback URL for the app root without a reload, dropping the
// single-use ?code=&state= tail so a reload never re-runs the exchange or
// leaks the code into history.
function cleanRedirectParams(): void {
  window.history.replaceState(null, "", import.meta.env.BASE_URL || "/");
}

// Dedicated OAuth callback path: the authorization code is only ever delivered
// here, never to an arbitrary app URL. Dropbox requires the redirect_uri to
// match a registered URI byte-for-byte, so this must equal what's configured on
// the Dropbox app per origin (e.g. https://app.sightlines.art/auth/dropbox/callback).
// Both hosts serve the SPA for this path (worker single-page-application
// fallback; vercel.json rewrite).
export const DROPBOX_CALLBACK_PATH = "auth/dropbox/callback";

export function dropboxCallbackRedirectUri(): string {
  const base = import.meta.env.BASE_URL || "/";
  return window.location.origin + base + DROPBOX_CALLBACK_PATH;
}

export function isOnDropboxCallbackPath(): boolean {
  const base = import.meta.env.BASE_URL || "/";
  return window.location.pathname === base + DROPBOX_CALLBACK_PATH;
}

// Build the Dropbox provider, or null when no client id is configured — the
// whole feature is then inert and the UI hides it.
export function createDropboxProvider(): DropboxCloudBackupProvider | null {
  const clientId = import.meta.env.VITE_DROPBOX_CLIENT_ID;
  if (!clientId) return null;
  return new DropboxCloudBackupProvider({
    clientId,
    redirectUri: dropboxCallbackRedirectUri()
  });
}

// Re-export so consumers importing the provider also get the base64 helper used
// in tests without reaching into dropboxAuth.
export { base64UrlEncode };
