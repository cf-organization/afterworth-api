# Lead tasks — Block 5 (migration 0077)

**Status: source only. Applied to no database.** The runbook at the end is for the **non-production**
project only; nothing here is authorised for production.

## Depends on

- **0073 (asset leads, PR #130) must be applied first.** 0077 reads 0073's `asset_leads` and calls its
  rules: `asset_lead_role`, `asset_leads_open`, `asset_leads_take_lock`, `asset_lead_person_name` and
  the lead door `asset_lead_for_action`. It changes no 0073 routine or file. It does add one column to
  0073's `asset_leads` table — `assignment_epoch` — kept by a trigger (below); the table still has no
  client access.
- **Independent of 0074, 0075 and 0076.** It names nothing they add, and they can be applied in any
  order relative to it.

## Owner decisions — v1, decided 2026-12-03

1. **A new assignee does not inherit** a former assignee's tasks or findings.
2. **Assigning a lead back** to a former professional **does not restore** their old tasks.
3. **A completed task and its finding are immutable.** Nobody — the executor included — can reopen or
   edit it.
4. **Findings are never visible to the lead's reporter.** What a reporter sees is unchanged.

## What it adds

An executor can give the professional assigned to a lead a **task** — a short instruction — and that
professional can record a **finding** and mark the task **completed**. A task is text only.

| Object | Kind | Who may use it |
|---|---|---|
| `asset_lead_tasks` | table | nobody directly (RLS on, no policies, no client privileges) |
| `asset_leads.assignment_epoch` | column on 0073's table, kept by trigger `asset_leads_assignment_epoch` | nobody directly |
| `asset_lead_tasks_completed_guard` | trigger: a completed task cannot be updated | — |
| `prepare_asset_lead_task(lead)` | read | `authenticated` |
| `create_asset_lead_task(lead, instructions, expected_assignee, assignment)` | write | `authenticated` |
| `list_asset_lead_tasks(estate)` | read | `authenticated` |
| `save_asset_lead_task_finding(task, expected_version, finding)` | write | `authenticated` |
| `complete_asset_lead_task(task, expected_version)` | write | `authenticated` |
| `asset_lead_task_for_action(task)` | internal door | no client role |

## Assignments, and which tasks are current

Every change of a lead's assigned professional — assign, reassign or unassign, made by 0073's own
`assign_asset_lead`, unchanged — starts a **new assignment**: the trigger adds one to
`asset_leads.assignment_epoch`. Any other update of a lead (its status, its evidence, re-assigning the
same person) leaves the number as it was, and it cannot be set by hand. A lead that has never changed
hands is at 0; that is also what every lead already there when 0077 is applied gets.

A task records the assignment it was created for. **A task is current iff
`task.assignee_id = lead.assigned_professional_id` and `task.assignment_epoch = lead.assignment_epoch`.**
That single rule decides the professional's list, who may save or complete, and the executor's
`assignee_is_current`. So Avery → Blake → Avery is three assignments, and Avery's tasks from the first
are not hers again.

## Creating a task

**Step 1 — `prepare_asset_lead_task(p_lead_id) → { assignee: { user_id, name }, assignment }`.**
Executor only, through 0073's lead door, on a `reported` or `investigating` lead. A lead with no
assigned professional, or one who is no longer an approved professional of the estate →
`P0001 lead_not_assigned`. Writes nothing. The client shows the name beside its submit button and
keeps `user_id` and `assignment` to send back.

**Step 2 — `create_asset_lead_task(p_lead_id, p_instructions, p_expected_assignee, p_assignment) →
{ id, result: "created" }`.** In this order:

1. **0073's lead door** for the executor only (estate lock, then the lead's row lock). Everyone else
   gets exactly what that door already gives them (`lead_not_found`, `not_permitted`,
   `leads_not_open`, `lead_wrong_state`), unchanged.
2. On the **locked** lead row: if its assigned professional is not `p_expected_assignee`, or its
   assignment is not `p_assignment` → `P0001 assignment_changed`. **Nothing is created and no audit
   row is written.** The executor prepares again and sees who the task would now go to.
3. The assignee must still be an approved professional → else `lead_not_assigned`.
4. Instructions are trimmed: empty → `instructions_required`; over 500 characters →
   `instructions_too_long`.
5. A lead with 20 open tasks already → `too_many_tasks`.
6. The task is created for that assignee **under that assignment**. Audit `asset_lead.task_created`
   with ids and the assignment number only — never the instructions.

The assignment check comes before the text checks on purpose: a create aimed at a hand-off that no
longer exists is refused for that reason, whatever its text.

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
  completed_at }`. `assignee_is_current` is whether the task is current (same assignee, same assignment). Names are display names or `null`, never an address.
- **Professional** (`viewer: "professional"`) — only their **current** tasks (given to them under the
  lead's present assignment), each exactly `{ id, lead_id, lead_summary, instructions, status,
  version, created_at, finding, finding_updated_at, completed_at }`. A professional never sees another
  professional's tasks, and a former assignee sees none of theirs.
- No document id or title, evidence, asset, recovery or claim-draft key appears anywhere.

## Acting on a task — finding and completion

`save_asset_lead_task_finding(p_task_id, p_expected_version, p_finding) → { version, result: "saved" }`
`complete_asset_lead_task(p_task_id, p_expected_version) → { result: "completed", completed_at }`

Both go through one internal door:

1. The task must be **current** and the caller must be its **assignee**, and still an approved
   professional of the estate. This is asked once, then the door takes 0073's per-estate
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

**A completed task is immutable** (owner decision 3). The routines refuse with `task_wrong_state`, and
the table trigger `asset_lead_tasks_completed_guard` rejects any UPDATE of a completed row
(`task_completed_immutable`) — so no routine, present or future, can reopen it or change its finding.

**Completing a task changes nothing else**: not the lead's status, not any asset or total, not any
recovery or claim draft, and not what the Vault discloses or lets anyone open.

## Reassignment

Reassigning a lead ends the former assignee's access to its tasks at once: their next save or
completion — even one already waiting on the lock — gets `task_not_found`, and the tasks leave their
list. **The new assignee is not given the old tasks** (decision 1), and **assigning the lead back does
not restore them** (decision 2): it is a new assignment, and needs new tasks. The executor still sees
the old tasks with their findings, `assignee_is_current: false` — the history is kept.

## The reporter

The person who reported a lead never sees a task or a finding (decision 4): the task list refuses
them, and 0073's `list_asset_leads` — unchanged — carries no task or finding.

## Verification

`npm run verify:lead-tasks` builds a throwaway local Postgres container (named `aw-b5-…`) by the
documented fresh install — `db/bootstrap`, then every migration from 0061 in numeric order, so 0077 goes
in after 0076 and before 0078, and 0080 and 0082 are present — seeds synthetic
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
      and p.proname in ('prepare_asset_lead_task', 'create_asset_lead_task', 'list_asset_lead_tasks',
                        'save_asset_lead_task_finding', 'complete_asset_lead_task', 'asset_lead_task_for_action',
                        'asset_leads_assignment_epoch', 'asset_lead_tasks_completed_guard'))
  + (case when to_regclass('public.asset_lead_tasks') is null then 0 else 1 end)
  + (select count(*) from information_schema.columns
      where table_schema = 'public' and table_name = 'asset_leads' and column_name = 'assignment_epoch')
  + (select count(*) from pg_trigger where not tgisinternal
      and tgname in ('asset_leads_assignment_epoch', 'asset_lead_tasks_completed_guard'))         as already_applied,
  current_setting('default_transaction_isolation')                                                as isolation;
```

**2 · Apply** `db/migrations/0077_20261203_lead_tasks.sql` as one transaction. If the API does not see
the routines afterwards, `notify pgrst, 'reload schema';` is safe to run.

**3 · Postcheck (read-only).** Expected: `1 | 1 | 0 | 0 | 1 | 2 | 0 | 8 | 5 | 0 | 0 | 3 | 0`.

```sql
-- postcheck-0077 (read-only)
with t as (
  select c.oid, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relname = 'asset_lead_tasks'
), f as (
  select p.oid, p.proname in ('asset_lead_task_for_action', 'asset_leads_assignment_epoch', 'asset_lead_tasks_completed_guard') as internal
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('prepare_asset_lead_task', 'create_asset_lead_task', 'list_asset_lead_tasks',
                       'save_asset_lead_task_finding', 'complete_asset_lead_task', 'asset_lead_task_for_action',
                       'asset_leads_assignment_epoch', 'asset_lead_tasks_completed_guard')
)
select
  (select count(*) from t)                                                                          as tables,
  (select count(*) from t where relrowsecurity)                                                     as tables_with_rls,
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'asset_lead_tasks')  as table_policies,
  (select count(*) from t, unnest(array['anon', 'authenticated', 'service_role']) as r(role)
    where has_table_privilege(r.role, t.oid, 'select, insert, update, delete'))                    as client_table_privileges,
  (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'asset_leads'
     and column_name = 'assignment_epoch' and is_nullable = 'NO' and column_default = '0')          as epoch_column,
  (select count(*) from pg_trigger where not tgisinternal and tgenabled <> 'D'
     and tgname in ('asset_leads_assignment_epoch', 'asset_lead_tasks_completed_guard'))            as triggers,
  (select count(*) from unnest(array['anon', 'authenticated', 'service_role']) as r(role)
    where has_table_privilege(r.role, 'public.asset_leads', 'select, insert, update, delete'))      as client_lead_privileges,
  (select count(*) from f)                                                                          as routines,
  (select count(*) from f where not internal and has_function_privilege('authenticated', f.oid, 'execute')) as caller_authenticated,
  (select count(*) from f where has_function_privilege('anon', f.oid, 'execute'))                   as caller_anon,
  (select count(*) from f where has_function_privilege('service_role', f.oid, 'execute'))           as caller_service_role,
  (select count(*) from f where internal)                                                           as internal,
  (select count(*) from f where internal and (has_function_privilege('authenticated', f.oid, 'execute')
     or has_function_privilege('public', f.oid, 'execute')))                                        as internal_reachable;
```

**4 · Rollback.** Removes the six routines, the table (and every task in it), both triggers and their
functions, and the `assignment_epoch` column. Every other part of 0073 is untouched.

```sql
-- rollback-0077
drop function if exists public.complete_asset_lead_task(uuid, integer);
drop function if exists public.save_asset_lead_task_finding(uuid, integer, text);
drop function if exists public.asset_lead_task_for_action(uuid);
drop function if exists public.list_asset_lead_tasks(uuid);
drop function if exists public.create_asset_lead_task(uuid, text, uuid, integer);
drop function if exists public.prepare_asset_lead_task(uuid);
drop table if exists public.asset_lead_tasks;
drop function if exists public.asset_lead_tasks_completed_guard();
drop trigger if exists asset_leads_assignment_epoch on public.asset_leads;
drop function if exists public.asset_leads_assignment_epoch();
alter table public.asset_leads drop column if exists assignment_epoch;
```
