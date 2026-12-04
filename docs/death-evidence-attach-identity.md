# 0079 — one death-verification evidence receipt per request and document

**Status: source only. Not for rollout until the replacement question below is decided.**

## What 0079 changes

`attach_death_verification_evidence` was a plain insert. A send that got no answer, then a second send
of the same document, recorded two receipts and two `death_case.evidence_attached` events. A client
cannot prevent that alone: a timed-out request can still commit after the client has looked and found
nothing.

0079 makes a submission `(case_id, document_id)`:

- the unique index `death_verification_evidence_case_document_key`;
- an insert that does nothing on conflict;
- a lookup of the existing receipt.

A repeat, or a concurrent second send, passes every gate first. It then returns the original receipt,
with no new row, no new event, and the original submitter, time and review state unchanged.
`death_evidence_attach_contract()` reports whether that identity is in force.

## The replacement question (executed, not inferred)

`scripts/verifyEvidenceReplacement.mjs` builds the nonprod stack and runs every step through the real
routines. The stack is the Model C bootstrap through 0060, `db/migrations` 0061–0072, plus 0074 and 0079.

| Thing | Identified by | After the owner replaces A with B |
|---|---|---|
| Vault document | `documents.id` | **same id**, same title, same `created_at` |
| File | `documents.storage_path` (+ `size_bytes`, `mime_type`) | **changes** to B's object |
| Digest | `documents.sha256` | **not updated** — still A's digest when one was recorded (the app records none) |
| Evidence receipt | `death_verification_evidence.id` → `document_id` | **same row**, same review outcome |

Observed (12/12, identical across two runs, on Postgres 17):

1. The evidence row stores only the document id. It records no storage object, size, digest or version.
2. `replace_vault_document` **accepts** a replace while the document is attached to an open request.
   It blocks for an active claim, a legal hold and retention, but not for death-verification evidence.
3. The reviewer's case file (`admin_get_death_verification_case`) is **byte-identical** before and
   after the replace. It carries title, type, `uploaded_at` (the document's `created_at`) and the
   review fields, but no path, size or digest.
4. **No reviewer file-read path exists for death-verification evidence.**
   - In the database, no routine joins this evidence to a storage path or object. A comment-stripped
     catalog search proves this; it does find the claim-evidence door, and it finds a planted routine
     that does make such a join.
   - Over HTTP, the only evidence byte routes (`api/claims/[action].ts` in the API and
     `app/api/claim-evidence` in the admin console) serve claim packets.
   - The reviewer console calls only metadata and decision routines for this evidence.
5. A review outcome recorded while the document held A **stays on the receipt**, and the receipt now
   resolves to B. A's outcome appears to apply to B.
6. Resubmitting the replaced document:
   - **under 0079**, returns the original, already-reviewed receipt;
   - **before 0079**, creates a second receipt in `received`, while the first keeps A's outcome.

Point 5 predates 0079. 0079 changes point 6: a resubmission of different bytes is answered with the
earlier reviewed receipt instead of a new receipt for a reviewer to see.

## The product choice to make before rollout

The identity rule is unchanged in this PR. The options:

1. **Refuse replace, and delete, while a document is attached to a death-verification request** (or
   only an open one). This follows the existing claim, legal-hold and retention blocks. It is the
   smallest change and keeps `(case_id, document_id)` truthful.
2. **Bind a receipt to the file.**
   - Snapshot the storage object (and a digest) on the evidence row at submission, and make the
     identity `(case_id, document_id, file)`.
   - A replaced file then becomes a new submission, and the old review stays with the old file.
   - It needs a reviewer file door to mean anything, and the app would need to record digests.
3. **Mark replaced evidence for re-review.** This changes recorded evidence, so it is a product
   decision, not a migration's.
4. **Accept as is.** This is defensible only if "review" is understood to be of metadata, which is all
   the reviewer can see today.

## Rollout, once decided

1. Run `db/verification/0079_death_evidence_duplicate_preflight.sql`. It is read-only. Proceed only if
   it reports zero duplicate pairs.
2. Apply 0079 on nonprod first.
3. Verify `death_evidence_attach_contract()` from a **signed-in nonprod client**. It answers
   `one_receipt_per_request_document`.

The mobile app's check-only behaviour against an older server is a single-device courtesy, not a
guarantee. The database constraint is what stops two clients from creating duplicate receipts.

## Evidence scripts

| Script | What it proves |
|---|---|
| `scripts/verifyEvidenceReplacement.mjs [--with-migration <0074>]` | the table above |
| `scripts/verify0079Integration.mjs [--with-migration <0074>]` | the stack before 0079 runs origin/main's routine; 0079 keeps every line of it; nothing else in the catalog changes; behaviour with 0074's reader |
| `scripts/verifyEvidenceAttachConcurrency.mjs --database-url <local>` | two real connections: one receipt, one event, the first sender kept; a rollback case; a refused caller; a legacy control that does duplicate |
| `db/tests/death_verification_authorization.sql` (via `verifySqlAuthorization.mjs`) | repeat semantics, refused callers, the contract and its failure mode |
