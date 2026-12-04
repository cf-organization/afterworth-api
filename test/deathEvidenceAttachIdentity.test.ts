/**
 * 0079 · one receipt per death-verification request and document — the STATIC half.
 *
 * Behaviour is proven against real Postgres: the repeat, the attribution, the refused callers and the
 * contract in `db/tests/death_verification_authorization.sql`; two concurrent connections in
 * `scripts/verifyEvidenceAttachConcurrency.mjs`. This file pins what those cannot see: that the pasted
 * artifacts say the same thing as the source, and that nothing here deletes or rewrites evidence.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");
const MIGRATION = "db/migrations/0079_20261204_death_evidence_attach_identity.sql";
const SOURCE = "db/functions/death_verification.sql";
const PREFLIGHT = "db/verification/0079_death_evidence_duplicate_preflight.sql";
const BUNDLE = "db/bundles/death_verification_bundle.sql";

/** Comments out, strings kept: a raise message is code; prose that quotes a statement is not. */
const stripComments = (s: string) => s.replace(/--[^\n]*/g, "");

function block(src: string, start: string, end: string): string {
  const i = src.indexOf(start);
  expect(i, `${start} is present`).toBeGreaterThanOrEqual(0);
  const j = src.indexOf(end, i);
  expect(j, `${end} follows ${start}`).toBeGreaterThan(i);
  return src.slice(i, j + end.length);
}
const ATTACH = ["create or replace function public.attach_death_verification_evidence",
  "grant  execute on function public.attach_death_verification_evidence(uuid, uuid) to authenticated;"] as const;
const CONTRACT = ["create or replace function public.death_evidence_attach_contract",
  "grant  execute on function public.death_evidence_attach_contract() to authenticated;"] as const;

describe("0079 artifacts", () => {
  it("scans real files (positive control)", () => {
    for (const f of [MIGRATION, SOURCE, PREFLIGHT, BUNDLE]) expect(read(f).length).toBeGreaterThan(200);
  });

  it("the migration's routines are byte-identical to the source of truth", () => {
    const src = read(SOURCE);
    const mig = read(MIGRATION);
    expect(block(mig, ...ATTACH)).toBe(block(src, ...ATTACH));
    expect(block(mig, ...CONTRACT)).toBe(block(src, ...CONTRACT));
  });

  it("the attach routine resolves a repeat to the existing receipt, and audits only a real insert", () => {
    const body = stripComments(block(read(SOURCE), ...ATTACH));
    expect(body).toContain("on conflict (case_id, document_id) do nothing");
    // Every gate runs before the insert-or-lookup.
    const insertAt = body.indexOf("insert into public.death_verification_evidence");
    for (const gate of ["'auth_required'", "public.is_estate_executor(v_estate, v_uid)", "'case_not_open'", "'doc_not_in_estate'"]) {
      const at = body.indexOf(gate);
      expect(at, gate).toBeGreaterThanOrEqual(0);
      expect(at, `${gate} precedes the insert`).toBeLessThan(insertAt);
    }
    // The audit event is reachable only past the early return for an existing receipt.
    const earlyReturn = body.indexOf("return v_evidence;");
    const audit = body.indexOf("public.write_audit(");
    expect(earlyReturn).toBeGreaterThan(insertAt);
    expect(audit).toBeGreaterThan(earlyReturn);
  });

  it("the identity is exactly (case_id, document_id), refused over historical duplicates first", () => {
    const mig = stripComments(read(MIGRATION));
    const guard = mig.indexOf("0079_duplicate_evidence");
    const index = mig.indexOf(
      "create unique index if not exists death_verification_evidence_case_document_key\n  on public.death_verification_evidence (case_id, document_id);"
    );
    expect(guard).toBeGreaterThan(0);
    expect(index).toBeGreaterThan(guard);
  });

  it("neither the migration nor the preflight deletes or rewrites evidence", () => {
    for (const f of [MIGRATION, PREFLIGHT]) {
      const code = stripComments(read(f)).toLowerCase();
      expect(code, f).not.toMatch(/delete\s+from\s+public\.death_verification_evidence/);
      expect(code, f).not.toMatch(/update\s+public\.death_verification_evidence/);
      expect(code, f).not.toMatch(/truncate/);
    }
  });

  it("the preflight is read-only by construction", () => {
    const code = stripComments(read(PREFLIGHT)).trim().toLowerCase();
    expect(code.startsWith("begin transaction read only;")).toBe(true);
    expect(code.endsWith("rollback;")).toBe(true);
    expect(code).not.toMatch(/\b(insert|update|delete|alter|drop|create)\b/);
  });

  it("the paste-ready bundle carries the index, the guard and both routines", () => {
    const b = read(BUNDLE);
    expect(b).toContain("create unique index if not exists death_verification_evidence_case_document_key");
    expect(b).toContain("0079_duplicate_evidence");
    expect(b).toContain(block(read(SOURCE), ...ATTACH));
    expect(b).toContain("create or replace function public.death_evidence_attach_contract");
  });

  it("the open replacement question stays stated until it is decided (do not drop it silently)", () => {
    // A receipt names the document, not its bytes; a replace carries an earlier review outcome to new
    // bytes (scripts/verifyEvidenceReplacement.mjs). Removing this marker is a product decision.
    const mig = read(MIGRATION);
    expect(mig).toContain("OPEN PRODUCT QUESTION — NOT DECIDED BY THIS FILE, AND NOT FOR ROLLOUT UNTIL IT IS.");
    expect(read("docs/death-evidence-attach-identity.md")).toContain("Not for rollout until the replacement question below is decided.");
    expect(fs.existsSync(path.join(ROOT, "scripts/verifyEvidenceReplacement.mjs"))).toBe(true);
  });
});
