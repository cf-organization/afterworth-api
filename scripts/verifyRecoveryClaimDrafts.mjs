#!/usr/bin/env node
/**
 * RECOVERY CLAIM DRAFTS — local verification (migration 0075, as it behaves on a current database).
 * ════════════════════════════════════════════════════════════════════════════════════════════════
 * Builds a throwaway Postgres container by the repository's documented fresh install
 * (db/bootstrap/README.md): platform shim → db/bootstrap in numeric order → EVERY db/migrations/0061+
 * in numeric order. 0075 is therefore applied where it belongs — after 0073 and 0074, BEFORE 0076 and
 * 0082 — and everything below is measured with 0082's review helper installed: a document can be
 * added to a draft only if the executor can open it through the Vault NOW. Having uploaded it is not
 * enough (0073's own-upload case, which 0075's header still describes, was removed by 0082).
 *
 * It seeds SYNTHETIC people (fixed uuids, example.test addresses — nobody real), releases the estate
 * the way the 0073 verifier does (an `estate_lifecycle` row in state 'released'), and walks a lead to a
 * recovery through 0073's REAL routines before proving what docs/recovery-claim-drafts.md says about
 * the draft: the one gate and its one refusal, the version rule, one draft per recovery under two
 * connections, a title only for a file the caller can read now, a co-executor's attachment that
 * survives every save it is not explicitly removed by — and can only be removed by someone who can
 * read it — added_by_me, an audit row with no text, the estate-level list and its refusal, pure reads,
 * and that no inventory total moves.
 *
 * ★ BOTH SIDES OF THE ADD RULE. Every document used positively is one the executor can open through
 *   the Vault (the owner's live file-view approval on a full-detail grant). The executor's own
 *   claim-evidence upload — which the Vault refuses, asked INDEPENDENTLY of the draft routines — is
 *   absent from the options, and adding it is refused with evidence_not_usable, the draft unchanged.
 *
 * ★ auth.uid() READS A SESSION SETTING — verification-only. Every call is its own psql connection,
 *   so "a new session" here is a new connection with the same person's id; no JWT is minted.
 * ★ IT CANNOT BE POINTED AT A REAL DATABASE. No --database-url, no project ref, no .env read; it talks
 *   only to the container it created (named aw-b4-…), through `docker exec`, and removes it in `finally`.
 * ★ EXITS 2 WITHOUT DOCKER. A runner that cannot execute this fails rather than passing.
 * ★ POSITIVE CONTROLS FIRST: a served read and a usable document are proven before any refusal,
 *   null or absence is believed.
 *
 * Usage: node scripts/verifyRecoveryClaimDrafts.mjs [--keep] [--migration <alternative 0075>] [--mutants [--shard k/n] [--only <text>]]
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
/** The documented order: every migration from 0061, by number. */
const ORDER = MIGS.filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) >= 61).sort();
const find = (prefix) => { const f = MIGS.find((m) => m.startsWith(prefix)); if (!f) throw new Error(`migration ${prefix}* not found`); return join(ROOT, 'db/migrations', f); };
const migArg = process.argv.indexOf('--migration');
const M0075 = migArg >= 0 && process.argv[migArg + 1] ? resolve(process.argv[migArg + 1]) : find('0075_');
const say = (m) => console.log(m);
const RUNBOOK = join(ROOT, 'docs/recovery-claim-drafts.md');
const runbookSql = (marker) => { const m = [...readFileSync(RUNBOOK, 'utf8').matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]).filter((b) => b.startsWith(`-- ${marker}`)); if (m.length !== 1) throw new Error(`runbook block "${marker}" found ${m.length} times`); return m[0]; };

const GATE = "if r.id is null or public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor' then\n    raise exception 'recovery_not_found' using errcode = 'P0001';\n  end if;\n\n  if p_lock then";
const RECHECK = "    if r.id is null or public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor' then\n      raise exception 'recovery_not_found' using errcode = 'P0001';\n    end if;\n  end if;";
const OPEN = "  if not public.asset_leads_open(r.estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n  return r;";
const GET_USABLE = "public.asset_lead_can_review_document(e.doc_id, r.estate_id, v_uid) as usable";
const OPT_RULE = "       and public.asset_lead_can_review_document(d.id, r.estate_id, v_uid)));";
const ADD_RULE = "              where not public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)) then\n    raise exception 'evidence_not_usable'";
const REMOVE_RULE = "              where not (sel.doc_id = any (v_existing))\n                 or not public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)) then\n    raise exception 'evidence_not_removable'";
const VERSION = "  if (dr.id is null and p_expected_version is not null)\n     or (dr.id is not null and p_expected_version is distinct from dr.version) then";
const DELETE = "  delete from public.asset_recovery_claim_draft_evidence e\n   where e.draft_id = dr.id and e.doc_id = any (v_remove);";
const INSERT_TAIL = "  select dr.id, sel.doc_id, v_uid from unnest(v_add) as sel(doc_id)\n  on conflict (draft_id, doc_id) do nothing;";
const AUDIT_META = "jsonb_build_object('recovery_id', r.id, 'draft_id', dr.id, 'version', dr.version, 'result', v_result,\n                       'added', v_added, 'removed', v_removed,\n                       'preserved', cardinality(v_existing) - v_removed)";
const DRAFT_SELECT = "  select * into dr from public.asset_recovery_claim_drafts where recovery_id = r.id for update;";
const COUNT_BLOCK = "  -- ONLY NOW the size of the result. Every requested addition and removal has been authorized above, so\n  -- the limit can never answer for a request that is refused on its authorization: what an unauthorized\n  -- request is told does not depend on how many documents are attached.\n  if (select count(*) from (select unnest(v_existing) union select unnest(v_add)) as after_change(doc_id)\n       where not (after_change.doc_id = any (v_remove))) > 20 then\n    raise exception 'too_much_evidence' using errcode = 'P0001';\n  end if;\n";
const COUNT = "  if (select count(*) from (select unnest(v_existing) union select unnest(v_add)) as after_change(doc_id)\n       where not (after_change.doc_id = any (v_remove))) > 20 then";
const ITEM_OK = "then jsonb_build_object('doc_id', x.doc_id, 'title', x.title, 'usable', true, 'added_by_me', x.added_by_me)";
const ITEM_NO = "else jsonb_build_object('doc_id', null, 'title', null, 'usable', false, 'added_by_me', x.added_by_me) end";
const LIST_GATE = "  if public.asset_lead_role(p_estate_id, v_uid) is distinct from 'executor' then\n    raise exception 'not_estate_participant' using errcode = '42501';";
const LIST_OPEN = "  if not public.asset_leads_open(p_estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n  return jsonb_build_object('recoveries', (";
const R = (a, b) => (s) => s.replace(a, b);

// ── --mutants: each deliberately broken copy of 0075 must make this same verification FAIL (exit 1) ──
if (process.argv.includes('--mutants')) {
  const src = readFileSync(find('0075_'), 'utf8');
  const MUTANTS = [
    // ── the gate (one recovery) ──
    ['the gate admits a trustee', R(GATE, GATE.replace("public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'", "not (public.asset_lead_role(r.estate_id, v_uid) = 'executor' or public.is_estate_executor(r.estate_id, v_uid))"))],
    ['the gate admits a professional', R(GATE, GATE.replace("is distinct from 'executor'", "not in ('executor', 'professional')"))],
    ['the gate admits any participant with a role (beneficiary, professional)', R(GATE, GATE.replace("public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'", "public.asset_lead_role(r.estate_id, v_uid) is null"))],
    ['the gate admits the estate owner', R(GATE, GATE.replace("public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'", "(public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor' and not exists (select 1 from public.estates o where o.id = r.estate_id and o.owner_id = v_uid))"))],
    ['the gate is removed', R(GATE, GATE.replace("r.id is null or public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'", 'r.id is null'))],
    ['the gate counts a revoked executor', R(GATE, GATE.replace("public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'", "not exists (select 1 from public.estate_designations z where z.estate_id = r.estate_id and z.user_id = v_uid and z.designation_type = 'executor')"))],
    ['the gate accepts an executor of ANY estate', R(GATE, GATE.replace("public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'", "not exists (select 1 from public.estate_designations z where z.user_id = v_uid and z.designation_type = 'executor' and z.status = 'active')"))],
    ['a nonexistent recovery is told apart from one that is not yours', R(GATE, "if r.id is null then raise exception 'recovery_does_not_exist' using errcode = 'P0001'; end if;\n  " + GATE)],
    ['an outsider is told whether leads are open (open-check before the role)', R("  select * into r from public.asset_recoveries where id = p_recovery_id;\n  -- No such recovery", "  select * into r from public.asset_recoveries where id = p_recovery_id;\n  if r.id is not null and not public.asset_leads_open(r.estate_id) then raise exception 'leads_not_open' using errcode = 'P0001'; end if;\n  -- No such recovery")],
    ['leads being closed is not checked', R(OPEN, '  return r;')],
    ['the role is not asked again after the lock', R(RECHECK, '  end if;')],
    // ── titles, usability, added_by_me ──
    ['the title of an unusable document comes from can_access_document (the 0074 defect)', R(ITEM_NO, "else jsonb_build_object('doc_id', null, 'title', case when public.can_access_document(x.doc_id) then x.title end, 'usable', false, 'added_by_me', x.added_by_me) end")],
    ['usable comes from can_access_document', R(GET_USABLE, '(public.can_access_document(e.doc_id) or d.owner_id = v_uid) as usable')],
    ['every saved document is usable', R(GET_USABLE, 'true as usable')],
    ['usable is "I added it"', R(GET_USABLE, 'e.added_by = v_uid as usable')],
    ['an unusable item still carries its document id', R(ITEM_NO, ITEM_NO.replace("'doc_id', null,", "'doc_id', x.doc_id,"))],
    ['an unusable item still carries its title', R(ITEM_NO, ITEM_NO.replace("'title', null,", "'title', x.title,"))],
    ['an unusable item is left out of the draft', R("                 where e.draft_id = dr.id) x));", "                 where e.draft_id = dr.id) x where x.usable));")],
    ['added_by_me is true on every item', R("e.added_by = v_uid as added_by_me", 'true as added_by_me')],
    ['added_by_me means "I created the draft"', R("e.added_by = v_uid as added_by_me", 'dr.created_by = v_uid as added_by_me')],
    ['added_by_me is missing from unusable items', R(ITEM_NO, "else jsonb_build_object('doc_id', null, 'title', null, 'usable', false) end")],
    ['added_by_me on an unusable item reveals nothing — it is always false', R(ITEM_NO, ITEM_NO.replace("'added_by_me', x.added_by_me", "'added_by_me', false"))],
    ['options come from can_access_document', R(OPT_RULE, '       and (public.can_access_document(d.id) or d.owner_id = v_uid)));')],
    ['options list every document of the estate', R(OPT_RULE, '       ));')],
    ['options are ordered by doc id only', R('order by d.title, d.id)', 'order by d.id)')],
    // ── adding ──
    ['an add accepts a document the caller can only see the title of (can_access_document)', R(ADD_RULE, ADD_RULE.replace('where not public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)) then', "where not (public.can_access_document(sel.doc_id) or exists (select 1 from public.documents o where o.id = sel.doc_id and o.owner_id = v_uid and o.estate_id = r.estate_id))) then"))],
    ['an add accepts the caller\'s own upload (the exception 0082 removed, brought back for drafts)', R(ADD_RULE, ADD_RULE.replace('where not public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)) then', "where not (public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid) or exists (select 1 from public.documents o where o.id = sel.doc_id and o.estate_id = r.estate_id and o.owner_id = v_uid))) then"))],
    ['options offer the caller\'s own upload', R(OPT_RULE, '       and (public.asset_lead_can_review_document(d.id, r.estate_id, v_uid) or d.owner_id = v_uid)));')],
    ['an add accepts any document', R(ADD_RULE, ADD_RULE.replace('where not public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)) then', 'where false) then'))],
    ['an add accepts a document of another estate the caller can review', R(ADD_RULE, ADD_RULE.replace('public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)', 'public.asset_lead_can_review_document(sel.doc_id, (select d.estate_id from public.documents d where d.id = sel.doc_id), v_uid)'))],
    ['re-adding an attached document re-stamps who added it and when', R(INSERT_TAIL, "  select dr.id, sel.doc_id, v_uid from unnest(v_add) as sel(doc_id)\n  on conflict (draft_id, doc_id) do update set added_by = excluded.added_by, added_at = clock_timestamp();")],
    // ── removing ──
    ['implicit removal restored (the save replaces the selection)', R(DELETE, "  delete from public.asset_recovery_claim_draft_evidence e\n   where e.draft_id = dr.id and not (e.doc_id = any (v_add));")],
    ['a save silently drops documents the caller cannot review', R(DELETE, "  delete from public.asset_recovery_claim_draft_evidence e\n   where e.draft_id = dr.id and (e.doc_id = any (v_remove) or not public.asset_lead_can_review_document(e.doc_id, r.estate_id, v_uid));")],
    ['a named removal is ignored', R(DELETE, "  delete from public.asset_recovery_claim_draft_evidence e\n   where false;")],
    ['removal of a document the caller cannot review is allowed', R(REMOVE_RULE, REMOVE_RULE.replace("where not (sel.doc_id = any (v_existing))\n                 or not public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)) then", 'where not (sel.doc_id = any (v_existing))) then'))],
    ['removal of an unattached id is silently accepted', R(REMOVE_RULE, REMOVE_RULE.replace("where not (sel.doc_id = any (v_existing))\n                 or not public.asset_lead_can_review_document", 'where not public.asset_lead_can_review_document'))],
    ['removal of an unattached id is told apart', R(REMOVE_RULE, "              where not (sel.doc_id = any (v_existing))) then\n    raise exception 'evidence_not_attached' using errcode = 'P0001';\n  end if;\n  if exists (select 1 from unnest(v_remove) as sel(doc_id)\n" + REMOVE_RULE)],
    ['the same id in add and remove is not a conflict', R('  if v_add && v_remove then', '  if false then')],
    ['the count check is moved back before authorization', (s) => s.replace(COUNT_BLOCK, '').replace('  -- Ordered against any change to who may open a file in this estate (0072\'s own lock).\n  perform public.file_view_take_locks(r.estate_id);\n  -- One answer for "cannot review', COUNT_BLOCK + '  -- Ordered against any change to who may open a file in this estate (0072\'s own lock).\n  perform public.file_view_take_locks(r.estate_id);\n  -- One answer for "cannot review')],
    ['the count is consulted before the removal check', (s) => s.replace(COUNT_BLOCK, '').replace('  -- One answer for "not attached"', COUNT_BLOCK + '  -- One answer for "not attached"')],
    // NOT a mutant HERE: moving the count check after the write changes no database outcome — its raise aborts
    // the whole call, so the draft, attachments, version and audit row written earlier in that call are rolled
    // back, and "nothing changes" (checked byte for byte at the boundary) still holds. It was run, it survived
    // (exit 0), and it is recorded as EQUIVALENT for this verifier. The SOURCE order is pinned instead by
    // test/recoveryClaimDrafts.test.ts ("checks in the owner-decided order … nothing written before all
    // pass"), which this mutation fails.
    ['the evidence limit counts only what is added', R(COUNT, '  if cardinality(v_add) > 20 then')],
    ['the evidence limit ignores removals', R(COUNT, '  if (select count(*) from (select unnest(v_existing) union select unnest(v_add)) as after_change(doc_id)) > 20 then')],
    ['21 attachments are accepted', R(COUNT, COUNT.replace('> 20 then', '> 21 then'))],
    // NOT a mutant: keeping duplicates in v_add changes no outcome — the limit is computed with UNION, which
    // de-duplicates, and the insert's ON CONFLICT DO NOTHING absorbs the repeat (so the audit's `added` count,
    // taken from the insert's row count, is unchanged too). It was run, it survived, and it is recorded here
    // as an EQUIVALENT mutant rather than quietly removed. "15 distinct sent twice is 15" is still checked.
    // ── the draft ──
    ['the version is not checked', R(VERSION, '  if false then')],
    ['a first save may claim a version', R(VERSION, '  if (dr.id is not null and p_expected_version is distinct from dr.version) then')],
    ['the version is not bumped on save', R('set institution_name = v_inst, request_note = v_note, version = version + 1,', 'set institution_name = v_inst, request_note = v_note, version = version,')],
    ['a second draft is allowed (unique dropped, existing draft not looked up)', (s) => s.replace("  constraint asset_recovery_claim_drafts_recovery_key unique (recovery_id),\n", '').replace(DRAFT_SELECT, '  dr := null;')],
    ['the recovery is not locked (first saves race)', R("    perform public.asset_leads_take_lock(r.estate_id);\n    select * into r from public.asset_recoveries where id = p_recovery_id for update;", '    select * into r from public.asset_recoveries where id = p_recovery_id;')],
    ['the note is written to the audit log', R(AUDIT_META, AUDIT_META.replace("'preserved', cardinality(v_existing) - v_removed)", "'preserved', cardinality(v_existing) - v_removed, 'request_note', v_note)"))],
    ['the institution name is written to the audit log', R(AUDIT_META, AUDIT_META.replace("'preserved', cardinality(v_existing) - v_removed)", "'preserved', cardinality(v_existing) - v_removed, 'institution_name', v_inst)"))],
    ['the audit preserved count includes removed documents', R("'preserved', cardinality(v_existing) - v_removed)", "'preserved', cardinality(v_existing))")],
    ['the audit added count is what was sent, not what was new', R("'added', v_added,", "'added', cardinality(v_add),")],
    ['a save is not audited', R("  perform public.write_audit('asset_recovery.claim_draft_saved'", "  perform public.write_audit('asset_recovery.claim_draft_noted'")],
    ['text is not trimmed', (s) => s.replace("  v_inst      text := nullif(btrim(coalesce(p_institution_name, '')), '');\n  v_note      text := nullif(btrim(coalesce(p_request_note, '')), '');", "  v_inst      text := nullif(coalesce(p_institution_name, ''), '');\n  v_note      text := nullif(coalesce(p_request_note, ''), '');")],
    ['a 201-character institution is accepted (and truncated)', (s) => s.replace("  if v_inst is not null and char_length(v_inst) > 200 then\n    raise exception 'institution_name_too_long' using errcode = 'P0001';\n  end if;", '  v_inst := left(v_inst, 200);')],
    ['a 2001-character note is accepted (and truncated)', (s) => s.replace("  if v_note is not null and char_length(v_note) > 2000 then\n    raise exception 'request_note_too_long' using errcode = 'P0001';\n  end if;", '  v_note := left(v_note, 2000);')],
    // ── the one-recovery read ──
    ['the read exposes the asset value', R("      'institution_name', a.institution_name),\n    'next_action'", "      'institution_name', a.institution_name, 'approximate_value_cents', a.approximate_value_cents),\n    'next_action'")],
    ['the read exposes the asset sensitivity', R("      'institution_name', a.institution_name),\n    'next_action'", "      'institution_name', a.institution_name, 'sensitivity', a.sensitivity),\n    'next_action'")],
    ['next_action is always prepare_claim_draft', R("case when dr.id is null then 'prepare_claim_draft' else 'continue_claim_draft' end", "'prepare_claim_draft'")],
    ['updated_by_me is true for anyone', R("'updated_by_me', dr.updated_by = v_uid,", "'updated_by_me', true,")],
    ['the read writes an audit row', R("  r := public.asset_recovery_claim_door(p_recovery_id, false);\n  select * into a from public.estate_assets", "  r := public.asset_recovery_claim_door(p_recovery_id, false);\n  perform public.write_audit('asset_recovery.read', 'asset_recoveries', r.id, r.estate_id, '{}'::jsonb);\n  select * into a from public.estate_assets")],
    ['options record a file open', R("  r := public.asset_recovery_claim_door(p_recovery_id, false);\n  return jsonb_build_object('documents', (", "  r := public.asset_recovery_claim_door(p_recovery_id, false);\n  perform count(*) from public.documents d, lateral public.authorize_document_file_open(d.id) where d.estate_id = r.estate_id and public.asset_lead_can_review_document(d.id, r.estate_id, v_uid);\n  return jsonb_build_object('documents', (")],
    // ── the estate list ──
    ['the list gate admits any participant with a role', R(LIST_GATE, LIST_GATE.replace("is distinct from 'executor'", 'is null'))],
    ['the list gate admits a trustee', R(LIST_GATE, LIST_GATE.replace("public.asset_lead_role(p_estate_id, v_uid) is distinct from 'executor'", "not (public.asset_lead_role(p_estate_id, v_uid) = 'executor' or public.is_estate_executor(p_estate_id, v_uid))"))],
    ['the list gate admits the estate owner', R(LIST_GATE, LIST_GATE.replace("public.asset_lead_role(p_estate_id, v_uid) is distinct from 'executor'", "(public.asset_lead_role(p_estate_id, v_uid) is distinct from 'executor' and not exists (select 1 from public.estates o where o.id = p_estate_id and o.owner_id = v_uid))"))],
    ['the list gate is removed', R(LIST_GATE, "  if false then\n    raise exception 'not_estate_participant' using errcode = '42501';")],
    ['a nonexistent estate is told apart in the list', R(LIST_GATE, "  if not exists (select 1 from public.estates e where e.id = p_estate_id) then raise exception 'estate_not_found' using errcode = 'P0001'; end if;\n" + LIST_GATE)],
    ['the list does not check that leads are open', R(LIST_OPEN, "  return jsonb_build_object('recoveries', (")],
    ['the list includes every estate\'s recoveries', R('     where r.estate_id = p_estate_id));', '     ));')],
    ['the list is oldest first', R('order by r.started_at desc, r.id)', 'order by r.started_at, r.id)')],
    ['the list breaks ties by id descending', R('order by r.started_at desc, r.id)', 'order by r.started_at desc, r.id desc)')],
    ['the list says prepare_claim_draft for every recovery', R("then 'continue_claim_draft' else 'prepare_claim_draft' end)", "then 'prepare_claim_draft' else 'prepare_claim_draft' end)")],
    ['the list exposes the asset value', R("'asset', jsonb_build_object('label', a.label),", "'asset', jsonb_build_object('label', a.label, 'approximate_value_cents', a.approximate_value_cents),")],
    ['the list writes an audit row', R(LIST_OPEN, LIST_OPEN.replace("  return jsonb_build_object('recoveries', (", "  perform public.write_audit('asset_recovery.listed', 'estates', p_estate_id, p_estate_id, '{}'::jsonb);\n  return jsonb_build_object('recoveries', ("))],
    // ── who may call ──
    ['the internal door is callable by clients', R('revoke execute on function public.asset_recovery_claim_door(uuid, boolean) from public, anon, authenticated, service_role;', 'revoke execute on function public.asset_recovery_claim_door(uuid, boolean) from public, anon, service_role;')],
    ['anon may save', R('revoke execute on function public.save_recovery_claim_draft(uuid, integer, text, text, uuid[], uuid[]) from public, anon, service_role;', 'revoke execute on function public.save_recovery_claim_draft(uuid, integer, text, text, uuid[], uuid[]) from public, service_role;')],
    ['the server connection may read', R('revoke execute on function public.get_asset_recovery(uuid) from public, anon, service_role;', 'revoke execute on function public.get_asset_recovery(uuid) from public, anon;')],
    ['anon may list recoveries', R('revoke execute on function public.list_asset_recoveries(uuid) from public, anon, service_role;', 'revoke execute on function public.list_asset_recoveries(uuid) from public, service_role;')],
    ['signed-in people are not granted the options', R('grant  execute on function public.list_recovery_claim_evidence_options(uuid) to authenticated;', '')],
    ['signed-in people are not granted the recoveries list', R('grant  execute on function public.list_asset_recoveries(uuid) to authenticated;', '')],
    ['clients may read the drafts table', R('revoke all on table public.asset_recovery_claim_drafts from public, anon, authenticated, service_role;', 'revoke all on table public.asset_recovery_claim_drafts from public, anon, service_role;')],
    ['clients may write the evidence table', R('revoke all on table public.asset_recovery_claim_draft_evidence from public, anon, authenticated, service_role;', 'revoke all on table public.asset_recovery_claim_draft_evidence from public, anon, service_role;')],
    ['a status other than draft is storable', R("check (status in ('draft'))", "check (status in ('draft', 'submitted'))")],
  ];
  const shardArg = process.argv.indexOf('--shard');
  const [shardK, shardN] = shardArg >= 0 ? (process.argv[shardArg + 1] ?? '').split('/').map(Number) : [1, 1];
  if (!(Number.isInteger(shardK) && Number.isInteger(shardN) && shardN >= 1 && shardK >= 1 && shardK <= shardN)) { console.error('REFUSED — --shard expects k/n with 1 <= k <= n'); process.exit(2); }
  const onlyArg = process.argv.indexOf('--only');
  const only = onlyArg >= 0 ? (process.argv[onlyArg + 1] ?? '') : '';
  const SELECTED = MUTANTS.filter((m, i) => i % shardN === shardK - 1 && m[0].includes(only));
  if (SELECTED.length === 0) { console.error('REFUSED — no mutant selected'); process.exit(2); }
  const dir = mkdtempSync(join(tmpdir(), 'aw-b4-0075-mutants-'));
  let survived = 0, broken = 0;
  try {
    for (const [name, mutate] of SELECTED) {
      const out = mutate(src);
      if (out === src) { broken += 1; say(`  FAIL mutant did not apply: ${name}`); continue; }
      const p = join(dir, `mutant-${process.pid}.sql`); writeFileSync(p, out);
      const r = spawnSync(process.execPath, [SELF, '--migration', p], { encoding: 'utf8', timeout: 900_000 });   // a mutant that hangs is NOT counted as killed
      const failed = (r.stdout.match(/^  FAIL .*$/gm) ?? []);
      if (r.status === 1 && failed.length > 0) say(`  killed   ${name} — ${failed.length} check(s) failed, first: ${failed[0].trim().slice(5, 150)}`);
      else { survived += 1; say(`  SURVIVED ${name} (exit ${r.status})\n${(r.stderr || '').slice(0, 400)}`); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  say(`\nmutants: ${SELECTED.length}${shardN > 1 ? ` (shard ${shardK}/${shardN})` : ''} of ${MUTANTS.length} · killed ${SELECTED.length - survived - broken} · survived ${survived} · not applied ${broken}`);
  process.exit(survived + broken === 0 ? 0 : 1);
}

const CONTAINER = `aw-b4-claim-drafts-${process.pid}`;
const KEEP = process.argv.includes('--keep');
const rm = () => { if (!KEEP) spawnSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' }); };   // only the container this run created, by exact name
const exec = (args, input) => spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-v', 'ON_ERROR_STOP=1', '-q', ...args, '-f', '-'], { input, encoding: 'utf8' });
const psql = (sql) => exec([], sql);
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed: ${((r.stderr || '') + (r.stdout || '')).replace(/\s+/g, ' ').slice(0, 800)}`); };
const errOf = (r) => ((r.stderr || '').split('\n').find((l) => /ERROR:/.test(l)) ?? 'error').replace(/^.*ERROR:\s*/, '').trim();
const head = (uid, role) => (uid === undefined ? '' : `select set_config('app.uid', '${uid ?? ''}', false);\nset role ${role};`);
const run = (uid, sql, role = 'authenticated') => {
  const r = exec(['-tA', '-F', '\t'], `${head(uid, role)}\n\\echo <<R>>\n${sql.trim().replace(/;?$/, ';')}`);
  if (r.status !== 0) return { ok: false, err: errOf(r), rows: [] };
  const after = r.stdout.slice(r.stdout.indexOf('<<R>>') + 5);
  return { ok: true, err: '', rows: after.split('\n').filter((l) => l.length > 0).map((l) => l.split('\t')) };
};
/** The WHOLE error a caller receives (SQLSTATE, message, detail, hint, context) — what "byte-identical" is measured on. */
const fullError = (uid, sql, role = 'authenticated') => {
  const r = exec(['-tA', '-v', 'VERBOSITY=verbose'], `${head(uid, role)}\n${sql.trim().replace(/;?$/, ';')}`);
  return r.status === 0 ? 'NO ERROR' : (r.stderr || '').replace(/^psql:<stdin>:\d+: /gm, '').trim();
};
const q = (sql) => { const r = run(undefined, sql); if (!r.ok) throw new Error(`query failed: ${sql.slice(0, 160)}\n${r.err}`); return (r.rows.pop() ?? [''])[0]; };
const lit = (s) => (s == null ? 'null' : `'${String(s).replace(/'/g, "''")}'`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const as = (uid, sql) => { const r = run(uid, sql); return r.ok ? (r.rows[0]?.[0] ?? '') : `refused:${r.err}`; };
const real = (uid, sql, what) => { const v = as(uid, sql); if (String(v).startsWith('refused:')) throw new Error(`fixture step failed (${what}): ${v}`); return v; };

let failures = 0, checks = 0;
const check = (ok, what) => { checks += 1; if (!ok) failures += 1; say(`${ok ? '  ok  ' : '  FAIL'} ${what}`); };

// SYNTHETIC identities. Fixed, obviously fake; `example.test` is reserved and resolves nowhere.
const U = (n) => `0a750000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER = U(1), EXEC = U(2), EXEC2 = U(3), TRUSTEE = U(4), BEN = U(5), PRO = U(6), STRANGER = U(7), OTHER_OWNER = U(8), OTHER_EXEC = U(9);
const ESTATE = '0e750000-0000-4000-8000-000000000001', ESTATE2 = '0e750000-0000-4000-8000-000000000002';
const D = (n) => `0d750000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DOC_EXEC = D(1), DOC_G = D(2), DOC_V = D(3), DOC_TITLE = D(4), DOC_NEVER = D(5), DOC_FOREIGN = D(6), DOC_EXEC_FOREIGN = D(7), DOC_EXEC2 = D(8), DOC_FOREIGN_OPEN = D(9), DOC_B = D(10), DOC_SHARE = D(11), DOC_AONLY = D(12), DOC_XB = D(13), DOC_OWN_A = D(14), DOC_OWN_B = D(15);
const XA = Array.from({ length: 14 }, (_, i) => D(40 + i));   // fourteen more Vault documents only A can open, for the 20-document boundary
const TITLE = { [DOC_EXEC]: 'Harbor statement KXQ-1', [DOC_G]: 'Granted letter KXQ-2', [DOC_V]: 'Viewable deed KXQ-3', [DOC_TITLE]: 'Title-only policy KXQ-4', [DOC_NEVER]: 'Sealed will KXQ-5', [DOC_FOREIGN]: 'Other estate file KXQ-6', [DOC_EXEC_FOREIGN]: 'Own upload elsewhere KXQ-7', [DOC_EXEC2]: 'Second statement KXQ-8', [DOC_FOREIGN_OPEN]: 'Openable elsewhere KXQ-9', [DOC_B]: 'B-only letter KXQ-10', [DOC_SHARE]: 'Shared deed KXQ-11', [DOC_AONLY]: 'A-only note KXQ-12', [DOC_XB]: 'B-only second letter KXQ-13', [DOC_OWN_A]: 'A own claim upload KXQ-14', [DOC_OWN_B]: 'B own claim upload KXQ-15', ...Object.fromEntries(XA.map((d, i) => [d, `A extra ${i + 1} KXQ-A`])) };
const GRANT_G2 = '0b750000-0000-4000-8000-000000000007', GRANT_SA = '0b750000-0000-4000-8000-000000000005', GRANT_SB = '0b750000-0000-4000-8000-000000000006', GRANT_FO = '0b750000-0000-4000-8000-000000000004', GRANT_G = '0b750000-0000-4000-8000-000000000001', GRANT_V = '0b750000-0000-4000-8000-000000000002', GRANT_TITLE = '0b750000-0000-4000-8000-000000000003';
/** A full-detail document grant with the owner's live file-view approval: what makes the Vault open a file for someone (0072). */
const GR = (n) => `0b750000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const openFor = (doc, user, n) => `insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values ('${GR(n)}', '${ESTATE}', '${user}', 'beneficiary', '${doc}', null, 'full_detail', 'immediately', 'active', '${OWNER}');
    insert into public.document_file_view_approvals (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id) values ('${ESTATE}', '${doc}', '${user}', '${GR(n)}', 1, '${'9'.repeat(64)}', '${OWNER}');`;
const NO_RECOVERY = '0c750000-0000-4000-8000-000000000999', NO_ESTATE = '0e750000-0000-4000-8000-000000000999';
let REC, REC2;
/** The documents added only for the 20-document boundary; listed as a set where they appear, so the other expectations stay exact. */
const BOUNDARY = new Set([...XA, D(12), D(13)]);
const core = (docs) => (docs ?? []).map((d) => d.doc_id).filter((id) => !BOUNDARY.has(id));
const NAMED_DOCS = { DOC_EXEC, DOC_G, DOC_V, DOC_TITLE, DOC_NEVER, DOC_FOREIGN, DOC_EXEC_FOREIGN, DOC_EXEC2, DOC_FOREIGN_OPEN, DOC_B, DOC_SHARE, DOC_AONLY, DOC_XB, DOC_OWN_A, DOC_OWN_B };
const NAMES = { [OWNER]: 'OWNER', [EXEC]: 'EXEC', [EXEC2]: 'EXEC2', [ESTATE]: 'ESTATE', ...Object.fromEntries(Object.entries(NAMED_DOCS).map(([k, v]) => [v, k])), ...Object.fromEntries(XA.map((d, i) => [d, `XA${i + 1}`])) };
/** Measured output with every uuid replaced by a name (fixture) or a placeholder (generated): no id is printed. */
const redact = (s) => String(s).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (u) => NAMES[u] ? `<${NAMES[u]}>` : '<id>').replace(/\d{4}-\d{2}-\d{2}T[\d:.]+\+00:00/g, '<time>');
const isId = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v ?? '');

const getSql = (r) => `select public.get_asset_recovery(${r == null ? 'null' : lit(r)})`;
const optSql = (r) => `select public.list_recovery_claim_evidence_options(${r == null ? 'null' : lit(r)})`;
const uuidArray = (docs) => (docs == null ? 'null' : `array[${docs.map((d) => `'${d}'`).join(', ')}]::uuid[]`);
const saveSql = (r, v, inst, note, add = [], remove = []) => `select public.save_recovery_claim_draft(${r == null ? 'null' : lit(r)}, ${v == null ? 'null' : v}, ${lit(inst)}, ${lit(note)}, ${uuidArray(add)}, ${uuidArray(remove)})`;
const listSql = (estate) => `select public.list_asset_recoveries(${estate == null ? 'null' : lit(estate)})`;
const parse = (v) => { if (String(v).startsWith('refused:')) return { refused: v.slice(8) }; try { return { raw: v, ...JSON.parse(v) }; } catch { return { refused: `unparseable: ${v}` }; } };
const get = (uid, r) => parse(as(uid, getSql(r)));
const opts = (uid, r) => parse(as(uid, optSql(r)));
const save = (uid, r, v, inst, note, add = [], remove = []) => parse(as(uid, saveSql(r, v, inst, note, add, remove)));
const list = (uid, estate) => parse(as(uid, listSql(estate)));
const lastAuditText = () => q(`select metadata::text from public.audit_logs where action = 'asset_recovery.claim_draft_saved' order by id desc limit 1`);
const lastAudit = () => JSON.parse(lastAuditText());
const keys = (o) => Object.keys(o ?? {}).filter((k) => k !== 'raw').sort().join();
const counts = () => q(`select (select count(*) from public.asset_recovery_claim_drafts) || '/' || (select count(*) from public.asset_recovery_claim_draft_evidence) || '/' || (select count(*) from public.asset_recoveries) || '/' || (select count(*) from public.estate_assets)`);
const draftRow = () => q(`select md5(coalesce((select string_agg(d::text, ',' order by d.id) from public.asset_recovery_claim_drafts d), '') || coalesce((select string_agg(e::text, ',' order by e.draft_id, e.doc_id) from public.asset_recovery_claim_draft_evidence e), ''))`);
const opens = () => q(`select (select count(*) from public.document_file_open_attempts) || '/' || (select count(*) from public.audit_logs)`);

const docRow = (id, owner, { estate = ESTATE, sensitivity = 'low', kind = 'vault' } = {}) =>
  `insert into public.documents (id, estate_id, owner_id, doc_type, doc_subtype, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${id}', '${estate}', '${owner}', 'insurance', 'insurance_policy', ${lit(TITLE[id])}, 'estates/${estate}/${kind}/${id}.pdf', 'application/pdf', 1024, false, ${lit(sensitivity)});`;
const member = (estate, user, role) => `insert into public.estate_memberships (estate_id, user_id, role, status, approved_at) values ('${estate}', '${user}', '${role}', 'approved', now());`;
const designate = (estate, user, type = 'executor', by = OWNER) => `insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${estate}', '${user}', '${type}', 'active', '${by}');`;

class Session { constructor() { this.buf = ''; this.n = 0; this.w = new Map();
    this.p = spawn('docker', ['exec', '-i', CONTAINER, 'sh', '-c', 'psql -U postgres -X -q -At 2>&1']);
    this.p.stdout.on('data', (d) => { this.buf += d.toString(); for (const [k, v] of this.w) { const i = this.buf.indexOf(`<<DONE ${k}>>`); if (i >= 0) { this.w.delete(k); v.resolve(this.buf.slice(v.from, i).trim()); } } }); }
  start(sql) { const k = ++this.n; const from = this.buf.length; let res; const promise = new Promise((r) => (res = r)); this.w.set(k, { from, resolve: res });
    this.p.stdin.write(sql.trim().replace(/;?$/, ';') + `\n\\echo <<DONE ${k}>>\n`); return promise; }
  run(sql) { return this.start(sql); }
  async init(uid) { await this.run('\\set VERBOSITY terse'); await this.run(`select set_config('app.uid', '${uid}', false)`); await this.run('set role authenticated'); return this; }
  end() { this.p.stdin.end(); } }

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
  // ══ the documented fresh install, up to (not including) 0075 ══
  // Local stand-ins for what a hosted project supplies, applied where the other verifiers apply them: just before
  // 0073 (earlier they would trip 0063's own default-privilege guard). auth.users.raw_user_meta_data is read by
  // 0061's new-user trigger and is absent from the test shim's users table.
  const standIns = () => must(psql(`alter table auth.users add column if not exists raw_user_meta_data jsonb;
    alter table storage.objects add column if not exists metadata jsonb, add column if not exists created_at timestamptz default now();
    insert into storage.buckets (id, name) values ('documents', 'documents') on conflict do nothing;
    create or replace function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('app.uid', true), '')::uuid $fn$;
    alter role service_role bypassrls;
    -- ★ AS ON A HOSTED PROJECT: every new function and table in public is handed to the three API roles
    --   by default. 0075's own revokes are therefore what keeps a client out — and are what is tested.
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`), 'verification overrides');
  const applied = [];
  const applyInOrder = (files) => { for (const f of files) { if (f.startsWith('0073_')) standIns(); must(exec(['-1'], readFileSync(join(ROOT, 'db/migrations', f), 'utf8')), `migration ${f}`); applied.push(f.slice(0, 4)); } };
  const AT = ORDER.findIndex((f) => f.startsWith('0075_'));
  if (AT < 0) throw new Error('migration 0075_* not found in db/migrations');
  applyInOrder(ORDER.slice(0, AT));
  say(`fresh install so far: ${phases.length} bootstrap phases + ${applied.join(' ')} — 0075 is next`);
  check(['0072', '0073'].every((n) => applied.includes(n)) && applied.every((n) => n < '0075') && applied.length >= 10, `scan set: every migration below 0075 is applied first, 0072 and 0073 among them (${applied.length} migrations)`);

  const firstRow = (sql) => { const r = run(undefined, sql); if (!r.ok) throw new Error(`runbook query failed: ${r.err}`); return (r.rows[0] ?? []).join(' | '); };
  const fingerprint = () => q(`select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc) || coalesce(p.proacl::text, '-'), ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname not in ('asset_recovery_claim_door', 'get_asset_recovery', 'list_asset_recoveries', 'list_recovery_claim_evidence_options', 'save_recovery_claim_draft')`);
  const tablesFp = () => q(`select md5(coalesce(string_agg(c.oid::regclass::text || c.relkind::text || coalesce(c.relacl::text, '-') || c.relrowsecurity::text, ',' order by c.oid::regclass::text), '')) || ':' || (select count(*) from pg_policies) || ':' || (select count(*) from pg_trigger where not tgisinternal) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname not like 'asset_recovery_claim_draft%'`);

  // ══ P · applying 0075 ══
  say('\n── P · 0075 applies in its place (after 0073 and 0074, before 0076), adds its five routines and two tables, and changes nothing else ──');
  check(firstRow(runbookSql('preflight-0075')) === '0 | 0 | read committed', `the runbook preflight, before applying: ${firstRow(runbookSql('preflight-0075'))}`);
  check(/does not exist/.test(run(EXEC, getSql(NO_RECOVERY)).err) && /does not exist/.test(run(EXEC, listSql(ESTATE)).err), 'before 0075 the reads do not exist');
  const fpBefore = fingerprint(), tfpBefore = tablesFp();
  const sql0075 = readFileSync(M0075, 'utf8');
  must(exec(['-1'], sql0075), '0075 as one transaction');
  must(exec(['-1'], sql0075), '0075 a second time');
  const POST_EXPECTED = '2 | 2 | 0 | 0 | 1 | 5 | 4 | 0 | 0 | 1 | 0';
  check(firstRow(runbookSql('postcheck-0075')) === POST_EXPECTED, `the runbook postcheck answers as documented: ${firstRow(runbookSql('postcheck-0075'))}`);
  check(firstRow(runbookSql('preflight-0075')) === '0 | 7 | read committed', 'the preflight now reports 0075 as applied (five routines, two tables)');
  check(fingerprint() === fpBefore, 'every other routine — every 0073 routine, start_asset_recovery included — is byte-identical, privileges included');
  check(tablesFp() === tfpBefore, 'every other table, privilege, RLS setting, policy and trigger is unchanged');
  applied.push('0075');

  // ══ the rest of the documented order: everything after 0075, 0076 and 0082 among them ══
  applyInOrder(ORDER.slice(AT + 1));
  say(`fresh install complete: ${applied.join(' ')}`);
  const NEED = ['0072', '0073', '0075', '0076', '0082'];
  check(NEED.every((n) => applied.includes(n)) && NEED.every((n, i) => i === 0 || applied.indexOf(NEED[i - 1]) < applied.indexOf(n)) && applied.join() === [...applied].sort().join() && applied.length === ORDER.length,
    `★ the documented order: all ${ORDER.length} migrations from 0061 applied by number — ${NEED.join(' → ')}, so 0075 went in BEFORE 0076 and 0082`);
  const helperSrc = q(`select replace(p.prosrc, E'\\n', ' ') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'asset_lead_can_review_document'`);
  check(/file_open_resolve\(p_user, d\.id\)/.test(helperSrc) && !/claim-evidence|owner_id/.test(helperSrc) && q(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'asset_lead_can_review_document'`) === '1',
    'the ONE installed review helper — the one 0075\'s routines call — is 0082\'s: the Vault\'s resolver, and no own-upload case');
  check(firstRow(runbookSql('postcheck-0075')) === POST_EXPECTED, 'after the later migrations the runbook postcheck still answers as documented — nothing after 0075 changed its objects');
  // What "everything else" is on the complete database: the reference for the rollback at the end.
  const fpBuilt = fingerprint(), tfpBuilt = tablesFp();


  for (const [id, email, name] of [[OWNER, 'owner', 'Dana Pilot'], [EXEC, 'executor', 'Erin Executor'], [EXEC2, 'executor2', 'Ezra Executor'], [TRUSTEE, 'trustee', 'Tess Trustee'], [BEN, 'beneficiary', 'Riley Pilot'], [PRO, 'professional', 'Avery Accountant'], [STRANGER, 'stranger', 'Sam Stranger'], [OTHER_OWNER, 'other-owner', 'Olive Owner'], [OTHER_EXEC, 'other-executor', 'Omar Executor']]) {
    must(psql(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', '${email}@example.test', now()) on conflict do nothing;
      insert into public.profiles (id, email, full_name) values ('${id}', '${email}@example.test', ${lit(name)}) on conflict (id) do update set full_name = excluded.full_name;`), 'user');
  }
  must(psql(`insert into public.estates (id, owner_id, name) values ('${ESTATE}', '${OWNER}', 'Oak Grove Estate'), ('${ESTATE2}', '${OTHER_OWNER}', 'Birch Lane Estate');
    insert into public.document_type (value, display_name) values ('insurance', 'Insurance') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('low', 'Low'), ('medium', 'Medium'), ('high', 'High'), ('restricted', 'Restricted'), ('sealed', 'Sealed') on conflict do nothing;
    insert into public.document_subtype (subtype, parent_doc_type, display_name) values ('insurance_policy', 'insurance', 'Insurance policy') on conflict do nothing;
    insert into public.estate_asset_category (value, display_name) values ('bankAccount', 'Bank account') on conflict do nothing;
    insert into public.estate_asset_subtype (subtype, parent_category, display_name, is_active) values ('savingsAccount', 'bankAccount', 'Savings account', true) on conflict do nothing;
    ${member(ESTATE, BEN, 'beneficiary')} ${member(ESTATE, PRO, 'professional_delegate')}
    ${designate(ESTATE, EXEC)} ${designate(ESTATE, EXEC2)} ${designate(ESTATE, TRUSTEE, 'trustee')} ${designate(ESTATE2, OTHER_EXEC, 'executor', OTHER_OWNER)}
    -- EVERY document used positively below is the OWNER'S Vault document, opened for an executor by a grant and a
    -- live file-view approval (openFor, further down). Nothing positive rests on who uploaded a file.
    ${docRow(DOC_EXEC, OWNER)} ${docRow(DOC_EXEC2, OWNER)}
    ${docRow(DOC_G, OWNER)} ${docRow(DOC_V, OWNER)} ${docRow(DOC_TITLE, OWNER)} ${docRow(DOC_NEVER, OWNER, { sensitivity: 'sealed' })}
    ${docRow(DOC_B, OWNER)} ${docRow(DOC_SHARE, OWNER)} ${docRow(DOC_AONLY, OWNER)} ${docRow(DOC_XB, OWNER)}
    ${XA.map((d) => docRow(d, OWNER)).join(' ')}
    -- The NEGATIVE side: each executor's OWN upload in the estate's claim-evidence folder, with no grant and no
    -- approval. 0073's review helper accepted exactly this; 0082's does not, and the Vault never opened it.
    ${docRow(DOC_OWN_A, EXEC, { kind: 'claim-evidence' })} ${docRow(DOC_OWN_B, EXEC2, { kind: 'claim-evidence' })}
    ${docRow(DOC_FOREIGN, OTHER_OWNER, { estate: ESTATE2 })} ${docRow(DOC_EXEC_FOREIGN, EXEC, { estate: ESTATE2, kind: 'claim-evidence' })} ${docRow(DOC_FOREIGN_OPEN, OTHER_OWNER, { estate: ESTATE2 })}
    -- The executor can OPEN the files of DOC_G and DOC_V (full-detail document grants with the owner's live
    -- file-view approval, 0072). On DOC_TITLE they hold a full-detail grant and NO approval: the Vault shows
    -- them its real title, but they cannot read the file.
    insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values
      ('${GRANT_G}', '${ESTATE}', '${EXEC}', 'beneficiary', '${DOC_G}', null, 'full_detail', 'immediately', 'active', '${OWNER}'),
      ('${GRANT_V}', '${ESTATE}', '${EXEC}', 'beneficiary', '${DOC_V}', null, 'full_detail', 'immediately', 'active', '${OWNER}'),
      ('${GRANT_TITLE}', '${ESTATE}', '${EXEC}', 'beneficiary', '${DOC_TITLE}', null, 'full_detail', 'immediately', 'active', '${OWNER}');
    insert into public.access_grants (estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values
      ('${ESTATE}', '${BEN}', 'beneficiary', null, 'estate_inventory', 'category_summary', 'immediately', 'active', '${OWNER}'),
      ('${ESTATE}', '${PRO}', 'professional_delegate', null, 'estate_inventory', 'full_detail', 'immediately', 'active', '${OWNER}');
    insert into public.document_file_view_approvals (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id) values
      ('${ESTATE}', '${DOC_G}', '${EXEC}', '${GRANT_G}', 1, '${'a'.repeat(64)}', '${OWNER}'),
      ('${ESTATE}', '${DOC_V}', '${EXEC}', '${GRANT_V}', 1, '${'b'.repeat(64)}', '${OWNER}');
    -- Only A can open DOC_EXEC ("D_A"), DOC_EXEC2, DOC_AONLY and the fourteen boundary documents; only B can open
    -- DOC_B and DOC_XB.
    ${[DOC_EXEC, DOC_EXEC2, DOC_AONLY, ...XA].map((d, i) => openFor(d, EXEC, 100 + i)).join('\n    ')}
    ${[DOC_B, DOC_XB].map((d, i) => openFor(d, EXEC2, 200 + i)).join('\n    ')}
    -- BOTH executors can open DOC_SHARE.
    insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values
      ('${GRANT_SA}', '${ESTATE}', '${EXEC}', 'beneficiary', '${DOC_SHARE}', null, 'full_detail', 'immediately', 'active', '${OWNER}'),
      ('${GRANT_SB}', '${ESTATE}', '${EXEC2}', 'beneficiary', '${DOC_SHARE}', null, 'full_detail', 'immediately', 'active', '${OWNER}');
    insert into public.document_file_view_approvals (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id) values
      ('${ESTATE}', '${DOC_SHARE}', '${EXEC}', '${GRANT_SA}', 1, '${'e'.repeat(64)}', '${OWNER}'),
      ('${ESTATE}', '${DOC_SHARE}', '${EXEC2}', '${GRANT_SB}', 1, '${'f'.repeat(64)}', '${OWNER}');
    -- In ANOTHER estate the executor can open one file too (granted by that estate's owner): reviewable there, never here.
    insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values
      ('${GRANT_FO}', '${ESTATE2}', '${EXEC}', 'beneficiary', '${DOC_FOREIGN_OPEN}', null, 'full_detail', 'immediately', 'active', '${OTHER_OWNER}');
    insert into public.document_file_view_approvals (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id) values
      ('${ESTATE2}', '${DOC_FOREIGN_OPEN}', '${EXEC}', '${GRANT_FO}', 1, '${'c'.repeat(64)}', '${OTHER_OWNER}');
    insert into public.estate_assets (estate_id, created_by, category, subtype, label, sensitivity, approximate_value_cents, currency)
      values ('${ESTATE}', '${OWNER}', 'bankAccount', 'savingsAccount', 'Everyday savings', 'low', 100000, 'USD');
    -- RELEASED, the way the 0073 verifier releases an estate.
    insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'released'), ('${ESTATE2}', 'released');`), 'synthetic estates, people, documents, grants and approvals');


  try {
  // ══ setup · lead → asset → recovery, through 0073's real routines ══
  say('\n── setup · an executor confirms an asset from a lead, starts recovery twice, and reads it ──');
  const LEAD = real(BEN, `select public.submit_asset_lead('${ESTATE}', 'Dana mentioned a credit union account', 'Harbor Credit Union')`, 'beneficiary reports a lead');
  real(EXEC, `select public.start_asset_lead_investigation('${LEAD}')`, 'investigate');
  real(EXEC, `select public.attach_asset_lead_evidence('${LEAD}', '${DOC_EXEC}')`, 'attach');
  const ASSET = real(EXEC, `select public.verify_asset_lead('${LEAD}', 'bankAccount', 'savingsAccount', 'Harbor savings', array['${DOC_EXEC}']::uuid[], 'Harbor Credit Union', 4200000, 'USD')`, 'confirm the asset');
  const s1 = JSON.parse(real(EXEC, `select public.start_asset_recovery('${LEAD}')`, 'start recovery'));
  const s2 = JSON.parse(real(EXEC, `select public.start_asset_recovery('${LEAD}')`, 'start recovery again'));
  REC = s1.id;
  check(s1.result === 'started' && s2.result === 'already_started' && s2.id === REC && isId(REC) && q(`select count(*) from public.asset_recoveries`) === '1', 'start → "started"; start again → "already_started" with the SAME id; one recovery row');
  const g0 = get(EXEC, REC);
  say(`     measured setup: ${redact(g0.raw)}`);
  check(!g0.refused && keys(g0) === 'asset,draft,id,lead_id,next_action,started_at,status' && keys(g0.asset) === 'category,id,institution_name,label,subtype', `exactly the documented keys, top level and asset (${keys(g0)} / ${keys(g0.asset)})`);
  check(g0.id === REC && g0.status === 'open' && g0.lead_id === LEAD && g0.asset.id === ASSET && g0.asset.label === 'Harbor savings' && g0.asset.category === 'bankAccount' && g0.asset.subtype === 'savingsAccount' && g0.asset.institution_name === 'Harbor Credit Union', 'the recovery and the asset as the executor confirmed it');
  check(g0.next_action === 'prepare_claim_draft' && g0.draft === null && /"draft": null/.test(g0.raw), 'next_action prepare_claim_draft, draft null');
  check(!/4200000|sealed|sensitivity|approximate|value/.test(g0.raw), 'no value and no sensitivity anywhere in the answer');
  const l0 = list(EXEC, ESTATE);
  check(keys(l0) === 'recoveries' && l0.recoveries.length === 1 && keys(l0.recoveries[0]) === 'asset,id,next_action,started_at,status' && keys(l0.recoveries[0].asset) === 'label' && l0.recoveries[0].id === REC && l0.recoveries[0].asset.label === 'Harbor savings' && l0.recoveries[0].next_action === 'prepare_claim_draft' && l0.recoveries[0].status === 'open',
    'list_asset_recoveries: the one recovery, exactly {id, status, started_at, asset{label}, next_action}, prepare_claim_draft');

  // ══ positive controls for what the routines may say about documents ══
  const review = (doc, uid = EXEC) => q(`select public.asset_lead_can_review_document('${doc}', '${ESTATE}', '${uid}')`);
  const canSee = (doc, uid = EXEC) => as(uid, `select public.can_access_document('${doc}')`);
  check(review(DOC_EXEC) === 't' && review(DOC_G) === 't' && review(DOC_V) === 't' && review(DOC_SHARE) === 't' && review(DOC_TITLE) === 'f' && review(DOC_NEVER) === 'f' && review(DOC_FOREIGN) === 'f' && review(DOC_B) === 'f',
    'the fixture is what the checks assume — A (EXEC) can review DOC_EXEC, DOC_G, DOC_V and DOC_SHARE, and not DOC_TITLE, DOC_NEVER, another estate\'s, or the document only B can open');
  check(review(DOC_B, EXEC2) === 't' && review(DOC_SHARE, EXEC2) === 't' && review(DOC_EXEC, EXEC2) === 'f' && review(DOC_G, EXEC2) === 'f', '…and B (EXEC2) can review only DOC_B and the shared DOC_SHARE — never A\'s DOC_EXEC');
  check(canSee(DOC_TITLE) === 't' && canSee(DOC_NEVER) === 'f', '…and the canonical document rule DOES disclose DOC_TITLE to A — a title without a readable file, which a can_access_document rule would wrongly accept');
  const o0 = opts(EXEC, REC);
  say(`     measured options (A): ${redact(o0.raw)}`);
  check(keys(o0) === 'documents' && core(o0.documents).join() === [DOC_G, DOC_EXEC, DOC_EXEC2, DOC_SHARE, DOC_V].join() && o0.documents.filter((d) => BOUNDARY.has(d.doc_id)).map((d) => d.doc_id).sort().join() === [...XA, DOC_AONLY].sort().join() && o0.documents.every((d) => keys(d) === 'doc_id,title' && d.title === TITLE[d.doc_id]),
    'options: exactly the documents A can review in this estate, ordered by title, each {doc_id, title} — the five used below in order, plus A\'s fifteen boundary documents');
  check(![DOC_TITLE, DOC_EXEC_FOREIGN, DOC_NEVER, DOC_B, DOC_FOREIGN_OPEN].some((d) => o0.raw.includes(TITLE[d])), 'options leave out the title-only document, the sealed one, A\'s own upload in another estate, the document only B can open, and a file A can open only in another estate');

  // ══ the add rule, both sides: what the VAULT says, asked of the Vault itself ══
  say('\n── eligibility is the Vault\'s answer: an openable document is offered; the executor\'s own upload is not ──');
  /** The Vault's list hint for a person (0072): is this document marked openable? A pure read. */
  const vaultHint = (doc, uid = EXEC) => as(uid, `select count(*) from public.document_file_view_hints('${ESTATE}') where document_id = '${doc}'`) === '1';
  /** The door the app itself calls to open a file: the opener it answers with, or its refusal. */
  const vaultDoor = (doc, uid = EXEC) => { const r = run(uid, `select opener from public.authorize_document_file_open('${doc}')`); return r.ok ? (r.rows[0]?.[0] ?? '-') : `refused:${r.err}`; };
  const ownA = q(`select owner_id::text || '|' || storage_path from public.documents where id = '${DOC_OWN_A}'`);
  check(ownA === `${EXEC}|estates/${ESTATE}/claim-evidence/${DOC_OWN_A}.pdf` && q(`select public.asset_lead_role('${ESTATE}', '${EXEC}')`) === 'executor' && q(`select count(*) from public.access_grants where document_id in ('${DOC_OWN_A}', '${DOC_OWN_B}')`) === '0',
    'fixture precondition: DOC_OWN_A is uploaded BY the executor, in this estate\'s claim-evidence folder, and the executor is active — exactly what the removed exception accepted — with no grant on it');
  const hG = vaultHint(DOC_G), dG = vaultDoor(DOC_G), hOwn = vaultHint(DOC_OWN_A), dOwn = vaultDoor(DOC_OWN_A), dOwnB = vaultDoor(DOC_OWN_B, EXEC2);
  say(`     measured (Vault, independent of the draft routines): openable document → hint ${hG}, door ${dG} · own upload → hint ${hOwn}, door ${dOwn}`);
  check(hG === true && dG === 'grantee', 'POSITIVE CONTROL · the Vault opens DOC_G for A: marked openable in the Vault list, and the open-file door answers as an approved recipient');
  check(hOwn === false && dOwn === 'refused:file_not_available' && dOwnB === 'refused:file_not_available', '★ the Vault REFUSES each executor\'s own claim-evidence upload: not marked openable, and the open-file door answers file_not_available');
  check(review(DOC_OWN_A) === 'f' && review(DOC_OWN_B, EXEC2) === 'f', '…and the review helper the draft routines call gives the same answer for both');
  const oOwnA = opts(EXEC, REC), oOwnB = opts(EXEC2, REC);
  check(oOwnA.raw.includes(DOC_G) && oOwnA.raw.includes(TITLE[DOC_G]), 'POSITIVE CONTROL · the openable DOC_G IS offered in A\'s options, id and title');
  check(![DOC_OWN_A, TITLE[DOC_OWN_A], DOC_OWN_B, TITLE[DOC_OWN_B]].some((x) => oOwnA.raw.includes(x) || oOwnB.raw.includes(x)), '★ neither executor\'s own upload is offered: its id and title appear nowhere in A\'s or B\'s serialized options');

  // ══ the first save ══
  say('\n── A\'s first save creates v1; a new connection reads it back ──');
  const NOTE = 'Ask for the closing balance ZRNQ-note';
  const c1 = save(EXEC, REC, null, '  Harbor Credit Union — Claims  ', `  ${NOTE}  `, [DOC_EXEC, DOC_EXEC]);
  check(!c1.refused && keys(c1) === 'draft_id,result,version' && c1.result === 'created' && c1.version === 1 && isId(c1.draft_id), `first save → created, version 1 (${c1.refused ?? c1.result})`);
  const g1 = get(EXEC, REC);   // its own connection: a new session for the same person
  say(`     measured first save, A reads: ${redact(g1.raw)}`);
  check(g1.next_action === 'continue_claim_draft' && keys(g1.draft) === 'evidence,id,institution_name,request_note,updated_at,updated_by_me,version', 'next_action continue_claim_draft; the draft has exactly the documented keys');
  check(g1.draft.id === c1.draft_id && g1.draft.version === 1 && g1.draft.institution_name === 'Harbor Credit Union — Claims' && g1.draft.request_note === NOTE && g1.draft.updated_by_me === true, 'a new connection reads the same draft — text trimmed, marked as A\'s');
  check(g1.id === REC && q(`select recovery_id from public.asset_recovery_claim_drafts where id = '${c1.draft_id}'`) === REC && q(`select count(*) from public.asset_recovery_claim_drafts`) === '1', '★ the draft is stored against, and read back on, the SAME recovery Start recovery created — one draft');
  check(g1.draft.evidence.length === 1 && keys(g1.draft.evidence[0]) === 'added_by_me,doc_id,title,usable' && g1.draft.evidence[0].doc_id === DOC_EXEC && g1.draft.evidence[0].title === TITLE[DOC_EXEC] && g1.draft.evidence[0].usable === true && g1.draft.evidence[0].added_by_me === true,
    '★ D_A (a document A can open through the Vault, sent twice) is ADDED, once: {doc_id, title, usable: true, added_by_me: true}');
  check(list(EXEC, ESTATE).recoveries[0].next_action === 'continue_claim_draft', 'the list now says continue_claim_draft');
  const m1 = lastAudit();
  check(Object.keys(m1).sort().join() === 'added,draft_id,preserved,recovery_id,removed,result,version' && m1.added === 1 && m1.removed === 0 && m1.preserved === 0 && m1.result === 'created', `one audit row: ids, version, result and counts — added 1, removed 0, preserved 0 (${JSON.stringify({ a: m1.added, r: m1.removed, p: m1.preserved })})`);
  check(!/ZRNQ|Harbor|Claims/.test(lastAuditText()) && /ZRNQ/.test(q(`select request_note from public.asset_recovery_claim_drafts`)), '…and neither the note nor the institution name is in it (positive control: the note IS stored in the draft)');

  // ══ the executor's own upload cannot be added ══
  say('\n── an explicit attempt to add the executor\'s own upload ──');
  const fOwn = draftRow(), auditsOwn = q(`select count(*) from public.audit_logs`);
  const INST1 = 'Harbor Credit Union — Claims';
  const eOwn = fullError(EXEC, saveSql(REC, 1, INST1, NOTE, [DOC_OWN_A], [])), eNoDoc = fullError(EXEC, saveSql(REC, 1, INST1, NOTE, [D(994)], []));
  say(`     measured: ${eOwn.split('\n').join(' ⏎ ')}`);
  check(/^ERROR:\s+P0001: evidence_not_usable$/m.test(eOwn) && !/DETAIL|HINT/.test(eOwn), '★ A adding DOC_OWN_A (A\'s own claim-evidence upload) → P0001 evidence_not_usable, no detail, no hint');
  check(eOwn === eNoDoc, '…byte-identical to adding a document that does not exist');
  check(save(EXEC, REC, 1, INST1, NOTE, [DOC_G, DOC_OWN_A], []).refused === 'evidence_not_usable' && save(EXEC, REC, 1, INST1, NOTE, [DOC_OWN_A, DOC_G], []).refused === 'evidence_not_usable', 'sent together with an openable document, in either order: the whole save is refused');
  check(save(EXEC2, REC, 1, INST1, NOTE, [DOC_OWN_B], []).refused === 'evidence_not_usable', 'the co-executor\'s own upload is refused for them in the same way');
  const gOwn = get(EXEC, REC);
  check(draftRow() === fOwn && q(`select count(*) from public.audit_logs`) === auditsOwn && gOwn.draft.version === 1 && gOwn.draft.evidence.length === 1 && gOwn.draft.evidence[0].doc_id === DOC_EXEC,
    '★ the stored draft is unchanged by all four attempts: same rows byte for byte, still version 1, still only D_A attached, no audit row');

  // ══ a · B cannot see A's document ══
  say('\n── a · a co-executor reads a document only A can open ──');
  const gB = get(EXEC2, REC), oB = opts(EXEC2, REC), lB = list(EXEC2, ESTATE);
  say(`     measured a (B's draft evidence): ${redact(JSON.stringify(gB.draft?.evidence))}`);
  check(gB.draft?.evidence?.length === 1 && keys(gB.draft.evidence[0]) === 'added_by_me,doc_id,title,usable' && gB.draft.evidence[0].doc_id === null && gB.draft.evidence[0].title === null && gB.draft.evidence[0].usable === false && gB.draft.evidence[0].added_by_me === false,
    'a · B reads the item as {doc_id: null, title: null, usable: false, added_by_me: false}');
  check(core(oB.documents).join() === [DOC_B, DOC_SHARE].join() && (oB.documents ?? []).filter((d) => BOUNDARY.has(d.doc_id)).map((d) => d.doc_id).join() === DOC_XB && lB.recoveries?.[0]?.id === REC, 'a · POSITIVE CONTROL: B\'s options DO list what B can review (the document only B can open and the shared deed), and B\'s list shows the recovery');
  const bText = [gB.raw, oB.raw, lB.raw].join('\n');
  check(g1.raw.includes(DOC_EXEC) && g1.raw.includes(TITLE[DOC_EXEC]), 'a · POSITIVE CONTROL: the same search finds D_A\'s id and title in A\'s response');
  check(!bText.includes(DOC_EXEC) && !bText.includes(TITLE[DOC_EXEC]), 'a · D_A\'s id and title appear NOWHERE in B\'s serialized get, options and list responses');

  // ══ b · B edits the institution only ══
  say('\n── b · B changes only the institution; A reopens ──');
  const B_INST = 'Harbor CU — estate claims desk (B)';
  const v2 = save(EXEC2, REC, 1, B_INST, NOTE, [], []);
  check(v2.result === 'saved' && v2.version === 2 && v2.draft_id === c1.draft_id, `b · B saves with nothing added or removed → saved, version 2 (${v2.refused ?? v2.version})`);
  const gA2 = get(EXEC, REC);
  say(`     measured b (A reopens): ${redact(JSON.stringify({ institution_name: gA2.draft?.institution_name, updated_by_me: gA2.draft?.updated_by_me, evidence: gA2.draft?.evidence }))}`);
  check(gA2.draft.version === 2 && gA2.draft.institution_name === B_INST && gA2.draft.request_note === NOTE && gA2.draft.updated_by_me === false, 'b · A reopens (a new connection): version 2, B\'s institution text, not marked as A\'s update');
  check(gA2.draft.evidence.length === 1 && gA2.draft.evidence[0].doc_id === DOC_EXEC && gA2.draft.evidence[0].title === TITLE[DOC_EXEC] && gA2.draft.evidence[0].usable === true && gA2.draft.evidence[0].added_by_me === true, 'b · ★ and D_A is still there, with its title, usable, added_by_me true — B\'s save dropped nothing');
  const m2 = lastAudit();
  check(m2.added === 0 && m2.removed === 0 && m2.preserved === 1 && m2.result === 'saved', 'b · B\'s audit row: added 0, removed 0, preserved 1');

  // ══ c · B cannot remove ══
  say('\n── c · B cannot remove A\'s document, and cannot tell whether it is attached ──');
  const fc = draftRow(), auditsC = q(`select count(*) from public.audit_logs`);
  const rm = (uid, version, docs) => fullError(uid, saveSql(REC, version, B_INST, NOTE, [], docs));
  const eA = rm(EXEC2, 2, [DOC_EXEC]), eNone = rm(EXEC2, 2, [D(997)]), eOwnUnattached = rm(EXEC2, 2, [DOC_B]), eForeign = rm(EXEC2, 2, [DOC_FOREIGN]), eNever = rm(EXEC2, 2, [DOC_NEVER]);
  say(`     measured c: ${eA.split('\n')[0]}`);
  check(/^ERROR:\s+P0001: evidence_not_removable$/m.test(eA) && !/DETAIL|HINT/.test(eA), 'c · B removing D_A by id → P0001 evidence_not_removable, no detail, no hint');
  check(eA === eNone && eA === eOwnUnattached && eA === eForeign && eA === eNever, 'c · byte-identical to removing a nonexistent id, a document B can review that is not attached, another estate\'s, and a sealed one');
  check(save(EXEC2, REC, 2, B_INST, NOTE, [DOC_EXEC], []).refused === 'evidence_not_usable', 'c · nor can B add D_A (evidence_not_usable)');
  check(draftRow() === fc && q(`select count(*) from public.audit_logs`) === auditsC, 'c · nothing changed — draft, attachments and audit log');

  // ══ re-adding keeps the original adder; conflicts ══
  say('\n── adding what is already attached; the same id in both lists ──');
  const v3 = save(EXEC, REC, 2, B_INST, NOTE, [DOC_SHARE], []);
  const shareAt = q(`select added_by || '|' || added_at from public.asset_recovery_claim_draft_evidence where doc_id = '${DOC_SHARE}'`);
  const v4 = save(EXEC2, REC, 3, B_INST, NOTE, [DOC_SHARE, DOC_B], []);
  const m4 = lastAudit();
  check(v3.version === 3 && v4.version === 4 && m4.added === 1 && m4.preserved === 2 && q(`select added_by || '|' || added_at from public.asset_recovery_claim_draft_evidence where doc_id = '${DOC_SHARE}'`) === shareAt && shareAt.startsWith(EXEC),
    'B re-adding DOC_SHARE (attached by A) changes nothing about it — still A\'s, same time; only DOC_B is new (audit: added 1, preserved 2)');
  const gA4 = get(EXEC, REC), gB4 = get(EXEC2, REC);
  const itemOf = (g, doc) => g.draft.evidence.find((e) => e.doc_id === doc);
  check(itemOf(gA4, DOC_SHARE)?.added_by_me === true && itemOf(gB4, DOC_SHARE)?.added_by_me === false && itemOf(gB4, DOC_SHARE)?.usable === true && itemOf(gB4, DOC_B)?.added_by_me === true,
    'added_by_me is per caller: DOC_SHARE is A\'s for A and not for B (who can still open it); DOC_B is B\'s for B');
  check(gA4.draft.evidence.filter((e) => e.doc_id === null).length === 1 && gA4.draft.evidence.find((e) => e.doc_id === null).added_by_me === false && !gA4.raw.includes(TITLE[DOC_B]), 'A sees the document only B can open as {null, null, usable: false, added_by_me: false}');
  const fx = draftRow();
  check(save(EXEC, REC, 4, B_INST, NOTE, [DOC_G], [DOC_G]).refused === 'evidence_conflict' && save(EXEC, REC, 4, B_INST, NOTE, [DOC_SHARE, DOC_G], [DOC_SHARE]).refused === 'evidence_conflict' && draftRow() === fx, 'the same id in add and remove → evidence_conflict (attached or not), and nothing changes');

  // ══ d · A removes D_A ══
  say('\n── d · A removes D_A deliberately ──');
  const v5 = save(EXEC, REC, 4, B_INST, NOTE, [], [DOC_EXEC]);
  const m5 = lastAudit(), gA5 = get(EXEC, REC);
  say(`     measured d: ${redact(v5.raw)} · audit added ${m5.added}, removed ${m5.removed}, preserved ${m5.preserved}`);
  check(v5.result === 'saved' && v5.version === 5 && m5.added === 0 && m5.removed === 1 && m5.preserved === 2, 'd · A removes D_A → saved, version 5; audit: added 0, removed 1, preserved 2');
  check(!gA5.raw.includes(DOC_EXEC) && gA5.draft.evidence.length === 2 && q(`select count(*) from public.asset_recovery_claim_draft_evidence`) === '2', 'd · D_A is gone; DOC_SHARE and DOC_B remain');

  // ══ e · loss of access before a save ══
  say('\n── e · A loses access to attached documents, then saves text only ──');
  const v6 = save(EXEC, REC, 5, B_INST, NOTE, [DOC_EXEC, DOC_G, DOC_V], []);
  const gE0 = get(EXEC, REC);
  check(v6.version === 6 && lastAudit().added === 3 && lastAudit().preserved === 2 && gE0.draft.evidence.length === 5 && [DOC_EXEC, DOC_G, DOC_V].every((d) => itemOf(gE0, d)?.usable === true && itemOf(gE0, d).title === TITLE[d]) && gE0.raw.includes(TITLE[DOC_G]) && gE0.raw.includes(TITLE[DOC_V]),
    'e · A re-adds D_A and adds DOC_G and DOC_V: five attachments; POSITIVE CONTROL — both titles ARE in A\'s serialized response');
  const opensPre = opens();
  const realOpen = as(EXEC, `select count(*) from public.authorize_document_file_open('${DOC_V}')`);
  check(realOpen === '1' && Number(opens().split('/')[0]) === Number(opensPre.split('/')[0]) + 1, `e · POSITIVE CONTROL: a REAL open authorization does record an attempt (${opensPre} → ${opens()}) — so a zero below means something`);
  // DOC_V: the owner turns off file viewing — the full-detail grant stays, so the Vault still shows A the title.
  real(OWNER, `select public.turn_off_document_file_view('${GRANT_V}')`, 'owner turns off file viewing on DOC_V');
  // DOC_G: the owner withdraws the grant itself.
  real(OWNER, `select count(*) from public.revoke_document_grant('${GRANT_G}')`, 'owner revokes the grant on DOC_G');
  check(review(DOC_V) === 'f' && canSee(DOC_V) === 't' && review(DOC_G) === 'f' && canSee(DOC_G) === 'f', 'e · now: DOC_V is NOT reviewable although the Vault still discloses its title; DOC_G is neither');
  const v7 = save(EXEC, REC, 6, 'Harbor Credit Union', 'Text-only save', [], []);
  const m7 = lastAudit();
  check(v7.version === 7 && m7.added === 0 && m7.removed === 0 && m7.preserved === 5 && q(`select count(*) from public.asset_recovery_claim_draft_evidence`) === '5', 'e · ★ A saves text only → version 7; all five attachments preserved, including the two A can no longer open (audit preserved 5)');
  const opensMid = opens();
  const gE1 = get(EXEC, REC);
  say(`     measured e (after loss): ${redact(JSON.stringify(gE1.draft?.evidence))}`);
  const unusableMine = gE1.draft.evidence.filter((e) => e.doc_id === null && e.added_by_me === true);
  check(gE1.draft.evidence.length === 5 && unusableMine.length === 2 && unusableMine.every((e) => e.title === null && e.usable === false && keys(e) === 'added_by_me,doc_id,title,usable') && itemOf(gE1, DOC_EXEC)?.usable === true && itemOf(gE1, DOC_SHARE)?.usable === true,
    'e · A sees the two as {doc_id: null, title: null, usable: false, added_by_me: true}; D_A and the shared deed are still usable');
  check(![TITLE[DOC_G], TITLE[DOC_V], DOC_G, DOC_V].some((x) => gE1.raw.includes(x)), 'e · neither title nor id of the two is anywhere in A\'s ENTIRE serialized response');
  const oE = opts(EXEC, REC);
  check(core(oE.documents).join() === [DOC_EXEC, DOC_EXEC2, DOC_SHARE].join() && !oE.raw.includes(DOC_G) && !oE.raw.includes(DOC_V), 'e · options no longer list either');
  const fe0 = draftRow();
  const eRemoveG = fullError(EXEC, saveSql(REC, 7, 'Harbor Credit Union', 'Text-only save', [], [DOC_G])), eRemoveNone = fullError(EXEC, saveSql(REC, 7, 'Harbor Credit Union', 'Text-only save', [], [D(997)]));
  check(/^ERROR:\s+P0001: evidence_not_removable$/m.test(eRemoveG) && eRemoveG === eRemoveNone && save(EXEC, REC, 7, null, null, [], [DOC_V]).refused === 'evidence_not_removable', 'e · A trying to remove DOC_G or DOC_V → evidence_not_removable, byte-identical to removing a nonexistent id');
  check(save(EXEC, REC, 7, null, null, [DOC_V], []).refused === 'evidence_not_usable' && save(EXEC, REC, 7, null, null, [DOC_G], []).refused === 'evidence_not_usable', 'e · and re-adding either → evidence_not_usable');
  check([DOC_TITLE, DOC_NEVER, DOC_FOREIGN, DOC_EXEC_FOREIGN, DOC_FOREIGN_OPEN, D(996)].every((doc) => save(EXEC, REC, 7, null, null, [DOC_EXEC2, doc], []).refused === 'evidence_not_usable'),
    'e · adding a document A never could review (title-only, sealed), another estate\'s, A\'s own upload in another estate, one A CAN review in another estate, or one that does not exist → the same evidence_not_usable');
  check(draftRow() === fe0, 'e · none of those refused saves changed anything');
  check(opens() === opensMid, `e · the reads, option lists and refused saves wrote no file-open attempt and no audit row (${opensMid} → ${opens()})`);
  // Access restored: the owner grants DOC_G again and approves file viewing again (inserted directly: 0072's approval flow is not under test here).
  must(psql(`insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values ('${GRANT_G2}', '${ESTATE}', '${EXEC}', 'beneficiary', '${DOC_G}', null, 'full_detail', 'immediately', 'active', '${OWNER}');
    insert into public.document_file_view_approvals (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id) values ('${ESTATE}', '${DOC_G}', '${EXEC}', '${GRANT_G2}', 1, '${'d'.repeat(64)}', '${OWNER}');`), 'restore access to DOC_G');
  const gE2 = get(EXEC, REC);
  say(`     measured e (restored): ${redact(JSON.stringify(itemOf(gE2, DOC_G)))}`);
  check(itemOf(gE2, DOC_G)?.usable === true && itemOf(gE2, DOC_G).title === TITLE[DOC_G] && itemOf(gE2, DOC_G).added_by_me === true && gE2.draft.evidence.length === 5 && q(`select count(*) from public.asset_recovery_claim_draft_evidence where doc_id = '${DOC_G}'`) === '1',
    'e · access restored: A sees DOC_G usable again, with its title — it was never removed');

  // ══ f · versions and two connections ══
  say('\n── f · a stale version changes nothing; two first saves make one draft ──');
  for (let i = 0; i < 3; i++) real(EXEC, `select public.start_asset_recovery('${LEAD}')`, 'start again');
  const before = draftRow(), auditsF = q(`select count(*) from public.audit_logs`);
  const stale = [save(EXEC, REC, 6, 'X', 'stale'), save(EXEC, REC, null, 'X', 'stale'), save(EXEC, REC, 8, 'X', 'stale'), save(EXEC2, REC, 1, 'X', 'stale', [DOC_B], [])];
  check(stale.every((x) => x.refused === 'draft_changed') && draftRow() === before && q(`select count(*) from public.audit_logs`) === auditsF, 'f · stale version 6, null (as if new), a future 8, and B\'s very old 1 → draft_changed; the draft, attachments and audit log are unchanged');
  check(counts() === '1/5/1/2', `f · after three more starts and every save above: 1 draft, 5 attachments, 1 recovery, 2 assets (${counts()})`);
  const R2_ASSET = q(`insert into public.estate_assets (estate_id, created_by, category, subtype, label, sensitivity, currency, verification_status) values ('${ESTATE2}', '${OTHER_EXEC}', 'bankAccount', 'savingsAccount', 'Birch savings', 'sealed', 'USD', 'verified') returning id`);
  const R2_LEAD = q(`insert into public.asset_leads (estate_id, submitted_by, submitter_role, summary, status, verified_by, verified_at, verified_asset_id) values ('${ESTATE2}', '${OTHER_EXEC}', 'executor', 'Birch lead', 'verified', '${OTHER_EXEC}', now(), '${R2_ASSET}') returning id`);
  REC2 = q(`insert into public.asset_recoveries (estate_id, asset_id, lead_id, opened_by) values ('${ESTATE2}', '${R2_ASSET}', '${R2_LEAD}', '${OTHER_EXEC}') returning id`);
  check(save(OTHER_EXEC, REC2, 1, 'Claims a version', null).refused === 'draft_changed' && save(OTHER_EXEC, REC2, 0, null, null).refused === 'draft_changed' && save(OTHER_EXEC, REC2, null, null, null, [], [D(995)]).refused === 'evidence_not_removable' && q(`select count(*) from public.asset_recovery_claim_drafts where recovery_id = '${REC2}'`) === '0',
    'f · a FIRST save that claims a version (1, or 0) → draft_changed; one that removes something → evidence_not_removable; no draft is created');
  const A = await new Session().init(OTHER_EXEC), B = await new Session().init(OTHER_EXEC);
  await A.run('begin'); const ra = await A.run(saveSql(REC2, null, 'First', null, [], []));
  let doneB = false; const pb = B.start(saveSql(REC2, null, 'Second', null, [], [])).then((v) => { doneB = true; return v; });
  await sleep(1500); const waited = !doneB;
  await A.run('commit'); const rb = await pb; A.end(); B.end();
  say(`     measured f (race): A ${redact(ra)} · B ${redact(rb)} · B waited ${waited}`);
  check(/"result": "created"/.test(ra) && waited && /draft_changed/.test(rb) && q(`select count(*) from public.asset_recovery_claim_drafts where recovery_id = '${REC2}'`) === '1' && q(`select institution_name from public.asset_recovery_claim_drafts where recovery_id = '${REC2}'`) === 'First',
    'f · two connections creating the first draft at once: A creates, B WAITS on the lock and is then told draft_changed — exactly one draft, A\'s');
  const badStatus = run(undefined, `update public.asset_recovery_claim_drafts set status = 'submitted' where recovery_id = '${REC2}'`);
  check(!badStatus.ok && /asset_recovery_claim_drafts_status_check/.test(badStatus.err) && q(`select string_agg(distinct status, ',') from public.asset_recovery_claim_drafts`) === 'draft', `even a direct table write cannot store a status other than 'draft'`);

  // ══ the fields and the limit ══
  say('\n── the fields and the limit ──');
  const v8 = save(EXEC, REC, 7, 'x'.repeat(200), 'y'.repeat(2000));
  check(v8.result === 'saved' && v8.version === 8 && q(`select count(*) from public.asset_recovery_claim_draft_evidence`) === '5', '200 and 2000 characters are accepted; a save that adds and removes nothing keeps all five attachments');
  const fb = draftRow();
  check(save(EXEC, REC, 8, 'x'.repeat(201), null).refused === 'institution_name_too_long' && save(EXEC, REC, 8, null, 'y'.repeat(2001)).refused === 'request_note_too_long' && draftRow() === fb, '201 → institution_name_too_long; 2001 → request_note_too_long; nothing changes');
  check(save(EXEC, REC, 8, `  ${'x'.repeat(200)}  `, null).version === 9, 'the limit is on the trimmed text (200 characters inside spaces is accepted)');
  const fresh = (n, from) => Array.from({ length: n }, (_, i) => D(from + i));
  check([fresh(16, 100), fresh(15, 100), [...fresh(15, 100), ...fresh(15, 100)], [...fresh(15, 100), DOC_EXEC]].every((add) => save(EXEC, REC, 9, null, null, add).refused === 'evidence_not_usable') && save(EXEC, REC, 9, null, null, fresh(16, 100), [DOC_SHARE]).refused === 'evidence_not_usable',
    'additions that do not exist are refused on their authorization (evidence_not_usable) whatever the result would count — 21, 20, duplicates, with or without a removal (the boundary itself is proven below)');
  const empty = save(EXEC, REC, 9, '   ', '');
  const ge = get(EXEC, REC);
  // The reference for 1d: B adding a document B cannot open, while the draft holds FIVE.
  const refAdd5 = fullError(EXEC2, saveSql(REC, 10, null, null, [DOC_AONLY], []));
  check(empty.version === 10 && ge.draft.institution_name === null && ge.draft.request_note === null && ge.draft.evidence.length === 5 && /"institution_name": null/.test(ge.raw), 'a draft may be saved empty: whitespace and empty text become null — and its attachments are kept');

  // ══ revoked executor, everyone else ══
  say('\n── revoked executor, and everyone else: byte-identical to a recovery that does not exist ──');
  const ALL = (r) => [getSql(r), optSql(r), saveSql(r, 10, 'x', null, [], [])];
  const reference = ALL(NO_RECOVERY).map((sql) => fullError(EXEC, sql));
  const listRef = fullError(STRANGER, listSql(NO_ESTATE));
  check(reference.every((e) => /^ERROR:\s+P0001: recovery_not_found$/m.test(e) && !/DETAIL|HINT/.test(e)) && /^ERROR:\s+42501: not_estate_participant$/m.test(listRef) && !/DETAIL|HINT/.test(listRef), `a recovery that does not exist: P0001 recovery_not_found on all three; an estate that does not exist: 42501 not_estate_participant on the list (${listRef.split('\n')[0]})`);
  const same = (uid, r) => ALL(r).map((sql) => fullError(uid, sql)).every((e, i) => e === reference[i]);
  const sameList = (uid, estate) => fullError(uid, listSql(estate)) === listRef;
  const fr = draftRow();
  must(psql(`update public.estate_designations set status = 'revoked', revoked_at = now() where estate_id = '${ESTATE}' and user_id = '${EXEC}' and status = 'active';`), 'revoke the executor');
  check(q(`select public.asset_lead_role('${ESTATE}', '${EXEC}') is null`) === 't' && same(EXEC, REC) && sameList(EXEC, ESTATE) && draftRow() === fr, 'the executor\'s designation is revoked: the three recovery routines answer exactly as for a recovery that does not exist, the list exactly as for an estate that does not exist, and nothing changes');
  must(psql(designate(ESTATE, EXEC)), 're-designate');
  const Adm = new Session(); await Adm.run('\\set VERBOSITY terse');
  await Adm.run('begin'); await Adm.run(`select public.asset_leads_take_lock('${ESTATE}')`);
  const Bx = await new Session().init(EXEC);
  let doneX = false; const px = Bx.start(saveSql(REC, 10, 'Raced', null, [], [])).then((v) => { doneX = true; return v; });
  await sleep(1500); const waitedX = !doneX;
  await Adm.run(`update public.estate_designations set status = 'revoked', revoked_at = now() where estate_id = '${ESTATE}' and user_id = '${EXEC}' and status = 'active'`);
  await Adm.run('commit'); const rx = await px; Adm.end(); Bx.end();
  say(`     measured revocation race: save waited ${waitedX} · then ${redact(rx)}`);
  check(waitedX && /recovery_not_found/.test(rx) && draftRow() === fr, 'a save already past the first check, waiting on the lock while the designation is revoked, is refused AFTER the lock and writes nothing');
  must(psql(designate(ESTATE, EXEC)), 're-designate again');
  check(get(EXEC, REC).draft?.version === 10 && list(EXEC, ESTATE).recoveries?.length === 1, '…and they read again once re-designated (positive control for the refusal)');
  for (const [who, uid, r, estate] of [['an unrelated account', STRANGER, REC, ESTATE], ['the estate owner', OWNER, REC, ESTATE], ['a beneficiary of the estate', BEN, REC, ESTATE], ['a professional of the estate', PRO, REC, ESTATE],
    ['a trustee-only designee of the estate', TRUSTEE, REC, ESTATE], ['another estate\'s executor', OTHER_EXEC, REC, ESTATE], ['this estate\'s executor, on another estate', EXEC, REC2, ESTATE2], ['the executor, with no id', EXEC, null, null]]) {
    check(same(uid, r) && sameList(uid, estate), `${who}: the three recovery routines AND the list are byte-identical to a nonexistent recovery / estate`);
  }
  check(q(`select public.is_estate_executor('${ESTATE}', '${TRUSTEE}')`) === 't', '(the trustee IS a fiduciary by the canonical predicate — refused because 0073\'s executor rule is stricter, as required)');
  check(draftRow() === fr && q(`select count(*) from public.asset_recovery_claim_drafts`) === '2', 'none of those calls changed anything');
  const noSession = [...ALL(REC), listSql(ESTATE)].map((sql) => fullError(null, sql));
  check(noSession.every((e) => /^ERROR:\s+42501: auth_required$/m.test(e)), `no session: 42501 auth_required on all four, as every 0073 routine (${noSession[0].split('\n')[0]})`);
  for (const [role, uid] of [['anon', null], ['service_role', null], ['service_role', EXEC]]) {
    check([...ALL(REC), listSql(ESTATE)].every((sql) => /42501: permission denied for function/.test(fullError(uid, sql, role))), `${role}${uid ? ' naming a person' : ''} cannot execute any of the four`);
  }
  check(/42501: permission denied for function asset_recovery_claim_door/.test(fullError(EXEC, `select public.asset_recovery_claim_door('${REC}', false)`)), 'a signed-in person cannot call the internal door');
  check(['asset_recovery_claim_drafts', 'asset_recovery_claim_draft_evidence'].every((t) => /permission denied/.test(run(EXEC, `select count(*) from public.${t}`).err)), 'nor read either table directly');
  must(psql(`delete from public.estate_lifecycle where estate_id = '${ESTATE}'; insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'active');`), 'un-release');
  check([...ALL(REC), listSql(ESTATE)].every((sql) => /P0001: leads_not_open/.test(fullError(EXEC, sql))) && same(STRANGER, REC) && same(TRUSTEE, REC) && sameList(STRANGER, ESTATE) && sameList(TRUSTEE, ESTATE) && draftRow() === fr,
    'while leads are not open: the executor is told leads_not_open on all four; a stranger and a trustee are still refused exactly as before; nothing changes');
  must(psql(`delete from public.estate_lifecycle where estate_id = '${ESTATE}'; insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'released');`), 're-release');

  // ══ g · the dashboard list ══
  say('\n── g · list_asset_recoveries ──');
  const R_LO = '0c750000-0000-4000-8000-000000000101', R_HI = '0c750000-0000-4000-8000-000000000102';
  for (const [rid, label] of [[R_HI, 'Old brokerage (HI)'], [R_LO, 'Old pension (LO)']]) {
    const aid = q(`insert into public.estate_assets (estate_id, created_by, category, subtype, label, sensitivity, approximate_value_cents, currency, verification_status) values ('${ESTATE}', '${EXEC}', 'bankAccount', 'savingsAccount', ${lit(label)}, 'sealed', 9900, 'USD', 'verified') returning id`);
    const lid = q(`insert into public.asset_leads (estate_id, submitted_by, submitter_role, summary, status, verified_by, verified_at, verified_asset_id) values ('${ESTATE}', '${EXEC}', 'executor', ${lit(label)}, 'verified', '${EXEC}', now(), '${aid}') returning id`);
    must(psql(`insert into public.asset_recoveries (id, estate_id, asset_id, lead_id, opened_by, started_at) values ('${rid}', '${ESTATE}', '${aid}', '${lid}', '${EXEC}', '2026-01-01T00:00:00Z');`), 'older recovery');
  }
  const auditsG = q(`select count(*) from public.audit_logs`);
  const lg = list(EXEC, ESTATE);
  say(`     measured g: ${redact(lg.raw)}`);
  check(lg.recoveries?.map((x) => x.id).join() === [REC, R_LO, R_HI].join(), 'g · newest first, and two started at the same moment ordered by id (inserted high-then-low)');
  check(lg.recoveries.every((x) => keys(x) === 'asset,id,next_action,started_at,status' && keys(x.asset) === 'label' && x.status === 'open') && lg.recoveries.map((x) => x.asset.label).join('|') === 'Harbor savings|Old pension (LO)|Old brokerage (HI)' && lg.recoveries.map((x) => x.next_action).join() === 'continue_claim_draft,prepare_claim_draft,prepare_claim_draft',
    'g · each {id, status, started_at, asset{label}, next_action}: continue for the one with a draft, prepare for the others');
  check(!lg.raw.includes(REC2) && !lg.raw.includes('Birch') && !/9900|4200000|sealed|approximate/.test(lg.raw), 'g · only this estate\'s recoveries, and no value or sensitivity');
  check(q(`select count(*) from public.audit_logs`) === auditsG, 'g · a pure read: no audit row');
  check(list(OTHER_EXEC, ESTATE2).recoveries?.map((x) => x.id).join() === REC2, 'g · another estate\'s executor lists exactly their own estate\'s recovery');

  // ══ inventory totals ══
  say('\n── saving a draft moves no inventory total ──');
  const totals = () => [
    as(OWNER, `select public.get_estate_discovery('${ESTATE}')`), as(OWNER, `select public.get_estate_readiness('${ESTATE}')`),
    as(BEN, `select public.get_estate_discovery('${ESTATE}')`), as(PRO, `select public.get_estate_discovery('${ESTATE}')`), as(EXEC, `select public.get_estate_discovery('${ESTATE}')`),
    q(`select count(*) || ':' || coalesce(sum(approximate_value_cents), 0) from public.estate_assets where estate_id = '${ESTATE}'`), q(`select count(*) from public.estate_asset_documents`),
  ].join('\n§\n');
  const t0 = totals();
  say(`     measured totals: assets ${q(`select count(*) || ' rows, sum ' || coalesce(sum(approximate_value_cents), 0) from public.estate_assets where estate_id = '${ESTATE}'`)}`);
  const vg = save(EXEC, REC, 10, 'Harbor Credit Union', 'another note', [], [DOC_SHARE]);
  const vg2 = save(EXEC, REC, 11, 'Harbor Credit Union', '', [DOC_SHARE, DOC_EXEC2]);
  check(vg.version === 11 && vg2.version === 12 && totals() === t0, 'two more saves: every discovery payload, readiness, the asset count and sum, and the asset-document links are byte-identical');
  must(psql(`insert into public.estate_assets (id, estate_id, created_by, category, subtype, label, sensitivity, approximate_value_cents, currency) values ('${D(900)}', '${ESTATE}', '${OWNER}', 'bankAccount', 'savingsAccount', 'Probe', 'low', 777, 'USD');`), 'probe asset');
  const tp = totals();
  must(psql(`delete from public.estate_assets where id = '${D(900)}';`), 'remove probe');
  check(tp !== t0 && tp.split('\n§\n')[0] !== t0.split('\n§\n')[0] && totals() === t0, 'POSITIVE CONTROL: adding one real asset DOES change the totals (and removing it restores them)');


  // ══ the 20-document boundary: the count is never an oracle ══
  say('\n── the 20-document boundary: authorization is decided before the count ──');
  check(/^ERROR:\s+P0001: evidence_not_usable$/m.test(refAdd5), `reference: B adding a document B cannot open while the draft held five → evidence_not_usable (${refAdd5.split('\n')[0]})`);
  const atNow = () => Number(q(`select count(*) from public.asset_recovery_claim_draft_evidence where draft_id = '${c1.draft_id}'`));
  const verNow = () => Number(q(`select version from public.asset_recovery_claim_drafts where id = '${c1.draft_id}'`));
  const fill = save(EXEC, REC, verNow(), 'Harbor Credit Union', NOTE, XA.slice(0, 20 - atNow()));
  const V20 = verNow();
  check(fill.result === 'saved' && atNow() === 20 && q(`select count(*) from public.asset_recovery_claim_draft_evidence where draft_id = '${c1.draft_id}' and doc_id = '${DOC_EXEC}'`) === '1' && review(DOC_EXEC, EXEC2) === 'f' && review(DOC_AONLY, EXEC2) === 'f' && review(DOC_XB, EXEC2) === 't' && review(DOC_B, EXEC2) === 't',
    `the draft holds exactly 20 attachments (version ${V20}); D_HIDDEN = D_A is attached and B cannot open it; DOC_AONLY is NOT attached and B cannot open it; B can open DOC_XB (not attached) and DOC_B (attached)`);
  const snap = () => draftRow() + '|' + q(`select count(*) from public.audit_logs`) + '|' + q(`select string_agg(doc_id || ':' || added_by || ':' || added_at, ',' order by doc_id) from public.asset_recovery_claim_draft_evidence where draft_id = '${c1.draft_id}'`);
  const s20 = snap();
  const asB = (add, remove) => fullError(EXEC2, saveSql(REC, V20, 'Harbor Credit Union', NOTE, add, remove));
  const e1a = asB([], [DOC_EXEC]), e1b = asB([], [DOC_AONLY]);
  say(`     measured 1a (remove attached, inaccessible): ${e1a.split('\n').join(' ⏎ ')}`);
  say(`     measured 1b (remove absent, inaccessible):   ${e1b.split('\n').join(' ⏎ ')}`);
  check(/^ERROR:\s+P0001: evidence_not_removable$/m.test(e1a) && !/DETAIL|HINT/.test(e1a) && e1a === e1b, '1a/1b · at 20: removing D_HIDDEN (attached) and removing an absent document B cannot open → the same evidence_not_removable, byte for byte (code, message, no detail, no hint)');
  check(snap() === s20, '1a/1b · the draft is byte-identical afterwards: version, text, every evidence row with its added_by and added_at, and the audit count');
  const e1c1 = asB([DOC_XB], [DOC_EXEC]), e1c2 = asB([DOC_XB], [DOC_AONLY]);
  say(`     measured 1c (+ authorized add of DOC_XB):    ${e1c1.split('\n')[0]} · ${e1c2.split('\n')[0]}`);
  check(e1c1 === e1a && e1c2 === e1a && snap() === s20, '1c · the same pair with an authorized addition (20 → 21 if the removal were ignored, 20 if allowed) → still the identical evidence_not_removable, and nothing changes: the count was not consulted first');
  const e1d = asB([DOC_AONLY], []);
  say(`     measured 1d (add inaccessible at 20):        ${e1d.split('\n')[0]}`);
  check(e1d === refAdd5 && snap() === s20, '1d · at 20, adding a document B cannot open → evidence_not_usable, byte-identical to the same request at five attachments; nothing changes');
  const e2 = asB([DOC_XB], []);
  say(`     measured 2 (authorized add at 20):           ${e2.split('\n')[0]}`);
  check(/^ERROR:\s+P0001: too_much_evidence$/m.test(e2) && snap() === s20, '2 · an AUTHORIZED addition at 20 with no removal → too_much_evidence; nothing changes');
  const ok2 = save(EXEC2, REC, V20, 'Harbor Credit Union', NOTE, [DOC_XB], [DOC_B]);
  const m2b = lastAudit();
  say(`     measured 2 (authorized add + remove → 20):   ${redact(ok2.raw)} · attachments ${atNow()} · audit added ${m2b.added}, removed ${m2b.removed}, preserved ${m2b.preserved}`);
  check(ok2.result === 'saved' && ok2.version === V20 + 1 && atNow() === 20 && m2b.added === 1 && m2b.removed === 1 && m2b.preserved === 19 && q(`select count(*) from public.asset_recovery_claim_draft_evidence where doc_id = '${DOC_B}'`) === '0',
    '2 · an authorized addition with an authorized removal that nets to 20 → saved; 20 attachments; audit added 1, removed 1, preserved 19');
  check(q(`select count(*) from public.asset_recovery_claim_draft_evidence where draft_id = '${c1.draft_id}' and doc_id = '${DOC_EXEC}'`) === '1', '…and D_HIDDEN is still attached through all of it');

  } catch (e) { check(false, `verification threw: ${e.message.slice(0, 300)}`); }

  // ══ the runbook's own SQL ══
  say('\n── the runbook: rollback, and applying again ──');
  must(psql(runbookSql('rollback-0075')), 'runbook rollback');
  check(firstRow(runbookSql('preflight-0075')) === '0 | 0 | read committed' && fingerprint() === fpBuilt && tablesFp() === tfpBuilt, 'rollback removes the five routines and two tables and leaves every 0073 object and everything else on the complete database exactly as it was');
  check(q(`select count(*) from public.asset_recoveries`) === '4' && parse(as(EXEC, `select public.start_asset_recovery('${q(`select lead_id from public.asset_recoveries where id = '${REC}'`)}')`)).result === 'already_started', '…the recoveries survive, and 0073\'s start still answers already_started');
  must(exec(['-1'], sql0075), '0075 applied again after the rollback');
  check(firstRow(runbookSql('postcheck-0075')) === POST_EXPECTED, 'applying again restores the documented state');
  // Applied where NOTHING hands new functions to signed-in callers by default: the migration's own grants must do it.
  must(psql(runbookSql('rollback-0075') + `\nalter default privileges in schema public revoke execute on functions from authenticated; alter default privileges revoke execute on functions from public;`), 'default privileges withdrawn');
  must(exec(['-1'], sql0075), '0075 applied with no default grants');
  check(firstRow(runbookSql('postcheck-0075')) === POST_EXPECTED && get(EXEC, REC).next_action === 'prepare_claim_draft' && Array.isArray(opts(EXEC, REC).documents) && list(EXEC, ESTATE).recoveries?.length === 3 && save(EXEC, REC, null, null, null).result === 'created', 'applied on a database that grants new functions to nobody, the executor can still call all four — the grants are the migration\'s own');

  say(`\n${failures === 0 ? '✓' : '✗'} ${checks} checks, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error(`✗ ${e.message}`);
  process.exitCode = 2;
} finally {
  rm();
}
