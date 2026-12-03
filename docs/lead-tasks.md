# Lead tasks — Block 5 (migration 0077)

**Status: source only. Applied to no database.** The runbook at the end is for the **non-production**
project only; nothing here is authorised for production.

## Depends on

- **0073 (asset leads, PR #130) must be applied first.** 0077 reads 0073's `asset_leads` and calls its
  rules: `asset_lead_role`, `asset_leads_open`, `asset_leads_take_lock`, `asset_lead_person_name` and
  the lead door `asset_lead_for_action`. It changes no 0073 object.
- **Independent of 0074, 0075 and 0076.** It names nothing they add, and they can be applied in any
  order relative to it.

## What it adds

An executor can give the professional assigned to a lead a **task** — a short instruction — and that
professional can record a **finding** and mark the task **completed**. A task is text only.

| Object | Kind | Who may use it |
|---|---|---|
| `asset_lead_tasks` | table | nobody directly (RLS on, no policies, no client privileges) |
| `create_asset_lead_task(lead, instructions)` | write | `authenticated` |
| `list_asset_lead_tasks(estate)` | read | `authenticated` |
| `save_asset_lead_task_finding(task, expected_version, finding)` | write | `authenticated` |
| `complete_asset_lead_task(task, expected_version)` | write | `authenticated` |
| `asset_lead_task_for_action(task)` | internal door | no client role |

## Creating a task — `create_asset_lead_task(p_lead_id, p_instructions) → { id, result: "created" }`

- Through **0073's lead door** for the executor only, on a lead that is `reported` or `investigating`.
  Everyone else gets exactly what that door already gives them (`lead_not_found`, `not_permitted`,
  `leads_not_open`, `lead_wrong_state`), unchanged.
- The lead must have an assigned professional who is still an approved professional of the estate,
  else `P0001 lead_not_assigned`. **The task's assignee is that professional** — there is no other
  choice.
- Instructions are trimmed: empty → `instructions_required`; over 500 characters →
  `instructions_too_long`. A lead with 20 open tasks already → `too_many_tasks`.
- Audit `asset_lead.task_created` with ids only (task, lead, assignee) — never the instructions.

## Listing tasks — `list_asset_lead_tasks(p_estate_id) → { viewer, tasks }`

A pure read, newest first (`created_at desc`, then `id`).

| Cause | Answer |
|---|---|
| no session | `42501 auth_required` |
| no such estate; the owner; a beneficiary (a lead's reporter included); a trustee-only person; a stranger | `42501 not_estate_participant` — one answer, the same bytes |
| an executor or approved professional, while leads are not open | `P0001 leads_not_open` |

- **Executor** (`viewer: "executor"`) — every task of the estate, each exactly
  `{ id, lead_id, lead_summary, instructions, status, version, created_at, assignee: { user_id, name },
  assignee_is_current, finding, finding_updated_at, completed_by: { user_id, name } | null,
  completed_at }`. `assignee_is_current` is whether the task's assignee is still the lead's assigned
  professional. Names are display names or `null`, never an address.
- **Professional** (`viewer: "professional"`) — only tasks given to them **on leads that are still
  assigned to them right now**, each exactly `{ id, lead_id, lead_summary, instructions, status,
  version, created_at, finding, finding_updated_at, completed_at }`. A professional never sees another
  professional's tasks, and a former assignee sees none of theirs.
- No document id or title, evidence, asset, recovery or claim-draft key appears anywhere.

## Acting on a task — finding and completion

`save_asset_lead_task_finding(p_task_id, p_expected_version, p_finding) → { version, result: "saved" }`
`complete_asset_lead_task(p_task_id, p_expected_version) → { result: "completed", completed_at }`

Both go through one internal door:

1. The caller must be the task's **assignee**, the lead's **current assigned professional**, and an
   approved professional of the estate. This is asked once, then the door takes 0073's per-estate
   lock, the lead's row lock and the task's row lock, in that order, and **asks again on the locked
   rows**.
2. **Everyone else** — no such task, another estate's, the executor, another professional, the former
   assignee after the lead is reassigned, a stranger — gets `P0001 task_not_found`, byte for byte.
3. For the rightful assignee, while leads are not open → `leads_not_open`.

Then, for the rightful assignee:

| Condition | Answer |
|---|---|
| `p_expected_version` is not the task's current version | `task_changed` (nothing changes) |
| the task is already completed | `task_wrong_state` |
| save: the finding, trimmed, is empty / over 2000 characters | `finding_required` / `finding_too_long` |
| complete: no finding has been saved | `finding_required` |

A save replaces the finding and bumps `version`. A completion sets `completed_by` and `completed_at`
and bumps `version`. Audit rows carry ids and the version only — **never the finding**.

**Completing a task changes nothing else**: not the lead's status, not any asset or total, not any
recovery or claim draft, and not what the Vault discloses or lets anyone open.

## Reassignment

Reassigning a lead (0073's `assign_asset_lead`) ends the former assignee's access to its tasks at
once: their next save or completion — even one already waiting on the lock — gets `task_not_found`,
and the task leaves their list. **The new assignee is not given the old tasks** (fail-closed; whether
they should be is an open owner decision). The executor still sees them, with
`assignee_is_current: false`.

## Verification

`npm run verify:lead-tasks` builds a throwaway local Postgres container (named `aw-b5-…`) from
`db/bootstrap` plus 0064–0069, 0071, 0072, 0073 and 0077 — not 0074, 0075 or 0076 — seeds synthetic
people, releases the estate the way the 0073 verifier does (an `estate_lifecycle` row in state
`released`), and proves each rule above by execution, including the runbook SQL below. `--mutants`
re-runs it against deliberately broken copies of 0077; every one must fail.

## Runbook — non-production only

0073 is already applied on the non-production project. Paste each block as one statement batch.
Nothing here is to be run against production.

**1 · Preflight (read-only).** Expected: `0 | 0 | read committed`.

```sql
-- preflight-0077 (read-only)
select
  (select count(*) from (values ('asset_lead_role'), ('asset_leads_open'), ('asset_leads_take_lock'),
                                ('asset_lead_person_name'), ('asset_lead_for_action'), ('assign_asset_lead'),
                                ('write_audit')) as need(fn)
    where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                       where n.nspname = 'public' and p.proname = need.fn))
  + (select count(*) from (values ('asset_leads'), ('estates')) as need(t)
      where to_regclass('public.' || need.t) is null)                                             as prerequisites_missing,
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('create_asset_lead_task', 'list_asset_lead_tasks', 'save_asset_lead_task_finding',
                        'complete_asset_lead_task', 'asset_lead_task_for_action'))
  + (case when to_regclass('public.asset_lead_tasks') is null then 0 else 1 end)                   as already_applied,
  current_setting('default_transaction_isolation')                                                as isolation;
```

**2 · Apply** `db/migrations/0077_20261203_lead_tasks.sql` as one transaction. If the API does not see
the routines afterwards, `notify pgrst, 'reload schema';` is safe to run.

**3 · Postcheck (read-only).** Expected: `1 | 1 | 0 | 0 | 5 | 4 | 0 | 0 | 1 | 0`.

```sql
-- postcheck-0077 (read-only)
with t as (
  select c.oid, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relname = 'asset_lead_tasks'
), f as (
  select p.oid, p.proname = 'asset_lead_task_for_action' as internal from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('create_asset_lead_task', 'list_asset_lead_tasks', 'save_asset_lead_task_finding',
                       'complete_asset_lead_task', 'asset_lead_task_for_action')
)
select
  (select count(*) from t)                                                                          as tables,
  (select count(*) from t where relrowsecurity)                                                     as tables_with_rls,
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'asset_lead_tasks')  as table_policies,
  (select count(*) from t, unnest(array['anon', 'authenticated', 'service_role']) as r(role)
    where has_table_privilege(r.role, t.oid, 'select, insert, update, delete'))                    as client_table_privileges,
  (select count(*) from f)                                                                          as routines,
  (select count(*) from f where not internal and has_function_privilege('authenticated', f.oid, 'execute')) as caller_authenticated,
  (select count(*) from f where has_function_privilege('anon', f.oid, 'execute'))                   as caller_anon,
  (select count(*) from f where has_function_privilege('service_role', f.oid, 'execute'))           as caller_service_role,
  (select count(*) from f where internal)                                                           as internal,
  (select count(*) from f where internal and (has_function_privilege('authenticated', f.oid, 'execute')
     or has_function_privilege('public', f.oid, 'execute')))                                        as internal_reachable;
```

**4 · Rollback.** Removes the five routines and the table (and every task in it). Nothing 0073
created is touched.

```sql
-- rollback-0077
drop function if exists public.complete_asset_lead_task(uuid, integer);
drop function if exists public.save_asset_lead_task_finding(uuid, integer, text);
drop function if exists public.asset_lead_task_for_action(uuid);
drop function if exists public.list_asset_lead_tasks(uuid);
drop function if exists public.create_asset_lead_task(uuid, text);
drop table if exists public.asset_lead_tasks;
```
