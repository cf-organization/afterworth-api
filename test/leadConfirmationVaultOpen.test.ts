/**
 * A LEAD IS CONFIRMED ONLY ON EVIDENCE THE EXECUTOR CAN OPEN THROUGH THE VAULT (migration 0082) —
 * static pins on the source. What the rule DOES is proven by execution in
 * scripts/verifyLeadConfirmationVaultOpen.mjs; this file holds text to text.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const NAME = "0082_20261223_lead_confirmation_requires_vault_open.sql";
const migration = read(`db/migrations/${NAME}`);
const m0073 = read("db/migrations/0073_20261202_asset_leads.sql");
const m0076 = read("db/migrations/0076_20261203_lead_evidence_title.sql");
/** SQL with `--` comments removed, so a rule cannot be satisfied or broken by prose. */
const code = (sql: string) => sql.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");
const flat = (sql: string) => code(sql).replace(/\s+/g, " ");
const bodyOf = (sql: string, fn: string) => {
  const c = code(sql);
  const start = c.indexOf(`create or replace function public.${fn}(`);
  expect(start, fn).toBeGreaterThan(-1);
  return c.slice(start, c.indexOf("$function$;", start)).replace(/\s+/g, " ");
};

describe("migration 0082", () => {
  it("is the only 0082, the highest-numbered migration, and re-creates the review helper and nothing else", () => {
    const files = readdirSync(new URL("../db/migrations", import.meta.url)).filter((f) => /^\d{4}_/.test(f)).sort();
    expect(files.filter((f) => f.startsWith("0082_"))).toEqual([NAME]);
    expect(files[files.length - 1]).toBe(NAME);
    const sql = code(migration);
    expect([...sql.matchAll(/create\s+(or\s+replace\s+)?function\s+public\.([a-z_]+)\(/g)].map((m) => m[2])).toEqual(["asset_lead_can_review_document"]);
    expect(sql).not.toMatch(/create\s+table|alter\s+table|create\s+policy|drop\s+|\bgrant\s|storage\./i);
  });

  it("★ the helper is the Vault's own file-open decision for that person and document, with the estate check kept and no other case", () => {
    const helper = bodyOf(migration, "asset_lead_can_review_document");
    expect(helper).toContain("select exists ( select 1 from public.documents d where d.id = p_doc and d.estate_id = p_estate and p_user is not null and exists (select 1 from public.file_open_resolve(p_user, d.id)));");
    const inside = helper.slice(helper.indexOf("$function$"));
    expect(inside).not.toMatch(/\bor\b|claim-evidence|owner_id|can_access_document|is_estate_executor/);
    // Pure: it asks the resolver, never the routine that records an open, and writes nothing.
    expect(inside).not.toMatch(/authorize_document_file_open|release_document_file_open|document_file_open_attempts|\b(insert|update|delete)\b|write_audit/);
    // Positive control: 0073's helper DID hold the removed case, so the searches above can find one.
    expect(bodyOf(m0073, "asset_lead_can_review_document")).toMatch(/claim-evidence/);
  });

  it("keeps the helper's signature, language, security and privileges exactly as 0073 declared them", () => {
    const head = (sql: string) => { const b = bodyOf(sql, "asset_lead_can_review_document"); return b.slice(0, b.indexOf("$function$")); };
    expect(head(migration)).toBe(head(m0073));
    const REVOKE = "revoke execute on function public.asset_lead_can_review_document(uuid, uuid, uuid) from public, anon, authenticated, service_role;";
    expect(flat(migration)).toContain(REVOKE);
    expect(flat(m0073)).toContain(REVOKE);
  });

  it("refuses before changing anything when 0072 or 0073 is missing", () => {
    const sql = flat(migration);
    const guard = sql.indexOf("do $guard$"), create = sql.indexOf("create or replace function");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(create);
    for (const fn of ["asset_lead_can_review_document", "file_open_resolve", "list_asset_leads", "verify_asset_lead"]) expect(sql.slice(guard, create)).toContain(`('${fn}')`);
    expect(sql.slice(guard, create)).toContain("raise exception '0082_prerequisite_missing");
  });
});

describe("the two readers of the helper are the installed ones, unchanged", () => {
  it("★ the lead list (0076) reports the helper's answer as `reviewable`", () => {
    expect(bodyOf(m0076, "list_asset_leads")).toContain("'reviewable', public.asset_lead_can_review_document(e.doc_id, l.estate_id, v_uid))");
  });

  it("★ confirmation (0073) asks the helper for EVERY selected document, under 0072's estate lock, before it writes anything", () => {
    const v = bodyOf(m0073, "verify_asset_lead");
    const lock = v.indexOf("perform public.file_view_take_locks(v_estate);");
    const ask = v.indexOf("or not public.asset_lead_can_review_document(sel.doc_id, v_estate, v_uid)) then raise exception 'evidence_not_reviewable' using errcode = 'P0001'; end if;");
    const write = v.indexOf("insert into public.estate_assets");
    expect(lock).toBeGreaterThan(-1);
    expect(ask).toBeGreaterThan(lock);
    expect(write).toBeGreaterThan(ask);
    expect(v.slice(lock, ask)).toContain("select 1 from unnest(v_selected) as sel(doc_id)");
  });

  it("no migration after 0073 re-creates verify_asset_lead, and none after 0076 re-creates list_asset_leads", () => {
    const files = readdirSync(new URL("../db/migrations", import.meta.url)).filter((f) => /^\d{4}_/.test(f)).sort();
    const defining = (fn: string) => files.filter((f) => new RegExp(`create\\s+(or\\s+replace\\s+)?function\\s+public\\.${fn}\\(`).test(code(read(`db/migrations/${f}`)))).map((f) => f.slice(0, 4));
    expect(defining("verify_asset_lead")).toEqual(["0073"]);
    expect(defining("list_asset_leads")).toEqual(["0073", "0076"]);
    expect(defining("asset_lead_can_review_document")).toEqual(["0073", "0082"]);
  });
});

describe("wiring", () => {
  it("the verification is a package script and a CI step", () => {
    expect(JSON.parse(read("package.json")).scripts["verify:lead-confirmation-vault-open"]).toBe("node scripts/verifyLeadConfirmationVaultOpen.mjs");
    expect(read(".github/workflows/ci.yml")).toMatch(/run: npm run verify:lead-confirmation-vault-open/);
  });
  it("the verifier refuses to be pointed at a real database, exits 2 without Docker, and builds from every migration", () => {
    const v = read("scripts/verifyLeadConfirmationVaultOpen.mjs");
    expect(v).toMatch(/'--database-url'/);
    expect(v).toMatch(/process\.exit\(2\)/);
    expect(v).not.toMatch(/dotenv|SUPABASE_|process\.env\./);
    expect(v).toContain("const NEED = ['0072', '0073', '0074', '0076', '0078', '0080', '0082'];");
  });
});
