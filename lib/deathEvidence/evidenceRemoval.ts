/**
 * Removing death-evidence copies (migration 0079, storage lifecycle). Two administrator doors:
 *
 *   sweepDeathEvidenceOrphans — copies no receipt points at: an attempt that never completed (the API
 *                               died between writing the copy and binding it), a refused/joined attempt
 *                               whose copy was left behind, or a stray object with no attempt at all.
 *   purgeDeathEvidenceCase    — every copy of one case that is no longer open. The case and its receipts
 *                               are KEPT (retention is not changed); afterwards deleting the case
 *                               strands nothing.
 *
 * ★ THE 0070 DISCIPLINE. A routine run AS THE ADMIN claims (admin gate: MFA, fresh). Then, for each
 * claimed object, a SERVICE-only gate re-checks under the object's lock and answers removable or not;
 * only a removable object is removed; then a service-only routine records the outcome, and records
 * 'removed' only if the object is really gone. Nothing is removed on a claim alone, nothing the gate
 * refuses is touched, and a database that cannot answer removes nothing.
 *
 * ★ PAUSES ARE OBEYED. While guarded deletion is paused (the 0070 gate revoked from service_role), the
 * claim routines refuse with `deletion_paused` and the gate answers `paused` for every object.
 *
 * ★ RETENTION IS NOT CHANGED. Nothing here runs on a schedule; a bound copy is never selected by the sweep.
 */
import type { EvidenceFileDeps } from "./evidenceFiles.js";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/** Admin-gate and routine refusals that are answers, passed through by name. */
const GATE_SENTINELS = ["stale_token_reauth_required", "mfa_required", "admin_required", "auth_required", "forbidden"] as const;
const CONFLICTS = new Set(["deletion_paused", "case_still_open", "evidence_copies_remain", "purge_not_started"]);

function routineError(err: { code?: string | null; message?: string | null }, where: string, log: (m: string) => void): Response {
  const msg = err.message ?? "";
  if (err.code === "42501") return json(403, { error: GATE_SENTINELS.find((s) => msg.includes(s)) ?? "forbidden" });
  if (err.code === "P0002") return json(404, { error: msg === "case_not_found" ? "case_not_found" : "not_found" });
  if (err.code === "P0001" && CONFLICTS.has(msg)) return json(409, { error: msg });
  if (err.code === "P0001" && msg === "purge_reason_required") return json(400, { error: msg });
  if (err.code === "PGRST202") return json(409, { error: "not_supported" });
  log(`${where}: routine failed (${err.code ?? "no code"})`);
  return json(502, { error: "upstream_error" });
}

export interface RemovalReport {
  /** Objects the gate released and storage removed, recorded as removed. */
  removed: number;
  /** Objects the gate refused, by its reason (paused, live, in_flight, not_claimed). Not touched. */
  refused: Record<string, number>;
  /** Released, but storage did not remove it (or it is still present). Recorded as failed; retried next time. */
  failed: number;
  /** The outcome could not be recorded. */
  unrecorded: number;
  /** False when the gate could not be asked at all: nothing was removed. */
  guard: "ok" | "unavailable";
}

/** Gate → remove → record, for objects an admin-run routine has just claimed. */
export async function removeClaimedEvidenceCopies(deps: EvidenceFileDeps, objects: readonly string[]): Promise<RemovalReport> {
  const report: RemovalReport = { removed: 0, refused: {}, failed: 0, unrecorded: 0, guard: "ok" };
  if (objects.length === 0) return report;
  const gate = await deps.serviceRpc("authorize_death_evidence_removal", { p_objects: [...objects] });
  if (gate.error || !Array.isArray(gate.data)) {
    report.guard = "unavailable";
    return report;
  }
  for (const row of gate.data as { evidence_object?: unknown; removable?: unknown; reason?: unknown }[]) {
    const name = typeof row.evidence_object === "string" ? row.evidence_object : "";
    if (!name || !objects.includes(name)) continue; // only what was asked for
    if (row.removable !== true) {
      const why = typeof row.reason === "string" ? row.reason : "refused";
      report.refused[why] = (report.refused[why] ?? 0) + 1;
      continue;
    }
    const ok = await deps.removeEvidenceObject(name).catch(() => false);
    const rec = await deps.serviceRpc("record_death_evidence_removal", { p_object: name, p_removed: ok, p_error: ok ? null : "remove_failed" });
    if (rec.error || (rec.data !== "recorded" && rec.data !== "failed" && rec.data !== "already_removed")) {
      report.unrecorded += 1;
    } else if (rec.data === "recorded" || rec.data === "already_removed") {
      report.removed += 1;
    } else {
      report.failed += 1;
    }
  }
  return report;
}

const objectsOf = (data: unknown): string[] =>
  Array.isArray(data)
    ? data.map((r) => (r && typeof r === "object" ? (r as { evidence_object?: unknown }).evidence_object : null)).filter((n): n is string => typeof n === "string" && n.length > 0)
    : [];

export async function sweepDeathEvidenceOrphans(deps: EvidenceFileDeps, input: { graceMinutes: number }): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  const claim = await deps.rpc("claim_death_evidence_orphans", { p_grace_minutes: input.graceMinutes, p_max: 100 });
  if (claim.error) return routineError(claim.error, "sweep_death_evidence_orphans", log);
  const objects = objectsOf(claim.data);
  const report = await removeClaimedEvidenceCopies(deps, objects);
  if (report.guard === "unavailable") return json(503, { error: "removal_guard_unavailable", claimed: objects.length });
  return json(200, { claimed: objects.length, ...report });
}

export async function purgeDeathEvidenceCase(deps: EvidenceFileDeps, input: { caseId: string; reason: string }): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  const begin = await deps.rpc("begin_death_evidence_case_purge", { p_case: input.caseId, p_reason: input.reason });
  if (begin.error) return routineError(begin.error, "purge_death_evidence_case", log);
  const objects = objectsOf(begin.data);
  const report = await removeClaimedEvidenceCopies(deps, objects);
  if (report.guard === "unavailable") return json(503, { error: "removal_guard_unavailable", claimed: objects.length });
  const finish = await deps.rpc("finish_death_evidence_case_purge", { p_case: input.caseId });
  if (!finish.error && finish.data !== "copies_removed") {
    log("purge_death_evidence_case: unexpected finish answer");
    return json(502, { error: "upstream_error" });
  }
  if (finish.error) {
    // The case stays, intact, with whatever is left. A retry resumes.
    if (finish.error.message === "evidence_copies_remain") return json(409, { error: "evidence_copies_remain", claimed: objects.length, ...report });
    return routineError(finish.error, "purge_death_evidence_case", log);
  }
  return json(200, { result: "copies_removed", claimed: objects.length, ...report });
}
