/**
 * AFTER-RELEASE FILE VIEW (migration 0078) — the API half.
 *
 * The database half (who may instruct, when it takes effect, what ends it) is EXECUTED against a real
 * Postgres by scripts/verifyAfterReleaseFileView.mjs. This file proves what only the API can do: that
 * the route streams the APPROVED bytes for an instruction opener and nothing else, with storage mocked.
 *
 * ★ Storage is mocked here (global fetch). Real bytes from a real bucket need a hosted run; nothing in
 *   this file is evidence about one.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ATTESTING_ROUTINES } from "../lib/vault/fileViewing.js";

const DOC = "11111111-1111-4111-8111-111111111111";
const GRANT = "33333333-3333-4333-8333-333333333333";
const ESTATE = "55555555-5555-4555-8555-555555555555";
const PERSON = "66666666-6666-4666-8666-666666666666";
const INSTRUCTION = "77777777-7777-4777-8777-777777777772";
const ATTEMPT = "88888888-8888-4888-8888-888888888882";
const REF = "99999999-9999-4999-8999-999999999992";
const V1_PATH = `estates/${ESTATE}/vault/${DOC}.pdf`;
const V2_PATH = `estates/${ESTATE}/vault/${DOC}-v2.pdf`;
const V1 = new TextEncoder().encode("%PDF-1.7 approved version one - synthetic bytes");
const V2 = new TextEncoder().encode("%PDF-1.7 replacement version TWO - different synthetic bytes");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const BINDING = { estateId: ESTATE, documentId: DOC, granteeUserId: PERSON, grantId: GRANT, fileVersion: 1 };

const r = vi.hoisted(() => ({
  rpcs: [] as { fn: string; args: Record<string, unknown> }[],
  serviceRpcs: [] as { fn: string; args: Record<string, unknown> }[],
  answers: {} as Record<string, { data: unknown; error: { code: string; message: string } | null }>,
  /** What the (mocked) bucket holds, by object path. */
  bucket: new Map<string, Uint8Array>(),
  reads: [] as string[],
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => { r.serviceRpcs.push({ fn, args }); return r.answers[fn] ?? { data: null, error: { code: "P0001", message: "file_view_confirmation_invalid" } }; },
    from: () => { throw new Error("no table access"); },
  }),
}));
vi.mock("../lib/auth.js", () => {
  class AuthError extends Error { kind = "invalid" as const; }
  return {
    AuthError,
    verifyJwt: async () => ({ jwt: "synthetic.jwt", userId: PERSON }),
    getAuthedSupabaseClient: () => ({
      rpc: async (fn: string, args: Record<string, unknown>) => { r.rpcs.push({ fn, args }); return r.answers[fn] ?? { data: null, error: { code: "P0002", message: "file_not_available" } }; },
      from: () => { throw new Error("no table access"); },
    }),
  };
});
vi.mock("../lib/rateLimit.js", () => ({ enforce: async () => null }));
import { POST } from "../api/vault/grants/[action].js";

const post = (action: string, body: unknown) =>
  POST(new Request(`https://synthetic.invalid/api/vault/grants/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));

/** The storage endpoint, mocked at the network boundary: the route's own `openObject` runs unchanged. */
const storageFetch = async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  const m = /\/storage\/v1\/object\/documents\/(.+)$/.exec(url);
  if (!m) throw new Error(`unexpected fetch: ${url}`);
  const path = m[1].split("/").map(decodeURIComponent).join("/");
  r.reads.push(path);
  const bytes = r.bucket.get(path);
  if (!bytes) return new Response(null, { status: 404 });
  return new Response(new Blob([bytes as BlobPart]).stream(), { status: 200, headers: { "Content-Length": String(bytes.byteLength) } });
};

/** What `authorize_document_file_open` answers for an instruction opener (0078's shape). */
const instructionRow = (over: Record<string, unknown> = {}) => ({
  opener: "instruction", storage_path: V1_PATH, mime_type: "application/pdf", size_bytes: V1.byteLength, file_version: 1,
  content_sha256: sha(V1), max_upload_bytes: 1024 * 1024, approval_id: null, stored_size_bytes: V1.byteLength,
  attempt_id: ATTEMPT, instruction_id: INSTRUCTION, ...over,
});
const bodyOf = async (res: Response) => new Uint8Array(await res.arrayBuffer());

describe("★ open_file for an instruction opener, through the route, storage mocked", () => {
  beforeEach(() => {
    r.rpcs.length = 0; r.serviceRpcs.length = 0; r.answers = {}; r.bucket.clear(); r.reads.length = 0;
    process.env.SUPABASE_URL = "https://synthetic.invalid";
    process.env.SUPABASE_SECRET_KEY = "synthetic-service-key";
    vi.stubGlobal("fetch", vi.fn(storageFetch));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("positive control: after release Riley's open streams EXACTLY the approved object's bytes, released under the instruction", async () => {
    r.bucket.set(V1_PATH, V1);
    r.answers.authorize_document_file_open = { data: [instructionRow()], error: null };
    r.answers.release_document_file_open = { data: true, error: null };
    const res = await post("open_file", { documentId: DOC });
    expect(res.status).toBe(200);
    expect(sha(await bodyOf(res))).toBe(sha(V1));
    expect(r.reads).toEqual([V1_PATH]);                                        // one read, of the authorized object
    expect(r.serviceRpcs).toEqual([{ fn: "release_document_file_open", args: { p_attempt_id: ATTEMPT, p_content_sha256: sha(V1) } }]);
  });

  it("★ the replacement is refused: the stored bytes no longer hash to the approved digest, and nothing is sent", async () => {
    // As if the object under the approved path had been overwritten with the replacement's bytes.
    r.bucket.set(V1_PATH, V2);
    r.answers.authorize_document_file_open = { data: [instructionRow({ stored_size_bytes: V2.byteLength })], error: null };
    r.answers.release_document_file_open = { data: false, error: null };        // the database ends the instruction (content_mismatch)
    const res = await post("open_file", { documentId: DOC });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "file_not_available" });
    expect(r.serviceRpcs[0]?.args.p_content_sha256).toBe(sha(V2));            // the API told the database what it actually read
  });

  it("★ even if the release wrongly said yes, bytes that differ from the approved digest are never sent", async () => {
    r.bucket.set(V1_PATH, V2);
    r.answers.authorize_document_file_open = { data: [instructionRow({ stored_size_bytes: V2.byteLength })], error: null };
    r.answers.release_document_file_open = { data: true, error: null };
    const res = await post("open_file", { documentId: DOC });
    expect(res.status).toBe(404);
    expect(r.reads).toEqual([V1_PATH]);                                        // it WAS read (positive control for the path) — and not sent
  });

  it("★ a replaced document (version 2) is not authorized for the instruction, and neither object is read", async () => {
    r.bucket.set(V1_PATH, V1); r.bucket.set(V2_PATH, V2);
    r.answers.authorize_document_file_open = { data: null, error: { code: "P0002", message: "file_not_available" } };
    const res = await post("open_file", { documentId: DOC });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "file_not_available" });
    expect(r.reads).toEqual([]);
    expect(r.serviceRpcs).toEqual([]);
  });

  it.each([
    ["without an instruction id", { instruction_id: null }],
    ["carrying a 0072 approval id as well", { approval_id: "77777777-7777-4777-8777-777777777773" }],
    ["without a digest", { content_sha256: null }],
    ["without an attempt id", { attempt_id: null }],
  ])("an instruction answer %s is not served on trust", async (_n, over) => {
    r.bucket.set(V1_PATH, V1);
    r.answers.authorize_document_file_open = { data: [instructionRow(over)], error: null };
    r.answers.release_document_file_open = { data: true, error: null };
    const res = await post("open_file", { documentId: DOC });
    expect(res.status).toBe(404);
    expect(r.reads).toEqual([]);
  });
});

describe("the three instruction actions, through the route", () => {
  beforeEach(() => {
    r.rpcs.length = 0; r.serviceRpcs.length = 0; r.answers = {}; r.bucket.clear(); r.reads.length = 0;
    process.env.SUPABASE_URL = "https://synthetic.invalid";
    process.env.SUPABASE_SECRET_KEY = "synthetic-service-key";
    vi.stubGlobal("fetch", vi.fn(storageFetch));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("prepare reads the file, attests its digest on the server connection, and returns the reference", async () => {
    r.bucket.set(V1_PATH, V1);
    r.answers.begin_after_release_file_view = { data: [{ confirmation_id: REF, storage_path: V1_PATH, stored_size_bytes: V1.byteLength, max_upload_bytes: 1024 * 1024, already_instructed: false, expires_at: "2026-12-03T12:10:00+00:00" }], error: null };
    r.answers.attest_after_release_file_view = { data: true, error: null };
    const res = await post("prepare_after_release_file_view", BINDING);
    expect(await res.json()).toEqual({ result: "ready", confirmationRef: REF, expiresAt: "2026-12-03T12:10:00+00:00", fileVersion: 1 });
    expect(r.rpcs).toEqual([{ fn: "begin_after_release_file_view", args: { p_estate_id: ESTATE, p_document_id: DOC, p_grantee_user_id: PERSON, p_grant_id: GRANT, p_file_version: 1 } }]);
    expect(r.serviceRpcs).toEqual([{ fn: "attest_after_release_file_view", args: { p_confirmation_id: REF, p_content_sha256: sha(V1) } }]);
  });

  it("prepare answers already_instructed without reading anything", async () => {
    r.answers.begin_after_release_file_view = { data: [{ confirmation_id: null, storage_path: null, stored_size_bytes: null, max_upload_bytes: null, already_instructed: true, expires_at: null }], error: null };
    expect(await (await post("prepare_after_release_file_view", BINDING)).json()).toEqual({ result: "already_instructed", fileVersion: 1 });
    expect(r.reads).toEqual([]);
    expect(r.serviceRpcs).toEqual([]);
  });

  it.each(["file_view_binding_changed", "file_view_file_changed", "after_release_not_eligible", "after_release_not_living"])("prepare refused with %s is a 409 carrying that code, and nothing is read", async (code) => {
    r.answers.begin_after_release_file_view = { data: null, error: { code: "P0001", message: code } };
    const res = await post("prepare_after_release_file_view", BINDING);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: code });
    expect(r.reads).toEqual([]);
  });

  it("confirm reads the file again and completes on the server connection with the digest it read", async () => {
    r.bucket.set(V1_PATH, V1);
    r.answers.authorize_after_release_file_view_confirm = { data: [{ storage_path: V1_PATH, stored_size_bytes: V1.byteLength, max_upload_bytes: 1024 * 1024, already_instructed: false }], error: null };
    r.answers.complete_after_release_file_view = { data: "instructed", error: null };
    expect(await (await post("confirm_after_release_file_view", { confirmationRef: REF })).json()).toEqual({ result: "instructed" });
    expect(r.serviceRpcs).toEqual([{ fn: "complete_after_release_file_view", args: { p_confirmation_id: REF, p_content_sha256: sha(V1) } }]);
  });

  it("confirm: changed bytes are a 409 file_view_content_changed; a case underway is 409 after_release_not_living", async () => {
    r.bucket.set(V1_PATH, V2);
    r.answers.authorize_after_release_file_view_confirm = { data: [{ storage_path: V1_PATH, stored_size_bytes: V2.byteLength, max_upload_bytes: 1024 * 1024, already_instructed: false }], error: null };
    r.answers.complete_after_release_file_view = { data: "content_changed", error: null };
    const changed = await post("confirm_after_release_file_view", { confirmationRef: REF });
    expect([changed.status, await changed.json()]).toEqual([409, { error: "file_view_content_changed" }]);
    r.answers.authorize_after_release_file_view_confirm = { data: null, error: { code: "P0001", message: "after_release_not_living" } };
    const living = await post("confirm_after_release_file_view", { confirmationRef: REF });
    expect([living.status, await living.json()]).toEqual([409, { error: "after_release_not_living" }]);
  });

  it("withdraw passes the answer through; after release it is 409 after_release_released; a non-owner is 403", async () => {
    r.answers.withdraw_after_release_file_view = { data: "withdrawn", error: null };
    expect(await (await post("withdraw_after_release_file_view", { grantId: GRANT })).json()).toEqual({ result: "withdrawn" });
    r.answers.withdraw_after_release_file_view = { data: "not_instructed", error: null };
    expect(await (await post("withdraw_after_release_file_view", { grantId: GRANT })).json()).toEqual({ result: "not_instructed" });
    r.answers.withdraw_after_release_file_view = { data: null, error: { code: "P0001", message: "after_release_released" } };
    const released = await post("withdraw_after_release_file_view", { grantId: GRANT });
    expect([released.status, await released.json()]).toEqual([409, { error: "after_release_released" }]);
    r.answers.withdraw_after_release_file_view = { data: null, error: { code: "P0001", message: "file_view_binding_changed" } };
    const rebound = await post("withdraw_after_release_file_view", { grantId: GRANT });
    expect([rebound.status, await rebound.json()]).toEqual([409, { error: "file_view_binding_changed" }]);
    r.answers.withdraw_after_release_file_view = { data: null, error: { code: "42501", message: "not_estate_owner" } };
    expect((await post("withdraw_after_release_file_view", { grantId: GRANT })).status).toBe(403);
    expect(r.serviceRpcs).toEqual([]);                                          // withdrawal never uses the service credential
  });

  it.each([
    ["prepare_after_release_file_view", { ...BINDING, fileVersion: 0 }],
    ["prepare_after_release_file_view", { ...BINDING, granteeUserId: "someone" }],
    ["confirm_after_release_file_view", { confirmationRef: "nope" }],
    ["withdraw_after_release_file_view", { grantId: "" }],
  ])("%s with a malformed body %j is refused before any routine is called", async (action, body) => {
    expect((await post(action, body)).status).toBe(400);
    expect(r.rpcs).toEqual([]);
    expect(r.serviceRpcs).toEqual([]);
  });
});

describe("source of truth", () => {
  const migration = readFileSync(new URL("../db/migrations/0078_20261203_after_release_file_view.sql", import.meta.url), "utf8");
  const LIVING = "-- ── after_release_estate_living(estate)";
  const REST = "-- ── document_file_view_instructions ─";

  it("the two mirror files are, together, the migration's own text below its prerequisite guard", () => {
    const living = readFileSync(new URL("../db/functions/after_release_living.sql", import.meta.url), "utf8");
    const rest = readFileSync(new URL("../db/functions/after_release_file_view.sql", import.meta.url), "utf8");
    expect(migration.indexOf(LIVING)).toBeGreaterThan(0);
    expect(migration.indexOf(REST)).toBeGreaterThan(migration.indexOf(LIVING));
    const body = migration.slice(migration.indexOf(LIVING));
    expect(body.length).toBeGreaterThan(20_000);                               // positive control: there IS a body to compare
    expect(living.slice(living.indexOf(LIVING)) + rest.slice(rest.indexOf(REST))).toBe(body);
    expect(living.indexOf(REST)).toBe(-1);                                      // the process-gate file holds the gate and its one trigger only
    expect([...living.matchAll(/create or replace function public\.([a-z_]+)\(/g)].map((m) => m[1])).toEqual(["after_release_estate_living", "estate_lifecycle_after_release_rule"]);
  });

  it("the process-gate file is the ONLY 0078 text that compares a lifecycle state word", () => {
    // A comparison applied to the reader's answer: `estate_lifecycle_state(x) = …`, `<> …`, `in (…)`, `is distinct …`.
    const COMPARED = /estate_lifecycle_state\([^()]*\)\s*(?:=|<>|!=|\bin\b|\bis\b|\bnot\b)/;
    const rest = migration.slice(migration.indexOf(REST)).replace(/--.*$/gm, "");
    expect(rest).toMatch(/release_condition_satisfied\(\s*'after_verified_death', null, 'standard', public\.estate_lifecycle_state\(/);   // positive control: the predicate is asked
    expect(rest.match(/estate_lifecycle_state\(/g)?.length).toBe(3);           // the opener, the withdrawal refusal, the owner's state
    expect(rest).not.toMatch(COMPARED);
    const living = migration.slice(migration.indexOf(LIVING), migration.indexOf(REST)).replace(/--.*$/gm, "");
    expect(living).toMatch(COMPARED);                                           // positive control: the matcher sees the one comparison there is
    expect("x := public.estate_lifecycle_state(d.estate_id) not in ('released')").toMatch(COMPARED);   // and the widened-opener mutant's spelling
  });

  it("the runbook's routine lists name exactly the fourteen routines 0078 defines that 0072 did not", () => {
    const m0072 = readFileSync(new URL("../db/migrations/0072_20261201_vault_file_viewing.sql", import.meta.url), "utf8");
    const of = (src: string) => new Set([...src.matchAll(/create (?:or replace )?function public\.([a-z_]+)\(/g)].map((m) => m[1]));
    const ours = [...of(migration)].filter((f) => !of(m0072).has(f)).sort();
    expect(ours.length).toBe(14);
    const runbook = readFileSync(new URL("../docs/after-release-file-view.md", import.meta.url), "utf8");
    for (const marker of ["preflight-0078", "postcheck-0078"]) {
      const block = [...runbook.matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]).find((b) => b.startsWith(`-- ${marker}`)) ?? "";
      expect(block.length).toBeGreaterThan(100);
      for (const f of ours) expect(block, `${marker} names ${f}`).toContain(`'${f}'`);
    }
    // …and the five re-created 0072 routines are exactly those the rollback restores.
    const recreated = [...of(migration)].filter((f) => of(m0072).has(f)).sort();
    expect(recreated).toEqual(["authorize_document_file_open", "document_file_view_hints", "document_file_view_state", "file_open_resolve", "release_document_file_open"]);
  });

  it("the attesting list grows by exactly the instruction's attestation and completion", () => {
    expect([...ATTESTING_ROUTINES].filter((f) => f.includes("after_release")).sort()).toEqual(["attest_after_release_file_view", "complete_after_release_file_view"]);
  });

  it("CI runs the verifier, and package.json names it", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["verify:after-release-file-view"]).toBe("node scripts/verifyAfterReleaseFileView.mjs");
    const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    expect(ci).toMatch(/run: npm run verify:after-release-file-view/);
  });
});
