-- SUSPEND advance instructions (0078) WITHOUT removing anything. Source only; applied to no database.
--
-- For use when the feature must be switched off AFTER an owner has created an instruction. It is the
-- database half of a rollback that keeps consent and history:
--   · no table is dropped, no row is updated or deleted — every instruction, confirmation, open attempt
--     and audit event stays exactly as it is;
--   · no new instruction can be started or confirmed (the two owner routines are closed to clients);
--   · an instruction no longer opens a file (the resolver's instruction branch answers nothing);
--   · the owner can still WITHDRAW, and still sees "instructed" in the state read;
--   · owners and 0072's immediate approvals open exactly as before.
-- Undo with db/hotfix/after_release_resume.sql. NEVER use 0078's table-dropping rollback once an
-- instruction exists. Apply as one transaction.
do $guard$
begin
  if to_regclass('public.document_file_view_instructions') is null
     or to_regprocedure('public.begin_after_release_file_view(uuid, uuid, uuid, uuid, integer)') is null then
    raise exception 'after_release_suspend_prerequisite_missing: 0078 is not applied. Nothing has been changed.' using errcode = 'P0001';
  end if;
end
$guard$;

revoke execute on function public.begin_after_release_file_view(uuid, uuid, uuid, uuid, integer) from authenticated;
revoke execute on function public.authorize_after_release_file_view_confirm(uuid) from authenticated;

-- 0078's resolver, same signature and result columns, with the instruction branch closed.
create or replace function public.file_open_resolve(p_user_id uuid, p_document_id uuid)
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

  -- ★ SUSPENDED: the advance-instruction opener answers nothing. Instructions are neither read nor changed.
  return;
end;
$function$;
revoke execute on function public.file_open_resolve(uuid, uuid) from public, anon, authenticated, service_role;
