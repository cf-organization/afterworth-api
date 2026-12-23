-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- 0082 — A LEAD IS CONFIRMED ONLY ON EVIDENCE THE EXECUTOR CAN OPEN THROUGH THE VAULT (Block 2).
--
-- STATUS: source only. Applied to no database.
--
-- ★ THE RULE. An executor may confirm a lead only if, AT THE TIME OF CONFIRMATION, they can open every
--   selected evidence document through the Vault. They need not have opened it before.
--
-- ★ WHAT WAS WRONG. 0073's `asset_lead_can_review_document` answered true in two cases: the Vault's
--   resolver would open the file (`file_open_resolve`), OR the document was the executor's own upload
--   in the estate's claim-evidence folder. The Vault has no such second case — it opens nothing outside
--   the estate's vault folder — so the lead screen said "can open" about a file the app could not open,
--   and a lead could be confirmed on evidence the executor could not open through the app.
--
-- ★ THE FIX. `asset_lead_can_review_document` is re-created, and only it. It now returns the Vault's
--   own decision for that person and that document and nothing else: the document is in the estate and
--   `file_open_resolve(person, document)` returns a row. The own-upload case is removed.
--     · `list_asset_leads` already reports this helper's answer as `reviewable` (0076's text, unchanged).
--     · `verify_asset_lead` already asks this helper for every selected document, under 0072's estate
--       lock, when the confirmation runs (0073's text, unchanged) — so a flag read earlier is never
--       what decides; a permission withdrawn since then refuses the confirmation.
--   The response shape, every refusal, the executor and lead checks, the title rule (0076), the Vault's
--   routines and every storage permission are untouched.
--
-- ★ DEPENDS ON 0072 (`file_open_resolve`) AND 0073 (asset leads). With 0078 present the resolver also
--   opens a file by an effective after-release instruction, and so does this helper — it asks whatever
--   resolver is installed and adds no rule of its own.
--
-- ★ RE-RUNNING MIGRATION 0073 BY ITSELF AFTER THIS IS NOT SAFE: it carries the earlier helper.
--   db/functions/asset_leads.sql carries this one, in place, and is safe to re-apply.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

do $guard$
declare v_missing text;
begin
  select string_agg(need.fn, ', ' order by need.fn) into v_missing
    from (values ('asset_lead_can_review_document'), ('file_open_resolve'), ('list_asset_leads'), ('verify_asset_lead')) as need(fn)
   where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                      where n.nspname = 'public' and p.proname = need.fn);
  if v_missing is not null then
    raise exception '0082_prerequisite_missing: % must exist before 0082 (0072 and 0073 first). Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
end
$guard$;

-- ── asset_lead_can_review_document(document, estate, person) → boolean, the Vault's own answer ──  [INTERNAL]
-- "Can this person open THIS FILE through the Vault, right now?" A title or a details grant is NOT
-- review, and neither is having uploaded the file. True only when the document belongs to the estate
-- AND the Vault's own resolver would let this person open it (`file_open_resolve`: the owner; a live
-- file-view approval on an eligible full-detail grant for the document's current file; or, where 0078
-- is installed, an effective after-release instruction). There is no other case.
-- ★ ONE ANSWER, TWO READERS. `list_asset_leads` shows it as `reviewable`; `verify_asset_lead` asks it
--   again for every selected document while it holds 0072's estate lock.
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
       and exists (select 1 from public.file_open_resolve(p_user, d.id)));
$function$;
revoke execute on function public.asset_lead_can_review_document(uuid, uuid, uuid) from public, anon, authenticated, service_role;
