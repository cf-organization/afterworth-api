/**
 * Removal of death-evidence copies (0079 storage lifecycle): the orchestration against scripted routines
 * and a scripted remover. This proves the ORDER and the refusals; the SQL rules are proven against real
 * Postgres and Storage by scripts/demoEvidenceRevisionLocal.mjs.
 */
import { describe, expect, it } from "vitest";
import type { EvidenceFileDeps } from "../lib/deathEvidence/evidenceFiles.js";
import { purgeDeathEvidenceCase, removeClaimedEvidenceCopies, sweepDeathEvidenceOrphans } from "../lib/deathEvidence/evidenceRemoval.js";

type Answer = { data: unknown; error: { code?: string; message?: string } | null };
function deps(script: {
  rpc?: Record<string, Answer>;
  gate?: Answer;
  removeOk?: boolean;
  record?: (name: string, removed: boolean) => Answer;
}) {
  const log: string[] = [];
  const d: EvidenceFileDeps = {
    rpc: async (fn) => { log.push(`rpc:${fn}`); return script.rpc?.[fn] ?? { data: [], error: null }; },
    serviceRpc: async (fn, args) => {
      if (fn === "authorize_death_evidence_removal") { log.push(`gate:${(args.p_objects as string[]).join(",")}`); return script.gate ?? { data: [], error: null }; }
      if (fn === "record_death_evidence_removal") { log.push(`record:${args.p_object}:${args.p_removed}`); return script.record?.(String(args.p_object), Boolean(args.p_removed)) ?? { data: "recorded", error: null }; }
      log.push(`service:${fn}`); return { data: null, error: null };
    },
    openVaultObject: async () => null, openEvidenceObject: async () => null, putEvidenceObject: async () => false,
    removeEvidenceObject: async (name) => { log.push(`remove:${name}`); return script.removeOk ?? true; },
    sha256Hex: async () => "0".repeat(64),
  };
  return { d, log };
}
const row = (name: string, removable: boolean, reason: string | null = null) => ({ evidence_object: name, removable, reason });

describe("gate → remove → record", () => {
  it("removes ONLY what the gate released, records each, and touches nothing it refused", async () => {
    const { d, log } = deps({ gate: { data: [row("cases/c/1", true), row("cases/c/2", false, "live"), row("cases/c/3", false, "in_flight")], error: null } });
    const r = await removeClaimedEvidenceCopies(d, ["cases/c/1", "cases/c/2", "cases/c/3"]);
    expect(r).toEqual({ removed: 1, refused: { live: 1, in_flight: 1 }, failed: 0, unrecorded: 0, guard: "ok" });
    expect(log).toEqual(["gate:cases/c/1,cases/c/2,cases/c/3", "remove:cases/c/1", "record:cases/c/1:true"]);
  });

  it("a gate that cannot answer removes NOTHING", async () => {
    const { d, log } = deps({ gate: { data: null, error: { code: "42501", message: "permission denied" } } });
    expect((await removeClaimedEvidenceCopies(d, ["cases/c/1"])).guard).toBe("unavailable");
    expect(log.filter((l) => l.startsWith("remove:"))).toEqual([]);
  });

  it("a paused gate answers 'paused' for every object, and nothing is removed", async () => {
    const { d, log } = deps({ gate: { data: [row("cases/c/1", false, "paused")], error: null } });
    expect((await removeClaimedEvidenceCopies(d, ["cases/c/1"])).refused).toEqual({ paused: 1 });
    expect(log.some((l) => l.startsWith("remove:"))).toBe(false);
  });

  it("a gate row for an object nobody asked about is ignored", async () => {
    const { d, log } = deps({ gate: { data: [row("cases/OTHER/9", true)], error: null } });
    expect((await removeClaimedEvidenceCopies(d, ["cases/c/1"])).removed).toBe(0);
    expect(log.some((l) => l.startsWith("remove:"))).toBe(false);
  });

  it("storage refusing is recorded as failed, never as removed", async () => {
    const { d, log } = deps({ gate: { data: [row("cases/c/1", true)], error: null }, removeOk: false, record: () => ({ data: "failed", error: null }) });
    expect(await removeClaimedEvidenceCopies(d, ["cases/c/1"])).toMatchObject({ removed: 0, failed: 1 });
    expect(log).toContain("record:cases/c/1:false");
  });
});

describe("the two doors", () => {
  it("sweep: the claim runs as the admin first; a pause is a 409 by name", async () => {
    const paused = deps({ rpc: { claim_death_evidence_orphans: { data: null, error: { code: "P0001", message: "deletion_paused" } } } });
    const res = await sweepDeathEvidenceOrphans(paused.d, { graceMinutes: 60 });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "deletion_paused" });
    expect(paused.log).toEqual(["rpc:claim_death_evidence_orphans"]);
  });

  it("sweep: the admin gate's refusal arrives as itself", async () => {
    const { d } = deps({ rpc: { claim_death_evidence_orphans: { data: null, error: { code: "42501", message: "mfa_required" } } } });
    const res = await sweepDeathEvidenceOrphans(d, { graceMinutes: 0 });
    expect([res.status, (await res.json()).error]).toEqual([403, "mfa_required"]);
  });

  it("purge: completes only AFTER its copies were removed through the gate", async () => {
    const { d, log } = deps({
      rpc: { begin_death_evidence_case_purge: { data: [{ evidence_object: "cases/c/1" }], error: null }, finish_death_evidence_case_purge: { data: "copies_removed", error: null } },
      gate: { data: [row("cases/c/1", true)], error: null },
    });
    const res = await purgeDeathEvidenceCase(d, { caseId: "c", reason: "synthetic" });
    expect(res.status).toBe(200);
    expect((await res.json()).result).toBe("copies_removed");
    expect(log).toEqual(["rpc:begin_death_evidence_case_purge", "gate:cases/c/1", "remove:cases/c/1", "record:cases/c/1:true", "rpc:finish_death_evidence_case_purge"]);
  });

  it("purge: copies left behind → 409 evidence_copies_remain, and the purge is not reported complete", async () => {
    const { d } = deps({
      rpc: { begin_death_evidence_case_purge: { data: [{ evidence_object: "cases/c/1" }], error: null }, finish_death_evidence_case_purge: { data: null, error: { code: "P0001", message: "evidence_copies_remain" } } },
      gate: { data: [row("cases/c/1", true)], error: null }, removeOk: false, record: () => ({ data: "failed", error: null }),
    });
    const res = await purgeDeathEvidenceCase(d, { caseId: "c", reason: "synthetic" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "evidence_copies_remain", failed: 1 });
  });

  it("purge: a finish answer it does not recognise is never reported as success", async () => {
    const { d } = deps({
      rpc: { begin_death_evidence_case_purge: { data: [], error: null }, finish_death_evidence_case_purge: { data: "deleted", error: null } },
    });
    expect((await purgeDeathEvidenceCase(d, { caseId: "c", reason: "synthetic" })).status).toBe(502);
  });

  it("purge: an open request is refused before anything is touched", async () => {
    const { d, log } = deps({ rpc: { begin_death_evidence_case_purge: { data: null, error: { code: "P0001", message: "case_still_open" } } } });
    expect((await purgeDeathEvidenceCase(d, { caseId: "c", reason: "synthetic" })).status).toBe(409);
    expect(log).toEqual(["rpc:begin_death_evidence_case_purge"]);
  });
});
