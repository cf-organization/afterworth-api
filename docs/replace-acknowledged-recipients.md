# Replacing a Vault file is bound to the warning the owner acknowledged (migration 0081)

**Status: source only. Applied to no hosted database.** Needs 0072 and 0078.

## The rule

Replacing a file ends every live permission to open it: an immediate approval (0072) and an after-release
instruction (0078). The owner is shown who that affects and confirms. The file is switched **only if**, at the
moment of the switch,

1. the file is still the **version** the owner looked at, and
2. **every person** who currently holds such a permission was on the list the owner acknowledged.

Otherwise the routine refuses and nothing changes: not the file, its version, any permission row, the cleanup
queue or the audit trail.

## What was wrong

The client read the list, the owner confirmed, and `replace_vault_document(document, new path)` switched the
file knowing nothing about what had been shown. A permission created between the read and the switch was ended
by a confirmation that never named its holder. Measured on a local stack in both shapes: the warning showed
nobody and one person lost access; the warning showed one person and two did. A client that reads again narrows
that interval. Only the routine that switches the file can close it, by reading again under the lock every
permission change takes.

## Routines

| Routine | Who | What |
|---|---|---|
| `replace_vault_document(uuid, text, integer, uuid[])` | owner (`authenticated`) | The **attested** form: document, new path, file version, acknowledged user ids. `'{}'` means "I was shown nobody". |
| `replace_vault_document(uuid, text)` | owner; **installed clients** | Same signature and result as before. Proceeds only when nobody is affected. |
| `vault_document_file_version(uuid)` | owner (`authenticated`) | The version to attest. The per-grant state read returns no row, and so no version, for a document shared with nobody. |
| `replace_vault_document_locked(uuid, text, boolean, integer, uuid[])` | no client role | The one body both forms run. |
| `replace_affected_user_ids(uuid)` | no client role | The people a replacement takes something from, each once. |

Refusals added by 0081 (all `P0001`, all raised before anything is changed):

| Message | Meaning |
|---|---|
| `replace_file_version_changed` | The file is not the version that was attested. |
| `replace_recipients_changed` | Someone who can open the file now was not on the acknowledged list. |
| `replace_update_required` | The two-argument form was called while someone is affected. |
| `replace_attestation_required` | The attested form was called with a null version or a null list. |

Unchanged, in the same order, with the same messages: `auth_required`, `document_not_found`,
`not_estate_owner`, `blocked_active_claim`, `blocked_legal_hold`, `blocked_retention`, `vault_path_mismatch`,
`replace_same_object`, `vault_object_missing`, `vault_too_large`, `vault_mime_rejected`. The acknowledgement is
decided last, immediately before the switch.

**Who counts.** The holder of any approval or instruction on the document that has not ended, which is exactly
the set of rows the replacement ends with `file_replaced`. A person with both is one person. A dialog that was
prepared and not confirmed is not a permission; the replacement spends it, and confirming it afterwards is
refused (`file_view_file_changed`), so an approval prepared for the old version cannot authorize the new bytes.

**More than necessary is fine.** Acknowledging people who no longer hold a permission is accepted: nobody is
surprised by it.

**Locks.** The document row first (the strength an `UPDATE` of its non-key columns takes), then 0072's estate
lock (`file_view_take_locks`). That is the order every other update of a document already uses (row by the
`UPDATE`, estate lock by its trigger); the other order would deadlock against a concurrent metadata edit.
Ownership is checked before either lock and again after both.

## Compatibility

**An older client cannot attest to a file version.** It sends a document and a path, nothing else. After 0081:

| Client | Nobody can open the file | Somebody can |
|---|---|---|
| Installed build (two arguments) | Replaces, as before. | `replace_update_required`. Nothing changed. The build shows its generic "didn't go through" message; it has no copy for this refusal. |
| Updated build (four arguments) | Replaces if the version matches. | Replaces if the version matches and everyone is acknowledged; otherwise refused, and the app asks the owner again. |

An updated build against a database **without** 0081 cannot replace at all: the four-argument routine does not
exist there (`PGRST202`), and the app never falls back to the two-argument one. **The database goes first.**

**Privileges.** 0081 grants the attested form and the version read to `authenticated` only, and the two internal
routines to nobody. It neither grants nor revokes anything on the two-argument form: `CREATE OR REPLACE` keeps
that routine's privileges exactly as each database has them. Catalog execute rights are not authorization: on
the local Supabase stack `anon` and `service_role` hold execute on the two-argument form (that stack's default
privileges) and both are refused inside the routine with `auth_required`, because neither is a signed-in user.
What a hosted database's catalog says has not been read; the postcheck below reads it.

**An uploaded file that is then refused.** The client uploads the new object before calling the routine. On a
refusal that object stays in storage, referenced by no document. 0081 creates no queue row for it and nothing
deletes it. It is an orphan in the sense of `docs/live-file-protection.md`, reachable only by the admin orphan
sweep, which is paused. The updated app keeps the object for one fresh confirmation of the same document, so a
re-confirmed replacement uses it and it stops being an orphan.

## Verification

`npm run verify:replace-acknowledged-recipients` builds a throwaway database and executes the rule: the two
observed cases, an after-release instruction, a version change with the same people, an installed client, the
reverse order, two overlapping sessions in both orders, a concurrent metadata edit, the preserved checks, and
privileges read from the catalog and exercised as each role. `--without-fix` is the regression control;
`--mutants` re-runs it against eight broken copies of 0081 and every one must fail. It also runs the rollback
block below and compares the restored routine with the one it replaced. Exits 2 without Docker.

## Runbook (nonprod first; production only on a separate, explicit decision)

**0 · Order.** Database, then clients. Never the reverse (see Compatibility).

**1 · Preflight (read-only).**

```sql
-- preflight-0081 (read-only)
select (to_regprocedure('public.replace_vault_document(uuid, text)') is not null)                      as has_replace,
       (to_regprocedure('public.file_view_take_locks(uuid)') is not null)                              as has_0072_lock,
       (to_regclass('public.document_file_view_instructions') is not null)                             as has_0078,
       (to_regprocedure('public.replace_vault_document(uuid, text, integer, uuid[])') is null)         as not_yet_applied,
       current_setting('default_transaction_isolation')                                                as isolation,
       (select coalesce(proacl::text, 'default') from pg_proc
         where oid = to_regprocedure('public.replace_vault_document(uuid, text)'))                     as two_argument_acl;
```

Expect `t, t, t, t, read committed`. Keep `two_argument_acl`: the postcheck must show the same value.

**2 · Apply** `db/migrations/0081_20261212_replace_acknowledged_recipients.sql` as one transaction. A missing
prerequisite stops it with `0081_prerequisite_missing` and nothing changed.

**3 · Postcheck (read-only).**

```sql
-- postcheck-0081 (read-only)
select p.oid::regprocedure                                   as routine,
       p.prosecdef                                           as security_definer,
       coalesce(p.proacl::text, 'default')                   as acl,
       (p.prosrc like '%replace_vault_document_locked%')     as runs_the_locked_body
  from pg_proc p
 where p.oid in (to_regprocedure('public.replace_vault_document(uuid, text)'),
                 to_regprocedure('public.replace_vault_document(uuid, text, integer, uuid[])'),
                 to_regprocedure('public.replace_vault_document_locked(uuid, text, boolean, integer, uuid[])'),
                 to_regprocedure('public.replace_affected_user_ids(uuid)'),
                 to_regprocedure('public.vault_document_file_version(uuid)'))
 order by 1;
```

Expect five rows. The attested form and the version read: `authenticated` and no other client role. The two
internal routines: no client role. The two-argument form: the ACL recorded in the preflight, and
`runs_the_locked_body = t`.

**4 · Rollback.** Restores the two-argument routine as it was (the body is the one in `db/bootstrap`, the
deployed form, so the restore is byte for byte) and removes what 0081 added. **Do not run it once
an updated client is in use**: that client then cannot replace a file at all.

```sql
-- rollback-0081
begin;
create or replace function public.replace_vault_document(
  p_doc_id           uuid,
  p_new_storage_path text
)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid       uuid := auth.uid();
  v_estate    uuid;
  v_old_path  text;
  v_size      bigint;
  v_mime      text;
  v_max_bytes bigint;
  v_mimes     text[];
  v_outbox    uuid;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;

  select estate_id, storage_path into v_estate, v_old_path from public.documents where id = p_doc_id;
  if not found then raise exception 'document_not_found' using errcode = 'P0002'; end if;
  if not public.is_estate_owner(v_estate) then raise exception 'not_estate_owner' using errcode = '42501'; end if;

  -- Same blocking gauntlet (replace destroys the old bytes → an active claim / hold / retention must freeze them).
  if exists (select 1 from public.claim_packets c
             where (c.death_certificate_doc_id = p_doc_id or c.executor_id_doc_id = p_doc_id)
               and c.status <> 'rejected') then
    raise exception 'blocked_active_claim' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.legal_holds h where h.doc_id = p_doc_id and h.released_at is null) then
    raise exception 'blocked_legal_hold' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.documents d
             where d.id = p_doc_id and d.retention_until is not null and d.retention_until > now()) then
    raise exception 'blocked_retention' using errcode = 'P0001';
  end if;

  -- New path: estates/<estate>/vault/<doc_id>[-<token>].<ext>. Token allows a DISTINCT object so old+new coexist
  -- until the old is purged (kills traversal + ties the object to the doc). Must DIFFER from the current object.
  if p_new_storage_path !~ ('^estates/' || v_estate::text || '/vault/' || p_doc_id::text || '(-[a-zA-Z0-9]+)?\.[a-zA-Z0-9]+$') then
    raise exception 'vault_path_mismatch' using errcode = 'P0001';
  end if;
  if p_new_storage_path = v_old_path then
    raise exception 'replace_same_object' using errcode = 'P0001';
  end if;

  -- New object MUST already exist; size/mime authoritative from storage; policy quota (same source as create).
  select (o.metadata->>'size')::bigint, o.metadata->>'mimetype' into v_size, v_mime
    from storage.objects o where o.bucket_id = 'documents' and o.name = p_new_storage_path;
  if not found then raise exception 'vault_object_missing' using errcode = 'P0002'; end if;

  select max_upload_bytes, allowed_mime_types into v_max_bytes, v_mimes from public.upload_policy where id = 1;
  if coalesce(v_size, 0) > v_max_bytes then raise exception 'vault_too_large' using errcode = 'P0001'; end if;
  if v_mime is null or not (v_mime = any(v_mimes)) then raise exception 'vault_mime_rejected' using errcode = 'P0001'; end if;

  -- Atomically SWITCH to the new object (bytes-only).
  update public.documents
     set storage_path = p_new_storage_path, mime_type = v_mime, size_bytes = v_size
   where id = p_doc_id;

  -- Enqueue deletion of the FORMER object (same tx).
  insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by)
  values (v_estate, 'documents', v_old_path, 'document_replaced', v_uid)
  returning id into v_outbox;

  perform public.write_audit('document.replaced', 'documents', p_doc_id, v_estate,
    jsonb_build_object('severity', 'high', 'old_path', v_old_path, 'new_path', p_new_storage_path,
                       'outbox_id', v_outbox, 'via', 'replace_vault_document'));

  return v_outbox;
end;
$function$;
drop function if exists public.replace_vault_document(uuid, text, integer, uuid[]);
drop function if exists public.replace_vault_document_locked(uuid, text, boolean, integer, uuid[]);
drop function if exists public.replace_affected_user_ids(uuid);
drop function if exists public.vault_document_file_version(uuid);
commit;
```
