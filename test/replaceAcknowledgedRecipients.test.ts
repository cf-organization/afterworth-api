/**
 * REPLACE IS BOUND TO THE ACKNOWLEDGED WARNING (migration 0081) — what the SOURCE must say.
 *
 * The behaviour is executed by scripts/verifyReplaceAcknowledgedRecipients.mjs (a real database, two
 * sessions, eight mutants). This file pins the text an operator applies: its privileges, the order of its
 * steps, and that the copies of it agree.
 */
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const MIGRATIONS = readdirSync(new URL("../db/migrations", import.meta.url)).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const NAME = MIGRATIONS.find((f) => f.startsWith("0081_"));
const RAW = NAME ? read(`db/migrations/${NAME}`) : "";
/** Comments stripped; string literals kept — the sentinels this file looks for ARE string literals. */
const stripSqlComments = (src: string) => src.replace(/^\s*--.*$/gm, "").replace(/\s+--\s.*$/gm, "");
const SQL = stripSqlComments(RAW);
const bodyOf = (signatureStart: string) => {
  const from = SQL.indexOf(signatureStart);
  if (from < 0) return "";
  return SQL.slice(from, SQL.indexOf("$function$;", from));
};
const LOCKED = bodyOf("create or replace function public.replace_vault_document_locked(");

describe("0081 — the scan set", () => {
  it("the migration exists, is the newest, and survives comment stripping with its routines intact", () => {
    expect(NAME).toBe("0081_20261212_replace_acknowledged_recipients.sql");
    expect(MIGRATIONS[MIGRATIONS.length - 1]).toBe(NAME);
    expect(RAW.length).toBeGreaterThan(8000);
    expect(SQL.match(/create or replace function public\.\w+\(/g)).toHaveLength(5);
    expect(LOCKED.length).toBeGreaterThan(2500);
    // positive control: stripping removed comments and kept literals
    expect(RAW).toContain("★ THE INVARIANT");
    expect(SQL).not.toContain("★ THE INVARIANT");
    expect(SQL).toContain("'replace_recipients_changed'");
  });
});

describe("0081 — privileges", () => {
  it("every routine it CREATES is revoked from all four roles; only the two owner routines are granted, to authenticated", () => {
    for (const sig of [
      "public.replace_affected_user_ids(uuid)",
      "public.replace_vault_document_locked(uuid, text, boolean, integer, uuid[])",
      "public.replace_vault_document(uuid, text, integer, uuid[])",
      "public.vault_document_file_version(uuid)",
    ]) {
      expect(SQL.replace(/\s+/g, " ")).toContain(`revoke execute on function ${sig} from public, anon, authenticated, service_role;`);
    }
    const grants = [...SQL.matchAll(/grant\s+execute on function (public\.[\w]+\([^)]*\)) to ([\w, ]+);/g)].map((m) => `${m[1]} → ${m[2]}`);
    expect(grants).toEqual([
      "public.replace_vault_document(uuid, text, integer, uuid[]) → authenticated",
      "public.vault_document_file_version(uuid) → authenticated",
    ]);
  });
  it("it neither grants nor revokes anything on the two-argument form — an existing database keeps what it has", () => {
    expect(SQL).not.toMatch(/(grant|revoke)\s+[^;]*public\.replace_vault_document\(uuid, text\)/i);
    // positive control: the same pattern does see the four-argument statements
    expect(SQL).toMatch(/(grant|revoke)\s+[^;]*public\.replace_vault_document\(uuid, text, integer, uuid\[\]\)/i);
  });
  it("it changes no table, trigger or row", () => {
    expect(SQL).not.toMatch(/\b(create|alter|drop)\s+(table|trigger|policy|index)\b/i);
    expect(SQL.match(/\binsert into\b/gi)).toHaveLength(1);        // the queue row for the former object
    expect(SQL.match(/\bupdate public\.\w+/gi)).toEqual(["update public.documents"]);
  });
});

describe("0081 — both public forms run the one locked body", () => {
  it("the attested form passes the version and the list; the two-argument form passes neither", () => {
    expect(bodyOf("create or replace function public.replace_vault_document(\n  p_doc_id                uuid,\n  p_new_storage_path      text,\n  p_file_version"))
      .toContain("select public.replace_vault_document_locked(p_doc_id, p_new_storage_path, true, p_file_version, p_acknowledged_user_ids);");
    expect(bodyOf("create or replace function public.replace_vault_document(p_doc_id uuid, p_new_storage_path text)"))
      .toContain("select public.replace_vault_document_locked(p_doc_id, p_new_storage_path, false, null, null);");
  });
});

describe("0081 — the order of the locked body", () => {
  const at = (needle: string) => {
    const i = LOCKED.indexOf(needle);
    expect(i, `not found in the locked body: ${needle}`).toBeGreaterThan(-1);
    expect(LOCKED.indexOf(needle, i + 1), `found twice: ${needle}`).toBe(-1);
    return i;
  };
  it("owner check → document row → estate lock → owner check again → blocks → storage checks → acknowledgement → switch → queue → audit", () => {
    const order = [
      "if not public.is_estate_owner(v_estate) then",
      "for no key update;",
      "perform public.file_view_take_locks(v_estate);",
      "not public.is_estate_owner(v_estate_l)",
      "'blocked_active_claim'",
      "'blocked_legal_hold'",
      "'blocked_retention'",
      "'vault_path_mismatch'",
      "'replace_same_object'",
      "'vault_object_missing'",
      "'vault_too_large'",
      "'vault_mime_rejected'",
      "v_affected := public.replace_affected_user_ids(p_doc_id);",
      "'replace_file_version_changed'",
      "'replace_recipients_changed'",
      "'replace_update_required'",
      "update public.documents",
      "insert into public.storage_deletion_outbox",
      "perform public.write_audit('document.replaced'",
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
  it("the fixture would notice a reordering: the same check on a swapped list fails", () => {
    const swapped = [at("update public.documents"), at("'replace_recipients_changed'")];
    expect(swapped).not.toEqual([...swapped].sort((a, b) => a - b));
  });
  it("the people counted are everyone the replacement ends something for: live approvals and live instructions, by person", () => {
    const helper = bodyOf("create or replace function public.replace_affected_user_ids(");
    expect(helper).toMatch(/from public\.document_file_view_approvals a\s+where a\.document_id = p_doc_id and a\.ended_at is null/);
    expect(helper).toMatch(/from public\.document_file_view_instructions i\s+where i\.document_id = p_doc_id and i\.ended_at is null/);
    expect(helper).toMatch(/\bunion\b(?!\s+all)/);
  });
});

describe("0081 — the copies agree", () => {
  it("db/functions/replace_vault_document.sql holds the migration's routines verbatim", () => {
    const routines = RAW.slice(RAW.indexOf("-- ── replace_affected_user_ids(document)")).trimEnd();
    expect(routines.length).toBeGreaterThan(6000);
    expect(read("db/functions/replace_vault_document.sql")).toContain(routines);
  });
  it("the runbook carries exactly one preflight, postcheck and rollback block, and the rollback drops all four additions", () => {
    const doc = read("docs/replace-acknowledged-recipients.md");
    const blocks = [...doc.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]);
    for (const marker of ["preflight-0081", "postcheck-0081", "rollback-0081"]) {
      expect(blocks.filter((b) => b.startsWith(`-- ${marker}`)), marker).toHaveLength(1);
    }
    const rollback = blocks.find((b) => b.startsWith("-- rollback-0081")) ?? "";
    expect(rollback.match(/drop function if exists public\.\w+\([^)]*\);/g)).toHaveLength(4);
    expect(rollback).not.toContain("replace_vault_document_locked(p_doc_id");   // the restored body is the old one
    expect(rollback).not.toMatch(/drop function[^;]*public\.replace_vault_document\(uuid, text\);/);
  });
  it("CI runs the executed verification", () => {
    expect(read("package.json")).toContain('"verify:replace-acknowledged-recipients": "node scripts/verifyReplaceAcknowledgedRecipients.mjs"');
    expect(read(".github/workflows/ci.yml")).toContain("run: npm run verify:replace-acknowledged-recipients");
  });
});
