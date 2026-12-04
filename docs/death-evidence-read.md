# Death-verification evidence — reading back what is attached (migration 0074)

**Status: source only. Applied to no database.** The runbook at the end is for the **non-production**
project only; nothing here is authorised for production.

## The gap

A fiduciary can attach a document to a death-verification case
(`attach_death_verification_evidence`). Nothing let them read back what is attached, so the app could
not show "it was attached" and could not recover after a lost response without risking a second
attachment.

## What 0074 adds

One read-only routine a client may call, one internal helper it asks about each document, and
nothing else — no table, no trigger, no policy, and no existing routine is re-created or changed.

```
list_death_verification_evidence(p_case uuid) returns jsonb
```

`security definer`, `stable`, `search_path = public`. Callable by `authenticated` only; revoked from
`public`, `anon` and `service_role`.

### Who may call it

Exactly who may attach: a person with an **active executor or trustee designation** on the case's
estate, asked through the same predicate (`is_estate_executor`).

| Cause | Answer |
|---|---|
| no session | `42501 auth_required` |
| the case does not exist, belongs to another estate, the caller's designation is revoked, or the caller is the owner, a beneficiary, a professional or a stranger | `42501 not_authorized` — one refusal, the same bytes for every cause |

It answers for a case in **any** status (open, verified, rejected, cancelled). Reading back is not
acting, so a decided case is still readable by its fiduciaries.

### What it returns

```json
{
  "case_state": "open",
  "evidence": [
    { "evidence_id": "…", "doc_id": "…", "title": "…", "submitted_at": "…", "submitted_by_me": true }
  ]
}
```

- `evidence` is ordered by `submitted_at`, then `evidence_id`; it is `[]` when nothing is attached.
- `doc_id` and `title` follow **what the Vault shows the same caller for that document** — never more:

  | The Vault shows the caller… | `doc_id` | `title` |
  |---|---|---|
  | the real title (full detail), or it is the caller's own upload | the id | the real title |
  | a row under a masked name (any lower tier that still permits the row) | the id | `null` |
  | no row | `null` | `null` |

  `title` is the real title or `null` — never a placeholder string. In all three states the item is
  still listed with `evidence_id`, `submitted_at` and `submitted_by_me`: co-fiduciaries share the
  case, so one may know the other attached something, and when.
- `submitted_by_me` is about the caller only. Who else attached something is never returned.

### What it never returns

Who attached an item, the review status, the reviewer, the review time, the review note, and anything
about what the estate contains. It writes no audit row and changes no state.

### The document rule is the Vault's, stated once

The Vault has no per-document routine: its list decides a **row** by the `documents_read` policy
(`is_estate_owner(estate) or can_access_document(document)`) and the **title** by a tier resolved in
the API — the caller's own upload, else their document grant, else their `estate_documents` category
grant, else hidden — showing the real title only at `full_detail`
(`lib/vault/documentDisclosure.ts`, called by `api/vault/documents.ts`). A document grant wins over
the category grant, whichever is higher.

`vault_document_disclosure(document)` — internal, executable by no client role — states that same
rule in the database and answers `none`, `row` or `title`. The verification below runs the Vault's
own code and this helper against the same rows, for every pairing of document tier and category tier,
and fails if they ever differ.

## Verification

`npm run verify:death-evidence-read` builds a throwaway local Postgres container from `db/bootstrap`
plus 0074, seeds synthetic people, and proves each line above by execution, including the runbook SQL
below. `--mutants` re-runs it against deliberately broken copies of 0074; every one must fail.

The admin review and decision routines are exercised through their real bodies, with the session
freshness check (`aal2_is_current`, token age) stubbed inside the container. That gate is not what
this verification is about and is not evidence here.

## Runbook — non-production only

Paste each block as one statement batch. Nothing here is to be run against production.

**1 · Preflight (read-only).** Expected: `0 | 0`.

```sql
-- preflight-0074 (read-only)
select
  (select count(*) from (values ('is_estate_executor'), ('is_estate_owner'), ('can_access_document'), ('attach_death_verification_evidence')) as need(fn)
    where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                       where n.nspname = 'public' and p.proname = need.fn))
  + (select count(*) from (values ('death_verification_cases'), ('death_verification_evidence'), ('documents'), ('access_grants')) as need(t)
      where to_regclass('public.' || need.t) is null)                                   as prerequisites_missing,
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('list_death_verification_evidence', 'vault_document_disclosure')) as already_applied;
```

**2 · Apply** `db/migrations/0074_20261202_death_evidence_read.sql` as one transaction. If the API
does not see the routine afterwards, `notify pgrst, 'reload schema';` is safe to run.

**3 · Postcheck (read-only).** Expected: `2 | 1 | 2 | 2 | 2 | 1 | 0 | 0 | 0 | 1 | 0`.

```sql
-- postcheck-0074 (read-only)
select
  count(*)                                                                                             as routines,
  count(*) filter (where p.prorettype = 'jsonb'::regtype and p.pronargs = 1)                           as returns_jsonb,
  count(*) filter (where p.prosecdef)                                                                  as security_definer,
  count(*) filter (where p.provolatile = 's')                                                          as stable,
  count(*) filter (where p.proconfig @> array['search_path=public'])                                   as search_path_pinned,
  count(*) filter (where r.reader and has_function_privilege('authenticated', p.oid, 'execute'))       as caller_authenticated,
  count(*) filter (where r.reader and has_function_privilege('anon', p.oid, 'execute'))                as caller_anon,
  count(*) filter (where r.reader and has_function_privilege('service_role', p.oid, 'execute'))        as caller_service_role,
  count(*) filter (where r.reader and has_function_privilege('public', p.oid, 'execute'))              as caller_public,
  count(*) filter (where not r.reader)                                                                 as internal,
  count(*) filter (where not r.reader and (has_function_privilege('authenticated', p.oid, 'execute')
        or has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('service_role', p.oid, 'execute')
        or has_function_privilege('public', p.oid, 'execute')))                                        as internal_reachable
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  cross join lateral (select p.proname = 'list_death_verification_evidence' as reader) r
 where n.nspname = 'public' and p.proname in ('list_death_verification_evidence', 'vault_document_disclosure');
```

**4 · Rollback.** Removes the two routines; nothing else was created.

```sql
-- rollback-0074
drop function if exists public.list_death_verification_evidence(uuid);
drop function if exists public.vault_document_disclosure(uuid);
```
