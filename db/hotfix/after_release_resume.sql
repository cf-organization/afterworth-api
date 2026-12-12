-- RESUME advance instructions after db/hotfix/after_release_suspend.sql. Source only; applied to no database.
-- Restores the two owner routines to clients, the two server steps to the service role, and 0078's resolver text exactly. Changes no row. Every
-- instruction that was live before the suspension is live again, under the same record. One transaction.
do $guard$
begin
  if to_regclass('public.document_file_view_instructions') is null
     or to_regprocedure('public.begin_after_release_file_view(uuid, uuid, uuid, uuid, integer)') is null then
    raise exception 'after_release_resume_prerequisite_missing: 0078 is not applied. Nothing has been changed.' using errcode = 'P0001';
  end if;
end
$guard$;

grant execute on function public.begin_after_release_file_view(uuid, uuid, uuid, uuid, integer) to authenticated;
grant execute on function public.authorize_after_release_file_view_confirm(uuid) to authenticated;
grant execute on function public.attest_after_release_file_view(uuid, text) to service_role;
grant execute on function public.complete_after_release_file_view(uuid, text) to service_role;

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
