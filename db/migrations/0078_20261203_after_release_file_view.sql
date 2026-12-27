-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- 0078 — THE OWNER'S ADVANCE INSTRUCTION: "let <person> open this file after my death" (Block 3).
--
-- STATUS: source only. Applied to no database. Runbook: docs/after-release-file-view.md.
--
-- ★ A SEPARATE RECORD FROM 0072'S IMMEDIATE APPROVAL. "Allow <person> to view this file" (0072) is
--   current access on a grant that is released now. An advance instruction is the owner's choice,
--   made while alive, that a named person may open the file once the estate is RELEASED after
--   verified death. It lives in its own table with its own confirmation table; neither record
--   creates, extends, revives or ends the other.
--
-- ★ OWNER DECISIONS, v1 (2026-12-03).
--   1. WHO. One person on a QUALIFYING grant: document-specific, `full_detail`, release condition
--      `after_verified_death`, active, and grantable to that role at the document's sensitivity. A
--      category grant or a role alone never qualifies. At most one active instruction per (document,
--      person).
--   2. WHEN IT CAN BE MADE. Only while the estate is in its normal living state
--      (`estate_lifecycle_state = 'active'`). Once a death process is underway the owner may WITHDRAW
--      an instruction but not create one. Nobody can withdraw after release; there is no executor or
--      operator override.
--   3. WHEN IT TAKES EFFECT. Only once the estate is RELEASED. Asked of the canonical predicate,
--      `release_condition_satisfied('after_verified_death', …, estate_lifecycle_state(e))`, which
--      in this repository is satisfied at `released` and at no earlier state (0054) — the same
--      question 0072 asks, and the only form the lifecycle audit admits for a disclosure decision
--      (a local `= 'released'` comparison is exactly what it refused in 0072's first draft). A
--      verified case, a dispatched notice, an open or elapsed challenge window: all refused, and the
--      verifier measures the predicate at each of them.
--   4. BOUND TO ONE FILE. The instruction names the file version and the SHA-256 of the bytes the
--      server read before the owner's dialog, exactly as 0072's confirmation does. A replaced file,
--      a revoked or re-bound grant, a lowered tier, a changed release condition, a sealed or
--      otherwise ineligible document ENDS it for good (ended_at, ended_reason). Restoring the grant
--      does not revive it. Stored bytes found to differ at an open end it too.
--   5. NEVER IMPLIED. Changing a grant to after-death creates no instruction; it is always a separate,
--      explicit owner choice. After release the person simply finds the Open control — the documents
--      route's existing hint — and is sent nothing.
--
-- ★ WHAT 0078 CHANGES IN 0072, AND WHY. Opening still has ONE door, `authorize_document_file_open`,
--   and ONE resolver, `file_open_resolve`. The resolver gains a third opener, 'instruction'; the
--   attempt records which instruction authorized it; the release compares its digest; the hint and
--   the owner's state read gain the instruction. Those five routines are re-created (three change
--   their result columns, which needs a drop), and the attempts table gains `instruction_id` and two
--   widened constraints. Every other 0072 object, rule and answer is unchanged, and the rollback
--   restores 0072's exact text.
--
-- ★ LOCKS. Every write here takes 0072's own estate lock (`file_view_take_locks`), so instructions,
--   approvals and every ending rule are ordered against each other, and the same READ COMMITTED
--   guard applies.
--
-- ★ NOT DEPENDENT ON 0073–0077. Needs 0072 only.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

do $guard$
declare v_missing text;
begin
  select string_agg(need.fn, ', ' order by need.fn) into v_missing
    from (values ('file_open_resolve'), ('authorize_document_file_open'), ('release_document_file_open'),
                 ('document_file_view_hints'), ('document_file_view_state'), ('file_view_take_locks'),
                 ('file_view_owner_is'), ('file_view_audit'), ('document_grantable'), ('estate_lifecycle_state'),
                 ('is_estate_owner'), ('write_audit')) as need(fn)
   where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                      where n.nspname = 'public' and p.proname = need.fn);
  if v_missing is not null then
    raise exception '0078_prerequisite_missing: % must exist before 0078 (apply 0072 first). Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
  select string_agg(need.t, ', ' order by need.t) into v_missing
    from (values ('document_file_open_attempts'), ('document_file_view_approvals'), ('documents'), ('access_grants'),
                 ('upload_policy')) as need(t)
   where to_regclass('public.' || need.t) is null;
  if v_missing is not null then
    raise exception '0078_prerequisite_missing: table(s) % must exist before 0078 (apply 0072 first). Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'documents' and column_name = 'file_version') then
    raise exception '0078_prerequisite_missing: documents.file_version (0072) must exist before 0078. Nothing has been changed.'
      using errcode = 'P0001';
  end if;
end
$guard$;

-- ── after_release_estate_living(estate) → boolean ───────────────────────────────────────  [INTERNAL]
-- Decision 2's PROCESS gate: is the estate in its normal living state, so that the owner may still
-- make a new instruction? It decides what the owner may DO, never what anyone may SEE — the one
-- lifecycle comparison here, kept in its own source file so the disclosure decisions below stay held
-- to the predicate-argument rule.
create or replace function public.after_release_estate_living(p_estate uuid)
 returns boolean
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  select public.estate_lifecycle_state(p_estate) = 'active';
$function$;
revoke execute on function public.after_release_estate_living(uuid) from public, anon, authenticated, service_role;

-- ── estate_lifecycle_after_release_rule() ── trigger ─────────────────────────────────────  [INTERNAL]
-- The same PROCESS gate, applied to consent in flight: once the estate leaves its living state (a death
-- case is opened), every pending confirmation for an advance instruction in that estate is spent for
-- good (`invalidated`). A dialog the owner opened while living cannot be confirmed later — not during the
-- case, and not after a rejected case returns the estate to active; a fresh dialog is required.
-- Confirmed instructions are NOT touched: the owner's decision stands, and only release makes it
-- effective. A REACTOR on the lifecycle table: it attaches a trigger and asks the gate above; it never
-- reads or writes the table, and decides nothing anyone may see.
create or replace function public.estate_lifecycle_after_release_rule()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if coalesce(public.after_release_estate_living(new.estate_id), false) then
    return null;
  end if;
  perform public.file_view_take_locks(new.estate_id);
  update public.document_file_view_instruction_confirmations
     set used_at = clock_timestamp(), outcome = 'invalidated'
   where estate_id = new.estate_id and used_at is null;
  return null;
end;
$function$;
revoke execute on function public.estate_lifecycle_after_release_rule() from public, anon, authenticated, service_role;

drop trigger if exists estate_lifecycle_after_release_rule on public.estate_lifecycle;
create trigger estate_lifecycle_after_release_rule
  after insert or update on public.estate_lifecycle
  for each row execute function public.estate_lifecycle_after_release_rule();

-- ── document_file_view_instructions ─────────────────────────────────────────────────────────────
create table if not exists public.document_file_view_instructions (
  id                     uuid        not null default gen_random_uuid(),
  estate_id              uuid        not null references public.estates(id)       on delete cascade,
  document_id            uuid        not null references public.documents(id)     on delete cascade,
  grantee_user_id        uuid        not null,
  grant_id               uuid        not null references public.access_grants(id) on delete cascade,
  file_version           integer     not null,
  content_sha256         text        not null,
  instructed_by_user_id  uuid        not null,
  instructed_at          timestamptz not null default clock_timestamp(),
  ended_at               timestamptz,
  ended_reason           text,
  constraint document_file_view_instructions_pkey primary key (id),
  constraint document_file_view_instructions_version_positive check (file_version >= 1),
  constraint document_file_view_instructions_digest_is_sha256 check (content_sha256 ~ '^[0-9a-f]{64}$'),
  constraint document_file_view_instructions_ended_pair check ((ended_at is null) = (ended_reason is null)),
  constraint document_file_view_instructions_reason check (
    ended_reason is null
    or ended_reason in ('owner_withdrew', 'file_replaced', 'binding_changed', 'eligibility_lost', 'content_mismatch', 'owner_changed'))
);
create unique index if not exists document_file_view_instructions_one_live
  on public.document_file_view_instructions (document_id, grantee_user_id) where ended_at is null;
create index if not exists document_file_view_instructions_estate_live
  on public.document_file_view_instructions (estate_id) where ended_at is null;
create index if not exists document_file_view_instructions_grant
  on public.document_file_view_instructions (grant_id);
alter table public.document_file_view_instructions enable row level security;
revoke all on table public.document_file_view_instructions from public, anon, authenticated, service_role;
comment on table public.document_file_view_instructions is
  'The owner''s advance instructions, "let <person> open this file after my death" (migration 0078). '
  'One live row per person and document, naming the grant, the file version and the SHA-256 of the '
  'bytes approved. Effective only once the estate is released. Ended — never deleted, never revived — '
  'when the owner withdraws it, the file is replaced, the grant is re-bound or stops qualifying, or '
  'the stored bytes differ. Separate from 0072''s immediate approvals. No client access.';

-- An ended instruction is final, and a live one can only be ended.
create or replace function public.document_file_view_instructions_guard()
 returns trigger
 language plpgsql
 set search_path to 'public'
as $function$
begin
  if old.ended_at is not null then
    raise exception 'after_release_instruction_ended_is_final' using errcode = 'P0001';
  end if;
  if (new.id, new.estate_id, new.document_id, new.grantee_user_id, new.grant_id, new.file_version,
      new.content_sha256, new.instructed_by_user_id, new.instructed_at)
     is distinct from
     (old.id, old.estate_id, old.document_id, old.grantee_user_id, old.grant_id, old.file_version,
      old.content_sha256, old.instructed_by_user_id, old.instructed_at) then
    raise exception 'after_release_instruction_immutable' using errcode = 'P0001';
  end if;
  return new;
end;
$function$;
revoke execute on function public.document_file_view_instructions_guard() from public, anon, authenticated, service_role;

drop trigger if exists document_file_view_instructions_guard on public.document_file_view_instructions;
create trigger document_file_view_instructions_guard
  before update on public.document_file_view_instructions
  for each row execute function public.document_file_view_instructions_guard();

-- ── document_file_view_instruction_confirmations ────────────────────────────────────────────────
-- The owner's confirmation for an instruction, held by the server exactly like 0072's: created by the
-- owner's own session, the digest attested by the API over the bytes it read BEFORE the dialog; the
-- id is the opaque single-use reference the dialog carries; 10 minutes; the requester's only. Any
-- answer to a confirm spends it, and withdrawing spends every outstanding one for that grant.
-- ★ Every path that ENDS an instruction also spends (`invalidated`) every pending confirmation it
--   covers — and so does a change of the estate's owner. A spent reference never completes, even if
--   eligibility is restored before Confirm: the owner must open a fresh dialog.
create table if not exists public.document_file_view_instruction_confirmations (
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
  constraint document_file_view_instruction_confirmations_pkey primary key (id),
  constraint document_file_view_instruction_confirmations_version_positive check (file_version >= 1),
  constraint document_file_view_instruction_confirmations_digest check (content_sha256 is null or content_sha256 ~ '^[0-9a-f]{64}$'),
  constraint document_file_view_instruction_confirmations_attested_pair check ((content_sha256 is null) = (attested_at is null)),
  constraint document_file_view_instruction_confirmations_used_pair check ((used_at is null) = (outcome is null)),
  constraint document_file_view_instruction_confirmations_outcome check (
    outcome is null or outcome in ('instructed', 'already_instructed', 'content_changed', 'withdrawn', 'invalidated'))
);
create index if not exists document_file_view_instruction_confirmations_estate
  on public.document_file_view_instruction_confirmations (estate_id);
alter table public.document_file_view_instruction_confirmations enable row level security;
revoke all on table public.document_file_view_instruction_confirmations from public, anon, authenticated, service_role;
comment on table public.document_file_view_instruction_confirmations is
  'Server-held confirmations for advance file-view instructions (migration 0078). Single use, 10 '
  'minutes, the requester''s only. No client access.';

-- ── document_file_open_attempts: an attempt names the instruction that authorized it ─────────────
alter table public.document_file_open_attempts add column if not exists instruction_id uuid;
do $c$
begin
  alter table public.document_file_open_attempts drop constraint if exists document_file_open_attempts_opener;
  alter table public.document_file_open_attempts add constraint document_file_open_attempts_opener
    check (opener in ('owner', 'grantee', 'instruction'));
  alter table public.document_file_open_attempts drop constraint if exists document_file_open_attempts_instruction;
  alter table public.document_file_open_attempts add constraint document_file_open_attempts_instruction
    check ((opener = 'instruction') = (instruction_id is not null));
end
$c$;

-- ── after_release_qualifies(grant) → boolean ────────────────────────────────────────────  [INTERNAL]
-- THE one definition of decision 1: could this grant carry an advance instruction? Asks nothing about
-- the lifecycle (that is decisions 2 and 3, asked where they apply) and nothing about the file.
create or replace function public.after_release_qualifies(p_grant uuid)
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
  if not found or g.status <> 'active' or g.document_id is null or g.visibility_tier <> 'full_detail'
     or g.release_condition is distinct from 'after_verified_death' then
    return false;
  end if;
  select d.sensitivity, d.estate_id into v_sens, v_estate from public.documents d where d.id = g.document_id;
  if not found or v_estate is distinct from g.estate_id then
    return false;
  end if;
  return coalesce(public.document_grantable(g.grantee_role, v_sens), false);
end;
$function$;
revoke execute on function public.after_release_qualifies(uuid) from public, anon, authenticated, service_role;

-- ── the ending rules, on documents and grants ───────────────────────────────────────────────────
-- Mirrors 0072's: a replaced file, a re-bound grant, or a grant / document that stops qualifying ENDS
-- the instruction for good. The lifecycle ends nothing: a death process that is rejected or halted
-- leaves the instruction exactly as it was.
create or replace function public.after_release_end_ineligible(p_estate uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  update public.document_file_view_instructions i
     set ended_at = clock_timestamp(), ended_reason = 'eligibility_lost'
   where i.estate_id = p_estate and i.ended_at is null and not public.after_release_qualifies(i.grant_id);
  -- ★ pending confirmations for a grant that no longer qualifies are spent for good.
  update public.document_file_view_instruction_confirmations c
     set used_at = clock_timestamp(), outcome = 'invalidated'
   where c.estate_id = p_estate and c.used_at is null and not public.after_release_qualifies(c.grant_id);
end;
$function$;
revoke execute on function public.after_release_end_ineligible(uuid) from public, anon, authenticated, service_role;

create or replace function public.documents_after_release_rule()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform public.file_view_take_locks(new.estate_id);
  if new.storage_path is distinct from old.storage_path then
    update public.document_file_view_instructions
       set ended_at = clock_timestamp(), ended_reason = 'file_replaced'
     where document_id = new.id and ended_at is null;
    update public.document_file_view_instruction_confirmations
       set used_at = clock_timestamp(), outcome = 'invalidated'
     where document_id = new.id and used_at is null;
  end if;
  perform public.after_release_end_ineligible(new.estate_id);
  if old.estate_id is distinct from new.estate_id then
    perform public.after_release_end_ineligible(old.estate_id);
  end if;
  return null;
end;
$function$;
revoke execute on function public.documents_after_release_rule() from public, anon, authenticated, service_role;

drop trigger if exists documents_after_release_rule on public.documents;
create trigger documents_after_release_rule
  after update on public.documents
  for each row
  when (old.sensitivity  is distinct from new.sensitivity
     or old.storage_path is distinct from new.storage_path
     or old.estate_id    is distinct from new.estate_id)
  execute function public.documents_after_release_rule();

create or replace function public.access_grants_after_release_rule()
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
    update public.document_file_view_instructions
       set ended_at = clock_timestamp(), ended_reason = 'binding_changed'
     where grant_id = old.id and ended_at is null;
    update public.document_file_view_instruction_confirmations
       set used_at = clock_timestamp(), outcome = 'invalidated'
     where grant_id = old.id and used_at is null;
  end if;
  perform public.after_release_end_ineligible(old.estate_id);
  return null;
end;
$function$;
revoke execute on function public.access_grants_after_release_rule() from public, anon, authenticated, service_role;

drop trigger if exists access_grants_after_release_rule on public.access_grants;
create trigger access_grants_after_release_rule
  after update on public.access_grants
  for each row
  when (old.document_id is not null or new.document_id is not null)
  execute function public.access_grants_after_release_rule();

-- A change of the estate's OWNER ends every live instruction in the estate (`owner_changed`) and spends
-- every pending confirmation: both were the former owner's decision, and that person can no longer
-- make it. Changing the owner back revives neither — an ended instruction is final (guard trigger).
create or replace function public.estates_after_release_rule()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform public.file_view_take_locks(new.id);
  update public.document_file_view_instructions
     set ended_at = clock_timestamp(), ended_reason = 'owner_changed'
   where estate_id = new.id and ended_at is null;
  update public.document_file_view_instruction_confirmations
     set used_at = clock_timestamp(), outcome = 'invalidated'
   where estate_id = new.id and used_at is null;
  return null;
end;
$function$;
revoke execute on function public.estates_after_release_rule() from public, anon, authenticated, service_role;

drop trigger if exists estates_after_release_rule on public.estates;
create trigger estates_after_release_rule
  after update on public.estates
  for each row
  when (old.owner_id is distinct from new.owner_id)
  execute function public.estates_after_release_rule();

-- ── after_release_check_binding(owner, estate, document, person, grant, version) ──────  [INTERNAL]
-- The instruction's counterpart of 0072's `file_view_check_binding`: ownership, the five identities,
-- decisions 1 and 2, a Vault file, and the version. Returns the grant row, or raises.
create or replace function public.after_release_check_binding(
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
  if not found or not public.file_view_owner_is(p_owner_id, g.estate_id) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;
  if g.estate_id is distinct from p_estate_id
     or g.document_id is distinct from p_document_id
     or g.grantee_user_id is distinct from p_grantee_user_id then
    raise exception 'file_view_binding_changed' using errcode = 'P0001';
  end if;
  -- Decision 2: only while the estate is in its normal living state.
  if not coalesce(public.after_release_estate_living(g.estate_id), false) then
    raise exception 'after_release_not_living' using errcode = 'P0001';
  end if;
  -- Decision 1.
  if not public.after_release_qualifies(p_grant_id) then
    raise exception 'after_release_not_eligible' using errcode = 'P0001';
  end if;
  select d.file_version, d.storage_path into v_version, v_path from public.documents d where d.id = g.document_id;
  if v_path is null or position('estates/' || g.estate_id::text || '/vault/' in v_path) <> 1 then
    raise exception 'after_release_not_eligible' using errcode = 'P0001';
  end if;
  if v_version is distinct from p_file_version then
    raise exception 'file_view_file_changed' using errcode = 'P0001';
  end if;
  return g;
end;
$function$;
revoke execute on function public.after_release_check_binding(uuid, uuid, uuid, uuid, uuid, integer) from public, anon, authenticated, service_role;

-- ── begin_after_release_file_view(estate, document, person, grant, version) ───────────────  [OWNER]
create or replace function public.begin_after_release_file_view(
  p_estate_id       uuid,
  p_document_id     uuid,
  p_grantee_user_id uuid,
  p_grant_id        uuid,
  p_file_version    integer
)
 returns table (confirmation_id uuid, storage_path text, stored_size_bytes bigint, max_upload_bytes bigint,
                already_instructed boolean, expires_at timestamptz)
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
  g := public.after_release_check_binding(v_uid, p_estate_id, p_document_id, p_grantee_user_id, p_grant_id, p_file_version);
  if exists (select 1 from public.document_file_view_instructions i
              where i.document_id = g.document_id and i.grantee_user_id = g.grantee_user_id and i.ended_at is null) then
    return query select null::uuid, null::text, null::bigint, null::bigint, true, null::timestamptz;
    return;
  end if;
  select d.storage_path into v_path from public.documents d where d.id = g.document_id;
  select case when o.metadata->>'size' ~ '^[0-9]{1,18}$' then (o.metadata->>'size')::bigint end into v_size
    from storage.objects o where o.bucket_id = 'documents' and o.name = v_path;
  select up.max_upload_bytes into v_max from public.upload_policy up where up.id = 1;
  insert into public.document_file_view_instruction_confirmations
    (estate_id, document_id, grantee_user_id, grant_id, file_version, requested_by_user_id, expires_at)
  values (g.estate_id, g.document_id, g.grantee_user_id, g.id, p_file_version, v_uid, v_exp)
  returning id into v_id;
  perform public.write_audit('document.after_release_approval_read', 'documents', g.document_id, g.estate_id,
    jsonb_build_object('severity', 'medium', 'grant_id', g.id, 'grantee_user_id', g.grantee_user_id,
                       'file_version', p_file_version, 'confirmation_id', v_id, 'phase', 'confirmation',
                       'via', 'begin_after_release_file_view'));
  return query select v_id, v_path, v_size, v_max, false, v_exp;
end;
$function$;
revoke execute on function public.begin_after_release_file_view(uuid, uuid, uuid, uuid, integer) from public, anon, service_role;
grant  execute on function public.begin_after_release_file_view(uuid, uuid, uuid, uuid, integer) to authenticated;

-- ── attest_after_release_file_view(confirmation, digest) → boolean ─────────────────────  [API ONLY]
create or replace function public.attest_after_release_file_view(p_confirmation_id uuid, p_content_sha256 text)
 returns boolean
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  c public.document_file_view_instruction_confirmations%rowtype;
begin
  if p_content_sha256 is null or p_content_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  select * into c from public.document_file_view_instruction_confirmations where id = p_confirmation_id for update;
  if not found or c.used_at is not null or c.attested_at is not null or c.expires_at <= clock_timestamp() then
    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
  end if;
  perform public.after_release_check_binding(c.requested_by_user_id, c.estate_id, c.document_id,
                                             c.grantee_user_id, c.grant_id, c.file_version);
  update public.document_file_view_instruction_confirmations
     set content_sha256 = p_content_sha256, attested_at = clock_timestamp()
   where id = c.id;
  return true;
end;
$function$;
revoke execute on function public.attest_after_release_file_view(uuid, text) from public, anon, authenticated;
grant  execute on function public.attest_after_release_file_view(uuid, text) to service_role;

-- ── authorize_after_release_file_view_confirm(confirmation) ──────────────────────────────  [OWNER]
-- The owner pressed Confirm. Under the estate lock, the reference read again: theirs, attested,
-- unexpired; everything it names still true. Hands the API the object for the second read.
create or replace function public.authorize_after_release_file_view_confirm(p_confirmation_id uuid)
 returns table (storage_path text, stored_size_bytes bigint, max_upload_bytes bigint, already_instructed boolean)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid   uuid := auth.uid();
  c       public.document_file_view_instruction_confirmations%rowtype;
  g       public.access_grants%rowtype;
  v_path  text;
  v_size  bigint;
  v_max   bigint;
  v_spent integer;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  select * into c from public.document_file_view_instruction_confirmations where id = p_confirmation_id;
  if not found or c.requested_by_user_id is distinct from v_uid then
    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
  end if;

  perform public.file_view_take_locks(c.estate_id);
  select * into c from public.document_file_view_instruction_confirmations where id = p_confirmation_id for update;
  if not found or c.requested_by_user_id is distinct from v_uid or c.attested_at is null
     or c.expires_at <= clock_timestamp() then
    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
  end if;
  g := public.after_release_check_binding(v_uid, c.estate_id, c.document_id, c.grantee_user_id, c.grant_id, c.file_version);
  if exists (select 1 from public.document_file_view_instructions i
              where i.document_id = g.document_id and i.grantee_user_id = g.grantee_user_id and i.ended_at is null) then
    update public.document_file_view_instruction_confirmations
       set used_at = clock_timestamp(), outcome = 'already_instructed'
     where id = c.id and used_at is null;
    get diagnostics v_spent = row_count;
    if v_spent <> 1 then
      raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
    end if;
    return query select null::text, null::bigint, null::bigint, true;
    return;
  end if;
  if c.used_at is not null then
    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
  end if;
  select d.storage_path into v_path from public.documents d where d.id = g.document_id;
  select case when o.metadata->>'size' ~ '^[0-9]{1,18}$' then (o.metadata->>'size')::bigint end into v_size
    from storage.objects o where o.bucket_id = 'documents' and o.name = v_path;
  select up.max_upload_bytes into v_max from public.upload_policy up where up.id = 1;
  perform public.write_audit('document.after_release_approval_read', 'documents', g.document_id, g.estate_id,
    jsonb_build_object('severity', 'medium', 'grant_id', g.id, 'grantee_user_id', g.grantee_user_id,
                       'file_version', c.file_version, 'confirmation_id', c.id, 'phase', 'confirm',
                       'via', 'authorize_after_release_file_view_confirm'));
  return query select v_path, v_size, v_max, false;
end;
$function$;
revoke execute on function public.authorize_after_release_file_view_confirm(uuid) from public, anon, service_role;
grant  execute on function public.authorize_after_release_file_view_confirm(uuid) to authenticated;

-- ── complete_after_release_file_view(confirmation, digest) → text ──────────────────────  [API ONLY]
-- Records the instruction. Who is instructing is read from the confirmation; after the estate lock,
-- ownership, the binding, decisions 1 and 2 and the version are asked again. Changed bytes are refused.
create or replace function public.complete_after_release_file_view(p_confirmation_id uuid, p_content_sha256 text)
 returns text
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  c    public.document_file_view_instruction_confirmations%rowtype;
  g    public.access_grants%rowtype;
  v_id uuid;
begin
  if p_content_sha256 is null or p_content_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  select * into c from public.document_file_view_instruction_confirmations where id = p_confirmation_id;
  if not found then
    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
  end if;
  if not public.file_view_owner_is(c.requested_by_user_id, c.estate_id) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;

  perform public.file_view_take_locks(c.estate_id);
  select * into c from public.document_file_view_instruction_confirmations where id = p_confirmation_id for update;
  if not found or c.attested_at is null or c.used_at is not null or c.expires_at <= clock_timestamp() then
    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';
  end if;
  g := public.after_release_check_binding(c.requested_by_user_id, c.estate_id, c.document_id,
                                          c.grantee_user_id, c.grant_id, c.file_version);

  select i.id into v_id from public.document_file_view_instructions i
   where i.document_id = g.document_id and i.grantee_user_id = g.grantee_user_id and i.ended_at is null;
  if found then
    update public.document_file_view_instruction_confirmations
       set used_at = clock_timestamp(), outcome = 'already_instructed' where id = c.id;
    return 'already_instructed';
  end if;

  if p_content_sha256 is distinct from c.content_sha256 then
    update public.document_file_view_instruction_confirmations
       set used_at = clock_timestamp(), outcome = 'content_changed' where id = c.id;
    perform public.file_view_audit(c.requested_by_user_id, 'document.after_release_confirmation_content_changed',
      g.document_id, g.estate_id,
      jsonb_build_object('severity', 'high', 'confirmation_id', c.id, 'grant_id', g.id,
                         'grantee_user_id', g.grantee_user_id, 'file_version', c.file_version,
                         'via', 'complete_after_release_file_view'));
    return 'content_changed';
  end if;

  insert into public.document_file_view_instructions
    (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, instructed_by_user_id)
  values (g.estate_id, g.document_id, g.grantee_user_id, g.id, c.file_version, c.content_sha256, c.requested_by_user_id)
  returning id into v_id;
  update public.document_file_view_instruction_confirmations
     set used_at = clock_timestamp(), outcome = 'instructed' where id = c.id;
  perform public.file_view_audit(c.requested_by_user_id, 'document.after_release_instructed', g.document_id, g.estate_id,
    jsonb_build_object('severity', 'high', 'instruction_id', v_id, 'confirmation_id', c.id, 'grant_id', g.id,
                       'grantee_user_id', g.grantee_user_id, 'file_version', c.file_version,
                       'content_sha256', c.content_sha256, 'via', 'complete_after_release_file_view'));
  return 'instructed';
end;
$function$;
revoke execute on function public.complete_after_release_file_view(uuid, text) from public, anon, authenticated;
grant  execute on function public.complete_after_release_file_view(uuid, text) to service_role;

-- ── withdraw_after_release_file_view(grant) → text ──────────────────────────────────────  [OWNER]
-- The owner withdraws. Allowed at any time before release — a running death process included — and
-- never after it (`after_release_released`). Spends every outstanding confirmation for the grant.
-- A grant re-bound while the call waited for the lock is refused (`file_view_binding_changed`).
-- ★ Ownership and the grant's binding are read again UNDER the estate lock: a check made before the
--   lock is stale by the time anything is written. A stale caller changes nothing and gets the same
--   refusal as any non-owner; an instruction no longer naming what its grant names is not touched.
create or replace function public.withdraw_after_release_file_view(p_grant_id uuid)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  g     public.access_grants%rowtype;
  v_id     uuid;
  v_n      integer;
  v_estate uuid;
  v_doc    uuid;
  v_person uuid;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  select * into g from public.access_grants where id = p_grant_id;
  if not found or not public.is_estate_owner(g.estate_id) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;

  -- The ORIGINAL binding, as the owner asked about it.
  v_estate := g.estate_id; v_doc := g.document_id; v_person := g.grantee_user_id;
  perform public.file_view_take_locks(v_estate);
  -- AFTER the lock: the grant and ownership, read again — and the grant still in the estate locked.
  select * into g from public.access_grants where id = p_grant_id;
  if not found or g.estate_id is distinct from v_estate or not public.is_estate_owner(g.estate_id) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;
  -- …and still naming the document and person the owner asked about. A grant re-bound while this call
  -- waited now carries SOMEONE ELSE's instruction and confirmations: touch nothing, refuse.
  if g.document_id is distinct from v_doc or g.grantee_user_id is distinct from v_person then
    raise exception 'file_view_binding_changed' using errcode = 'P0001';
  end if;
  if coalesce(public.release_condition_satisfied(
       'after_verified_death', null, 'standard', public.estate_lifecycle_state(g.estate_id)), false) then
    raise exception 'after_release_released' using errcode = 'P0001';
  end if;
  update public.document_file_view_instructions
     set ended_at = clock_timestamp(), ended_reason = 'owner_withdrew'
   where grant_id = p_grant_id and ended_at is null
     and estate_id = g.estate_id and document_id = g.document_id and grantee_user_id = g.grantee_user_id
  returning id into v_id;
  update public.document_file_view_instruction_confirmations
     set used_at = clock_timestamp(), outcome = 'withdrawn'
   where grant_id = p_grant_id and used_at is null;
  get diagnostics v_n = row_count;
  if v_id is null then
    return 'not_instructed';
  end if;
  perform public.write_audit('document.after_release_withdrawn', 'documents', g.document_id, g.estate_id,
    jsonb_build_object('severity', 'medium', 'instruction_id', v_id, 'grant_id', g.id,
                       'grantee_user_id', g.grantee_user_id, 'confirmations_spent', v_n,
                       'via', 'withdraw_after_release_file_view'));
  return 'withdrawn';
end;
$function$;
revoke execute on function public.withdraw_after_release_file_view(uuid) from public, anon, service_role;
grant  execute on function public.withdraw_after_release_file_view(uuid) to authenticated;

-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- 0072's open path, extended by ONE opener. The routines below are 0072's own, re-created; every
-- line that is new is marked ★0078. The rollback restores 0072's text exactly.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

-- ── file_open_resolve(person, document) ─────────────────────────────────────────────────  [INTERNAL]
--   owner       : the estate owner, for a file under that estate's Vault.
--   grantee     : a live 0072 approval … (unchanged).
--   instruction : ★0078 the estate is RELEASED (the canonical after-death predicate), a live instruction for this person and
--                 document names the document's CURRENT version, and its grant is still theirs, still on
--                 this document, and still qualifies.
drop function if exists public.file_open_resolve(uuid, uuid);
create function public.file_open_resolve(p_user_id uuid, p_document_id uuid)
 returns table (opener text, approval_id uuid, grant_id uuid, estate_id uuid, storage_path text,
                mime_type text, size_bytes bigint, file_version integer, content_sha256 text,
                instruction_id uuid)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  d     public.documents%rowtype;
  a     public.document_file_view_approvals%rowtype;
  i     public.document_file_view_instructions%rowtype;
  g     public.access_grants%rowtype;
begin
  if p_user_id is null or p_document_id is null then return; end if;
  select * into d from public.documents doc where doc.id = p_document_id;
  if not found then return; end if;
  if d.storage_path is null or position('estates/' || d.estate_id::text || '/vault/' in d.storage_path) <> 1 then
    return;
  end if;

  if public.file_view_owner_is(p_user_id, d.estate_id) then
    return query select 'owner'::text, null::uuid, null::uuid, d.estate_id, d.storage_path,
                        d.mime_type, d.size_bytes, d.file_version, null::text, null::uuid;
    return;
  end if;

  select * into a from public.document_file_view_approvals ap
   where ap.document_id = d.id and ap.grantee_user_id = p_user_id and ap.ended_at is null;
  if found and a.file_version = d.file_version then
    select * into g from public.access_grants ag where ag.id = a.grant_id;
    if found and g.grantee_user_id = p_user_id and g.document_id = d.id and public.file_view_eligible(a.grant_id) then
      return query select 'grantee'::text, a.id, a.grant_id, d.estate_id, d.storage_path,
                          d.mime_type, d.size_bytes, d.file_version, a.content_sha256, null::uuid;
      return;
    end if;
  end if;

  -- ★0078 the owner's advance instruction, effective only once the estate is released.
  if not coalesce(public.release_condition_satisfied(
       'after_verified_death', null, 'standard', public.estate_lifecycle_state(d.estate_id)), false) then
    return;
  end if;
  select * into i from public.document_file_view_instructions it
   where it.document_id = d.id and it.grantee_user_id = p_user_id and it.ended_at is null;
  if not found or i.file_version is distinct from d.file_version then return; end if;
  select * into g from public.access_grants ag where ag.id = i.grant_id;
  if not found or g.grantee_user_id is distinct from p_user_id or g.document_id is distinct from d.id then return; end if;
  if not public.after_release_qualifies(i.grant_id) then return; end if;

  return query select 'instruction'::text, null::uuid, i.grant_id, d.estate_id, d.storage_path,
                      d.mime_type, d.size_bytes, d.file_version, i.content_sha256, i.id;
end;
$function$;
revoke execute on function public.file_open_resolve(uuid, uuid) from public, anon, authenticated, service_role;

-- ── authorize_document_file_open(document) ──────────────────────────────────────────────  [CALLER]
-- 0072's, with ★0078 the attempt (and the audit row) naming the instruction, and the result carrying it.
drop function if exists public.authorize_document_file_open(uuid);
create function public.authorize_document_file_open(p_document_id uuid)
 returns table (opener text, storage_path text, mime_type text, size_bytes bigint, file_version integer,
                content_sha256 text, max_upload_bytes bigint, approval_id uuid, stored_size_bytes bigint,
                attempt_id uuid, instruction_id uuid)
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
  select case when o.metadata->>'size' ~ '^[0-9]{1,18}$' then (o.metadata->>'size')::bigint end into v_size
    from storage.objects o where o.bucket_id = 'documents' and o.name = r.storage_path;
  insert into public.document_file_open_attempts
    (estate_id, document_id, caller_user_id, opener, approval_id, instruction_id, file_version, expires_at)
  values (r.estate_id, p_document_id, v_uid, r.opener, r.approval_id, r.instruction_id, r.file_version,
          clock_timestamp() + interval '2 minutes')
  returning id into v_id;
  perform public.write_audit('document.file_open_attempted', 'documents', p_document_id, r.estate_id,
    jsonb_build_object('severity', 'medium', 'opener', r.opener, 'file_version', r.file_version,
                       'approval_id', r.approval_id, 'instruction_id', r.instruction_id, 'grant_id', r.grant_id,
                       'attempt_id', v_id, 'via', 'authorize_document_file_open'));
  return query select r.opener, r.storage_path, r.mime_type, r.size_bytes, r.file_version,
                      r.content_sha256, v_max, r.approval_id, v_size, v_id, r.instruction_id;
end;
$function$;
revoke execute on function public.authorize_document_file_open(uuid) from public, anon, service_role;
grant  execute on function public.authorize_document_file_open(uuid) to authenticated;

-- ── release_document_file_open(attempt, digest) → boolean ───────────────────────────────  [API ONLY]
-- 0072's, with ★0078 the same instruction required, and the instruction's digest compared (a mismatch
-- ends THAT instruction, `content_mismatch`, and is audited).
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
     or r.approval_id is distinct from t.approval_id
     or r.instruction_id is distinct from t.instruction_id then
    update public.document_file_open_attempts
       set resolved_at = clock_timestamp(), outcome = 'refused' where id = t.id;
    return false;
  end if;
  if r.opener in ('grantee', 'instruction') and r.content_sha256 is distinct from p_content_sha256 then
    perform public.file_view_take_locks(r.estate_id);
    if r.opener = 'grantee' then
      update public.document_file_view_approvals
         set ended_at = clock_timestamp(), ended_reason = 'content_mismatch'
       where id = r.approval_id and ended_at is null
      returning id into v_id;
    else
      update public.document_file_view_instructions
         set ended_at = clock_timestamp(), ended_reason = 'content_mismatch'
       where id = r.instruction_id and ended_at is null
      returning id into v_id;
    end if;
    if v_id is not null then
      perform public.file_view_audit(t.caller_user_id, 'document.file_open_content_mismatch', t.document_id, r.estate_id,
        jsonb_build_object('severity', 'high', 'opener', r.opener, 'file_version', r.file_version,
                           'approval_id', r.approval_id, 'instruction_id', r.instruction_id, 'grant_id', r.grant_id,
                           'attempt_id', t.id, 'via', 'release_document_file_open'));
    end if;
    update public.document_file_open_attempts
       set resolved_at = clock_timestamp(), outcome = 'content_mismatch' where id = t.id;
    return false;
  end if;
  update public.document_file_open_attempts
     set resolved_at = clock_timestamp(), outcome = 'released' where id = t.id;
  perform public.file_view_audit(t.caller_user_id, 'document.file_open_released', t.document_id, r.estate_id,
    jsonb_build_object('severity', 'medium', 'opener', r.opener, 'file_version', r.file_version,
                       'approval_id', r.approval_id, 'instruction_id', r.instruction_id, 'grant_id', r.grant_id,
                       'attempt_id', t.id, 'content_sha256', p_content_sha256, 'via', 'release_document_file_open'));
  return true;
end;
$function$;
revoke execute on function public.release_document_file_open(uuid, text) from public, anon, authenticated;
grant  execute on function public.release_document_file_open(uuid, text) to service_role;

-- ── document_file_view_hints(estate) ──────────────────────────────────────────────────── [CALLER]
-- 0072's display hint, now asked of the RESOLVER itself for each document, so the Open control appears
-- exactly when an open would be authorized — for an instruction, only after release (★0078).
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
  return query
    select d.id
      from public.documents d
     where d.estate_id = p_estate_id
       and position('estates/' || d.estate_id::text || '/vault/' in d.storage_path) = 1
       and exists (select 1 from public.file_open_resolve(v_uid, d.id));
end;
$function$;
revoke execute on function public.document_file_view_hints(uuid) from public, anon, service_role;
grant  execute on function public.document_file_view_hints(uuid) to authenticated;

-- ── document_file_view_state(document) ──────────────────────────────────────────────────  [OWNER]
-- 0072's, every existing column unchanged, ★0078 plus three per grant:
--   after_release_eligible     an instruction could be created now (decisions 1 + 2, a Vault file);
--   after_release_instructed   a live instruction for this grant on the CURRENT version;
--   after_release_withdrawable instructed, and the estate is not released.
drop function if exists public.document_file_view_state(uuid);
create function public.document_file_view_state(p_document_id uuid)
 returns table (grant_id uuid, eligible boolean, allowed boolean, file_version integer,
                estate_id uuid, document_id uuid, grantee_user_id uuid,
                after_release_eligible boolean, after_release_instructed boolean, after_release_withdrawable boolean)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_estate   uuid;
  v_version  integer;
  v_path     text;
  v_released boolean;
begin
  if auth.uid() is null then raise exception 'auth_required' using errcode = '42501'; end if;
  select d.estate_id, d.file_version, d.storage_path into v_estate, v_version, v_path from public.documents d where d.id = p_document_id;
  if not found or not public.is_estate_owner(v_estate) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;
  v_released := coalesce(public.release_condition_satisfied(
                  'after_verified_death', null, 'standard', public.estate_lifecycle_state(v_estate)), false);
  return query
    select g.id,
           public.file_view_eligible(g.id) and not v_released,
           exists (select 1 from public.document_file_view_approvals a
                    where a.grant_id = g.id and a.ended_at is null and a.file_version = v_version),
           v_version, v_estate, p_document_id, g.grantee_user_id,
           coalesce(public.after_release_estate_living(v_estate), false) and public.after_release_qualifies(g.id)
             and v_path is not null and position('estates/' || v_estate::text || '/vault/' in v_path) = 1,
           x.instructed,
           x.instructed and not v_released
      from public.access_grants g
      cross join lateral (
        select exists (select 1 from public.document_file_view_instructions i
                        where i.grant_id = g.id and i.ended_at is null and i.file_version = v_version) as instructed) x
     where g.document_id = p_document_id and g.status = 'active';
end;
$function$;
revoke execute on function public.document_file_view_state(uuid) from public, anon, service_role;
grant  execute on function public.document_file_view_state(uuid) to authenticated;
