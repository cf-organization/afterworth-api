-- 0079 preflight · READ-ONLY. Runs before or after 0079 and changes nothing.
--
-- Separates three kinds of death-verification evidence receipt, without inferring anything about bytes:
--   · BOUND      — written by 0079's submission path: names a file revision and a stored copy.
--   · UNBOUND    — written before 0079. Which bytes were sent, or reviewed, is UNKNOWN and is reported
--                  as unknown. Today's Vault file says nothing about it, and nothing here looks.
--   · DUPLICATE  — more than one receipt for the same request and document. Reported in two groups:
--                  among unbound receipts (historical; may be one file sent twice OR two different files
--                  — this cannot tell which) and among bound receipts at the SAME revision (must be zero;
--                  the unique index forbids it).
--
-- Column names introduced by 0079 are read through to_jsonb(row), so this file runs on a database that
-- does not have them yet; there every receipt is unbound.
--
-- Output: one summary row, then one row per unbound receipt (ids only — no titles, paths or people).

begin transaction read only;

with r as (
  select e.id, e.case_id, e.document_id, e.review_status, e.submitted_at,
         (to_jsonb(e) ->> 'file_version')::int  as file_version,
         (to_jsonb(e) ->> 'evidence_object')     as evidence_object
    from public.death_verification_evidence e
)
select 'summary' as kind,
       count(*)                                                        as receipts,
       count(*) filter (where evidence_object is not null)             as bound,
       count(*) filter (where evidence_object is null)                 as unbound_unknown_revision,
       count(*) filter (where evidence_object is null and review_status = 'reviewed_accepted') as unbound_already_accepted,
       count(*) filter (where evidence_object is null and review_status = 'reviewed_rejected') as unbound_already_rejected,
       (select count(*) from (select 1 from r where evidence_object is null
                               group by case_id, document_id having count(*) > 1) d) as unbound_duplicate_pairs,
       (select count(*) from (select 1 from r where evidence_object is not null
                               group by case_id, document_id, file_version having count(*) > 1) d) as bound_same_revision_duplicates
  from r;

with r as (
  select e.id, e.case_id, e.document_id, e.review_status, e.submitted_at,
         (to_jsonb(e) ->> 'evidence_object') as evidence_object
    from public.death_verification_evidence e
)
select 'unbound' as kind, r.id as evidence_id, r.case_id, r.review_status, r.submitted_at,
       count(*) over (partition by r.case_id, r.document_id) > 1 as shares_request_and_document
  from r
 where r.evidence_object is null
 order by r.case_id, r.submitted_at, r.id;

rollback;
