-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- RECOVERY CLAIM DRAFTS — the claim an executor prepares for a recovery, and comes back to.
-- Migration 0075. Source of truth — re-apply on DB reset.
--
-- Everything below the line is the migration's own text, from its first statement to its last, with
-- the prerequisite guard removed (test/recoveryClaimDrafts.test.ts holds the two to byte equality). The
-- gate, the title rule and what is never written are recorded once, at the top of the migration, and in
-- docs/recovery-claim-drafts.md.
--
-- ★ WHICH DOCUMENTS ARE USABLE is decided by `asset_lead_can_review_document`, which this file does NOT
--   define. Since migration 0082 that helper is the Vault's own file-open decision and nothing else: an
--   executor's own claim-evidence upload no longer qualifies (the migration's header predates that).
-- ════════════════════════════════════════════════════════════════════════════════════════════════

-- ── asset_recovery_claim_drafts ─────────────────────────────────────────────────────────────────
-- The claim an executor is preparing for one recovery. At most one per recovery, ever.
create table if not exists public.asset_recovery_claim_drafts (
  id                uuid        not null default gen_random_uuid(),
  recovery_id       uuid        not null references public.asset_recoveries(id) on delete cascade,
  estate_id         uuid        not null references public.estates(id) on delete cascade,
  institution_name  text,
  request_note      text,
  status            text        not null default 'draft',
  version           integer     not null default 1,
  created_by        uuid        not null references auth.users(id),
  created_at        timestamptz not null default now(),
  updated_by        uuid        not null references auth.users(id),
  updated_at        timestamptz not null default now(),
  constraint asset_recovery_claim_drafts_pkey primary key (id),
  constraint asset_recovery_claim_drafts_recovery_key unique (recovery_id),
  constraint asset_recovery_claim_drafts_status_check check (status in ('draft')),
  constraint asset_recovery_claim_drafts_version_check check (version >= 1),
  constraint asset_recovery_claim_drafts_institution_check check (institution_name is null or char_length(institution_name) between 1 and 200),
  constraint asset_recovery_claim_drafts_note_check check (request_note is null or char_length(request_note) between 1 and 2000)
);
create index if not exists asset_recovery_claim_drafts_estate_idx on public.asset_recovery_claim_drafts (estate_id);
alter table public.asset_recovery_claim_drafts enable row level security;
revoke all on table public.asset_recovery_claim_drafts from public, anon, authenticated, service_role;
comment on table public.asset_recovery_claim_drafts is
  'The claim an executor is preparing for one asset recovery (migration 0075). Draft only: nothing '
  'submits, files or sends it. At most one per recovery. No client access.';

-- ── asset_recovery_claim_draft_evidence ─────────────────────────────────────────────────────────
create table if not exists public.asset_recovery_claim_draft_evidence (
  draft_id  uuid        not null references public.asset_recovery_claim_drafts(id) on delete cascade,
  doc_id    uuid        not null references public.documents(id) on delete cascade,
  added_by  uuid        not null references auth.users(id),
  added_at  timestamptz not null default now(),
  constraint asset_recovery_claim_draft_evidence_pkey primary key (draft_id, doc_id)
);
create index if not exists asset_recovery_claim_draft_evidence_doc_idx on public.asset_recovery_claim_draft_evidence (doc_id);
alter table public.asset_recovery_claim_draft_evidence enable row level security;
revoke all on table public.asset_recovery_claim_draft_evidence from public, anon, authenticated, service_role;
comment on table public.asset_recovery_claim_draft_evidence is
  'Vault documents a recovery claim draft relies on (migration 0075). No client access.';

-- ── asset_recovery_claim_door(recovery, lock) → asset_recoveries ────────────────────────  [INTERNAL]
-- THE one gate for the three routines below. With p_lock it also takes 0073's per-estate lock and the
-- recovery's row lock, and asks the question again after them.
create or replace function public.asset_recovery_claim_door(p_recovery_id uuid, p_lock boolean)
 returns public.asset_recoveries
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  r     public.asset_recoveries;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;

  select * into r from public.asset_recoveries where id = p_recovery_id;
  -- No such recovery, and a recovery the caller is not the executor for, are the same answer.
  if r.id is null or public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor' then
    raise exception 'recovery_not_found' using errcode = 'P0001';
  end if;

  if p_lock then
    perform public.asset_leads_take_lock(r.estate_id);
    select * into r from public.asset_recoveries where id = p_recovery_id for update;
    if r.id is null or public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor' then
      raise exception 'recovery_not_found' using errcode = 'P0001';
    end if;
  end if;

  if not public.asset_leads_open(r.estate_id) then
    raise exception 'leads_not_open' using errcode = 'P0001';
  end if;
  return r;
end;
$function$;
revoke execute on function public.asset_recovery_claim_door(uuid, boolean) from public, anon, authenticated, service_role;

-- ── get_asset_recovery(recovery) → jsonb ────────────────────────────────────────────────────────
-- A PURE READ: no lock, no audit, no open attempt.
create or replace function public.get_asset_recovery(p_recovery_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid   uuid := auth.uid();
  r       public.asset_recoveries;
  a       public.estate_assets;
  dr      public.asset_recovery_claim_drafts;
  v_draft jsonb;
begin
  r := public.asset_recovery_claim_door(p_recovery_id, false);
  select * into a from public.estate_assets where id = r.asset_id;
  select * into dr from public.asset_recovery_claim_drafts where recovery_id = r.id;

  if dr.id is not null then
    v_draft := jsonb_build_object(
      'id', dr.id,
      'version', dr.version,
      'institution_name', dr.institution_name,
      'request_note', dr.request_note,
      'updated_at', dr.updated_at,
      'updated_by_me', dr.updated_by = v_uid,
      'evidence', (
        select coalesce(jsonb_agg(
                 case when x.usable
                      then jsonb_build_object('doc_id', x.doc_id, 'title', x.title, 'usable', true, 'added_by_me', x.added_by_me)
                      else jsonb_build_object('doc_id', null, 'title', null, 'usable', false, 'added_by_me', x.added_by_me) end
                 order by x.added_at, x.doc_id), '[]'::jsonb)
          from (select e.doc_id, e.added_at, d.title, e.added_by = v_uid as added_by_me,
                       public.asset_lead_can_review_document(e.doc_id, r.estate_id, v_uid) as usable
                  from public.asset_recovery_claim_draft_evidence e
                  join public.documents d on d.id = e.doc_id
                 where e.draft_id = dr.id) x));
  end if;

  return jsonb_build_object(
    'id', r.id,
    'status', r.status,
    'started_at', r.started_at,
    'lead_id', r.lead_id,
    'asset', jsonb_build_object(
      'id', a.id,
      'label', a.label,
      'category', a.category,
      'subtype', a.subtype,
      'institution_name', a.institution_name),
    'next_action', case when dr.id is null then 'prepare_claim_draft' else 'continue_claim_draft' end,
    'draft', v_draft);
end;
$function$;
revoke execute on function public.get_asset_recovery(uuid) from public, anon, service_role;
grant  execute on function public.get_asset_recovery(uuid) to authenticated;

-- ── list_recovery_claim_evidence_options(recovery) → jsonb ──────────────────────────────────────
-- The estate's documents the caller can review NOW. A PURE CHECK: no lock, no audit, no open attempt.
create or replace function public.list_recovery_claim_evidence_options(p_recovery_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  r     public.asset_recoveries;
begin
  r := public.asset_recovery_claim_door(p_recovery_id, false);
  return jsonb_build_object('documents', (
    select coalesce(jsonb_agg(jsonb_build_object('doc_id', d.id, 'title', d.title) order by d.title, d.id), '[]'::jsonb)
      from public.documents d
     where d.estate_id = r.estate_id
       and public.asset_lead_can_review_document(d.id, r.estate_id, v_uid)));
end;
$function$;
revoke execute on function public.list_recovery_claim_evidence_options(uuid) from public, anon, service_role;
grant  execute on function public.list_recovery_claim_evidence_options(uuid) to authenticated;

-- ── save_recovery_claim_draft(recovery, expected version, institution, note, add, remove) → jsonb ──
-- The attachment set after a save = what is attached − p_remove_doc_ids + p_add_doc_ids. Nothing else
-- is removed: an attachment the caller cannot review is kept without the caller ever naming it.
create or replace function public.save_recovery_claim_draft(
  p_recovery_id      uuid,
  p_expected_version integer,
  p_institution_name text,
  p_request_note     text,
  p_add_doc_ids      uuid[],
  p_remove_doc_ids   uuid[]
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid       uuid := auth.uid();
  r           public.asset_recoveries;
  dr          public.asset_recovery_claim_drafts;
  v_inst      text := nullif(btrim(coalesce(p_institution_name, '')), '');
  v_note      text := nullif(btrim(coalesce(p_request_note, '')), '');
  v_add       uuid[];
  v_remove    uuid[];
  v_existing  uuid[] := '{}'::uuid[];
  v_added     integer;
  v_removed   integer;
  v_result    text;
begin
  r := public.asset_recovery_claim_door(p_recovery_id, true);

  -- The version the caller last read. No draft yet: they must not claim one. A draft: it must be this one.
  select * into dr from public.asset_recovery_claim_drafts where recovery_id = r.id for update;
  if (dr.id is null and p_expected_version is not null)
     or (dr.id is not null and p_expected_version is distinct from dr.version) then
    raise exception 'draft_changed' using errcode = 'P0001';
  end if;

  if v_inst is not null and char_length(v_inst) > 200 then
    raise exception 'institution_name_too_long' using errcode = 'P0001';
  end if;
  if v_note is not null and char_length(v_note) > 2000 then
    raise exception 'request_note_too_long' using errcode = 'P0001';
  end if;

  select coalesce(array_agg(distinct x), '{}'::uuid[]) into v_add
    from unnest(coalesce(p_add_doc_ids, '{}'::uuid[])) as x where x is not null;
  select coalesce(array_agg(distinct x), '{}'::uuid[]) into v_remove
    from unnest(coalesce(p_remove_doc_ids, '{}'::uuid[])) as x where x is not null;
  if v_add && v_remove then
    raise exception 'evidence_conflict' using errcode = 'P0001';
  end if;
  if dr.id is not null then
    select coalesce(array_agg(e.doc_id), '{}'::uuid[]) into v_existing
      from public.asset_recovery_claim_draft_evidence e where e.draft_id = dr.id;
  end if;

  -- Ordered against any change to who may open a file in this estate (0072's own lock).
  perform public.file_view_take_locks(r.estate_id);
  -- One answer for "cannot review it now", "no such document" and "another estate's document".
  if exists (select 1 from unnest(v_add) as sel(doc_id)
              where not public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)) then
    raise exception 'evidence_not_usable' using errcode = 'P0001';
  end if;
  -- One answer for "not attached", "cannot review it now", "no such document" and "another estate's".
  if exists (select 1 from unnest(v_remove) as sel(doc_id)
              where not (sel.doc_id = any (v_existing))
                 or not public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)) then
    raise exception 'evidence_not_removable' using errcode = 'P0001';
  end if;
  -- ONLY NOW the size of the result. Every requested addition and removal has been authorized above, so
  -- the limit can never answer for a request that is refused on its authorization: what an unauthorized
  -- request is told does not depend on how many documents are attached.
  if (select count(*) from (select unnest(v_existing) union select unnest(v_add)) as after_change(doc_id)
       where not (after_change.doc_id = any (v_remove))) > 20 then
    raise exception 'too_much_evidence' using errcode = 'P0001';
  end if;

  if dr.id is null then
    insert into public.asset_recovery_claim_drafts
      (recovery_id, estate_id, institution_name, request_note, version, created_by, updated_by)
    values (r.id, r.estate_id, v_inst, v_note, 1, v_uid, v_uid)
    returning * into dr;
    v_result := 'created';
  else
    update public.asset_recovery_claim_drafts
       set institution_name = v_inst, request_note = v_note, version = version + 1,
           updated_by = v_uid, updated_at = now()
     where id = dr.id
    returning * into dr;
    v_result := 'saved';
  end if;

  -- Only what was named is removed. Only what is new is added; an existing attachment keeps who added
  -- it and when.
  delete from public.asset_recovery_claim_draft_evidence e
   where e.draft_id = dr.id and e.doc_id = any (v_remove);
  get diagnostics v_removed = row_count;
  insert into public.asset_recovery_claim_draft_evidence (draft_id, doc_id, added_by)
  select dr.id, sel.doc_id, v_uid from unnest(v_add) as sel(doc_id)
  on conflict (draft_id, doc_id) do nothing;
  get diagnostics v_added = row_count;

  -- IDS AND COUNTS ONLY: neither the institution name nor the note is ever written to the audit log.
  perform public.write_audit('asset_recovery.claim_draft_saved', 'asset_recovery_claim_drafts', dr.id, r.estate_id,
    jsonb_build_object('recovery_id', r.id, 'draft_id', dr.id, 'version', dr.version, 'result', v_result,
                       'added', v_added, 'removed', v_removed,
                       'preserved', cardinality(v_existing) - v_removed));
  return jsonb_build_object('draft_id', dr.id, 'version', dr.version, 'result', v_result);
end;
$function$;
revoke execute on function public.save_recovery_claim_draft(uuid, integer, text, text, uuid[], uuid[]) from public, anon, service_role;
grant  execute on function public.save_recovery_claim_draft(uuid, integer, text, text, uuid[], uuid[]) to authenticated;

-- ── list_asset_recoveries(estate) → jsonb ───────────────────────────────────────────────────────
-- The estate's recoveries, for the executor's dashboard. A PURE READ: no lock, no audit. The estate
-- refusal is 0073's own: one answer for everyone who is not an active executor, and for no estate.
create or replace function public.list_asset_recoveries(p_estate_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  if public.asset_lead_role(p_estate_id, v_uid) is distinct from 'executor' then
    raise exception 'not_estate_participant' using errcode = '42501';
  end if;
  if not public.asset_leads_open(p_estate_id) then
    raise exception 'leads_not_open' using errcode = 'P0001';
  end if;
  return jsonb_build_object('recoveries', (
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', r.id,
             'status', r.status,
             'started_at', r.started_at,
             'asset', jsonb_build_object('label', a.label),
             'next_action', case when exists (select 1 from public.asset_recovery_claim_drafts dr where dr.recovery_id = r.id)
                                 then 'continue_claim_draft' else 'prepare_claim_draft' end)
           order by r.started_at desc, r.id), '[]'::jsonb)
      from public.asset_recoveries r
      join public.estate_assets a on a.id = r.asset_id
     where r.estate_id = p_estate_id));
end;
$function$;
revoke execute on function public.list_asset_recoveries(uuid) from public, anon, service_role;
grant  execute on function public.list_asset_recoveries(uuid) to authenticated;
