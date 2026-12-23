/**
 * ASSET LEADS (migration 0073) — the pins that hold the source together. What the rule DOES is proven
 * by execution in scripts/verifyAssetLeads.mjs; this file holds text to text.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const migration = read("db/migrations/0073_20261202_asset_leads.sql");
const mirror = read("db/functions/asset_leads.sql");
const runbook = read("docs/asset-leads.md");
const createAsset = read("db/functions/estate_asset_rpcs.sql");
/** SQL with `--` comments removed, so a rule cannot be satisfied or broken by prose. */
const code = (sql: string) => sql.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");

const CALLABLE = [
  "assign_asset_lead", "attach_asset_lead_evidence", "detach_asset_lead_evidence", "dismiss_asset_lead", "list_asset_lead_assignees", "list_asset_leads",
  "start_asset_lead_investigation", "start_asset_recovery", "submit_asset_lead", "verify_asset_lead",
];
const INTERNAL = ["asset_lead_can_review_document", "asset_lead_document_disclosed", "asset_lead_for_action", "asset_lead_person_name", "asset_lead_relation", "asset_lead_role", "asset_leads_open", "asset_leads_take_lock"];

describe("source of truth", () => {
  const migration0076 = read("db/migrations/0076_20261203_lead_evidence_title.sql");
  const MARKER = "-- ── asset_leads ─";
  /** 0073's own list_asset_leads section: from its section line through its grant. */
  const SECTION_0073 = "-- ── list_asset_leads(estate) → jsonb ─";
  const SECTION_END = "grant  execute on function public.list_asset_leads(uuid) to authenticated;\n";
  /** Migration 0076's text for the routine, from its section line to the end of the migration. */
  const MARKER_0076 = "-- ── list_asset_leads(estate) → jsonb, with evidence titles that follow the Vault";
  const EARLIER_RULE = "asset_lead_document_disclosed(e.doc_id, l.estate_id)";
  const migration0082 = read("db/migrations/0082_20261223_lead_confirmation_requires_vault_open.sql");
  /** 0073's own asset_lead_can_review_document section: from its section line through its revoke. */
  const HELPER_0073 = "-- ── asset_lead_can_review_document(document, estate, person) → boolean ─";
  const HELPER_END = "revoke execute on function public.asset_lead_can_review_document(uuid, uuid, uuid) from public, anon, authenticated, service_role;\n";
  /** Migration 0082's text for the helper, from its section line to the end of the migration. */
  const MARKER_0082 = "-- ── asset_lead_can_review_document(document, estate, person) → boolean, the Vault's own answer";
  /** The case 0082 removed: the executor's own upload in the claim-evidence folder. */
  const OWN_UPLOAD_CASE = "/claim-evidence/";

  /**
   * ★ ONE EQUALITY HOLDS THE WHOLE FILE TO THREE MIGRATIONS. The mirror is 0073's text with two
   *   sections taken out and a later migration's text for that routine put in each one's place:
   *   asset_lead_can_review_document (0082's) and list_asset_leads (0076's) — nothing added, nothing
   *   else removed. A change to any retained 0073 routine, to either later definition, or to where a
   *   substitution sits breaks this one comparison.
   */
  it("★ db/functions/asset_leads.sql is 0073's text below its guard, with its review helper replaced in place by 0082's and its list_asset_leads by 0076's", () => {
    expect(migration.indexOf(MARKER)).toBeGreaterThan(0);
    expect(mirror.indexOf(MARKER)).toBeGreaterThan(0);
    const body = migration.slice(migration.indexOf(MARKER));
    expect(body.length).toBeGreaterThan(10_000); // positive control: there IS a body to compare
    expect(body.split(SECTION_0073).length).toBe(2); // 0073's section line is found exactly once
    expect(body.split(SECTION_END).length).toBe(2); // and so is its last line
    const from = body.indexOf(SECTION_0073), to = body.indexOf(SECTION_END) + SECTION_END.length;
    expect(to).toBeGreaterThan(from);
    const removed = body.slice(from, to);
    // What is taken out is 0073's definition of this one routine — it holds the earlier rule — and no other routine.
    expect([...removed.matchAll(/create or replace function public\.([a-z_]+)\(/g)].map((m) => m[1])).toEqual(["list_asset_leads"]);
    expect(code(removed)).toContain(EARLIER_RULE);
    expect(migration0076.split(MARKER_0076).length).toBe(2); // 0076's section line is found exactly once
    const current = migration0076.slice(migration0076.indexOf(MARKER_0076));
    expect(current.length).toBeGreaterThan(3_000);
    expect(current.endsWith(SECTION_END)).toBe(true); // it ends where the removed section ended, so what follows lines up
    // The review helper: 0073's section is found once, defines that one routine, and holds the own-upload case.
    expect(body.split(HELPER_0073).length).toBe(2);
    expect(body.split(HELPER_END).length).toBe(2);
    const hFrom = body.indexOf(HELPER_0073), hTo = body.indexOf(HELPER_END) + HELPER_END.length;
    expect(hTo).toBeGreaterThan(hFrom);
    expect(hTo).toBeLessThan(from); // the helper stands before the list, so the two substitutions do not overlap
    const helperRemoved = body.slice(hFrom, hTo);
    expect([...helperRemoved.matchAll(/create or replace function public\.([a-z_]+)\(/g)].map((m) => m[1])).toEqual(["asset_lead_can_review_document"]);
    expect(code(helperRemoved)).toContain(OWN_UPLOAD_CASE);
    expect(migration0082.split(MARKER_0082).length).toBe(2);
    const helper = migration0082.slice(migration0082.indexOf(MARKER_0082));
    expect(helper.length).toBeGreaterThan(1_000);
    expect(helper.endsWith(HELPER_END)).toBe(true);
    expect(mirror.slice(mirror.indexOf(MARKER))).toBe(body.slice(0, hFrom) + helper + body.slice(hTo, from) + current + body.slice(to));
  });

  /**
   * ★ THE REVIEW HELPER IS DEFINED ONCE, AND THE OWN-UPLOAD CASE IS NOWHERE IN THE FILE'S CODE. So
   *   re-applying the file — whole, or stopped at any statement — cannot bring that case back. Proven by
   *   execution in scripts/verifyLeadConfirmationVaultOpen.mjs (section R); held to text here.
   */
  it("★ it defines asset_lead_can_review_document exactly once, as the Vault's own answer, with no own-upload case", () => {
    const sql = code(mirror);
    expect(code(migration)).toContain(OWN_UPLOAD_CASE); // positive control: the search CAN find the removed case, in 0073 itself
    expect(sql).not.toContain(OWN_UPLOAD_CASE);
    expect(sql).not.toContain("d.owner_id = p_user");
    expect([...sql.matchAll(/create\s+(or\s+replace\s+)?function\s+public\.asset_lead_can_review_document\(/g)].length).toBe(1);
    const start = sql.indexOf("create or replace function public.asset_lead_can_review_document(");
    const helperBody = sql.slice(start, sql.indexOf("$function$;", start)).replace(/\s+/g, " ");
    expect(helperBody).toContain("select exists ( select 1 from public.documents d where d.id = p_doc and d.estate_id = p_estate and p_user is not null and exists (select 1 from public.file_open_resolve(p_user, d.id)));");
    // Inside the body there is no second case: no `or`, no details rule, no upload rule.
    expect(helperBody.slice(helperBody.indexOf("$function$"))).not.toMatch(/\bor\b|can_access_document|is_estate_executor/);
  });

  /**
   * ★ list_asset_leads IS DEFINED ONCE, SO NO STOPPING POINT INSTALLS THE EARLIER RULE. A file that
   *   defined it twice — 0073's, then 0076's — is correct when it finishes and wrong if it is stopped
   *   between the two. Proven by execution in scripts/verifyLeadEvidenceTitle.mjs (section F), which
   *   stops the file at every statement and reads from another session; held to text here.
   */
  it("★ it defines list_asset_leads exactly once, with the Vault rule, and the earlier rule is nowhere in its code", () => {
    const sql = code(mirror);
    expect(code(migration)).toContain(EARLIER_RULE); // positive control: the search CAN find the earlier rule, in 0073 itself
    expect(sql).not.toContain(EARLIER_RULE);
    expect([...sql.matchAll(/create\s+(or\s+replace\s+)?function\s+public\.list_asset_leads\(/g)].length).toBe(1);
    expect(sql).toContain("cross join lateral (select public.vault_document_disclosure(e.doc_id) as shown) s");
    expect(sql).toContain("'title', case when s.shown = 'title' then d.title else null end,");
    expect(sql).toContain("and s.shown in ('row', 'title')), '[]'::jsonb))");
  });

  it("every other 0073 routine is still created by the file, once each, with its privileges", () => {
    const created = [...mirror.matchAll(/create or replace function public\.([a-z_]+)\(/g)].map((m) => m[1]).sort();
    expect(created).toEqual([...CALLABLE, ...INTERNAL].sort());
    const sql = code(mirror);
    for (const fn of CALLABLE) {
      expect(sql, fn).toMatch(new RegExp(`revoke execute on function public\\.${fn}\\([^)]*\\) from public, anon, service_role;`));
      expect(sql, fn).toMatch(new RegExp(`grant  execute on function public\\.${fn}\\([^)]*\\) to authenticated;`));
    }
    for (const fn of INTERNAL) expect(sql, fn).toMatch(new RegExp(`revoke execute on function public\\.${fn}\\([^)]*\\) from public, anon, authenticated, service_role;`));
  });

  it("the migration creates exactly the eighteen routines the runbook names, ten callable and eight internal", () => {
    const created = [...migration.matchAll(/create or replace function public\.([a-z_]+)\(/g)].map((m) => m[1]).sort();
    expect(created).toEqual([...CALLABLE, ...INTERNAL].sort());
    for (const block of ["preflight-0073", "postcheck-0073"]) {
      const sql = [...runbook.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]).find((b) => b.startsWith(`-- ${block} `));
      expect(sql, `${block} block missing`).toBeDefined();
      const list = /p\.proname in \(([^)]*)\)/.exec(sql as string)?.[1] ?? "";
      expect([...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual(created);
    }
    const rollback = [...runbook.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]).find((b) => b.startsWith("-- rollback-0073 ")) as string;
    expect([...rollback.matchAll(/drop function if exists public\.([a-z_]+)\(/g)].map((m) => m[1]).sort()).toEqual(created);
    expect([...rollback.matchAll(/drop table if exists public\.([a-z_]+);/g)].map((m) => m[1]).sort()).toEqual(["asset_lead_evidence", "asset_leads", "asset_recoveries"]);
  });

  it("is migration 0073, the next number after 0072, and adds no api/ function", () => {
    const files = readdirSync(new URL("../db/migrations", import.meta.url)).filter((f) => /^\d{4}_/.test(f)).sort();
    expect(files.filter((f) => f.startsWith("0073_"))).toEqual(["0073_20261202_asset_leads.sql"]);
    expect(files.indexOf("0073_20261202_asset_leads.sql")).toBe(files.findIndex((f) => f.startsWith("0072_")) + 1);
    expect(migration).not.toMatch(/api\/[a-z]/);
  });
});

describe("privileges, as written", () => {
  const sql = code(migration);
  it("every callable routine is revoked from public, anon and the service role, and granted to authenticated", () => {
    for (const fn of CALLABLE) {
      expect(sql, fn).toMatch(new RegExp(`revoke execute on function public\\.${fn}\\([^)]*\\) from public, anon, service_role;`));
      expect(sql, fn).toMatch(new RegExp(`grant  execute on function public\\.${fn}\\([^)]*\\) to authenticated;`));
    }
  });
  it("every internal routine is revoked from every role and granted to none", () => {
    for (const fn of INTERNAL) {
      expect(sql, fn).toMatch(new RegExp(`revoke execute on function public\\.${fn}\\([^)]*\\) from public, anon, authenticated, service_role;`));
      expect(sql, fn).not.toMatch(new RegExp(`grant\\s+execute on function public\\.${fn}\\(`));
    }
  });
  it("the three tables have row security on, no policy, and no privilege for any API role", () => {
    for (const t of ["asset_leads", "asset_lead_evidence", "asset_recoveries"]) {
      expect(sql).toContain(`alter table public.${t} enable row level security;`);
      expect(sql).toContain(`revoke all on table public.${t} from public, anon, authenticated, service_role;`);
    }
    expect(sql).not.toMatch(/create policy/);
    expect(sql).not.toMatch(/grant\s+(select|insert|update|delete|all)/);
  });
});

describe("the rule, as written", () => {
  const sql = code(migration);
  const body = (fn: string) => {
    const start = sql.indexOf(`create or replace function public.${fn}(`);
    expect(start, fn).toBeGreaterThan(-1);
    return sql.slice(start, sql.indexOf("$function$;", start));
  };

  it("only verify_asset_lead writes estate_assets, and nothing writes it before verification", () => {
    const writers = [...CALLABLE, ...INTERNAL].filter((fn) => /insert into public\.estate_assets\b|update public\.estate_assets\b|delete from public\.estate_assets\b/.test(body(fn)));
    expect(writers).toEqual(["verify_asset_lead"]);
    expect(body("verify_asset_lead")).toMatch(/array\['executor'\], array\['investigating', 'verified'\]/);
  });

  it("the release question is asked in ONE place, of the canonical predicate", () => {
    const askers = [...CALLABLE, ...INTERNAL].filter((fn) => /release_condition_satisfied|estate_lifecycle_state/.test(body(fn)));
    expect(askers).toEqual(["asset_leads_open"]);
    expect(sql).not.toMatch(/estate_lifecycle\b(?!_state)/); // never the table
    expect(sql).not.toMatch(/=\s*'released'/);
  });

  it("every lead-id routine goes through the one action door, and nothing else resolves a lead by id", () => {
    const leadId = ["start_asset_lead_investigation", "assign_asset_lead", "attach_asset_lead_evidence", "detach_asset_lead_evidence", "verify_asset_lead", "dismiss_asset_lead", "start_asset_recovery"];
    for (const fn of leadId) expect(body(fn), fn).toMatch(/a := public\.asset_lead_for_action\(p_lead_id, array\[/);
    expect(body("asset_lead_for_action")).toMatch(/perform public\.asset_leads_take_lock\(v_estate\);\s+select l\.\* into o_lead from public\.asset_leads l where l\.id = p_lead_id for update;/);
  });

  it("★ a verified lead answers a repeated confirmation with its own asset BEFORE anything is validated or written", () => {
    const v = body("verify_asset_lead");
    const answer = v.indexOf("if (a.o_lead).status = 'verified' then");
    expect(answer).toBeGreaterThan(-1);
    expect(v.slice(answer, answer + 120)).toMatch(/return \(a\.o_lead\)\.verified_asset_id;/);
    for (const later of ["evidence_required", "evidence_not_reviewable", "file_view_take_locks", "label_required", "insert into public.estate_assets", "write_audit"]) {
      expect(v.indexOf(later), later).toBeGreaterThan(answer);
    }
  });

  it("★ a person's name comes from ONE guarded source and is never an address", () => {
    const name = body("asset_lead_person_name");
    expect(name).toMatch(/select public\.safe_inviter_display_name\(p\.full_name\) from public\.profiles p where p\.id = p_user;/);
    expect(name).not.toMatch(/email|coalesce/);
    // No other routine reads profiles, and no routine names an address column.
    const readers = [...CALLABLE, ...INTERNAL].filter((fn) => /public\.profiles\b/.test(body(fn)));
    expect(readers).toEqual(["asset_lead_person_name"]);
    for (const fn of [...CALLABLE, ...INTERNAL]) expect(body(fn), fn).not.toMatch(/\bemail\b/);
  });

  it("★ the reporter's name and the assignee are built only in the executor's branch", () => {
    const list = body("list_asset_leads");
    const execBranch = list.indexOf("|| case when r.relation = 'executor' then");
    expect(execBranch).toBeGreaterThan(-1);
    for (const key of ["'submitter_name'", "'assignee'", "'asset_id'", "'recovery'"]) {
      expect(list.indexOf(key), key).toBeGreaterThan(execBranch);
      expect(list.indexOf(key, 0) === list.lastIndexOf(key), `${key} appears once`).toBe(true);
    }
    const workBranch = list.indexOf("|| case when r.relation in ('executor', 'assigned_professional') then");
    expect(list).not.toMatch(/evidence_count|count\(\*\)/); // no count of attachments, anywhere in the list
    for (const key of ["'submitter_role'", "'assigned'", "'evidence'", "'reviewable'"]) {
      expect(list.indexOf(key), key).toBeGreaterThan(workBranch);
      expect(list.indexOf(key), key).toBeLessThan(execBranch);
    }
  });

  it("★ executor capacity needs the canonical predicate AND an active designation of type executor", () => {
    const role = body("asset_lead_role");
    expect(role.replace(/\s+/g, " ")).toContain("if public.is_estate_executor(p_estate, p_user) and exists (select 1 from public.estate_designations d where d.estate_id = p_estate and d.user_id = p_user and d.designation_type = 'executor' and d.status = 'active') then return 'executor'; end if;");
    expect(role).not.toMatch(/trustee/);
  });

  it("★ the review check is pure: it asks 0072's resolver and never the routine that records an open", () => {
    const review = body("asset_lead_can_review_document");
    expect(review).toMatch(/public\.file_open_resolve\(p_user, d\.id\)/);
    expect(review).toMatch(/d\.estate_id = p_estate/);
    expect(review).not.toMatch(/can_access_document/); // a details grant is not review
    for (const fn of [...CALLABLE, ...INTERNAL]) {
      expect(body(fn), fn).not.toMatch(/authorize_document_file_open|release_document_file_open|document_file_open_attempts/);
    }
    for (const fn of ["asset_lead_can_review_document", "asset_lead_document_disclosed"]) {
      expect(body(fn), fn).not.toMatch(/\b(insert|update|delete)\b|write_audit/);
    }
  });

  it("★ confirmation links exactly the selected documents, after checking each is attached and reviewable under 0072's lock", () => {
    const v = body("verify_asset_lead").replace(/\s+/g, " ");
    expect(v).toContain("perform public.file_view_take_locks(v_estate); if exists ( select 1 from unnest(v_selected) as sel(doc_id) where not exists (select 1 from public.asset_lead_evidence e where e.lead_id = p_lead_id and e.doc_id = sel.doc_id) or not public.asset_lead_can_review_document(sel.doc_id, v_estate, v_uid)) then raise exception 'evidence_not_reviewable' using errcode = 'P0001'; end if;");
    expect(v).toContain("insert into public.estate_asset_documents (asset_id, doc_id, linked_by) select v_asset, sel.doc_id, v_uid from unnest(v_selected) as sel(doc_id);");
    expect((v.match(/insert into public\.estate_asset_documents/g) ?? []).length).toBe(1);
  });

  it("listing, attaching and detaching all ask the one disclosure predicate", () => {
    for (const fn of ["list_asset_leads", "attach_asset_lead_evidence", "detach_asset_lead_evidence"]) {
      expect(body(fn), fn).toMatch(/public\.asset_lead_document_disclosed\(/);
    }
    expect(body("detach_asset_lead_evidence").replace(/\s+/g, " ")).toMatch(/if not public\.asset_lead_document_disclosed\(p_doc_id, \(a\.o_lead\)\.estate_id\) then return 'not_attached'; end if; delete from public\.asset_lead_evidence/);
  });

  it("no routine returns or audits who submitted a lead by id", () => {
    expect(body("list_asset_leads")).not.toMatch(/'submitted_by'\s*,|profiles|email|full_name/);
    for (const fn of CALLABLE) expect(body(fn), fn).not.toMatch(/write_audit\([^;]*p_summary/);
  });

  it("★ verify_asset_lead validates the asset's fields with create_estate_asset's own statements", () => {
    const create = code(createAsset);
    const start = create.indexOf("create or replace function public.create_estate_asset(");
    const createBody = create.slice(start, create.indexOf("$function$;", start));
    const verify = body("verify_asset_lead");
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    // Each statement below must appear, whitespace aside, in BOTH routines.
    const shared = [
      "if p_label is null or length(btrim(p_label)) = 0 then raise exception 'label_required' using errcode = 'P0001'; end if;",
      "if length(p_label) > 200 then raise exception 'label_too_long' using errcode = 'P0001'; end if;",
      "select s.parent_category into v_category from public.estate_asset_subtype s where s.subtype = p_subtype and s.is_active;",
      "if exists (select 1 from public.estate_asset_subtype where subtype = p_subtype) then raise exception 'inactive_subtype' using errcode = 'P0001'; else raise exception 'unknown_subtype' using errcode = 'P0001'; end if;",
      "v_cur := upper(coalesce(p_currency, 'USD'));",
      "if v_cur !~ '^[A-Z]{3}$' then raise exception 'invalid_currency' using errcode = 'P0001'; end if;",
      "if p_approximate_value_cents is not null and p_approximate_value_cents < 0 then raise exception 'invalid_value' using errcode = 'P0001'; end if;",
    ];
    expect(shared.length).toBe(7);
    for (const stmt of shared) {
      expect(norm(createBody), `create_estate_asset no longer contains: ${stmt}`).toContain(stmt);
      expect(norm(verify), `verify_asset_lead does not contain: ${stmt}`).toContain(stmt);
    }
  });
});

describe("wiring", () => {
  it("the verification is a package script and a CI step", () => {
    expect(JSON.parse(read("package.json")).scripts["verify:asset-leads"]).toBe("node scripts/verifyAssetLeads.mjs");
    expect(read(".github/workflows/ci.yml")).toMatch(/run: npm run verify:asset-leads/);
  });
  it("the verifier refuses to be pointed at a real database and exits 2 without Docker", () => {
    const v = read("scripts/verifyAssetLeads.mjs");
    expect(v).toMatch(/'--database-url'/);
    expect(v).toMatch(/process\.exit\(2\)/);
    expect(v).not.toMatch(/dotenv|SUPABASE_|process\.env\./);
  });
});
