/**
 * DEATH-VERIFICATION EVIDENCE, READ BACK (migration 0074) — static pins on the source.
 *
 * ★ WHAT THIS IS AND IS NOT. Who may call the routine and what it answers are proven by EXECUTION, on
 *   a real database, by scripts/verifyDeathEvidenceRead.mjs. This file only holds the source text to
 *   the things a reviewer would otherwise have to re-read: the mirror is the migration, the migration
 *   creates its two routines and touches nothing else, its gate is attach's gate character for
 *   character, the answer is built from exactly the documented keys, and the document rule is the
 *   Vault's — the route calls the one TypeScript rule, and the SQL helper names the same legs.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { effectiveTierResolver, showsRealTitle } from "../lib/vault/documentDisclosure.js";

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
const helper = routine(migration, "vault_document_disclosure");
const route = read("../api/vault/documents.ts");
const policies = read("../db/bootstrap/90_policies.sql");
const attach = routine(attachSource, "attach_death_verification_evidence");

describe("source of truth", () => {
  it("db/functions/death_evidence_read.sql is the migration's own text below its prerequisite guard", () => {
    const marker = "-- ── vault_document_disclosure(document) →";
    expect(migration.indexOf(marker)).toBeGreaterThan(0);
    expect(mirror.indexOf(marker)).toBeGreaterThan(0);
    const body = migration.slice(migration.indexOf(marker));
    expect(body.length).toBeGreaterThan(3_500); // positive control: there IS a body to compare
    expect(mirror.slice(mirror.indexOf(marker))).toBe(body);
  });

  it("the runbook names the routine in its preflight, postcheck and rollback, and applies this migration file", () => {
    for (const marker of ["-- preflight-0074", "-- postcheck-0074", "-- rollback-0074"]) {
      const at = runbook.indexOf(marker);
      expect(at, marker).toBeGreaterThan(-1);
      for (const fn of ["list_death_verification_evidence", "vault_document_disclosure"]) expect(runbook.slice(at, runbook.indexOf("```", at))).toContain(fn);
    }
    expect(runbook).toContain("db/migrations/0074_20261202_death_evidence_read.sql");
  });
});

describe("0074 adds its two routines and touches nothing else", () => {
  const sql = code(migration);

  it("creates exactly two functions: the internal document helper, then the read", () => {
    expect([...sql.matchAll(/create\s+(?:or\s+replace\s+)?function\s+([a-z_.]+)\s*\(/gi)].map((m) => m[1])).toEqual(["public.vault_document_disclosure", "public.list_death_verification_evidence"]);
  });

  it("the helper is executable by no client role", () => {
    expect(sql).toContain("revoke execute on function public.vault_document_disclosure(uuid) from public, anon, authenticated, service_role;");
    expect(sql).not.toMatch(/grant\s+execute on function public\.vault_document_disclosure/);
    expect(helper).toMatch(/\(p_document uuid\)\s+returns text\s+language plpgsql\s+stable\s+security definer\s+set search_path to 'public'/);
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
    const keys = [...list.matchAll(/'([a-z_]+)',\s*(?![\s'])/g)].map((m) => m[1]); // a key is followed by its value, never by another literal
    expect(keys.sort()).toEqual(["case_state", "doc_id", "evidence", "evidence_id", "submitted_at", "submitted_by_me", "title"].sort());
  });

  it("no review column, and the submitter only as a comparison with the caller", () => {
    expect(list).not.toMatch(/review_status|reviewed_by|reviewed_at|review_note|decided_by|decision_note|initiated_by|attained_level/);
    expect([...list.matchAll(/submitted_by\b(?!_me)/g)].length).toBe(1);
    expect(list).toContain("e.submitted_by = v_uid");
  });

  it("document id and title are both decided by the one helper, asked once per attachment", () => {
    expect(list).toContain("'doc_id', case when s.shown in ('row', 'title') then e.document_id else null end");
    expect(list).toContain("'title', case when s.shown = 'title' then d.title else null end");
    expect(list).toContain("cross join lateral (select public.vault_document_disclosure(e.document_id) as shown) s");
    expect([...list.matchAll(/d\.title|e\.document_id/g)].length).toBe(4); // the two keys, the helper's argument, and the join
    // The reader decides nothing about documents itself: no grant, tier, owner or access predicate of its own.
    expect(list).not.toMatch(/can_access_document|access_grants|visibility_tier|owner_id|is_estate_owner|full_detail/);
  });
});

describe("the document rule is the Vault's", () => {
  it("the Vault route resolves its tier and its title through lib/vault/documentDisclosure.ts, and holds no copy of the rule", () => {
    expect(route).toContain('from "../../lib/vault/documentDisclosure.js"');
    expect(route).toContain("const effectiveTier = effectiveTierResolver((grantData ?? []) as CallerGrantRow[], callerId);");
    expect(route).toContain("const full = showsRealTitle(tier);");
    expect(route).toContain('title: full ? row.title : "Protected Document"');
    const routeCode = route.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    expect(routeCode).not.toMatch(/"full_detail"|"hidden"|"estate_documents"|perDocTier|categoryDocTier/);
    expect('const full = tier === "full_detail";').toMatch(/"full_detail"/); // the pattern sees an inline copy
  });

  it("the Vault's rule: own upload, else the document grant, else the category grant, else hidden; only full_detail shows the title", () => {
    const CALLER = "aaaaaaaa-0000-4000-8000-000000000001", DOC = "dddddddd-0000-4000-8000-000000000001";
    const tier = (grants: { document_id: string | null; category: string | null; visibility_tier: string }[], owner = "someone-else") =>
      effectiveTierResolver(grants, CALLER)({ id: DOC, owner_id: owner });
    const doc = (t: string) => ({ document_id: DOC, category: null, visibility_tier: t });
    const cat = (t: string, category = "estate_documents") => ({ document_id: null, category, visibility_tier: t });
    expect(tier([])).toBe("hidden");
    expect(tier([cat("full_detail")])).toBe("full_detail");
    expect(tier([doc("limited_detail"), cat("full_detail")])).toBe("limited_detail"); // the document grant wins although lower
    expect(tier([cat("limited_detail"), doc("full_detail")])).toBe("full_detail");    // and although higher, in either order
    expect(tier([cat("full_detail", "estate_inventory")])).toBe("hidden");            // another category is not the document category
    expect(tier([{ document_id: "dddddddd-0000-4000-8000-000000000002", category: null, visibility_tier: "full_detail" }])).toBe("hidden");
    expect(tier([doc("hidden")], CALLER)).toBe("full_detail");                        // the caller's own upload
    expect(["hidden", "range_only", "category_summary", "limited_detail", "full_detail"].filter(showsRealTitle)).toEqual(["full_detail"]);
  });

  it("the SQL helper names the same legs, in the same order", () => {
    const at = (needle: string) => { const i = helper.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i; };
    const own = at("if v_owner = v_uid then"), row = at("if not (public.is_estate_owner(v_estate) or public.can_access_document(p_document)) then");
    const docLeg = at("and g.document_id = p_document"), catLeg = at("and g.category = 'estate_documents'"), title = at("if coalesce(v_tier, 'hidden') = 'full_detail' then");
    expect([own, row, docLeg, catLeg, title]).toEqual([own, row, docLeg, catLeg, title].slice().sort((a, b) => a - b));
    expect((helper.match(/g\.grantee_user_id = v_uid and g\.status = 'active'/g) ?? []).length).toBe(2); // both grant reads: the caller's own, active only
    expect([...helper.matchAll(/return '([a-z]+)'/g)].map((m) => m[1]).sort()).toEqual(["none", "none", "none", "row", "title", "title"]);
  });

  it("the row leg is the documents_read policy as deployed", () => {
    const policy = policies.split("\n").find((l) => l.includes('CREATE POLICY "documents_read"')) ?? "";
    expect(policy.replace(/"/g, "")).toContain("USING ((public.is_estate_owner(estate_id) OR public.can_access_document(id)))");
    expect(helper).toContain("public.is_estate_owner(v_estate) or public.can_access_document(p_document)");
  });
});
