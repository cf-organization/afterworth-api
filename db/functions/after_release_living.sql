-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- AFTER-RELEASE FILE VIEW — the owner's advance instruction (Block 3), its PROCESS gate. Migration 0078.
-- Source of truth — re-apply on DB reset.
--
-- The one lifecycle comparison 0078 makes: may the owner still create an instruction (the estate is in
-- its normal living state)? It gates an owner ACTION, never what anyone may see, so it is a
-- non-disclosure lifecycle reader and lives in its own file — with the one trigger that applies the
-- same gate to consent in flight (a death case opening spends pending confirmations). Everything below
-- the line is the migration's own text for those two routines (test/afterReleaseFileView.test.ts holds
-- the two mirror files together to byte equality with the migration).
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

-- ── estate_lifecycle_after_release_rule() ── trigger ─────────────────────────────────────  [INTERNAL]
-- The same PROCESS gate, applied to consent in flight: once the estate leaves its living state (a death
-- case is opened), every pending confirmation for an advance instruction in that estate is spent for
-- good (`invalidated`). A dialog the owner opened while living cannot be confirmed later — not during the
-- case, and not after a rejected case returns the estate to active; a fresh dialog is required.
-- Confirmed instructions are NOT touched: the owner's decision stands, and only release makes it
-- effective. A REACTOR on the lifecycle table: it attaches a trigger and asks the gate above; it never
-- reads or writes the table, and decides nothing anyone may see.
create or replace function public.estate_lifecycle_after_release_rule()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if coalesce(public.after_release_estate_living(new.estate_id), false) then
    return null;
  end if;
  perform public.file_view_take_locks(new.estate_id);
  update public.document_file_view_instruction_confirmations
     set used_at = clock_timestamp(), outcome = 'invalidated'
   where estate_id = new.estate_id and used_at is null;
  return null;
end;
$function$;
revoke execute on function public.estate_lifecycle_after_release_rule() from public, anon, authenticated, service_role;

drop trigger if exists estate_lifecycle_after_release_rule on public.estate_lifecycle;
create trigger estate_lifecycle_after_release_rule
  after insert or update on public.estate_lifecycle
  for each row execute function public.estate_lifecycle_after_release_rule();

