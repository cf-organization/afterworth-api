# Vault file viewing (migration 0072)

Who may open the file behind a Vault document, and how that is applied to a database.

The rule is the owner's, approved for design on 2026-11-27 and recorded in the mobile repository
(`docs/open-product-decisions.md`, "Opening a Vault file"): sharing a document shares its details; opening
the file is a second, default-off choice — **"Allow <person> to view this file"** — for one person and one
document, on top of a currently released, document-specific `full_detail` grant.

## What is in this change

| Piece | Where |
|---|---|
| File version, three tables, ending rules, six caller routines and three API-only attesting routines | `db/migrations/0072_20261201_vault_file_viewing.sql` (mirror: `db/functions/vault_file_viewing.sql`) |
| The bounded read of the stored object, the digest, the response | `lib/vault/fileViewing.ts` |
| Five actions on the existing grants route | `api/vault/grants/[action].ts` — `file_view_state`, `prepare_file_view`, `allow_file_view`, `turn_off_file_view`, `open_file` |
| The list hint `canOpenFile` | `api/vault/documents.ts` |

The five actions live on the grants route because the deployment is at the Hobby 12-function ceiling. No
function was added.

## What a confirmation is bound to, who may attest, and what a release requires (review corrections, 2026-12-01)

**The confirmation is bound to bytes before the dialog is shown.** Two steps:

1. **Prepare** (`prepare_file_view`, when the owner asks to see the dialog).
   `begin_document_file_view_confirmation`, run as the signed-in owner, checks ownership, the five-part
   binding (estate, document, person, grant, file version), eligibility and the version **before any
   stored byte is read**, creates a confirmation row and records `document.file_view_approval_read`.
   The API reads the object once, within bounds, hashes it, and attests the digest onto the row
   (`attest_document_file_view_confirmation`). The owner's device receives only the row's id — the
   **confirmation reference** — and its expiry. The dialog carries that reference.
2. **Allow** (`allow_file_view { confirmationRef }`). `authorize_document_file_view_allow`, run as the
   signed-in owner, requires the reference to be theirs, attested, unused and unexpired, and everything
   it names to still hold. The API reads the object **again** and hashes it.
   `complete_document_file_view_allow` takes the estate lock and then asks **everything again** —
   the requester's ownership and the same five identities (`file_view_check_binding`) — and compares the
   digest read now with the digest attested in step 1.

- **Changed bytes are refused even when nothing else changed.** Same path, same version, same five
  identities, different bytes: `409 file_view_content_changed`, nothing approved,
  `document.file_view_confirmation_content_changed` recorded. The owner must look again.
- **A reference is single use and lasts 10 minutes.** Every answer to an Allow spends it: `allowed`,
  `already_allowed` (whether the gate or the completing routine says so) and changed bytes. Unknown,
  somebody else's, unattested, used, turned off and expired are one answer:
  `409 file_view_confirmation_invalid`.
- **Turn off spends every outstanding reference for that grant**, under the estate lock, whether or not
  there was an approval to end. A dialog opened earlier, a reference already answered "already allowed",
  or a delayed request cannot bring file viewing back after the owner turned it off. A confirmation
  prepared after the Turn off is a new decision and works.
- **The Allow gate decides under the estate lock too.** `authorize_document_file_view_allow` takes the
  same lock as Turn off and the completion, reads the reference again after it is held, and answers
  `already_allowed` only if its own transaction spent the reference (exactly one row). A Turn off that
  got there first leaves the reference refused; two submissions of one reference cannot both be
  acknowledged. The lock is held only for that database decision — the storage read happens after it.
- **Expiry is asked again after the estate lock is held.** A completion that waited for the lock past the
  reference's expiry records nothing.
- **Preparing for a person who is already allowed issues no reference** (`result: already_allowed`).
- A grant reassigned to another person or document while the confirmation was open is refused with
  `file_view_binding_changed`; nothing is approved for somebody else.

**Who may attest.** Three facts can be stated only on the API's server connection (`service_role`); a
signed-in client has no privilege to execute the routines that record them, and no routine a client can
execute takes a digest:

| Fact | Routine (API only) |
|---|---|
| "These are the bytes I read" (the digest for a confirmation, and at Allow) | `attest_document_file_view_confirmation`, `complete_document_file_view_allow` |
| "The stored bytes differ from what was approved" | `complete_document_file_view_allow`, `release_document_file_open` |
| "A verified response was released" | `release_document_file_open` |

**The server connection is not the authorization.** Each of those routines acts only on a row that a
person's **own signed-in session** created — a confirmation (`begin_…`) or an open attempt
(`authorize_document_file_open`). The routine reads who that person is **from the row**, never from the
API, and asks again whether that person owns the estate, or may open the file, now. The server connection
cannot create a confirmation or an attempt (it has no privilege on those routines, and no identity), so
it cannot approve or release anything nobody asked for.

**Open.** `authorize_document_file_open`, run as the signed-in caller, records the *attempt* and returns
its id. After the bounded read, `release_document_file_open(attempt, digest)` is the last look before the
buffer is handed to the response. It says yes only if the attempt is unresolved and unexpired (one release
per attempt, 2 minutes), the person recorded on it is still permitted, the version is
unchanged, and — for a person who is not the owner — the live approval is **the same approval** the
attempt was authorized under and its digest equals the digest of the buffer.

- **Turn off, then Allow again, while an earlier open is pending:** the new approval has a new identity,
  so the earlier open is not released. The person opens again and is served under the new approval. This
  holds even when the bytes are identical. It is the fail-closed choice: an open is released only under
  the approval it was authorized under.
- **Content mismatch:** if the stored bytes differ from the approved digest, the approval is ended
  (`content_mismatch`, final) and `document.file_open_content_mismatch` is recorded. The owner must choose
  again. Only the API can report this; a signed-in client cannot end anybody's approval by claiming one.

**Bounded reads (Allow and Open).** Before the first byte: storage's own size for the object
(`storage.objects.metadata`) must be present and within the upload ceiling, and so must the response's
declared length. While buffering: the transfer is cancelled the moment the bytes received exceed the stored
size or the ceiling. Always: a 20-second limit. An object with no recorded size is not read.

**Audit events.**

| Event | Means |
|---|---|
| `document.file_view_approval_read` | the server is about to read the file for a confirmation (`phase: confirmation`) or for an Allow (`phase: allow`) |
| `document.file_view_confirmation_content_changed` | at Allow, the stored bytes were not the bytes digested before the dialog was shown; nothing was approved |
| `document.file_view_allowed` / `document.file_view_turned_off` | the owner's choice |
| `document.file_open_attempted` | an open passed every check; a storage read is about to happen |
| `document.file_open_released` | a verified response was released for sending |
| `document.file_open_content_mismatch` | stored bytes differed from the approved digest; the approval was ended |

Events recorded on the API's connection carry the person they belong to as the actor and
`attested_by: api` in their details.

An attempt with no release is an open that sent nothing. A refused request (no permission) records nothing:
the refusal is one identical answer and is not an event about the document.

## Owner viewing — approved 2026-12-01

An authenticated owner may open their own Vault file, in their own estate, through the same audited
endpoint, with no approval. Each open is recorded. Grantee viewing stays a separate, default-off decision
for one person, one document, one grant and one file version.

## After the owner's death — decided 2026-12-01, NOT in 0072

0072 allows an approval only against a grant that is eligible NOW, and records none once the estate is
released. So under 0072 alone, a grant released *after verified death* can never carry file viewing.

The owner's decision, to be implemented and demonstrated in Block 3 as its own migration:

- The owner may authorize a named person **in advance**, for a specific file version, on a
  document-specific `full_detail` grant whose release condition is verified death.
- It is a **pending instruction, never current access.** Only verified estate release, plus every
  remaining check, can make it usable. A reported death or an open challenge window is not enough.
- The owner can cancel it in advance. A replaced file, a revoked or reassigned grant, sealing, or a
  disqualifying downgrade cancels it **permanently**.
- An executor or professional cannot create or widen it after death.
- Approvals on immediate grants that legitimately survive release (0072's behaviour) are preserved.

**0072 is not broadened to do this.** Nothing in this change creates, stores or honours an advance
instruction.

## What happens in each order of rollout

The code and the migration can arrive in either order, and each half alone changes nothing a person can see.

| State | Documents list | Owner's sharing panel | Opening a file |
|---|---|---|---|
| Code deployed, 0072 **not** applied | loads; nothing marked openable | no file-viewing control (the state read fails and the app hides it) | refused for everyone, the owner included: `404 file_not_available`; no stored object is read |
| 0072 applied, old code | unchanged | unchanged | not reachable |
| Both | `canOpenFile` per row | Allow / Turn off per person | decided per request |

Merging to `main` deploys to **both** Vercel projects. Until 0072 is applied to a project's database, file
viewing is simply absent there.

## Applying 0072

Hosted SQL is run by the owner. Nonprod first; production separately.

1. Run `preflight-0072`. Expect `prerequisites_missing = 0`, `already_applied = 0` (or `21` if re-applying the current text; any other number means an older draft of 0072 is present — stop and run `rollback-0072` first),
   and `default_isolation = read committed`. `documents_without_a_stored_size` is informational: a
   document counted there has no object, or no recorded size, in storage, and its file will be refused
   rather than read. It does not block the migration.
2. Paste **the whole file** `db/migrations/0072_20261201_vault_file_viewing.sql` and run it once. It is
   idempotent. It adds a column with a default to `documents` (a catalog-only change on current Postgres),
   three tables, five triggers and twenty-one routines. It changes no existing routine, policy, grant or row.
3. Run `postcheck-0072`. Expect the values in the comments.

```sql
-- preflight-0072 (read-only)
select
  (select count(*) from (values ('document_grantable'), ('release_condition_satisfied'), ('estate_lifecycle_state'), ('is_estate_owner'), ('write_audit')) as need(fn)
    where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = need.fn)) as prerequisites_missing,   -- 0
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('documents_file_version','document_file_view_approvals_guard','file_view_take_locks','file_view_eligible','file_view_end_ineligible','documents_file_view_rule','access_grants_file_view_rule','estate_lifecycle_file_view_rule','file_view_owner_is','file_view_audit','file_view_check_binding','begin_document_file_view_confirmation','attest_document_file_view_confirmation','authorize_document_file_view_allow','complete_document_file_view_allow','turn_off_document_file_view','file_open_resolve','authorize_document_file_open','release_document_file_open','document_file_view_hints','document_file_view_state','allow_document_file_view','authorize_document_file_approval_read','confirm_document_file_open')) as already_applied,   -- 0 before, 21 after
  current_setting('default_transaction_isolation') as default_isolation,                                                             -- read committed
  (select count(*) from public.documents) as documents,
  (select count(*) from public.access_grants where document_id is not null and status = 'active') as active_document_grants,
  (select count(*) from public.documents d where d.storage_path is not null and not exists (select 1 from storage.objects o
     where o.bucket_id = 'documents' and o.name = d.storage_path and o.metadata->>'size' ~ '^[0-9]{1,18}$')) as documents_without_a_stored_size;   -- informational: each such file cannot be opened or approved (it is refused, never read)
```

```sql
-- postcheck-0072 (read-only)
with fn as (
  select p.oid, p.proname, p.proargnames,
         case when p.proname in ('begin_document_file_view_confirmation','authorize_document_file_view_allow','turn_off_document_file_view','authorize_document_file_open','document_file_view_hints','document_file_view_state') then 'caller'
              when p.proname in ('attest_document_file_view_confirmation','complete_document_file_view_allow','release_document_file_open') then 'attesting'
              else 'internal' end as kind
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname in ('documents_file_version','document_file_view_approvals_guard','file_view_take_locks','file_view_eligible','file_view_end_ineligible','documents_file_view_rule','access_grants_file_view_rule','estate_lifecycle_file_view_rule','file_view_owner_is','file_view_audit','file_view_check_binding','begin_document_file_view_confirmation','attest_document_file_view_confirmation','authorize_document_file_view_allow','complete_document_file_view_allow','turn_off_document_file_view','file_open_resolve','authorize_document_file_open','release_document_file_open','document_file_view_hints','document_file_view_state')
), tb as (
  select c.oid, c.relname, c.relrowsecurity from pg_class c
   where c.oid in ('public.document_file_view_approvals'::regclass, 'public.document_file_view_confirmations'::regclass, 'public.document_file_open_attempts'::regclass)
)
select
  (select count(*) from fn) as routines,                                                                                             -- 21
  (select count(*) from pg_trigger where not tgisinternal and tgenabled = 'O' and tgname in ('documents_file_version','documents_file_view_rule',
      'access_grants_file_view_rule','estate_lifecycle_file_view_rule','document_file_view_approvals_guard')) as triggers_enabled,          -- 5
  (select count(*) from public.documents where file_version is distinct from 1) as documents_not_version_1,                          -- 0 immediately after the first apply
  (select count(*) from tb where relrowsecurity) as tables_with_rls,                                                                 -- 3
  (select count(*) from pg_policies where schemaname = 'public' and tablename in (select relname from tb)) as table_policies,        -- 0
  (select count(*) from tb, unnest(array['anon','authenticated','service_role']) r, unnest(array['select','insert','update','delete']) pr
    where has_table_privilege(r, tb.oid, pr)) as client_table_privileges,                                                            -- 0: no client role, and not the service role, may read or write the three tables
  (select count(*) from fn where kind = 'caller'    and has_function_privilege('authenticated', oid, 'execute')) as caller_authenticated,     -- 6
  (select count(*) from fn where kind = 'caller'    and has_function_privilege('anon',          oid, 'execute')) as caller_anon,              -- 0
  (select count(*) from fn where kind = 'caller'    and has_function_privilege('service_role',  oid, 'execute')) as caller_service_role,      -- 0: the server connection cannot start a confirmation or an open
  (select count(*) from fn where kind = 'attesting' and has_function_privilege('service_role',  oid, 'execute')) as attesting_service_role,   -- 3
  (select count(*) from fn where kind = 'attesting' and has_function_privilege('authenticated', oid, 'execute')) as attesting_authenticated,  -- 0: a signed-in client cannot attest a digest, a mismatch or a release
  (select count(*) from fn where kind = 'attesting' and has_function_privilege('anon',          oid, 'execute')) as attesting_anon,           -- 0
  (select count(*) from fn, unnest(array['anon','authenticated','service_role']) r
    where kind = 'internal' and has_function_privilege(r, fn.oid, 'execute')) as internal_reachable,                                 -- 0
  (select count(*) from fn, unnest(array['anon','authenticated']) r
    where 'p_content_sha256' = any(coalesce(proargnames, '{}')) and has_function_privilege(r, fn.oid, 'execute')) as digest_arguments_clients_can_reach, -- 0
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
    and p.proname in ('allow_document_file_view','authorize_document_file_approval_read','confirm_document_file_open')) as superseded_routines, -- 0
  (select pg_get_constraintdef(oid) like '%content_mismatch%' from pg_constraint where conname = 'document_file_view_approvals_reason') as mismatch_reason_known, -- t
  (select pg_get_constraintdef(oid) like '%turned_off%' from pg_constraint where conname = 'document_file_view_confirmations_outcome') as turn_off_spends_confirmations; -- t
```

## What the rule costs

- **A transaction that is not READ COMMITTED is refused** when it changes a document's sensitivity or stored
  file, a document-scoped grant, or an estate's lifecycle row (`file_view_isolation_unsupported`). Every
  routine in this repository runs at the default. A tool that opens a serializable or repeatable-read
  transaction and writes those rows will have that write refused; nothing is changed when it is.
- Those same writes take a per-estate advisory lock for the length of their transaction. Two such writes
  on one estate run one after the other.
- Category and asset grants are outside the rule and are unaffected.

## Changing an eligibility rule later

`document_grantable`, `release_condition_satisfied`, `estate_lifecycle_state` and `file_view_eligible`
decide who is eligible. A migration that changes any of them must, **in the same transaction**: take
`pg_advisory_xact_lock(hashtextextended('aw:file-view:rules', 0))`, install the new rule, then end every
approval that is no longer eligible (`update public.document_file_view_approvals set ended_at = clock_timestamp(),
ended_reason = 'eligibility_lost' where ended_at is null and not public.file_view_eligible(grant_id)`).
A migration that cannot do that is blocked.

## What is proven, and what is not

| Statement | Evidence |
|---|---|
| The acceptance cases 1–29 at the database, including a direct table write and two racing connections | `npm run verify:vault-file-viewing` — a throwaway local Postgres, synthetic people |
| Each rule can fail: every deliberately broken copy of 0072 in the mutant set fails that verification | `node scripts/verifyVaultFileViewing.mjs --mutants` |
| A signed-in client cannot attest a digest, a content mismatch or a release, and the server connection cannot act without a row a person's own session created | the same verification, through role-switched sessions (`set role authenticated` / `anon` / `service_role`) under Supabase-style default privileges |
| Zero bytes on every refusal; one identical refusal; the gate runs before any storage read; reads are bounded before and during buffering | `test/vaultFileViewing.test.ts` (scripted database and bucket) |
| The documents list loads on a database without 0072 | `test/vaultDocumentsOpenHint.test.ts` |
| Anything on a deployed project | **NOT EXERCISED.** 0072 is applied nowhere |
| The streamed storage read against real Supabase Storage (headers, metadata size present on every object) | **NOT EXERCISED.** The reader is tested against synthetic streams; an object without a recorded size is refused, never read |
| That the stored object a path names is stable between two reads (storage freshness, CDN) | **NOT PROVEN.** The digest comparison is what refuses a mismatch; it does not prevent one |
| Case 23 (a replacement landing after sending has begun) | **By construction only:** the bytes sent are the buffer that was read and hashed before the last look; no later read happens |
| Case 30 on a device (nothing intentionally saved) | **NOT EXERCISED** — the mobile viewer is render-tested only |

## Rollback

`rollback-0072` removes file viewing entirely. **Every recorded approval, confirmation and open attempt is deleted with its table**, and
each document's file version is forgotten. The deployed code keeps working: the list marks nothing openable
and every open is refused. Nothing else in the database is touched.

```sql
-- rollback-0072 (removes the rules, the routines, the three tables and the version column)
begin;
drop trigger if exists documents_file_view_rule         on public.documents;
drop trigger if exists documents_file_version           on public.documents;
drop trigger if exists access_grants_file_view_rule     on public.access_grants;
drop trigger if exists estate_lifecycle_file_view_rule  on public.estate_lifecycle;
drop function if exists public.document_file_view_state(uuid);
drop function if exists public.document_file_view_hints(uuid);
drop function if exists public.release_document_file_open(uuid, text);
drop function if exists public.release_document_file_open(uuid, integer, uuid, text);
drop function if exists public.confirm_document_file_open(uuid, integer);
drop function if exists public.authorize_document_file_open(uuid);
drop function if exists public.file_open_resolve(uuid, uuid);
drop function if exists public.file_open_resolve(uuid);
drop function if exists public.turn_off_document_file_view(uuid);
drop function if exists public.complete_document_file_view_allow(uuid, text);
drop function if exists public.authorize_document_file_view_allow(uuid);
drop function if exists public.attest_document_file_view_confirmation(uuid, text);
drop function if exists public.begin_document_file_view_confirmation(uuid, uuid, uuid, uuid, integer);
drop function if exists public.allow_document_file_view(uuid, uuid, uuid, uuid, integer, text);
drop function if exists public.allow_document_file_view(uuid, integer, text);
drop function if exists public.authorize_document_file_approval_read(uuid, uuid, uuid, uuid, integer);
drop function if exists public.file_view_check_binding(uuid, uuid, uuid, uuid, uuid, integer);
drop function if exists public.file_view_check_binding(uuid, uuid, uuid, uuid, integer);
drop function if exists public.file_view_audit(uuid, text, uuid, uuid, jsonb);
drop function if exists public.file_view_owner_is(uuid, uuid);
drop function if exists public.estate_lifecycle_file_view_rule();
drop function if exists public.access_grants_file_view_rule();
drop function if exists public.documents_file_view_rule();
drop function if exists public.file_view_end_ineligible(uuid);
drop function if exists public.file_view_eligible(uuid);
drop function if exists public.file_view_take_locks(uuid);
drop table    if exists public.document_file_open_attempts;
drop table    if exists public.document_file_view_confirmations;
drop table    if exists public.document_file_view_approvals;
drop function if exists public.document_file_view_approvals_guard();
drop function if exists public.documents_file_version();
alter table public.documents drop constraint if exists documents_file_version_positive;
alter table public.documents drop column if exists file_version;
commit;
```
