-- 0079 · Death-verification evidence: one receipt per request and document.
--
-- ★ THE DEFECT (mobile PR #239 review, 2026-12-04). `attach_death_verification_evidence` was a plain
-- insert, and `death_verification_evidence` had no identity beyond its row id. A send that got no
-- answer, followed by a second send of the same document, recorded the same document twice: two
-- receipts, two `death_case.evidence_attached` events. A client cannot prevent that alone, because a
-- timed-out request can still commit after the client has looked and found nothing.
--
-- ★ THE IDENTITY. A submission is (request, document): `(case_id, document_id)`.
--   · Who sends it does not change what it is. A second representative sending the same document to
--     the same request gets the original receipt, and the original submitter stays on it.
--   · A Vault document has no versions. `replace_vault_document` swaps the bytes under the same id
--     ("NO versioning"), and evidence references the document, not its bytes.
--   · This table carries one kind of evidence. Claim and lead evidence live in their own tables.
--
-- ★ OPEN PRODUCT QUESTION — NOT DECIDED BY THIS FILE, AND NOT FOR ROLLOUT UNTIL IT IS. Because a receipt
-- names the document and not its bytes, an owner who replaces the file (allowed while it is attached)
-- leaves the receipt — and any review outcome on it — pointing at the NEW file; the reviewer's case
-- file does not change and offers no way to read the file. Under this identity a resubmission of the
-- replaced document returns that already-reviewed receipt (before 0079 it created a second, unreviewed
-- one). Executed in scripts/verifyEvidenceReplacement.mjs; the choices are in
-- docs/death-evidence-attach-identity.md.
--
-- ★ WHAT A REPEAT DOES. It passes every gate a first send passes (caller, designee, OPEN request,
-- document in estate) and then returns the existing receipt's id. It writes no row and no audit
-- event, and the original submitter, time and review state are untouched.
--
-- ★ ATOMIC. The unique index is the identity. Two concurrent sends race on it: one inserts and writes
-- the event, the other waits for that commit and returns the same id. Measured with two real
-- connections: `scripts/verifyEvidenceAttachConcurrency.mjs`.
--
-- ★ THE APP ASKS, IT DOES NOT ASSUME. `death_evidence_attach_contract()` reads the catalog on every
-- call and answers 'one_receipt_per_request_document' only while the index exists, is unique and
-- valid, and covers exactly (case_id, document_id). The mobile app offers "Send it again" only on
-- that answer. Against a server without 0079 the call fails, and the app keeps the check-only path.
--
-- ★ HISTORICAL DUPLICATES ARE NEVER DELETED OR REWRITTEN HERE. If any (case_id, document_id) already
-- holds more than one receipt, this file refuses before changing anything. Run the read-only
-- `db/verification/0079_death_evidence_duplicate_preflight.sql` to see them; resolving them is a
-- product decision, not a migration's.
--
-- ★ INDEPENDENT OF 0073–0078. Reads and changes nothing they add. Applies with or without 0074.
-- Idempotent: re-running is safe.

do $$
begin
  if to_regclass('public.death_verification_evidence') is null
     or to_regprocedure('public.attach_death_verification_evidence(uuid, uuid)') is null
     or to_regprocedure('public.is_estate_executor(uuid, uuid)') is null
     or to_regprocedure('public.write_audit(text, text, uuid, uuid, jsonb)') is null then
    raise exception '0079_prerequisite_missing: the death-verification foundation (0052 and its routines) must exist before 0079. Nothing has been changed.';
  end if;
end $$;

do $$
declare
  v_pairs bigint;
begin
  select count(*) into v_pairs
    from (select 1 from public.death_verification_evidence
           group by case_id, document_id having count(*) > 1) d;
  if v_pairs > 0 then
    raise exception '0079_duplicate_evidence: % request/document pair(s) already hold more than one receipt. Run db/verification/0079_death_evidence_duplicate_preflight.sql (read-only) and resolve them before applying 0079. Nothing has been changed.', v_pairs;
  end if;
end $$;

-- The identity. Building it would also fail on a duplicate (23505), so the check above is the clear
-- message and this is the guarantee.
create unique index if not exists death_verification_evidence_case_document_key
  on public.death_verification_evidence (case_id, document_id);

-- ★ BYTE-IDENTICAL to db/functions/death_verification.sql (pinned by test/deathEvidenceAttachIdentity.test.ts).
create or replace function public.attach_death_verification_evidence(p_case uuid, p_document uuid)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid        uuid := auth.uid();
  v_estate     uuid;
  v_status     text;
  v_doc_estate uuid;
  v_evidence   uuid;
begin
  if v_uid is null then
    raise exception 'auth_required' using errcode = '42501';
  end if;

  select c.estate_id, c.status into v_estate, v_status
    from public.death_verification_cases c
   where c.id = p_case;
  -- Nonexistent case and foreign case answer with the same bytes: the caller learns nothing about
  -- whether a case exists anywhere they are not a designee.
  if v_estate is null or not public.is_estate_executor(v_estate, v_uid) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  if v_status <> 'open' then
    raise exception 'case_not_open' using errcode = 'P0001';
  end if;

  select d.estate_id into v_doc_estate from public.documents d where d.id = p_document;
  -- One sentinel for missing and foreign alike: a designee cannot probe the document space of
  -- other estates through attachment errors.
  if v_doc_estate is null or v_doc_estate <> v_estate then
    raise exception 'doc_not_in_estate' using errcode = 'P0001';
  end if;

  insert into public.death_verification_evidence (case_id, estate_id, document_id, submitted_by)
  values (p_case, v_estate, p_document, v_uid)
  on conflict (case_id, document_id) do nothing
  returning id into v_evidence;

  if v_evidence is null then
    -- The same submission already exists (committed: ON CONFLICT waited for any concurrent writer).
    -- Return it unchanged. No new row, no new event.
    select e.id into v_evidence
      from public.death_verification_evidence e
     where e.case_id = p_case and e.document_id = p_document;
    if v_evidence is null then
      -- The conflicting receipt vanished between the two statements. Never report success without
      -- a receipt; the caller re-reads the request.
      raise exception 'evidence_conflict_retry' using errcode = '40001';
    end if;
    return v_evidence;
  end if;

  perform public.write_audit(
    'death_case.evidence_attached', 'death_verification_evidence', v_evidence, v_estate,
    jsonb_build_object('case_id', p_case, 'evidence_id', v_evidence, 'document_id', p_document));
  return v_evidence;
end $function$;
revoke execute on function public.attach_death_verification_evidence(uuid, uuid) from public, anon;
grant  execute on function public.attach_death_verification_evidence(uuid, uuid) to authenticated;

create or replace function public.death_evidence_attach_contract()
 returns text
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  select case when exists (
    select 1
      from pg_catalog.pg_index i
      join pg_catalog.pg_class ix on ix.oid = i.indexrelid
     where i.indrelid = 'public.death_verification_evidence'::regclass
       and ix.relname = 'death_verification_evidence_case_document_key'
       and i.indisunique and i.indisvalid and i.indpred is null
       and (select array_agg(a.attname::text order by k.ord)
              from unnest(i.indkey::int2[]) with ordinality as k(attnum, ord)
              join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum)
           = array['case_id', 'document_id']
  ) then 'one_receipt_per_request_document' else 'unconfirmed' end
$function$;
revoke execute on function public.death_evidence_attach_contract() from public, anon;
grant  execute on function public.death_evidence_attach_contract() to authenticated;

-- ★ PROVE IT TOOK, IN THE MIGRATION ITSELF. Structural only: no fixture rows, nothing written.
do $$
declare
  v_contract text;
  v_body     text;
begin
  select public.death_evidence_attach_contract() into v_contract;
  if v_contract is distinct from 'one_receipt_per_request_document' then
    raise exception '0079_self_check: the identity index is missing, not unique, invalid or on the wrong columns (contract answered %).', v_contract;
  end if;
  select pg_get_functiondef('public.attach_death_verification_evidence(uuid, uuid)'::regprocedure) into v_body;
  if position('on conflict (case_id, document_id) do nothing' in v_body) = 0 then
    raise exception '0079_self_check: attach_death_verification_evidence does not resolve a repeat to the existing receipt.';
  end if;
end $$;
