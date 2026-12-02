-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- 0074 — DEATH-VERIFICATION EVIDENCE, READ BACK: a fiduciary can see what is attached to their case.
--
-- STATUS: source only. Applied to no database. Runbook: docs/death-evidence-read.md.
--
-- ★ THE GAP. `attach_death_verification_evidence` lets a designee attach a document to a case, and
--   nothing lets them read back what is attached. The app could not show "it was attached", and could
--   not recover after a lost response without risking a second attachment.
--
-- ★ WHAT THIS ADDS. One read-only routine, `list_death_verification_evidence(case)`. Nothing else:
--   no table, no trigger, no policy, no grant on a table, and no existing routine is re-created.
--
-- ★ THE GATE IS ATTACH'S GATE. An active executor/trustee designee of the case's estate, through the
--   same canonical predicate. Every other cause — a case that does not exist, another estate's case,
--   a revoked designation, the owner, a beneficiary, a professional, a stranger — is the ONE refusal
--   `not_authorized`, with the same bytes, so nobody learns whether a case exists.
--
-- ★ WHAT IT RETURNS, AND WHAT IT NEVER DOES.
--   · the case's status, and for each attachment: its id, when it was attached, and whether the
--     CALLER attached it;
--   · the document's id and title ONLY when that document is already disclosed to the caller (the
--     canonical document rule, or their own upload). A co-fiduciary's attachment the caller may not
--     see is still listed — they share the case — with both fields null;
--   · never who attached it, never the review status, reviewer, review time or review note, and
--     nothing about what the estate contains.
--
-- ★ A PURE READ. STABLE; it writes no audit row and changes no state. It answers for a case in ANY
--   status, because reading back is not acting.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

do $guard$
declare v_missing text;
begin
  select string_agg(need.fn, ', ' order by need.fn) into v_missing
    from (values ('is_estate_executor'), ('can_access_document'), ('attach_death_verification_evidence')) as need(fn)
   where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                      where n.nspname = 'public' and p.proname = need.fn);
  if v_missing is not null then
    raise exception '0074_prerequisite_missing: % must exist before 0074. Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
  select string_agg(need.t, ', ' order by need.t) into v_missing
    from (values ('death_verification_cases'), ('death_verification_evidence'), ('documents')) as need(t)
   where to_regclass('public.' || need.t) is null;
  if v_missing is not null then
    raise exception '0074_prerequisite_missing: table(s) % must exist before 0074. Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
end
$guard$;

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
