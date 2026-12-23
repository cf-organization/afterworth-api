/**
 * The Phase 11 firewall, pinned as a TRIPWIRE — not as a description.
 *
 * ★ WHAT THIS FILE IS FOR. Phase 11 will connect death verification to disclosure. The single most
 * likely way to get that wrong is not a missing check; it is wiring the release state into an
 * authorization path that already exists, one call site at a time, and discovering afterwards that
 * the six places which independently evaluate a release condition did not all move together.
 *
 * This file records the CURRENT boundary in a form that fails loudly the moment someone crosses it
 * without deciding to. It asserts no policy about what Phase 11 should do — only what is true today,
 * so that changing it has to be deliberate.
 *
 * ★ IT IS A SOURCE-TEXT AUDIT, DELIBERATELY. The runtime suite already proves the BEHAVIOUR (an
 * approved claim discloses nothing — `db/tests/phase10_exit_matrix.sql`). What a runtime test cannot
 * see is *structure*: that no authorization path so much as consults the release seam. A behavioural
 * test would still pass on the day someone wires `estate_release_state` into
 * `inventory_disclosure_tier` behind a condition that happens to be false in the fixture.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const FUNCTIONS = path.join(ROOT, "db/functions");

/** Every function source, comments stripped, so prose ABOUT the seam never satisfies a rule. */
const sources = fs
  .readdirSync(FUNCTIONS)
  .filter((f) => f.endsWith(".sql"))
  .map((f) => ({
    file: f,
    // Line comments only: SQL string literals must survive, since a condition literal IS the evidence.
    code: fs
      .readFileSync(path.join(FUNCTIONS, f), "utf8")
      .split("\n")
      .filter((l) => !/^\s*--/.test(l))
      .map((l) => l.replace(/\s--.*$/, ""))
      .join("\n"),
  }));

describe("0 · the audit is reading something", () => {
  it("finds a substantial set of function sources", () => {
    expect(sources.length).toBeGreaterThan(30);
    expect(sources.some((s) => s.file === "estate_discovery_rpcs.sql")).toBe(true);
  });

  it("comment stripping kept the code and removed the prose", () => {
    const disco = sources.find((s) => s.file === "estate_discovery_rpcs.sql")!.code;
    expect(disco).toContain("estate_release_state");
    expect(disco).not.toContain("THE SEAM");
  });
});

describe("1 · the release seam is REPORTED, never CONSULTED", () => {
  /**
   * ★ THE INVARIANT THAT MAKES THE FIREWALL STRUCTURAL RATHER THAN CAREFUL.
   *
   * `estate_release_state` is a projection of `claim_packets.status`. Today exactly one production
   * function calls it — `get_estate_discovery` — and it does so to place a LABEL in the payload. No
   * authorization decision anywhere reads it.
   *
   * That is why an approved claim cannot disclose anything: not because each read path checks the
   * state and refuses, but because no read path knows the state exists. Phase 11 changes this on
   * purpose; until then, a new caller is an accident.
   */
  const callers = sources.filter(
    (s) =>
      s.file !== "estate_discovery_rpcs.sql" &&
      /\bpublic\.estate_release_state\s*\(/.test(s.code)
  );

  it("no function other than get_estate_discovery calls estate_release_state", () => {
    expect(callers.map((c) => c.file)).toEqual([]);
  });

  it("get_estate_discovery uses it only to build a payload field", () => {
    const disco = sources.find((s) => s.file === "estate_discovery_rpcs.sql")!.code;
    /**
     * ★ CALL SITES ONLY — the DEFINITION is not a use. The first version matched
     * `public.estate_release_state(` anywhere, which includes
     * `create or replace function public.estate_release_state(p_estate uuid)` — the function lives
     * in this same file. It failed on its own declaration, which is the "a token match is not a
     * usage match" trap seen from the other side.
     */
    const uses = [...disco.matchAll(/(?<!function\s)public\.estate_release_state\s*\(/g)];
    expect(uses.length).toBeGreaterThan(0);
    // Every call site is an argument to jsonb_build_object, never the subject of a comparison.
    for (const m of uses) {
      const window = disco.slice(Math.max(0, m.index! - 120), m.index! + 60);
      expect(window).toContain("'release_state'");
      expect(window).not.toMatch(/if\s|when\s|=\s*public\.estate_release_state/);
    }
  });

  it("detection sanity: the matcher finds a real call", () => {
    expect(/\bpublic\.estate_release_state\s*\(/.test("x := public.estate_release_state(e);")).toBe(true);
    expect(/\bpublic\.estate_release_state\s*\(/.test("-- mentions estate_release_state")).toBe(false);
  });
});

describe("2 · death- and claim-conditioned grants are dormant at EVERY evaluation site", () => {
  /**
   * ★ SIX SITES, TWO RULES, ONE INVARIANT — and the count is the point.
   *
   * Release conditions are evaluated independently in `can_access_document`,
   * `inventory_disclosure_tier`, `notification_grant_is_live`, `list_estate_assets` (twice) and
   * `get_estate_net_worth` (twice). Documents/inventory/notifications additionally honour the two
   * approval-conditioned states; assets and net worth accept `immediately` alone.
   *
   * No site accepts a death- or claim-conditioned grant. Because the rule is DUPLICATED rather than
   * centralized, Phase 11 cannot activate death conditions in one place — and this test is what
   * turns "we remembered all six" into something the suite checks.
   */
  const DORMANT = [
    "after_verified_death_or_incapacity",
    "after_claim_case_approval",
    "after_identity_verification",
    "never",
  ] as const;

  const evaluators = sources.filter((s) => /release_condition/.test(s.code));

  it("the evaluator set is non-empty and includes the known read paths", () => {
    const files = evaluators.map((e) => e.file);
    for (const f of [
      "estate_discovery_rpcs.sql",
      "list_estate_assets.sql",
      "connector_disclosure_tier.sql",   // ★ 0066 — the connector readers' one evaluator
      "lifecycle_notification_rpcs.sql",
    ]) {
      expect(files).toContain(f);
    }
  });

  /**
   * ★ THE SUBJECT OF THE COMPARISON IS OFTEN A LOCAL VARIABLE, NOT THE COLUMN.
   *
   * The first version of this rule matched `release_condition <op> '<dormant>'` and a mutation
   * admitting a death condition SURVIVED it — because `inventory_disclosure_tier` selects the column
   * into `v_cond` and compares the VARIABLE. The most important evaluator in the codebase was
   * invisible to a rule written for the column name.
   *
   * So the subject is any of the spellings a release condition actually travels under here.
   */
  const SUBJECT = String.raw`(release_condition|v_cond|p_release_condition)`;
  const admits = (code: string, condition: string) =>
    new RegExp(`${SUBJECT}\\s*(=|in\\s*\\()[^;]{0,160}${condition}`, "i").test(code);

  /**
   * ★ UPDATED DELIBERATELY IN PHASE 11-B — THIS TRIPWIRE FIRED, WHICH IS WHAT IT IS FOR.
   *
   * The release rule now lives in ONE module, `release_conditions.sql`, and that module contains two
   * functions with different relationships to this invariant:
   *
   *   · `release_condition_satisfied` — the EVALUATOR. The dormancy rule applies with full force,
   *     and its body is inspected below exactly like every other evaluator.
   *   · `release_condition_writable` — a WRITE-TIME VOCABULARY list. It compares the condition to
   *     every legal value INCLUDING the dormant ones, because "an owner may STORE this" and "a
   *     reader may SEE under this" are different questions. Listing `never` as storable is not
   *     admitting `never` as satisfied — a matcher that cannot tell those apart would force the
   *     vocabulary out of the canonical module, which is the opposite of what this file protects.
   *
   * So the writable gate's body is excised before the admission scan, ON THAT ONE FILE, and the
   * excision is verified rather than assumed: the satisfied-evaluator's body must still be present
   * and still be scanned. Everything else is scanned whole, exactly as before.
   */
  const scannable = (file: string, code: string): string => {
    if (file !== "release_conditions.sql") return code;
    const start = code.indexOf("function public.release_condition_writable");
    expect(start, "the writable gate moved — update the excision").toBeGreaterThan(-1);
    const end = code.indexOf("$function$;", start);
    expect(end, "could not find the end of the writable gate body").toBeGreaterThan(start);
    const remainder = code.slice(0, start) + code.slice(end);
    // The evaluator must survive the excision, or this carve-out just blinded the tripwire.
    expect(remainder).toContain("function public.release_condition_satisfied");
    expect(remainder).toContain("'immediately'");
    return remainder;
  };

  it.each(DORMANT)("no evaluator admits %s as a released condition", (condition) => {
    for (const { file, code } of evaluators) {
      // A dormant condition may be NAMED (a catalog, a CHECK list) but never COMPARED as accepted.
      expect(admits(scannable(file, code), condition), `${file} appears to admit ${condition}`).toBe(false);
    }
  });

  it("after_verified_incapacity is admitted by NO evaluator", () => {
    // The 11-B vocabulary widened; the incapacity condition remains SATISFIABLE by nothing — no
    // incapacity workflow exists (R6), so an evaluator admitting it would disclose an estate while
    // its owner is alive.
    for (const { file, code } of evaluators) {
      expect(
        admits(scannable(file, code), "after_verified_incapacity"),
        `${file} appears to admit after_verified_incapacity`
      ).toBe(false);
    }
  });

  /**
   * ★ THIS TRIPWIRE HAS FIRED TWICE, ONCE PER PHASE, WHICH IS WHAT IT IS FOR. 11-D admitted the
   * death condition conjoined with `death_verified`; 11-E RE-POINTED that conjunction at
   * `released`, because an accepted verification must not reach disclosure without the owner's
   * challenge window in between. Three halves are pinned here:
   *
   *   · every OTHER evaluator still admits nothing (release policy has not leaked out of the centre);
   *   · the ONE sanctioned admission exists and is conjoined with `released`;
   *   · `death_verified` no longer appears as a SATISFYING lifecycle anywhere in the module — the
   *     regression that would silently restore the 11-D behaviour and skip the safety seam.
   */
  it("after_verified_death is admitted ONLY by the canonical predicate, conjoined with RELEASED", () => {
    for (const { file, code } of evaluators) {
      if (file === "release_conditions.sql") continue;
      expect(
        admits(scannable(file, code), "after_verified_death"),
        `${file} admits after_verified_death locally — release policy leaked out of the canonical module`
      ).toBe(false);
    }
    const canonical = scannable("release_conditions.sql", evaluators.find((e) => e.file === "release_conditions.sql")!.code);
    expect(admits(canonical, "after_verified_death"), "the canonical predicate no longer admits the death condition — the activation was reverted silently").toBe(true);
    // The admission is CONJOINED with the lifecycle fact, in one expression.
    expect(canonical).toMatch(
      /p_release_condition\s*=\s*'after_verified_death'\s*\n?\s*and\s+p_lifecycle_state\s*=\s*'released'/
    );
    // ★ AND `death_verified` IS NOT A SATISFYING STATE. It may appear in the VALIDITY GATE (the
    // closed vocabulary list) — that is what makes an unknown lifecycle fail closed — but never as
    // the right-hand side of a satisfying comparison. Excising the gate line makes the difference
    // checkable rather than approximate.
    const gateLine = canonical.split("\n").find((l) => l.includes("p_lifecycle_state in ("));
    expect(gateLine, "the lifecycle validity gate disappeared — unknown states would no longer fail closed").toBeDefined();
    const withoutGate = canonical.split("\n").filter((l) => !l.includes("p_lifecycle_state in (") && !/^\s*'(challenge_window|challenge_halted|released)',?\)?\s*$/.test(l)).join("\n");
    expect(
      /p_lifecycle_state\s*=\s*'death_verified'/.test(withoutGate),
      "death_verified is compared as a SATISFYING lifecycle — the 11-E challenge window is bypassed"
    ).toBe(false);
    expect(
      /p_lifecycle_state\s*=\s*'challenge_(window|halted)'/.test(withoutGate),
      "a challenge state is compared as a satisfying lifecycle — the window or a halt would release"
    ).toBe(false);
    // And the conjunction lives under the STANDARD policy arm, after it and before the legacy arm.
    const standardArm = canonical.slice(canonical.indexOf("when 'standard' then"), canonical.indexOf("when 'legacy_immediate_only' then"));
    expect(standardArm).toContain("'after_verified_death'");
    const legacyArm = canonical.slice(canonical.indexOf("when 'legacy_immediate_only' then"), canonical.indexOf("else false"));
    expect(legacyArm, "the legacy policy arm names the death condition — the policies were harmonized (R10)").not.toContain("'after_verified_death'");
  });

  it("detection sanity: both the column and the variable spelling are caught", () => {
    expect(admits("and g.release_condition = 'after_verified_death_or_incapacity'", "after_verified_death_or_incapacity")).toBe(true);
    expect(admits("if not (v_cond = 'after_verified_death_or_incapacity' or v_cond = 'immediately')", "after_verified_death_or_incapacity")).toBe(true);
    expect(admits("v_cond in ('after_owner_approval','after_claim_case_approval')", "after_claim_case_approval")).toBe(true);
    // And a bare mention is NOT an admission.
    expect(admits("raise notice 'after_verified_death_or_incapacity stays dormant';", "after_verified_death_or_incapacity")).toBe(false);
  });
});

describe("3 · nothing can write a released state", () => {
  /**
   * ★ THE STRONGEST FORM THE FIREWALL TAKES TODAY: the transition is not implemented.
   *
   * `claim_packets.status` permits `'released'` and `encrypted_instructions.released` is a real
   * column, but no routine assigns either. `admin_decide_claim_packet` accepts only approve/reject.
   * "We check carefully before releasing" is a weaker guarantee than "there is no code that
   * releases", and this pins the stronger one until Phase 11 replaces it deliberately.
   */
  it("no function sets claim_packets.status to released", () => {
    const offenders = sources.filter((s) =>
      /update\s+public\.claim_packets[\s\S]{0,200}status\s*=\s*'released'/i.test(s.code)
    );
    expect(offenders.map((o) => o.file)).toEqual([]);
  });

  it("admin_decide_claim_packet accepts only approve and reject", () => {
    const src = sources.find((s) => s.file === "admin_decide_claim_packet.sql");
    expect(src).toBeDefined();
    expect(src!.code).toMatch(/p_decision not in \('approve', 'reject'\)/);
    expect(src!.code).not.toContain("'released'");
  });

  it("no function sets encrypted_instructions.released", () => {
    const offenders = sources.filter((s) =>
      /update\s+public\.encrypted_instructions[\s\S]{0,200}released\s*=\s*true/i.test(s.code)
    );
    expect(offenders.map((o) => o.file)).toEqual([]);
  });

  it("detection sanity: a release-writing update WOULD be caught", () => {
    const bad = "update public.claim_packets set status = 'released' where id = p_id;";
    expect(/update\s+public\.claim_packets[\s\S]{0,200}status\s*=\s*'released'/i.test(bad)).toBe(true);
  });
});

describe("4 · a fiduciary designation confers capacity, never disclosure", () => {
  /**
   * ★ THE PHASE 10 INVARIANT MOST AT RISK IN PHASE 11. The pull to say "the executor is handling the
   * estate, so show them the estate" is the whole reason this is written down. Every use of
   * `is_estate_executor` below is a CAPACITY gate, and none of them is a disclosure tier.
   */
  const executorGated = sources.filter(
    (s) =>
      s.file !== "is_estate_executor.sql" &&
      /\bpublic\.is_estate_executor\s*\(/.test(s.code)
  );

  it("is_estate_executor gates claim submission, the verification preview, case initiation, and the workflow READ", () => {
    /**
     * ★ WIDENED IN PHASE 11-C, DELIBERATELY AND ONCE. `death_verification.sql` joined the list: the
     * D2 decision routes case initiation, evidence attachment and cancellation through the same
     * canonical fiduciary predicate that has always gated claim submission. It remains a CAPACITY
     * gate — the file is separately pinned (deathVerificationFoundation.test.ts) to touch no
     * disclosure surface, and the disclosure projections below still may not consult it.
     *
     * ★ WIDENED AGAIN IN PHASE 11-I, AND THIS ONE CHANGES THE SENTENCE. `executor_workspace.sql`
     * is the first place capacity gates a READ. That is precisely the gap 11-H measured: a
     * fiduciary could START the death-verification process and had no way to read it back. The
     * addition is safe only because of what that read CONTAINS — no assets, counts, categories,
     * net worth, documents, beneficiaries, grants or tiers — which is asserted by execution in
     * `db/tests/executor_workspace_authorization.sql` (§3 information equivalence, §4 a 30-key
     * forbidden-vocabulary scan) and mutation-proven by five `p11i-workspace-leaks-*` classes.
     * "Capacity gates a read" is NOT the same claim as "capacity is a tier", and the distinction
     * is the entire subject of Phase 11-I.
     *
     * ★ WIDENED FOR MIGRATION 0074, AS THE SAME KIND OF READ. `death_evidence_read.sql` lets a
     * fiduciary read back what is attached to THEIR case: the case status, and per attachment an id,
     * a time and whether the caller attached it. Capacity decides who may ask; it discloses no
     * document. A document id appears only when the Vault already shows the caller a row for that
     * document, and a title only when the Vault shows them its real title (or it is their own
     * upload) — one internal helper, `vault_document_disclosure`, states the Vault's rule, and
     * capacity is never the reason. Proven by execution in scripts/verifyDeathEvidenceRead.mjs,
     * which holds the helper to the Vault's own code for every pairing of document and category
     * grant tier, and by its mutants ("every attachment is treated as fully disclosed", "a document
     * uploaded by ANY fiduciary of the estate is disclosed", "the title is returned whenever
     * can_access_document is true").
     */
    /**
     * ★ WIDENED IN 0073 (ASSET LEADS), BY AN OWNER DECISION, AND IT IS THE SECOND READ.
     * `asset_leads.sql` resolves "executor" through the same canonical predicate, and that capacity
     * gates both actions (investigate, assign, verify, dismiss, start a recovery) and a READ: the
     * executor sees every lead of the estate. That is the owner's decided visibility for Block 2.
     *
     * It does not make capacity a disclosure tier, for the same reason 11-I did not: of what the
     * read CONTAINS. A lead is a report made after release by a person who chose to make it — not
     * the owner's inventory, documents, grants or tiers. The read returns no submitter identity, no
     * title of a document the executor may not see, and only an opaque id for the one asset the
     * executor personally created. `scripts/verifyAssetLeads.mjs` asserts by execution that the
     * executor still reads zero rows of `estate_assets`, that `get_estate_discovery` still shows
     * the executor no inventory, and that the disclosure projections below are untouched (the next
     * test still forbids them a designation).
     */
    expect(executorGated.map((e) => e.file).sort()).toEqual(
      [
        "asset_leads.sql",
        "death_evidence_read.sql",
        "death_verification.sql",
        "executor_workspace.sql",
        "preview_required_verification_level.sql",
        "submit_claim_packet.sql",
        "submit_claim_with_evidence.sql",
      ].sort()
    );
  });

  it("no disclosure projection consults a designation", () => {
    for (const f of ["estate_discovery_rpcs.sql", "list_estate_assets.sql", "get_estate_net_worth.sql", "connector_disclosure_tier.sql"]) {
      const src = sources.find((s) => s.file === f)!;
      expect(src.code, `${f} consults is_estate_executor`).not.toMatch(/\bpublic\.is_estate_executor\s*\(/);
    }
  });

  it("inventory_disclosure_tier derives a tier from the GRANT alone", () => {
    const disco = sources.find((s) => s.file === "estate_discovery_rpcs.sql")!.code;
    const fn = disco.slice(disco.indexOf("function public.inventory_disclosure_tier"));
    const body = fn.slice(0, fn.indexOf("$function$;"));
    expect(body).toContain("access_grants");
    expect(body).not.toMatch(/is_estate_executor|estate_designations|display_role/);
  });
});
