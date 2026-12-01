import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CloudBackupError,
  DROPBOX_CALLBACK_PATH,
  DropboxCloudBackupProvider
} from "./dropbox";
import {
  DROPBOX_AUTH_STORAGE_KEY,
  DROPBOX_PKCE_STATE_KEY,
  DROPBOX_PKCE_VERIFIER_KEY,
  DROPBOX_SCOPES,
  dropboxContentHash,
  MAX_BACKUP_DOWNLOAD_BYTES,
  type DropboxAuthRecord
} from "./dropboxAuth";

// The scope set before the cloud project browser existed: enough to back up and
// share, blind to reading anything back down.
const LEGACY_SCOPES =
  "account_info.read files.content.write files.metadata.read sharing.write";

function seedAuth(overrides: Partial<DropboxAuthRecord> = {}): void {
  const record: DropboxAuthRecord = {
    refreshToken: "refresh-token",
    accessToken: "access-token",
    expiresAt: Date.now() + 3_600_000,
    accountLabel: "Ada Curator",
    scope: DROPBOX_SCOPES,
    ...overrides
  };
  window.localStorage.setItem(DROPBOX_AUTH_STORAGE_KEY, JSON.stringify(record));
}

function readStoredAuth(): DropboxAuthRecord | null {
  const raw = window.localStorage.getItem(DROPBOX_AUTH_STORAGE_KEY);
  return raw ? (JSON.parse(raw) as DropboxAuthRecord) : null;
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers }
  });
}

function makeProvider(): DropboxCloudBackupProvider {
  return new DropboxCloudBackupProvider({
    clientId: "client-abc",
    redirectUri: "https://app.sightlines.art/"
  });
}

// jsdom's Blob has no arrayBuffer(); provide a minimal blob-like the provider
// can read bytes from.
function fakeBlob(bytes: Uint8Array): Blob {
  return {
    size: bytes.byteLength,
    type: "application/octet-stream",
    arrayBuffer: async () => bytes.buffer.slice(0) as ArrayBuffer
  } as unknown as Blob;
}

function smallBackupInput() {
  return {
    projectId: "proj-1",
    projectTitle: "Winter Show",
    blob: fakeBlob(new Uint8Array([1, 2, 3, 4])),
    timestampIso: "2026-07-19T14:30:05.000Z"
  };
}

describe("DropboxCloudBackupProvider", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("token refresh", () => {
    it("refreshes an expired access token with client_id only, then uploads", async () => {
      seedAuth({ expiresAt: Date.now() - 1000, accessToken: "stale" });
      const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.includes("/oauth2/token")) {
          return jsonResponse(200, { access_token: "fresh-token", expires_in: 14400 });
        }
        if (url.includes("/files/upload")) return jsonResponse(200, { path_display: "/x" });
        if (url.includes("/files/list_folder")) return jsonResponse(200, { entries: [], has_more: false });
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      await makeProvider().uploadBackup(smallBackupInput());

      const tokenCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/oauth2/token"));
      expect(tokenCall).toBeTruthy();
      const body = tokenCall![1]!.body as URLSearchParams;
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("client_id")).toBe("client-abc");
      // The refreshed token is persisted.
      expect(readStoredAuth()?.accessToken).toBe("fresh-token");
    });

    it("marks reauthorization-required on invalid_grant and keeps the record", async () => {
      seedAuth({ expiresAt: Date.now() - 1000 });
      const provider = makeProvider();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse(400, { error: "invalid_grant" }))
      );

      await expect(provider.uploadBackup(smallBackupInput())).rejects.toMatchObject({
        kind: "reauth"
      });
      expect(provider.getStatus()).toBe("reauthorization-required");
      // The (now useless) record is kept so the UI can offer "Reconnect".
      expect(readStoredAuth()).not.toBeNull();
    });

    it("treats a network error on refresh as transient, not reauth", async () => {
      seedAuth({ expiresAt: Date.now() - 1000 });
      const provider = makeProvider();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new TypeError("Failed to fetch");
        })
      );

      await expect(provider.uploadBackup(smallBackupInput())).rejects.toMatchObject({
        kind: "transient"
      });
      // A transient failure must NOT flip status to reauth.
      expect(provider.getStatus()).toBe("connected");
    });
  });

  describe("upload path + single upload", () => {
    it("uploads to a readable project folder with the title + timestamp filename", async () => {
      seedAuth();
      const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.includes("/files/upload")) return jsonResponse(200, { path_display: "/x" });
        if (url.includes("/files/list_folder")) return jsonResponse(200, { entries: [], has_more: false });
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      await makeProvider().uploadBackup(smallBackupInput());

      const uploadCall = fetchMock.mock.calls.find(([url]) =>
        String(url).includes("/files/upload")
      );
      expect(uploadCall).toBeTruthy();
      const header = (uploadCall![1]!.headers as Record<string, string>)[
        "Dropbox-API-Arg"
      ];
      expect(header).not.toMatch(/[^\x20-\x7e]/);
      const arg = JSON.parse(header);
      expect(arg.path).toBe(
        "/backups/Winter Show — proj-1/Winter Show 2026-07-19T14-30-05-000Z.sightlines"
      );
      expect(arg.mode).toBe("add");
    });

    it("migrates a legacy project-id folder before uploading", async () => {
      seedAuth();
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/files/list_folder")) {
          const path = JSON.parse(String(init?.body)).path;
          if (path === "/backups") {
            return jsonResponse(200, {
              entries: [{ ".tag": "folder", name: "proj-1" }],
              has_more: false
            });
          }
          return jsonResponse(200, { entries: [], has_more: false });
        }
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      await makeProvider().uploadBackup(smallBackupInput());

      const moveCall = fetchMock.mock.calls.find(([url]) =>
        String(url).includes("/files/move_v2")
      );
      expect(JSON.parse(String(moveCall?.[1]?.body))).toEqual({
        from_path: "/backups/proj-1",
        to_path: "/backups/Winter Show — proj-1",
        autorename: false
      });
    });

    it("renames an existing readable folder when the project title changes", async () => {
      seedAuth();
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/files/list_folder")) {
          const path = JSON.parse(String(init?.body)).path;
          if (path === "/backups") {
            return jsonResponse(200, {
              entries: [{ ".tag": "folder", name: "Old Name — proj-1" }],
              has_more: false
            });
          }
          return jsonResponse(200, { entries: [], has_more: false });
        }
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      await makeProvider().uploadBackup(smallBackupInput());

      const moveCall = fetchMock.mock.calls.find(([url]) =>
        String(url).includes("/files/move_v2")
      );
      expect(JSON.parse(String(moveCall?.[1]?.body))).toMatchObject({
        from_path: "/backups/Old Name — proj-1",
        to_path: "/backups/Winter Show — proj-1"
      });
    });
  });

  describe("retention", () => {
    it("paginates list_folder and deletes the oldest beyond the cap", async () => {
      seedAuth();
      const page1 = {
        entries: Array.from({ length: 4 }, (_, i) => ({
          ".tag": "file",
          name: `b${i}.sightlines`,
          path_lower: `/backups/proj-1/b${i}.sightlines`,
          server_modified: `2026-07-1${i}T00:00:00Z`
        })),
        has_more: true,
        cursor: "CURSOR"
      };
      const page2 = {
        entries: Array.from({ length: 2 }, (_, i) => ({
          ".tag": "file",
          name: `b${i + 4}.sightlines`,
          path_lower: `/backups/proj-1/b${i + 4}.sightlines`,
          server_modified: `2026-07-2${i}T00:00:00Z`
        })),
        has_more: false,
        cursor: "CURSOR2"
      };
      const deleteCalls: string[] = [];
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/files/upload")) return jsonResponse(200, {});
        if (url.endsWith("/files/list_folder")) return jsonResponse(200, page1);
        if (url.includes("/files/list_folder/continue")) return jsonResponse(200, page2);
        if (url.includes("/files/delete_v2")) {
          deleteCalls.push(JSON.parse(String(init?.body)).path);
          return jsonResponse(200, {});
        }
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      await makeProvider().uploadBackup(smallBackupInput());

      // 6 files, keep 5, prune the single oldest (b0).
      expect(deleteCalls).toEqual(["/backups/proj-1/b0.sightlines"]);
    });

    it("counts the upload as success even if pruning fails", async () => {
      seedAuth();
      const fetchMock = vi.fn(async (url: string) => {
        if (url.includes("/files/upload")) return jsonResponse(200, {});
        if (url.endsWith("/files/list_folder")) {
          return jsonResponse(200, {
            entries: Array.from({ length: 6 }, (_, i) => ({
              ".tag": "file",
              name: `b${i}.sightlines`,
              path_lower: `/backups/proj-1/b${i}.sightlines`,
              server_modified: `2026-07-0${i}T00:00:00Z`
            })),
            has_more: false
          });
        }
        if (url.includes("/files/delete_v2")) return jsonResponse(500, { error: "boom" });
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      // A prune failure must not reject the backup.
      await expect(makeProvider().uploadBackup(smallBackupInput())).resolves.toBeUndefined();
    });
  });

  describe("share links", () => {
    it("requires one reconnect when the stored token predates the sharing scope", async () => {
      seedAuth({ scope: "account_info.read files.content.write files.metadata.read" });
      const provider = makeProvider();
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      await expect(provider.createShareLink(smallBackupInput())).rejects.toMatchObject({
        kind: "reauth",
        message: "Reconnect Dropbox once to enable project sharing."
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(provider.getStatus()).toBe("reauthorization-required");
    });

    it("uploads a durable snapshot under shares and creates a public file link", async () => {
      seedAuth({
        scope: "account_info.read files.content.write files.metadata.read sharing.write"
      });
      let uploadedPath = "";
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/files/upload")) {
          const header = (init?.headers as Record<string, string>)["Dropbox-API-Arg"];
          uploadedPath = JSON.parse(header).path;
          return jsonResponse(200, { path_display: uploadedPath });
        }
        if (url.includes("/sharing/create_shared_link_with_settings")) {
          return jsonResponse(200, {
            url: "https://www.dropbox.com/scl/fi/token/project.sightlines?rlkey=test&dl=0"
          });
        }
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      await expect(makeProvider().createShareLink(smallBackupInput())).resolves.toBe(
        "https://www.dropbox.com/scl/fi/token/project.sightlines?rlkey=test&dl=0"
      );
      expect(uploadedPath).toBe(
        "/shares/Winter Show — proj-1/Winter Show 2026-07-19T14-30-05-000Z.sightlines"
      );
      const shareCall = fetchMock.mock.calls.find(([url]) =>
        String(url).includes("/sharing/create_shared_link_with_settings")
      );
      expect(JSON.parse(String(shareCall?.[1]?.body))).toEqual({
        path: uploadedPath,
        settings: { requested_visibility: "public" }
      });
    });
  });

  describe("scope upgrades", () => {
    // window.location.assign is jsdom's unimplemented navigation; replace the
    // whole location object so startConnect's redirect is observable.
    function captureRedirect(): { url: () => URL } {
      const assign = vi.fn();
      vi.stubGlobal("location", {
        ...window.location,
        origin: window.location.origin,
        assign
      });
      return { url: () => new URL(String(assign.mock.calls[0]?.[0])) };
    }

    it("forces reapproval when a stored grant is missing any current scope", async () => {
      seedAuth({ scope: LEGACY_SCOPES });
      const redirect = captureRedirect();

      await makeProvider().startConnect();

      // Dropbox would otherwise skip the approval screen and hand back the old,
      // read-less grant.
      expect(redirect.url().searchParams.get("force_reapprove")).toBe("true");
      expect(redirect.url().searchParams.get("scope")).toContain(
        "files.content.read"
      );
    });

    it("does not force reapproval when the stored grant covers every scope", async () => {
      seedAuth({ scope: DROPBOX_SCOPES });
      const redirect = captureRedirect();

      await makeProvider().startConnect();

      expect(redirect.url().searchParams.get("force_reapprove")).toBeNull();
    });
  });

  describe("account identity", () => {
    afterEach(() => {
      window.sessionStorage.clear();
      window.history.replaceState(null, "", "/");
    });

    it("stores the Dropbox account id alongside the display name", async () => {
      window.sessionStorage.setItem(DROPBOX_PKCE_STATE_KEY, "state-1");
      window.sessionStorage.setItem(DROPBOX_PKCE_VERIFIER_KEY, "verifier-1");
      window.history.replaceState(
        null,
        "",
        `/${DROPBOX_CALLBACK_PATH}?code=code-1&state=state-1`
      );
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(
            jsonResponse(200, {
              access_token: "new-access",
              refresh_token: "new-refresh",
              expires_in: 14400
            })
          )
          .mockResolvedValueOnce(
            jsonResponse(200, {
              account_id: "dbid:AAA-account",
              name: { display_name: "Ada Curator" }
            })
          )
      );

      await makeProvider().completeConnect();

      expect(readStoredAuth()?.accountId).toBe("dbid:AAA-account");
      expect(readStoredAuth()?.accountLabel).toBe("Ada Curator");
    });

    it("reads a stored record written before account ids were captured", () => {
      seedAuth();
      expect(readStoredAuth()?.accountId).toBeUndefined();
      expect(makeProvider().getStatus()).toBe("connected");
      expect(makeProvider().accountLabel()).toBe("Ada Curator");
    });
  });

  describe("listCloudProjects", () => {
    function folder(name: string) {
      return {
        ".tag": "folder",
        name,
        path_lower: `/backups/${name.toLocaleLowerCase()}`,
        path_display: `/backups/${name}`
      };
    }
    function file(folderName: string, name: string, modified: string | null, size = 1024) {
      return {
        ".tag": "file",
        name,
        id: `id:${name}`,
        rev: "0123456789abcdef",
        size,
        path_lower: `/backups/${folderName.toLocaleLowerCase()}/${name.toLocaleLowerCase()}`,
        path_display: `/backups/${folderName}/${name}`,
        ...(modified ? { server_modified: modified } : {})
      };
    }

    it("groups a recursive listing into project folders with their newest backup", async () => {
      seedAuth();
      const page1 = {
        entries: [
          folder("Winter Show — abc12345"),
          folder("Spring Show — def67890"),
          // No id suffix AND nothing that could be a backup inside it: not a
          // project folder under any reading.
          folder("Scratch Notes"),
          file("Winter Show — abc12345", "Winter Show A.sightlines", "2026-07-01T00:00:00Z")
        ],
        has_more: true,
        cursor: "CURSOR"
      };
      const page2 = {
        entries: [
          file("Winter Show — abc12345", "Winter Show B.sightlines", "2026-08-01T00:00:00Z", 4096),
          // A stray non-package file is not a backup.
          file("Winter Show — abc12345", "notes.txt", "2026-09-01T00:00:00Z"),
          file("Spring Show — def67890", "Spring Show A.sightlines", "2026-06-01T00:00:00Z"),
          file("Scratch Notes", "loose.txt", "2026-12-01T00:00:00Z")
        ],
        has_more: false
      };
      const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.endsWith("/files/list_folder")) return jsonResponse(200, page1);
        if (url.includes("/files/list_folder/continue")) return jsonResponse(200, page2);
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      const projects = await makeProvider().listCloudProjects();

      const listCall = fetchMock.mock.calls.find(([url]) =>
        String(url).endsWith("/files/list_folder")
      );
      expect(JSON.parse(String(listCall?.[1]?.body))).toEqual({
        path: "/backups",
        recursive: true
      });
      // Newest backup first; a folder holding no backup is dropped entirely.
      expect(projects.map((project) => project.folderName)).toEqual([
        "Winter Show — abc12345",
        "Spring Show — def67890"
      ]);
      expect(projects[0]).toMatchObject({
        title: "Winter Show",
        projectIdPrefix: "abc12345",
        backupCount: 2
      });
      expect(projects[0].latestBackup).toEqual({
        path: "/backups/winter show — abc12345/winter show b.sightlines",
        name: "Winter Show B.sightlines",
        serverModifiedIso: "2026-08-01T00:00:00Z",
        sizeBytes: 4096
      });
    });

    it("sorts a folder with no backups last and tolerates a missing timestamp", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.endsWith("/files/list_folder")) {
            return jsonResponse(200, {
              entries: [
                folder("Empty Show — 11111111"),
                folder("Undated Show — 22222222"),
                folder("Dated Show — 33333333"),
                file("Undated Show — 22222222", "u.sightlines", null),
                file("Dated Show — 33333333", "d.sightlines", "2026-05-01T00:00:00Z")
              ],
              has_more: false
            });
          }
          return jsonResponse(200, {});
        })
      );

      const projects = await makeProvider().listCloudProjects();

      expect(projects.map((project) => project.projectIdPrefix)).toEqual([
        "33333333",
        "22222222",
        "11111111"
      ]);
      expect(projects[1].latestBackup?.serverModifiedIso).toBeNull();
      expect(projects[2].latestBackup).toBeNull();
      expect(projects[2].backupCount).toBe(0);
    });

    // Folder naming was migrated once (bare project id → "<Title> — <id8>"),
    // so pre-migration folders can still hold the only copy of a project whose
    // device is gone. They must be listable, not silently skipped.
    it("lists a legacy folder named with the bare project id under its raw name", async () => {
      seedAuth();
      const legacyId = "8f14e45f-ceea-467a-9a1e-2b4c0b2f9d31";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.endsWith("/files/list_folder")) {
            return jsonResponse(200, {
              entries: [
                folder(legacyId),
                file(legacyId, "Winter Show 2026-05-01.sightlines", "2026-05-01T00:00:00Z")
              ],
              has_more: false
            });
          }
          return jsonResponse(200, {});
        })
      );

      const projects = await makeProvider().listCloudProjects();

      expect(projects).toHaveLength(1);
      expect(projects[0]).toMatchObject({
        folderName: legacyId,
        title: legacyId,
        // The whole id, so the browser's startsWith test is an exact match and
        // a project still on this device correctly offers "Save a copy".
        projectIdPrefix: legacyId,
        backupCount: 1
      });
    });

    it("keeps a legacy folder with no backups in it hidden", async () => {
      seedAuth();
      const legacyId = "8f14e45f-ceea-467a-9a1e-2b4c0b2f9d31";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.endsWith("/files/list_folder")) {
            return jsonResponse(200, {
              entries: [folder(legacyId), file(legacyId, "readme.txt", "2026-05-01T00:00:00Z")],
              has_more: false
            });
          }
          return jsonResponse(200, {});
        })
      );

      await expect(makeProvider().listCloudProjects()).resolves.toEqual([]);
    });

    it("lists an unrecognizable folder holding a backup, with no id guess", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.endsWith("/files/list_folder")) {
            return jsonResponse(200, {
              entries: [
                folder("Old Exports"),
                file("Old Exports", "Recovered.sightlines", "2026-05-01T00:00:00Z")
              ],
              has_more: false
            });
          }
          return jsonResponse(200, {});
        })
      );

      const projects = await makeProvider().listCloudProjects();

      expect(projects).toHaveLength(1);
      // "" matches no local id, so the row offers "Open" and the import
      // pipeline stays the authority on identity.
      expect(projects[0]).toMatchObject({
        folderName: "Old Exports",
        title: "Old Exports",
        projectIdPrefix: ""
      });
    });

    it("returns an empty list when /backups does not exist yet", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse(409, { error_summary: "path/not_found/." }))
      );

      await expect(makeProvider().listCloudProjects()).resolves.toEqual([]);
    });

    // Dropbox answers every route-level error with 409, so reading them all as
    // "the folder isn't there" renders a real rejection as "No cloud backups
    // yet" — the one sentence that must never be a guess.
    it("surfaces a non-not_found 409 as an error rather than an empty listing", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse(409, { error_summary: "path/not_folder/...", error: { ".tag": "path" } })
        )
      );

      const failure = await makeProvider()
        .listCloudProjects()
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CloudBackupError);
      expect(failure).toMatchObject({ kind: "transient" });
    });

    it("requires one reconnect when the stored token predates the read scope", async () => {
      seedAuth({ scope: LEGACY_SCOPES });
      const provider = makeProvider();
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      await expect(provider.listCloudProjects()).rejects.toMatchObject({
        kind: "reauth",
        message: "Reconnect Dropbox once to browse cloud backups."
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(provider.getStatus()).toBe("reauthorization-required");
    });
  });

  describe("downloadBackup", () => {
    function binaryResponse(
      bytes: Uint8Array,
      headers: Record<string, string> = {}
    ): Response {
      return new Response(bytes as unknown as BodyInit, { status: 200, headers });
    }

    it("posts the path in Dropbox-API-Arg and returns the raw bytes", async () => {
      seedAuth();
      const payload = new Uint8Array([80, 75, 3, 4, 9]);
      const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.includes("/files/download")) return binaryResponse(payload);
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      const bytes = await makeProvider().downloadBackup(
        "/backups/Étude — abc12345/Étude A.sightlines"
      );

      expect(Array.from(bytes)).toEqual([80, 75, 3, 4, 9]);
      const call = fetchMock.mock.calls.find(([url]) =>
        String(url).includes("/files/download")
      );
      expect(String(call?.[0])).toBe(
        "https://content.dropboxapi.com/2/files/download"
      );
      const header = (call![1]!.headers as Record<string, string>)["Dropbox-API-Arg"];
      // The header must be a byte string even for a non-ASCII path.
      expect(header).not.toMatch(/[^\x20-\x7e]/);
      expect(JSON.parse(header)).toEqual({
        path: "/backups/Étude — abc12345/Étude A.sightlines"
      });
    });

    it("classifies a deleted backup as not-found rather than a retryable failure", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          // Content endpoints answer with plain text, not JSON.
          new Response("path/not_found/..", { status: 409 })
        )
      );

      const error = await makeProvider()
        .downloadBackup("/backups/Gone — abc12345/gone.sightlines")
        .catch((e) => e);
      expect(error).toBeInstanceOf(CloudBackupError);
      expect(error.kind).toBe("not-found");
    });

    it("refuses an implausibly large download on the declared length alone", async () => {
      seedAuth();
      const fetchMock = vi.fn(async () =>
        binaryResponse(new Uint8Array([1]), {
          "Content-Length": String(MAX_BACKUP_DOWNLOAD_BYTES + 1)
        })
      );
      vi.stubGlobal("fetch", fetchMock);

      const error = await makeProvider()
        .downloadBackup("/backups/Huge — abc12345/huge.sightlines")
        .catch((e) => e);
      expect(error.kind).toBe("too-large");
    });

    it("flips to reauthorization-required when the token is rejected mid-download", async () => {
      seedAuth();
      const provider = makeProvider();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("expired_access_token/", { status: 401 }))
      );

      await expect(
        provider.downloadBackup("/backups/Winter Show — abc12345/w.sightlines")
      ).rejects.toMatchObject({ kind: "reauth" });
      expect(provider.getStatus()).toBe("reauthorization-required");
    });

    it("requires one reconnect when the stored token predates the read scope", async () => {
      seedAuth({ scope: LEGACY_SCOPES });
      const provider = makeProvider();
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      await expect(provider.downloadBackup("/backups/a/b.sightlines")).rejects.toMatchObject({
        kind: "reauth"
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(provider.getStatus()).toBe("reauthorization-required");
    });
  });

  describe("sync heads", () => {
    const PROJECT_ID = "8f14e45f-ceea-467a-9a1e-2b4c0b2f9d31";
    const HEAD_PATH = `/projects/${PROJECT_ID}/current.sightlines`;

    function syncInput(baseRev: string | null) {
      return {
        projectId: PROJECT_ID,
        blob: fakeBlob(new Uint8Array([1, 2, 3, 4])),
        baseRev
      };
    }

    function uploadArg(fetchMock: ReturnType<typeof vi.fn>) {
      const call = fetchMock.mock.calls.find(([url]) =>
        String(url).includes("/files/upload")
      );
      return JSON.parse(
        (call![1]!.headers as Record<string, string>)["Dropbox-API-Arg"]
      );
    }

    it("reads the head's revision from get_metadata", async () => {
      seedAuth();
      const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.includes("/files/get_metadata")) {
          return jsonResponse(200, {
            name: "current.sightlines",
            rev: "0158f4c3b7a",
            size: 4096,
            server_modified: "2026-08-19T10:00:00Z"
          });
        }
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      await expect(makeProvider().getSyncHead(PROJECT_ID)).resolves.toEqual({
        rev: "0158f4c3b7a",
        serverModifiedIso: "2026-08-19T10:00:00Z",
        sizeBytes: 4096
      });
      const call = fetchMock.mock.calls.find(([url]) =>
        String(url).includes("/files/get_metadata")
      );
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({ path: HEAD_PATH });
    });

    it("answers null when the project has never been synced", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse(409, { error_summary: "path/not_found/." }))
      );

      await expect(makeProvider().getSyncHead(PROJECT_ID)).resolves.toBeNull();
    });

    // Every route-level Dropbox error is a 409, so reading them all as "no
    // head" would let sync recreate a head that is actually there.
    it("surfaces a non-not_found 409 rather than reporting no head", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse(409, { error_summary: "path/not_folder/..." })
        )
      );

      const failure = await makeProvider()
        .getSyncHead(PROJECT_ID)
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CloudBackupError);
      expect(failure).toMatchObject({ kind: "transient" });
    });

    it("creates a first head with add + strict_conflict and autorename off", async () => {
      seedAuth();
      const fetchMock = vi.fn(async (url: string) => {
        if (url.includes("/files/upload")) {
          return jsonResponse(200, {
            rev: "rev-1",
            size: 4,
            server_modified: "2026-08-19T10:00:00Z"
          });
        }
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      await expect(makeProvider().uploadSyncHead(syncInput(null))).resolves.toEqual({
        rev: "rev-1",
        serverModifiedIso: "2026-08-19T10:00:00Z",
        sizeBytes: 4
      });
      expect(uploadArg(fetchMock)).toEqual({
        path: HEAD_PATH,
        mode: "add",
        autorename: false,
        mute: true,
        // Without this, "add" would quietly dedupe against an existing head
        // instead of reporting that another device already created one.
        strict_conflict: true
      });
    });

    it("writes conditionally against the recorded revision", async () => {
      seedAuth();
      const fetchMock = vi.fn(async (url: string) => {
        if (url.includes("/files/upload")) return jsonResponse(200, { rev: "rev-2" });
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      await makeProvider().uploadSyncHead(syncInput("rev-1"));

      expect(uploadArg(fetchMock)).toEqual({
        path: HEAD_PATH,
        mode: { ".tag": "update", update: "rev-1" },
        autorename: false,
        mute: true,
        strict_conflict: true
      });
    });

    it("surfaces a stale base as a conflict instead of overwriting", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse(409, { error_summary: "path/conflict/file/." }))
      );

      const error = await makeProvider()
        .uploadSyncHead(syncInput("rev-stale"))
        .catch((e) => e);
      expect(error).toBeInstanceOf(CloudBackupError);
      expect(error.kind).toBe("conflict");
    });

    // The backup and share paths must keep spawning timestamped copies; only
    // the sync head is written conditionally.
    it("leaves backup uploads on add + autorename", async () => {
      seedAuth();
      const fetchMock = vi.fn(async (url: string) => {
        if (url.includes("/files/upload")) return jsonResponse(200, { path_display: "/x" });
        if (url.includes("/files/list_folder")) {
          return jsonResponse(200, { entries: [], has_more: false });
        }
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      await makeProvider().uploadBackup(smallBackupInput());

      const arg = uploadArg(fetchMock);
      expect(arg.mode).toBe("add");
      expect(arg.autorename).toBe(true);
      expect(arg.strict_conflict).toBeUndefined();
    });

    it("takes the downloaded head's revision from the API-Result header", async () => {
      seedAuth();
      const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.includes("/files/download")) {
          return new Response(new Uint8Array([80, 75, 3, 4]) as unknown as BodyInit, {
            status: 200,
            headers: {
              "Dropbox-API-Result": JSON.stringify({
                rev: "rev-7",
                server_modified: "2026-08-19T10:00:00Z"
              })
            }
          });
        }
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      const head = await makeProvider().downloadSyncHead(PROJECT_ID);

      expect(head.rev).toBe("rev-7");
      expect(Array.from(head.bytes)).toEqual([80, 75, 3, 4]);
      const call = fetchMock.mock.calls.find(([url]) =>
        String(url).includes("/files/download")
      );
      expect(
        JSON.parse((call![1]!.headers as Record<string, string>)["Dropbox-API-Arg"])
      ).toEqual({ path: HEAD_PATH });
    });

    // A pull that cannot record what it is based on would push blind next
    // cycle, so a header without a rev fails rather than guessing.
    it("fails a download whose header carries no revision", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          new Response(new Uint8Array([1]) as unknown as BodyInit, { status: 200 })
        )
      );

      const error = await makeProvider()
        .downloadSyncHead(PROJECT_ID)
        .catch((e) => e);
      expect(error).toBeInstanceOf(CloudBackupError);
      expect(error.kind).toBe("transient");
    });

    it("classifies a vanished head as not-found on download", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("path/not_found/..", { status: 409 }))
      );

      const error = await makeProvider()
        .downloadSyncHead(PROJECT_ID)
        .catch((e) => e);
      expect(error.kind).toBe("not-found");
    });

    it("folds one recursive /projects listing into per-project heads", async () => {
      seedAuth();
      const otherId = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
      const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.endsWith("/files/list_folder")) {
          return jsonResponse(200, {
            entries: [
              { ".tag": "folder", name: PROJECT_ID, path_lower: `/projects/${PROJECT_ID}` },
              {
                ".tag": "file",
                name: "current.sightlines",
                rev: "rev-a",
                size: 2048,
                server_modified: "2026-08-19T10:00:00Z",
                path_lower: `/projects/${PROJECT_ID}/current.sightlines`
              },
              {
                ".tag": "file",
                name: "current.sightlines",
                rev: "rev-b",
                path_lower: `/projects/${otherId}/current.sightlines`
              },
              // Not a head: wrong filename, wrong depth, and a folder whose
              // name is not a project id.
              {
                ".tag": "file",
                name: "notes.txt",
                rev: "rev-c",
                path_lower: `/projects/${PROJECT_ID}/notes.txt`
              },
              {
                ".tag": "file",
                name: "current.sightlines",
                rev: "rev-d",
                path_lower: `/projects/${PROJECT_ID}/nested/current.sightlines`
              },
              {
                ".tag": "file",
                name: "current.sightlines",
                rev: "rev-e",
                path_lower: "/projects/scratch/current.sightlines"
              }
            ],
            has_more: false
          });
        }
        return jsonResponse(200, {});
      });
      vi.stubGlobal("fetch", fetchMock);

      const heads = await makeProvider().listSyncHeads();

      const listCall = fetchMock.mock.calls.find(([url]) =>
        String(url).endsWith("/files/list_folder")
      );
      expect(JSON.parse(String(listCall?.[1]?.body))).toEqual({
        path: "/projects",
        recursive: true
      });
      expect(heads).toEqual([
        {
          projectId: PROJECT_ID,
          path: `/projects/${PROJECT_ID}/current.sightlines`,
          rev: "rev-a",
          serverModifiedIso: "2026-08-19T10:00:00Z",
          sizeBytes: 2048
        },
        {
          projectId: otherId,
          path: `/projects/${otherId}/current.sightlines`,
          rev: "rev-b",
          serverModifiedIso: null,
          sizeBytes: null
        }
      ]);
    });

    it("returns an empty list when nothing has ever been synced", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse(409, { error_summary: "path/not_found/." }))
      );

      await expect(makeProvider().listSyncHeads()).resolves.toEqual([]);
    });

    it("requires one reconnect when the stored token predates the read scope", async () => {
      seedAuth({ scope: LEGACY_SCOPES });
      const provider = makeProvider();
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      // Sync without a pull path is not sync, so even the metadata-only call
      // gates on the read scope.
      await expect(provider.getSyncHead(PROJECT_ID)).rejects.toMatchObject({
        kind: "reauth",
        message: "Reconnect Dropbox once to sync projects across devices."
      });
      await expect(provider.uploadSyncHead(syncInput(null))).rejects.toMatchObject({
        kind: "reauth"
      });
      await expect(provider.listSyncHeads()).rejects.toMatchObject({ kind: "reauth" });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(provider.getStatus()).toBe("reauthorization-required");
    });

    it("flips to reauthorization-required when the token dies mid-upload", async () => {
      seedAuth();
      const provider = makeProvider();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse(401, { error_summary: "expired_access_token/" }))
      );

      await expect(provider.uploadSyncHead(syncInput("rev-1"))).rejects.toMatchObject({
        kind: "reauth"
      });
      expect(provider.getStatus()).toBe("reauthorization-required");
    });

    it("reports the account id sync bookkeeping binds to", () => {
      seedAuth({ accountId: "dbid:AAA-account" });
      expect(makeProvider().accountId()).toBe("dbid:AAA-account");
      // A grant stored before ids were captured has none, and sync must not
      // invent one from the display name.
      seedAuth();
      expect(makeProvider().accountId()).toBeNull();
    });
  });

  describe("error handling", () => {
    it("surfaces a 429 as a rate-limit CloudBackupError (transient, not hard-fail)", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes("/files/upload")) {
            return jsonResponse(429, { error: "too_many_requests" }, { "Retry-After": "30" });
          }
          return jsonResponse(200, { entries: [], has_more: false });
        })
      );

      const error = await makeProvider()
        .uploadBackup(smallBackupInput())
        .catch((e) => e);
      expect(error).toBeInstanceOf(CloudBackupError);
      expect(error.kind).toBe("rate-limit");
    });

    it("surfaces insufficient_space as a quota error", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes("/files/upload")) {
            return jsonResponse(507, { error_summary: "insufficient_space/.." });
          }
          return jsonResponse(200, { entries: [], has_more: false });
        })
      );

      const error = await makeProvider()
        .uploadBackup(smallBackupInput())
        .catch((e) => e);
      expect(error.kind).toBe("quota");
    });
  });

  describe("completeConnect", () => {
    afterEach(() => {
      window.sessionStorage.clear();
      window.history.replaceState(null, "", "/");
    });

    function seedRedirectTail(path: string, state = "state-1"): void {
      window.sessionStorage.setItem(DROPBOX_PKCE_STATE_KEY, state);
      window.sessionStorage.setItem(DROPBOX_PKCE_VERIFIER_KEY, "verifier-1");
      window.history.replaceState(null, "", `${path}?code=code-1&state=state-1`);
    }

    it("ignores a code delivered anywhere but the callback path", async () => {
      seedRedirectTail("/some/other/page");
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const handled = await makeProvider().completeConnect();
      expect(handled).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      // Not our redirect: the URL is left alone.
      expect(window.location.pathname).toBe("/some/other/page");
    });

    it("exchanges the code on the callback path and returns to the app root", async () => {
      seedRedirectTail(`/${DROPBOX_CALLBACK_PATH}`);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse(200, {
            access_token: "new-access",
            refresh_token: "new-refresh",
            expires_in: 14400
          })
        )
        .mockResolvedValueOnce(
          jsonResponse(200, { name: { display_name: "Ada Curator" } })
        );
      vi.stubGlobal("fetch", fetchMock);
      const handled = await makeProvider().completeConnect();
      expect(handled).toBe(true);
      expect(readStoredAuth()?.refreshToken).toBe("new-refresh");
      expect(readStoredAuth()?.scope).toContain("sharing.write");
      expect(window.location.pathname).toBe("/");
      expect(window.location.search).toBe("");
    });

    it("refuses the exchange on a state mismatch but still cleans the URL", async () => {
      seedRedirectTail(`/${DROPBOX_CALLBACK_PATH}`, "different-state");
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const handled = await makeProvider().completeConnect();
      expect(handled).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(readStoredAuth()).toBeNull();
      expect(window.location.search).toBe("");
      expect(window.location.pathname).toBe("/");
    });
  });

  describe("status", () => {
    it("reports disconnected with no record and connected with one", () => {
      const provider = makeProvider();
      expect(provider.getStatus()).toBe("disconnected");
      expect(provider.accountLabel()).toBeNull();
      seedAuth();
      expect(provider.getStatus()).toBe("connected");
      expect(provider.accountLabel()).toBe("Ada Curator");
    });

    it("disconnect clears the record", () => {
      seedAuth();
      const provider = makeProvider();
      provider.disconnect();
      expect(provider.getStatus()).toBe("disconnected");
      expect(readStoredAuth()).toBeNull();
    });
  });

  describe("storage management", () => {
    const ID = "1234abcd-0000-4000-8000-000000000000";
    const textResponse = (status: number, text: string) => new Response(text, { status });
    const bodyOf = (init?: RequestInit) => JSON.parse(String(init?.body));
    const settingsText = (n: number) => JSON.stringify({ version: 1, backupsPerProject: n });

    it("lists the root recursively, follows has_more, reads usage, and groups", async () => {
      seedAuth();
      const listBodies: unknown[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url.endsWith("/files/list_folder")) {
            listBodies.push(bodyOf(init));
            return jsonResponse(200, {
              entries: [{ ".tag": "file", name: "current.sightlines", path_display: `/projects/${ID}/current.sightlines`, path_lower: `/projects/${ID}/current.sightlines`, size: 9, rev: "r1" }],
              has_more: true,
              cursor: "C1"
            });
          }
          if (url.includes("/files/list_folder/continue")) {
            return jsonResponse(200, {
              entries: [{ ".tag": "file", name: "a.sightlines", path_display: "/backups/Show — 1234abcd/a.sightlines", path_lower: "/backups/show — 1234abcd/a.sightlines", size: 4 }],
              has_more: false,
              cursor: "C2"
            });
          }
          if (url.includes("/users/get_space_usage")) {
            return jsonResponse(200, { used: 100, allocation: { ".tag": "individual", allocated: 1000 } });
          }
          return jsonResponse(200, {});
        })
      );
      const inv = await makeProvider().getStorageInventory();
      expect(listBodies).toEqual([{ path: "", recursive: true }]);
      expect(inv.usage).toEqual({ usedBytes: 100, allocatedBytes: 1000 });
      expect(inv.groups).toHaveLength(1);
      expect(inv.groups[0].title).toBe("Show");
      expect(inv.groups[0].backupFolders[0].backups).toHaveLength(1);
    });

    it("still resolves with usage null when get_space_usage fails", async () => {
      seedAuth();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes("/users/get_space_usage")) return jsonResponse(500, { error: "boom" });
          return jsonResponse(200, { entries: [], has_more: false, cursor: "" });
        })
      );
      const inv = await makeProvider().getStorageInventory();
      expect(inv.usage).toBeNull();
    });

    it("rejects with reauth, without fetching, when the grant lacks the read scope", async () => {
      seedAuth({ scope: LEGACY_SCOPES });
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      await expect(makeProvider().getStorageInventory()).rejects.toMatchObject({ kind: "reauth" });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("refuses to delete a sync head and makes no request", async () => {
      seedAuth();
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      await expect(
        makeProvider().deleteStorageFiles([{ path: `/projects/${ID}/current.sightlines`, rev: "r" }])
      ).rejects.toThrow(/Refusing to delete/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("deletes a sync head only with the explicit whole-project opt-in", async () => {
      seedAuth();
      const bodies: unknown[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          bodies.push(bodyOf(init));
          return jsonResponse(200, {});
        })
      );
      const head = `/projects/${ID}/current.sightlines`;
      const results = await makeProvider().deleteStorageFiles([{ path: head, rev: "r" }], {
        allowSyncHeads: true
      });
      expect(bodies).toEqual([{ path: head, parent_rev: "r" }]);
      expect(results).toEqual([{ path: head, outcome: "deleted" }]);
      // The opt-in widens to heads only, never to arbitrary paths.
      await expect(
        makeProvider().deleteStorageFiles([{ path: "/settings/storage.json", rev: null }], {
          allowSyncHeads: true
        })
      ).rejects.toThrow(/Refusing to delete/);
    });

    it("resets by deleting each app-owned folder, synced copies first", async () => {
      seedAuth();
      const paths: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const { path } = bodyOf(init);
          paths.push(path);
          if (path === "/shares") return jsonResponse(409, { error_summary: "path_lookup/not_found/" });
          if (path === "/blobs") return jsonResponse(500, { error: "boom" });
          return jsonResponse(200, {});
        })
      );
      const results = await makeProvider().deleteAllStorage();
      expect(paths).toEqual(["/projects", "/shares", "/backups", "/blobs", "/settings"]);
      expect(results.map((r) => r.outcome)).toEqual([
        "deleted",
        "deleted",
        "deleted",
        "failed",
        "deleted"
      ]);
    });

    it("removes only the per-project folders that list empty", async () => {
      seedAuth();
      const deleted: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          const body = bodyOf(init);
          if (url.endsWith("/2/files/list_folder")) {
            return body.path === "/backups/Full"
              ? jsonResponse(200, {
                  entries: [{ ".tag": "file", name: "new.sightlines", path_display: "/backups/Full/new.sightlines" }],
                  has_more: false,
                  cursor: ""
                })
              : jsonResponse(200, { entries: [], has_more: false, cursor: "" });
          }
          deleted.push(body.path);
          return jsonResponse(200, {});
        })
      );
      const removed = await makeProvider().deleteEmptyStorageFolders([
        "/backups/Empty",
        "/backups/Full",
        `/projects/${ID}`
      ]);
      expect(deleted).toEqual(["/backups/Empty", `/projects/${ID}`]);
      expect(removed).toEqual(["/backups/Empty", `/projects/${ID}`]);
      await expect(makeProvider().deleteEmptyStorageFolders(["/blobs"])).rejects.toThrow(
        /Refusing to remove/
      );
    });

    it("sends parent_rev only when a rev is given and maps outcomes", async () => {
      seedAuth();
      const bodies: Record<string, unknown> = {};
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const body = bodyOf(init);
          bodies[body.path] = body;
          if (body.path.endsWith("ok.sightlines")) return jsonResponse(200, {});
          if (body.path.endsWith("gone.sightlines")) return jsonResponse(409, { error_summary: "path_lookup/not_found/" });
          if (body.path.endsWith("changed.sightlines")) return jsonResponse(409, { error_summary: "path_write/conflict/file/" });
          return jsonResponse(500, { error: "boom" });
        })
      );
      const results = await makeProvider().deleteStorageFiles([
        { path: "/backups/F/ok.sightlines", rev: null },
        { path: "/backups/F/gone.sightlines", rev: "r2" },
        { path: "/backups/F/changed.sightlines", rev: "r3" },
        { path: "/shares/F/bad.sightlines", rev: null }
      ]);
      expect(bodies["/backups/F/ok.sightlines"]).toEqual({ path: "/backups/F/ok.sightlines" });
      expect(bodies["/backups/F/gone.sightlines"]).toEqual({ path: "/backups/F/gone.sightlines", parent_rev: "r2" });
      expect(results.map((r) => r.outcome)).toEqual(["deleted", "gone", "changed", "failed"]);
      expect(results[3].errorKind).toBe("transient");
    });

    it("stops after a 401 and marks the remaining files failed/reauth", async () => {
      seedAuth();
      const fetchMock = vi.fn(async () => jsonResponse(401, { error: { ".tag": "expired_access_token" } }));
      vi.stubGlobal("fetch", fetchMock);
      const results = await makeProvider().deleteStorageFiles([
        { path: "/backups/F/a.sightlines", rev: null },
        { path: "/backups/F/b.sightlines", rev: null },
        { path: "/backups/F/c.sightlines", rev: null }
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(results).toHaveLength(3);
      for (const r of results) expect(r).toMatchObject({ outcome: "failed", errorKind: "reauth" });
    });

    it("reads settings: not_found -> null, valid -> settings, invalid -> null", async () => {
      seedAuth();
      vi.stubGlobal("fetch", vi.fn(async () => textResponse(409, "path/not_found/..")));
      expect(await makeProvider().readStorageSettings()).toBeNull();
      vi.stubGlobal("fetch", vi.fn(async () => textResponse(200, settingsText(3))));
      expect(await makeProvider().readStorageSettings()).toEqual({ backupsPerProject: 3 });
      vi.stubGlobal("fetch", vi.fn(async () => textResponse(200, "{not json")));
      expect(await makeProvider().readStorageSettings()).toBeNull();
    });

    it("writes settings with overwrite and no autorename; rejects out-of-range", async () => {
      seedAuth();
      const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(200, {}));
      vi.stubGlobal("fetch", fetchMock);
      const provider = makeProvider();
      await provider.writeStorageSettings({ backupsPerProject: 2 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toContain("/2/files/upload");
      const arg = JSON.parse(String((init?.headers as Record<string, string>)["Dropbox-API-Arg"]));
      expect(arg).toMatchObject({ path: "/settings/storage.json", mode: "overwrite", autorename: false });
      fetchMock.mockClear();
      await expect(provider.writeStorageSettings({ backupsPerProject: 0 })).rejects.toThrow(RangeError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    describe("upload-time pruning honors the setting", () => {
      function pruneMock(settings: () => Response, deletes: string[]) {
        return vi.fn(async (url: string, init?: RequestInit) => {
          if (url.includes("/files/download")) return settings();
          if (url.includes("/files/upload")) return jsonResponse(200, {});
          if (url.endsWith("/files/list_folder")) {
            return jsonResponse(200, {
              entries: Array.from({ length: 4 }, (_, i) => ({
                ".tag": "file",
                name: `b${i}.sightlines`,
                path_lower: `/backups/proj-1/b${i}.sightlines`,
                server_modified: `2026-07-0${i + 1}T00:00:00Z`
              })),
              has_more: false
            });
          }
          if (url.includes("/files/delete_v2")) {
            deletes.push(bodyOf(init).path);
            return jsonResponse(200, {});
          }
          return jsonResponse(200, {});
        });
      }

      it("keeps 2 when the stored setting is 2", async () => {
        seedAuth();
        const deletes: string[] = [];
        vi.stubGlobal("fetch", pruneMock(() => textResponse(200, settingsText(2)), deletes));
        await makeProvider().uploadBackup(smallBackupInput());
        expect(deletes).toHaveLength(2);
      });

      it("falls back to 5 when the settings download fails", async () => {
        seedAuth();
        const deletes: string[] = [];
        vi.stubGlobal("fetch", pruneMock(() => textResponse(500, "boom"), deletes));
        await makeProvider().uploadBackup(smallBackupInput());
        expect(deletes).toHaveLength(0);
      });
    });
  });
});

describe("account-wide image store", () => {
  const H = (c: string) => c.repeat(64);
  const apiArg = (init?: RequestInit) =>
    JSON.parse(String((init?.headers as Record<string, string>)["Dropbox-API-Arg"]));

  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("lists blob hashes across pages, ignoring folders and other names", async () => {
    seedAuth();
    const bodies: unknown[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/files/list_folder")) {
        bodies.push(JSON.parse(String(init?.body)));
        return jsonResponse(200, {
          entries: [
            { ".tag": "file", name: H("a") },
            { ".tag": "folder", name: H("b") },
            { ".tag": "file", name: "notes.txt" }
          ],
          has_more: true,
          cursor: "c1"
        });
      }
      return jsonResponse(200, {
        entries: [{ ".tag": "file", name: H("c") }],
        has_more: false
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const hashes = await makeProvider().listBlobHashes();
    expect([...hashes].sort()).toEqual([H("a"), H("c")]);
    expect(bodies[0]).toEqual({ path: "/blobs" });
  });

  it("treats a missing blobs folder as empty", async () => {
    seedAuth();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(409, {
          error_summary: "path/not_found/..",
          error: { ".tag": "path", path: { ".tag": "not_found" } }
        })
      )
    );
    expect((await makeProvider().listBlobHashes()).size).toBe(0);
  });

  function uploadMock(opts: { entries?: (blobs: Uint8Array[]) => Promise<unknown[]> } = {}) {
    const starts: RequestInit[] = [];
    const finishes: Array<{ entries: Array<Record<string, any>> }> = [];
    let n = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/upload_session/start")) {
        starts.push(init!);
        return jsonResponse(200, { session_id: `s-${++n}` });
      }
      if (url.endsWith("/upload_session/finish_batch_v2")) {
        const body = JSON.parse(String(init?.body));
        finishes.push(body);
        return jsonResponse(200, { entries: await opts.entries!([]) });
      }
      return jsonResponse(200, {});
    });
    vi.stubGlobal("fetch", fetchMock);
    return { fetchMock, starts, finishes };
  }

  it("uploads blobs in sessions and commits them in one batch", async () => {
    seedAuth();
    const b1 = new Uint8Array([1, 2, 3]);
    const b2 = new Uint8Array([4, 5]);
    const h1 = await dropboxContentHash(b1);
    const h2 = await dropboxContentHash(b2);
    const { starts, finishes } = uploadMock({
      entries: async () => [
        { ".tag": "success", content_hash: h1 },
        { ".tag": "success", content_hash: h2 }
      ]
    });
    await makeProvider().uploadBlobs([
      { sha256: "1".repeat(64), bytes: b1 },
      { sha256: "2".repeat(64), bytes: b2 }
    ]);
    expect(starts).toHaveLength(2);
    for (const init of starts) expect(apiArg(init)).toEqual({ close: true });
    expect(finishes).toHaveLength(1);
    const entries = finishes[0].entries;
    expect(entries.map((e) => e.commit.path)).toEqual(["/blobs/" + "1".repeat(64), "/blobs/" + "2".repeat(64)]);
    for (const e of entries) {
      expect(e.commit).toMatchObject({ mode: "add", strict_conflict: false, autorename: false });
    }
    expect(entries.map((e) => e.cursor.offset)).toEqual([3, 2]);
    expect(new Set(entries.map((e) => e.cursor.session_id))).toEqual(new Set(["s-1", "s-2"]));
  });

  it("dedupes repeated hashes", async () => {
    seedAuth();
    const b = new Uint8Array([1]);
    const h = await dropboxContentHash(b);
    const { starts } = uploadMock({ entries: async () => [{ ".tag": "success", content_hash: h }] });
    await makeProvider().uploadBlobs([
      { sha256: H("1"), bytes: b },
      { sha256: H("1"), bytes: b }
    ]);
    expect(starts).toHaveLength(1);
  });

  it("rejects transient on a content hash mismatch", async () => {
    seedAuth();
    uploadMock({ entries: async () => [{ ".tag": "success", content_hash: "wrong" }] });
    const error = await makeProvider()
      .uploadBlobs([{ sha256: H("1"), bytes: new Uint8Array([1]) }])
      .catch((e) => e);
    expect(error).toBeInstanceOf(CloudBackupError);
    expect(error.kind).toBe("transient");
  });

  it("maps insufficient_space to quota", async () => {
    seedAuth();
    uploadMock({
      entries: async () => [
        { ".tag": "failure", failure: { ".tag": "path", path: { ".tag": "insufficient_space" } } }
      ]
    });
    const error = await makeProvider()
      .uploadBlobs([{ sha256: H("1"), bytes: new Uint8Array([1]) }])
      .catch((e) => e);
    expect(error).toBeInstanceOf(CloudBackupError);
    expect(error.kind).toBe("quota");
  });

  it("rejects an invalid hash before any request", async () => {
    seedAuth();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      makeProvider().uploadBlobs([{ sha256: "../evil", bytes: new Uint8Array([1]) }])
    ).rejects.toBeInstanceOf(RangeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uploads nothing for an empty list", async () => {
    seedAuth();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await makeProvider().uploadBlobs([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("downloads a blob by hash", async () => {
    seedAuth();
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(new Uint8Array([9, 8, 7]), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    const bytes = await makeProvider().downloadBlob(H("d"));
    expect([...bytes]).toEqual([9, 8, 7]);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/2/files/download");
    expect(apiArg(fetchMock.mock.calls[0][1])).toEqual({ path: "/blobs/" + H("d") });
  });

  it("classifies a missing blob as not-found and rejects bad hashes before fetch", async () => {
    seedAuth();
    const fetchMock = vi.fn(async () => new Response("path/not_found/", { status: 409 }));
    vi.stubGlobal("fetch", fetchMock);
    const error = await makeProvider().downloadBlob(H("d")).catch((e) => e);
    expect(error).toBeInstanceOf(CloudBackupError);
    expect(error.kind).toBe("not-found");
    fetchMock.mockClear();
    await expect(makeProvider().downloadBlob("nope")).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires the read scope", async () => {
    seedAuth({ scope: LEGACY_SCOPES });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const error = await makeProvider().listBlobHashes().catch((e) => e);
    expect(error).toBeInstanceOf(CloudBackupError);
    expect(error.kind).toBe("reauth");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("synced-project index", () => {
  const INDEX_TEXT = '{"version":1,"projects":{}}';
  const apiArg = (init?: RequestInit) =>
    JSON.parse(String((init?.headers as Record<string, string>)["Dropbox-API-Arg"]));

  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reads the index text and revision", async () => {
    seedAuth();
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(INDEX_TEXT, {
          status: 200,
          headers: { "Dropbox-API-Result": '{"rev":"r1"}' }
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(makeProvider().readSyncIndex()).resolves.toEqual({
      text: INDEX_TEXT,
      rev: "r1"
    });
    expect(apiArg(fetchMock.mock.calls[0][1])).toEqual({ path: "/projects/index.json" });
  });

  it("returns null when the index does not exist", async () => {
    seedAuth();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("path/not_found/", { status: 409 }))
    );
    await expect(makeProvider().readSyncIndex()).resolves.toBeNull();
  });

  it("rejects a read that reports no revision", async () => {
    seedAuth();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(INDEX_TEXT, { status: 200 })));
    await expect(makeProvider().readSyncIndex()).rejects.toMatchObject({
      kind: "transient"
    });
  });

  it("creates the index with add when there is no base revision", async () => {
    seedAuth();
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse(200, { rev: "r1" })
    );
    vi.stubGlobal("fetch", fetchMock);
    await makeProvider().writeSyncIndex(INDEX_TEXT, null);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain("/2/files/upload");
    expect(apiArg(init)).toMatchObject({
      path: "/projects/index.json",
      mode: "add",
      strict_conflict: true,
      autorename: false
    });
    const body = init?.body as BodyInit;
    const bytes =
      body instanceof Uint8Array ? body : new Uint8Array(body as ArrayBuffer);
    expect(new TextDecoder().decode(bytes)).toBe(INDEX_TEXT);
  });

  it("updates against the base revision", async () => {
    seedAuth();
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse(200, { rev: "r2" })
    );
    vi.stubGlobal("fetch", fetchMock);
    await makeProvider().writeSyncIndex(INDEX_TEXT, "r1");
    expect(apiArg(fetchMock.mock.calls[0][1]).mode).toEqual({
      ".tag": "update",
      update: "r1"
    });
  });

  it("surfaces a stale write as a conflict", async () => {
    seedAuth();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(409, {
          error_summary: "path/conflict/file/",
          error: { ".tag": "path", reason: { ".tag": "conflict", conflict: { ".tag": "file" } } }
        })
      )
    );
    await expect(makeProvider().writeSyncIndex(INDEX_TEXT, "r0")).rejects.toMatchObject({
      kind: "conflict"
    });
  });

  it("needs the read scope", async () => {
    seedAuth({ scope: LEGACY_SCOPES });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(makeProvider().readSyncIndex()).rejects.toMatchObject({ kind: "reauth" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
