/**
 * THE OWNER ROUTE AGAINST REAL POSTGRESQL — one request, entered at the exported `POST` handler of
 * api/claims/[action].ts, with both database clients backed by the disposable container that
 * scripts/verifyLiveFileProtection.mjs created.
 *
 * ★ WHAT IS REAL. The handler and the library; every routine it calls (`authorize_owner_purge`,
 *   `authorize_storage_removal`, `record_storage_purge_outcome`), the triggers, the
 *   grants, and the outbox row. `authed` runs as role `authenticated` with the synthetic owner's uid;
 *   `admin` runs as `service_role`.
 * ★ WHAT IS NOT. There is no PostgREST: a call is translated to SQL and run through `docker exec psql`, so
 *   an error carries PostgreSQL's SQLSTATE (a missing routine is 42883, where PostgREST would say
 *   PGRST202 — the route treats both alike, proven in test/liveFileProtectionRoute.test.ts). There is no
 *   storage service: the remover records the call and deletes the matching SYNTHETIC `storage.objects` row.
 *   The JWT check and the rate limiter are replaced.
 * ★ THE HANDOFF CAN BE HELD. `AW_LFP_HANDOFF_SQL`, when set, is run inside the storage call — after the
 *   gate has committed, before the object is removed and before the result is recorded.
 * ★ IT REFUSES TO RUN WITHOUT ITS CONTAINER. No skip: a missing variable is a failure.
 */
import { expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const need = (k: string): string => { const v = process.env[k]; if (!v) throw new Error(`${k} is required — this file is run only by scripts/verifyLiveFileProtection.mjs`); return v; };
const CONTAINER = need("AW_LFP_CONTAINER"), OWNER = need("AW_LFP_USER"), OUTBOX_ID = need("AW_LFP_OUTBOX_ID");
const EXPECT = JSON.parse(need("AW_LFP_EXPECT")) as { status: number; body: unknown; removes: number };
if (!/^aw-live-file-protection-\d+$/.test(CONTAINER)) throw new Error("refusing: not a container this verifier created");

const lit = (v: unknown): string => v === null || v === undefined ? "null" : typeof v === "boolean" ? String(v) : typeof v === "number" ? String(v)
  : Array.isArray(v) ? `array[${v.map(lit).join(",")}]::text[]` : `'${String(v).replace(/'/g, "''")}'`;
const psql = (sql: string) => spawnSync("docker", ["exec", "-i", CONTAINER, "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-q", "-tA", "-f", "-"], { input: `\\set VERBOSITY verbose\n${sql}`, encoding: "utf8" });
const HANDOFF_SQL = process.env.AW_LFP_HANDOFF_SQL ?? "";
/** Routines that return one value, which PostgREST hands back bare rather than as a row set. */
const SCALAR = new Set(["record_storage_purge_outcome"]);
const calls: string[] = [], removerCalls: string[] = [];
const rpc = (prelude: string) => async (fn: string, args: Record<string, unknown>) => {
  calls.push(fn);
  if (!/^[a-z_]+$/.test(fn)) throw new Error("bad routine name");
  const named = Object.entries(args).map(([k, v]) => `${k} => ${lit(v)}`).join(", ");
  const r = psql(`${prelude}\n\\echo <<ANSWER>>\nselect ${SCALAR.has(fn) ? `to_json(public.${fn}(${named}))` : `coalesce(json_agg(t), '[]'::json) from public.${fn}(${named}) t`};`);
  if (r.status !== 0) { const m = /ERROR:\s+([0-9A-Z]{5}):\s+(.*)/.exec(r.stderr); return { data: null, error: { code: m?.[1] ?? "XX000", message: m?.[2] ?? "unparsed" } }; }
  // The prelude prints too, and json_agg spreads its rows over several lines: take everything after the marker, whole.
  return { data: JSON.parse(r.stdout.slice(r.stdout.indexOf("<<ANSWER>>") + "<<ANSWER>>".length).trim() || "[]"), error: null };
};
const h = vi.hoisted(() => ({ authed: null as unknown, admin: null as unknown }));
h.authed = { rpc: rpc(`select set_config('app.uid', '${OWNER}', false); select set_config('app.admin', 'off', false); set role authenticated;`) };
h.admin = {
  rpc: rpc(`set role service_role;`),
  storage: { from: (bucket: string) => ({ remove: async (paths: string[]) => { removerCalls.push(...paths);
    if (HANDOFF_SQL) { const hold = psql(HANDOFF_SQL); if (hold.status !== 0) throw new Error("the scripted handoff failed: " + hold.stderr.slice(0, 300)); }
    const r = psql(`delete from storage.objects where bucket_id = ${lit(bucket)} and name = any(${lit(paths)});`); return { error: r.status === 0 ? null : { message: "scripted remover failed" } }; } }) },
};
vi.mock("@supabase/supabase-js", () => ({ createClient: () => h.admin }));
vi.mock("../lib/auth.js", () => { class AuthError extends Error { kind = "invalid" as const; }
  return { AuthError, verifyJwt: async () => ({ jwt: "synthetic.jwt" }), getAuthedSupabaseClient: () => h.authed }; });
vi.mock("../lib/rateLimit.js", () => ({ enforce: async () => null }));

import { POST } from "../api/claims/[action].js";

it("POST /api/claims/purge_document against the real routines", async () => {
  process.env.SUPABASE_URL = "http://synthetic.invalid"; process.env.SUPABASE_SECRET_KEY = "synthetic-key";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const res = await POST(new Request("http://synthetic.invalid/api/claims/purge_document", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ outboxId: OUTBOX_ID }) }));
  const got = { status: res.status, body: await res.json(), removes: removerCalls.length };
  writeFileSync(need("AW_LFP_RESULT"), JSON.stringify({ ...got, rpcs: calls }));       // what the handler actually answered, for the verifier's log
  expect(calls.length).toBeGreaterThan(0);                 // the handler reached the database at all
  expect(calls).not.toContain("authorize_purge");
  for (const old of ["record_purge_result", "record_purge_removal_attempt"]) expect(calls).not.toContain(old);
  expect(got).toEqual(EXPECT);
});
