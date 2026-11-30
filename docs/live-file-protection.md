# Live file protection (migration 0070)

A stored object that a `documents` row points at is never deleted, and an object that has been claimed for
deletion can never be attached to a `documents` row.

## What was wrong

Three code paths remove bytes from the `documents` bucket with the service role: the owner-immediate purge,
the scheduled purge drain, and the orphan sweep. Each removed whatever path it was handed. None asked whether
a document points at that path now, and nothing stopped a path queued for deletion from being attached again:

- `replace_vault_document` only requires the new path to differ from the current one. Replacing A→B queues A;
  replacing back B→A was accepted, and the still-pending purge of A then deleted the live file.
- The orphan sweep listed candidates, then removed them in a later step. An object attached in between was
  removed too.

## What changes

| Layer | Change |
|---|---|
| Database (0070) | Attach is refused for a path claimed for deletion. A claim is refused for a live path. Both take a per-path lock, then read current state. One gate, `authorize_storage_removal`, answers "claimed and not live?" for the remover — and records that answer immutably before giving it. The orphan sweep claims before it removes. The drain's batch and every purge result go through two service-role routines. |
| API | The owner-immediate purge, the scheduled drain and the orphan sweep all go through `lib/storage/guardedRemoval.ts`. The route has exactly one storage remove call, the injected remover, and reads or writes `storage_deletion_outbox` only through routines. |

No existing routine body, row, policy or grant is altered. The one change to an existing table is two added,
defaulted columns on `storage_deletion_outbox` (`protected_count`, `protected_at`). Claim-evidence files
follow the same rule because it is enforced on the tables.

**The authorization outlives the gate's transaction.** The storage remove is a separate call that lands after
the gate's RPC has returned, so the gate's lock is already gone. An outbox row is not a safe basis for that
gap: it can be updated, and it is deleted with its estate. So before answering `removable: true` the gate
writes a row in `storage_removal_authorizations` for the exact bucket and path, under the same lock as its
liveness check. That table has no foreign key, no role holds any privilege on it, and a trigger refuses
`UPDATE`, `DELETE` and `TRUNCATE` for everyone. The attach rule reads it. A path released to the remover is
never attachable again; a live path can never be given one. A retry is answered from the authorization, so it
works with or without the queue row.

**The permanent ledger holds a digest, not the path.** A row is `path_digest` (32 bytes) and a timestamp.
The digest is SHA-256 over the bucket and the path, each as UTF-8 bytes preceded by its byte length as a
4-byte big-endian integer, so two different (bucket, path) pairs cannot produce the same input. Nothing is
normalised. No bucket, path, estate id or document id is kept after the queue row and the estate are gone,
and the attach refusal still holds, because the attach rule computes the same digest for the path being
attached. The digest cannot be turned back into a path; it can only confirm a path someone already holds.

**A queue entry claims only its own estate's files.** Document keys are `estates/<estate id>/…`, and the owner
gate authorizes by the queue entry's `estate_id`. So for the `documents` bucket and keys under `estates/`, the
estate in the path must be the entry's estate — exactly, in its canonical lower-case form.

- A new or changed entry that breaks this is refused (`storage_path_estate_mismatch`), including an update
  that changes `estate_id` alone.
- An entry that is already inconsistent is not a claim. `authorize_owner_purge` refuses it after the
  ownership check, and the route answers `409 purge_blocked_estate_mismatch` without asking the gate. The
  drain does not select it. The gate does not release its path on its account, so no authorization is
  written and no storage retry is spent. It does not stop the rightful estate attaching that path.
- If the path's own estate has queued it too, it is removed once, through that estate's entry.
- The admin orphan sweep is unaffected: its claims carry no estate. Claim-evidence keys
  (`estates/<estate id>/claim-evidence/…`) follow the same rule as vault keys. Keys outside `estates/` are
  not estate-scoped and are not judged by this rule.

**Completion is bound to what was removed.** A purge result is recorded by `record_storage_purge_outcome`,
which takes the queue item's id **and** the bucket and path that were handed to storage. It changes the row
only when all three still match, and answers by name otherwise:

| Answer | Meaning | Row changed |
|---|---|---|
| `recorded` | The item still named that bucket and path and now carries the outcome. | yes |
| `already_purged` | It matched and was already purged. A late failure does not reverse a recorded success. | no |
| `row_missing` | No item has that id (removed, or deleted with its estate). | no |
| `row_repointed` | The item now names a different bucket or path. | no |
| `not_authorized` | A storage outcome was attested for a path the gate never released. | no |

If item X named path A, A was removed, and X now names B, then X is left exactly as it is — still pending for
B — and B is removed later as its own item. A database error is reported as an error. None of these is ever
logged or returned as a successful queue update. The routine is `service_role` only: only the server knows
whether storage was called, so no signed-in user can attest it. The owner is still authorized first, by
`authorize_owner_purge`, before anything is removed.

**Fail closed.** When the gate cannot be consulted — 0070 is not applied on that database, or the call
errors — nothing is removed. The owner-immediate purge and a confirmed sweep answer `503
removal_guard_unavailable`; the drain reports `purge.guard`, leaves every unprocessed row untouched, and still
runs the owner-notice drain that shares its cron slot.

**Storage retries and gate refusals are counted apart.** `attempts` counts calls made to storage, and only
those. The owner-immediate purge no longer uses `authorize_purge`, which counts an attempt before the gate is
asked. A row the gate refuses is counted in `protected_count` / `protected_at` and spends nothing from
`attempts`. The drain's batch (`select_storage_purge_batch`) orders rows the gate has never refused first,
oldest first, then refused rows, least recently checked first. A standing conflict is therefore re-examined
whenever the batch has room, never ahead of a row that can be removed, and never ages out.

**The drain report says what happened.**

| Field | Meaning |
|---|---|
| `selected` | Rows handed to the drain. |
| `drained` | Compatibility alias for `selected`, always equal to it. Kept for existing consumers; it never meant "removed". |
| `processed` | Rows that went through the gate. `selected − processed` were not touched. |
| `removalAttempts` | Calls actually made to storage. |
| `purged` | Removed from storage **and** recorded against that exact item and path. |
| `failed` | Storage refused, and that was recorded against that exact item and path. |
| `protected` | Refused by the gate: storage not called, no storage retry spent. |
| `alreadyPurged` | The item was already purged when the record arrived; it was left as it was. |
| `unrecorded` | The outcome did not reach the queue: the item was gone, named a different path by then, or the write failed. No other item was updated instead. |
| `removedUnrecorded` | The part of `unrecorded` where storage did remove the object. |
| `guard` | `ok` only if the gate was asked and answered. `not_checked` if it was never asked — an empty queue says nothing about the guard. `unavailable` / `error` if it stopped answering, or the batch routine is absent or revoked; the counts are the work completed before that. |
| `error` | `purge_failed` when an exception stopped the drain; `record_failed` when the queue could not be written, in which case the drain stops rather than call storage for rows it cannot record. The counts are kept. |

The owner-immediate purge answers `200 { purged: true, recorded: <boolean> }`. `purged` is about the stored
object; `recorded` is whether the queue item says so.

**Read committed only.** The lock step refuses any other isolation level
(`storage_path_guard_isolation_unsupported`) rather than check against a stale view. Nothing in this
repository sets an isolation level.

## Evidence

- `npm test` — `test/liveFileProtection.test.ts`: the orchestration against a scripted remover and a model
  of the rules. `test/liveFileProtectionRoute.test.ts`: the same, entered at the route's `POST` and `GET`
  handlers. Neither proves the SQL.
- `npm run verify:live-file-protection` — a throwaway container built from `db/bootstrap` + 0065 + 0070,
  the real library against the real SQL, a scripted remover over synthetic `storage.objects` rows, two
  connections for the ordering, and eleven mutants. It first reproduces the defect on the pre-0070 database.
  It enters the real route handler for the owner-immediate purge against a real outbox row
  (`scripts/liveFileProtectionRoute.dbtest.ts`), and it runs every SQL block in this document verbatim —
  `pause-check` before 0070, after it, and against a partial pause that revokes `UPDATE` only.
- The same verifier starts a disposable PostgREST in front of that database and drives the production client
  (`@supabase/supabase-js` `createClient`, configured as the route configures it) and the library's decoders
  over HTTP, with a synthetic queue item and the scripted remover. What the client receives:

  | Case | On the wire | From the client | Decoded |
  |---|---|---|---|
  | Outcome recorded | `200`, `application/json`, body `"recorded"` | `{ data: "recorded", error: null }` | `recorded` |
  | Row repointed (zero rows matched) | `200`, `application/json`, body `"row_repointed"` | `{ data: "row_repointed", error: null }` | `row_repointed` |
  | Routine revoked (a pause) | `403`, code `42501`, "permission denied for function …" | `error.code: "42501"` | batch `unavailable`, record `error` |
  | Routine missing (no 0070) | `404`, code `PGRST202` | `error.code: "PGRST202"` | batch, gate, status `unavailable`; record `error` |

  A zero-row outcome is a `200`. Only the body distinguishes it from a recorded one, which is why the
  recorder accepts nothing but the database's own word.

The verifier also runs one successful `create_vault_document` and one successful `submit_claim_with_evidence`
through their real routines under the new triggers, and one refused call of each at a claimed path.

Not exercised anywhere:

- A real storage service, and a deployed database.
- The hosted platform's own gateway and PostgREST version. The wire format **is** exercised locally (below),
  against PostgREST v14.10 behind a proxy that supplies the `/rest/v1` prefix; the deployed version was not
  read. Rollout step 9 (`purged` greater than zero, `unrecorded: 0`, on nonprod first) confirms it in place.
- `authorize_owner_purge` over the wire. The verifier's `auth.uid()` reads a session setting, not a JWT claim,
  so the owner gate is driven through the route harness and `psql`, not through PostgREST.
- Any Vercel behaviour, including the proof test for the guarded handler against a real deployment.
- Old-deployment behaviour under the pause blocks. It is read from the source at `3120394`; the old drain's
  own `SELECT` and `UPDATE` statements are run as `service_role` under each pause, but no old build is run.

## Preflight (read-only, owner-run, per project)

Counts only — no paths, ids or names. Run before applying 0070.

```sql
-- preflight-0070 (read-only; counts only)
select
  (select count(*) from public.storage_deletion_outbox o
     where o.status <> 'purged'
       and exists (select 1 from public.documents d where d.storage_path = o.object_path))  as live_paths_with_a_pending_purge,
  (select count(*) from public.storage_deletion_outbox o
     where exists (select 1 from public.documents d where d.storage_path = o.object_path))  as live_paths_ever_queued,
  (select count(*) from (select storage_path from public.documents group by 1 having count(*) > 1) x) as paths_shared_by_documents,
  (select count(*) from public.storage_deletion_outbox where status <> 'purged')            as purges_pending,
  current_setting('default_transaction_isolation')                                          as default_isolation,
  to_regprocedure('public.authorize_storage_removal(text[])') is not null                   as already_applied,
  (select count(*) from public.storage_deletion_outbox o
     where o.bucket = 'documents' and left(o.object_path, 8) = 'estates/'
       and coalesce(substring(o.object_path from '^estates/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/') <> o.estate_id::text, true)) as outbox_rows_naming_another_estate;
```

- `live_paths_with_a_pending_purge` > 0: live files are at risk **today**. 0070 plus the new code stops them
  being removed; the rows stay, marked `live_path_protected`, and need a decision.
- `live_paths_ever_queued` > `live_paths_with_a_pending_purge`: a path was reused after its purge completed.
  After 0070 such a document cannot be re-attached to that path, and its current file is unaffected.
- `default_isolation` must be `read committed`.
- `outbox_rows_naming_another_estate` > 0: queue entries whose path is in a different estate than the entry.
  0070 applies regardless. Afterwards they authorize no owner purge and are not selected by the drain; they
  stay in the queue and need a decision. The installation check reports the same count.

## Who may claim a path, and who may authorize a removal

Every grant is stated in the migration rather than inherited, because PostgreSQL grants `EXECUTE` on a new
function to `PUBLIC` by default and a project's default privileges may add more. Each routine is revoked from
`PUBLIC`, `anon`, `authenticated` and `service_role`, then granted to at most one role. The verifier prints
this matrix from the catalog and asserts it under two sets of default privileges (the repository bootstrap's,
and "everything granted to anon, authenticated and service_role").

| Object | PUBLIC | anon | authenticated | service_role |
|---|---|---|---|---|
| table `storage_removal_authorizations` | none | none | none | none |
| table `storage_orphan_claims` | none | none | none | none |
| table `storage_deletion_outbox` (grants unchanged by 0070) | none | none | none | select, update |
| `authorize_storage_removal(text[])` — the gate | no | no | no | **execute** |
| `select_storage_purge_batch(int,int)` — the drain's batch | no | no | no | **execute** |
| `record_storage_purge_outcome(uuid,text,text,text,text)` | no | no | no | **execute** |
| `storage_removal_guard_status()` — read-only check | no | no | no | **execute** |
| `claim_orphan_storage_objects(int,int)` | no | no | **execute**, admin gate inside | no |
| `record_orphan_claim_result(text,boolean,text)` | no | no | **execute**, admin gate inside | no |
| `authorize_owner_purge(uuid)` | no | no | **execute**, owner gate inside | no |
| `storage_path_guard_lock`, `storage_path_is_live`, `storage_path_claimed_for_deletion`, `storage_removal_digest`, `storage_outbox_estate_consistent` | no | no | no | no |
| the three trigger functions | no | no | no | no |

A path can be **claimed** for deletion in exactly two ways: by the estate owner, through
`delete_vault_document` / `replace_vault_document`; or by an admin, through `claim_orphan_storage_objects`.
A removal can be **authorized** in exactly one way: by the service role calling the gate, for a path that is
claimed and not live. A purge result can be **recorded** by the guarded code in exactly one way: by the
service role, for the item and path it removed. Nobody can write, change or remove an authorization directly.

The guarded code needs **no** privilege on `storage_deletion_outbox` itself. The `SELECT, UPDATE` that
`service_role` holds there (from 0039) is used only by older deployments; revoking it is how they are paused.
`record_purge_result` (0039) is still executable by a signed-in owner for the benefit of older deployments.
It lets an owner mark their own estate's item as purged without storage having been called. The guarded code
does not call it. It is revoked in rollout phase 6, once the old code is retired; 0070 does not touch it.

## What makes old code unsafe

"Old code" is any deployment built before the guarded code. It holds the same service key and cron secret.

- **The old orphan sweep is unsafe with or without 0070.** It lists candidates and then calls storage with
  that list. It never claims a path, so nothing stops an object being attached between the list and the
  remove. No table rule can see it.
- **The old drain and the old owner-immediate purge are not made safe by 0070 either.** They remove the path
  an outbox row named when they read it. They never ask the gate, so no authorization is written; if that row
  is repointed or deleted with its estate before storage acts, the path is attachable while its removal is in
  flight. They also act on any conflict that already exists.
- **A preflight count of zero does not change any of this.** It counts conflicts that exist now. The hazards
  above are races, not rows.

So two conditions govern every step below, **for each Vercel project separately** (nonprod:
`afterworth-api-nonprod`; production: the project serving the production domain):

**Condition A — old deletion handlers cannot start.** The four entrances are
`POST /api/claims/purge_document`, `POST /api/claims/sweep_orphans`, `GET /api/claims/drain_outboxes` and
`GET /api/claims/drain_purge_outbox`. The operator needs all of:

1. The project's current production deployment is built from a commit that contains
   `lib/storage/guardedRemoval.ts`. Record the deployment id and commit SHA.
2. The scheduled job runs that deployment. Take this from the log entry of an actual scheduled invocation,
   which names the deployment that served it — not from an assumption about how cron is routed.
3. Every **other** deployment of the project that still exists and was built before the guarded commit —
   earlier production deployments and previews alike — is either deleted, or refuses requests before the
   function runs. A deployment URL that still answers `401 unauthorized` from the route itself is **not**
   evidence: that is the handler running. Record which of the two holds, per deployment.
4. No rollback, promotion or alias change to an older deployment is pending or permitted. Say who can do it.

**What proves a deployment runs the guarded handler.** Only the handler's own installation answer: a request
to `GET /api/claims/removal_guard_status` carrying the cron secret, answered with status `200` or `503`, a
JSON content type, and a JSON body containing `"handler": "afterworth-guarded-removal/2"` with `guard` and a
boolean `ready` that agrees with the status. `lib/storage/guardedRemoval.ts` exports this test as
`isGuardedHandlerProof`. The following prove nothing about which code is running, and none is accepted:

- a redirect (`3xx`), whatever its body;
- an authentication challenge — `401` or `403`, from the platform's deployment protection or from the route;
- an HTML page or any non-JSON body under any status;
- a `200` with JSON from a different handler;
- any other status that is merely "not `404`".

A `404` does not prove old code either; it proves only that this request did not reach the guarded handler.

**Condition B — outstanding removals have finished.** An invocation that started on old code before
condition A held may still be running. The operator needs:

1. The instant condition A became true, recorded.
2. The project's maximum function duration, read from the project (this repository sets none in
   `vercel.json`, so it is the plan or project default).
3. That more than that duration has passed since the instant in 1.
4. The project's runtime log showing no invocation of the four entrances on an old deployment after that
   instant, and none still open.
5. For the sweep, which a person starts: confirmation from whoever holds admin access that no confirmed
   sweep is in progress.

**If either condition cannot be established for a project, keep deletion paused on that database** (below).
Owner safety notices continue. This repository cannot establish either condition; it records no Vercel
project settings.

## Pausing deletion

Deletion is paused at the database, so it holds for every deployment of the project that uses that database.
The two Vercel projects use two different databases; each is paused on its own. Owner safety notices use
`claim_owner_notices` and `owner_notice_outbox`, which these blocks do not touch.

There are two pauses because there are two kinds of code.

```sql
-- pause-unguarded-deletion (needs nothing from 0070; stops the deletion entrances of code built BEFORE the guard)
begin;
revoke select, update on table public.storage_deletion_outbox from service_role;             -- the old scheduled drain cannot read or update the queue
revoke execute on function public.authorize_purge(uuid) from authenticated;                  -- the old owner-immediate purge
revoke execute on function public.list_orphan_storage_objects(int, int) from authenticated;  -- the old sweep (and the guarded sweep's listing and dry-run)
commit;
```

```sql
-- pause-guarded-deletion (0070 objects; stops the guarded code's three paths. Fails if 0070 is not applied — nothing to pause then.)
begin;
revoke execute on function public.authorize_storage_removal(text[]) from service_role;       -- the gate: no path is released
revoke execute on function public.select_storage_purge_batch(int, int) from service_role;    -- the guarded drain selects nothing
revoke execute on function public.authorize_owner_purge(uuid) from authenticated;            -- the guarded owner-immediate purge
revoke execute on function public.claim_orphan_storage_objects(int, int) from authenticated; -- the guarded sweep's claim
commit;
```

**The old drain is paused by taking away its READ.** It reads `id, bucket, object_path, attempts`, filters on
`status` and `attempts`, orders by `requested_at`, calls storage, and only then updates the row. Revoking
`UPDATE` alone does not pause it: it still reads the queue and still calls storage, and merely fails to record
the result. `pause-check` reports read and update separately and calls the old drain paused only when it can
read none of those columns.

```sql
-- pause-check (read-only; runs before AND after 0070; one row per fact, then the verdicts)
with routine(position, code, entrance, grantee, signature) as (values
    (10, 'old',     'owner-immediate purge: authorize',  'authenticated', 'public.authorize_purge(uuid)'),
    (11, 'old',     'orphan sweep: listing',             'authenticated', 'public.list_orphan_storage_objects(integer,integer)'),
    (20, 'guarded', 'removal gate',                      'service_role',  'public.authorize_storage_removal(text[])'),
    (21, 'guarded', 'scheduled drain: batch',            'service_role',  'public.select_storage_purge_batch(integer,integer)'),
    (22, 'guarded', 'purge outcome record',              'service_role',  'public.record_storage_purge_outcome(uuid,text,text,text,text)'),
    (23, 'guarded', 'owner-immediate purge: authorize',  'authenticated', 'public.authorize_owner_purge(uuid)'),
    (24, 'guarded', 'orphan sweep: claim',               'authenticated', 'public.claim_orphan_storage_objects(integer,integer)')),
  routine_state as (
    select r.*, case when to_regprocedure(r.signature) is null then 'absent'
                     when has_function_privilege(r.grantee, to_regprocedure(r.signature), 'execute') then 'callable'
                     else 'revoked' end as state
      from routine r),
  queue as (
    select
      (select count(*) filter (where has_column_privilege('service_role', 'public.storage_deletion_outbox', c, 'select'))
         from unnest(array['id', 'bucket', 'object_path', 'attempts', 'status', 'requested_at']) c) as readable,
      (select count(*) filter (where has_column_privilege('service_role', 'public.storage_deletion_outbox', c, 'update'))
         from unnest(array['status', 'attempts', 'last_error', 'purged_at']) c)                    as updatable),
  fact as (
    select position, code || ' · ' || entrance || ' · ' || signature || ' (' || grantee || ')' as item, state from routine_state
    union all select 1, 'old · scheduled drain · queue READ by service_role (the 6 columns it needs)',
           case readable when 6 then 'yes' when 0 then 'no' else 'partial (' || readable || ' of 6)' end from queue
    union all select 2, 'old · scheduled drain · queue UPDATE by service_role (the 4 columns it writes)',
           case updatable when 4 then 'yes' when 0 then 'no' else 'partial (' || updatable || ' of 4)' end from queue),
  verdict as (
    select
      (select readable = 0 from queue)                                                               as old_drain_paused,
      (select state <> 'callable' from routine_state where position = 10)                            as old_owner_purge_paused,
      (select state <> 'callable' from routine_state where position = 11)                            as old_sweep_paused,
      (select state = 'absent'    from routine_state where position = 20)                            as guarded_absent,
      (select state <> 'callable' from routine_state where position = 20)                            as guarded_removal_paused)
select item, state from (
  select position, item, state from fact
  union all select 90, 'VERDICT · old scheduled drain',
         case when old_drain_paused then 'PAUSED' when (select updatable = 0 from queue) then 'NOT PAUSED - it can still read the queue and call storage; only its record would fail'
              else 'NOT PAUSED - it can read the queue' end from verdict
  union all select 91, 'VERDICT · old owner-immediate purge', case when old_owner_purge_paused then 'PAUSED' else 'NOT PAUSED' end from verdict
  union all select 92, 'VERDICT · old orphan sweep',          case when old_sweep_paused then 'PAUSED' else 'NOT PAUSED' end from verdict
  union all select 93, 'VERDICT · guarded removal (all three paths need the gate)',
         case when guarded_absent then 'ABSENT - 0070 is not applied; applying it makes guarded removal callable'
              when guarded_removal_paused then 'PAUSED' else 'NOT PAUSED' end from verdict
  union all select 99, 'VERDICT · FULLY PAUSED',
         case when old_drain_paused and old_owner_purge_paused and old_sweep_paused and guarded_removal_paused then 'yes' else 'no' end from verdict
) x order by position;
```

The check names routines as text, so a routine that does not exist is reported as `absent` instead of failing
the query. It reports privileges, including any reached through `PUBLIC` or role membership. It treats a
privilege as access and does not discount it for row security, so it can report "can read" for a role that
row security would in fact show no rows — never the reverse.

**What each pause stops.**

| Entrance | Old code (read from source at `3120394`, not run) | Guarded code |
|---|---|---|
| Scheduled `drain_outboxes` | `pause-unguarded`: its queue read is refused; it reports the purge error and **owner notices run**. | Not stopped by `pause-unguarded` — it needs no table privilege. `pause-guarded`: selects nothing, `purge.guard: "unavailable"`, **owner notices run**. |
| `drain_purge_outbox` alias | `pause-unguarded`: `502 upstream_error`. | `pause-guarded`: `200` with `guard: "unavailable"`, nothing selected. |
| Owner-immediate purge | `pause-unguarded`: `403` from `authorize_purge`. Nothing removed, no attempt counted. | `pause-guarded`: `503 removal_guard_unavailable`. Nothing removed, no attempt counted. |
| Sweep | `pause-unguarded`: `403` from the listing. | Either pause stops it: it uses the listing and the claim. |

**What 0070 does to a pause.** 0070 revokes each of its routines from every role and then grants it to the
one role that needs it. So:

- Applying 0070 — the first time or again — **makes guarded removal callable**, even if `pause-guarded-deletion`
  had been run before. A database that was fully paused before 0070 (old code paused, guarded code absent) is
  **not** fully paused after it: the guarded drain and the guarded owner-immediate purge start working.
  That is the intended end state when conditions A and B hold. When they do not, see the sequence below.
- 0070 grants nothing on `storage_deletion_outbox` and does not touch `authorize_purge`, `record_purge_result`
  or `list_orphan_storage_objects`. `pause-unguarded-deletion` survives 0070 unchanged.
- Re-running `db/functions/authorize_purge.sql` or the 0039 migration re-grants what `pause-unguarded-deletion`
  revoked. Run `pause-check` after any change to grants.

**Pause sequence, for one database.** The rollout below says when to run it on each.

1. Run `pause-check`. Keep the output.
2. Run `pause-unguarded-deletion`. Run `pause-check`: the three `old` verdicts must each say `PAUSED`. If the
   drain verdict says `NOT PAUSED`, another grant path gives `service_role` read access (a column grant,
   `PUBLIC`, a role it belongs to). Find and remove it; do not proceed on an `UPDATE`-only revoke.
3. Record the instant of step 2. Condition B is measured from it: an old invocation that read its batch
   before that instant can still be calling storage.
4. Before 0070 the `guarded removal` verdict reads `ABSENT` and `FULLY PAUSED` reads `yes`. That holds only
   until 0070 is applied.
5. Applying 0070:
   - **If guarded removal may start** (condition B holds for the instant in step 3, and the guarded code is
     the deployment that will run it): apply 0070. `pause-check` then shows `guarded removal: NOT PAUSED`
     and `FULLY PAUSED: no`, with the three `old` verdicts still `PAUSED`. This is the normal running state.
   - **If everything must stay paused**: run 0070 and `pause-guarded-deletion` in **one transaction**, so
     there is no instant in which the guarded routines are callable. `pause-check` then shows
     `FULLY PAUSED: yes`.
6. Leave `pause-unguarded-deletion` in place. The guarded drain and owner-immediate purge do not need what it
   revoked.

**The orphan sweep stays paused.** The guarded sweep still starts from `list_orphan_storage_objects`, and
that one grant is also all the **old** sweep needs — the old sweep lists and then removes without claiming.
So the listing stays revoked, and the sweep (dry-run and confirm) answers `403`, for as long as the guarded
sweep depends on that permission and an old deployment could be reached. Restore it only when conditions A
and B hold for that project, and restore only the listing:

```sql
-- resume-sweep-listing (ONLY the orphan listing. Requires conditions A and B: this grant is all the OLD sweep needs.)
begin;
grant execute on function public.list_orphan_storage_objects(int, int) to authenticated;
commit;
```

The queue grant and `authorize_purge` are not restored by the rollout at all. `resume-unguarded-deletion` is
the exact inverse of the pause and exists for completeness; it re-enables the old drain, the old
owner-immediate purge and the old sweep on any old deployment that can still be reached.

```sql
-- resume-unguarded-deletion (the exact inverse of pause-unguarded-deletion; re-enables OLD code's entrances)
begin;
grant select, update on table public.storage_deletion_outbox to service_role;
grant execute on function public.authorize_purge(uuid) to authenticated;
grant execute on function public.list_orphan_storage_objects(int, int) to authenticated;
commit;
```

```sql
-- resume-guarded-deletion (the exact inverse of pause-guarded-deletion)
begin;
grant execute on function public.authorize_storage_removal(text[]) to service_role;
grant execute on function public.select_storage_purge_batch(int, int) to service_role;
grant execute on function public.authorize_owner_purge(uuid) to authenticated;
grant execute on function public.claim_orphan_storage_objects(int, int) to authenticated;
commit;
```

`resume-guarded-deletion` is safe whenever 0070's rules are in place. `resume-unguarded-deletion` requires
conditions A and B.

## Rollout

**There is one merge, and it deploys to both Vercel projects at once.** There are two databases — nonprod and
production — and each project uses its own. So the order is fixed by what cannot be done separately (the
merge) and what must be (everything on a database).

**What the guarded code does on a database without 0070:**

| Path | Behaviour without 0070 |
|---|---|
| Scheduled drain (`GET /api/claims/drain_outboxes`, daily 04:00 UTC) | Purge half: the batch routine is absent, so nothing is selected: `purge.guard: "unavailable"`, `selected: 0`, `removalAttempts: 0`. No object is removed and no row is changed. **Owner notices still run** in the same invocation. |
| Purge-only alias (`drain_purge_outbox`) | The same purge behaviour; no notice half, as before. |
| Owner-immediate purge | `503 removal_guard_unavailable`. Nothing removed, **no attempt counted**; the row stays as it was. The app treats any non-200 purge as "not purged yet". |
| Orphan sweep, confirm | `503 removal_guard_unavailable`. Nothing claimed, nothing removed. |
| `GET /api/claims/removal_guard_status` | `503` with the handler's name and `guard: "unavailable"`. This is still proof of the guarded handler. |
| Delete, replace, create, claim submit | Unchanged. |

Retired files therefore linger until 0070 is applied. The guarded code touches no live file.

### Phase 1 — before the merge: pause the old deletion paths on BOTH databases

The merge does not make old code safe, and it cannot be made to reach one project first. Old deployments of
both projects keep the same keys. So both databases are paused before anything is merged.

1. On the **nonprod** database: run the preflight; run the pause sequence, steps 1–4.
2. On the **production** database: the same.
3. Confirm, from the two `pause-check` outputs side by side, that on **both** databases the three `old`
   verdicts read `PAUSED` and `guarded removal` reads `ABSENT`. Record both instants.

**Do not merge until step 3 holds for both.** If either database shows `NOT PAUSED` for any `old` verdict,
stop there. Owner notices continue on both throughout.

### Phase 2 — the merge

4. Merge once. Both projects deploy the guarded code. Neither database has 0070, so guarded deletion is
   paused on both, and old code is paused on both by phase 1. **No new deletion can start through the paused
   paths** — on either database, from any deployment, old or guarded. That is not the same as nothing being
   deleted: a removal an old handler had already begun before its database was paused **may still finish**,
   until condition B is established for that project.
5. For each project, obtain the handler proof described under condition A from its current production
   deployment. Expect `503` with the handler's name and `guard: "unavailable"`. Record deployment id, commit
   SHA and the answer. A redirect, an authentication challenge or any other answer is not proof.

### Phase 3 — enable guarded deletion on nonprod

6. Establish condition B for the nonprod project against its instant from phase 1.
7. Apply 0070 to the **nonprod** database only (pause sequence step 5). Run `postcheck-0070` and `pause-check`:
   the three `old` verdicts still `PAUSED`, `guarded removal: NOT PAUSED`.
8. Ask the nonprod deployment: `GET /api/claims/removal_guard_status` with the cron secret. Expect `200` and
   `ready: true`. This is the installation check — it reads one `STABLE` routine, creates no deletion work
   and calls no remover. It also reports the isolation level of the API's own connection, and
   `live_paths_claimed_for_deletion`: live files with a standing claim, which will never be removed and need
   a decision.
9. Confirm from a nonprod drain that did work: `purge.guard: "ok"`, `removalAttempts` greater than zero,
   `purged` greater than zero and `unrecorded: 0`. A drain reporting `guard: "not_checked"` proves nothing;
   use step 8.

Production is untouched by phase 3: its database has no 0070, so its guarded code stays paused.

### Phase 4 — enable guarded deletion on production, separately

10. Only after step 9 has been observed on nonprod. Establish condition B for the production project against
    its own instant from phase 1.
11. Apply 0070 to the **production** database. Run `postcheck-0070` and `pause-check`.
12. Repeat steps 8 and 9 against the production deployment.

### Phase 5 — what stays paused

13. `pause-unguarded-deletion` stays in place on both databases. The guarded drain and owner-immediate purge
    do not need it lifted.
14. The orphan sweep stays paused on both (see "The orphan sweep stays paused"). `resume-sweep-listing` is
    run per database, and only once conditions A and B hold for that project.

### Phase 6 — retire the legacy purge record

`record_purge_result` (0039) is executable by any signed-in user and gated only by estate ownership. It lets
an owner mark an item of their own estate `purged` without storage having been called, and it writes by queue
id alone. Old deployments call it; the guarded code never does. It cannot be revoked while an old
owner-immediate purge might still be finishing, because that call would then fail to record a removal it
really made.

15. Per project, once condition A holds (old handlers cannot start) and condition B holds (their outstanding
    calls have finished), run `retire-legacy-purge-record` on that project's database.
16. Run `retire-legacy-purge-record-check`. Every row must read `no` and the verdict `RETIRED`. The check
    reports the **effective** privilege, so a grant that survives through `PUBLIC` or a role membership
    shows as `yes`.

```sql
-- retire-legacy-purge-record (after conditions A and B. Signed-in users can no longer attest a purge.)
begin;
revoke execute on function public.record_purge_result(uuid, boolean, text) from public, anon, authenticated;
revoke execute on function public.authorize_purge(uuid) from public, anon, authenticated;
commit;
```

```sql
-- retire-legacy-purge-record-check (read-only; effective privileges; every state must be "no")
with legacy(signature) as (values ('public.record_purge_result(uuid,boolean,text)'), ('public.authorize_purge(uuid)')),
  role_check(grantee) as (values ('anon'), ('authenticated')),
  fact as (
    select l.signature || ' · effective EXECUTE for ' || r.grantee as item,
           case when to_regprocedure(l.signature) is null then 'absent'
                when has_function_privilege(r.grantee, to_regprocedure(l.signature), 'execute') then 'yes' else 'no' end as state
      from legacy l cross join role_check r
    union all
    select l.signature || ' · granted to PUBLIC',
           case when to_regprocedure(l.signature) is null then 'absent'
                when exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                              where p.oid = to_regprocedure(l.signature) and a.grantee = 0 and a.privilege_type = 'EXECUTE') then 'yes' else 'no' end
      from legacy l)
select item, state from fact
union all
select 'VERDICT · legacy purge record', case when bool_and(state in ('no', 'absent')) then 'RETIRED' else 'NOT RETIRED - a signed-in user can still call it' end from fact
order by 1;
```

`db/functions/record_purge_result.sql` and `db/functions/authorize_purge.sql` still state the old grants, as
does migration 0039. Re-running any of them undoes this step, and the repository's source-versus-deployment
comparison will report the difference until those files are changed. Changing them belongs to the change
that removes the old code path; it is not part of this patch.

```sql
-- postcheck-0070 (read-only)
select
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('authorize_storage_removal','claim_orphan_storage_objects','record_orphan_claim_result',
      'storage_path_guard_lock','storage_path_is_live','storage_path_claimed_for_deletion','documents_storage_path_guard','storage_deletion_outbox_live_guard',
      'storage_removal_authorization_guard','authorize_owner_purge','storage_removal_digest','select_storage_purge_batch','record_storage_purge_outcome',
      'storage_outbox_estate_consistent','storage_removal_guard_status')) as routines,                                                  -- 15
  (select count(*) from pg_trigger where not tgisinternal and tgenabled = 'O' and tgname in ('documents_storage_path_guard','storage_deletion_outbox_live_guard',
      'storage_removal_authorization_guard','storage_removal_authorization_no_truncate')) as triggers_enabled,                            -- 4
  has_function_privilege('service_role',  'public.authorize_storage_removal(text[])', 'execute') as gate_service_role,          -- t
  has_function_privilege('authenticated', 'public.authorize_storage_removal(text[])', 'execute') as gate_authenticated,         -- f
  has_function_privilege('anon',          'public.authorize_storage_removal(text[])', 'execute') as gate_anon,                  -- f
  has_table_privilege('authenticated', 'public.storage_orphan_claims', 'select')                 as claims_authenticated,       -- f
  has_table_privilege('service_role',  'public.storage_removal_authorizations', 'select')        as authorizations_service_role, -- f
  has_table_privilege('authenticated', 'public.storage_removal_authorizations', 'select')        as authorizations_authenticated, -- f
  has_function_privilege('service_role',  'public.storage_removal_guard_status()', 'execute')    as status_service_role,        -- t
  has_function_privilege('service_role',  'public.record_storage_purge_outcome(uuid,text,text,text,text)', 'execute') as record_service_role,    -- t
  has_function_privilege('authenticated', 'public.record_storage_purge_outcome(uuid,text,text,text,text)', 'execute') as record_authenticated,   -- f
  (select string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod), ',' order by a.attnum) from pg_attribute a
    where a.attrelid = 'public.storage_removal_authorizations'::regclass and a.attnum > 0 and not a.attisdropped) as ledger_columns;          -- path_digest:bytea,authorized_at:timestamp with time zone
```

## Rollback

There is no rollback that is safe because a count is zero. Each one is governed by conditions A and B.

**Rolling the code back to a deployment without the guard** starts old handlers. That is condition A being
made false on purpose.

1. First make sure `pause-unguarded-deletion` is in place on that project's database: `pause-check` must show
   the three `old` verdicts as `PAUSED`.
2. Then roll back. The old code runs with its deletion paused; owner notices continue.
3. Do not resume. Unguarded code has no safe way to delete. Deletion resumes only when guarded code is
   deployed again.

If the rollback has already happened without the pause, run `pause-unguarded-deletion` immediately and treat
every removal made in between as unverified.

**Removing 0070's protective triggers** exposes every in-flight removal and re-opens attach for claimed
paths. Before running `rollback-0070`:

1. Run `pause-unguarded-deletion` and `pause-guarded-deletion`; `pause-check` must say `FULLY PAUSED: yes`.
2. Establish condition B against that instant: no removal started before the pause is still running, on any
   deployment, old or guarded.
3. Only then run `rollback-0070`.
4. Afterwards the guarded code pauses itself (`guard: "unavailable"`) and `pause-check` reports the guarded
   routines as `absent`. Leave `pause-unguarded-deletion` in place.

If step 2 cannot be established, do not drop the triggers. Keep deletion paused instead.

| Roll back | Result | Condition |
|---|---|---|
| **Code only** | Old handlers run. | Unguarded pause in place first; deletion stays paused until guarded code returns. |
| **0070 only**, guarded code still deployed | Guarded deletion pauses itself; rows stay retryable; owner notices run. | Pause both, establish B, then drop. Keep the unguarded pause. |
| **Both** | Old handlers run with no table rules. | Pause both, establish B, drop 0070, roll the code back, stay paused. |

```sql
-- rollback-0070 (removes the rules, the gate and the routines. KEEPS storage_orphan_claims and
-- storage_removal_authorizations — the record of what was claimed and released — keeps the two triggers
-- that make an authorization immutable, and keeps the two added queue columns. Not run by any script
-- except the local verifier.)
begin;
drop trigger if exists documents_storage_path_guard on public.documents;
drop trigger if exists storage_deletion_outbox_live_guard on public.storage_deletion_outbox;
drop function if exists public.storage_removal_guard_status();
drop function if exists public.record_storage_purge_outcome(uuid, text, text, text, text);
drop function if exists public.select_storage_purge_batch(int, int);
drop function if exists public.authorize_owner_purge(uuid);
drop function if exists public.claim_orphan_storage_objects(int, int);
drop function if exists public.record_orphan_claim_result(text, boolean, text);
drop function if exists public.authorize_storage_removal(text[]);
drop function if exists public.documents_storage_path_guard();
drop function if exists public.storage_deletion_outbox_live_guard();
drop function if exists public.storage_path_claimed_for_deletion(text);
drop function if exists public.storage_path_is_live(text);
drop function if exists public.storage_path_guard_lock(text);
drop function if exists public.storage_removal_digest(text, text);
drop function if exists public.storage_outbox_estate_consistent(uuid, text, text);
commit;
```

Re-applying 0070 afterwards is supported (it is idempotent). Existing claims and authorizations are honoured
again — the digest is computed the same way — and the grants are as the migration states them, including any
that a pause had revoked.

## Later, not here

File versions, digest finalization, file-view approvals, the viewer, and any mobile change.
