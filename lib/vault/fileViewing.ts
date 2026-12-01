/**
 * VAULT FILE VIEWING — the API half of migration 0072.
 *
 * The database decides WHO may open a file and records each open (`authorize_document_file_open`).
 * This module does the part the database cannot: it reads the stored object and proves the bytes it
 * is about to send are the bytes the owner approved.
 *
 * ── opening ──────────────────────────────────────────────────────────────────────────────────────
 *   authorize (records the open) → ONE full read → size ceiling → for a grantee, hash THAT buffer and
 *   compare with the digest in the approval → look again (still permitted, still that version) → send
 *   THAT SAME buffer. No link is issued, nothing is cached, and no range is served.
 *
 *   Zero bytes are sent when: the caller is refused, the object cannot be read, the digest is missing
 *   or differs, or the second look says no. Every one of those is the SAME response — `404
 *   file_not_available` — because a different status for "the bytes changed" than for "you were never
 *   allowed" would tell a refused caller something about a file they may not open.
 *
 * ── allowing ─────────────────────────────────────────────────────────────────────────────────────
 *   The owner's confirmation was shown for one file version. The owner gate runs FIRST
 *   (`document_file_view_state`, owner-only), so no stored object is read on behalf of a caller who is
 *   not the estate owner. Then the current object is read once, hashed, and the routine is asked to
 *   record (grant, version, digest); it refuses if the version is no longer the one shown.
 *
 * Everything here takes its collaborators as arguments, so the response behaviour is testable without
 * a database or a bucket. The route supplies the real ones.
 */

export interface RpcError { code?: string; message?: string }
export interface RpcAnswer { data: unknown; error: RpcError | null }

export interface FileViewingDeps {
  /** Calls a routine AS THE SIGNED-IN CALLER (their JWT). Never the service role. */
  rpc: (fn: string, args: Record<string, unknown>) => Promise<RpcAnswer>;
  /** Reads one stored object in full. The only use of elevated access; called only after a gate. */
  download: (path: string) => Promise<Uint8Array | null>;
  /** Lower-case hex SHA-256 of exactly these bytes. */
  sha256Hex: (bytes: Uint8Array) => Promise<string>;
  log?: (message: string) => void;
}

const FALLBACK_MAX_BYTES = 25 * 1024 * 1024;
const DIGEST_RE = /^[0-9a-f]{64}$/;
/** What a signed-in viewer can be shown inline. Anything else is sent as opaque bytes. */
const INLINE_TYPES = new Set(["application/pdf", "image/jpeg", "image/png", "image/heic"]);

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/** THE refusal. One status, one body, no reason. */
export const fileNotAvailable = (): Response => json(404, { error: "file_not_available" });

const firstRow = (data: unknown): Record<string, unknown> | null =>
  Array.isArray(data) && data.length > 0 && data[0] !== null && typeof data[0] === "object"
    ? (data[0] as Record<string, unknown>)
    : null;

/** Constant-time comparison of two equal-length hex strings. */
function sameDigest(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function openDocumentFile(deps: FileViewingDeps, documentId: string): Promise<Response> {
  const log = deps.log ?? (() => undefined);

  // 1 · every check, for this caller, now — and the open is recorded.
  const auth = await deps.rpc("authorize_document_file_open", { p_document_id: documentId });
  if (auth.error) {
    // P0002 is the routine's one refusal. Anything else is an upstream fault, not a decision.
    // PGRST202 = the routine does not exist: a database without 0072. Nothing can be opened there,
    // which is the same answer, not a fault.
    if (auth.error.code === "P0002" || auth.error.code === "42501" || auth.error.code === "PGRST202") return fileNotAvailable();
    log(`open_file: authorize failed (${auth.error.code ?? "no code"})`);
    return json(502, { error: "upstream_error" });
  }
  const row = firstRow(auth.data);
  const path = row && typeof row.storage_path === "string" ? row.storage_path : "";
  const opener = row && typeof row.opener === "string" ? row.opener : "";
  const version = row && typeof row.file_version === "number" ? row.file_version : NaN;
  if (!row || path.length === 0 || !Number.isInteger(version) || (opener !== "owner" && opener !== "grantee")) {
    return fileNotAvailable();
  }
  const approved = typeof row.content_sha256 === "string" ? row.content_sha256 : "";
  // A grantee's open is bound to approved bytes. No digest, no bytes — never "serve and hope".
  if (opener === "grantee" && !DIGEST_RE.test(approved)) return fileNotAvailable();
  const maxBytes = row.max_upload_bytes != null && Number.isFinite(Number(row.max_upload_bytes))
    ? Number(row.max_upload_bytes) : FALLBACK_MAX_BYTES;

  // 2 · ONE full read of the authorized object.
  let bytes: Uint8Array | null;
  try {
    bytes = await deps.download(path);
  } catch {
    bytes = null;
  }
  if (bytes == null) {
    log("open_file: stored object could not be read");
    return fileNotAvailable();
  }
  if (bytes.byteLength > maxBytes) {
    log("open_file: stored object exceeds the upload ceiling");
    return fileNotAvailable();
  }

  // 3 · a grantee gets the approved bytes or nothing.
  if (opener === "grantee") {
    const actual = await deps.sha256Hex(bytes);
    if (!sameDigest(actual, approved)) {
      log("open_file: stored bytes differ from the approved digest");
      return fileNotAvailable();
    }
  }

  // 4 · the second look, immediately before the first byte: still permitted, still THIS version.
  const again = await deps.rpc("confirm_document_file_open", { p_document_id: documentId, p_file_version: version });
  if (again.error || again.data !== true) return fileNotAvailable();

  // 5 · send the SAME buffer that was read (and, for a grantee, hashed).
  const mime = typeof row.mime_type === "string" && INLINE_TYPES.has(row.mime_type) ? row.mime_type : "application/octet-stream";
  const body = new Blob([bytes as BlobPart]).stream();
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": mime,
      "Content-Length": String(bytes.byteLength),
      "Content-Disposition": "inline",
      "Cache-Control": "no-store, private",
      "Accept-Ranges": "none",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export interface FileViewGrantState { grantId: string; eligible: boolean; allowed: boolean }
export interface FileViewState { fileVersion: number; grants: FileViewGrantState[] }

/** Owner-only. A `Response` is a refusal; otherwise the state. */
export async function readFileViewState(deps: FileViewingDeps, documentId: string): Promise<FileViewState | Response> {
  const r = await deps.rpc("document_file_view_state", { p_document_id: documentId });
  if (r.error) {
    if (r.error.code === "42501") return json(403, { error: "forbidden" });
    (deps.log ?? (() => undefined))(`file_view_state: failed (${r.error.code ?? "no code"})`);
    return json(502, { error: "upstream_error" });
  }
  const rows = Array.isArray(r.data) ? (r.data as Record<string, unknown>[]) : [];
  let fileVersion = NaN;
  const grants: FileViewGrantState[] = [];
  for (const row of rows) {
    if (typeof row.grant_id !== "string" || typeof row.file_version !== "number") return json(502, { error: "upstream_unexpected_shape" });
    fileVersion = row.file_version;
    grants.push({ grantId: row.grant_id, eligible: row.eligible === true, allowed: row.allowed === true });
  }
  return { fileVersion, grants };
}

export interface AllowInput { documentId: string; grantId: string; fileVersion: number }

export async function allowDocumentFileView(deps: FileViewingDeps, input: AllowInput): Promise<Response> {
  const log = deps.log ?? (() => undefined);

  // The OWNER GATE FIRST. Nothing is read from storage for a caller this refuses.
  const state = await readFileViewState(deps, input.documentId);
  if (state instanceof Response) return state;
  const grant = state.grants.find((g) => g.grantId.toLowerCase() === input.grantId.toLowerCase());
  if (!grant || !grant.eligible) return json(409, { error: "file_view_not_eligible" });
  if (state.fileVersion !== input.fileVersion) return json(409, { error: "file_view_file_changed" });
  if (grant.allowed) return json(200, { result: "already_allowed", fileVersion: state.fileVersion });

  // The owner may read their own file; the path comes from the owner's own authorized open.
  const auth = await deps.rpc("authorize_document_file_open", { p_document_id: input.documentId });
  const row = auth.error ? null : firstRow(auth.data);
  if (!row || row.opener !== "owner" || typeof row.storage_path !== "string" || row.file_version !== input.fileVersion) {
    // The version moved between the two reads, or the file is not one this door serves.
    return json(409, { error: "file_view_file_changed" });
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await deps.download(row.storage_path);
  } catch {
    bytes = null;
  }
  if (bytes == null) {
    log("allow_file_view: stored object could not be read");
    return json(502, { error: "storage_error" });
  }
  const digest = await deps.sha256Hex(bytes);

  const r = await deps.rpc("allow_document_file_view", {
    p_grant_id: input.grantId, p_file_version: input.fileVersion, p_content_sha256: digest,
  });
  if (r.error) {
    const message = r.error.message ?? "";
    if (r.error.code === "42501") return json(403, { error: "forbidden" });
    if (r.error.code === "P0001" && message.includes("file_view_file_changed")) return json(409, { error: "file_view_file_changed" });
    if (r.error.code === "P0001" && message.includes("file_view_not_eligible")) return json(409, { error: "file_view_not_eligible" });
    log(`allow_file_view: failed (${r.error.code ?? "no code"})`);
    return json(r.error.code === "P0001" ? 400 : 502, { error: r.error.code === "P0001" ? "invalid_request" : "upstream_error" });
  }
  if (r.data !== "allowed" && r.data !== "already_allowed") return json(502, { error: "upstream_unexpected_shape" });
  return json(200, { result: r.data, fileVersion: input.fileVersion });
}

export async function turnOffDocumentFileView(deps: FileViewingDeps, grantId: string): Promise<Response> {
  const r = await deps.rpc("turn_off_document_file_view", { p_grant_id: grantId });
  if (r.error) {
    if (r.error.code === "42501") return json(403, { error: "forbidden" });
    (deps.log ?? (() => undefined))(`turn_off_file_view: failed (${r.error.code ?? "no code"})`);
    return json(502, { error: "upstream_error" });
  }
  if (r.data !== "turned_off" && r.data !== "already_off") return json(502, { error: "upstream_unexpected_shape" });
  return json(200, { result: r.data });
}

/**
 * The display hint for the documents list: which of these the caller could open right now.
 * ★ FAILS CLOSED AND QUIETLY. A database without 0072 has no such routine; the list must still load,
 *   with nothing marked openable. A hint is never permission, so an empty set is always safe.
 */
export async function readOpenableDocumentIds(
  rpc: FileViewingDeps["rpc"], estateId: string,
): Promise<Set<string>> {
  try {
    const r = await rpc("document_file_view_hints", { p_estate_id: estateId });
    if (r.error || !Array.isArray(r.data)) return new Set();
    const ids = new Set<string>();
    for (const row of r.data as Record<string, unknown>[]) {
      if (row && typeof row.document_id === "string") ids.add(row.document_id.toLowerCase());
    }
    return ids;
  } catch {
    return new Set();
  }
}
