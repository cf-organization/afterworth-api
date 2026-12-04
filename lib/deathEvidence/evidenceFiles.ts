/**
 * Death-verification evidence bound to the bytes that were submitted (migration 0079).
 *
 * ★ TWO DOORS, ONE PATTERN (0072's). Each starts with a routine run AS THE CALLER, which applies every
 * check and records an attempt row in the caller's own name. Only then does this process touch storage
 * with the service credential, and only for the object that routine named. What it read is reported
 * back through an ATTESTING routine that acts on that attempt row alone — never a decision about who
 * the caller is.
 *
 *   submitDeathEvidence  — a representative sends one revision of one Vault document to one request.
 *                          The revision's bytes are read once, hashed, and copied to the private
 *                          `death-evidence` bucket; the receipt binds the copy. The owner can replace the
 *                          Vault file afterwards and the receipt still names the bytes that were sent.
 *   openDeathEvidenceFile — a reviewer (admin gate: MFA, fresh) fetches the copy bound to one receipt.
 *                          The DATABASE compares what was read against the recorded digest and decides
 *                          'verified' | 'mismatch' | 'missing'; bytes are sent only when verified. Opening
 *                          is recorded separately from the review decision.
 *
 * ★ A SEND PREPARED FOR A ATTACHES A OR IS REFUSED. The client names the revision. An existing receipt
 * for exactly that revision is returned unchanged (retries, a second sender, a late retry after the file
 * changed). Anything else must still be the current revision when the copy is recorded, or nothing is.
 *
 * ★ NO GENERAL VAULT ACCESS. The reviewer's door reads only `death-evidence/<the receipt's object>`.
 * Nothing here can name a Vault path for a reviewer, and nothing changes what any estate member may see.
 */
import type { RpcAnswer, StoredObjectStream } from "../vault/fileViewing.js";
import { readBounded } from "../vault/fileViewing.js";

export const EVIDENCE_BUCKET = "death-evidence";

export const EVIDENCE_ATTESTING_ROUTINES = [
  "complete_death_evidence_submission", "abandon_death_evidence_submission", "complete_death_evidence_file_open",
  // Removal of evidence copies (evidenceRemoval.ts): the gate and the outcome record, never a claim.
  "authorize_death_evidence_removal", "record_death_evidence_removal",
] as const;
export type EvidenceAttestingRoutine = (typeof EVIDENCE_ATTESTING_ROUTINES)[number];

export interface EvidenceFileDeps {
  /** A routine AS THE SIGNED-IN CALLER (their JWT). Never the service role. */
  rpc: (fn: string, args: Record<string, unknown>) => Promise<RpcAnswer>;
  /** One of the three attesting routines, on the server connection. */
  serviceRpc: (fn: EvidenceAttestingRoutine, args: Record<string, unknown>) => Promise<RpcAnswer>;
  /** Streams ONE Vault object (bucket `documents`) that a routine just named. null = not readable. */
  openVaultObject: (path: string, signal: AbortSignal) => Promise<StoredObjectStream | null>;
  /** Streams ONE evidence copy (bucket `death-evidence`) that a routine just named. */
  openEvidenceObject: (name: string, signal: AbortSignal) => Promise<StoredObjectStream | null>;
  /** Writes a NEW evidence copy; never overwrites. false = not written. */
  putEvidenceObject: (name: string, bytes: Uint8Array, mimeType: string) => Promise<boolean>;
  /** Removes ONE copy a routine named. true = storage accepted the removal. */
  removeEvidenceObject: (name: string) => Promise<boolean>;
  sha256Hex: (bytes: Uint8Array) => Promise<string>;
  log?: (message: string) => void;
  readTimeoutMs?: number;
}

const FALLBACK_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_READ_TIMEOUT_MS = 20_000;
const INLINE_TYPES = new Set(["application/pdf", "image/jpeg", "image/png", "image/heic"]);

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

const firstRow = (data: unknown): Record<string, unknown> | null =>
  Array.isArray(data) && data.length > 0 && data[0] !== null && typeof data[0] === "object"
    ? (data[0] as Record<string, unknown>)
    : null;

const ceilingOf = (v: unknown): number => {
  const n = v == null ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : FALLBACK_MAX_BYTES;
};

/** The representative's refusals that are decisions, passed to the app by name. */
const SUBMIT_REFUSALS = new Set([
  "case_not_open", "doc_not_in_estate", "evidence_file_changed", "evidence_file_unavailable", "invalid_file_version",
]);

export interface SubmitInput { caseId: string; documentId: string; fileVersion: number }

export async function submitDeathEvidence(deps: EvidenceFileDeps, input: SubmitInput): Promise<Response> {
  const log = deps.log ?? (() => undefined);

  // 1 · every check, as the representative; an attempt is recorded, or the existing receipt returned.
  const begun = await deps.rpc("begin_death_evidence_submission", {
    p_case: input.caseId, p_document: input.documentId, p_file_version: input.fileVersion,
  });
  if (begun.error) {
    const msg = (begun.error.message ?? "").trim();
    if (begun.error.code === "42501") return json(403, { error: "not_authorized" });
    if (begun.error.code === "P0001" && SUBMIT_REFUSALS.has(msg)) return json(409, { error: msg });
    // A database without 0079: there is no revision-bound send, so there is nothing to send to.
    if (begun.error.code === "PGRST202") return json(409, { error: "not_supported" });
    log(`submit_death_evidence: begin failed (${begun.error.code ?? "no code"})`);
    return json(502, { error: "upstream_error" });
  }
  const row = firstRow(begun.data);
  if (!row) return json(502, { error: "upstream_unexpected_shape" });
  if (typeof row.existing_evidence_id === "string" && row.existing_evidence_id.length > 0) {
    return json(200, { result: "existing", evidenceId: row.existing_evidence_id, fileVersion: input.fileVersion });
  }
  const submissionId = typeof row.submission_id === "string" ? row.submission_id : "";
  const sourcePath = typeof row.source_path === "string" ? row.source_path : "";
  const objectName = typeof row.evidence_object === "string" ? row.evidence_object : "";
  const mimeType = typeof row.mime_type === "string" ? row.mime_type : "application/octet-stream";
  if (!submissionId || !sourcePath || !objectName) return json(502, { error: "upstream_unexpected_shape" });

  const abandon = async (why: string) => {
    const r = await deps.serviceRpc("abandon_death_evidence_submission", { p_submission: submissionId, p_reason: why });
    if (r.error) log(`submit_death_evidence: abandon failed (${r.error.code ?? "no code"})`);
  };

  // 2 · read the revision the routine named, bounded by its recorded size and the policy ceiling.
  const read = await readBounded(
    { openObject: deps.openVaultObject, readTimeoutMs: deps.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS },
    sourcePath, row.source_size_bytes, ceilingOf(row.max_upload_bytes));
  if (!read.ok) {
    await abandon(read.why);
    return json(409, { error: "evidence_file_unreadable" });
  }

  // 3 · hash exactly those bytes and keep them.
  const sha256 = await deps.sha256Hex(read.bytes);
  if (!(await deps.putEvidenceObject(objectName, read.bytes, mimeType))) {
    await abandon("copy_failed");
    return json(502, { error: "storage_error" });
  }

  // 4 · bind, if the revision is still the one this attempt was for.
  const done = await deps.serviceRpc("complete_death_evidence_submission", {
    p_submission: submissionId, p_evidence_object: objectName, p_sha256: sha256, p_size_bytes: read.bytes.byteLength,
  });
  if (done.error) {
    // The outcome is unknown: the receipt may have been recorded. Keep the copy (it may be bound) and let
    // the app check the request; a retry of the same revision returns the receipt if it exists.
    log(`submit_death_evidence: complete failed (${done.error.code ?? "no code"})`);
    return json(502, { error: "upstream_error" });
  }
  const result = firstRow(done.data);
  const outcome = result && typeof result.outcome === "string" ? result.outcome : "";
  const evidenceId = result && typeof result.evidence_id === "string" ? result.evidence_id : null;
  if (outcome === "bound" && evidenceId) {
    return json(201, { result: "recorded", evidenceId, fileVersion: input.fileVersion });
  }
  // Every other answer leaves this copy unbound. It is NOT removed here: the only way an evidence copy is
  // removed is claim -> gate -> remove -> record (evidenceRemoval.ts), so a deletion pause, or a database
  // without the 0070 gate, holds for this path too. The attempt is closed ('joined' / 'refused'), so the
  // copy can never be bound, and the orphan sweep claims it as an abandoned copy once removal is allowed.
  if (outcome === "joined" && evidenceId) {
    return json(200, { result: "existing", evidenceId, fileVersion: input.fileVersion });
  }
  if (outcome === "file_changed") return json(409, { error: "evidence_file_changed" });
  if (outcome === "case_not_open") return json(409, { error: "case_not_open" });
  if (outcome === "not_authorized") return json(403, { error: "not_authorized" });
  log(`submit_death_evidence: not recorded (${outcome || "no outcome"})`);
  return json(502, { error: "not_recorded" });
}

type UpToRead = { ok: true; bytes: Uint8Array } | { ok: false; why: "not_readable" | "over_ceiling" | "timeout" | "read_error" };

/** Reads one object whole, up to a ceiling, without assuming its size: the database compares. */
async function readUpTo(
  open: (name: string, signal: AbortSignal) => Promise<StoredObjectStream | null>, name: string, maxBytes: number, timeoutMs: number,
): Promise<UpToRead> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const opened = await open(name, controller.signal);
    if (opened == null) return { ok: false, why: timedOut ? "timeout" : "not_readable" };
    if (opened.declaredLength != null && opened.declaredLength > maxBytes) {
      await opened.body.cancel().catch(() => undefined);
      return { ok: false, why: "over_ceiling" };
    }
    const reader = opened.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      total += step.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, why: "over_ceiling" };
      }
      chunks.push(step.value);
    }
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

/** Why the reviewer cannot be shown the file, in words the console shows. */
export const OPEN_REFUSALS = {
  evidence_file_unbound: "This item was sent before files were kept with each submission. Which file was sent is not known, so it cannot be opened or accepted.",
  evidence_file_missing: "The submitted file could not be retrieved. It cannot be accepted.",
  evidence_file_mismatch: "The stored file does not match the file that was submitted. It cannot be accepted.",
  evidence_open_expired: "The file check took too long and was not recorded. Try opening it again.",
} as const;

export async function openDeathEvidenceFile(deps: EvidenceFileDeps, evidenceId: string): Promise<Response> {
  const log = deps.log ?? (() => undefined);

  // 1 · the admin gate (MFA, fresh) and THIS receipt's copy; the open attempt is recorded.
  const auth = await deps.rpc("admin_authorize_death_evidence_file", { p_evidence: evidenceId });
  if (auth.error) {
    const msg = auth.error.message ?? "";
    if (auth.error.code === "42501") {
      const sentinel = msg.includes("stale_token_reauth_required") ? "stale_token_reauth_required"
        : msg.includes("mfa_required") ? "mfa_required"
        : msg.includes("admin_required") ? "admin_required"
        : "forbidden";
      return json(403, { error: sentinel });
    }
    if (auth.error.code === "P0002") return json(404, { error: "evidence_not_found" });
    if (auth.error.code === "P0001" && msg.trim() === "evidence_file_unbound") {
      return json(409, { error: "evidence_file_unbound", reason: OPEN_REFUSALS.evidence_file_unbound });
    }
    log(`view_death_evidence: authorize failed (${auth.error.code ?? "no code"})`);
    return json(502, { error: "upstream_error" });
  }
  const row = firstRow(auth.data);
  const openId = row && typeof row.open_id === "string" ? row.open_id : "";
  const objectName = row && typeof row.evidence_object === "string" ? row.evidence_object : "";
  const mimeType = row && typeof row.evidence_mime_type === "string" ? row.evidence_mime_type : "application/octet-stream";
  if (!row || !openId || !objectName) return json(502, { error: "upstream_unexpected_shape" });
  const ceiling = ceilingOf(row.max_upload_bytes);

  // 2 · read the copy whole; the database decides whether it is the submitted file.
  const read = await readUpTo(deps.openEvidenceObject, objectName, ceiling, deps.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS);
  const observed = read.ok
    ? { p_observed_sha256: await deps.sha256Hex(read.bytes), p_observed_size: read.bytes.byteLength }
    : read.why === "over_ceiling"
      ? { p_observed_sha256: null, p_observed_size: ceiling + 1 }
      : { p_observed_sha256: null, p_observed_size: null };
  const done = await deps.serviceRpc("complete_death_evidence_file_open", { p_open: openId, ...observed });
  if (done.error) {
    log(`view_death_evidence: check not recorded (${done.error.code ?? "no code"})`);
    return json(502, { error: "upstream_error" });
  }
  const outcome = typeof done.data === "string" ? done.data : "";
  if (outcome === "verified" && read.ok) {
    return new Response(read.bytes as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": mimeType,
        "Content-Length": String(read.bytes.byteLength),
        "Content-Disposition": INLINE_TYPES.has(mimeType) ? "inline" : "attachment",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Evidence-Sha256": observed.p_observed_sha256 as string,
      },
    });
  }
  if (outcome === "mismatch") return json(409, { error: "evidence_file_mismatch", reason: OPEN_REFUSALS.evidence_file_mismatch });
  if (outcome === "missing") return json(409, { error: "evidence_file_missing", reason: OPEN_REFUSALS.evidence_file_missing });
  return json(409, { error: "evidence_open_expired", reason: OPEN_REFUSALS.evidence_open_expired });
}
