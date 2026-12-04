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
| Shipped mobile builds (pilot c78d104c, 833187e2, a4c1030) | No evidence panel, so they never call attach. Unaffected. |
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

**Retention is not changed.** Nothing runs on a schedule; a bound copy is never selected by the sweep; the
existing Vault orphan sweep only ever lists the `documents` bucket.

## Rollback

Order: **mobile, then admin, then API, then SQL** — the reverse of rollout.

1. Mobile #243 needs nothing: once the contract probe is gone it reads `unconfirmed` and stays
   check-only. (#239 at 262b066 would fail its strict list decoder on 0079 — it must not be the build
   rolled back *to* while 0079 is live.)
2. Admin: redeploy the previous build. Accept is refused by a 0079 API until the SQL below runs (Reject
   works) — the same accept gap as rollout, in reverse.
3. API: redeploy the previous build (the submit, sweep and purge routes disappear).
4. SQL: the block below. It restores the three pre-0079 routine bodies **verbatim** and removes the
   contract probe and the bind-on-insert trigger. It keeps every row, column, copy, attempt, open, claim
   and purge record, the bucket, the immutability trigger and the two deletion guards. After it, old
   clients attach unbound receipts again, and an accept no longer requires an open. Re-applying 0079
   afterwards is safe: every statement in it is guarded or `create or replace`.

Proven locally by `scripts/demoEvidenceRevisionLocal.mjs` section 15: the three routines' catalog
fingerprints (body, ACL, security definer) equal the pre-0079 snapshot; bound receipts are byte-identical
before and after; the old attach works; 0079 re-applies and its new route works again.

```sql
-- rollback-0079
-- Restores the three pre-0079 routine bodies verbatim (attach and review from db/bootstrap/60_functions.sql,
-- list from 0074), removes the contract probe and the bind-on-insert trigger. KEEPS every row and object.
begin;
drop trigger if exists death_verification_evidence_must_bind on public.death_verification_evidence;
drop function if exists public.death_evidence_attach_contract();

CREATE OR REPLACE FUNCTION "public"."attach_death_verification_evidence"("p_case" "uuid", "p_document" "uuid") RETURNS "uuid"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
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
  returning id into v_evidence;

  perform public.write_audit(
    'death_case.evidence_attached', 'death_verification_evidence', v_evidence, v_estate,
    jsonb_build_object('case_id', p_case, 'evidence_id', v_evidence, 'document_id', p_document));
  return v_evidence;
end $$;

CREATE OR REPLACE FUNCTION "public"."authorize_purge"("p_outbox_id" "uuid") RETURNS TABLE("v_bucket" "text", "v_path" "text")
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare v_estate uuid;
begin
  if auth.uid() is null then raise exception 'auth_required' using errcode = '42501'; end if;
  select o.estate_id into v_estate
    from public.storage_deletion_outbox o where o.id = p_outbox_id and o.status <> 'purged';
  if not found then raise exception 'outbox_not_found_or_purged' using errcode = 'P0002'; end if;
  if not public.is_estate_owner(v_estate) then raise exception 'not_estate_owner' using errcode = '42501'; end if;

  update public.storage_deletion_outbox set attempts = attempts + 1 where id = p_outbox_id;
  return query
    select o.bucket, o.object_path from public.storage_deletion_outbox o where o.id = p_outbox_id;
end;
$$;
revoke execute on function public.attach_death_verification_evidence(uuid, uuid) from public, anon;
grant  execute on function public.attach_death_verification_evidence(uuid, uuid) to authenticated;

CREATE OR REPLACE FUNCTION "public"."admin_review_death_evidence"("p_evidence" "uuid", "p_outcome" "text", "p_note" "text" DEFAULT NULL::"text") RETURNS "text"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  v_uid     uuid;
  v_case    uuid;
  v_estate  uuid;
  v_status  text;
begin
  perform public.admin_require_gate();
  v_uid := auth.uid();

  if p_outcome not in ('reviewed_accepted', 'reviewed_rejected') then
    raise exception 'invalid_review_outcome' using errcode = 'P0001';
  end if;

  select e.case_id, e.estate_id, e.review_status
    into v_case, v_estate, v_status
    from public.death_verification_evidence e
   where e.id = p_evidence
   for update;
  if v_case is null then
    raise exception 'evidence_not_found' using errcode = 'P0002';
  end if;

  if v_status = p_outcome then
    return v_status; -- idempotent replay: no re-stamp, no re-audit
  end if;
  if v_status <> 'received' then
    raise exception 'evidence_already_reviewed' using errcode = 'P0001';
  end if;

  update public.death_verification_evidence
     set review_status = p_outcome, reviewed_by = v_uid, reviewed_at = now(), review_note = p_note
   where id = p_evidence;

  -- Direct insert, source='admin', severity high — the admin_decide_claim_packet precedent.
  -- Metadata names ids and the outcome; never document contents, titles, or claimant identity.
  insert into public.audit_logs (actor_id, estate_id, action, target_table, target_id, metadata, source)
  values (v_uid, v_estate, 'death_case.evidence_reviewed', 'death_verification_evidence', p_evidence,
          jsonb_build_object('severity', 'high', 'case_id', v_case,
                            'evidence_id', p_evidence, 'outcome', p_outcome),
          'admin');
  return p_outcome;
end $$;

CREATE OR REPLACE FUNCTION "public"."admin_set_attained_verification_level"("p_case" "uuid", "p_level" "public"."verification_level", "p_basis" "text" DEFAULT NULL::"text") RETURNS "text"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  v_uid    uuid;
  v_estate uuid;
  v_status text;
  v_old    public.verification_level;
begin
  perform public.admin_require_gate();
  v_uid := auth.uid();

  if p_level is null then
    raise exception 'invalid_verification_level' using errcode = 'P0001';
  end if;

  select c.estate_id, c.status, c.attained_level
    into v_estate, v_status, v_old
    from public.death_verification_cases c
   where c.id = p_case
   for update;
  if v_estate is null then
    raise exception 'case_not_found' using errcode = 'P0002';
  end if;
  if v_status <> 'open' then
    raise exception 'case_not_open' using errcode = 'P0001';
  end if;

  if v_old is not distinct from p_level then
    return p_level::text; -- idempotent replay: no re-stamp, no re-audit
  end if;

  update public.death_verification_cases
     set attained_level = p_level, updated_at = now()
   where id = p_case;

  insert into public.audit_logs (actor_id, estate_id, action, target_table, target_id, metadata, source)
  values (v_uid, v_estate, 'death_case.attained_level_set', 'death_verification_cases', p_case,
          jsonb_build_object('severity', 'high', 'case_id', p_case,
                            'old_level', v_old::text, 'new_level', p_level::text,
                            'basis', p_basis),
          'admin');
  return p_level::text;
end $$;

CREATE OR REPLACE FUNCTION "public"."apply_estate_lifecycle_transition"("p_estate" "uuid", "p_to" "text", "p_case" "uuid", "p_reason" "text") RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  v_from text;
begin
  select l.state into v_from
    from public.estate_lifecycle l
   where l.estate_id = p_estate
   for update;
  if v_from is null then
    v_from := 'active';
  end if;

  -- The closed map. An unknown current state is unreachable (table CHECK) but still refused here:
  -- unknown state fails closed, it is never a wildcard. challenge_halted and released have NO
  -- outbound edges, deliberately (see the header).
  if not (
       (v_from = 'active'                     and p_to = 'death_verification_pending')
    or (v_from = 'death_verification_pending' and p_to = 'active')
    or (v_from = 'death_verification_pending' and p_to = 'death_verified')
    or (v_from = 'death_verified'             and p_to = 'owner_notification_dispatched')
    or (v_from = 'owner_notification_dispatched' and p_to = 'challenge_window')
    or (v_from = 'death_verification_pending' and p_to = 'challenge_halted')
    or (v_from = 'death_verified'             and p_to = 'challenge_halted')
    or (v_from = 'owner_notification_dispatched' and p_to = 'challenge_halted')
    or (v_from = 'challenge_window'           and p_to = 'challenge_halted')
    or (v_from = 'challenge_window'           and p_to = 'released')
  ) then
    raise exception 'invalid_lifecycle_transition' using errcode = 'P0001';
  end if;

  insert into public.estate_lifecycle (estate_id, state, updated_at, updated_case_id)
  values (p_estate, p_to, now(), p_case)
  on conflict (estate_id) do update
    set state = excluded.state,
        updated_at = excluded.updated_at,
        updated_case_id = excluded.updated_case_id;

  perform public.write_audit(
    'estate_lifecycle.transition', 'estate_lifecycle', p_case, p_estate,
    jsonb_build_object('from_state', v_from, 'to_state', p_to,
                       'case_id', p_case, 'reason', p_reason));
end $$;

CREATE OR REPLACE FUNCTION "public"."approve_access_request"("p_request_id" "uuid", "p_visibility_tier" "text" DEFAULT 'limited_detail'::"text") RETURNS SETOF "public"."access_requests"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public', 'extensions'
    AS $$
declare
  v_user      uuid := auth.uid();
  v_estate    uuid;
  v_requester uuid;
  v_category  text;
  v_status    text;
  v_role      text;
  v_grant_id  uuid;
begin
  if v_user is null then
    raise exception 'unauthenticated' using errcode = '42501';
  end if;

  -- Lock the request row for the txn (no concurrent double-approve).
  select estate_id, requester_user_id, category, status
    into v_estate, v_requester, v_category, v_status
  from public.access_requests
  where id = p_request_id
  for update;

  if v_estate is null then
    raise exception 'request_not_found';  -- P0001 -> 400
  end if;

  -- SECURITY SPINE (privilege gate): owner-only, BEFORE any mutation.
  if not public.is_estate_owner(v_estate) then
    raise exception 'not estate owner' using errcode = '42501';
  end if;

  -- Only a pending request can be approved (prevents double-approve / duplicate grant).
  if v_status is distinct from 'pending' then
    raise exception 'request_not_pending';  -- P0001 -> 400
  end if;

  -- Owner-chosen disclosure tier; restrict to the two document-meaningful tiers (mirrors
  -- the grant UI's tierOptions). Avoids a raw CHECK violation (500) on a bad tier.
  if p_visibility_tier not in ('full_detail','limited_detail') then
    raise exception 'unsupported visibility tier';  -- P0001 -> 400
  end if;

  -- Resolve the requester's CURRENT NON-OWNERSHIP role in the estate (for grantee_role + the
  -- ceiling matrix). The ownership exclusion stays IN the WHERE (mirrors create_access_request):
  -- a (estate, user) may have >1 approved membership (no (estate,user) uniqueness — accept_
  -- invitation keys idempotency on source_invitation_id; V2 adds ownership roles). A status-only
  -- lookup could grab an OWNERSHIP row and stamp grantee_role='primary_user', which the
  -- access_grants.grantee_role CHECK rejects -> a 500 on approval. Filtering here keeps
  -- grantee_role valid AND resolves the role the SAME way the request's requester_role was stamped.
  select m.role into v_role
  from public.estate_memberships m
  where m.estate_id = v_estate
    and m.user_id = v_requester
    and m.status = 'approved'
    and not public.is_ownership_role(m.role)
  limit 1;

  -- Null = the requester is no longer an approved non-ownership member (revoked between request
  -- and approval, or now only an ownership role). Clean 400 with a readable message — NOT a 500.
  if v_role is null then
    raise exception 'requester is no longer an eligible member of this estate';  -- P0001 -> 400
  end if;

  -- Create the ALREADY-APPROVED category grant (inline; create_document_grant is doc-only).
  -- enforce_grant_ceiling no-ops here (document_id null). The one-active-category-grant
  -- unique index may fire -> already-granted path in the handler below.
  begin
    insert into public.access_grants
      (estate_id, grantee_user_id, grantee_role, professional_type,
       document_id, category, visibility_tier, release_condition,
       requires_step_up, status, granted_by_user_id,
       approved_at, approved_by_user_id)
    values
      (v_estate, v_requester, v_role, null,
       null, v_category, p_visibility_tier, 'after_access_request_approval',
       false, 'active', v_user,
       now(), v_user)
    returning id into v_grant_id;
  exception
    when unique_violation then
      -- Already-granted: an active category grant exists for this grantee. Link it, mark
      -- the request approved, no duplicate, no error (idempotent).
      select g.id into v_grant_id
      from public.access_grants g
      where g.estate_id = v_estate
        and g.grantee_user_id = v_requester
        and g.category = v_category
        and g.status = 'active'
      limit 1;
  end;

  update public.access_requests
     set status = 'approved',
         resolved_at = now(),
         resolved_by_user_id = v_user,
         resulting_grant_id = v_grant_id
   where id = p_request_id;

  perform public.write_audit(
    'access_request.approved',
    'access_requests',
    p_request_id,
    v_estate,
    jsonb_build_object(
      'grant_id', v_grant_id,
      'category', v_category,
      'grantee_user_id', v_requester,
      'visibility_tier', p_visibility_tier
    )
  );

  -- ★ PHASE 10-E — the REQUESTER learns the outcome of THEIR OWN request, and nothing else. The copy
  -- says the request was approved; it does not say what became visible, which tier was chosen, or
  -- what the estate contains. One notification, not two: the grant created above deliberately does
  -- NOT also emit `access_grant.created`, because a person who asked one question should get one
  -- answer.
  perform public.emit_lifecycle_notification(
    v_requester,
    v_estate,
    'access_request.approved',
    public.notification_estate_home(v_estate, v_requester)
  );

  return query select r.* from public.access_requests r where r.id = p_request_id;
end;
$$;
revoke execute on function public.admin_review_death_evidence(uuid, text, text) from public, anon;
grant  execute on function public.admin_review_death_evidence(uuid, text, text) to authenticated;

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
