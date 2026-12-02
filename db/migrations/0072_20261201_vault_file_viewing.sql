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
-- ★ WHAT THE OWNER'S CONFIRMATION IS BOUND TO (review corrections, 2026-12-01). Six things: the estate,
--   the document, the person, the grant, the file version, and the SHA-256 the server computed over
--   the stored bytes BEFORE THE DIALOG WAS SHOWN. The server holds all six in a confirmation row whose
--   id is the opaque reference the dialog carries (single use, 10 minutes, the requester's only). On
--   Allow the bytes are read again and must hash to the same digest — changed bytes are refused even
--   when the path, the version and the five identities are unchanged. Ownership and all five
--   identities are asked again AFTER the estate lock is held (`file_view_check_binding`); a grant
--   re-bound while the confirmation was open is refused, never quietly approved for somebody else.
-- ★ WHO MAY ATTEST. Three facts can be stated ONLY on the API's server connection, never by a
--   signed-in client: what a file's digest is (`attest_…`, `complete_…`), that stored bytes differ
--   from what was approved, and that a response was released (`release_document_file_open`).
-- ★ THE SERVER CONNECTION IS NOT THE AUTHORIZATION. Each of those routines acts only on a row that a
--   person's OWN signed-in session created (a confirmation, or an open attempt), reads who that person
--   is from the row, and asks again whether THAT person is the owner / may open the file.
-- ★ WHAT A RELEASE REQUIRES. `release_document_file_open` is the last look before a verified buffer is
--   sent: an unresolved attempt, the SAME live approval the attempt was authorized under, the same
--   file version, and a digest equal to the approval's. A newer approval (Turn off, then Allow again)
--   does not release an older pending open. Bytes that differ from the approved digest END that
--   approval and are audited.
-- ★ FIVE AUDIT EVENTS, NEVER ONE. `document.file_view_approval_read` (the server is about to read the
--   file for a confirmation or for an Allow), `document.file_view_confirmation_content_changed`,
--   `document.file_open_attempted` (the checks passed; a read is about to happen),
--   `document.file_open_released` (a verified response was let go), and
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
--   Three tables, none with client access (document_file_view_approvals, document_file_view_confirmations,
--   document_file_open_attempts). Five triggers: one BEFORE and one AFTER on documents, one AFTER on
--   access_grants (document-scoped rows only), one AFTER on estate_lifecycle, one guard on the approvals
--   table. Twenty-one routines. No existing routine, policy, grant or row is changed;
--   `replace_vault_document` is NOT re-created — the version is bumped by the table.
--
-- ★ THE STORAGE READ POLICY IS UNCHANGED. A grantee stays refused at storage. The API endpoint that
--   calls `authorize_document_file_open` is the only door.
-- ★ NO HOUSEKEEPING JOB. Confirmation and attempt rows are small, expire by their own timestamps and are
--   never reused; nothing here deletes them.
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
    from (values ('documents'), ('access_grants'), ('estate_lifecycle'), ('estates'), ('upload_policy'), ('audit_logs')) as need(t)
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

-- ── document_file_view_confirmations ────────────────────────────────────────────────────────────
-- THE OWNER'S CONFIRMATION, AS THE SERVER HOLDS IT. A row is created by the signed-in owner's own
-- session when they ask to see the "Allow" dialog; the API then reads the file and attests the digest
-- of THOSE bytes onto the row BEFORE the dialog is shown. The row's id is the opaque reference the
-- dialog carries. Allow presents the reference; the bytes are read AGAIN and must hash to the digest
-- the row holds, even when the path, the version and all five identities are unchanged.
--   · single use: ANY answer to an Allow under a reference spends it — allowed, already allowed (at the
--     gate or at the completion) or changed bytes;
--   · the owner turning file viewing off spends every outstanding reference for that grant, so an
--     earlier dialog or a delayed request cannot undo their latest decision;
--   · expires 10 minutes after it was requested — asked again after the estate lock is held;
--   · usable only by the person who requested it.
create table if not exists public.document_file_view_confirmations (
  id                   uuid        not null default gen_random_uuid(),
  estate_id            uuid        not null references public.estates(id)       on delete cascade,
  document_id          uuid        not null references public.documents(id)     on delete cascade,
  grantee_user_id      uuid        not null,
  grant_id             uuid        not null references public.access_grants(id) on delete cascade,
  file_version         integer     not null,
  requested_by_user_id uuid        not null,
  created_at           timestamptz not null default clock_timestamp(),
  expires_at           timestamptz not null,
  content_sha256       text,
  attested_at          timestamptz,
  used_at              timestamptz,
  outcome              text,
  constraint document_file_view_confirmations_pkey primary key (id),
  constraint document_file_view_confirmations_version_positive check (file_version >= 1),
  constraint document_file_view_confirmations_digest_is_sha256 check (content_sha256 is null or content_sha256 ~ '^[0-9a-f]{64}$'),
  constraint document_file_view_confirmations_attested_pair check ((content_sha256 is null) = (attested_at is null)),
  constraint document_file_view_confirmations_used_pair check ((used_at is null) = (outcome is null)),
  constraint document_file_view_confirmations_outcome check (
    outcome is null or outcome in ('allowed', 'already_allowed', 'content_changed', 'turned_off'))
);
create index if not exists document_file_view_confirmations_estate
  on public.document_file_view_confirmations (estate_id);
alter table public.document_file_view_confirmations enable row level security;  -- no policy: no client reads or writes it
revoke all on table public.document_file_view_confirmations from public, anon, authenticated, service_role;
comment on table public.document_file_view_confirmations is
  'Server-held confirmations for "Allow <person> to view this file" (migration 0072). Created by the '
  'signed-in owner''s session; the digest is attested by the API over the bytes it read before the '
  'dialog was shown. Single use, 10 minutes. Written only by the 0072 routines. No client access.';

-- ── document_file_open_attempts ─────────────────────────────────────────────────────────────────
-- ONE ROW PER AUTHORIZED OPEN, created by the signed-in caller's own session. The API's release call
-- names the attempt; the routine reads WHO asked from this row — never from the API — and asks again
-- whether that person may open the file. Single use, 2 minutes.
create table if not exists public.document_file_open_attempts (
  id             uuid        not null default gen_random_uuid(),
  estate_id      uuid        not null references public.estates(id)   on delete cascade,
  document_id    uuid        not null references public.documents(id) on delete cascade,
  caller_user_id uuid        not null,
  opener         text        not null,
  approval_id    uuid,
  file_version   integer     not null,
  created_at     timestamptz not null default clock_timestamp(),
  expires_at     timestamptz not null,
  resolved_at    timestamptz,
  outcome        text,
  constraint document_file_open_attempts_pkey primary key (id),
  constraint document_file_open_attempts_opener check (opener in ('owner', 'grantee')),
  constraint document_file_open_attempts_approval check ((opener = 'grantee') = (approval_id is not null)),
  constraint document_file_open_attempts_resolved_pair check ((resolved_at is null) = (outcome is null)),
  constraint document_file_open_attempts_outcome check (
    outcome is null or outcome in ('released', 'content_mismatch', 'refused'))
);
create index if not exists document_file_open_attempts_estate
  on public.document_file_open_attempts (estate_id);
alter table public.document_file_open_attempts enable row level security;       -- no policy: no client reads or writes it
revoke all on table public.document_file_open_attempts from public, anon, authenticated, service_role;
comment on table public.document_file_open_attempts is
  'One row per authorized attempt to open a Vault file (migration 0072), created by the caller''s own '
  'session. The API''s release names the attempt; who asked is read from here. Single use, 2 minutes. '
  'Written only by the 0072 routines. No client access.';

-- ── file_view_owner_is(person, estate) → boolean ────────────────────────────────────────  [INTERNAL]
-- `is_estate_owner` for a NAMED person. The three attesting routines run on the API's connection,
-- where `auth.uid()` is nobody; they ask about the person recorded by that person's own session.
-- Must stay the same question as `is_estate_owner` (estates.owner_id); the verifier holds them equal.
create or replace function public.file_view_owner_is(p_user_id uuid, p_estate_id uuid)
 returns boolean
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  select p_user_id is not null and exists (
    select 1 from public.estates e where e.id = p_estate_id and e.owner_id = p_user_id)
$function$;
revoke execute on function public.file_view_owner_is(uuid, uuid) from public, anon, authenticated, service_role;

-- ── file_view_audit(actor, …) ───────────────────────────────────────────────────────────  [INTERNAL]
-- `write_audit` for a NAMED actor: an event attested on the API's connection is recorded against the
-- person whose request it belongs to, and says who attested it.
create or replace function public.file_view_audit(
  p_actor  uuid,
  p_action text,
  p_target uuid,
  p_estate uuid,
  p_meta   jsonb
)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  insert into public.audit_logs (actor_id, estate_id, action, target_table, target_id, metadata)
  values (p_actor, p_estate, p_action, 'documents', p_target, p_meta || jsonb_build_object('attested_by', 'api'));
end;
$function$;
revoke execute on function public.file_view_audit(uuid, text, uuid, uuid, jsonb) from public, anon, authenticated, service_role;

-- ── file_view_check_binding(owner, estate, document, person, grant, file_version) ───────  [INTERNAL]
-- THE one definition of "the owner's confirmation still describes what is there". The confirmation was
-- shown for ONE estate, ONE document, ONE person, ONE grant and ONE file version; every one of the
-- five is compared with the CURRENT rows, and `p_owner_id`'s ownership is asked again. Called when the
-- confirmation is requested, when its digest is attested, before the second read, and by Allow AFTER
-- the estate lock is held (so nothing can change between that look and the insert).
-- Returns the grant row, or raises.
create or replace function public.file_view_check_binding(
  p_owner_id        uuid,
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
  if not found or not public.file_view_owner_is(p_owner_id, g.estate_id) then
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
revoke execute on function public.file_view_check_binding(uuid, uuid, uuid, uuid, uuid, integer) from public, anon, authenticated, service_role;

-- ── begin_document_file_view_confirmation(estate, document, person, grant, file_version) ─  [OWNER]
-- The owner asks to see the confirmation. Checks ownership and the five-part binding AS THE SIGNED-IN
-- CALLER, records the request (and the approval read that follows, as its own audit event — an
-- approval read is not an open), and hands the API the one stored object it must read and digest
-- before any dialog is shown. `already_allowed` = a live approval exists: nothing is to be read.
create or replace function public.begin_document_file_view_confirmation(
  p_estate_id       uuid,
  p_document_id     uuid,
  p_grantee_user_id uuid,
  p_grant_id        uuid,
  p_file_version    integer
)
 returns table (confirmation_id uuid, storage_path text, stored_size_bytes bigint, max_upload_bytes bigint,
                already_allowed boolean, expires_at timestamptz)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid  uuid := auth.uid();
  g      public.access_grants%rowtype;
  v_path text;
  v_size bigint;
  v_max  bigint;
  v_id   uuid;
  v_exp  timestamptz := clock_timestamp() + interval '10 minutes';
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  g := public.file_view_check_binding(v_uid, p_estate_id, p_document_id, p_grantee_user_id, p_grant_id, p_file_version);
  if exists (select 1 from public.document_file_view_approvals a
              where a.document_id = g.document_id and a.grantee_user_id = g.grantee_user_id and a.ended_at is null) then
    return query select null::uuid, null::text, null::bigint, null::bigint, true, null::timestamptz;
    return;
  end if;
  select d.storage_path into v_path from public.documents d where d.id = g.document_id;
  -- What storage itself says the object weighs — the bound applied BEFORE any byte is read.
  select case when o.metadata->>'size' ~ '^[0-9]{1,18}$' then (o.metadata->>'size')::bigint end into v_size
    from storage.objects o where o.bucket_id = 'documents' and o.name = v_path;
  select up.max_upload_bytes into v_max from public.upload_policy up where up.id = 1;
  insert into public.document_file_view_confirmations
    (estate_id, document_id, grantee_user_id, grant_id, file_version, requested_by_user_id, expires_at)
  values (g.estate_id, g.document_id, g.grantee_user_id, g.id, p_file_version, v_uid, v_exp)
  returning id into v_id;
  perform public.write_audit('document.file_view_approval_read', 'documents', g.document_id, g.estate_id,
    jsonb_build_object('severity', 'medium', 'grant_id', g.id, 'grantee_user_id', g.grantee_user_id,
                       'file_version', p_file_version, 'confirmation_id', v_id, 'phase', 'confirmation',
                       'via', 'begin_document_file_view_confirmation'));
  return query select v_id, v_path, v_size, v_max, false, v_exp;
end;
$function$;
revoke execute on function public.begin_document_file_view_confirmation(uuid, uuid, uuid, uuid, integer) from public, anon, service_role;
grant  execute on function public.begin_document_file_view_confirmation(uuid, uuid, uuid, uuid, integer) to authenticated;

-- ── attest_document_file_view_confirmation(confirmation, digest) → boolean ──────────────  [API ONLY]
-- The API states: "these are the bytes I read for this confirmation". Executable ONLY on the API's
-- server connection — a signed-in client cannot say what a file's digest is.
-- ★ THE CONNECTION IS NOT THE AUTHORIZATION. The confirmation must have been requested by a person's
--   own signed-in session; who that was is read from the row, and THEIR ownership and the five-part
--   binding are asked again here. The API can attest a digest; it cannot conjure a confirmation.
-- Once only: an attested confirmation cannot be given a second digest.
create or replace function public.attest_document_file_view_confirmation(
  p_confirmation_id uuid,
  p_content_sha256  text
)
 returns boolean
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  c public.document_file_view_confirmations%rowtype;
begin
  if p_content_sha256 is null or p_content_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  select * into c from public.document_file_view_confirmations where id = p_confirmation_id for update;
  if not found or c.used_at is not null or c.attested_at is not null or c.expires_at <= clock_timestamp() then
    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
  end if;
  perform public.file_view_check_binding(c.requested_by_user_id, c.estate_id, c.document_id,
                                         c.grantee_user_id, c.grant_id, c.file_version);
  update public.document_file_view_confirmations
     set content_sha256 = p_content_sha256, attested_at = clock_timestamp()
   where id = c.id;
  return true;
end;
$function$;
revoke execute on function public.attest_document_file_view_confirmation(uuid, text) from public, anon, authenticated;
grant  execute on function public.attest_document_file_view_confirmation(uuid, text) to service_role;

-- ── authorize_document_file_view_allow(confirmation) ────────────────────────────────────  [OWNER]
-- The owner pressed Allow, presenting the reference their dialog carried. AS THE SIGNED-IN CALLER:
-- the reference must be theirs, attested, unused and unexpired, and everything it names must still
-- hold. Hands the API the stored object for the SECOND read. One answer —
-- `file_view_confirmation_invalid` — for unknown, somebody else's, unattested, used and expired.
-- ★ THE DECISION IS MADE UNDER THE ESTATE LOCK — the same lock Turn off, the completion and every
--   ending rule take. The reference is read AGAIN after the lock is held, so this cannot answer from a
--   picture that a Turn off (or another submission of the same reference) was in the middle of changing.
--   The lock lasts only for this statement's transaction; the storage read happens after it is gone.
-- ★ "ALREADY ALLOWED" IS AN ANSWER, AND IT IS GIVEN ONLY BY THE TRANSACTION THAT SPENDS THE REFERENCE:
--   the spending UPDATE must change exactly one row, or the answer is the refusal.
create or replace function public.authorize_document_file_view_allow(p_confirmation_id uuid)
 returns table (storage_path text, stored_size_bytes bigint, max_upload_bytes bigint, already_allowed boolean)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid  uuid := auth.uid();
  c      public.document_file_view_confirmations%rowtype;
  g      public.access_grants%rowtype;
  v_path text;
  v_size bigint;
  v_max  bigint;
  v_spent integer;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  -- A first look, with no lock, only to learn which estate this is about — and so that somebody the
  -- reference does not belong to cannot queue on an estate's lock.
  select * into c from public.document_file_view_confirmations where id = p_confirmation_id;
  if not found or c.requested_by_user_id is distinct from v_uid then
    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
  end if;

  perform public.file_view_take_locks(c.estate_id);
  -- AFTER the lock: the reference itself, read again — still theirs, attested, and unexpired NOW.
  select * into c from public.document_file_view_confirmations where id = p_confirmation_id for update;
  if not found or c.requested_by_user_id is distinct from v_uid or c.attested_at is null
     or c.expires_at <= clock_timestamp() then
    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
  end if;
  g := public.file_view_check_binding(v_uid, c.estate_id, c.document_id, c.grantee_user_id, c.grant_id, c.file_version);
  if exists (select 1 from public.document_file_view_approvals a
              where a.document_id = g.document_id and a.grantee_user_id = g.grantee_user_id and a.ended_at is null) then
    -- ★ "Already allowed" is an ANSWER to this reference, and an answer spends it — here, in the same
    --   transaction that answers. Only an UNUSED reference can be spent; if this statement did not
    --   spend exactly one, somebody else already had the answer and this is the refusal.
    update public.document_file_view_confirmations
       set used_at = clock_timestamp(), outcome = 'already_allowed'
     where id = c.id and used_at is null;
    get diagnostics v_spent = row_count;
    if v_spent <> 1 then
      raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
    end if;
    return query select null::text, null::bigint, null::bigint, true;
    return;
  end if;
  -- Not already allowed: the reference goes on to the second read only if nothing has spent it.
  if c.used_at is not null then
    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
  end if;
  select d.storage_path into v_path from public.documents d where d.id = g.document_id;
  select case when o.metadata->>'size' ~ '^[0-9]{1,18}$' then (o.metadata->>'size')::bigint end into v_size
    from storage.objects o where o.bucket_id = 'documents' and o.name = v_path;
  select up.max_upload_bytes into v_max from public.upload_policy up where up.id = 1;
  perform public.write_audit('document.file_view_approval_read', 'documents', g.document_id, g.estate_id,
    jsonb_build_object('severity', 'medium', 'grant_id', g.id, 'grantee_user_id', g.grantee_user_id,
                       'file_version', c.file_version, 'confirmation_id', c.id, 'phase', 'allow',
                       'via', 'authorize_document_file_view_allow'));
  return query select v_path, v_size, v_max, false;
end;
$function$;
revoke execute on function public.authorize_document_file_view_allow(uuid) from public, anon, service_role;
grant  execute on function public.authorize_document_file_view_allow(uuid) to authenticated;

-- ── complete_document_file_view_allow(confirmation, digest) → text ──────────────────────  [API ONLY]
-- Records the approval. Executable ONLY on the API's server connection; `p_content_sha256` is the
-- SHA-256 of the bytes the API read AFTER the owner pressed Allow.
-- ★ THE CONNECTION IS NOT THE AUTHORIZATION. Who is allowing is read from the confirmation — written
--   by that person's own session — and, AFTER the estate lock is held, their ownership, the five-part
--   binding, eligibility and the version are all asked again.
-- ★ CHANGED BYTES ARE REFUSED, even with the same path, the same version and the same five identities:
--   the digest read now must equal the digest attested before the dialog was shown. `content_changed`
--   records nothing but the finding; the owner must look again.
-- The reference is spent by any answer this returns.
-- ★ THE REFERENCE IS LOOKED AT AFTER THE ESTATE LOCK IS HELD, not before: unused, attested and — because
--   the wait for the lock may have been long — unexpired NOW. Turn off takes the same lock and spends
--   outstanding references under it, so a completion that waited behind a Turn off finds its own spent.
create or replace function public.complete_document_file_view_allow(
  p_confirmation_id uuid,
  p_content_sha256  text
)
 returns text
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  c    public.document_file_view_confirmations%rowtype;
  g    public.access_grants%rowtype;
  v_id uuid;
begin
  if p_content_sha256 is null or p_content_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  -- A first look, with no lock, only to learn which estate this is about.
  select * into c from public.document_file_view_confirmations where id = p_confirmation_id;
  if not found then
    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
  end if;
  -- Before the lock, so that somebody who is not the owner cannot queue on an estate's lock.
  if not public.file_view_owner_is(c.requested_by_user_id, c.estate_id) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;

  perform public.file_view_take_locks(c.estate_id);
  -- AFTER the locks: the reference itself — still there, attested, unused, and unexpired NOW.
  select * into c from public.document_file_view_confirmations where id = p_confirmation_id for update;
  if not found or c.attested_at is null or c.used_at is not null or c.expires_at <= clock_timestamp() then
    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
  end if;
  -- AFTER the locks: ownership, the five-part binding, eligibility and the version, all asked again.
  g := public.file_view_check_binding(c.requested_by_user_id, c.estate_id, c.document_id,
                                      c.grantee_user_id, c.grant_id, c.file_version);

  select a.id into v_id from public.document_file_view_approvals a
   where a.document_id = g.document_id and a.grantee_user_id = g.grantee_user_id and a.ended_at is null;
  if found then
    update public.document_file_view_confirmations
       set used_at = clock_timestamp(), outcome = 'already_allowed' where id = c.id;
    return 'already_allowed';
  end if;

  if p_content_sha256 is distinct from c.content_sha256 then
    update public.document_file_view_confirmations
       set used_at = clock_timestamp(), outcome = 'content_changed' where id = c.id;
    perform public.file_view_audit(c.requested_by_user_id, 'document.file_view_confirmation_content_changed',
      g.document_id, g.estate_id,
      jsonb_build_object('severity', 'high', 'confirmation_id', c.id, 'grant_id', g.id,
                         'grantee_user_id', g.grantee_user_id, 'file_version', c.file_version,
                         'via', 'complete_document_file_view_allow'));
    return 'content_changed';
  end if;

  insert into public.document_file_view_approvals
    (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id)
  values (g.estate_id, g.document_id, g.grantee_user_id, g.id, c.file_version, c.content_sha256, c.requested_by_user_id)
  returning id into v_id;
  update public.document_file_view_confirmations
     set used_at = clock_timestamp(), outcome = 'allowed' where id = c.id;

  perform public.file_view_audit(c.requested_by_user_id, 'document.file_view_allowed', g.document_id, g.estate_id,
    jsonb_build_object('severity', 'high', 'approval_id', v_id, 'confirmation_id', c.id, 'grant_id', g.id,
                       'grantee_user_id', g.grantee_user_id, 'file_version', c.file_version,
                       'content_sha256', c.content_sha256, 'via', 'complete_document_file_view_allow'));
  return 'allowed';
end;
$function$;
revoke execute on function public.complete_document_file_view_allow(uuid, text) from public, anon, authenticated;
grant  execute on function public.complete_document_file_view_allow(uuid, text) to service_role;

-- ── turn_off_document_file_view(grant) → text ───────────────────────────────────────────  [OWNER]
-- Ends the live approval — and, under the same estate lock, SPENDS EVERY OUTSTANDING CONFIRMATION for
-- this grant, whether or not there was an approval to end. Turning off is the owner's latest word: a
-- dialog opened earlier, or a request that was delayed, cannot bring file viewing back. A confirmation
-- requested AFTER this is a new decision and works as usual.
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
  v_n   integer;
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
  update public.document_file_view_confirmations
     set used_at = clock_timestamp(), outcome = 'turned_off'
   where grant_id = p_grant_id and used_at is null;
  get diagnostics v_n = row_count;
  if v_id is null then
    return 'already_off';
  end if;

  perform public.write_audit('document.file_view_turned_off', 'documents', g.document_id, g.estate_id,
    jsonb_build_object('severity', 'medium', 'approval_id', v_id, 'grant_id', g.id,
                       'grantee_user_id', g.grantee_user_id, 'confirmations_spent', v_n,
                       'via', 'turn_off_document_file_view'));
  return 'turned_off';
end;
$function$;
revoke execute on function public.turn_off_document_file_view(uuid) from public, anon, service_role;
grant  execute on function public.turn_off_document_file_view(uuid) to authenticated;

-- ── file_open_resolve(person, document) ─────────────────────────────────────────────────  [INTERNAL]
-- Every check for ONE NAMED PERSON, in one place. No row = not permitted, with no reason.
--   owner   : the estate owner, for a file under that estate's Vault.
--   grantee : a live approval for this person and document whose grant is still theirs, still on
--             this document, still eligible, and whose file version is the document's current one.
-- The person is `auth.uid()` when an open is authorized, and the person recorded on the attempt when
-- the API asks for the release.
create or replace function public.file_open_resolve(p_user_id uuid, p_document_id uuid)
 returns table (opener text, approval_id uuid, grant_id uuid, estate_id uuid, storage_path text,
                mime_type text, size_bytes bigint, file_version integer, content_sha256 text)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  d     public.documents%rowtype;
  a     public.document_file_view_approvals%rowtype;
  g     public.access_grants%rowtype;
begin
  if p_user_id is null or p_document_id is null then return; end if;
  select * into d from public.documents doc where doc.id = p_document_id;
  if not found then return; end if;
  -- Vault files only. Claim evidence has its own audited door and is never served through this one.
  if d.storage_path is null or position('estates/' || d.estate_id::text || '/vault/' in d.storage_path) <> 1 then
    return;
  end if;

  if public.file_view_owner_is(p_user_id, d.estate_id) then
    return query select 'owner'::text, null::uuid, null::uuid, d.estate_id, d.storage_path,
                        d.mime_type, d.size_bytes, d.file_version, null::text;
    return;
  end if;

  select * into a from public.document_file_view_approvals ap
   where ap.document_id = d.id and ap.grantee_user_id = p_user_id and ap.ended_at is null;
  if not found or a.file_version is distinct from d.file_version then return; end if;

  select * into g from public.access_grants ag where ag.id = a.grant_id;
  if not found or g.grantee_user_id is distinct from p_user_id or g.document_id is distinct from d.id then return; end if;
  if not public.file_view_eligible(a.grant_id) then return; end if;

  return query select 'grantee'::text, a.id, a.grant_id, d.estate_id, d.storage_path,
                      d.mime_type, d.size_bytes, d.file_version, a.content_sha256;
end;
$function$;
revoke execute on function public.file_open_resolve(uuid, uuid) from public, anon, authenticated, service_role;

-- ── authorize_document_file_open(document) ──────────────────────────────────────────────  [CALLER]
-- Runs the checks AS THE SIGNED-IN CALLER, RECORDS THE ATTEMPT, and hands the API the one stored
-- object it may read, what storage says it weighs, and the attempt's id. Every refusal is the same
-- `file_not_available`, whatever the cause — including "no such document".
-- ★ An ATTEMPT is not a release: `document.file_open_attempted` says the checks passed and a read is
--   about to happen. Only `release_document_file_open` — which a signed-in client cannot call — records
--   that a response was let go.
create or replace function public.authorize_document_file_open(p_document_id uuid)
 returns table (opener text, storage_path text, mime_type text, size_bytes bigint, file_version integer,
                content_sha256 text, max_upload_bytes bigint, approval_id uuid, stored_size_bytes bigint,
                attempt_id uuid)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid  uuid := auth.uid();
  r      record;
  v_max  bigint;
  v_size bigint;
  v_id   uuid;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  select * into r from public.file_open_resolve(v_uid, p_document_id);
  if not found then
    raise exception 'file_not_available' using errcode = 'P0002';
  end if;
  select up.max_upload_bytes into v_max from public.upload_policy up where up.id = 1;
  -- What storage itself says the object weighs — the bound applied BEFORE any byte is read.
  select case when o.metadata->>'size' ~ '^[0-9]{1,18}$' then (o.metadata->>'size')::bigint end into v_size
    from storage.objects o where o.bucket_id = 'documents' and o.name = r.storage_path;
  insert into public.document_file_open_attempts
    (estate_id, document_id, caller_user_id, opener, approval_id, file_version, expires_at)
  values (r.estate_id, p_document_id, v_uid, r.opener, r.approval_id, r.file_version,
          clock_timestamp() + interval '2 minutes')
  returning id into v_id;
  perform public.write_audit('document.file_open_attempted', 'documents', p_document_id, r.estate_id,
    jsonb_build_object('severity', 'medium', 'opener', r.opener, 'file_version', r.file_version,
                       'approval_id', r.approval_id, 'grant_id', r.grant_id, 'attempt_id', v_id,
                       'via', 'authorize_document_file_open'));
  return query select r.opener, r.storage_path, r.mime_type, r.size_bytes, r.file_version,
                      r.content_sha256, v_max, r.approval_id, v_size, v_id;
end;
$function$;
revoke execute on function public.authorize_document_file_open(uuid) from public, anon, service_role;
grant  execute on function public.authorize_document_file_open(uuid) to authenticated;

-- ── release_document_file_open(attempt, digest) → boolean ───────────────────────────────  [API ONLY]
-- The LAST look, immediately before the verified buffer is handed to the response. Executable ONLY on
-- the API's server connection: a signed-in client cannot record that a file was released, nor report a
-- content mismatch. `p_content_sha256` is the SHA-256 the API computed over the buffer it is holding.
-- ★ THE CONNECTION IS NOT THE AUTHORIZATION. `p_attempt_id` names an attempt that the caller's OWN
--   signed-in session was authorized for; who that was is read from the attempt, and whether THAT
--   person may open the file is decided again, now. It answers yes only if:
--   · the attempt is unresolved and unexpired (one release per attempt);
--   · that person is still permitted, and the document is still THAT version;
--   · for a grantee, the live approval is THE SAME approval the attempt was authorized under (not a
--     newer one made after a Turn off), and that approval's digest equals the digest of the buffer.
-- A yes is recorded as `document.file_open_released`.
-- ★ CONTENT MISMATCH. Same live approval, same version, different bytes: the stored object is not what
--   the owner approved. That approval is ENDED (`content_mismatch`, final like every ending) and the
--   finding is audited. The owner must look at the file and choose again.
create or replace function public.release_document_file_open(
  p_attempt_id     uuid,
  p_content_sha256 text
)
 returns boolean
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  t    public.document_file_open_attempts%rowtype;
  r    record;
  v_id uuid;
begin
  if p_attempt_id is null or p_content_sha256 is null or p_content_sha256 !~ '^[0-9a-f]{64}$' then
    return false;
  end if;
  select * into t from public.document_file_open_attempts where id = p_attempt_id for update;
  if not found or t.resolved_at is not null or t.expires_at <= clock_timestamp() then
    return false;
  end if;
  select * into r from public.file_open_resolve(t.caller_user_id, t.document_id);
  if not found or r.file_version is distinct from t.file_version
     or r.approval_id is distinct from t.approval_id then
    update public.document_file_open_attempts
       set resolved_at = clock_timestamp(), outcome = 'refused' where id = t.id;
    return false;
  end if;
  if r.opener = 'grantee' and r.content_sha256 is distinct from p_content_sha256 then
    perform public.file_view_take_locks(r.estate_id);
    update public.document_file_view_approvals
       set ended_at = clock_timestamp(), ended_reason = 'content_mismatch'
     where id = r.approval_id and ended_at is null
    returning id into v_id;
    if v_id is not null then
      perform public.file_view_audit(t.caller_user_id, 'document.file_open_content_mismatch', t.document_id, r.estate_id,
        jsonb_build_object('severity', 'high', 'opener', r.opener, 'file_version', r.file_version,
                           'approval_id', r.approval_id, 'grant_id', r.grant_id, 'attempt_id', t.id,
                           'via', 'release_document_file_open'));
    end if;
    update public.document_file_open_attempts
       set resolved_at = clock_timestamp(), outcome = 'content_mismatch' where id = t.id;
    return false;
  end if;
  update public.document_file_open_attempts
     set resolved_at = clock_timestamp(), outcome = 'released' where id = t.id;
  perform public.file_view_audit(t.caller_user_id, 'document.file_open_released', t.document_id, r.estate_id,
    jsonb_build_object('severity', 'medium', 'opener', r.opener, 'file_version', r.file_version,
                       'approval_id', r.approval_id, 'grant_id', r.grant_id, 'attempt_id', t.id,
                       'content_sha256', p_content_sha256, 'via', 'release_document_file_open'));
  return true;
end;
$function$;
revoke execute on function public.release_document_file_open(uuid, text) from public, anon, authenticated;
grant  execute on function public.release_document_file_open(uuid, text) to service_role;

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
