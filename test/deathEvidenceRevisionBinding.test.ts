/**
 * 0079 — a death-verification evidence receipt is bound to one immutable submitted file revision.
 *
 * Three layers here, none of them a database:
 *   1. the migration and the preflight, read as text (comments stripped before matching);
 *   2. lib/deathEvidence/evidenceFiles.ts with injected dependencies — every branch of both doors;
 *   3. the PRODUCTION wiring (lib/deathEvidence/wiring.ts), with only the network (`fetch`) and the SDK
 *      constructor replaced — so the real default's buckets, URLs, headers and attesting list are run.
 *
 * The database behaviour (binding, races, refusals, the review gate) is executed against Postgres and
 * real storage by scripts/verifyEvidenceRevisionBinding.mjs and scripts/demoEvidenceRevisionLocal.mjs.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  EVIDENCE_ATTESTING_ROUTINES, openDeathEvidenceFile, submitDeathEvidence, type EvidenceFileDeps,
} from "../lib/deathEvidence/evidenceFiles.js";

const MIGRATION = "db/migrations/0079_20261204_death_evidence_revision_binding.sql";
const PREFLIGHT = "db/verification/0079_death_evidence_revision_preflight.sql";
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
/** Comments out, string literals kept (the routine names and sentinels ARE literals). */
const code = (sql: string) => sql.replace(/--[^\n]*/g, "");

const CASE = "11111111-1111-4111-8111-111111111111";
const DOC = "33333333-3333-4333-8333-333333333333";
const SUB = "44444444-4444-4444-8444-444444444444";
const EV = "55555555-5555-4555-8555-555555555555";
const OPEN = "66666666-6666-4666-8666-666666666666";
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe("0079 artifacts", () => {
  it("scans real files (positive control)", () => {
    expect(code(read(MIGRATION)).length).toBeGreaterThan(5000);
    expect(code(read(PREFLIGHT)).length).toBeGreaterThan(500);
    expect(code(read(MIGRATION))).toMatch(/create unique index if not exists death_verification_evidence_case_revision_key/);
  });

  it("the identity is (case_id, document_id, file_version); the retired document-only identity is never created or claimed", () => {
    const m = code(read(MIGRATION));
    expect(m).toMatch(/on public\.death_verification_evidence \(case_id, document_id, file_version\)/);
    expect(m).toMatch(/on conflict \(case_id, document_id, file_version\) do nothing/);
    expect(m).not.toMatch(/death_verification_evidence_case_document_key/);
    expect(m).not.toMatch(/one_receipt_per_request_document/);           // the old contract string is never answered
    expect(m).toMatch(/'one_receipt_per_request_revision'/);
    // the matcher can say yes to the forbidden string when it is there (detection control)
    expect(code("select 'one_receipt_per_request_document'")).toMatch(/one_receipt_per_request_document/);
    // …and a comment that names it is not a violation (comment stripping works)
    expect(code("-- one_receipt_per_request_document")).not.toMatch(/one_receipt_per_request_document/);
  });

  it("history is not rewritten: no delete, no backfill, no rebinding of an existing receipt", () => {
    const m = code(read(MIGRATION));
    expect(m).not.toMatch(/delete\s+from\s+public\.death_verification_evidence/i);
    // The only UPDATE of the evidence table is the review routine's, which sets review fields only.
    const updates = [...m.matchAll(/update public\.death_verification_evidence\s+set ([^;]+);/g)].map((x) => x[1]);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatch(/^review_status = p_outcome, reviewed_by = v_uid, reviewed_at = now\(\), review_note = p_note/);
    expect(m).not.toMatch(/evidence_sha256\s*=\s*d\.sha256|from public\.documents[^;]*sha256/); // no digest borrowed from today's Vault row
    // New receipts must be bound; a binding cannot change afterwards.
    expect(m).toMatch(/raise exception 'evidence_must_bind'/);
    expect(m).toMatch(/raise exception 'evidence_binding_immutable'/);
  });

  it("the old revision-blind send refuses after its gates; acceptance requires verified bytes", () => {
    const m = code(read(MIGRATION));
    const attach = m.slice(m.indexOf("function public.attach_death_verification_evidence"), m.indexOf("function public.death_evidence_attach_contract"));
    expect(attach.indexOf("death_evidence_gate")).toBeGreaterThan(0);
    expect(attach.indexOf("client_update_required")).toBeGreaterThan(attach.indexOf("death_evidence_gate"));
    expect(attach).not.toMatch(/insert into/);
    const review = m.slice(m.indexOf("function public.admin_review_death_evidence"));
    expect(review).toMatch(/evidence_file_unbound/);
    expect(review).toMatch(/evidence_file_not_verified/);
    // the replay of an outcome already recorded comes BEFORE the file checks — history is returned, not re-judged
    expect(review.indexOf("return v_status; -- idempotent replay")).toBeLessThan(review.indexOf("evidence_file_unbound"));
  });

  it("the attesting routines are service-only and the caller-run ones are not callable by the service role", () => {
    const m = code(read(MIGRATION));
    for (const fn of EVIDENCE_ATTESTING_ROUTINES) {
      expect(m).toMatch(new RegExp(`revoke execute on function public\\.${fn}\\([^)]*\\) from public, anon, authenticated;`));
      expect(m).toMatch(new RegExp(`grant  execute on function public\\.${fn}\\([^)]*\\) to service_role;`));
    }
    for (const fn of ["begin_death_evidence_submission", "admin_authorize_death_evidence_file", "death_evidence_current_revision"]) {
      expect(m).toMatch(new RegExp(`revoke execute on function public\\.${fn}\\([^)]*\\) from public, anon, service_role;`));
    }
  });

  it("the preflight is read-only by construction and reports unbound receipts as unknown, never inferred", () => {
    const p = code(read(PREFLIGHT));
    expect(p.trim().startsWith("begin transaction read only;")).toBe(true);
    expect(p.trim().endsWith("rollback;")).toBe(true);
    expect(p).not.toMatch(/\b(insert|update|delete|alter|create|drop|truncate|grant|revoke)\b/i);
    expect(p).toMatch(/unbound_unknown_revision/);
    expect(p).not.toMatch(/public\.documents/);                      // it never looks at today's Vault file
  });
});

// ── the two doors, with injected dependencies ──────────────────────────────────────────────────────

const A = new TextEncoder().encode("%PDF-1.4 synthetic A");
const stream = (b: Uint8Array) => ({ declaredLength: b.byteLength, body: new Blob([b]).stream() as ReadableStream<Uint8Array> });

function fakeDeps(over: Partial<{ rpc: Record<string, unknown>; service: Record<string, unknown>; vault: Uint8Array | null; copy: Uint8Array | null; put: boolean }> = {}) {
  const calls = { rpc: [] as string[], service: [] as { fn: string; args: Record<string, unknown> }[], put: [] as string[], removed: [] as string[], vaultReads: 0 };
  const deps: EvidenceFileDeps = {
    rpc: async (fn, args) => { calls.rpc.push(fn); void args; return (over.rpc?.[fn] as never) ?? { data: null, error: { code: "XX000", message: "unscripted" } }; },
    serviceRpc: async (fn, args) => { calls.service.push({ fn, args }); return (over.service?.[fn] as never) ?? { data: null, error: { code: "XX000", message: "unscripted" } }; },
    openVaultObject: async () => { calls.vaultReads++; return over.vault === null ? null : stream(over.vault ?? A); },
    openEvidenceObject: async () => (over.copy === null ? null : stream(over.copy ?? A)),
    putEvidenceObject: async (name) => { calls.put.push(name); return over.put ?? true; },
    removeEvidenceObject: async (name) => { calls.removed.push(name); return true; },
    sha256Hex: async (b) => sha(b),
    readTimeoutMs: 2000,
  };
  return { deps, calls };
}
const begun = (extra: Record<string, unknown> = {}) => ({
  data: [{ existing_evidence_id: null, submission_id: SUB, source_path: `estates/x/vault/${DOC}.pdf`, source_size_bytes: A.byteLength,
           mime_type: "application/pdf", evidence_object: `cases/${CASE}/${SUB}`, max_upload_bytes: 1_000_000, ...extra }],
  error: null,
});
const input = { caseId: CASE, documentId: DOC, fileVersion: 1 };

describe("submitDeathEvidence", () => {
  it("an existing receipt for exactly this revision is returned; nothing is read, copied or attested", async () => {
    const { deps, calls } = fakeDeps({ rpc: { begin_death_evidence_submission: { data: [{ existing_evidence_id: EV }], error: null } } });
    const res = await submitDeathEvidence(deps, input);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "existing", evidenceId: EV, fileVersion: 1 });
    expect([calls.vaultReads, calls.put.length, calls.service.length]).toEqual([0, 0, 0]);
  });

  it.each([["case_not_open"], ["doc_not_in_estate"], ["evidence_file_changed"], ["invalid_file_version"]])("refusal %s passes through by name, nothing read", async (s) => {
    const { deps, calls } = fakeDeps({ rpc: { begin_death_evidence_submission: { data: null, error: { code: "P0001", message: s } } } });
    const res = await submitDeathEvidence(deps, input);
    expect([res.status, (await res.json()).error, calls.vaultReads]).toEqual([409, s, 0]);
  });

  it("a stranger gets the generic refusal", async () => {
    const { deps } = fakeDeps({ rpc: { begin_death_evidence_submission: { data: null, error: { code: "42501", message: "not_authorized" } } } });
    expect((await submitDeathEvidence(deps, input)).status).toBe(403);
  });

  it("bound: the digest of the bytes READ is attested, and the receipt is returned", async () => {
    const { deps, calls } = fakeDeps({ rpc: { begin_death_evidence_submission: begun() }, service: { complete_death_evidence_submission: { data: [{ outcome: "bound", evidence_id: EV }], error: null } } });
    const res = await submitDeathEvidence(deps, input);
    expect(res.status).toBe(201);
    expect(calls.put).toEqual([`cases/${CASE}/${SUB}`]);
    expect(calls.service[0].args).toEqual({ p_submission: SUB, p_evidence_object: `cases/${CASE}/${SUB}`, p_sha256: sha(A), p_size_bytes: A.byteLength });
    expect(calls.removed).toEqual([]);
  });

  it("joined (a concurrent send of the same revision won): the other receipt is returned; this copy is LEFT for the gated sweep", async () => {
    const { deps, calls } = fakeDeps({ rpc: { begin_death_evidence_submission: begun() }, service: { complete_death_evidence_submission: { data: [{ outcome: "joined", evidence_id: EV }], error: null } } });
    const res = await submitDeathEvidence(deps, input);
    expect([res.status, (await res.json()).result]).toEqual([200, "existing"]);
    expect(calls.removed).toEqual([]);
  });

  it("file_changed (the owner replaced it mid-send): refused by name, never bound to the new file; the copy is LEFT for the gated sweep", async () => {
    const { deps, calls } = fakeDeps({ rpc: { begin_death_evidence_submission: begun() }, service: { complete_death_evidence_submission: { data: [{ outcome: "file_changed", evidence_id: null }], error: null } } });
    const res = await submitDeathEvidence(deps, input);
    expect([res.status, (await res.json()).error]).toEqual([409, "evidence_file_changed"]);
    expect(calls.removed).toEqual([]);
  });

  // A deletion pause (or a database without the 0070 gate) must hold for a send too. The send path never
  // removes: whatever complete answers, whatever goes wrong before it, no remover is called.
  it.each([
    ["bound", { data: [{ outcome: "bound", evidence_id: EV }], error: null }],
    ["joined", { data: [{ outcome: "joined", evidence_id: EV }], error: null }],
    ["file_changed", { data: [{ outcome: "file_changed", evidence_id: null }], error: null }],
    ["case_not_open", { data: [{ outcome: "case_not_open", evidence_id: null }], error: null }],
    ["not_authorized", { data: [{ outcome: "not_authorized", evidence_id: null }], error: null }],
    ["invalid", { data: [{ outcome: "invalid", evidence_id: null }], error: null }],
    ["no outcome", { data: [], error: null }],
    ["unanswered", { data: null, error: { code: "57014", message: "timeout" } }],
  ])("complete answers %s: the send removes nothing", async (_label, completed) => {
    const { deps, calls } = fakeDeps({ rpc: { begin_death_evidence_submission: begun() }, service: { complete_death_evidence_submission: completed } });
    await submitDeathEvidence(deps, input);
    expect(calls.put).toEqual([`cases/${CASE}/${SUB}`]);              // positive control: a copy WAS written
    expect(calls.removed).toEqual([]);
  });

  it("a failed copy write is abandoned, and nothing is removed", async () => {
    const { deps, calls } = fakeDeps({ rpc: { begin_death_evidence_submission: begun() }, put: false, service: { abandon_death_evidence_submission: { data: true, error: null } } });
    expect((await submitDeathEvidence(deps, input)).status).toBe(502);
    expect([calls.put.length, calls.removed.length]).toEqual([1, 0]);
  });

  it("an unreadable Vault object closes the attempt and copies nothing", async () => {
    const { deps, calls } = fakeDeps({ rpc: { begin_death_evidence_submission: begun() }, vault: null, service: { abandon_death_evidence_submission: { data: true, error: null } } });
    const res = await submitDeathEvidence(deps, input);
    expect([res.status, (await res.json()).error]).toEqual([409, "evidence_file_unreadable"]);
    expect(calls.put).toEqual([]);
    expect(calls.service.map((c) => c.fn)).toEqual(["abandon_death_evidence_submission"]);
  });

  it("stored bytes larger than the recorded size are refused (bounded read), never hashed as the revision", async () => {
    const { deps, calls } = fakeDeps({ rpc: { begin_death_evidence_submission: begun({ source_size_bytes: A.byteLength - 1 }) }, service: { abandon_death_evidence_submission: { data: true, error: null } } });
    expect((await submitDeathEvidence(deps, input)).status).toBe(409);
    expect(calls.put).toEqual([]);
  });

  it("an unanswered attestation keeps the copy (it may be bound) and says upstream_error — the app checks the request", async () => {
    const { deps, calls } = fakeDeps({ rpc: { begin_death_evidence_submission: begun() }, service: { complete_death_evidence_submission: { data: null, error: { code: "57014", message: "timeout" } } } });
    expect((await submitDeathEvidence(deps, input)).status).toBe(502);
    expect(calls.removed).toEqual([]);
  });
});

describe("openDeathEvidenceFile", () => {
  const authorized = { data: [{ open_id: OPEN, evidence_object: `cases/${CASE}/${SUB}`, evidence_sha256: sha(A), evidence_size_bytes: A.byteLength, evidence_mime_type: "application/pdf", max_upload_bytes: 1_000_000 }], error: null };

  it("verified: the database decides from the observed digest, and only then are the bytes sent", async () => {
    const { deps, calls } = fakeDeps({ rpc: { admin_authorize_death_evidence_file: authorized }, service: { complete_death_evidence_file_open: { data: "verified", error: null } } });
    const res = await openDeathEvidenceFile(deps, EV);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(A);
    expect(res.headers.get("X-Evidence-Sha256")).toBe(sha(A));
    expect(calls.service[0].args).toEqual({ p_open: OPEN, p_observed_sha256: sha(A), p_observed_size: A.byteLength });
  });

  it("mismatch: no bytes, a reason", async () => {
    const B = new TextEncoder().encode("%PDF-1.4 tampered");
    const { deps } = fakeDeps({ rpc: { admin_authorize_death_evidence_file: authorized }, copy: B, service: { complete_death_evidence_file_open: { data: "mismatch", error: null } } });
    const res = await openDeathEvidenceFile(deps, EV);
    const body = await res.json();
    expect([res.status, body.error]).toEqual([409, "evidence_file_mismatch"]);
    expect(body.reason).toMatch(/cannot be accepted/);
  });

  it("missing: reported with no digest and no size, so the database records 'missing'", async () => {
    const { deps, calls } = fakeDeps({ rpc: { admin_authorize_death_evidence_file: authorized }, copy: null, service: { complete_death_evidence_file_open: { data: "missing", error: null } } });
    const res = await openDeathEvidenceFile(deps, EV);
    expect([res.status, (await res.json()).error]).toEqual([409, "evidence_file_missing"]);
    expect(calls.service[0].args).toEqual({ p_open: OPEN, p_observed_sha256: null, p_observed_size: null });
  });

  it("an unbound historical receipt: 409 with the reason; no storage is touched", async () => {
    const { deps, calls } = fakeDeps({ rpc: { admin_authorize_death_evidence_file: { data: null, error: { code: "P0001", message: "evidence_file_unbound" } } } });
    const res = await openDeathEvidenceFile(deps, EV);
    expect([res.status, (await res.json()).error]).toEqual([409, "evidence_file_unbound"]);
    expect(calls.service).toEqual([]);
  });

  it.each([["mfa_required"], ["stale_token_reauth_required"], ["admin_required"]])("the admin gate's %s is passed to the console", async (s) => {
    const { deps } = fakeDeps({ rpc: { admin_authorize_death_evidence_file: { data: null, error: { code: "42501", message: s } } } });
    const res = await openDeathEvidenceFile(deps, EV);
    expect([res.status, (await res.json()).error]).toEqual([403, s]);
  });

  it("a check the database did not record sends no bytes", async () => {
    const { deps } = fakeDeps({ rpc: { admin_authorize_death_evidence_file: authorized }, service: { complete_death_evidence_file_open: { data: null, error: { code: "08006", message: "lost" } } } });
    expect((await openDeathEvidenceFile(deps, EV)).status).toBe(502);
  });
});

// ── the PRODUCTION wiring, run for real with only fetch and the SDK constructor replaced ──────────────

const net = vi.hoisted(() => ({ calls: [] as { url: string; method: string; headers: Record<string, string> }[], serviceRpcs: [] as string[] }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ rpc: async (fn: string) => { net.serviceRpcs.push(fn); return { data: "verified", error: null }; } }),
}));
vi.mock("../lib/auth.js", () => ({
  getAuthedSupabaseClient: () => ({ rpc: async () => ({ data: null, error: null }) }),
}));

describe("productionEvidenceFileDeps (the real default)", () => {
  beforeEach(() => {
    net.calls.length = 0; net.serviceRpcs.length = 0;
    process.env.SUPABASE_URL = "https://synthetic.invalid/";
    process.env.SUPABASE_SECRET_KEY = "synthetic-service-key";
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      net.calls.push({ url, method: String(init.method), headers: init.headers as Record<string, string> });
      return new Response(A, { status: 200, headers: { "content-length": String(A.byteLength) } });
    });
  });

  it("reads the Vault from `documents` and the copy from `death-evidence`, writes copies without upsert", async () => {
    const { productionEvidenceFileDeps } = await import("../lib/deathEvidence/wiring.js");
    const d = productionEvidenceFileDeps("synthetic.jwt");
    const sig = new AbortController().signal;
    await d.openVaultObject("estates/e/vault/d.pdf", sig);
    await d.openEvidenceObject(`cases/${CASE}/${SUB}`, sig);
    expect(await d.putEvidenceObject(`cases/${CASE}/${SUB}`, A, "application/pdf")).toBe(true);
    expect(net.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://synthetic.invalid/storage/v1/object/documents/estates/e/vault/d.pdf",
      `GET https://synthetic.invalid/storage/v1/object/death-evidence/cases/${CASE}/${SUB}`,
      `POST https://synthetic.invalid/storage/v1/object/death-evidence/cases/${CASE}/${SUB}`,
    ]);
    expect(net.calls[2].headers["x-upsert"]).toBe("false");
    expect(await d.sha256Hex(A)).toBe(sha(A)); // the real digest, against node's
  });

  it("the service connection calls only the attesting routines", async () => {
    const { productionEvidenceFileDeps } = await import("../lib/deathEvidence/wiring.js");
    const d = productionEvidenceFileDeps("synthetic.jwt");
    const refused = await d.serviceRpc("admin_review_death_evidence" as never, {});
    expect(refused.error?.message).toBe("not_an_attesting_routine");
    await d.serviceRpc("complete_death_evidence_file_open", {});
    expect(net.serviceRpcs).toEqual(["complete_death_evidence_file_open"]);   // positive control: the list admits its own
  });

  it("both routes select the production wiring (composition root)", () => {
    for (const p of ["api/vault/grants/[action].ts", "api/claims/[action].ts"]) {
      const src = read(p).replace(/\/\/[^\n]*/g, "");
      expect(src).toMatch(/productionEvidenceFileDeps\(user\.jwt\)/);
    }
    const reg = read("lib/rateLimit.ts");
    expect(reg).toMatch(/^\s*vault_grants_submit_death_evidence:\s*\{/m);
    expect(reg).toMatch(/^\s*claims_view_death_evidence:\s*\{/m);
    expect(reg).toMatch(/^\s*claims_sweep_death_evidence_orphans:\s*\{/m);
    expect(reg).toMatch(/^\s*claims_purge_death_evidence_case:\s*\{/m);
    const actions = (read("api/claims/[action].ts").match(/const ACTIONS = new Set\(\[([\s\S]*?)\]\);/) ?? [])[1] ?? "";
    expect(actions.length).toBeGreaterThan(0); // the scanner found the set before asserting its members
    for (const a of ["view_death_evidence", "sweep_death_evidence_orphans", "purge_death_evidence_case"]) expect(actions).toContain(`"${a}"`);
  });
});

// ── the only remover call is behind the gate ───────────────────────────────────────────────────────
describe("evidence copies are removed in exactly one place, after the gate released them", () => {
  /** Comments out (block and line), so documentation cannot satisfy or break the rule. */
  const tsCode = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const CALL = /\bremoveEvidenceObject\s*\(/g;
  const files = ["lib/deathEvidence/evidenceFiles.ts", "lib/deathEvidence/evidenceRemoval.ts", "lib/deathEvidence/wiring.ts", "api/claims/[action].ts", "api/vault/grants/[action].ts"];
  const sites = () => files.flatMap((f) => [...tsCode(read(f)).matchAll(CALL)].map(() => f));

  it("the scan set exists and is nonempty", () => {
    for (const f of files) expect(read(f).length).toBeGreaterThan(100);
  });
  it("positive control: the matcher sees a call, in code, and ignores one in a comment", () => {
    expect([...tsCode("await deps.removeEvidenceObject(name);").matchAll(CALL)]).toHaveLength(1);
    expect([...tsCode("// deps.removeEvidenceObject(name)\n/* removeEvidenceObject(x) */").matchAll(CALL)]).toHaveLength(0);
  });
  it("exactly one call site, in evidenceRemoval.ts, after `removable !== true` is skipped", () => {
    expect(sites()).toEqual(["lib/deathEvidence/evidenceRemoval.ts"]);
    expect(sites()).toEqual(sites());                                // stateless: same answer twice
    const body = tsCode(read("lib/deathEvidence/evidenceRemoval.ts"));
    const gate = body.indexOf('"authorize_death_evidence_removal"'), skip = body.indexOf("row.removable !== true"), call = body.search(CALL);
    expect(gate).toBeGreaterThan(0);
    expect(skip).toBeGreaterThan(gate);
    expect(call).toBeGreaterThan(skip);
  });
});

describe("0079 does not need 0070", () => {
  it("the pause test never asks about a privilege on a routine that may not exist", () => {
    const m = code(read(MIGRATION));
    const fn = m.slice(m.indexOf("create or replace function public.death_evidence_removal_paused()"));
    const body = fn.slice(fn.indexOf("as $function$") + "as $function$".length, fn.indexOf("$function$;"));
    expect(body.length).toBeGreaterThan(40);                         // the body was found
    expect(body).toMatch(/case when to_regprocedure\('public\.authorize_storage_removal\(text\[\]\)'\) is null then true/);
    expect(body).not.toMatch(/\bor\b/i);
    // the oid form only: a TEXT signature as the second argument raises when the routine is absent
    expect(body).not.toMatch(/has_function_privilege\(\s*'[^']*'\s*,\s*'public\.authorize_storage_removal/);
    expect(body).toMatch(/has_function_privilege\(\s*'service_role'\s*,\s*to_regprocedure\(/);
  });
  it("0079 grants, revokes or calls nothing on any 0070 object", () => {
    const m = code(read(MIGRATION));
    for (const o of ["storage_orphan_claims", "storage_removal_authorizations", "select_storage_purge_batch", "authorize_owner_purge",
                     "claim_orphan_storage_objects", "record_storage_purge_outcome", "authorize_purge", "list_orphan_storage_objects", "storage_deletion_outbox"]) {
      expect(m.includes(o), o).toBe(false);
    }
    expect([...m.matchAll(/authorize_storage_removal/g)]).toHaveLength(2);  // the two to_regprocedure probes, and nothing else
  });
});

