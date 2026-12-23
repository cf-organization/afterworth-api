-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- 0076 — LEAD EVIDENCE TITLES FOLLOW THE VAULT (Block 2 correction to 0073).
--
-- STATUS: source only. Applied to no database. Runbook: docs/lead-evidence-title.md.
--
-- ★ THE DEFECT. 0073's `list_asset_leads` returned an evidence document's title whenever the viewer
--   could access the document at all (`can_access_document`, or their own upload). The Vault does not
--   work that way: below full detail it lists the document under a masked name and withholds the real
--   title. So the Discovery Center could show an executor or an assigned professional a title the
--   Vault itself withholds from them. That is the rule the owner rejected for 0074.
--
-- ★ THE FIX. `list_asset_leads` is re-created, and only it. Each attachment is now decided by 0074's
--   `vault_document_disclosure(document)` — the Vault's own title rule, already reviewed:
--     'none'  → the attachment is left out entirely; nothing in the answer says it exists;
--     'row'   → { doc_id, title: null, reviewable } — the title is withheld;
--     'title' → { doc_id, title, reviewable }.
--   Which attachments are listed is unchanged (for anyone with a lead relation, 'none' is exactly
--   0073's "not disclosed"); only the title changes. `reviewable` keeps 0073's meaning. Every other
--   key, row shape, gate, order and refusal is 0073 revision 2's, character for character.
--
-- ★ DEPENDS ON 0073 (asset leads) AND 0074 (vault_document_disclosure). It does not depend on 0075,
--   and 0075 does not depend on it; they may be applied in either order.
--
-- ★ NOT CHANGED: attach, detach and verify. They answer with words, never with a title, so they leak
--   none (their disclosure rule is the set of documents listed, which this does not change).
-- ════════════════════════════════════════════════════════════════════════════════════════════════

do $guard$
declare v_missing text;
begin
  select string_agg(need.fn, ', ' order by need.fn) into v_missing
    from (values ('list_asset_leads'), ('asset_lead_role'), ('asset_lead_relation'), ('asset_leads_open'), ('asset_lead_person_name'),
                 ('asset_lead_can_review_document'), ('vault_document_disclosure')) as need(fn)
   where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                      where n.nspname = 'public' and p.proname = need.fn);
  if v_missing is not null then
    raise exception '0076_prerequisite_missing: % must exist before 0076 (0073 and 0074 first). Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
  select string_agg(need.t, ', ' order by need.t) into v_missing
    from (values ('asset_leads'), ('asset_lead_evidence'), ('asset_recoveries'), ('documents')) as need(t)
   where to_regclass('public.' || need.t) is null;
  if v_missing is not null then
    raise exception '0076_prerequisite_missing: table(s) % must exist before 0076. Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
end
$guard$;

-- ── list_asset_leads(estate) → jsonb, with evidence titles that follow the Vault ─────────────────
create or replace function public.list_asset_leads(p_estate_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid   uuid := auth.uid();
  v_role  text;
  v_leads jsonb;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  v_role := public.asset_lead_role(p_estate_id, v_uid);
  if v_role is null then raise exception 'not_estate_participant' using errcode = '42501'; end if;
  if not public.asset_leads_open(p_estate_id) then
    raise exception 'leads_not_open' using errcode = 'P0001';
  end if;

  select coalesce(jsonb_agg(x.lead order by x.submitted_at desc, x.id), '[]'::jsonb) into v_leads
    from (
      select l.id, l.submitted_at,
             jsonb_build_object(
               'id', l.id, 'status', l.status, 'summary', l.summary, 'institution_hint', l.institution_hint,
               'submitted_at', l.submitted_at, 'submitted_by_me', l.submitted_by = v_uid, 'relation', r.relation)
             || case when r.relation in ('executor', 'assigned_professional') then
                  jsonb_build_object(
                    'submitter_role', l.submitter_role,
                    'assigned', l.assigned_professional_id is not null,
                    -- 0076: each attachment is shown exactly as the Vault shows this viewer its document
                    -- (vault_document_disclosure): 'none' — left out, nothing says it exists; 'row' — listed
                    -- with its title withheld; 'title' — listed with its real title.
                    'evidence', coalesce((
                       select jsonb_agg(jsonb_build_object(
                                'doc_id', e.doc_id,
                                'title', case when s.shown = 'title' then d.title else null end,
                                'reviewable', public.asset_lead_can_review_document(e.doc_id, l.estate_id, v_uid))
                              order by e.attached_at, e.doc_id)
                         from public.asset_lead_evidence e
                         join public.documents d on d.id = e.doc_id
                         cross join lateral (select public.vault_document_disclosure(e.doc_id) as shown) s
                        where e.lead_id = l.id
                          and d.estate_id = l.estate_id
                          and s.shown in ('row', 'title')), '[]'::jsonb))
                else '{}'::jsonb end
             || case when r.relation = 'executor' then
                  jsonb_build_object(
                    'submitter_name', public.asset_lead_person_name(l.submitted_by),
                    'assignee', case when l.assigned_professional_id is null then null else
                                  jsonb_build_object('user_id', l.assigned_professional_id,
                                                     'name', public.asset_lead_person_name(l.assigned_professional_id)) end,
                    'asset_id', l.verified_asset_id,
                    'recovery', (select jsonb_build_object('id', rc.id, 'status', rc.status, 'started_at', rc.started_at)
                                   from public.asset_recoveries rc where rc.lead_id = l.id))
                else '{}'::jsonb end as lead
        from public.asset_leads l
        cross join lateral (
          select public.asset_lead_relation(v_role, l.submitted_by, l.assigned_professional_id, v_uid) as relation) r
       where l.estate_id = p_estate_id and r.relation is not null
    ) x;

  return jsonb_build_object(
    'viewer', case v_role when 'executor' then 'executor' when 'professional' then 'professional' else 'submitter' end,
    'leads', v_leads);
end;
$function$;
revoke execute on function public.list_asset_leads(uuid) from public, anon, service_role;
grant  execute on function public.list_asset_leads(uuid) to authenticated;
