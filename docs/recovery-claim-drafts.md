# Recovery claim drafts (migration 0075)

**Status: source only. Applied to no database.** The runbook at the end is for the **non-production**
project only; nothing here is authorised for production.

## Depends on

- **0073 (asset leads, PR #130) must be applied first.** 0075 reads 0073's `asset_recoveries` and
  calls four of 0073's internal routines (`asset_lead_role`, `asset_leads_open`,
  `asset_leads_take_lock`, `asset_lead_can_review_document`). It changes no 0073 object — in
  particular not `start_asset_recovery`, which already answers a repeat start with the same id.
- 0072 (vault file viewing), through 0073 and through `file_view_take_locks`.
- **0075 names nothing 0074 adds** (death-verification evidence read) and does not need it. On a fresh
  database both are present and migrations apply by number: 0073, 0074, **0075**, 0076, … 0082.
- **The review helper is 0082's.** 0075 does not define which documents are usable; it calls
  `asset_lead_can_review_document`, and whatever definition is installed decides. Migration 0082
  re-created that helper. See *Which documents can be added* below.

## Which documents can be added

**A document can be added to a draft only if the executor can open it through the Vault at that
moment. Having uploaded the file does not qualify it.**

- "Can open through the Vault" is the Vault's own decision, `file_open_resolve(person, document)`: a
  live file-view approval from the owner on an eligible full-detail grant for the document's current
  file, or an after-release instruction that is in effect (0078). `asset_lead_can_review_document`
  returns that decision for a document in the recovery's estate and nothing else.
- An executor's own upload in the estate's `claim-evidence` folder is **not** eligible on that ground:
  the Vault does not open it, so `list_recovery_claim_evidence_options` does not offer it and
  `save_recovery_claim_draft` refuses to add it with `evidence_not_usable`, leaving the draft as it was.
- **History.** Migration 0075 is kept byte for byte as written, and its header still says the helper
  accepts "0072's own open resolver, or the executor's own claim-evidence upload". That was 0073's
  helper. **Migration 0082 removed the own-upload case from the shared helper**, for lead confirmation
  and, because 0075 calls the same helper, for drafts. 0075's SQL was not changed and has no rule of
  its own; there is no draft-specific helper.
- This section is about **adding**. Nothing here adds a rule for attachments already saved in a draft:
  a save still removes only what it names.

*Revised again after owner follow-up (2026-12-03): the 20-document limit is now checked after every
addition and removal has been authorized, never before.*

## What it adds

A recovery (opened by `start_asset_recovery`) can now carry **one claim draft**: the institution, a
note, and the documents the claim will rely on. The executor can save it, leave, sign in again and
continue. **It is a draft and nothing more** — there is no submit, file or send routine, the only
status is `draft`, and nothing leaves the database.

| Object | Kind | Who may use it |
|---|---|---|
| `asset_recovery_claim_drafts` | table, one row per recovery at most (UNIQUE `recovery_id`) | nobody directly (RLS on, no policies, no client privileges) |
| `asset_recovery_claim_draft_evidence` | table, `(draft_id, doc_id)` | nobody directly |
| `asset_recovery_claim_door(recovery, lock)` | internal gate | no client role |
| `list_asset_recoveries(estate)` | read (dashboard) | `authenticated` |
| `get_asset_recovery(recovery)` | read | `authenticated` |
| `list_recovery_claim_evidence_options(recovery)` | read | `authenticated` |
| `save_recovery_claim_draft(recovery, expected_version, institution_name, request_note, add_doc_ids, remove_doc_ids)` | write | `authenticated` |

*Revised after owner review (2026-12-03), before 0075 was applied anywhere: a save no longer replaces
the selection — it names what to add and what to remove — so one executor can never silently drop a
document another executor attached; evidence items say whether the caller added them; and the
estate-level list was added for the dashboard.*

## Who may call

The three single-recovery routines go through one internal door:

- The caller must be an **active executor** of the recovery's estate, by 0073's rule
  (`asset_lead_role(estate, caller) = 'executor'`). A trustee designation alone is **not** enough.
- Leads must be **open** for the estate (`asset_leads_open`, the canonical after-verified-death
  predicate).

| Cause | Answer |
|---|---|
| no session | `42501 auth_required` (as every 0073 routine) |
| no such recovery; another estate's recovery; the owner; a beneficiary; a professional; a trustee-only person; a revoked executor; a stranger | `P0001 recovery_not_found` — one answer, the same bytes for every cause |
| an executor of the estate, while leads are not open | `P0001 leads_not_open` |

The role is checked **before** whether leads are open, so only a gated executor can learn the second.

`list_asset_recoveries` asks the same rule of the estate, and answers with 0073's own estate refusal:

| Cause | Answer |
|---|---|
| no session | `42501 auth_required` |
| no such estate; the owner; a beneficiary; a professional; a trustee-only person; a revoked executor; a stranger; another estate's executor | `42501 not_estate_participant` — one answer, the same bytes |
| an executor of the estate, while leads are not open | `P0001 leads_not_open` |

## `list_asset_recoveries(p_estate_id uuid) → jsonb`

`{ "recoveries": [ { "id", "status": "open", "started_at", "asset": { "label" }, "next_action" } ] }`,
newest first (`started_at desc`, then `id`). `next_action` is as in `get_asset_recovery`. A pure read.

## `get_asset_recovery(p_recovery_id uuid) → jsonb`

A pure read: no lock, no audit row, no file-open attempt.

```json
{
  "id": "…", "status": "open", "started_at": "…", "lead_id": "…",
  "asset": { "id": "…", "label": "…", "category": "…", "subtype": "…", "institution_name": "…" },
  "next_action": "prepare_claim_draft",
  "draft": null
}
```

- `asset` is the asset as the executor confirmed it. **No value and no sensitivity.**
- `next_action` is `prepare_claim_draft` while there is no draft and `continue_claim_draft` once there
  is one.
- `draft` is `null`, or
  `{ "id", "version", "institution_name", "request_note", "updated_at", "updated_by_me", "evidence": [...] }`.
- Each `evidence` item, ordered by when it was added then `doc_id`:
  - the caller can review the file **now** (`asset_lead_can_review_document`) →
    `{ "doc_id", "title", "usable": true, "added_by_me" }`;
  - otherwise → `{ "doc_id": null, "title": null, "usable": false, "added_by_me" }`.

  `added_by_me` is on every item: whether the caller is the person who attached it. **Co-executors see
  a placeholder for each document they cannot open — `{doc_id: null, title: null, usable: false}` —
  but never a hidden document's title or id.**

  **A title is never returned for a document the caller cannot currently review.** The title rule is
  `asset_lead_can_review_document` — the Vault's own file-open decision, as installed by 0082 — never
  `can_access_document`, which is true at tiers where the Vault itself shows a masked name.

## `list_recovery_claim_evidence_options(p_recovery_id uuid) → jsonb`

`{ "documents": [ { "doc_id", "title" } ] }` — the recovery's estate's documents the caller can open
through the Vault now, ordered by title then `doc_id`. The caller's own claim-evidence uploads are not
listed unless the Vault opens them. A pure check: no file-open attempt, no audit row.

## `save_recovery_claim_draft(...) → jsonb`

`save_recovery_claim_draft(p_recovery_id uuid, p_expected_version int, p_institution_name text,
p_request_note text, p_add_doc_ids uuid[], p_remove_doc_ids uuid[])` →
`{ "draft_id", "version", "result": "created" | "saved" }`.

**The attachment set after a save = what is attached − `p_remove_doc_ids` + `p_add_doc_ids`.
Nothing is removed implicitly.** A document the caller cannot review is always kept, and the caller
never needs its id. Text fields are replaced by what is sent.

In order, after the gate:

1. **Locks:** 0073's per-estate lock (READ COMMITTED only), then the recovery's row lock.
2. **Version:** with no draft yet, `p_expected_version` must be `null`; with a draft it must equal the
   current `version`. Otherwise `P0001 draft_changed`, and nothing changes. Two first saves at once
   are serialized by the lock: one creates, the other is told `draft_changed`.
3. **Fields:** both text fields are trimmed and an empty value becomes `null`.
   `institution_name` over 200 characters → `institution_name_too_long`; `request_note` over 2000 →
   `request_note_too_long`.
4. **Evidence:** nulls and duplicates are dropped from both arrays, then, in this order:
   - the same id in both → `evidence_conflict`;
   - 0072's per-estate file lock;
   - **every** id to **add** must be in the recovery's estate and openable by the caller through the
     Vault **now**, else `evidence_not_usable` — one answer for "not openable" (the caller's own upload
     included), "no such document" and "another estate's". Adding one already attached changes nothing about it (it keeps who added it and when);
   - **every** id to **remove** must be **currently attached and reviewable by the caller now**, else
     `evidence_not_removable` — one answer for "not attached", "not reviewable", "no such document"
     and "another estate's". A person who has lost access to a document cannot remove it, and cannot
     learn whether it was attached;
   - **only then** the size of the result (attached − removed + added): more than 20 →
     `too_much_evidence`.

   The limit is counted last so it is never an oracle: an unauthorized request is refused on its
   authorization, with the same bytes, whatever the count would have been. Nothing is written —
   draft, attachments, version or audit — until every check has passed.
5. **Write:** the draft is created at version 1 or updated with `version + 1`; the named documents are
   removed and the new ones added.
6. **Audit:** one `asset_recovery.claim_draft_saved` row with `recovery_id`, `draft_id`, `version`,
   `result` and three counts — `added`, `removed`, `preserved`. **Never** the institution name or the
   note.

A draft may be saved empty: all fields `null`, nothing added. Its existing attachments are kept.

## Nothing here is inventory

Neither table has a value, category or label, and no inventory total reads them. The verifier proves
the estate's asset count and sum, and every totals payload, are identical before and after saving.

## Verification

`npm run verify:recovery-claim-drafts` builds a throwaway local Postgres container (named `aw-b4-…`)
by the documented fresh install — `db/bootstrap`, then **every** migration from 0061 in numeric order,
so 0075 is applied after 0073 and 0074 and before 0076 and 0082. It seeds synthetic people, releases
the estate the way the 0073 verifier does (an `estate_lifecycle` row in state `released`), and proves
each rule above by execution, including the runbook SQL below.

Every document it uses positively is one the executor can open through the Vault. For the add rule it
asks the Vault directly (the list hint and the open-file door), separately from the draft routines,
and shows both sides: an openable document is offered, added, and read back on the same recovery; the
executor's own claim-evidence upload is refused by the Vault, absent from the options, and refused on
an explicit add with `evidence_not_usable`, the stored draft unchanged.

`--mutants` re-runs it against deliberately broken copies of 0075; every one must fail.

## Runbook — non-production only

0073 must already be applied. The helper 0075 calls is whichever one the database has; with 0082
applied it is the Vault-open rule described above. Paste each block as one statement batch.
Nothing here is to be run against production.

**1 · Preflight (read-only).** Expected: `0 | 0 | read committed`.

```sql
-- preflight-0075 (read-only)
select
  (select count(*) from (values ('asset_lead_role'), ('asset_leads_open'), ('asset_leads_take_lock'),
                                ('asset_lead_can_review_document'), ('file_view_take_locks'), ('write_audit'),
                                ('start_asset_recovery')) as need(fn)
    where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                       where n.nspname = 'public' and p.proname = need.fn))
  + (select count(*) from (values ('asset_recoveries'), ('asset_leads'), ('estate_assets'), ('documents')) as need(t)
      where to_regclass('public.' || need.t) is null)                                             as prerequisites_missing,
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('asset_recovery_claim_door', 'get_asset_recovery', 'list_asset_recoveries',
                        'list_recovery_claim_evidence_options', 'save_recovery_claim_draft'))
  + (select count(*) from (values ('asset_recovery_claim_drafts'), ('asset_recovery_claim_draft_evidence')) as t(n)
      where to_regclass('public.' || t.n) is not null)                                            as already_applied,
  current_setting('default_transaction_isolation')                                                as isolation;
```

**2 · Apply** `db/migrations/0075_20261203_recovery_claim_drafts.sql` as one transaction. If the API
does not see the routines afterwards, `notify pgrst, 'reload schema';` is safe to run.

**3 · Postcheck (read-only).** Expected: `2 | 2 | 0 | 0 | 1 | 5 | 4 | 0 | 0 | 1 | 0`.

```sql
-- postcheck-0075 (read-only)
with t as (
  select c.oid, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relname in ('asset_recovery_claim_drafts', 'asset_recovery_claim_draft_evidence')
), f as (
  select p.oid, p.proname = 'asset_recovery_claim_door' as internal from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('asset_recovery_claim_door', 'get_asset_recovery', 'list_asset_recoveries',
                       'list_recovery_claim_evidence_options', 'save_recovery_claim_draft')
)
select
  (select count(*) from t)                                                                          as tables,
  (select count(*) from t where relrowsecurity)                                                     as tables_with_rls,
  (select count(*) from pg_policies where schemaname = 'public'
     and tablename in ('asset_recovery_claim_drafts', 'asset_recovery_claim_draft_evidence'))        as table_policies,
  (select count(*) from t, unnest(array['anon', 'authenticated', 'service_role']) as r(role)
    where has_table_privilege(r.role, t.oid, 'select, insert, update, delete'))                    as client_table_privileges,
  (select count(*) from pg_constraint where conname = 'asset_recovery_claim_drafts_recovery_key' and contype = 'u') as one_draft_per_recovery,
  (select count(*) from f)                                                                          as routines,
  (select count(*) from f where not internal and has_function_privilege('authenticated', f.oid, 'execute')) as caller_authenticated,
  (select count(*) from f where has_function_privilege('anon', f.oid, 'execute'))                   as caller_anon,
  (select count(*) from f where has_function_privilege('service_role', f.oid, 'execute'))           as caller_service_role,
  (select count(*) from f where internal)                                                           as internal,
  (select count(*) from f where internal and (has_function_privilege('authenticated', f.oid, 'execute')
     or has_function_privilege('public', f.oid, 'execute')))                                        as internal_reachable;
```

**4 · Rollback.** Removes the five routines and the two tables (and every draft in them). Nothing
0073 created is touched.

```sql
-- rollback-0075
drop function if exists public.list_asset_recoveries(uuid);
drop function if exists public.save_recovery_claim_draft(uuid, integer, text, text, uuid[], uuid[]);
drop function if exists public.list_recovery_claim_evidence_options(uuid);
drop function if exists public.get_asset_recovery(uuid);
drop function if exists public.asset_recovery_claim_door(uuid, boolean);
drop table if exists public.asset_recovery_claim_draft_evidence;
drop table if exists public.asset_recovery_claim_drafts;
```
