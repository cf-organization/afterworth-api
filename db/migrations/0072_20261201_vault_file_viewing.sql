-- 0072_20261201_vault_file_viewing.sql
-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- OPENING A VAULT FILE — the owner's separate, per-person, per-document choice.
--
-- ★ THE RULE (approved for design 2026-11-27, mobile docs/open-product-decisions.md; Option B).
--   Sharing a document shares information ABOUT it. Opening the file is a second, default-off choice:
--   "Allow <person> to view this file", for one person and one document, on top of a currently
--   released, DOCUMENT-SPECIFIC `full_detail` grant within the sensitivity ceiling.
--     · estate-wide access, a lower tier and any existing grant never enable it;
--     · a replaced file needs fresh approval (the approval names a file version AND the bytes);
--     · a loss of eligibility ENDS the approval for good — it does not come back when eligibility does;
--     · an edit that never changes eligibility ends nothing;
--     · turning it off changes only file viewing;
--     · every open is authorized at request time, and recorded.
--
-- ★ WHAT THE OWNER'S CONFIRMATION IS BOUND TO (review correction, 2026-12-01). Six things: the estate,
--   the document, the person, the grant, the file version, and the SHA-256 the server computed over
--   the stored bytes. Ownership and all five identities are asked again AFTER the estate lock is held
--   (`file_view_check_binding`); a grant re-bound while the confirmation was open is refused, never
--   quietly approved for somebody else.
-- ★ WHAT A RELEASE REQUIRES. `release_document_file_open` is the last look before a verified buffer is
--   sent: the SAME live approval the attempt was authorized under, the same file version, and a digest
--   equal to the approval's. A newer approval (Turn off, then Allow again) does not release an older
--   pending open. Bytes that differ from the approved digest END that approval and are audited.
-- ★ FOUR AUDIT EVENTS, NEVER ONE. `document.file_view_approval_read` (the server read the file to
--   establish a digest for an approval), `document.file_open_attempted` (the checks passed; a read is
--   about to happen), `document.file_open_released` (a verified response was let go), and
--   `document.file_open_content_mismatch`. An attempt without a release is an open that sent nothing.
--
-- ★ WHY TABLE TRIGGERS AND NOT ONLY ROUTINES. Eligibility is a function of three tables — a grant row,
--   a document row and the estate lifecycle row. The estate owner may UPDATE `access_grants` directly
--   (RLS + table privilege), so a rule written only inside the grant routines would be bypassed by an
--   ordinary table write. The ending rule is attached to the tables.
--
-- ★ CONCURRENCY, AS MEASURED LOCALLY (two connections, both writer orders). Allow and every ending rule
--   take the same per-estate advisory lock, then read with a fresh statement snapshot. That is correct
--   at READ COMMITTED only: at a higher isolation level the waiter keeps its pre-wait snapshot and a
--   stale approval survives a committed loss. So a transaction that is not READ COMMITTED is REFUSED at
--   the lock step — its write aborts and existing approvals stay as they were. No row locks are taken in
--   Allow (they deadlock against a direct table update).
--
-- ★ A LATER CHANGE TO AN ELIGIBILITY RULE (document_grantable, release_condition_satisfied,
--   estate_lifecycle_state, file_view_eligible) must, in the same transaction: take the rules lock
--   EXCLUSIVELY (`pg_advisory_xact_lock(hashtextextended('aw:file-view:rules', 0))`), install the new
--   rule, then end every approval that is no longer eligible. A migration that cannot do that is blocked.
--
-- ★ MUTATION SURFACE. One column (documents.file_version, default 1 — existing rows become version 1).
--   One table (document_file_view_approvals; no client access). Five triggers: one BEFORE and one AFTER
--   on documents, one AFTER on access_grants (document-scoped rows only), one AFTER on estate_lifecycle,
--   one guard on the new table. Seventeen routines. No existing routine, policy, grant or row is changed;
--   `replace_vault_document` is NOT re-created — the version is bumped by the table.
--
-- ★ THE STORAGE READ POLICY IS UNCHANGED. A grantee stays refused at storage. The API endpoint that
--   calls `authorize_document_file_open` is the only door.
--
-- ★ INDEPENDENT OF 0070. Neither reads nor changes anything 0070 adds, and applies with or without it.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

do $guard$
declare v_missing text;
begin
  select string_agg(need.fn, ', ' order by need.fn) into v_missing
    from (values ('document_grantable'), ('release_condition_satisfied'), ('estate_lifecycle_state'),
                 ('is_estate_owner'), ('write_audit')) as need(fn)
   where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                      where n.nspname = 'public' and p.proname = need.fn);
  if v_missing is not null then
    raise exception '0072_prerequisite_missing: % must exist before 0072. Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
  select string_agg(need.t, ', ' order by need.t) into v_missing
    from (values ('documents'), ('access_grants'), ('estate_lifecycle'), ('estates'), ('upload_policy')) as need(t)
   where to_regclass('public.' || need.t) is null;
  if v_missing is not null then
    raise exception '0072_prerequisite_missing: table(s) % must exist before 0072. Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
end
$guard$;

-- ── documents.file_version ──────────────────────────────────────────────────────────────────────
-- 1 at creation, +1 each time the stored object changes. A storage path is not a safe stand-in: a
-- later replacement could reuse an earlier path. Maintained by the table, never by a caller.
alter table public.documents add column if not exists file_version integer not null default 1;
do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'documents_file_version_positive') then
    alter table public.documents add constraint documents_file_version_positive check (file_version >= 1);
  end if;
end $c$;
comment on column public.documents.file_version is
  'Which stored file this document currently holds (migration 0072): 1 at creation, +1 whenever '
  'storage_path changes. Set only by the documents_file_version trigger; a value supplied by a caller '
  'is ignored. A file-view approval names the version it was given for.';

create or replace function public.documents_file_version()
 returns trigger
 language plpgsql
 set search_path to 'public'
as $function$
begin
  if new.storage_path is distinct from old.storage_path then
    new.file_version := old.file_version + 1;
  else
    new.file_version := old.file_version;          -- never settable by hand
  end if;
  return new;
end;
$function$;
revoke execute on function public.documents_file_version() from public, anon, authenticated, service_role;

drop trigger if exists documents_file_version on public.documents;
create trigger documents_file_version
  before update on public.documents
  for each row execute function public.documents_file_version();

-- ── document_file_view_approvals ────────────────────────────────────────────────────────────────
create table if not exists public.document_file_view_approvals (
  id                  uuid        not null default gen_random_uuid(),
  estate_id           uuid        not null references public.estates(id)       on delete cascade,
  document_id         uuid        not null references public.documents(id)     on delete cascade,
  grantee_user_id     uuid        not null,
  grant_id            uuid        not null references public.access_grants(id) on delete cascade,
  file_version        integer     not null,
  content_sha256      text        not null,
  approved_by_user_id uuid        not null,
  approved_at         timestamptz not null default clock_timestamp(),
  ended_at            timestamptz,
  ended_reason        text,
  constraint document_file_view_approvals_pkey primary key (id),
  constraint document_file_view_approvals_version_positive check (file_version >= 1),
  constraint document_file_view_approvals_digest_is_sha256 check (content_sha256 ~ '^[0-9a-f]{64}$'),
  constraint document_file_view_approvals_ended_pair check ((ended_at is null) = (ended_reason is null)),
  constraint document_file_view_approvals_reason check (
    ended_reason is null
    or ended_reason in ('owner_turned_off', 'eligibility_lost', 'file_replaced', 'binding_changed',
                        'content_mismatch'))
);
create unique index if not exists document_file_view_approvals_one_live
  on public.document_file_view_approvals (document_id, grantee_user_id) where ended_at is null;
create index if not exists document_file_view_approvals_estate_live
  on public.document_file_view_approvals (estate_id) where ended_at is null;
create index if not exists document_file_view_approvals_grant
  on public.document_file_view_approvals (grant_id);
alter table public.document_file_view_approvals enable row level security;      -- no policy: no client reads or writes it
revoke all on table public.document_file_view_approvals from public, anon, authenticated, service_role;
comment on table public.document_file_view_approvals is
  'The owner''s "Allow <person> to view this file" choices (migration 0072). One live row per person '
  'and document, naming the grant it was given against, the file version and the SHA-256 of the bytes '
  'approved. Ended — never deleted, never reinstated — when the owner turns it off, the file is '
  'replaced, the grant is re-bound, eligibility is lost, or the stored bytes are found to differ. Written only by the 0072 routines and '
  'triggers. No client access.';

-- An ended approval is final, and a live one can only be ended.
create or replace function public.document_file_view_approvals_guard()
 returns trigger
 language plpgsql
 set search_path to 'public'
as $function$
begin
  if old.ended_at is not null then
    raise exception 'file_view_approval_ended_is_final' using errcode = 'P0001';
  end if;
  if (new.id, new.estate_id, new.document_id, new.grantee_user_id, new.grant_id, new.file_version,
      new.content_sha256, new.approved_by_user_id, new.approved_at)
     is distinct from
     (old.id, old.estate_id, old.document_id, old.grantee_user_id, old.grant_id, old.file_version,
      old.content_sha256, old.approved_by_user_id, old.approved_at) then
    raise exception 'file_view_approval_immutable' using errcode = 'P0001';
  end if;
  return new;
end;
$function$;
revoke execute on function public.document_file_view_approvals_guard() from public, anon, authenticated, service_role;

drop trigger if exists document_file_view_approvals_guard on public.document_file_view_approvals;
create trigger document_file_view_approvals_guard
  before update on public.document_file_view_approvals
  for each row execute function public.document_file_view_approvals_guard();

-- ── file_view_take_locks(estate) ────────────────────────────────────────────────────────  [INTERNAL]
create or replace function public.file_view_take_locks(p_estate uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'file_view_isolation_unsupported'
      using errcode = '0A000',
            detail  = 'Changing what decides file viewing requires READ COMMITTED; this transaction is '
                      || current_setting('transaction_isolation') || '.';
  end if;
  perform pg_advisory_xact_lock_shared(hashtextextended('aw:file-view:rules', 0));
  perform pg_advisory_xact_lock(hashtextextended('aw:file-view:estate:' || coalesce(p_estate::text, ''), 0));
end;
$function$;
revoke execute on function public.file_view_take_locks(uuid) from public, anon, authenticated, service_role;

-- ── file_view_eligible(grant) → boolean ─────────────────────────────────────────────────  [INTERNAL]
-- THE one definition of "this grant could carry file viewing right now". VOLATILE plpgsql on purpose:
-- every call reads the CURRENT rows with a fresh statement snapshot.
create or replace function public.file_view_eligible(p_grant uuid)
 returns boolean
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  g        public.access_grants%rowtype;
  v_sens   text;
  v_estate uuid;
begin
  select * into g from public.access_grants where id = p_grant;
  if not found or g.status <> 'active' or g.document_id is null or g.visibility_tier <> 'full_detail' then
    return false;
  end if;
  select d.sensitivity, d.estate_id into v_sens, v_estate from public.documents d where d.id = g.document_id;
  if not found or v_estate is distinct from g.estate_id then
    return false;
  end if;
  return coalesce(public.document_grantable(g.grantee_role, v_sens), false)
     and coalesce(public.release_condition_satisfied(
           g.release_condition, g.approved_at, 'standard', public.estate_lifecycle_state(g.estate_id)), false);
end;
$function$;
revoke execute on function public.file_view_eligible(uuid) from public, anon, authenticated, service_role;

-- ── file_view_end_ineligible(estate) ────────────────────────────────────────────────────  [INTERNAL]
create or replace function public.file_view_end_ineligible(p_estate uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  update public.document_file_view_approvals a
     set ended_at = clock_timestamp(), ended_reason = 'eligibility_lost'
   where a.estate_id = p_estate and a.ended_at is null and not public.file_view_eligible(a.grant_id);
end;
$function$;
revoke execute on function public.file_view_end_ineligible(uuid) from public, anon, authenticated, service_role;

-- ── the ending rules, on the three tables ───────────────────────────────────────────────────────
create or replace function public.documents_file_view_rule()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform public.file_view_take_locks(new.estate_id);
  if new.storage_path is distinct from old.storage_path then
    update public.document_file_view_approvals
       set ended_at = clock_timestamp(), ended_reason = 'file_replaced'
     where document_id = new.id and ended_at is null;
  end if;
  perform public.file_view_end_ineligible(new.estate_id);
  if old.estate_id is distinct from new.estate_id then
    perform public.file_view_end_ineligible(old.estate_id);
  end if;
  return null;
end;
$function$;
revoke execute on function public.documents_file_view_rule() from public, anon, authenticated, service_role;

drop trigger if exists documents_file_view_rule on public.documents;
create trigger documents_file_view_rule
  after update on public.documents
  for each row
  when (old.sensitivity  is distinct from new.sensitivity
     or old.storage_path is distinct from new.storage_path
     or old.estate_id    is distinct from new.estate_id)
  execute function public.documents_file_view_rule();

create or replace function public.access_grants_file_view_rule()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform public.file_view_take_locks(old.estate_id);
  if new.grantee_user_id is distinct from old.grantee_user_id
     or new.document_id  is distinct from old.document_id
     or new.estate_id    is distinct from old.estate_id then
    -- The approval was for THAT person on THAT document. Nothing transfers.
    update public.document_file_view_approvals
       set ended_at = clock_timestamp(), ended_reason = 'binding_changed'
     where grant_id = old.id and ended_at is null;
  end if;
  perform public.file_view_end_ineligible(old.estate_id);
  return null;
end;
$function$;
revoke execute on function public.access_grants_file_view_rule() from public, anon, authenticated, service_role;

-- Document-scoped rows only: a category or asset grant decides nothing about a file, and must not
-- queue behind the estate lock or meet the isolation guard.
drop trigger if exists access_grants_file_view_rule on public.access_grants;
create trigger access_grants_file_view_rule
  after update on public.access_grants
  for each row
  when (old.document_id is not null or new.document_id is not null)
  execute function public.access_grants_file_view_rule();

create or replace function public.estate_lifecycle_file_view_rule()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_estate uuid := case when tg_op = 'DELETE' then old.estate_id else new.estate_id end;
begin
  perform public.file_view_take_locks(v_estate);
  perform public.file_view_end_ineligible(v_estate);
  if tg_op = 'UPDATE' and old.estate_id is distinct from new.estate_id then
    perform public.file_view_take_locks(old.estate_id);
    perform public.file_view_end_ineligible(old.estate_id);
  end if;
  return null;
end;
$function$;
revoke execute on function public.estate_lifecycle_file_view_rule() from public, anon, authenticated, service_role;

drop trigger if exists estate_lifecycle_file_view_rule on public.estate_lifecycle;
create trigger estate_lifecycle_file_view_rule
  after insert or update or delete on public.estate_lifecycle
  for each row execute function public.estate_lifecycle_file_view_rule();

-- ── file_view_check_binding(estate, document, person, grant, file_version) ──────────────  [INTERNAL]
-- THE one definition of "the owner's confirmation still describes what is there". The confirmation was
-- shown for ONE estate, ONE document, ONE person, ONE grant and ONE file version; every one of the
-- five is compared with the CURRENT rows, and the caller's ownership is asked again. Called twice:
-- before the approval read (so no stored byte is read for a confirmation that no longer holds), and
-- by Allow AFTER the estate lock is held (so nothing can change between this look and the insert).
-- Returns the grant row, or raises.
create or replace function public.file_view_check_binding(
  p_estate_id       uuid,
  p_document_id     uuid,
  p_grantee_user_id uuid,
  p_grant_id        uuid,
  p_file_version    integer
)
 returns public.access_grants
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  g         public.access_grants%rowtype;
  v_version integer;
  v_path    text;
begin
  if p_estate_id is null or p_document_id is null or p_grantee_user_id is null or p_grant_id is null
     or p_file_version is null then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  select * into g from public.access_grants where id = p_grant_id;
  -- One answer for "no such grant" and "not yours", so the call is not an existence oracle.
  if not found or not public.is_estate_owner(g.estate_id) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;
  -- The grant must still be THAT person's, on THAT document, in THAT estate. Nothing transfers.
  if g.estate_id is distinct from p_estate_id
     or g.document_id is distinct from p_document_id
     or g.grantee_user_id is distinct from p_grantee_user_id then
    raise exception 'file_view_binding_changed' using errcode = 'P0001';
  end if;
  -- No approval once the estate's death release has happened: the choice is the owner's, made while it
  -- is theirs to make. Asked of the CANONICAL predicate ("is the after-death condition satisfied for this
  -- estate?"), never by comparing the lifecycle state here — release policy stays in one module.
  if public.release_condition_satisfied(
          'after_verified_death', null, 'standard', public.estate_lifecycle_state(g.estate_id))
     or not public.file_view_eligible(p_grant_id) then
    raise exception 'file_view_not_eligible' using errcode = 'P0001';
  end if;
  select d.file_version, d.storage_path into v_version, v_path from public.documents d where d.id = g.document_id;
  -- Vault files only: this door never approves (or reads) claim evidence.
  if v_path is null or position('estates/' || g.estate_id::text || '/vault/' in v_path) <> 1 then
    raise exception 'file_view_not_eligible' using errcode = 'P0001';
  end if;
  if v_version is distinct from p_file_version then
    raise exception 'file_view_file_changed' using errcode = 'P0001';
  end if;
  return g;
end;
$function$;
revoke execute on function public.file_view_check_binding(uuid, uuid, uuid, uuid, integer) from public, anon, authenticated, service_role;

-- ── authorize_document_file_approval_read(estate, document, person, grant, file_version) ─  [OWNER]
-- The API must read the file once to establish the digest an approval will carry. This is the gate for
-- THAT read, and its own audit event — an approval read is not an open and is not recorded as one.
-- `already_allowed` = a live approval exists for this person and document: nothing is to be read.
create or replace function public.authorize_document_file_approval_read(
  p_estate_id       uuid,
  p_document_id     uuid,
  p_grantee_user_id uuid,
  p_grant_id        uuid,
  p_file_version    integer
)
 returns table (storage_path text, stored_size_bytes bigint, max_upload_bytes bigint, already_allowed boolean)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  g      public.access_grants%rowtype;
  v_path text;
  v_size bigint;
  v_max  bigint;
begin
  if auth.uid() is null then raise exception 'auth_required' using errcode = '42501'; end if;
  g := public.file_view_check_binding(p_estate_id, p_document_id, p_grantee_user_id, p_grant_id, p_file_version);
  if exists (select 1 from public.document_file_view_approvals a
              where a.document_id = g.document_id and a.grantee_user_id = g.grantee_user_id and a.ended_at is null) then
    return query select null::text, null::bigint, null::bigint, true;
    return;
  end if;
  select d.storage_path into v_path from public.documents d where d.id = g.document_id;
  -- What storage itself says the object weighs — the bound applied BEFORE any byte is read.
  select case when o.metadata->>'size' ~ '^[0-9]{1,18}$' then (o.metadata->>'size')::bigint end into v_size
    from storage.objects o where o.bucket_id = 'documents' and o.name = v_path;
  select up.max_upload_bytes into v_max from public.upload_policy up where up.id = 1;
  perform public.write_audit('document.file_view_approval_read', 'documents', g.document_id, g.estate_id,
    jsonb_build_object('severity', 'medium', 'grant_id', g.id, 'grantee_user_id', g.grantee_user_id,
                       'file_version', p_file_version, 'via', 'authorize_document_file_approval_read'));
  return query select v_path, v_size, v_max, false;
end;
$function$;
revoke execute on function public.authorize_document_file_approval_read(uuid, uuid, uuid, uuid, integer) from public, anon, service_role;
grant  execute on function public.authorize_document_file_approval_read(uuid, uuid, uuid, uuid, integer) to authenticated;

-- ── allow_document_file_view(estate, document, person, grant, file_version, digest) → text  [OWNER]
-- The owner's confirmation, bound to all six things it was shown for. The five identities are the
-- ones on the confirmation; `p_content_sha256` is the SHA-256 the API computed over the bytes it read
-- under `authorize_document_file_approval_read` — established by the server, never typed by a person.
-- A wrong digest can only make every later open refuse (and end the approval); it never widens access.
create or replace function public.allow_document_file_view(
  p_estate_id       uuid,
  p_document_id     uuid,
  p_grantee_user_id uuid,
  p_grant_id        uuid,
  p_file_version    integer,
  p_content_sha256  text
)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  g     public.access_grants%rowtype;
  v_id  uuid;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  if p_content_sha256 is null or p_content_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;

  select * into g from public.access_grants where id = p_grant_id;      -- to learn the estate
  if not found or not public.is_estate_owner(g.estate_id) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;

  perform public.file_view_take_locks(g.estate_id);
  -- AFTER the locks: ownership, the five-part binding, eligibility and the version, all asked again.
  g := public.file_view_check_binding(p_estate_id, p_document_id, p_grantee_user_id, p_grant_id, p_file_version);

  select a.id into v_id from public.document_file_view_approvals a
   where a.document_id = g.document_id and a.grantee_user_id = g.grantee_user_id and a.ended_at is null;
  if found then
    return 'already_allowed';
  end if;

  insert into public.document_file_view_approvals
    (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id)
  values (g.estate_id, g.document_id, g.grantee_user_id, g.id, p_file_version, p_content_sha256, v_uid)
  returning id into v_id;

  perform public.write_audit('document.file_view_allowed', 'documents', g.document_id, g.estate_id,
    jsonb_build_object('severity', 'high', 'approval_id', v_id, 'grant_id', g.id,
                       'grantee_user_id', g.grantee_user_id, 'file_version', p_file_version,
                       'content_sha256', p_content_sha256, 'via', 'allow_document_file_view'));
  return 'allowed';
end;
$function$;
revoke execute on function public.allow_document_file_view(uuid, uuid, uuid, uuid, integer, text) from public, anon, service_role;
grant  execute on function public.allow_document_file_view(uuid, uuid, uuid, uuid, integer, text) to authenticated;

-- ── turn_off_document_file_view(grant) → text ───────────────────────────────────────────  [OWNER]
create or replace function public.turn_off_document_file_view(p_grant_id uuid)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  g     public.access_grants%rowtype;
  v_id  uuid;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  select * into g from public.access_grants where id = p_grant_id;
  if not found or not public.is_estate_owner(g.estate_id) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;

  perform public.file_view_take_locks(g.estate_id);
  update public.document_file_view_approvals
     set ended_at = clock_timestamp(), ended_reason = 'owner_turned_off'
   where grant_id = p_grant_id and ended_at is null
  returning id into v_id;
  if v_id is null then
    return 'already_off';
  end if;

  perform public.write_audit('document.file_view_turned_off', 'documents', g.document_id, g.estate_id,
    jsonb_build_object('severity', 'medium', 'approval_id', v_id, 'grant_id', g.id,
                       'grantee_user_id', g.grantee_user_id, 'via', 'turn_off_document_file_view'));
  return 'turned_off';
end;
$function$;
revoke execute on function public.turn_off_document_file_view(uuid) from public, anon, service_role;
grant  execute on function public.turn_off_document_file_view(uuid) to authenticated;

-- ── file_open_resolve(document) ─────────────────────────────────────────────────────────  [INTERNAL]
-- Every check for the signed-in caller, in one place. No row = not permitted, with no reason.
--   owner   : the estate owner, for a file under that estate's Vault.
--   grantee : a live approval for this caller and document whose grant is still theirs, still on
--             this document, still eligible, and whose file version is the document's current one.
create or replace function public.file_open_resolve(p_document_id uuid)
 returns table (opener text, approval_id uuid, grant_id uuid, estate_id uuid, storage_path text,
                mime_type text, size_bytes bigint, file_version integer, content_sha256 text)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  d     public.documents%rowtype;
  a     public.document_file_view_approvals%rowtype;
  g     public.access_grants%rowtype;
begin
  if v_uid is null or p_document_id is null then return; end if;
  select * into d from public.documents doc where doc.id = p_document_id;
  if not found then return; end if;
  -- Vault files only. Claim evidence has its own audited door and is never served through this one.
  if d.storage_path is null or position('estates/' || d.estate_id::text || '/vault/' in d.storage_path) <> 1 then
    return;
  end if;

  if public.is_estate_owner(d.estate_id) then
    return query select 'owner'::text, null::uuid, null::uuid, d.estate_id, d.storage_path,
                        d.mime_type, d.size_bytes, d.file_version, null::text;
    return;
  end if;

  select * into a from public.document_file_view_approvals ap
   where ap.document_id = d.id and ap.grantee_user_id = v_uid and ap.ended_at is null;
  if not found or a.file_version is distinct from d.file_version then return; end if;

  select * into g from public.access_grants ag where ag.id = a.grant_id;
  if not found or g.grantee_user_id is distinct from v_uid or g.document_id is distinct from d.id then return; end if;
  if not public.file_view_eligible(a.grant_id) then return; end if;

  return query select 'grantee'::text, a.id, a.grant_id, d.estate_id, d.storage_path,
                      d.mime_type, d.size_bytes, d.file_version, a.content_sha256;
end;
$function$;
revoke execute on function public.file_open_resolve(uuid) from public, anon, authenticated, service_role;

-- ── authorize_document_file_open(document) ──────────────────────────────────────────────  [CALLER]
-- Runs the checks, RECORDS THE ATTEMPT, and hands the API the one stored object it may read, what
-- storage says it weighs, and the approval (id and digest) the attempt was authorized under. Every
-- refusal is the same `file_not_available`, whatever the cause — including "no such document".
-- ★ An ATTEMPT is not a release: `document.file_open_attempted` says the checks passed and a read is
--   about to happen. Only `release_document_file_open` records that a response was let go.
create or replace function public.authorize_document_file_open(p_document_id uuid)
 returns table (opener text, storage_path text, mime_type text, size_bytes bigint, file_version integer,
                content_sha256 text, max_upload_bytes bigint, approval_id uuid, stored_size_bytes bigint)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  r      record;
  v_max  bigint;
  v_size bigint;
begin
  if auth.uid() is null then raise exception 'auth_required' using errcode = '42501'; end if;
  select * into r from public.file_open_resolve(p_document_id);
  if not found then
    raise exception 'file_not_available' using errcode = 'P0002';
  end if;
  select up.max_upload_bytes into v_max from public.upload_policy up where up.id = 1;
  -- What storage itself says the object weighs — the bound applied BEFORE any byte is read.
  select case when o.metadata->>'size' ~ '^[0-9]{1,18}$' then (o.metadata->>'size')::bigint end into v_size
    from storage.objects o where o.bucket_id = 'documents' and o.name = r.storage_path;
  perform public.write_audit('document.file_open_attempted', 'documents', p_document_id, r.estate_id,
    jsonb_build_object('severity', 'medium', 'opener', r.opener, 'file_version', r.file_version,
                       'approval_id', r.approval_id, 'grant_id', r.grant_id,
                       'via', 'authorize_document_file_open'));
  return query select r.opener, r.storage_path, r.mime_type, r.size_bytes, r.file_version,
                      r.content_sha256, v_max, r.approval_id, v_size;
end;
$function$;
revoke execute on function public.authorize_document_file_open(uuid) from public, anon, service_role;
grant  execute on function public.authorize_document_file_open(uuid) to authenticated;

-- ── release_document_file_open(document, file_version, approval, digest) → boolean ──────  [CALLER]
-- The LAST look, immediately before the verified buffer is handed to the response. `p_approval_id` is
-- the approval the attempt was authorized under (null for the owner); `p_content_sha256` is the
-- SHA-256 the API computed over the buffer it is holding. It answers yes only if, NOW:
--   · the caller is still permitted and the document is still THAT file version;
--   · for a grantee, the live approval is THE SAME approval (not a newer one made after a Turn off —
--     an open is released only under the approval it was authorized under), and
--   · that approval's digest equals the digest of the buffer.
-- A yes is recorded as `document.file_open_released`. A no records nothing — except:
-- ★ CONTENT MISMATCH. Same live approval, same version, different bytes: the stored object is not what
--   the owner approved. That approval is ENDED (`content_mismatch`, final like every ending) and the
--   finding is audited. The owner must look at the file and choose again.
create or replace function public.release_document_file_open(
  p_document_id    uuid,
  p_file_version   integer,
  p_approval_id    uuid,
  p_content_sha256 text
)
 returns boolean
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  r    record;
  v_id uuid;
begin
  if auth.uid() is null or p_file_version is null
     or p_content_sha256 is null or p_content_sha256 !~ '^[0-9a-f]{64}$' then
    return false;
  end if;
  select * into r from public.file_open_resolve(p_document_id);
  if not found or r.file_version is distinct from p_file_version then return false; end if;
  if r.opener = 'grantee' then
    if p_approval_id is null or r.approval_id is distinct from p_approval_id then return false; end if;
    if r.content_sha256 is distinct from p_content_sha256 then
      perform public.file_view_take_locks(r.estate_id);
      update public.document_file_view_approvals
         set ended_at = clock_timestamp(), ended_reason = 'content_mismatch'
       where id = r.approval_id and ended_at is null
      returning id into v_id;
      if v_id is not null then
        perform public.write_audit('document.file_open_content_mismatch', 'documents', p_document_id, r.estate_id,
          jsonb_build_object('severity', 'high', 'opener', r.opener, 'file_version', r.file_version,
                             'approval_id', r.approval_id, 'grant_id', r.grant_id,
                             'via', 'release_document_file_open'));
      end if;
      return false;
    end if;
  elsif p_approval_id is not null then
    return false;                                   -- an owner's open is never under an approval
  end if;
  perform public.write_audit('document.file_open_released', 'documents', p_document_id, r.estate_id,
    jsonb_build_object('severity', 'medium', 'opener', r.opener, 'file_version', r.file_version,
                       'approval_id', r.approval_id, 'grant_id', r.grant_id,
                       'content_sha256', p_content_sha256, 'via', 'release_document_file_open'));
  return true;
end;
$function$;
revoke execute on function public.release_document_file_open(uuid, integer, uuid, text) from public, anon, service_role;
grant  execute on function public.release_document_file_open(uuid, integer, uuid, text) to authenticated;

-- ── document_file_view_hints(estate) ────────────────────────────────────────────────────  [CALLER]
-- Which documents in this estate the caller could open right now. A DISPLAY HINT: it decides whether
-- an Open control is drawn. It is never permission — every open is decided by the checks above.
create or replace function public.document_file_view_hints(p_estate_id uuid)
 returns table (document_id uuid)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or p_estate_id is null then return; end if;
  if public.is_estate_owner(p_estate_id) then
    return query
      select d.id from public.documents d
       where d.estate_id = p_estate_id
         and position('estates/' || d.estate_id::text || '/vault/' in d.storage_path) = 1;
    return;
  end if;
  return query
    select a.document_id
      from public.document_file_view_approvals a
      join public.documents d on d.id = a.document_id
      join public.access_grants g on g.id = a.grant_id
     where a.estate_id = p_estate_id and a.grantee_user_id = v_uid and a.ended_at is null
       and a.file_version = d.file_version
       and g.grantee_user_id = v_uid and g.document_id = d.id
       and position('estates/' || d.estate_id::text || '/vault/' in d.storage_path) = 1
       and public.file_view_eligible(a.grant_id);
end;
$function$;
revoke execute on function public.document_file_view_hints(uuid) from public, anon, service_role;
grant  execute on function public.document_file_view_hints(uuid) to authenticated;

-- ── document_file_view_state(document) ──────────────────────────────────────────────────  [OWNER]
-- For the owner's sharing panel: the document's current file version, and for each active grant on
-- THIS document whether file viewing could be allowed now and whether it is — together with the
-- estate, document and person each row is about, which is what the owner's confirmation is bound to.
create or replace function public.document_file_view_state(p_document_id uuid)
 returns table (grant_id uuid, eligible boolean, allowed boolean, file_version integer,
                estate_id uuid, document_id uuid, grantee_user_id uuid)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_estate  uuid;
  v_version integer;
begin
  if auth.uid() is null then raise exception 'auth_required' using errcode = '42501'; end if;
  select d.estate_id, d.file_version into v_estate, v_version from public.documents d where d.id = p_document_id;
  if not found or not public.is_estate_owner(v_estate) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;
  return query
    select g.id,
           public.file_view_eligible(g.id)
             and not public.release_condition_satisfied(
                   'after_verified_death', null, 'standard', public.estate_lifecycle_state(v_estate)),
           exists (select 1 from public.document_file_view_approvals a
                    where a.grant_id = g.id and a.ended_at is null and a.file_version = v_version),
           v_version, v_estate, p_document_id, g.grantee_user_id
      from public.access_grants g
     where g.document_id = p_document_id and g.status = 'active';
end;
$function$;
revoke execute on function public.document_file_view_state(uuid) from public, anon, service_role;
grant  execute on function public.document_file_view_state(uuid) to authenticated;
