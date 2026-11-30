/**
 * GUARDED STORAGE REMOVAL — the one way bytes leave the `documents` bucket.
 *
 * ★ THE RULE. A path is handed to the remover only after the database has answered, for THAT path,
 *   "claimed for deletion, and no document points at it" (`authorize_storage_removal`, migration 0070).
 *   The gate makes that answer PERMANENT before it gives it — an immutable authorization for the exact
 *   bucket and path — because the remove is a separate call that lands after the gate's transaction and
 *   its lock have ended. Nothing that happens to the queue row or the estate in that gap can make the
 *   path attachable again.
 *   Three callers used to remove whatever path they were holding — the owner-immediate purge, the
 *   scheduled purge drain and the orphan sweep — and none of them asked whether the file was live.
 *
 * ★ FAIL CLOSED, AND SAY SO. If the gate cannot be consulted — the routine is not deployed yet, or the
 *   call errors — NOTHING is removed and the result says which. A deletion that waits is recoverable;
 *   a live file that was deleted is not. Callers surface `guard` so a paused purge is never silent.
 *
 * ★ PURE. The gate and the remover are injected. The route supplies the service-role client; the tests
 *   supply a scripted remover and a model of the gate. This module never creates a client, never reads
 *   an environment variable, and never touches a stored file itself.
 */

/** The only bucket the gate knows about. A row naming any other bucket is not removed. */
export const GUARDED_BUCKET = "documents";

export const LIVE_PATH_PROTECTED = "live_path_protected";

export interface GateRow {
  readonly object_path: string;
  readonly removable: boolean;
  readonly reason: string | null;
}

export type GateAnswer =
  | { readonly ok: true; readonly rows: readonly GateRow[] }
  /** `unavailable`: the routine does not exist on this database. `error`: it exists and failed. */
  | { readonly ok: false; readonly why: "unavailable" | "error" };

export type RemovalGate = (paths: readonly string[]) => Promise<GateAnswer>;

/** Removes ONE object. Resolves to an error message, or null when storage reported success. */
export type Remover = (bucket: string, path: string) => Promise<string | null>;

export type BlockReason = "live" | "not_claimed" | "not_authorized" | "unsupported_bucket";

export interface RemovalItem {
  readonly bucket: string;
  readonly path: string;
}

/**
 * What is known about the gate after a call.
 *   ok           the gate was asked and answered
 *   not_checked  the gate was NOT asked — there was nothing to put to it. Says nothing about whether it works.
 *   unavailable  the routine does not exist on this database
 *   error        the routine exists and the call failed
 */
export type GuardState = "ok" | "not_checked" | "unavailable" | "error";

export interface RemovalOutcome {
  /** Only `ok` means the gate answered. `not_checked` is not evidence that it would have. */
  readonly guard: GuardState;
  readonly removed: readonly string[];
  readonly blocked: readonly { readonly path: string; readonly reason: BlockReason }[];
  readonly failed: readonly { readonly path: string; readonly error: string }[];
}

const KNOWN_REASONS: readonly string[] = ["live", "not_claimed"];

/**
 * Ask the gate about every path, then remove exactly the ones it released — one at a time, so each
 * path has its own outcome and a failure on one never hides the result of another.
 */
export async function removeGuarded(
  deps: { readonly gate: RemovalGate; readonly remove: Remover },
  items: readonly RemovalItem[]
): Promise<RemovalOutcome> {
  const blocked: { path: string; reason: BlockReason }[] = [];
  const candidates: string[] = [];
  for (const it of items) {
    if (it.bucket !== GUARDED_BUCKET) blocked.push({ path: it.path, reason: "unsupported_bucket" });
    else if (it.path.length === 0) blocked.push({ path: it.path, reason: "not_authorized" });
    else if (!candidates.includes(it.path)) candidates.push(it.path);
  }
  // ★ NOTHING TO ASK IS NOT "THE GATE IS FINE". No call was made, so nothing is claimed about it.
  if (candidates.length === 0) return { guard: "not_checked", removed: [], blocked, failed: [] };

  const answer = await deps.gate(candidates);
  if (!answer.ok) return { guard: answer.why, removed: [], blocked, failed: [] };

  // ★ ONLY AN EXPLICIT `removable: true` FOR THE EXACT PATH RELEASES IT. A path the gate did not mention,
  //   mentioned twice inconsistently, or answered with anything but boolean true stays where it is.
  const verdict = new Map<string, GateRow>();
  const conflicted = new Set<string>();
  for (const row of answer.rows) {
    const prior = verdict.get(row.object_path);
    if (prior !== undefined && prior.removable !== row.removable) conflicted.add(row.object_path);
    verdict.set(row.object_path, row);
  }

  const removed: string[] = [];
  const failed: { path: string; error: string }[] = [];
  for (const path of candidates) {
    const row = verdict.get(path);
    if (row === undefined || conflicted.has(path)) { blocked.push({ path, reason: "not_authorized" }); continue; }
    if (row.removable !== true) {
      const reason = row.reason !== null && KNOWN_REASONS.includes(row.reason) ? (row.reason as BlockReason) : "not_authorized";
      blocked.push({ path, reason });
      continue;
    }
    const error = await deps.remove(GUARDED_BUCKET, path);
    if (error === null) removed.push(path);
    else failed.push({ path, error });
  }
  return { guard: "ok", removed, blocked, failed };
}

/** The minimal shape of the service-role client this module needs — so tests need no SDK. */
export interface GateClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;
}

/** PostgREST "function not found in the schema cache" and Postgres "undefined function". */
const MISSING_ROUTINE = new Set(["PGRST202", "42883"]);
export const isMissingRoutine = (code: string | undefined): boolean => MISSING_ROUTINE.has(code ?? "");

export function makeRemovalGate(client: GateClient): RemovalGate {
  return async (paths) => {
    let data: unknown; let error: { code?: string; message?: string } | null;
    try {
      ({ data, error } = await client.rpc("authorize_storage_removal", { p_paths: [...paths] }));
    } catch {
      return { ok: false, why: "error" };      // a thrown transport error is an unreachable gate, never a release
    }
    if (error) return { ok: false, why: MISSING_ROUTINE.has(error.code ?? "") ? "unavailable" : "error" };
    if (!Array.isArray(data)) return { ok: false, why: "error" };
    const rows: GateRow[] = [];
    for (const r of data as Record<string, unknown>[]) {
      if (typeof r?.object_path !== "string" || typeof r.removable !== "boolean") return { ok: false, why: "error" };
      rows.push({ object_path: r.object_path, removable: r.removable, reason: typeof r.reason === "string" ? r.reason : null });
    }
    return { ok: true, rows };
  };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════
// THE THREE CALLERS, as pure orchestration. The route supplies the clients; nothing here knows HTTP.
// ════════════════════════════════════════════════════════════════════════════════════════════════

export type PurgeOneResult =
  | { readonly kind: "purged" }
  /** A document points at the path, or the gate would not release it. NOT removed. */
  | { readonly kind: "protected"; readonly reason: BlockReason }
  | { readonly kind: "failed"; readonly error: string }
  /** The gate could not be consulted. NOT removed, and the caller records nothing. */
  | { readonly kind: "guard"; readonly why: "unavailable" | "error" };

/** One object's trip through the gate and, if released, the remover. Records nothing. */
export async function purgeOne(deps: { readonly gate: RemovalGate; readonly remove: Remover }, item: RemovalItem): Promise<PurgeOneResult> {
  return classify(await removeGuarded(deps, [item]));
}

/** `purged` and `failed` are the two outcomes in which the storage remover was actually called. */
export const removalWasAttempted = (r: PurgeOneResult): boolean => r.kind === "purged" || r.kind === "failed";

function classify(o: RemovalOutcome): PurgeOneResult {
  if (o.guard === "unavailable" || o.guard === "error") return { kind: "guard", why: o.guard };
  if (o.removed.length === 1) return { kind: "purged" };
  if (o.failed.length === 1) return { kind: "failed", error: o.failed[0]!.error };
  return { kind: "protected", reason: o.blocked[0]?.reason ?? "not_authorized" };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════
// RECORDING. What happened to a queue item is written against the item's id AND the bucket and path
// that were handed to the gate and the remover — the three travel together from the read to the write.
// ════════════════════════════════════════════════════════════════════════════════════════════════

/** A queue item as it was READ. `bucket` and `path` are what is put to the gate, to storage, and to the record. */
export interface PurgeItem {
  readonly id: string;
  readonly bucket: string;
  readonly path: string;
}

/** What the server attests. `protected` means storage was NOT called. */
export type PurgeOutcome = "removed" | "remove_failed" | "protected";

/**
 * What the database did with the attestation.
 *   recorded        the item still named that bucket and path and now carries the outcome
 *   already_purged  it matched and was already purged: left as it is (a late failure reverses nothing)
 *   row_missing     no item has that id any more
 *   row_repointed   the item now names a different bucket or path — it was NOT updated
 *   not_authorized  a storage outcome was attested for a path the gate never released
 *   error           the write could not be made or its answer could not be read. Nothing is assumed.
 */
export type RecordAnswer = "recorded" | "already_purged" | "row_missing" | "row_repointed" | "not_authorized" | "error";

export type PurgeRecorder = (item: PurgeItem, outcome: PurgeOutcome, error: string | null) => Promise<RecordAnswer>;

const RECORD_ANSWERS: readonly string[] = ["recorded", "already_purged", "row_missing", "row_repointed", "not_authorized"];

/** Only these two mean the queue now tells the truth about the item. */
export const queueReflects = (a: RecordAnswer): boolean => a === "recorded" || a === "already_purged";

export function makePurgeRecorder(client: GateClient): PurgeRecorder {
  return async (item, outcome, error) => {
    let data: unknown; let rpcError: { code?: string; message?: string } | null;
    try {
      ({ data, error: rpcError } = await client.rpc("record_storage_purge_outcome", {
        p_outbox_id: item.id, p_bucket: item.bucket, p_path: item.path, p_outcome: outcome, p_error: error,
      }));
    } catch {
      return "error";
    }
    // ★ ONLY THE DATABASE'S OWN WORD COUNTS. An error, an empty answer or an unknown word is `error` —
    //   never "recorded". The absence of an error is not evidence that a row was changed.
    if (rpcError) return "error";
    return typeof data === "string" && RECORD_ANSWERS.includes(data) ? (data as RecordAnswer) : "error";
  };
}

export interface PurgeRecorded {
  readonly result: PurgeOneResult;
  /** What is known about the gate after this item: `not_checked` when the item never reached it. */
  readonly guard: GuardState;
  /** null when nothing was put to the record: the gate could not be consulted, so there was no outcome. */
  readonly record: RecordAnswer | null;
}

/**
 * ONE QUEUE ITEM, END TO END: gate → remover → record, all three for the SAME bucket and path. Used by the
 * owner-immediate purge and, row by row, by the scheduled drain.
 */
export async function purgeAndRecord(
  deps: { readonly gate: RemovalGate; readonly remove: Remover; readonly record: PurgeRecorder },
  item: PurgeItem
): Promise<PurgeRecorded> {
  const outcome = await removeGuarded(deps, [{ bucket: item.bucket, path: item.path }]);
  const result = classify(outcome);
  if (result.kind === "guard") return { result, guard: outcome.guard, record: null };
  let record: RecordAnswer;
  try {
    record = result.kind === "purged" ? await deps.record(item, "removed", null)
      : result.kind === "failed" ? await deps.record(item, "remove_failed", result.error)
      : await deps.record(item, "protected", null);
  } catch {
    record = "error";
  }
  return { result, guard: outcome.guard, record };
}

export interface OutboxRow {
  readonly id: string;
  readonly bucket: string;
  readonly object_path: string;
  readonly attempts: number;
}

export type BatchAnswer =
  | { readonly ok: true; readonly rows: readonly OutboxRow[] }
  | { readonly ok: false; readonly why: "unavailable" | "error" };

/** PostgreSQL's own refusal of a revoked routine — an operator pause — as distinct from a gate raising 42501 itself. */
export const isRoutineNotCallable = (e: { code?: string; message?: string }): boolean =>
  isMissingRoutine(e.code) || (e.code === "42501" && /permission denied for function/i.test(e.message ?? ""));

/**
 * The scheduled drain's batch, from `select_storage_purge_batch`. `unavailable` when the routine is not
 * on this database or has been revoked (deletion paused): nothing is selected, so nothing can be removed.
 */
export async function readPurgeBatch(client: GateClient, max: number, maxAttempts: number): Promise<BatchAnswer> {
  let data: unknown; let error: { code?: string; message?: string } | null;
  try {
    ({ data, error } = await client.rpc("select_storage_purge_batch", { p_max: max, p_max_attempts: maxAttempts }));
  } catch {
    return { ok: false, why: "error" };
  }
  if (error) return { ok: false, why: isRoutineNotCallable(error) ? "unavailable" : "error" };
  if (!Array.isArray(data)) return { ok: false, why: "error" };
  const rows: OutboxRow[] = [];
  for (const r of data as Record<string, unknown>[]) {
    if (typeof r?.id !== "string" || typeof r.bucket !== "string" || typeof r.object_path !== "string") return { ok: false, why: "error" };
    rows.push({ id: r.id, bucket: r.bucket, object_path: r.object_path, attempts: typeof r.attempts === "number" ? r.attempts : 0 });
  }
  return { ok: true, rows };
}

export interface DrainSummary {
  /** Rows handed to this drain. NOT a count of removals, attempts, or even rows looked at. */
  readonly selected: number;
  /** @deprecated Compatibility alias for `selected`, always equal to it. It never meant "removed". */
  readonly drained: number;
  /** Rows that went through the gate here, whatever came of them. `selected - processed` were not touched. */
  readonly processed: number;
  /** Calls actually made to the storage remover. */
  readonly removalAttempts: number;
  /** Removed from storage AND recorded against that exact item and path. */
  readonly purged: number;
  /** Storage was called and refused, AND that was recorded against that exact item and path. */
  readonly failed: number;
  /** Refused by the gate (or the bucket rule): storage not called, no storage retry spent, recorded as protected. */
  readonly protected: number;
  /** The item was already purged when the record arrived. It was left as it was. */
  readonly alreadyPurged: number;
  /**
   * Rows whose outcome did NOT reach the queue: the item was gone, named a different path by then, or the
   * write failed. No other item was updated in their place.
   */
  readonly unrecorded: number;
  /** The subset of `unrecorded` in which storage DID remove the object. The bytes are gone; the queue does not say so. */
  readonly removedUnrecorded: number;
  /**
   * `not_checked` when the gate was never asked (an empty queue). When the gate stops answering part-way,
   * this is the failure and the counts above are the work that completed BEFORE it.
   */
  readonly guard: GuardState;
  /**
   * Present only when the drain stopped early. `purge_failed`: an exception. `record_failed`: the queue
   * could not be written, so the drain stopped rather than call storage for rows it could not record.
   * The counts above are what completed before the stop.
   */
  readonly error?: "purge_failed" | "record_failed";
}

/** The summary of a drain that selected nothing because the batch could not be read. */
export const emptyDrain = (guard: GuardState): DrainSummary => ({
  selected: 0, drained: 0, processed: 0, removalAttempts: 0, purged: 0, failed: 0, protected: 0,
  alreadyPurged: 0, unrecorded: 0, removedUnrecorded: 0, guard,
});

/**
 * SCHEDULED PURGE DRAIN. One row, one gate call, then its remove, then its record — so the answer, the
 * remove and the record are adjacent and all three carry the same id, bucket and path.
 *
 * When the gate cannot be consulted the drain STOPS: the remaining rows are left exactly as they were —
 * not counted as attempts, not marked failed — so they drain normally once the gate is reachable.
 *
 * ★ THE SUMMARY IS WHAT HAPPENED, NOT WHAT WAS INTENDED. It never says the guard is ok without having
 *   asked it, it counts remover calls separately from rows selected, it counts a row as purged or failed
 *   only when the database confirmed the write for THAT item and path, and a stop keeps every count
 *   earned before it.
 *
 * A row the gate refuses spends no storage retry. It is recorded as protected, and the batch routine
 * orders such rows after every row that has never been refused.
 */
export async function drainOutbox(
  deps: { readonly gate: RemovalGate; readonly remove: Remover; readonly record: PurgeRecorder },
  rows: readonly OutboxRow[]
): Promise<DrainSummary> {
  let processed = 0, removalAttempts = 0, purged = 0, failed = 0, protectedCount = 0;
  let alreadyPurged = 0, unrecorded = 0, removedUnrecorded = 0;
  let guard: GuardState = "not_checked";
  const counting: Remover = async (bucket, path) => { removalAttempts++; return deps.remove(bucket, path); };
  const summary = (extra?: { error: "purge_failed" | "record_failed" }): DrainSummary => ({
    selected: rows.length, drained: rows.length, processed, removalAttempts, purged, failed, protected: protectedCount,
    alreadyPurged, unrecorded, removedUnrecorded, guard, ...extra,
  });
  try {
    for (const r of rows) {
      const { result, record, guard: asked } = await purgeAndRecord(
        { gate: deps.gate, remove: counting, record: deps.record }, { id: r.id, bucket: r.bucket, path: r.object_path });
      if (result.kind === "guard") { guard = result.why; break; }
      if (asked === "ok") guard = "ok";          // a row that never reached the gate says nothing about it
      processed++;
      if (record === "recorded") {
        if (result.kind === "purged") purged++; else if (result.kind === "failed") failed++; else protectedCount++;
      } else if (record === "already_purged") {
        alreadyPurged++;
      } else {
        unrecorded++;
        if (result.kind === "purged") removedUnrecorded++;
        // A write that could not be made at all is the database failing, not this row: stop.
        if (record === "error") return summary({ error: "record_failed" });
      }
    }
  } catch {
    return summary({ error: "purge_failed" });
  }
  return summary();
}

export interface SweepSummary {
  /** `not_checked` when nothing was claimed, so the gate was never asked. */
  readonly guard: GuardState;
  /** Paths put to the gate. */
  readonly claimed: number;
  /** Calls actually made to the storage remover. */
  readonly removalAttempts: number;
  readonly removed: readonly string[];
  readonly protected: number;
  readonly failed: number;
}

/**
 * ORPHAN SWEEP, confirm mode. `claimedPaths` are the paths `claim_orphan_storage_objects` just CLAIMED —
 * never the earlier dry-run listing. Each is still put to the gate immediately before its remove.
 */
export async function sweepClaimed(
  deps: { readonly gate: RemovalGate; readonly remove: Remover; readonly record: (path: string, ok: boolean, error: string | null) => Promise<void> },
  claimedPaths: readonly string[]
): Promise<SweepSummary> {
  const o = await removeGuarded(deps, claimedPaths.map((path) => ({ bucket: GUARDED_BUCKET, path })));
  if (o.guard === "unavailable" || o.guard === "error") return { guard: o.guard, claimed: claimedPaths.length, removalAttempts: 0, removed: [], protected: 0, failed: 0 };
  for (const path of o.removed) await deps.record(path, true, null);
  for (const f of o.failed) await deps.record(f.path, false, f.error);
  return { guard: o.guard, claimed: claimedPaths.length, removalAttempts: o.removed.length + o.failed.length, removed: o.removed, protected: o.blocked.length, failed: o.failed.length };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════
// THE SHARED CRON SLOT. The scheduled invocation runs the purge drain AND the owner-safety notice drain.
// They share a slot for a platform reason, not because they are related.
// ════════════════════════════════════════════════════════════════════════════════════════════════

export type PurgeHalf = DrainSummary | { readonly error: "purge_failed" };

/**
 * ★ THE PURGE HALF CANNOT THROW. A paused purge comes back as a summary with `guard` not ok; a purge that
 *   throws comes back as `{ error: "purge_failed" }`. So the statement AFTER it in the route — the one
 *   that runs the notice telling a living owner a process is running to release their estate, pinned by
 *   test/deploymentAudit.test.ts — is always reached.
 */
export async function settlePurgeHalf(run: () => Promise<DrainSummary>): Promise<PurgeHalf> {
  try { return await run(); } catch { return { error: "purge_failed" }; }
}

// ════════════════════════════════════════════════════════════════════════════════════════════════
// THE READ-ONLY INSTALLATION CHECK. Asks `storage_removal_guard_status` — a STABLE routine that cannot
// write — and nothing else. It selects no deletion work, authorizes nothing and is handed no remover.
// ════════════════════════════════════════════════════════════════════════════════════════════════

/** Names the handler that produced an installation answer. Older code has no such action and no such word. */
export const GUARDED_HANDLER = "afterworth-guarded-removal/2";

export interface GuardInstallation {
  /** Always `GUARDED_HANDLER`. Its presence in a JSON body is what identifies the guarded handler. */
  readonly handler: typeof GUARDED_HANDLER;
  readonly guard: "ok" | "unavailable" | "error";
  /** True only when the database says every piece is present, enabled, callable, and at READ COMMITTED. */
  readonly ready: boolean;
  /** The database's own answer (booleans and counts only), or null when it could not be read. */
  readonly status: Readonly<Record<string, unknown>> | null;
}

export async function readGuardInstallation(client: GateClient): Promise<GuardInstallation> {
  const no = (guard: "unavailable" | "error"): GuardInstallation => ({ handler: GUARDED_HANDLER, guard, ready: false, status: null });
  let data: unknown; let error: { code?: string; message?: string } | null;
  try {
    ({ data, error } = await client.rpc("storage_removal_guard_status", {}));
  } catch {
    return no("error");
  }
  if (error) return no(isMissingRoutine(error.code) ? "unavailable" : "error");
  if (data === null || typeof data !== "object" || Array.isArray(data)) return no("error");
  const status = data as Record<string, unknown>;
  return { handler: GUARDED_HANDLER, guard: "ok", ready: status.ready === true, status };
}

/**
 * IS THIS HTTP ANSWER PROOF THAT A DEPLOYMENT RUNS THE GUARDED HANDLER?
 *
 * Only the handler's own installation answer is: status 200 or 503, a JSON content type, and a JSON body
 * carrying the handler's name with the fields it always sends. Everything else is NOT proof — a redirect,
 * an authentication challenge (from the platform's deployment protection or from the route), an HTML page,
 * a 404, a 5xx from the platform. "Anything but 404" proves only that something answered.
 */
export function isGuardedHandlerProof(res: { readonly status: number; readonly contentType: string | null; readonly body: string }): boolean {
  if (res.status !== 200 && res.status !== 503) return false;
  if (!/^application\/json\b/i.test((res.contentType ?? "").trim())) return false;
  let parsed: unknown;
  try { parsed = JSON.parse(res.body); } catch { return false; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const b = parsed as Record<string, unknown>;
  if (b.handler !== GUARDED_HANDLER) return false;
  if (b.guard !== "ok" && b.guard !== "unavailable" && b.guard !== "error") return false;
  if (typeof b.ready !== "boolean") return false;
  if (b.ready !== (res.status === 200)) return false;
  return true;
}
