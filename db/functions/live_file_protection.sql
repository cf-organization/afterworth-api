-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- LIVE FILE PROTECTION — a stored object that a `documents` row points at is never deleted, and an
-- object that has been claimed for deletion can never be attached to a `documents` row.
-- Migration 0070. Source of truth — re-apply on DB reset.
--
-- ★ THE DEFECT. Three code paths remove bytes from the `documents` bucket with the service role:
--     · the owner-immediate purge   (api/claims purge_document, after delete/replace)
--     · the scheduled purge drain   (api/claims drain_outboxes, the cron backstop)
--     · the orphan sweep            (api/claims sweep_orphans, confirm mode)
--   Each removed whatever PATH it was handed. None asked whether a `documents` row points at that path
--   NOW. And nothing stopped a path that was queued for deletion from being attached again:
--   `replace_vault_document` only requires the new path to differ from the CURRENT one, so replacing
--   A→B (which queues A) and then B→A was accepted — and the still-pending purge of A then deleted the
--   live file. The orphan sweep listed candidates and removed them in a later step, so an object
--   attached between the two was removed as well.
--
-- ★ TWO RULES, ENFORCED ON THE TABLES SO EVERY WRITER IS COVERED — the vault RPCs, the claim-evidence
--   submit, and any direct write alike:
--     1. ATTACH is refused for a path that is claimed for deletion (any `storage_deletion_outbox` row
--        for it, in ANY status, any `storage_orphan_claims` row, or any
--        `storage_removal_authorizations` row).                                → storage_path_claimed_for_deletion
--     2. A CLAIM is refused for a path a `documents` row points at.            → storage_path_live
--   Both take the same per-path transaction lock first and then read current state, so an attach and a
--   claim racing for one path are ordered: whichever commits first wins and the other is refused.
--
-- ★ ONE GATE BEFORE THE REMOVER, AND ITS ANSWER OUTLIVES ITS TRANSACTION. `authorize_storage_removal`
--   answers, per path: is it claimed for deletion AND not live? Only then may the service-role remove be
--   called. But the remove is a SEPARATE call to another service: the gate's transaction — and its path
--   lock — ends when the RPC returns, BEFORE storage acts. A claim that can change in that gap is not an
--   authorization. An outbox row can be repointed by the service role, and it is deleted with its estate
--   (ON DELETE CASCADE); either would make the path attachable again while its remove is still in flight.
--   So before the gate answers `removable: true` it writes, under the same path lock as its liveness
--   check, a row in `storage_removal_authorizations` for that exact bucket and path. That row is
--   IMMUTABLE — no role holds a privilege on the table and a trigger refuses UPDATE, DELETE and TRUNCATE —
--   and it has no foreign key, so nothing that happens to the queue or the estate can take it back.
--   Rule 1 reads it. A path that has been released to the remover is never attachable again.
--   A live path never acquires one: the gate checks liveness first, and the table refuses it besides.
--   The row holds a SHA-256 DIGEST of the exact bucket and path, never the path: it is kept for good, and
--   a path contains an estate id and a document id that should not outlive the estate.
--
-- ★ COMPLETION IS BOUND TO WHAT WAS ACTUALLY REMOVED. The queue row can change between the read that
--   named a path and the write that records the result. `record_storage_purge_outcome` therefore takes the
--   queue item's id AND the bucket and path that were handed to storage, and changes a row only when all
--   three still match. Anything else is answered by name — row_missing, row_repointed, already_purged,
--   not_authorized — and changes nothing: no other item is updated, and a late failure never reverses a
--   recorded success. Only the service role may call it: the server that called storage attests that it did.
--
-- ★ A PROTECTED ROW IS NOT A STORAGE ATTEMPT. A row the gate refuses is counted in `protected_count` /
--   `protected_at`, never in `attempts`, so a standing conflict spends no retry budget. The drain's batch
--   (`select_storage_purge_batch`) puts never-refused rows first and refused rows after them, least
--   recently checked first, so refused rows cannot occupy the batch ahead of rows that can be removed.
--
-- ★ A QUEUE ROW CLAIMS ONLY ITS OWN ESTATE'S FILES. Document keys are estate-scoped:
--   `estates/<estate id>/…`. A row in `storage_deletion_outbox` carries an `estate_id`, and the owner gate
--   authorizes by THAT estate. So the estate in the path must be the row's estate. Three places hold it:
--     · the queue's guard refuses a new or changed row whose path names another estate — including a
--       change of `estate_id` alone;                                          → storage_path_estate_mismatch
--     · a row that is ALREADY inconsistent (written before this rule) is not a claim: it does not make its
--       path removable, the scheduled drain does not select it, and it does not block the rightful estate
--       from attaching that path;
--     · `authorize_owner_purge` refuses it, after the ownership check.
--   The admin orphan sweep has no estate and is untouched: its claims live in `storage_orphan_claims`.
--
-- ★ READ COMMITTED ONLY, AND IT SAYS SO. The ordering relies on reading current state after the lock.
--   At REPEATABLE READ or SERIALIZABLE a transaction keeps the view it had before it waited, so the
--   check would be made against stale rows. The lock step therefore REFUSES any other isolation level
--   (storage_path_guard_isolation_unsupported) rather than proceed on a stale view. Nothing in this
--   repository sets an isolation level; the deployed default is a rollout check.
--
-- ★ WHAT THIS DOES NOT DO. No file version, no digest, no approval, no viewer. It does not move or
--   re-key any object and does not change a single existing row (it adds two columns to the queue, both
--   defaulted). Rows that ALREADY violate rule 1
--   (a live path with a pending purge) are left as they are and are simply never released by the gate.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

-- ── storage_orphan_claims ────────────────────────────────────────────────────────────────────────
-- The orphan sweep's claim on an unreferenced object, taken BEFORE its bytes are removed. It is what
-- makes rule 1 hold for swept objects: an orphan has no `documents` row and (often) no estate row, so
-- it cannot live in `storage_deletion_outbox`, whose estate_id is NOT NULL with a foreign key.
create table if not exists public.storage_orphan_claims (
  object_path  text        primary key,
  claimed_by   uuid        not null,
  claimed_at   timestamptz not null default now(),
  status       text        not null default 'pending' check (status in ('pending', 'purged', 'failed')),
  attempts     integer     not null default 0,
  last_error   text,
  purged_at    timestamptz
);
alter table public.storage_orphan_claims enable row level security;   -- no policy: no client reads or writes it
-- ★ EVERY GRANT BELOW IS STATED, NOT INHERITED. PostgreSQL grants EXECUTE on a new function to PUBLIC by
--   default, and a project's default privileges may hand new tables and functions to anon, authenticated
--   and service_role as well. Who may claim a path must not depend on which defaults a database happens
--   to carry, so each object is revoked from all four and then granted to exactly the role that needs it.
revoke all on table public.storage_orphan_claims from public, anon, authenticated, service_role;
comment on table public.storage_orphan_claims is
  'Orphan-sweep claims on unreferenced documents-bucket objects (migration 0070). A row here means the '
  'path is claimed for deletion: it can never be attached to a documents row. Written only by '
  'claim_orphan_storage_objects / record_orphan_claim_result. No client access.';

-- ── storage_deletion_outbox · protected tracking ─────────────────────────────────────────────────
-- Refusals by the gate, kept apart from `attempts` (which counts calls made to storage).
alter table public.storage_deletion_outbox add column if not exists protected_count integer not null default 0;
alter table public.storage_deletion_outbox add column if not exists protected_at    timestamptz;

-- ── storage_removal_digest(bucket, path) → bytea ─────────────────────────────────────────  [INTERNAL]
-- SHA-256 over an UNAMBIGUOUS encoding of the exact bucket and path: each as UTF-8 bytes, each preceded
-- by its byte length as a 4-byte big-endian integer. ('a','bc') and ('ab','c') therefore differ, as do a
-- path and the same path with a trailing byte. No normalisation: the exact strings, or a different digest.
create or replace function public.storage_removal_digest(p_bucket text, p_path text)
 returns bytea
 language sql
 immutable
 strict
 set search_path to 'public'
as $function$
  select sha256(
       int4send(octet_length(convert_to(p_bucket, 'UTF8'))) || convert_to(p_bucket, 'UTF8')
    || int4send(octet_length(convert_to(p_path,   'UTF8'))) || convert_to(p_path,   'UTF8'));
$function$;
revoke execute on function public.storage_removal_digest(text, text) from public, anon, authenticated, service_role;

-- ── storage_removal_authorizations ───────────────────────────────────────────────────────────────
-- The gate's answer, made durable. One row per (bucket, path) the gate has released to the remover,
-- held as a digest. Written ONLY by authorize_storage_removal, never changed, never removed. Deliberately
-- no foreign key and no status: it must survive the outbox row, the orphan claim and the estate, and a
-- retry needs nothing from it but its existence. No bucket, path, estate id or document id is stored.
create table if not exists public.storage_removal_authorizations (
  path_digest   bytea       not null,
  authorized_at timestamptz not null default now(),
  constraint storage_removal_authorizations_pkey primary key (path_digest),
  constraint storage_removal_authorizations_digest_is_sha256 check (octet_length(path_digest) = 32)
);
alter table public.storage_removal_authorizations enable row level security;   -- no policy: no client reads or writes it
revoke all on table public.storage_removal_authorizations from public, anon, authenticated, service_role;
comment on table public.storage_removal_authorizations is
  'Immutable record that the removal gate released one exact bucket and path to the storage remover '
  '(migration 0070), held as a SHA-256 digest of a length-prefixed encoding of the two — never the path. '
  'While a row exists that path can never be attached to a documents row. Written only by '
  'authorize_storage_removal; UPDATE, DELETE and TRUNCATE are refused by trigger. No client access.';

-- ── storage_path_guard_lock(path) ────────────────────────────────────────────────────────  [INTERNAL]
create or replace function public.storage_path_guard_lock(p_path text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'storage_path_guard_isolation_unsupported'
      using errcode = '0A000',
            detail  = 'Attaching or claiming a stored object requires READ COMMITTED; this transaction is '
                      || current_setting('transaction_isolation') || '.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('aw:documents-bucket:' || coalesce(p_path, ''), 0));
end;
$function$;
revoke execute on function public.storage_path_guard_lock(text) from public, anon, authenticated, service_role;

-- ── storage_outbox_estate_consistent(estate, bucket, path) → boolean ─────────────────────  [INTERNAL]
-- Is this queue row's path one its own estate could own? Governs the `documents` bucket and keys under
-- `estates/`. True only when the key continues with exactly the row's estate id, in its canonical
-- lower-case text form, and a slash. A key under `estates/` with no well-formed id, an id in another
-- case, or another estate's id is inconsistent. Keys outside `estates/` and other buckets are not
-- estate-scoped and are not judged here.
create or replace function public.storage_outbox_estate_consistent(p_estate uuid, p_bucket text, p_path text)
 returns boolean
 language sql
 immutable
 set search_path to 'public'
as $function$
  select coalesce(
       p_bucket is distinct from 'documents'
    or left(p_path, 8) <> 'estates/'
    or coalesce(substring(p_path from '^estates/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/') = p_estate::text, false),
    false);
$function$;
revoke execute on function public.storage_outbox_estate_consistent(uuid, text, text) from public, anon, authenticated, service_role;

-- ── storage_path_is_live(path) / storage_path_claimed_for_deletion(path) ─────────────────  [INTERNAL]
create or replace function public.storage_path_is_live(p_path text)
 returns boolean
 language sql
 security definer
 volatile                      -- must read CURRENT rows on every call, never a cached answer
 set search_path to 'public'
as $function$
  select exists (select 1 from public.documents d where d.storage_path = p_path);
$function$;
revoke execute on function public.storage_path_is_live(text) from public, anon, authenticated, service_role;

create or replace function public.storage_path_claimed_for_deletion(p_path text)
 returns boolean
 language sql
 security definer
 volatile
 set search_path to 'public'
as $function$
  select exists (select 1 from public.storage_deletion_outbox o where o.bucket = 'documents' and o.object_path = p_path
                    and public.storage_outbox_estate_consistent(o.estate_id, o.bucket, o.object_path))   -- another estate's row is not a claim
      or exists (select 1 from public.storage_orphan_claims c where c.object_path = p_path)
      or exists (select 1 from public.storage_removal_authorizations a where a.path_digest = public.storage_removal_digest('documents', p_path));
$function$;
revoke execute on function public.storage_path_claimed_for_deletion(text) from public, anon, authenticated, service_role;

-- ── RULE 1 · attach guard, on public.documents ───────────────────────────────────────────────────
create or replace function public.documents_storage_path_guard()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if tg_op = 'UPDATE' and new.storage_path is not distinct from old.storage_path then
    return new;                                   -- the path did not change: nothing is being attached
  end if;
  perform public.storage_path_guard_lock(new.storage_path);
  if public.storage_path_claimed_for_deletion(new.storage_path) then
    raise exception 'storage_path_claimed_for_deletion'
      using errcode = 'P0001',
            detail  = 'This stored object has been claimed for deletion and cannot be attached to a document.';
  end if;
  return new;
end;
$function$;
revoke execute on function public.documents_storage_path_guard() from public, anon, authenticated, service_role;

drop trigger if exists documents_storage_path_guard on public.documents;
create trigger documents_storage_path_guard
  before insert or update of storage_path on public.documents
  for each row execute function public.documents_storage_path_guard();

-- ── RULE 2 · claim guard, on public.storage_deletion_outbox ──────────────────────────────────────
-- delete_vault_document and replace_vault_document enqueue the OLD path only after the row has stopped
-- pointing at it, in the same transaction, so both pass. A claim on a path a row still points at is
-- refused, whoever makes it.
create or replace function public.storage_deletion_outbox_live_guard()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if new.bucket is distinct from 'documents' then
    return new;
  end if;
  if not public.storage_outbox_estate_consistent(new.estate_id, new.bucket, new.object_path) then
    raise exception 'storage_path_estate_mismatch'
      using errcode = 'P0001',
            detail  = 'The stored object belongs to a different estate than this queue entry.';
  end if;
  if tg_op = 'UPDATE' and new.object_path is not distinct from old.object_path and new.bucket is not distinct from old.bucket then
    return new;                                   -- only the estate changed, and it still matches: no new claim on a path
  end if;
  perform public.storage_path_guard_lock(new.object_path);
  if public.storage_path_is_live(new.object_path) then
    raise exception 'storage_path_live'
      using errcode = 'P0001',
            detail  = 'A document points at this stored object; it cannot be queued for deletion.';
  end if;
  return new;
end;
$function$;
revoke execute on function public.storage_deletion_outbox_live_guard() from public, anon, authenticated, service_role;

drop trigger if exists storage_deletion_outbox_live_guard on public.storage_deletion_outbox;
create trigger storage_deletion_outbox_live_guard
  before insert or update of object_path, bucket, estate_id on public.storage_deletion_outbox
  for each row execute function public.storage_deletion_outbox_live_guard();

-- ── storage_removal_authorizations · a live path never acquires one, and none is ever taken back ──
create or replace function public.storage_removal_authorization_guard()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_path text;
begin
  if tg_op <> 'INSERT' then
    raise exception 'storage_removal_authorization_immutable'
      using errcode = 'P0001',
            detail  = 'A removal authorization is never changed or removed.';
  end if;
  -- The row carries only a digest, so the writer must name the path it is for in this transaction. The
  -- gate does; a bare INSERT does not, and is refused. The path is checked against the digest, so the
  -- liveness check below is made for the very path being authorized.
  v_path := nullif(current_setting('aw.storage_removal_path', true), '');
  if v_path is null or new.path_digest is distinct from public.storage_removal_digest('documents', v_path) then
    raise exception 'storage_removal_authorization_unattested'
      using errcode = 'P0001',
            detail  = 'A removal authorization is written only by the removal gate, for the path it has just checked.';
  end if;
  perform public.storage_path_guard_lock(v_path);
  if public.storage_path_is_live(v_path) then
    raise exception 'storage_path_live'
      using errcode = 'P0001',
            detail  = 'A document points at this stored object; its removal cannot be authorized.';
  end if;
  return new;
end;
$function$;
revoke execute on function public.storage_removal_authorization_guard() from public, anon, authenticated, service_role;

drop trigger if exists storage_removal_authorization_guard on public.storage_removal_authorizations;
create trigger storage_removal_authorization_guard
  before insert or update or delete on public.storage_removal_authorizations
  for each row execute function public.storage_removal_authorization_guard();
drop trigger if exists storage_removal_authorization_no_truncate on public.storage_removal_authorizations;
create trigger storage_removal_authorization_no_truncate
  before truncate on public.storage_removal_authorizations
  for each statement execute function public.storage_removal_authorization_guard();

-- ── authorize_storage_removal(paths) → (object_path, removable, reason) ───────────────  [service_role]
-- THE gate in front of the remover. `removable` is true only for a path that is claimed for deletion
-- and that no documents row points at — and only AFTER that fact has been made permanent for the exact
-- bucket and path (a digest in storage_removal_authorizations), under the same lock as the liveness check. So the
-- answer still holds when the caller's separate storage call lands, whatever has happened to the queue
-- row or the estate in between. Everything else comes back with a reason and must not be removed:
--   live         a documents row points at it (a pre-existing conflict, or a refused race)
--   not_claimed  nothing has claimed it — the caller has no business removing it
-- A RETRY is answered from the authorization itself: a path released once stays removable, with or
-- without its queue row, because it can never be attached again.
create or replace function public.authorize_storage_removal(p_paths text[])
 returns table(object_path text, removable boolean, reason text)
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_path text;
begin
  -- Sorted and de-duplicated: one lock order for every caller, so two batches can never deadlock.
  for v_path in select distinct p from unnest(coalesce(p_paths, '{}'::text[])) as t(p) where p is not null and p <> '' order by p loop
    perform public.storage_path_guard_lock(v_path);
    object_path := v_path;
    if public.storage_path_is_live(v_path) then
      removable := false; reason := 'live';
    elsif not public.storage_path_claimed_for_deletion(v_path) then
      removable := false; reason := 'not_claimed';
    else
      -- ★ PERSIST, THEN ANSWER. Still inside the path lock taken above; committed with this call.
      perform set_config('aw.storage_removal_path', v_path, true);                -- names the path to the table's own guard
      insert into public.storage_removal_authorizations (path_digest)
      values (public.storage_removal_digest('documents', v_path))
      on conflict on constraint storage_removal_authorizations_pkey do nothing;
      perform set_config('aw.storage_removal_path', '', true);
      removable := true;  reason := null;
    end if;
    return next;
  end loop;
end;
$function$;
revoke execute on function public.authorize_storage_removal(text[]) from public, anon, authenticated, service_role;
grant  execute on function public.authorize_storage_removal(text[]) to service_role;
comment on function public.authorize_storage_removal(text[]) is
  'The gate in front of every service-role storage remove (migration 0070). removable = claimed for '
  'deletion AND no documents row points at the path, recorded immutably in storage_removal_authorizations '
  'before it is answered. service_role only.';

-- ── claim_orphan_storage_objects(grace_hours, max) → (object_name) ─────────────────────  [admin gate]
-- The CONFIRM half of the orphan sweep. Same candidate predicate as list_orphan_storage_objects (which
-- stays the dry-run), but each candidate is CLAIMED under the path lock after re-checking that nothing
-- points at it. A claim that failed to purge earlier is returned again, so a retry needs no new state.
create or replace function public.claim_orphan_storage_objects(p_grace_hours int default 72, p_max int default 100)
 returns table(object_name text)
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid  uuid := auth.uid();
  v_path text;
begin
  perform public.admin_require_gate();
  for v_path in
    select c.name from (
      select o.name, o.created_at
        from storage.objects o
       where o.bucket_id = 'documents'
         and o.name not like '%.emptyFolderPlaceholder'
         and o.created_at < now() - make_interval(hours => greatest(coalesce(p_grace_hours, 72), 0))
         and not exists (select 1 from public.documents d where d.storage_path = o.name)
       order by o.created_at
       limit least(greatest(coalesce(p_max, 100), 1), 100)
    ) c
    order by c.name                                  -- one lock order
  loop
    perform public.storage_path_guard_lock(v_path);
    if public.storage_path_is_live(v_path) then
      continue;                                      -- attached since it was listed: not an orphan
    end if;
    insert into public.storage_orphan_claims (object_path, claimed_by)
    values (v_path, v_uid)
    on conflict (object_path) do update
      set attempts = public.storage_orphan_claims.attempts + 1
      where public.storage_orphan_claims.status <> 'purged';
    object_name := v_path;
    return next;
  end loop;
end;
$function$;
revoke execute on function public.claim_orphan_storage_objects(int, int) from public, anon, authenticated, service_role;
grant  execute on function public.claim_orphan_storage_objects(int, int) to authenticated;   -- the admin gate is inside

-- ── record_orphan_claim_result(path, ok, error) ────────────────────────────────────────  [admin gate]
create or replace function public.record_orphan_claim_result(p_path text, p_ok boolean, p_error text default null)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform public.admin_require_gate();
  if p_ok then
    update public.storage_orphan_claims
       set status = 'purged', purged_at = now(), last_error = null
     where object_path = p_path;
  else
    update public.storage_orphan_claims
       set status = 'failed', last_error = left(coalesce(p_error, 'unknown'), 500)
     where object_path = p_path and status <> 'purged';
  end if;
end;
$function$;
revoke execute on function public.record_orphan_claim_result(text, boolean, text) from public, anon, authenticated, service_role;
grant  execute on function public.record_orphan_claim_result(text, boolean, text) to authenticated;   -- the admin gate is inside

-- ── authorize_owner_purge(outbox_id) → (v_bucket, v_path) ─────────────────────────────  [owner gate]
-- The owner-immediate purge's authorization, WITHOUT the charge. `authorize_purge` (0039, unchanged, still
-- used by any older deployment) decides the same question and also counts an attempt — before anyone has
-- asked the removal gate. During a guard outage that spent the row's retry budget on attempts in which
-- storage was never called: ten taps and the scheduled drain (attempts < 10) would never select it again.
-- This routine counts nothing. It authorizes the OWNER's request; the result is recorded by the server,
-- through record_storage_purge_outcome, never by the caller.
--
-- ★ ONE READ. The estate, the bucket, the path and the not-purged status are read together, in ONE
--   statement. Ownership is decided for the estate of THAT row, and the bucket and path returned are the
--   ones captured from THAT row. The target is never read again by queue id after the ownership check:
--   at READ COMMITTED a second read is a second snapshot, and a row repointed in between would hand the
--   caller a path that was never the one authorized. (`authorize_purge` reads twice.)
--   Refusals are unchanged: auth_required / not_estate_owner (42501), outbox_not_found_or_purged (P0002).
--   One is added, AFTER the ownership check: storage_path_estate_mismatch (P0001) for a row whose path
--   names another estate.
create or replace function public.authorize_owner_purge(p_outbox_id uuid)
 returns table(v_bucket text, v_path text)
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_estate          uuid;
  v_captured_bucket text;
  v_captured_path   text;
begin
  if auth.uid() is null then raise exception 'auth_required' using errcode = '42501'; end if;
  select o.estate_id, o.bucket, o.object_path
    into v_estate, v_captured_bucket, v_captured_path
    from public.storage_deletion_outbox o
   where o.id = p_outbox_id and o.status <> 'purged';
  if not found then raise exception 'outbox_not_found_or_purged' using errcode = 'P0002'; end if;
  if not public.is_estate_owner(v_estate) then raise exception 'not_estate_owner' using errcode = '42501'; end if;
  -- Owning the row's estate authorizes that estate's files, and nothing else. Decided from the SAME captured row.
  if not public.storage_outbox_estate_consistent(v_estate, v_captured_bucket, v_captured_path) then
    raise exception 'storage_path_estate_mismatch'
      using errcode = 'P0001',
            detail  = 'This queue entry names a stored object that belongs to a different estate.';
  end if;
  v_bucket := v_captured_bucket;
  v_path   := v_captured_path;
  return next;
end;
$function$;
revoke execute on function public.authorize_owner_purge(uuid) from public, anon, authenticated, service_role;
grant  execute on function public.authorize_owner_purge(uuid) to authenticated;   -- the owner gate is inside

-- ── select_storage_purge_batch(max, max_attempts) → (id, bucket, object_path, attempts) ─ [service_role]
-- The scheduled drain's batch. Rows that still need work and still have storage retries left. Rows the
-- gate has never refused come first, oldest first; refused rows follow, least recently checked first. So
-- a standing conflict is re-examined when there is room and never ahead of a row that can be removed.
-- Read-only (STABLE). The drain needs no privilege on the table itself.
create or replace function public.select_storage_purge_batch(p_max int default 50, p_max_attempts int default 10)
 returns table(id uuid, bucket text, object_path text, attempts int)
 language sql
 security definer
 stable
 set search_path to 'public'
as $function$
  select o.id, o.bucket, o.object_path, o.attempts
    from public.storage_deletion_outbox o
   where o.status <> 'purged'
     and o.attempts < greatest(coalesce(p_max_attempts, 10), 1)
     and public.storage_outbox_estate_consistent(o.estate_id, o.bucket, o.object_path)   -- a row naming another estate's file is not deletion work
   order by o.protected_at asc nulls first, o.requested_at asc, o.id
   limit least(greatest(coalesce(p_max, 50), 1), 200);
$function$;
revoke execute on function public.select_storage_purge_batch(int, int) from public, anon, authenticated, service_role;
grant  execute on function public.select_storage_purge_batch(int, int) to service_role;

-- ── record_storage_purge_outcome(outbox_id, bucket, path, outcome, error) → text ─────── [service_role]
-- The ONLY way the guarded code records what happened to a queue item, for the owner-immediate purge and
-- the scheduled drain alike. It is bound to the exact item AND the exact bucket and path that were handed
-- to storage: a row is changed only when all three still match. It never updates another item and never
-- reports a write that did not happen. The answer names what it found:
--   recorded        the row matched and now carries this outcome
--   already_purged  the row matched and is already purged — left exactly as it is. A late failure does
--                   not reverse a recorded success; a repeated success adds nothing.
--   row_missing     no row has this id (it was removed, or deleted with its estate)
--   row_repointed   the row exists but no longer names this bucket and path
--   not_authorized  `removed` / `remove_failed` was claimed for a path the gate never released
-- p_outcome:  removed        storage removed the object        → purged, attempts + 1
--             remove_failed  storage was called and refused    → failed, attempts + 1
--             protected      the gate refused; storage was NOT called → protected_count + 1, attempts unchanged
-- service_role only: the caller attests that storage was (or was not) called, and only the server can know.
create or replace function public.record_storage_purge_outcome(
  p_outbox_id uuid, p_bucket text, p_path text, p_outcome text, p_error text default null)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_row public.storage_deletion_outbox%rowtype;
begin
  if p_outbox_id is null or p_bucket is null or p_path is null
     or p_outcome is null or p_outcome not in ('removed', 'remove_failed', 'protected') then
    raise exception 'invalid_purge_outcome' using errcode = '22023';
  end if;

  select * into v_row from public.storage_deletion_outbox o where o.id = p_outbox_id for update;
  if not found then
    return 'row_missing';
  end if;
  if v_row.bucket is distinct from p_bucket or v_row.object_path is distinct from p_path then
    return 'row_repointed';
  end if;
  if v_row.status = 'purged' then
    return 'already_purged';
  end if;
  if p_outcome <> 'protected' and not exists (
       select 1 from public.storage_removal_authorizations a
        where a.path_digest = public.storage_removal_digest(p_bucket, p_path)) then
    return 'not_authorized';
  end if;

  -- The row is locked and was just compared; the predicate is repeated so the write itself is bound.
  if p_outcome = 'removed' then
    update public.storage_deletion_outbox o
       set status = 'purged', purged_at = now(), last_error = null, attempts = o.attempts + 1
     where o.id = p_outbox_id and o.bucket = p_bucket and o.object_path = p_path and o.status <> 'purged';
  elsif p_outcome = 'remove_failed' then
    update public.storage_deletion_outbox o
       set status = 'failed', last_error = left(coalesce(p_error, 'unknown'), 500), attempts = o.attempts + 1
     where o.id = p_outbox_id and o.bucket = p_bucket and o.object_path = p_path and o.status <> 'purged';
  else
    update public.storage_deletion_outbox o
       set status = 'failed', last_error = 'live_path_protected',
           protected_count = o.protected_count + 1, protected_at = clock_timestamp()
     where o.id = p_outbox_id and o.bucket = p_bucket and o.object_path = p_path and o.status <> 'purged';
  end if;
  if not found then
    return 'row_repointed';                    -- unreachable while the row lock is held; never report a write that did not happen
  end if;
  return 'recorded';
end;
$function$;
revoke execute on function public.record_storage_purge_outcome(uuid, text, text, text, text) from public, anon, authenticated, service_role;
grant  execute on function public.record_storage_purge_outcome(uuid, text, text, text, text) to service_role;
comment on function public.record_storage_purge_outcome(uuid, text, text, text, text) is
  'Records a purge outcome for one queue item, bound to the id AND the bucket and path handed to storage '
  '(migration 0070). Zero matched rows is answered by name and changes nothing. service_role only.';

-- ── storage_removal_guard_status() → jsonb ────────────────────────────────────────────  [service_role]
-- The READ-ONLY installation check. STABLE, so PostgreSQL itself refuses any write inside it: it creates
-- no deletion work, authorizes nothing, takes no path lock and touches no stored object. Counts and
-- booleans only — no path, id or name. `ready` is true only when every piece is present AND enabled, the
-- gate is callable by the role that calls it, and the calling connection is at READ COMMITTED.
create or replace function public.storage_removal_guard_status()
 returns jsonb
 language sql
 security definer
 stable
 set search_path to 'public'
as $function$
  with s as (
    select
      exists (select 1 from pg_trigger t where t.tgrelid = 'public.documents'::regclass
                and t.tgname = 'documents_storage_path_guard' and not t.tgisinternal and t.tgenabled in ('O', 'A'))              as attach_guard,
      exists (select 1 from pg_trigger t where t.tgrelid = 'public.storage_deletion_outbox'::regclass
                and t.tgname = 'storage_deletion_outbox_live_guard' and not t.tgisinternal and t.tgenabled in ('O', 'A'))        as claim_guard,
      (select count(*) from pg_trigger t where t.tgrelid = 'public.storage_removal_authorizations'::regclass
                and t.tgname in ('storage_removal_authorization_guard', 'storage_removal_authorization_no_truncate')
                and not t.tgisinternal and t.tgenabled in ('O', 'A')) = 2                                                        as authorization_guard,
      has_function_privilege('service_role', 'public.authorize_storage_removal(text[])', 'execute')
        and has_function_privilege('service_role', 'public.select_storage_purge_batch(integer,integer)', 'execute')
        and has_function_privilege('service_role', 'public.record_storage_purge_outcome(uuid,text,text,text,text)', 'execute')    as gate_callable,
      current_setting('transaction_isolation')                                                                                   as isolation,
      -- the three claim sources, read directly: a STABLE routine's read-only rule does not reach into a
      -- routine it calls, so this one calls none — the digest is spelled out here (same encoding as
      -- storage_removal_digest; the verifier proves the two agree)
      (select count(*) from public.documents d where d.storage_path is not null and (
            exists (select 1 from public.storage_deletion_outbox o where o.bucket = 'documents' and o.object_path = d.storage_path
                      and (o.bucket is distinct from 'documents' or left(o.object_path, 8) <> 'estates/' or coalesce(substring(o.object_path from '^estates/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/') = o.estate_id::text, false)))
         or exists (select 1 from public.storage_orphan_claims c where c.object_path = d.storage_path)
         or exists (select 1 from public.storage_removal_authorizations a where a.path_digest = sha256(
                 int4send(octet_length(convert_to('documents', 'UTF8'))) || convert_to('documents', 'UTF8')
              || int4send(octet_length(convert_to(d.storage_path, 'UTF8'))) || convert_to(d.storage_path, 'UTF8'))))) as live_paths_claimed_for_deletion,
      -- queue rows whose path names another estate (same rule as storage_outbox_estate_consistent, spelled out)
      (select count(*) from public.storage_deletion_outbox o where not coalesce((o.bucket is distinct from 'documents' or left(o.object_path, 8) <> 'estates/' or coalesce(substring(o.object_path from '^estates/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/') = o.estate_id::text, false)), false))           as outbox_rows_naming_another_estate
  )
  select jsonb_build_object(
    'attach_guard', s.attach_guard,
    'claim_guard', s.claim_guard,
    'authorization_guard', s.authorization_guard,
    'gate_callable', s.gate_callable,
    'isolation', s.isolation,
    'live_paths_claimed_for_deletion', s.live_paths_claimed_for_deletion,
    'outbox_rows_naming_another_estate', s.outbox_rows_naming_another_estate,
    'ready', s.attach_guard and s.claim_guard and s.authorization_guard and s.gate_callable and s.isolation = 'read committed'
  ) from s;
$function$;
revoke execute on function public.storage_removal_guard_status() from public, anon, authenticated, service_role;
grant  execute on function public.storage_removal_guard_status() to service_role;
comment on function public.storage_removal_guard_status() is
  'Read-only installation check for live file protection (migration 0070). STABLE: cannot write. '
  'Booleans and counts only. service_role only.';
