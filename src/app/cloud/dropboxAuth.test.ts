import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { blobPath, dropboxContentHash } from "./dropboxAuth";
import {
  base64UrlEncode,
  buildAuthorizeUrl,
  buildBackupPath,
  buildSharePath,
  buildRefreshBody,
  classifyApiError,
  computeS256Challenge,
  filesystemSafeTimestamp,
  generateRandomString,
  isReauthorizationFailure,
  parseDropboxApiResultHeader,
  parseProjectFolderName,
  parseRetryAfterMs,
  projectFolderName,
  projectFolderPath,
  sanitizeDropboxTitle,
  serializeDropboxApiArg,
  selectBackupsToPrune,
  syncHeadPath,
  type DropboxFileEntry
} from "./dropboxAuth";

describe("dropbox PKCE helpers", () => {
  it("serializes Unicode Dropbox header arguments as ASCII JSON escapes", () => {
    const serialized = serializeDropboxApiArg({
      path: "/backups/Étude — abc123/🖼.sightlines"
    });

    expect(serialized).not.toMatch(/[^\x20-\x7e]/);
    expect(JSON.parse(serialized)).toEqual({
      path: "/backups/Étude — abc123/🖼.sightlines"
    });
  });

  it("base64url-encodes without padding or +/ characters", () => {
    const encoded = base64UrlEncode(new Uint8Array([251, 255, 191, 0, 1, 2]));
    expect(encoded).not.toMatch(/[+/=]/);
  });

  it("generates distinct high-entropy strings", () => {
    const a = generateRandomString();
    const b = generateRandomString();
    expect(a).not.toEqual(b);
    expect(a.length).toBeGreaterThan(40);
  });

  it("computes a stable S256 challenge for a verifier", async () => {
    const challenge1 = await computeS256Challenge("verifier-fixed");
    const challenge2 = await computeS256Challenge("verifier-fixed");
    const other = await computeS256Challenge("verifier-other");
    expect(challenge1).toEqual(challenge2);
    expect(challenge1).not.toEqual(other);
    expect(challenge1).not.toMatch(/[+/=]/);
  });

  it("builds an authorize URL with S256, offline, scopes, and identical redirect_uri", () => {
    const url = new URL(
      buildAuthorizeUrl({
        clientId: "abc123",
        redirectUri: "https://app.sightlines.art/",
        codeChallenge: "CHALLENGE",
        state: "STATE"
      })
    );
    const params = url.searchParams;
    expect(url.origin + url.pathname).toBe("https://www.dropbox.com/oauth2/authorize");
    expect(params.get("client_id")).toBe("abc123");
    expect(params.get("response_type")).toBe("code");
    expect(params.get("redirect_uri")).toBe("https://app.sightlines.art/");
    expect(params.get("code_challenge")).toBe("CHALLENGE");
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("token_access_type")).toBe("offline");
    expect(params.get("state")).toBe("STATE");
    expect(params.get("scope")).toContain("files.content.write");
    expect(params.get("scope")).toContain("sharing.write");
    // Reading a backup back down is what the cloud project browser runs on.
    expect(params.get("scope")).toContain("files.content.read");
    expect(params.get("force_reapprove")).toBeNull();
    expect(params.get("include_granted_scopes")).toBeNull();
  });

  it("forces a real approval step when upgrading an existing Dropbox grant", () => {
    const url = new URL(
      buildAuthorizeUrl({
        clientId: "abc123",
        redirectUri: "https://app.sightlines.art/",
        codeChallenge: "CHALLENGE",
        state: "STATE",
        forceReapprove: true
      })
    );

    expect(url.searchParams.get("force_reapprove")).toBe("true");
    expect(url.searchParams.get("include_granted_scopes")).toBe("user");
    expect(url.searchParams.get("scope")).toContain("sharing.write");
    expect(url.searchParams.get("scope")).toContain("files.content.read");
  });

  it("builds a refresh body with client_id only (no secret)", () => {
    const body = buildRefreshBody({ refreshToken: "r-token", clientId: "abc123" });
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("r-token");
    expect(body.get("client_id")).toBe("abc123");
    expect(body.get("client_secret")).toBeNull();
  });
});

describe("dropbox error classification", () => {
  it("treats 400/401 invalid_grant as reauthorization", () => {
    expect(isReauthorizationFailure(400, { error: "invalid_grant" })).toBe(true);
    expect(isReauthorizationFailure(401, { error: "invalid_grant" })).toBe(true);
    expect(isReauthorizationFailure(400, { error: "invalid_request" })).toBe(false);
    expect(isReauthorizationFailure(500, { error: "invalid_grant" })).toBe(false);
  });

  it("classifies API errors: 401 reauth, 429 rate-limit, insufficient_space quota, else transient", () => {
    expect(classifyApiError(401, {})).toBe("reauth");
    expect(classifyApiError(429, {})).toBe("rate-limit");
    expect(
      classifyApiError(507, { error_summary: "insufficient_space/..." })
    ).toBe("quota");
    expect(classifyApiError(500, {})).toBe("transient");
    expect(classifyApiError(409, { error: "invalid_grant" })).toBe("transient");
  });

  it("classifies a 409 not_found as not-found, in JSON or bare-text form", () => {
    expect(
      classifyApiError(409, { error_summary: "path/not_found/..." })
    ).toBe("not-found");
    // Content endpoints answer with plain text, not JSON.
    expect(classifyApiError(409, "path/not_found/.")).toBe("not-found");
    // The same summary on another status stays transient — only 409 is Dropbox
    // saying "this specific request could not be satisfied".
    expect(classifyApiError(500, { error_summary: "path/not_found/" })).toBe(
      "transient"
    );
  });

  it("classifies a 409 conflict as conflict, but never ahead of not_found", () => {
    expect(
      classifyApiError(409, { error_summary: "path/conflict/file/..." })
    ).toBe("conflict");
    // Content endpoints answer with plain text, not JSON.
    expect(classifyApiError(409, "path/conflict/file/.")).toBe("conflict");
    // A conditional write against a path that has been deleted names both; a
    // missing head is "needs review", not a lost race, so not_found wins.
    expect(
      classifyApiError(409, { error_summary: "path/not_found/conflict/" })
    ).toBe("not-found");
    // Only 409 means "this specific request could not be satisfied".
    expect(classifyApiError(500, { error_summary: "path/conflict/file/" })).toBe(
      "transient"
    );
  });

  it("reads rev and server_modified out of the Dropbox-API-Result header", () => {
    expect(
      parseDropboxApiResultHeader(
        JSON.stringify({
          name: "current.sightlines",
          rev: "0158f4c3b7a",
          server_modified: "2026-08-19T10:00:00Z"
        })
      )
    ).toEqual({ rev: "0158f4c3b7a", server_modified: "2026-08-19T10:00:00Z" });
  });

  it("tolerates an absent, malformed, or field-less API-Result header", () => {
    expect(parseDropboxApiResultHeader(null)).toBeNull();
    expect(parseDropboxApiResultHeader("")).toBeNull();
    expect(parseDropboxApiResultHeader("{not json")).toBeNull();
    expect(parseDropboxApiResultHeader("[]")).toBeNull();
    // A header with no rev parses to an empty result rather than throwing —
    // the caller decides what a missing rev means.
    expect(parseDropboxApiResultHeader(JSON.stringify({ rev: 7 }))).toEqual({});
  });

  it("parses Retry-After seconds and dates, null otherwise", () => {
    expect(parseRetryAfterMs("30")).toBe(30_000);
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs("not-a-date")).toBeNull();
    const now = Date.parse("2026-07-19T00:00:00Z");
    expect(parseRetryAfterMs("Sun, 19 Jul 2026 00:00:10 GMT", now)).toBe(10_000);
  });
});

describe("dropbox path construction", () => {
  it("sanitizes titles, stripping illegal path characters", () => {
    expect(sanitizeDropboxTitle('My/Show: "Winter" <2026>')).toBe("My Show Winter 2026");
    expect(sanitizeDropboxTitle("   ")).toBe("Untitled");
    expect(sanitizeDropboxTitle("Plain Title")).toBe("Plain Title");
  });

  it("makes filesystem-safe timestamps", () => {
    expect(filesystemSafeTimestamp("2026-07-19T14:30:05.123Z")).toBe(
      "2026-07-19T14-30-05-123Z"
    );
  });

  it("uses a readable folder with a short stable project id", () => {
    const path = buildBackupPath({
      projectId: "proj-abc-123",
      projectTitle: "Winter Show",
      timestampIso: "2026-07-19T14:30:05.000Z"
    });
    expect(path).toBe(
      "/backups/Winter Show — proj-abc/Winter Show 2026-07-19T14-30-05-000Z.sightlines"
    );
    expect(projectFolderPath("proj-abc-123", "Winter Show")).toBe(
      "/backups/Winter Show — proj-abc"
    );
  });

  it("puts the sync head under the full project id, with no title in the path", () => {
    expect(syncHeadPath("8f14e45f-ceea-467a-9a1e-2b4c0b2f9d31")).toBe(
      "/projects/8f14e45f-ceea-467a-9a1e-2b4c0b2f9d31/current.sightlines"
    );
    // Total: the path is a function of the id alone, so a rename can never
    // move a project's canonical copy.
    expect(syncHeadPath("")).toBe("/projects//current.sightlines");
  });

  it("reflects the current title while keeping the same identity suffix", () => {
    const a = buildBackupPath({
      projectId: "same-id",
      projectTitle: "Old Name",
      timestampIso: "2026-07-19T00:00:00.000Z"
    });
    const b = buildBackupPath({
      projectId: "same-id",
      projectTitle: "New Name",
      timestampIso: "2026-07-20T00:00:00.000Z"
    });
    expect(a.startsWith("/backups/Old Name — same-id/")).toBe(true);
    expect(b.startsWith("/backups/New Name — same-id/")).toBe(true);
  });

  it("keeps share snapshots outside automatic backup retention", () => {
    expect(
      buildSharePath({
        projectId: "proj-abc-123",
        projectTitle: "Winter Show",
        timestampIso: "2026-07-19T14:30:05.000Z"
      })
    ).toBe(
      "/shares/Winter Show — proj-abc/Winter Show 2026-07-19T14-30-05-000Z.sightlines"
    );
  });
});

describe("project folder name parsing", () => {
  it("round-trips a folder name built by projectFolderName", () => {
    const name = projectFolderName("abc12345-6789-dead-beef", "Winter Show");
    expect(name).toBe("Winter Show — abc12345");
    expect(parseProjectFolderName(name)).toEqual({
      title: "Winter Show",
      projectIdPrefix: "abc12345"
    });
  });

  it("splits at the LAST separator so a title may contain one itself", () => {
    const name = projectFolderName("zzz99999-0000", "Ways of Seeing — Part II");
    expect(parseProjectFolderName(name)).toEqual({
      title: "Ways of Seeing — Part II",
      projectIdPrefix: "zzz99999"
    });
  });

  it("rejects names that are not folder names Sightlines wrote", () => {
    // No separator at all — a legacy folder named with the bare project id
    // carries no title to recover.
    expect(parseProjectFolderName("abc12345-6789-dead-beef")).toBeNull();
    expect(parseProjectFolderName("Some Other Folder")).toBeNull();
    // Empty title or empty/oversized suffix.
    expect(parseProjectFolderName(" — abc12345")).toBeNull();
    expect(parseProjectFolderName("Winter Show — ")).toBeNull();
    expect(parseProjectFolderName("Winter Show — abc123456789")).toBeNull();
    // A suffix with whitespace is prose, not a project id.
    expect(parseProjectFolderName("Notes — see also")).toBeNull();
  });
});

describe("retention selection", () => {
  function entry(name: string, modified: string): DropboxFileEntry {
    return {
      ".tag": "file",
      name,
      path_lower: `/backups/p/${name.toLowerCase()}`,
      server_modified: modified
    };
  }

  it("returns nothing when at or under the cap", () => {
    const entries = [
      entry("a", "2026-07-01T00:00:00Z"),
      entry("b", "2026-07-02T00:00:00Z")
    ];
    expect(selectBackupsToPrune(entries, 5)).toEqual([]);
  });

  it("prunes the oldest beyond the cap, keeping the newest", () => {
    const entries = [
      entry("f", "2026-07-06T00:00:00Z"),
      entry("a", "2026-07-01T00:00:00Z"),
      entry("c", "2026-07-03T00:00:00Z"),
      entry("b", "2026-07-02T00:00:00Z"),
      entry("e", "2026-07-05T00:00:00Z"),
      entry("d", "2026-07-04T00:00:00Z")
    ];
    // keep 5 newest (b..f), prune the single oldest (a).
    expect(selectBackupsToPrune(entries, 5)).toEqual(["/backups/p/a"]);
  });

  it("ignores folder entries", () => {
    const entries: DropboxFileEntry[] = [
      { ".tag": "folder", name: "sub", server_modified: "2026-07-01T00:00:00Z" },
      entry("a", "2026-07-01T00:00:00Z")
    ];
    expect(selectBackupsToPrune(entries, 0)).toEqual(["/backups/p/a"]);
  });
});

describe("blob store helpers", () => {
  it("builds blob paths only from valid hashes", () => {
    expect(blobPath("a".repeat(64))).toBe("/blobs/" + "a".repeat(64));
    expect(() => blobPath("../x")).toThrow(RangeError);
    expect(() => blobPath("A".repeat(64))).toThrow(RangeError);
    expect(() => blobPath("a".repeat(63))).toThrow(RangeError);
  });

  it("computes the Dropbox content hash of empty bytes", async () => {
    expect(await dropboxContentHash(new Uint8Array())).toBe(
      createHash("sha256").update(Buffer.alloc(0)).digest("hex")
    );
  });

  it("hashes each 4 MB block then the concatenated digests", async () => {
    const block = 4 * 1024 * 1024;
    const bytes = new Uint8Array(block + 5).fill(7);
    const d1 = createHash("sha256").update(bytes.subarray(0, block)).digest();
    const d2 = createHash("sha256").update(bytes.subarray(block)).digest();
    const expected = createHash("sha256").update(Buffer.concat([d1, d2])).digest("hex");
    expect(await dropboxContentHash(bytes)).toBe(expected);
  });
});
