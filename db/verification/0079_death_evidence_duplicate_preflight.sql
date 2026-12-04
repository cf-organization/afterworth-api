-- 0079 PREFLIGHT · read-only. Run BEFORE applying migration 0079.
--
-- Reports every (request, document) pair that already holds more than one death-verification
-- evidence receipt. Migration 0079 refuses to apply while any exist, and it never deletes or rewrites
-- evidence. Which receipt to keep (the submitter, time and review state on each may differ) is a
-- product decision for a person, not for this file.
--
-- ★ READ ONLY BY CONSTRUCTION. The transaction is declared read-only before any query runs, and it ends
-- in ROLLBACK, so a pasted edit that tries to write fails instead of changing evidence.
--
-- Output, first: one summary row. `duplicate_pairs = 0` means 0079 can apply.
-- Then: one row per duplicate pair, with ids an operator needs to look the rows up and nothing else
-- (no titles, no names, no email addresses).

begin transaction read only;

select count(*)                    as duplicate_pairs,
       coalesce(sum(n) - count(*), 0) as surplus_receipts
  from (select count(*) as n
          from public.death_verification_evidence
         group by case_id, document_id
        having count(*) > 1) d;

select e.case_id,
       e.document_id,
       count(*)                                   as receipts,
       count(distinct e.submitted_by)             as distinct_submitters,
       min(e.submitted_at)                        as first_submitted_at,
       max(e.submitted_at)                        as last_submitted_at,
       array_agg(e.review_status order by e.submitted_at, e.id) as review_states_oldest_first,
       array_agg(e.id order by e.submitted_at, e.id)            as evidence_ids_oldest_first
  from public.death_verification_evidence e
 group by e.case_id, e.document_id
having count(*) > 1
 order by min(e.submitted_at), e.case_id, e.document_id;

rollback;
