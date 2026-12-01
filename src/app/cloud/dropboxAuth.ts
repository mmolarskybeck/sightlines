// Pure, browser-crypto helpers for the Dropbox provider — extracted so the
// PKCE math, path construction, retention selection, and error classification
// can be unit-tested without a live fetch or DOM. dropbox.ts wires these to
// localStorage/sessionStorage/fetch and the redirect.
//
// The flows here mirror the verified Phase 0 spike (public/dropbox-spike.html):
// full-page PKCE redirect with token_access_type=offline, refresh via a direct
// POST carrying only client_id (no secret).

import { sha256Hex } from "../../domain/assets/sha256";
import type { CloudErrorKind } from "./provider";

export const DROPBOX_AUTHORIZE_URL = "https://www.dropbox.com/oauth2/authorize";
export const DROPBOX_TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
export const DROPBOX_API_URL = "https://api.dropboxapi.com";
export const DROPBOX_CONTENT_URL = "https://content.dropboxapi.com";

// account_info.read (display name + account id), files.content.write (upload),
// files.metadata.read (list for retention and for the cloud project browser),
// sharing.write (create a view-only link for a snapshot), files.content.read
// (download a backup's bytes — the cloud project browser / restore path).
// files.content.read arrived after the first release, so a stored grant can be
// missing it; startConnect() forces one re-approval in that case.
export const DROPBOX_SCOPES =
  "account_info.read files.content.write files.metadata.read sharing.write files.content.read";

// Retention: keep this many newest backups per project; older ones are pruned.
export const CLOUD_BACKUPS_PER_PROJECT = 5;

// Dropbox's single-shot /files/upload tops out at 150 MB; stay comfortably
// under it and switch to a chunked upload session past this size.
export const DROPBOX_SINGLE_UPLOAD_MAX_BYTES = 140 * 1024 * 1024;
// ~8 MB append chunks for the upload-session path.
export const DROPBOX_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

// Refuse to buffer a download larger than this. Mirrors the share-relay cap in
// fetchDropboxShare.ts: a package is read whole into memory, so an implausible
// file must fail before it exhausts the tab.
export const MAX_BACKUP_DOWNLOAD_BYTES = 256 * 1024 * 1024;

// Refresh an access token this long before it actually expires, so an in-flight
// request never races the boundary.
export const DROPBOX_TOKEN_EXPIRY_SKEW_MS = 30_000;

export const DROPBOX_AUTH_STORAGE_KEY = "sightlines:dropboxAuth";
export const DROPBOX_PKCE_VERIFIER_KEY = "sightlines:dropboxPkceVerifier";
export const DROPBOX_PKCE_STATE_KEY = "sightlines:dropboxPkceState";

// Fetch requires request-header values to be byte strings. JSON permits every
// Unicode code point, so escape non-ASCII UTF-16 code units before putting a
// Dropbox argument in the Dropbox-API-Arg header. Dropbox's JSON parser turns
// the escapes back into the original path (including surrogate pairs).
export function serializeDropboxApiArg(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (character) =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

// The stored auth record. accessToken/expiresAt are a refreshable cache; the
// refreshToken is the durable credential. accountLabel is the linked account's
// display name (best-effort; null until fetched). accountId is Dropbox's stable
// account identifier — records written before it was captured omit it, so every
// reader must tolerate its absence.
export type DropboxAuthRecord = {
  refreshToken: string;
  accessToken: string;
  expiresAt: number;
  accountLabel: string | null;
  accountId?: string;
  scope?: string;
};

// Base64url without padding, per RFC 7636.
export function base64UrlEncode(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// A high-entropy PKCE verifier / state value.
export function generateRandomString(byteLength = 48): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

// S256 code challenge for a verifier.
export async function computeS256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  return base64UrlEncode(digest);
}

// The authorize URL for the redirect. redirect_uri here must be byte-identical
// to the one sent at token exchange (Dropbox enforces this).
export function buildAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  forceReapprove?: boolean;
}): string {
  const url = new URL(DROPBOX_AUTHORIZE_URL);
  const searchParams = new URLSearchParams({
    client_id: params.clientId,
    response_type: "code",
    redirect_uri: params.redirectUri,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
    token_access_type: "offline",
    scope: DROPBOX_SCOPES,
    state: params.state
  });
  if (params.forceReapprove) {
    // Dropbox otherwise skips the approval screen for an already-linked app,
    // which can return the old grant when Sightlines adds a new scope.
    searchParams.set("force_reapprove", "true");
    // This parameter is valid only for an existing grant. The caller enables
    // it only when a local auth record proves this is a reconnect/upgrade.
    searchParams.set("include_granted_scopes", "user");
  }
  url.search = searchParams.toString();
  return url.toString();
}

// x-www-form-urlencoded bodies for the two token grants. No client secret ever
// leaves the browser — PKCE + client_id is the whole credential.
export function buildAuthorizationCodeBody(params: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
}): URLSearchParams {
  return new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier
  });
}

export function buildRefreshBody(params: {
  refreshToken: string;
  clientId: string;
}): URLSearchParams {
  return new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: params.refreshToken,
    client_id: params.clientId
  });
}

// A refresh failing with an invalid_grant (or a 400/401 carrying it) means the
// refresh token is revoked or evicted — the user must relink. Anything else
// (network blip, 5xx, 429) is transient: keep the record and retry later.
export function isReauthorizationFailure(
  status: number,
  body: unknown
): boolean {
  if (status !== 400 && status !== 401) return false;
  const error =
    body && typeof body === "object"
      ? (body as { error?: unknown }).error
      : undefined;
  return error === "invalid_grant";
}

// Classify an API/content-endpoint failure. 401 → the access token was rejected
// mid-flight despite a fresh refresh, treat as reauth. 429 → back off (respect
// Retry-After); surfaced as transient so a cycle failure never hard-fails the
// user. insufficient_space anywhere in the error payload → quota. A 409 naming
// not_found → the file is gone, which is a terminal answer, not something to
// retry. A 409 naming conflict → a rev-conditional write lost the race, which
// sync must read as "the remote moved on", never as a retryable blip.
// Everything else (5xx, offline, malformed) → transient.
export function classifyApiError(status: number, body: unknown): CloudErrorKind {
  if (status === 401) return "reauth";
  if (status === 429) return "rate-limit";
  const text =
    typeof body === "string" ? body : body != null ? JSON.stringify(body) : "";
  if (text.includes("insufficient_space")) return "quota";
  // Dropbox reports every endpoint-level error as 409; the summary carries the
  // meaning. Content endpoints send it as bare text, JSON endpoints as
  // error_summary — matching on the substring covers both.
  if (status === 409 && text.includes("not_found")) return "not-found";
  // Order matters: a conditional write against a path that has been deleted
  // reports not_found, and that is a missing head (needs review), not a write
  // conflict. Only a summary that has nothing to say about not_found and does
  // say conflict (path/conflict/file) is a lost race.
  if (status === 409 && text.includes("conflict")) return "conflict";
  if (
    body &&
    typeof body === "object" &&
    isReauthorizationFailure(status, body)
  ) {
    return "reauth";
  }
  return "transient";
}

// File metadata a content endpoint returns in the Dropbox-API-Result response
// header (JSON). The download route carries the file's `rev` only here, and
// sync lineage IS the rev — so the parser is total: an absent, non-JSON, or
// non-object header answers null and the caller decides what a missing rev
// means, rather than a parse throwing mid-download.
export function parseDropboxApiResultHeader(
  headerValue: string | null
): { rev?: string; server_modified?: string } | null {
  if (!headerValue) return null;
  try {
    const parsed = JSON.parse(headerValue) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as { rev?: unknown; server_modified?: unknown };
    return {
      ...(typeof record.rev === "string" ? { rev: record.rev } : {}),
      ...(typeof record.server_modified === "string"
        ? { server_modified: record.server_modified }
        : {})
    };
  } catch {
    return null;
  }
}

// Parse a Retry-After header (seconds or HTTP-date) into milliseconds, or null.
export function parseRetryAfterMs(
  headerValue: string | null,
  now = Date.now()
): number | null {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - now);
  return null;
}

// --- path construction ----------------------------------------------------

// Dropbox path components can't contain / \ : ? * " < > | and shouldn't carry
// control chars; collapse runs of the disallowed set (and whitespace) to single
// spaces, trim, and fall back to a stable default so the filename is never empty.
export function sanitizeDropboxTitle(title: string): string {
  const cleaned = title
    .replace(/[/\\:?*"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : "Untitled";
}

// A filesystem-safe timestamp: ISO with the ":" and "." (illegal in Dropbox
// paths) swapped for "-", and the trailing "Z" kept. e.g.
// 2026-07-19T14:30:05.123Z → 2026-07-19T14-30-05-123Z.
export function filesystemSafeTimestamp(iso: string): string {
  return iso.replace(/[:.]/g, "-");
}

const PROJECT_FOLDER_ID_LENGTH = 8;
const PROJECT_FOLDER_SEPARATOR = " — ";

export function projectFolderSuffix(projectId: string): string {
  return projectId.slice(0, PROJECT_FOLDER_ID_LENGTH);
}

export function projectFolderName(projectId: string, projectTitle: string): string {
  return `${sanitizeDropboxTitle(projectTitle)}${PROJECT_FOLDER_SEPARATOR}${projectFolderSuffix(projectId)}`;
}

// The backup file path uses a readable project title plus a short stable id.
// The id prevents same-title projects from colliding; the provider reconciles
// this folder when a project is renamed so retention stays in one place.
// App-folder access roots all of this under /Apps/Sightlines.
export function buildBackupPath(input: {
  projectId: string;
  projectTitle: string;
  timestampIso: string;
}): string {
  return `${projectFolderPath(input.projectId, input.projectTitle)}/${buildBackupFilename(input.projectTitle, input.timestampIso)}`;
}

export function buildBackupFilename(
  projectTitle: string,
  timestampIso: string
): string {
  const title = sanitizeDropboxTitle(projectTitle);
  const stamp = filesystemSafeTimestamp(timestampIso);
  return `${title} ${stamp}.sightlines`;
}

export function buildSharePath(input: {
  projectId: string;
  projectTitle: string;
  timestampIso: string;
}): string {
  const folder = projectFolderName(input.projectId, input.projectTitle);
  return `/shares/${folder}/${buildBackupFilename(input.projectTitle, input.timestampIso)}`;
}

export function projectFolderPath(projectId: string, projectTitle: string): string {
  return `/backups/${projectFolderName(projectId, projectTitle)}`;
}

// The canonical synced copy of a project — one file per project, a third
// concept alongside /backups (immutable history) and /shares (frozen handoff).
// The path carries the FULL project id and never the title: sync identity has
// to survive a rename, and the 8-char folder suffix stays a backup-folder
// concern. Project ids are UUIDs, so no sanitization applies, but nothing here
// depends on that — any id yields exactly one path.
export const SYNC_PROJECTS_FOLDER = "/projects";
export const SYNC_HEAD_FILENAME = "current.sightlines";

export function syncHeadPath(projectId: string): string {
  return `${SYNC_PROJECTS_FOLDER}/${projectId}/${SYNC_HEAD_FILENAME}`;
}

// The synced-project index (src/app/cloud/syncIndex.ts): a display cache of
// titles and counts. One level deep, so head listings never mistake it for a
// project folder.
export const SYNC_INDEX_PATH = `${SYNC_PROJECTS_FOLDER}/index.json`;

export function isProjectFolderName(name: string, projectId: string): boolean {
  return (
    name === projectId ||
    name.endsWith(`${PROJECT_FOLDER_SEPARATOR}${projectFolderSuffix(projectId)}`)
  );
}

// Invert projectFolderName for the cloud project browser, which sees folder
// names without knowing any project id. The separator can legitimately occur
// inside a title ("A — B — abc12345"), so the id suffix is always the segment
// after the LAST separator. Legacy folders named with the bare project id carry
// no title, so this returns null for them — but the LISTING no longer drops
// them: groupCloudProjects falls back to the raw folder name for any folder
// that actually contains backups (a pre-migration folder can be the only way
// back to a project whose device is gone).
//
// The recovered projectIdPrefix is a display hint, never proof of identity
// (see CloudProjectFolder in provider.ts).
export function parseProjectFolderName(
  name: string
): { title: string; projectIdPrefix: string } | null {
  const separatorIndex = name.lastIndexOf(PROJECT_FOLDER_SEPARATOR);
  if (separatorIndex <= 0) return null;
  const title = name.slice(0, separatorIndex);
  const projectIdPrefix = name.slice(separatorIndex + PROJECT_FOLDER_SEPARATOR.length);
  if (
    projectIdPrefix.length === 0 ||
    projectIdPrefix.length > PROJECT_FOLDER_ID_LENGTH ||
    /\s/.test(projectIdPrefix)
  ) {
    return null;
  }
  return { title, projectIdPrefix };
}

// Whether a folder name is plausibly a bare project id — the pre-migration
// naming, which is exactly what newId() produces (a v4 UUID). Used only to
// decide whether an unparseable folder's raw name can serve as its
// projectIdPrefix; a full id makes the browser's `id.startsWith(prefix)` test
// an exact match rather than an 8-char guess.
export function isBareProjectIdFolderName(name: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name);
}

// A minimal entry from list_folder: what retention needs, plus the fields the
// cloud project browser shows or hands back to a download.
export type DropboxFileEntry = {
  ".tag"?: string;
  name: string;
  id?: string;
  rev?: string;
  size?: number;
  path_lower?: string;
  path_display?: string;
  server_modified?: string;
};

// Given a folder's file entries and a keep count, return the paths to delete —
// the oldest beyond the newest `keep`. Pure so pagination + prune can be tested
// without a live folder. Sorts by server_modified (ISO) so string order is time
// order; ties break by name for determinism.
export function selectBackupsToPrune(
  entries: DropboxFileEntry[],
  keep: number = CLOUD_BACKUPS_PER_PROJECT
): string[] {
  const files = entries
    .filter((entry) => entry[".tag"] !== "folder" && entry.path_lower)
    .sort((a, b) => {
      const byTime = (a.server_modified ?? "").localeCompare(b.server_modified ?? "");
      return byTime !== 0 ? byTime : a.name.localeCompare(b.name);
    });
  if (files.length <= keep) return [];
  return files.slice(0, files.length - keep).map((entry) => entry.path_lower!);
}

// --- account-wide image store (docs/dropbox-storage-plan.md phase 3) -------
export const BLOBS_FOLDER = "/blobs";
// Dropbox content_hash block size.
export const DROPBOX_CONTENT_HASH_BLOCK_BYTES = 4 * 1024 * 1024;
// upload_session/finish_batch_v2 accepts at most 1000 entries per call.
export const DROPBOX_FINISH_BATCH_MAX_ENTRIES = 1000;
export const BLOB_UPLOAD_CONCURRENCY = 4;

export function isBlobHash(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

// The only way a blob path is built: from a validated hash, never from a
// caller-supplied path string.
export function blobPath(sha256: string): string {
  if (!isBlobHash(sha256)) throw new RangeError("invalid blob hash");
  return `${BLOBS_FOLDER}/${sha256}`;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// Dropbox's content_hash: SHA-256 of each 4 MB block, digests concatenated,
// SHA-256 of that, lowercase hex.
export async function dropboxContentHash(bytes: Uint8Array): Promise<string> {
  const digests: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += DROPBOX_CONTENT_HASH_BLOCK_BYTES) {
    const block = bytes.slice(offset, offset + DROPBOX_CONTENT_HASH_BLOCK_BYTES);
    digests.push(hexToBytes(await sha256Hex(block.buffer)));
  }
  const joined = new Uint8Array(digests.length * 32);
  digests.forEach((digest, index) => joined.set(digest, index * 32));
  return sha256Hex(joined.buffer);
}
