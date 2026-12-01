/**
 * 0071 — an asset's own sharing level decides whether it can be part of a non-owner's inventory view.
 *
 * The BEHAVIOUR is proven against PostgreSQL by db/tests/inventory_sensitivity_disclosure_authorization.sql
 * (run by `npm run test:sql-auth`). This file proves the things a database run cannot:
 *
 *   · that the text an operator applies (the migration) is the text the harness exercised (the mirror);
 *   · that 0071 is 0066's get_estate_discovery plus EXACTLY the named additions — so re-creating the
 *     function cannot quietly drop a connector rule 0066 decided;
 *   · that BOTH reads of estate_assets inside the reader carry the filter, and carry it before the
 *     grouping — a filter on the item rows alone would leave the aggregate republishing the row;
 *   · that the SQL suite is registered, runs before the exit matrix, and its sentinel is required.
 */
import { describe, expect, test } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SQL_SUITE_PARTS } from "../scripts/lib/sqlSuiteParts.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const M0066 = "db/migrations/0066_20261119_beneficiary_connector_disclosure.sql";
const M0071 = "db/migrations/0071_20261201_inventory_sharing_level_disclosure.sql";
const MIRROR = "db/functions/estate_discovery_rpcs.sql";
const BUNDLE = "db/bundles/estate_inventory_and_discovery_bundle.sql";
const SUITE = "db/tests/inventory_sensitivity_disclosure_authorization.sql";
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
/** `--` comments blanked (strings kept), whitespace collapsed — the comparison is about code. */
const code = (sql: string) => sql.replace(/--[^\n]*/g, "").replace(/\s+/g, " ").trim();
function fnBlock(sql: string, name: string): string {
  const m = sql.match(new RegExp(`create or replace function public\\.${name}\\([\\s\\S]*?\\$function\\$;`));
  return m ? code(m[0]) : "";
}

/** The three additions, as code. Removing exactly these from 0071's body must leave 0066's. */
const DECLARATION = "v_inv_role text; ";
const ROLE_LOOKUP =
  "if not v_is_owner and v_tier <> 'hidden' then select g.grantee_role into v_inv_role from public.access_grants g " +
  "where g.estate_id = p_estate and g.grantee_user_id = v_uid and g.category = 'estate_inventory' " +
  "and g.status = 'active' limit 1; end if; ";
const FILTER = "and (v_is_owner or coalesce(public.document_grantable(v_inv_role, a.sensitivity), false)) ";

describe("the scan set is real", () => {
  test("every file this suite reasons about exists and holds a get_estate_discovery body where it should", () => {
    for (const f of [M0066, M0071, MIRROR, BUNDLE, SUITE]) {
      expect(existsSync(join(ROOT, f)), f).toBe(true);
      expect(read(f).length, f).toBeGreaterThan(400);
    }
    for (const f of [M0066, M0071, MIRROR]) {
      expect(fnBlock(read(f), "get_estate_discovery").length, f).toBeGreaterThan(3000);
    }
  });
  test("the comment stripper keeps code and drops prose", () => {
    expect(code("select 1; -- sensitivity\n select 2")).toBe("select 1; select 2");
  });
});

describe("★ what is applied is what was tested", () => {
  test("get_estate_discovery is the same text in migration 0071 and in db/functions", () => {
    expect(fnBlock(read(MIRROR), "get_estate_discovery")).toBe(fnBlock(read(M0071), "get_estate_discovery"));
  });
  test("the estate bundle the SQL suite loads carries that same body", () => {
    expect(fnBlock(read(BUNDLE), "get_estate_discovery")).toBe(fnBlock(read(M0071), "get_estate_discovery"));
  });
});

describe("★ 0071 is 0066 plus the named additions, and nothing else", () => {
  const now = fnBlock(read(M0071), "get_estate_discovery");
  const was = fnBlock(read(M0066), "get_estate_discovery");
  const count = (hay: string, needle: string) => hay.split(needle).length - 1;

  test("positive control: 0066's body carries none of the additions", () => {
    expect(count(was, DECLARATION)).toBe(0);
    expect(count(was, "v_inv_role")).toBe(0);
    expect(count(was, "a.sensitivity")).toBe(0);
  });
  test("0071 declares the role once, resolves it once, and filters BOTH estate_assets reads", () => {
    expect(count(now, DECLARATION)).toBe(1);
    expect(count(now, ROLE_LOOKUP)).toBe(1);
    expect(count(now, FILTER)).toBe(2);
    expect(count(now, "from public.estate_assets a")).toBe(2);
  });
  test("removing exactly those additions from 0071 yields 0066's body, character for character", () => {
    const stripped = now.replace(DECLARATION, "").replace(ROLE_LOOKUP, "").split(FILTER).join("");
    expect(stripped).toBe(was);
  });
  test("the filter precedes the grouping in the category read — no aggregate is built over an unfiltered set", () => {
    const categories = now.slice(now.indexOf("join public.estate_asset_category c"), now.indexOf("group by a.category"));
    expect(categories.length).toBeGreaterThan(50);
    expect(categories).toContain(FILTER.trim());
  });
  test("the owner's bypass is the ownership gate's own answer, not a tier comparison", () => {
    expect(now).toContain("v_is_owner := public.is_estate_owner(p_estate);");
    expect(now).not.toMatch(/v_tier = 'full_detail' or coalesce\(public\.document_grantable/);
  });
});

describe("the migration guards its own prerequisites", () => {
  const sql = code(read(M0071));
  test("it refuses to run without 0066's helpers, the ceiling and the column, before replacing anything", () => {
    const guard = sql.indexOf("0071_prerequisite_missing");
    const replace = sql.indexOf("create or replace function public.get_estate_discovery(");
    expect(guard).toBeGreaterThan(-1);
    expect(replace).toBeGreaterThan(guard);
    for (const need of ["effective_balance_tier", "connector_disclosure_tier", "inventory_disclosure_tier", "document_grantable"]) {
      expect(sql.slice(0, replace)).toContain(`'${need}'`);
    }
    expect(sql.slice(0, replace)).toContain("column_name = 'sensitivity'");
  });
  test("it creates no table, column, policy or row, and replaces exactly one function", () => {
    expect(sql).not.toMatch(/\b(create table|alter table|create policy|drop policy|insert into|update public\.|delete from)\b/i);
    expect(sql.match(/create or replace function/g)).toHaveLength(1);
  });
});

describe("registration", () => {
  test("the SQL suite is loaded after the connector suite and before the exit matrix", () => {
    const k = SQL_SUITE_PARTS.indexOf(SUITE);
    expect(k).toBeGreaterThan(SQL_SUITE_PARTS.indexOf("db/tests/beneficiary_connector_disclosure_authorization.sql"));
    expect(SQL_SUITE_PARTS.indexOf("db/tests/phase10_exit_matrix.sql")).toBeGreaterThan(k);
  });
  test("the runner requires this suite's sentinel, and the suite emits it", () => {
    const sentinel = "ALL INVENTORY SENSITIVITY ASSERTIONS PASSED";
    expect(read("scripts/verifySqlAuthorization.mjs")).toContain(`'${sentinel}'`);
    expect(read(SUITE)).toContain(`raise notice '${sentinel}'`);
  });
});
