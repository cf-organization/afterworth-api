/**
 * VAULT FILE VIEWING — the API half of migration 0072.
 *
 * The database decides WHO may open a file and records what happened. This module does the part the
 * database cannot: it reads the stored object — never more of it than the ceiling allows — and proves
 * the bytes it is about to send are the bytes the owner approved.
 *
 * ── opening ──────────────────────────────────────────────────────────────────────────────────────
 *   authorize AS THE CALLER (records the ATTEMPT, returns its id) → bounded read → hash THAT buffer →
 *   release ON THE SERVER CONNECTION, naming the attempt (the last look: the same live approval the
 *   attempt was authorized under, the same version, and — for a grantee — a digest equal to the
 *   approval's; records the RELEASE) → send THAT SAME buffer.
 *   No link is issued, nothing is cached, and no range is served.
 *
 *   Zero bytes are sent when: the caller is refused, the object is missing, too large or cannot be
 *   read, the digest is missing or differs, or the last look says no. Every one of those is the SAME
 *   response — `404 file_not_available` — because a different status for "the bytes changed" than for
 *   "you were never allowed" would tell a refused caller something about a file they may not open.
 *
 *   ★ A CONTENT MISMATCH IS REPORTED, NOT JUST REFUSED. The computed digest is always handed to the
 *     release routine, which ends the approval and audits the finding when it differs.
 *
 * ── allowing ─────────────────────────────────────────────────────────────────────────────────────
 *   TWO STEPS, AND THE BYTES ARE ESTABLISHED IN THE FIRST — before the owner is shown any dialog.
 *   prepare: the owner's session opens a confirmation for an estate, a document, a person, a grant and
 *            a file version (ownership and all five checked first); the object is read once (bounded)
 *            and hashed; the digest is attested onto the confirmation; the owner is handed its opaque
 *            reference. That reference is what the dialog carries.
 *   allow  : the owner's session presents the reference (theirs, attested, unused, unexpired, and
 *            everything it names still true); the object is read AGAIN and hashed; the completing
 *            routine compares that digest with the attested one under the estate lock. Changed bytes
 *            are refused even when the path, the version and the five identities are unchanged.
 *   A reference is SINGLE USE: every answer to an Allow spends it — `allowed`, `already_allowed`
 *   and changed bytes — and the owner turning file viewing off spends every outstanding one for that
 *   grant. A spent, expired or foreign reference is one answer: `409 file_view_confirmation_invalid`.
 *
 * ── who may attest ───────────────────────────────────────────────────────────────────────────────
 *   A digest, a content mismatch and a release are stated ONLY through `serviceRpc` — routines a
 *   signed-in client has no privilege to execute. That connection is not itself authorization: each
 *   of those routines acts on a row the person's OWN session created (`rpc`, their JWT) and asks
 *   again whether that person is entitled. Every decision about WHO therefore still starts with `rpc`.
 *
 * ── bounded reads ────────────────────────────────────────────────────────────────────────────────
 *   Both reads go through `readBounded`: refused before the first byte when storage's own metadata, or
 *   the response's declared length, is missing a size or exceeds the ceiling; abandoned mid-stream the
 *   moment the bytes received exceed the ceiling or the declared size; abandoned on a time limit.
 *
 * ── the owner's advance instruction (migration 0078) ──────────────────────────────────────────
 *   "Let <person> open this file after my death" is a SEPARATE record with the same two-step,
 *   server-digested confirmation (prepare → confirm), and is withdrawn with `withdraw`. It is opened
 *   through the SAME door: the resolver's third opener, 'instruction', effective only once the estate
 *   is released. An instruction's open is bound to its digest exactly like an approval's.
 *
 * Everything here takes its collaborators as arguments, so the response behaviour is testable without
 * a database or a bucket. The route supplies the real ones.
 */

export interface RpcError { code?: string; message?: string }
export interface RpcAnswer {
  data: unknown; error: RpcError | null;
  /** Only when the call asked for it (`countRows`): how many rows the routine PRODUCED, as the database
   *  reported it — independent of how many the gateway let through. Null/absent when not reported. */
  count?: number | null;
}

/** The only routines `serviceRpc` may call. A closed list: the server connection states facts, nothing else. */
export const ATTESTING_ROUTINES = [
  "attest_document_file_view_confirmation", "complete_document_file_view_allow", "release_document_file_open",
  "attest_after_release_file_view", "complete_after_release_file_view",
] as const;
export type AttestingRoutine = (typeof ATTESTING_ROUTINES)[number];

export interface StoredObjectStream {
  /** The length the storage response declares, when it declares one. */
  declaredLength: number | null;
  body: ReadableStream<Uint8Array>;
}

export interface FileViewingDeps {
  /** Calls a routine AS THE SIGNED-IN CALLER (their JWT). Never the service role. */
  rpc: (fn: string, args: Record<string, unknown>, opts?: { countRows?: boolean }) => Promise<RpcAnswer>;
  /**
   * Calls one of the three ATTESTING routines on the API's server connection: the digest of bytes
   * this process read, and the release of a buffer it holds. Never a decision about who the caller is
   * — the routine reads that from a row the caller's own session created.
   */
  serviceRpc: (fn: AttestingRoutine, args: Record<string, unknown>) => Promise<RpcAnswer>;
  /**
   * Opens ONE stored object as a stream. The only use of elevated access; called only after a gate.
   * Must stop the transfer when `signal` aborts. `null` = no such object / not readable.
   */
  openObject: (path: string, signal: AbortSignal) => Promise<StoredObjectStream | null>;
  /** Lower-case hex SHA-256 of exactly these bytes. */
  sha256Hex: (bytes: Uint8Array) => Promise<string>;
  log?: (message: string) => void;
  /** Time allowed for one stored-object read. Injectable for tests only. */
  readTimeoutMs?: number;
}

const FALLBACK_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_READ_TIMEOUT_MS = 20_000;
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

const ceilingOf = (row: Record<string, unknown>): number => {
  const n = row.max_upload_bytes == null ? NaN : Number(row.max_upload_bytes);
  return Number.isFinite(n) && n > 0 ? n : FALLBACK_MAX_BYTES;
};

export type BoundedRead =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; why: "no_stored_size" | "stored_size_over_ceiling" | "not_readable" | "declared_over_ceiling"
        | "stream_over_ceiling" | "stream_over_stored_size" | "short_read" | "timeout" | "read_error" };

/**
 * ONE bounded read of one stored object.
 *   before any byte : storage's own size for the object must be known and within the ceiling, and the
 *                     response's declared length (when present) must not exceed it either;
 *   during buffering: the transfer is cancelled the moment the running total exceeds the ceiling or the
 *                     stored size — a lying header cannot make this hold more than `limit` bytes plus
 *                     the one chunk that crossed it;
 *   always          : a time limit, after which the transfer is aborted.
 * `storedSize` comes from the authorizing routine (storage.objects metadata), never from the client.
 */
export async function readBounded(
  deps: Pick<FileViewingDeps, "openObject" | "readTimeoutMs">, path: string, storedSize: unknown, maxBytes: number,
): Promise<BoundedRead> {
  const size = typeof storedSize === "number" ? storedSize : typeof storedSize === "string" && /^[0-9]+$/.test(storedSize) ? Number(storedSize) : NaN;
  if (!Number.isSafeInteger(size) || size < 0) return { ok: false, why: "no_stored_size" };
  if (size > maxBytes) return { ok: false, why: "stored_size_over_ceiling" };
  const limit = size;                       // size <= maxBytes: the tighter of the two bounds

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, deps.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const opened = await deps.openObject(path, controller.signal);
    if (opened == null) return { ok: false, why: timedOut ? "timeout" : "not_readable" };
    if (opened.declaredLength != null && opened.declaredLength > maxBytes) {
      await opened.body.cancel().catch(() => undefined);
      return { ok: false, why: "declared_over_ceiling" };
    }
    const aborted = new Promise<"aborted">((resolve) => {
      if (controller.signal.aborted) resolve("aborted");
      else controller.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
    });
    reader = opened.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const step = await Promise.race([reader.read(), aborted]);
      if (step === "aborted") {
        await reader.cancel().catch(() => undefined);
        return { ok: false, why: "timeout" };
      }
      if (step.done) break;
      total += step.value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        controller.abort();
        return { ok: false, why: total > maxBytes ? "stream_over_ceiling" : "stream_over_stored_size" };
      }
      chunks.push(step.value);
    }
    if (total !== size) return { ok: false, why: "short_read" };
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
    return { ok: true, bytes };
  } catch {
    return { ok: false, why: timedOut ? "timeout" : "read_error" };
  } finally {
    clearTimeout(timer);
  }
}

export async function openDocumentFile(deps: FileViewingDeps, documentId: string): Promise<Response> {
  const log = deps.log ?? (() => undefined);

  // 1 · every check, for this caller, now — and the ATTEMPT is recorded.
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
  if (!row || path.length === 0 || !Number.isInteger(version) || (opener !== "owner" && opener !== "grantee" && opener !== "instruction")) {
    return fileNotAvailable();
  }
  const approved = typeof row.content_sha256 === "string" ? row.content_sha256 : "";
  const approvalId = typeof row.approval_id === "string" && row.approval_id.length > 0 ? row.approval_id : null;
  const instructionId = typeof row.instruction_id === "string" && row.instruction_id.length > 0 ? row.instruction_id : null;
  // The attempt this caller's own session was just authorized for. Without one there is nothing the
  // release could be asked about — an answer from an older routine set is not served on trust.
  const attemptId = typeof row.attempt_id === "string" && row.attempt_id.length > 0 ? row.attempt_id : null;
  if (attemptId === null) return fileNotAvailable();
  // A grantee's open is bound to ONE approval and its bytes; an instruction's to ONE instruction and its
  // bytes (0078). Neither, no read — never "serve and hope".
  if (opener === "grantee" && (!DIGEST_RE.test(approved) || approvalId === null || instructionId !== null)) return fileNotAvailable();
  if (opener === "instruction" && (!DIGEST_RE.test(approved) || instructionId === null || approvalId !== null)) return fileNotAvailable();
  if (opener === "owner" && (approvalId !== null || instructionId !== null)) return fileNotAvailable();

  // 2 · ONE bounded read of the authorized object.
  const read = await readBounded(deps, path, row.stored_size_bytes, ceilingOf(row));
  if (!read.ok) {
    log(`open_file: stored object not served (${read.why})`);
    return fileNotAvailable();
  }
  const bytes = read.bytes;

  // 3 · the digest of THE buffer that would be sent.
  const actual = await deps.sha256Hex(bytes);
  if (!DIGEST_RE.test(actual)) return fileNotAvailable();
  if (opener !== "owner" && actual !== approved) log("open_file: stored bytes differ from the approved digest");

  // 4 · the last look, immediately before the buffer is released, stated on the server connection
  //     (a signed-in client cannot record a release): THIS attempt, and the digest of THIS buffer. The
  //     routine reads who asked from the attempt and decides again — the SAME live approval, the same
  //     version, the same digest — records the release, and on a content mismatch ends the approval
  //     and audits it. Anything but an explicit yes is a no.
  const release = await deps.serviceRpc("release_document_file_open", { p_attempt_id: attemptId, p_content_sha256: actual });
  if (release.error || release.data !== true) return fileNotAvailable();
  // Belt and braces: the routine said yes to a grantee only if the digests were equal. Never send on
  // a yes that contradicts what was computed here.
  if (opener !== "owner" && actual !== approved) return fileNotAvailable();

  // 5 · send the SAME buffer that was read and hashed.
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

/** 0078: the advance instruction's state for one grant. `instructed` and the 0072 `allowed` together name
 *  exactly the grants whose access a replacement of the file ends. */
export interface AfterReleaseState { eligible: boolean; instructed: boolean; withdrawable: boolean }
export interface FileViewGrantState { grantId: string; granteeUserId: string; eligible: boolean; allowed: boolean; afterRelease: AfterReleaseState }
export interface FileViewState { estateId: string | null; documentId: string; fileVersion: number | null; grants: FileViewGrantState[] }

/**
 * Owner-only. A `Response` is a refusal; otherwise the state.
 *
 * ★ THIS ANSWER DECIDES WHETHER AN OWNER IS WARNED BEFORE REPLACING A FILE, so "nobody holds a permission"
 *   must be something the database SAID — never what is left over when an answer could not be read:
 *     · a success that is not a list is refused (it used to become an empty list);
 *     · a row whose `eligible` or `allowed` is not a real boolean is refused (it used to read as false);
 *     · the three after-release columns are all booleans, or — on a database before 0078, which has no
 *       instructions at all — all absent on EVERY row. A partial or mixed set is refused (it used to read as
 *       "nothing instructed");
 *     · the list must be COMPLETE. The gateway caps how many rows a routine may return and answers 200 with
 *       the first N; the call asks the database for the exact row count and refuses a list of any other
 *       length, or an answer with no count.
 *   Every refusal is 502 `upstream_unexpected_shape`: the client shows no state and decides nothing from it.
 */
export async function readFileViewState(deps: FileViewingDeps, documentId: string): Promise<FileViewState | Response> {
  const r = await deps.rpc("document_file_view_state", { p_document_id: documentId }, { countRows: true });
  if (r.error) {
    if (r.error.code === "42501") return json(403, { error: "forbidden" });
    (deps.log ?? (() => undefined))(`file_view_state: failed (${r.error.code ?? "no code"})`);
    return json(502, { error: "upstream_error" });
  }
  const unreadable = (why: string): Response => {
    (deps.log ?? (() => undefined))(`file_view_state: unreadable answer (${why})`);
    return json(502, { error: "upstream_unexpected_shape" });
  };
  if (!Array.isArray(r.data)) return unreadable("not a list");
  const rows = r.data as Record<string, unknown>[];
  if (typeof r.count !== "number" || !Number.isInteger(r.count)) return unreadable("no row count");
  if (r.count !== rows.length) return unreadable("incomplete list");
  const AFTER = ["after_release_eligible", "after_release_instructed", "after_release_withdrawable"] as const;
  let fileVersion: number | null = null;
  let estateId: string | null = null;
  let before0078: boolean | null = null;
  const grants: FileViewGrantState[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object"
        || typeof row.grant_id !== "string" || typeof row.file_version !== "number"
        || typeof row.estate_id !== "string" || typeof row.grantee_user_id !== "string") {
      return unreadable("a row that cannot be bound");
    }
    if (typeof row.eligible !== "boolean" || typeof row.allowed !== "boolean") return unreadable("a permission flag is not a boolean");
    const absent = AFTER.every((k) => row[k] === undefined);
    if (!absent && !AFTER.every((k) => typeof row[k] === "boolean")) return unreadable("an after-release flag is not a boolean");
    if (before0078 !== null && before0078 !== absent) return unreadable("rows disagree about the after-release columns");
    before0078 = absent;
    fileVersion = row.file_version;
    estateId = row.estate_id;
    grants.push({
      grantId: row.grant_id, granteeUserId: row.grantee_user_id, eligible: row.eligible, allowed: row.allowed,
      // A database before 0078 has no instruction table: "nothing instructed" is a fact there, not a guess.
      afterRelease: absent
        ? { eligible: false, instructed: false, withdrawable: false }
        : { eligible: row.after_release_eligible as boolean, instructed: row.after_release_instructed as boolean, withdrawable: row.after_release_withdrawable as boolean },
    });
  }
  return { estateId, documentId, fileVersion, grants };
}

/** Exactly what the owner's confirmation is to be shown for. All five are required; none is inferred. */
export interface PrepareInput { estateId: string; documentId: string; granteeUserId: string; grantId: string; fileVersion: number }

const KNOWN_REFUSALS = [
  "file_view_binding_changed", "file_view_file_changed", "file_view_not_eligible", "file_view_confirmation_invalid",
  // 0078
  "after_release_not_eligible", "after_release_not_living", "after_release_released",
];

const allowRefusal = (error: RpcError, log: (m: string) => void, where: string): Response => {
  const message = error.message ?? "";
  if (error.code === "42501") return json(403, { error: "forbidden" });
  if (error.code === "P0001") {
    for (const known of KNOWN_REFUSALS) {
      if (message.includes(known)) return json(409, { error: known });
    }
    return json(400, { error: "invalid_request" });
  }
  log(`file view: ${where} failed (${error.code ?? "no code"})`);
  return json(502, { error: "upstream_error" });
};

/** One bounded read of the object a gate just authorized, and the SHA-256 of exactly those bytes. */
async function digestOf(deps: FileViewingDeps, row: Record<string, unknown>, log: (m: string) => void, where: string): Promise<string | null> {
  if (typeof row.storage_path !== "string" || row.storage_path.length === 0) return null;
  const read = await readBounded(deps, row.storage_path, row.stored_size_bytes, ceilingOf(row));
  if (!read.ok) {
    log(`file view: stored object not read for ${where} (${read.why})`);
    return null;
  }
  const digest = await deps.sha256Hex(read.bytes);
  return DIGEST_RE.test(digest) ? digest : null;
}

/**
 * BEFORE THE DIALOG. Opens a confirmation as the owner, reads the file, attests its digest, and
 * returns the opaque reference the dialog will carry. Nothing is approved here.
 */
export async function prepareDocumentFileView(deps: FileViewingDeps, input: PrepareInput): Promise<Response> {
  const log = deps.log ?? (() => undefined);

  // THE GATE FIRST, AS THE CALLER: ownership, the five-part binding, eligibility and the version.
  // Nothing is read from storage for a caller or a confirmation this refuses.
  const gate = await deps.rpc("begin_document_file_view_confirmation", {
    p_estate_id: input.estateId, p_document_id: input.documentId, p_grantee_user_id: input.granteeUserId,
    p_grant_id: input.grantId, p_file_version: input.fileVersion,
  });
  if (gate.error) return allowRefusal(gate.error, log, "confirmation");
  const row = firstRow(gate.data);
  if (!row) return json(502, { error: "upstream_unexpected_shape" });
  if (row.already_allowed === true) return json(200, { result: "already_allowed", fileVersion: input.fileVersion });
  const ref = typeof row.confirmation_id === "string" ? row.confirmation_id : "";
  const expiresAt = typeof row.expires_at === "string" ? row.expires_at : "";
  if (row.already_allowed !== false || ref.length === 0 || expiresAt.length === 0
      || typeof row.storage_path !== "string" || row.storage_path.length === 0) {
    return json(502, { error: "upstream_unexpected_shape" });
  }

  const digest = await digestOf(deps, row, log, "a confirmation");
  if (digest === null) return json(502, { error: "storage_error" });

  // The digest is stated on the server connection; the routine re-checks the requester and the binding.
  const attested = await deps.serviceRpc("attest_document_file_view_confirmation", { p_confirmation_id: ref, p_content_sha256: digest });
  if (attested.error) return allowRefusal(attested.error, log, "attest");
  if (attested.data !== true) return json(502, { error: "upstream_unexpected_shape" });
  // The digest itself is NOT returned: the reference is opaque, and the owner's device has no use for it.
  return json(200, { result: "ready", confirmationRef: ref, expiresAt, fileVersion: input.fileVersion });
}

/** THE OWNER PRESSED ALLOW. `confirmationRef` is the reference their dialog carried. */
export async function allowDocumentFileView(deps: FileViewingDeps, confirmationRef: string): Promise<Response> {
  const log = deps.log ?? (() => undefined);

  // AS THE CALLER: the reference is theirs, attested, unused and unexpired, and what it names still holds.
  const gate = await deps.rpc("authorize_document_file_view_allow", { p_confirmation_id: confirmationRef });
  if (gate.error) return allowRefusal(gate.error, log, "allow gate");
  const row = firstRow(gate.data);
  if (!row) return json(502, { error: "upstream_unexpected_shape" });
  if (row.already_allowed === true) return json(200, { result: "already_allowed" });
  if (row.already_allowed !== false || typeof row.storage_path !== "string" || row.storage_path.length === 0) {
    return json(502, { error: "upstream_unexpected_shape" });
  }

  // THE SECOND READ. What is stored NOW must be what was digested before the dialog was shown.
  const digest = await digestOf(deps, row, log, "an Allow");
  if (digest === null) return json(502, { error: "storage_error" });

  // The routine compares the two digests and asks everything again under the estate lock.
  const r = await deps.serviceRpc("complete_document_file_view_allow", { p_confirmation_id: confirmationRef, p_content_sha256: digest });
  if (r.error) return allowRefusal(r.error, log, "allow");
  if (r.data === "content_changed") return json(409, { error: "file_view_content_changed" });
  if (r.data !== "allowed" && r.data !== "already_allowed") return json(502, { error: "upstream_unexpected_shape" });
  return json(200, { result: r.data });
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

// ── the owner's advance instruction (0078) ─────────────────────────────────────────────────────

/**
 * BEFORE THE DIALOG: "let <person> open this file after my death". Opens a confirmation as the owner
 * (ownership, the five-part binding, the estate still living, the grant qualifying, the version), reads
 * the file, attests its digest, and returns the opaque reference the dialog will carry.
 */
export async function prepareAfterReleaseFileView(deps: FileViewingDeps, input: PrepareInput): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  const gate = await deps.rpc("begin_after_release_file_view", {
    p_estate_id: input.estateId, p_document_id: input.documentId, p_grantee_user_id: input.granteeUserId,
    p_grant_id: input.grantId, p_file_version: input.fileVersion,
  });
  if (gate.error) return allowRefusal(gate.error, log, "instruction confirmation");
  const row = firstRow(gate.data);
  if (!row) return json(502, { error: "upstream_unexpected_shape" });
  if (row.already_instructed === true) return json(200, { result: "already_instructed", fileVersion: input.fileVersion });
  const ref = typeof row.confirmation_id === "string" ? row.confirmation_id : "";
  const expiresAt = typeof row.expires_at === "string" ? row.expires_at : "";
  if (row.already_instructed !== false || ref.length === 0 || expiresAt.length === 0
      || typeof row.storage_path !== "string" || row.storage_path.length === 0) {
    return json(502, { error: "upstream_unexpected_shape" });
  }
  const digest = await digestOf(deps, row, log, "an instruction confirmation");
  if (digest === null) return json(502, { error: "storage_error" });
  const attested = await deps.serviceRpc("attest_after_release_file_view", { p_confirmation_id: ref, p_content_sha256: digest });
  if (attested.error) return allowRefusal(attested.error, log, "attest instruction");
  if (attested.data !== true) return json(502, { error: "upstream_unexpected_shape" });
  return json(200, { result: "ready", confirmationRef: ref, expiresAt, fileVersion: input.fileVersion });
}

/** THE OWNER CONFIRMED the instruction. The file is read again and must hash to the attested digest. */
export async function confirmAfterReleaseFileView(deps: FileViewingDeps, confirmationRef: string): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  const gate = await deps.rpc("authorize_after_release_file_view_confirm", { p_confirmation_id: confirmationRef });
  if (gate.error) return allowRefusal(gate.error, log, "instruction gate");
  const row = firstRow(gate.data);
  if (!row) return json(502, { error: "upstream_unexpected_shape" });
  if (row.already_instructed === true) return json(200, { result: "already_instructed" });
  if (row.already_instructed !== false || typeof row.storage_path !== "string" || row.storage_path.length === 0) {
    return json(502, { error: "upstream_unexpected_shape" });
  }
  const digest = await digestOf(deps, row, log, "an instruction confirm");
  if (digest === null) return json(502, { error: "storage_error" });
  const r = await deps.serviceRpc("complete_after_release_file_view", { p_confirmation_id: confirmationRef, p_content_sha256: digest });
  if (r.error) return allowRefusal(r.error, log, "instruction");
  if (r.data === "content_changed") return json(409, { error: "file_view_content_changed" });
  if (r.data !== "instructed" && r.data !== "already_instructed") return json(502, { error: "upstream_unexpected_shape" });
  return json(200, { result: r.data });
}

/** The owner withdraws the instruction for this grant. Refused after release (`409 after_release_released`). */
export async function withdrawAfterReleaseFileView(deps: FileViewingDeps, grantId: string): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  const r = await deps.rpc("withdraw_after_release_file_view", { p_grant_id: grantId });
  if (r.error) return allowRefusal(r.error, log, "withdraw instruction");
  if (r.data !== "withdrawn" && r.data !== "not_instructed") return json(502, { error: "upstream_unexpected_shape" });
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
