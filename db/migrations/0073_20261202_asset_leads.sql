-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- 0073 — ASSET LEADS: something a survivor reports the estate may hold, until an executor verifies it.
--
-- STATUS: source only. Applied to no database. Runbook: docs/asset-leads.md.
--
-- ★ THE RULE (owner-decided, Block 2).
--   · A lead is a REPORT, not an asset. It lives in its own table and is never an `estate_assets` row
--     until an executor verifies it. Every inventory total reads `estate_assets` (or the connector
--     tables), so a lead contributes nothing to any total by construction — and that is proven by
--     execution, not by this sentence (scripts/verifyAssetLeads.mjs, section T).
--   · The executor may investigate a lead and attach evidence. ONLY the executor's explicit
--     verification creates the estate asset, in the same transaction that marks the lead verified,
--     and a lead can produce at most one asset (`verified_asset_id` is UNIQUE).
--   · A verified lead's asset can be carried forward to a recovery. A recovery is a pointer at the
--     asset: it has no value of its own, and there is at most one per asset, so the asset is never
--     counted twice.
--   · WHO SEES WHAT. The executor sees every lead of the estate, the display name of the person who
--     reported it and of the professional it is assigned to. A professional sees only leads assigned
--     to them (and any they submitted), and the capacity a lead was reported in — never by whom. The
--     person who submitted a lead sees their own submission and its status — no evidence, no
--     assignment, no asset, no recovery. Anyone else, the estate's owner included, gets the same
--     refusal as for an estate that does not exist.
--   · ASSIGNMENT GRANTS THE LEAD AND NOTHING IN THE VAULT. An attachment is listed only for a viewer
--     the Vault already discloses that document to; nobody is told how many others there are.
--     Reassigning or unassigning ends the former professional's access to the lead at once.
--   · CONFIRMATION RESTS ON EVIDENCE THE EXECUTOR CAN ACTUALLY READ. The executor names the documents
--     the confirmation relies on; each must be attached to the lead and be one whose FILE the
--     executor may open at that moment. Seeing a title is not review. Only the named documents are
--     linked to the asset.
--   · EXECUTOR MEANS EXECUTOR. Capacity here needs an active designation of type 'executor'. A
--     trustee designation alone confers nothing in this module: no product decision says a trustee
--     may confirm an asset or start a recovery, so that door is closed until one does.
--   · A NAME IS A DISPLAY NAME OR NOTHING. Never an address, never a user id standing in for one.
--   · WHEN. Leads are open only once the estate is released after verified death. That is asked of
--     the canonical predicate, never by comparing the lifecycle word here.
--
-- ★ A DESIGNATION GATES A READ HERE, AND THIS IS THE SECOND PLACE IT DOES. The standing rule is that a
--   fiduciary designation confers capacity, never disclosure of what the estate contains. This module
--   does not change that: what an executor reads here is LEADS — reports made after release, by people
--   who chose to make them — and the one asset the executor personally created from a lead. It exposes
--   nothing of the owner's inventory, documents, grants or tiers. The executor still cannot read
--   `estate_assets`; `asset_id` in the list is an opaque reference.
--
-- ★ MUTATION SURFACE. Three tables, none with client access (asset_leads, asset_lead_evidence,
--   asset_recoveries). Eighteen routines: ten callable by a signed-in person, eight internal. No
--   existing routine, policy, grant, trigger or row is changed. `verify_asset_lead` INSERTS into
--   `estate_assets` and `estate_asset_documents`; nothing else writes outside the three tables.
--
-- ★ CONCURRENCY. Every mutation takes one per-estate advisory lock (its own namespace) and then the
--   lead's row lock, in that order, under READ COMMITTED only. Two verifications, two recoveries, or a
--   verification racing a dismissal are therefore serialized, and the second sees the first's result.
--
-- ★ NEEDS 0072, INDEPENDENT OF 0070. "May this person open this file" is asked of 0072's own resolver
--   (`file_open_resolve`), and a confirmation takes 0072's per-estate lock so that a grant withdrawn
--   at the same moment is ordered against it. Nothing 0072 adds is changed.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

do $guard$
declare v_missing text;
begin
  select string_agg(need.fn, ', ' order by need.fn) into v_missing
    from (values ('release_condition_satisfied'), ('estate_lifecycle_state'), ('is_estate_executor'),
                 ('can_access_document'), ('write_audit'), ('safe_inviter_display_name'),
                 ('file_open_resolve'), ('file_view_take_locks')) as need(fn)
   where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                      where n.nspname = 'public' and p.proname = need.fn);
  if v_missing is not null then
    raise exception '0073_prerequisite_missing: % must exist before 0073. Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
  select string_agg(need.t, ', ' order by need.t) into v_missing
    from (values ('estates'), ('estate_memberships'), ('estate_designations'), ('estate_assets'),
                 ('estate_asset_documents'), ('estate_asset_subtype'), ('documents'), ('audit_logs'),
                 ('profiles'), ('document_file_view_approvals')) as need(t)
   where to_regclass('public.' || need.t) is null;
  if v_missing is not null then
    raise exception '0073_prerequisite_missing: table(s) % must exist before 0073. Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
end
$guard$;

-- ── asset_leads ─────────────────────────────────────────────────────────────────────────────────
-- One row per report. NOT an asset: no category, no value, no sensitivity. `submitter_role` is the
-- capacity the person reported in, fixed at submission, so the executor can be told "a beneficiary
-- reported this" without being told who.
create table if not exists public.asset_leads (
  id                        uuid        not null default gen_random_uuid(),
  estate_id                 uuid        not null references public.estates(id) on delete cascade,
  submitted_by              uuid        not null references auth.users(id),
  submitter_role            text        not null,
  summary                   text        not null,
  institution_hint          text,
  status                    text        not null default 'reported',
  assigned_professional_id  uuid        references auth.users(id),
  assigned_at               timestamptz,
  investigation_started_by  uuid        references auth.users(id),
  investigation_started_at  timestamptz,
  verified_by               uuid        references auth.users(id),
  verified_at               timestamptz,
  verified_asset_id         uuid        references public.estate_assets(id),
  dismissed_by              uuid        references auth.users(id),
  dismissed_at              timestamptz,
  submitted_at              timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  constraint asset_leads_pkey primary key (id),
  constraint asset_leads_submitter_role_check check (submitter_role in ('beneficiary', 'professional', 'executor')),
  constraint asset_leads_status_check check (status in ('reported', 'investigating', 'verified', 'dismissed')),
  constraint asset_leads_summary_check check (length(btrim(summary)) between 1 and 500),
  constraint asset_leads_institution_hint_check check (institution_hint is null or length(institution_hint) <= 200),
  -- A lead is verified exactly when it points at the asset it became. Neither half can exist alone.
  constraint asset_leads_verified_pair_check check ((status = 'verified') = (verified_asset_id is not null)),
  -- One lead, at most one asset; one asset, at most one lead.
  constraint asset_leads_verified_asset_key unique (verified_asset_id)
);
create index if not exists asset_leads_estate_idx on public.asset_leads (estate_id, submitted_at desc);
create index if not exists asset_leads_submitter_idx on public.asset_leads (estate_id, submitted_by);
create index if not exists asset_leads_assignee_idx on public.asset_leads (estate_id, assigned_professional_id)
  where assigned_professional_id is not null;
alter table public.asset_leads enable row level security;
revoke all on table public.asset_leads from public, anon, authenticated, service_role;
comment on table public.asset_leads is
  'A report that the estate may hold something (migration 0073). Never an estate asset and never part '
  'of any total. No client access: read and written only through the asset-lead routines.';

-- ── asset_lead_evidence ─────────────────────────────────────────────────────────────────────────
create table if not exists public.asset_lead_evidence (
  lead_id      uuid        not null references public.asset_leads(id) on delete cascade,
  doc_id       uuid        not null references public.documents(id) on delete cascade,
  attached_by  uuid        not null references auth.users(id),
  attached_at  timestamptz not null default now(),
  constraint asset_lead_evidence_pkey primary key (lead_id, doc_id)
);
create index if not exists asset_lead_evidence_doc_idx on public.asset_lead_evidence (doc_id);
alter table public.asset_lead_evidence enable row level security;
revoke all on table public.asset_lead_evidence from public, anon, authenticated, service_role;
comment on table public.asset_lead_evidence is
  'Vault documents attached to an asset lead as evidence (migration 0073). No client access.';

-- ── asset_recoveries ────────────────────────────────────────────────────────────────────────────
-- A recovery POINTS AT an asset. It carries no value, category or label of its own — there is nothing
-- here a total could add — and `asset_id` is UNIQUE, so one asset has at most one recovery.
create table if not exists public.asset_recoveries (
  id          uuid        not null default gen_random_uuid(),
  estate_id   uuid        not null references public.estates(id) on delete cascade,
  asset_id    uuid        not null references public.estate_assets(id) on delete cascade,
  lead_id     uuid        not null references public.asset_leads(id) on delete cascade,
  opened_by   uuid        not null references auth.users(id),
  status      text        not null default 'open',
  started_at  timestamptz not null default now(),
  constraint asset_recoveries_pkey primary key (id),
  constraint asset_recoveries_asset_key unique (asset_id),
  constraint asset_recoveries_lead_key unique (lead_id),
  constraint asset_recoveries_status_check check (status in ('open'))
);
create index if not exists asset_recoveries_estate_idx on public.asset_recoveries (estate_id);
alter table public.asset_recoveries enable row level security;
revoke all on table public.asset_recoveries from public, anon, authenticated, service_role;
comment on table public.asset_recoveries is
  'A recovery opened for one verified asset (migration 0073). A pointer at the asset, with no value '
  'of its own; at most one per asset. No client access.';

-- ── asset_leads_take_lock(estate) ───────────────────────────────────────────────────────  [INTERNAL]
create or replace function public.asset_leads_take_lock(p_estate uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'asset_leads_isolation_unsupported'
      using errcode = '0A000',
            detail  = 'Changing an asset lead requires READ COMMITTED; this transaction is '
                      || current_setting('transaction_isolation') || '.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('aw:asset-leads:estate:' || coalesce(p_estate::text, ''), 0));
end;
$function$;
revoke execute on function public.asset_leads_take_lock(uuid) from public, anon, authenticated, service_role;

-- ── asset_leads_open(estate) → boolean ──────────────────────────────────────────────────  [INTERNAL]
-- THE one answer to "are leads open for this estate". Asked of the canonical predicate ("is the
-- after-death condition satisfied?"), never by comparing the lifecycle state here.
create or replace function public.asset_leads_open(p_estate uuid)
 returns boolean
 language sql
 security definer
 volatile
 set search_path to 'public'
as $function$
  select coalesce(public.release_condition_satisfied(
           'after_verified_death', null, 'standard', public.estate_lifecycle_state(p_estate)), false);
$function$;
revoke execute on function public.asset_leads_open(uuid) from public, anon, authenticated, service_role;

-- ── asset_lead_role(estate, person) → text ──────────────────────────────────────────────  [INTERNAL]
-- The capacity a person has toward an estate's leads, or NULL for none. The EXECUTOR comes first: the
-- canonical fiduciary predicate AND an active designation of type 'executor' — a trustee designation
-- alone is not enough here. Then an APPROVED professional or beneficiary membership (which a trustee
-- may also hold, and which gives exactly its own capacity). The estate's owner has no capacity here:
-- an owner's own membership role is neither of the two, and ownership is never asked.
create or replace function public.asset_lead_role(p_estate uuid, p_user uuid)
 returns text
 language plpgsql
 security definer
 volatile
 set search_path to 'public'
as $function$
declare v_role text;
begin
  if p_estate is null or p_user is null then return null; end if;
  if public.is_estate_executor(p_estate, p_user)
     and exists (select 1 from public.estate_designations d
                  where d.estate_id = p_estate and d.user_id = p_user
                    and d.designation_type = 'executor' and d.status = 'active') then
    return 'executor';
  end if;
  select m.role into v_role
    from public.estate_memberships m
   where m.estate_id = p_estate and m.user_id = p_user and m.status = 'approved'
     and m.role in ('beneficiary', 'professional_delegate');
  if v_role = 'professional_delegate' then return 'professional'; end if;
  if v_role = 'beneficiary' then return 'beneficiary'; end if;
  return null;
end;
$function$;
revoke execute on function public.asset_lead_role(uuid, uuid) from public, anon, authenticated, service_role;

-- ── asset_lead_relation(role, lead submitter, lead assignee, person) → text ─────────────  [INTERNAL]
-- What one person is to ONE lead: 'executor', 'assigned_professional', 'submitter', or NULL (the lead
-- does not exist for them). A professional's assignment counts only while they are still an approved
-- professional of the estate — the role is passed in, already resolved.
create or replace function public.asset_lead_relation(p_role text, p_submitted_by uuid, p_assigned uuid, p_user uuid)
 returns text
 language sql
 immutable
 set search_path to 'public'
as $function$
  select case
    when p_role is null or p_user is null then null
    when p_role = 'executor' then 'executor'
    when p_role = 'professional' and p_assigned = p_user then 'assigned_professional'
    when p_submitted_by = p_user then 'submitter'
    else null
  end;
$function$;
revoke execute on function public.asset_lead_relation(text, uuid, uuid, uuid) from public, anon, authenticated, service_role;

-- ── asset_lead_person_name(person) → text ───────────────────────────────────────────────  [INTERNAL]
-- A person's DISPLAY NAME, or NULL. The one source the schema uses for a person's name
-- (`profiles.full_name`), passed through the same guard the invitation surfaces use: a value that is
-- empty, over-long, or looks like an address is NULL. There is no fallback to an email or an id.
create or replace function public.asset_lead_person_name(p_user uuid)
 returns text
 language sql
 security definer
 stable
 set search_path to 'public'
as $function$
  select public.safe_inviter_display_name(p.full_name) from public.profiles p where p.id = p_user;
$function$;
revoke execute on function public.asset_lead_person_name(uuid) from public, anon, authenticated, service_role;

-- ── asset_lead_document_disclosed(document, estate) → boolean ───────────────────────────  [INTERNAL]
-- "Does the Vault already disclose this document to the CALLER?" — the document belongs to the estate
-- and either the canonical document rule admits the caller, or the caller uploaded it themselves.
-- Nothing about a lead's attachments is shown, changed or acknowledged for a document that fails this.
create or replace function public.asset_lead_document_disclosed(p_doc uuid, p_estate uuid)
 returns boolean
 language sql
 security definer
 volatile
 set search_path to 'public'
as $function$
  select exists (
    select 1 from public.documents d
     where d.id = p_doc and d.estate_id = p_estate
       and (public.can_access_document(d.id) or d.owner_id = auth.uid()));
$function$;
revoke execute on function public.asset_lead_document_disclosed(uuid, uuid) from public, anon, authenticated, service_role;

-- ── asset_lead_can_review_document(document, estate, person) → boolean ──────────────────  [INTERNAL]
-- "Can this person actually READ THE FILE, under the permissions that already exist?" A title or a
-- details grant is NOT review. True only when the document belongs to the estate AND one of:
--   · 0072's own resolver would let them open it (`file_open_resolve`: a live file-view approval on an
--     eligible full-detail grant for the document's current file — or the owner);
--   · it is their OWN upload in the estate's claim-evidence folder and they are a fiduciary of the
--     estate — exactly the files the storage read policy already serves them.
-- ★ A PURE CHECK. It records no open attempt, writes no audit event and consumes nothing: it calls the
--   resolver, never `authorize_document_file_open`.
create or replace function public.asset_lead_can_review_document(p_doc uuid, p_estate uuid, p_user uuid)
 returns boolean
 language sql
 security definer
 volatile
 set search_path to 'public'
as $function$
  select exists (
    select 1 from public.documents d
     where d.id = p_doc and d.estate_id = p_estate and p_user is not null
       and (exists (select 1 from public.file_open_resolve(p_user, d.id))
            or (d.owner_id = p_user
                and position('estates/' || d.estate_id::text || '/claim-evidence/' in coalesce(d.storage_path, '')) = 1
                and public.is_estate_executor(d.estate_id, p_user))));
$function$;
revoke execute on function public.asset_lead_can_review_document(uuid, uuid, uuid) from public, anon, authenticated, service_role;

-- ── submit_asset_lead(estate, summary, institution hint) → uuid ─────────────────────────────────
create or replace function public.submit_asset_lead(
  p_estate_id        uuid,
  p_summary          text,
  p_institution_hint text default null
)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid   uuid := auth.uid();
  v_role  text;
  v_hint  text := nullif(btrim(coalesce(p_institution_hint, '')), '');
  v_open  int;
  v_id    uuid;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  -- The participant gate is FIRST, so an unrelated account learns nothing — not even whether the
  -- estate exists or has been released.
  v_role := public.asset_lead_role(p_estate_id, v_uid);
  if v_role is null then raise exception 'not_estate_participant' using errcode = '42501'; end if;
  if not public.asset_leads_open(p_estate_id) then
    raise exception 'leads_not_open' using errcode = 'P0001';
  end if;
  if p_summary is null or length(btrim(p_summary)) = 0 then
    raise exception 'summary_required' using errcode = 'P0001';
  end if;
  if length(btrim(p_summary)) > 500 then
    raise exception 'summary_too_long' using errcode = 'P0001';
  end if;
  if v_hint is not null and length(v_hint) > 200 then
    raise exception 'institution_hint_too_long' using errcode = 'P0001';
  end if;

  perform public.asset_leads_take_lock(p_estate_id);
  -- Asked again under the lock: a participant removed, or a release undone, while this waited.
  v_role := public.asset_lead_role(p_estate_id, v_uid);
  if v_role is null then raise exception 'not_estate_participant' using errcode = '42501'; end if;
  if not public.asset_leads_open(p_estate_id) then
    raise exception 'leads_not_open' using errcode = 'P0001';
  end if;
  select count(*) into v_open
    from public.asset_leads l
   where l.estate_id = p_estate_id and l.submitted_by = v_uid and l.status in ('reported', 'investigating');
  if v_open >= 20 then
    raise exception 'too_many_leads' using errcode = 'P0001';
  end if;

  insert into public.asset_leads (estate_id, submitted_by, submitter_role, summary, institution_hint)
  values (p_estate_id, v_uid, v_role, btrim(p_summary), v_hint)
  returning id into v_id;

  -- WHAT WAS REPORTED IS NOT IN THE AUDIT LOG. Only that a report was made, and in what capacity.
  perform public.write_audit('asset_lead.submitted', 'asset_leads', v_id, p_estate_id,
    jsonb_build_object('submitter_role', v_role, 'has_institution_hint', v_hint is not null));
  return v_id;
end;
$function$;
revoke execute on function public.submit_asset_lead(uuid, text, text) from public, anon, service_role;
grant  execute on function public.submit_asset_lead(uuid, text, text) to authenticated;

-- ── list_asset_leads(estate) → jsonb ────────────────────────────────────────────────────────────
-- ★ WHAT EACH PERSON GETS IS DECIDED PER LEAD, AND ABSENCE IS THE DECISION. For a lead the caller only
--   submitted, the keys that describe the investigation (submitter_role, assigned, evidence, asset_id,
--   recovery) are NOT PRESENT — not null, absent — so a client cannot tell "nothing yet" from "not
--   yours to know". `asset_id` and `recovery` exist for the executor alone.
-- ★ WHO REPORTED IT. The executor alone is given the reporter's DISPLAY NAME (`submitter_name`, or null
--   when they have none) and, when a lead is assigned, the professional's id and display name
--   (`assignee`). The assigned professional is given the capacity it was reported in and no name key at
--   all. An address or a reporter's user id never leaves this function.
-- ★ AN ATTACHMENT IS LISTED ONLY FOR A VIEWER THE VAULT ALREADY DISCLOSES IT TO, with its title and
--   whether that viewer can actually read the file (`reviewable`). There is NO count: the number of
--   attachments a viewer cannot see is not theirs to know. Being assigned a lead grants nothing in the
--   Vault.
create or replace function public.list_asset_leads(p_estate_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid   uuid := auth.uid();
  v_role  text;
  v_leads jsonb;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  v_role := public.asset_lead_role(p_estate_id, v_uid);
  if v_role is null then raise exception 'not_estate_participant' using errcode = '42501'; end if;
  if not public.asset_leads_open(p_estate_id) then
    raise exception 'leads_not_open' using errcode = 'P0001';
  end if;

  select coalesce(jsonb_agg(x.lead order by x.submitted_at desc, x.id), '[]'::jsonb) into v_leads
    from (
      select l.id, l.submitted_at,
             jsonb_build_object(
               'id', l.id, 'status', l.status, 'summary', l.summary, 'institution_hint', l.institution_hint,
               'submitted_at', l.submitted_at, 'submitted_by_me', l.submitted_by = v_uid, 'relation', r.relation)
             || case when r.relation in ('executor', 'assigned_professional') then
                  jsonb_build_object(
                    'submitter_role', l.submitter_role,
                    'assigned', l.assigned_professional_id is not null,
                    'evidence', coalesce((
                       select jsonb_agg(jsonb_build_object(
                                'doc_id', e.doc_id, 'title', d.title,
                                'reviewable', public.asset_lead_can_review_document(e.doc_id, l.estate_id, v_uid))
                              order by e.attached_at, e.doc_id)
                         from public.asset_lead_evidence e
                         join public.documents d on d.id = e.doc_id
                        where e.lead_id = l.id
                          and public.asset_lead_document_disclosed(e.doc_id, l.estate_id)), '[]'::jsonb))
                else '{}'::jsonb end
             || case when r.relation = 'executor' then
                  jsonb_build_object(
                    'submitter_name', public.asset_lead_person_name(l.submitted_by),
                    'assignee', case when l.assigned_professional_id is null then null else
                                  jsonb_build_object('user_id', l.assigned_professional_id,
                                                     'name', public.asset_lead_person_name(l.assigned_professional_id)) end,
                    'asset_id', l.verified_asset_id,
                    'recovery', (select jsonb_build_object('id', rc.id, 'status', rc.status, 'started_at', rc.started_at)
                                   from public.asset_recoveries rc where rc.lead_id = l.id))
                else '{}'::jsonb end as lead
        from public.asset_leads l
        cross join lateral (
          select public.asset_lead_relation(v_role, l.submitted_by, l.assigned_professional_id, v_uid) as relation) r
       where l.estate_id = p_estate_id and r.relation is not null
    ) x;

  return jsonb_build_object(
    'viewer', case v_role when 'executor' then 'executor' when 'professional' then 'professional' else 'submitter' end,
    'leads', v_leads);
end;
$function$;
revoke execute on function public.list_asset_leads(uuid) from public, anon, service_role;
grant  execute on function public.list_asset_leads(uuid) to authenticated;

-- ── list_asset_lead_assignees(estate) → jsonb ───────────────────────────────────────────────────
-- Who a lead of this estate can be assigned to: its APPROVED professionals, by display name. For the
-- executor alone, and only once leads are open. No address is returned.
create or replace function public.list_asset_lead_assignees(p_estate_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  v_out jsonb;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  if public.asset_lead_role(p_estate_id, v_uid) is distinct from 'executor' then
    raise exception 'not_estate_participant' using errcode = '42501';
  end if;
  if not public.asset_leads_open(p_estate_id) then
    raise exception 'leads_not_open' using errcode = 'P0001';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('user_id', x.user_id, 'name', x.name)
                            order by x.name nulls last, x.user_id), '[]'::jsonb) into v_out
    from (select m.user_id, public.asset_lead_person_name(m.user_id) as name
            from public.estate_memberships m
           where m.estate_id = p_estate_id and m.status = 'approved' and m.role = 'professional_delegate') x;
  return jsonb_build_object('professionals', v_out);
end;
$function$;
revoke execute on function public.list_asset_lead_assignees(uuid) from public, anon, service_role;
grant  execute on function public.list_asset_lead_assignees(uuid) to authenticated;

-- ── asset_lead_for_action(lead, allowed relations, allowed statuses) ────────────────────  [INTERNAL]
-- THE one door every lead-id routine goes through. In order:
--   1. a lead that does not exist, or that the caller has no relation to → `lead_not_found` (the SAME
--      answer, so a lead's existence is not disclosed);
--   2. the estate lock, then the lead's row lock, then everything asked AGAIN on the locked row;
--   3. leads not open for the estate → `leads_not_open`;
--   4. a visible lead the caller may not act on → 42501;
--   5. a visible lead in the wrong state → `lead_wrong_state`.
-- Returns the locked row. The caller's relation is written to `p_relation`.
create or replace function public.asset_lead_for_action(
  p_lead_id   uuid,
  p_relations text[],
  p_statuses  text[],
  out o_lead     public.asset_leads,
  out o_relation text
)
 returns record
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid    uuid := auth.uid();
  v_estate uuid;
  v_role   text;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;

  select l.estate_id into v_estate from public.asset_leads l where l.id = p_lead_id;
  if v_estate is null then raise exception 'lead_not_found' using errcode = 'P0001'; end if;
  v_role := public.asset_lead_role(v_estate, v_uid);
  if v_role is null then raise exception 'lead_not_found' using errcode = 'P0001'; end if;

  perform public.asset_leads_take_lock(v_estate);
  select l.* into o_lead from public.asset_leads l where l.id = p_lead_id for update;
  if not found then raise exception 'lead_not_found' using errcode = 'P0001'; end if;

  v_role := public.asset_lead_role(o_lead.estate_id, v_uid);
  o_relation := public.asset_lead_relation(v_role, o_lead.submitted_by, o_lead.assigned_professional_id, v_uid);
  if o_relation is null then raise exception 'lead_not_found' using errcode = 'P0001'; end if;

  if not public.asset_leads_open(o_lead.estate_id) then
    raise exception 'leads_not_open' using errcode = 'P0001';
  end if;
  if not (o_relation = any (p_relations)) then
    raise exception 'not_permitted' using errcode = '42501';
  end if;
  if not (o_lead.status = any (p_statuses)) then
    raise exception 'lead_wrong_state' using errcode = 'P0001';
  end if;
end;
$function$;
revoke execute on function public.asset_lead_for_action(uuid, text[], text[]) from public, anon, authenticated, service_role;

-- ── start_asset_lead_investigation(lead) → text ─────────────────────────────────────────────────
create or replace function public.start_asset_lead_investigation(p_lead_id uuid)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare a record;
begin
  a := public.asset_lead_for_action(p_lead_id, array['executor', 'assigned_professional'], array['reported']);
  update public.asset_leads
     set status = 'investigating', investigation_started_by = auth.uid(), investigation_started_at = now(),
         updated_at = now()
   where id = p_lead_id;
  perform public.write_audit('asset_lead.investigation_started', 'asset_leads', p_lead_id, (a.o_lead).estate_id,
    jsonb_build_object('as', a.o_relation));
  return 'investigating';
end;
$function$;
revoke execute on function public.start_asset_lead_investigation(uuid) from public, anon, service_role;
grant  execute on function public.start_asset_lead_investigation(uuid) to authenticated;

-- ── assign_asset_lead(lead, professional or null) → text ────────────────────────────────────────
create or replace function public.assign_asset_lead(p_lead_id uuid, p_professional_user_id uuid)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare a record;
begin
  -- A verified lead can still change hands: its recovery is work too. A dismissed one cannot.
  a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating', 'verified']);
  if p_professional_user_id is null then
    update public.asset_leads
       set assigned_professional_id = null, assigned_at = null, updated_at = now()
     where id = p_lead_id;
    perform public.write_audit('asset_lead.unassigned', 'asset_leads', p_lead_id, (a.o_lead).estate_id, '{}'::jsonb);
    return 'unassigned';
  end if;
  -- Only someone who IS an approved professional of THIS estate can be handed a lead.
  if public.asset_lead_role((a.o_lead).estate_id, p_professional_user_id) is distinct from 'professional' then
    raise exception 'not_a_professional_of_estate' using errcode = 'P0001';
  end if;
  update public.asset_leads
     set assigned_professional_id = p_professional_user_id, assigned_at = now(), updated_at = now()
   where id = p_lead_id;
  perform public.write_audit('asset_lead.assigned', 'asset_leads', p_lead_id, (a.o_lead).estate_id,
    jsonb_build_object('assigned_to', p_professional_user_id));
  return 'assigned';
end;
$function$;
revoke execute on function public.assign_asset_lead(uuid, uuid) from public, anon, service_role;
grant  execute on function public.assign_asset_lead(uuid, uuid) to authenticated;

-- ── attach_asset_lead_evidence(lead, document) → text ───────────────────────────────────────────
-- ★ THE DOCUMENT RULE. The document must belong to the lead's estate AND be one the Vault already
--   discloses to the caller (`asset_lead_document_disclosed`). A document that fails either test, or
--   does not exist, is the same `document_not_available`. Attaching does not require being able to
--   read the file; CONFIRMING on it does.
create or replace function public.attach_asset_lead_evidence(p_lead_id uuid, p_doc_id uuid)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  a     record;
  v_uid uuid := auth.uid();
  v_n   int;
begin
  a := public.asset_lead_for_action(p_lead_id, array['executor', 'assigned_professional'], array['investigating']);
  if not public.asset_lead_document_disclosed(p_doc_id, (a.o_lead).estate_id) then
    raise exception 'document_not_available' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.asset_lead_evidence e where e.lead_id = p_lead_id and e.doc_id = p_doc_id) then
    return 'already_attached';
  end if;
  select count(*) into v_n from public.asset_lead_evidence e where e.lead_id = p_lead_id;
  if v_n >= 20 then
    raise exception 'too_much_evidence' using errcode = 'P0001';
  end if;
  insert into public.asset_lead_evidence (lead_id, doc_id, attached_by) values (p_lead_id, p_doc_id, v_uid);
  update public.asset_leads set updated_at = now() where id = p_lead_id;
  perform public.write_audit('asset_lead.evidence_attached', 'asset_leads', p_lead_id, (a.o_lead).estate_id,
    jsonb_build_object('doc_id', p_doc_id, 'as', a.o_relation));
  return 'attached';
end;
$function$;
revoke execute on function public.attach_asset_lead_evidence(uuid, uuid) from public, anon, service_role;
grant  execute on function public.attach_asset_lead_evidence(uuid, uuid) to authenticated;

-- ── detach_asset_lead_evidence(lead, document) → text ───────────────────────────────────────────
create or replace function public.detach_asset_lead_evidence(p_lead_id uuid, p_doc_id uuid)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  a   record;
  v_n int;
begin
  a := public.asset_lead_for_action(p_lead_id, array['executor', 'assigned_professional'], array['investigating']);
  -- An attachment the Vault does not disclose to the caller does not exist for them: the same answer
  -- as for a document that was never attached, and nothing changes.
  if not public.asset_lead_document_disclosed(p_doc_id, (a.o_lead).estate_id) then
    return 'not_attached';
  end if;
  delete from public.asset_lead_evidence e where e.lead_id = p_lead_id and e.doc_id = p_doc_id;
  get diagnostics v_n = row_count;
  if v_n = 0 then return 'not_attached'; end if;
  update public.asset_leads set updated_at = now() where id = p_lead_id;
  perform public.write_audit('asset_lead.evidence_detached', 'asset_leads', p_lead_id, (a.o_lead).estate_id,
    jsonb_build_object('doc_id', p_doc_id, 'as', a.o_relation));
  return 'detached';
end;
$function$;
revoke execute on function public.detach_asset_lead_evidence(uuid, uuid) from public, anon, service_role;
grant  execute on function public.detach_asset_lead_evidence(uuid, uuid) to authenticated;

-- ── verify_asset_lead(lead, category, subtype, label, evidence ids, institution, value, currency) → uuid
-- ★ THE ONLY PLACE A LEAD BECOMES AN ASSET, and the only writer of `estate_assets` that is not the
--   owner. One transaction, under the estate lock and the lead's row lock: the asset row, its
--   evidence links, and the lead's `verified` mark with the asset's id.
-- ★ CONFIRMING IS IDEMPOTENT. A lead that is already verified answers with the SAME asset id and
--   changes nothing, whatever arguments came with the call — so a repeated or concurrent confirmation
--   can never produce a second asset. Only an active executor gets that answer; everyone else is
--   refused exactly as for a first confirmation.
-- ★ THE ASSET'S FIELDS ARE VALIDATED AS `create_estate_asset` VALIDATES THEM, with the same sentinels
--   (test/assetLeads.test.ts holds the two texts together). The category is DERIVED from the subtype,
--   exactly as there; a category that is supplied and disagrees with the catalog is refused rather
--   than ignored.
-- ★ THE NEW ASSET IS SEALED. It is created at the most protective sharing level, like every asset.
-- ★ THE EVIDENCE IS NAMED, NOT ASSUMED. The executor passes the documents this confirmation relies on.
--   Each must be attached to THIS lead and be one whose file the executor may read at that moment
--   (`asset_lead_can_review_document`), asked under 0072's estate lock so a grant withdrawn at the same
--   instant is ordered before or after — never half-seen. One answer, `evidence_not_reviewable`, covers
--   not attached, not readable, another estate's and nonexistent. ONLY the named documents are linked
--   to the asset.
-- ★ AN UNKNOWN VALUE STAYS UNKNOWN. A null value is stored as null; zero is stored as zero.
create or replace function public.verify_asset_lead(
  p_lead_id                 uuid,
  p_category                text,
  p_subtype                 text,
  p_label                   text,
  p_evidence_doc_ids        uuid[],
  p_institution_name        text   default null,
  p_approximate_value_cents bigint default null,
  p_currency                text   default 'USD'
)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  a          record;
  v_uid      uuid := auth.uid();
  v_category text;
  v_cur      text;
  v_asset    uuid;
  v_estate   uuid;
  v_selected uuid[];
begin
  a := public.asset_lead_for_action(p_lead_id, array['executor'], array['investigating', 'verified']);
  v_estate := (a.o_lead).estate_id;
  if (a.o_lead).status = 'verified' then
    return (a.o_lead).verified_asset_id;
  end if;

  select coalesce(array_agg(distinct x), '{}'::uuid[]) into v_selected
    from unnest(coalesce(p_evidence_doc_ids, '{}'::uuid[])) as x where x is not null;
  if cardinality(v_selected) = 0 then
    raise exception 'evidence_required' using errcode = 'P0001';
  end if;
  -- Ordered against any change to who may open a file in this estate (0072's own lock).
  perform public.file_view_take_locks(v_estate);
  if exists (
       select 1 from unnest(v_selected) as sel(doc_id)
        where not exists (select 1 from public.asset_lead_evidence e
                           where e.lead_id = p_lead_id and e.doc_id = sel.doc_id)
           or not public.asset_lead_can_review_document(sel.doc_id, v_estate, v_uid)) then
    raise exception 'evidence_not_reviewable' using errcode = 'P0001';
  end if;

  if p_label is null or length(btrim(p_label)) = 0 then
    raise exception 'label_required' using errcode = 'P0001';
  end if;
  if length(p_label) > 200 then
    raise exception 'label_too_long' using errcode = 'P0001';
  end if;

  select s.parent_category into v_category
    from public.estate_asset_subtype s
    where s.subtype = p_subtype and s.is_active;
  if not found then
    if exists (select 1 from public.estate_asset_subtype where subtype = p_subtype) then
      raise exception 'inactive_subtype' using errcode = 'P0001';
    else
      raise exception 'unknown_subtype' using errcode = 'P0001';
    end if;
  end if;
  if p_category is not null and p_category <> v_category then
    raise exception 'category_mismatch' using errcode = 'P0001';
  end if;

  v_cur := upper(coalesce(p_currency, 'USD'));
  if v_cur !~ '^[A-Z]{3}$' then raise exception 'invalid_currency' using errcode = 'P0001'; end if;

  if p_approximate_value_cents is not null and p_approximate_value_cents < 0 then
    raise exception 'invalid_value' using errcode = 'P0001';
  end if;
  if p_institution_name is not null and length(p_institution_name) > 200 then
    raise exception 'institution_name_too_long' using errcode = 'P0001';
  end if;

  insert into public.estate_assets (
    estate_id, created_by, category, subtype, label, sensitivity, institution_name,
    approximate_value_cents, currency, verification_status
  ) values (
    v_estate, v_uid, v_category, p_subtype, btrim(p_label), 'sealed',
    nullif(btrim(coalesce(p_institution_name, '')), ''), p_approximate_value_cents, v_cur, 'verified'
  ) returning id into v_asset;

  insert into public.estate_asset_documents (asset_id, doc_id, linked_by)
  select v_asset, sel.doc_id, v_uid from unnest(v_selected) as sel(doc_id);

  update public.asset_leads
     set status = 'verified', verified_by = v_uid, verified_at = now(), verified_asset_id = v_asset,
         updated_at = now()
   where id = p_lead_id;

  -- FIELD NAMES ONLY, as for every asset: the value must not be reconstructable from the audit log.
  perform public.write_audit('estate_asset.created', 'estate_assets', v_asset, v_estate,
    jsonb_build_object('category', v_category, 'subtype', p_subtype, 'sensitivity', 'sealed',
                       'via', 'verify_asset_lead', 'lead_id', p_lead_id));
  perform public.write_audit('asset_lead.verified', 'asset_leads', p_lead_id, v_estate,
    jsonb_build_object('asset_id', v_asset, 'evidence_documents', cardinality(v_selected)));
  return v_asset;
end;
$function$;
revoke execute on function public.verify_asset_lead(uuid, text, text, text, uuid[], text, bigint, text) from public, anon, service_role;
grant  execute on function public.verify_asset_lead(uuid, text, text, text, uuid[], text, bigint, text) to authenticated;

-- ── dismiss_asset_lead(lead) → text ─────────────────────────────────────────────────────────────
create or replace function public.dismiss_asset_lead(p_lead_id uuid)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare a record;
begin
  a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating']);
  update public.asset_leads
     set status = 'dismissed', dismissed_by = auth.uid(), dismissed_at = now(), updated_at = now()
   where id = p_lead_id;
  perform public.write_audit('asset_lead.dismissed', 'asset_leads', p_lead_id, (a.o_lead).estate_id,
    jsonb_build_object('from', (a.o_lead).status));
  return 'dismissed';
end;
$function$;
revoke execute on function public.dismiss_asset_lead(uuid) from public, anon, service_role;
grant  execute on function public.dismiss_asset_lead(uuid) to authenticated;

-- ── start_asset_recovery(lead) → jsonb ──────────────────────────────────────────────────────────
-- Opens THE recovery for the asset a verified lead became. Asking again answers with the same one.
create or replace function public.start_asset_recovery(p_lead_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  a    record;
  v_id uuid;
begin
  a := public.asset_lead_for_action(p_lead_id, array['executor'], array['verified']);
  select r.id into v_id from public.asset_recoveries r where r.asset_id = (a.o_lead).verified_asset_id;
  if v_id is not null then
    return jsonb_build_object('id', v_id, 'result', 'already_started');
  end if;
  insert into public.asset_recoveries (estate_id, asset_id, lead_id, opened_by)
  values ((a.o_lead).estate_id, (a.o_lead).verified_asset_id, p_lead_id, auth.uid())
  returning id into v_id;
  perform public.write_audit('asset_recovery.started', 'asset_recoveries', v_id, (a.o_lead).estate_id,
    jsonb_build_object('asset_id', (a.o_lead).verified_asset_id, 'lead_id', p_lead_id));
  return jsonb_build_object('id', v_id, 'result', 'started');
end;
$function$;
revoke execute on function public.start_asset_recovery(uuid) from public, anon, service_role;
grant  execute on function public.start_asset_recovery(uuid) to authenticated;
