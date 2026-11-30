/**
 * LIVE FILE PROTECTION — the three removal paths, against a scripted storage remover.
 *
 * ★ WHAT THIS FILE PROVES AND WHAT IT CANNOT. The `World` below MODELS the two database rules of
 *   migration 0070 (an attach is refused for a path claimed for deletion; a claim is refused for a live
 *   path) and the gate (`authorize_storage_removal`), so the ORCHESTRATION can be driven through every
 *   ordering. It proves which paths reach the remover. It does not prove the SQL — the triggers, the
 *   locks, the grants and the real `replace_vault_document` / `delete_vault_document` are proven against
 *   Postgres by `scripts/verifyLiveFileProtection.mjs`. No test here is named as if it did.
 *
 * ★ NO STORAGE, NO NETWORK, NO DATABASE. Synthetic paths only. The remover is a script that records
 *   every path it is handed and can be told to fail.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  drainOutbox, emptyDrain, GUARDED_BUCKET, GUARDED_HANDLER, isGuardedHandlerProof, LIVE_PATH_PROTECTED, makePurgeRecorder, makeRemovalGate, purgeAndRecord, purgeOne, queueReflects,
  readGuardInstallation, readPurgeBatch, removalWasAttempted, removeGuarded, settlePurgeHalf, sweepClaimed,
  type DrainSummary, type GateAnswer, type OutboxRow, type PurgeRecorder, type RecordAnswer, type RemovalGate,
} from "../lib/storage/guardedRemoval.js";

const ROOT = join(__dirname, "..");
const E = "11111111-1111-4111-8111-111111111111";
const VAULT_A = `estates/${E}/vault/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pdf`;
const VAULT_B = `estates/${E}/vault/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa-r1.pdf`;
const VAULT_C = `estates/${E}/vault/cccccccc-cccc-4ccc-8ccc-cccccccccccc.pdf`;
const EVIDENCE = `estates/${E}/claim-evidence/dddddddd-dddd-4ddd-8ddd-dddddddddddd.pdf`;
const ORPHAN = `estates/${E}/vault/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.pdf`;

type QueueRow = OutboxRow & { status: string; last_error: string | null; protected_count: number; protected_at: number | null; estate_id?: string };
const fresh = { status: "pending", last_error: null, protected_count: 0, protected_at: null } as const;

/** A full drain summary from the fields a test cares about; `drained` always mirrors `selected`. */
const S = (o: Partial<DrainSummary> & { selected: number }): DrainSummary => ({
  drained: o.selected, processed: 0, removalAttempts: 0, purged: 0, failed: 0, protected: 0, alreadyPurged: 0, unrecorded: 0, removedUnrecorded: 0, guard: "ok", ...o,
});

/** A model of the rules migration 0070 enforces, plus a scripted remover. */
class World {
  live = new Set<string>();                                         // documents.storage_path
  outbox = new Map<string, QueueRow>();
  /** MUTANT SWITCH: false models a record keyed by id alone — the queue write as first reviewed. */
  bindRecordToPath = true;
  /** MUTANT SWITCH: true lets a late failure overwrite a recorded success. */
  lateFailureReverses = false;
  /** Scripted: the record call fails at the database this many times. */
  recordErrors = 0;
  recordCalls: [string, string, string, string][] = [];
  private clock = 0;
  orphanClaims = new Map<string, { status: string; attempts: number; last_error: string | null }>();
  /** storage_removal_authorizations — written by the gate, never changed, never removed, tied to nothing. */
  authorizations = new Set<string>();
  /** MUTANT SWITCH: false models the gate as first reviewed — it answers from the mutable queue and persists nothing. */
  persistAuthorization = true;
  /** Scripted: runs when the remover is ENTERED, i.e. after the gate's answer has committed and before storage acts. */
  duringHandoff: ((path: string) => void) | null = null;
  bytes = new Set<string>();                                        // objects that exist in storage
  removerCalls: string[] = [];
  failNext: string[] = [];                                          // scripted: these removes fail once
  gateMode: "ok" | "unavailable" | "error" = "ok";
  gateCalls = 0;
  private n = 0;

  /** MUTANT SWITCH: false models the rules before the estate binding — any row for a path is a claim on it. */
  bindEstate = true;
  /** storage_outbox_estate_consistent: an estate-scoped key must continue with the row's own estate id. Rows the model creates without an estate take it from their path. */
  consistent(r: QueueRow) { return r.bucket !== GUARDED_BUCKET || !r.object_path.startsWith("estates/") || r.object_path.startsWith(`estates/${r.estate_id ?? r.object_path.split("/")[1]}/`); }
  private counts(r: QueueRow) { return !this.bindEstate || this.consistent(r); }
  claimed(path: string) { return [...this.outbox.values()].some((r) => r.object_path === path && this.counts(r)) || this.orphanClaims.has(path) || this.authorizations.has(path); }
  /** A row written BEFORE the estate rule existed: it belongs to `estate` and names a path in another estate. */
  legacyCrossEstate(estate: string, path: string): QueueRow { const row = { id: `outbox-${++this.n}`, bucket: GUARDED_BUCKET, object_path: path, attempts: 0, ...fresh, estate_id: estate };
    this.outbox.set(row.id, row); return row; }
  /** The queue's guard for a new or changed row, estate included. */
  enqueueFor(estate: string, path: string): QueueRow { const row = { id: `outbox-${this.n + 1}`, bucket: GUARDED_BUCKET, object_path: path, attempts: 0, ...fresh, estate_id: estate };
    if (!this.consistent(row)) throw new Error("storage_path_estate_mismatch"); if (this.live.has(path)) throw new Error("storage_path_live"); this.n += 1; this.outbox.set(row.id, row); return row; }
  setEstate(id: string, estate: string) { const r = { ...this.outbox.get(id)!, estate_id: estate }; if (!this.consistent(r)) throw new Error("storage_path_estate_mismatch"); this.outbox.set(id, r); }
  /** authorize_owner_purge, for the owner of `ownsEstate`. */
  ownerGate(id: string, ownsEstate: string): { bucket: string; path: string } { const r = this.outbox.get(id);
    if (!r || r.status === "purged") throw new Error("outbox_not_found_or_purged");
    if ((r.estate_id ?? r.object_path.split("/")[1]) !== ownsEstate) throw new Error("not_estate_owner");
    if (this.bindEstate && !this.consistent(r)) throw new Error("storage_path_estate_mismatch");
    return { bucket: r.bucket, path: r.object_path }; }
  /** Queue maintenance and estate deletion, as the database allows them: the outbox row simply goes. */
  dropOutboxRowsFor(path: string) { for (const [id, r] of this.outbox) if (r.object_path === path) this.outbox.delete(id); }
  repointOutboxRow(id: string, to: string) { const r = { ...this.outbox.get(id)!, object_path: to }; if (r.estate_id !== undefined && !this.consistent(r)) throw new Error("storage_path_estate_mismatch");
    if (this.live.has(to)) throw new Error("storage_path_live"); this.outbox.set(id, r); }
  /** RULE 1 — attach. Throws exactly as the trigger raises. */
  attach(path: string) { if (this.claimed(path)) throw new Error("storage_path_claimed_for_deletion"); this.live.add(path); this.bytes.add(path); }
  /** RULE 2 — claim into the outbox. */
  enqueue(path: string): OutboxRow { if (this.live.has(path)) throw new Error("storage_path_live");
    const row = { id: `outbox-${++this.n}`, bucket: GUARDED_BUCKET, object_path: path, attempts: 0, ...fresh };
    this.outbox.set(row.id, row); return row; }
  replace(from: string, to: string) { this.attach(to); this.live.delete(from); return this.enqueue(from); }
  remove(path: string) { this.live.delete(path); return this.enqueue(path); }
  /** A row that ALREADY breaks the rule (written before 0070): a live path with a pending purge. */
  legacyConflict(path: string): OutboxRow { this.live.add(path); this.bytes.add(path);
    const row = { id: `outbox-${++this.n}`, bucket: GUARDED_BUCKET, object_path: path, attempts: 0, ...fresh };
    this.outbox.set(row.id, row); return row; }
  claimOrphans(candidates: string[]) { const out: string[] = [];
    for (const p of [...candidates].sort()) { if (this.live.has(p)) continue;
      const c = this.orphanClaims.get(p); this.orphanClaims.set(p, c ? { ...c, attempts: c.attempts + 1 } : { status: "pending", attempts: 0, last_error: null }); out.push(p); }
    return out; }

  gate: RemovalGate = async (paths): Promise<GateAnswer> => {
    this.gateCalls += 1;
    if (this.gateMode !== "ok") return { ok: false, why: this.gateMode };
    return { ok: true, rows: [...paths].sort().map((p) => {
      if (this.live.has(p)) return { object_path: p, removable: false, reason: "live" };
      if (!this.claimed(p)) return { object_path: p, removable: false, reason: "not_claimed" };
      if (this.persistAuthorization) this.authorizations.add(p);    // persisted BEFORE the answer, under the same lock
      return { object_path: p, removable: true, reason: null };
    }) };
  };
  remover = async (_bucket: string, path: string): Promise<string | null> => {
    this.removerCalls.push(path);
    this.duringHandoff?.(path);
    const i = this.failNext.indexOf(path);
    if (i >= 0) { this.failNext.splice(i, 1); return "storage said no"; }
    this.bytes.delete(path); return null;
  };
  /** record_storage_purge_outcome, as migration 0070 defines it: bound to the id AND the bucket and path. */
  recorder: PurgeRecorder = async (item, outcome, error): Promise<RecordAnswer> => {
    this.recordCalls.push([item.id, item.bucket, item.path, outcome]);
    if (this.recordErrors > 0) { this.recordErrors -= 1; return "error"; }
    const r = this.outbox.get(item.id);
    if (r === undefined) return "row_missing";
    if (this.bindRecordToPath && (r.bucket !== item.bucket || r.object_path !== item.path)) return "row_repointed";
    if (r.status === "purged" && !(this.lateFailureReverses && outcome === "remove_failed")) return "already_purged";
    if (outcome !== "protected" && this.bindRecordToPath && !this.authorizations.has(item.path)) return "not_authorized";
    if (outcome === "removed") this.outbox.set(item.id, { ...r, status: "purged", last_error: null, attempts: r.attempts + 1 });
    else if (outcome === "remove_failed") this.outbox.set(item.id, { ...r, status: "failed", last_error: error ?? "unknown", attempts: r.attempts + 1 });
    else this.outbox.set(item.id, { ...r, status: "failed", last_error: LIVE_PATH_PROTECTED, protected_count: r.protected_count + 1, protected_at: ++this.clock });
    return "recorded";
  };
  drainDeps() { return { gate: this.gate, remove: this.remover, record: this.recorder }; }
  /** select_storage_purge_batch: never-refused rows first (in queue order), then refused rows, least recently checked first. */
  batch(max = 50, maxAttempts = 10): QueueRow[] {
    const order = [...this.outbox.values()];
    return order.filter((r) => r.status !== "purged" && r.attempts < maxAttempts && this.counts(r))
      .sort((a, b) => (a.protected_at ?? -1) - (b.protected_at ?? -1) || order.indexOf(a) - order.indexOf(b)).slice(0, max);
  }
  record = async (path: string, ok: boolean, error: string | null) => { const c = this.orphanClaims.get(path)!;
    this.orphanClaims.set(path, ok ? { ...c, status: "purged", last_error: null } : { ...c, status: "failed", last_error: error }); };
  deps() { return { gate: this.gate, remove: this.remover }; }
  pending() { return [...this.outbox.values()].filter((r) => r.status !== "purged"); }
  /** THE INVARIANT: no path that is live was ever handed to the remover, and no live path lost its bytes. */
  assertNoLiveFileTouched() {
    for (const p of this.live) { expect(this.removerCalls, `live path handed to the remover: ${p}`).not.toContain(p); expect(this.bytes.has(p)).toBe(true); }
  }
}

describe("positive controls — the model and the scripted remover can show a violation", () => {
  it("an UNGATED remove of a live path is visible to the invariant check", async () => {
    const w = new World(); w.attach(VAULT_A);
    await w.remover(GUARDED_BUCKET, VAULT_A);                       // what the old code did
    expect(w.removerCalls).toEqual([VAULT_A]);
    expect(() => w.assertNoLiveFileTouched()).toThrow();
  });
  it("the scripted remover records every path it is handed, and can be told to fail", async () => {
    const w = new World(); w.failNext = [VAULT_A];
    expect(await w.remover(GUARDED_BUCKET, VAULT_A)).toBe("storage said no");
    expect(await w.remover(GUARDED_BUCKET, VAULT_A)).toBeNull();
    expect(w.removerCalls).toEqual([VAULT_A, VAULT_A]);
  });
});

describe("owner-immediate purge", () => {
  it("a genuinely retired object is removed; the live replacement is not touched", async () => {
    const w = new World(); w.attach(VAULT_A); const row = w.replace(VAULT_A, VAULT_B);
    expect(await purgeOne(w.deps(), { bucket: row.bucket, path: row.object_path })).toEqual({ kind: "purged" });
    expect(w.removerCalls).toEqual([VAULT_A]); w.assertNoLiveFileTouched();
  });
  it("★ a LIVE path with a pending purge (a pre-0070 conflict) is never passed to the remover", async () => {
    const w = new World(); const row = w.legacyConflict(VAULT_A);
    expect(await purgeOne(w.deps(), { bucket: row.bucket, path: row.object_path })).toEqual({ kind: "protected", reason: "live" });
    expect(w.removerCalls).toEqual([]); w.assertNoLiveFileTouched();
  });
  it("★ a path already claimed for deletion cannot subsequently be attached — replacing back is refused", () => {
    const w = new World(); w.attach(VAULT_A); w.replace(VAULT_A, VAULT_B);
    expect(() => w.replace(VAULT_B, VAULT_A)).toThrow("storage_path_claimed_for_deletion");
    expect([...w.live]).toEqual([VAULT_B]);
  });
  it("a failed remove can be retried safely: one more remover call, then purged", async () => {
    const w = new World(); w.attach(VAULT_A); const row = w.remove(VAULT_A); w.failNext = [VAULT_A];
    expect(await purgeOne(w.deps(), { bucket: row.bucket, path: row.object_path })).toEqual({ kind: "failed", error: "storage said no" });
    expect(() => w.attach(VAULT_A)).toThrow("storage_path_claimed_for_deletion");   // still claimed between attempts
    expect(await purgeOne(w.deps(), { bucket: row.bucket, path: row.object_path })).toEqual({ kind: "purged" });
    expect(w.removerCalls).toEqual([VAULT_A, VAULT_A]);
  });
  it("★ the gate is unreachable → nothing is removed, and the result says so", async () => {
    for (const mode of ["unavailable", "error"] as const) {
      const w = new World(); w.attach(VAULT_A); const row = w.remove(VAULT_A); w.gateMode = mode;
      expect(await purgeOne(w.deps(), { bucket: row.bucket, path: row.object_path })).toEqual({ kind: "guard", why: mode });
      expect(w.removerCalls).toEqual([]);
    }
  });
  it("a path nothing has claimed is not removed", async () => {
    const w = new World(); w.bytes.add(VAULT_C);
    expect(await purgeOne(w.deps(), { bucket: GUARDED_BUCKET, path: VAULT_C })).toEqual({ kind: "protected", reason: "not_claimed" });
    expect(w.removerCalls).toEqual([]);
  });
});

describe("scheduled purge drain", () => {
  it("★ retired rows are purged, a live-path row is marked and never removed, and one row's failure does not hide another's success", async () => {
    const w = new World();
    w.attach(VAULT_A); w.replace(VAULT_A, VAULT_B);                 // retire A
    w.attach(VAULT_C); const cRow = w.remove(VAULT_C);              // retire C — its remove will fail once
    const conflict = w.legacyConflict(EVIDENCE);                    // a live claim-evidence file with a pending purge
    w.failNext = [VAULT_C];
    const s = await drainOutbox(w.drainDeps(), w.pending());
    expect(s).toEqual(S({ selected: 3, processed: 3, removalAttempts: 2, purged: 1, failed: 1, protected: 1, guard: "ok" }));
    expect(w.removerCalls.sort()).toEqual([VAULT_A, VAULT_C].sort());
    expect(w.removerCalls).not.toContain(EVIDENCE); w.assertNoLiveFileTouched();
    expect(w.outbox.get(conflict.id)).toMatchObject({ status: "failed", last_error: LIVE_PATH_PROTECTED, attempts: 0, protected_count: 1 });   // no storage retry spent
    expect(w.outbox.get(cRow.id)).toMatchObject({ status: "failed", last_error: "storage said no", attempts: 1 });

    // retry: the failed row is purged; the protected row is asked again and still never removed
    const before = w.removerCalls.length;
    const s2 = await drainOutbox(w.drainDeps(), w.pending());
    expect(s2).toEqual(S({ selected: 2, processed: 2, removalAttempts: 1, purged: 1, failed: 0, protected: 1, guard: "ok" }));
    expect(w.removerCalls.slice(before)).toEqual([VAULT_C]); w.assertNoLiveFileTouched();
    expect(w.outbox.get(conflict.id)).toMatchObject({ status: "failed", attempts: 0, protected_count: 2 });
  });
  it("★ a path attached AFTER the batch was selected is not passed to the remover", async () => {
    const w = new World(); const stale: OutboxRow = { id: "stale-1", bucket: GUARDED_BUCKET, object_path: VAULT_A, attempts: 0 };
    w.outbox.set(stale.id, { ...stale, ...fresh });      // the batch holds this row…
    w.outbox.delete(stale.id); w.attach(VAULT_A);                                    // …the claim is gone and the path is attached
    w.outbox.set(stale.id, { ...stale, ...fresh });      // (the worker still has the row in hand)
    const s = await drainOutbox(w.drainDeps(), [stale]);
    expect(s).toMatchObject({ purged: 0, protected: 1 }); expect(w.removerCalls).toEqual([]); w.assertNoLiveFileTouched();
  });
  it("★ the gate is unreachable → the drain stops, removes nothing, and leaves every row untouched", async () => {
    const w = new World(); w.attach(VAULT_A); w.remove(VAULT_A); w.attach(VAULT_C); w.remove(VAULT_C); w.gateMode = "unavailable";
    const snapshot = JSON.stringify([...w.outbox.values()]);
    const s = await drainOutbox(w.drainDeps(), w.pending());
    expect(s).toEqual(S({ selected: 2, processed: 0, removalAttempts: 0, purged: 0, failed: 0, protected: 0, guard: "unavailable" }));
    expect(w.removerCalls).toEqual([]); expect(w.gateCalls).toBe(1);                // stopped at the first row
    expect(JSON.stringify([...w.outbox.values()])).toBe(snapshot);                  // no attempts counted, nothing marked
  });
  it("a row naming another bucket is not removed", async () => {
    const w = new World();
    const s = await drainOutbox(w.drainDeps(), [{ id: "x", bucket: "avatars", object_path: "a.png", attempts: 0 }].map((r) => { w.outbox.set(r.id, { ...r, ...fresh }); return r; }));
    expect(s).toMatchObject({ purged: 0, protected: 1, removalAttempts: 0, guard: "not_checked" }); expect(w.removerCalls).toEqual([]); expect(w.gateCalls).toBe(0);
  });
});

describe("★ the authorization survives the gap before storage acts (finding 1)", () => {
  const E2 = "22222222-2222-4222-8222-222222222222";
  const OTHER = `estates/${E2}/vault/ffffffff-ffff-4fff-8fff-ffffffffffff.pdf`;
  /** What can happen to the queue between the gate's commit and the storage call. */
  const GAPS: readonly [string, (w: World, rowId: string) => void][] = [
    ["queue maintenance deletes the outbox row", (w) => w.dropOutboxRowsFor(VAULT_A)],
    ["the service role repoints the outbox row at another retired path", (w, id) => w.repointOutboxRow(id, OTHER)],
    ["the estate is deleted and its outbox rows cascade away", (w) => { for (const [id, r] of w.outbox) if (r.object_path.startsWith(`estates/${E}/`)) w.outbox.delete(id); }],
  ];
  it.each(GAPS)("%s → the authorized path is still not attachable, and no live file reaches the remover", async (_name, gap) => {
    const w = new World(); w.attach(VAULT_A); const row = w.remove(VAULT_A);
    let attachError = "";
    w.duringHandoff = () => { gap(w, row.id); try { w.attach(VAULT_A); } catch (e) { attachError = (e as Error).message; } };
    expect(await purgeOne(w.deps(), { bucket: row.bucket, path: row.object_path })).toEqual({ kind: "purged" });
    expect(attachError).toBe("storage_path_claimed_for_deletion");   // refused while the remove was in flight
    expect(w.live.has(VAULT_A)).toBe(false); w.assertNoLiveFileTouched();
    expect(() => w.attach(VAULT_A)).toThrow("storage_path_claimed_for_deletion");   // and for ever after
  });
  it.each(GAPS)("MUTANT, %s, gate persists nothing → the path IS attached in the gap and a LIVE file is removed", async (_name, gap) => {
    const w = new World(); w.persistAuthorization = false; w.attach(VAULT_A); const row = w.remove(VAULT_A);
    w.duringHandoff = () => { gap(w, row.id); w.attach(VAULT_A); };              // accepted: nothing remembers the release
    await purgeOne(w.deps(), { bucket: row.bucket, path: row.object_path });
    expect(w.live.has(VAULT_A)).toBe(true);
    expect(() => w.assertNoLiveFileTouched()).toThrow();                         // the defect, visible to the invariant
  });
  it("a live path never acquires an authorization, however often the gate is asked", async () => {
    const w = new World(); const row = w.legacyConflict(VAULT_A);
    for (let i = 0; i < 3; i++) expect(await purgeOne(w.deps(), { bucket: row.bucket, path: row.object_path })).toEqual({ kind: "protected", reason: "live" });
    expect([...w.authorizations]).toEqual([]); expect(w.removerCalls).toEqual([]);
  });
  it("positive control and retry: a retired object is removed, and a failed remove retries from the authorization even after its queue row is gone", async () => {
    const w = new World(); w.attach(VAULT_A); const row = w.remove(VAULT_A); w.failNext = [VAULT_A];
    expect(await purgeOne(w.deps(), { bucket: row.bucket, path: row.object_path })).toEqual({ kind: "failed", error: "storage said no" });
    expect([...w.authorizations]).toEqual([VAULT_A]);
    w.dropOutboxRowsFor(VAULT_A);                                                // the queue row goes between attempts
    expect(await purgeOne(w.deps(), { bucket: GUARDED_BUCKET, path: VAULT_A })).toEqual({ kind: "purged" });
    expect(w.removerCalls).toEqual([VAULT_A, VAULT_A]); expect(w.bytes.has(VAULT_A)).toBe(false);
  });
});

describe("★ the drain summary says what happened (finding 4)", () => {
  const three = () => { const w = new World(); for (const p of [VAULT_A, VAULT_C, ORPHAN]) { w.attach(p); w.remove(p); } return w; };
  it("an EMPTY queue: the gate was not asked, and the summary does not claim it is ok", async () => {
    const w = new World();
    const s = await drainOutbox(w.drainDeps(), []);
    expect(s).toEqual(S({ selected: 0, processed: 0, removalAttempts: 0, purged: 0, failed: 0, protected: 0, guard: "not_checked" }));
    expect(w.gateCalls).toBe(0);
    w.gateMode = "unavailable";                                                  // …and it is the same answer when the gate is in fact broken
    expect((await drainOutbox(w.drainDeps(), [])).guard).toBe("not_checked");
  });
  it("the gate fails on the FIRST row: selected 3, nothing processed, nothing attempted", async () => {
    const w = three(); w.gateMode = "error";
    const s = await drainOutbox(w.drainDeps(), w.pending());
    expect(s).toEqual(S({ selected: 3, processed: 0, removalAttempts: 0, purged: 0, failed: 0, protected: 0, guard: "error" }));
    expect(w.gateCalls).toBe(1); expect(w.removerCalls).toEqual([]);
  });
  it("the gate fails AFTER an earlier row was processed: the completed work is kept, the rest is untouched", async () => {
    const w = three(); const rows = w.pending();
    const real = w.gate; let n = 0;
    const flaky: RemovalGate = async (paths) => (++n === 2 ? { ok: false, why: "unavailable" } : real(paths));
    const s = await drainOutbox({ gate: flaky, remove: w.remover, record: w.recorder }, rows);
    expect(s).toEqual(S({ selected: 3, processed: 1, removalAttempts: 1, purged: 1, failed: 0, protected: 0, guard: "unavailable" }));
    expect(w.removerCalls).toEqual([rows[0]!.object_path]);
    expect(w.outbox.get(rows[0]!.id)).toMatchObject({ status: "purged", attempts: 1 });
    for (const r of rows.slice(1)) expect(w.outbox.get(r.id)).toMatchObject({ status: "pending", attempts: 0, last_error: null });
  });
  it("rows selected and removal attempts are different numbers: a protected row is selected and processed, and storage is never called for it", async () => {
    const w = new World(); w.legacyConflict(VAULT_A);
    const s = await drainOutbox(w.drainDeps(), w.pending());
    expect(s).toEqual(S({ selected: 1, processed: 1, removalAttempts: 0, purged: 0, failed: 0, protected: 1, guard: "ok" }));
  });
  it("an exception part-way keeps the counts earned before it, and is reported — never thrown", async () => {
    const w = three(); const rows = w.pending(); let n = 0;
    const s = await drainOutbox({ gate: w.gate, record: w.recorder, remove: async (b, p) => { if (++n === 2) throw new Error("storage client blew up"); return w.remover(b, p); } }, rows);
    expect(s).toEqual(S({ selected: 3, processed: 1, removalAttempts: 2, purged: 1, error: "purge_failed" }));
  });
  it("`drained` is kept as an alias of `selected` — equal in every summary, including the empty one", async () => {
    const w = three(); w.legacyConflict(EVIDENCE);
    const s = await drainOutbox(w.drainDeps(), w.pending());
    expect(s.drained).toBe(4); expect(s.drained).toBe(s.selected); expect(s.purged).toBe(3);        // 4 handed over, 3 removed: it never meant "removed"
    expect(emptyDrain("unavailable")).toEqual(S({ selected: 0, guard: "unavailable" }));
  });
  it("the sweep: nothing claimed is `not_checked`, and remover calls are counted apart from paths claimed", async () => {
    const w = new World();
    expect(await sweepClaimed({ ...w.deps(), record: w.record }, [])).toEqual({ guard: "not_checked", claimed: 0, removalAttempts: 0, removed: [], protected: 0, failed: 0 });
    expect(w.gateCalls).toBe(0);
    w.attach(VAULT_A);                                                           // a live path fed in: claimed 1, attempted 0
    expect(await sweepClaimed({ ...w.deps(), record: w.record }, [VAULT_A])).toMatchObject({ guard: "ok", claimed: 1, removalAttempts: 0, protected: 1 });
  });
  it("removalWasAttempted is true exactly when storage was called", async () => {
    expect(removalWasAttempted({ kind: "purged" })).toBe(true);
    expect(removalWasAttempted({ kind: "failed", error: "x" })).toBe(true);
    expect(removalWasAttempted({ kind: "protected", reason: "live" })).toBe(false);
    expect(removalWasAttempted({ kind: "guard", why: "unavailable" })).toBe(false);
  });
});

describe("★ completion is bound to the exact queue item AND the bucket and path handed to storage", () => {
  const E2 = "22222222-2222-4222-8222-222222222222";
  const RETIRED_B = `estates/${E2}/vault/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.pdf`;
  /** A retired A with its queue row, and a retired B (bytes present) that the row can be repointed at. */
  const setup = () => { const w = new World(); w.attach(VAULT_A); const row = w.remove(VAULT_A); w.bytes.add(RETIRED_B); return { w, row }; };

  it("positive control: the repoint really moves the row, and an id-only record really would mark it", async () => {
    const { w, row } = setup(); w.repointOutboxRow(row.id, RETIRED_B);
    expect(w.outbox.get(row.id)!.object_path).toBe(RETIRED_B);
    w.bindRecordToPath = false;
    expect(await w.recorder({ id: row.id, bucket: GUARDED_BUCKET, path: VAULT_A }, "removed", null)).toBe("recorded");
    expect(w.outbox.get(row.id)).toMatchObject({ object_path: RETIRED_B, status: "purged" });    // B marked purged; B's bytes untouched
    expect(w.bytes.has(RETIRED_B)).toBe(true);
  });
  it("★ OWNER route: A is removed while its row is repointed to B → B's row is NOT updated, B stays pending, and the record says so", async () => {
    const { w, row } = setup();
    w.duringHandoff = () => w.repointOutboxRow(row.id, RETIRED_B);
    const r = await purgeAndRecord(w.drainDeps(), { id: row.id, bucket: row.bucket, path: row.object_path });
    expect(r).toEqual({ result: { kind: "purged" }, guard: "ok", record: "row_repointed" });
    expect(queueReflects(r.record!)).toBe(false);
    expect(w.removerCalls).toEqual([VAULT_A]); expect(w.bytes.has(VAULT_A)).toBe(false);          // A is gone…
    expect(w.outbox.get(row.id)).toMatchObject({ object_path: RETIRED_B, status: "pending", attempts: 0, last_error: null });   // …and B is exactly as the repoint left it
    expect(w.bytes.has(RETIRED_B)).toBe(true);
    expect(w.recordCalls).toEqual([[row.id, GUARDED_BUCKET, VAULT_A, "removed"]]);               // the record carried what was REMOVED, not what the row says now
    expect(() => w.attach(VAULT_A)).toThrow("storage_path_claimed_for_deletion");                 // A is still not attachable
  });
  it("★ SCHEDULED drain: the same — and B is then removed by the next drain, as its own item", async () => {
    const { w, row } = setup();
    w.duringHandoff = () => { w.duringHandoff = null; w.repointOutboxRow(row.id, RETIRED_B); };
    const s = await drainOutbox(w.drainDeps(), w.batch());
    expect(s).toEqual(S({ selected: 1, processed: 1, removalAttempts: 1, purged: 0, unrecorded: 1, removedUnrecorded: 1 }));
    expect(w.outbox.get(row.id)).toMatchObject({ object_path: RETIRED_B, status: "pending", attempts: 0 });
    const s2 = await drainOutbox(w.drainDeps(), w.batch());
    expect(s2).toEqual(S({ selected: 1, processed: 1, removalAttempts: 1, purged: 1 }));
    expect(w.removerCalls).toEqual([VAULT_A, RETIRED_B]);
    expect(w.outbox.get(row.id)).toMatchObject({ object_path: RETIRED_B, status: "purged", attempts: 1 });
  });
  it("MUTANT, record keyed by id alone → B is reported purged while its bytes are still in storage", async () => {
    const { w, row } = setup(); w.bindRecordToPath = false;
    w.duringHandoff = () => { w.duringHandoff = null; w.repointOutboxRow(row.id, RETIRED_B); };
    const s = await drainOutbox(w.drainDeps(), w.batch());
    expect(s.purged).toBe(1);                                                                     // the false report
    expect(w.outbox.get(row.id)).toMatchObject({ object_path: RETIRED_B, status: "purged" });
    expect(w.bytes.has(RETIRED_B)).toBe(true); expect(w.batch()).toEqual([]);                     // …and nothing will ever remove B
  });
  it("★ the row DISAPPEARS before the record: zero rows matched is `row_missing`, never a success, and no other row is touched", async () => {
    const { w, row } = setup(); w.attach(VAULT_C); const other = w.remove(VAULT_C);
    w.duringHandoff = (p) => { if (p === VAULT_A) w.outbox.delete(row.id); };
    const snapshot = JSON.stringify(w.outbox.get(other.id));
    const r = await purgeAndRecord(w.drainDeps(), { id: row.id, bucket: row.bucket, path: row.object_path });
    expect(r).toEqual({ result: { kind: "purged" }, guard: "ok", record: "row_missing" });
    expect(JSON.stringify(w.outbox.get(other.id))).toBe(snapshot);
  });
  it("★ the record FAILS at the database: reported as record_failed, the drain stops, and the next row is not sent to storage", async () => {
    const { w } = setup(); w.attach(VAULT_C); w.remove(VAULT_C); w.recordErrors = 1;
    const s = await drainOutbox(w.drainDeps(), w.batch());
    expect(s).toEqual(S({ selected: 2, processed: 1, removalAttempts: 1, purged: 0, unrecorded: 1, removedUnrecorded: 1, error: "record_failed" }));
    expect(w.removerCalls).toEqual([VAULT_A]);
    expect(w.pending().map((r) => [r.status, r.attempts])).toEqual([["pending", 0], ["pending", 0]]);   // nothing claimed as recorded
    // the retry: A is removed again (a no-op for storage), authorized already, and recorded this time
    const s2 = await drainOutbox(w.drainDeps(), w.batch());
    expect(s2).toEqual(S({ selected: 2, processed: 2, removalAttempts: 2, purged: 2 }));
  });
  it("a failed STORAGE call whose record matches nothing is unrecorded, not `failed`", async () => {
    const { w, row } = setup(); w.failNext = [VAULT_A];
    w.duringHandoff = () => { w.duringHandoff = null; w.outbox.delete(row.id); };
    const s = await drainOutbox(w.drainDeps(), [{ id: row.id, bucket: row.bucket, object_path: row.object_path, attempts: 0 }]);
    expect(s).toEqual(S({ selected: 1, processed: 1, removalAttempts: 1, failed: 0, unrecorded: 1, removedUnrecorded: 0 }));
  });
  it("★ a LATE failure cannot reverse a recorded success", async () => {
    const { w, row } = setup();
    const item = { id: row.id, bucket: row.bucket, path: row.object_path };
    expect(await purgeAndRecord(w.drainDeps(), item)).toMatchObject({ result: { kind: "purged" }, record: "recorded" });
    const purged = JSON.stringify(w.outbox.get(row.id));
    expect(await w.recorder(item, "remove_failed", "a slower attempt timed out")).toBe("already_purged");   // the late arrival
    expect(JSON.stringify(w.outbox.get(row.id))).toBe(purged);                                    // status, attempts and last_error untouched
    expect(await w.recorder(item, "protected", null)).toBe("already_purged");
    expect(await w.recorder(item, "removed", null)).toBe("already_purged");                       // a repeated success adds nothing either
    expect(JSON.stringify(w.outbox.get(row.id))).toBe(purged);
    // through the drain: a second worker holding the same row, whose storage call fails after the first one's success
    w.failNext = [VAULT_A];
    const s = await drainOutbox(w.drainDeps(), [{ id: row.id, bucket: row.bucket, object_path: row.object_path, attempts: 0 }]);
    expect(s).toEqual(S({ selected: 1, processed: 1, removalAttempts: 1, failed: 0, alreadyPurged: 1 }));
    expect(JSON.stringify(w.outbox.get(row.id))).toBe(purged);
  });
  it("MUTANT, late failure allowed to overwrite → the purged row goes back to failed", async () => {
    const { w, row } = setup(); const item = { id: row.id, bucket: row.bucket, path: row.object_path };
    await purgeAndRecord(w.drainDeps(), item); w.lateFailureReverses = true;
    expect(await w.recorder(item, "remove_failed", "late")).toBe("recorded");
    expect(w.outbox.get(row.id)!.status).toBe("failed");
  });
  it("a storage outcome attested for a path the gate never released is refused", async () => {
    const { w, row } = setup();
    expect(await w.recorder({ id: row.id, bucket: row.bucket, path: row.object_path }, "removed", null)).toBe("not_authorized");
    expect(w.outbox.get(row.id)).toMatchObject({ status: "pending", attempts: 0 });
  });
  it("the gate being unreachable records NOTHING — there is no outcome to record", async () => {
    const { w, row } = setup(); w.gateMode = "error";
    expect(await purgeAndRecord(w.drainDeps(), { id: row.id, bucket: row.bucket, path: row.object_path })).toEqual({ result: { kind: "guard", why: "error" }, guard: "error", record: null });
    expect(w.recordCalls).toEqual([]);
  });
});

describe("★ a queue entry claims only its own estate's files", () => {
  const EA = E, EB = "22222222-2222-4222-8222-222222222222";
  const A_FILE = `estates/${EA}/vault/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pdf`;
  const B_FILE = `estates/${EB}/vault/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.pdf`;
  const B_EVIDENCE = `estates/${EB}/claim-evidence/dddddddd-dddd-4ddd-8ddd-dddddddddddd.pdf`;
  /** Estate B's file exists and nothing has claimed it; estate A holds an already-inconsistent row naming it. */
  const setup = () => { const w = new World(); w.bytes.add(B_FILE); const x = w.legacyCrossEstate(EA, B_FILE); return { w, x }; };

  it("fixture precondition: the row is in estate A, names estate B's file, and is the ONLY row for that path", () => {
    const { w, x } = setup();
    expect(x.estate_id).toBe(EA); expect(x.object_path.startsWith(`estates/${EB}/`)).toBe(true);
    expect(w.consistent(x)).toBe(false); expect([...w.outbox.values()].filter((r) => r.object_path === B_FILE)).toHaveLength(1);
  });
  it("new or changed entries: another estate's path is refused on insert, on repoint, and on a change of estate alone", () => {
    const w = new World();
    expect(() => w.enqueueFor(EA, B_FILE)).toThrow("storage_path_estate_mismatch");
    const own = w.enqueueFor(EA, A_FILE);                                            // positive control: the estate's own path is accepted
    expect(() => w.repointOutboxRow(own.id, B_FILE)).toThrow("storage_path_estate_mismatch");
    expect(() => w.setEstate(own.id, EB)).toThrow("storage_path_estate_mismatch");   // estate_id-only update
    expect(w.outbox.get(own.id)).toMatchObject({ estate_id: EA, object_path: A_FILE });
    expect(w.enqueueFor(EB, B_EVIDENCE).object_path).toBe(B_EVIDENCE);               // a claim-evidence path in its own estate is legitimate
    expect(() => w.enqueueFor(EA, B_EVIDENCE)).toThrow("storage_path_estate_mismatch");
    const LETTERS = "abcdef00-0000-4000-8000-00000000abcd";                             // an id with letters, so case can differ at all
    expect(w.enqueueFor(LETTERS, `estates/${LETTERS}/vault/x.pdf`).estate_id).toBe(LETTERS);
    expect(LETTERS.toUpperCase()).not.toBe(LETTERS);
    expect(() => w.enqueueFor(LETTERS, `estates/${LETTERS.toUpperCase()}/vault/y.pdf`)).toThrow("storage_path_estate_mismatch");   // a different key, not this estate's
    expect(() => w.enqueueFor(EA, "estates/not-an-id/x.pdf")).toThrow("storage_path_estate_mismatch");
  });
  it("★ a fresh OWNER request after the inconsistent row exists: refused at the owner gate — zero storage calls for B, no authorization, no retry charged", () => {
    const { w, x } = setup();
    expect(() => w.ownerGate(x.id, EA)).toThrow("storage_path_estate_mismatch");     // estate A's owner owns the ROW's estate, and still gets nothing
    expect(() => w.ownerGate(x.id, EB)).toThrow("not_estate_owner");
    expect(w.removerCalls).toEqual([]); expect([...w.authorizations]).toEqual([]); expect(w.outbox.get(x.id)).toMatchObject({ attempts: 0, status: "pending" });
  });
  it("★ …and even if the request reached the gate, B is not claimed: not removed, not authorized, attempts unchanged", async () => {
    const { w, x } = setup();
    const r = await purgeAndRecord(w.drainDeps(), { id: x.id, bucket: x.bucket, path: x.object_path });
    expect(r.result).toEqual({ kind: "protected", reason: "not_claimed" });
    expect(w.removerCalls).toEqual([]); expect([...w.authorizations]).toEqual([]); expect(w.bytes.has(B_FILE)).toBe(true);
    expect(w.outbox.get(x.id)).toMatchObject({ attempts: 0, protected_count: 1 });
  });
  it("★ a SCHEDULED drain after the inconsistent row exists: not selected; and a worker holding it from a stale batch still removes nothing", async () => {
    const { w, x } = setup();
    expect(w.batch()).toEqual([]);
    expect(await drainOutbox(w.drainDeps(), w.batch())).toEqual(S({ selected: 0, guard: "not_checked" }));
    const stale = await drainOutbox(w.drainDeps(), [{ id: x.id, bucket: x.bucket, object_path: x.object_path, attempts: 0 }]);
    expect(stale).toEqual(S({ selected: 1, processed: 1, removalAttempts: 0, protected: 1 }));
    expect(w.removerCalls).toEqual([]); expect([...w.authorizations]).toEqual([]); expect(w.bytes.has(B_FILE)).toBe(true);
    expect(w.outbox.get(x.id)!.attempts).toBe(0);                                    // no storage retry charged
  });
  it("the inconsistent row does not stop estate B attaching its own file", () => {
    const { w } = setup();
    expect(() => w.attach(B_FILE)).not.toThrow(); expect(w.live.has(B_FILE)).toBe(true);
  });
  it("positive control: a valid same-estate removal still works, and B is removed when its OWN estate claims it — once, by its own row", async () => {
    const { w, x } = setup();
    w.attach(A_FILE); w.live.delete(A_FILE); const a = w.enqueueFor(EA, A_FILE);
    const own = w.enqueueFor(EB, B_FILE);                                            // the independent, valid claim
    expect(w.ownerGate(a.id, EA)).toEqual({ bucket: GUARDED_BUCKET, path: A_FILE });
    const s = await drainOutbox(w.drainDeps(), w.batch());
    expect(s).toEqual(S({ selected: 2, processed: 2, removalAttempts: 2, purged: 2 }));
    expect(w.removerCalls.sort()).toEqual([A_FILE, B_FILE].sort());
    expect(w.outbox.get(own.id)).toMatchObject({ status: "purged", attempts: 1 });
    expect(w.outbox.get(x.id)).toMatchObject({ status: "pending", attempts: 0 });    // the inconsistent row was never worked
  });
  it("MUTANT, no estate binding → estate A's row gets estate B's file removed, by the owner request and by the drain", async () => {
    const { w, x } = setup(); w.bindEstate = false;
    expect(w.ownerGate(x.id, EA)).toEqual({ bucket: GUARDED_BUCKET, path: B_FILE });
    const s = await drainOutbox(w.drainDeps(), w.batch());
    expect(s.purged).toBe(1); expect(w.removerCalls).toEqual([B_FILE]); expect(w.bytes.has(B_FILE)).toBe(false); expect([...w.authorizations]).toEqual([B_FILE]);
  });
});

describe("makePurgeRecorder — only the database's own word is a recorded outcome", () => {
  const item = { id: "i-1", bucket: GUARDED_BUCKET, path: VAULT_A };
  const client = (data: unknown, error: { code?: string; message?: string } | null) => ({ rpc: async () => ({ data, error }) });
  it("asks the bound routine with the id, the bucket, the path, the outcome and the error", async () => {
    const seen: unknown[] = [];
    const rec = makePurgeRecorder({ rpc: async (fn, args) => { seen.push([fn, args]); return { data: "recorded", error: null }; } });
    expect(await rec(item, "remove_failed", "nope")).toBe("recorded");
    expect(seen).toEqual([["record_storage_purge_outcome", { p_outbox_id: "i-1", p_bucket: GUARDED_BUCKET, p_path: VAULT_A, p_outcome: "remove_failed", p_error: "nope" }]]);
  });
  it.each(["recorded", "already_purged", "row_missing", "row_repointed", "not_authorized"] as const)("passes `%s` through", async (word) => {
    expect(await makePurgeRecorder(client(word, null))(item, "removed", null)).toBe(word);
  });
  it("a database error, a missing routine, a throw, an empty answer and an unknown word are each `error` — never `recorded`", async () => {
    for (const c of [client(null, { code: "57014" }), client(null, { code: "PGRST202" }), client("recorded", { code: "40001" }), client(null, null), client(undefined, null), client("ok", null), client(true, null), client(["recorded"], null), client(1, null)]) {
      expect(await makePurgeRecorder(c)(item, "removed", null)).toBe("error");
    }
    expect(await makePurgeRecorder({ rpc: () => { throw new Error("down"); } })(item, "removed", null)).toBe("error");
  });
  it("queueReflects is true only for the two answers in which the queue tells the truth", () => {
    expect((["recorded", "already_purged", "row_missing", "row_repointed", "not_authorized", "error"] as const).filter(queueReflects)).toEqual(["recorded", "already_purged"]);
  });
});

describe("★ protected rows are tracked apart: they spend no storage retry and cannot starve the batch", () => {
  const path = (i: number) => `estates/${E}/vault/${String(i).padStart(8, "0")}-0000-4000-8000-000000000000.pdf`;
  it("fixture precondition and positive control: with refusals charged to `attempts`, or ordered by age alone, the removable rows are never reached", () => {
    const w = new World(); for (let i = 0; i < 60; i++) w.legacyConflict(path(i));
    for (let i = 60; i < 65; i++) { w.attach(path(i)); w.remove(path(i)); }
    const byAgeAlone = [...w.outbox.values()].slice(0, 50);
    expect(byAgeAlone.every((r) => w.live.has(r.object_path))).toBe(true);          // 50 protected rows ahead of every removable one
  });
  it("60 standing conflicts older than 5 removable rows: the removable rows are purged on the second drain, and for good", async () => {
    const w = new World(); for (let i = 0; i < 60; i++) w.legacyConflict(path(i));
    for (let i = 60; i < 65; i++) { w.attach(path(i)); w.remove(path(i)); }
    const s1 = await drainOutbox(w.drainDeps(), w.batch());
    expect(s1).toEqual(S({ selected: 50, processed: 50, removalAttempts: 0, protected: 50 }));
    const s2 = await drainOutbox(w.drainDeps(), w.batch());                          // the 10 never-refused conflicts, the 5 removable, then refused ones
    expect(s2).toMatchObject({ selected: 50, purged: 5, removalAttempts: 5, protected: 45 });
    for (let i = 60; i < 65; i++) expect(w.bytes.has(path(i))).toBe(false);
    w.assertNoLiveFileTouched();
  });
  it("twelve drains over a standing conflict: still selected, never removed, `attempts` still zero", async () => {
    const w = new World(); const row = w.legacyConflict(VAULT_A);
    for (let i = 0; i < 12; i++) expect(await drainOutbox(w.drainDeps(), w.batch())).toEqual(S({ selected: 1, processed: 1, protected: 1 }));
    expect(w.outbox.get(row.id)).toMatchObject({ attempts: 0, protected_count: 12, status: "failed", last_error: LIVE_PATH_PROTECTED });
    expect(w.removerCalls).toEqual([]);
    // the conflict ends (the document is deleted, which queues the path again): the old row is now removable and has its full budget
    w.live.delete(VAULT_A);
    expect(await drainOutbox(w.drainDeps(), w.batch())).toEqual(S({ selected: 1, processed: 1, removalAttempts: 1, purged: 1 }));
  });
});

describe("readPurgeBatch — the drain's batch comes from a routine", () => {
  const client = (data: unknown, error: { code?: string; message?: string } | null) => ({ rpc: async () => ({ data, error }) });
  it("asks select_storage_purge_batch with the batch size and the attempt limit", async () => {
    const seen: unknown[] = [];
    const r = await readPurgeBatch({ rpc: async (fn, args) => { seen.push([fn, args]); return { data: [{ id: "a", bucket: "documents", object_path: VAULT_A, attempts: 3 }], error: null }; } }, 50, 10);
    expect(seen).toEqual([["select_storage_purge_batch", { p_max: 50, p_max_attempts: 10 }]]);
    expect(r).toEqual({ ok: true, rows: [{ id: "a", bucket: "documents", object_path: VAULT_A, attempts: 3 }] });
  });
  it("missing routine or revoked routine → unavailable; any other error, a throw or a malformed row → error", async () => {
    expect(await readPurgeBatch(client(null, { code: "PGRST202" }), 50, 10)).toEqual({ ok: false, why: "unavailable" });
    expect(await readPurgeBatch(client(null, { code: "42883" }), 50, 10)).toEqual({ ok: false, why: "unavailable" });
    expect(await readPurgeBatch(client(null, { code: "42501", message: "permission denied for function select_storage_purge_batch" }), 50, 10)).toEqual({ ok: false, why: "unavailable" });
    expect(await readPurgeBatch(client(null, { code: "42501", message: "permission denied for table storage_deletion_outbox" }), 50, 10)).toEqual({ ok: false, why: "error" });
    expect(await readPurgeBatch(client(null, { code: "57014" }), 50, 10)).toEqual({ ok: false, why: "error" });
    expect(await readPurgeBatch(client({}, null), 50, 10)).toEqual({ ok: false, why: "error" });
    expect(await readPurgeBatch(client([{ id: "a", bucket: "documents" }], null), 50, 10)).toEqual({ ok: false, why: "error" });
    expect(await readPurgeBatch({ rpc: () => { throw new Error("down"); } }, 50, 10)).toEqual({ ok: false, why: "error" });
  });
});

describe("★ what counts as proof that a deployment runs the guarded handler", () => {
  const json = "application/json; charset=utf-8";
  const body = (o: Record<string, unknown>) => JSON.stringify(o);
  const READY_BODY = body({ handler: GUARDED_HANDLER, guard: "ok", ready: true, status: {} });
  const NOT_INSTALLED = body({ handler: GUARDED_HANDLER, guard: "unavailable", ready: false, status: null });
  it("positive controls: the handler's own answer is proof, installed (200) or not (503)", () => {
    expect(isGuardedHandlerProof({ status: 200, contentType: json, body: READY_BODY })).toBe(true);
    expect(isGuardedHandlerProof({ status: 503, contentType: "application/json", body: NOT_INSTALLED })).toBe(true);
  });
  it.each([
    ["a redirect", { status: 307, contentType: "text/plain", body: "Redirecting..." }],
    ["a redirect with a JSON body", { status: 302, contentType: json, body: READY_BODY }],
    ["the platform's authentication challenge", { status: 401, contentType: "text/html", body: "<html>Authentication Required</html>" }],
    ["the route's own 401", { status: 401, contentType: json, body: body({ error: "unauthorized" }) }],
    ["a 403", { status: 403, contentType: json, body: body({ error: "forbidden" }) }],
    ["an arbitrary non-404: a platform 500", { status: 500, contentType: "text/plain", body: "FUNCTION_INVOCATION_FAILED" }],
    ["an arbitrary non-404: a 502 from the old drain alias", { status: 502, contentType: json, body: body({ error: "upstream_error" }) }],
    ["a 200 that is an HTML page", { status: 200, contentType: "text/html", body: "<html>login</html>" }],
    ["a 200 with JSON from some other handler", { status: 200, contentType: json, body: body({ purged: 0, guard: "ok", ready: true }) }],
    ["a 200 whose body is the OLD drain summary", { status: 200, contentType: json, body: body({ drained: 0, purged: 0, failed: 0 }) }],
    ["a 404", { status: 404, contentType: json, body: body({ error: "not_found" }) }],
    ["the not-installed body under a 500", { status: 500, contentType: json, body: NOT_INSTALLED }],
    ["the not-installed body under an authentication challenge", { status: 401, contentType: json, body: NOT_INSTALLED }],
    ["the not-installed body under a redirect", { status: 307, contentType: json, body: NOT_INSTALLED }],
    ["the right body under the wrong status", { status: 200, contentType: json, body: NOT_INSTALLED }],
    ["the right body with no content type", { status: 200, contentType: null, body: READY_BODY }],
    ["a body that is not JSON", { status: 200, contentType: json, body: "ok" }],
    ["a JSON array", { status: 200, contentType: json, body: "[]" }],
  ])("%s is NOT proof", (_name, res) => { expect(isGuardedHandlerProof(res)).toBe(false); });
});

describe("the read-only installation check", () => {
  const READY = { attach_guard: true, claim_guard: true, authorization_guard: true, gate_callable: true, isolation: "read committed", live_paths_claimed_for_deletion: 0, ready: true };
  it("asks exactly one routine, with no arguments, and passes the database's answer through", async () => {
    const calls: [string, unknown][] = [];
    const r = await readGuardInstallation({ rpc: async (fn, args) => { calls.push([fn, args]); return { data: READY, error: null }; } });
    expect(calls).toEqual([["storage_removal_guard_status", {}]]);
    expect(r).toEqual({ handler: GUARDED_HANDLER, guard: "ok", ready: true, status: READY });
  });
  it("installed but not ready is reported as not ready", async () => {
    const r = await readGuardInstallation({ rpc: async () => ({ data: { ...READY, claim_guard: false, ready: false }, error: null }) });
    expect(r.guard).toBe("ok"); expect(r.ready).toBe(false);
  });
  it("a missing routine, an error, a throw and a malformed answer are each not ready — and are told apart", async () => {
    expect(await readGuardInstallation({ rpc: async () => ({ data: null, error: { code: "PGRST202" } }) })).toEqual({ handler: GUARDED_HANDLER, guard: "unavailable", ready: false, status: null });
    expect(await readGuardInstallation({ rpc: async () => ({ data: null, error: { code: "42883" } }) })).toEqual({ handler: GUARDED_HANDLER, guard: "unavailable", ready: false, status: null });
    expect(await readGuardInstallation({ rpc: async () => ({ data: null, error: { code: "42501" } }) })).toEqual({ handler: GUARDED_HANDLER, guard: "error", ready: false, status: null });
    expect(await readGuardInstallation({ rpc: () => { throw new Error("down"); } })).toEqual({ handler: GUARDED_HANDLER, guard: "error", ready: false, status: null });
    expect(await readGuardInstallation({ rpc: async () => ({ data: [READY], error: null }) })).toEqual({ handler: GUARDED_HANDLER, guard: "error", ready: false, status: null });
    expect((await readGuardInstallation({ rpc: async () => ({ data: { ...READY, ready: "true" }, error: null }) })).ready).toBe(false);
  });
});

describe("the shared cron slot — a missing guard pauses the purge and never the owner notices", () => {
  /** The route's own two statements, in order: settle the purge half, THEN run the notice half. */
  const scheduled = async (purge: () => Promise<Awaited<ReturnType<typeof drainOutbox>>>, notices: () => Promise<unknown>) => {
    const p = await settlePurgeHalf(purge);
    return { purge: p, ownerNotices: await notices() };
  };
  it("★ guard missing: retryable deletion work is left EXACTLY as it was, and the owner-notice half still runs", async () => {
    const w = new World(); w.attach(VAULT_A); w.remove(VAULT_A); w.attach(VAULT_C); w.remove(VAULT_C); w.gateMode = "unavailable";
    const snapshot = JSON.stringify([...w.outbox.values()]);
    let notices = 0;
    const r = await scheduled(() => drainOutbox(w.drainDeps(), w.pending()), async () => { notices += 1; return { claimed: 0 }; });
    expect(r).toEqual({ purge: S({ selected: 2, guard: "unavailable" }), ownerNotices: { claimed: 0 } });
    expect(notices).toBe(1); expect(w.removerCalls).toEqual([]);
    expect(JSON.stringify([...w.outbox.values()])).toBe(snapshot);          // status, attempts and last_error unchanged
    expect(w.pending().every((row) => row.attempts === 0 && row.status === "pending")).toBe(true);

    // the guard arrives (0070 applied): the SAME rows drain normally, nothing was lost and no attempt was spent
    w.gateMode = "ok";
    expect(await settlePurgeHalf(() => drainOutbox(w.drainDeps(), w.pending()))).toEqual(S({ selected: 2, processed: 2, removalAttempts: 2, purged: 2, failed: 0, protected: 0, guard: "ok" }));
    expect(w.removerCalls.sort()).toEqual([VAULT_A, VAULT_C].sort());
    expect([...w.outbox.values()].every((row) => row.status === "purged" && row.attempts === 1)).toBe(true);
  });
  it("★ the purge half THROWS: reported as purge_failed, never propagated, and the owner-notice half still runs", async () => {
    let notices = 0;
    const r = await scheduled(async () => { throw new Error("boom"); }, async () => { notices += 1; return "sent"; });
    expect(r).toEqual({ purge: { error: "purge_failed" }, ownerNotices: "sent" }); expect(notices).toBe(1);
  });
  it("a gate whose transport THROWS is an unreachable gate, not a crash and not a release", async () => {
    const gate = makeRemovalGate({ rpc: () => { throw new Error("network down"); } });
    expect(await gate([VAULT_A])).toEqual({ ok: false, why: "error" });
    const calls: string[] = [];
    const s = await drainOutbox({ gate, remove: async (_b, p) => { calls.push(p); return null; }, record: async () => "recorded" }, [{ id: "1", bucket: GUARDED_BUCKET, object_path: VAULT_A, attempts: 0 }]);
    expect(s).toMatchObject({ purged: 0, guard: "error" }); expect(calls).toEqual([]);
  });
  it("the route settles the purge half and THEN returns the notice half — in that order, in the pinned statement", () => {
    const code = readFileSync(join(ROOT, "api/claims/[action].ts"), "utf8");
    const settle = code.indexOf("const purge = await settlePurgeHalf(");
    const ret = code.indexOf("jsonResponse(200, { purge, ownerNotices: await drainOwnerNotices(admin) })");
    expect(settle).toBeGreaterThan(0); expect(ret).toBeGreaterThan(settle);
    // nothing between them can leave the function: no return, no throw
    expect(code.slice(settle, ret).replace(/\/\/.*$/gm, "")).not.toMatch(/\breturn\s+(?!withOwnerNotices)|\bthrow\b/);
  });
});

describe("orphan sweep (confirm)", () => {
  it("a genuinely unreferenced object is claimed and removed, and recorded", async () => {
    const w = new World(); w.bytes.add(ORPHAN);
    const claimed = w.claimOrphans([ORPHAN]);
    const s = await sweepClaimed({ ...w.deps(), record: w.record }, claimed);
    expect(s).toEqual({ guard: "ok", claimed: 1, removalAttempts: 1, removed: [ORPHAN], protected: 0, failed: 0 });
    expect(w.removerCalls).toEqual([ORPHAN]); expect(w.orphanClaims.get(ORPHAN)).toMatchObject({ status: "purged" });
  });
  it("★ an object ATTACHED between the listing and the claim is not claimed and not removed", async () => {
    const w = new World(); w.bytes.add(ORPHAN);
    const listed = [ORPHAN];                                         // the dry-run listing
    w.attach(ORPHAN);                                                // …then a document attaches it
    const claimed = w.claimOrphans(listed);
    expect(claimed).toEqual([]);
    const s = await sweepClaimed({ ...w.deps(), record: w.record }, claimed);
    expect(s.removed).toEqual([]); expect(w.removerCalls).toEqual([]); w.assertNoLiveFileTouched();
  });
  it("★ feeding the sweep the stale LISTING instead of the claim still removes nothing live", async () => {
    const w = new World(); w.bytes.add(ORPHAN); w.attach(ORPHAN);
    const s = await sweepClaimed({ ...w.deps(), record: async () => undefined }, [ORPHAN]);
    expect(s).toMatchObject({ removed: [], protected: 1 }); expect(w.removerCalls).toEqual([]); w.assertNoLiveFileTouched();
  });
  it("★ once claimed by the sweep, the path cannot be attached", () => {
    const w = new World(); w.bytes.add(ORPHAN); w.claimOrphans([ORPHAN]);
    expect(() => w.attach(ORPHAN)).toThrow("storage_path_claimed_for_deletion");
  });
  it("a failed remove is recorded and the next confirm retries it", async () => {
    const w = new World(); w.bytes.add(ORPHAN); w.failNext = [ORPHAN];
    const s1 = await sweepClaimed({ ...w.deps(), record: w.record }, w.claimOrphans([ORPHAN]));
    expect(s1).toMatchObject({ removed: [], failed: 1 }); expect(w.orphanClaims.get(ORPHAN)).toMatchObject({ status: "failed", last_error: "storage said no" });
    const s2 = await sweepClaimed({ ...w.deps(), record: w.record }, w.claimOrphans([ORPHAN]));
    expect(s2).toMatchObject({ removed: [ORPHAN], failed: 0 }); expect(w.removerCalls).toEqual([ORPHAN, ORPHAN]);
  });
  it("★ the gate is unreachable → nothing removed, nothing recorded", async () => {
    const w = new World(); w.bytes.add(ORPHAN); const claimed = w.claimOrphans([ORPHAN]); w.gateMode = "unavailable";
    const s = await sweepClaimed({ ...w.deps(), record: w.record }, claimed);
    expect(s).toEqual({ guard: "unavailable", claimed: 1, removalAttempts: 0, removed: [], protected: 0, failed: 0 });
    expect(w.removerCalls).toEqual([]); expect(w.orphanClaims.get(ORPHAN)).toMatchObject({ status: "pending" });
  });
});

describe("claim-evidence files follow the same rule", () => {
  it("a live evidence file is never removed; a retired one is", async () => {
    const w = new World(); const conflict = w.legacyConflict(EVIDENCE);
    expect(await purgeOne(w.deps(), { bucket: conflict.bucket, path: EVIDENCE })).toEqual({ kind: "protected", reason: "live" });
    const w2 = new World(); w2.attach(EVIDENCE); const row = w2.remove(EVIDENCE);
    expect(await purgeOne(w2.deps(), { bucket: row.bucket, path: EVIDENCE })).toEqual({ kind: "purged" });
    expect(w.removerCalls).toEqual([]); expect(w2.removerCalls).toEqual([EVIDENCE]);
  });
});

describe("the gate's answer is the only thing that releases a path", () => {
  const remover = () => { const calls: string[] = []; return { calls, remove: async (_b: string, p: string) => { calls.push(p); return null; } }; };
  it("a path the gate did not mention, or answered inconsistently, is not removed", async () => {
    const r = remover();
    const gate: RemovalGate = async () => ({ ok: true, rows: [
      { object_path: VAULT_A, removable: true, reason: null },
      { object_path: VAULT_B, removable: true, reason: null }, { object_path: VAULT_B, removable: false, reason: "live" },
    ] });
    const o = await removeGuarded({ gate, remove: r.remove }, [VAULT_A, VAULT_B, VAULT_C].map((path) => ({ bucket: GUARDED_BUCKET, path })));
    expect(r.calls).toEqual([VAULT_A]);
    expect(o.blocked).toEqual([{ path: VAULT_B, reason: "not_authorized" }, { path: VAULT_C, reason: "not_authorized" }]);
  });
  it("an answer about a DIFFERENT path releases nothing", async () => {
    const r = remover();
    const gate: RemovalGate = async () => ({ ok: true, rows: [{ object_path: VAULT_B, removable: true, reason: null }] });
    await removeGuarded({ gate, remove: r.remove }, [{ bucket: GUARDED_BUCKET, path: VAULT_A }]);
    expect(r.calls).toEqual([]);
  });
});

describe("makeRemovalGate — how a database answer is read", () => {
  const client = (data: unknown, error: { code?: string; message?: string } | null) => ({ rpc: async () => ({ data, error }) });
  it("a missing routine (0070 not applied) is `unavailable`; any other error is `error`", async () => {
    expect(await makeRemovalGate(client(null, { code: "PGRST202" }))([VAULT_A])).toEqual({ ok: false, why: "unavailable" });
    expect(await makeRemovalGate(client(null, { code: "42883" }))([VAULT_A])).toEqual({ ok: false, why: "unavailable" });
    expect(await makeRemovalGate(client(null, { code: "0A000" }))([VAULT_A])).toEqual({ ok: false, why: "error" });
  });
  it("a malformed answer is an error, never a release", async () => {
    for (const bad of [null, {}, [{ object_path: VAULT_A, removable: "true" }], [{ removable: true }]]) {
      expect(await makeRemovalGate(client(bad, null))([VAULT_A])).toEqual({ ok: false, why: "error" });
    }
  });
  it("a well-formed answer is passed through, and the routine is asked by its name with the paths", async () => {
    const seen: unknown[] = [];
    const c = { rpc: async (fn: string, args: Record<string, unknown>) => { seen.push([fn, args]); return { data: [{ object_path: VAULT_A, removable: true, reason: null }], error: null }; } };
    expect(await makeRemovalGate(c)([VAULT_A])).toEqual({ ok: true, rows: [{ object_path: VAULT_A, removable: true, reason: null }] });
    expect(seen).toEqual([["authorize_storage_removal", { p_paths: [VAULT_A] }]]);
  });
});

/* ───────────────────────────────────────────── static audits ───────────────────────────────────────── */

const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/([^:"'`])\/\/.*$/gm, "$1");
const stripSqlComments = (src: string) => src.replace(/^\s*--.*$/gm, "").replace(/\s+--\s.*$/gm, "");

describe("static audit — the route has ONE storage remove, and it is the injected remover", () => {
  const ROUTE = join(ROOT, "api/claims/[action].ts");
  const raw = readFileSync(ROUTE, "utf8");
  const code = stripComments(raw);
  it("the scan set is real and the matcher sees a storage call (positive controls)", () => {
    expect(raw.length).toBeGreaterThan(5000);
    expect(/\.storage\s*\.\s*from\(/.test(code)).toBe(true);                       // it can see storage calls at all
    expect(/\.remove\(/.test("await admin.storage.from(b).remove([p]);")).toBe(true);
  });
  it("exactly one `.remove(` on storage, inside `storageRemover`", () => {
    const removes = code.match(/\.storage\s*\.\s*from\([^)]*\)\s*\.\s*remove\(/g) ?? [];
    expect(removes).toHaveLength(1);
    const fn = code.slice(code.indexOf("function storageRemover"));
    expect(fn.slice(0, fn.indexOf("\n}\n"))).toMatch(/\.storage\s*\.\s*from\(bucket\)\s*\.\s*remove\(\[path\]\)/);
  });
  it("all three callers go through the guarded library functions", () => {
    for (const call of ["purgeAndRecord(", "drainOutbox(", "sweepClaimed(", "settlePurgeHalf(", "readGuardInstallation(", "readPurgeBatch("]) expect(code.split(call).length - 1, call).toBe(1);
    // the owner-notice drain is still reachable from BOTH scheduled branches (the select-error branch and the normal one)
    expect(code.split("drainOwnerNotices(admin)").length - 1).toBe(2);
    expect(code).toContain('rpc("claim_orphan_storage_objects"');
  });
  it("★ the owner route never calls the routine that charges an attempt before the gate is asked", () => {
    expect(/rpc\("authorize_purge"/.test('await authed.rpc("authorize_purge", { p_outbox_id: id })')).toBe(true);   // the matcher sees the old call
    expect(code).not.toMatch(/rpc\(\s*"authorize_purge"/);
    expect(code.split('rpc("authorize_owner_purge"').length - 1).toBe(1);
    const fn = code.slice(code.indexOf("async function handlePurgeDocument"), code.indexOf("async function drainOwnerNotices"));
    expect(fn.indexOf('rpc("authorize_owner_purge"')).toBeGreaterThan(0);
    expect(fn.indexOf('rpc("authorize_owner_purge"')).toBeLessThan(fn.indexOf("purgeAndRecord("));           // the owner is authorized BEFORE anything is removed
  });
  it("★ the route records a purge ONLY through the bound, service-role recorder — never by id alone, never with the caller's token", () => {
    // positive controls: the matchers see the forms they forbid
    expect(/\.from\(\s*"storage_deletion_outbox"\s*\)/.test('await admin.from("storage_deletion_outbox").update(p).eq("id", id)')).toBe(true);
    expect(/rpc\(\s*"record_purge_result"/.test('authed.rpc("record_purge_result", {})')).toBe(true);
    expect(code).not.toMatch(/\.from\(\s*"storage_deletion_outbox"\s*\)/);            // no direct read or write of the queue at all
    for (const old of ["record_purge_result", "record_purge_removal_attempt", "record_storage_purge_outcome"]) expect(code, old).not.toMatch(new RegExp(`rpc\\(\\s*"${old}"`));
    // both callers hand the SERVICE-ROLE client to the recorder, and the item carries id, bucket and path together
    expect(code.split("record: makePurgeRecorder(admin)").length - 1).toBe(2);
    expect(code).not.toMatch(/makePurgeRecorder\((?!admin\))/);
    expect(code).toMatch(/purgeAndRecord\(\s*\{[^}]*\},\s*\{ id: outboxId, bucket, path \}\s*\)/);
    // the library is the one place the routine is named, and it sends all three
    const lib = stripComments(readFileSync(join(ROOT, "lib/storage/guardedRemoval.ts"), "utf8"));
    expect(lib.split('rpc("record_storage_purge_outcome"').length - 1).toBe(1);
    expect(lib).toMatch(/p_outbox_id: item\.id, p_bucket: item\.bucket, p_path: item\.path, p_outcome: outcome, p_error: error/);
    // a 200 from the owner route says whether the queue was updated, from the recorder's answer
    expect(code).toMatch(/const recorded = record !== null && queueReflects\(record\);/);
    expect(code).toContain("jsonResponse(200, { purged: true, recorded })");
  });
  it("★ the installation check returns before the queue is read, a remover is built, or a notice is sent", () => {
    const get = code.slice(code.indexOf("export async function GET"), code.indexOf("export async function POST"));
    const branch = get.slice(get.indexOf("if (statusOnly) {"), get.indexOf("const MAX_ATTEMPTS"));
    expect(branch.length).toBeGreaterThan(40);
    expect(branch).toMatch(/return jsonResponse\(installation\.ready \? 200 : 503, installation\);\s*\}\s*$/);
    for (const forbidden of ["storageRemover", ".storage", "storage_deletion_outbox", "drainOwnerNotices", "drainOutbox", "makeRemovalGate", ".from("]) expect(branch, forbidden).not.toContain(forbidden);
    // …and everything that does deletion work comes AFTER it
    for (const later of ["readPurgeBatch(", "drainOutbox(", "storageRemover(admin)"]) expect(get.indexOf(later), later).toBeGreaterThan(get.indexOf("if (statusOnly) {") + branch.length - 1);
    expect(get.indexOf("auth !== `Bearer ${cronSecret}`")).toBeLessThan(get.indexOf("if (statusOnly) {"));       // still behind the cron secret
  });
  it("run twice, identical", () => {
    const again = stripComments(readFileSync(ROUTE, "utf8"));
    expect((again.match(/\.remove\(/g) ?? []).length).toBe((code.match(/\.remove\(/g) ?? []).length);
  });
});

describe("static audit — migration 0070 carries the source file verbatim", () => {
  const SRC = readFileSync(join(ROOT, "db/functions/live_file_protection.sql"), "utf8");
  const MIG = readFileSync(join(ROOT, "db/migrations/0070_20261129_protect_live_vault_files.sql"), "utf8");
  const body = (s: string) => s.slice(s.indexOf("-- ── storage_orphan_claims"));
  it("both files exist and carry the definitions (positive controls)", () => {
    expect(SRC.indexOf("-- ── storage_orphan_claims")).toBeGreaterThan(0);
    expect(MIG.indexOf("-- ── storage_orphan_claims")).toBeGreaterThan(0);
    for (const name of ["storage_path_guard_lock", "documents_storage_path_guard", "storage_deletion_outbox_live_guard", "storage_removal_authorization_guard", "authorize_storage_removal", "claim_orphan_storage_objects", "record_orphan_claim_result", "authorize_owner_purge", "storage_removal_digest", "storage_outbox_estate_consistent", "select_storage_purge_batch", "record_storage_purge_outcome", "storage_removal_guard_status"]) {
      expect(stripSqlComments(body(MIG)), name).toContain(`function public.${name}(`);
    }
  });
  it("byte-identical definitions", () => { expect(body(MIG)).toBe(body(SRC)); });
  it("the migration alters no existing object beyond two added, defaulted queue columns: no DROP of anything but its own triggers, no other ALTER, no rewritten routine", () => {
    const sql = stripSqlComments(MIG);
    const drops = sql.match(/^\s*drop\s+[^;]+;/gim) ?? [];
    expect(drops.map((d) => d.trim().replace(/\s+/g, " "))).toEqual([
      "drop trigger if exists documents_storage_path_guard on public.documents;",
      "drop trigger if exists storage_deletion_outbox_live_guard on public.storage_deletion_outbox;",
      "drop trigger if exists storage_removal_authorization_guard on public.storage_removal_authorizations;",
      "drop trigger if exists storage_removal_authorization_no_truncate on public.storage_removal_authorizations;",
    ]);
    const alters = sql.match(/^\s*alter\s+table\s+[^;]+;/gim) ?? [];
    expect(alters.map((d) => d.trim().replace(/\s+/g, " "))).toEqual([
      "alter table public.storage_orphan_claims enable row level security;",
      "alter table public.storage_deletion_outbox add column if not exists protected_count integer not null default 0;",
      "alter table public.storage_deletion_outbox add column if not exists protected_at timestamptz;",
      "alter table public.storage_removal_authorizations enable row level security;",
    ]);
    // ★ the migration grants nothing on the queue table and never touches the unguarded routines' grants: a pause of those survives it
    expect(sql).not.toMatch(/grant\s+[^;]*\bon\s+(table\s+)?public\.storage_deletion_outbox/i);
    expect(sql).not.toMatch(/(grant|revoke)\s+[^;]*public\.(authorize_purge|record_purge_result|list_orphan_storage_objects)\(/i);
    expect(/create\s+or\s+replace\s+function\s+public\.(replace_vault_document|delete_vault_document|create_vault_document|authorize_purge|record_purge_result|submit_claim_with_evidence)\(/i.test(sql)).toBe(false);
  });
  it("the gate is service_role only, and the internal helpers are granted to no client role", () => {
    const sql = stripSqlComments(SRC);
    expect(sql).toMatch(/revoke execute on function public\.authorize_storage_removal\(text\[\]\) from public, anon, authenticated, service_role;\s*grant\s+execute on function public\.authorize_storage_removal\(text\[\]\) to service_role;/);
    expect(sql).toContain("revoke all on table public.storage_orphan_claims from public, anon, authenticated, service_role;");
    expect(sql).toContain("revoke all on table public.storage_removal_authorizations from public, anon, authenticated, service_role;");
    expect(sql).not.toMatch(/grant\s+[^;]*on table public\.storage_removal_authorizations/);      // nobody is ever granted the authorization table
    // ★ every routine this file creates is explicitly revoked from PUBLIC — Postgres grants EXECUTE to PUBLIC by default
    const created = [...sql.matchAll(/create or replace function public\.(\w+)\(/g)].map((m) => m[1]);
    expect(created).toHaveLength(15);
    // ★ …and from all four, so no grant is ever inherited from a database's default privileges
    for (const name of created) expect(sql, name).toMatch(new RegExp(`revoke execute on function public\\.${name}\\([^)]*\\) from public, anon, authenticated, service_role;`));
    // exactly these grants, and no others
    const grants = [...sql.matchAll(/grant\s+execute on function public\.(\w+)\([^)]*\) to (\w+);/g)].map((m) => `${m[1]}:${m[2]}`).sort();
    expect(grants).toEqual(["authorize_owner_purge:authenticated", "authorize_storage_removal:service_role", "claim_orphan_storage_objects:authenticated", "record_orphan_claim_result:authenticated", "record_storage_purge_outcome:service_role", "select_storage_purge_batch:service_role", "storage_removal_guard_status:service_role"]);
    // ★ nothing that attests a storage call is callable with a user's token
    expect(grants.filter((g) => /^(record_storage_purge_outcome|select_storage_purge_batch|authorize_storage_removal):/.test(g)).every((g) => g.endsWith(":service_role"))).toBe(true);
    for (const internal of ["storage_path_guard_lock(text)", "storage_path_is_live(text)", "storage_path_claimed_for_deletion(text)", "storage_removal_authorization_guard()", "storage_removal_digest(text, text)", "storage_outbox_estate_consistent(uuid, text, text)"]) {
      expect(sql, internal).toContain(`revoke execute on function public.${internal} from public, anon, authenticated, service_role;`);
      expect(sql, internal).not.toMatch(new RegExp(`grant\\s+execute on function public\\.${internal.replace(/[()]/g, "\\$&")}`));
    }
  });
});

describe("static audit — the gate persists before it answers, and the status check cannot write", () => {
  const sql = stripSqlComments(readFileSync(join(ROOT, "db/functions/live_file_protection.sql"), "utf8"));
  const fnBody = (name: string) => { const i = sql.indexOf(`create or replace function public.${name}(`); expect(i, name).toBeGreaterThan(-1); return sql.slice(i, sql.indexOf("$function$;", i)); };
  it("authorize_storage_removal: lock, liveness, then INSERT the authorization, then removable := true — in that order", () => {
    const g = fnBody("authorize_storage_removal");
    const order = ["perform public.storage_path_guard_lock(v_path)", "public.storage_path_is_live(v_path)", "insert into public.storage_removal_authorizations", "removable := true"].map((t) => g.indexOf(t));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(g.split("removable := true").length - 1).toBe(1);                     // one way to say yes
  });
  it("the attach rule reads the authorization table", () => {
    expect(fnBody("storage_path_claimed_for_deletion")).toMatch(/from public\.storage_removal_authorizations a where a\.path_digest = public\.storage_removal_digest\('documents', p_path\)/);
  });
  it("the authorization table has no foreign key, and UPDATE, DELETE and TRUNCATE are all refused", () => {
    const table = sql.slice(sql.indexOf("create table if not exists public.storage_removal_authorizations"), sql.indexOf("alter table public.storage_removal_authorizations"));
    expect(table).toContain("constraint storage_removal_authorizations_pkey primary key (path_digest)"); expect(table).not.toMatch(/references/i);
    expect(fnBody("authorize_storage_removal")).toContain("on conflict on constraint storage_removal_authorizations_pkey do nothing");
    expect(fnBody("authorize_storage_removal")).not.toMatch(/on conflict\s*\(/);
    expect(sql).toMatch(/before insert or update or delete on public\.storage_removal_authorizations\s+for each row execute function public\.storage_removal_authorization_guard\(\)/);
    expect(sql).toMatch(/before truncate on public\.storage_removal_authorizations\s+for each statement execute function public\.storage_removal_authorization_guard\(\)/);
  });
  it("★ the permanent ledger holds a SHA-256 digest and NO raw identifier: its only columns are the digest and a timestamp", () => {
    const table = sql.slice(sql.indexOf("create table if not exists public.storage_removal_authorizations"), sql.indexOf("alter table public.storage_removal_authorizations"));
    const columns = [...table.matchAll(/^\s{2}(\w+)\s+(bytea|text|uuid|timestamptz|integer|int)\b/gm)].map((m) => `${m[1]}:${m[2]}`);
    expect(columns).toEqual(["path_digest:bytea", "authorized_at:timestamptz"]);
    expect(/^\s{2}(\w+)\s+text\b/m.test("  object_path   text        not null,")).toBe(true);        // positive control: the matcher sees a text column
    expect(table).toContain("check (octet_length(path_digest) = 32)");
    // the encoding is unambiguous: each part is length-prefixed, and nothing is normalised
    const d = fnBody("storage_removal_digest");
    expect(d.replace(/\s+/g, " ")).toContain("select sha256( int4send(octet_length(convert_to(p_bucket, 'UTF8'))) || convert_to(p_bucket, 'UTF8') || int4send(octet_length(convert_to(p_path, 'UTF8'))) || convert_to(p_path, 'UTF8'));");
    expect(d).not.toMatch(/lower\(|trim\(|replace\(/i);
    // the gate writes the digest of exactly the path it checked, and names that path to the table's guard first
    const g = fnBody("authorize_storage_removal");
    expect(g).toMatch(/perform set_config\('aw\.storage_removal_path', v_path, true\);\s*insert into public\.storage_removal_authorizations \(path_digest\)\s*values \(public\.storage_removal_digest\('documents', v_path\)\)/);
    expect(fnBody("storage_removal_authorization_guard")).toMatch(/new\.path_digest is distinct from public\.storage_removal_digest\('documents', v_path\)/);
  });
  it("★ record_storage_purge_outcome binds every write to id AND bucket AND path, refuses a late reversal, and answers zero rows by name", () => {
    const f = fnBody("record_storage_purge_outcome");
    const updates = [...f.matchAll(/update public\.storage_deletion_outbox o[\s\S]*?;/g)].map((m) => m[0].replace(/\s+/g, " "));
    expect(updates).toHaveLength(3);
    for (const u of updates) expect(u).toMatch(/where o\.id = p_outbox_id and o\.bucket = p_bucket and o\.object_path = p_path and o\.status <> 'purged';$/);
    expect(/where id = p_outbox_id;/.test("update t set a = 1 where id = p_outbox_id;")).toBe(true);     // positive control for the id-only form
    expect(f).not.toMatch(/where (o\.)?id = p_outbox_id\s*;/);
    for (const word of ["'row_missing'", "'row_repointed'", "'already_purged'", "'not_authorized'", "'recorded'"]) expect(f, word).toContain(`return ${word}`);
    expect(f.indexOf("return 'already_purged'")).toBeLessThan(f.indexOf("update public.storage_deletion_outbox o"));   // decided before any write
    // a protected outcome never touches `attempts`; the two storage outcomes always do
    expect(updates.filter((u) => /attempts = o\.attempts \+ 1/.test(u))).toHaveLength(2);
    expect(updates.find((u) => u.includes("protected_count = o.protected_count + 1"))).not.toMatch(/attempts =/);
    expect(f).toMatch(/if not found then\s+return 'row_repointed';/);
  });
  it("★ estate binding: the queue guard fires on estate_id too, and every reader of the queue asks the same predicate", () => {
    expect(sql).toMatch(/before insert or update of object_path, bucket, estate_id on public\.storage_deletion_outbox\s+for each row execute function public\.storage_deletion_outbox_live_guard\(\)/);
    expect(/update of object_path, bucket on/.test("before insert or update of object_path, bucket on t")).toBe(true);   // positive control: the old column list is recognisable
    expect(sql).not.toMatch(/update of object_path, bucket on public\.storage_deletion_outbox/);
    const guard = fnBody("storage_deletion_outbox_live_guard");
    expect(guard).toMatch(/if not public\.storage_outbox_estate_consistent\(new\.estate_id, new\.bucket, new\.object_path\) then\s+raise exception 'storage_path_estate_mismatch'/);
    expect(guard.indexOf("storage_outbox_estate_consistent(")).toBeLessThan(guard.indexOf("storage_path_guard_lock("));
    for (const reader of ["storage_path_claimed_for_deletion", "select_storage_purge_batch"]) expect(fnBody(reader), reader).toContain("public.storage_outbox_estate_consistent(o.estate_id, o.bucket, o.object_path)");
    // the predicate: exact, case-sensitive, anchored, and fail-closed on NULL
    const pred = fnBody("storage_outbox_estate_consistent").replace(/\s+/g, " ");
    expect(pred).toContain("select coalesce( p_bucket is distinct from 'documents' or left(p_path, 8) <> 'estates/' or coalesce(substring(p_path from '^estates/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/') = p_estate::text, false), false);");
    expect(pred).not.toMatch(/lower\(|ilike|~\*/i);
    // the orphan sweep's claims carry no estate and are not touched by the rule
    expect(fnBody("claim_orphan_storage_objects")).not.toContain("storage_outbox_estate_consistent");
    expect(fnBody("storage_path_claimed_for_deletion")).toMatch(/or exists \(select 1 from public\.storage_orphan_claims c where c\.object_path = p_path\)/);
  });
  it("the batch puts never-refused rows first, then refused rows least recently checked first — and is read-only", () => {
    const f = fnBody("select_storage_purge_batch");
    expect(f).toMatch(/\n\s*stable\s*\n/);
    expect(f).toMatch(/order by o\.protected_at asc nulls first, o\.requested_at asc, o\.id/);
    expect(f).not.toMatch(/\b(insert|update|delete|truncate|perform)\b/i);
  });
  it("storage_removal_guard_status is STABLE, calls no other routine of this file, and contains no write", () => {
    const f = fnBody("storage_removal_guard_status");
    expect(f).toMatch(/\n\s*stable\s*\n/);
    expect(f).not.toMatch(/\b(insert|update|delete|truncate|perform|pg_advisory)\b/i);
    // string literals are stripped first: has_function_privilege NAMES the gate in a literal, it does not call it
    const noStrings = f.slice(f.indexOf("as $function$")).replace(/'(?:[^']|'')*'/g, "''");    // the body only: the header names this routine itself
    expect(/public\.authorize_storage_removal\(/.test(f)).toBe(true);            // positive control: the literal is there, and the raw matcher sees it
    expect(noStrings).not.toMatch(/public\.(storage_path_\w+|storage_removal_\w+|select_\w+|authorize_\w+|claim_\w+|record_\w+)\(/);
    expect(noStrings).toMatch(/has_function_privilege\(/);                        // the strip left the code standing
  });
  it("★ authorize_owner_purge reads the target ONCE: ownership is decided for, and the bucket and path returned from, the same row", () => {
    const strip = (x: string) => x.replace(/\s+/g, " ");
    // positive control: the 0039 routine has the shape this forbids — two reads of the queue by id, the second after the ownership check
    const old = strip(stripSqlComments(readFileSync(join(ROOT, "db/functions/authorize_purge.sql"), "utf8")));
    const reads = (body: string) => body.match(/from public\.storage_deletion_outbox\b/g) ?? [];
    expect(reads(old)).toHaveLength(2);
    expect(old.indexOf("is_estate_owner(v_estate)")).toBeLessThan(old.lastIndexOf("from public.storage_deletion_outbox"));
    expect(old).toContain("update public.storage_deletion_outbox set attempts = attempts + 1 where id = p_outbox_id;");   // and it charges

    const f = strip(fnBody("authorize_owner_purge"));
    expect(reads(f)).toHaveLength(1);                                             // exactly one read of the queue
    expect(f).toContain("select o.estate_id, o.bucket, o.object_path into v_estate, v_captured_bucket, v_captured_path from public.storage_deletion_outbox o where o.id = p_outbox_id and o.status <> 'purged';");
    // …and it comes BEFORE the ownership check; nothing reads the table after it
    expect(f.indexOf("from public.storage_deletion_outbox")).toBeLessThan(f.indexOf("is_estate_owner(v_estate)"));
    expect(f.slice(f.indexOf("is_estate_owner(v_estate)"))).not.toMatch(/\b(select|from|return query)\b/i);
    // the estate binding is decided AFTER ownership, from the captured row — never from a second read
    expect(f).toMatch(/if not public\.storage_outbox_estate_consistent\(v_estate, v_captured_bucket, v_captured_path\) then raise exception 'storage_path_estate_mismatch'/);
    expect(f.indexOf("is_estate_owner(v_estate)")).toBeLessThan(f.indexOf("storage_outbox_estate_consistent("));
    // what is returned is what was captured
    expect(f).toMatch(/v_bucket := v_captured_bucket; v_path := v_captured_path; return next; end;\s*$/);
    expect(f).not.toMatch(/\b(update|insert|delete)\b/i);                        // counts nothing, writes nothing
    // the refusals are the same three, in the same order, with the same codes
    const raises = (body: string) => [...body.matchAll(/raise exception '(\w+)' using errcode = '(\w+)'/g)].map((m) => `${m[1]}:${m[2]}`);
    expect(raises(f)).toEqual(["auth_required:42501", "outbox_not_found_or_purged:P0002", "not_estate_owner:42501", "storage_path_estate_mismatch:P0001"]);
    expect(raises(old)).toEqual(raises(f).slice(0, 3));                           // the first three are the 0039 routine's, in its order
  });
});
