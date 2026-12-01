/**
 * CREATE_ASSET — entered through the ROUTE (api/vault/grants/[action].ts), not through the database.
 *
 * ★ WHY THIS FILE EXISTS. The route kept its own list of asset-grant categories and that list had four
 *   entries while `create_asset_grant` accepts five. The mobile app offers "What the estate holds"
 *   (`estate_inventory`), the database routine accepts it, and the route answered 400 before the database
 *   was ever asked — so no owner could share the inventory with anyone. Found by sharing one, on a device.
 *   The SQL suite calls `create_asset_grant` directly and therefore starts after the line that refused.
 *
 * ★ WHAT IS REAL AND WHAT IS NOT. The exported `POST` handler, its parsing, its allowlists and its
 *   status mapping are real. The JWT check, the rate limiter and the database client are replaced at the
 *   module boundary; the client records every call and answers from a script. Authorization is NOT
 *   modelled here: the owner gate and the tier ceiling live in `create_asset_grant`, and this file proves
 *   only that the route hands the request to that routine unchanged and passes its refusal through.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Err = { code: string; message: string } | null;
const h = vi.hoisted(() => ({
  rpcs: [] as { fn: string; args: Record<string, unknown> }[],
  answer: { data: null as unknown, error: null as Err },
}));
vi.mock("../lib/auth.js", () => {
  class AuthError extends Error { kind = "invalid" as const; }
  return {
    AuthError,
    verifyJwt: async () => ({ jwt: "synthetic.jwt", userId: "owner" }),
    getAuthedSupabaseClient: () => ({
      rpc: async (fn: string, args: Record<string, unknown>) => { h.rpcs.push({ fn, args }); return h.answer; },
      from: () => { throw new Error("create_asset must not read or write a table directly"); },
    }),
  };
});
vi.mock("../lib/rateLimit.js", () => ({ enforce: async () => null }));

import { POST } from "../api/vault/grants/[action].js";

const ESTATE = "11111111-1111-4111-8111-111111111111";
const GRANTEE = "22222222-2222-4222-8222-222222222222";
const GRANT = "33333333-3333-4333-8333-333333333333";

/** The body the mobile app sends when an owner chooses "Category totals" for a beneficiary. */
const categoryTotalsForBeneficiary = {
  estateId: ESTATE, granteeUserId: GRANTEE, granteeRole: "beneficiary",
  category: "estate_inventory", visibilityTier: "category_summary", releaseCondition: "immediately",
};
const grantRow = (category: string, tier: string) => ({
  id: GRANT, estate_id: ESTATE, grantee_user_id: GRANTEE, grantee_role: "beneficiary", professional_type: null,
  document_id: null, category, visibility_tier: tier, release_condition: "immediately", requires_step_up: false,
  status: "active", granted_by_user_id: "owner", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z",
  revoked_at: null, revoked_by_user_id: null, approved_at: null, approved_by_user_id: null,
});
const call = (body: unknown) =>
  POST(new Request("https://synthetic.invalid/api/vault/grants/create_asset", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));

beforeEach(() => { h.rpcs.length = 0; h.answer = { data: null, error: null }; });

describe("POST /api/vault/grants/create_asset", () => {
  it("control: a category the route has always accepted reaches create_asset_grant", async () => {
    h.answer = { data: [grantRow("account_balances", "category_summary")], error: null };
    const res = await call({ ...categoryTotalsForBeneficiary, category: "account_balances" });
    expect(res.status).toBe(200);
    expect(h.rpcs.map((r) => r.fn)).toEqual(["create_asset_grant"]);
  });

  it("a beneficiary's \"Category totals\" request for estate_inventory reaches create_asset_grant as category_summary", async () => {
    h.answer = { data: [grantRow("estate_inventory", "category_summary")], error: null };
    const res = await call(categoryTotalsForBeneficiary);
    expect(res.status).toBe(200);
    expect(h.rpcs).toEqual([{
      fn: "create_asset_grant",
      args: {
        p_estate_id: ESTATE, p_grantee_user_id: GRANTEE, p_grantee_role: "beneficiary",
        p_category: "estate_inventory", p_visibility_tier: "category_summary",
        p_release_condition: "immediately", p_professional_type: null, p_requires_step_up: false,
      },
    }]);
    const body = (await res.json()) as { grant: Record<string, unknown> };
    expect(body.grant).toMatchObject({ category: "estate_inventory", visibilityTier: "category_summary" });
  });

  it.each(["estate_inventory ", "Estate_Inventory", "estate_assets", "documents", "", "*"])(
    "an unknown category (%j) is refused before the database is asked",
    async (category) => {
      const res = await call({ ...categoryTotalsForBeneficiary, category });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_request" });
      expect(h.rpcs).toEqual([]);
    },
  );

  it("a non-string category is refused before the database is asked", async () => {
    const res = await call({ ...categoryTotalsForBeneficiary, category: ["estate_inventory"] });
    expect(res.status).toBe(400);
    expect(h.rpcs).toEqual([]);
  });

  it("the database's refusals pass through unchanged — the route adds no authority of its own", async () => {
    // not the owner
    h.answer = { data: null, error: { code: "42501", message: "not estate owner" } };
    const notOwner = await call(categoryTotalsForBeneficiary);
    expect(notOwner.status).toBe(403);
    // over the beneficiary ceiling: the route forwards the tier and the routine refuses it
    const ceiling = "asset grant ceiling: role beneficiary cannot be granted tier full_detail for category estate_inventory";
    h.answer = { data: null, error: { code: "42501", message: ceiling } };
    const overCeiling = await call({ ...categoryTotalsForBeneficiary, visibilityTier: "full_detail" });
    expect(overCeiling.status).toBe(403);
    expect(await overCeiling.json()).toEqual({ error: "forbidden", message: ceiling });
    expect(h.rpcs.map((r) => [r.fn, r.args.p_visibility_tier])).toEqual([
      ["create_asset_grant", "category_summary"],
      ["create_asset_grant", "full_detail"],
    ]);
  });

  /**
   * ★ THE CAUSE WAS TWO LISTS. The routine's list gained `estate_inventory` in Phase 10 and the route's
   *   did not. Both are read from source here — the route's Set and the routine's `not in (...)` — and
   *   must name the same categories. Each extraction must find exactly one list with members, so a
   *   renamed constant or a rewritten guard fails this test instead of comparing two empty sets.
   */
  it("the route's category list is the list create_asset_grant accepts", () => {
    const quoted = (list: string) => [...list.matchAll(/['"]([a-z_]+)['"]/g)].map((m) => m[1]).sort();
    const route = readFileSync(new URL("../api/vault/grants/[action].ts", import.meta.url), "utf8");
    const routeLists = [...route.matchAll(/const ASSET_CATEGORIES = new Set\(\[([^\]]*)\]\)/g)];
    expect(routeLists).toHaveLength(1);
    const sql = readFileSync(new URL("../db/functions/create_asset_grant.sql", import.meta.url), "utf8")
      .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    const sqlLists = [...sql.matchAll(/p_category not in\s*\(([^)]*)\)/g)];
    expect(sqlLists).toHaveLength(1);
    const fromRoute = quoted(routeLists[0][1]);
    const fromRoutine = quoted(sqlLists[0][1]);
    expect(fromRoutine).toContain("estate_inventory");
    expect(fromRoutine.length).toBe(5);
    expect(fromRoute).toEqual(fromRoutine);
  });
});
