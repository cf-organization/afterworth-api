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
const INTERNAL = ["asset_lead_for_action", "asset_lead_person_name", "asset_lead_relation", "asset_lead_role", "asset_leads_open", "asset_leads_take_lock"];

describe("source of truth", () => {
  it("db/functions/asset_leads.sql is the migration's own text below its prerequisite guard", () => {
    const marker = "-- ── asset_leads ─";
    expect(migration.indexOf(marker)).toBeGreaterThan(0);
    expect(mirror.indexOf(marker)).toBeGreaterThan(0);
    const body = migration.slice(migration.indexOf(marker));
    expect(body.length).toBeGreaterThan(10_000); // positive control: there IS a body to compare
    expect(mirror.slice(mirror.indexOf(marker))).toBe(body);
  });

  it("the migration creates exactly the sixteen routines the runbook names, ten callable and six internal", () => {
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
    for (const later of ["evidence_required", "label_required", "insert into public.estate_assets", "write_audit"]) {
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
    for (const key of ["'submitter_role'", "'assigned'", "'evidence_count'", "'evidence'"]) {
      expect(list.indexOf(key), key).toBeGreaterThan(workBranch);
      expect(list.indexOf(key), key).toBeLessThan(execBranch);
    }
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
