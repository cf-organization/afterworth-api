# After-release file view — the owner's advance instruction (Block 3, migration 0078)

**Status: source only. Applied to no database.** The runbook at the end is for the **non-production**
project only; nothing here is authorised for production.

## Depends on

- **0072 (Vault file viewing) only.** 0078 extends 0072's open path by one opener.
- **Not dependent on 0073–0077.** If 0073 is present, its `asset_lead_can_review_document` asks
  `file_open_resolve` and so will also see an instruction once the estate is released — that is the
  same answer as "this person can open the file", which is what 0073 asks.

## Owner decisions — v1, decided 2026-12-03

1. **Who.** The owner may name one person on a **qualifying grant**: document-specific,
   `full_detail`, release condition `after_verified_death`, active, and grantable to that person's
   role at the document's sensitivity. A category grant or a role alone never qualifies. At most one
   active instruction per (document, person).
2. **When it can be made.** Only while the estate is in its normal living state
   (`estate_lifecycle_state = 'active'`). Once a death process is underway (any state other than
   `active`, before `released`) the owner may **withdraw** an existing instruction but may **not
   create** one. **Nobody can withdraw after release.** There is no executor or operator override.
3. **When it takes effect.** Only once the estate is **released**. A verified case, a dispatched
   notice, an open or an elapsed challenge window are all refused.
4. **Bound to one file.** The instruction records the file version and the SHA-256 of the stored
   bytes, read by the server before the owner's dialog, exactly as 0072's confirmation does. A
   replaced file, a revoked or re-bound grant, a lowered tier, a changed release condition, or a
   document sealed or otherwise made ineligible **ends** it permanently (`ended_at`, `ended_reason`).
   Restoring the grant does **not** revive it. Stored bytes found to differ at an open end it too.
5. **Never implied.** Changing an immediate grant to after-death creates **no** instruction, and
   0072's rules for the immediate approval apply unchanged. After release the person simply finds the
   Open control (the documents route's existing `canOpenFile` hint becomes true); no email or push.

### How "released" is asked — and why not by comparing the state word

The resolver asks the canonical predicate,
`release_condition_satisfied('after_verified_death', null, 'standard', estate_lifecycle_state(e))` —
the same question 0072 asks for "no new approval after release". **In this repository that is
satisfied only at `released`** (0054 moved it off `death_verified`); the verifier measures it at every
state an estate passes through and shows it false before `released`.

The instruction to "require `released` explicitly" rested on the predicate being true at
`death_verified`; here it is not. A local `= 'released'` comparison is also exactly what the standing
lifecycle audit (`test/deathVerificationFoundation.test.ts`) refuses in a disclosure decision — 0072's
first draft did it and was made to remove it. So the predicate decides disclosure, and a mutant that
widens the opener to `death_verified` is killed by the verifier.

The one lifecycle comparison 0078 does make is a **process** gate — "may the owner still create an
instruction?" (decision 2) — in its own internal helper, `after_release_estate_living`, in its own
source file (`db/functions/after_release_living.sql`), listed as a non-disclosure lifecycle reader.

## Separate from 0072's immediate approval

An instruction is its own record (`document_file_view_instructions`) with its own server-held
confirmation (`document_file_view_instruction_confirmations`). Neither record creates, extends,
revives or ends the other. Both are read by the **same** resolver and opened through the **same**
door, so every open — owner, immediate approval or instruction — is authorized at request time,
recorded as an attempt, and released only after its bytes are checked.

What 0078 changes in 0072: five routines are re-created — `file_open_resolve` (a third opener),
`authorize_document_file_open` (the attempt names the instruction), `release_document_file_open` (the
same instruction, and its digest), `document_file_view_hints` (asks the resolver per document), and
`document_file_view_state` (three new columns). The attempts table gains `instruction_id` and two
widened constraints. Every 0072 answer for owners and immediate approvals is unchanged. The rollback
restores 0072's text exactly.

## The API — `POST /api/vault/grants/<action>` (no new function)

All actions require a signed-in caller. The owner actions refuse anyone else with
`403 { "error": "forbidden" }`.

### `file_view_state` `{ documentId }` (owner) — extended

```json
{ "estateId": "…", "documentId": "…", "fileVersion": 2,
  "grants": [ { "grantId": "…", "granteeUserId": "…", "eligible": false, "allowed": false,
                "afterRelease": { "eligible": true, "instructed": false, "withdrawable": false } } ] }
```

Every existing key is unchanged. `afterRelease` is on every grant row:

- `eligible` — an instruction could be created **now** for this grant (decisions 1 and 2, and a
  Vault file). It can be true while `instructed` is also true; preparing then answers
  `already_instructed`.
- `instructed` — a live instruction for this grant on the **current** file version.
- `withdrawable` — `instructed`, and the estate is not released.

**Replacement warning.** No new key is needed: a replacement ends exactly the grants whose row has
`allowed: true` (an immediate approval) or `afterRelease.instructed: true` (an instruction). The
replace screen names those people.

### `prepare_after_release_file_view` `{ estateId, documentId, granteeUserId, grantId, fileVersion }` (owner)

- `200 { "result": "ready", "confirmationRef": "…", "expiresAt": "…", "fileVersion": 2 }` — the server
  has read and digested the file; the dialog carries `confirmationRef`.
- `200 { "result": "already_instructed", "fileVersion": 2 }`
- `409 { "error": "file_view_binding_changed" }` — the grant is no longer that person's / document's.
- `409 { "error": "file_view_file_changed" }` — the file version is not the current one.
- `409 { "error": "after_release_not_living" }` — a death process is underway; creating is closed.
- `409 { "error": "after_release_not_eligible" }` — the grant does not qualify (decision 1), or the
  file is not a Vault file.
- `502 { "error": "storage_error" }` — the file could not be read.

### `confirm_after_release_file_view` `{ confirmationRef }` (owner)

- `200 { "result": "instructed" }` or `200 { "result": "already_instructed" }`
- `409 { "error": "file_view_confirmation_invalid" }` — unknown, someone else's, used, or expired.
- `409 { "error": "file_view_content_changed" }` — the stored bytes changed since the dialog.
- `409` `file_view_binding_changed` | `file_view_file_changed` | `after_release_not_living` |
  `after_release_not_eligible` — as above, asked again under the estate lock.

### `withdraw_after_release_file_view` `{ grantId }` (owner)

- `200 { "result": "withdrawn" }` or `200 { "result": "not_instructed" }`
- `409 { "error": "after_release_released" }` — after release nobody can withdraw (chosen over a
  generic not-found: the owner is the only caller who reaches this answer).
- `409 { "error": "file_view_binding_changed" }` — the grant was re-bound to another person or document
  while the withdrawal waited; nothing was changed. Re-read the state and ask again.

### `open_file` `{ documentId }` — unchanged contract

The bytes, or `404 { "error": "file_not_available" }` for every refusal. A named person's open is
authorized by their instruction only once the estate is released, for the instructed file version,
while the grant still qualifies.

### `documents` list — unchanged contract

`canOpenFile` comes from the same resolver, so it becomes true for the named person only after
release.

## Database routines

| Routine | Who |
|---|---|
| `begin_after_release_file_view(estate, document, person, grant, version)` | owner (`authenticated`) |
| `attest_after_release_file_view(confirmation, digest)` | API server connection only (`service_role`) |
| `authorize_after_release_file_view_confirm(confirmation)` | owner |
| `complete_after_release_file_view(confirmation, digest)` | API server connection only |
| `withdraw_after_release_file_view(grant)` | owner |
| `after_release_estate_living`, `after_release_qualifies`, `after_release_check_binding`, `after_release_end_ineligible`, five trigger functions | internal |

**Pending confirmations die with eligibility.** Every path that ends an instruction — revocation,
lowered tier, sealing, a changed release condition, a re-bound grant, a replaced file — also spends
(`invalidated`) every pending confirmation it covers. A spent reference never completes, even if
eligibility is restored before Confirm (`409 file_view_confirmation_invalid`); the owner opens a fresh
dialog.

**Consent lifetime.** Opening a death case (the estate leaves `active`) spends every pending
confirmation in the estate; confirmed instructions stay live. A rejected case returning the estate to
active does not bring an old dialog back. A change of the estate's **owner** ENDS every live instruction
(`owner_changed`) and spends every pending confirmation; changing the owner back revives neither.

**Withdrawal decides under the lock.** `withdraw_after_release_file_view` takes the estate lock, then
reads the grant and the caller's ownership again. A caller who stopped being the owner while waiting
changes nothing and gets the same `not_estate_owner` refusal as any non-owner. A grant re-bound to
another person (or document) while the call waited is refused with `409 file_view_binding_changed`,
and nothing is ended, spent or audited — the new recipient's instruction and dialogs are untouched.

The two server-connection routines act only on a confirmation the owner's own session created, read
who that was from the row, and ask again — under 0072's estate lock — whether that person is the owner
and everything still holds. Every write takes 0072's own lock (`file_view_take_locks`).

Audit events: `document.after_release_approval_read`, `document.after_release_instructed`,
`document.after_release_withdrawn`, `document.after_release_confirmation_content_changed`; an open
records 0072's `document.file_open_attempted` / `…_released` / `…_content_mismatch` with
`opener: "instruction"` and the `instruction_id`.

## Verification

`npm run verify:after-release-file-view` builds a throwaway local Postgres container (named
`aw-b3fv-…`) from `db/bootstrap` plus 0065, 0072 and 0078 — nothing from 0073–0077 — and proves each
rule above by execution, including the runbook SQL below. **How release is reached locally:** the
death case is opened and verified through the real routines (executor initiation; admin level and
decision, with the admin gate's session-freshness legs stubbed); the later steps
(`owner_notification_dispatched`, `challenge_window`, `released`) go through
`apply_estate_lifecycle_transition`, the one sanctioned transition routine, which enforces the state
machine. The notice dispatch and the two-person `authorize_release` are **not** exercised.
`--mutants` re-runs it against deliberately broken copies of 0078; every one must fail. One
candidate is recorded as **equivalent** rather than killed: dropping only the opener's version
comparison changes nothing observable, because a replacement has already ended the instruction; the
compound mutant (no replacement ending *and* no version comparison) is killed.

`test/afterReleaseFileView.test.ts` drives the route with storage mocked at the network boundary: an
instruction open streams exactly the approved object's bytes, and bytes that no longer match the
approved digest are never sent. **Real bytes from a real bucket need a hosted run;** nothing here is
evidence about one.

## Runbook — non-production only

Paste each block as one statement batch. Nothing here is to be run against production.

**1 · Preflight (read-only).** Expected: `0 | 0 | read committed`.

```sql
-- preflight-0078 (read-only)
select
  (select count(*) from (values ('file_open_resolve'), ('authorize_document_file_open'), ('release_document_file_open'),
                                ('document_file_view_hints'), ('document_file_view_state'), ('file_view_take_locks'),
                                ('file_view_owner_is'), ('file_view_audit'), ('document_grantable'), ('estate_lifecycle_state'),
                                ('is_estate_owner'), ('write_audit')) as need(fn)
    where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                       where n.nspname = 'public' and p.proname = need.fn))
  + (select count(*) from (values ('document_file_open_attempts'), ('document_file_view_approvals'), ('documents'),
                                  ('access_grants'), ('upload_policy')) as need(t)
      where to_regclass('public.' || need.t) is null)
  + (select case when exists (select 1 from information_schema.columns where table_schema = 'public'
                                 and table_name = 'documents' and column_name = 'file_version') then 0 else 1 end)
                                                                                                  as prerequisites_missing,
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('begin_after_release_file_view', 'attest_after_release_file_view',
      'authorize_after_release_file_view_confirm', 'complete_after_release_file_view', 'withdraw_after_release_file_view',
      'after_release_estate_living', 'after_release_qualifies', 'after_release_check_binding', 'after_release_end_ineligible',
      'documents_after_release_rule', 'access_grants_after_release_rule', 'estates_after_release_rule', 'estate_lifecycle_after_release_rule', 'document_file_view_instructions_guard'))
  + (select count(*) from (values ('document_file_view_instructions'), ('document_file_view_instruction_confirmations')) as t(n)
      where to_regclass('public.' || t.n) is not null)
  + (select count(*) from information_schema.columns where table_schema = 'public'
      and table_name = 'document_file_open_attempts' and column_name = 'instruction_id')     as already_applied,
  current_setting('default_transaction_isolation')                                          as isolation;
```

**2 · Apply** `db/migrations/0078_20261203_after_release_file_view.sql` as one transaction. If the API
does not see the routines afterwards, `notify pgrst, 'reload schema';` is safe to run.

**3 · Postcheck (read-only).** Expected: `2 | 2 | 0 | 0 | 1 | 5 | 14 | 3 | 2 | 0 | 9 | 0 | 1 | 3`.

```sql
-- postcheck-0078 (read-only)
with t as (
  select c.oid, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relname in ('document_file_view_instructions', 'document_file_view_instruction_confirmations')
), f as (
  select p.oid, p.proname,
         p.proname in ('after_release_estate_living', 'after_release_qualifies', 'after_release_check_binding', 'after_release_end_ineligible',
                       'documents_after_release_rule', 'access_grants_after_release_rule', 'estates_after_release_rule', 'estate_lifecycle_after_release_rule',
                       'document_file_view_instructions_guard') as internal
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname in ('begin_after_release_file_view', 'attest_after_release_file_view',
     'authorize_after_release_file_view_confirm', 'complete_after_release_file_view', 'withdraw_after_release_file_view',
     'after_release_estate_living', 'after_release_qualifies', 'after_release_check_binding', 'after_release_end_ineligible',
     'documents_after_release_rule', 'access_grants_after_release_rule', 'estates_after_release_rule', 'estate_lifecycle_after_release_rule', 'document_file_view_instructions_guard')
)
select
  (select count(*) from t)                                                                            as tables,
  (select count(*) from t where relrowsecurity)                                                       as tables_with_rls,
  (select count(*) from pg_policies where schemaname = 'public'
     and tablename in ('document_file_view_instructions', 'document_file_view_instruction_confirmations')) as table_policies,
  (select count(*) from t, unnest(array['anon', 'authenticated', 'service_role']) as r(role)
    where has_table_privilege(r.role, t.oid, 'select, insert, update, delete'))                      as client_table_privileges,
  (select count(*) from information_schema.columns where table_schema = 'public'
     and table_name = 'document_file_open_attempts' and column_name = 'instruction_id')                as attempt_instruction_column,
  (select count(*) from pg_trigger where not tgisinternal and tgenabled <> 'D' and tgname in
     ('document_file_view_instructions_guard', 'documents_after_release_rule', 'access_grants_after_release_rule', 'estates_after_release_rule', 'estate_lifecycle_after_release_rule')) as triggers,
  (select count(*) from f)                                                                            as routines,
  (select count(*) from f where not internal and has_function_privilege('authenticated', f.oid, 'execute')) as caller_authenticated,
  (select count(*) from f where has_function_privilege('service_role', f.oid, 'execute'))             as caller_service_role,
  (select count(*) from f where has_function_privilege('anon', f.oid, 'execute'))                     as caller_anon,
  (select count(*) from f where internal)                                                             as internal,
  (select count(*) from f where internal and (has_function_privilege('authenticated', f.oid, 'execute')
     or has_function_privilege('service_role', f.oid, 'execute') or has_function_privilege('public', f.oid, 'execute'))) as internal_reachable,
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'file_open_resolve'
      and pg_get_function_result(p.oid) like '%instruction_id uuid%')                                 as resolver_has_instruction,
  (select count(*) from unnest(array['after_release_eligible', 'after_release_instructed', 'after_release_withdrawable']) as c(col)
    where exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                   where n.nspname = 'public' and p.proname = 'document_file_view_state'
                     and pg_get_function_result(p.oid) like '%' || c.col || ' boolean%'))              as state_columns;
```

**4 · Rollback.** Removes everything 0078 added and restores 0072's five routines verbatim. Attempts
authorized by an instruction are deleted (their audit events remain). Every instruction is lost.

> **Only before any owner has created an instruction.** Once
> `select count(*) from public.document_file_view_instructions` is not `0`, this block destroys recorded
> consent and must not be used. Use **Suspend** below instead.

```sql
-- rollback-0078
-- Removes everything 0078 added and restores 0072's open path EXACTLY as 0072 wrote it.
-- An open attempt authorized by an instruction cannot exist under 0072's constraints: those rows are
-- deleted (their audit events remain in audit_logs).
drop trigger if exists documents_after_release_rule on public.documents;
drop trigger if exists access_grants_after_release_rule on public.access_grants;
drop trigger if exists estates_after_release_rule on public.estates;
drop trigger if exists estate_lifecycle_after_release_rule on public.estate_lifecycle;
drop function if exists public.documents_after_release_rule();
drop function if exists public.access_grants_after_release_rule();
drop function if exists public.estates_after_release_rule();
drop function if exists public.estate_lifecycle_after_release_rule();
drop function if exists public.withdraw_after_release_file_view(uuid);
drop function if exists public.complete_after_release_file_view(uuid, text);
drop function if exists public.authorize_after_release_file_view_confirm(uuid);
drop function if exists public.attest_after_release_file_view(uuid, text);
drop function if exists public.begin_after_release_file_view(uuid, uuid, uuid, uuid, integer);
drop function if exists public.after_release_check_binding(uuid, uuid, uuid, uuid, uuid, integer);
drop function if exists public.after_release_end_ineligible(uuid);
drop table if exists public.document_file_view_instruction_confirmations;
drop table if exists public.document_file_view_instructions;
drop function if exists public.document_file_view_instructions_guard();
drop function if exists public.file_open_resolve(uuid, uuid);
drop function if exists public.authorize_document_file_open(uuid);
drop function if exists public.document_file_view_state(uuid);
drop function if exists public.after_release_qualifies(uuid);
drop function if exists public.after_release_estate_living(uuid);
delete from public.document_file_open_attempts where opener = 'instruction';
alter table public.document_file_open_attempts drop constraint if exists document_file_open_attempts_instruction;
alter table public.document_file_open_attempts drop constraint if exists document_file_open_attempts_opener;
alter table public.document_file_open_attempts add constraint document_file_open_attempts_opener check (opener in ('owner', 'grantee'));
alter table public.document_file_open_attempts drop column if exists instruction_id;
-- 0072's own text, verbatim:
create or replace function public.file_open_resolve(p_user_id uuid, p_document_id uuid)
 returns table (opener text, approval_id uuid, grant_id uuid, estate_id uuid, storage_path text,
                mime_type text, size_bytes bigint, file_version integer, content_sha256 text)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  d     public.documents%rowtype;
  a     public.document_file_view_approvals%rowtype;
  g     public.access_grants%rowtype;
begin
  if p_user_id is null or p_document_id is null then return; end if;
  select * into d from public.documents doc where doc.id = p_document_id;
  if not found then return; end if;
  -- Vault files only. Claim evidence has its own audited door and is never served through this one.
  if d.storage_path is null or position('estates/' || d.estate_id::text || '/vault/' in d.storage_path) <> 1 then
    return;
  end if;

  if public.file_view_owner_is(p_user_id, d.estate_id) then
    return query select 'owner'::text, null::uuid, null::uuid, d.estate_id, d.storage_path,
                        d.mime_type, d.size_bytes, d.file_version, null::text;
    return;
  end if;

  select * into a from public.document_file_view_approvals ap
   where ap.document_id = d.id and ap.grantee_user_id = p_user_id and ap.ended_at is null;
  if not found or a.file_version is distinct from d.file_version then return; end if;

  select * into g from public.access_grants ag where ag.id = a.grant_id;
  if not found or g.grantee_user_id is distinct from p_user_id or g.document_id is distinct from d.id then return; end if;
  if not public.file_view_eligible(a.grant_id) then return; end if;

  return query select 'grantee'::text, a.id, a.grant_id, d.estate_id, d.storage_path,
                      d.mime_type, d.size_bytes, d.file_version, a.content_sha256;
end;
$function$;
revoke execute on function public.file_open_resolve(uuid, uuid) from public, anon, authenticated, service_role;
create or replace function public.authorize_document_file_open(p_document_id uuid)
 returns table (opener text, storage_path text, mime_type text, size_bytes bigint, file_version integer,
                content_sha256 text, max_upload_bytes bigint, approval_id uuid, stored_size_bytes bigint,
                attempt_id uuid)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid  uuid := auth.uid();
  r      record;
  v_max  bigint;
  v_size bigint;
  v_id   uuid;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  select * into r from public.file_open_resolve(v_uid, p_document_id);
  if not found then
    raise exception 'file_not_available' using errcode = 'P0002';
  end if;
  select up.max_upload_bytes into v_max from public.upload_policy up where up.id = 1;
  -- What storage itself says the object weighs — the bound applied BEFORE any byte is read.
  select case when o.metadata->>'size' ~ '^[0-9]{1,18}$' then (o.metadata->>'size')::bigint end into v_size
    from storage.objects o where o.bucket_id = 'documents' and o.name = r.storage_path;
  insert into public.document_file_open_attempts
    (estate_id, document_id, caller_user_id, opener, approval_id, file_version, expires_at)
  values (r.estate_id, p_document_id, v_uid, r.opener, r.approval_id, r.file_version,
          clock_timestamp() + interval '2 minutes')
  returning id into v_id;
  perform public.write_audit('document.file_open_attempted', 'documents', p_document_id, r.estate_id,
    jsonb_build_object('severity', 'medium', 'opener', r.opener, 'file_version', r.file_version,
                       'approval_id', r.approval_id, 'grant_id', r.grant_id, 'attempt_id', v_id,
                       'via', 'authorize_document_file_open'));
  return query select r.opener, r.storage_path, r.mime_type, r.size_bytes, r.file_version,
                      r.content_sha256, v_max, r.approval_id, v_size, v_id;
end;
$function$;
revoke execute on function public.authorize_document_file_open(uuid) from public, anon, service_role;
grant  execute on function public.authorize_document_file_open(uuid) to authenticated;
create or replace function public.release_document_file_open(
  p_attempt_id     uuid,
  p_content_sha256 text
)
 returns boolean
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  t    public.document_file_open_attempts%rowtype;
  r    record;
  v_id uuid;
begin
  if p_attempt_id is null or p_content_sha256 is null or p_content_sha256 !~ '^[0-9a-f]{64}$' then
    return false;
  end if;
  select * into t from public.document_file_open_attempts where id = p_attempt_id for update;
  if not found or t.resolved_at is not null or t.expires_at <= clock_timestamp() then
    return false;
  end if;
  select * into r from public.file_open_resolve(t.caller_user_id, t.document_id);
  if not found or r.file_version is distinct from t.file_version
     or r.approval_id is distinct from t.approval_id then
    update public.document_file_open_attempts
       set resolved_at = clock_timestamp(), outcome = 'refused' where id = t.id;
    return false;
  end if;
  if r.opener = 'grantee' and r.content_sha256 is distinct from p_content_sha256 then
    perform public.file_view_take_locks(r.estate_id);
    update public.document_file_view_approvals
       set ended_at = clock_timestamp(), ended_reason = 'content_mismatch'
     where id = r.approval_id and ended_at is null
    returning id into v_id;
    if v_id is not null then
      perform public.file_view_audit(t.caller_user_id, 'document.file_open_content_mismatch', t.document_id, r.estate_id,
        jsonb_build_object('severity', 'high', 'opener', r.opener, 'file_version', r.file_version,
                           'approval_id', r.approval_id, 'grant_id', r.grant_id, 'attempt_id', t.id,
                           'via', 'release_document_file_open'));
    end if;
    update public.document_file_open_attempts
       set resolved_at = clock_timestamp(), outcome = 'content_mismatch' where id = t.id;
    return false;
  end if;
  update public.document_file_open_attempts
     set resolved_at = clock_timestamp(), outcome = 'released' where id = t.id;
  perform public.file_view_audit(t.caller_user_id, 'document.file_open_released', t.document_id, r.estate_id,
    jsonb_build_object('severity', 'medium', 'opener', r.opener, 'file_version', r.file_version,
                       'approval_id', r.approval_id, 'grant_id', r.grant_id, 'attempt_id', t.id,
                       'content_sha256', p_content_sha256, 'via', 'release_document_file_open'));
  return true;
end;
$function$;
revoke execute on function public.release_document_file_open(uuid, text) from public, anon, authenticated;
grant  execute on function public.release_document_file_open(uuid, text) to service_role;
create or replace function public.document_file_view_hints(p_estate_id uuid)
 returns table (document_id uuid)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or p_estate_id is null then return; end if;
  if public.is_estate_owner(p_estate_id) then
    return query
      select d.id from public.documents d
       where d.estate_id = p_estate_id
         and position('estates/' || d.estate_id::text || '/vault/' in d.storage_path) = 1;
    return;
  end if;
  return query
    select a.document_id
      from public.document_file_view_approvals a
      join public.documents d on d.id = a.document_id
      join public.access_grants g on g.id = a.grant_id
     where a.estate_id = p_estate_id and a.grantee_user_id = v_uid and a.ended_at is null
       and a.file_version = d.file_version
       and g.grantee_user_id = v_uid and g.document_id = d.id
       and position('estates/' || d.estate_id::text || '/vault/' in d.storage_path) = 1
       and public.file_view_eligible(a.grant_id);
end;
$function$;
revoke execute on function public.document_file_view_hints(uuid) from public, anon, service_role;
grant  execute on function public.document_file_view_hints(uuid) to authenticated;
create or replace function public.document_file_view_state(p_document_id uuid)
 returns table (grant_id uuid, eligible boolean, allowed boolean, file_version integer,
                estate_id uuid, document_id uuid, grantee_user_id uuid)
 language plpgsql
 volatile
 security definer
 set search_path to 'public'
as $function$
declare
  v_estate  uuid;
  v_version integer;
begin
  if auth.uid() is null then raise exception 'auth_required' using errcode = '42501'; end if;
  select d.estate_id, d.file_version into v_estate, v_version from public.documents d where d.id = p_document_id;
  if not found or not public.is_estate_owner(v_estate) then
    raise exception 'not_estate_owner' using errcode = '42501';
  end if;
  return query
    select g.id,
           public.file_view_eligible(g.id)
             and not public.release_condition_satisfied(
                   'after_verified_death', null, 'standard', public.estate_lifecycle_state(v_estate)),
           exists (select 1 from public.document_file_view_approvals a
                    where a.grant_id = g.id and a.ended_at is null and a.file_version = v_version),
           v_version, v_estate, p_document_id, g.grantee_user_id
      from public.access_grants g
     where g.document_id = p_document_id and g.status = 'active';
end;
$function$;
revoke execute on function public.document_file_view_state(uuid) from public, anon, service_role;
grant  execute on function public.document_file_view_state(uuid) to authenticated;
```


## 0080 — a dialog is opened under the estate lock

**Invariant.** Once a change to the grant, the document, the estate's owner or the estate's lifecycle
invalidates a pending confirmation, restoring eligibility must not make that confirmation usable again.

0078 as applied did not hold this when the two overlapped: every invalidating path takes the estate lock
and spends the confirmations it can see, but `begin_after_release_file_view` created its confirmation
without that lock. A dialog opened while the change was uncommitted survived it, and completed if
eligibility returned inside its ten minutes. `db/migrations/0080_…_after_release_dialog_ordering.sql`
re-creates that one routine so it takes the lock and reads everything again after it. Nothing else
changes: no table, row, trigger, privilege or result column. 0078's file is not edited.

Apply 0080 after 0078 on every database, as one transaction. It refuses without 0078.

`npm run verify:after-release-dialog-ordering` stages the overlap with two sessions for seven
invalidating changes, for both starting states, and fails without 0080 (`--without-fix`).

## Suspend — switching the feature off after an owner has instructed

`db/hotfix/after_release_suspend.sql` closes the two owner routines that start and confirm a dialog and
makes the resolver's instruction branch answer nothing. It drops no table and changes no row: every
instruction, confirmation, attempt and audit event is kept, the owner can still withdraw, and owners and
0072 approvals open as before. `db/hotfix/after_release_resume.sql` restores 0078's resolver text exactly
and re-opens the two routines; the same instructions are live again.

Rolling the API back to a build without 0078's routes has the same effect on opening without any SQL:
that build refuses an `instruction` opener.
