#!/usr/bin/env node
/**
 * DEATH-VERIFICATION EVIDENCE, READ BACK — local verification (migration 0074).
 * ════════════════════════════════════════════════════════════════════════════════════════════════
 * Builds a throwaway Postgres container from db/bootstrap + 0074, seeds SYNTHETIC people (fixed uuids,
 * example.test addresses — nobody real) and proves, by execution, what docs/death-evidence-read.md
 * says about `list_death_verification_evidence`: who may call it, that every refusal is the same
 * bytes, what a caller is and is not told about each attachment, that nothing about review ever
 * appears, that a read writes nothing, and that it answers for open and decided cases alike.
 *
 * ★ THE DOCUMENT RULE IS HELD TO THE VAULT'S OWN CODE. For the same caller and document it runs the
 *   Vault list's two reads under RLS and the Vault's own tier rule (lib/vault/documentDisclosure.ts,
 *   the code api/vault/documents.ts calls), and requires the reader to say exactly the same — for every
 *   pairing of a document grant tier with a category grant tier. Nothing there is a hand-written
 *   expectation.
 *
 * Cases are opened, evidence attached, cases cancelled, evidence reviewed and cases decided through the
 * REAL routines. Two things are verification-only and are NOT evidence of anything:
 *   · auth.uid() reads a session setting;
 *   · the admin gate's session-freshness legs (aal2_is_current, token age) are stubbed, so the real
 *     admin review / decision bodies can run. The admin gate has its own suite.
 *
 * ★ IT CANNOT BE POINTED AT A REAL DATABASE. No --database-url, no project ref, no .env read; it talks
 *   only to the container it created (named aw-b3-…), through `docker exec`, and removes it in `finally`.
 * ★ EXITS 2 WITHOUT DOCKER. A runner that cannot execute this fails rather than passing.
 * ★ POSITIVE CONTROLS FIRST: a designee's populated read is proven before any refusal or null is believed.
 *
 * Usage: node scripts/verifyDeathEvidenceRead.mjs [--keep] [--migration <alternative 0074>] [--mutants [--shard k/n] [--only <text>]]
 */
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

for (const f of ['--database-url', '--db-url', '--project-ref', '--linked', '--remote', '--production', '--host', '--dsn']) {
  if (process.argv.some((a) => a.split('=')[0] === f)) { console.error(`REFUSED — ${f} is not accepted. This verification only ever targets a container it creates itself.`); process.exit(2); }
}
const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), '..');
const BOOT = join(ROOT, 'db/bootstrap');
const MIGS = readdirSync(join(ROOT, 'db/migrations'));
const find = (prefix) => { const f = MIGS.find((m) => m.startsWith(prefix)); if (!f) throw new Error(`migration ${prefix}* not found`); return join(ROOT, 'db/migrations', f); };
const migArg = process.argv.indexOf('--migration');
const M0074 = migArg >= 0 && process.argv[migArg + 1] ? resolve(process.argv[migArg + 1]) : find('0074_');
const say = (m) => console.log(m);
const RUNBOOK = join(ROOT, 'docs/death-evidence-read.md');
/** A fenced sql block from the runbook, found by its first-line marker — so what runs here is what an operator would paste. */
const runbookSql = (marker) => { const m = [...readFileSync(RUNBOOK, 'utf8').matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]).filter((b) => b.startsWith(`-- ${marker}`)); if (m.length !== 1) throw new Error(`runbook block "${marker}" found ${m.length} times`); return m[0]; };

const GATE = "if v_estate is null or not public.is_estate_executor(v_estate, v_uid) then\n    raise exception 'not_authorized' using errcode = '42501';";
const READER_HEAD = "create or replace function public.list_death_verification_evidence(p_case uuid)\n returns jsonb\n language plpgsql\n stable\n security definer";
const ROW_RULE = "if not (public.is_estate_owner(v_estate) or public.can_access_document(p_document)) then";
const TITLE_RULE = "if coalesce(v_tier, 'hidden') = 'full_detail' then";
const DOC_LEG = "     and g.document_id = p_document\n";
const CAT_LEG = "       and g.category = 'estate_documents'\n";
const OWN = "  if v_owner = v_uid then\n    return 'title';\n  end if;\n";
const SHOWN = "cross join lateral (select public.vault_document_disclosure(e.document_id) as shown) s";
const DOC_KEY = "'doc_id', case when s.shown in ('row', 'title') then e.document_id else null end";
const TITLE_KEY = "'title', case when s.shown = 'title' then d.title else null end";

// ── --mutants: each deliberately broken copy of 0074 must make this same verification FAIL (exit 1) ──
if (process.argv.includes('--mutants')) {
  const src = readFileSync(find('0074_'), 'utf8');
  const MUTANTS = [
    // ── the gate ──
    ['the gate is removed (any signed-in person may read an existing case)', (s) => s.replace(GATE, GATE.replace('or not public.is_estate_executor(v_estate, v_uid) then', 'then'))],
    ['the gate admits the estate owner', (s) => s.replace(GATE, GATE.replace('or not public.is_estate_executor(v_estate, v_uid) then', 'or not (public.is_estate_executor(v_estate, v_uid) or exists (select 1 from public.estates o where o.id = v_estate and o.owner_id = v_uid)) then'))],
    ['the gate admits anyone the canonical document rule already serves (a grantee)', (s) => s.replace(GATE, GATE.replace('or not public.is_estate_executor(v_estate, v_uid) then', 'or not (public.is_estate_executor(v_estate, v_uid) or exists (select 1 from public.access_grants g where g.estate_id = v_estate and g.grantee_user_id = v_uid and g.status = \'active\')) then'))],
    ['the gate counts a revoked designation', (s) => s.replace(GATE, GATE.replace('or not public.is_estate_executor(v_estate, v_uid) then', 'or not exists (select 1 from public.estate_designations z where z.estate_id = v_estate and z.user_id = v_uid) then'))],
    ['the gate accepts a designation on ANY estate', (s) => s.replace(GATE, GATE.replace('or not public.is_estate_executor(v_estate, v_uid) then', "or not exists (select 1 from public.estate_designations z where z.user_id = v_uid and z.status = 'active') then"))],
    ['the gate admits only executors (a trustee is refused, unlike attach)', (s) => s.replace(GATE, GATE.replace('or not public.is_estate_executor(v_estate, v_uid) then', "or not exists (select 1 from public.estate_designations z where z.estate_id = v_estate and z.user_id = v_uid and z.status = 'active' and z.designation_type = 'executor') then"))],
    ['a case that does not exist is told apart from one that is not yours', (s) => s.replace("  -- Nonexistent case and foreign case answer", "  if v_estate is null then raise exception 'case_not_found' using errcode = 'P0002'; end if;\n  -- Nonexistent case and foreign case answer")],
    ['a refusal for a real case carries a different SQLSTATE detail', (s) => s.replace(GATE, "if v_estate is null then\n    raise exception 'not_authorized' using errcode = '42501';\n  end if;\n  if not public.is_estate_executor(v_estate, v_uid) then\n    raise exception 'not_authorized' using errcode = '42501', detail = 'not a designee';")],
    ['only an OPEN case can be read (as attach requires)', (s) => s.replace("  select coalesce(jsonb_agg(", "  if v_status <> 'open' then raise exception 'case_not_open' using errcode = 'P0001'; end if;\n\n  select coalesce(jsonb_agg(")],
    ['no session is answered not_authorized instead of auth_required', (s) => s.replace("  if v_uid is null then\n    raise exception 'auth_required' using errcode = '42501';\n  end if;\n", "")],
    // ── the document rule ──
    ['the title is returned whenever can_access_document is true (the original defect)', (s) => s.replace(TITLE_RULE, 'if true then')],
    ['the title is shown at the lower tier (limited_detail counts as full)', (s) => s.replace(TITLE_RULE, "if coalesce(v_tier, 'hidden') in ('full_detail', 'limited_detail') then")],
    ['the title is shown at any tier that is not hidden', (s) => s.replace(TITLE_RULE, "if coalesce(v_tier, 'hidden') <> 'hidden' then")],
    ['the category grant is ignored', (s) => s.replace(CAT_LEG, "       and false\n")],
    ['the document grant is ignored', (s) => s.replace(DOC_LEG, "     and false\n")],
    ['the category grant wins over the document grant', (s) => s.replace(DOC_LEG, "     and g.category = 'estate_documents'\n").replace(CAT_LEG, "       and g.document_id = p_document\n")],
    ['the HIGHER of the two grants wins', (s) => s.replace("  if not found then\n    select g.visibility_tier into v_tier", "  if not found or exists (select 1 from public.access_grants c where c.estate_id = v_estate and c.grantee_user_id = v_uid and c.status = 'active' and c.category = 'estate_documents' and c.visibility_tier = 'full_detail') then\n    select g.visibility_tier into v_tier")],
    ["another person's grant on the document sets the caller's tier", (s) => s.replace("   where g.estate_id = v_estate and g.grantee_user_id = v_uid and g.status = 'active'\n     and g.document_id = p_document", "   where g.estate_id = v_estate and g.status = 'active'\n     and g.document_id = p_document")],
    ['the document id is withheld at a tier that permits the row', (s) => s.replace(DOC_KEY, "'doc_id', case when s.shown = 'title' then e.document_id else null end")],
    ['the row rule is skipped (every document of the estate is a row)', (s) => s.replace(ROW_RULE, 'if false then')],
    ['a row needs only SOME active grant (ceiling and release condition ignored)', (s) => s.replace(ROW_RULE, "if not exists (select 1 from public.access_grants g where g.estate_id = v_estate and g.grantee_user_id = v_uid and g.status = 'active' and g.visibility_tier <> 'hidden') then")],
    ['every attachment is treated as fully disclosed', (s) => s.replace(SHOWN, "cross join lateral (select 'title'::text as shown) s")],
    ["the caller's own upload is not shown to them", (s) => s.replace(OWN, '')],
    ['whoever attached an item is shown its document', (s) => s.replace(SHOWN, "cross join lateral (select case when e.submitted_by = v_uid then 'title' else public.vault_document_disclosure(e.document_id) end as shown) s")],
    ['a document uploaded by ANY fiduciary of the estate is disclosed', (s) => s.replace(OWN, OWN.replace('if v_owner = v_uid then', 'if v_owner = v_uid or public.is_estate_executor(v_estate, v_owner) then'))],
    ['the document id is given whether or not the Vault shows a row', (s) => s.replace(DOC_KEY, "'doc_id', e.document_id")],
    ['the title is given whether or not the Vault shows it', (s) => s.replace(TITLE_KEY, "'title', d.title")],
    ['a withheld title comes back as a placeholder string', (s) => s.replace(TITLE_KEY, "'title', case when s.shown = 'title' then d.title when s.shown = 'row' then 'Protected Document' else null end")],
    ['an attachment whose document is not shown is left out of the list', (s) => s.replace("       where e.case_id = p_case\n", "       where e.case_id = p_case and s.shown <> 'none'\n")],
    ['the internal helper is callable by signed-in clients', (s) => s.replace("revoke execute on function public.vault_document_disclosure(uuid) from public, anon, authenticated, service_role;", "revoke execute on function public.vault_document_disclosure(uuid) from public, anon, service_role;")],
    // ── what is returned ──
    ['submitted_by_me is true for everyone', (s) => s.replace("'submitted_by_me', e.submitted_by = v_uid", "'submitted_by_me', true")],
    ['submitted_by_me is about the case initiator, not the caller', (s) => s.replace("'submitted_by_me', e.submitted_by = v_uid", "'submitted_by_me', e.submitted_by = (select c.initiated_by from public.death_verification_cases c where c.id = p_case)")],
    ['who attached it is returned', (s) => s.replace("'submitted_at', e.submitted_at,", "'submitted_at', e.submitted_at, 'submitted_by', e.submitted_by,")],
    ['the review status is returned', (s) => s.replace("'submitted_at', e.submitted_at,", "'submitted_at', e.submitted_at, 'review_status', e.review_status,")],
    ['the reviewer and review time are returned', (s) => s.replace("'submitted_at', e.submitted_at,", "'submitted_at', e.submitted_at, 'reviewed_by', e.reviewed_by, 'reviewed_at', e.reviewed_at,")],
    ['the review note is returned', (s) => s.replace("'submitted_at', e.submitted_at,", "'submitted_at', e.submitted_at, 'review_note', e.review_note,")],
    ['the answer carries a count of the estate\'s documents', (s) => s.replace("return jsonb_build_object('case_state', v_status, 'evidence', v_items);", "return jsonb_build_object('case_state', v_status, 'evidence', v_items, 'document_count', (select count(*) from public.documents d where d.estate_id = v_estate));")],
    ['the case state is always "open"', (s) => s.replace("jsonb_build_object('case_state', v_status,", "jsonb_build_object('case_state', 'open',")],
    ['evidence of every case of the estate is listed', (s) => s.replace("       where e.case_id = p_case\n", "       where e.estate_id = v_estate\n")],
    ['the list is ordered newest first', (s) => s.replace("order by x.submitted_at, x.id)", "order by x.submitted_at desc, x.id desc)")],
    ['ties are not ordered by evidence id', (s) => s.replace("order by x.submitted_at, x.id)", "order by x.submitted_at, x.id desc)")],
    ['an empty case answers null instead of an empty list', (s) => s.replace("select coalesce(jsonb_agg(x.item order by x.submitted_at, x.id), '[]'::jsonb) into v_items", "select jsonb_agg(x.item order by x.submitted_at, x.id) into v_items")],
    // ── a pure read, and who may call ──
    ['a read writes an audit row', (s) => s.replace(READER_HEAD, READER_HEAD.replace(" stable\n security definer", " security definer")).replace("  return jsonb_build_object('case_state'", "  perform public.write_audit('death_case.evidence_listed', 'death_verification_cases', p_case, v_estate, '{}'::jsonb);\n  return jsonb_build_object('case_state'")],
    ['the routine is not declared STABLE', (s) => s.replace(READER_HEAD, READER_HEAD.replace(" stable\n security definer", " security definer"))],
    ['the routine runs as its caller (not security definer)', (s) => s.replace(READER_HEAD, READER_HEAD.replace(" stable\n security definer", " stable"))],
    ['anon is not revoked', (s) => s.replace("from public, anon, service_role;", "from public, service_role;")],
    ['the server connection is not revoked', (s) => s.replace("from public, anon, service_role;", "from public, anon;")],
    ['signed-in people are not granted', (s) => s.replace("grant  execute on function public.list_death_verification_evidence(uuid) to authenticated;", "")],
    ['the migration re-creates attach without its open-case check', (s) => s + "\ndo $m$ begin execute replace(pg_get_functiondef('public.attach_death_verification_evidence(uuid, uuid)'::regprocedure), 'v_status <> ''open''', 'false'); end $m$;\n"],
  ];
  // --shard k/n runs every n-th mutant starting at k (1-based), so the set can be run as n parallel processes.
  const shardArg = process.argv.indexOf('--shard');
  const [shardK, shardN] = shardArg >= 0 ? (process.argv[shardArg + 1] ?? '').split('/').map(Number) : [1, 1];
  if (!(Number.isInteger(shardK) && Number.isInteger(shardN) && shardN >= 1 && shardK >= 1 && shardK <= shardN)) { console.error('REFUSED — --shard expects k/n with 1 <= k <= n'); process.exit(2); }
  const onlyArg = process.argv.indexOf('--only');
  const only = onlyArg >= 0 ? (process.argv[onlyArg + 1] ?? '') : '';
  const SELECTED = MUTANTS.filter((m, i) => i % shardN === shardK - 1 && m[0].includes(only));
  if (SELECTED.length === 0) { console.error('REFUSED — no mutant selected'); process.exit(2); }
  const dir = mkdtempSync(join(tmpdir(), 'aw-b3-0074-mutants-'));
  let survived = 0, broken = 0;
  try {
    for (const [name, mutate] of SELECTED) {
      const out = mutate(src);
      if (out === src) { broken += 1; say(`  FAIL mutant did not apply: ${name}`); continue; }
      const p = join(dir, 'mutant.sql'); writeFileSync(p, out);
      const r = spawnSync(process.execPath, [SELF, '--migration', p], { encoding: 'utf8', timeout: 600_000 });   // a mutant that hangs is NOT counted as killed
      const failed = (r.stdout.match(/^  FAIL .*$/gm) ?? []);
      if (r.status === 1 && failed.length > 0) say(`  killed   ${name} — ${failed.length} check(s) failed, first: ${failed[0].trim().slice(5, 150)}`);
      else { survived += 1; say(`  SURVIVED ${name} (exit ${r.status})\n${(r.stderr || '').slice(0, 400)}`); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  say(`\nmutants: ${SELECTED.length}${shardN > 1 ? ` (shard ${shardK}/${shardN})` : ''} of ${MUTANTS.length} · killed ${SELECTED.length - survived - broken} · survived ${survived} · not applied ${broken}`);
  process.exit(survived + broken === 0 ? 0 : 1);
}

const CONTAINER = `aw-b3-evidence-read-${process.pid}`;
const KEEP = process.argv.includes('--keep');
const rm = () => { if (!KEEP) spawnSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' }); };   // only the container this run created, by exact name
const exec = (args, input) => spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-v', 'ON_ERROR_STOP=1', '-q', ...args, '-f', '-'], { input, encoding: 'utf8' });
const psql = (sql) => exec([], sql);
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed:\n${(r.stderr || '').slice(0, 1500)}`); };
const errOf = (r) => ((r.stderr || '').split('\n').find((l) => /ERROR:/.test(l)) ?? 'error').replace(/^.*ERROR:\s*/, '').trim();
const head = (uid, role) => (uid === undefined ? '' : `select set_config('app.uid', '${uid ?? ''}', false);\nset role ${role};`);
/** One statement as postgres (uid undefined) or as a role with a synthetic session. Output is read AFTER a marker, never "the last line". */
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

let failures = 0, checks = 0;
const check = (ok, what) => { checks += 1; if (!ok) failures += 1; say(`${ok ? '  ok  ' : '  FAIL'} ${what}`); };

// ── synthetic identities ──
const U = (n) => `0a740000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER = U(1), EXEC = U(2), TRUSTEE = U(3), REVOKED = U(4), BEN = U(5), PRO = U(6), STRANGER = U(7), ADMIN = U(8), OTHER_OWNER = U(9), EXEC2 = U(10);
const ESTATE = '0e740000-0000-4000-8000-000000000001', ESTATE2 = '0e740000-0000-4000-8000-000000000002';
const D = (n) => `0d740000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DOC_MINE = D(1), DOC_GRANTED = D(2), DOC_TRUSTEE = D(3), DOC_HIDDEN = D(4), DOC_OLD = D(5), DOC_FOREIGN = D(6), DOC_TIE = D(7);
const TITLE = { [DOC_MINE]: 'Death certificate (certified copy)', [DOC_GRANTED]: 'Coroner letter', [DOC_TRUSTEE]: 'Trust deed extract', [DOC_HIDDEN]: 'Private family letter', [DOC_OLD]: 'Earlier notice', [DOC_FOREIGN]: 'Other estate certificate', [DOC_TIE]: 'Funeral director statement' };
const NO_CASE = '0c740000-0000-4000-8000-00000000dead';
const KEYS = ['doc_id', 'evidence_id', 'submitted_at', 'submitted_by_me', 'title'];
const FORBIDDEN = /submitted_by"|review|reviewed|note|initiat|decided|estate_id|owner|count|sensitivity|storage|user_id/i;

const listSql = (c) => `select public.list_death_verification_evidence(${c == null ? 'null' : lit(c)})`;
/** The parsed answer, or `{ refused }`. A broken rule that makes the call throw is an answer too, never an infrastructure error. */
const list = (uid, c) => { const r = run(uid, listSql(c)); if (!r.ok) return { refused: r.err }; try { return { raw: r.rows[0][0], ...JSON.parse(r.rows[0][0]) }; } catch { return { refused: `unparseable: ${r.rows[0]?.[0]}` }; } };
const ev = (a, id) => (a.evidence ?? []).find((e) => e.evidence_id === id);
const asUser = (uid, sql) => { const r = run(uid, sql); return r.ok ? (r.rows[0]?.[0] ?? '') : `refused:${r.err}`; };
const docRow = (id, owner, { estate = ESTATE } = {}) =>
  `insert into public.documents (id, estate_id, owner_id, doc_type, doc_subtype, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${id}', '${estate}', '${owner}', 'legal', 'death_certificate', ${lit(TITLE[id])}, 'estates/${estate}/vault/${id}.pdf', 'application/pdf', 1024, false, 'high');`;
const snapshot = () => q(`select md5(
    coalesce((select string_agg(c::text, ',' order by c.id) from public.death_verification_cases c), '') ||
    coalesce((select string_agg(e::text, ',' order by e.id) from public.death_verification_evidence e), '') ||
    coalesce((select string_agg(l::text, ',' order by l.estate_id) from public.estate_lifecycle l), '') ||
    (select count(*) from public.audit_logs)::text)`);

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
  must(psql(`
    create or replace function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('app.uid', true), '')::uuid $fn$;
    -- ★ VERIFICATION-ONLY: the admin gate's freshness legs. Not production DDL, not evidence about the gate.
    create or replace function auth.jwt() returns jsonb language sql stable as $fn$ select jsonb_build_object('iat', extract(epoch from now())::bigint, 'aal', 'aal2') $fn$;
    create or replace function public.aal2_is_current() returns boolean language sql stable as $fn$ select true $fn$;
    -- ★ AS ON A HOSTED PROJECT: every new function in public is handed to the three API roles by default.
    --   0074's own revokes are therefore what keeps anon and the server connection out — and are what is tested.
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`), 'verification overrides');
  for (const [id, email] of [[OWNER, 'owner'], [EXEC, 'executor'], [TRUSTEE, 'trustee'], [REVOKED, 'revoked'], [BEN, 'beneficiary'], [PRO, 'professional'], [STRANGER, 'stranger'], [ADMIN, 'admin'], [OTHER_OWNER, 'other-owner'], [EXEC2, 'other-executor']])
    must(psql(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', '${email}@example.test', now()) on conflict do nothing;`), 'user');
  must(psql(`insert into public.estates (id, owner_id, name) values ('${ESTATE}', '${OWNER}', 'Oak Grove Estate'), ('${ESTATE2}', '${OTHER_OWNER}', 'Birch Lane Estate');
    insert into public.admins (user_id) values ('${ADMIN}') on conflict do nothing;
    insert into public.document_type (value, display_name) values ('legal', 'Legal') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('low', 'Low'), ('medium', 'Medium'), ('high', 'High'), ('restricted', 'Restricted'), ('sealed', 'Sealed') on conflict do nothing;
    insert into public.document_subtype (subtype, parent_doc_type, display_name) values ('death_certificate', 'legal', 'Death certificate') on conflict do nothing;
    insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by, revoked_at) values
      ('${ESTATE}', '${EXEC}', 'executor', 'active', '${OWNER}', null),
      ('${ESTATE}', '${TRUSTEE}', 'trustee', 'active', '${OWNER}', null),
      ('${ESTATE}', '${REVOKED}', 'executor', 'revoked', '${OWNER}', now()),
      ('${ESTATE2}', '${EXEC2}', 'executor', 'active', '${OTHER_OWNER}', null);
    ${docRow(DOC_MINE, EXEC)} ${docRow(DOC_GRANTED, OWNER)} ${docRow(DOC_TRUSTEE, TRUSTEE)} ${docRow(DOC_HIDDEN, OWNER)} ${docRow(DOC_OLD, OWNER)} ${docRow(DOC_TIE, OWNER)}
    ${docRow(DOC_FOREIGN, EXEC2, { estate: ESTATE2 })}
    insert into public.access_grants (estate_id, grantee_user_id, grantee_role, document_id, visibility_tier, release_condition, status, granted_by_user_id) values
      ('${ESTATE}', '${EXEC}', 'beneficiary', '${DOC_GRANTED}', 'full_detail', 'immediately', 'active', '${OWNER}'),
      ('${ESTATE}', '${BEN}', 'beneficiary', '${DOC_GRANTED}', 'full_detail', 'immediately', 'active', '${OWNER}'),
      ('${ESTATE}', '${BEN}', 'beneficiary', '${DOC_MINE}', 'full_detail', 'immediately', 'active', '${OWNER}'),
      ('${ESTATE}', '${PRO}', 'professional_delegate', '${DOC_GRANTED}', 'full_detail', 'immediately', 'active', '${OWNER}');`), 'synthetic estates, designations, documents and grants');
  say(`bootstrap applied: ${phases.length} phases`);

  const firstRow = (sql) => { const r = run(undefined, sql); if (!r.ok) throw new Error(`runbook query failed: ${r.err}`); return (r.rows[0] ?? []).join(' | '); };
  const others = () => q(`select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc) || coalesce(p.proacl::text, '-') || p.provolatile::text || p.prosecdef::text, ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname not in ('list_death_verification_evidence', 'vault_document_disclosure')`);
  const relations = () => q(`select md5(coalesce(string_agg(c.oid::regclass::text || c.relkind::text || coalesce(c.relacl::text, '-') || c.relrowsecurity::text, ',' order by c.oid::regclass::text), '')) || ':' || (select count(*) from pg_policies) || ':' || (select count(*) from pg_trigger where not tgisinternal) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public', 'storage')`);

  // ══ P · applying 0074 ══
  say('\n── P · 0074 applies, and adds its two routines and nothing else ──');
  check(firstRow(runbookSql('preflight-0074')) === '0 | 0', `the runbook preflight, before applying: nothing missing, nothing applied (${firstRow(runbookSql('preflight-0074'))})`);
  check(/does not exist/.test(run(EXEC, listSql(NO_CASE)).err), 'before 0074 the routine does not exist');
  const othersBefore = others(), relationsBefore = relations();
  const sql0074 = readFileSync(M0074, 'utf8');
  must(exec(['-1'], sql0074), '0074 as one transaction');
  must(exec(['-1'], sql0074), '0074 applied a second time');
  const POST_EXPECTED = '2 | 1 | 2 | 2 | 2 | 1 | 0 | 0 | 0 | 1 | 0';
  check(firstRow(runbookSql('postcheck-0074')) === POST_EXPECTED, `the runbook postcheck answers as documented: ${firstRow(runbookSql('postcheck-0074'))}`);
  check(firstRow(runbookSql('preflight-0074')) === '0 | 2', 'the preflight now reports 0074 as applied (two routines)');
  check(others() === othersBefore, 'every other routine in public — body, privileges, volatility, security — is exactly as it was (attach and the workspace included)');
  check(relations() === relationsBefore, 'no table, privilege, RLS setting, policy or trigger changed');

  // ══ fixture, through the real routines ══
  const real = (uid, sql, what) => { const v = asUser(uid, sql); if (String(v).startsWith('refused:')) throw new Error(`fixture step failed (${what}): ${v}`); return v; };
  // An EARLIER case, with one attachment, then rejected by an admin — history in the same estate.
  const CASE_OLD = real(EXEC, `select public.initiate_death_verification_case('${ESTATE}')`, 'open the earlier case');
  const E_OLD = real(EXEC, `select public.attach_death_verification_evidence('${CASE_OLD}', '${DOC_OLD}')`, 'attach to the earlier case');
  const emptyOpen = list(EXEC, CASE_OLD);   // read before deciding, for the shape of a one-item open case
  real(ADMIN, `select public.admin_decide_death_verification_case('${CASE_OLD}', 'reject', 'synthetic rejection')`, 'reject the earlier case');
  // THE case: opened by the executor; four attachments by two fiduciaries.
  const CASE = real(EXEC, `select public.initiate_death_verification_case('${ESTATE}')`, 'open the case');
  const before0 = list(EXEC, CASE);
  const E_MINE = real(EXEC, `select public.attach_death_verification_evidence('${CASE}', '${DOC_MINE}')`, 'executor attaches their own upload');
  const E_GRANTED = real(EXEC, `select public.attach_death_verification_evidence('${CASE}', '${DOC_GRANTED}')`, 'executor attaches a document granted to them');
  const E_TRUSTEE = real(TRUSTEE, `select public.attach_death_verification_evidence('${CASE}', '${DOC_TRUSTEE}')`, 'trustee attaches their own upload');
  const E_HIDDEN = real(TRUSTEE, `select public.attach_death_verification_evidence('${CASE}', '${DOC_HIDDEN}')`, 'trustee attaches a document neither fiduciary is shown');
  // A second estate with its own case, for the foreign-estate refusals.
  const CASE2 = real(EXEC2, `select public.initiate_death_verification_case('${ESTATE2}')`, 'open the other estate\'s case');
  real(EXEC2, `select public.attach_death_verification_evidence('${CASE2}', '${DOC_FOREIGN}')`, 'attach in the other estate');

  // ══ A · positive controls ══
  say('\n── A · positive controls: the designee reads the case back ──');
  check(q(`select count(*) from public.death_verification_evidence where case_id = '${CASE}'`) === '4' && q(`select count(*) from public.death_verification_evidence`) === '6', 'the fixture holds what the checks below assume: 4 attachments on the case, 6 in all, across two estates and an earlier case');
  check(asUser(EXEC, `select public.can_access_document('${DOC_GRANTED}')`) === 't' && asUser(TRUSTEE, `select public.can_access_document('${DOC_GRANTED}')`) === 'f'
     && asUser(EXEC, `select public.can_access_document('${DOC_MINE}')`) === 'f' && asUser(EXEC, `select public.can_access_document('${DOC_HIDDEN}')`) === 'f' && asUser(TRUSTEE, `select public.can_access_document('${DOC_TRUSTEE}')`) === 'f',
    'the canonical document rule serves the executor ONE of these documents (the granted one) and the trustee none — so each own upload below is disclosed by ownership alone, and each leg of the filter is observable');
  const a = list(EXEC, CASE), t = list(TRUSTEE, CASE);
  check(!a.refused && a.case_state === 'open' && Array.isArray(a.evidence) && a.evidence.length === 4, `the executor reads the open case: state "open", four items (${a.refused ?? a.evidence?.length})`);
  check(!a.refused && Object.keys(a).filter((k) => k !== 'raw').sort().join() === 'case_state,evidence' && a.evidence.every((e) => Object.keys(e).sort().join() === KEYS.join()), 'the answer has exactly case_state and evidence, and every item exactly evidence_id, doc_id, title, submitted_at, submitted_by_me');
  check(ev(a, E_MINE)?.doc_id === DOC_MINE && ev(a, E_MINE)?.title === TITLE[DOC_MINE] && ev(a, E_MINE)?.submitted_by_me === true, 'the designee reads their OWN attachment with its document id and title, marked as theirs');
  check(ev(a, E_GRANTED)?.doc_id === DOC_GRANTED && ev(a, E_GRANTED)?.title === TITLE[DOC_GRANTED], 'a document disclosed to them by the canonical document rule comes back with id and title');
  check(ev(a, E_MINE)?.submitted_at === q(`select to_jsonb(submitted_at) #>> '{}' from public.death_verification_evidence where id = '${E_MINE}'`), 'submitted_at is the stored attachment time');
  check(before0.case_state === 'open' && Array.isArray(before0.evidence) && before0.evidence.length === 0 && /"evidence": \[\]/.test(before0.raw ?? ''), 'a case with nothing attached answers an EMPTY LIST, not null');
  check(emptyOpen.evidence?.length === 1 && emptyOpen.evidence[0].evidence_id === E_OLD, 'the earlier case, while open, listed its one attachment');

  // ══ B · the disclosure filter ══
  say('\n── B · what a caller is told about a document that is not disclosed to them ──');
  check(ev(a, E_TRUSTEE) && ev(a, E_TRUSTEE).doc_id === null && ev(a, E_TRUSTEE).title === null && ev(a, E_TRUSTEE).submitted_by_me === false, "a co-fiduciary's undisclosed document IS listed, with doc_id null and title null");
  check(ev(a, E_HIDDEN) && ev(a, E_HIDDEN).doc_id === null && ev(a, E_HIDDEN).title === null, 'a second undisclosed attachment likewise');
  check(ev(t, E_TRUSTEE)?.doc_id === DOC_TRUSTEE && ev(t, E_TRUSTEE)?.title === TITLE[DOC_TRUSTEE] && ev(t, E_TRUSTEE)?.submitted_by_me === true, 'the trustee — a co-fiduciary — reads the same case, and their own upload with its title');
  check(ev(t, E_HIDDEN) && ev(t, E_HIDDEN).doc_id === null && ev(t, E_HIDDEN).title === null && ev(t, E_HIDDEN).submitted_by_me === true, 'having ATTACHED a document discloses nothing: the trustee attached one they are not shown, and gets it back as theirs with doc_id null and title null');
  check(ev(t, E_MINE) && ev(t, E_MINE).doc_id === null && ev(t, E_MINE).title === null && ev(t, E_GRANTED) && ev(t, E_GRANTED).doc_id === null && ev(t, E_GRANTED).title === null, "the executor's two attachments are listed for the trustee with neither id nor title — one fiduciary's upload or grant is not the other's");
  const undisclosedTitles = [TITLE[DOC_TRUSTEE], TITLE[DOC_HIDDEN]], undisclosedIds = [DOC_TRUSTEE, DOC_HIDDEN];
  check(a.raw && [...undisclosedTitles, ...undisclosedIds].every((x) => !a.raw.includes(x)) && [TITLE[DOC_MINE], DOC_MINE].every((x) => a.raw.includes(x)), "nothing in the executor's whole answer contains an undisclosed title or document id (and it does contain a disclosed one — the search can see them)");

  // ══ C · submitted_by_me, and nobody else ══
  say('\n── C · submitted_by_me is about the caller ──');
  const mine = (ans) => (ans.evidence ?? []).filter((e) => e.submitted_by_me).map((e) => e.evidence_id).sort().join();
  check(mine(a) === [E_MINE, E_GRANTED].sort().join() && mine(t) === [E_TRUSTEE, E_HIDDEN].sort().join(), 'the same four items: the executor is told two are theirs, the trustee is told the other two are');
  check(a.raw && ![EXEC, TRUSTEE, OWNER, ADMIN].some((u) => a.raw.includes(u)) && t.raw && ![EXEC, TRUSTEE, OWNER, ADMIN].some((u) => t.raw.includes(u)), 'no user id appears anywhere in either answer — who attached an item is never returned');

  // ══ D · ordering, and one case only ══
  say('\n── D · order, and only this case ──');
  check(a.evidence?.map((e) => e.evidence_id).join() === [E_MINE, E_GRANTED, E_TRUSTEE, E_HIDDEN].join(), 'items come back in the order they were attached');
  // Two attachments with the SAME time, written directly (a routine cannot produce a tie on demand), ids inserted high-then-low.
  const TIE_HI = '0f740000-0000-4000-8000-0000000000ff', TIE_LO = '0f740000-0000-4000-8000-000000000001';
  must(psql(`insert into public.death_verification_evidence (id, case_id, estate_id, document_id, submitted_by, submitted_at) values
    ('${TIE_HI}', '${CASE}', '${ESTATE}', '${DOC_TIE}', '${TRUSTEE}', '2031-01-01T00:00:00Z'), ('${TIE_LO}', '${CASE}', '${ESTATE}', '${DOC_TIE}', '${TRUSTEE}', '2031-01-01T00:00:00Z');`), 'tied attachments');
  const tied = list(EXEC, CASE);
  check(tied.evidence?.length === 6 && tied.evidence.slice(4).map((e) => e.evidence_id).join() === [TIE_LO, TIE_HI].join() && tied.evidence[0].evidence_id === E_MINE, 'two attachments with the same time are ordered by evidence id, after the earlier ones');
  check(![E_OLD, DOC_OLD, TITLE[DOC_OLD], DOC_FOREIGN].some((x) => (tied.raw ?? x).includes(x)), "the earlier case's attachment and the other estate's are not in this case's list");

  // ══ E · the one refusal ══
  say('\n── E · everyone else gets the one refusal, byte for byte ──');
  check(asUser(BEN, `select public.can_access_document('${DOC_MINE}')`) === 't' && asUser(PRO, `select public.can_access_document('${DOC_GRANTED}')`) === 't' && asUser(OWNER, `select public.can_access_document('${DOC_HIDDEN}')`) === 't',
    'the beneficiary, the professional and the owner refused below CAN each see an attached document through the vault — being served documents is not being a fiduciary of the case');
  const reference = fullError(STRANGER, listSql(NO_CASE));
  check(/^ERROR:\s+42501: not_authorized$/m.test(reference) && !/DETAIL|HINT/.test(reference), `a case that does not exist: 42501 not_authorized, no detail, no hint (${reference.split('\n')[0]})`);
  const CAUSES = [
    ['the estate owner, on their own estate\'s case', OWNER, CASE], ['a beneficiary with documents granted', BEN, CASE], ['a professional with a document granted', PRO, CASE],
    ['a stranger', STRANGER, CASE], ['a designee whose designation was revoked', REVOKED, CASE], ['an executor of ANOTHER estate', EXEC2, CASE],
    ['this estate\'s executor, on another estate\'s case', EXEC, CASE2], ['this estate\'s trustee, on another estate\'s case', TRUSTEE, CASE2],
    ['the executor, on a case that does not exist', EXEC, NO_CASE], ['the owner, on a case that does not exist', OWNER, NO_CASE], ['the executor, with no case id at all', EXEC, null],
    ['the admin', ADMIN, CASE], ['the owner, on the earlier (rejected) case', OWNER, CASE_OLD],
  ];
  for (const [who, uid, c] of CAUSES) { const e = fullError(uid, listSql(c)); check(e === reference, `${who}: the identical refusal${e === reference ? '' : ` — got ${e.split('\n')[0]}`}`); }
  const attachRefusal = fullError(STRANGER, `select public.attach_death_verification_evidence('${CASE}', '${DOC_MINE}')`);
  const firstLine = (s) => s.split('\n')[0];
  check(firstLine(attachRefusal) === firstLine(reference), `it is attach's refusal, SQLSTATE and message alike (${firstLine(attachRefusal)})`);
  // The gate tracks the designation, live.
  must(psql(`update public.estate_designations set status = 'revoked', revoked_at = now() where estate_id = '${ESTATE}' and user_id = '${TRUSTEE}' and status = 'active';`), 'revoke the trustee');
  check(fullError(TRUSTEE, listSql(CASE)) === reference, 'a trustee who could read a moment ago is refused, identically, once their designation is revoked — even though two of the attachments are theirs');
  must(psql(`insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${ESTATE}', '${TRUSTEE}', 'trustee', 'active', '${OWNER}');`), 're-designate the trustee');
  check(list(TRUSTEE, CASE).evidence?.length === 6, '…and reads again once re-designated');

  // ══ F · no session, and who holds the routine ══
  say('\n── F · no session; anon; the server connection ──');
  const noSession = fullError(null, listSql(CASE));
  check(/^ERROR:\s+42501: auth_required$/m.test(noSession), `no session: 42501 auth_required (${firstLine(noSession)})`);
  check(firstLine(noSession) === firstLine(fullError(null, `select public.attach_death_verification_evidence('${CASE}', '${DOC_MINE}')`)), "…which is attach's wording for the same condition");
  check(fullError(null, listSql(NO_CASE)) === noSession, 'no session, on a case that does not exist: the same auth_required — it is decided before the case is looked at');
  const anon = fullError(null, listSql(CASE), 'anon'), svc = fullError(null, listSql(CASE), 'service_role'), svcAs = fullError(EXEC, listSql(CASE), 'service_role');
  check(/42501: permission denied for function list_death_verification_evidence/.test(anon), 'anon cannot execute it');
  check(/42501: permission denied for function list_death_verification_evidence/.test(svc) && /42501: permission denied for function list_death_verification_evidence/.test(svcAs), 'the server connection cannot execute it, with or without a person named');
  check(['authenticated', 'anon', 'service_role'].every((role) => /42501: permission denied for function vault_document_disclosure/.test(fullError(role === 'anon' ? null : EXEC, `select public.vault_document_disclosure('${DOC_MINE}')`, role))), 'the internal document helper cannot be called by a signed-in person, by anon or by the server connection');
  check(/permission denied/.test(run(EXEC, `select count(*) from public.death_verification_evidence`).err) && /permission denied/.test(run(EXEC, `select count(*) from public.death_verification_cases`).err), 'a designee still cannot read either table directly — the routine is the only way in');

  // ══ G · a pure read ══
  say('\n── G · reading writes nothing ──');
  const snapBefore = snapshot(), auditsBefore = q(`select count(*) from public.audit_logs`);
  check(Number(auditsBefore) > 0, `the audit log is being written in this fixture (${auditsBefore} rows) — an absent new row below is not an absent log`);
  for (const [uid, c] of [[EXEC, CASE], [TRUSTEE, CASE], [EXEC, CASE_OLD], [OWNER, CASE], [STRANGER, NO_CASE], [EXEC, CASE2]]) list(uid, c);
  check(q(`select count(*) from public.audit_logs`) === auditsBefore, 'six reads — served and refused — added no audit row');
  check(snapshot() === snapBefore, '…and changed no case, no evidence row and no lifecycle row');
  check(run(EXEC, `begin transaction read only; ${listSql(CASE)}; commit`).ok, 'it runs inside a READ ONLY transaction');

  // ══ H · review never appears ══
  say('\n── H · nothing about review, before or after an admin reviews ──');
  check(real(ADMIN, `select public.admin_review_death_evidence('${E_MINE}', 'reviewed_accepted', 'synthetic note ZQXJ-accepted')`, 'accept one') === 'reviewed_accepted'
     && real(ADMIN, `select public.admin_review_death_evidence('${E_TRUSTEE}', 'reviewed_rejected', 'synthetic note ZQXJ-rejected')`, 'reject one') === 'reviewed_rejected', 'an admin accepts one attachment and rejects another, through the real routine');
  check(q(`select count(*) from public.death_verification_evidence where case_id = '${CASE}' and reviewed_by = '${ADMIN}' and review_note like 'synthetic note ZQXJ-%' and reviewed_at is not null`) === '2', 'both reviews are stored, with reviewer, time and note');
  const r1 = list(EXEC, CASE), r2 = list(TRUSTEE, CASE);
  const strip = (x) => JSON.stringify(x.evidence);
  check(strip(r1) === strip(tied) && r1.case_state === 'open', "the executor's answer is exactly what it was before the reviews");
  for (const [who, ans] of [['executor', r1], ['trustee', r2]]) {
    check(ans.raw && !/ZQXJ|reviewed_accepted|reviewed_rejected|received/.test(ans.raw) && !ans.raw.includes(ADMIN), `the ${who}'s answer contains no review status, no review note and no reviewer`);
    check(ans.evidence?.every((e) => Object.keys(e).sort().join() === KEYS.join()) && !FORBIDDEN.test(Object.keys(ans).filter((k) => k !== 'raw').concat(ans.evidence.flatMap((e) => Object.keys(e))).map((k) => `${k}"`).join(' ').replace(/submitted_by_me"/g, '')), `the ${who}'s answer has the five item keys and no other — no review, reviewer, estate or count key`);
  }
  check(FORBIDDEN.test('review_status"') && FORBIDDEN.test('submitted_by"') && FORBIDDEN.test('document_count"') && !FORBIDDEN.test('evidence_id" doc_id" title" submitted_at" case_state" evidence"'), 'the forbidden-key matcher sees the keys it is there for, and none of the permitted ones');

  // ══ V · the document rule is the Vault's ══
  say('\n── V · document id and title follow what the Vault shows the same caller ──');
  const V = await import(join(ROOT, 'lib/vault/documentDisclosure.ts'));   // the code api/vault/documents.ts calls
  const OWNER3 = U(31), EXEC3 = U(32), OTHER3 = U(33), ESTATE3 = '0e740000-0000-4000-8000-000000000003';
  const DOC_R = D(31), DOC_X = D(32), DOC_SEALED = D(33), DOC_OWN3 = D(34);
  const T_R = 'Regression title QVZK-7731', T_X = 'Matrix title WJHP-4402', T_SEALED = 'Sealed title BNLD-9915', T_OWN3 = 'Own upload title RTGS-2208';
  const G_R = '0b740000-0000-4000-8000-000000000031';
  const doc3 = (id, owner, title, sensitivity = 'high') => `insert into public.documents (id, estate_id, owner_id, doc_type, doc_subtype, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${id}', '${ESTATE3}', '${owner}', 'legal', 'death_certificate', ${lit(title)}, 'estates/${ESTATE3}/vault/${id}.pdf', 'application/pdf', 1024, false, '${sensitivity}');`;
  const grant3 = (who, { doc = null, tier, rc = 'immediately', id = null }) => `insert into public.access_grants (${id ? 'id, ' : ''}estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values (${id ? `'${id}', ` : ''}'${ESTATE3}', '${who}', 'beneficiary', ${doc ? `'${doc}'` : 'null'}, ${doc ? 'null' : `'estate_documents'`}, '${tier}', '${rc}', 'active', '${OWNER3}');`;
  must(psql(`insert into auth.users (id, email, email_confirmed_at) values ('${OWNER3}', 'owner3@example.test', now()), ('${EXEC3}', 'executor3@example.test', now()), ('${OTHER3}', 'other3@example.test', now());
    insert into public.estates (id, owner_id, name) values ('${ESTATE3}', '${OWNER3}', 'Cedar Row Estate');
    insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${ESTATE3}', '${EXEC3}', 'executor', 'active', '${OWNER3}');
    ${doc3(DOC_R, OWNER3, T_R)} ${doc3(DOC_X, OWNER3, T_X)} ${doc3(DOC_SEALED, OWNER3, T_SEALED, 'sealed')} ${doc3(DOC_OWN3, EXEC3, T_OWN3)}
    ${grant3(EXEC3, { doc: DOC_R, tier: 'full_detail', id: G_R })}`), 'third estate');
  const CASE3 = real(EXEC3, `select public.initiate_death_verification_case('${ESTATE3}')`, 'open the third estate\'s case');
  const E_R = real(EXEC3, `select public.attach_death_verification_evidence('${CASE3}', '${DOC_R}')`, 'attach the regression document');
  const E_X = real(EXEC3, `select public.attach_death_verification_evidence('${CASE3}', '${DOC_X}')`, 'attach the matrix document');
  const E_SEALED = real(EXEC3, `select public.attach_death_verification_evidence('${CASE3}', '${DOC_SEALED}')`, 'attach the sealed document');
  const E_OWN3 = real(EXEC3, `select public.attach_death_verification_evidence('${CASE3}', '${DOC_OWN3}')`, 'attach the executor\'s own upload');

  /**
   * THE VAULT'S OWN ANSWER for one caller and one document: the list's two reads, run as that person
   * under RLS (the same columns and filters as api/vault/documents.ts), then the Vault's own tier rule.
   * `pre` runs first as postgres, in the same call, so a grant change and the reads cannot interleave.
   * Returns the reader's answer for `caseId` taken in the SAME call, beside it.
   */
  const both = (uid, estate, caseId, pre = '') => {
    const r = exec(['-tA', '-F', '\t'], `${pre}\nselect set_config('app.uid', '${uid}', false);\nset role authenticated;
\\echo <<DOCS>>
select id, owner_id, title from public.documents where estate_id = '${estate}' order by created_at desc;
\\echo <<GRANTS>>
select coalesce(document_id::text, ''), coalesce(category, ''), visibility_tier from public.access_grants where estate_id = '${estate}' and grantee_user_id = '${uid}' and status = 'active';
\\echo <<READER>>
${listSql(caseId)};`);
    if (r.status !== 0) return { error: errOf(r) };
    const part = (from, to) => r.stdout.slice(r.stdout.indexOf(from) + from.length, to ? r.stdout.indexOf(to) : undefined).split('\n').filter((l) => l.length > 0).map((l) => l.split('\t'));
    const rows = part('<<DOCS>>', '<<GRANTS>>').map(([id, owner_id, title]) => ({ id, owner_id, title }));
    const grants = part('<<GRANTS>>', '<<READER>>').map(([document_id, category, visibility_tier]) => ({ document_id: document_id || null, category: category || null, visibility_tier }));
    const tierOf = V.effectiveTierResolver(grants, uid);
    const raw = part('<<READER>>')[0]?.[0] ?? ''; let reader; try { reader = JSON.parse(raw); } catch { return { error: `unparseable reader answer: ${raw}` }; }
    const vault = (doc) => { const row = rows.find((x) => x.id === doc); return row ? { doc_id: doc, title: V.showsRealTitle(tierOf(row)) ? row.title : null } : { doc_id: null, title: null }; };
    const item = (e) => { const i = (reader.evidence ?? []).find((x) => x.evidence_id === e); return i ? { doc_id: i.doc_id, title: i.title } : { missing: true }; };
    return { rows, grants, raw, reader, vault, item };
  };
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const receipt = (b, e) => { const i = (b.reader?.evidence ?? []).find((x) => x.evidence_id === e); return i ? `${i.evidence_id}|${i.submitted_at}|${i.submitted_by_me}` : 'missing'; };
  const show = (b, e) => JSON.stringify((b.reader?.evidence ?? []).find((x) => x.evidence_id === e) ?? null);

  // Positive controls for the instrument itself.
  const asOwner3 = both(OWNER3, ESTATE3, CASE3);   // the owner is refused by the reader, so only the Vault half is used
  const ownerRows = run(OWNER3, `select count(*) from public.documents where estate_id = '${ESTATE3}'`), execGrants = run(EXEC3, `select count(*) from public.access_grants where estate_id = '${ESTATE3}' and grantee_user_id = '${EXEC3}' and status = 'active'`);
  check(ownerRows.ok && ownerRows.rows[0][0] === '4' && execGrants.ok && execGrants.rows[0][0] === '1' && asOwner3.error === 'not_authorized', `the Vault's two reads work under RLS here: the owner is served all 4 documents of the estate, the executor reads their own 1 grant (and the owner is still refused by the reader)`);

  // 1 · full detail → title shown.
  const s1 = both(EXEC3, ESTATE3, CASE3);
  say(`     measured 1 (full detail):        ${show(s1, E_R)}`);
  check(!s1.error && same(s1.item(E_R), { doc_id: DOC_R, title: T_R }) && same(s1.vault(DOC_R), { doc_id: DOC_R, title: T_R }), '1 · the caller holds full detail on the document: id and real title, as the Vault shows');
  check(!s1.error && s1.raw.includes(T_R), '1 · positive control: the title string IS found in the serialized response (the search used below can see it)');
  // 2 · the owner lowers the tier, through the real routine; the NEXT read.
  real(OWNER3, `select visibility_tier from public.update_document_grant('${G_R}', 'limited_detail')`, 'owner lowers the grant to limited detail');
  const s2 = both(EXEC3, ESTATE3, CASE3);
  say(`     measured 2 (limited detail):     ${show(s2, E_R)}`);
  check(!s2.error && s2.grants.some((g) => g.document_id === DOC_R && g.visibility_tier === 'limited_detail') && same(s2.vault(DOC_R), { doc_id: DOC_R, title: null }), '2 · the owner lowered access to limited detail: the Vault still lists the row, under a masked name');
  check(!s2.error && !s2.raw.includes(T_R) && !/QVZK|Protected Document/.test(s2.raw), '2 · on the next read the real title appears NOWHERE in the whole serialized response — and no placeholder string stands in for it');
  check(!s2.error && same(s2.item(E_R), { doc_id: DOC_R, title: null }), '2 · the document id is still given, the title is null');
  check(!s2.error && receipt(s2, E_R) === receipt(s1, E_R) && receipt(s1, E_R).endsWith('|true') && s2.reader.evidence.length === 4, '2 · the receipt is intact: same evidence id, same time, still marked as the caller\'s, still four items');
  // 3 · access lost entirely, through the real routine.
  real(OWNER3, `select public.revoke_document_grant('${G_R}') is not null`, 'owner revokes the grant');
  const s3 = both(EXEC3, ESTATE3, CASE3);
  say(`     measured 3 (no access):          ${show(s3, E_R)}`);
  check(!s3.error && s3.grants.length === 0 && same(s3.vault(DOC_R), { doc_id: null, title: null }) && same(s3.item(E_R), { doc_id: null, title: null }), '3 · document access lost entirely: the Vault shows no row, and the item has a null id and a null title');
  check(!s3.error && !s3.raw.includes(T_R) && !s3.raw.includes(DOC_R) && receipt(s3, E_R) === receipt(s1, E_R) && s3.reader.evidence.length === 4, '3 · neither the title nor the document id is anywhere in the response; the receipt is intact');
  // 5 · the caller's own upload (no grant of any kind at this point).
  say(`     measured 5 (own upload):         ${show(s3, E_OWN3)}`);
  check(!s3.error && same(s3.item(E_OWN3), { doc_id: DOC_OWN3, title: T_OWN3 }), '5 · the caller\'s own upload still comes back with its id and title, with no grant at all');

  // 4 · document grant × category grant, every pairing, against the Vault itself.
  const TIERS = [null, 'hidden', 'range_only', 'category_summary', 'limited_detail', 'full_detail'];
  // Somebody ELSE holds full detail on the matrix document throughout: their grant must never be the caller's.
  must(psql(grant3(OTHER3, { doc: DOC_X, tier: 'full_detail' })), 'another person\'s grant');
  const cells = [], differ = [], states = { full: 0, row: 0, none: 0 };
  for (const dTier of TIERS) for (const cTier of TIERS) {
    const b = both(EXEC3, ESTATE3, CASE3, `delete from public.access_grants where estate_id = '${ESTATE3}' and grantee_user_id = '${EXEC3}';\n${dTier ? grant3(EXEC3, { doc: DOC_X, tier: dTier }) : ''}\n${cTier ? grant3(EXEC3, { tier: cTier }) : ''}`);
    const cell = { dTier, cTier, error: b.error, reader: b.error ? null : b.item(E_X), vault: b.error ? null : b.vault(DOC_X), grants: b.error ? -1 : b.grants.length, raw: b.raw ?? '' };
    cells.push(cell);
    if (cell.error || !same(cell.reader, cell.vault) || cell.grants !== (dTier ? 1 : 0) + (cTier ? 1 : 0)) differ.push(`${dTier ?? '-'}/${cTier ?? '-'}: reader ${JSON.stringify(cell.reader)} vault ${JSON.stringify(cell.vault)} ${cell.error ?? ''}`);
    else states[cell.reader.title ? 'full' : cell.reader.doc_id ? 'row' : 'none'] += 1;
    if (!cell.error && !cell.reader.title && cell.raw.includes(T_X)) differ.push(`${dTier ?? '-'}/${cTier ?? '-'}: the title is in the response text although the item's title is null`);
  }
  const cell = (d, c) => cells.find((x) => x.dTier === d && x.cTier === c) ?? {};
  check(cells.length === 36 && differ.length === 0, `4 · all 36 pairings of a document grant tier with a category grant tier: the reader's {doc_id, title} equals the Vault's own answer for the same caller and document${differ.length ? ` — DIFFERENCES: ${differ.slice(0, 4).join(' ; ')}` : ''}`);
  check(states.full > 0 && states.row > 0 && states.none > 0 && states.full + states.row + states.none === 36, `4 · and the pairings exercise all three states (title ${states.full}, row without title ${states.row}, nothing ${states.none}) — the comparison is not vacuous`);
  say(`     measured 4a (category full, document limited): reader ${JSON.stringify(cell('limited_detail', 'full_detail').reader)} · vault ${JSON.stringify(cell('limited_detail', 'full_detail').vault)}`);
  say(`     measured 4b (category limited, document full): reader ${JSON.stringify(cell('full_detail', 'limited_detail').reader)} · vault ${JSON.stringify(cell('full_detail', 'limited_detail').vault)}`);
  check(same(cell('limited_detail', 'full_detail').reader, { doc_id: DOC_X, title: null }) && same(cell('limited_detail', 'full_detail').vault, { doc_id: DOC_X, title: null }), '4a · a HIGHER category grant with a LOWER document grant: the document grant decides — row, no title — in the reader and in the Vault alike');
  check(same(cell('full_detail', 'limited_detail').reader, { doc_id: DOC_X, title: T_X }) && same(cell('full_detail', 'limited_detail').vault, { doc_id: DOC_X, title: T_X }), '4b · a LOWER category grant with a HIGHER document grant: the document grant decides — real title — in the reader and in the Vault alike');
  check(same(cell(null, 'full_detail').reader, { doc_id: DOC_X, title: T_X }) && same(cell(null, 'limited_detail').reader, { doc_id: DOC_X, title: null }) && same(cell('hidden', 'full_detail').reader, { doc_id: null, title: null }) && same(cell(null, null).reader, { doc_id: null, title: null }),
    '4 · category grant alone: full shows the title, limited shows the row only; a hidden document grant under a full category grant shows nothing; no grant shows nothing');
  // The row rule's other legs: sensitivity ceiling, and a release condition that is not met.
  const sealed = both(EXEC3, ESTATE3, CASE3, `delete from public.access_grants where estate_id = '${ESTATE3}' and grantee_user_id = '${EXEC3}';\n${grant3(EXEC3, { tier: 'full_detail' })}`);
  check(!sealed.error && same(sealed.vault(DOC_SEALED), { doc_id: null, title: null }) && same(sealed.item(E_SEALED), sealed.vault(DOC_SEALED)) && !sealed.raw.includes(T_SEALED) && same(sealed.item(E_X), { doc_id: DOC_X, title: T_X }),
    'a SEALED document under a full-detail category grant: the Vault shows no row, and neither does the reader (while the ordinary document beside it is shown in full)');
  const never = both(EXEC3, ESTATE3, CASE3, `delete from public.access_grants where estate_id = '${ESTATE3}' and grantee_user_id = '${EXEC3}';\n${grant3(EXEC3, { doc: DOC_X, tier: 'full_detail', rc: 'never' })}\n${grant3(EXEC3, { tier: 'full_detail' })}`);
  check(!never.error && never.grants.length === 2 && same(never.vault(DOC_X), { doc_id: null, title: null }) && same(never.item(E_X), never.vault(DOC_X)) && !never.raw.includes(T_X),
    'a full-detail document grant whose release condition is not met, under a full-detail category grant: the Vault shows no row, and neither does the reader');
  const ownGranted = both(EXEC3, ESTATE3, CASE3, `delete from public.access_grants where estate_id = '${ESTATE3}' and grantee_user_id = '${EXEC3}';\n${grant3(EXEC3, { doc: DOC_OWN3, tier: 'limited_detail' })}`);
  check(!ownGranted.error && same(ownGranted.vault(DOC_OWN3), { doc_id: DOC_OWN3, title: T_OWN3 }) && same(ownGranted.item(E_OWN3), ownGranted.vault(DOC_OWN3)), '5 · the caller\'s own upload under a LOWER grant: the Vault shows its real title (an own upload is full detail), and so does the reader');

  // ══ I · decided cases ══
  say('\n── I · it answers for a case in any status ──');
  const old = list(EXEC, CASE_OLD);
  check(old.case_state === 'rejected' && old.evidence?.length === 1 && old.evidence[0].evidence_id === E_OLD && old.evidence[0].doc_id === null && old.evidence[0].title === null && old.evidence[0].submitted_by_me === true, 'REJECTED case: readable, state "rejected", its one attachment listed (a document the executor is not shown: null id, null title)');
  check(asUser(EXEC, `select public.attach_death_verification_evidence('${CASE_OLD}', '${DOC_MINE}')`) === 'refused:case_not_open', '…while attach refuses the same case as not open — reading back is not acting');
  const top = q(`select enumlabel from pg_enum where enumtypid = 'public.verification_level'::regtype order by enumsortorder desc limit 1`);
  real(ADMIN, `select public.admin_set_attained_verification_level('${CASE}', '${top}', 'synthetic basis')`, 'attain a level');
  check(real(ADMIN, `select public.admin_decide_death_verification_case('${CASE}', 'verify', 'synthetic decision note ZQXJ-decided')`, 'verify the case') === 'verified', 'an admin verifies the case, through the real routine');
  const v = list(EXEC, CASE), vt = list(TRUSTEE, CASE);
  check(v.case_state === 'verified' && vt.case_state === 'verified' && v.evidence?.length === 6, 'VERIFIED case: readable by both fiduciaries, state "verified", all six attachments');
  check(v.raw && !/ZQXJ/.test(v.raw) && !v.raw.includes(ADMIN) && !v.raw.includes(top), '…and nothing about the decision — who decided, the note, the level — is in the answer');
  check(ev(v, E_MINE)?.title === TITLE[DOC_MINE] && ev(v, E_TRUSTEE)?.doc_id === null && ev(v, E_TRUSTEE)?.title === null, '…with the same disclosure: own upload titled, co-fiduciary\'s undisclosed document null');
  check(fullError(OWNER, listSql(CASE)) === reference && fullError(BEN, listSql(CASE)) === reference && fullError(STRANGER, listSql(CASE)) === reference, 'a decided case refuses the owner, the beneficiary and a stranger exactly as an open one does');
  const c2 = real(EXEC2, `select public.cancel_death_verification_case('${CASE2}')`, 'cancel the other estate\'s case');
  const cancelled = list(EXEC2, CASE2);
  check(c2 === 'cancelled' && cancelled.case_state === 'cancelled' && cancelled.evidence?.length === 1 && cancelled.evidence[0].doc_id === DOC_FOREIGN && cancelled.evidence[0].title === TITLE[DOC_FOREIGN], 'CANCELLED case: readable by its own executor, state "cancelled", their upload titled');
  check(fullError(EXEC, listSql(CASE2)) === reference, '…and still refused, identically, to another estate\'s executor');

  // ══ the runbook's own SQL ══
  say('\n── the runbook: rollback, and applying again ──');
  must(psql(runbookSql('rollback-0074')), 'runbook rollback');
  check(firstRow(runbookSql('preflight-0074')) === '0 | 0' && others() === othersBefore && relations() === relationsBefore, 'rollback removes both routines and leaves every other routine, table, policy and trigger exactly as it was before 0074');
  check(asUser(EXEC2, `select public.get_executor_workspace('${ESTATE2}') is not null`) === 't', '…after which the executor workspace still answers');
  // Applied where NOTHING hands new functions to signed-in callers by default: the migration's own grant must do it.
  must(psql(`alter default privileges in schema public revoke execute on functions from authenticated; alter default privileges revoke execute on functions from public;`), 'default privileges withdrawn');
  must(exec(['-1'], sql0074), '0074 applied again after the rollback');
  check(firstRow(runbookSql('postcheck-0074')) === POST_EXPECTED && list(EXEC, CASE).evidence?.length === 6, 'applied on a database that grants new functions to nobody by default, a designee can still call it — the grant is the migration\'s own');
  must(psql(runbookSql('rollback-0074') + `\nalter default privileges in schema public grant execute on functions to authenticated; alter default privileges grant execute on functions to public;`), 'rollback, default privileges restored');
  must(exec(['-1'], sql0074), '0074 applied a last time');
  check(firstRow(runbookSql('postcheck-0074')) === POST_EXPECTED && list(EXEC, CASE).evidence?.length === 6, 'applying again after a rollback restores the documented state');

  say(`\n${failures === 0 ? '✓' : '✗'} ${checks} checks, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error(`✗ ${e.message}`);
  process.exitCode = 2;
} finally {
  rm();
}
