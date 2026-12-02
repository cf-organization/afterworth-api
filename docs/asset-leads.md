# Asset leads (migration 0073)

**Status: source only. Applied to no database.** Block 2 of the MVP plan.

## The rule

A **lead** is a report that the estate may hold something — "Dana mentioned an account at a credit
union." It is not an asset.

| | |
|---|---|
| Where it lives | Its own table, `asset_leads`. It is never an `estate_assets` row before verification. |
| What it adds to totals | Nothing. Every inventory total reads `estate_assets` or the connector tables. Proven by execution (verifier section T): the full discovery and readiness payloads are byte-identical before and after a lead is reported, investigated, given evidence, assigned and dismissed. |
| How it becomes an asset | Only by the executor's explicit confirmation (`verify_asset_lead`), which needs at least one evidence document (none is needed to report). The asset row, its evidence links and the lead's `verified` mark are written in one transaction. One lead can become at most one asset. |
| Recovery | `start_asset_recovery` opens one recovery for the asset a verified lead became. A recovery is a pointer at the asset, with no value of its own, and there is at most one per asset — nothing is counted twice. |
| When | Only once the estate is released after verified death, asked of `release_condition_satisfied('after_verified_death', …)`. |

## Who sees what

| Person | Sees | Does not see |
|---|---|---|
| Executor or trustee (active designation) | Every lead of the estate; the reporter's **display name** and the capacity they reported in; who it is assigned to (id and display name); how many evidence documents there are; the evidence documents they may already see; the asset id once confirmed; the recovery | A reporter's address or user id; an evidence document they may not see |
| Professional (approved member) | Leads assigned to them, the capacity each was reported in, the evidence count, the evidence documents they may already see; leads they reported themselves | Who reported a lead (no name key at all); unassigned leads; the assignee; the asset id; the recovery |
| The person who reported a lead | Their own lead: their words and its status | Whether it was assigned, the evidence, the asset, the recovery — those keys are **absent**, not null |
| Anyone else — including the estate's owner, a pending member, a revoked designee | Nothing: the same refusal (`42501`) as for an estate that does not exist | |

- **A name is a display name or nothing.** It comes from `profiles.full_name` through
  `safe_inviter_display_name`; a value that is empty, over-long or looks like an address is `null`.
  There is no fallback to an address or an id.
- **Assignment grants the lead and nothing in the Vault.** An evidence document is listed only for a
  viewer who may already see it (`can_access_document`, or their own upload). `evidence_count` says
  how many there are. An assigned professional with no grant on a document sees a count and no entry,
  and still cannot read or open that document.
- **Reassigning or unassigning ends the former professional's access at once.** Their list no longer
  has the lead, and every lead-id routine answers them `lead_not_found`, byte-identical to a lead
  that does not exist.
- **A designation gates a read here.** The standing rule is that a fiduciary designation confers
  capacity, never disclosure of what the estate contains (`test/phase11Firewall.test.ts` §4). This is
  the second place a designation gates a read, after the executor workspace. What the executor reads
  is leads — reports made after release by people who chose to make them — and an opaque reference
  to the one asset the executor personally created. The executor still cannot read `estate_assets`.

## Routines

Called by a signed-in person through PostgREST. No `api/` file is added.

| Routine | Who | State | Answers |
|---|---|---|---|
| `submit_asset_lead(estate, summary, institution_hint)` | approved beneficiary or professional, or the executor | estate released | lead id |
| `list_asset_leads(estate)` | any of those | estate released | `{ viewer, leads[] }` |
| `list_asset_lead_assignees(estate)` | executor | estate released | `{ professionals: [{ user_id, name }] }`, by name |
| `start_asset_lead_investigation(lead)` | executor, assigned professional | `reported` | `investigating` |
| `assign_asset_lead(lead, professional or null)` | executor | `reported`, `investigating`, `verified` | `assigned` / `unassigned` |
| `attach_asset_lead_evidence(lead, doc)` | executor, assigned professional | `investigating` | `attached` / `already_attached` |
| `detach_asset_lead_evidence(lead, doc)` | executor, assigned professional | `investigating` | `detached` / `not_attached` |
| `verify_asset_lead(lead, category, subtype, label, institution, value_cents, currency)` | executor | `investigating` with evidence; or already `verified` | the asset's id |
| `dismiss_asset_lead(lead)` | executor | `reported`, `investigating` | `dismissed` |
| `start_asset_recovery(lead)` | executor | `verified` | `{ id, result: started / already_started }` |

Internal, callable by no role: `asset_leads_take_lock`, `asset_leads_open`, `asset_lead_role`,
`asset_lead_relation`, `asset_lead_person_name`, `asset_lead_for_action`.

**Confirming is idempotent.** `verify_asset_lead` on a lead that is already verified returns the same
asset id and changes nothing, whatever arguments came with the call. Two concurrent confirmations
both return the one id. Only an active executor gets that answer.

**A lead object.** Keys are fixed per relation; a client may decode strictly.

| Relation | Keys |
|---|---|
| `submitter` | `id`, `status`, `summary`, `institution_hint`, `submitted_at`, `submitted_by_me`, `relation` |
| `assigned_professional` | those, plus `submitter_role`, `assigned`, `evidence_count`, `evidence` |
| `executor` | those, plus `submitter_name`, `assignee`, `asset_id`, `recovery` |

`evidence` is `[{ doc_id, title }]`; `assignee` is `null` or `{ user_id, name }`; `recovery` is `null`
or `{ id, status, started_at }`.

**Refusals.** The message is the whole sentinel.

| Sentinel | SQLSTATE | Meaning |
|---|---|---|
| `not_estate_participant` | 42501 | No capacity toward this estate's leads, or the estate does not exist |
| `leads_not_open` | P0001 | The estate is not released |
| `lead_not_found` | P0001 | The lead does not exist, or the caller has no relation to it — the same answer |
| `not_permitted` | 42501 | The caller can see the lead but may not take this action |
| `lead_wrong_state` | P0001 | The lead is visible and the caller may act, but not in its current state |
| `summary_required`, `summary_too_long`, `institution_hint_too_long`, `too_many_leads` | P0001 | Submission: empty, over 500 characters, over 200 characters, 20 open leads already |
| `not_a_professional_of_estate` | P0001 | Assignment target is not an approved professional of the estate |
| `document_not_available` | P0001 | Evidence document is not in this estate, does not exist, or the caller may not see it |
| `too_much_evidence` | P0001 | 20 evidence documents already |
| `evidence_required` | P0001 | Confirmation without evidence |
| `label_required`, `label_too_long`, `unknown_subtype`, `inactive_subtype`, `invalid_value`, `invalid_currency` | P0001 | The asset's fields, validated as `create_estate_asset` validates them |
| `category_mismatch` | P0001 | A category was supplied and is not the subtype's category in the catalog |
| `institution_name_too_long` | P0001 | Over 200 characters |
| `asset_leads_isolation_unsupported` | 0A000 | The transaction is not READ COMMITTED |

**Who is refused how, when confirming.** The assigned professional and the reporter can see the lead
and get `not_permitted` (42501). A person whose designation was revoked gets 42501 on a lead they can
still see in another capacity, and `lead_not_found` on one they cannot — as the owner and a stranger
do — so that a lead's existence is never disclosed.

**The evidence document rule.** A document can be attached only if it belongs to the lead's estate
and the caller may see it now: `can_access_document(doc)`, or a document the caller uploaded
themselves (how a fiduciary's own claim evidence is held). The claim routines check only that a
document is in the estate; this is stricter on purpose.

## Open questions (not decided here)

1. **An executor has no way to add a new document.** Only the owner can create a Vault document;
   the executor's only upload path is claim evidence at claim submission. So in practice the
   executor can attach their claim-evidence documents or one shared with them, not a newly received
   statement.
2. **The confirmed asset is sealed.** It is created at the most protective sharing level, like every
   asset, and only the owner can change that. Measured in the verifier: a beneficiary and a
   professional who hold inventory grants see no change in their inventory view after confirmation.
3. **The owner gets nothing.** An owner who is alive in a released estate is refused like a stranger.
4. **A person who loses their capacity** (a beneficiary removed from the estate) can no longer see
   the lead they reported.
5. **Assignment of a verified lead is allowed** so that reassignment can end a professional's access
   after confirmation; assignment of a dismissed lead is refused.

## A dedicated synthetic demonstration estate (nonprod) — requirements only; nothing here was run

The Dana/Riley pilot estate must not be released or touched. A separate estate is needed with:

| Piece | Needs | Can be created by |
|---|---|---|
| Owner account with an estate | Auth user; `estates` row (first sign-in bootstraps one) | Sign-up in the app; no hosted SQL |
| Beneficiary reporter with a display name | Auth user with `full_name`; approved `beneficiary` membership | Sign-up (name at sign-up fills `profiles.full_name`); owner invitation accepted in the app |
| Two professional delegates with display names | Two Auth users with `full_name`; approved `professional_delegate` memberships | Sign-up; owner invitations accepted in the app |
| Active executor | Auth user; active `estate_designations` row | Owner's executor invitation accepted in the app (the provisioning path of phase 11-MA/MC) |
| One unrelated account | Auth user with no membership or designation in this estate | Sign-up |
| A Vault document the executor can attach | A `documents` row in the estate that the executor may see: one the executor uploaded as claim evidence, or an owner document granted to them | Executor's claim submission with evidence in the app; or owner upload plus a document grant to the executor's account if it also holds a membership |
| **The estate in `released`** | The lifecycle walked by its sanctioned routines: `initiate_death_verification_case` (executor) → `attach_death_verification_evidence` (executor) → `admin_review_death_evidence`, `admin_set_attained_verification_level`, `admin_decide_death_verification_case` (admin identities) → `dispatch_owner_safety_notice` → `begin_challenge_window` → the configured challenge window elapsing with no challenge → `authorize_release` (a second, distinct admin). Never a raw update of `estate_lifecycle`. | Executor steps in the app. **Owner needed for the rest:** two admin identities (`docs/phase11k-test-admin-identities.md`), a configured `release_safety_policy` challenge window on nonprod, the wait for that window, and the admin calls (operator console or hosted SQL as those admins) |
| Migration 0073 on nonprod | The packet below | **Owner**, hosted SQL |

Pieces that need the owner: applying 0073; the admin-side lifecycle steps and the challenge-window
wait; any Auth admin action (confirming e-mail addresses if nonprod requires it). Everything else can
be done by signing in to the app as the synthetic people.

## Verification

`npm run verify:asset-leads` (`scripts/verifyAssetLeads.mjs`) builds a throwaway Postgres from
`db/bootstrap` + 0064–0069, 0071, 0072 + 0073 and runs the cases above through role-switched
sessions, including the two-connection orderings. `--mutants` re-runs it against deliberately broken
copies of the migration; every one must fail. It cannot be pointed at a real database.

## Nonprod runbook

Owner-executed, in the SQL editor of the **nonprod** project only. Not for production.

1. **Preflight** (read-only). `prerequisites_missing` must be 0, `already_applied` 0,
   `default_isolation` `read committed`.

```sql
-- preflight-0073 (read-only)
select
  (select count(*) from (values ('release_condition_satisfied'), ('estate_lifecycle_state'), ('is_estate_executor'), ('can_access_document'), ('write_audit'), ('safe_inviter_display_name')) as need(fn)
    where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = need.fn)) as prerequisites_missing,   -- 0
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('asset_leads_take_lock','asset_leads_open','asset_lead_role','asset_lead_relation','asset_lead_person_name','asset_lead_for_action','submit_asset_lead','list_asset_leads','list_asset_lead_assignees','start_asset_lead_investigation','assign_asset_lead','attach_asset_lead_evidence','detach_asset_lead_evidence','verify_asset_lead','dismiss_asset_lead','start_asset_recovery')) as already_applied,   -- 0 before, 16 after
  current_setting('default_transaction_isolation') as default_isolation,           -- read committed
  (select count(*) from public.estate_assets) as estate_assets,                    -- informational: must be the same number after applying
  (select count(*) from public.estate_designations where status = 'active') as active_designations;   -- informational
```

2. **Apply** the migration file as one statement batch. The migration does not itself ask the API
   layer to reload its schema; if the new routines are not callable a minute after applying, run
   `notify pgrst, 'reload schema';` once.

3. **Postcheck** (read-only). Expected, in order:
   `routines 16 | tables 3 | tables_with_rls 3 | table_policies 0 | client_table_privileges 0 | caller_authenticated 10 | caller_anon 0 | caller_service_role 0 | internal 6 | internal_reachable 0`

```sql
-- postcheck-0073 (read-only)
with fn as (
  select p.oid, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname in ('asset_leads_take_lock','asset_leads_open','asset_lead_role','asset_lead_relation','asset_lead_person_name','asset_lead_for_action','submit_asset_lead','list_asset_leads','list_asset_lead_assignees','start_asset_lead_investigation','assign_asset_lead','attach_asset_lead_evidence','detach_asset_lead_evidence','verify_asset_lead','dismiss_asset_lead','start_asset_recovery')
), internal as (select * from fn where proname in ('asset_leads_take_lock','asset_leads_open','asset_lead_role','asset_lead_relation','asset_lead_person_name','asset_lead_for_action')),
   callable as (select * from fn where proname not in (select proname from internal)),
   t as (select c.oid, c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname in ('asset_leads','asset_lead_evidence','asset_recoveries'))
select
  (select count(*) from fn) as routines,                                                              -- 16
  (select count(*) from t) as tables,                                                                 -- 3
  (select count(*) from t where relrowsecurity) as tables_with_rls,                                   -- 3
  (select count(*) from pg_policies where schemaname = 'public' and tablename in (select relname from t)) as table_policies,   -- 0
  (select count(*) from t, unnest(array['anon','authenticated','service_role']) r(role), unnest(array['select','insert','update','delete']) p(priv)
    where has_table_privilege(r.role, t.oid, p.priv)) as client_table_privileges,                     -- 0
  (select count(*) from callable where has_function_privilege('authenticated', oid, 'execute')) as caller_authenticated,   -- 10
  (select count(*) from callable where has_function_privilege('anon', oid, 'execute')) as caller_anon,                     -- 0
  (select count(*) from callable where has_function_privilege('service_role', oid, 'execute')) as caller_service_role,     -- 0
  (select count(*) from internal) as internal,                                                        -- 6
  (select count(*) from internal, unnest(array['anon','authenticated','service_role']) r(role)
    where has_function_privilege(r.role, internal.oid, 'execute')) as internal_reachable;             -- 0
```

4. **Rollback, only if needed.** Removes the routines and the three tables. It does **not** remove
   an estate asset that a lead became: that asset is an estate asset like any other and stays.
   Leads, their evidence links and recoveries are deleted with the tables.

```sql
-- rollback-0073 (DESTRUCTIVE for leads, evidence links and recoveries; estate assets are kept)
drop function if exists public.start_asset_recovery(uuid);
drop function if exists public.dismiss_asset_lead(uuid);
drop function if exists public.verify_asset_lead(uuid, text, text, text, text, bigint, text);
drop function if exists public.detach_asset_lead_evidence(uuid, uuid);
drop function if exists public.attach_asset_lead_evidence(uuid, uuid);
drop function if exists public.assign_asset_lead(uuid, uuid);
drop function if exists public.start_asset_lead_investigation(uuid);
drop function if exists public.list_asset_lead_assignees(uuid);
drop function if exists public.list_asset_leads(uuid);
drop function if exists public.submit_asset_lead(uuid, text, text);
drop function if exists public.asset_lead_for_action(uuid, text[], text[]);
drop function if exists public.asset_lead_relation(text, uuid, uuid, uuid);
drop function if exists public.asset_lead_person_name(uuid);
drop function if exists public.asset_lead_role(uuid, uuid);
drop function if exists public.asset_leads_open(uuid);
drop function if exists public.asset_leads_take_lock(uuid);
drop table if exists public.asset_recoveries;
drop table if exists public.asset_lead_evidence;
drop table if exists public.asset_leads;
notify pgrst, 'reload schema';
```
