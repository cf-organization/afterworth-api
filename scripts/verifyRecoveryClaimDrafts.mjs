#!/usr/bin/env node
/**
 * RECOVERY CLAIM DRAFTS — local verification (migration 0075, stacked on 0073).
 * ════════════════════════════════════════════════════════════════════════════════════════════════
 * Builds a throwaway Postgres container from db/bootstrap + 0064–0069, 0071, 0072, 0073 and 0075 —
 * NOT 0074 — seeds SYNTHETIC people (fixed uuids, example.test addresses — nobody real), releases the
 * estate the way the 0073 verifier does (an `estate_lifecycle` row in state 'released'), and walks a
 * lead to a recovery through 0073's REAL routines before proving what docs/recovery-claim-drafts.md
 * says about the draft: the one gate and its one refusal, the version rule, one draft per recovery
 * under two connections, a title only for a file the caller can read now, a selection that replaces,
 * an audit row with no text, pure reads, and that no inventory total moves.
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
const SAVE_RULE = "              where not public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)) then";
const VERSION = "  if (dr.id is null and p_expected_version is not null)\n     or (dr.id is not null and p_expected_version is distinct from dr.version) then";
const REPLACE = "  delete from public.asset_recovery_claim_draft_evidence e\n   where e.draft_id = dr.id and not (e.doc_id = any (v_selected));\n";
const AUDIT_META = "jsonb_build_object('recovery_id', r.id, 'draft_id', dr.id, 'version', dr.version, 'result', v_result,\n                       'evidence_documents', cardinality(v_selected))";
const DRAFT_SELECT = "  select * into dr from public.asset_recovery_claim_drafts where recovery_id = r.id for update;";

// ── --mutants: each deliberately broken copy of 0075 must make this same verification FAIL (exit 1) ──
if (process.argv.includes('--mutants')) {
  const src = readFileSync(find('0075_'), 'utf8');
  const R = (a, b) => (s) => s.replace(a, b);
  const MUTANTS = [
    // ── the gate ──
    ['the gate admits a trustee', R(GATE, GATE.replace("public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'", "not (public.asset_lead_role(r.estate_id, v_uid) = 'executor' or public.is_estate_executor(r.estate_id, v_uid))"))],
    ['the gate admits a professional', R(GATE, GATE.replace("is distinct from 'executor'", "not in ('executor', 'professional')"))],
    ['the gate admits any participant with a role (beneficiary, professional)', R(GATE, GATE.replace("public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'", "public.asset_lead_role(r.estate_id, v_uid) is null"))],
    ['the gate admits the estate owner', R(GATE, GATE.replace("public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'", "(public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor' and not exists (select 1 from public.estates o where o.id = r.estate_id and o.owner_id = v_uid))"))],
    ['the gate is removed', R(GATE, GATE.replace("r.id is null or public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'", 'r.id is null'))],
    ['the gate counts a revoked executor', R(GATE, GATE.replace("public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'", "not exists (select 1 from public.estate_designations z where z.estate_id = r.estate_id and z.user_id = v_uid and z.designation_type = 'executor')"))],
    ['the gate accepts an executor of ANY estate', R(GATE, GATE.replace("public.asset_lead_role(r.estate_id, v_uid) is distinct from 'executor'", "not exists (select 1 from public.estate_designations z where z.user_id = v_uid and z.designation_type = 'executor' and z.status = 'active')"))],
    ['a nonexistent recovery is told apart from one that is not yours', R(GATE, "if r.id is null then raise exception 'recovery_does_not_exist' using errcode = 'P0001'; end if;\n  " + GATE)],
    ['an outsider is told whether leads are open (open-check before the role)', R("  select * into r from public.asset_recoveries where id = p_recovery_id;\n  -- No such recovery", "  select * into r from public.asset_recoveries where id = p_recovery_id;\n  if r.id is not null and not public.asset_leads_open(r.estate_id) then raise exception 'leads_not_open' using errcode = 'P0001'; end if;\n  -- No such recovery")],
    ['leads being closed is not checked', R(OPEN, "  return r;")],
    ['the role is not asked again after the lock', R(RECHECK, "  end if;")],
    // ── titles and usability ──
    ['the title of a saved document comes from can_access_document (the 0074 defect)', R("then jsonb_build_object('doc_id', x.doc_id, 'title', x.title, 'usable', true)\n                      else jsonb_build_object('doc_id', null, 'title', null, 'usable', false) end", "then jsonb_build_object('doc_id', x.doc_id, 'title', x.title, 'usable', true)\n                      else jsonb_build_object('doc_id', null, 'title', case when public.can_access_document(x.doc_id) then x.title end, 'usable', false) end")],
    ['usable comes from can_access_document', R(GET_USABLE, '(public.can_access_document(e.doc_id) or d.owner_id = v_uid) as usable')],
    ['every saved document is usable', R(GET_USABLE, 'true as usable')],
    ['an unusable item still carries its document id', R("else jsonb_build_object('doc_id', null, 'title', null, 'usable', false) end", "else jsonb_build_object('doc_id', x.doc_id, 'title', null, 'usable', false) end")],
    ['an unusable item still carries its title', R("else jsonb_build_object('doc_id', null, 'title', null, 'usable', false) end", "else jsonb_build_object('doc_id', null, 'title', x.title, 'usable', false) end")],
    ['an unusable item is left out of the draft', R("                 where e.draft_id = dr.id) x));", "                 where e.draft_id = dr.id) x where x.usable));")],
    ['options come from can_access_document', R(OPT_RULE, "       and (public.can_access_document(d.id) or d.owner_id = v_uid)));")],
    ['options list every document of the estate', R(OPT_RULE, '       ));')],
    ['options are ordered by doc id only', R("order by d.title, d.id)", 'order by d.id)')],
    ['a save accepts a document the caller can only see the title of (can_access_document)', R(SAVE_RULE, "              where not (public.can_access_document(sel.doc_id) or exists (select 1 from public.documents o where o.id = sel.doc_id and o.owner_id = v_uid and o.estate_id = r.estate_id))) then")],
    ['a save accepts any document', R(SAVE_RULE, '              where false) then')],
    ['a save accepts a document of another estate the caller can review', R(SAVE_RULE, "              where not public.asset_lead_can_review_document(sel.doc_id, (select d.estate_id from public.documents d where d.id = sel.doc_id), v_uid)) then")],
    // ── the draft ──
    ['the version is not checked', R(VERSION, '  if false then')],
    ['a first save may claim a version', R(VERSION, '  if (dr.id is not null and p_expected_version is distinct from dr.version) then')],
    ['the version is not bumped on save', R("set institution_name = v_inst, request_note = v_note, version = version + 1,", 'set institution_name = v_inst, request_note = v_note, version = version,')],
    ['a second draft is allowed (unique dropped, existing draft not looked up)', (s) => s.replace("  constraint asset_recovery_claim_drafts_recovery_key unique (recovery_id),\n", '').replace(DRAFT_SELECT, '  dr := null;')],
    ['the recovery is not locked (first saves race)', R("    perform public.asset_leads_take_lock(r.estate_id);\n    select * into r from public.asset_recoveries where id = p_recovery_id for update;", '    select * into r from public.asset_recoveries where id = p_recovery_id;')],
    ['the selection is not replaced (dropped documents stay)', R(REPLACE, '')],
    ['the selection is cleared and re-added (a kept document loses its order)', R(REPLACE, '  delete from public.asset_recovery_claim_draft_evidence e where e.draft_id = dr.id;\n')],
    ['the note is written to the audit log', R(AUDIT_META, AUDIT_META.replace("'evidence_documents', cardinality(v_selected))", "'evidence_documents', cardinality(v_selected), 'request_note', v_note)"))],
    ['the institution name is written to the audit log', R(AUDIT_META, AUDIT_META.replace("'evidence_documents', cardinality(v_selected))", "'evidence_documents', cardinality(v_selected), 'institution_name', v_inst)"))],
    ['a save is not audited', R("  perform public.write_audit('asset_recovery.claim_draft_saved'", "  perform public.write_audit('asset_recovery.claim_draft_noted'")],
    ['text is not trimmed', (s) => s.replace("  v_inst     text := nullif(btrim(coalesce(p_institution_name, '')), '');\n  v_note     text := nullif(btrim(coalesce(p_request_note, '')), '');", "  v_inst     text := nullif(coalesce(p_institution_name, ''), '');\n  v_note     text := nullif(coalesce(p_request_note, ''), '');")],
    ['a 201-character institution is accepted (and truncated)', (s) => s.replace("  if v_inst is not null and char_length(v_inst) > 200 then\n    raise exception 'institution_name_too_long' using errcode = 'P0001';\n  end if;", "  v_inst := left(v_inst, 200);")],
    ['a 2001-character note is accepted (and truncated)', (s) => s.replace("  if v_note is not null and char_length(v_note) > 2000 then\n    raise exception 'request_note_too_long' using errcode = 'P0001';\n  end if;", "  v_note := left(v_note, 2000);")],
    ['21 documents are accepted', R('if cardinality(v_selected) > 20 then', 'if cardinality(v_selected) > 21 then')],
    ['duplicates count toward the limit', R('select coalesce(array_agg(distinct x), \'{}\'::uuid[]) into v_selected\n    from unnest(coalesce(p_evidence_doc_ids', 'select coalesce(array_agg(x), \'{}\'::uuid[]) into v_selected\n    from unnest(coalesce(p_evidence_doc_ids')],
    ['a refused save keeps what it wrote (the evidence check is after the write)', (s) => s.replace("  -- One answer for \"cannot review it now\", \"no such document\" and \"another estate's document\".\n  if exists (select 1 from unnest(v_selected) as sel(doc_id)\n              where not public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)) then\n    raise exception 'evidence_not_usable' using errcode = 'P0001';\n  end if;\n", '').replace("  return jsonb_build_object('draft_id', dr.id, 'version', dr.version, 'result', v_result);", "  if exists (select 1 from unnest(v_selected) as sel(doc_id) where not public.asset_lead_can_review_document(sel.doc_id, r.estate_id, v_uid)) then\n    return jsonb_build_object('draft_id', dr.id, 'version', dr.version, 'result', 'evidence_not_usable');\n  end if;\n  return jsonb_build_object('draft_id', dr.id, 'version', dr.version, 'result', v_result);")],
    // ── the read ──
    ['the read exposes the asset value', R("      'institution_name', a.institution_name),\n    'next_action'", "      'institution_name', a.institution_name, 'approximate_value_cents', a.approximate_value_cents),\n    'next_action'")],
    ['the read exposes the asset sensitivity', R("      'institution_name', a.institution_name),\n    'next_action'", "      'institution_name', a.institution_name, 'sensitivity', a.sensitivity),\n    'next_action'")],
    ['next_action is always prepare_claim_draft', R("case when dr.id is null then 'prepare_claim_draft' else 'continue_claim_draft' end", "'prepare_claim_draft'")],
    ['updated_by_me is true for anyone', R("'updated_by_me', dr.updated_by = v_uid,", "'updated_by_me', true,")],
    ['the read writes an audit row', R("  r := public.asset_recovery_claim_door(p_recovery_id, false);\n  select * into a from public.estate_assets", "  r := public.asset_recovery_claim_door(p_recovery_id, false);\n  perform public.write_audit('asset_recovery.read', 'asset_recoveries', r.id, r.estate_id, '{}'::jsonb);\n  select * into a from public.estate_assets")],
    ['options record a file open', R("  r := public.asset_recovery_claim_door(p_recovery_id, false);\n  return jsonb_build_object('documents', (", "  r := public.asset_recovery_claim_door(p_recovery_id, false);\n  perform count(*) from public.documents d, lateral public.authorize_document_file_open(d.id) where d.estate_id = r.estate_id and public.asset_lead_can_review_document(d.id, r.estate_id, v_uid);\n  return jsonb_build_object('documents', (")],
    // ── who may call ──
    ['the internal door is callable by clients', R('revoke execute on function public.asset_recovery_claim_door(uuid, boolean) from public, anon, authenticated, service_role;', 'revoke execute on function public.asset_recovery_claim_door(uuid, boolean) from public, anon, service_role;')],
    ['anon may save', R('revoke execute on function public.save_recovery_claim_draft(uuid, integer, text, text, uuid[]) from public, anon, service_role;', 'revoke execute on function public.save_recovery_claim_draft(uuid, integer, text, text, uuid[]) from public, service_role;')],
    ['the server connection may read', R('revoke execute on function public.get_asset_recovery(uuid) from public, anon, service_role;', 'revoke execute on function public.get_asset_recovery(uuid) from public, anon;')],
    ['signed-in people are not granted the options', R('grant  execute on function public.list_recovery_claim_evidence_options(uuid) to authenticated;', '')],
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
const DOC_EXEC = D(1), DOC_G = D(2), DOC_V = D(3), DOC_TITLE = D(4), DOC_NEVER = D(5), DOC_FOREIGN = D(6), DOC_EXEC_FOREIGN = D(7), DOC_EXEC2 = D(8), DOC_FOREIGN_OPEN = D(9);
const TITLE = { [DOC_EXEC]: 'Harbor statement KXQ-1', [DOC_G]: 'Granted letter KXQ-2', [DOC_V]: 'Viewable deed KXQ-3', [DOC_TITLE]: 'Title-only policy KXQ-4', [DOC_NEVER]: 'Sealed will KXQ-5', [DOC_FOREIGN]: 'Other estate file KXQ-6', [DOC_EXEC_FOREIGN]: 'Own upload elsewhere KXQ-7', [DOC_EXEC2]: 'Second statement KXQ-8', [DOC_FOREIGN_OPEN]: 'Openable elsewhere KXQ-9' };
const GRANT_FO = '0b750000-0000-4000-8000-000000000004', GRANT_G = '0b750000-0000-4000-8000-000000000001', GRANT_V = '0b750000-0000-4000-8000-000000000002', GRANT_TITLE = '0b750000-0000-4000-8000-000000000003';
const NO_RECOVERY = '0c750000-0000-4000-8000-000000000999';
const NAMES = { [OWNER]: 'OWNER', [EXEC]: 'EXEC', [ESTATE]: 'ESTATE', ...Object.fromEntries(Object.keys(TITLE).map((d) => [d, Object.entries({ DOC_EXEC, DOC_G, DOC_V, DOC_TITLE, DOC_NEVER, DOC_FOREIGN, DOC_EXEC_FOREIGN, DOC_EXEC2, DOC_FOREIGN_OPEN }).find(([, v]) => v === d)[0]])) };
/** Measured output with every uuid replaced by a name (fixture) or a placeholder (generated): no id is printed. */
const redact = (s) => String(s).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (u) => NAMES[u] ? `<${NAMES[u]}>` : '<id>').replace(/\d{4}-\d{2}-\d{2}T[\d:.]+\+00:00/g, '<time>');
const isId = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v ?? '');

const getSql = (r) => `select public.get_asset_recovery(${r == null ? 'null' : lit(r)})`;
const optSql = (r) => `select public.list_recovery_claim_evidence_options(${r == null ? 'null' : lit(r)})`;
const uuidArray = (docs) => (docs == null ? 'null' : `array[${docs.map((d) => `'${d}'`).join(', ')}]::uuid[]`);
const saveSql = (r, v, inst, note, docs) => `select public.save_recovery_claim_draft(${r == null ? 'null' : lit(r)}, ${v == null ? 'null' : v}, ${lit(inst)}, ${lit(note)}, ${uuidArray(docs)})`;
const parse = (v) => { if (String(v).startsWith('refused:')) return { refused: v.slice(8) }; try { return { raw: v, ...JSON.parse(v) }; } catch { return { refused: `unparseable: ${v}` }; } };
const get = (uid, r) => parse(as(uid, getSql(r)));
const opts = (uid, r) => parse(as(uid, optSql(r)));
const save = (uid, r, v, inst, note, docs) => parse(as(uid, saveSql(r, v, inst, note, docs)));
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
  // The inventory totals a draft must not move are computed by the CURRENT readers. 0074 is deliberately absent.
  for (const p of ['0064_', '0065_', '0066_', '0067_', '0068_', '0069_', '0071_', '0072_', '0073_']) must(psql(readFileSync(find(p), 'utf8')), `migration ${p}`);
  check(q(`select count(*) from pg_proc where proname in ('list_death_verification_evidence', 'vault_document_disclosure')`) === '0', 'the database has NO 0074 routine — what follows proves 0075 stands without it');
  must(psql(`alter table storage.objects add column if not exists metadata jsonb, add column if not exists created_at timestamptz default now();
    insert into storage.buckets (id, name) values ('documents', 'documents') on conflict do nothing;
    create or replace function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('app.uid', true), '')::uuid $fn$;
    alter role service_role bypassrls;
    -- ★ AS ON A HOSTED PROJECT: every new function and table in public is handed to the three API roles
    --   by default. 0075's own revokes are therefore what keeps a client out — and are what is tested.
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`), 'verification overrides');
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
    ${docRow(DOC_EXEC, EXEC, { kind: 'claim-evidence' })} ${docRow(DOC_EXEC2, EXEC, { kind: 'claim-evidence' })}
    ${docRow(DOC_G, OWNER)} ${docRow(DOC_V, OWNER)} ${docRow(DOC_TITLE, OWNER)} ${docRow(DOC_NEVER, OWNER, { sensitivity: 'sealed' })}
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
    -- In ANOTHER estate the executor can open one file too (granted by that estate's owner): reviewable there, never here.
    insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values
      ('${GRANT_FO}', '${ESTATE2}', '${EXEC}', 'beneficiary', '${DOC_FOREIGN_OPEN}', null, 'full_detail', 'immediately', 'active', '${OTHER_OWNER}');
    insert into public.document_file_view_approvals (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id) values
      ('${ESTATE2}', '${DOC_FOREIGN_OPEN}', '${EXEC}', '${GRANT_FO}', 1, '${'c'.repeat(64)}', '${OTHER_OWNER}');
    insert into public.estate_assets (estate_id, created_by, category, subtype, label, sensitivity, approximate_value_cents, currency)
      values ('${ESTATE}', '${OWNER}', 'bankAccount', 'savingsAccount', 'Everyday savings', 'low', 100000, 'USD');
    -- RELEASED, the way the 0073 verifier releases an estate.
    insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'released'), ('${ESTATE2}', 'released');`), 'synthetic estates, people, documents, grants and approvals');
  say(`bootstrap applied: ${phases.length} phases + 0064–0069, 0071, 0072, 0073 (no 0074)`);

  const firstRow = (sql) => { const r = run(undefined, sql); if (!r.ok) throw new Error(`runbook query failed: ${r.err}`); return (r.rows[0] ?? []).join(' | '); };
  const fingerprint = () => q(`select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc) || coalesce(p.proacl::text, '-'), ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname not in ('asset_recovery_claim_door', 'get_asset_recovery', 'list_recovery_claim_evidence_options', 'save_recovery_claim_draft')`);
  const tablesFp = () => q(`select md5(coalesce(string_agg(c.oid::regclass::text || c.relkind::text || coalesce(c.relacl::text, '-') || c.relrowsecurity::text, ',' order by c.oid::regclass::text), '')) || ':' || (select count(*) from pg_policies) || ':' || (select count(*) from pg_trigger where not tgisinternal) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname not like 'asset_recovery_claim_draft%'`);

  // ══ P · applying 0075 ══
  say('\n── P · 0075 applies after 0073, adds its four routines and two tables, and changes nothing else ──');
  check(firstRow(runbookSql('preflight-0075')) === '0 | 0 | read committed', `the runbook preflight, before applying: ${firstRow(runbookSql('preflight-0075'))}`);
  check(/does not exist/.test(run(EXEC, getSql(NO_RECOVERY)).err), 'before 0075 the read does not exist');
  const fpBefore = fingerprint(), tfpBefore = tablesFp();
  const sql0075 = readFileSync(M0075, 'utf8');
  must(exec(['-1'], sql0075), '0075 as one transaction');
  must(exec(['-1'], sql0075), '0075 a second time');
  const POST_EXPECTED = '2 | 2 | 0 | 0 | 1 | 4 | 3 | 0 | 0 | 1 | 0';
  check(firstRow(runbookSql('postcheck-0075')) === POST_EXPECTED, `the runbook postcheck answers as documented: ${firstRow(runbookSql('postcheck-0075'))}`);
  check(firstRow(runbookSql('preflight-0075')) === '0 | 6 | read committed', 'the preflight now reports 0075 as applied (four routines, two tables)');
  check(fingerprint() === fpBefore, 'every other routine — every 0073 routine, start_asset_recovery included — is byte-identical, privileges included');
  check(tablesFp() === tfpBefore, 'every other table, privilege, RLS setting, policy and trigger is unchanged');

  try {
  // ══ a · lead → asset → recovery, through 0073's real routines ══
  say('\n── a · an executor confirms an asset from a lead, starts recovery twice, and reads it ──');
  const LEAD = real(BEN, `select public.submit_asset_lead('${ESTATE}', 'Dana mentioned a credit union account', 'Harbor Credit Union')`, 'beneficiary reports a lead');
  real(EXEC, `select public.start_asset_lead_investigation('${LEAD}')`, 'investigate');
  real(EXEC, `select public.attach_asset_lead_evidence('${LEAD}', '${DOC_EXEC}')`, 'attach');
  const ASSET = real(EXEC, `select public.verify_asset_lead('${LEAD}', 'bankAccount', 'savingsAccount', 'Harbor savings', array['${DOC_EXEC}']::uuid[], 'Harbor Credit Union', 4200000, 'USD')`, 'confirm the asset');
  const s1 = JSON.parse(real(EXEC, `select public.start_asset_recovery('${LEAD}')`, 'start recovery'));
  const s2 = JSON.parse(real(EXEC, `select public.start_asset_recovery('${LEAD}')`, 'start recovery again'));
  const REC = s1.id;
  check(s1.result === 'started' && s2.result === 'already_started' && s2.id === REC && isId(REC) && q(`select count(*) from public.asset_recoveries`) === '1', 'a · start → "started"; start again → "already_started" with the SAME id; one recovery row');
  const g0 = get(EXEC, REC);
  say(`     measured a: ${redact(g0.raw)}`);
  check(!g0.refused && keys(g0) === 'asset,draft,id,lead_id,next_action,started_at,status' && keys(g0.asset) === 'category,id,institution_name,label,subtype', `a · exactly the documented keys, top level and asset (${keys(g0)} / ${keys(g0.asset)})`);
  check(g0.id === REC && g0.status === 'open' && g0.lead_id === LEAD && g0.asset.id === ASSET && g0.asset.label === 'Harbor savings' && g0.asset.category === 'bankAccount' && g0.asset.subtype === 'savingsAccount' && g0.asset.institution_name === 'Harbor Credit Union', 'a · the recovery and the asset as the executor confirmed it');
  check(g0.next_action === 'prepare_claim_draft' && g0.draft === null && /"draft": null/.test(g0.raw), 'a · next_action prepare_claim_draft, draft null');
  check(!/4200000|sealed|sensitivity|approximate|value/.test(g0.raw), 'a · no value and no sensitivity anywhere in the answer');
  check(get(EXEC2, REC).id === REC, 'a · a second active executor of the estate reads the same recovery');

  // ══ positive controls for what the routines may say about documents ══
  const review = (doc, uid = EXEC) => q(`select public.asset_lead_can_review_document('${doc}', '${ESTATE}', '${uid}')`);
  const canSee = (doc) => as(EXEC, `select public.can_access_document('${doc}')`);
  check(review(DOC_EXEC) === 't' && review(DOC_G) === 't' && review(DOC_V) === 't' && review(DOC_TITLE) === 'f' && review(DOC_NEVER) === 'f' && review(DOC_FOREIGN) === 'f',
    'the fixture is what the checks assume: the executor can review DOC_EXEC, DOC_G and DOC_V, and not DOC_TITLE, DOC_NEVER or another estate\'s');
  check(canSee(DOC_TITLE) === 't' && canSee(DOC_NEVER) === 'f', '…and the canonical document rule DOES disclose DOC_TITLE to them — a title without a readable file, which is what a can_access_document rule would wrongly accept');
  const o0 = opts(EXEC, REC);
  say(`     measured options: ${redact(o0.raw)}`);
  check(keys(o0) === 'documents' && o0.documents.map((d) => d.doc_id).join() === [DOC_G, DOC_EXEC, DOC_EXEC2, DOC_V].join() && o0.documents.every((d) => keys(d) === 'doc_id,title' && d.title === TITLE[d.doc_id]), 'options: exactly the four reviewable documents of this estate, ordered by title, each {doc_id, title}');
  check(!o0.raw.includes(TITLE[DOC_TITLE]) && !o0.raw.includes(TITLE[DOC_EXEC_FOREIGN]) && !o0.raw.includes(TITLE[DOC_NEVER]), 'options leave out the title-only document, the sealed one, and the executor\'s own upload in another estate');

  // ══ b · save, and a new session ══
  say('\n── b · the first save creates v1; a new session reads it back ──');
  const auditsBefore = Number(q(`select count(*) from public.audit_logs where action = 'asset_recovery.claim_draft_saved'`));
  const NOTE = 'Ask for the closing balance ZRNQ-note';
  const c1 = save(EXEC, REC, null, '  Harbor Credit Union — Claims  ', `  ${NOTE}  `, [DOC_G, DOC_G]);
  say(`     measured b (save): ${redact(c1.raw)}`);
  check(!c1.refused && keys(c1) === 'draft_id,result,version' && c1.result === 'created' && c1.version === 1 && isId(c1.draft_id), `b · first save → created, version 1 (${c1.refused ?? c1.result})`);
  const g1 = get(EXEC, REC);   // its own connection: a new session for the same person
  say(`     measured b (read): ${redact(g1.raw)}`);
  check(g1.next_action === 'continue_claim_draft' && keys(g1.draft) === 'evidence,id,institution_name,request_note,updated_at,updated_by_me,version', 'b · next_action continue_claim_draft; the draft has exactly the documented keys');
  check(g1.draft.id === c1.draft_id && g1.draft.version === 1 && g1.draft.institution_name === 'Harbor Credit Union — Claims' && g1.draft.request_note === NOTE && g1.draft.updated_by_me === true, 'b · a new session reads the same draft unchanged — text trimmed, marked as the caller\'s');
  check(g1.draft.evidence.length === 1 && keys(g1.draft.evidence[0]) === 'doc_id,title,usable' && g1.draft.evidence[0].doc_id === DOC_G && g1.draft.evidence[0].title === TITLE[DOC_G] && g1.draft.evidence[0].usable === true, 'b · the one reviewable document (sent twice) is saved once: {doc_id, title, usable: true}');
  const g1b = get(EXEC2, REC);
  check(g1b.draft?.id === c1.draft_id && g1b.draft.updated_by_me === false, 'b · the second executor reads the same draft, NOT marked as theirs');
  const meta = q(`select metadata::text from public.audit_logs where action = 'asset_recovery.claim_draft_saved' order by id desc limit 1`);
  check(Number(q(`select count(*) from public.audit_logs where action = 'asset_recovery.claim_draft_saved'`)) === auditsBefore + 1 && JSON.parse(meta).evidence_documents === 1 && JSON.parse(meta).result === 'created', 'b · one audit row for the save, with a count of documents');
  check(Object.keys(JSON.parse(meta)).sort().join() === 'draft_id,evidence_documents,recovery_id,result,version' && !/ZRNQ|Harbor|Claims/.test(meta), 'b · the audit row has ids, the version, the result and a count — and neither the note nor the institution name');
  check(/ZRNQ/.test(q(`select request_note from public.asset_recovery_claim_drafts`)), '…positive control: the note IS stored, so its absence from the audit row means something');

  // ══ c · one draft, ever; versions; two connections ══
  say('\n── c · repeats never make a second draft; a stale version changes nothing; two first saves ──');
  for (let i = 0; i < 3; i++) real(EXEC, `select public.start_asset_recovery('${LEAD}')`, 'start again');
  const v2 = save(EXEC, REC, 1, 'Harbor Credit Union', NOTE, [DOC_G, DOC_EXEC]);
  check(v2.result === 'saved' && v2.version === 2 && v2.draft_id === c1.draft_id, 'c · a save at the current version → saved, v2, the same draft');
  // The second executor cannot read the first executor's own upload, nor DOC_G (no grant of their own).
  const e2 = get(EXEC2, REC);
  check(e2.draft?.version === 2 && e2.draft.evidence.length === 2 && e2.draft.evidence.every((e) => e.doc_id === null && e.title === null && e.usable === false) && !e2.raw.includes(TITLE[DOC_G]) && !e2.raw.includes(TITLE[DOC_EXEC]),
    'c · the SECOND executor reads v2 with both documents as {null, null, usable: false} — titles are per caller, and they can review neither');
  check(save(EXEC2, REC, 2, 'Harbor Credit Union', NOTE, [DOC_G, DOC_EXEC]).refused === 'evidence_not_usable', 'c · so they cannot re-save that selection (evidence_not_usable)…');
  const v3 = save(EXEC2, REC, 2, 'Harbor Credit Union', NOTE, []);
  check(v3.result === 'saved' && v3.version === 3 && v3.draft_id === c1.draft_id, '…but may continue the draft without it: saved, v3, the same draft');
  check(counts() === `1/0/1/2`, `c · after three more starts and three more saves: 1 draft, 0 evidence rows, 1 recovery, 2 assets (${counts()})`);
  const before = draftRow(), auditsC = q(`select count(*) from public.audit_logs`);
  const stale = [save(EXEC, REC, 2, 'X', 'stale', []), save(EXEC, REC, null, 'X', 'stale', []), save(EXEC, REC, 4, 'X', 'stale', [])];
  check(stale.every((x) => x.refused === 'draft_changed') && draftRow() === before && q(`select count(*) from public.audit_logs`) === auditsC, 'c · stale version 2, null (as if new) and a future 4 → draft_changed, and the draft, its evidence and the audit log are unchanged');
  check(get(EXEC2, REC).draft?.updated_by_me === true && get(EXEC, REC).draft?.updated_by_me === false, 'c · updated_by_me follows the last saver (the second executor saved v3)');
  // Two connections create the FIRST draft of another recovery at the same moment.
  const R2_ASSET = q(`insert into public.estate_assets (estate_id, created_by, category, subtype, label, sensitivity, currency, verification_status) values ('${ESTATE2}', '${OTHER_EXEC}', 'bankAccount', 'savingsAccount', 'Birch savings', 'sealed', 'USD', 'verified') returning id`);
  const R2_LEAD = q(`insert into public.asset_leads (estate_id, submitted_by, submitter_role, summary, status, verified_by, verified_at, verified_asset_id) values ('${ESTATE2}', '${OTHER_EXEC}', 'executor', 'Birch lead', 'verified', '${OTHER_EXEC}', now(), '${R2_ASSET}') returning id`);
  const REC2 = q(`insert into public.asset_recoveries (estate_id, asset_id, lead_id, opened_by) values ('${ESTATE2}', '${R2_ASSET}', '${R2_LEAD}', '${OTHER_EXEC}') returning id`);
  check(save(OTHER_EXEC, REC2, 1, 'Claims a version', null, []).refused === 'draft_changed' && save(OTHER_EXEC, REC2, 0, null, null, []).refused === 'draft_changed' && q(`select count(*) from public.asset_recovery_claim_drafts where recovery_id = '${REC2}'`) === '0',
    'c · a FIRST save that claims a version (1, or 0) → draft_changed, and no draft is created');
  const A = await new Session().init(OTHER_EXEC), B = await new Session().init(OTHER_EXEC);
  await A.run('begin'); const ra = await A.run(saveSql(REC2, null, 'First', null, []));
  let doneB = false; const pb = B.start(saveSql(REC2, null, 'Second', null, [])).then((v) => { doneB = true; return v; });
  await sleep(1500); const waited = !doneB;
  await A.run('commit'); const rb = await pb; A.end(); B.end();
  say(`     measured c (race): A ${redact(ra)} · B ${redact(rb)} · B waited ${waited}`);
  check(/"result": "created"/.test(ra) && waited && /draft_changed/.test(rb) && q(`select count(*) from public.asset_recovery_claim_drafts where recovery_id = '${REC2}'`) === '1' && q(`select institution_name from public.asset_recovery_claim_drafts where recovery_id = '${REC2}'`) === 'First',
    'c · two connections creating the first draft at once: A creates, B WAITS on the lock and is then told draft_changed — exactly one draft, A\'s');

  const badStatus = run(undefined, `update public.asset_recovery_claim_drafts set status = 'submitted' where recovery_id = '${REC2}'`);
  check(!badStatus.ok && /asset_recovery_claim_drafts_status_check/.test(badStatus.err) && q(`select string_agg(distinct status, ',') from public.asset_recovery_claim_drafts`) === 'draft', `c · even a direct table write cannot store a status other than 'draft' (${badStatus.err.slice(0, 90)})`);

  // ══ field rules ══
  say('\n── the fields ──');
  const v4 = save(EXEC, REC, 3, 'x'.repeat(200), 'y'.repeat(2000), []);
  check(v4.result === 'saved' && v4.version === 4 && get(EXEC, REC).draft.evidence.length === 0, '200 and 2000 characters are accepted; an empty selection REPLACES the previous two documents with none');
  const fb = draftRow();
  check(save(EXEC, REC, 4, 'x'.repeat(201), null, []).refused === 'institution_name_too_long' && save(EXEC, REC, 4, null, 'y'.repeat(2001), []).refused === 'request_note_too_long' && draftRow() === fb, '201 → institution_name_too_long; 2001 → request_note_too_long; nothing changes');
  check(save(EXEC, REC, 4, `  ${'x'.repeat(200)}  `, null, []).version === 5, 'the limit is on the trimmed text (200 characters inside spaces is accepted)');
  const many = Array.from({ length: 21 }, (_, i) => D(100 + i));
  check(save(EXEC, REC, 5, null, null, many).refused === 'too_much_evidence' && save(EXEC, REC, 5, null, null, [...many.slice(0, 20), ...many.slice(0, 20)]).refused === 'evidence_not_usable', '21 distinct documents → too_much_evidence; 20 distinct sent twice is under the limit (and then refused only because they do not exist)');
  const empty = save(EXEC, REC, 5, '   ', '', null);
  const ge = get(EXEC, REC);
  check(empty.version === 6 && ge.draft.institution_name === null && ge.draft.request_note === null && ge.draft.evidence.length === 0 && /"institution_name": null/.test(ge.raw), 'a draft may be saved empty: whitespace and empty text become null, no evidence');

  // ══ d · loss of access ══
  say('\n── d · a saved document the executor can no longer review ──');
  const v7 = save(EXEC, REC, 6, 'Harbor Credit Union', NOTE, [DOC_EXEC2, DOC_G, DOC_V]);
  const gd0 = get(EXEC, REC);
  say(`     measured d (before): ${redact(JSON.stringify(gd0.draft?.evidence))}`);
  check(v7.version === 7 && gd0.draft.evidence.length === 3 && gd0.draft.evidence.every((e) => e.usable && e.title === TITLE[e.doc_id]) && gd0.raw.includes(TITLE[DOC_G]) && gd0.raw.includes(TITLE[DOC_V]),
    'd · POSITIVE CONTROL: three usable documents, and both titles ARE in the serialized response');
  const opensPre = opens();
  const realOpen = as(EXEC, `select count(*) from public.authorize_document_file_open('${DOC_V}')`);
  check(realOpen === '1' && Number(opens().split('/')[0]) === Number(opensPre.split('/')[0]) + 1, `d · POSITIVE CONTROL: a REAL open authorization does record an attempt (${realOpen}; ${opensPre} → ${opens()}) — so a zero below means something`);
  const opensBefore = opens();
  // DOC_V: the owner turns off file viewing — the full-detail grant stays, so the Vault still shows the title.
  real(OWNER, `select public.turn_off_document_file_view('${GRANT_V}')`, 'owner turns off file viewing on DOC_V');
  // DOC_G: the owner withdraws the grant itself.
  real(OWNER, `select count(*) from public.revoke_document_grant('${GRANT_G}')`, 'owner revokes the grant on DOC_G');
  check(review(DOC_V) === 'f' && canSee(DOC_V) === 't' && review(DOC_G) === 'f' && canSee(DOC_G) === 'f', 'd · now: DOC_V is NOT reviewable although the Vault still discloses its title; DOC_G is neither');
  const gd1 = get(EXEC, REC);
  say(`     measured d (after):  ${redact(JSON.stringify(gd1.draft?.evidence))}`);
  const ev = gd1.draft?.evidence ?? [];
  check(gd0.draft.evidence.map((e) => e.doc_id).join() === [DOC_G, DOC_V, DOC_EXEC2].join() && ev.length === 3 && ev[2].doc_id === DOC_EXEC2 && ev[2].usable === true && ev[2].title === TITLE[DOC_EXEC2] && ev.slice(0, 2).every((e) => e.doc_id === null && e.title === null && e.usable === false && keys(e) === 'doc_id,title,usable'),
    'd · the next read: the two documents come back as {doc_id: null, title: null, usable: false}, in their place; the still-reviewable one is unchanged');
  check(![TITLE[DOC_G], TITLE[DOC_V], DOC_G, DOC_V].some((x) => gd1.raw.includes(x)), 'd · neither title nor document id is anywhere in the ENTIRE serialized response');
  const od = opts(EXEC, REC);
  check(od.documents.map((d) => d.doc_id).join() === [DOC_EXEC, DOC_EXEC2].join() && !od.raw.includes(TITLE[DOC_V]) && !od.raw.includes(TITLE[DOC_G]), 'd · options no longer list either');
  const fd = draftRow();
  check(save(EXEC, REC, 7, 'Harbor', null, [DOC_EXEC, DOC_V]).refused === 'evidence_not_usable' && save(EXEC, REC, 7, 'Harbor', null, [DOC_G]).refused === 'evidence_not_usable' && draftRow() === fd, 'd · a save naming either → evidence_not_usable, and the draft is unchanged');
  check(q(`select public.asset_lead_can_review_document('${DOC_FOREIGN_OPEN}', '${ESTATE2}', '${EXEC}')`) === 't', 'd · (the executor CAN review DOC_FOREIGN_OPEN — in its own estate)');
  check([DOC_TITLE, DOC_NEVER, DOC_FOREIGN, DOC_EXEC_FOREIGN, DOC_FOREIGN_OPEN, D(997)].every((doc) => save(EXEC, REC, 7, null, null, [DOC_EXEC, doc]).refused === 'evidence_not_usable') && draftRow() === fd,
    'd · a document the executor never could review (title-only, sealed), another estate\'s, their own upload in another estate, one they CAN review in another estate, and one that does not exist → the same evidence_not_usable');
  check(opens() === opensBefore.split('/')[0] + '/' + (Number(opensBefore.split('/')[1]) + 2), `d · reading, listing options and the refused saves wrote no file-open attempt and no audit row (only the owner's two actions are in the log: ${opensBefore} → ${opens()})`);
  const keptAt = q(`select added_at from public.asset_recovery_claim_draft_evidence where doc_id = '${DOC_EXEC2}'`);
  const v8 = save(EXEC, REC, 7, 'Harbor Credit Union', NOTE, [DOC_EXEC, DOC_EXEC2]);
  const g8 = get(EXEC, REC);
  check(v8.version === 8 && g8.draft.evidence.map((e) => e.doc_id).join() === [DOC_EXEC2, DOC_EXEC].join() && q(`select count(*) from public.asset_recovery_claim_draft_evidence where draft_id = '${c1.draft_id}'`) === '2' && q(`select added_at from public.asset_recovery_claim_draft_evidence where doc_id = '${DOC_EXEC2}'`) === keptAt,
    'd · dropping the unusable two and adding another REPLACES the selection exactly: the kept document keeps its original time and stays first — although its id sorts after the new one');

  // ══ e/f · the one refusal ══
  say('\n── e/f · revoked executor, and everyone else: byte-identical to a recovery that does not exist ──');
  const ALL = (r) => [getSql(r), optSql(r), saveSql(r, 8, 'x', null, [])];
  const reference = ALL(NO_RECOVERY).map((sql) => fullError(EXEC, sql));
  check(reference.every((e) => /^ERROR:\s+P0001: recovery_not_found$/m.test(e) && !/DETAIL|HINT/.test(e)), `a recovery that does not exist: P0001 recovery_not_found on all three, no detail, no hint (${reference[0].split('\n')[0]})`);
  const same = (uid, r) => ALL(r).map((sql) => fullError(uid, sql)).every((e, i) => e === reference[i]);
  const fe = draftRow();
  must(psql(`update public.estate_designations set status = 'revoked', revoked_at = now() where estate_id = '${ESTATE}' and user_id = '${EXEC}' and status = 'active';`), 'revoke the executor');
  check(q(`select public.asset_lead_role('${ESTATE}', '${EXEC}') is null`) === 't' && same(EXEC, REC) && draftRow() === fe, 'e · the executor\'s designation is revoked: all three routines answer exactly as for a recovery that does not exist, and nothing changes');
  must(psql(designate(ESTATE, EXEC)), 're-designate');
  // A save that passed the gate and is WAITING on the estate lock while the designation is revoked must be refused after the lock.
  const Adm = new Session(); await Adm.run('\\set VERBOSITY terse');
  await Adm.run('begin'); await Adm.run(`select public.asset_leads_take_lock('${ESTATE}')`);
  const Bx = await new Session().init(EXEC);
  let doneX = false; const px = Bx.start(saveSql(REC, 8, 'Raced', null, [])).then((v) => { doneX = true; return v; });
  await sleep(1500); const waitedX = !doneX;
  await Adm.run(`update public.estate_designations set status = 'revoked', revoked_at = now() where estate_id = '${ESTATE}' and user_id = '${EXEC}' and status = 'active'`);
  await Adm.run('commit'); const rx = await px; Adm.end(); Bx.end();
  say(`     measured e (race): save waited ${waitedX} · then ${redact(rx)}`);
  check(waitedX && /recovery_not_found/.test(rx) && draftRow() === fe, 'e · a save already past the first check, waiting on the lock while the designation is revoked, is refused AFTER the lock (recovery_not_found) and writes nothing');
  must(psql(designate(ESTATE, EXEC)), 're-designate again');
  check(get(EXEC, REC).draft?.version === 8, 'e · …and they read it again once re-designated (positive control for the refusal)');
  for (const [who, uid, r] of [['an unrelated account', STRANGER, REC], ['the estate owner', OWNER, REC], ['a beneficiary of the estate', BEN, REC], ['a professional of the estate', PRO, REC],
    ['a trustee-only designee of the estate', TRUSTEE, REC], ['another estate\'s executor', OTHER_EXEC, REC], ['this estate\'s executor, on another estate\'s recovery', EXEC, REC2], ['the executor, with no recovery id', EXEC, null]]) {
    check(same(uid, r), `f · ${who}: all three byte-identical to a nonexistent recovery`);
  }
  check(q(`select public.is_estate_executor('${ESTATE}', '${TRUSTEE}')`) === 't', 'f · (the trustee IS a fiduciary by the canonical predicate — refused because 0073\'s executor rule is stricter, as required)');
  check(draftRow() === fe && q(`select count(*) from public.asset_recovery_claim_drafts`) === '2', 'f · none of those calls changed anything');
  const noSession = fullError(null, getSql(REC));
  check(/^ERROR:\s+42501: auth_required$/m.test(noSession), `no session: 42501 auth_required, as every 0073 routine (${noSession.split('\n')[0]})`);
  for (const [role, uid] of [['anon', null], ['service_role', null], ['service_role', EXEC]]) {
    check(ALL(REC).every((sql) => /42501: permission denied for function/.test(fullError(uid, sql, role))), `${role}${uid ? ' naming a person' : ''} cannot execute any of the three`);
  }
  check(/42501: permission denied for function asset_recovery_claim_door/.test(fullError(EXEC, `select public.asset_recovery_claim_door('${REC}', false)`)), 'a signed-in person cannot call the internal door');
  check(['asset_recovery_claim_drafts', 'asset_recovery_claim_draft_evidence'].every((t) => /permission denied/.test(run(EXEC, `select count(*) from public.${t}`).err)), 'nor read either table directly');
  // leads not open: only a gated executor learns it
  must(psql(`delete from public.estate_lifecycle where estate_id = '${ESTATE}'; insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'active');`), 'un-release');
  check(ALL(REC).every((sql) => /P0001: leads_not_open/.test(fullError(EXEC, sql))) && same(STRANGER, REC) && same(TRUSTEE, REC) && draftRow() === fe, 'while leads are not open: the executor is told leads_not_open on all three; a stranger and a trustee still get recovery_not_found; nothing changes');
  must(psql(`delete from public.estate_lifecycle where estate_id = '${ESTATE}'; insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'released');`), 're-release');

  // ══ g · nothing in inventory moves ══
  say('\n── g · saving a draft moves no inventory total ──');
  const totals = () => [
    as(OWNER, `select public.get_estate_discovery('${ESTATE}')`), as(OWNER, `select public.get_estate_readiness('${ESTATE}')`),
    as(BEN, `select public.get_estate_discovery('${ESTATE}')`), as(PRO, `select public.get_estate_discovery('${ESTATE}')`), as(EXEC, `select public.get_estate_discovery('${ESTATE}')`),
    q(`select count(*) || ':' || coalesce(sum(approximate_value_cents), 0) from public.estate_assets where estate_id = '${ESTATE}'`), q(`select count(*) from public.estate_asset_documents`),
  ].join('\n§\n');
  const t0 = totals();
  say(`     measured g: assets ${q(`select count(*) || ' rows, sum ' || coalesce(sum(approximate_value_cents), 0) from public.estate_assets where estate_id = '${ESTATE}'`)}`);
  const vg = save(EXEC, REC, 8, 'Harbor Credit Union', 'another note', [DOC_EXEC]);
  const vg2 = save(EXEC, REC, 9, 'Harbor Credit Union', '', [DOC_EXEC, DOC_EXEC2]);
  check(vg.version === 9 && vg2.version === 10 && totals() === t0, 'g · two more saves: the owner\'s, the beneficiary\'s, the professional\'s and the executor\'s discovery payloads, readiness, the asset count and sum, and the asset-document links are byte-identical');
  must(psql(`insert into public.estate_assets (id, estate_id, created_by, category, subtype, label, sensitivity, approximate_value_cents, currency) values ('${D(900)}', '${ESTATE}', '${OWNER}', 'bankAccount', 'savingsAccount', 'Probe', 'low', 777, 'USD');`), 'probe asset');
  const tp = totals();
  must(psql(`delete from public.estate_assets where id = '${D(900)}';`), 'remove probe');
  check(tp !== t0 && tp.split('\n§\n')[0] !== t0.split('\n§\n')[0] && totals() === t0, 'g · POSITIVE CONTROL: adding one real asset DOES change the totals (and removing it restores them) — the comparison can see a change');

  } catch (e) { check(false, `verification threw: ${e.message.slice(0, 300)}`); }

  // ══ the runbook's own SQL ══
  say('\n── the runbook: rollback, and applying again ──');
  must(psql(runbookSql('rollback-0075')), 'runbook rollback');
  check(firstRow(runbookSql('preflight-0075')) === '0 | 0 | read committed' && fingerprint() === fpBefore && tablesFp() === tfpBefore, 'rollback removes the four routines and two tables and leaves every 0073 object and everything else exactly as before');
  check(q(`select count(*) from public.asset_recoveries`) === '2' && parse(as(EXEC, `select public.start_asset_recovery('${q(`select lead_id from public.asset_recoveries where estate_id = '${ESTATE}'`)}')`)).result === 'already_started', '…the recoveries survive, and 0073\'s start still answers already_started');
  must(exec(['-1'], sql0075), '0075 applied again after the rollback');
  check(firstRow(runbookSql('postcheck-0075')) === POST_EXPECTED, 'applying again restores the documented state');
  // Applied where NOTHING hands new functions to signed-in callers by default: the migration's own grants must do it.
  must(psql(runbookSql('rollback-0075') + `\nalter default privileges in schema public revoke execute on functions from authenticated; alter default privileges revoke execute on functions from public;`), 'default privileges withdrawn');
  must(exec(['-1'], sql0075), '0075 applied with no default grants');
  const recId = q(`select id from public.asset_recoveries where estate_id = '${ESTATE}'`);
  check(firstRow(runbookSql('postcheck-0075')) === POST_EXPECTED && get(EXEC, recId).next_action === 'prepare_claim_draft' && opts(EXEC, recId).documents?.length === 2 && save(EXEC, recId, null, null, null, []).result === 'created', 'applied on a database that grants new functions to nobody, the executor can still call all three — the grants are the migration\'s own');

  say(`\n${failures === 0 ? '✓' : '✗'} ${checks} checks, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error(`✗ ${e.message}`);
  process.exitCode = 2;
} finally {
  rm();
}
