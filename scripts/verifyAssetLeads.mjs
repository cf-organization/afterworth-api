#!/usr/bin/env node
/**
 * ASSET LEADS — local verification (migration 0073).
 * ════════════════════════════════════════════════════════════════════════════════════════════════
 * Builds a throwaway Postgres container from db/bootstrap + 0064–0069 + 0071 + 0072 + 0073, seeds
 * SYNTHETIC people (fixed uuids, example.test addresses — nobody real) and proves, at the database
 * and through role-switched sessions:
 *
 *   V · who sees which lead, and which KEYS each person's copy of a lead has (absence, not null);
 *   T · that a lead contributes nothing to any inventory total at any step before verification, that
 *       verification adds exactly one asset, and that a recovery adds nothing;
 *   A · who may act, in which state, and what every refusal says;
 *   C · that no client can read or write the three tables or call an internal routine;
 *   R · that nothing works before the estate is released;
 *   X · the two-connection orderings: two verifications, two recoveries, verification vs dismissal;
 *   P · that the migration applies twice, rolls back and re-applies, from the runbook's own SQL.
 *
 * ★ IT CANNOT BE POINTED AT A REAL DATABASE. No --database-url, no project ref, no .env read; it talks
 *   only to the container it created, through `docker exec`, and removes it in `finally`.
 * ★ auth.uid() IS OVERRIDDEN TO READ A SESSION SETTING — verification-only, NOT production DDL.
 * ★ EXITS 2 WITHOUT DOCKER. A runner that cannot execute this fails rather than passing.
 * ★ POSITIVE CONTROLS FIRST: a lead is seen by the people who should see it before any absence is believed.
 *
 * Usage: node scripts/verifyAssetLeads.mjs [--keep] [--migration <alternative 0073>] [--mutants [--shard k/n] [--only <text>]]
 */
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';

for (const f of ['--database-url', '--db-url', '--project-ref', '--linked', '--remote', '--production', '--host', '--dsn']) {
  if (process.argv.some((a) => a.split('=')[0] === f)) { console.error(`REFUSED — ${f} is not accepted. This verification only ever targets a container it creates itself.`); process.exit(2); }
}
const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), '..');
const BOOT = join(ROOT, 'db/bootstrap');
const MIGS = readdirSync(join(ROOT, 'db/migrations'));
const find = (prefix) => { const f = MIGS.find((m) => m.startsWith(prefix)); if (!f) throw new Error(`migration ${prefix}* not found`); return join(ROOT, 'db/migrations', f); };
const migArg = process.argv.indexOf('--migration');
const M0073 = migArg >= 0 && process.argv[migArg + 1] ? resolve(process.argv[migArg + 1]) : find('0073_');
const say = (m) => console.log(m);
const RUNBOOK = join(ROOT, 'docs/asset-leads.md');
/** A fenced sql block from the runbook, found by its first-line marker — so what runs here is what an operator would paste. */
const runbookSql = (marker) => { const m = [...readFileSync(RUNBOOK, 'utf8').matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]).filter((b) => b.startsWith(`-- ${marker} `)); if (m.length !== 1) throw new Error(`runbook block "${marker}" found ${m.length} times`); return m[0]; };

// ── --mutants: each deliberately broken copy of 0073 must make this same verification FAIL (exit 1) ──
if (process.argv.includes('--mutants')) {
  const src = readFileSync(find('0073_'), 'utf8');
  const R = (a, b) => (s) => s.replace(a, b);
  const MUTANTS = [
    ['leads are open before release', R("'after_verified_death', null, 'standard', public.estate_lifecycle_state(p_estate)), false);", "'after_verified_death', null, 'standard', public.estate_lifecycle_state(p_estate)), false) or true;")],
    ['the owner counts as a participant', R("if public.is_estate_executor(p_estate, p_user) then return 'executor'; end if;", "if public.is_estate_executor(p_estate, p_user) then return 'executor'; end if;\n  if exists (select 1 from public.estates e where e.id = p_estate and e.owner_id = p_user) then return 'executor'; end if;")],
    ['a pending membership counts', R("m.user_id = p_user and m.status = 'approved'", "m.user_id = p_user and m.status in ('approved', 'pending')")],
    ['a revoked designation is not consulted (executor check dropped)', R("if public.is_estate_executor(p_estate, p_user) then return 'executor'; end if;", "")],
    ['every professional sees every lead', R("when p_role = 'professional' and p_assigned = p_user then 'assigned_professional'", "when p_role = 'professional' then 'assigned_professional'")],
    ['a beneficiary sees every lead as its submitter', R("when p_submitted_by = p_user then 'submitter'", "when true then 'submitter'")],
    ['an assignment outlives the professional role', R("when p_role = 'professional' and p_assigned = p_user then 'assigned_professional'", "when p_assigned = p_user then 'assigned_professional'")],
    ['the submitter gets the investigation keys', R("|| case when r.relation in ('executor', 'assigned_professional') then", "|| case when r.relation in ('executor', 'assigned_professional', 'submitter') then")],
    ['the assigned professional gets the reporter name, assignee, asset and recovery', R("|| case when r.relation = 'executor' then\n                  jsonb_build_object(\n                    'submitter_name'", "|| case when r.relation in ('executor', 'assigned_professional') then\n                  jsonb_build_object(\n                    'submitter_name'")],
    ['a name falls back to the address', R("select public.safe_inviter_display_name(p.full_name) from public.profiles p where p.id = p_user;", "select coalesce(public.safe_inviter_display_name(p.full_name), p.email) from public.profiles p where p.id = p_user;")],
    ['a name is returned unguarded (an address stored as a name is shown)', R("select public.safe_inviter_display_name(p.full_name) from public.profiles p where p.id = p_user;", "select p.full_name from public.profiles p where p.id = p_user;")],
    ['the assignee list is open to any participant', R("if public.asset_lead_role(p_estate_id, v_uid) is distinct from 'executor' then", "if public.asset_lead_role(p_estate_id, v_uid) is null then")],
    ['the assignee list ignores the release gate', R("  if not public.asset_leads_open(p_estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n  select coalesce(jsonb_agg(jsonb_build_object('user_id', x.user_id", "  select coalesce(jsonb_agg(jsonb_build_object('user_id', x.user_id")],
    ['the assignee list offers a revoked professional', R("where m.estate_id = p_estate_id and m.status = 'approved' and m.role = 'professional_delegate') x;", "where m.estate_id = p_estate_id and m.status in ('approved', 'revoked') and m.role = 'professional_delegate') x;")],
    ['the assignee list offers beneficiaries', R("where m.estate_id = p_estate_id and m.status = 'approved' and m.role = 'professional_delegate') x;", "where m.estate_id = p_estate_id and m.status = 'approved') x;")],
    ['the assignee list offers another estate\'s professionals', R("where m.estate_id = p_estate_id and m.status = 'approved' and m.role = 'professional_delegate') x;", "where m.status = 'approved' and m.role = 'professional_delegate') x;")],
    ['the assignee list returns addresses', R("jsonb_agg(jsonb_build_object('user_id', x.user_id, 'name', x.name)", "jsonb_agg(jsonb_build_object('user_id', x.user_id, 'name', x.name, 'email', (select email from public.profiles where id = x.user_id))")],
    ['evidence is listed for anyone working the lead, whether or not they may see the document', R("\n                          and (public.can_access_document(d.id) or d.owner_id = v_uid)), '[]'::jsonb))", "), '[]'::jsonb))")],
    ['evidence_count counts only what the viewer may see', R("'evidence_count', (select count(*) from public.asset_lead_evidence e where e.lead_id = l.id),", "'evidence_count', (select count(*) from public.asset_lead_evidence e join public.documents d on d.id = e.doc_id where e.lead_id = l.id and (public.can_access_document(d.id) or d.owner_id = v_uid)),")],
    ['list does not check participation', R("  v_role := public.asset_lead_role(p_estate_id, v_uid);\n  if v_role is null then raise exception 'not_estate_participant' using errcode = '42501'; end if;\n  if not public.asset_leads_open(p_estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n\n  select coalesce(jsonb_agg", "  v_role := coalesce(public.asset_lead_role(p_estate_id, v_uid), 'executor');\n  if not public.asset_leads_open(p_estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n\n  select coalesce(jsonb_agg")],
    ['list ignores the release gate', R("  if not public.asset_leads_open(p_estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n\n  select coalesce(jsonb_agg", "\n  select coalesce(jsonb_agg")],
    ['list returns another estate\'s leads', R("where l.estate_id = p_estate_id and r.relation is not null", "where r.relation is not null")],
    ['submit skips the participant gate', R("  v_role := public.asset_lead_role(p_estate_id, v_uid);\n  if v_role is null then raise exception 'not_estate_participant' using errcode = '42501'; end if;\n  if not public.asset_leads_open(p_estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n  if p_summary is null", "  v_role := coalesce(public.asset_lead_role(p_estate_id, v_uid), 'beneficiary');\n  if not public.asset_leads_open(p_estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n  if p_summary is null")],
    ['submit ignores the release gate', (s) => s.split("  if not public.asset_leads_open(p_estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n  if p_summary is null").join("  if p_summary is null").split("  if not public.asset_leads_open(p_estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n  select count(*) into v_open").join("  select count(*) into v_open")],
    ['submit does not ask again under the lock', R("  v_role := public.asset_lead_role(p_estate_id, v_uid);\n  if v_role is null then raise exception 'not_estate_participant' using errcode = '42501'; end if;\n  if not public.asset_leads_open(p_estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n  select count(*) into v_open", "  select count(*) into v_open")],
    ['no cap on open leads', R("if v_open >= 20 then", "if v_open >= 2000 then")],
    ['an empty summary is accepted by the routine', R("if p_summary is null or length(btrim(p_summary)) = 0 then", "if false then")],
    ['a long summary is accepted by the routine', R("if length(btrim(p_summary)) > 500 then", "if length(btrim(p_summary)) > 50000 then")],
    ['a long institution hint is accepted by the routine', R("if v_hint is not null and length(v_hint) > 200 then", "if false then")],
    ['a lead of another estate is found (role resolved for the wrong estate)', R("v_role := public.asset_lead_role(o_lead.estate_id, v_uid);\n  o_relation", "v_role := 'executor';\n  o_relation")],
    ['an unseen lead says wrong-state instead of not-found', R("if o_relation is null then raise exception 'lead_not_found' using errcode = 'P0001'; end if;", "if o_relation is null then o_relation := 'submitter'; end if;")],
    ['actions ignore the release gate', R("  if not public.asset_leads_open(o_lead.estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n  if not (o_relation = any (p_relations)) then", "  if not (o_relation = any (p_relations)) then")],
    ['anyone who sees a lead may act on it', R("if not (o_relation = any (p_relations)) then", "if false then")],
    ['any state is acceptable', R("if not (o_lead.status = any (p_statuses)) then", "if false then")],
    ['the estate lock is not taken for an action', R("  perform public.asset_leads_take_lock(v_estate);\n  select l.* into o_lead", "  select l.* into o_lead")],
    ['investigation can start from any state', R("array['executor', 'assigned_professional'], array['reported']);\n  update public.asset_leads\n     set status = 'investigating'", "array['executor', 'assigned_professional'], array['reported', 'investigating', 'verified', 'dismissed']);\n  update public.asset_leads\n     set status = 'investigating'")],
    ['the reporter may start the investigation', R("array['executor', 'assigned_professional'], array['reported']);\n  update public.asset_leads\n     set status = 'investigating'", "array['executor', 'assigned_professional', 'submitter'], array['reported']);\n  update public.asset_leads\n     set status = 'investigating'")],
    ['the assigned professional may NOT start the investigation', R("array['executor', 'assigned_professional'], array['reported']);\n  update public.asset_leads\n     set status = 'investigating'", "array['executor'], array['reported']);\n  update public.asset_leads\n     set status = 'investigating'")],
    ['a dismissed lead can be assigned', R("array['executor'], array['reported', 'investigating', 'verified']);\n  if p_professional_user_id is null then", "array['executor'], array['reported', 'investigating', 'verified', 'dismissed']);\n  if p_professional_user_id is null then")],
    ['a verified lead can no longer change hands', R("array['executor'], array['reported', 'investigating', 'verified']);\n  if p_professional_user_id is null then", "array['executor'], array['reported', 'investigating']);\n  if p_professional_user_id is null then")],
    ['a lead can be assigned to someone who is not a professional of the estate', R("if public.asset_lead_role((a.o_lead).estate_id, p_professional_user_id) is distinct from 'professional' then", "if false then")],
    ['evidence may be any document of the estate', R("and (public.can_access_document(d.id) or d.owner_id = v_uid)) then", ") then")],
    ['evidence may come from another estate', R("where d.id = p_doc_id and d.estate_id = (a.o_lead).estate_id\n", "where d.id = p_doc_id\n")],
    ['evidence can be attached before investigation', R("a := public.asset_lead_for_action(p_lead_id, array['executor', 'assigned_professional'], array['investigating']);\n  if not exists (\n", "a := public.asset_lead_for_action(p_lead_id, array['executor', 'assigned_professional'], array['reported', 'investigating']);\n  if not exists (\n")],
    ['the submitter may attach evidence', R("a := public.asset_lead_for_action(p_lead_id, array['executor', 'assigned_professional'], array['investigating']);\n  if not exists (\n", "a := public.asset_lead_for_action(p_lead_id, array['executor', 'assigned_professional', 'submitter'], array['investigating']);\n  if not exists (\n")],
    ['no cap on evidence', R("if v_n >= 20 then", "if v_n >= 2000 then")],
    ['verification needs no evidence', R("if not exists (select 1 from public.asset_lead_evidence e where e.lead_id = p_lead_id) then\n    raise exception 'evidence_required'", "if false then\n    raise exception 'evidence_required'")],
    ['the assigned professional may confirm', R("a := public.asset_lead_for_action(p_lead_id, array['executor'], array['investigating', 'verified']);\n  v_estate", "a := public.asset_lead_for_action(p_lead_id, array['executor', 'assigned_professional'], array['investigating', 'verified']);\n  v_estate")],
    ['a reported lead can be confirmed without investigation', R("a := public.asset_lead_for_action(p_lead_id, array['executor'], array['investigating', 'verified']);\n  v_estate", "a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating', 'verified']);\n  v_estate")],
    ['confirming again is refused instead of answering with the same asset', R("a := public.asset_lead_for_action(p_lead_id, array['executor'], array['investigating', 'verified']);\n  v_estate", "a := public.asset_lead_for_action(p_lead_id, array['executor'], array['investigating']);\n  v_estate")],
    ['confirming again creates a second asset (the idempotent answer is removed)', R("  if (a.o_lead).status = 'verified' then\n    return (a.o_lead).verified_asset_id;\n  end if;\n", "")],
    ['confirming again answers but re-validates the new details first', (s) => s.replace("  if (a.o_lead).status = 'verified' then\n    return (a.o_lead).verified_asset_id;\n  end if;\n", "").replace("  insert into public.estate_assets (\n    estate_id, created_by, category, subtype, label, sensitivity, institution_name,", "  if (a.o_lead).status = 'verified' then return (a.o_lead).verified_asset_id; end if;\n  insert into public.estate_assets (\n    estate_id, created_by, category, subtype, label, sensitivity, institution_name,")],
    ['a supplied category that contradicts the catalog is ignored', R("if p_category is not null and p_category <> v_category then", "if false then")],
    ['an inactive subtype is accepted', R("where s.subtype = p_subtype and s.is_active;", "where s.subtype = p_subtype;")],
    ['a negative value is accepted by the routine', R("if p_approximate_value_cents is not null and p_approximate_value_cents < 0 then", "if false then")],
    ['a malformed currency is accepted by the routine', R("if v_cur !~ '^[A-Z]{3}$' then raise exception 'invalid_currency'", "if false then raise exception 'invalid_currency'")],
    ['an empty label is accepted by the routine', R("if p_label is null or length(btrim(p_label)) = 0 then", "if false then")],
    ['the new asset is not marked verified', R("p_approximate_value_cents, v_cur, 'verified'\n  ) returning id into v_asset;", "p_approximate_value_cents, v_cur, 'unverified'\n  ) returning id into v_asset;")],
    ['the new asset is not sealed', R("v_estate, v_uid, v_category, p_subtype, btrim(p_label), 'sealed',", "v_estate, v_uid, v_category, p_subtype, btrim(p_label), 'low',")],
    ['the evidence is not carried to the asset', R("  insert into public.estate_asset_documents (asset_id, doc_id, linked_by)\n  select v_asset, e.doc_id, v_uid from public.asset_lead_evidence e where e.lead_id = p_lead_id;\n", "")],
    ['the asset is created in a different estate', R("  ) values (\n    v_estate, v_uid, v_category", "  ) values (\n    (select id from public.estates where id <> v_estate order by id limit 1), v_uid, v_category")],
    ['a verified lead can be dismissed', R("a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating']);\n  update public.asset_leads\n     set status = 'dismissed'", "a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating', 'verified']);\n  update public.asset_leads\n     set status = 'dismissed', verified_asset_id = null")],
    ['the submitter may dismiss', R("a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating']);\n  update public.asset_leads\n     set status = 'dismissed'", "a := public.asset_lead_for_action(p_lead_id, array['executor', 'submitter'], array['reported', 'investigating']);\n  update public.asset_leads\n     set status = 'dismissed'")],
    ['a recovery can start for an unverified lead', R("a := public.asset_lead_for_action(p_lead_id, array['executor'], array['verified']);", "a := public.asset_lead_for_action(p_lead_id, array['executor'], array['investigating', 'verified']);")],
    ['a second recovery is opened instead of answering already_started', R("  if v_id is not null then\n    return jsonb_build_object('id', v_id, 'result', 'already_started');\n  end if;\n", "")],
    ['a recovery creates a second asset row', R("  perform public.write_audit('asset_recovery.started'", "  insert into public.estate_assets (estate_id, created_by, category, subtype, label, sensitivity, approximate_value_cents, currency, verification_status)\n    select estate_id, created_by, category, subtype, label, sensitivity, approximate_value_cents, currency, verification_status from public.estate_assets where id = (a.o_lead).verified_asset_id;\n  perform public.write_audit('asset_recovery.started'")],
    ['submitting a lead also creates an asset row', R("  -- WHAT WAS REPORTED IS NOT IN THE AUDIT LOG.", "  insert into public.estate_assets (estate_id, created_by, category, subtype, label, sensitivity, currency)\n    select p_estate_id, v_uid, s.parent_category, s.subtype, 'lead', 'sealed', 'USD' from public.estate_asset_subtype s where s.is_active order by s.subtype limit 1;\n  -- WHAT WAS REPORTED IS NOT IN THE AUDIT LOG.")],
    ['clients can read the leads table', R("revoke all on table public.asset_leads from public, anon, authenticated, service_role;", "revoke all on table public.asset_leads from public, anon, service_role;")],
    // (No "row security is off" mutant: the platform's `ensure_rls` event trigger turns it on for every new
    //  public table, so removing the migration's own statement changes nothing here or on a hosted project.
    //  The statement stays as the migration's own word, and the postcheck counts three tables with it on.)
    ['clients can write the evidence table', R("revoke all on table public.asset_lead_evidence from public, anon, authenticated, service_role;", "revoke all on table public.asset_lead_evidence from public, anon, service_role;")],
    ['clients can write the recoveries table', R("revoke all on table public.asset_recoveries from public, anon, authenticated, service_role;", "revoke all on table public.asset_recoveries from public, anon, service_role;")],
    ['a client can call the action door directly', R("revoke execute on function public.asset_lead_for_action(uuid, text[], text[]) from public, anon, authenticated, service_role;", "revoke execute on function public.asset_lead_for_action(uuid, text[], text[]) from public, anon, service_role;")],
    ['a client can ask for any person\'s name', R("revoke execute on function public.asset_lead_person_name(uuid) from public, anon, authenticated, service_role;", "revoke execute on function public.asset_lead_person_name(uuid) from public, anon, service_role;")],
    ['anon can list assignees', R("revoke execute on function public.list_asset_lead_assignees(uuid) from public, anon, service_role;", "revoke execute on function public.list_asset_lead_assignees(uuid) from public, service_role;")],
    ['a client can ask another person\'s role', R("revoke execute on function public.asset_lead_role(uuid, uuid) from public, anon, authenticated, service_role;", "revoke execute on function public.asset_lead_role(uuid, uuid) from public, anon, service_role;")],
    ['anon can submit', R("revoke execute on function public.submit_asset_lead(uuid, text, text) from public, anon, service_role;", "revoke execute on function public.submit_asset_lead(uuid, text, text) from public, service_role;")],
    ['one lead may become two assets (uniqueness and the pair rule dropped, idempotent answer removed)', (s) => s.replace("  constraint asset_leads_verified_asset_key unique (verified_asset_id)\n", "  constraint asset_leads_placeholder check (true)\n").replace("  if (a.o_lead).status = 'verified' then\n    return (a.o_lead).verified_asset_id;\n  end if;\n", "")],
    ['one asset may have two recoveries (uniqueness dropped) and the answer check removed', (s) => s.replace("  constraint asset_recoveries_asset_key unique (asset_id),\n  constraint asset_recoveries_lead_key unique (lead_id),\n", "").replace("  if v_id is not null then\n    return jsonb_build_object('id', v_id, 'result', 'already_started');\n  end if;\n", "")],
    ['the serializable guard is removed', R("if current_setting('transaction_isolation') <> 'read committed' then", "if false then")],
    ['the audit of a submission records the summary', R("jsonb_build_object('submitter_role', v_role, 'has_institution_hint', v_hint is not null));", "jsonb_build_object('submitter_role', v_role, 'has_institution_hint', v_hint is not null, 'summary', p_summary));")],
    ['verification is not audited', R("  perform public.write_audit('asset_lead.verified', 'asset_leads', p_lead_id, v_estate,\n    jsonb_build_object('asset_id', v_asset));\n", "")],
  ];
  const only = process.argv.indexOf('--only'); const shard = process.argv.indexOf('--shard');
  let SELECTED = MUTANTS;
  if (only >= 0) SELECTED = MUTANTS.filter(([n]) => n.includes(process.argv[only + 1]));
  let shardK = 1, shardN = 1;
  if (shard >= 0) { [shardK, shardN] = process.argv[shard + 1].split('/').map(Number); SELECTED = SELECTED.filter((_, i) => i % shardN === shardK - 1); }
  const dir = mkdtempSync(join(tmpdir(), 'aw-0073-mutants-'));
  let survived = 0, broken = 0;
  try {
    for (const [name, mutate] of SELECTED) {
      const out = mutate(src);
      if (out === src) { broken += 1; say(`  FAIL mutant did not apply: ${name}`); continue; }
      const p = join(dir, `mutant-${process.pid}.sql`); writeFileSync(p, out);
      const r = spawnSync(process.execPath, [SELF, '--migration', p], { encoding: 'utf8', timeout: 900_000 });   // a mutant that hangs is NOT counted as killed
      const failed = (r.stdout.match(/^  FAIL .*$/gm) ?? []);
      if (r.status === 1 && failed.length > 0) say(`  killed   ${name} — ${failed.length} check(s) failed, first: ${failed[0].trim().slice(5, 150)}`);
      else { survived += 1; say(`  SURVIVED ${name} (exit ${r.status})\n${(r.stdout || '').split('\n').filter((l) => /✗|Error/.test(l)).slice(0, 3).join('\n')}${(r.stderr || '').slice(0, 400)}`); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  say(`\nmutants: ${SELECTED.length}${shardN > 1 ? ` (shard ${shardK}/${shardN} of ${MUTANTS.length})` : ''} · killed ${SELECTED.length - survived - broken} · survived ${survived} · not applied ${broken}`);
  process.exit(survived + broken === 0 ? 0 : 1);
}

const CONTAINER = `aw-asset-leads-${process.pid}`;
const KEEP = process.argv.includes('--keep');
const rm = () => { if (!KEEP) spawnSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' }); };   // only the container this run created, by exact name
const exec = (args, input) => spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-v', 'ON_ERROR_STOP=1', '-q', ...args, '-f', '-'], { input, encoding: 'utf8' });
const psql = (sql) => exec([], sql);
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed: ${((r.stderr || '') + (r.stdout || '')).replace(/\s+/g, ' ').slice(0, 600)}`); };
const errOf = (r) => ((r.stderr || '').split('\n').find((l) => /ERROR:/.test(l)) ?? 'error').replace(/^.*ERROR:\s*/, '').trim();
/** Run one statement and return its rows (tab separated), as postgres or as a signed-in synthetic user. Output is read AFTER a marker, never "the last line". */
const run = (uid, sql, pre = '') => {
  const head = uid == null ? `select set_config('app.uid', '', false);` : `select set_config('app.uid', '${uid}', false);\nset role authenticated;`;
  const r = exec(['-tA', '-F', '\t'], `${head}\n${pre}\n\\echo <<R>>\n${sql.trim().replace(/;?$/, ';')}`);
  if (r.status !== 0) return { ok: false, err: errOf(r), rows: [] };
  const after = r.stdout.slice(r.stdout.indexOf('<<R>>') + 5);
  return { ok: true, err: '', rows: after.split('\n').filter((l) => l.length > 0).map((l) => l.split('\t')) };
};
const q = (sql) => { const r = run(null, sql); if (!r.ok) throw new Error(`query failed: ${sql.slice(0, 160)}\n${r.err}`); return (r.rows.pop() ?? [''])[0]; };
const lit = (s) => (s == null ? 'null' : `'${String(s).replace(/'/g, "''")}'`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** One call as a person: the single value it returned, or `refused:<message>`. */
const as = (uid, sql, pre = '') => { const r = run(uid, sql, pre); return r.ok ? (r.rows[0]?.[0] ?? '') : `refused:${r.err}`; };

let failures = 0, checks = 0;
const check = (ok, what) => { checks += 1; if (!ok) failures += 1; say(`${ok ? '  ok  ' : '  FAIL'} ${what}`); };

// SYNTHETIC identities. Fixed, obviously fake; `example.test` is reserved and resolves nowhere.
const U = (n) => `0a730000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER = U(1), EXEC = U(2), RILEY = U(3), BEN2 = U(4), PRO = U(5), PRO2 = U(6), STRANGER = U(7), OTHER_OWNER = U(8), OTHER_EXEC = U(9), PENDING = U(10), EX_EXEC = U(11), TRUSTEE = U(12), OTHER_PRO = U(13);
const ESTATE = '0e730000-0000-4000-8000-000000000001', ESTATE2 = '0e730000-0000-4000-8000-000000000002', NO_ESTATE = '0e730000-0000-4000-8000-000000000999';
const D = (n) => `0d730000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DOC_EXEC = D(1), DOC_OWNER_ONLY = D(2), DOC_FOREIGN = D(3), DOC_PRO = D(4), DOC_EXEC2 = D(5), DOC_SHARED = D(6), DOC_EXEC_FOREIGN = D(7);
const NO_LEAD = '0c730000-0000-4000-8000-000000000999';
const isId = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v ?? '');

const submit = (uid, summary = 'Dana mentioned an account at a credit union', hint = null, estate = ESTATE) => as(uid, `select public.submit_asset_lead('${estate}', ${lit(summary)}, ${lit(hint)})`);
const list = (uid, estate = ESTATE) => { const r = as(uid, `select public.list_asset_leads('${estate}')`); return r.startsWith('refused:') ? r : JSON.parse(r); };
const leadOf = (uid, id) => { const l = list(uid); return typeof l === 'string' ? l : (l.leads.find((x) => x.id === id) ?? null); };
const investigate = (uid, id) => as(uid, `select public.start_asset_lead_investigation('${id}')`);
const assign = (uid, id, pro) => as(uid, `select public.assign_asset_lead('${id}', ${pro ? lit(pro) : 'null'})`);
const attach = (uid, id, doc) => as(uid, `select public.attach_asset_lead_evidence('${id}', '${doc}')`);
const detach = (uid, id, doc) => as(uid, `select public.detach_asset_lead_evidence('${id}', '${doc}')`);
const verifySql = (id, { category = 'bankAccount', subtype = 'savingsAccount', label = 'Credit union savings', inst = 'Harbor Credit Union', cents = 250000, cur = 'USD' } = {}) =>
  `select public.verify_asset_lead('${id}', ${lit(category)}, ${lit(subtype)}, ${lit(label)}, ${lit(inst)}, ${cents == null ? 'null' : cents}, ${lit(cur)})`;
const verify = (uid, id, over) => as(uid, verifySql(id, over));
const dismiss = (uid, id) => as(uid, `select public.dismiss_asset_lead('${id}')`);
const recoverSql = (id) => `select public.start_asset_recovery('${id}')`;
const recover = (uid, id) => { const r = as(uid, recoverSql(id)); return r.startsWith('refused:') ? r : JSON.parse(r); };
const assignees = (uid, estate = ESTATE) => { const r = as(uid, `select public.list_asset_lead_assignees('${estate}')`); return r.startsWith('refused:') ? r : JSON.parse(r); };
/** The complete error a person gets — SQLSTATE and message — for byte comparison. */
const fullError = (uid, sql) => { const r = exec(['-tA'], `select set_config('app.uid', '${uid}', false); set role authenticated; \\set VERBOSITY verbose\n${sql.trim().replace(/;?$/, ';')}`); return ((r.stderr || '').split('\n').find((l) => /ERROR:/.test(l)) ?? `no error (${(r.stdout || '').trim().slice(0, 40)})`).replace(/^.*ERROR:\s*/, '').trim(); };
const audits = (action) => Number(q(`select count(*) from public.audit_logs where action = ${lit(action)}`));
const assetCount = (estate = ESTATE) => q(`select count(*) || ':' || coalesce(sum(approximate_value_cents), 0) from public.estate_assets where estate_id = '${estate}'`);
/** Every inventory total a person can be shown, as one string. */
const totals = () => [
  as(OWNER, `select public.get_estate_discovery('${ESTATE}')`),
  as(OWNER, `select public.get_estate_readiness('${ESTATE}')`),
  as(BEN2, `select public.get_estate_discovery('${ESTATE}')`),
  as(EXEC, `select public.get_estate_discovery('${ESTATE}')`),
  as(PRO2, `select public.get_estate_discovery('${ESTATE}')`),
  assetCount(), q(`select count(*) from public.estate_asset_documents`),
].join('\n§\n');

const docRow = (id, title, owner, { estate = ESTATE, sensitivity = 'low', kind = 'vault' } = {}) =>
  `insert into public.documents (id, estate_id, owner_id, doc_type, doc_subtype, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${id}', '${estate}', '${owner}', 'insurance', 'insurance_policy', ${lit(title)}, 'estates/${estate}/${kind}/${id}.pdf', 'application/pdf', 1024, false, ${lit(sensitivity)});`;
const member = (estate, user, role, status = 'approved') => `insert into public.estate_memberships (estate_id, user_id, role, status, approved_at) values ('${estate}', '${user}', '${role}', '${status}', ${status === 'approved' ? 'now()' : 'null'});`;
const designate = (estate, user, type = 'executor', status = 'active') => `insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${estate}', '${user}', '${type}', '${status}', '${OWNER}');`;

/** Back to the same starting state. */
const reset = ({ released = true } = {}) => must(psql(`
  delete from public.asset_recoveries; delete from public.asset_lead_evidence; delete from public.asset_leads;
  delete from public.document_file_open_attempts; delete from public.document_file_view_confirmations; delete from public.document_file_view_approvals;
  delete from public.estate_asset_documents;
  delete from public.estate_assets where estate_id in ('${ESTATE}', '${ESTATE2}');
  delete from public.access_grants where estate_id in ('${ESTATE}', '${ESTATE2}');
  delete from public.documents where estate_id in ('${ESTATE}', '${ESTATE2}');
  delete from public.estate_memberships where estate_id in ('${ESTATE}', '${ESTATE2}');
  delete from public.estate_designations where estate_id in ('${ESTATE}', '${ESTATE2}');
  delete from public.estate_lifecycle where estate_id in ('${ESTATE}', '${ESTATE2}');
  delete from public.audit_logs;
  ${member(ESTATE, OWNER, 'primary_user')}
  ${member(ESTATE, RILEY, 'beneficiary')} ${member(ESTATE, BEN2, 'beneficiary')}
  ${member(ESTATE, PRO, 'professional_delegate')} ${member(ESTATE, PRO2, 'professional_delegate')}
  ${member(ESTATE, PENDING, 'beneficiary', 'pending')}
  ${member(ESTATE2, OTHER_OWNER, 'primary_user')} ${member(ESTATE2, STRANGER, 'beneficiary')} ${member(ESTATE2, OTHER_PRO, 'professional_delegate')}
  ${designate(ESTATE, EXEC)} ${designate(ESTATE, TRUSTEE, 'trustee')} ${designate(ESTATE, EX_EXEC, 'executor', 'revoked')} ${designate(ESTATE2, OTHER_EXEC)}
  ${docRow(DOC_EXEC, 'Credit union statement', EXEC, { kind: 'claim-evidence' })}
  ${docRow(DOC_EXEC2, 'Second statement', EXEC, { kind: 'claim-evidence' })}
  ${docRow(DOC_OWNER_ONLY, 'Private letter', OWNER, { sensitivity: 'sealed' })}
  ${docRow(DOC_SHARED, 'Shared policy', OWNER)}
  ${docRow(DOC_PRO, 'Accountant note', PRO, { kind: 'claim-evidence' })}
  ${docRow(DOC_FOREIGN, 'Other estate policy', OTHER_OWNER, { estate: ESTATE2 })}
  ${docRow(DOC_EXEC_FOREIGN, 'Executor upload in another estate', EXEC, { estate: ESTATE2, kind: 'claim-evidence' })}
  insert into public.access_grants (estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id)
    values ('${ESTATE}', '${PRO}', 'professional_delegate', '${DOC_SHARED}', null, 'full_detail', 'immediately', 'active', '${OWNER}'),
           ('${ESTATE}', '${BEN2}', 'beneficiary', null, 'estate_inventory', 'category_summary', 'immediately', 'active', '${OWNER}'),
           ('${ESTATE}', '${PRO2}', 'professional_delegate', null, 'estate_inventory', 'full_detail', 'immediately', 'active', '${OWNER}');
  insert into public.estate_assets (estate_id, created_by, category, subtype, label, sensitivity, approximate_value_cents, currency)
    values ('${ESTATE}', '${OWNER}', 'bankAccount', 'savingsAccount', 'Everyday savings', 'low', 100000, 'USD');
  ${released ? `insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'released'), ('${ESTATE2}', 'released');` : ''}
`), 'reset fixture');

class Session { constructor() { this.buf = ''; this.n = 0; this.w = new Map();
    this.p = spawn('docker', ['exec', '-i', CONTAINER, 'sh', '-c', 'psql -U postgres -X -q -At 2>&1']);
    this.p.stdout.on('data', (d) => { this.buf += d.toString(); for (const [k, v] of this.w) { const i = this.buf.indexOf(`<<DONE ${k}>>`); if (i >= 0) { this.w.delete(k); v.resolve(this.buf.slice(v.from, i).trim()); } } }); }
  start(sql) { const k = ++this.n; const from = this.buf.length; let res; const promise = new Promise((r) => (res = r)); this.w.set(k, { from, resolve: res });
    this.p.stdin.write(sql.trim().replace(/;?$/, ';') + `\n\\echo <<DONE ${k}>>\n`); return promise; }
  run(sql) { return this.start(sql); }
  async init(uid) { await this.run('\\set VERBOSITY terse'); await this.run(`select set_config('app.uid', '${uid}', false)`); await this.run('set role authenticated'); return this; }
  end() { this.p.stdin.end(); } }
/** Two people call at once: A holds its transaction open, B must WAIT, then A commits and both answers are returned. */
const race = async (uidA, sqlA, uidB, sqlB) => {
  const A = await new Session().init(uidA), B = await new Session().init(uidB);
  await A.run('begin'); const a = await A.run(sqlA);
  let done = false; const pb = B.start(sqlB).then((v) => { done = true; return v; });
  await sleep(1500); const waited = !done;
  await A.run('commit'); const b = await pb; A.end(); B.end();
  return { a, b, waited };
};

try {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    console.error('✗ CANNOT VERIFY — Docker is not available. The rule must be EXECUTED, not described.');
    process.exit(2);
  }
  rm();
  must(spawnSync('docker', ['run', '-d', '--name', CONTAINER, '-e', 'POSTGRES_PASSWORD=verify', 'postgres:16'], { encoding: 'utf8' }), 'docker run');
  for (let i = 0; i < 60; i++) { if (spawnSync('docker', ['exec', CONTAINER, 'pg_isready', '-U', 'postgres'], { stdio: 'ignore' }).status === 0) break; await sleep(1000); }
  await sleep(1500);
  must(psql(readFileSync(join(BOOT, 'testing/PLATFORM_SHIM_NOT_PRODUCTION.sql'), 'utf8')), 'platform shim');
  const phases = readdirSync(BOOT).filter((f) => /^\d+_.*\.sql$/.test(f)).sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]));
  for (const f of phases) must(psql(readFileSync(join(BOOT, f), 'utf8')), `bootstrap ${f}`);
  // The inventory totals a lead must not move are computed by the CURRENT readers, so the deltas that
  // define them are layered on in order.
  for (const p of ['0064_', '0065_', '0066_', '0067_', '0068_', '0069_', '0071_', '0072_']) must(psql(readFileSync(find(p), 'utf8')), `migration ${p}`);
  must(psql(`create or replace function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('app.uid', true), '')::uuid $fn$;
    alter role service_role bypassrls;
    -- ★ AS ON A HOSTED PROJECT: every new function and table in public is handed to the three API roles
    --   by default. 0073's own revokes are therefore what keeps a client out — and are what is tested.
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`), 'verification overrides');
  for (const [id, email] of [[OWNER, 'owner'], [EXEC, 'executor'], [RILEY, 'riley'], [BEN2, 'ben2'], [PRO, 'pro'], [PRO2, 'pro2'], [STRANGER, 'stranger'], [OTHER_OWNER, 'other-owner'], [OTHER_EXEC, 'other-exec'], [PENDING, 'pending'], [EX_EXEC, 'ex-exec'], [TRUSTEE, 'trustee'], [OTHER_PRO, 'other-pro']])
    must(psql(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', '${email}@example.test', now()) on conflict do nothing;`), 'user');
  // DISPLAY NAMES. Riley and the two professionals have one. BEN2's "name" is an address — which must
  // never be shown as a name — and the executor has none at all.
  for (const [id, email, name] of [[OWNER, 'owner', 'Dana Pilot'], [RILEY, 'riley', 'Riley Pilot'], [BEN2, 'ben2', 'ben2@example.test'], [PRO, 'pro', 'Avery Accountant'], [PRO2, 'pro2', 'Blake Solicitor'], [EXEC, 'executor', null], [STRANGER, 'stranger', 'Sam Stranger'], [PENDING, 'pending', 'Pat Pending'], [OTHER_PRO, 'other-pro', 'Casey Counsel']])
    must(psql(`insert into public.profiles (id, email, full_name) values ('${id}', '${email}@example.test', ${lit(name)}) on conflict (id) do update set full_name = excluded.full_name;`), 'profile');
  must(psql(`insert into public.estates (id, owner_id, name) values ('${ESTATE}', '${OWNER}', 'Oak Grove Estate'), ('${ESTATE2}', '${OTHER_OWNER}', 'Birch Lane Estate');
    insert into public.document_type (value, display_name) values ('insurance', 'Insurance') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('low', 'Low'), ('medium', 'Medium'), ('high', 'High'), ('restricted', 'Restricted'), ('sealed', 'Sealed') on conflict do nothing;
    insert into public.document_subtype (subtype, parent_doc_type, display_name) values ('insurance_policy', 'insurance', 'Insurance policy') on conflict do nothing;
    insert into public.estate_asset_category (value, display_name) values ('bankAccount', 'Bank account'), ('physicalValuable', 'Physical valuable') on conflict do nothing;
    insert into public.estate_asset_subtype (subtype, parent_category, display_name, is_active) values ('savingsAccount', 'bankAccount', 'Savings account', true), ('jewellery', 'physicalValuable', 'Jewellery', true), ('retiredKind', 'bankAccount', 'Retired kind', false) on conflict do nothing;`), 'estates and synthetic catalogs');
  say(`bootstrap applied: ${phases.length} phases + 0064–0069, 0071, 0072`);

  // ══ P · applying 0073 ══
  say('\n── P · 0073 applies twice from nothing, and nothing exists before it ──');
  const firstRow = (sql) => { const r = run(null, sql); if (!r.ok) throw new Error(`runbook query failed: ${r.err}`); return (r.rows[0] ?? []).join('|'); };
  const pre = firstRow(runbookSql('preflight-0073')).split('|');
  check(pre[0] === '0' && pre[1] === '0' && pre[2] === 'read committed', `the runbook preflight, before applying: nothing missing, nothing applied, read committed (${pre.slice(0, 3).join(' | ')})`);
  const before = [`select public.submit_asset_lead('${ESTATE}', 'x')`, `select public.list_asset_leads('${ESTATE}')`, `select public.list_asset_lead_assignees('${ESTATE}')`, verifySql(NO_LEAD), recoverSql(NO_LEAD)].map((sql) => run(EXEC, sql));
  check(before.every((r) => !r.ok && /does not exist/.test(r.err)), 'before 0073: submit, list, assignees, verify and start-recovery all get "does not exist"');
  const sql0073 = readFileSync(M0073, 'utf8');
  must(exec(['-1'], sql0073), '0073, as one transaction');
  const fingerprint = () => q(`select md5(string_agg(p.proname || pg_get_functiondef(p.oid) || coalesce(p.proacl::text, ''), '|' order by p.proname, p.oid)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and (p.proname like '%asset_lead%' or p.proname like 'asset_leads%' or p.proname = 'start_asset_recovery')`);
  const fp1 = fingerprint();
  must(exec(['-1'], sql0073), '0073 a second time');
  check(fingerprint() === fp1, 'applying 0073 twice leaves every routine and its privileges identical');
  const POSTCHECK_EXPECTED = '16|3|3|0|0|10|0|0|6|0';
  const post = firstRow(runbookSql('postcheck-0073'));
  check(post === POSTCHECK_EXPECTED, `the runbook postcheck gives exactly the documented line (${post})`);

  // From here on, an exception IS a finding: a broken rule can make a list a refusal, and reading a
  // field of a refusal throws. That is a FAILED verification (exit 1), not an inability to verify (exit 2).
  try {
  // ══ V · who sees what ══
  say('\n── V · who sees which lead, and which keys ──');
  reset();
  const L1 = submit(RILEY, 'Dana mentioned an account at a credit union', 'Harbor Credit Union');
  check(isId(L1), `a beneficiary can report a lead (${isId(L1) ? 'id returned' : L1})`);
  const L2 = submit(BEN2, 'A storage unit on Mill Road');
  const L3 = submit(PRO2, 'An old brokerage statement');
  const L4 = submit(EXEC, 'A safe deposit key was found');
  check([L2, L3, L4].every(isId), 'a second beneficiary, a professional and the executor can each report a lead');
  check(q(`select string_agg(submitter_role, ',' order by submitted_at) from public.asset_leads`) === 'beneficiary,beneficiary,professional,executor', 'each lead records the capacity it was reported in');

  // positive controls first
  const exList = list(EXEC);
  check(exList.viewer === 'executor' && exList.leads.length === 4, `POSITIVE CONTROL: the executor sees all four leads (${exList.viewer}, ${exList.leads?.length})`);
  check(exList.leads.map((l) => l.id).join() === [L4, L3, L2, L1].join(), 'newest first');
  const rl = list(RILEY);
  check(rl.viewer === 'submitter' && rl.leads.length === 1 && rl.leads[0].id === L1, 'Riley sees exactly her own lead');
  const SUBMITTER_KEYS = ['id', 'institution_hint', 'relation', 'status', 'submitted_at', 'submitted_by_me', 'summary'];
  const PRO_KEYS = [...SUBMITTER_KEYS, 'assigned', 'evidence', 'evidence_count', 'submitter_role'].sort();
  const EXEC_KEYS = [...PRO_KEYS, 'asset_id', 'assignee', 'recovery', 'submitter_name'].sort();
  const keys = (o) => Object.keys(o).sort().join();
  check(keys(rl.leads[0]) === SUBMITTER_KEYS.join(), `★ Riley's copy has ONLY the submitter keys — submitter_role, assigned, evidence, asset_id and recovery are ABSENT, not null (${keys(rl.leads[0])})`);
  check(rl.leads[0].status === 'reported' && rl.leads[0].submitted_by_me === true && rl.leads[0].relation === 'submitter' && rl.leads[0].summary === 'Dana mentioned an account at a credit union' && rl.leads[0].institution_hint === 'Harbor Credit Union', 'and says: reported, hers, with her own words');
  check(keys(exList.leads[3]) === EXEC_KEYS.join(), `the executor's copy has the full key set (${keys(exList.leads[3])})`);
  check(exList.leads[3].submitter_role === 'beneficiary' && exList.leads[3].submitted_by_me === false && exList.leads[3].asset_id === null && exList.leads[3].recovery === null && Array.isArray(exList.leads[3].evidence), 'and tells the executor the capacity it was reported in, nothing verified, no recovery');
  check(exList.leads[3].submitter_name === 'Riley Pilot' && exList.leads[1].submitter_name === 'Blake Solicitor', '★ the executor is given the reporter\'s DISPLAY NAME');
  check(exList.leads[2].submitter_name === null && exList.leads[0].submitter_name === null, '★ a reporter whose only "name" is an address, and one with no name at all, are given as null — never an address');
  check(!JSON.stringify(exList).includes(RILEY) && !JSON.stringify(exList).includes(BEN2) && !/example\.test|@/.test(JSON.stringify(exList)), '★ the executor\'s payload contains no reporter user id and no address anywhere');
  check(exList.leads.every((l) => l.assignee === null && l.assigned === false && l.evidence_count === 0), 'nothing is assigned yet: assignee null, assigned false, evidence_count 0');
  check(exList.leads[0].submitted_by_me === true && exList.leads[0].relation === 'executor', 'the executor\'s own report is marked as theirs and still read as executor');
  const tr = list(TRUSTEE);
  check(tr.viewer === 'executor' && tr.leads.length === 4, 'a trustee has the same capacity as an executor');

  const p0 = list(PRO);
  check(p0.viewer === 'professional' && p0.leads.length === 0, 'a professional with nothing assigned gets an empty list, not a refusal');
  const p2 = list(PRO2);
  check(p2.leads.length === 1 && p2.leads[0].id === L3 && p2.leads[0].relation === 'submitter' && keys(p2.leads[0]) === SUBMITTER_KEYS.join(), 'a professional who reported a lead sees it as its submitter, with the submitter keys only');
  check(assign(EXEC, L1, PRO) === 'assigned', 'the executor assigns Riley\'s lead to a professional');
  const p1 = list(PRO);
  check(p1.leads.length === 1 && p1.leads[0].id === L1 && p1.leads[0].relation === 'assigned_professional', '★ the assigned professional now sees that one lead, and no other');
  check(keys(p1.leads[0]) === PRO_KEYS.join(), `★ their copy has the working keys but NOT submitter_name, assignee, asset_id or recovery (${keys(p1.leads[0])})`);
  check(p1.leads[0].submitter_role === 'beneficiary' && !/Riley/.test(JSON.stringify(p1)) && !JSON.stringify(p1).includes(RILEY), '★ the assigned professional is told the capacity it was reported in — no name, no id');
  const exAssigned = leadOf(EXEC, L1).assignee;
  check(exAssigned && Object.keys(exAssigned).sort().join() === 'name,user_id' && exAssigned.user_id === PRO && exAssigned.name === 'Avery Accountant', 'the executor sees who it is assigned to: { user_id, name } and nothing else');
  check(list(PRO2).leads.every((l) => l.id !== L1), 'the other professional still does not see it');
  check(JSON.stringify(list(RILEY).leads.map((l) => keys(l))) === JSON.stringify([SUBMITTER_KEYS.join()]), 'Riley\'s copy is unchanged by the assignment — she is not told it was assigned');
  check(list(BEN2).leads.length === 1 && list(BEN2).leads[0].id === L2, 'the other beneficiary sees only their own');

  // refusals
  const stranger = list(STRANGER), unknown = list(STRANGER, NO_ESTATE), owner = list(OWNER), pending = list(PENDING), exExec = list(EX_EXEC), otherExec = list(OTHER_EXEC);
  check(stranger === 'refused:not_estate_participant', `an unrelated account is refused (${stranger})`);
  check(unknown === stranger, '★ and gets the SAME refusal for an estate that does not exist');
  check(owner === stranger, `★ the estate's OWNER has no capacity here and gets that same refusal (${owner})`);
  check(pending === stranger && exExec === stranger && otherExec === stranger, 'so do a pending member, someone whose designation was revoked, and another estate\'s executor');
  const sqlstate = (uid, sql) => { const r = exec(['-tA'], `select set_config('app.uid', '${uid}', false); set role authenticated; \\set VERBOSITY verbose\n${sql};`); return (/ERROR:\s+(\w{5}):/.exec(r.stderr || '') ?? [])[1] ?? 'none'; };
  check(sqlstate(STRANGER, `select public.list_asset_leads('${ESTATE}')`) === '42501' && sqlstate(OWNER, `select public.submit_asset_lead('${ESTATE}', 'x')`) === '42501', 'those refusals are SQLSTATE 42501');
  check(submit(STRANGER) === 'refused:not_estate_participant' && submit(OWNER) === 'refused:not_estate_participant' && submit(PENDING) === 'refused:not_estate_participant', 'none of them can report a lead either');
  check(list(OTHER_EXEC, ESTATE2).leads.length === 0 && list(STRANGER, ESTATE2).leads.length === 0, 'and the other estate\'s people see none of this estate\'s leads in their own estate');

  // a professional removed from the estate loses an assignment
  must(psql(`update public.estate_memberships set status = 'revoked' where estate_id = '${ESTATE}' and user_id = '${PRO}';`), 'revoke pro');
  check(list(PRO) === 'refused:not_estate_participant', 'a professional whose membership is revoked is refused, assignment or not');
  must(psql(`update public.estate_memberships set status = 'approved', role = 'beneficiary' where estate_id = '${ESTATE}' and user_id = '${PRO}';`), 'pro becomes a beneficiary');
  check(list(PRO).leads.length === 0, '★ and if that person is now a beneficiary, the old assignment shows them nothing');
  must(psql(`update public.estate_memberships set role = 'professional_delegate' where estate_id = '${ESTATE}' and user_id = '${PRO}';`), 'restore pro');

  // ══ A · actions and their refusals ══
  say('\n── A · who may act, in which state ──');
  const NF = 'refused:lead_not_found', WS = 'refused:lead_wrong_state', NP = 'refused:not_permitted';
  check(investigate(STRANGER, L1) === NF && investigate(OWNER, L1) === NF && investigate(BEN2, L1) === NF && investigate(PRO2, L1) === NF && investigate(EXEC, NO_LEAD) === NF && investigate(OTHER_EXEC, L1) === NF,
    '★ a lead the caller cannot see and a lead that does not exist give the same lead_not_found — to a stranger, the owner, another beneficiary, an unassigned professional, another estate\'s executor');
  check(investigate(RILEY, L1) === NP && dismiss(PRO, L1) === NP && dismiss(RILEY, L1) === NP && assign(PRO, L1, PRO2) === NP && verify(PRO, L1) === NP && recover(PRO, L1) === NP, 'a visible lead the caller may not act on is refused as not permitted (submitter; assigned professional for assign, dismiss, confirm, recovery)');
  check(sqlstate(RILEY, `select public.dismiss_asset_lead('${L1}')`) === '42501' && sqlstate(STRANGER, `select public.dismiss_asset_lead('${L1}')`) === 'P0001', 'not-permitted is 42501; not-found is P0001');
  check(attach(EXEC, L1, DOC_EXEC) === WS && verify(EXEC, L1) === WS && recover(EXEC, L1) === WS, 'before investigation starts: no evidence, no verification, no recovery (lead_wrong_state)');
  check(investigate(PRO, L1) === 'investigating' && investigate(EXEC, L1) === WS && investigate(PRO, L1) === WS, '★ the ASSIGNED PROFESSIONAL starts the investigation, once');
  check(investigate(PRO2, L2) === NF && investigate(EXEC, L2) === 'investigating', 'an unassigned professional cannot start one (not found); the executor can');
  check(leadOf(RILEY, L1).status === 'investigating' && keys(leadOf(RILEY, L1)) === SUBMITTER_KEYS.join(), 'Riley sees her lead is being investigated — and still only the submitter keys');
  check(verify(EXEC, L1) === 'refused:evidence_required', 'verification without evidence is refused');
  check(attach(EXEC, L1, DOC_OWNER_ONLY) === 'refused:document_not_available' && attach(EXEC, L1, DOC_SHARED) === 'refused:document_not_available', '★ the executor cannot attach a document of the estate they are not allowed to see');
  check(attach(EXEC, L1, DOC_EXEC_FOREIGN) === 'refused:document_not_available', '★ nor a document they uploaded themselves in ANOTHER estate');
  check(attach(EXEC, L1, DOC_FOREIGN) === 'refused:document_not_available' && attach(EXEC, L1, D(999)) === 'refused:document_not_available' && attach(OTHER_EXEC, L1, DOC_FOREIGN) === NF, 'nor another estate\'s document, nor one that does not exist — the same answer');
  check(attach(EXEC, L1, DOC_EXEC) === 'attached' && attach(EXEC, L1, DOC_EXEC) === 'already_attached', 'the executor attaches a document they uploaded; attaching it again changes nothing');
  check(attach(PRO, L1, DOC_SHARED) === 'attached' && attach(PRO, L1, DOC_PRO) === 'attached', 'the assigned professional attaches a document shared with them and one they uploaded');
  check(attach(PRO2, L1, DOC_PRO) === NF && attach(RILEY, L1, DOC_EXEC) === NP, 'an unassigned professional cannot (not found); the submitter cannot (not permitted)');
  const exL1 = leadOf(EXEC, L1), prL1 = leadOf(PRO, L1);
  check(exL1.evidence_count === 3 && prL1.evidence_count === 3, 'both working copies say there are three evidence documents');
  check(exL1.evidence.length === 1 && exL1.evidence[0].doc_id === DOC_EXEC && exL1.evidence[0].title === 'Credit union statement', '★ the executor\'s list names ONLY the one document they may see');
  check(prL1.evidence.map((e) => e.doc_id).sort().join() === [DOC_PRO, DOC_SHARED].sort().join() && prL1.evidence.find((e) => e.doc_id === DOC_SHARED).title === 'Shared policy', '★ the professional\'s list names only the two they may see — not the executor\'s');
  check(exL1.evidence.every((e) => Object.keys(e).sort().join() === 'doc_id,title' && e.title !== null), 'every listed entry is { doc_id, title } with a title');
  check(detach(PRO, L1, DOC_PRO) === 'detached' && detach(PRO, L1, DOC_PRO) === 'not_attached' && detach(RILEY, L1, DOC_EXEC) === NP, 'evidence can be detached by those who may attach it');
  check(assign(EXEC, L1, RILEY) === 'refused:not_a_professional_of_estate' && assign(EXEC, L1, STRANGER) === 'refused:not_a_professional_of_estate' && assign(EXEC, L1, EXEC) === 'refused:not_a_professional_of_estate', 'a lead can be assigned only to an approved professional of the estate');
  check(assign(EXEC, L1, null) === 'unassigned' && list(PRO).leads.length === 0 && attach(PRO, L1, DOC_PRO) === NF, 'unassigning removes the lead from the professional entirely');
  check(assign(EXEC, L1, PRO) === 'assigned', 're-assigned');
  // evidence cap
  { const ids = Array.from({ length: 21 }, (_, i) => D(100 + i));
    must(psql(ids.map((id, i) => docRow(id, `Cap ${i}`, EXEC, { kind: 'claim-evidence' })).join('\n')), 'cap documents');
    const have = Number(q(`select count(*) from public.asset_lead_evidence where lead_id = '${L1}'`));
    const answers = ids.map((id) => attach(EXEC, L1, id));
    check(answers.filter((a) => a === 'attached').length === 20 - have && answers.filter((a) => a === 'refused:too_much_evidence').length === 21 - (20 - have), `a lead holds at most twenty evidence documents (${have} + ${answers.filter((a) => a === 'attached').length} attached, then refused)`); }
  // validation at submit
  check(submit(RILEY, '   ') === 'refused:summary_required' && submit(RILEY, 'x'.repeat(501)) === 'refused:summary_too_long' && submit(RILEY, 'ok', 'h'.repeat(201)) === 'refused:institution_hint_too_long', 'an empty summary, a summary over 500 and a hint over 200 are refused by name');
  check(isId(submit(RILEY, 'x'.repeat(500), 'h'.repeat(200))), 'exactly 500 and exactly 200 are accepted');

  // ══ T · totals ══
  say('\n── T · a lead contributes nothing to any total ──');
  reset();
  const t0 = totals();
  check(totals() === t0 && /bankAccount/.test(t0) && /100000/.test(t0), 'POSITIVE CONTROL: the totals capture is stable when nothing changes, and really contains the owner\'s existing asset (its category and its value)');
  const part = (t, n) => t.split('\n§\n')[n];
  check(/bankAccount/.test(part(t0, 0)) && /bankAccount/.test(part(t0, 2)) && /bankAccount/.test(part(t0, 4)) && !/bankAccount/.test(part(t0, 3)), 'POSITIVE CONTROL: the owner, a beneficiary with a category-summary inventory grant and a professional with a full-detail one are each shown the inventory category; the executor is shown none of it');
  // ── THE ACCEPTANCE SEQUENCE, with the asset count and the complete totals captured at every step ──
  const fromLeads = () => q(`select count(*) from public.estate_assets where estate_id = '${ESTATE}' and created_by <> '${OWNER}'`);
  const step = (n, what) => say(`  step ${n} · ${what} · assets from leads ${fromLeads()} · estate assets ${assetCount()} · totals ${totals() === t0 ? 'identical to the start' : (typeof t1 === 'string' && totals() === t1 ? 'identical to after-confirm' : 'CHANGED')}`);
  let t1;
  const T1 = submit(RILEY, 'Dana mentioned an account at a credit union', 'Harbor Credit Union');
  step(1, 'Riley reports the lead');
  check(isId(T1) && fromLeads() === '0' && totals() === t0, '★ 1 · reported with no document: 0 assets from leads, every total byte-identical');
  check(assign(EXEC, T1, PRO) === 'assigned' && totals() === t0, '★ 2 · assigned to professional 1: byte-identical');
  step(2, 'assigned to professional 1');
  check(investigate(PRO, T1) === 'investigating' && totals() === t0, '★ 3 · professional 1 starts the investigation: byte-identical');
  step(3, 'professional 1 investigates');
  check(attach(EXEC, T1, DOC_EXEC) === 'attached' && attach(PRO, T1, DOC_SHARED) === 'attached' && fromLeads() === '0' && totals() === t0, '★ 4 · evidence attached (one by the executor, one by the professional): still 0, byte-identical');
  check(recover(EXEC, T1) === WS && q(`select count(*) from public.asset_recoveries`) === '0', 'a lead that is still being investigated has no recovery to start');
  step(4, 'evidence attached');
  // E · assignment grants the lead and nothing in the Vault
  const proLead = leadOf(PRO, T1);
  check(proLead.evidence_count === 2 && proLead.evidence.length === 1 && proLead.evidence[0].doc_id === DOC_SHARED, '★ E · the assigned professional is told there are 2 evidence documents and is shown only the one they could already see');
  check(as(PRO, `select count(*) from public.documents where id = '${DOC_EXEC}'`) === '0' && as(PRO, `select count(*) from public.documents where id = '${DOC_SHARED}'`) === '1', '★ E · through the documents read path the professional still cannot see the executor\'s evidence document (and can see the one shared with them — positive control)');
  check(as(PRO, `select public.can_access_document('${DOC_EXEC}')`) === 'f' && as(PRO, `select count(*) from public.authorize_document_file_open('${DOC_EXEC}')`) === 'refused:file_not_available', '★ E · nor does the document rule admit them, nor can they authorize an open of it');
  check(attach(PRO, T1, DOC_EXEC2) === 'refused:document_not_available', 'and they cannot attach a document they may not see');
  const exLead = leadOf(EXEC, T1);
  check(exLead.evidence_count === 2 && exLead.evidence.length === 1 && exLead.evidence[0].doc_id === DOC_EXEC, 'the executor likewise: count 2, list only their own');
  const T2 = submit(BEN2, 'A second report'); investigate(EXEC, T2); attach(EXEC, T2, DOC_EXEC2);
  check(dismiss(EXEC, T2) === 'dismissed' && totals() === t0, '★ another lead investigated, given evidence and dismissed: byte-identical');
  check(assign(EXEC, T2, PRO) === WS && recover(EXEC, T2) === WS, 'a dismissed lead cannot be assigned and has no recovery');
  // 5 · who may NOT confirm
  check(verify(PRO, T1) === NP && fullError(PRO, verifySql(T1)).startsWith('42501:'), '★ 5 · professional 1 tries to confirm: refused, 42501');
  must(psql(member(ESTATE, EX_EXEC, 'beneficiary')), 'the revoked designee is also a beneficiary');
  const EXL = submit(EX_EXEC, 'reported by someone whose designation was revoked'); investigate(EXEC, EXL); attach(EXEC, EXL, DOC_EXEC2);
  check(verify(EX_EXEC, EXL) === NP && fullError(EX_EXEC, verifySql(EXL)).startsWith('42501:') && verify(EX_EXEC, T1) === NF, '★ 5 · a person whose designation was REVOKED cannot confirm: 42501 on a lead they can see, and the non-disclosing not-found on one they cannot');
  check(verify(OWNER, T1) === NF && verify(STRANGER, T1) === NF && verify(RILEY, T1) === NP && fullError(RILEY, verifySql(T1)).startsWith('42501:'), '★ 5 · the owner and a stranger are refused (not found); the reporter is refused (42501)');
  check(fromLeads() === '0' && totals() === t0, 'none of those attempts created anything');
  step(5, 'refused confirmations');
  // 6 · the executor confirms
  const assetId = verify(EXEC, T1);
  check(isId(assetId), `★ 6 · the executor confirms and an asset id comes back (${isId(assetId) ? 'id' : assetId})`);
  t1 = totals();
  check(fromLeads() === '1' && assetCount() === '2:350000' && t1 !== t0, `★ 6 · exactly ONE asset from leads; the estate goes 1 → 2 assets and 100000 → 350000 cents (${assetCount()})`);
  check(part(t1, 0) !== part(t0, 0) && /Credit union savings/.test(part(t1, 0)) && part(t1, 3) === part(t0, 3), 'the owner\'s view gains the new asset; the executor\'s discovery view is still empty');
  const ownerItems = (t) => JSON.parse(part(t, 0)).items ?? [];
  check(ownerItems(t1).length === ownerItems(t0).length + 1 && JSON.stringify(ownerItems(t1).filter((i) => i.id !== assetId)) === JSON.stringify(ownerItems(t0)), '★ 6 · the totals changed by EXACTLY that asset: the owner\'s item list is the old list plus this one, everything else unchanged');
  say(`  note the sealed new asset in a survivor's view — beneficiary changed: ${part(t1, 2) !== part(t0, 2)}, professional changed: ${part(t1, 4) !== part(t0, 4)}, professional sees its label: ${/Credit union savings/.test(part(t1, 4))}`);
  step(6, 'executor confirms');
  const row = q(`select estate_id || '|' || created_by || '|' || category || '|' || subtype || '|' || label || '|' || sensitivity || '|' || verification_status || '|' || approximate_value_cents || '|' || currency || '|' || institution_name from public.estate_assets where id = '${assetId}'`);
  check(row === `${ESTATE}|${EXEC}|bankAccount|savingsAccount|Credit union savings|sealed|verified|250000|USD|Harbor Credit Union`, `the asset is in this estate, created by the executor, category from the catalog, sealed, verified (${row.split('|').slice(2).join(' | ')})`);
  check(q(`select count(*) from public.estate_asset_documents where asset_id = '${assetId}'`) === '2', 'both evidence documents are linked to the asset');
  check(leadOf(EXEC, T1).status === 'verified' && leadOf(EXEC, T1).asset_id === assetId, 'the executor\'s lead says verified and names the asset');
  check(leadOf(RILEY, T1).status === 'verified' && keys(leadOf(RILEY, T1)) === SUBMITTER_KEYS.join() && !JSON.stringify(list(RILEY)).includes(assetId), '★ Riley sees "verified" — and no asset id anywhere in her payload');
  check(!JSON.stringify(list(PRO)).includes(assetId) && leadOf(PRO, T1).status === 'verified', 'the assigned professional sees verified, and no asset id');
  check(as(EXEC, `select count(*) from public.estate_assets`) === '0', 'the executor still cannot read the assets table (RLS shows them nothing)');
  // 7 · confirming again
  const rowAll = () => q(`select md5(string_agg(a::text, '|' order by a.id)) from public.estate_assets a where a.estate_id = '${ESTATE}'`);
  const rowsBefore = rowAll(), auditsBefore = q(`select count(*) from public.audit_logs`);
  const again = verify(EXEC, T1, { subtype: 'jewellery', category: 'physicalValuable', label: 'Something else entirely', cents: 999999, cur: 'EUR', inst: 'Elsewhere' });
  check(again === assetId && fromLeads() === '1' && assetCount() === '2:350000' && totals() === t1 && rowAll() === rowsBefore && q(`select count(*) from public.audit_logs`) === auditsBefore, '★ 7 · the executor confirms AGAIN with different details: the SAME id, still one asset, every row, total and audit count unchanged');
  check(verify(TRUSTEE, T1) === assetId && verify(EXEC, T1, { label: '   ', subtype: 'nope' }) === assetId, '★ 7 · another active executor, and a call with invalid details, get the same id too');
  check(verify(PRO, T1) === NP && verify(OWNER, T1) === NF && verify(RILEY, T1) === NP && verify(EX_EXEC, T1) === NF, 'an already-confirmed lead still answers nobody else');
  step(7, 'executor confirms again');
  check(dismiss(EXEC, T1) === WS && attach(EXEC, T1, DOC_EXEC2) === WS && investigate(EXEC, T1) === WS, 'a verified lead cannot be dismissed, given evidence or re-opened');
  // 8 · recovery
  const r1 = recover(EXEC, T1);
  check(r1.result === 'started' && isId(r1.id) && Object.keys(r1).sort().join() === 'id,result', '★ 8 · the executor starts a recovery: { id, result: started } and nothing else');
  check(totals() === t1 && fromLeads() === '1' && assetCount() === '2:350000' && rowAll() === rowsBefore, '★ 8 · the recovery references the existing asset: asset count, every asset row and every total byte-identical to after-confirm');
  check(q(`select asset_id from public.asset_recoveries where id = '${r1.id}'`) === assetId, 'and it points at that asset');
  const r2 = recover(EXEC, T1);
  check(r2.result === 'already_started' && r2.id === r1.id && q(`select count(*) from public.asset_recoveries`) === '1' && totals() === t1, '★ 8 · asking again answers already_started with the same id; one row; totals unchanged');
  step(8, 'recovery started');
  const rec = leadOf(EXEC, T1).recovery;
  check(rec && Object.keys(rec).sort().join() === 'id,started_at,status' && rec.id === r1.id && rec.status === 'open', 'the executor\'s lead shows the recovery as { id, status, started_at } and nothing else');
  check(keys(leadOf(RILEY, T1)) === SUBMITTER_KEYS.join() && keys(leadOf(PRO, T1)) === PRO_KEYS.join(), 'neither Riley nor the professional is told about the recovery');
  check(recover(PRO, T1) === NP && recover(RILEY, T1) === NP && recover(STRANGER, T1) === NF, 'only the executor can start a recovery');
  // 9 · reassignment ends the former professional's access
  check(leadOf(PRO, T1) !== null, 'POSITIVE CONTROL: before reassignment professional 1 still sees the lead');
  check(assign(EXEC, T1, PRO2) === 'assigned', '★ 9 · the executor reassigns the lead to professional 2');
  check(list(PRO).leads.every((l) => l.id !== T1) && leadOf(PRO2, T1)?.relation === 'assigned_professional' && leadOf(EXEC, T1).assignee.name === 'Blake Solicitor', '★ 9 · professional 1\'s list no longer has it; professional 2\'s does; the executor sees the new assignee');
  const leadIdCalls = (id) => [`select public.start_asset_lead_investigation('${id}')`, `select public.assign_asset_lead('${id}', null)`, `select public.attach_asset_lead_evidence('${id}', '${DOC_SHARED}')`, `select public.detach_asset_lead_evidence('${id}', '${DOC_SHARED}')`, verifySql(id), `select public.dismiss_asset_lead('${id}')`, recoverSql(id)];
  const NOT_FOUND = 'P0001: lead_not_found';
  const sameAsMissing = (uid, id) => { const real = leadIdCalls(id).map((sql) => fullError(uid, sql)), missing = leadIdCalls(NO_LEAD).map((sql) => fullError(uid, sql)); return real.length === 7 && real.every((e, i) => e === missing[i] && e === NOT_FOUND); };
  check(sameAsMissing(PRO, T1), '★ 9 · every lead-id routine (investigate, assign, attach, detach, confirm, dismiss, recovery) now answers professional 1 with the byte-identical code and text of a lead that does not exist');
  check(totals() === t1 && fromLeads() === '1', 'and reassignment moved no total');
  step(9, 'reassigned to professional 2');
  check(assign(EXEC, T1, null) === 'unassigned' && sameAsMissing(PRO2, T1) && list(PRO2).leads.every((l) => l.id !== T1), '★ H · unassigning does the same to professional 2, at once');
  // I · an unrelated account
  check(sameAsMissing(STRANGER, T1) && sameAsMissing(OWNER, T1) && sameAsMissing(OTHER_EXEC, T1) && sameAsMissing(BEN2, T1), '★ I · an unrelated account, the owner, another estate\'s executor and another beneficiary: every lead-id routine is byte-identical for this lead and a nonexistent one');
  const listErr = (uid, estate) => [fullError(uid, `select public.list_asset_leads('${estate}')`), fullError(uid, `select public.list_asset_lead_assignees('${estate}')`), fullError(uid, `select public.submit_asset_lead('${estate}', 'x')`)];
  check(JSON.stringify(listErr(STRANGER, ESTATE)) === JSON.stringify(listErr(STRANGER, NO_ESTATE)) && listErr(STRANGER, ESTATE).every((e) => e === '42501: not_estate_participant') && JSON.stringify(listErr(OWNER, ESTATE)) === JSON.stringify(listErr(STRANGER, NO_ESTATE)), '★ I · list, assignees and report are 42501 with byte-identical text for a real and a nonexistent estate');
  // C · assignees
  const ass = assignees(EXEC);
  const flat = (x) => Object.keys(x).join() + '|' + (x.professionals ?? []).map((p) => `${Object.keys(p).sort().join()}:${p.user_id}:${p.name}`).join(';');
  check(flat(ass) === `professionals|name,user_id:${PRO}:Avery Accountant;name,user_id:${PRO2}:Blake Solicitor`, `★ C · the executor's assignee list is exactly the estate's two approved professionals, by name (${JSON.stringify(ass).slice(0, 120)})`);
  check(!/@|example\.test/.test(JSON.stringify(ass)) && assignees(TRUSTEE).professionals.length === 2, 'no address in it; a trustee gets the same');
  check([PRO, RILEY, OWNER, STRANGER, EX_EXEC].every((u) => assignees(u) === 'refused:not_estate_participant') && fullError(PRO, `select public.list_asset_lead_assignees('${ESTATE}')`) === '42501: not_estate_participant', '★ C · a professional, a beneficiary, the owner, a stranger and a revoked designee are all refused, 42501');
  check(flat(assignees(OTHER_EXEC, ESTATE2)) === `professionals|name,user_id:${OTHER_PRO}:Casey Counsel`, 'another estate\'s executor sees only their own estate\'s one professional');
  must(psql(`update public.estate_memberships set status = 'revoked' where estate_id = '${ESTATE}' and user_id = '${PRO2}'; update public.profiles set full_name = 'avery@example.test' where id = '${PRO}';`), 'one professional revoked, the other\'s name becomes an address');
  check(flat(assignees(EXEC)) === `professionals|name,user_id:${PRO}:null`, '★ C · a revoked professional is not offered, and a "name" that is an address is null');
  must(psql(`update public.estate_memberships set status = 'approved' where estate_id = '${ESTATE}' and user_id = '${PRO2}'; update public.profiles set full_name = 'Avery Accountant' where id = '${PRO}';`), 'restore');
  check(recover(EXEC, T2) === WS, 'a dismissed lead has no recovery');
  // asset validation mirrors create_estate_asset
  const T3 = submit(RILEY, 'Third'); investigate(EXEC, T3); attach(EXEC, T3, DOC_EXEC);
  const bad = [[{ label: '   ' }, 'label_required'], [{ label: 'x'.repeat(201) }, 'label_too_long'], [{ subtype: 'nope' }, 'unknown_subtype'], [{ subtype: 'retiredKind' }, 'inactive_subtype'],
    [{ cents: -1 }, 'invalid_value'], [{ cur: 'usdollars' }, 'invalid_currency'], [{ category: 'physicalValuable' }, 'category_mismatch']];
  check(bad.every(([over, want]) => verify(EXEC, T3, over) === `refused:${want}`) && assetCount() === '2:350000', `each bad asset field is refused with create_estate_asset's own sentinel and creates nothing (${bad.map((b) => b[1]).join(', ')})`);
  check(isId(verify(EXEC, T3, { category: null, cents: null, inst: null })) && assetCount() === '3:350000', 'the category may be omitted (it is derived), and a value is optional');
  // audit
  check(audits('asset_lead.submitted') === 4 && audits('asset_lead.verified') === 2 && audits('asset_recovery.started') === 1 && audits('asset_lead.dismissed') === 1 && audits('asset_lead.investigation_started') === 4 && audits('asset_lead.evidence_attached') === 5 && audits('asset_lead.assigned') === 2 && audits('asset_lead.unassigned') === 1, 'every mutation wrote its audit event, exactly once — a repeated confirmation and a repeated recovery wrote none');
  check(q(`select metadata->>'as' from public.audit_logs where action = 'asset_lead.investigation_started' order by created_at limit 1`) === 'assigned_professional', 'the investigation\'s audit says it was started by the assigned professional');
  check(q(`select count(*) from public.audit_logs where metadata::text ilike '%credit union%' or metadata::text like '%250000%' or metadata::text ilike '%Dana%'`) === '0', '★ no audit row contains what was reported, the label, or the value');
  check(q(`select count(*) from public.audit_logs where metadata::text ilike '%Riley%' or metadata::text like '%@%'`) === '0', 'nor a reporter\'s name or any address');
  check(q(`select count(*) from public.audit_logs where action = 'estate_asset.created' and metadata->>'via' = 'verify_asset_lead'`) === '2', 'the asset\'s creation is audited as coming from a verified lead');

  // cap
  reset();
  for (let i = 0; i < 20; i++) submit(RILEY, `lead ${i}`);
  check(submit(RILEY, 'the twenty-first') === 'refused:too_many_leads' && isId(submit(BEN2, 'someone else')), 'a person with twenty open leads cannot report another; someone else still can');
  must(psql(`update public.asset_leads set status = 'dismissed', dismissed_by = '${EXEC}', dismissed_at = now() where id = (select id from public.asset_leads where submitted_by = '${RILEY}' limit 1);`), 'close one');
  check(isId(submit(RILEY, 'room again')), 'once one is closed there is room again');

  // ══ C · no client door ══
  say('\n── C · no client can reach the tables or the internal routines ──');
  reset(); const C1 = submit(RILEY, 'for the privilege checks'); investigate(EXEC, C1); attach(EXEC, C1, DOC_EXEC);
  const denied = (r) => !r.ok && /permission denied/.test(r.err);
  for (const [who, pre] of [['a signed-in executor', ''], ['a signed-in submitter', ''], ['anon', 'set role anon;'], ['the service role', 'set role service_role;']]) {
    const uid = who.includes('submitter') ? RILEY : EXEC;
    const tries = [`select count(*) from public.asset_leads`, `select count(*) from public.asset_lead_evidence`, `select count(*) from public.asset_recoveries`,
      `update public.asset_leads set status = 'verified'`, `insert into public.asset_lead_evidence (lead_id, doc_id, attached_by) values ('${C1}', '${DOC_EXEC2}', '${uid}')`,
      `insert into public.asset_recoveries (estate_id, asset_id, lead_id, opened_by) values ('${ESTATE}', gen_random_uuid(), '${C1}', '${uid}')`, `delete from public.asset_leads`,
      `select public.asset_lead_role('${ESTATE}', '${RILEY}')`, `select public.asset_leads_open('${ESTATE}')`, `select public.asset_leads_take_lock('${ESTATE}')`,
      `select public.asset_lead_relation('executor', '${RILEY}', null, '${uid}')`, `select public.asset_lead_person_name('${RILEY}')`, `select * from public.asset_lead_for_action('${C1}', array['submitter'], array['investigating'])`].map((sql) => run(uid, sql, pre));
    check(tries.every(denied), `${who}: permission denied on all three tables (read and write) and on all six internal routines${tries.every(denied) ? '' : ' — NOT denied: ' + tries.map((t, i) => (denied(t) ? null : i)).filter((x) => x != null).join(',')}`);
  }
  const anonCalls = [`select public.submit_asset_lead('${ESTATE}', 'x')`, `select public.list_asset_leads('${ESTATE}')`, `select public.list_asset_lead_assignees('${ESTATE}')`, verifySql(C1), recoverSql(C1), `select public.dismiss_asset_lead('${C1}')`].map((sql) => run(EXEC, sql, 'set role anon;'));
  const svcCalls = [`select public.submit_asset_lead('${ESTATE}', 'x')`, `select public.list_asset_leads('${ESTATE}')`, `select public.list_asset_lead_assignees('${ESTATE}')`, verifySql(C1), recoverSql(C1)].map((sql) => run(EXEC, sql, 'set role service_role;'));
  check(anonCalls.every(denied) && svcCalls.every(denied), 'anon and the service role cannot call the public routines either: a signed-in person is the only caller');
  check(q(`select count(*) from public.asset_leads where status = 'investigating'`) === '1' && q(`select count(*) from public.asset_recoveries`) === '0', 'and none of those attempts changed anything');
  check(q(`select count(*) from pg_policies where schemaname = 'public' and tablename in ('asset_leads', 'asset_lead_evidence', 'asset_recoveries')`) === '0' && q(`select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname in ('asset_leads', 'asset_lead_evidence', 'asset_recoveries') and c.relrowsecurity`) === '3', 'the three tables have row security on and no policy at all');
  // serializable is refused
  const ser = run(EXEC, `select public.dismiss_asset_lead('${C1}')`, 'begin isolation level serializable;');
  check(!ser.ok && /asset_leads_isolation_unsupported/.test(ser.err) && q(`select status from public.asset_leads where id = '${C1}'`) === 'investigating', 'a transaction that is not READ COMMITTED is refused and changes nothing');

  // ══ R · not released ══
  say('\n── R · nothing works before release ──');
  reset({ released: false });
  check(submit(RILEY) === 'refused:leads_not_open' && submit(EXEC) === 'refused:leads_not_open' && list(EXEC) === 'refused:leads_not_open' && list(RILEY) === 'refused:leads_not_open', 'before release: a participant cannot report or list (leads_not_open)');
  check(assignees(EXEC) === 'refused:leads_not_open', 'nor can the executor list assignees');
  check(submit(STRANGER) === 'refused:not_estate_participant' && list(OWNER) === 'refused:not_estate_participant' && assignees(STRANGER) === 'refused:not_estate_participant', '★ and an outsider is told nothing about whether the estate is released');
  for (const state of ['death_verification_pending', 'death_verified', 'owner_notification_dispatched', 'challenge_window', 'challenge_halted']) {
    must(psql(`delete from public.estate_lifecycle where estate_id = '${ESTATE}'; insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', '${state}');`), state);
    check(submit(RILEY) === 'refused:leads_not_open' && list(EXEC) === 'refused:leads_not_open', `in ${state}: still not open`);
  }
  // a lead that exists while the estate stops being released (inserted directly) cannot be acted on
  must(psql(`insert into public.asset_leads (id, estate_id, submitted_by, submitter_role, summary, status) values ('0c730000-0000-4000-8000-000000000001', '${ESTATE}', '${RILEY}', 'beneficiary', 'pre-existing', 'investigating');
             insert into public.asset_lead_evidence (lead_id, doc_id, attached_by) values ('0c730000-0000-4000-8000-000000000001', '${DOC_EXEC}', '${EXEC}');`), 'direct lead');
  const PRE = '0c730000-0000-4000-8000-000000000001';
  check([verify(EXEC, PRE), dismiss(EXEC, PRE), attach(EXEC, PRE, DOC_EXEC2), assign(EXEC, PRE, PRO), detach(EXEC, PRE, DOC_EXEC)].every((x) => x === 'refused:leads_not_open') && assetCount() === '1:100000', 'while the estate is not released, an existing lead cannot be verified, dismissed, given evidence or assigned');
  must(psql(`delete from public.estate_lifecycle where estate_id = '${ESTATE}'; insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'released');`), 'release');
  check(isId(verify(EXEC, PRE)), 'POSITIVE CONTROL: the same call succeeds once the estate is released');

  // ══ X · two connections ══
  say('\n── X · two connections ──');
  const seed = () => { reset(); const id = submit(RILEY, 'raced'); investigate(EXEC, id); attach(EXEC, id, DOC_EXEC); return id; };
  {
    const id = seed();
    const r = await race(EXEC, verifySql(id), TRUSTEE, verifySql(id));
    check(r.waited && isId(r.a) && r.b === r.a && assetCount() === '2:350000' && audits('asset_lead.verified') === 1, `★ two confirmations of one lead at once: the second WAITS and returns the SAME asset id; exactly one new asset, one audit event (${assetCount()})`);
    const rr = await race(EXEC, recoverSql(id), TRUSTEE, recoverSql(id));
    const A = JSON.parse(rr.a), B = JSON.parse(rr.b);
    check(rr.waited && A.result === 'started' && B.result === 'already_started' && A.id === B.id && q(`select count(*) from public.asset_recoveries`) === '1', '★ two recoveries of one asset: the second waits and answers already_started with the same id; one row');
  }
  {
    const id = seed();
    const r = await race(EXEC, verifySql(id), TRUSTEE, `select public.dismiss_asset_lead('${id}')`);
    check(r.waited && isId(r.a) && /lead_wrong_state/.test(r.b) && q(`select status from public.asset_leads where id = '${id}'`) === 'verified', 'verification first, dismissal second: the dismissal waits and is refused; the lead stays verified');
  }
  {
    const id = seed();
    const r = await race(TRUSTEE, `select public.dismiss_asset_lead('${id}')`, EXEC, verifySql(id));
    check(r.waited && r.a === 'dismissed' && /lead_wrong_state/.test(r.b) && assetCount() === '1:100000', '★ dismissal first, verification second: the verification waits, is refused, and NO asset is created');
  }
  {
    const id = seed(); assign(EXEC, id, PRO);
    const r = await race(EXEC, `select public.assign_asset_lead('${id}', null)`, PRO, `select public.attach_asset_lead_evidence('${id}', '${DOC_PRO}')`);
    check(r.waited && r.a === 'unassigned' && /lead_not_found/.test(r.b) && q(`select count(*) from public.asset_lead_evidence where lead_id = '${id}'`) === '1', '★ unassignment first, the professional\'s attach second: it waits and then the lead no longer exists for them');
  }

  {
    reset();
    const A = await new Session().init(EXEC), B = await new Session().init(RILEY);
    await A.run('begin'); await A.run(`select public.submit_asset_lead('${ESTATE}', 'holds the estate lock')`);
    let done = false; const pb = B.start(`select public.submit_asset_lead('${ESTATE}', 'reported while being removed')`).then((v) => { done = true; return v; });
    await sleep(1500); const waited = !done;
    must(psql(`update public.estate_memberships set status = 'revoked' where estate_id = '${ESTATE}' and user_id = '${RILEY}';`), 'Riley is removed while her report waits');
    await A.run('commit'); const b = await pb; A.end(); B.end();
    check(waited && /not_estate_participant/.test(b) && q(`select count(*) from public.asset_leads where submitted_by = '${RILEY}'`) === '0', '★ a report that was waiting while its author was removed from the estate is refused when it proceeds — participation is asked again under the lock');
  }
  {
    reset(); const id = submit(RILEY, 'raced'); assign(EXEC, id, PRO);
    const r = await race(EXEC, `select public.assign_asset_lead('${id}', '${PRO2}')`, PRO, `select public.start_asset_lead_investigation('${id}')`);
    check(r.waited && r.a === 'assigned' && /lead_not_found/.test(r.b) && q(`select status from public.asset_leads where id = '${id}'`) === 'reported', '★ reassignment first, the former professional\'s investigation second: it waits, then the lead no longer exists for them and nothing changed');
  }

  // ══ P2 · rollback and re-apply ══
  say('\n── P2 · rollback and re-apply, from the runbook ──');
  reset(); const K = submit(RILEY, 'kept'); investigate(EXEC, K); attach(EXEC, K, DOC_EXEC); const KA = verify(EXEC, K);
  const tBefore = totals();
  must(exec(['-1'], runbookSql('rollback-0073')), 'runbook rollback');
  check(q(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and (p.proname like '%asset_lead%' or p.proname like 'asset_leads%' or p.proname = 'start_asset_recovery')`) === '0' && q(`select coalesce(to_regclass('public.asset_leads')::text, '') || coalesce(to_regclass('public.asset_lead_evidence')::text, '') || coalesce(to_regclass('public.asset_recoveries')::text, '')`) === '', 'the runbook rollback removes all sixteen routines and all three tables');
  check(q(`select count(*) from public.estate_assets where id = '${KA}'`) === '1' && totals().split('\n§\n').slice(0, 6).join() === tBefore.split('\n§\n').slice(0, 6).join(), '★ and leaves every estate asset — including one that came from a lead — and every total exactly as it was');
  must(exec(['-1'], sql0073), 're-apply after rollback');
  check(firstRow(runbookSql('postcheck-0073')) === POSTCHECK_EXPECTED && fingerprint() === fp1, 're-applying gives the same postcheck line and the same routines');
  check(isId(submit(RILEY, 'after re-apply')), 'and the feature works again');

  } catch (e) { check(false, `the verification could not continue: ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`); }

  say(`\n${failures === 0 ? '✓' : '✗'} ${checks} checks · ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error(`✗ CANNOT VERIFY — ${e.message}`);
  process.exitCode = 2;
} finally {
  rm();
}
