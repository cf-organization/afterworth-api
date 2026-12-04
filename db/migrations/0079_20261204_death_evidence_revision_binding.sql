-- 0079 · A death-verification evidence receipt is bound to ONE immutable submitted file revision.
--
-- ★ THE PRODUCT DECISION (2026-12-04). A review applies to the bytes that were submitted, and to
-- nothing else. The first draft of 0079 made a submission (request, document). Executed, that let a
-- review outcome recorded against file A stay on a receipt that resolved to file B after the owner
-- replaced it, and answered a resubmission of B with A's reviewed receipt. That draft was never applied
-- anywhere and is replaced by this file.
--
-- ★ WHAT A SUBMISSION IS NOW: (request, document, file_version), with the BYTES kept.
--   · `documents.file_version` (0072) is maintained by a trigger and moves on every storage_path change;
--     no client can set it. It names the revision.
--   · A document id, a storage path or a digest cannot be the binding by itself. The path is released
--     (and its object queued for deletion) the moment the owner replaces the file, and `documents.sha256`
--     is never written by the app and is not updated by a replace. So the API copies the revision's
--     bytes, as it reads them, into a private bucket (`death-evidence`), and the receipt records the
--     copy's object name, its SHA-256, its size and its type. The copy is what a reviewer opens.
--   · The owner can still replace the live Vault file at any time. That changes nothing here.
--
-- ★ A SUBMISSION PREPARED FOR A ATTACHES A OR REFUSES. NEVER B.
--   · The app sends the revision it chose (`p_file_version`). If a receipt for exactly that revision
--     already exists it is returned — a retry, a second representative, a late retry after the file
--     changed. Nothing is copied and no event is written.
--   · Otherwise the revision must still be current when the attempt starts (`evidence_file_changed`),
--     AND when it completes: `complete_death_evidence_submission` locks the document row, so it is
--     serialized against `replace_vault_document`, and refuses if the version or the path moved while
--     the bytes were being copied.
--
-- ★ ATTESTATION, THE 0072 PATTERN. The service connection never decides who the caller is. The caller's
-- own session creates the attempt row (`begin_death_evidence_submission`, `admin_authorize_…`); the
-- service routines act only on such a row, only while it is pending and young, and read everything else
-- from it. The digest they record is of bytes the API process itself read.
--
-- ★ HISTORICAL TRUTH IS NOT REWRITTEN.
--   · Receipts written before this file have no binding. They stay exactly as they are: no digest is
--     backfilled from today's Vault file, no receipt is rebound, and no recorded review outcome is
--     changed. Their `file_version` stays NULL, which the unique index treats as distinct, so historical
--     duplicates need no repair before this applies.
--   · New receipts can be written only bound (`death_verification_evidence_must_bind`), and a binding,
--     once written, cannot change (`death_verification_evidence_binding_immutable`).
--   · `admin_review_death_evidence` no longer ACCEPTS an item whose bytes were not opened and verified
--     — so an unbound historical receipt can still be rejected, but not newly accepted.
--   · `db/verification/0079_death_evidence_revision_preflight.sql` (read-only) reports duplicates and
--     unbound receipts separately.
--
-- ★ OLD CLIENTS. `attach_death_verification_evidence(case, document)` cannot say which revision was
-- meant, so it now refuses with `client_update_required` after its usual gates. No shipped app calls
-- it (the send panel is mobile PR #239, unmerged). `death_evidence_attach_contract()` answers
-- 'one_receipt_per_request_revision' — never the old 'one_receipt_per_request_document', so the app
-- build that keyed retries on that string stays check-only.
--
-- ★ RETENTION. Evidence copies are kept for as long as their receipt exists. Nothing is removed on a
-- schedule. The only removal doors are the admin-requested orphan claim and case purge below, both behind
-- the 0070 removal gate; a retention period for the `death-evidence` bucket is an open product decision
-- (docs/death-evidence-revision-binding.md).
--
-- ★ 0070 IS NOT REQUIRED. Submission, the verified open and review need nothing from 0070. On a database
-- without 0070 (or with its gate revoked from service_role) every removal door is closed: both claims
-- refuse `deletion_paused` before claiming anything, the service gate answers `paused` for every object,
-- and the API removes no copy outside that gate. Copies left by an interrupted or refused send stay in the
-- private bucket, unbound, until the gate exists and an admin sweeps them.
--
-- Requires 0072 (file_version) and 0074 (the representative's reader, extended here). Idempotent.

do $$
declare v_missing text;
begin
  select string_agg(need.fn, ', ' order by need.fn) into v_missing
    from (values ('attach_death_verification_evidence(uuid,uuid)'), ('list_death_verification_evidence(uuid)'),
                 ('vault_document_disclosure(uuid)'), ('admin_review_death_evidence(uuid,text,text)'),
                 ('admin_require_gate()'), ('is_estate_executor(uuid,uuid)'), ('write_audit(text,text,uuid,uuid,jsonb)'))
         as need(fn)
   where to_regprocedure('public.' || need.fn) is null;
  if v_missing is null and not exists (
      select 1 from information_schema.columns
       where table_schema = 'public' and table_name = 'documents' and column_name = 'file_version') then
    v_missing := 'documents.file_version (0072)';
  end if;
  if v_missing is null and (to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null
                            or to_regclass('public.upload_policy') is null) then
    v_missing := 'storage.buckets / storage.objects / public.upload_policy';
  end if;
  if v_missing is not null then
    raise exception '0079_prerequisite_missing: % must exist before 0079 (0072 and 0074 first). Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
end $$;

-- ── The private bucket ──────────────────────────────────────────────────────────────────────────
-- No storage policy names it, so no client role can list, read or write it: every existing policy on
-- storage.objects is scoped to bucket 'documents'. Only the API's service connection reaches it.
insert into storage.buckets (id, name, public) values ('death-evidence', 'death-evidence', false)
on conflict (id) do nothing;
do $$
begin
  if exists (select 1 from storage.buckets where id = 'death-evidence' and public is distinct from false) then
    raise exception '0079_bucket_not_private: bucket death-evidence exists and is not private. Nothing further has been changed.'
      using errcode = 'P0001';
  end if;
end $$;

-- ── The binding on the receipt ──────────────────────────────────────────────────────────────────
alter table public.death_verification_evidence
  add column if not exists file_version        integer,
  add column if not exists evidence_object     text,
  add column if not exists evidence_sha256     text,
  add column if not exists evidence_size_bytes bigint,
  add column if not exists evidence_mime_type  text,
  add column if not exists submission_id       uuid;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'death_verification_evidence_binding_ck') then
    alter table public.death_verification_evidence add constraint death_verification_evidence_binding_ck check (
      (file_version is null and evidence_object is null and evidence_sha256 is null
         and evidence_size_bytes is null and evidence_mime_type is null and submission_id is null)
      or
      (file_version >= 1 and evidence_object is not null and evidence_sha256 ~ '^[0-9a-f]{64}$'
         and evidence_size_bytes >= 0 and evidence_mime_type is not null and submission_id is not null));
  end if;
end $$;

-- The identity. NULL file_version (an unbound historical receipt) never conflicts with anything.
create unique index if not exists death_verification_evidence_case_revision_key
  on public.death_verification_evidence (case_id, document_id, file_version);
create unique index if not exists death_verification_evidence_object_key
  on public.death_verification_evidence (evidence_object) where evidence_object is not null;

create or replace function public.death_verification_evidence_binding_guard()
 returns trigger
 language plpgsql
 set search_path to 'public'
as $function$
begin
  if tg_op = 'INSERT' then
    if new.file_version is null then
      raise exception 'evidence_must_bind' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if (old.file_version, old.evidence_object, old.evidence_sha256, old.evidence_size_bytes,
      old.evidence_mime_type, old.submission_id, old.document_id, old.case_id)
     is distinct from
     (new.file_version, new.evidence_object, new.evidence_sha256, new.evidence_size_bytes,
      new.evidence_mime_type, new.submission_id, new.document_id, new.case_id) then
    raise exception 'evidence_binding_immutable' using errcode = 'P0001';
  end if;
  return new;
end $function$;
drop trigger if exists death_verification_evidence_must_bind on public.death_verification_evidence;
create trigger death_verification_evidence_must_bind
  before insert on public.death_verification_evidence
  for each row execute function public.death_verification_evidence_binding_guard();
drop trigger if exists death_verification_evidence_binding_immutable on public.death_verification_evidence;
create trigger death_verification_evidence_binding_immutable
  before update on public.death_verification_evidence
  for each row execute function public.death_verification_evidence_binding_guard();

-- ── Submission attempts (created by the representative's own session) ─────────────────────────────
create table if not exists public.death_evidence_submissions (
  id                uuid primary key default gen_random_uuid(),
  case_id           uuid not null references public.death_verification_cases(id) on delete cascade,
  estate_id         uuid not null,
  document_id       uuid not null references public.documents(id) on delete cascade,
  file_version      integer not null check (file_version >= 1),
  source_path       text not null,
  source_size_bytes bigint not null check (source_size_bytes >= 0),
  mime_type         text not null,
  submitted_by      uuid not null references auth.users(id),
  created_at        timestamptz not null default clock_timestamp(),
  expires_at        timestamptz not null default clock_timestamp() + interval '10 minutes',
  -- 'expired': never completed; closed by the orphan sweep (its copy, if any, is then removable).
  state             text not null default 'pending' check (state in ('pending', 'bound', 'joined', 'refused', 'expired')),
  refusal           text,
  evidence_id       uuid references public.death_verification_evidence(id) on delete set null,
  completed_at      timestamptz,
  check ((state = 'pending') = (completed_at is null))
);
alter table public.death_evidence_submissions enable row level security;
revoke all on public.death_evidence_submissions from public, anon, authenticated;

-- ── Reviewer file opens (created by the admin's own session) ─────────────────────────────────────
-- An OPEN is not a REVIEW. This table records that a reviewer fetched the bound bytes and whether they
-- matched; the decision stays in death_verification_evidence.review_status, written only by
-- admin_review_death_evidence.
create table if not exists public.death_evidence_file_opens (
  id                  uuid primary key default gen_random_uuid(),
  evidence_id         uuid not null references public.death_verification_evidence(id) on delete cascade,
  case_id             uuid not null,
  estate_id           uuid not null,
  opened_by           uuid not null references auth.users(id),
  requested_at        timestamptz not null default clock_timestamp(),
  expires_at          timestamptz not null default clock_timestamp() + interval '5 minutes',
  outcome             text check (outcome in ('verified', 'mismatch', 'missing')),
  observed_sha256     text,
  observed_size_bytes bigint,
  completed_at        timestamptz,
  check ((outcome is null) = (completed_at is null))
);
create index if not exists death_evidence_file_opens_evidence_idx
  on public.death_evidence_file_opens (evidence_id, completed_at desc);
alter table public.death_evidence_file_opens enable row level security;
revoke all on public.death_evidence_file_opens from public, anon, authenticated;

create or replace function public.death_evidence_file_opens_append_only()
 returns trigger
 language plpgsql
 set search_path to 'public'
as $function$
begin
  if old.completed_at is not null then
    raise exception 'evidence_file_open_immutable' using errcode = 'P0001';
  end if;
  return new;
end $function$;
drop trigger if exists death_evidence_file_opens_append_only on public.death_evidence_file_opens;
create trigger death_evidence_file_opens_append_only
  before update on public.death_evidence_file_opens
  for each row execute function public.death_evidence_file_opens_append_only();

-- ── The representative's gates, shared ───────────────────────────────────────────────────────────
-- Same answers, in the same order, as the original attach routine: a stranger and a missing request
-- are indistinguishable; a decided request says case_not_open; a missing and a foreign document say
-- doc_not_in_estate.
create or replace function public.death_evidence_gate(p_case uuid, p_document uuid)
 returns uuid
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid        uuid := auth.uid();
  v_estate     uuid;
  v_status     text;
  v_doc_estate uuid;
begin
  if v_uid is null then
    raise exception 'auth_required' using errcode = '42501';
  end if;
  select c.estate_id, c.status into v_estate, v_status
    from public.death_verification_cases c where c.id = p_case;
  if v_estate is null or not public.is_estate_executor(v_estate, v_uid) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if v_status <> 'open' then
    raise exception 'case_not_open' using errcode = 'P0001';
  end if;
  select d.estate_id into v_doc_estate from public.documents d where d.id = p_document;
  if v_doc_estate is null or v_doc_estate <> v_estate then
    raise exception 'doc_not_in_estate' using errcode = 'P0001';
  end if;
  return v_estate;
end $function$;
revoke execute on function public.death_evidence_gate(uuid, uuid) from public, anon, authenticated, service_role;

-- ── death_evidence_current_revision(case, document) → jsonb                    [authenticated] ──
-- What the app binds a send to: the revision that is current now, and the receipt for exactly that
-- revision if one exists. Read when a document is chosen, never inferred from the Vault list.
create or replace function public.death_evidence_current_revision(p_case uuid, p_document uuid)
 returns jsonb
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
declare
  v_version  integer;
  v_evidence uuid;
begin
  perform public.death_evidence_gate(p_case, p_document);
  select d.file_version into v_version from public.documents d where d.id = p_document;
  select e.id into v_evidence from public.death_verification_evidence e
   where e.case_id = p_case and e.document_id = p_document and e.file_version = v_version;
  return jsonb_build_object('file_version', v_version, 'evidence_id', v_evidence);
end $function$;
revoke execute on function public.death_evidence_current_revision(uuid, uuid) from public, anon, service_role;
grant  execute on function public.death_evidence_current_revision(uuid, uuid) to authenticated;

-- ── begin_death_evidence_submission(case, document, file_version)              [authenticated] ──
-- Runs as the representative. Returns EITHER the existing receipt for exactly this revision (nothing
-- else to do) OR a new attempt and the object to read. Never a receipt for another revision.
create or replace function public.begin_death_evidence_submission(p_case uuid, p_document uuid, p_file_version integer)
 returns table (existing_evidence_id uuid, submission_id uuid, source_path text, source_size_bytes bigint,
                mime_type text, evidence_object text, max_upload_bytes bigint)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_estate uuid;
  v_doc    record;
  v_id     uuid;
  v_max    bigint;
begin
  v_estate := public.death_evidence_gate(p_case, p_document);
  if p_file_version is null or p_file_version < 1 then
    raise exception 'invalid_file_version' using errcode = 'P0001';
  end if;

  -- 1 · A receipt for exactly this revision already exists: a retry, a second sender, or a late retry
  --     after the file changed. Return it. No attempt, no copy, no event.
  select e.id into v_id from public.death_verification_evidence e
   where e.case_id = p_case and e.document_id = p_document and e.file_version = p_file_version;
  if v_id is not null then
    return query select v_id, null::uuid, null::text, null::bigint, null::text, null::text, null::bigint;
    return;
  end if;

  -- 2 · A new submission must be of the revision that is current now.
  select d.file_version, d.storage_path, d.size_bytes, d.mime_type into v_doc
    from public.documents d where d.id = p_document;
  if v_doc.file_version is distinct from p_file_version then
    raise exception 'evidence_file_changed' using errcode = 'P0001';
  end if;
  if v_doc.storage_path is null or v_doc.size_bytes is null then
    raise exception 'evidence_file_unavailable' using errcode = 'P0001';
  end if;
  select up.max_upload_bytes into v_max from public.upload_policy up where up.id = 1;

  insert into public.death_evidence_submissions
    (case_id, estate_id, document_id, file_version, source_path, source_size_bytes, mime_type, submitted_by)
  values (p_case, v_estate, p_document, p_file_version, v_doc.storage_path, v_doc.size_bytes,
          coalesce(v_doc.mime_type, 'application/octet-stream'), auth.uid())
  returning id into v_id;

  -- The object name is derived from database-generated ids only; the API cannot choose it.
  return query select null::uuid, v_id, v_doc.storage_path, v_doc.size_bytes,
                      coalesce(v_doc.mime_type, 'application/octet-stream'),
                      format('cases/%s/%s', p_case, v_id), v_max;
end $function$;
revoke execute on function public.begin_death_evidence_submission(uuid, uuid, integer) from public, anon, service_role;
grant  execute on function public.begin_death_evidence_submission(uuid, uuid, integer) to authenticated;

-- ── complete_death_evidence_submission(submission, object, sha256, size)        [service_role] ──
-- ATTESTING. Records the copy the API made of the bytes it read, IF the revision is still the one the
-- attempt was for. Returns ('bound' | 'joined' | 'file_changed' | 'case_not_open' | 'not_authorized' |
-- 'copy_missing' | 'expired' | 'invalid', evidence_id). Refusals are recorded, not raised, so they commit.
create or replace function public.complete_death_evidence_submission(
  p_submission uuid, p_evidence_object text, p_sha256 text, p_size_bytes bigint)
 returns table (outcome text, evidence_id uuid)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  s        public.death_evidence_submissions%rowtype;
  v_doc    record;
  v_case   record;
  v_object text;
  v_id     uuid;
  v_why    text;
begin
  select * into s from public.death_evidence_submissions where id = p_submission for update;
  if not found or s.state <> 'pending' then
    return query select 'invalid'::text, null::uuid; return;
  end if;
  v_object := format('cases/%s/%s', s.case_id, s.id);

  if s.expires_at <= clock_timestamp() then
    v_why := 'expired';
  elsif p_evidence_object is distinct from v_object or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'
        or p_size_bytes is distinct from s.source_size_bytes then
    v_why := 'invalid';
  elsif not exists (select 1 from storage.objects o where o.bucket_id = 'death-evidence' and o.name = v_object) then
    v_why := 'copy_missing';
  elsif exists (select 1 from public.death_evidence_object_removals r where r.evidence_object = v_object) then
    v_why := 'copy_claimed';                      -- claimed for removal: never bound (defensive; see the sweep)
  end if;

  if v_why is null then
    -- Serialized against replace_vault_document, which updates this row.
    select d.file_version, d.storage_path into v_doc from public.documents d where d.id = s.document_id for update;
    if v_doc.file_version is distinct from s.file_version or v_doc.storage_path is distinct from s.source_path then
      v_why := 'file_changed';
    end if;
  end if;
  if v_why is null then
    select c.status, c.estate_id into v_case from public.death_verification_cases c where c.id = s.case_id for share;
    if v_case.status is distinct from 'open' then
      v_why := 'case_not_open';
    elsif not public.is_estate_executor(v_case.estate_id, s.submitted_by) then
      v_why := 'not_authorized';
    end if;
  end if;

  if v_why is not null then
    update public.death_evidence_submissions
       set state = 'refused', refusal = v_why, completed_at = clock_timestamp() where id = s.id;
    return query select v_why, null::uuid; return;
  end if;

  insert into public.death_verification_evidence
    (case_id, estate_id, document_id, submitted_by, file_version, evidence_object, evidence_sha256,
     evidence_size_bytes, evidence_mime_type, submission_id)
  values (s.case_id, s.estate_id, s.document_id, s.submitted_by, s.file_version, v_object, p_sha256,
          p_size_bytes, s.mime_type, s.id)
  on conflict (case_id, document_id, file_version) do nothing
  returning id into v_id;

  if v_id is null then
    -- Another attempt for the same revision committed first. Its receipt is THE receipt; this attempt's
    -- copy is surplus and the API removes it.
    select e.id into v_id from public.death_verification_evidence e
     where e.case_id = s.case_id and e.document_id = s.document_id and e.file_version = s.file_version;
    update public.death_evidence_submissions
       set state = 'joined', evidence_id = v_id, completed_at = clock_timestamp() where id = s.id;
    return query select 'joined'::text, v_id; return;
  end if;

  update public.death_evidence_submissions
     set state = 'bound', evidence_id = v_id, completed_at = clock_timestamp() where id = s.id;
  insert into public.audit_logs (actor_id, estate_id, action, target_table, target_id, metadata, source)
  values (s.submitted_by, s.estate_id, 'death_case.evidence_attached', 'death_verification_evidence', v_id,
          jsonb_build_object('case_id', s.case_id, 'evidence_id', v_id, 'document_id', s.document_id,
                             'file_version', s.file_version, 'content_sha256', p_sha256,
                             'size_bytes', p_size_bytes, 'submission_id', s.id),
          'server');
  return query select 'bound'::text, v_id;
end $function$;
revoke execute on function public.complete_death_evidence_submission(uuid, text, text, bigint) from public, anon, authenticated;
grant  execute on function public.complete_death_evidence_submission(uuid, text, text, bigint) to service_role;

-- ── abandon_death_evidence_submission(submission, reason)                       [service_role] ──
-- ATTESTING. The API could not read or copy the bytes; the attempt is closed with that reason.
create or replace function public.abandon_death_evidence_submission(p_submission uuid, p_reason text)
 returns boolean
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
begin
  update public.death_evidence_submissions
     set state = 'refused', refusal = left(coalesce(p_reason, 'unreadable'), 40), completed_at = clock_timestamp()
   where id = p_submission and state = 'pending';
  return found;
end $function$;
revoke execute on function public.abandon_death_evidence_submission(uuid, text) from public, anon, authenticated;
grant  execute on function public.abandon_death_evidence_submission(uuid, text) to service_role;

-- ── attach_death_verification_evidence(case, document) — the revision-blind form, retired ─────────
-- It cannot say which bytes were meant, so it can no longer create a receipt. Same gates as before, so
-- a refused caller learns nothing new; an authorized one is told to update.
create or replace function public.attach_death_verification_evidence(p_case uuid, p_document uuid)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform public.death_evidence_gate(p_case, p_document);
  raise exception 'client_update_required' using errcode = 'P0001';
end $function$;
revoke execute on function public.attach_death_verification_evidence(uuid, uuid) from public, anon;
grant  execute on function public.attach_death_verification_evidence(uuid, uuid) to authenticated;

-- ── death_evidence_attach_contract() → text                                  [authenticated] ──
-- 'one_receipt_per_request_revision' only while the identity index exists, is unique and valid, and
-- covers exactly (case_id, document_id, file_version), and the binding guard is in place. Anything else:
-- 'unconfirmed'. It never answers the retired 'one_receipt_per_request_document'.
create or replace function public.death_evidence_attach_contract()
 returns text
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  select case when exists (
    select 1
      from pg_catalog.pg_index i
      join pg_catalog.pg_class ix on ix.oid = i.indexrelid
     where i.indrelid = 'public.death_verification_evidence'::regclass
       and ix.relname = 'death_verification_evidence_case_revision_key'
       and i.indisunique and i.indisvalid and i.indpred is null and i.indexprs is null
       and (select array_agg(a.attname::text order by k.ord)
              from unnest(i.indkey::int2[]) with ordinality k(attnum, ord)
              join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum)
           = array['case_id', 'document_id', 'file_version'])
    and exists (select 1 from pg_catalog.pg_trigger t
                 where t.tgrelid = 'public.death_verification_evidence'::regclass
                   and t.tgname = 'death_verification_evidence_must_bind' and t.tgenabled <> 'D')
  then 'one_receipt_per_request_revision' else 'unconfirmed' end
$function$;
revoke execute on function public.death_evidence_attach_contract() from public, anon;
grant  execute on function public.death_evidence_attach_contract() to authenticated;

-- ── list_death_verification_evidence(case) — 0074's reader, plus the revision ───────────────────
-- Unchanged except one key: `file_version`, disclosed under exactly the rule that discloses `doc_id`
-- (NULL for an unbound historical receipt). Still no review outcome, reviewer or note.
create or replace function public.list_death_verification_evidence(p_case uuid)
 returns jsonb
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid    uuid := auth.uid();
  v_estate uuid;
  v_status text;
  v_items  jsonb;
begin
  if v_uid is null then
    raise exception 'auth_required' using errcode = '42501';
  end if;
  select c.estate_id, c.status into v_estate, v_status
    from public.death_verification_cases c
   where c.id = p_case;
  if v_estate is null or not public.is_estate_executor(v_estate, v_uid) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(x.item order by x.submitted_at, x.id), '[]'::jsonb) into v_items
    from (
      select e.id, e.submitted_at,
             jsonb_build_object(
               'evidence_id', e.id,
               'doc_id', case when s.shown in ('row', 'title') then e.document_id else null end,
               'file_version', case when s.shown in ('row', 'title') then e.file_version else null end,
               'title', case when s.shown = 'title' then d.title else null end,
               'submitted_at', e.submitted_at,
               'submitted_by_me', e.submitted_by = v_uid) as item
        from public.death_verification_evidence e
        left join public.documents d on d.id = e.document_id
        cross join lateral (select public.vault_document_disclosure(e.document_id) as shown) s
       where e.case_id = p_case
    ) x;
  return jsonb_build_object('case_state', v_status, 'evidence', v_items);
end;
$function$;
revoke execute on function public.list_death_verification_evidence(uuid) from public, anon, service_role;
grant  execute on function public.list_death_verification_evidence(uuid) to authenticated;

-- ── admin_authorize_death_evidence_file(evidence)                        [admin, AAL2 + fresh] ──
-- Runs as the reviewer. Resolves the bound copy of THIS receipt only — never a Vault path, never any
-- other object — and records the open attempt. An unbound receipt has nothing to open.
create or replace function public.admin_authorize_death_evidence_file(p_evidence uuid)
 returns table (open_id uuid, evidence_object text, evidence_sha256 text, evidence_size_bytes bigint,
                evidence_mime_type text, max_upload_bytes bigint)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  e     public.death_verification_evidence%rowtype;
  v_id  uuid;
  v_max bigint;
begin
  perform public.admin_require_gate();
  select * into e from public.death_verification_evidence where id = p_evidence;
  if not found then
    raise exception 'evidence_not_found' using errcode = 'P0002';
  end if;
  if e.evidence_object is null then
    raise exception 'evidence_file_unbound' using errcode = 'P0001';
  end if;
  select up.max_upload_bytes into v_max from public.upload_policy up where up.id = 1;
  insert into public.death_evidence_file_opens (evidence_id, case_id, estate_id, opened_by)
  values (e.id, e.case_id, e.estate_id, auth.uid())
  returning id into v_id;
  return query select v_id, e.evidence_object, e.evidence_sha256, e.evidence_size_bytes, e.evidence_mime_type, v_max;
end $function$;
revoke execute on function public.admin_authorize_death_evidence_file(uuid) from public, anon, service_role;
grant  execute on function public.admin_authorize_death_evidence_file(uuid) to authenticated;

-- ── complete_death_evidence_file_open(open, observed_sha256, observed_size)     [service_role] ──
-- ATTESTING. The outcome is DERIVED here from what the API observed against what the receipt bound —
-- the API does not get to say "verified". No digest and no size = the bytes could not be retrieved
-- ('missing'); a size but no digest = an object was there but could not be hashed whole, e.g. larger
-- than the ceiling ('mismatch').
create or replace function public.complete_death_evidence_file_open(
  p_open uuid, p_observed_sha256 text, p_observed_size bigint)
 returns text
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  o         public.death_evidence_file_opens%rowtype;
  e         public.death_verification_evidence%rowtype;
  v_outcome text;
begin
  select * into o from public.death_evidence_file_opens where id = p_open for update;
  if not found or o.completed_at is not null or o.expires_at <= clock_timestamp() then
    return 'invalid';
  end if;
  select * into e from public.death_verification_evidence where id = o.evidence_id;
  if p_observed_sha256 is null and p_observed_size is null then
    v_outcome := 'missing';
  elsif p_observed_sha256 is null then
    v_outcome := 'mismatch';
  elsif p_observed_sha256 = e.evidence_sha256 and p_observed_size is not distinct from e.evidence_size_bytes then
    v_outcome := 'verified';
  else
    v_outcome := 'mismatch';
  end if;
  update public.death_evidence_file_opens
     set outcome = v_outcome, observed_sha256 = p_observed_sha256, observed_size_bytes = p_observed_size,
         completed_at = clock_timestamp()
   where id = o.id;
  insert into public.audit_logs (actor_id, estate_id, action, target_table, target_id, metadata, source)
  values (o.opened_by, o.estate_id,
          case when v_outcome = 'verified' then 'death_case.evidence_file_opened'
               else 'death_case.evidence_file_check_failed' end,
          'death_verification_evidence', o.evidence_id,
          jsonb_build_object('severity', case when v_outcome = 'verified' then 'medium' else 'high' end,
                             'case_id', o.case_id, 'evidence_id', o.evidence_id, 'open_id', o.id,
                             'outcome', v_outcome, 'file_version', e.file_version),
          'admin');
  return v_outcome;
end $function$;
revoke execute on function public.complete_death_evidence_file_open(uuid, text, bigint) from public, anon, authenticated;
grant  execute on function public.complete_death_evidence_file_open(uuid, text, bigint) to service_role;

-- ── death_evidence_verified_by(evidence, reviewer) → boolean                         [INTERNAL] ──
-- THE acceptance precondition about the bytes. True only when this reviewer has a VERIFIED open of this
-- receipt that completed AFTER every failed check of it (by anyone). So:
--   · another reviewer's open never counts for you;
--   · a verified open of yours from BEFORE a failed check does not count: after any mismatch or missing
--     result, the deciding reviewer must successfully reopen this exact receipt;
--   · a failure after your verified open withdraws it.
-- Implies the latest completed check is 'verified'. Reads committed rows only; called under the receipt's
-- row lock by admin_review_death_evidence.
create or replace function public.death_evidence_verified_by(p_evidence uuid, p_reviewer uuid)
 returns boolean
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  select p_reviewer is not null and exists (
    select 1 from public.death_evidence_file_opens o
     where o.evidence_id = p_evidence and o.opened_by = p_reviewer and o.outcome = 'verified'
       and o.completed_at > coalesce((select max(f.completed_at) from public.death_evidence_file_opens f
                                       where f.evidence_id = p_evidence and f.outcome in ('mismatch', 'missing')),
                                     '-infinity'::timestamptz));
$function$;
revoke execute on function public.death_evidence_verified_by(uuid, uuid) from public, anon, authenticated, service_role;

-- ── admin_death_evidence_files(case) → jsonb                             [admin, AAL2 + fresh] ──
-- The file facts per receipt, for the case screen. Separate from admin_get_death_verification_case so
-- the existing console's decoder is untouched.
create or replace function public.admin_death_evidence_files(p_case uuid)
 returns jsonb
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid;
begin
  perform public.admin_require_gate();
  v_uid := auth.uid();
  if not exists (select 1 from public.death_verification_cases c where c.id = p_case) then
    raise exception 'case_not_found' using errcode = 'P0002';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'evidence_id', e.id,
             'bound', e.evidence_object is not null,
             'file_version', e.file_version,
             'size_bytes', e.evidence_size_bytes,
             'mime_type', e.evidence_mime_type,
             'sha256', e.evidence_sha256,
             'last_check', (select jsonb_build_object('outcome', o.outcome, 'at', o.completed_at)
                              from public.death_evidence_file_opens o
                             where o.evidence_id = e.id and o.completed_at is not null
                             order by o.completed_at desc, o.id desc limit 1),
             -- The acceptance precondition, exactly as admin_review_death_evidence applies it.
             'opened_verified_by_me', public.death_evidence_verified_by(e.id, v_uid))
           order by e.submitted_at, e.id)
      from public.death_verification_evidence e where e.case_id = p_case), '[]'::jsonb);
end $function$;
revoke execute on function public.admin_death_evidence_files(uuid) from public, anon, service_role;
grant  execute on function public.admin_death_evidence_files(uuid) to authenticated;

-- ── admin_review_death_evidence — acceptance now requires the verified bytes ──────────────────────
-- Unchanged: the gate, the vocabulary, the idempotent replay, the one-way move out of 'received', the
-- audit. New, for 'reviewed_accepted' only: the receipt must be bound, and THIS reviewer must hold a
-- verified open of it newer than every failed check (death_evidence_verified_by). Rejecting needs none of
-- that. An outcome already recorded is never touched — a later failed check does not reopen it.
create or replace function public.admin_review_death_evidence(
  p_evidence uuid,
  p_outcome  text,
  p_note     text default null
)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid     uuid;
  v_case    uuid;
  v_estate  uuid;
  v_status  text;
  v_object  text;
begin
  perform public.admin_require_gate();
  v_uid := auth.uid();

  if p_outcome not in ('reviewed_accepted', 'reviewed_rejected') then
    raise exception 'invalid_review_outcome' using errcode = 'P0001';
  end if;

  select e.case_id, e.estate_id, e.review_status, e.evidence_object
    into v_case, v_estate, v_status, v_object
    from public.death_verification_evidence e
   where e.id = p_evidence
   for update;
  if v_case is null then
    raise exception 'evidence_not_found' using errcode = 'P0002';
  end if;

  if v_status = p_outcome then
    return v_status; -- idempotent replay: no re-stamp, no re-audit
  end if;
  if v_status <> 'received' then
    raise exception 'evidence_already_reviewed' using errcode = 'P0001';
  end if;

  if p_outcome = 'reviewed_accepted' then
    if v_object is null then
      raise exception 'evidence_file_unbound' using errcode = 'P0001';
    end if;
    if not public.death_evidence_verified_by(p_evidence, v_uid) then
      raise exception 'evidence_file_not_verified' using errcode = 'P0001';
    end if;
  end if;

  update public.death_verification_evidence
     set review_status = p_outcome, reviewed_by = v_uid, reviewed_at = now(), review_note = p_note
   where id = p_evidence;

  insert into public.audit_logs (actor_id, estate_id, action, target_table, target_id, metadata, source)
  values (v_uid, v_estate, 'death_case.evidence_reviewed', 'death_verification_evidence', p_evidence,
          jsonb_build_object('severity', 'high', 'case_id', v_case,
                            'evidence_id', p_evidence, 'outcome', p_outcome),
          'admin');
  return p_outcome;
end $function$;
revoke execute on function public.admin_review_death_evidence(uuid, text, text) from public, anon;
grant  execute on function public.admin_review_death_evidence(uuid, text, text) to authenticated;

-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- STORAGE LIFECYCLE OF EVIDENCE COPIES
--
-- ★ RETENTION IS UNCHANGED: a bound copy is kept for as long as its receipt exists. Nothing here
--   schedules, ages out or drains anything. Removal happens only when an administrator asks for it,
--   through one of two doors, and only for objects that can never be (or can no longer be) a receipt's
--   bytes:
--     · claim_death_evidence_orphans — copies no receipt points at: an attempt that never completed
--       (the API died between writing the copy and binding it), a refused or joined attempt whose copy
--       the API failed to remove, or a stray object with no attempt at all.
--     · begin/finish_death_evidence_case_purge — every copy of ONE case that is no longer open, before
--       the case itself is deleted.
-- ★ THE 0070 DISCIPLINE, FOR THE OTHER BUCKET. Claim first (a row in death_evidence_object_removals,
--   under the object's lock), then a service-only gate that re-checks under the same lock and answers
--   removable / not, then the storage remove, then a service-only record of the outcome. A claimed object
--   can never be bound (complete_death_evidence_submission refuses it), and an object a receipt points at
--   is never released except inside that receipt's own case purge.
-- ★ EXISTING PAUSES ARE OBEYED, NOT CHANGED. Pausing guarded deletion revokes the 0070 gate
--   (`authorize_storage_removal`) from service_role (docs/live-file-protection.md). While that gate is not
--   executable by service_role — or 0070 is absent — these doors claim nothing and release nothing
--   (`deletion_paused`). This file grants and revokes nothing on any 0070 object.
-- ★ A CASE CANNOT STRAND COPIES. Deleting a case (directly, or by its estate's cascade) is refused while
--   any object remains under its prefix in the evidence bucket, and deleting a bound receipt is refused
--   while its copy exists. The case purge removes them first, then deletes the case.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

create table if not exists public.death_evidence_object_removals (
  evidence_object text primary key,
  reason          text not null check (reason in ('unfinished_submission', 'abandoned_copy', 'unreferenced', 'case_purge')),
  case_id         uuid,                          -- no foreign key: this record outlives the case
  submission_id   uuid,
  claimed_by      uuid not null,
  claimed_at      timestamptz not null default clock_timestamp(),
  status          text not null default 'pending' check (status in ('pending', 'removed', 'failed')),
  attempts        integer not null default 0,
  last_error      text,
  removed_at      timestamptz
);
alter table public.death_evidence_object_removals enable row level security;
revoke all on public.death_evidence_object_removals from public, anon, authenticated, service_role;

create table if not exists public.death_evidence_case_purges (
  case_id       uuid primary key,                -- no foreign key: this record outlives the case
  estate_id     uuid not null,
  requested_by  uuid not null,
  reason        text not null check (length(btrim(reason)) between 3 and 500),
  requested_at  timestamptz not null default clock_timestamp(),
  state         text not null default 'pending' check (state in ('pending', 'complete')),
  completed_at  timestamptz
);
alter table public.death_evidence_case_purges enable row level security;
revoke all on public.death_evidence_case_purges from public, anon, authenticated, service_role;

-- ── death_evidence_removal_paused() → boolean                                         [INTERNAL] ──
create or replace function public.death_evidence_removal_paused()
 returns boolean
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  -- CASE, not OR: SQL does not promise to evaluate OR's operands in order, and has_function_privilege on a
  -- signature that does not exist RAISES. With 0070 absent the privilege is never asked about.
  select case when to_regprocedure('public.authorize_storage_removal(text[])') is null then true
              else not has_function_privilege('service_role', to_regprocedure('public.authorize_storage_removal(text[])'), 'EXECUTE') end;
$function$;
revoke execute on function public.death_evidence_removal_paused() from public, anon, authenticated, service_role;

-- ── death_evidence_object_lock(name)                                                  [INTERNAL] ──
create or replace function public.death_evidence_object_lock(p_object text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform pg_advisory_xact_lock(hashtextextended('aw:death-evidence-bucket:' || coalesce(p_object, ''), 0));
end $function$;
revoke execute on function public.death_evidence_object_lock(text) from public, anon, authenticated, service_role;

-- ── claim_death_evidence_orphans(grace_minutes, max) → (evidence_object, reason)  [admin, AAL2] ──
-- The only way an unbound copy is ever selected for removal. Three kinds, all older than the grace:
--   unfinished_submission  an attempt still 'pending' past its expiry. It is CLOSED here ('expired'),
--                          under its row lock and with SKIP LOCKED, so an attempt that is completing
--                          right now is left alone, and one closed here can never complete afterwards.
--   abandoned_copy         a 'refused' / 'joined' / 'expired' attempt whose copy is still stored.
--   unreferenced           an object under cases/ with no attempt and no receipt at all.
-- An object any receipt points at is never selected. Returns every claim not yet removed (retries).
create or replace function public.claim_death_evidence_orphans(p_grace_minutes integer default 60, p_max integer default 100)
 returns table (evidence_object text, reason text)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid   uuid;
  v_grace interval := make_interval(mins => greatest(coalesce(p_grace_minutes, 60), 0));
  v_max   integer  := least(greatest(coalesce(p_max, 100), 1), 100);
  s        record;
  v_obj    text;
  v_sub    uuid;
  v_case   uuid;
  v_reason text;
  v_n      integer := 0;
begin
  perform public.admin_require_gate();
  v_uid := auth.uid();
  if public.death_evidence_removal_paused() then
    raise exception 'deletion_paused' using errcode = 'P0001';
  end if;

  -- 1 · unfinished attempts: close them first, so they can never bind.
  for s in
    select x.id, x.case_id from public.death_evidence_submissions x
     where x.state = 'pending' and x.expires_at < clock_timestamp() - v_grace
     order by x.created_at limit v_max
     for update skip locked
  loop
    update public.death_evidence_submissions
       set state = 'expired', refusal = 'unfinished', completed_at = clock_timestamp() where id = s.id;
  end loop;

  -- 2 · copies of attempts that are finished but not bound, and objects with no attempt at all.
  for v_obj, v_sub, v_case, v_reason in
    select o.name, sub.id, sub.case_id,
           case when sub.id is null then 'unreferenced'
                when sub.refusal = 'unfinished' then 'unfinished_submission'
                else 'abandoned_copy' end
      from storage.objects o
      left join public.death_evidence_submissions sub on o.name = format('cases/%s/%s', sub.case_id, sub.id)
     where o.bucket_id = 'death-evidence'
       and o.created_at < clock_timestamp() - v_grace
       and not exists (select 1 from public.death_verification_evidence e where e.evidence_object = o.name)
       and (sub.id is null or sub.state in ('refused', 'joined', 'expired'))
       and not exists (select 1 from public.death_evidence_object_removals r where r.evidence_object = o.name)
     order by o.name limit v_max
  loop
    perform public.death_evidence_object_lock(v_obj);
    -- Re-check under the lock: bound since it was listed → not an orphan.
    continue when exists (select 1 from public.death_verification_evidence e where e.evidence_object = v_obj);
    insert into public.death_evidence_object_removals (evidence_object, reason, case_id, submission_id, claimed_by)
    values (v_obj, v_reason, v_case, v_sub, v_uid)
    on conflict on constraint death_evidence_object_removals_pkey do nothing;
    v_n := v_n + 1;
  end loop;

  if v_n > 0 then
    insert into public.audit_logs (actor_id, estate_id, action, target_table, target_id, metadata, source)
    values (v_uid, null, 'death_case.evidence_orphans_claimed', 'death_evidence_object_removals', null,
            jsonb_build_object('severity', 'medium', 'claimed', v_n, 'grace_minutes', extract(epoch from v_grace) / 60),
            'admin');
  end if;
  return query
    select r.evidence_object, r.reason from public.death_evidence_object_removals r
     where r.status <> 'removed' and r.reason <> 'case_purge'
     order by r.evidence_object limit v_max;
end $function$;
revoke execute on function public.claim_death_evidence_orphans(integer, integer) from public, anon, service_role;
grant  execute on function public.claim_death_evidence_orphans(integer, integer) to authenticated;

-- ── authorize_death_evidence_removal(objects) → (evidence_object, removable, reason)  [service_role] ──
-- THE gate in front of the remover, for this bucket. removable only when, under the object's lock:
--   the removal door is not paused · the object is claimed and not yet removed · no attempt that could
--   still bind it is pending and unexpired · and no receipt points at it — unless the claim is that
--   receipt's own case purge.
create or replace function public.authorize_death_evidence_removal(p_objects text[])
 returns table (evidence_object text, removable boolean, reason text)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_obj    text;
  r        public.death_evidence_object_removals%rowtype;
  v_paused boolean := public.death_evidence_removal_paused();
begin
  for v_obj in select distinct o from unnest(coalesce(p_objects, '{}'::text[])) t(o) where o is not null and o <> '' order by o loop
    evidence_object := v_obj;
    if v_paused then
      removable := false; reason := 'paused'; return next; continue;
    end if;
    perform public.death_evidence_object_lock(v_obj);
    select * into r from public.death_evidence_object_removals x where x.evidence_object = v_obj;
    if not found or r.status = 'removed' then
      removable := false; reason := 'not_claimed';
    elsif exists (select 1 from public.death_evidence_submissions sub
                   where format('cases/%s/%s', sub.case_id, sub.id) = v_obj
                     and sub.state = 'pending' and sub.expires_at > clock_timestamp()) then
      removable := false; reason := 'in_flight';
    elsif exists (select 1 from public.death_verification_evidence e where e.evidence_object = v_obj)
          and not (r.reason = 'case_purge' and exists (
                     select 1 from public.death_verification_evidence e
                       join public.death_evidence_case_purges p on p.case_id = e.case_id and p.state = 'pending'
                      where e.evidence_object = v_obj and e.case_id = r.case_id)) then
      removable := false; reason := 'live';
    else
      removable := true; reason := null;
    end if;
    return next;
  end loop;
end $function$;
revoke execute on function public.authorize_death_evidence_removal(text[]) from public, anon, authenticated;
grant  execute on function public.authorize_death_evidence_removal(text[]) to service_role;

-- ── record_death_evidence_removal(object, removed, error) → text                   [service_role] ──
-- ATTESTING. 'removed' is recorded only if the object is really gone from storage.objects.
create or replace function public.record_death_evidence_removal(p_object text, p_removed boolean, p_error text default null)
 returns text
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  r public.death_evidence_object_removals%rowtype;
begin
  perform public.death_evidence_object_lock(p_object);
  select * into r from public.death_evidence_object_removals x where x.evidence_object = p_object for update;
  if not found then
    return 'not_claimed';
  end if;
  if r.status = 'removed' then
    return 'already_removed';
  end if;
  if p_removed and not exists (select 1 from storage.objects o where o.bucket_id = 'death-evidence' and o.name = p_object) then
    update public.death_evidence_object_removals
       set status = 'removed', attempts = attempts + 1, removed_at = clock_timestamp(), last_error = null
     where evidence_object = p_object;
    return 'recorded';
  end if;
  update public.death_evidence_object_removals
     set status = 'failed', attempts = attempts + 1,
         last_error = left(coalesce(p_error, case when p_removed then 'still_present' else 'remove_failed' end), 120)
   where evidence_object = p_object;
  return 'failed';
end $function$;
revoke execute on function public.record_death_evidence_removal(text, boolean, text) from public, anon, authenticated;
grant  execute on function public.record_death_evidence_removal(text, boolean, text) to service_role;

-- ── begin_death_evidence_case_purge(case, reason) → (evidence_object)             [admin, AAL2] ──
-- Claims EVERY object under the case's prefix (bound copies and leftovers alike) for removal, so the
-- case can then be deleted without stranding anything. Refused for an OPEN request. Idempotent: a
-- retry returns whatever is not yet removed.
create or replace function public.begin_death_evidence_case_purge(p_case uuid, p_reason text)
 returns table (evidence_object text)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid    uuid;
  v_status text;
  v_estate uuid;
  v_obj    text;
begin
  perform public.admin_require_gate();
  v_uid := auth.uid();
  if public.death_evidence_removal_paused() then
    raise exception 'deletion_paused' using errcode = 'P0001';
  end if;
  select c.status, c.estate_id into v_status, v_estate from public.death_verification_cases c where c.id = p_case for update;
  if v_status is null then
    raise exception 'case_not_found' using errcode = 'P0002';
  end if;
  if v_status = 'open' then
    raise exception 'case_still_open' using errcode = 'P0001';
  end if;
  if p_reason is null or length(btrim(p_reason)) < 3 then
    raise exception 'purge_reason_required' using errcode = 'P0001';
  end if;
  -- A closed case can never bind another copy (complete refuses `case_not_open` under this same row
  -- lock), so its pending attempts are closed now rather than left looking in flight until they expire.
  -- SKIP LOCKED: an attempt mid-complete is waiting on this case row and will refuse itself.
  update public.death_evidence_submissions
     set state = 'refused', refusal = 'case_not_open', completed_at = clock_timestamp()
   where id in (select s.id from public.death_evidence_submissions s
                 where s.case_id = p_case and s.state = 'pending' for update skip locked);
  insert into public.death_evidence_case_purges (case_id, estate_id, requested_by, reason)
  values (p_case, v_estate, v_uid, btrim(p_reason))
  on conflict (case_id) do nothing;
  for v_obj in
    select o.name from storage.objects o
     where o.bucket_id = 'death-evidence' and o.name like format('cases/%s/%%', p_case)
     order by o.name
  loop
    perform public.death_evidence_object_lock(v_obj);
    insert into public.death_evidence_object_removals (evidence_object, reason, case_id, claimed_by)
    values (v_obj, 'case_purge', p_case, v_uid)
    on conflict on constraint death_evidence_object_removals_pkey
      do update set reason = 'case_purge', case_id = excluded.case_id
      where public.death_evidence_object_removals.status <> 'removed';
  end loop;
  insert into public.audit_logs (actor_id, estate_id, action, target_table, target_id, metadata, source)
  values (v_uid, v_estate, 'death_case.evidence_purge_requested', 'death_verification_cases', p_case,
          jsonb_build_object('severity', 'high', 'case_id', p_case), 'admin');
  return query
    select r.evidence_object from public.death_evidence_object_removals r
     where r.case_id = p_case and r.reason = 'case_purge' and r.status <> 'removed'
     order by r.evidence_object;
end $function$;
revoke execute on function public.begin_death_evidence_case_purge(uuid, text) from public, anon, service_role;
grant  execute on function public.begin_death_evidence_case_purge(uuid, text) to authenticated;

-- ── finish_death_evidence_case_purge(case) → text                                  [admin, AAL2] ──
-- Completes the purge ONLY when nothing remains under the case's prefix in the evidence bucket; otherwise
-- refuses (`evidence_copies_remain`) and changes nothing, and a retry resumes. It does NOT delete the
-- case or its receipts: how long a decided case is kept is retention policy, which 0079 does not change
-- (and a decided case is held by estate_lifecycle.updated_case_id anyway). What it guarantees is the
-- other direction: once complete, deleting the case — by whatever process retention later decides —
-- strands nothing, and the copies guard no longer stands in its way. Idempotent once complete.
create or replace function public.finish_death_evidence_case_purge(p_case uuid)
 returns text
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid    uuid;
  v_estate uuid;
  v_state  text;
begin
  perform public.admin_require_gate();
  v_uid := auth.uid();
  select p.estate_id, p.state into v_estate, v_state from public.death_evidence_case_purges p where p.case_id = p_case for update;
  if v_estate is null then
    raise exception 'purge_not_started' using errcode = 'P0001';
  end if;
  if v_state = 'complete' then
    return 'copies_removed';                      -- replay: no re-stamp, no second audit event
  end if;
  if exists (select 1 from storage.objects o where o.bucket_id = 'death-evidence' and o.name like format('cases/%s/%%', p_case)) then
    raise exception 'evidence_copies_remain' using errcode = 'P0001';
  end if;
  update public.death_evidence_case_purges set state = 'complete', completed_at = clock_timestamp() where case_id = p_case;
  insert into public.audit_logs (actor_id, estate_id, action, target_table, target_id, metadata, source)
  values (v_uid, v_estate, 'death_case.evidence_purge_completed', 'death_verification_cases', p_case,
          jsonb_build_object('severity', 'high', 'case_id', p_case), 'admin');
  return 'copies_removed';
end $function$;
revoke execute on function public.finish_death_evidence_case_purge(uuid) from public, anon, service_role;
grant  execute on function public.finish_death_evidence_case_purge(uuid) to authenticated;

-- ── Deletion guards: a case or a bound receipt cannot be deleted while its bytes are stored ─────────
create or replace function public.death_evidence_copies_guard()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if tg_table_name = 'death_verification_cases' then
    if exists (select 1 from storage.objects o where o.bucket_id = 'death-evidence' and o.name like format('cases/%s/%%', old.id)) then
      raise exception 'evidence_copies_remain' using errcode = 'P0001',
        detail = 'Remove this case''s evidence copies first (begin/finish_death_evidence_case_purge).';
    end if;
  elsif old.evidence_object is not null
        and exists (select 1 from storage.objects o where o.bucket_id = 'death-evidence' and o.name = old.evidence_object) then
    raise exception 'evidence_copies_remain' using errcode = 'P0001';
  end if;
  return old;
end $function$;
revoke execute on function public.death_evidence_copies_guard() from public, anon, authenticated, service_role;
drop trigger if exists death_verification_cases_copies_guard on public.death_verification_cases;
create trigger death_verification_cases_copies_guard
  before delete on public.death_verification_cases
  for each row execute function public.death_evidence_copies_guard();
drop trigger if exists death_verification_evidence_copies_guard on public.death_verification_evidence;
create trigger death_verification_evidence_copies_guard
  before delete on public.death_verification_evidence
  for each row execute function public.death_evidence_copies_guard();
