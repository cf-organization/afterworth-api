-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- DEATH-VERIFICATION EVIDENCE, READ BACK — what is attached to a fiduciary's own case.
-- Migration 0074. Source of truth — re-apply on DB reset.
--
-- Everything below the line is the migration's own text, from its first statement to its last, with
-- the prerequisite guard removed (test/deathEvidenceRead.test.ts holds the two to byte equality). The
-- gate, what is returned and what never is are recorded once, at the top of the migration, and in
-- docs/death-evidence-read.md.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

-- ── list_death_verification_evidence(case) → jsonb ──────────────────────────────────────────────
create or replace function public.list_death_verification_evidence(p_case uuid)
 returns jsonb
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid    uuid := auth.uid();
  v_estate uuid;
  v_status text;
  v_items  jsonb;
begin
  if v_uid is null then
    raise exception 'auth_required' using errcode = '42501';
  end if;

  select c.estate_id, c.status into v_estate, v_status
    from public.death_verification_cases c
   where c.id = p_case;
  -- Nonexistent case and foreign case answer with the same bytes, exactly as attach does.
  if v_estate is null or not public.is_estate_executor(v_estate, v_uid) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(x.item order by x.submitted_at, x.id), '[]'::jsonb) into v_items
    from (
      select e.id, e.submitted_at,
             jsonb_build_object(
               'evidence_id', e.id,
               'doc_id', case when s.disclosed then e.document_id else null end,
               'title', case when s.disclosed then d.title else null end,
               'submitted_at', e.submitted_at,
               'submitted_by_me', e.submitted_by = v_uid) as item
        from public.death_verification_evidence e
        left join public.documents d on d.id = e.document_id
        cross join lateral (
          select coalesce(d.id is not null and (public.can_access_document(d.id) or d.owner_id = v_uid), false) as disclosed) s
       where e.case_id = p_case
    ) x;

  return jsonb_build_object('case_state', v_status, 'evidence', v_items);
end;
$function$;
revoke execute on function public.list_death_verification_evidence(uuid) from public, anon, service_role;
grant  execute on function public.list_death_verification_evidence(uuid) to authenticated;
