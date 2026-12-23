-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- 0080 — AN ADVANCE-INSTRUCTION DIALOG IS OPENED UNDER THE ESTATE LOCK (forward fix for 0078).
--
-- STATUS: source only. Applied to no database. Needs 0078. Changes ONE routine's body and nothing else:
-- no table, no row, no trigger, no privilege, no result column. 0078's file is left exactly as it was
-- applied; this is a separate, later step on every database.
--
-- ★ THE INVARIANT. Once a change to the grant, the document, the estate's owner or the estate's
--   lifecycle invalidates a pending confirmation, restoring eligibility must NOT make that confirmation
--   usable again. The owner opens a fresh dialog.
--
-- ★ WHAT WAS WRONG. Every path that invalidates takes 0072's estate lock (`file_view_take_locks`) and
--   then spends the pending confirmations it can see. `begin_after_release_file_view` — the one routine
--   that CREATES a confirmation — did not take that lock. A dialog opened while an invalidating change
--   was still uncommitted read the old, eligible rows, and its confirmation row was invisible to the
--   change's own UPDATE. Both committed; the confirmation was never spent. It could not complete while
--   ineligible (every later step re-checks under the lock), but if eligibility came back inside its ten
--   minutes it completed. Measured with two sessions: scripts/verifyAfterReleaseDialogOrdering.mjs.
--
-- ★ THE FIX. Creation takes the same lock, so creation and invalidation are ordered:
--     · the dialog first  → its row is committed before the change's UPDATE runs, and is spent;
--     · the change first  → the dialog waits, then reads the CHANGED rows, and is refused.
--   The binding is checked BEFORE the lock (so someone who is not the owner is refused without ever
--   holding an estate's lock) and AGAIN after it (the answer that counts). READ COMMITTED gives each
--   statement a fresh snapshot, and the lock routine refuses any other isolation.
--
-- ★ A confirmation already pending when 0080 is applied is untouched and completes as before.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

do $guard$
begin
  if to_regprocedure('public.begin_after_release_file_view(uuid, uuid, uuid, uuid, integer)') is null
     or to_regprocedure('public.after_release_check_binding(uuid, uuid, uuid, uuid, uuid, integer)') is null
     or to_regprocedure('public.file_view_take_locks(uuid)') is null
     or to_regclass('public.document_file_view_instruction_confirmations') is null then
    raise exception '0080_prerequisite_missing: 0078 must be applied before 0080. Nothing has been changed.'
      using errcode = 'P0001';
  end if;
end
$guard$;

-- ── begin_after_release_file_view(estate, document, person, grant, version) ───────────────  [OWNER]
-- 0078's, with ★0080 the estate lock taken before the binding is decided and the confirmation written.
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
  v_exp  timestamptz;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  -- BEFORE the lock: refuses anyone who is not the owner, and anything not eligible as it stands.
  g := public.after_release_check_binding(v_uid, p_estate_id, p_document_id, p_grantee_user_id, p_grant_id, p_file_version);
  -- ★0080 the SAME lock every invalidating path takes. An uncommitted change is waited for.
  perform public.file_view_take_locks(g.estate_id);
  -- AFTER the lock: everything read again. This is the answer that counts.
  g := public.after_release_check_binding(v_uid, p_estate_id, p_document_id, p_grantee_user_id, p_grant_id, p_file_version);
  v_exp := clock_timestamp() + interval '10 minutes';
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
