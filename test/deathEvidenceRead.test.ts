/**
 * DEATH-VERIFICATION EVIDENCE, READ BACK (migration 0074) — static pins on the source.
 *
 * ★ WHAT THIS IS AND IS NOT. Who may call the routine and what it answers are proven by EXECUTION, on
 *   a real database, by scripts/verifyDeathEvidenceRead.mjs. This file only holds the source text to
 *   the things a reviewer would otherwise have to re-read: the mirror is the migration, the migration
 *   creates one routine and touches nothing else, its gate is attach's gate character for character,
 *   and the answer is built from exactly the documented keys.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const migration = read("../db/migrations/0074_20261202_death_evidence_read.sql");
const mirror = read("../db/functions/death_evidence_read.sql");
const attachSource = read("../db/functions/death_verification.sql");
const runbook = read("../docs/death-evidence-read.md");
/** Comments removed; string literals KEPT — the keys and the refusals are string literals. */
const code = (s: string) => s.replace(/--[^\n]*/g, "");
const routine = (src: string, name: string) => {
  const from = src.indexOf(`create or replace function public.${name}(`);
  expect(from, `${name} is present`).toBeGreaterThan(-1);
  return code(src.slice(from, src.indexOf("$function$;", from)));
};
const list = routine(migration, "list_death_verification_evidence");
const attach = routine(attachSource, "attach_death_verification_evidence");

describe("source of truth", () => {
  it("db/functions/death_evidence_read.sql is the migration's own text below its prerequisite guard", () => {
    const marker = "-- ── list_death_verification_evidence(case) → jsonb";
    expect(migration.indexOf(marker)).toBeGreaterThan(0);
    expect(mirror.indexOf(marker)).toBeGreaterThan(0);
    const body = migration.slice(migration.indexOf(marker));
    expect(body.length).toBeGreaterThan(1_500); // positive control: there IS a body to compare
    expect(mirror.slice(mirror.indexOf(marker))).toBe(body);
  });

  it("the runbook names the routine in its preflight, postcheck and rollback, and applies this migration file", () => {
    for (const marker of ["-- preflight-0074", "-- postcheck-0074", "-- rollback-0074"]) {
      const at = runbook.indexOf(marker);
      expect(at, marker).toBeGreaterThan(-1);
      expect(runbook.slice(at, runbook.indexOf("```", at))).toContain("list_death_verification_evidence");
    }
    expect(runbook).toContain("db/migrations/0074_20261202_death_evidence_read.sql");
  });
});

describe("0074 adds one routine and touches nothing else", () => {
  const sql = code(migration);

  it("creates exactly one function, and it is the read", () => {
    expect([...sql.matchAll(/create\s+(?:or\s+replace\s+)?function\s+([a-z_.]+)\s*\(/gi)].map((m) => m[1])).toEqual(["public.list_death_verification_evidence"]);
  });

  it.each([
    ["a table", /create\s+(?:unlogged\s+)?table/i], ["a trigger", /create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger/i], ["a policy", /create\s+policy|alter\s+policy/i],
    ["an alter", /alter\s+(?:table|function|role|default)/i], ["a drop", /\bdrop\s+/i], ["a table grant", /grant\s+(?:select|insert|update|delete|all)/i],
    ["a write", /\b(?:insert\s+into|update\s+public\.|delete\s+from|truncate)\b/i], ["an audit write", /write_audit|audit_logs/i], ["dynamic SQL", /\bexecute\s+(?!on\b)/i],
  ])("contains no %s", (_what, pattern) => {
    expect(sql).not.toMatch(pattern);
  });

  it("detection sanity: those patterns see what they are for, and do not see this migration's own grant", () => {
    expect("insert into public.audit_logs").toMatch(/\b(?:insert\s+into|update\s+public\.|delete\s+from|truncate)\b/i);
    expect("execute format('…')").toMatch(/\bexecute\s+(?!on\b)/i);
    expect("grant  execute on function public.f(uuid) to authenticated;").not.toMatch(/\bexecute\s+(?!on\b)/i);
    expect("grant select on table public.t to authenticated").toMatch(/grant\s+(?:select|insert|update|delete|all)/i);
  });

  it("is granted to signed-in callers only", () => {
    expect(sql).toContain("revoke execute on function public.list_death_verification_evidence(uuid) from public, anon, service_role;");
    expect(sql).toContain("grant  execute on function public.list_death_verification_evidence(uuid) to authenticated;");
    expect((sql.match(/\bgrant\b/gi) ?? []).length).toBe(1);
  });

  it("is a stable security-definer routine with a pinned search path, returning jsonb", () => {
    expect(list).toMatch(/\(p_case uuid\)\s+returns jsonb\s+language plpgsql\s+stable\s+security definer\s+set search_path to 'public'/);
  });
});

describe("the gate is attach's gate", () => {
  const SESSION = /if v_uid is null then\s+raise exception 'auth_required' using errcode = '42501';\s+end if;/;
  const LOOKUP = /select c\.estate_id, c\.status into v_estate, v_status\s+from public\.death_verification_cases c\s+where c\.id = p_case;/;
  const GATE = /if v_estate is null or not public\.is_estate_executor\(v_estate, v_uid\) then\s+raise exception 'not_authorized' using errcode = '42501';\s+end if;/;

  it.each([["the session check", SESSION], ["the case lookup", LOOKUP], ["the designee check", GATE]])("%s is present in BOTH routines, in the same words", (_n, pattern) => {
    expect(attach).toMatch(pattern); // positive control: this is how attach is written today
    expect(list).toMatch(pattern);
  });

  it("the read raises nothing else — in particular it has no open-case refusal", () => {
    expect(attach).toContain("case_not_open"); // attach does; the control for the absence below
    expect([...list.matchAll(/raise exception '([a-z_]+)'/g)].map((m) => m[1])).toEqual(["auth_required", "not_authorized"]);
    expect(list).not.toMatch(/v_status\s*(?:<>|=|in\b)/);
  });

  it("the gate comes before anything is read from the evidence table", () => {
    expect(list.search(GATE)).toBeGreaterThan(-1);
    expect(list.search(GATE)).toBeLessThan(list.indexOf("public.death_verification_evidence"));
  });
});

describe("what the answer is built from", () => {
  it("exactly the documented keys", () => {
    const keys = [...list.matchAll(/'([a-z_]+)',/g)].map((m) => m[1]);
    expect(keys.sort()).toEqual(["case_state", "doc_id", "evidence", "evidence_id", "submitted_at", "submitted_by_me", "title"].sort());
  });

  it("no review column, and the submitter only as a comparison with the caller", () => {
    expect(list).not.toMatch(/review_status|reviewed_by|reviewed_at|review_note|decided_by|decision_note|initiated_by|attained_level/);
    expect([...list.matchAll(/submitted_by\b(?!_me)/g)].length).toBe(1);
    expect(list).toContain("e.submitted_by = v_uid");
  });

  it("document id and title are both conditional on the one disclosure decision", () => {
    expect(list).toContain("'doc_id', case when s.disclosed then e.document_id else null end");
    expect(list).toContain("'title', case when s.disclosed then d.title else null end");
    expect(list).toContain("(public.can_access_document(d.id) or d.owner_id = v_uid)");
    expect([...list.matchAll(/d\.title|e\.document_id/g)].length).toBe(3); // the two above, and the join on the document id
  });
});
