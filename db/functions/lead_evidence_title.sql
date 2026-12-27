-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- LEAD EVIDENCE TITLES FOLLOW THE VAULT — the Block 2 correction to list_asset_leads.
-- Migration 0076. Source of truth — re-apply on DB reset, after asset_leads.sql (0073) and
-- death_evidence_read.sql (0074).
--
-- Everything below the line is the migration's own text, from its first statement to its last, with
-- the prerequisite guard removed (test/leadEvidenceTitle.test.ts holds the two to byte equality).
-- asset_leads.sql carries this same text in place of 0073's list_asset_leads, so that file by itself
-- installs this definition and no other. Applying this file after it is harmless and changes nothing.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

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
