-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- 0081 — REPLACING A VAULT FILE IS BOUND TO THE WARNING THE OWNER ACKNOWLEDGED.
--
-- STATUS: source only. Applied to no database. Needs 0072 and 0078. Adds three routines and one
-- overload; re-creates `replace_vault_document(uuid, text)` with the same signature, result and
-- privileges. No table, no row, no trigger and no existing privilege is changed.
--
-- ★ THE INVARIANT. Replacing a file ends every live permission to open it: 0072's immediate approvals
--   and 0078's after-release instructions. The owner is shown who that affects and confirms. The file
--   is switched ONLY if, at the moment of the switch, the file is still the version the owner looked at
--   and every person who currently holds such a permission was on the list the owner acknowledged.
--
-- ★ WHAT WAS WRONG. The client read the list, the owner confirmed, and `replace_vault_document`
--   switched the file knowing nothing of what had been shown. A permission created between the read and
--   the switch (measured: nobody → one person; one → two) was ended by a confirmation that never named
--   its holder. A client that reads again narrows that interval; it cannot close it. Only the routine
--   that switches the file can, by re-reading under the lock every permission change takes.
--
-- ★ THE FIX.
--   · `replace_vault_document(uuid, text, integer, uuid[])` — the ATTESTED form. The caller states the
--     file version and the people it showed. Under 0072's estate lock (`file_view_take_locks`, the lock
--     shared with every routine and trigger that creates or ends a permission) the routine re-reads the
--     owner, the version and the current holders, counts each person once, and refuses before the
--     switch with `replace_file_version_changed` or `replace_recipients_changed`.
--     Acknowledging MORE people than currently hold a permission is accepted: nobody is surprised.
--   · `replace_vault_document(uuid, text)` — the form INSTALLED CLIENTS call. ★ An older client cannot
--     attest to a file version or to a list: it sends neither. It keeps working only when the locked
--     check finds NO affected person; otherwise it is refused with `replace_update_required` before
--     anything is changed.
--   · `vault_document_file_version(uuid)` — the owner's read of the version to attest. The per-grant
--     state read returns no row, and so no version, for a document nobody has been granted.
--
-- ★ WHO COUNTS. Exactly the people the switch would take something from: the holder of any approval or
--   instruction on this document that has not ended — the rows `documents_file_view_rule` and
--   `documents_after_release_rule` end with `file_replaced`. A person with both is one person.
--   A pending, unconfirmed dialog is not a permission; the switch spends it as before.
--
-- ★ LOCK ORDER. The document row first (the strength an UPDATE of its non-key columns takes), then the
--   estate lock — the order the previous routine and every other UPDATE of a document already use
--   (row by the UPDATE, estate lock by its trigger). Taking them the other way round would deadlock
--   against a concurrent metadata edit. Ownership is checked BEFORE either lock, so a caller who is not
--   the owner never holds one, and AGAIN after both (the answer that counts). READ COMMITTED gives each
--   statement a fresh snapshot, and the lock routine refuses any other isolation.
--
-- ★ PRESERVED, in the same order and with the same sentinels: the claim, legal-hold and retention
--   blocks; the path, same-object, storage-object, size and type checks; the queue row for the former
--   object; the audit event. The acknowledgement is decided LAST, immediately before the switch.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

do $guard$
begin
  if to_regprocedure('public.replace_vault_document(uuid, text)') is null
     or to_regprocedure('public.file_view_take_locks(uuid)') is null
     or to_regclass('public.document_file_view_approvals') is null
     or to_regclass('public.document_file_view_instructions') is null
     or not exists (select 1 from information_schema.columns
                     where table_schema = 'public' and table_name = 'documents' and column_name = 'file_version') then
    raise exception '0081_prerequisite_missing: 0072 and 0078 must be applied before 0081. Nothing has been changed.'
      using errcode = 'P0001';
  end if;
end
$guard$;

-- ── replace_affected_user_ids(document) ─────────────────────────────────────────────  [INTERNAL]
-- The people a replacement takes something from, each ONCE, in a stable order.
create or replace function public.replace_affected_user_ids(p_doc_id uuid)
 returns uuid[]
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  select coalesce(array_agg(s.u order by s.u), '{}'::uuid[])
    from (select a.grantee_user_id as u
            from public.document_file_view_approvals a
           where a.document_id = p_doc_id and a.ended_at is null
          union
          select i.grantee_user_id
            from public.document_file_view_instructions i
           where i.document_id = p_doc_id and i.ended_at is null) s;
$function$;
revoke execute on function public.replace_affected_user_ids(uuid) from public, anon, authenticated, service_role;

-- ── replace_vault_document_locked(document, new path, attested, version, acknowledged) ──  [INTERNAL]
-- The one body both public forms run. Granted to no client role.
create or replace function public.replace_vault_document_locked(
  p_doc_id                uuid,
  p_new_storage_path      text,
  p_attested              boolean,
  p_file_version          integer,
  p_acknowledged_user_ids uuid[]
)
 returns uuid
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid       uuid := auth.uid();
  v_estate    uuid;
  v_estate_l  uuid;
  v_old_path  text;
  v_version   integer;
  v_size      bigint;
  v_mime      text;
  v_max_bytes bigint;
  v_mimes     text[];
  v_outbox    uuid;
  v_affected  uuid[];
  v_ack       uuid[];
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;

  -- Before any lock: someone who is not the owner never holds one.
  select estate_id into v_estate from public.documents where id = p_doc_id;
  if not found then raise exception 'document_not_found' using errcode = 'P0002'; end if;
  if not public.is_estate_owner(v_estate) then raise exception 'not_estate_owner' using errcode = '42501'; end if;

  if p_attested is null then raise exception 'replace_attestation_required' using errcode = 'P0001'; end if;
  if p_attested and (p_file_version is null or p_acknowledged_user_ids is null) then
    raise exception 'replace_attestation_required' using errcode = 'P0001';
  end if;

  -- ★0081 The document row, then the estate lock (see LOCK ORDER above).
  perform 1 from public.documents where id = p_doc_id for no key update;
  perform public.file_view_take_locks(v_estate);

  -- ★0081 Everything below is read again, under both locks.
  select estate_id, storage_path, file_version into v_estate_l, v_old_path, v_version
    from public.documents where id = p_doc_id;
  if not found then raise exception 'document_not_found' using errcode = 'P0002'; end if;
  if v_estate_l is distinct from v_estate or not public.is_estate_owner(v_estate_l) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;

  -- Same blocking gauntlet (replace destroys the old bytes → an active claim / hold / retention must freeze them).
  if exists (select 1 from public.claim_packets c
             where (c.death_certificate_doc_id = p_doc_id or c.executor_id_doc_id = p_doc_id)
               and c.status <> 'rejected') then
    raise exception 'blocked_active_claim' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.legal_holds h where h.doc_id = p_doc_id and h.released_at is null) then
    raise exception 'blocked_legal_hold' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.documents d
             where d.id = p_doc_id and d.retention_until is not null and d.retention_until > now()) then
    raise exception 'blocked_retention' using errcode = 'P0001';
  end if;

  -- New path: estates/<estate>/vault/<doc_id>[-<token>].<ext>. Token allows a DISTINCT object so old+new coexist
  -- until the old is purged (kills traversal + ties the object to the doc). Must DIFFER from the current object.
  if p_new_storage_path !~ ('^estates/' || v_estate::text || '/vault/' || p_doc_id::text || '(-[a-zA-Z0-9]+)?\.[a-zA-Z0-9]+$') then
    raise exception 'vault_path_mismatch' using errcode = 'P0001';
  end if;
  if p_new_storage_path = v_old_path then
    raise exception 'replace_same_object' using errcode = 'P0001';
  end if;

  -- New object MUST already exist; size/mime authoritative from storage; policy quota (same source as create).
  select (o.metadata->>'size')::bigint, o.metadata->>'mimetype' into v_size, v_mime
    from storage.objects o where o.bucket_id = 'documents' and o.name = p_new_storage_path;
  if not found then raise exception 'vault_object_missing' using errcode = 'P0002'; end if;

  select max_upload_bytes, allowed_mime_types into v_max_bytes, v_mimes from public.upload_policy where id = 1;
  if coalesce(v_size, 0) > v_max_bytes then raise exception 'vault_too_large' using errcode = 'P0001'; end if;
  if v_mime is null or not (v_mime = any(v_mimes)) then raise exception 'vault_mime_rejected' using errcode = 'P0001'; end if;

  -- ★0081 THE ACKNOWLEDGEMENT, decided last and before anything is changed.
  v_affected := public.replace_affected_user_ids(p_doc_id);
  if p_attested then
    if v_version is distinct from p_file_version then
      raise exception 'replace_file_version_changed' using errcode = 'P0001';
    end if;
    -- A null element acknowledges nobody; it must never make the comparison below answer "unknown".
    v_ack := array_remove(p_acknowledged_user_ids, null);
    if exists (select 1 from unnest(v_affected) as h(u) where not (h.u = any(v_ack))) then
      raise exception 'replace_recipients_changed' using errcode = 'P0001';
    end if;
  elsif cardinality(v_affected) > 0 then
    -- ★ An installed client that sends neither a version nor a list cannot have acknowledged anyone.
    raise exception 'replace_update_required' using errcode = 'P0001';
  end if;

  -- Atomically SWITCH to the new object (bytes-only).
  update public.documents
     set storage_path = p_new_storage_path, mime_type = v_mime, size_bytes = v_size
   where id = p_doc_id;

  -- Enqueue deletion of the FORMER object (same tx).
  insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by)
  values (v_estate, 'documents', v_old_path, 'document_replaced', v_uid)
  returning id into v_outbox;

  perform public.write_audit('document.replaced', 'documents', p_doc_id, v_estate,
    jsonb_build_object('severity', 'high', 'old_path', v_old_path, 'new_path', p_new_storage_path,
                       'outbox_id', v_outbox, 'via', 'replace_vault_document',
                       'attested', p_attested, 'file_version', v_version,
                       'affected_people', cardinality(v_affected)));

  return v_outbox;
end;
$function$;
revoke execute on function public.replace_vault_document_locked(uuid, text, boolean, integer, uuid[])
  from public, anon, authenticated, service_role;

-- ── replace_vault_document(document, new path, version, acknowledged) ─────────────────────  [OWNER]
-- The attested form. `p_acknowledged_user_ids` is the people the owner was shown; '{}' means "nobody".
create or replace function public.replace_vault_document(
  p_doc_id                uuid,
  p_new_storage_path      text,
  p_file_version          integer,
  p_acknowledged_user_ids uuid[]
)
 returns uuid
 language sql
 volatile
 security definer
 set search_path to 'public'
as $function$
  select public.replace_vault_document_locked(p_doc_id, p_new_storage_path, true, p_file_version, p_acknowledged_user_ids);
$function$;
revoke execute on function public.replace_vault_document(uuid, text, integer, uuid[]) from public, anon, authenticated, service_role;
grant  execute on function public.replace_vault_document(uuid, text, integer, uuid[]) to authenticated;

-- ── replace_vault_document(document, new path) ────────────────────────────  [OWNER, installed clients]
-- Same signature, result and privileges as before (CREATE OR REPLACE keeps the routine's grants as they
-- are on each database; 0081 neither grants nor revokes anything on it).
create or replace function public.replace_vault_document(p_doc_id uuid, p_new_storage_path text)
 returns uuid
 language sql
 volatile
 security definer
 set search_path to 'public'
as $function$
  select public.replace_vault_document_locked(p_doc_id, p_new_storage_path, false, null, null);
$function$;

-- ── vault_document_file_version(document) ─────────────────────────────────────────────────  [OWNER]
-- The version the owner's client attests. Answers the owner only, and answers a missing document and
-- someone else's document identically.
create or replace function public.vault_document_file_version(p_doc_id uuid)
 returns integer
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
declare
  v_estate  uuid;
  v_version integer;
begin
  if auth.uid() is null then raise exception 'auth_required' using errcode = '42501'; end if;
  select d.estate_id, d.file_version into v_estate, v_version from public.documents d where d.id = p_doc_id;
  if not found or not public.is_estate_owner(v_estate) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;
  return v_version;
end;
$function$;
revoke execute on function public.vault_document_file_version(uuid) from public, anon, authenticated, service_role;
grant  execute on function public.vault_document_file_version(uuid) to authenticated;
