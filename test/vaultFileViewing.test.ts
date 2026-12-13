/**
 * VAULT FILE VIEWING — response behaviour of lib/vault/fileViewing.ts and its five route actions.
 *
 * ★ WHAT IS REAL AND WHAT IS NOT. The functions under test, their ordering, their refusals, their
 *   bounded reader and the bytes they return are real. The database and the bucket are a script: every
 *   routine call is recorded and answered from a table, and the "stored object" is a stream built from
 *   a buffer held in this file. WHO may open a file is NOT modelled here — that is migration 0072,
 *   proven on a real database by scripts/verifyVaultFileViewing.mjs. This file proves what happens to
 *   BYTES once the database has answered, which the SQL verifier cannot see.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ATTESTING_ROUTINES, type FileViewingDeps, type RpcAnswer, allowDocumentFileView, openDocumentFile, prepareDocumentFileView, readBounded,
  readFileViewState, readOpenableDocumentIds, turnOffDocumentFileView,
} from "../lib/vault/fileViewing.js";

const DOC = "11111111-1111-4111-8111-111111111111";
const GRANT = "33333333-3333-4333-8333-333333333333";
const OTHER_GRANT = "44444444-4444-4444-8444-444444444444";
const ESTATE = "55555555-5555-4555-8555-555555555555";
const PERSON = "66666666-6666-4666-8666-666666666666";
const APPROVAL_1 = "77777777-7777-4777-8777-777777777771";
const ATTEMPT_1 = "88888888-8888-4888-8888-888888888881";
const REF = "99999999-9999-4999-8999-999999999991";
const EXPIRES = "2026-12-01T12:10:00+00:00";
const PATH = `estates/${ESTATE}/vault/${DOC}.pdf`;
const V1 = new TextEncoder().encode("%PDF-1.7 version one — synthetic bytes");
const V2 = new TextEncoder().encode("%PDF-1.7 version TWO — different synthetic bytes");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const BINDING = { estateId: ESTATE, documentId: DOC, granteeUserId: PERSON, grantId: GRANT, fileVersion: 1 };
const BINDING_ARGS = { p_estate_id: ESTATE, p_document_id: DOC, p_grantee_user_id: PERSON, p_grant_id: GRANT, p_file_version: 1 };

interface Script {
  authorize: RpcAnswer;
  release: RpcAnswer;
  /** begin_document_file_view_confirmation (as the caller). */
  begin: RpcAnswer;
  /** attest_document_file_view_confirmation (server connection). */
  attest: RpcAnswer;
  /** authorize_document_file_view_allow (as the caller). */
  gate: RpcAnswer;
  state: RpcAnswer;
  /** complete_document_file_view_allow (server connection). */
  allow: RpcAnswer;
  turnOff: RpcAnswer;
  /** What the bucket holds. */
  stored: Uint8Array | null | "throws" | "hangs";
  /** The Content-Length the storage response declares: the truth, a lie, or none. */
  declared: number | null | "true";
  chunk: number;
  timeoutMs?: number;
}
function harness(over: Partial<Script> = {}) {
  const script: Script = {
    authorize: { data: [authRow("grantee", 1, sha(V1))], error: null },
    release: { data: true, error: null },
    begin: { data: [beginRow()], error: null },
    attest: { data: true, error: null },
    gate: { data: [gateRow()], error: null },
    state: { data: [{ grant_id: GRANT, eligible: true, allowed: false, file_version: 1, estate_id: ESTATE, document_id: DOC, grantee_user_id: PERSON }], error: null, count: 1 },
    allow: { data: "allowed", error: null },
    turnOff: { data: "turned_off", error: null },
    stored: V1,
    declared: "true",
    chunk: 8,
    ...over,
  };
  const calls: string[] = [];
  const rpcArgs: Record<string, Record<string, unknown>> = {};
  const rpcOpts: Record<string, unknown> = {};
  const io = { delivered: 0, cancelled: false, aborted: false };
  /** Which connection each routine was called on — the whole point of the attestation rule. */
  const via: Record<string, "caller" | "server"> = {};
  const deps: FileViewingDeps = {
    rpc: async (fn, args, opts) => {
      calls.push(fn); rpcArgs[fn] = args; rpcOpts[fn] = opts; via[fn] = "caller";
      switch (fn) {
        case "authorize_document_file_open": return script.authorize;
        case "begin_document_file_view_confirmation": return script.begin;
        case "authorize_document_file_view_allow": return script.gate;
        case "document_file_view_state": return script.state;
        case "turn_off_document_file_view": return script.turnOff;
        default: throw new Error(`unexpected routine as the caller: ${fn}`);
      }
    },
    serviceRpc: async (fn, args) => {
      calls.push(fn); rpcArgs[fn] = args; via[fn] = "server";
      switch (fn as string) {
        case "release_document_file_open": return script.release;
        case "attest_document_file_view_confirmation": return script.attest;
        case "complete_document_file_view_allow": return script.allow;
        default: throw new Error(`unexpected routine on the server connection: ${fn}`);
      }
    },
    openObject: async (path, signal) => {
      calls.push(`read:${path}`);
      signal.addEventListener("abort", () => { io.aborted = true; });
      if (script.stored === "throws") throw new Error("storage down");
      if (script.stored === null) return null;
      const data = script.stored === "hangs" ? null : script.stored;
      let at = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (data === null) return new Promise<void>(() => undefined);      // never answers
          if (at >= data.byteLength) { controller.close(); return; }
          const piece = data.slice(at, at + script.chunk);
          at += piece.byteLength; io.delivered += piece.byteLength;
          controller.enqueue(piece);
        },
        cancel() { io.cancelled = true; },
      }, { highWaterMark: 0 });
      return { declaredLength: script.declared === "true" ? (data?.byteLength ?? 0) : script.declared, body };
    },
    sha256Hex: async (bytes) => sha(bytes),
    readTimeoutMs: script.timeoutMs,
  };
  return { deps, calls, rpcArgs, rpcOpts, script, io, via };
}
/** What `authorize_document_file_open` answers. `stored_size_bytes` is what STORAGE says the object weighs. */
function authRow(opener: string, version: number, digest: string | null, extra: Record<string, unknown> = {}) {
  return {
    opener, storage_path: PATH, mime_type: "application/pdf", size_bytes: 10, file_version: version, content_sha256: digest,
    max_upload_bytes: 1024 * 1024, approval_id: opener === "grantee" ? APPROVAL_1 : null, stored_size_bytes: V1.byteLength,
    attempt_id: ATTEMPT_1, ...extra,
  };
}
function beginRow(extra: Record<string, unknown> = {}) {
  return { confirmation_id: REF, storage_path: PATH, stored_size_bytes: V1.byteLength, max_upload_bytes: 1024 * 1024, already_allowed: false, expires_at: EXPIRES, ...extra };
}
function gateRow(extra: Record<string, unknown> = {}) {
  return { storage_path: PATH, stored_size_bytes: V1.byteLength, max_upload_bytes: 1024 * 1024, already_allowed: false, ...extra };
}
const bytesOf = async (r: Response) => new Uint8Array(await r.arrayBuffer());
const refusalOf = async (r: Response) => `${r.status} ${await r.text()}`;
const REFUSAL = '404 {"error":"file_not_available"}';
const wasRead = (calls: string[]) => calls.some((c) => c.startsWith("read:"));

describe("opening a file", () => {
  it("positive control — a grantee whose stored bytes match the approved digest receives exactly those bytes", async () => {
    const h = harness();
    const r = await openDocumentFile(h.deps, DOC);
    expect(r.status).toBe(200);
    expect(Buffer.from(await bytesOf(r)).equals(Buffer.from(V1))).toBe(true);
    expect(h.calls).toEqual(["authorize_document_file_open", `read:${PATH}`, "release_document_file_open"]);
  });

  it("★ the last look names THE ATTEMPT this caller was authorized for AND the digest of the buffer held — and nothing that says who the caller is", async () => {
    const h = harness();
    await openDocumentFile(h.deps, DOC);
    expect(h.rpcArgs.release_document_file_open).toEqual({ p_attempt_id: ATTEMPT_1, p_content_sha256: sha(V1) });
  });

  it("★ the authorization is asked AS THE CALLER and the release is stated ON THE SERVER CONNECTION — never the other way round", async () => {
    const h = harness();
    await openDocumentFile(h.deps, DOC);
    expect(h.via).toEqual({ authorize_document_file_open: "caller", release_document_file_open: "server" });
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

  it("the owner is served under no approval, and is still looked at last — with the digest of what is being sent", async () => {
    const h = harness({ authorize: { data: [authRow("owner", 3, null, { stored_size_bytes: V2.byteLength })], error: null }, stored: V2 });
    const r = await openDocumentFile(h.deps, DOC);
    expect(r.status).toBe(200);
    expect(Buffer.from(await bytesOf(r)).equals(Buffer.from(V2))).toBe(true);
    expect(h.rpcArgs.release_document_file_open).toEqual({ p_attempt_id: ATTEMPT_1, p_content_sha256: sha(V2) });
  });

  it("a stored type outside the viewable set is sent as opaque bytes, never as something a browser would run", async () => {
    const r = await openDocumentFile(harness({ authorize: { data: [authRow("owner", 1, null, { mime_type: "text/html" })], error: null } }).deps, DOC);
    expect(r.headers.get("Content-Type")).toBe("application/octet-stream");
  });

  // ★ Every row sends ZERO bytes, and every row is the SAME response.
  const zeroByteCases: [string, Partial<Script>, { read: boolean; released?: boolean }][] = [
    ["the routine refuses (P0002)", { authorize: { data: null, error: { code: "P0002", message: "file_not_available" } } }, { read: false }],
    ["the routine refuses (42501)", { authorize: { data: null, error: { code: "42501", message: "auth_required" } } }, { read: false }],
    ["the routine does not exist (a database without 0072)", { authorize: { data: null, error: { code: "PGRST202", message: "Could not find the function" } } }, { read: false }],
    ["the routine answers with no row", { authorize: { data: [], error: null } }, { read: false }],
    ["the routine names an opener this door does not know", { authorize: { data: [authRow("admin", 1, sha(V1))], error: null } }, { read: false }],
    ["a grantee approval carries NO digest", { authorize: { data: [authRow("grantee", 1, null)], error: null } }, { read: false }],
    ["a grantee approval carries a malformed digest", { authorize: { data: [authRow("grantee", 1, "abc")], error: null } }, { read: false }],
    ["a grantee attempt names NO approval", { authorize: { data: [authRow("grantee", 1, sha(V1), { approval_id: null })], error: null } }, { read: false }],
    ["the attempt has no id (nothing the release could be asked about)", { authorize: { data: [authRow("grantee", 1, sha(V1), { attempt_id: null })], error: null } }, { read: false }],
    ["an owner attempt claims to be under an approval", { authorize: { data: [authRow("owner", 1, null, { approval_id: APPROVAL_1 })], error: null } }, { read: false }],
    ["storage has no size for the object", { authorize: { data: [authRow("grantee", 1, sha(V1), { stored_size_bytes: null })], error: null } }, { read: false }],
    ["storage says the object is larger than the ceiling", { authorize: { data: [authRow("grantee", 1, sha(V1), { max_upload_bytes: 4 })], error: null } }, { read: false }],
    ["the stored object cannot be read", { stored: null }, { read: true, released: false }],
    ["the storage read throws", { stored: "throws" }, { read: true, released: false }],
    ["the storage response declares more than the ceiling", { declared: 2 * 1024 * 1024 }, { read: true, released: false }],
    ["the stream carries more bytes than storage said the object weighs", { stored: V2 }, { read: true, released: false }],
    ["the stream ends one byte short of the stored size", { stored: V1.slice(0, V1.byteLength - 1) }, { read: true, released: false }],
    ["the storage read never answers (time limit)", { stored: "hangs", timeoutMs: 30 }, { read: true, released: false }],
    ["the stored bytes are a DIFFERENT file of the same size", { stored: V1.map((b, i) => (i === 20 ? b ^ 1 : b)) }, { read: true, released: true }],
    ["the last look says no (turned off, replaced, or a NEWER approval, during the read)", { release: { data: false, error: null } }, { read: true, released: true }],
    ["the last look fails", { release: { data: null, error: { code: "XX000", message: "boom" } } }, { read: true, released: true }],
    ["the last look answers something that is not exactly true", { release: { data: "t", error: null } }, { read: true, released: true }],
  ];
  it.each(zeroByteCases)("zero bytes when %s", async (_name, over, expectation) => {
    const h = harness(over);
    const r = await openDocumentFile(h.deps, DOC);
    expect(await refusalOf(r)).toBe(REFUSAL);
    expect(wasRead(h.calls)).toBe(expectation.read);
    if (expectation.released !== undefined) expect(h.calls.includes("release_document_file_open")).toBe(expectation.released);
  });

  it("★ every refusal is the same response — status, body and headers — whatever the cause", async () => {
    const seen = new Set<string>();
    for (const [, over] of zeroByteCases) {
      const r = await openDocumentFile(harness(over).deps, DOC);
      seen.add(`${r.status}|${[...r.headers.entries()].sort().join(";")}|${await r.text()}`);
    }
    expect(zeroByteCases.length).toBeGreaterThan(15);
    expect(seen.size).toBe(1);
  });

  it("★ a content mismatch is REPORTED: the routine is handed the digest actually computed, so it can end the approval — and no byte is sent even if it wrongly said yes", async () => {
    const tampered = V1.map((b, i) => (i === 20 ? b ^ 1 : b));
    const h = harness({ stored: tampered, release: { data: true, error: null } });       // a routine that (wrongly) says yes
    const r = await openDocumentFile(h.deps, DOC);
    expect(await refusalOf(r)).toBe(REFUSAL);
    expect(h.rpcArgs.release_document_file_open.p_content_sha256).toBe(sha(tampered));
    expect(h.rpcArgs.release_document_file_open.p_content_sha256).not.toBe(sha(V1));
    expect(h.rpcArgs.release_document_file_open.p_attempt_id).toBe(ATTEMPT_1);
  });

  it("★ Turn off, then a fresh Allow, while an earlier open is pending: the pending open asks for release of ITS attempt, and a no sends nothing", async () => {
    // The database side of this is proven on a real database (verifier, "an earlier pending open").
    // Here: the open that was authorized under approval 1 must present approval 1 — never "whatever is
    // live now" — and must send nothing when the routine, now holding approval 2, answers no.
    const h = harness({ release: { data: false, error: null } });
    const r = await openDocumentFile(h.deps, DOC);
    expect(await refusalOf(r)).toBe(REFUSAL);
    expect(h.calls.filter((c) => c === "authorize_document_file_open").length).toBe(1);   // it does not re-authorize to pick up the new approval
    expect(h.rpcArgs.release_document_file_open.p_attempt_id).toBe(ATTEMPT_1);            // the attempt made under approval 1, which the database remembers
  });

  it("an upstream fault that is NOT a decision is reported as one (502), and reads nothing", async () => {
    const h = harness({ authorize: { data: null, error: { code: "57014", message: "timeout" } } });
    const r = await openDocumentFile(h.deps, DOC);
    expect(r.status).toBe(502);
    expect(h.calls).toEqual(["authorize_document_file_open"]);
  });

  it("a second open is authorized again, reads again and is released again — nothing is carried over", async () => {
    const h = harness();
    await openDocumentFile(h.deps, DOC);
    await openDocumentFile(h.deps, DOC);
    for (const step of ["authorize_document_file_open", `read:${PATH}`, "release_document_file_open"]) {
      expect(h.calls.filter((c) => c === step).length).toBe(2);
    }
  });
});

describe("★ bounded storage reads — before the first byte, and while buffering", () => {
  const big = new Uint8Array(4096).fill(7);
  const reader = (over: Partial<Script>) => harness(over);

  it("positive control — an object within every bound is read whole, in several chunks", async () => {
    const h = reader({ stored: big, chunk: 100 });
    const r = await readBounded(h.deps, PATH, big.byteLength, 8192);
    expect(r.ok && Buffer.from(r.bytes).equals(Buffer.from(big))).toBe(true);
    expect(h.io.delivered).toBe(4096);
  });

  it.each([
    ["no size", null, "no_stored_size"], ["a negative size", -1, "no_stored_size"], ["a size that is not a number", "12x", "no_stored_size"],
    ["a size over the ceiling", 8193, "stored_size_over_ceiling"],
  ] as const)("BEFORE: storage reports %s → the object is never opened", async (_n, size, why) => {
    const h = reader({ stored: big });
    expect(await readBounded(h.deps, PATH, size, 8192)).toEqual({ ok: false, why });
    expect(wasRead(h.calls)).toBe(false);
  });

  it("BEFORE: the response declares more than the ceiling → cancelled with no byte pulled", async () => {
    const h = reader({ stored: big, declared: 9000 });
    expect(await readBounded(h.deps, PATH, 4096, 8192)).toEqual({ ok: false, why: "declared_over_ceiling" });
    expect(h.io.delivered).toBe(0);
    expect(h.io.cancelled).toBe(true);
  });

  it("DURING: a stream that outruns the stored size is cancelled at the chunk that crossed it — it is not buffered to the end", async () => {
    const h = reader({ stored: big, chunk: 100, declared: null });        // storage metadata says 250; the stream has 4096
    expect(await readBounded(h.deps, PATH, 250, 8192)).toEqual({ ok: false, why: "stream_over_stored_size" });
    expect(h.io.delivered).toBe(300);                                       // 3 chunks: the third crossed 250
    expect(h.io.delivered).toBeLessThan(big.byteLength);
    expect(h.io.cancelled).toBe(true);
    expect(h.io.aborted).toBe(true);
  });

  it("DURING: a lying length header does not help — the same stream is cut off at the ceiling", async () => {
    const h = reader({ stored: big, chunk: 1000, declared: 10 });
    const r = await readBounded(h.deps, PATH, 2000, 2000);
    expect(r.ok).toBe(false);
    expect(h.io.delivered).toBeLessThanOrEqual(3000);
    expect(h.io.cancelled).toBe(true);
  });

  it("a short stream is not accepted as the object", async () => {
    expect(await readBounded(reader({ stored: big.slice(0, 4000) }).deps, PATH, 4096, 8192)).toEqual({ ok: false, why: "short_read" });
  });

  it("a read that never answers is abandoned on the time limit, and the transfer is aborted", async () => {
    const h = reader({ stored: "hangs", timeoutMs: 25 });
    expect(await readBounded(h.deps, PATH, 4096, 8192)).toEqual({ ok: false, why: "timeout" });
    expect(h.io.aborted).toBe(true);
  });

  it("the route's reader streams (no buffered SDK download) and passes the abort signal to the transfer", () => {
    const route = readFileSync(new URL("../api/vault/grants/[action].ts", import.meta.url), "utf8");
    const fn = route.slice(route.indexOf("openObject: async (path, signal) => {"), route.indexOf("sha256Hex: async"));
    expect(fn.length).toBeGreaterThan(200);                                 // positive control: the function was found
    expect(fn).toMatch(/await fetch\(url, \{[\s\S]*?\bsignal\b/);
    expect(fn).toMatch(/body: res\.body/);
    expect(fn).not.toMatch(/arrayBuffer\(|\.blob\(|\.download\(/);
  });
});

const p0001 = (message: string) => ({ data: null, error: { code: "P0001", message } });

describe("preparing the owner's confirmation — the bytes are established BEFORE any dialog", () => {
  it("positive control — the gate carries the five-part binding as the caller; the digest attested is the SHA-256 of the bytes the server read; the owner gets only an opaque reference", async () => {
    const h = harness();
    const r = await prepareDocumentFileView(h.deps, BINDING);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toEqual({ result: "ready", confirmationRef: REF, expiresAt: EXPIRES, fileVersion: 1 });
    expect(JSON.stringify(body)).not.toContain(sha(V1));                     // the digest never leaves the server
    expect(h.rpcArgs.begin_document_file_view_confirmation).toEqual(BINDING_ARGS);
    expect(h.rpcArgs.attest_document_file_view_confirmation).toEqual({ p_confirmation_id: REF, p_content_sha256: sha(V1) });
    expect(h.calls).toEqual(["begin_document_file_view_confirmation", `read:${PATH}`, "attest_document_file_view_confirmation"]);
    expect(h.via).toEqual({ begin_document_file_view_confirmation: "caller", attest_document_file_view_confirmation: "server" });
  });

  it("★ preparing approves nothing and is never recorded as an open: it calls neither the completion nor the open's routines", async () => {
    const h = harness();
    await prepareDocumentFileView(h.deps, BINDING);
    for (const fn of ["complete_document_file_view_allow", "authorize_document_file_view_allow", "authorize_document_file_open", "release_document_file_open"]) expect(h.calls).not.toContain(fn);
  });

  const noRead: [string, Partial<Script>, number, string][] = [
    ["the caller is not the estate owner", { begin: { data: null, error: { code: "42501", message: "not_estate_owner" } } }, 403, "forbidden"],
    ["★ the grant now belongs to another person, document or estate", { begin: p0001("file_view_binding_changed") }, 409, "file_view_binding_changed"],
    ["the grant is not eligible", { begin: p0001("file_view_not_eligible") }, 409, "file_view_not_eligible"],
    ["the file is no longer the version the owner was shown", { begin: p0001("file_view_file_changed") }, 409, "file_view_file_changed"],
    ["the gate fails upstream", { begin: { data: null, error: { code: "57014", message: "timeout" } } }, 502, "upstream_error"],
    ["the gate answers with no row", { begin: { data: [], error: null } }, 502, "upstream_unexpected_shape"],
    ["the gate answers without a reference", { begin: { data: [beginRow({ confirmation_id: null })], error: null } }, 502, "upstream_unexpected_shape"],
    ["the gate answers without an expiry", { begin: { data: [beginRow({ expires_at: null })], error: null } }, 502, "upstream_unexpected_shape"],
    ["the gate answers without saying whether it is already allowed", { begin: { data: [beginRow({ already_allowed: null })], error: null } }, 502, "upstream_unexpected_shape"],
  ];
  it.each(noRead)("★ nothing is read from storage and nothing is attested when %s", async (_n, over, status, code) => {
    const h = harness(over);
    const r = await prepareDocumentFileView(h.deps, BINDING);
    expect(r.status).toBe(status);
    expect((await r.json()).error).toBe(code);
    expect(h.calls).toEqual(["begin_document_file_view_confirmation"]);
  });

  it("already allowed: says so, reads nothing, attests nothing, issues no reference", async () => {
    // The row still names a readable object: "reads nothing" must hold because of the flag, not because there was nothing to read.
    const h = harness({ begin: { data: [beginRow({ already_allowed: true, confirmation_id: null, expires_at: null })], error: null } });
    const r = await prepareDocumentFileView(h.deps, BINDING);
    expect(await r.json()).toEqual({ result: "already_allowed", fileVersion: 1 });
    expect(h.calls).toEqual(["begin_document_file_view_confirmation"]);
  });

  const unreadable: [string, Partial<Script>][] = [
    ["cannot be read", { stored: null }],
    ["is larger than the ceiling by storage's own account", { begin: { data: [beginRow({ max_upload_bytes: 4 })], error: null } }],
    ["has no stored size", { begin: { data: [beginRow({ stored_size_bytes: null })], error: null } }],
    ["outruns its stored size while buffering", { stored: V2 }],
    ["never answers", { stored: "hangs", timeoutMs: 25 }],
  ];
  it.each(unreadable)("a stored object that %s attests nothing and issues no reference", async (_n, over) => {
    const h = harness(over);
    const r = await prepareDocumentFileView(h.deps, BINDING);
    expect(r.status).toBe(502);
    const body = await r.json();
    expect(body.error).toBe("storage_error");
    expect(body.confirmationRef).toBeUndefined();
    expect(h.calls).not.toContain("attest_document_file_view_confirmation");
  });

  it("★ a reference is handed out ONLY after the attestation said yes", async () => {
    for (const attest of [{ data: false, error: null }, { data: null, error: null }, { data: "t", error: null }] as RpcAnswer[]) {
      const r = await prepareDocumentFileView(harness({ attest }).deps, BINDING);
      expect(r.status).toBe(502);
      expect(JSON.stringify(await r.json())).not.toContain(REF);
    }
    const refused = await prepareDocumentFileView(harness({ attest: p0001("file_view_binding_changed") }).deps, BINDING);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).not.toContain(REF);
    const lostOwnership = await prepareDocumentFileView(harness({ attest: { data: null, error: { code: "42501", message: "not_estate_owner" } } }).deps, BINDING);
    expect(lostOwnership.status).toBe(403);
  });
});

describe("allowing a person to view the file — the owner presents the reference", () => {
  it("positive control — the reference is checked as the caller, the file is read AGAIN, and the completion is given the digest of THAT read on the server connection", async () => {
    const h = harness();
    const r = await allowDocumentFileView(h.deps, REF);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ result: "allowed" });
    expect(h.rpcArgs.authorize_document_file_view_allow).toEqual({ p_confirmation_id: REF });
    expect(h.rpcArgs.complete_document_file_view_allow).toEqual({ p_confirmation_id: REF, p_content_sha256: sha(V1) });
    expect(h.calls).toEqual(["authorize_document_file_view_allow", `read:${PATH}`, "complete_document_file_view_allow"]);
    expect(h.via).toEqual({ authorize_document_file_view_allow: "caller", complete_document_file_view_allow: "server" });
  });

  it("★ the bytes changed since the dialog: the completion is handed the digest of what is stored NOW (never a remembered one), and its refusal is passed on", async () => {
    const changed = V1.map((b, i) => (i === 20 ? b ^ 1 : b));                 // same size, same path, different bytes
    const h = harness({ stored: changed, allow: { data: "content_changed", error: null } });
    const r = await allowDocumentFileView(h.deps, REF);
    expect(r.status).toBe(409);
    expect((await r.json()).error).toBe("file_view_content_changed");
    expect(h.rpcArgs.complete_document_file_view_allow.p_content_sha256).toBe(sha(changed));
    expect(h.rpcArgs.complete_document_file_view_allow.p_content_sha256).not.toBe(sha(V1));
  });

  it("★ an approval is never recorded as an open, and Allow never opens a new confirmation or attests one", async () => {
    const h = harness();
    await allowDocumentFileView(h.deps, REF);
    for (const fn of ["authorize_document_file_open", "release_document_file_open", "begin_document_file_view_confirmation", "attest_document_file_view_confirmation"]) expect(h.calls).not.toContain(fn);
  });

  const noRead: [string, Partial<Script>, number, string][] = [
    ["the caller is not the estate owner", { gate: { data: null, error: { code: "42501", message: "not_estate_owner" } } }, 403, "forbidden"],
    ["★ the reference is unknown, somebody else's, unattested, used or expired", { gate: p0001("file_view_confirmation_invalid") }, 409, "file_view_confirmation_invalid"],
    ["★ the grant now belongs to another person, document or estate", { gate: p0001("file_view_binding_changed") }, 409, "file_view_binding_changed"],
    ["the grant is not eligible", { gate: p0001("file_view_not_eligible") }, 409, "file_view_not_eligible"],
    ["the file is no longer the version the owner was shown", { gate: p0001("file_view_file_changed") }, 409, "file_view_file_changed"],
    ["the gate fails upstream", { gate: { data: null, error: { code: "57014", message: "timeout" } } }, 502, "upstream_error"],
    ["the gate answers with no row", { gate: { data: [], error: null } }, 502, "upstream_unexpected_shape"],
    ["the gate answers without saying whether it is already allowed", { gate: { data: [gateRow({ already_allowed: null })], error: null } }, 502, "upstream_unexpected_shape"],
  ];
  it.each(noRead)("★ nothing is read from storage and nothing is recorded when %s", async (_n, over, status, code) => {
    const h = harness(over);
    const r = await allowDocumentFileView(h.deps, REF);
    expect(r.status).toBe(status);
    expect((await r.json()).error).toBe(code);
    expect(h.calls).toEqual(["authorize_document_file_view_allow"]);
  });

  it("already allowed: says so, reads nothing, records nothing", async () => {
    // The row still names a readable object: "reads nothing" must hold because of the flag, not because there was nothing to read.
    const h = harness({ gate: { data: [gateRow({ already_allowed: true })], error: null } });
    const r = await allowDocumentFileView(h.deps, REF);
    expect(await r.json()).toEqual({ result: "already_allowed" });
    expect(h.calls).toEqual(["authorize_document_file_view_allow"]);
  });

  it("★ something changes AFTER the second read, before the record: the completing routine has the last word and nothing is approved", async () => {
    for (const code of ["file_view_binding_changed", "file_view_file_changed", "file_view_not_eligible", "file_view_confirmation_invalid"] as const) {
      const h = harness({ allow: p0001(code) });
      const r = await allowDocumentFileView(h.deps, REF);
      expect(r.status).toBe(409);
      expect((await r.json()).error).toBe(code);
      expect(h.calls).toEqual(["authorize_document_file_view_allow", `read:${PATH}`, "complete_document_file_view_allow"]);
    }
    const lostOwnership = await allowDocumentFileView(harness({ allow: { data: null, error: { code: "42501", message: "not_estate_owner" } } }).deps, REF);
    expect(lostOwnership.status).toBe(403);
    const nonsense = await allowDocumentFileView(harness({ allow: { data: true, error: null } }).deps, REF);
    expect(nonsense.status).toBe(502);                                       // only the two known words are a yes
  });

  const unreadable: [string, Partial<Script>][] = [
    ["cannot be read", { stored: null }],
    ["is larger than the ceiling by storage's own account", { gate: { data: [gateRow({ max_upload_bytes: 4 })], error: null } }],
    ["has no stored size", { gate: { data: [gateRow({ stored_size_bytes: null })], error: null } }],
    ["outruns its stored size while buffering", { stored: V2 }],
    ["never answers", { stored: "hangs", timeoutMs: 25 }],
  ];
  it.each(unreadable)("a stored object that %s records nothing", async (_n, over) => {
    const h = harness(over);
    const r = await allowDocumentFileView(h.deps, REF);
    expect(r.status).toBe(502);
    expect((await r.json()).error).toBe("storage_error");
    expect(h.calls).not.toContain("complete_document_file_view_allow");
  });
});

describe("★ who may attest — the server connection states facts, and only these", () => {
  // ★ 0078 adds exactly two, the after-release instruction's own digest attestation and completion —
  //   the same two facts 0072's approval attests, for a separate record. Still a closed list.
  it("the closed list is exactly the digest attestations, the completions and the release", () => {
    expect([...ATTESTING_ROUTINES].sort()).toEqual(["attest_after_release_file_view", "attest_document_file_view_confirmation", "complete_after_release_file_view", "complete_document_file_view_allow", "release_document_file_open"]);
  });

  it("in the library, every decision about WHO goes through `rpc` (the caller) and only the attesting routines go through `serviceRpc`", () => {
    const lib = readFileSync(new URL("../lib/vault/fileViewing.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const asCaller = [...lib.matchAll(/(?:deps\.)?rpc\("([a-z_]+)"/g)].map((m) => m[1]).sort();
    const onServer = [...lib.matchAll(/deps\.serviceRpc\("([a-z_]+)"/g)].map((m) => m[1]).sort();
    expect(onServer).toEqual([...ATTESTING_ROUTINES].sort());
    expect(asCaller).toEqual(["authorize_after_release_file_view_confirm", "authorize_document_file_open", "authorize_document_file_view_allow", "begin_after_release_file_view", "begin_document_file_view_confirmation", "document_file_view_hints", "document_file_view_state", "turn_off_document_file_view", "withdraw_after_release_file_view"]);
    expect(asCaller.filter((fn) => (ATTESTING_ROUTINES as readonly string[]).includes(fn))).toEqual([]);
    // Nothing that names the person is ever sent on the server connection: the database reads it from its own row.
    for (const m of lib.matchAll(/deps\.serviceRpc\("[a-z_]+",\s*\{([^}]*)\}/g)) expect(m[1]).not.toMatch(/user|caller|owner|uid|jwt/i);
    expect([...lib.matchAll(/deps\.serviceRpc\("[a-z_]+",\s*\{([^}]*)\}/g)].length).toBe(5);   // positive control: the five calls were found
  });
});

describe("turning it off, the owner's state, and the list hint", () => {
  it("turning off passes the routine's answer through, and a non-owner is forbidden", async () => {
    expect(await (await turnOffDocumentFileView(harness().deps, GRANT)).json()).toEqual({ result: "turned_off" });
    expect(await (await turnOffDocumentFileView(harness({ turnOff: { data: "already_off", error: null } }).deps, GRANT)).json()).toEqual({ result: "already_off" });
    expect((await turnOffDocumentFileView(harness({ turnOff: { data: null, error: { code: "42501", message: "not_estate_owner" } } }).deps, GRANT)).status).toBe(403);
  });

  const stateRow = (g: string, eligible: boolean, allowed: boolean) => ({ grant_id: g, eligible, allowed, file_version: 4, estate_id: ESTATE, document_id: DOC, grantee_user_id: PERSON });
  const AFTER_ON = { after_release_eligible: false, after_release_instructed: true, after_release_withdrawable: true };
  /** A complete answer: the database's own row count beside the rows. */
  const answered = (data: unknown[], count: number | null | undefined = data.length): RpcAnswer => ({ data, error: null, count });
  const readState = (state: RpcAnswer) => readFileViewState(harness({ state }).deps, DOC);
  const refusedAs502 = async (state: RpcAnswer) => { const out = await readState(state); return out instanceof Response ? `${out.status} ${(await out.json() as { error: string }).error}` : "ANSWERED"; };
  const NONE = { eligible: false, instructed: false, withdrawable: false };

  it("the owner's state carries what a confirmation is bound to, and a non-owner gets 403 rather than an empty list", async () => {
    // ★ 0078 adds `afterRelease` to each grant; every existing key is unchanged. A database without 0078
    //   returns NO after-release columns on any row; it has no instructions, so "nothing instructed" is a fact.
    const ok = await readState(answered([stateRow(GRANT, true, true), stateRow(OTHER_GRANT, false, false)]));
    expect(ok).toEqual({ estateId: ESTATE, documentId: DOC, fileVersion: 4, grants: [
      { grantId: GRANT, granteeUserId: PERSON, eligible: true, allowed: true, afterRelease: NONE }, { grantId: OTHER_GRANT, granteeUserId: PERSON, eligible: false, allowed: false, afterRelease: NONE }] });
    const with78 = await readState(answered([{ ...stateRow(GRANT, false, false), after_release_eligible: true, after_release_instructed: true, after_release_withdrawable: true }, { ...stateRow(OTHER_GRANT, false, false), after_release_eligible: false, after_release_instructed: false, after_release_withdrawable: false }]));
    expect(with78 instanceof Response ? null : with78.grants.map((g) => g.afterRelease)).toEqual([{ eligible: true, instructed: true, withdrawable: true }, NONE]);
    const refused = await readState({ data: null, error: { code: "42501", message: "not_estate_owner" } });
    expect(refused instanceof Response && refused.status).toBe(403);
    expect(await refusedAs502(answered([{ grant_id: GRANT, eligible: true, allowed: false, file_version: 4 }]))).toBe("502 upstream_unexpected_shape");     // a row that cannot be bound is not shown as bindable
  });

  it("the routine is asked for its own row count, and only this read asks", async () => {
    const h = harness({ state: answered([]) });
    await readFileViewState(h.deps, DOC);
    expect(h.rpcOpts.document_file_view_state).toEqual({ countRows: true });
  });

  it("a valid EMPTY list is an answer: no grants, no file version, nobody holds a permission", async () => {
    expect(await readState(answered([]))).toEqual({ estateId: null, documentId: DOC, fileVersion: null, grants: [] });
  });

  // ★ Each case is an answer the database did NOT give as "nobody holds a permission". Every row that is
  //   damaged holds exactly ONE permission in truth, carried by the damaged flag — so reading the flag as
  //   false (what this did before) would report nobody, and the owner would not be warned.
  it.each([
    ["success with no data", { data: null, error: null, count: 0 }],
    ["success with an object, not a list", { data: { grants: [] }, error: null, count: 0 }],
    ["success with a string", { data: "ok", error: null, count: 0 }],
    ["a row that is null", answered([null])],
    ["an approved row with no `allowed`", answered([{ ...stateRow(GRANT, true, true), ...AFTER_ON, after_release_instructed: false, allowed: undefined }])],
    ["an approved row whose `allowed` is the string \"true\"", answered([{ ...stateRow(GRANT, true, true), allowed: "true" }])],
    ["a row whose `eligible` is 1", answered([{ ...stateRow(GRANT, true, false), eligible: 1 }])],
    ["an instructed row with no `after_release_instructed` (the other two present)", answered([{ ...stateRow(GRANT, false, false), ...AFTER_ON, after_release_instructed: undefined }])],
    ["an instructed row whose `after_release_instructed` is 1", answered([{ ...stateRow(GRANT, false, false), ...AFTER_ON, after_release_instructed: 1 }])],
    ["an after-release flag that is null", answered([{ ...stateRow(GRANT, false, false), ...AFTER_ON, after_release_withdrawable: null }])],
    ["rows from two generations: one with the after-release columns, one without", answered([{ ...stateRow(GRANT, false, false), ...AFTER_ON }, stateRow(OTHER_GRANT, false, false)])],
    ["★ a list SHORTER than the database's count (the gateway capped it)", answered([stateRow(GRANT, false, false), stateRow(OTHER_GRANT, false, false)], 3)],
    ["a list longer than the database's count", answered([stateRow(GRANT, false, false)], 0)],
    ["a list with NO row count", answered([stateRow(GRANT, false, false)], null)],
    ["a list whose count was never reported", { data: [stateRow(GRANT, false, false)], error: null }],
    ["an empty list with no row count", answered([], null)],
    ["a count that is not an integer", answered([stateRow(GRANT, false, false)], 1.5)],
  ] as [string, RpcAnswer][])("★ an unreadable or incomplete answer is refused, never read as nobody: %s", async (_name, state) => {
    expect(await refusedAs502(state)).toBe("502 upstream_unexpected_shape");
  });

  it("precondition for the cases above — the same rows, undamaged and complete, ARE answered and DO name a holder", async () => {
    const approved = await readState(answered([stateRow(GRANT, true, true)]));
    expect(approved instanceof Response ? null : approved.grants.filter((g) => g.allowed).length).toBe(1);
    const instructed = await readState(answered([{ ...stateRow(GRANT, false, false), ...AFTER_ON }]));
    expect(instructed instanceof Response ? null : instructed.grants.filter((g) => g.afterRelease.instructed).length).toBe(1);
    const three = await readState(answered([stateRow(GRANT, false, false), stateRow(OTHER_GRANT, false, false), stateRow(GRANT, false, true)], 3));
    expect(three instanceof Response ? null : three.grants.length).toBe(3);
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
const r = vi.hoisted(() => ({
  rpcs: [] as { fn: string; args: Record<string, unknown>; opts?: unknown }[],
  /** Calls made with the SERVICE credential, and the key each client was built with. */
  serviceRpcs: [] as { fn: string; args: Record<string, unknown>; key: string }[],
  answers: {} as Record<string, { data: unknown; error: { code: string; message: string } | null }>,
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: (_url: string, key: string) => ({
    rpc: async (fn: string, args: Record<string, unknown>) => { r.serviceRpcs.push({ fn, args, key }); return r.answers[fn] ?? { data: null, error: { code: "P0001", message: "file_view_confirmation_invalid" } }; },
    from: () => { throw new Error("a file-viewing action must not read or write a table directly"); },
  }),
}));
vi.mock("../lib/auth.js", () => {
  class AuthError extends Error { kind = "invalid" as const; }
  return {
    AuthError,
    verifyJwt: async () => ({ jwt: "synthetic.jwt", userId: "22222222-2222-4222-8222-222222222222" }),
    getAuthedSupabaseClient: () => ({
      rpc: async (fn: string, args: Record<string, unknown>, opts?: unknown) => { r.rpcs.push({ fn, args, opts }); return r.answers[fn] ?? { data: null, error: { code: "P0002", message: "file_not_available" } }; },
      from: () => { throw new Error("a file-viewing action must not read or write a table directly"); },
    }),
  };
});
vi.mock("../lib/rateLimit.js", () => ({ enforce: async () => null }));
import { POST } from "../api/vault/grants/[action].js";

const post = (action: string, body: unknown) =>
  POST(new Request(`https://synthetic.invalid/api/vault/grants/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));

describe("the five route actions", () => {
  beforeEach(() => {
    r.rpcs.length = 0; r.serviceRpcs.length = 0; r.answers = {};
    process.env.SUPABASE_URL = "https://synthetic.invalid";
    process.env.SUPABASE_SECRET_KEY = "synthetic-service-key";
  });

  it("open_file hands exactly the document id to the routine, and a refusal is the one refusal", async () => {
    const res = await post("open_file", { documentId: DOC, storagePath: "estates/x/vault/evil.pdf", estateId: ESTATE });
    expect(await refusalOf(res)).toBe(REFUSAL);
    expect(r.rpcs).toEqual([{ fn: "authorize_document_file_open", args: { p_document_id: DOC } }]); // no path or estate from the body is ever used
  });

  it.each([
    ["open_file", {}], ["open_file", { documentId: "not-a-uuid" }],
    ["file_view_state", { documentId: 7 }],
    ["prepare_file_view", { ...BINDING, fileVersion: undefined }],
    ["prepare_file_view", { ...BINDING, fileVersion: 0 }],
    ["prepare_file_view", { ...BINDING, fileVersion: 1.5 }],
    ["prepare_file_view", { ...BINDING, fileVersion: "1" }],
    ["prepare_file_view", { ...BINDING, estateId: undefined }],
    ["prepare_file_view", { ...BINDING, granteeUserId: undefined }],
    ["prepare_file_view", { ...BINDING, granteeUserId: "someone" }],
    ["prepare_file_view", { ...BINDING, documentId: undefined }],
    ["prepare_file_view", { ...BINDING, grantId: undefined }],
    ["allow_file_view", {}],
    ["allow_file_view", { confirmationRef: "not-a-reference" }],
    ["allow_file_view", { confirmationRef: 7 }],
    ["allow_file_view", BINDING],                                            // the old five-field body carries no reference
    ["turn_off_file_view", { grantId: "" }],
  ])("%s with a malformed body %j is refused before any routine is called", async (action, body) => {
    const res = await post(action, body);
    expect(res.status).toBe(400);
    expect(r.rpcs).toEqual([]);
    expect(r.serviceRpcs).toEqual([]);
  });

  it("★ prepare_file_view hands the routine the five identities exactly as the owner's screen named them — none is looked up or defaulted — and a refusal uses no service credential", async () => {
    r.answers.begin_document_file_view_confirmation = { data: null, error: { code: "P0001", message: "file_view_binding_changed" } };
    const res = await post("prepare_file_view", BINDING);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("file_view_binding_changed");
    expect(r.rpcs).toEqual([{ fn: "begin_document_file_view_confirmation", args: BINDING_ARGS }]);
    expect(r.serviceRpcs).toEqual([]);
  });

  it("★ allow_file_view sends ONLY the reference, as the caller; a refused reference reads nothing and uses no service credential", async () => {
    r.answers.authorize_document_file_view_allow = { data: null, error: { code: "P0001", message: "file_view_confirmation_invalid" } };
    const res = await post("allow_file_view", { confirmationRef: REF.toUpperCase(), digest: "f".repeat(64), fileVersion: 9 });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("file_view_confirmation_invalid");
    expect(r.rpcs).toEqual([{ fn: "authorize_document_file_view_allow", args: { p_confirmation_id: REF } }]);   // nothing else from the body is used — least of all a digest
    expect(r.serviceRpcs).toEqual([]);
  });

  it("★ the route's server connection uses the service credential, for an attesting routine only, and is not told who the caller is", async () => {
    const route = readFileSync(new URL("../api/vault/grants/[action].ts", import.meta.url), "utf8");
    const svc = route.slice(route.indexOf("serviceRpc: async (fn, args) => {"), route.indexOf("openObject: async (path, signal) => {"));
    expect(svc.length).toBeGreaterThan(200);                                 // positive control: the block was found
    expect(svc).toMatch(/ATTESTING_ROUTINES as readonly string\[\]\)\.includes\(fn\)/);
    expect(svc).toMatch(/process\.env\.SUPABASE_SECRET_KEY/);
    expect(svc).not.toMatch(/jwt|userId|user\./);
    // …and the caller's own client is never built with that credential.
    expect(route.slice(route.indexOf("function fileViewingDeps"), route.indexOf("serviceRpc: async"))).toMatch(/getAuthedSupabaseClient\(jwt\)/);
  });

  it("file_view_state and turn_off_file_view reach their routines", async () => {
    r.answers.document_file_view_state = { data: [{ grant_id: GRANT, eligible: true, allowed: false, file_version: 2, estate_id: ESTATE, document_id: DOC, grantee_user_id: PERSON }], error: null, count: 1 } as never;
    expect(await (await post("file_view_state", { documentId: DOC })).json()).toEqual({ estateId: ESTATE, documentId: DOC, fileVersion: 2, grants: [{ grantId: GRANT, granteeUserId: PERSON, eligible: true, allowed: false, afterRelease: { eligible: false, instructed: false, withdrawable: false } }] });
    r.answers.turn_off_document_file_view = { data: "turned_off", error: null };
    expect(await (await post("turn_off_file_view", { grantId: GRANT })).json()).toEqual({ result: "turned_off" });
  });

  it("★ through the route's REAL wiring: the state read asks the caller's client for an exact count, and a capped list is 502", async () => {
    const rows = [GRANT, OTHER_GRANT].map((g) => ({ grant_id: g, eligible: true, allowed: false, file_version: 2, estate_id: ESTATE, document_id: DOC, grantee_user_id: PERSON }));
    // What the gateway answers when it caps the routine at two rows and the database produced three.
    r.answers.document_file_view_state = { data: rows, error: null, count: 3 } as never;
    const capped = await post("file_view_state", { documentId: DOC });
    expect([capped.status, await capped.json()]).toEqual([502, { error: "upstream_unexpected_shape" }]);
    expect(r.rpcs.find((c) => c.fn === "document_file_view_state")?.opts).toEqual({ count: "exact" });
    // The client reported no count at all (it was not asked, or could not say): refused the same way.
    r.answers.document_file_view_state = { data: rows, error: null };
    expect((await post("file_view_state", { documentId: DOC })).status).toBe(502);
    // Positive control: the same two rows with a matching count ARE served.
    r.answers.document_file_view_state = { data: rows, error: null, count: 2 } as never;
    expect((await post("file_view_state", { documentId: DOC })).status).toBe(200);
    // And no other routine is asked for a count.
    r.rpcs.length = 0;
    r.answers.turn_off_document_file_view = { data: "turned_off", error: null };
    await post("turn_off_file_view", { grantId: GRANT });
    expect(r.rpcs.map((c) => c.opts)).toEqual([undefined]);
  });

  it("★ every action the route accepts has a rate-limit bucket — an unregistered bucket fails closed and would refuse every call", () => {
    const route = readFileSync(new URL("../api/vault/grants/[action].ts", import.meta.url), "utf8");
    const set = route.slice(route.indexOf("const ACTIONS = new Set(["), route.indexOf("]);", route.indexOf("const ACTIONS = new Set([")));
    const actions = [...set.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    expect(actions).toEqual(expect.arrayContaining(["create", "list", "open_file", "prepare_file_view", "allow_file_view", "turn_off_file_view", "file_view_state", "prepare_after_release_file_view", "confirm_after_release_file_view", "withdraw_after_release_file_view", "submit_death_evidence"]));
    expect(actions.length).toBe(17);   // ★ 0078: + prepare/confirm/withdraw_after_release_file_view; 0079: + submit_death_evidence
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
    harness({ authorize: missing(code), release: missing(code), begin: missing(code), attest: missing(code), gate: missing(code), state: missing(code), allow: missing(code), turnOff: missing(code) });

  it.each([["PGRST202"], ["42883"]])("open_file (%s): no stored object is read and no byte is sent — for an owner as for anyone", async (code) => {
    const h = without0072(code);
    const r = await openDocumentFile(h.deps, DOC);
    expect(r.status === 404 || r.status === 502).toBe(true);
    expect(r.headers.get("Content-Type")).toBe("application/json");
    expect(Buffer.from(await bytesOf(r)).includes(Buffer.from("%PDF"))).toBe(false);
    expect(h.calls).toEqual(["authorize_document_file_open"]);
  });

  it.each([["PGRST202"], ["42883"]])("prepare_file_view and allow_file_view (%s): the gate cannot be passed, so nothing is read, attested or recorded", async (code) => {
    const h = without0072(code);
    const prepared = await prepareDocumentFileView(h.deps, BINDING);
    expect(prepared.status).toBe(502);
    expect(JSON.stringify(await prepared.json())).not.toContain("confirmationRef");
    const allowed = await allowDocumentFileView(h.deps, REF);
    expect(allowed.status).toBe(502);
    expect(h.calls).toEqual(["begin_document_file_view_confirmation", "authorize_document_file_view_allow"]);
  });

  it("★ an attempt authorized by an OLDER routine set (no approval id, no stored size, no attempt id) is not served on trust", async () => {
    const old = { opener: "grantee", storage_path: PATH, mime_type: "application/pdf", size_bytes: 10, file_version: 1, content_sha256: sha(V1), max_upload_bytes: 1024 * 1024 };
    const h = harness({ authorize: { data: [old], error: null } });
    expect(await refusalOf(await openDocumentFile(h.deps, DOC))).toBe(REFUSAL);
    expect(wasRead(h.calls)).toBe(false);
  });

  it("positive control — the same harness DOES read the object once the routines answer", async () => {
    const h = harness();
    await openDocumentFile(h.deps, DOC);
    expect(wasRead(h.calls)).toBe(true);
  });

  it("the only functions that can read a stored object are the bounded reader and the three actions tested above, and each action reads only through it", () => {
    const lib = readFileSync(new URL("../lib/vault/fileViewing.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const fns = [...lib.matchAll(/export async function (\w+)[\s\S]*?(?=\nexport |$)/g)];
    expect(fns.length).toBeGreaterThanOrEqual(5);                            // positive control: the functions were found
    expect(fns.filter((m) => /deps\.openObject\(/.test(m[0])).map((m) => m[1])).toEqual(["readBounded"]);
    expect(fns.filter((m) => /readBounded\(deps/.test(m[0])).map((m) => m[1]).sort()).toEqual(["openDocumentFile"]);
    // The two approval reads go through one helper, which reads only through the bounded reader.
    const helper = /async function digestOf\([\s\S]*?\n}\n/.exec(lib)?.[0] ?? "";
    expect(helper).toMatch(/readBounded\(deps/);
    // ★ 0078: the instruction's prepare and confirm attest the same digest through the same helper.
    expect(fns.filter((m) => /digestOf\(deps/.test(m[0])).map((m) => m[1]).sort()).toEqual(["allowDocumentFileView", "confirmAfterReleaseFileView", "prepareAfterReleaseFileView", "prepareDocumentFileView"]);
    const route = readFileSync(new URL("../api/vault/grants/[action].ts", import.meta.url), "utf8");
    expect((route.match(/\/storage\/v1\/object\//g) ?? []).length).toBe(1);  // one storage read in the route file: the injected `openObject`
    expect(route).not.toMatch(/\.storage\.from\(/);
    expect(readFileSync(new URL("../api/vault/documents.ts", import.meta.url), "utf8")).not.toMatch(/\.storage\b|createClient|storage\/v1/);
    expect((route.match(/createClient\(/g) ?? []).length).toBe(1);           // one service client in the route file: the injected `serviceRpc`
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

  it("the runbook's routine lists name exactly the twenty-one routines the migration creates", () => {
    const migration = readFileSync(new URL("../db/migrations/0072_20261201_vault_file_viewing.sql", import.meta.url), "utf8");
    const created = [...migration.matchAll(/create or replace function public\.([a-z_]+)\(/g)].map((m) => m[1]).sort();
    expect(created.length).toBe(21);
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

