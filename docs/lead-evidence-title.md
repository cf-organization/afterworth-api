# Lead evidence titles follow the Vault (migration 0076)

**The Block 2 correction to migration 0073.** Separate from 0075 (recovery claim drafts): either may be
applied first. Requires 0073 (asset leads) and 0074 (`vault_document_disclosure`).

## What was wrong

0073's `list_asset_leads` gave an evidence document's title to an executor or an assigned
professional whenever they could access the document at all. The Vault shows the real title only at
full detail; below that it lists the document under a masked name. So the Discovery Center could show a
title the Vault itself withholds from the same person.

## What 0076 changes

Only `list_asset_leads` is re-created. Each attachment on an executor's or professional's lead row is
decided by 0074's `vault_document_disclosure(document)`, the Vault's own title rule:

| What the Vault shows this viewer | What the lead list returns |
|---|---|
| no row (`none`) | the attachment is left out; nothing in the answer says it exists |
| a row under a masked name (`row`) | `{ doc_id, title: null, reviewable }` |
| the real title (`title`) | `{ doc_id, title, reviewable }` |

The set of attachments listed is the same as under 0073 (for anyone with a lead relation, `none` is
exactly what 0073 called "not disclosed"); only the title changes. `reviewable` keeps 0073's meaning.
Every other key, shape, gate, order and refusal of `list_asset_leads` is 0073 revision 2's, character
for character. Attach, detach and verify are not changed: they answer with words, never a title.

## Verification

`npm run verify:lead-evidence-title` (`scripts/verifyLeadEvidenceTitle.mjs`) builds a throwaway
Postgres from `db/bootstrap` + 0064–0069, 0071, 0072, 0073, 0074 and 0076, reads the real lead list as
the executor and an assigned professional, and holds each attachment to the Vault's own answer for the
same person and document. `--mutants` runs it against deliberately broken copies of 0076. It cannot be
pointed at a real database.

## Nonprod runbook

Owner-run, in the SQL editor of the **nonprod** project only. Not for production.

1. **Preflight** (read-only). Expect `prerequisites_missing 0 | already_applied 0`.

```sql
-- preflight-0076 (read-only)
select
  (select count(*) from (values ('list_asset_leads'), ('asset_lead_role'), ('asset_lead_relation'), ('asset_leads_open'), ('asset_lead_person_name'), ('asset_lead_can_review_document'), ('vault_document_disclosure')) as need(fn)
    where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = need.fn))
  + (select count(*) from (values ('asset_leads'), ('asset_lead_evidence'), ('asset_recoveries'), ('documents')) as need(t)
      where to_regclass('public.' || need.t) is null) as prerequisites_missing,   -- 0
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'list_asset_leads'
      and p.prosrc like '%vault_document_disclosure(e.doc_id)%') as already_applied;   -- 0 before (0073's body), 1 after
```

2. **Apply** the migration file as one batch. If the change is not visible a minute later, run
   `notify pgrst, 'reload schema';` once.

3. **Postcheck** (read-only). Expected exactly:
   `routines 1 | follows_vault_rule 1 | old_rule_gone 1 | security_definer 1 | caller_authenticated 1 | caller_anon 0 | caller_service_role 0 | caller_public 0 | helper_reachable 0`

```sql
-- postcheck-0076 (read-only)
with f as (select p.oid, p.prosrc, p.prosecdef from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'list_asset_leads'),
     h as (select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'vault_document_disclosure')
select
  (select count(*) from f) as routines,                                                                   -- 1
  (select count(*) from f where prosrc like '%vault_document_disclosure(e.doc_id)%') as follows_vault_rule, -- 1
  (select count(*) from f where prosrc not like '%asset_lead_document_disclosed%') as old_rule_gone,        -- 1
  (select count(*) from f where prosecdef) as security_definer,                                            -- 1
  (select count(*) from f where has_function_privilege('authenticated', oid, 'execute')) as caller_authenticated, -- 1
  (select count(*) from f where has_function_privilege('anon', oid, 'execute')) as caller_anon,                   -- 0
  (select count(*) from f where has_function_privilege('service_role', oid, 'execute')) as caller_service_role,   -- 0
  (select count(*) from f where has_function_privilege('public', oid, 'execute')) as caller_public,               -- 0
  (select count(*) from h, unnest(array['anon', 'authenticated', 'service_role']) r(role)
    where has_function_privilege(r.role, h.oid, 'execute')) as helper_reachable;                        -- 0
```

4. **Rollback** — only if something is wrong. Re-creates 0073 revision 2's `list_asset_leads`
   exactly (which brings the title disclosure back). It removes nothing else.

```sql
-- rollback-0076 (restores 0073 revision 2's list_asset_leads exactly)
create or replace function public.list_asset_leads(p_estate_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid   uuid := auth.uid();
  v_role  text;
  v_leads jsonb;
begin
  if v_uid is null then raise exception 'auth_required' using errcode = '42501'; end if;
  v_role := public.asset_lead_role(p_estate_id, v_uid);
  if v_role is null then raise exception 'not_estate_participant' using errcode = '42501'; end if;
  if not public.asset_leads_open(p_estate_id) then
    raise exception 'leads_not_open' using errcode = 'P0001';
  end if;

  select coalesce(jsonb_agg(x.lead order by x.submitted_at desc, x.id), '[]'::jsonb) into v_leads
    from (
      select l.id, l.submitted_at,
             jsonb_build_object(
               'id', l.id, 'status', l.status, 'summary', l.summary, 'institution_hint', l.institution_hint,
               'submitted_at', l.submitted_at, 'submitted_by_me', l.submitted_by = v_uid, 'relation', r.relation)
             || case when r.relation in ('executor', 'assigned_professional') then
                  jsonb_build_object(
                    'submitter_role', l.submitter_role,
                    'assigned', l.assigned_professional_id is not null,
                    'evidence', coalesce((
                       select jsonb_agg(jsonb_build_object(
                                'doc_id', e.doc_id, 'title', d.title,
                                'reviewable', public.asset_lead_can_review_document(e.doc_id, l.estate_id, v_uid))
                              order by e.attached_at, e.doc_id)
                         from public.asset_lead_evidence e
                         join public.documents d on d.id = e.doc_id
                        where e.lead_id = l.id
                          and public.asset_lead_document_disclosed(e.doc_id, l.estate_id)), '[]'::jsonb))
                else '{}'::jsonb end
             || case when r.relation = 'executor' then
                  jsonb_build_object(
                    'submitter_name', public.asset_lead_person_name(l.submitted_by),
                    'assignee', case when l.assigned_professional_id is null then null else
                                  jsonb_build_object('user_id', l.assigned_professional_id,
                                                     'name', public.asset_lead_person_name(l.assigned_professional_id)) end,
                    'asset_id', l.verified_asset_id,
                    'recovery', (select jsonb_build_object('id', rc.id, 'status', rc.status, 'started_at', rc.started_at)
                                   from public.asset_recoveries rc where rc.lead_id = l.id))
                else '{}'::jsonb end as lead
        from public.asset_leads l
        cross join lateral (
          select public.asset_lead_relation(v_role, l.submitted_by, l.assigned_professional_id, v_uid) as relation) r
       where l.estate_id = p_estate_id and r.relation is not null
    ) x;

  return jsonb_build_object(
    'viewer', case v_role when 'executor' then 'executor' when 'professional' then 'professional' else 'submitter' end,
    'leads', v_leads);
end;
$function$;
revoke execute on function public.list_asset_leads(uuid) from public, anon, service_role;
grant  execute on function public.list_asset_leads(uuid) to authenticated;
```

## Re-applying the source files

`list_asset_leads` is defined twice in history: by migration 0073 with the earlier title rule, and by
migration 0076 with the rule above. `db/functions/asset_leads.sql` carries 0073's text with that one
routine replaced in place by 0076's, so the file defines it once and never installs the earlier rule.

Which commands may be repeated on a database that already has 0076:

| Command | On a database that has 0076 |
|---|---|
| `db/functions/asset_leads.sql`, by itself | **Safe**, to the end or stopped partway, as one batch or statement by statement. |
| `db/functions/asset_leads.sql` → `death_evidence_read.sql` → `lead_evidence_title.sql` | **Safe.** The documented order on a reset. |
| `db/functions/lead_evidence_title.sql`, or migration 0076, by itself | **Safe.** Re-creates the current routine. |
| Migration `0073_20261202_asset_leads.sql`, by itself | **NOT SAFE.** The migration still carries its own definition: it restores the earlier routine, and a masked document's title is shown again. Historical migrations are not edited. If it has been run, apply `db/functions/asset_leads.sql` or migration 0076 straight after. |
| The `rollback-0076` block in this runbook | Restores the earlier routine **on purpose**. |

The same file also carries the review helper `asset_lead_can_review_document` once, as migration 0082
defines it (the Vault's own file-open decision, with no own-upload case). Re-applying the file keeps that
rule as well; re-running migration 0073 by itself restores the earlier helper and is not safe for that
reason too.

On a database without 0074's `vault_document_disclosure`, the routine `asset_leads.sql` installs refuses
every call until `death_evidence_read.sql` is applied; it does not fall back to the earlier rule.

`scripts/verifyLeadEvidenceTitle.mjs` (section F) executes this on a database holding a limited-detail
document: the file stopped at the statement that defines `list_asset_leads` and read from another
session; then completed as one batch, statement by statement with a read after every statement, and in
the three-file order; and migration 0073 by itself, shown to regress.
