/**
 * RECOVERY CLAIM DRAFTS (migration 0075) — static pins on the source.
 *
 * ★ WHAT THIS IS AND IS NOT. Who may call, what is returned and what is written are proven by
 *   EXECUTION on a real database by scripts/verifyRecoveryClaimDrafts.mjs. This file holds the source
 *   text to what a reviewer would otherwise re-read: the mirror is the migration; 0075 changes no 0073
 *   object and names nothing from 0074; there is no submit routine and no status but 'draft'; every
 *   title is decided by the review predicate, never by can_access_document; and the audit row carries
 *   no text.
 */
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const migration = read("../db/migrations/0075_20261203_recovery_claim_drafts.sql");
const mirror = read("../db/functions/recovery_claim_drafts.sql");
const runbook = read("../docs/recovery-claim-drafts.md");
const code = (s: string) => s.replace(/--[^\n]*/g, "");
const sql = code(migration);
const routine = (name: string) => {
  const from = migration.indexOf(`create or replace function public.${name}(`);
  expect(from, `${name} is present`).toBeGreaterThan(-1);
  return code(migration.slice(from, migration.indexOf("$function$;", from)));
};
const ROUTINES = ["asset_recovery_claim_door", "get_asset_recovery", "list_recovery_claim_evidence_options", "save_recovery_claim_draft"];

describe("source of truth", () => {
  it("db/functions/recovery_claim_drafts.sql is the migration's own text below its prerequisite guard", () => {
    const marker = "-- ── asset_recovery_claim_drafts ─";
    expect(migration.indexOf(marker)).toBeGreaterThan(0);
    expect(mirror.indexOf(marker)).toBeGreaterThan(0);
    const body = migration.slice(migration.indexOf(marker));
    expect(body.length).toBeGreaterThan(8_000); // positive control: there IS a body to compare
    expect(mirror.slice(mirror.indexOf(marker))).toBe(body);
  });

  it("the runbook's preflight, postcheck and rollback name every routine and both tables", () => {
    for (const marker of ["-- preflight-0075", "-- postcheck-0075", "-- rollback-0075"]) {
      const at = runbook.indexOf(marker);
      expect(at, marker).toBeGreaterThan(-1);
      const block = runbook.slice(at, runbook.indexOf("```", at));
      for (const n of [...ROUTINES, "asset_recovery_claim_drafts", "asset_recovery_claim_draft_evidence"]) expect(block, `${marker} names ${n}`).toContain(n);
    }
    expect(runbook).toContain("db/migrations/0075_20261203_recovery_claim_drafts.sql");
  });
});

describe("what 0075 creates, and what it never touches", () => {
  it("creates exactly two tables and four functions", () => {
    expect([...sql.matchAll(/create table if not exists public\.([a-z_]+)/g)].map((m) => m[1])).toEqual(["asset_recovery_claim_drafts", "asset_recovery_claim_draft_evidence"]);
    expect([...sql.matchAll(/create or replace function public\.([a-z_]+)\(/g)].map((m) => m[1])).toEqual(ROUTINES);
    expect(sql).not.toMatch(/create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger|create\s+policy|alter\s+policy|\bdrop\s+/i);
  });

  it("re-creates and alters no 0073 object", () => {
    const m0073 = read("../db/migrations/0073_20261202_asset_leads.sql");
    const owned0073 = [...m0073.matchAll(/create (?:or replace function|table if not exists) public\.([a-z_]+)/g)].map((m) => m[1]);
    expect(owned0073).toContain("start_asset_recovery"); // positive control: the list is real
    expect(owned0073.length).toBe(21);
    for (const name of owned0073) {
      expect(sql, `0075 re-creates ${name}`).not.toMatch(new RegExp(`create (?:or replace function|table if not exists) public\\.${name}\\b`));
      expect(sql, `0075 alters ${name}`).not.toMatch(new RegExp(`alter (?:table|function) (?:if exists )?public\\.${name}\\b`));
    }
    expect(sql).not.toMatch(/\b(?:insert into|update|delete from)\s+public\.(?:asset_leads|asset_lead_evidence|asset_recoveries|estate_assets|estate_asset_documents)\b/);
  });

  it("does not depend on 0074", () => {
    for (const name of ["list_death_verification_evidence", "vault_document_disclosure", "death_verification"]) expect(sql).not.toContain(name);
    expect(readdirSync(new URL("../db/migrations/", import.meta.url)).filter((f) => f.startsWith("0074_"))).toEqual([]); // this branch carries no 0074 at all
    expect(runbook).toMatch(/does not depend on 0074/i);
  });

  it("is a draft and nothing more: one status, no submit, file or send routine", () => {
    expect(sql).toContain("constraint asset_recovery_claim_drafts_status_check check (status in ('draft'))");
    expect(sql).toContain("constraint asset_recovery_claim_drafts_recovery_key unique (recovery_id)");
    expect(ROUTINES.join()).not.toMatch(/submit|file_|send|finali[sz]e/);
    expect(sql).not.toMatch(/'(?:submitted|filed|sent|final)'/);
  });

  it("privileges: three routines for signed-in people, one internal door, no table access", () => {
    for (const fn of ["get_asset_recovery(uuid)", "list_recovery_claim_evidence_options(uuid)", "save_recovery_claim_draft(uuid, integer, text, text, uuid[])"]) {
      expect(sql).toContain(`revoke execute on function public.${fn} from public, anon, service_role;`);
      expect(sql).toContain(`grant  execute on function public.${fn} to authenticated;`);
    }
    expect(sql).toContain("revoke execute on function public.asset_recovery_claim_door(uuid, boolean) from public, anon, authenticated, service_role;");
    for (const t of ["asset_recovery_claim_drafts", "asset_recovery_claim_draft_evidence"]) {
      expect(sql).toContain(`alter table public.${t} enable row level security;`);
      expect(sql).toContain(`revoke all on table public.${t} from public, anon, authenticated, service_role;`);
    }
    expect((sql.match(/\bgrant\b/gi) ?? []).length).toBe(3);
  });
});

describe("the gate", () => {
  const door = routine("asset_recovery_claim_door");
  it("is 0073's executor rule, asked before whether leads are open, and asked again after the lock", () => {
    const gate = "public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'";
    expect((door.match(new RegExp(gate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length).toBe(2);
    expect(door.indexOf(gate)).toBeLessThan(door.indexOf("asset_leads_open"));
    expect(door.indexOf("perform public.asset_leads_take_lock(r.estate_id);")).toBeLessThan(door.lastIndexOf(gate));
    expect(door).not.toMatch(/is_estate_executor|is_estate_owner|estate_memberships|estate_designations/);
    expect([...door.matchAll(/raise exception '([a-z_]+)'/g)].map((m) => m[1])).toEqual(["auth_required", "recovery_not_found", "recovery_not_found", "leads_not_open"]);
  });
  it("every public routine goes through the door, and nothing else decides who may call", () => {
    for (const fn of ROUTINES.slice(1)) {
      const body = routine(fn);
      expect(body, fn).toMatch(/r := public\.asset_recovery_claim_door\(p_recovery_id, (?:true|false)\);/);
      expect(body, fn).not.toMatch(/asset_lead_role|is_estate_executor|raise exception 'recovery_not_found'/);
    }
    expect(routine("save_recovery_claim_draft")).toContain("asset_recovery_claim_door(p_recovery_id, true)");
    expect(routine("get_asset_recovery")).toContain("asset_recovery_claim_door(p_recovery_id, false)");
    expect(routine("list_recovery_claim_evidence_options")).toContain("asset_recovery_claim_door(p_recovery_id, false)");
  });
});

describe("titles and usability", () => {
  it("are decided by the review predicate, never by can_access_document", () => {
    expect(sql).not.toContain("can_access_document");
    expect(sql).not.toContain("asset_lead_document_disclosed");
    expect(routine("get_asset_recovery")).toContain("public.asset_lead_can_review_document(e.doc_id, r.estate_id, v_uid) as usable");
    expect(routine("get_asset_recovery")).toContain("else jsonb_build_object('doc_id', null, 'title', null, 'usable', false) end");
    expect(routine("list_recovery_claim_evidence_options")).toContain("public.asset_lead_can_review_document(d.id, r.estate_id, v_uid)");
    expect(routine("save_recovery_claim_draft")).toContain("where not public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)) then");
  });
  it("a pattern for can_access_document would see it (detection sanity)", () => {
    expect("public.can_access_document(d.id)").toContain("can_access_document");
  });
});

describe("what is returned and what is written", () => {
  const keysOf = (body: string) => [...body.matchAll(/'([a-z_]+)',\s*(?![\s'])/g)].map((m) => m[1]);
  it("the read has exactly the documented keys, and no value or sensitivity", () => {
    const get = routine("get_asset_recovery");
    expect([...new Set(keysOf(get))].sort()).toEqual(
      ["asset", "category", "doc_id", "draft", "evidence", "id", "institution_name", "label", "lead_id", "next_action", "request_note", "started_at", "status", "subtype", "title", "updated_at", "updated_by_me", "usable", "version"].sort());
    expect(get).not.toMatch(/approximate_value|value_cents|sensitivity|currency/);
  });
  it("options and save answer with exactly their keys", () => {
    expect([...new Set(keysOf(routine("list_recovery_claim_evidence_options")))].sort()).toEqual(["doc_id", "documents", "title"]);
    const save = routine("save_recovery_claim_draft");
    expect(save.slice(save.lastIndexOf("return jsonb_build_object("))).toMatch(/return jsonb_build_object\('draft_id', dr\.id, 'version', dr\.version, 'result', v_result\);/);
  });
  it("the audit row carries ids, the version, the result and a count — never the text", () => {
    const save = routine("save_recovery_claim_draft");
    const audit = save.slice(save.indexOf("perform public.write_audit("), save.indexOf(";", save.indexOf("perform public.write_audit(")));
    expect(audit).toContain("'asset_recovery.claim_draft_saved'");
    expect(audit).not.toMatch(/v_note|v_inst|p_request_note|p_institution_name/);
    expect((save.match(/write_audit/g) ?? []).length).toBe(1);
    expect(routine("get_asset_recovery")).not.toMatch(/write_audit|audit_logs|authorize_document_file_open|for update|take_lock/);
    expect(routine("list_recovery_claim_evidence_options")).not.toMatch(/write_audit|audit_logs|authorize_document_file_open|for update|take_lock/);
  });
});
