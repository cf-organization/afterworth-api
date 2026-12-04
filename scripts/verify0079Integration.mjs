#!/usr/bin/env node
/**
 * 0079 · INTEGRATION ON THE NONPROD STACK — does 0079 preserve what came before it, with 0074 present?
 * ════════════════════════════════════════════════════════════════════════════════════════════════
 * Builds the Model C stack (bootstrap through 0060, then db/migrations 0061+ and any --with-migration
 * file, e.g. 0074 from PR #131) STOPPING BEFORE 0079, records the catalog, then applies 0079 twice and
 * proves by execution:
 *
 *   P. a REAL duplicate made by the pre-0079 routine is reported by the read-only preflight, and 0079
 *      refuses over it and changes nothing (the synthetic duplicate is then resolved on this stack only);
 *   A. the attach routine live on the stack before 0079 is the one on origin/main, line for line;
 *   B. 0079's routine keeps every line of that routine — each gate, the insert and the audit call — in
 *      order, adding only the identity clause and the lookup of an existing receipt;
 *   C. no other routine in public changed (body, privileges, volatility, security), and the only new
 *      relation is the identity index; the attach routine's privileges are unchanged; the contract
 *      routine is executable by authenticated and by no one else;
 *   D. with 0074's reader present: an executor and a trustee sending the same document get ONE receipt,
 *      the reader lists it once to both, a beneficiary is refused by both routines, one audit event.
 *
 * ★ NO REMOTE TARGET IS EXPRESSIBLE. ★ Exits 2 when a positive control fails or Docker is absent.
 *
 * Usage: node scripts/verify0079Integration.mjs [--with-migration <file>]... [--pg-image postgres:17] [--keep]
 * Exit:  0 all checks pass · 1 a check failed · 2 could not verify
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStack } from './lib/nonprodStack.mjs';

for (const f of ['--database-url', '--db-url', '--project-ref', '--linked', '--remote', '--production', '--host', '--dsn']) {
  if (process.argv.some((a) => a.split('=')[0] === f)) { console.error(`REFUSED — ${f} is not accepted.`); process.exit(2); }
}
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const PG_IMAGE = argv.includes('--pg-image') ? argv[argv.indexOf('--pg-image') + 1] : 'postgres:17';
const extra = argv.flatMap((a, i) => (a === '--with-migration' ? [resolve(argv[i + 1])] : []));
let stack = null;
const die = (m) => { console.error(`✗ CANNOT VERIFY — ${m}`); stack?.cleanup(); process.exit(2); };
let failed = 0;
let total = 0;
const check = (ok, label, detail = '') => { total += 1; if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`); };
const control = (ok, label, detail = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} [control] ${label}${detail ? ` — ${detail}` : ''}`); if (!ok) die(`positive control failed: ${label}`); };

const code = (s) => s.split('\n').map((l) => l.replace(/--.*$/, '').trim()).filter(Boolean);
/** True when every line of `small` occurs in `big`, in order. */
const subsequence = (small, big) => { let j = 0; for (const l of big) if (j < small.length && l === small[j]) j += 1; return j === small.length; };

const OWNER = '0f000000-0000-4000-8000-000000000001';
const EXEC = '0f000000-0000-4000-8000-000000000002';
const TRUSTEE = '0f000000-0000-4000-8000-000000000003';
const BEN = '0f000000-0000-4000-8000-000000000004';
const ESTATE = '0f000000-0000-4000-8000-0000000000e1';
const DOC = '0f000000-0000-4000-8000-0000000000d1';
const DUP = '0f000000-0000-4000-8000-0000000000d2';

try {
  try { stack = startStack({ root: ROOT, name: 'aw-0079-integration', pgImage: PG_IMAGE, extra, upTo: 79, keep: argv.includes('--keep') }); } catch (e) { die(e.message); }
  const { psql, asUser } = stack;
  const must = (sql, what) => { try { return stack.must(sql, what); } catch (e) { return die(e.message); } };
  const mainSha = execFileSync('git', ['rev-parse', '--short', 'origin/main'], { cwd: ROOT, encoding: 'utf8' }).trim();
  console.log(`STACK (${PG_IMAGE}): bootstrap ${stack.phases} phases, then ${stack.applied.join(' ')}; origin/main ${mainSha}`);
  control(stack.pending.length === 1 && basename(stack.pending[0]).startsWith('0079_'), 'the only migration not yet applied is 0079', stack.pending.map((p) => basename(p)).join(','));
  control(must(`select count(*) from pg_proc where proname = 'death_evidence_attach_contract';`, 'pre') === '0', 'before 0079 the contract routine does not exist');
  const has0074 = must(`select count(*) from pg_proc where proname = 'list_death_verification_evidence';`, '0074') === '1';
  console.log(`  0074 reader present: ${has0074}`);

  // ── A · which attach routine is live before 0079 ──
  console.log('\nA · the attach routine before 0079');
  const src = execFileSync('git', ['show', 'origin/main:db/functions/death_verification.sql'], { cwd: ROOT, encoding: 'utf8' });
  const s0 = src.indexOf('create or replace function public.attach_death_verification_evidence');
  control(s0 >= 0, 'origin/main defines the attach routine in db/functions/death_verification.sql');
  const mainBody = src.slice(src.indexOf('$function$', s0) + '$function$'.length, src.indexOf('$function$;', s0));
  const liveBody = must(`select prosrc from pg_proc where oid = 'public.attach_death_verification_evidence(uuid, uuid)'::regprocedure;`, 'prosrc');
  control(code(liveBody).length > 10, 'the live routine body was read', `${code(liveBody).length} code lines`);
  check(JSON.stringify(code(liveBody)) === JSON.stringify(code(mainBody)), `the routine live on the stack is origin/main's (${mainSha}), line for line`);
  const aclBefore = must(`select proacl::text || prosecdef::text || provolatile::text from pg_proc where oid = 'public.attach_death_verification_evidence(uuid, uuid)'::regprocedure;`, 'acl');

  // ── snapshot everything else ──
  const others = () => must(`select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc) || coalesce(p.proacl::text, '-') || p.provolatile::text || p.prosecdef::text || coalesce(array_to_string(p.proconfig, ','), '-'), ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname not in ('attach_death_verification_evidence', 'death_evidence_attach_contract');`, 'others');
  const relations = () => must(`select string_agg(c.oid::regclass::text || ':' || c.relkind::text || ':' || coalesce(c.relacl::text, '-') || ':' || c.relrowsecurity::text, E'\\n' order by c.oid::regclass::text) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public', 'storage') and c.relkind in ('r', 'i', 'v', 'm', 'S');`, 'relations');
  const policiesTriggers = () => must(`select (select md5(string_agg(tablename || policyname || coalesce(qual, '') || coalesce(with_check, '') || array_to_string(roles, ','), ',' order by tablename, policyname)) from pg_policies) || ':' || (select count(*) from pg_trigger where not tgisinternal);`, 'policies');
  const othersBefore = others();
  const relBefore = relations().split('\n');
  const polBefore = policiesTriggers();

  // ── P · fixture, and a REAL historical duplicate made by the pre-0079 routine ──
  console.log('\nP · duplicate preflight and refusal, before 0079');
  must(`
    insert into auth.users (id, email, email_confirmed_at) values ('${OWNER}', 'owner@example.test', now()), ('${EXEC}', 'exec@example.test', now()), ('${TRUSTEE}', 'trustee@example.test', now()), ('${BEN}', 'ben@example.test', now());
    insert into public.estates (id, owner_id, name) values ('${ESTATE}', '${OWNER}', 'Integration estate (synthetic)');
    insert into public.document_type (value, display_name) values ('legal', 'Legal') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('sealed', 'Sealed') on conflict do nothing;
    insert into public.estate_memberships (estate_id, user_id, role, status) values ('${ESTATE}', '${BEN}', 'beneficiary', 'approved');
    insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values
      ('${ESTATE}', '${EXEC}', 'executor', 'active', '${OWNER}'), ('${ESTATE}', '${TRUSTEE}', 'trustee', 'active', '${OWNER}');
    insert into storage.objects (bucket_id, name, owner, metadata) values ('documents', 'estates/${ESTATE}/vault/${DOC}.pdf', '${OWNER}', '{"size": 600, "mimetype": "application/pdf"}');
    insert into storage.objects (bucket_id, name, owner, metadata) values ('documents', 'estates/${ESTATE}/vault/${DUP}.pdf', '${OWNER}', '{"size": 600, "mimetype": "application/pdf"}');
    insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path) values
      ('${DOC}', '${ESTATE}', '${OWNER}', 'legal', 'Certificate (synthetic)', 'estates/${ESTATE}/vault/${DOC}.pdf'),
      ('${DUP}', '${ESTATE}', '${OWNER}', 'legal', 'Duplicate target (synthetic)', 'estates/${ESTATE}/vault/${DUP}.pdf');`, 'fixture');
  const CASE = asUser(EXEC, `select public.initiate_death_verification_case('${ESTATE}');`);
  control(/^[0-9a-f-]{36}$/.test(CASE), 'a request opened through the real routine', CASE.slice(0, 60));
  const preflightFile = readFileSync(resolve(ROOT, 'db/verification/0079_death_evidence_duplicate_preflight.sql'), 'utf8');
  const preflight = () => { const r = psql(preflightFile); if (r.status !== 0) die(`preflight: ${r.stderr}`); return r.stdout.trim().split('\n'); };
  control(preflight()[0] === '0|0', 'the preflight reports no duplicate on a clean stack', preflight()[0]);
  const d1 = asUser(EXEC, `select public.attach_death_verification_evidence('${CASE}', '${DUP}');`);
  const d2 = asUser(TRUSTEE, `select public.attach_death_verification_evidence('${CASE}', '${DUP}');`);
  control(/^[0-9a-f-]{36}$/.test(d1) && /^[0-9a-f-]{36}$/.test(d2) && d1 !== d2, 'the pre-0079 routine itself records the same document twice (a real duplicate, not a planted row)');
  const rowsBefore = must(`select count(*) from public.death_verification_evidence;`, 'rows');
  const pf = preflight();
  check(pf[0] === '1|1' && pf.length === 2 && pf[1].includes(DUP) && pf[1].includes('|2|2|'),
    'the read-only preflight reports the pair: 1 pair, 1 surplus receipt, 2 receipts by 2 submitters', pf[0]);
  check(must(`select count(*) from public.death_verification_evidence;`, 'rows') === rowsBefore, 'the preflight changed nothing');
  const ro = psql(`begin transaction read only;\ndelete from public.death_verification_evidence;\nrollback;`);
  check(ro.status !== 0 && /read-only transaction/.test(ro.stderr), "the preflight's read-only transaction refuses a write");
  const refused = psql(`begin;\n${readFileSync(stack.pending[0], 'utf8')}\ncommit;`);
  check(refused.status !== 0 && /0079_duplicate_evidence: 1 request\/document pair/.test(refused.stderr), '0079 REFUSES over the duplicate, naming the preflight', (refused.stderr.match(/0079_duplicate_evidence[^.]*/) ?? [''])[0]);
  check(must(`select count(*) from pg_class where relname = 'death_verification_evidence_case_document_key';`, 'idx') === '0'
     && must(`select count(*) from pg_proc where proname = 'death_evidence_attach_contract';`, 'c') === '0'
     && must(`select count(*) from public.death_verification_evidence;`, 'rows') === rowsBefore, '…and changed nothing: no index, no contract routine, every receipt still there');
  // Disposable stack only: resolve the synthetic duplicate so the rest can run. Never what a migration does.
  must(`delete from public.death_verification_evidence where id = '${d2}';`, 'resolve synthetic duplicate');
  control(preflight()[0] === '0|0', 'after resolving it (on this disposable stack), the preflight is clean again');

  // ── apply 0079, twice ──
  const m0079 = readFileSync(stack.pending[0], 'utf8');
  const first = psql(`begin;\n${m0079}\ncommit;`);
  check(first.status === 0, '0079 applies in one transaction', (first.stderr || '').split('\n')[0]);
  const second = psql(`begin;\n${m0079}\ncommit;`);
  check(second.status === 0, '0079 applies a second time (idempotent)', (second.stderr || '').split('\n')[0]);
  must(`create or replace function public.aal2_is_current() returns boolean language sql stable as $fn$ select true $fn$;`, 'stub');

  // ── B · the new routine keeps the old one ──
  console.log('\nB · 0079 keeps every line of the routine it replaces');
  const newBody = must(`select prosrc from pg_proc where oid = 'public.attach_death_verification_evidence(uuid, uuid)'::regprocedure;`, 'prosrc');
  control(!subsequence(code(newBody), code(liveBody)), 'the subsequence test can fail (the new body is not contained in the old)');
  check(subsequence(code(liveBody), code(newBody)), 'every code line of the pre-0079 routine — auth, executor gate, open-request gate, document gate, insert, audit — appears in 0079, in order');
  const added = code(newBody).filter((l) => !code(liveBody).includes(l));
  check(added.some((l) => l === 'on conflict (case_id, document_id) do nothing') && added.every((l) => !/write_audit|is_estate_executor|grant|security/i.test(l)),
    'what 0079 adds is the identity clause and the existing-receipt lookup only', `${added.length} added lines`);
  const gateAt = (b, t) => code(b).findIndex((l) => l.includes(t));
  check(['auth_required', 'is_estate_executor', 'case_not_open', 'doc_not_in_estate'].every((t) => gateAt(newBody, t) >= 0 && gateAt(newBody, t) < gateAt(newBody, 'insert into public.death_verification_evidence')),
    'every gate still runs before the insert-or-lookup');

  // ── C · nothing else changed ──
  console.log('\nC · nothing else changed');
  check(others() === othersBefore, 'every other routine in public is unchanged (body, privileges, volatility, security, settings)');
  const relAfter = relations().split('\n');
  const newRel = relAfter.filter((r) => !relBefore.includes(r));
  const goneRel = relBefore.filter((r) => !relAfter.includes(r));
  check(goneRel.length === 0 && newRel.length === 1 && newRel[0].startsWith('death_verification_evidence_case_document_key:i:'),
    'the only new relation is the identity index; none removed or re-privileged', newRel.join(' ') || '(none)');
  check(policiesTriggers() === polBefore, 'policies and triggers unchanged');
  check(must(`select proacl::text || prosecdef::text || provolatile::text from pg_proc where oid = 'public.attach_death_verification_evidence(uuid, uuid)'::regprocedure;`, 'acl') === aclBefore,
    'the attach routine keeps its privileges, SECURITY DEFINER and volatility', aclBefore);
  const contractAcl = must(`select array_to_string(array(select grantee::regrole::text from aclexplode((select proacl from pg_proc where proname = 'death_evidence_attach_contract')) where privilege_type = 'EXECUTE' order by 1), ',');`, 'contract acl');
  check(contractAcl === 'authenticated,postgres', 'the contract routine is executable by authenticated (and its owner) only — not anon, not PUBLIC', contractAcl);

  // ── D · behaviour, with 0074 ──
  console.log('\nD · behaviour on this stack');
  // ★ By receipt id, not doc_id: 0074 withholds doc_id from a reader the Vault does not show the document to.
  const listTotal = (uid) => asUser(uid, `select jsonb_array_length(public.list_death_verification_evidence('${CASE}')->'evidence');`);
  const listCount = (uid, id) => asUser(uid, `select count(*) from jsonb_array_elements(public.list_death_verification_evidence('${CASE}')->'evidence') x where x->>'evidence_id' = '${id}';`);
  if (has0074) control(listTotal(EXEC) === '1', "0074's reader lists the one earlier receipt before this document is sent", listTotal(EXEC));
  const r1 = asUser(EXEC, `select public.attach_death_verification_evidence('${CASE}', '${DOC}');`);
  control(/^[0-9a-f-]{36}$/.test(r1), 'the executor\'s first send creates a receipt');
  const r2 = asUser(EXEC, `select public.attach_death_verification_evidence('${CASE}', '${DOC}');`);
  const r3 = asUser(TRUSTEE, `select public.attach_death_verification_evidence('${CASE}', '${DOC}');`);
  check(r2 === r1 && r3 === r1, 'a repeat by the executor and a send by the trustee return the same receipt');
  check(must(`select count(*) from public.death_verification_evidence where case_id = '${CASE}' and document_id = '${DOC}';`, 'rows') === '1'
     && must(`select count(*) from public.audit_logs where action = 'death_case.evidence_attached' and target_id = '${r1}';`, 'events') === '1', 'one row, one attachment event');
  if (has0074) {
    check(listTotal(EXEC) === '2' && listCount(EXEC, r1) === '1' && listTotal(TRUSTEE) === '2' && listCount(TRUSTEE, r1) === '1', "0074's reader lists the receipt ONCE to the executor and to the trustee (one new item after three sends)");
    check(listTotal(BEN) === 'ERR:not_authorized', "0074's reader refuses the beneficiary", listTotal(BEN));
  }
  check(asUser(BEN, `select public.attach_death_verification_evidence('${CASE}', '${DOC}');`) === 'ERR:not_authorized', 'the beneficiary is refused by attach before any existing receipt is looked up');
  check(asUser(EXEC, `select public.death_evidence_attach_contract();`) === 'one_receipt_per_request_document', 'a signed-in caller reads the contract');
  const anon = psql(`set role anon; select public.death_evidence_attach_contract();`);
  check(anon.status !== 0 && /permission denied/.test(anon.stderr), 'anon cannot call the contract routine');
} finally {
  stack?.cleanup();
}
console.log(`\n${failed === 0 ? '✓' : '✗'} 0079 integration: ${total - failed}/${total} checks passed`);
process.exit(failed === 0 ? 0 : 1);
