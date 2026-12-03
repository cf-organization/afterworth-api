-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- 0077 — LEAD TASKS (Block 5): an executor asks the professional assigned to a lead to do something,
-- and the professional records what they found.
--
-- STATUS: source only. Applied to no database. Runbook: docs/lead-tasks.md.
--
-- ★ STACKS ON 0073, AND ON NOTHING NEWER. A task belongs to an asset lead (0073) and is given to that
--   lead's assigned professional. Every rule is 0073's own: who has which capacity
--   (`asset_lead_role`), whether leads are open (`asset_leads_open`), the per-estate lock
--   (`asset_leads_take_lock`), display names (`asset_lead_person_name`), and the lead door
--   (`asset_lead_for_action`) for creating a task. It changes no 0073 object. It does NOT depend on
--   0074, 0075 or 0076.
--
-- ★ WHAT THIS ADDS. One table, `asset_lead_tasks`, and five routines:
--     create_asset_lead_task(lead, instructions)         executor: give the lead's professional a task
--     list_asset_lead_tasks(estate)                       executor: every task; professional: their own
--     save_asset_lead_task_finding(task, version, text)   the task's assignee: record a finding
--     complete_asset_lead_task(task, version)             the task's assignee: mark it done
--     asset_lead_task_for_action(task)                    INTERNAL: the one door for the last two
--
-- ★ THE TASK IS THE ASSIGNEE'S ONLY WHILE THE LEAD IS. A professional may see and act on a task only
--   while they are BOTH its assignee AND the lead's current assigned professional (and still an
--   approved professional of the estate). Reassigning the lead ends the former assignee's access at
--   once — and the new assignee is NOT given the old tasks (the fail-closed default; whether they
--   should be is an open owner decision). Everyone else who names a task — the executor included —
--   gets the ONE answer `task_not_found`, byte for byte.
--
-- ★ A TASK IS WORK, NOT INVENTORY AND NOT ACCESS. It carries text only. Creating, saving or completing
--   one changes nothing else: not the lead's status, not any asset, total, recovery or claim draft, and
--   not what the Vault discloses or lets anyone open. No response names a document. The audit log gets
--   ids only — never the instructions or the finding.
--
-- ★ CONCURRENCY. A finding or a completion takes 0073's per-estate lock (READ COMMITTED only), then the
--   lead's row lock, then the task's — the order 0073 uses — and asks every question AGAIN on the
--   locked rows, so a reassignment that commits while the save waits is honoured.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

do $guard$
declare v_missing text;
begin
  select string_agg(need.fn, ', ' order by need.fn) into v_missing
    from (values ('asset_lead_role'), ('asset_leads_open'), ('asset_leads_take_lock'), ('asset_lead_person_name'),
                 ('asset_lead_for_action'), ('assign_asset_lead'), ('write_audit')) as need(fn)
   where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                      where n.nspname = 'public' and p.proname = need.fn);
  if v_missing is not null then
    raise exception '0077_prerequisite_missing: % must exist before 0077 (apply 0073 first). Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
  if to_regclass('public.asset_leads') is null then
    raise exception '0077_prerequisite_missing: table asset_leads must exist before 0077 (apply 0073 first). Nothing has been changed.'
      using errcode = 'P0001';
  end if;
end
$guard$;

-- ── asset_lead_tasks ────────────────────────────────────────────────────────────────────────────
create table if not exists public.asset_lead_tasks (
  id                  uuid        not null default gen_random_uuid(),
  estate_id           uuid        not null references public.estates(id) on delete cascade,
  lead_id             uuid        not null references public.asset_leads(id) on delete cascade,
  assignee_id         uuid        not null references auth.users(id),
  instructions        text        not null,
  status              text        not null default 'open',
  finding             text,
  finding_updated_at  timestamptz,
  version             integer     not null default 1,
  created_by          uuid        not null references auth.users(id),
  created_at          timestamptz not null default now(),
  completed_by        uuid        references auth.users(id),
  completed_at        timestamptz,
  constraint asset_lead_tasks_pkey primary key (id),
  constraint asset_lead_tasks_status_check check (status in ('open', 'completed')),
  constraint asset_lead_tasks_instructions_check check (char_length(instructions) between 1 and 500),
  constraint asset_lead_tasks_finding_check check (finding is null or char_length(finding) between 1 and 2000),
  constraint asset_lead_tasks_version_check check (version >= 1),
  constraint asset_lead_tasks_completed_check check ((status = 'completed') = (completed_at is not null and completed_by is not null))
);
create index if not exists asset_lead_tasks_estate_idx on public.asset_lead_tasks (estate_id, created_at desc);
create index if not exists asset_lead_tasks_lead_idx on public.asset_lead_tasks (lead_id);
alter table public.asset_lead_tasks enable row level security;
revoke all on table public.asset_lead_tasks from public, anon, authenticated, service_role;
comment on table public.asset_lead_tasks is
  'A task an executor gives the professional assigned to an asset lead (migration 0077). Text only: no '
  'document, asset or access. No client access.';

-- ── create_asset_lead_task(lead, instructions) → jsonb ──────────────────────────────────────────
-- Through 0073's lead door, so everyone but the executor gets exactly what that door gives them.
create or replace function public.create_asset_lead_task(p_lead_id uuid, p_instructions text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  a       record;
  v_text  text := nullif(btrim(coalesce(p_instructions, '')), '');
  v_id    uuid;
begin
  a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating']);
  -- The task goes to the lead's CURRENT assigned professional, and only while they are one.
  if (a.o_lead).assigned_professional_id is null
     or public.asset_lead_role((a.o_lead).estate_id, (a.o_lead).assigned_professional_id) is distinct from 'professional' then
    raise exception 'lead_not_assigned' using errcode = 'P0001';
  end if;
  if v_text is null then
    raise exception 'instructions_required' using errcode = 'P0001';
  end if;
  if char_length(v_text) > 500 then
    raise exception 'instructions_too_long' using errcode = 'P0001';
  end if;
  if (select count(*) from public.asset_lead_tasks t where t.lead_id = p_lead_id and t.status = 'open') >= 20 then
    raise exception 'too_many_tasks' using errcode = 'P0001';
  end if;

  insert into public.asset_lead_tasks (estate_id, lead_id, assignee_id, instructions, created_by)
  values ((a.o_lead).estate_id, p_lead_id, (a.o_lead).assigned_professional_id, v_text, auth.uid())
  returning id into v_id;
  -- IDS ONLY: the instructions are never written to the audit log.
  perform public.write_audit('asset_lead.task_created', 'asset_lead_tasks', v_id, (a.o_lead).estate_id,
    jsonb_build_object('task_id', v_id, 'lead_id', p_lead_id, 'assignee_id', (a.o_lead).assigned_professional_id));
  return jsonb_build_object('id', v_id, 'result', 'created');
end;
$function$;
revoke execute on function public.create_asset_lead_task(uuid, text) from public, anon, service_role;
grant  execute on function public.create_asset_lead_task(uuid, text) to authenticated;

-- ── list_asset_lead_tasks(estate) → jsonb ───────────────────────────────────────────────────────
-- A PURE READ. The executor sees every task of the estate; a professional sees only the tasks given to
-- them on leads that are still theirs. No document, evidence, asset, recovery or draft is named.
create or replace function public.list_asset_lead_tasks(p_estate_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid  uuid := auth.uid();
  v_role text;
  v_out  jsonb;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  v_role := public.asset_lead_role(p_estate_id, v_uid);
  if v_role is null or v_role not in ('executor', 'professional') then
    raise exception 'not_estate_participant' using errcode = '42501';
  end if;
  if not public.asset_leads_open(p_estate_id) then
    raise exception 'leads_not_open' using errcode = 'P0001';
  end if;

  if v_role = 'executor' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', t.id, 'lead_id', t.lead_id, 'lead_summary', l.summary, 'instructions', t.instructions,
             'status', t.status, 'version', t.version, 'created_at', t.created_at,
             'assignee', jsonb_build_object('user_id', t.assignee_id, 'name', public.asset_lead_person_name(t.assignee_id)),
             'assignee_is_current', l.assigned_professional_id is not distinct from t.assignee_id,
             'finding', t.finding, 'finding_updated_at', t.finding_updated_at,
             'completed_by', case when t.completed_by is null then null else
                               jsonb_build_object('user_id', t.completed_by, 'name', public.asset_lead_person_name(t.completed_by)) end,
             'completed_at', t.completed_at)
           order by t.created_at desc, t.id), '[]'::jsonb) into v_out
      from public.asset_lead_tasks t
      join public.asset_leads l on l.id = t.lead_id
     where t.estate_id = p_estate_id;
  else
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', t.id, 'lead_id', t.lead_id, 'lead_summary', l.summary, 'instructions', t.instructions,
             'status', t.status, 'version', t.version, 'created_at', t.created_at,
             'finding', t.finding, 'finding_updated_at', t.finding_updated_at, 'completed_at', t.completed_at)
           order by t.created_at desc, t.id), '[]'::jsonb) into v_out
      from public.asset_lead_tasks t
      join public.asset_leads l on l.id = t.lead_id
     where t.estate_id = p_estate_id
       and t.assignee_id = v_uid
       and l.assigned_professional_id = v_uid;
  end if;

  return jsonb_build_object('viewer', v_role, 'tasks', v_out);
end;
$function$;
revoke execute on function public.list_asset_lead_tasks(uuid) from public, anon, service_role;
grant  execute on function public.list_asset_lead_tasks(uuid) to authenticated;

-- ── asset_lead_task_for_action(task) → asset_lead_tasks ─────────────────────────────────  [INTERNAL]
-- THE one door for acting on a task. The caller must be the task's assignee AND the lead's current
-- assigned professional AND an approved professional of the estate. Asked once before the locks (so an
-- outsider never queues on an estate's lock), then AGAIN on the locked rows — estate lock, lead row,
-- task row, in that order. Every failure of that question is the same `task_not_found`.
create or replace function public.asset_lead_task_for_action(p_task_id uuid)
 returns public.asset_lead_tasks
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  t     public.asset_lead_tasks;
  l     public.asset_leads;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;

  select * into t from public.asset_lead_tasks where id = p_task_id;
  select * into l from public.asset_leads where id = t.lead_id;
  if t.id is null or l.id is null or t.assignee_id is distinct from v_uid or l.assigned_professional_id is distinct from v_uid
     or public.asset_lead_role(t.estate_id, v_uid) is distinct from 'professional' then
    raise exception 'task_not_found' using errcode = 'P0001';
  end if;

  perform public.asset_leads_take_lock(t.estate_id);
  select * into l from public.asset_leads where id = t.lead_id for update;
  select * into t from public.asset_lead_tasks where id = p_task_id for update;
  -- AFTER the locks: the same question, on the rows as they are now.
  if t.id is null or l.id is null or t.assignee_id is distinct from v_uid or l.assigned_professional_id is distinct from v_uid
     or public.asset_lead_role(t.estate_id, v_uid) is distinct from 'professional' then
    raise exception 'task_not_found' using errcode = 'P0001';
  end if;

  if not public.asset_leads_open(t.estate_id) then
    raise exception 'leads_not_open' using errcode = 'P0001';
  end if;
  return t;
end;
$function$;
revoke execute on function public.asset_lead_task_for_action(uuid) from public, anon, authenticated, service_role;

-- ── save_asset_lead_task_finding(task, expected version, finding) → jsonb ───────────────────────
create or replace function public.save_asset_lead_task_finding(p_task_id uuid, p_expected_version integer, p_finding text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  t      public.asset_lead_tasks;
  v_text text := nullif(btrim(coalesce(p_finding, '')), '');
begin
  t := public.asset_lead_task_for_action(p_task_id);
  if p_expected_version is distinct from t.version then
    raise exception 'task_changed' using errcode = 'P0001';
  end if;
  if t.status <> 'open' then
    raise exception 'task_wrong_state' using errcode = 'P0001';
  end if;
  if v_text is null then
    raise exception 'finding_required' using errcode = 'P0001';
  end if;
  if char_length(v_text) > 2000 then
    raise exception 'finding_too_long' using errcode = 'P0001';
  end if;

  update public.asset_lead_tasks
     set finding = v_text, finding_updated_at = now(), version = version + 1
   where id = t.id
  returning * into t;
  -- IDS ONLY: the finding is never written to the audit log.
  perform public.write_audit('asset_lead.task_finding_saved', 'asset_lead_tasks', t.id, t.estate_id,
    jsonb_build_object('task_id', t.id, 'lead_id', t.lead_id, 'version', t.version));
  return jsonb_build_object('version', t.version, 'result', 'saved');
end;
$function$;
revoke execute on function public.save_asset_lead_task_finding(uuid, integer, text) from public, anon, service_role;
grant  execute on function public.save_asset_lead_task_finding(uuid, integer, text) to authenticated;

-- ── complete_asset_lead_task(task, expected version) → jsonb ────────────────────────────────────
-- Marks the task done. It changes NOTHING else: not the lead, not any asset, total, recovery or draft.
create or replace function public.complete_asset_lead_task(p_task_id uuid, p_expected_version integer)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  t public.asset_lead_tasks;
begin
  t := public.asset_lead_task_for_action(p_task_id);
  if p_expected_version is distinct from t.version then
    raise exception 'task_changed' using errcode = 'P0001';
  end if;
  if t.status <> 'open' then
    raise exception 'task_wrong_state' using errcode = 'P0001';
  end if;
  if t.finding is null then
    raise exception 'finding_required' using errcode = 'P0001';
  end if;

  update public.asset_lead_tasks
     set status = 'completed', completed_by = auth.uid(), completed_at = now(), version = version + 1
   where id = t.id
  returning * into t;
  perform public.write_audit('asset_lead.task_completed', 'asset_lead_tasks', t.id, t.estate_id,
    jsonb_build_object('task_id', t.id, 'lead_id', t.lead_id, 'version', t.version));
  return jsonb_build_object('result', 'completed', 'completed_at', t.completed_at);
end;
$function$;
revoke execute on function public.complete_asset_lead_task(uuid, integer) from public, anon, service_role;
grant  execute on function public.complete_asset_lead_task(uuid, integer) to authenticated;
