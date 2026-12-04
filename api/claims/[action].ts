/**
 * POST /api/claims/[action]   where action ∈ {view_evidence}
 *
 * Slice C1.6b — the admin evidence-serving door for the operator console's claims-review surface. Serves the
 * BYTES of a death-claim's evidence documents (death certificate / executor ID) to an authenticated ADMIN,
 * PROXIED (never a signed URL) so nothing bearer-shaped leaks. The console reaches this only via its OWN
 * same-origin BFF route (afterworth-admin app/api/claim-evidence) — so the console CSP stays connect-src 'self'.
 *
 * This is the LAST Vercel Hobby function slot (12/12). It's a DISPATCHER (claims/[action].ts) so any future
 * claims-domain service-role op rides it rather than taking a slot that no longer exists. NEXT new endpoint
 * anyone needs -> consolidate first (candidate: fold vault/members.ts into a vault/documents/[action].ts) or
 * move to Vercel Pro. (The DECIDE action needs no endpoint — it's the admin_decide_claim_packet RPC direct.)
 *
 * TWO LAYERS:
 *   1. GATE + RESOLVE (security boundary) = admin_authorize_claim_evidence RPC, called with the admin's JWT.
 *      It runs the full admin gate (auth -> is_admin -> aal2 -> 15-min freshness) INSIDE the function and
 *      resolves the storage_path FROM THE NAMED CLAIM ONLY (the client sends {claimId, slot}, never a path or
 *      document_id -> arbitrary-document read is unrepresentable). It also writes the claim.evidence_viewed
 *      audit. A direct rest/v1/rpc/... caller hits the identical gate; this endpoint buys no privilege.
 *   2. STREAM (mechanics only) = a service-role storage download of the resolved path (the recover.ts
 *      service-role pattern, confined here), STREAMED back via blob.stream() — NOT buffered. Streaming bypasses
 *      Vercel's 4.5 MB *buffered* response cap (proven, not doc-trusted), so evidence up to the upload_policy
 *      limit (25 MB) is viewable. The size guard is now DEFENSIVE and POLICY-SOURCED (max_upload_bytes from the
 *      admin_authorize RPC), never a hardcoded number. Service role reads an ALREADY-AUTHORIZED path only.
 *
 * Request:  Authorization: Bearer <admin aal2 JWT>; body { claimId: uuid, slot: 'death_cert'|'executor_id' }
 * Response (200): the raw PDF bytes, STREAMED (Content-Type from the documents row; no-store; nosniff; inline).
 * Errors (RPC SQLSTATE -> HTTP): 42501->403 (admin gate), P0001->400 (invalid_slot), P0002->404
 *   (claim_not_found / evidence_not_found), else 502. 401 auth, 400 bad body, 404 unknown action, 405 method,
 *   413 object too large, 429 rate, 502 config/storage.
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { enforce } from "../../lib/rateLimit.js";
import { verifyJwt, getAuthedSupabaseClient, AuthError } from "../../lib/auth.js";
import { openDeathEvidenceFile } from "../../lib/deathEvidence/evidenceFiles.js";
import { productionEvidenceFileDeps } from "../../lib/deathEvidence/wiring.js";
import { purgeDeathEvidenceCase, sweepDeathEvidenceOrphans } from "../../lib/deathEvidence/evidenceRemoval.js";
import { claimAndDeliverOwnerNotices, OWNER_NOTICE_BATCH } from "../../lib/ownerNotices/drain.js";
import { drainOutbox, emptyDrain, isRoutineNotCallable, makePurgeRecorder, makeRemovalGate, purgeAndRecord, queueReflects, readGuardInstallation, readPurgeBatch, settlePurgeHalf, sweepClaimed, type Remover } from "../../lib/storage/guardedRemoval.js";

const ACTIONS = new Set([
  "view_evidence", "sweep_orphans", "purge_document", "view_death_evidence",
  "sweep_death_evidence_orphans", "purge_death_evidence_case",
]);
const SLOTS = new Set(["death_cert", "executor_id"]);
const DOCUMENTS_BUCKET = "documents";
const FALLBACK_MAX_BYTES = 25 * 1024 * 1024; // only if the admin_authorize RPC omits max_upload_bytes.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
function errorResponse(status: number, code: string): Response {
  return jsonResponse(status, { error: code });
}
function authErrorResponse(err: AuthError): Response {
  switch (err.kind) {
    case "missing": return errorResponse(401, "missing_token");
    case "malformed": return errorResponse(401, "malformed_token");
    case "expired": return errorResponse(401, "expired_token");
    case "invalid": return errorResponse(401, "invalid_token");
  }
}
function actionFromUrl(rawUrl: string): string {
  let path = rawUrl;
  try {
    path = new URL(rawUrl).pathname;
  } catch {
    /* rawUrl may already be a path */
  }
  path = path.replace(/[?#].*$/, "").replace(/\/+$/, "");
  return path.slice(path.lastIndexOf("/") + 1);
}

// Map a 42501 admin-gate exception message to the specific sentinel (so the console can silent-refresh on a
// stale token); shared by both actions. auth/admin/mfa are terminal (re-auth / step-up).
function gateSentinel(msg: string): string {
  return msg.includes("stale_token_reauth_required") ? "stale_token_reauth_required"
    : msg.includes("mfa_required") ? "mfa_required"
    : msg.includes("admin_required") ? "admin_required"
    : "forbidden";
}

/**
 * action=sweep_orphans — reclaim `documents`-bucket objects with no authoritative row (interrupted-submit PII).
 * Body: { confirm?: boolean, graceHours?: number, max?: number }.
 *   DRY-RUN (default): list what WOULD be deleted (age > grace AND no documents row) + audit; delete nothing.
 *   confirm:true: service-role storage.remove the identified paths, then audit. NO UNDO — dry-run is the default.
 * Admin gate lives INSIDE list_orphan_storage_objects (a non-admin/aal1 caller is denied there). Byte deletion
 * MUST use the storage API (a SQL row delete does not delete the S3 bytes), hence the service-role client here.
 */
async function handleSweepOrphans(req: Request, jwt: string, o: Record<string, unknown>): Promise<Response> {
  const rl = await enforce(req, "claims_sweep_orphans");
  if (rl) return rl;

  const confirm = o.confirm === true;
  const graceHours = typeof o.graceHours === "number" && Number.isFinite(o.graceHours) ? Math.floor(o.graceHours) : 72;
  const max = typeof o.max === "number" && Number.isFinite(o.max) ? Math.floor(o.max) : 100;

  const authed = getAuthedSupabaseClient(jwt);

  // 1. IDENTIFY (admin gate inside the RPC). Both doors: a direct rest/v1/rpc caller hits the same gate.
  const { data, error } = await authed.rpc("list_orphan_storage_objects", { p_grace_hours: graceHours, p_max: max });
  if (error) {
    if (error.code === "42501") return errorResponse(403, gateSentinel(error.message ?? ""));
    console.error("list_orphan_storage_objects error:", error.code, error.message);
    return errorResponse(502, "upstream_error");
  }
  const rows = Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
  const paths = rows.map((r) => String(r.object_name)).filter((p) => p.length > 0);

  // 2a. DRY-RUN (default) — audit + return the would-delete list. Delete nothing.
  if (!confirm) {
    const { error: aErr } = await authed.rpc("record_orphan_sweep", { p_mode: "dry_run", p_paths: paths, p_grace_hours: graceHours, p_batch_cap: max });
    if (aErr) console.error("record_orphan_sweep(dry_run) error:", aErr.code, aErr.message);
    return jsonResponse(200, { mode: "dry_run", count: paths.length, orphans: rows });
  }

  // 2b. CONFIRM — CLAIM, then remove ONLY what the gate releases, then audit. Byte deletion needs the API.
  //
  // ★ THE LIST ABOVE IS NOT WHAT GETS DELETED. It was taken before this step, and an object can be attached
  //   to a document in between. `claim_orphan_storage_objects` re-checks each candidate under a per-path
  //   lock and records a claim, after which the path can never be attached; the gate then confirms each
  //   path is claimed and not live immediately before its remove.
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey) {
    console.error("sweep_orphans: SUPABASE_URL / SUPABASE_SECRET_KEY not configured");
    return errorResponse(502, "config_error");
  }
  const { data: claimed, error: cErr } = await authed.rpc("claim_orphan_storage_objects", { p_grace_hours: graceHours, p_max: max });
  if (cErr) {
    if (cErr.code === "42501") return errorResponse(403, gateSentinel(cErr.message ?? ""));
    // The claim routine is missing (migration 0070 not applied here) or failed: delete NOTHING.
    console.error("claim_orphan_storage_objects error:", cErr.code, cErr.message);
    return errorResponse(503, "removal_guard_unavailable");
  }
  const claimedPaths = (Array.isArray(claimed) ? (claimed as Array<Record<string, unknown>>) : [])
    .map((r) => String(r.object_name)).filter((p) => p.length > 0);

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const outcome = await sweepClaimed(
    {
      gate: makeRemovalGate(admin),
      remove: storageRemover(admin),
      record: async (path, ok, error) => {
        if (!ok) console.error("sweep_orphans: storage remove error:", error);
        const { error: rErr } = await authed.rpc("record_orphan_claim_result", { p_path: path, p_ok: ok, p_error: error });
        if (rErr) console.error("record_orphan_claim_result error:", rErr.code, rErr.message);
      },
    },
    claimedPaths
  );
  // `not_checked` is not a failure: nothing was claimed, so there was nothing to put to the gate.
  if (outcome.guard === "unavailable" || outcome.guard === "error") {
    console.error("sweep_orphans: removal guard", outcome.guard);
    return errorResponse(503, "removal_guard_unavailable");
  }
  // Audit AFTER the (irreversible) delete — of what was ACTUALLY removed. Best-effort: a failed audit is
  // logged, never fails a completed delete.
  const removedPaths = [...outcome.removed];
  const { error: aErr } = await authed.rpc("record_orphan_sweep", { p_mode: "delete", p_paths: removedPaths, p_grace_hours: graceHours, p_batch_cap: max });
  if (aErr) console.error("record_orphan_sweep(delete) error:", aErr.code, aErr.message);
  return jsonResponse(200, {
    mode: "delete",
    deleted: removedPaths.length,
    paths: removedPaths,
    claimed: outcome.claimed,                   // paths put to the gate
    removalAttempts: outcome.removalAttempts,   // calls actually made to storage
    guard: outcome.guard,                       // "not_checked" when nothing was claimed
    protected: outcome.protected,   // claimed, then refused by the gate (live, or not authorized)
    failed: outcome.failed,         // claimed and released, but storage refused: retried by the next confirm
  });
}

/** The service-role remove, one object at a time, as the injected `Remover`. The ONLY storage write here. */
function storageRemover(admin: SupabaseClient): Remover {
  return async (bucket, path) => {
    const { error } = await admin.storage.from(bucket).remove([path]);
    return error ? error.message : null;
  };
}

/**
 * purge_document — the CLIENT-IMMEDIATE byte purge after delete_vault_document / replace_vault_document (which
 * committed the outbox row in-tx). Owner-gated INSIDE the RPCs (authorize_purge / record_purge_result); the
 * service-role storage.remove is confined to this endpoint (only place with the key). Idempotent: storage
 * remove of a missing key is a no-op, and a purged outbox row can't be re-authorized. This is the FAST path;
 * the GET cron drain + the 72h orphan sweeper are the reliability backstops.
 * Body: { outboxId: uuid } (the id returned by delete/replace).
 */
async function handlePurgeDocument(req: Request, jwt: string, o: Record<string, unknown>): Promise<Response> {
  const rl = await enforce(req, "claims_purge_document");
  if (rl) return rl;

  const outboxId = typeof o.outboxId === "string" ? o.outboxId.trim() : "";
  if (!UUID_RE.test(outboxId)) return errorResponse(400, "invalid_request");

  const authed = getAuthedSupabaseClient(jwt);

  // 1. AUTHORIZE (owner gate inside the RPC) — returns the object to remove. COUNTS NOTHING.
  //
  // ★ THE RETRY BUDGET IS CHARGED WHERE IT IS SPENT. `authorize_purge` (still deployed, still used by any
  //   older deployment) counts an attempt here — before the removal gate has been asked. During a guard
  //   outage that spent the budget on attempts in which storage was never called, until the scheduled
  //   drain (attempts < 10) would no longer select the row. `authorize_owner_purge` is the same owner gate
  //   without the charge; the charge is made in step 3, only if the remover was actually called.
  const { data, error } = await authed.rpc("authorize_owner_purge", { p_outbox_id: outboxId });
  if (error) {
    // PostgreSQL's "permission denied for function" (the routine has been revoked — deletion paused by an
    // operator) and a missing routine (0070 not on this database) are the guard being unavailable. They
    // must not tell an owner they are forbidden from their own estate. The owner gate's own 42501 is 403.
    if (isRoutineNotCallable(error)) {
      console.error("purge_document: removal guard unavailable (authorize_owner_purge not callable)");
      return errorResponse(503, "removal_guard_unavailable");
    }
    if (error.code === "42501") return errorResponse(403, "forbidden");
    if (error.code === "P0002") return errorResponse(404, "outbox_not_found");
    if (error.code === "P0001" && /storage_path_estate_mismatch/.test(error.message ?? "")) {
      // The queue entry names a stored object in ANOTHER estate. Owning this entry's estate authorizes
      // nothing there: the gate is not asked, storage is not called, and nothing is counted or recorded.
      console.error("purge_document: refused — the queue entry's path belongs to a different estate");
      return errorResponse(409, "purge_blocked_estate_mismatch");
    }
    console.error("authorize_owner_purge error:", error.code, error.message);
    return errorResponse(502, "upstream_error");
  }
  const row = Array.isArray(data) ? (data[0] as Record<string, unknown> | undefined) : undefined;
  const bucket = row && typeof row.v_bucket === "string" ? row.v_bucket : DOCUMENTS_BUCKET;
  const path = row && typeof row.v_path === "string" ? row.v_path : "";
  if (!path) return errorResponse(404, "outbox_not_found");

  // 2. REMOVE bytes (service role — the only place with the key; used ONLY for the storage op).
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey) {
    console.error("purge_document: SUPABASE_URL / SUPABASE_SECRET_KEY not configured");
    return errorResponse(502, "config_error");
  }
  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  // ★ THROUGH THE GATE, AND RECORDED AGAINST WHAT WAS REMOVED. The owner was authorized above, for this
  //   item. From here the SERVER acts: the bucket and path it was given go to the gate, to storage and to
  //   the record together with the item's id, and the record changes the item only if it still names
  //   them. Only the server knows whether storage was called, so only the service role may say so.
  const { result, record } = await purgeAndRecord(
    { gate: makeRemovalGate(admin), remove: storageRemover(admin), record: makePurgeRecorder(admin) },
    { id: outboxId, bucket, path }
  );
  if (result.kind === "guard") {
    // Nothing was removed, nothing is recorded and NO ATTEMPT IS COUNTED: the row is exactly as it was,
    // so the scheduled drain still selects it once the guard is reachable.
    console.error("purge_document: removal guard", result.why);
    return errorResponse(503, "removal_guard_unavailable");
  }
  // ★ THE QUEUE UPDATE IS REPORTED AS WHAT IT WAS. Zero matched rows and a database error are both
  //   "not recorded"; neither is logged or answered as a success.
  const recorded = record !== null && queueReflects(record);
  if (!recorded) console.error("purge_document: outcome NOT recorded against the queue item:", record);

  if (result.kind === "protected") {
    // A document points at this object (or the gate would not release it). It is NOT deleted.
    console.error("purge_document: removal refused by the gate:", result.reason);
    return errorResponse(409, "purge_blocked_live_path");
  }
  if (result.kind === "failed") {
    console.error("purge_document: storage remove error:", result.error);
    return errorResponse(502, "storage_error");
  }
  // The object IS gone. `recorded` says whether the queue item says so too.
  return jsonResponse(200, { purged: true, recorded });
}

/**
 * Phase 11-K. The owner-safety notice drain — sends the message that tells a living owner a process
 * is running to release their estate.
 *
 * ★ IT SHARES A CRON SLOT RATHER THAN TAKING ONE, and that is a hard platform constraint rather
 * than a preference. Vercel HOBBY PERMITS EXACTLY TWO CRON JOBS, and this project already has two;
 * a third would have been silently dropped — plausibly dropping the invitation drain or the storage
 * purge instead of this one, with no error anywhere. `deploymentAudit.test.ts` caught precisely that
 * when it was first written as its own entry. So `drain_outboxes` runs both claims-domain drains in
 * one invocation, and the two are independently error-isolated below: neither can prevent the other
 * from running.
 *
 * ★ IT ALSO RIDES THIS DISPATCHER RATHER THAN TAKING A FILE — the project is at 12/12 Hobby
 * functions, and this file's own header already named itself the landing place: "any future
 * claims-domain service-role op rides it rather than taking a slot that no longer exists."
 *
 * ★ THE AGE GATE IS THE SERVER'S. `claim_owner_notices` settles stale rows before handing anything
 * over, so this route cannot send a stale notice — see `lib/ownerNotices/drain.ts`.
 *
 * Response is COUNTERS ONLY. No outbox id, no estate id, no recipient address, no provider handle.
 */
async function drainOwnerNotices(admin: SupabaseClient): Promise<unknown> {
  try {
    return await claimAndDeliverOwnerNotices(admin, { max: OWNER_NOTICE_BATCH });
  } catch (err) {
    // Never surface the cause: a provider error path can carry a recipient address. Returning an
    // error SHAPE rather than throwing keeps the purge drain running in the same invocation.
    console.error("drain_owner_notices: unexpected error", err instanceof Error ? err.name : "unknown");
    return { error: "upstream_error" };
  }
}

/**
 * GET /api/claims/drain_outboxes — the SCHEDULED reliability backstop (Vercel Cron), CRON_SECRET-gated.
 *
 * Runs BOTH claims-domain drains in one invocation (see the two-cron constraint above):
 *   · the storage purge outbox — pending/failed rows, service-role. The CLIENT-immediate purge is
 *     the primary "not retained" path and the 72h orphan sweeper is the FINAL catch-all.
 *   · the owner-safety notice outbox (Phase 11-K).
 *
 * `drain_purge_outbox` is retained as an alias that runs the purge half ONLY, so a manually
 * triggered call or a stale scheduler entry keeps its original meaning rather than silently
 * acquiring the power to send mail.
 *
 * `removal_guard_status` is the READ-ONLY installation check for live file protection (migration 0070),
 * behind the same secret. It asks one STABLE routine and returns: no queue read, no remover, no notice.
 * 200 when the guard is installed, enabled and callable from this deployment; 503 otherwise.
 */
export async function GET(req: Request): Promise<Response> {
  const action = actionFromUrl(req.url);
  const withOwnerNotices = action === "drain_outboxes";
  const statusOnly = action === "removal_guard_status";
  if (!withOwnerNotices && !statusOnly && action !== "drain_purge_outbox") return errorResponse(404, "not_found");

  // Vercel Cron sends `Authorization: Bearer $CRON_SECRET` automatically when CRON_SECRET is configured.
  const cronSecret = process.env.CRON_SECRET;
  const auth = req.headers.get("authorization");
  if (!cronSecret || auth !== `Bearer ${cronSecret}`) return errorResponse(401, "unauthorized");

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey) return errorResponse(502, "config_error");
  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  // ★ READ-ONLY INSTALLATION CHECK. Asks one STABLE routine whether the removal guard is installed, enabled
  //   and callable from THIS deployment's service-role connection. It returns before the queue is read:
  //   it selects no deletion work, authorizes nothing, calls no remover and sends no notice.
  if (statusOnly) {
    const installation = await readGuardInstallation(admin);
    return jsonResponse(installation.ready ? 200 : 503, installation);
  }

  const MAX_ATTEMPTS = 10;
  const BATCH = 50;
  // ★ THE BATCH COMES FROM A ROUTINE, NOT THE TABLE. This handler holds no need for SELECT or UPDATE on
  //   `storage_deletion_outbox`, so those can stay revoked from the service role — which is what stops an
  //   OLDER deployment's drain — while this one keeps working.
  const batch = await readPurgeBatch(admin, BATCH, MAX_ATTEMPTS);
  if (!batch.ok && batch.why === "error") {
    console.error("drain_purge_outbox: batch select error");
    // ★ THE PURGE HALF FAILING MUST NOT SILENCE THE SAFETY HALF. These two drains share a cron slot
    // for a platform reason, not because they are related — and a storage-outbox query error is no
    // reason to leave an owner un-notified that a process is running to release their estate. When
    // owner notices are in scope this invocation still runs them and reports both outcomes.
    if (!withOwnerNotices) return errorResponse(502, "upstream_error");
    return jsonResponse(200, {
      purge: { error: "upstream_error" },
      ownerNotices: await drainOwnerNotices(admin),
    });
  }

  // ★ A PAUSED OR FAILED PURGE NEVER SILENCES THE SAFETY HALF. When the batch routine is not callable
  //   (migration 0070 not applied on this database yet, or deletion paused) nothing is selected and the
  //   purge reports `guard: "unavailable"`; when the gate cannot be consulted the drain stops with every
  //   remaining row untouched; if it throws, `settlePurgeHalf` reports that instead of propagating it.
  //   Either way the return statement below — and the owner-notice drain in it — is reached.
  const purge = await settlePurgeHalf(async () => batch.ok
    ? drainOutbox(
        { gate: makeRemovalGate(admin), remove: storageRemover(admin), record: makePurgeRecorder(admin) },
        batch.rows
      )
    : emptyDrain("unavailable"));
  if (purge.error !== undefined) console.error("drain_purge_outbox: purge half stopped:", purge.error);
  else if (purge.guard === "unavailable" || purge.guard === "error") console.error("drain_purge_outbox: removal guard", purge.guard);
  if (purge.error === undefined && purge.unrecorded > 0) console.error("drain_purge_outbox: outcomes not recorded:", purge.unrecorded);
  // The owner-notice half runs AFTER the purge half and cannot be prevented by it: the purge half has
  // settled by here, and drainOwnerNotices swallows its own failures into a counter shape.
  return withOwnerNotices
    ? jsonResponse(200, { purge, ownerNotices: await drainOwnerNotices(admin) })
    : jsonResponse(200, purge);
}

export async function POST(req: Request): Promise<Response> {
  if (req.method !== "POST") {
    return errorResponse(405, "method_not_allowed");
  }

  const action = actionFromUrl(req.url);
  if (!ACTIONS.has(action)) {
    return errorResponse(404, "not_found");
  }

  let user;
  try {
    user = await verifyJwt(req);
  } catch (err) {
    if (err instanceof AuthError) return authErrorResponse(err);
    console.error("Unexpected auth error:", err);
    return errorResponse(502, "auth_upstream_error");
  }

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return errorResponse(400, "invalid_request");
  }
  if (raw === null || typeof raw !== "object") {
    return errorResponse(400, "invalid_request");
  }
  const o = raw as Record<string, unknown>;

  if (action === "sweep_orphans") {
    return handleSweepOrphans(req, user.jwt, o);
  }

  if (action === "purge_document") {
    return handlePurgeDocument(req, user.jwt, o);
  }

  if (action === "sweep_death_evidence_orphans") {
    //   { graceMinutes? } -> claim (admin gate, in the routine) copies no receipt points at, then gate ->
    //   remove -> record each. Never selects a bound copy. Refuses while guarded deletion is paused.
    const g = o.graceMinutes === undefined ? 60 : o.graceMinutes;
    if (typeof g !== "number" || !Number.isInteger(g) || g < 0 || g > 10_080) return errorResponse(400, "invalid_request");
    const limited = await enforce(req, "claims_sweep_death_evidence_orphans");
    if (limited) return limited;
    return sweepDeathEvidenceOrphans(productionEvidenceFileDeps(user.jwt), { graceMinutes: g });
  }

  if (action === "purge_death_evidence_case") {
    //   { caseId, reason } -> every evidence copy of one case that is no longer open is removed through the
    //   gate, and the purge completes only if nothing remains under its prefix. The case and its receipts are
    //   kept (retention unchanged); once complete, deleting the case strands nothing.
    const caseId = typeof o.caseId === "string" ? o.caseId.trim().toLowerCase() : "";
    const reason = typeof o.reason === "string" ? o.reason.trim() : "";
    if (!UUID_RE.test(caseId) || reason.length < 3 || reason.length > 500) return errorResponse(400, "invalid_request");
    const limited = await enforce(req, "claims_purge_death_evidence_case");
    if (limited) return limited;
    return purgeDeathEvidenceCase(productionEvidenceFileDeps(user.jwt), { caseId, reason });
  }

  if (action === "view_death_evidence") {
    //   { evidenceId } -> the bytes bound to THIS death-verification receipt (verified against its recorded
    //   digest), or 409 with the reason it cannot be opened. Admin gate (MFA, fresh) in the routine.
    //   Migration 0079; see lib/deathEvidence/evidenceFiles.ts.
    const evidenceId = typeof o.evidenceId === "string" ? o.evidenceId.trim().toLowerCase() : "";
    if (!UUID_RE.test(evidenceId)) return errorResponse(400, "invalid_request");
    const limited = await enforce(req, "claims_view_death_evidence");
    if (limited) return limited;
    return openDeathEvidenceFile(productionEvidenceFileDeps(user.jwt), evidenceId);
  }

  // ---- view_evidence ----
  const claimId = typeof o.claimId === "string" ? o.claimId.trim() : "";
  const slot = typeof o.slot === "string" ? o.slot.trim() : "";
  // The ONLY inputs are a claim id + a fixed slot enum — no path/document_id can be injected.
  if (!UUID_RE.test(claimId) || !SLOTS.has(slot)) {
    return errorResponse(400, "invalid_request");
  }

  const rateLimitResponse = await enforce(req, "claims_view_evidence");
  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  // ---- 1. GATE + RESOLVE: run as the admin. The RPC enforces the full admin gate and resolves the path
  //         from THIS claim only, and writes the claim.evidence_viewed audit. ----
  const authed = getAuthedSupabaseClient(user.jwt);
  const { data, error } = await authed.rpc("admin_authorize_claim_evidence", {
    p_claim: claimId,
    p_slot: slot,
  });
  if (error) {
    // Surface the SPECIFIC admin-gate sentinel (not a generic 'forbidden') so the console can silent-refresh
    // on a stale token and retry — mirroring the rpc() client. auth/admin/mfa are terminal (re-auth/step-up).
    if (error.code === "42501") {
      const msg = error.message ?? "";
      const sentinel = msg.includes("stale_token_reauth_required") ? "stale_token_reauth_required"
        : msg.includes("mfa_required") ? "mfa_required"
        : msg.includes("admin_required") ? "admin_required"
        : "forbidden";
      return errorResponse(403, sentinel);
    }
    if (error.code === "P0001") return errorResponse(400, "invalid_request");     // invalid_slot
    if (error.code === "P0002") return errorResponse(404, "evidence_not_found");  // claim/evidence not found
    console.error("admin_authorize_claim_evidence error:", error.code, error.message);
    return errorResponse(502, "upstream_error");
  }
  const row = Array.isArray(data) ? (data[0] as Record<string, unknown> | undefined) : undefined;
  const storagePath = row && typeof row.storage_path === "string" ? row.storage_path : "";
  const mimeType = row && typeof row.mime_type === "string" ? row.mime_type : "application/pdf";
  // Serving-guard ceiling, SOURCED from policy (the RPC reads upload_policy). Defensive-only — the bucket +
  // submit-RPC quotas are the real gates; this just caps a pathological object. bigint may arrive as a string.
  const maxUploadBytes = row && row.max_upload_bytes != null ? Number(row.max_upload_bytes) : FALLBACK_MAX_BYTES;
  if (!storagePath) {
    return errorResponse(404, "evidence_not_found");
  }

  // ---- 2. STREAM: service-role storage download of the ALREADY-AUTHORIZED path. Service role scoped to
  //         this endpoint's env, used ONLY for the storage read (not an RLS data bypass). ----
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey) {
    console.error("claims/view_evidence: SUPABASE_URL / SUPABASE_SECRET_KEY not configured");
    return errorResponse(502, "config_error");
  }
  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const { data: blob, error: dlErr } = await admin.storage.from(DOCUMENTS_BUCKET).download(storagePath);
  if (dlErr || !blob) {
    console.error("claims/view_evidence: storage download error:", dlErr?.message);
    return errorResponse(502, "storage_error");
  }
  if (blob.size > maxUploadBytes) {
    return errorResponse(413, "evidence_too_large");
  }

  // STREAM (not buffer): blob.stream() is a ReadableStream body, which Vercel serves WITHOUT the 4.5 MB
  // buffered-payload cap. Content-Length is known (blob.size) so the browser still gets a progress bar.
  return new Response(blob.stream(), {
    status: 200,
    headers: {
      "Content-Type": mimeType,
      "Content-Length": String(blob.size),
      "Content-Disposition": "inline",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
