/**
 * VAULT FILE VIEWING — response behaviour of lib/vault/fileViewing.ts and its four route actions.
 *
 * ★ WHAT IS REAL AND WHAT IS NOT. The functions under test, their ordering, their refusals and the
 *   bytes they return are real. The database and the bucket are a script: every routine call is
 *   recorded and answered from a table, and the "stored object" is a buffer held in this file. WHO may
 *   open a file is NOT modelled here — that is migration 0072, proven on a real database by
 *   scripts/verifyVaultFileViewing.mjs. This file proves what happens to BYTES once the database has
 *   answered, which the SQL verifier cannot see.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FileViewingDeps, type RpcAnswer, allowDocumentFileView, openDocumentFile, readFileViewState,
  readOpenableDocumentIds, turnOffDocumentFileView,
} from "../lib/vault/fileViewing.js";

const DOC = "11111111-1111-4111-8111-111111111111";
const GRANT = "33333333-3333-4333-8333-333333333333";
const OTHER_GRANT = "44444444-4444-4444-8444-444444444444";
const ESTATE = "55555555-5555-4555-8555-555555555555";
const PATH = `estates/${ESTATE}/vault/${DOC}.pdf`;
const V1 = new TextEncoder().encode("%PDF-1.7 version one — synthetic bytes");
const V2 = new TextEncoder().encode("%PDF-1.7 version TWO — different synthetic bytes");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

interface Script {
  authorize: RpcAnswer;
  confirm: RpcAnswer;
  state: RpcAnswer;
  allow: RpcAnswer;
  turnOff: RpcAnswer;
  stored: Uint8Array | null | "throws";
}
function harness(over: Partial<Script> = {}) {
  const script: Script = {
    authorize: { data: [authRow("grantee", 1, sha(V1))], error: null },
    confirm: { data: true, error: null },
    state: { data: [{ grant_id: GRANT, eligible: true, allowed: false, file_version: 1 }], error: null },
    allow: { data: "allowed", error: null },
    turnOff: { data: "turned_off", error: null },
    stored: V1,
    ...over,
  };
  const calls: string[] = [];
  const rpcArgs: Record<string, Record<string, unknown>> = {};
  const deps: FileViewingDeps = {
    rpc: async (fn, args) => {
      calls.push(fn); rpcArgs[fn] = args;
      switch (fn) {
        case "authorize_document_file_open": return script.authorize;
        case "confirm_document_file_open": return script.confirm;
        case "document_file_view_state": return script.state;
        case "allow_document_file_view": return script.allow;
        case "turn_off_document_file_view": return script.turnOff;
        default: throw new Error(`unexpected routine ${fn}`);
      }
    },
    download: async (path) => {
      calls.push(`download:${path}`);
      if (script.stored === "throws") throw new Error("storage down");
      return script.stored;
    },
    sha256Hex: async (bytes) => sha(bytes),
  };
  return { deps, calls, rpcArgs, script };
}
function authRow(opener: string, version: number, digest: string | null, extra: Record<string, unknown> = {}) {
  return { opener, storage_path: PATH, mime_type: "application/pdf", size_bytes: 10, file_version: version, content_sha256: digest, max_upload_bytes: 1024 * 1024, ...extra };
}
const bytesOf = async (r: Response) => new Uint8Array(await r.arrayBuffer());
const refusalOf = async (r: Response) => `${r.status} ${await r.text()}`;
const REFUSAL = '404 {"error":"file_not_available"}';

describe("opening a file", () => {
  it("positive control — a grantee whose stored bytes match the approved digest receives exactly those bytes", async () => {
    const h = harness();
    const r = await openDocumentFile(h.deps, DOC);
    expect(r.status).toBe(200);
    expect(Buffer.from(await bytesOf(r)).equals(Buffer.from(V1))).toBe(true);
    expect(h.calls).toEqual(["authorize_document_file_open", `download:${PATH}`, "confirm_document_file_open"]);
    expect(h.rpcArgs.confirm_document_file_open).toEqual({ p_document_id: DOC, p_file_version: 1 });
  });

  it("the response carries no link and asks not to be kept: inline, no-store, no ranges, typed, nosniff", async () => {
    const r = await openDocumentFile(harness().deps, DOC);
    expect(r.headers.get("Content-Disposition")).toBe("inline");
    expect(r.headers.get("Cache-Control")).toBe("no-store, private");
    expect(r.headers.get("Accept-Ranges")).toBe("none");
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(r.headers.get("Content-Type")).toBe("application/pdf");
    expect(r.headers.get("Content-Length")).toBe(String(V1.byteLength));
    expect(r.headers.get("Location")).toBeNull();
  });

  it("the owner is served with no digest, and is still looked at twice", async () => {
    const h = harness({ authorize: { data: [authRow("owner", 3, null)], error: null }, stored: V2 });
    const r = await openDocumentFile(h.deps, DOC);
    expect(r.status).toBe(200);
    expect(Buffer.from(await bytesOf(r)).equals(Buffer.from(V2))).toBe(true);
    expect(h.rpcArgs.confirm_document_file_open).toEqual({ p_document_id: DOC, p_file_version: 3 });
  });

  it("a stored type outside the viewable set is sent as opaque bytes, never as something a browser would run", async () => {
    const r = await openDocumentFile(harness({ authorize: { data: [authRow("owner", 1, null, { mime_type: "text/html" })], error: null } }).deps, DOC);
    expect(r.headers.get("Content-Type")).toBe("application/octet-stream");
  });

  // ★ Every row sends ZERO bytes, and every row is the SAME response.
  const zeroByteCases: [string, Partial<Script>, { downloaded: boolean }][] = [
    ["the routine refuses (P0002)", { authorize: { data: null, error: { code: "P0002", message: "file_not_available" } } }, { downloaded: false }],
    ["the routine refuses (42501)", { authorize: { data: null, error: { code: "42501", message: "auth_required" } } }, { downloaded: false }],
    ["the routine does not exist (a database without 0072)", { authorize: { data: null, error: { code: "PGRST202", message: "Could not find the function" } } }, { downloaded: false }],
    ["the routine answers with no row", { authorize: { data: [], error: null } }, { downloaded: false }],
    ["the routine names an opener this door does not know", { authorize: { data: [authRow("admin", 1, sha(V1))], error: null } }, { downloaded: false }],
    ["a grantee approval carries NO digest", { authorize: { data: [authRow("grantee", 1, null)], error: null } }, { downloaded: false }],
    ["a grantee approval carries a malformed digest", { authorize: { data: [authRow("grantee", 1, "abc")], error: null } }, { downloaded: false }],
    ["the stored bytes are a DIFFERENT file from the one approved", { stored: V2 }, { downloaded: true }],
    ["identical bytes are approved but the stored object is one byte shorter", { stored: V1.slice(0, V1.byteLength - 1) }, { downloaded: true }],
    ["the stored object cannot be read", { stored: null }, { downloaded: true }],
    ["the storage read throws", { stored: "throws" }, { downloaded: true }],
    ["the stored object is larger than the upload ceiling", { authorize: { data: [authRow("grantee", 1, sha(V1), { max_upload_bytes: 4 })], error: null } }, { downloaded: true }],
    ["the second look says no (replaced or turned off during the read)", { confirm: { data: false, error: null } }, { downloaded: true }],
    ["the second look fails", { confirm: { data: null, error: { code: "XX000", message: "boom" } } }, { downloaded: true }],
    ["the second look answers something that is not exactly true", { confirm: { data: "t", error: null } }, { downloaded: true }],
  ];
  it.each(zeroByteCases)("zero bytes when %s", async (_name, over, expectation) => {
    const h = harness(over);
    const r = await openDocumentFile(h.deps, DOC);
    expect(await refusalOf(r)).toBe(REFUSAL);
    expect(h.calls.some((c) => c.startsWith("download:"))).toBe(expectation.downloaded);
  });

  it("★ every refusal is the same response — status, body and headers — whatever the cause", async () => {
    const seen = new Set<string>();
    for (const [, over] of zeroByteCases) {
      const r = await openDocumentFile(harness(over).deps, DOC);
      seen.add(`${r.status}|${[...r.headers.entries()].sort().join(";")}|${await r.text()}`);
    }
    expect(zeroByteCases.length).toBeGreaterThan(10);
    expect(seen.size).toBe(1);
  });

  it("an upstream fault that is NOT a decision is reported as one (502), and reads nothing", async () => {
    const h = harness({ authorize: { data: null, error: { code: "57014", message: "timeout" } } });
    const r = await openDocumentFile(h.deps, DOC);
    expect(r.status).toBe(502);
    expect(h.calls).toEqual(["authorize_document_file_open"]);
  });

  it("a second open is authorized again and reads again — nothing is carried over", async () => {
    const h = harness();
    await openDocumentFile(h.deps, DOC);
    await openDocumentFile(h.deps, DOC);
    expect(h.calls.filter((c) => c === "authorize_document_file_open").length).toBe(2);
    expect(h.calls.filter((c) => c.startsWith("download:")).length).toBe(2);
  });
});

describe("allowing a person to view the file", () => {
  it("positive control — the digest recorded is the SHA-256 of the bytes that were read, for the version shown", async () => {
    const h = harness({ authorize: { data: [authRow("owner", 1, null)], error: null } });
    const r = await allowDocumentFileView(h.deps, { documentId: DOC, grantId: GRANT, fileVersion: 1 });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ result: "allowed", fileVersion: 1 });
    expect(h.rpcArgs.allow_document_file_view).toEqual({ p_grant_id: GRANT, p_file_version: 1, p_content_sha256: sha(V1) });
    expect(h.calls).toEqual(["document_file_view_state", "authorize_document_file_open", `download:${PATH}`, "allow_document_file_view"]);
  });

  const noRead: [string, Partial<Script>, number, string][] = [
    ["the caller is not the estate owner", { state: { data: null, error: { code: "42501", message: "not_estate_owner" } } }, 403, "forbidden"],
    ["the grant is not eligible", { state: { data: [{ grant_id: GRANT, eligible: false, allowed: false, file_version: 1 }], error: null } }, 409, "file_view_not_eligible"],
    ["the grant is not on this document", { state: { data: [{ grant_id: OTHER_GRANT, eligible: true, allowed: false, file_version: 1 }], error: null } }, 409, "file_view_not_eligible"],
    ["the file is no longer the version the owner was shown", { state: { data: [{ grant_id: GRANT, eligible: true, allowed: false, file_version: 2 }], error: null } }, 409, "file_view_file_changed"],
  ];
  it.each(noRead)("★ nothing is read from storage and nothing is recorded when %s", async (_n, over, status, code) => {
    const h = harness({ authorize: { data: [authRow("owner", 1, null)], error: null }, ...over });
    const r = await allowDocumentFileView(h.deps, { documentId: DOC, grantId: GRANT, fileVersion: 1 });
    expect(r.status).toBe(status);
    expect((await r.json()).error).toBe(code);
    expect(h.calls).toEqual(["document_file_view_state"]);
  });

  it("already allowed: says so, reads nothing, records nothing", async () => {
    const h = harness({ state: { data: [{ grant_id: GRANT, eligible: true, allowed: true, file_version: 1 }], error: null } });
    const r = await allowDocumentFileView(h.deps, { documentId: DOC, grantId: GRANT, fileVersion: 1 });
    expect(await r.json()).toEqual({ result: "already_allowed", fileVersion: 1 });
    expect(h.calls).toEqual(["document_file_view_state"]);
  });

  it("the version moves between the state read and the owner's own open: nothing is read or recorded", async () => {
    const h = harness({ authorize: { data: [authRow("owner", 2, null)], error: null } });
    const r = await allowDocumentFileView(h.deps, { documentId: DOC, grantId: GRANT, fileVersion: 1 });
    expect(r.status).toBe(409);
    expect((await r.json()).error).toBe("file_view_file_changed");
    expect(h.calls).toEqual(["document_file_view_state", "authorize_document_file_open"]);
  });

  it("the routine has the last word: its refusals pass through as the same two conflicts", async () => {
    for (const [message, code] of [["file_view_file_changed", "file_view_file_changed"], ["file_view_not_eligible", "file_view_not_eligible"]] as const) {
      const h = harness({ authorize: { data: [authRow("owner", 1, null)], error: null }, allow: { data: null, error: { code: "P0001", message } } });
      const r = await allowDocumentFileView(h.deps, { documentId: DOC, grantId: GRANT, fileVersion: 1 });
      expect(r.status).toBe(409);
      expect((await r.json()).error).toBe(code);
    }
  });

  it("an unreadable stored object records nothing", async () => {
    const h = harness({ authorize: { data: [authRow("owner", 1, null)], error: null }, stored: null });
    const r = await allowDocumentFileView(h.deps, { documentId: DOC, grantId: GRANT, fileVersion: 1 });
    expect(r.status).toBe(502);
    expect(h.calls).not.toContain("allow_document_file_view");
  });
});

describe("turning it off, the owner's state, and the list hint", () => {
  it("turning off passes the routine's answer through, and a non-owner is forbidden", async () => {
    expect(await (await turnOffDocumentFileView(harness().deps, GRANT)).json()).toEqual({ result: "turned_off" });
    expect(await (await turnOffDocumentFileView(harness({ turnOff: { data: "already_off", error: null } }).deps, GRANT)).json()).toEqual({ result: "already_off" });
    expect((await turnOffDocumentFileView(harness({ turnOff: { data: null, error: { code: "42501", message: "not_estate_owner" } } }).deps, GRANT)).status).toBe(403);
  });

  it("the owner's state is reshaped, and a non-owner gets 403 rather than an empty list", async () => {
    const ok = await readFileViewState(harness({ state: { data: [
      { grant_id: GRANT, eligible: true, allowed: true, file_version: 4 },
      { grant_id: OTHER_GRANT, eligible: false, allowed: false, file_version: 4 },
    ], error: null } }).deps, DOC);
    expect(ok).toEqual({ fileVersion: 4, grants: [{ grantId: GRANT, eligible: true, allowed: true }, { grantId: OTHER_GRANT, eligible: false, allowed: false }] });
    const refused = await readFileViewState(harness({ state: { data: null, error: { code: "42501", message: "not_estate_owner" } } }).deps, DOC);
    expect(refused instanceof Response && refused.status).toBe(403);
  });

  it("★ the hint fails closed and quietly: a database without 0072, an error or a thrown call all mean 'nothing openable'", async () => {
    const some = await readOpenableDocumentIds(async () => ({ data: [{ document_id: DOC.toUpperCase() }], error: null }), ESTATE);
    expect([...some]).toEqual([DOC]); // positive control: a real answer IS read
    expect((await readOpenableDocumentIds(async () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function" } }), ESTATE)).size).toBe(0);
    expect((await readOpenableDocumentIds(async () => ({ data: "nonsense", error: null }), ESTATE)).size).toBe(0);
    expect((await readOpenableDocumentIds(async () => { throw new Error("network"); }, ESTATE)).size).toBe(0);
  });
});

// ── through the ROUTE ────────────────────────────────────────────────────────────────────────────
const r = vi.hoisted(() => ({ rpcs: [] as { fn: string; args: Record<string, unknown> }[], answers: {} as Record<string, { data: unknown; error: { code: string; message: string } | null }> }));
vi.mock("../lib/auth.js", () => {
  class AuthError extends Error { kind = "invalid" as const; }
  return {
    AuthError,
    verifyJwt: async () => ({ jwt: "synthetic.jwt", userId: "22222222-2222-4222-8222-222222222222" }),
    getAuthedSupabaseClient: () => ({
      rpc: async (fn: string, args: Record<string, unknown>) => { r.rpcs.push({ fn, args }); return r.answers[fn] ?? { data: null, error: { code: "P0002", message: "file_not_available" } }; },
      from: () => { throw new Error("a file-viewing action must not read or write a table directly"); },
    }),
  };
});
vi.mock("../lib/rateLimit.js", () => ({ enforce: async () => null }));
import { POST } from "../api/vault/grants/[action].js";

const post = (action: string, body: unknown) =>
  POST(new Request(`https://synthetic.invalid/api/vault/grants/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));

describe("the four route actions", () => {
  beforeEach(() => { r.rpcs.length = 0; r.answers = {}; });

  it("open_file hands exactly the document id to the routine, and a refusal is the one refusal", async () => {
    const res = await post("open_file", { documentId: DOC, storagePath: "estates/x/vault/evil.pdf", estateId: ESTATE });
    expect(await refusalOf(res)).toBe(REFUSAL);
    expect(r.rpcs).toEqual([{ fn: "authorize_document_file_open", args: { p_document_id: DOC } }]); // no path or estate from the body is ever used
  });

  it.each([
    ["open_file", {}], ["open_file", { documentId: "not-a-uuid" }],
    ["file_view_state", { documentId: 7 }],
    ["allow_file_view", { documentId: DOC, grantId: GRANT }],
    ["allow_file_view", { documentId: DOC, grantId: GRANT, fileVersion: 0 }],
    ["allow_file_view", { documentId: DOC, grantId: GRANT, fileVersion: 1.5 }],
    ["allow_file_view", { documentId: DOC, grantId: GRANT, fileVersion: "1" }],
    ["turn_off_file_view", { grantId: "" }],
  ])("%s with a malformed body %j is refused before any routine is called", async (action, body) => {
    const res = await post(action, body);
    expect(res.status).toBe(400);
    expect(r.rpcs).toEqual([]);
  });

  it("file_view_state and turn_off_file_view reach their routines", async () => {
    r.answers.document_file_view_state = { data: [{ grant_id: GRANT, eligible: true, allowed: false, file_version: 2 }], error: null };
    expect(await (await post("file_view_state", { documentId: DOC })).json()).toEqual({ fileVersion: 2, grants: [{ grantId: GRANT, eligible: true, allowed: false }] });
    r.answers.turn_off_document_file_view = { data: "turned_off", error: null };
    expect(await (await post("turn_off_file_view", { grantId: GRANT })).json()).toEqual({ result: "turned_off" });
  });

  it("★ every action the route accepts has a rate-limit bucket — an unregistered bucket fails closed and would refuse every call", () => {
    const route = readFileSync(new URL("../api/vault/grants/[action].ts", import.meta.url), "utf8");
    const set = route.slice(route.indexOf("const ACTIONS = new Set(["), route.indexOf("]);", route.indexOf("const ACTIONS = new Set([")));
    const actions = [...set.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    expect(actions).toEqual(expect.arrayContaining(["create", "list", "open_file", "allow_file_view", "turn_off_file_view", "file_view_state"]));
    expect(actions.length).toBe(12);
    const registry = readFileSync(new URL("../lib/rateLimit.ts", import.meta.url), "utf8");
    const missing = actions.filter((a) => !new RegExp(`^\\s*vault_grants_${a}:\\s*\\{`, "m").test(registry));
    expect(missing).toEqual([]);
    expect(new RegExp(`^\\s*vault_grants_not_an_action:\\s*\\{`, "m").test(registry)).toBe(false); // the matcher can say no
  });
});

describe("★ a database WITHOUT migration 0072 — every byte-reading action fails closed", () => {
  // What a caller gets when a routine does not exist: PostgREST answers PGRST202; a direct connection
  // answers 42883. Both are scripted for EVERY routine at once, which is the real pre-0072 state.
  const missing = (code: string) => ({ data: null, error: { code, message: "Could not find the function" } });
  const without0072 = (code: string) =>
    harness({ authorize: missing(code), confirm: missing(code), state: missing(code), allow: missing(code), turnOff: missing(code) });

  it.each([["PGRST202"], ["42883"]])("open_file (%s): no stored object is read and no byte is sent — for an owner as for anyone", async (code) => {
    const h = without0072(code);
    const r = await openDocumentFile(h.deps, DOC);
    expect(r.status === 404 || r.status === 502).toBe(true);
    expect(r.headers.get("Content-Type")).toBe("application/json");
    expect(Buffer.from(await bytesOf(r)).includes(Buffer.from("%PDF"))).toBe(false);
    expect(h.calls).toEqual(["authorize_document_file_open"]);
  });

  it.each([["PGRST202"], ["42883"]])("allow_file_view (%s): the owner gate cannot be passed, so nothing is read or recorded", async (code) => {
    const h = without0072(code);
    const r = await allowDocumentFileView(h.deps, { documentId: DOC, grantId: GRANT, fileVersion: 1 });
    expect(r.status).toBe(502);
    expect(h.calls).toEqual(["document_file_view_state"]);
  });

  it("positive control — the same harness DOES read the object once the routines answer", async () => {
    const h = harness();
    await openDocumentFile(h.deps, DOC);
    expect(h.calls.some((c) => c.startsWith("download:"))).toBe(true);
  });

  it("the only two functions that can read a stored object are the two tested above", () => {
    const lib = readFileSync(new URL("../lib/vault/fileViewing.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const readers = [...lib.matchAll(/export async function (\w+)[\s\S]*?(?=\nexport |$)/g)].filter((m) => /deps\.download\(/.test(m[0])).map((m) => m[1]).sort();
    expect(readers).toEqual(["allowDocumentFileView", "openDocumentFile"]);
    const route = readFileSync(new URL("../api/vault/grants/[action].ts", import.meta.url), "utf8");
    expect((route.match(/\.storage\.from\(/g) ?? []).length).toBe(1); // one storage read in the route file: the injected `download`
    expect(readFileSync(new URL("../api/vault/documents.ts", import.meta.url), "utf8")).not.toMatch(/\.storage\b|createClient/);
  });
});

describe("source of truth", () => {
  it("db/functions/vault_file_viewing.sql is the migration's own text below its prerequisite guard", () => {
    const migration = readFileSync(new URL("../db/migrations/0072_20261201_vault_file_viewing.sql", import.meta.url), "utf8");
    const mirror = readFileSync(new URL("../db/functions/vault_file_viewing.sql", import.meta.url), "utf8");
    const marker = "-- ── documents.file_version";
    expect(migration.indexOf(marker)).toBeGreaterThan(0);
    expect(mirror.indexOf(marker)).toBeGreaterThan(0);
    const body = migration.slice(migration.indexOf(marker));
    expect(body.length).toBeGreaterThan(10_000); // positive control: there IS a body to compare
    expect(mirror.slice(mirror.indexOf(marker))).toBe(body);
  });

  it("the runbook's routine lists name exactly the fifteen routines the migration creates", () => {
    const migration = readFileSync(new URL("../db/migrations/0072_20261201_vault_file_viewing.sql", import.meta.url), "utf8");
    const created = [...migration.matchAll(/create or replace function public\.([a-z_]+)\(/g)].map((m) => m[1]).sort();
    expect(created.length).toBe(15);
    const runbook = readFileSync(new URL("../docs/vault-file-viewing.md", import.meta.url), "utf8");
    for (const marker of ["-- preflight-0072 ", "-- postcheck-0072 "]) {
      const block = runbook.slice(runbook.indexOf(marker), runbook.indexOf("```", runbook.indexOf(marker)));
      const listed = [...new Set([...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).filter((n) => created.includes(n)))].sort();
      expect(listed).toEqual(created);
    }
    const rollback = runbook.slice(runbook.indexOf("-- rollback-0072 "));
    for (const fn of created) expect(rollback).toContain(`public.${fn}(`);
  });
});

