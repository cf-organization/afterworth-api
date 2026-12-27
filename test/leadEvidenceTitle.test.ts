/**
 * LEAD EVIDENCE TITLES FOLLOW THE VAULT (migration 0076) — static pins on the source. What the rule DOES
 * is proven by execution in scripts/verifyLeadEvidenceTitle.mjs; this file holds text to text.
 */
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const migration = read("db/migrations/0076_20261203_lead_evidence_title.sql");
const mirror = read("db/functions/lead_evidence_title.sql");
const m0073 = read("db/migrations/0073_20261202_asset_leads.sql");
const runbook = read("docs/lead-evidence-title.md");
const block = (marker: string) => [...runbook.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]).find((b) => b.startsWith(`-- ${marker}`)) as string;
/** list_asset_leads as one migration defines it, from `create` through its grant. */
const listFn = (src: string) => {
  const from = src.indexOf("create or replace function public.list_asset_leads(p_estate_id uuid)");
  const end = "grant  execute on function public.list_asset_leads(uuid) to authenticated;\n";
  expect(from, "list_asset_leads is present").toBeGreaterThan(-1);
  return src.slice(from, src.indexOf(end, from) + end.length);
};
const EV73 = `                    'evidence', coalesce((
                       select jsonb_agg(jsonb_build_object(
                                'doc_id', e.doc_id, 'title', d.title,
                                'reviewable', public.asset_lead_can_review_document(e.doc_id, l.estate_id, v_uid))
                              order by e.attached_at, e.doc_id)
                         from public.asset_lead_evidence e
                         join public.documents d on d.id = e.doc_id
                        where e.lead_id = l.id
                          and public.asset_lead_document_disclosed(e.doc_id, l.estate_id)), '[]'::jsonb))`;

describe("source of truth", () => {
  it("db/functions/lead_evidence_title.sql is the migration's own text below its prerequisite guard", () => {
    const marker = "-- ── list_asset_leads(estate) → jsonb, with evidence titles that follow the Vault";
    expect(migration.indexOf(marker)).toBeGreaterThan(0);
    const body = migration.slice(migration.indexOf(marker));
    expect(body.length).toBeGreaterThan(3_000); // positive control: there IS a body to compare
    expect(mirror.slice(mirror.indexOf(marker))).toBe(body);
  });

  it("is migration 0076 and re-creates list_asset_leads and nothing else — no table, no other routine", () => {
    const files = readdirSync(new URL("../db/migrations", import.meta.url)).filter((f) => f.startsWith("0076_"));
    expect(files).toEqual(["0076_20261203_lead_evidence_title.sql"]);
    expect([...migration.matchAll(/create or replace function public\.([a-z_]+)\(/g)].map((m) => m[1])).toEqual(["list_asset_leads"]);
    const code = migration.replace(/--[^\n]*/g, "");
    expect(code).not.toMatch(/create table|alter table|create policy|drop |create trigger/i);
    expect(code).not.toMatch(/0075|claim_draft|asset_recovery_claim/); // independent of 0075
    expect(migration).toMatch(/0075/); // positive control: the header does name 0075 — so the check above reads code, not prose
  });

  it("★ its list_asset_leads is 0073's, character for character, except the evidence block", () => {
    const f73 = listFn(m0073), f76 = listFn(migration);
    expect(f73.split(EV73).length).toBe(2); // the 0073 evidence block is found exactly once (positive control)
    const [pre, post] = f73.split(EV73);
    expect(f76.startsWith(pre)).toBe(true);
    expect(f76.endsWith(post)).toBe(true);
    const ev76 = f76.slice(pre.length, f76.length - post.length);
    expect(ev76).toContain("cross join lateral (select public.vault_document_disclosure(e.doc_id) as shown) s");
    expect(ev76).toContain("'title', case when s.shown = 'title' then d.title else null end,");
    expect(ev76).toContain("and s.shown in ('row', 'title')), '[]'::jsonb))");
    expect(ev76).toContain("and d.estate_id = l.estate_id");
    expect(ev76.replace(/--[^\n]*/g, "")).not.toMatch(/asset_lead_document_disclosed|can_access_document|count\(/);
  });
});

describe("runbook", () => {
  it("the rollback re-creates 0073 revision 2's list_asset_leads exactly", () => {
    const rollback = block("rollback-0076");
    expect(rollback).toBeDefined();
    expect(rollback.slice(rollback.indexOf("create or replace function")).trim()).toBe(listFn(m0073).trim());
  });

  it("the preflight needs 0073's routines and 0074's helper, and tells 0073's body from 0076's", () => {
    const pre = block("preflight-0076");
    for (const fn of ["list_asset_leads", "asset_lead_can_review_document", "vault_document_disclosure"]) expect(pre).toContain(`('${fn}')`);
    expect(pre).toContain("p.prosrc like '%vault_document_disclosure(e.doc_id)%'");
    expect(listFn(m0073)).not.toContain("vault_document_disclosure(e.doc_id)"); // the marker cannot match 0073
    expect(listFn(migration)).toContain("vault_document_disclosure(e.doc_id)");
  });

  it("says plainly it is the Block 2 correction and separate from 0075", () => {
    expect(runbook).toMatch(/Block 2 correction/);
    expect(runbook).toMatch(/Separate from 0075/);
  });
});
