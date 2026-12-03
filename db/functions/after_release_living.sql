-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- AFTER-RELEASE FILE VIEW — the owner's advance instruction (Block 3), its PROCESS gate. Migration 0078.
-- Source of truth — re-apply on DB reset.
--
-- The one lifecycle comparison 0078 makes: may the owner still create an instruction (the estate is in
-- its normal living state)? It gates an owner ACTION, never what anyone may see, so it is a
-- non-disclosure lifecycle reader and lives in its own file. Everything below the line is the
-- migration's own text for this one routine (test/afterReleaseFileView.test.ts holds the two mirror files
-- together to byte equality with the migration).
-- ════════════════════════════════════════════════════════════════════════════════════════════════

-- ── after_release_estate_living(estate) → boolean ───────────────────────────────────────  [INTERNAL]
-- Decision 2's PROCESS gate: is the estate in its normal living state, so that the owner may still
-- make a new instruction? It decides what the owner may DO, never what anyone may SEE — the one
-- lifecycle comparison here, kept in its own source file so the disclosure decisions below stay held
-- to the predicate-argument rule.
create or replace function public.after_release_estate_living(p_estate uuid)
 returns boolean
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  select public.estate_lifecycle_state(p_estate) = 'active';
$function$;
revoke execute on function public.after_release_estate_living(uuid) from public, anon, authenticated, service_role;

