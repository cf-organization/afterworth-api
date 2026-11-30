/**
 * LIVE FILE PROTECTION — entered through the ROUTE (api/claims/[action].ts), not through the library.
 *
 * ★ WHY THIS FILE EXISTS. The owner-immediate purge's retry budget was spent by `authorize_purge`, which the
 *   ROUTE called before the removal gate was asked. A test that starts at `purgeOne` starts after that call
 *   and cannot see it. These tests call the exported `POST` and `GET` handlers.
 *
 * ★ WHAT IS REAL AND WHAT IS NOT. The handlers, their parsing, ordering, status codes and the library are
 *   real. The two database clients, the JWT check, the rate limiter and the owner-notice drain are replaced
 *   at the module boundary; the database behind the clients is the small MODEL below. The same handler is
 *   driven against real PostgreSQL routines and a real outbox row by `scripts/verifyLiveFileProtection.mjs`
 *   (through `scripts/liveFileProtectionRoute.dbtest.ts`). No storage, no network, synthetic values only.
 *
 * ★ THE MODEL HAS NO TABLE ACCESS AND NO USER-TOKEN RECORD. `admin.from()` throws, and the user-token client
 *   knows only the owner gate — so a handler that read or wrote the queue directly, or recorded a result
 *   with the caller's token, would fail every test here rather than pass quietly.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ db: null as unknown as { authed(): unknown; admin(): unknown }, notices: 0 }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => h.db.admin() }));
vi.mock("../lib/auth.js", () => {
  class AuthError extends Error { kind = "invalid" as const; }
  return { AuthError, verifyJwt: async () => ({ jwt: "synthetic.jwt", userId: "owner" }), getAuthedSupabaseClient: () => h.db.authed() };
});
vi.mock("../lib/rateLimit.js", () => ({ enforce: async () => null }));
vi.mock("../lib/ownerNotices/drain.js", () => ({ OWNER_NOTICE_BATCH: 25, claimAndDeliverOwnerNotices: async () => { h.notices += 1; return { claimed: 0 }; } }));

import { GET, POST } from "../api/claims/[action].js";
import { GUARDED_HANDLER, isGuardedHandlerProof } from "../lib/storage/guardedRemoval.js";

const OUTBOX_ID = "0b000000-0000-4000-8000-000000000001";
const PATH = "estates/11111111-1111-4111-8111-111111111111/vault/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pdf";
const PATH_B = "estates/11111111-1111-4111-8111-111111111111/vault/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.pdf";   // same estate: the queue guard refuses a repoint into another
const CRON = "synthetic-cron-secret";

type Err = { code: string; message: string } | null;
type Row = { id: string; bucket: string; object_path: string; attempts: number; status: string; last_error: string | null; protected_count: number };
class Model {
  row: Row | null = { id: OUTBOX_ID, bucket: "documents", object_path: PATH, attempts: 9, status: "pending", last_error: null, protected_count: 0 };
  live = new Set<string>();
  authorizations = new Set<string>();
  isOwner = true;
  /** The queue entry's own estate. The path above is in estate 1111…; setting another estate here makes the row inconsistent. */
  rowEstate = "11111111-1111-4111-8111-111111111111";
  private consistent(r: Row) { return r.bucket !== "documents" || !r.object_path.startsWith("estates/") || r.object_path.startsWith(`estates/${this.rowEstate}/`); }
  /** null = migration 0070 present. Otherwise the code a missing routine is reported with. */
  missingRoutines: "PGRST202" | "42883" | null = null;
  /** Routines an operator has revoked: PostgreSQL answers 42501 "permission denied for function". */
  revoked = new Set<string>();
  gateMode: "ok" | "error" | "throw" = "ok";
  storageFails = false;
  /** Scripted: runs when storage is ENTERED — after the gate committed, before the record. */
  duringHandoff: (() => void) | null = null;
  recordFails = false;
  status: Record<string, unknown> | null = { attach_guard: true, claim_guard: true, authorization_guard: true, gate_callable: true, isolation: "read committed", live_paths_claimed_for_deletion: 0, ready: true };
  rpcs: string[] = [];
  records: Record<string, unknown>[] = [];
  removerCalls: string[] = [];
  batchReads = 0;
  private missing(): { data: null; error: Err } { return { data: null, error: { code: this.missingRoutines!, message: "routine not found" } }; }
  private denied(fn: string): { data: null; error: Err } { return { data: null, error: { code: "42501", message: `permission denied for function ${fn}` } }; }

  authed() {
    return { rpc: async (fn: string, _args: Record<string, unknown>): Promise<{ data: unknown; error: Err }> => {
      this.rpcs.push(fn);
      const r = this.row;
      if (fn === "authorize_purge") {                       // the 0039 routine: owner gate, THEN the charge
        if (!this.isOwner) return { data: null, error: { code: "42501", message: "not_estate_owner" } };
        r!.attempts += 1; return { data: [{ v_bucket: r!.bucket, v_path: r!.object_path }], error: null };
      }
      if (this.missingRoutines) return this.missing();
      if (this.revoked.has(fn)) return this.denied(fn);
      if (fn === "authorize_owner_purge") {
        if (!r || r.status === "purged") return { data: null, error: { code: "P0002", message: "outbox_not_found_or_purged" } };
        if (!this.isOwner) return { data: null, error: { code: "42501", message: "not_estate_owner" } };
        if (!this.consistent(r)) return { data: null, error: { code: "P0001", message: "storage_path_estate_mismatch" } };
        return { data: [{ v_bucket: r.bucket, v_path: r.object_path }], error: null };
      }
      throw new Error(`unexpected authed rpc ${fn}`);       // in particular: no record of any kind with the caller's token
    } };
  }
  admin() {
    return {
      rpc: async (fn: string, args: Record<string, unknown>): Promise<{ data: unknown; error: Err }> => {
        this.rpcs.push(fn);
        if (this.missingRoutines) return this.missing();
        if (this.revoked.has(fn)) return this.denied(fn);
        if (fn === "storage_removal_guard_status") return { data: this.status, error: null };
        if (fn === "select_storage_purge_batch") {
          this.batchReads += 1; const r = this.row;
          return { data: r && r.status !== "purged" && r.attempts < (args.p_max_attempts as number) && this.consistent(r) ? [{ id: r.id, bucket: r.bucket, object_path: r.object_path, attempts: r.attempts }] : [], error: null };
        }
        if (fn === "record_storage_purge_outcome") {         // bound to id AND bucket AND path, exactly as 0070 defines it
          this.records.push(args);
          if (this.recordFails) return { data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } };
          const r = this.row;
          if (!r || r.id !== args.p_outbox_id) return { data: "row_missing", error: null };
          if (r.bucket !== args.p_bucket || r.object_path !== args.p_path) return { data: "row_repointed", error: null };
          if (r.status === "purged") return { data: "already_purged", error: null };
          if (args.p_outcome !== "protected" && !this.authorizations.has(String(args.p_path))) return { data: "not_authorized", error: null };
          if (args.p_outcome === "removed") { r.status = "purged"; r.last_error = null; r.attempts += 1; }
          else if (args.p_outcome === "remove_failed") { r.status = "failed"; r.last_error = String(args.p_error); r.attempts += 1; }
          else { r.status = "failed"; r.last_error = "live_path_protected"; r.protected_count += 1; }
          return { data: "recorded", error: null };
        }
        if (fn !== "authorize_storage_removal") throw new Error(`unexpected admin rpc ${fn}`);
        if (this.gateMode === "throw") throw new Error("network down");
        if (this.gateMode === "error") return { data: null, error: { code: "XX000", message: "internal" } };
        return { data: (args.p_paths as string[]).map((p) => { if (this.live.has(p)) return { object_path: p, removable: false, reason: "live" };
          if (!(this.row && this.row.object_path === p && this.consistent(this.row)) && !this.authorizations.has(p)) return { object_path: p, removable: false, reason: "not_claimed" };
          this.authorizations.add(p); return { object_path: p, removable: true, reason: null }; }), error: null };
      },
      storage: { from: (_bucket: string) => ({ remove: async (paths: string[]) => { this.removerCalls.push(...paths); this.duringHandoff?.(); return { error: this.storageFails ? { message: "storage said no" } : null }; } }) },
      from: (table: string) => { throw new Error(`the handler touched table ${table} directly`); },
    };
  }
}

let m: Model;
let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  m = new Model(); h.db = m; h.notices = 0;
  process.env.SUPABASE_URL = "http://synthetic.invalid"; process.env.SUPABASE_SECRET_KEY = "synthetic-key"; process.env.CRON_SECRET = CRON;
  errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
const purge = () => POST(new Request("http://synthetic.invalid/api/claims/purge_document", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ outboxId: OUTBOX_ID }) }));
const cron = (action: string, secret: string | null = CRON) => GET(new Request(`http://synthetic.invalid/api/claims/${action}`, { headers: secret ? { authorization: `Bearer ${secret}` } : {} }));
const body = async (r: Response) => ({ status: r.status, json: await r.json() });
const S = (o: Record<string, unknown> & { selected: number }) => ({ drained: o.selected, processed: 0, removalAttempts: 0, purged: 0, failed: 0, protected: 0, alreadyPurged: 0, unrecorded: 0, removedUnrecorded: 0, guard: "ok", ...o });

describe("★ owner-immediate purge through the route: a guard outage spends no retry budget (finding 3)", () => {
  it("positive control — the 0039 routine the route USED to call does charge: nine becomes ten and the drain can no longer select the row", async () => {
    await m.authed().rpc("authorize_purge", { p_outbox_id: OUTBOX_ID });
    expect(m.row!.attempts).toBe(10);
    expect((await body(await cron("drain_purge_outbox"))).json).toMatchObject({ selected: 0, guard: "not_checked" });
  });
  it.each(["PGRST202", "42883"] as const)("0070 absent (%s): 503, zero remover calls, attempts still nine", async (code) => {
    m.missingRoutines = code;
    expect(await body(await purge())).toEqual({ status: 503, json: { error: "removal_guard_unavailable" } });
    expect(m.removerCalls).toEqual([]); expect(m.row).toMatchObject({ attempts: 9, status: "pending", last_error: null });
    expect(m.rpcs).toEqual(["authorize_owner_purge"]);                          // stopped there: nothing charged, nothing recorded
  });
  it.each(["error", "throw"] as const)("0070 present, gate %s: 503, zero remover calls, attempts still nine", async (mode) => {
    m.gateMode = mode;
    expect(await body(await purge())).toEqual({ status: 503, json: { error: "removal_guard_unavailable" } });
    expect(m.removerCalls).toEqual([]); expect(m.row).toMatchObject({ attempts: 9, status: "pending", last_error: null });
    expect(m.rpcs).toEqual(["authorize_owner_purge", "authorize_storage_removal"]);
  });
  it("…and ten outage taps later it is STILL nine; the guard returns and the scheduled drain selects and removes that same row", async () => {
    m.gateMode = "error";
    for (let i = 0; i < 10; i++) expect((await purge()).status).toBe(503);
    expect(m.row!.attempts).toBe(9); expect(m.removerCalls).toEqual([]);
    m.gateMode = "ok";
    expect((await body(await cron("drain_purge_outbox"))).json).toEqual(S({ selected: 1, processed: 1, removalAttempts: 1, purged: 1 }));
    expect(m.removerCalls).toEqual([PATH]); expect(m.row).toMatchObject({ status: "purged", attempts: 10 });
  });
  it("an operator pause (the routine revoked) is 503, not `forbidden` — and still counts nothing", async () => {
    m.revoked.add("authorize_owner_purge");
    expect(await body(await purge())).toEqual({ status: 503, json: { error: "removal_guard_unavailable" } });
    expect(m.removerCalls).toEqual([]); expect(m.row!.attempts).toBe(9); expect(m.rpcs).toEqual(["authorize_owner_purge"]);
  });
  it("the route never calls authorize_purge on any path", async () => {
    for (const setup of [() => undefined, () => { m.gateMode = "error"; }, () => { m.storageFails = true; }, () => { m.live.add(PATH); }, () => { m.isOwner = false; }]) {
      m = new Model(); h.db = m; setup(); await purge();
      expect(m.rpcs).not.toContain("authorize_purge");
    }
  });
  it("storage is called → the attempt IS charged: success 200 and ten; failure 502 and ten, still retryable by state", async () => {
    expect(await body(await purge())).toEqual({ status: 200, json: { purged: true, recorded: true } });
    expect(m.removerCalls).toEqual([PATH]); expect(m.row).toMatchObject({ attempts: 10, status: "purged" });
    m = new Model(); h.db = m; m.storageFails = true;
    expect(await body(await purge())).toEqual({ status: 502, json: { error: "storage_error" } });
    expect(m.removerCalls).toEqual([PATH]); expect(m.row).toMatchObject({ attempts: 10, status: "failed", last_error: "storage said no" });
  });
  it("the gate refuses a LIVE path: 409, storage not called, recorded as protected, and NOT charged", async () => {
    m.live.add(PATH);
    expect(await body(await purge())).toEqual({ status: 409, json: { error: "purge_blocked_live_path" } });
    expect(m.removerCalls).toEqual([]); expect(m.row).toMatchObject({ attempts: 9, status: "failed", last_error: "live_path_protected", protected_count: 1 });
    expect([...m.authorizations]).toEqual([]);
  });
  it("owner authorization is preserved: a non-owner is 403 before the gate is ever asked", async () => {
    m.isOwner = false;
    expect(await body(await purge())).toEqual({ status: 403, json: { error: "forbidden" } });
    expect(m.rpcs).toEqual(["authorize_owner_purge"]); expect(m.removerCalls).toEqual([]); expect(m.row!.attempts).toBe(9);
  });
});

describe("★ completion is bound to the item AND the path handed to storage — owner route", () => {
  it("the order is owner gate → removal gate → storage → the SERVICE-ROLE record, carrying id, bucket and path", async () => {
    await purge();
    expect(m.rpcs).toEqual(["authorize_owner_purge", "authorize_storage_removal", "record_storage_purge_outcome"]);
    expect(m.records).toEqual([{ p_outbox_id: OUTBOX_ID, p_bucket: "documents", p_path: PATH, p_outcome: "removed", p_error: null }]);
  });
  it("★ A is removed while its queue row is repointed to B: B's row is not updated and stays pending; the answer does not claim the queue was updated", async () => {
    m.duringHandoff = () => { m.row!.object_path = PATH_B; };
    expect(await body(await purge())).toEqual({ status: 200, json: { purged: true, recorded: false } });
    expect(m.removerCalls).toEqual([PATH]);                                    // A went to storage, and only A
    expect(m.row).toMatchObject({ object_path: PATH_B, status: "pending", attempts: 9, last_error: null });
    expect(m.records[0]).toMatchObject({ p_path: PATH });                      // the record named what was removed
    expect(errors.mock.calls.some((c) => String(c[0]).includes("NOT recorded") && c[1] === "row_repointed")).toBe(true);
    // B is then drained as its own item
    m.duringHandoff = null;
    expect((await body(await cron("drain_purge_outbox"))).json).toEqual(S({ selected: 1, processed: 1, removalAttempts: 1, purged: 1 }));
    expect(m.removerCalls).toEqual([PATH, PATH_B]);
  });
  it("★ the queue row DISAPPEARS before the record: 200 purged, recorded false, logged — never a silent success", async () => {
    m.duringHandoff = () => { m.row = null; };
    expect(await body(await purge())).toEqual({ status: 200, json: { purged: true, recorded: false } });
    expect(errors.mock.calls.some((c) => String(c[0]).includes("NOT recorded") && c[1] === "row_missing")).toBe(true);
  });
  it("★ the record fails at the DATABASE: recorded false, the row is not claimed as purged, and the drain retries it", async () => {
    m.recordFails = true;
    expect(await body(await purge())).toEqual({ status: 200, json: { purged: true, recorded: false } });
    expect(m.row).toMatchObject({ status: "pending", attempts: 9 });
    expect(errors.mock.calls.some((c) => String(c[0]).includes("NOT recorded") && c[1] === "error")).toBe(true);
    m.recordFails = false;
    expect((await body(await cron("drain_purge_outbox"))).json).toEqual(S({ selected: 1, processed: 1, removalAttempts: 1, purged: 1 }));
    expect(m.row).toMatchObject({ status: "purged", attempts: 10 });
  });
  it("a failed storage call whose record matches nothing is still 502, and nothing else is updated", async () => {
    m.storageFails = true; m.duringHandoff = () => { m.row!.object_path = PATH_B; };
    expect(await body(await purge())).toEqual({ status: 502, json: { error: "storage_error" } });
    expect(m.row).toMatchObject({ object_path: PATH_B, status: "pending", attempts: 9, last_error: null });
  });
  it("★ a late failure cannot reverse a recorded success", async () => {
    expect((await purge()).status).toBe(200);
    const purged = JSON.stringify(m.row);
    const late = await m.admin().rpc("record_storage_purge_outcome", { p_outbox_id: OUTBOX_ID, p_bucket: "documents", p_path: PATH, p_outcome: "remove_failed", p_error: "timed out" });
    expect(late.data).toBe("already_purged"); expect(JSON.stringify(m.row)).toBe(purged);
  });
});

describe("★ a queue entry claims only its own estate's files — through the route", () => {
  const OTHER_ESTATE = "22222222-2222-4222-8222-222222222222";
  /** An entry that already exists and is inconsistent: it belongs to estate 2222… and names a path in estate 1111…. */
  const inconsistent = () => { m.rowEstate = OTHER_ESTATE; m.row!.attempts = 0; };
  it("positive control: the same request for a same-estate entry is authorized, removed and recorded", async () => {
    m.row!.attempts = 0;
    expect(await body(await purge())).toEqual({ status: 200, json: { purged: true, recorded: true } });
    expect(m.removerCalls).toEqual([PATH]);
  });
  it("★ a fresh OWNER request for an already-inconsistent entry: 409, the gate is never asked, zero storage calls, no authorization, nothing charged", async () => {
    inconsistent();
    expect(await body(await purge())).toEqual({ status: 409, json: { error: "purge_blocked_estate_mismatch" } });
    expect(m.rpcs).toEqual(["authorize_owner_purge"]);                                  // stopped at the owner gate
    expect(m.removerCalls).toEqual([]); expect([...m.authorizations]).toEqual([]); expect(m.records).toEqual([]);
    expect(m.row).toMatchObject({ status: "pending", attempts: 0, protected_count: 0, last_error: null });
  });
  it("the owner gate still answers 403 first: a non-owner learns nothing about the mismatch", async () => {
    inconsistent(); m.isOwner = false;
    expect(await body(await purge())).toEqual({ status: 403, json: { error: "forbidden" } });
  });
  it("★ the SCHEDULED drain does not select it: zero storage calls, no authorization, nothing charged, owner notices still run", async () => {
    inconsistent();
    expect((await body(await cron("drain_outboxes"))).json).toEqual({ purge: S({ selected: 0, guard: "not_checked" }), ownerNotices: { claimed: 0 } });
    expect(m.removerCalls).toEqual([]); expect([...m.authorizations]).toEqual([]);
    expect(m.row).toMatchObject({ status: "pending", attempts: 0, protected_count: 0 }); expect(h.notices).toBe(1);
  });
});

describe("★ scheduled drain through the route: the report is what happened (finding 4)", () => {
  it("an empty queue reports `not_checked`, asks no gate, and the owner-notice half still runs", async () => {
    m.row = null;
    expect(await body(await cron("drain_outboxes"))).toEqual({ status: 200, json: { purge: S({ selected: 0, guard: "not_checked" }), ownerNotices: { claimed: 0 } } });
    expect(m.rpcs).toEqual(["select_storage_purge_batch"]); expect(h.notices).toBe(1);
  });
  it("a guard outage: selected 1, nothing attempted, the row untouched, the owner-notice half still runs", async () => {
    m.row!.attempts = 0; m.gateMode = "error";
    expect((await body(await cron("drain_outboxes"))).json).toEqual({ purge: S({ selected: 1, guard: "error" }), ownerNotices: { claimed: 0 } });
    expect(m.row).toMatchObject({ attempts: 0, status: "pending" }); expect(m.removerCalls).toEqual([]); expect(h.notices).toBe(1);
  });
  it.each(["PGRST202", "42883"] as const)("★ 0070 absent (%s): nothing selected, guard unavailable, zero remover calls, and the owner-notice half still runs", async (code) => {
    m.missingRoutines = code;
    expect((await body(await cron("drain_outboxes"))).json).toEqual({ purge: S({ selected: 0, guard: "unavailable" }), ownerNotices: { claimed: 0 } });
    expect(m.removerCalls).toEqual([]); expect(m.row).toMatchObject({ attempts: 9, status: "pending" }); expect(h.notices).toBe(1);
  });
  it("deletion paused (the batch routine revoked): guard unavailable, nothing removed, owner notices still run", async () => {
    m.revoked.add("select_storage_purge_batch");
    expect((await body(await cron("drain_outboxes"))).json).toEqual({ purge: S({ selected: 0, guard: "unavailable" }), ownerNotices: { claimed: 0 } });
    expect(m.removerCalls).toEqual([]); expect(h.notices).toBe(1);
  });
  it("★ A is removed while its row is repointed to B: reported as removed-but-unrecorded, not as purged; B stays pending", async () => {
    m.row!.attempts = 0; m.duringHandoff = () => { m.row!.object_path = PATH_B; };
    expect((await body(await cron("drain_outboxes"))).json).toEqual({ purge: S({ selected: 1, processed: 1, removalAttempts: 1, purged: 0, unrecorded: 1, removedUnrecorded: 1 }), ownerNotices: { claimed: 0 } });
    expect(m.row).toMatchObject({ object_path: PATH_B, status: "pending", attempts: 0 }); expect(h.notices).toBe(1);
  });
  it("★ the record fails at the database: `record_failed`, counts kept, owner notices still run", async () => {
    m.row!.attempts = 0; m.recordFails = true;
    expect((await body(await cron("drain_outboxes"))).json).toEqual({ purge: S({ selected: 1, processed: 1, removalAttempts: 1, unrecorded: 1, removedUnrecorded: 1, error: "record_failed" }), ownerNotices: { claimed: 0 } });
    expect(m.row).toMatchObject({ status: "pending", attempts: 0 }); expect(h.notices).toBe(1);
  });
  it("a protected row spends no storage retry: attempts unchanged, protected_count counted", async () => {
    m.live.add(PATH);
    expect((await body(await cron("drain_purge_outbox"))).json).toEqual(S({ selected: 1, processed: 1, protected: 1 }));
    expect(m.row).toMatchObject({ attempts: 9, protected_count: 1, last_error: "live_path_protected" }); expect(m.removerCalls).toEqual([]);
  });
  it("`drained` is still sent, equal to `selected`", async () => {
    const j = (await body(await cron("drain_purge_outbox"))).json as Record<string, unknown>;
    expect(j.drained).toBe(1); expect(j.drained).toBe(j.selected);
  });
});

describe("★ the read-only installation check through the route", () => {
  it("needs the cron secret", async () => {
    expect((await cron("removal_guard_status", null)).status).toBe(401);
    expect(m.rpcs).toEqual([]);
  });
  it("installed and ready: 200 with the database's answer — one routine asked, no queue read, no remover, no notice", async () => {
    expect(await body(await cron("removal_guard_status"))).toEqual({ status: 200, json: { handler: GUARDED_HANDLER, guard: "ok", ready: true, status: m.status } });
    expect(m.rpcs).toEqual(["storage_removal_guard_status"]);
    expect(m.batchReads).toBe(0); expect(m.removerCalls).toEqual([]); expect(h.notices).toBe(0);
    expect(m.row).toMatchObject({ attempts: 9, status: "pending" }); expect([...m.authorizations]).toEqual([]);
  });
  it("positive control — the same model DOES register a queue read and a remover call when the drain runs", async () => {
    await cron("drain_purge_outbox");
    expect(m.batchReads).toBe(1); expect(m.removerCalls).toEqual([PATH]);
  });
  it("0070 absent: 503 `unavailable`; installed but a guard disabled: 503 with ready false", async () => {
    m.missingRoutines = "PGRST202";
    expect(await body(await cron("removal_guard_status"))).toEqual({ status: 503, json: { handler: GUARDED_HANDLER, guard: "unavailable", ready: false, status: null } });
    m = new Model(); h.db = m; m.status = { ...m.status, attach_guard: false, ready: false };
    expect(await body(await cron("removal_guard_status"))).toMatchObject({ status: 503, json: { guard: "ok", ready: false } });
    expect(m.batchReads).toBe(0); expect(m.removerCalls).toEqual([]);
  });
  it("★ only the handler's own answer is proof of the guarded handler — the real responses, put to the real predicate", async () => {
    const seen = async (r: Response) => ({ status: r.status, contentType: r.headers.get("content-type"), body: await r.text() });
    expect(isGuardedHandlerProof(await seen(await cron("removal_guard_status")))).toBe(true);            // installed
    m.missingRoutines = "42883";
    expect(isGuardedHandlerProof(await seen(await cron("removal_guard_status")))).toBe(true);            // guarded handler, database not yet migrated
    m.missingRoutines = null;
    expect(isGuardedHandlerProof(await seen(await cron("removal_guard_status", null)))).toBe(false);     // the route's own 401: an authentication challenge
    expect(isGuardedHandlerProof(await seen(await cron("removal_guard_status", "wrong")))).toBe(false);
    expect(isGuardedHandlerProof(await seen(await cron("no_such_action")))).toBe(false);                 // 404
    expect(isGuardedHandlerProof(await seen(await cron("drain_purge_outbox")))).toBe(false);             // a 200 with JSON from ANOTHER handler
  });
});
