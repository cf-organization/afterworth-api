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

**Review** (admin console → `GET /api/claims/view_death_evidence?evidenceId=…`):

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
   - the latest check verified;
   - a verified open by **this** reviewer.
   A **reject** is always possible.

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

## Proposed rollout order

1. Product decisions below.
2. Run the preflight on each environment. Record the summary row.
3. In **one window**: apply 0079, deploy the API, and deploy admin #11. The route and the migration must
   land together: without the route, the new contract string would let #243 offer sends that 404.
   The admin and the API must also land together, because each half alone disables Accept:
   - admin #11 fails closed on an old API;
   - the admin on `main` is refused by a new API.
   Reject keeps working throughout.
4. Re-run the preflight. Its summary row must equal step 2's.
5. Mobile #239 + #243. It stays check-only until step 3 is live.

## Product decisions still open

1. **Retention of `death-evidence` copies.** 0079 adds no deletion path. Copies live as long as their
   receipt does. Deleting a case cascades to its receipts but **not** to storage objects, so copies
   would be orphaned. A retention period, a deletion trigger and a legal-hold interaction need a
   decision.
2. **Legacy receipts can no longer be newly accepted.** Is reject-and-resubmit the right path for any
   unreviewed unbound receipt the preflight finds on a hosted environment?
3. **The accept gap.** If the admin and the API ship apart, no evidence can be accepted in between
   (Reject still works). Is a short, coordinated window acceptable, or should one side carry a
   compatibility path?
4. **Evidence documents still cannot be deleted from the Vault** (the existing FK is restrict). With a
   protected copy, the FK could be relaxed. That is a separate decision.
5. **Whether a reviewer must re-open after a failed later check.** As written, the latest check must be
   verified.
