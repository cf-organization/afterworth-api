# 0079 — a death-evidence review applies to one immutable submitted file revision

**Status: draft, source only.** Applied to disposable local stacks and nowhere else. Not for rollout
until the decisions at the end are made.

This replaces the first draft of 0079 (`…_attach_identity.sql`, one receipt per request **and
document**). That draft was never applied anywhere. Its identity let a review recorded against file A
stay on a receipt that resolved to file B after the owner replaced the Vault file, and answered a
resubmission of B with A's already-reviewed receipt.

## Why the existing mechanisms are not enough on their own

| Candidate | Why it cannot be the binding |
|---|---|
| `document_id` | Names a slot in the Vault, not bytes. Replace keeps the id. |
| `documents.storage_path` | `replace_vault_document` moves it and queues the old object for deletion, so the path stops resolving to A. |
| `documents.sha256` | Never written by the app, and not updated by a replace. The demonstrated value was stale. |
| A client-supplied digest | Attests nothing; the server never saw the bytes. |
| `documents.file_version` (0072) | **Names** the revision correctly: a trigger moves it on every path change and no client can set it. But the bytes behind an old version are deleted, so it cannot be used to **retrieve** them. |

So the receipt binds `file_version` **and** a protected copy of the bytes the API itself read.

## Data model

`death_verification_evidence` (existing table) gains, all-or-nothing (`death_verification_evidence_binding_ck`):

| Column | Meaning |
|---|---|
| `file_version` | The 0072 revision that was submitted. |
| `evidence_object` | Object name in the private `death-evidence` bucket: `cases/<case>/<submission>`. Unique. |
| `evidence_sha256` | SHA-256 of the bytes **the API read** from the Vault object and wrote to the copy. |
| `evidence_size_bytes`, `evidence_mime_type` | As read. |
| `submission_id` | The attempt that bound it. |

- `unique (case_id, document_id, file_version)`: one receipt per request **and revision**. Legacy rows
  have `file_version` null, which the index treats as distinct, so historical duplicates need no repair.
- `death_verification_evidence_must_bind`: a new receipt **must** be bound.
- `death_verification_evidence_binding_immutable`: binding columns, `document_id` and `case_id` can
  never change, not even by the database owner. A legacy receipt cannot be bound after the fact.

New tables, both with RLS enabled and **no** client grants:

- `death_evidence_submissions`: one row per send attempt: case, estate, document, version, source path
  and size observed at start, submitter, 10-minute expiry, `state` (pending / bound / joined /
  refused), refusal reason.
- `death_evidence_file_opens`: one row per reviewer open: who, when, 5-minute expiry, `outcome`
  (verified / mismatch / missing), observed digest and size. Append-only once completed.

New bucket `death-evidence`: private, and **no storage policy**, so no client token can read or write it.
Only the service connection can.

## Flows

**Submit** (`POST /api/vault/grants/submit_death_evidence {caseId, documentId, fileVersion}`):

1. `begin_death_evidence_submission` runs as the executor. It applies the same gates as before
   (`not_authorized`, `case_not_open`, `doc_not_in_estate`).
   - If a receipt for **exactly** (case, doc, version) exists, it is returned (`200 existing`). Nothing
     is copied and no event is written.
   - Otherwise the version must be current (`409 evidence_file_changed`). An attempt row is written.
2. The API reads the Vault object (bounded), hashes it, and writes the copy.
3. `complete_death_evidence_submission` (service-only) runs on the attempt row only. It locks the
   `documents` row `FOR UPDATE`, which serializes it against `replace_vault_document`.
   - If the version or path moved, the outcome is `file_changed`.
   - Otherwise it inserts `ON CONFLICT DO NOTHING`. The winner is `bound`: one
     `death_case.evidence_attached` audit event, carrying the version, digest and size. The loser is
     `joined`: the same receipt, no event, and its surplus copy removed.

A submission prepared for A therefore attaches A or refuses. It can never attach B.

**Review** (admin console → `POST /api/claims/view_death_evidence {evidenceId}`):

1. `admin_authorize_death_evidence_file` runs the existing `admin_require_gate()` (admin, AAL2, live
   session, verified factor, 15-minute freshness).
   - An unbound receipt gets `409 evidence_file_unbound`. Otherwise an open row is written.
2. The API reads the copy and hashes it. `complete_death_evidence_file_open` records verified,
   mismatch or missing, and audits `death_case.evidence_file_opened` or `…_check_failed`.
3. Bytes are sent **only** when verified. The response carries `X-Evidence-Sha256` and `no-store`.
   Otherwise the answer is `409` with a reason.
4. Opening is **not** a decision. `admin_review_death_evidence` still records accept or reject
   explicitly. An **accept** now requires:
   - a bound receipt;
   - a verified open by **this** reviewer, completed **after** the latest failed check (mismatch or
     missing) by anyone — `death_evidence_verified_by(evidence, reviewer)`.

   Another reviewer's open never counts. Nor does an open of mine from before a failed check, even if a
   later check by someone else verified again: the deciding reviewer reopens this receipt. A **reject** is
   always possible. A decided receipt is never rewritten: a later failed check changes nothing on it, a
   different outcome is `evidence_already_reviewed`, and a replay of the same outcome re-stamps nothing.

The reviewer gets no Vault access. The open reads only the evidence copy, by the id of a receipt the
admin gate already lets them see. Executor, trustee and beneficiary visibility is unchanged:
`list_death_verification_evidence` adds `file_version` under the same 0074 disclosure rule as `doc_id`.
It never returns a review outcome or a digest.

## Retry identity (mobile draft PR #243, stacked on #239)

- The app reads `death_evidence_current_revision(case, doc)` when the person chooses a document. It
  sends that version, and only that one.
- An unanswered send is remembered as `doc@version`. A retry re-sends **that** version and never
  re-reads the current one, so a late retry for A after B exists returns A's receipt. Reconciling by
  re-reading the list matches `doc@version`: a receipt for the same document at another revision does
  not settle it.
- Sends are offered only when `death_evidence_attach_contract()` answers exactly
  `one_receipt_per_request_revision`. The retired `one_receipt_per_request_document` is read as
  `unconfirmed`, so the app stays check-only.

## Historical truth

- Pre-0079 receipts keep every column byte-identical. No digest is backfilled, no revision inferred
  from today's Vault file, no acceptance erased, no receipt rebound.
- They cannot be opened (`evidence_file_unbound`: which bytes were sent is unknown), and so cannot be
  **newly** accepted. They can still be rejected.
- `db/verification/0079_death_evidence_revision_preflight.sql` is read-only (`begin transaction read
  only … rollback`). It runs before or after 0079. Its summary row is
  `receipts | bound | unbound_unknown_revision | unbound_already_accepted | unbound_already_rejected |
  unbound_duplicate_pairs | bound_same_revision_duplicates`, followed by one row per unbound receipt.
  It separates "same request and document sent twice" (a duplicate) from "revision unknown" (legacy).
  The two overlap but are not the same fact.

## Old clients

| Client | Behaviour after 0079 |
|---|---|
| Designated pilot builds (c78d104c, 833187e2) | No death-evidence code. Unaffected. |
| Combined candidate a4c1030 | **Contains #239's panel and its strict reader** (an earlier version of this row said it had none: wrong). It cannot read a 0079 list. Never the 0079 evidence client. |
| Mobile #239 at 262b066 (unmerged, never shipped) | Its strict list decoder rejects the new `file_version` key, and it keys sends on the retired contract string. It would show a read error and offer no send. Superseded by #243. |
| Anything calling `attach_death_verification_evidence` | Gets its usual gates, then `client_update_required`. It cannot name a revision, so it cannot attach. |
| Admin console on `main` | Listing is unchanged. **Accept is refused** (`evidence_file_not_verified`) because it has no Open control. Reject works. Admin draft PR #11 adds the control. |
| Admin #11 against an API **without** 0079 | Cannot read the file facts, so it fails closed: Accept is disabled with a reason, and Reject works. |

## Storage lifecycle (copies in `death-evidence`)

The same discipline as 0070's guarded deletion of Vault objects, in separate routines that never touch
the `documents` bucket:

1. **Claim** — runs as the admin (`admin_require_gate`). Either:
   - `claim_death_evidence_orphans(grace, max)` (`POST /api/claims/sweep_death_evidence_orphans`). It first
     closes attempts that are still `pending` after their expiry (`expired`), then claims objects older
     than the grace that **no receipt points at**, whose attempt is absent, `refused`, `joined` or `expired`.
     An unexpired `pending` attempt is never claimed: it may still complete.
   - `begin_death_evidence_case_purge(case, reason)` (`POST /api/claims/purge_death_evidence_case`). Refused
     for an `open` case. Closes the case's `pending` attempts (`case_not_open`: a closed case can never
     bind another copy), and claims every object under `cases/<case>/`.
2. **Gate** — `authorize_death_evidence_removal(objects)` (service-only), under the object's advisory lock:
   `paused`, `not_claimed`, `in_flight` (a pending, unexpired attempt), `live` (a receipt points at it,
   unless it is a purge claim for that receipt's case) — or removable.
3. **Remove** — only what the gate released.
4. **Record** — `record_death_evidence_removal` (service-only) records `removed` only if the object is
   really gone from `storage.objects`; otherwise `failed`, retried next time.
5. **Finish a purge** — `finish_death_evidence_case_purge(case)` completes only when nothing remains under
   the prefix (`evidence_copies_remain` otherwise; a retry resumes). It **keeps the case and its receipts**:
   how long a decided case is kept is retention policy, which 0079 does not change, and a decided case is
   in any case held by `estate_lifecycle.updated_case_id`. Once complete, deleting the case strands nothing.

**Deleting a case cannot strand copies.** BEFORE DELETE triggers refuse (`evidence_copies_remain`) to delete
a case while any object exists under its prefix — bound or not — and to delete a bound receipt while its
copy exists. The cascade from `estates` reaches both. No application routine deletes a case or an estate.

**Pauses are obeyed and not changed.** `death_evidence_removal_paused()` is true whenever 0070's gate
`authorize_storage_removal(text[])` is absent or not executable by `service_role` — the state the existing
`pause-guarded-deletion` block in `docs/live-file-protection.md` puts it in. While paused, both claims refuse
(`deletion_paused`) and the gate answers `paused` for every object. Nothing in 0079 grants or revokes
anything on 0070's routines.

**0070 is not required.** On a database where 0070 was never applied (non-production today), `death_evidence_removal_paused()`
is true. It asks `to_regprocedure` first, inside a `CASE`, so it never asks for a privilege on a routine
that does not exist. Submission, the verified open and review need nothing from 0070 and work normally. Every
removal door is closed:
- both claims refuse `deletion_paused` before claiming anything;
- the gate answers `paused`;
- the API's sweep and purge routes answer `409 deletion_paused`;
- **the send path removes nothing**. A copy left by an interrupted, joined or refused send stays in the private
  bucket, unbound, with its attempt closed or pending.

Once the gate exists and is granted, the sweep claims those copies (`unfinished_submission`,
`abandoned_copy`) and removes them through the gate. Proven by `scripts/verifyEvidenceRemovalPaused.mjs`.

**A case or a bound receipt cannot be deleted while its copies exist** (the guards above). While removal is
unavailable, no copy can be removed, so such a case cannot be deleted either. No application routine
deletes a case or an estate; this only refuses a manual delete.

**Retention is not changed.** Nothing runs on a schedule; a bound copy is never selected by the sweep; the
existing Vault orphan sweep only ever lists the `documents` bucket.

## Rollback

**A rollback restores reader compatibility and keeps every gate closed.** It must not reopen either of the
two things 0079 closed: accepting evidence nobody opened, and minting receipts of unknown bytes.

> **Superseded (2026-12-04).** The block previously here restored the pre-0079 `attach` and
> `admin_review` bodies and dropped the bind-on-insert trigger. Rehearsed after real use, it let a reviewer
> **accept a bound receipt that nobody had opened**, and let old clients attach unbound receipts again. Do
> not use it; it is replaced by the block below.

Order: **API, then SQL, then admin.**

1. API: redeploy the previous build. The submit, open, sweep and purge routes disappear.
2. SQL: the block below.
   - **Restored:** `list_death_verification_evidence`, to the 0074 body verbatim. A pre-0079 reader
     (#239 at 262b066, or a4c1030) can decode the list again; #243 reads it too.
   - **Removed:** `death_evidence_attach_contract()`. #243 reads `unconfirmed`: it can still **read** what was
     sent, and it **cannot send**.
   - **Kept:** `admin_review_death_evidence` at its 0079 body. An accept still needs this reviewer's
     verified open, made after the latest failed check. The previous API has no open route, so no new open
     can be made, and **acceptance stays unavailable until 0079 and its API return**. Reject works, as before
     0079. A reviewer who verified a receipt's exact bytes before the rollback can still accept that one.
   - **Kept:** `attach_death_verification_evidence` at its 0079 body (`client_update_required`), so **intake
     stays closed**, and the bind-on-insert trigger.
   - **Kept:** every row, column, copy, attempt, open, claim and purge record, the bucket, the triggers, and
     every other 0079 routine.
   - Re-applying 0079 afterwards is safe: every statement in it is guarded or `create or replace`.
3. Admin: the previous build (Accept refused unless that reviewer verified the exact bytes before; Reject
   works). Admin #11 left in place fails closed against the previous API.
4. Mobile #243 needs nothing.

Optional, an owner decision: to close review entirely (Reject too) while rolled back, also run
`revoke execute on function public.admin_review_death_evidence(uuid, text, text) from authenticated;`, and
restore it with the matching `grant … to authenticated;`.

Proven locally by `scripts/demoEvidenceRevisionLocal.mjs` section 15:
- the list routine's fingerprint (body, ACL, definer) equals the pre-0079 snapshot;
- attach and review keep their 0079 fingerprints;
- bound receipts and copies are byte-identical before and after;
- the old attach still refuses;
- an unopened receipt cannot be accepted;
- 0079 re-applies, and its route works again.

```sql
-- rollback-0079
-- Restores the 0074 reader verbatim and removes the contract probe. Keeps 0079's attach and review (no gate
-- is lowered) and every row and object.
begin;

drop function if exists public.death_evidence_attach_contract();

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
               'doc_id', case when s.shown in ('row', 'title') then e.document_id else null end,
               'title', case when s.shown = 'title' then d.title else null end,
               'submitted_at', e.submitted_at,
               'submitted_by_me', e.submitted_by = v_uid) as item
        from public.death_verification_evidence e
        left join public.documents d on d.id = e.document_id
        cross join lateral (select public.vault_document_disclosure(e.document_id) as shown) s
       where e.case_id = p_case
    ) x;

  return jsonb_build_object('case_state', v_status, 'evidence', v_items);
end;
$function$;
revoke execute on function public.list_death_verification_evidence(uuid) from public, anon, service_role;
grant  execute on function public.list_death_verification_evidence(uuid) to authenticated;

commit;
```

## Proposed rollout order

1. Product decisions below.
2. Run the preflight on each environment. Record the summary row.
3. In **one window**, nonprod first, in this order: apply 0079 (SQL), deploy the API, deploy admin #11. The route and the migration must
   land together: without the route, the new contract string would let #243 offer sends that 404.
   The admin and the API must also land together, because each half alone disables Accept:
   - admin #11 fails closed on an old API;
   - the admin on `main` is refused by a new API.
   Reject keeps working throughout.
4. Re-run the preflight. Its summary row must equal step 2's.
5. Mobile #239 + #243 together (#243 is stacked on #239; **#239 alone at 262b066 must not ship against
   0079** — its strict decoder rejects `file_version`). It stays check-only until step 3 is live.
6. Only after nonprod is verified end to end (submit, open, accept, a sweep with nothing to claim): the
   same order on production, in a window the owner chooses.

## Product decisions still open

1. **Retention of `death-evidence` copies.** 0079 removes only orphans (on an admin's request) and the
   copies of a closed case an admin explicitly purges. It sets no retention period and runs nothing on a
   schedule. A retention period, who may purge which case states (today: any admin, any non-open case,
   with a reason), and a legal-hold interaction need a decision.
2. **Legacy receipts can no longer be newly accepted.** Nobody has to reject them: the executor sends the
   document's current revision as new evidence beside them (proven locally, section 13), and the old
   receipt stays as it was. Confirm that leaving never-reviewed legacy receipts as `received` forever is
   acceptable, or decide whether reviewers should reject them as superseded.
3. **The accept gap.** If the admin and the API ship apart, no evidence can be accepted in between
   (Reject still works). Is a short, coordinated window acceptable, or should one side carry a
   compatibility path?
4. **Evidence documents still cannot be deleted from the Vault** (the existing FK is restrict). With a
   protected copy, the FK could be relaxed. That is a separate decision.
5. **Re-open after a failed check.** As written, the deciding reviewer must re-open after ANY failed
   check, by anyone. Confirm that is the intended strictness.
6. **Pause scope.** Evidence-copy removal obeys 0070's guarded-deletion pause. Confirm it should, rather
   than having a pause of its own.
