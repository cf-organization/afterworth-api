/**
 * THE DOCUMENTS LIST AND THE OPEN HINT — entered through the route (api/vault/documents.ts).
 *
 * ★ WHY THIS FILE EXISTS. The list gained one field, `canOpenFile`, read from a routine that only
 *   exists after migration 0072. api `main` deploys to both projects the moment it merges, and the
 *   migration is applied later, by hand. So the list MUST keep loading on a database that has never
 *   heard of the routine — and must mark nothing openable there.
 *
 * ★ WHAT IS REAL AND WHAT IS NOT. The exported handler, its masking and its reshaping are real. The
 *   JWT check, the rate limiter and the database client are replaced at the module boundary. Row
 *   visibility is NOT modelled: that is RLS.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const OWNER = "22222222-2222-4222-8222-222222222222";
const ESTATE = "55555555-5555-4555-8555-555555555555";
const DOC_A = "11111111-1111-4111-8111-11111111111a";
const DOC_B = "11111111-1111-4111-8111-11111111111b";

const h = vi.hoisted(() => ({
  hint: { data: null as unknown, error: null as { code: string; message: string } | null },
  hintThrows: false,
  rpcs: [] as string[],
  caller: "22222222-2222-4222-8222-222222222222",
}));
vi.mock("../lib/auth.js", () => {
  class AuthError extends Error { kind = "invalid" as const; }
  const rows = (table: string) => table === "documents"
    ? [docRow("11111111-1111-4111-8111-11111111111a", "Insurance policy"), docRow("11111111-1111-4111-8111-11111111111b", "Property deed")]
    : [];
  function docRow(id: string, title: string) {
    return { id, estate_id: "55555555-5555-4555-8555-555555555555", owner_id: "22222222-2222-4222-8222-222222222222", doc_type: "insurance", title,
      storage_path: `estates/x/vault/${id}.pdf`, mime_type: "application/pdf", size_bytes: 10, sha256: null, is_encrypted: false,
      created_at: "2026-12-01T00:00:00Z", sensitivity: "high", doc_subtype: "insurance_policy" };
  }
  const chain = (table: string) => {
    const result = { data: rows(table), error: null };
    const q: Record<string, unknown> = { select: () => q, eq: () => q, order: () => q, then: (ok: (v: unknown) => unknown) => Promise.resolve(result).then(ok) };
    return q;
  };
  return {
    AuthError,
    verifyJwt: async () => ({ jwt: "synthetic.jwt", userId: h.caller }),
    getAuthedSupabaseClient: () => ({
      from: (table: string) => chain(table),
      rpc: async (fn: string) => { h.rpcs.push(fn); if (h.hintThrows) throw new Error("network"); return h.hint; },
    }),
  };
});
vi.mock("../lib/rateLimit.js", () => ({ enforce: async () => null }));
import { POST } from "../api/vault/documents.js";

const list = async () => {
  const res = await POST(new Request("https://synthetic.invalid/api/vault/documents", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ estateId: ESTATE }) }));
  return { status: res.status, docs: ((await res.json()) as { documents: Record<string, unknown>[] }).documents };
};
const flags = (docs: Record<string, unknown>[]) => Object.fromEntries(docs.map((d) => [d.id, d.canOpenFile]));

beforeEach(() => { h.hint = { data: null, error: null }; h.hintThrows = false; h.rpcs.length = 0; h.caller = OWNER; });

describe("canOpenFile on the documents list", () => {
  it("positive control — the routine's answer marks exactly the documents it names (case-insensitive ids)", async () => {
    h.hint = { data: [{ document_id: DOC_B.toUpperCase() }], error: null };
    const r = await list();
    expect(r.status).toBe(200);
    expect(flags(r.docs)).toEqual({ [DOC_A]: false, [DOC_B]: true });
    expect(h.rpcs).toEqual(["document_file_view_hints"]);
  });

  it.each([
    ["the routine does not exist yet (0072 not applied)", () => { h.hint = { data: null, error: { code: "PGRST202", message: "Could not find the function public.document_file_view_hints" } }; }],
    ["the routine errors", () => { h.hint = { data: null, error: { code: "XX000", message: "boom" } }; }],
    ["the call throws", () => { h.hintThrows = true; }],
    ["the routine answers nothing", () => { h.hint = { data: [], error: null }; }],
  ])("★ the list still loads, with nothing openable, when %s", async (_n, arrange) => {
    arrange();
    const r = await list();
    expect(r.status).toBe(200);
    expect(r.docs.map((d) => d.title)).toEqual(["Insurance policy", "Property deed"]);
    expect(flags(r.docs)).toEqual({ [DOC_A]: false, [DOC_B]: false });
  });

  it("the hint never changes what a row shows: a masked row stays masked even when marked openable", async () => {
    h.caller = "99999999-9999-4999-8999-999999999999"; // not the owner, and the fake returns no grants → every row masks
    h.hint = { data: [{ document_id: DOC_A }], error: null };
    const r = await list();
    const a = r.docs.find((d) => d.id === DOC_A)!;
    expect(a.title).toBe("Protected Document");
    expect(a.fileName).toBeNull();
    expect(a.canOpenFile).toBe(true); // the hint is the routine's; masking is the tier's. Neither reads the other.
  });

  it("the field is additive: every key the app decoded before is still present", async () => {
    const r = await list();
    for (const k of ["id", "estateId", "title", "documentType", "documentSubtype", "fileName", "fileSizeBytes", "uploadedAt", "uploadedBy", "isVerified", "accessLevel", "sensitivity", "visibilityTier", "status"]) {
      expect(Object.keys(r.docs[0])).toContain(k);
    }
  });
});
