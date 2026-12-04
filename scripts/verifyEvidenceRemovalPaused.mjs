/**
 * 0079 WITHOUT 0070 — evidence works, and nothing can remove anything. LOCAL ONLY, synthetic people and files.
 *
 * Non-production has never applied 0070, so its removal gate `authorize_storage_removal(text[])` does not exist.
 * There, and wherever the gate is revoked from service_role, this proves:
 *   · submission, the verified open and review work;
 *   · EVERY removal path refuses before deleting anything — the orphan sweep and the case purge (API and
 *     routine), the service gate, and the send path itself, including a send interrupted before it binds and
 *     sends answered `file_changed` or `joined`. Nothing leaves either bucket, nothing is claimed;
 *   · the existing deletion pauses read exactly the same before and after (docs/live-file-protection.md
 *     pause-check);
 *   · with --prove-later-cleanup: once 0070 is applied (an owner decision, simulated LOCALLY), the copies
 *     the sends left behind are claimed and removed through the gate, and no bound copy is touched.
 *
 *   node --experimental-transform-types --no-warnings --import ./scripts/lib/registerLocalApiHooks.mjs \
 *     scripts/verifyEvidenceRemovalPaused.mjs --supabase-workdir <dir> (--build | --existing) [--prove-later-cleanup]
 *
 *   --build     rebuilds the scratch database: bootstrap → every migration from 0061 EXCEPT 0070 → the
 *               documented pause-unguarded-deletion block (the non-production state).
 *   --existing  uses the database as it is (it must already have 0079 and no 0070 gate) and adds its own
 *               synthetic estate; for a rehearsal that has built a nonprod-shaped database.
 * Never prints an address, password, token or TOTP secret.
 */
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { startLocalApi } from './lib/localApiServer.mjs';
import { ROOT, die, lit, openLocalStack, pdf, says, sha } from './lib/evidenceLocalStack.mjs';

const argv = process.argv.slice(2);
const MODE = argv.includes('--build') ? 'build' : argv.includes('--existing') ? 'existing' : die('--build or --existing is required');
const LATER = argv.includes('--prove-later-cleanup');
const stack = openLocalStack(argv.includes('--supabase-workdir') ? argv[argv.indexOf('--supabase-workdir') + 1] : null);
const { projectId, API, ANON, SERVICE, sql, sqlTry, person, stepUp, rpc, putObject } = stack;

let failed = 0, passed = 0;
const check = (ok, label, detail = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`); if (ok) passed += 1; else failed += 1; };
const control = (ok, label, detail = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} [control] ${label}${detail ? ` — ${detail}` : ''}`); if (!ok) die(`positive control failed: ${label} ${detail}`); };

const RUNBOOK = readFileSync(join(ROOT, 'docs/live-file-protection.md'), 'utf8');
const block = (marker) => (RUNBOOK.match(new RegExp('```sql\\n(-- ' + marker + '[\\s\\S]*?)```')) ?? [])[1];
const PAUSE_CHECK = block('pause-check');
control(Boolean(PAUSE_CHECK), 'the documented pause-check is found');
const gatePresent = () => sql(`select to_regprocedure('public.authorize_storage_removal(text[])') is not null;`) === 't';

// ══ 0 · the database ══════════════════════════════════════════════════════════════════════════════════
console.log(`LOCAL STACK ${projectId} (${API}) · ${MODE}`);
const migs = readdirSync(join(ROOT, 'db/migrations')).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const M70 = migs.find((f) => f.startsWith('0070_'));
control(Boolean(M70), '0070 exists in db/migrations (so it is skipped on purpose, not missing)');
if (MODE === 'build') {
  const built = await stack.buildFromZero({ holdFrom: 70, control });
  for (const f of migs.filter((m) => +m.slice(0, 4) > 70)) sql(readFileSync(join(ROOT, 'db/migrations', f), 'utf8'), f);
  const pauseU = block('pause-unguarded-deletion');
  control(Boolean(pauseU), 'the documented pause-unguarded-deletion block is found');
  sql(pauseU, 'pause-unguarded-deletion');
  await stack.reloadSchema();
  console.log(`  bootstrap ${built.phases} phases; migrations ${[...built.applied, ...migs.filter((m) => +m.slice(0, 4) > 70).map((m) => m.slice(0, 4))].join(' ')} (0070 NOT applied)`);
}
control(!gatePresent(), 'the 0070 removal gate does not exist (the non-production state)');
control(sql(`select to_regprocedure('public.death_evidence_attach_contract()') is not null;`) === 't', '0079 is applied');
control(sql(`select public.death_evidence_removal_paused();`) === 't', 'death_evidence_removal_paused() answers true, without raising');
const pause0 = sql(PAUSE_CHECK, 'pause-check');
control(/guarded removal.*\|ABSENT/.test(pause0), 'pause-check: guarded removal ABSENT');
if (MODE === 'build') control(/VERDICT · old orphan sweep\|PAUSED/.test(pause0) && /VERDICT · old owner-immediate purge\|PAUSED/.test(pause0) && /VERDICT · old scheduled drain\|PAUSED/.test(pause0), 'pause-check: the unguarded paths are PAUSED');

// ══ 1 · people, an estate, documents ═════════════════════════════════════════════════════════════════
const owner = await person('owner'), exec = await person('executor');
let revA = await person('reviewera'), revB = await person('reviewerb');
sql(`insert into public.admins (user_id) values ('${revA.id}'), ('${revB.id}') on conflict do nothing;
     insert into public.document_type (value, display_name) values ('legal', 'Legal') on conflict do nothing;
     insert into public.document_sensitivity (value, display_name) values ('low', 'Low'), ('medium', 'Medium'), ('high', 'High'), ('restricted', 'Restricted'), ('sealed', 'Sealed') on conflict do nothing;`);
const tag = sha(Buffer.from(String(Date.now()))).slice(0, 10);
const uuid = (p, n) => `0e7a${p}000-0000-4000-8000-${tag}${String(n).padStart(2, '0')}`;
const E = uuid('e', 1), E2 = uuid('e', 2);
const doc = (n) => uuid('d', n);
const vp = (e, d, s = '') => `estates/${e}/vault/${d}${s}.pdf`;
const FILE = (n, s = '') => pdf(`SYNTHETIC EVIDENCE ${n}${s} (test fixture)`, `MARKER R${n}${s}`);
for (const [e, name] of [[E, 'Removal-paused estate (synthetic)'], [E2, 'Removal-paused closed case (synthetic)']]) {
  sql(`insert into public.estates (id, owner_id, name) values ('${e}', '${owner.id}', ${lit(name)});
       insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${e}', '${exec.id}', 'executor', 'active', '${owner.id}');`, name);
}
for (const n of [1, 2, 3, 4, 5, 6]) {
  const e = n === 6 ? E2 : E;
  control(await putObject(owner.token, 'documents', vp(e, doc(n)), FILE(n)) === 200, `owner uploads document ${n}`);
  sql(`insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes)
       values ('${doc(n)}', '${e}', '${owner.id}', 'legal', 'Synthetic ${n}', ${lit(vp(e, doc(n)))}, 'application/pdf', ${FILE(n).length});`, `document ${n}`);
}
revA = await stepUp(revA); revB = await stepUp(revB);
const c1 = await rpc(exec, 'initiate_death_verification_case', { p_estate: E }), c2 = await rpc(exec, 'initiate_death_verification_case', { p_estate: E2 });
control(c1.ok && c2.ok, 'two open requests');
const CASE = c1.data, CASE2 = c2.data;

process.env.SUPABASE_URL = API; process.env.SUPABASE_PUBLISHABLE_KEY = ANON; process.env.SUPABASE_SECRET_KEY = SERVICE;
const api = await startLocalApi({ root: ROOT });
const call = async (p, path, body, base = api.base) => {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.token}` }, body: JSON.stringify(body) });
  const bytes = Buffer.from(await r.arrayBuffer()); let json = null; try { json = JSON.parse(bytes.toString('utf8')); } catch { /* bytes */ }
  return { status: r.status, bytes, json };
};
const submit = (c, n, v = 1) => call(exec, '/api/vault/grants/submit_death_evidence', { caseId: c, documentId: doc(n), fileVersion: v });
const view = (p, ev) => call(p, '/api/claims/view_death_evidence', { evidenceId: ev });
const review = (p, ev, o) => rpc(p, 'admin_review_death_evidence', { p_evidence: ev, p_outcome: o, p_note: 'synthetic' });

/** Everything removal could change, in one string: both buckets' object names, the removal ledgers, every attempt. */
const world = () => sql(`select concat_ws(E'\\n',
  (select string_agg(bucket_id || ':' || name, ',' order by bucket_id, name) from storage.objects where bucket_id in ('death-evidence', 'documents')),
  (select count(*) from public.death_evidence_object_removals)::text, (select count(*) from public.death_evidence_case_purges)::text,
  (select string_agg(concat_ws(':', id, state, refusal), ',' order by id) from public.death_evidence_submissions),
  (select string_agg(concat_ws(':', id, review_status, evidence_object), ',' order by id) from public.death_verification_evidence));`);
const copies = () => +sql(`select count(*) from storage.objects where bucket_id = 'death-evidence';`);

// ══ 2 · evidence works without 0070 ══════════════════════════════════════════════════════════════════
console.log('\n2 · SUBMIT, OPEN, REVIEW — with no removal gate');
const s1 = await submit(CASE, 1);
check(s1.status === 201 && s1.json?.result === 'recorded', 'the executor submits document 1: a bound receipt', `${s1.status}`);
const R1 = s1.json?.evidenceId;
const o1 = await view(revA, R1);
check(o1.status === 200 && says(o1.bytes, 'MARKER R1') && sha(o1.bytes) === sha(FILE(1)), 'reviewer A opens it: the exact submitted bytes, verified');
const b1 = await review(revB, R1, 'reviewed_accepted');
check(!b1.ok && b1.message === 'evidence_file_not_verified', 'reviewer B, who did not open it, cannot accept', b1.message);
check((await review(revA, R1, 'reviewed_accepted')).ok, 'reviewer A accepts it');
const s6 = await submit(CASE2, 6);
check(s6.status === 201, 'a bound copy on the second request too', `${s6.status}`);
check((await rpc(revA, 'admin_decide_death_verification_case', { p_case: CASE2, p_decision: 'reject', p_note: 'synthetic: closed for the purge proof' })).ok, 'the second request is decided (rejected): it is closed, so a purge would be eligible');

// ══ 3 · interrupted and refused sends leave copies, and remove nothing ══════════════════════════════
console.log('\n3 · INTERRUPTED AND REFUSED SENDS — the send path removes nothing');
// a) the API process dies after writing the copy, before binding it (the REAL route, in a child process)
async function killedSend(caseId, n) {
  const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(ROOT, 'scripts/lib/registerLocalApiHooks.mjs'), join(ROOT, 'scripts/lib/localApiChild.mjs')],
    { env: { ...process.env, AW_API_ROOT: ROOT, AW_LOCAL_FAULT: 'exit_before:complete_death_evidence_submission' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = ''; child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((r) => child.on('exit', (code, sig) => r(code ?? sig)));
  const base = await new Promise((ok, no) => { let o = ''; child.stdout.on('data', (d) => { o += d; const m = o.match(/READY (\S+)/); if (m) ok(m[1]); }); setTimeout(() => no(new Error('child did not start')), 20000); });
  let answer = 'answered';
  try { await call(exec, '/api/vault/grants/submit_death_evidence', { caseId, documentId: doc(n), fileVersion: 1 }, base); } catch { answer = 'no answer'; }
  return { answer, code: await exited, fault: /FAULT: process exits before complete_death_evidence_submission/.test(err) };
}
const before3 = copies();
const k = await killedSend(CASE, 2);
check(k.answer === 'no answer' && k.code === 137 && k.fault, 'document 2: the API dies after copying, before binding; no answer', `${k.answer}, exit ${k.code}`);
const sub2 = () => sql(`select concat_ws('|', state, coalesce(refusal, '')) from public.death_evidence_submissions where document_id = '${doc(2)}';`);
check(copies() === before3 + 1 && sub2() === 'pending|', '…its copy stays, its attempt is pending, no receipt');

// b) and c) through the REAL evidenceFiles + production wiring, in process, with one hook on the Vault read
const { submitDeathEvidence } = await import(join(ROOT, 'lib/deathEvidence/evidenceFiles.ts'));
const { productionEvidenceFileDeps } = await import(join(ROOT, 'lib/deathEvidence/wiring.ts'));
const realDeps = productionEvidenceFileDeps(exec.token);
let removerCalls = 0;
const counted = { ...realDeps, removeEvidenceObject: async (name) => { removerCalls += 1; return realDeps.removeEvidenceObject(name); } };
const withHook = (hook) => ({ ...counted, openVaultObject: async (path, signal) => { await hook(); return realDeps.openVaultObject(path, signal); } });
// b) the owner replaces document 3 while its send is reading the bytes → file_changed
const fc = await submitDeathEvidence(withHook(async () => {
  control(await putObject(owner.token, 'documents', vp(E, doc(3), '-v2'), FILE(3, 'v2')) === 200
    && (await rpc(owner, 'replace_vault_document', { p_doc_id: doc(3), p_new_storage_path: vp(E, doc(3), '-v2') })).ok, 'the owner replaces document 3 mid-send');
}), { caseId: CASE, documentId: doc(3), fileVersion: 1 });
const fcBody = await fc.json();
check(fc.status === 409 && fcBody.error === 'evidence_file_changed', 'document 3: refused file_changed, never bound to the new file', `${fc.status} ${fcBody.error}`);
check(sql(`select concat_ws('|', state, refusal) from public.death_evidence_submissions where document_id = '${doc(3)}';`) === 'refused|file_changed', '…its attempt is closed; its copy is kept, unbound');
// c) another send of document 4 binds while this one is reading → joined
const jn = await submitDeathEvidence(withHook(async () => { control((await submit(CASE, 4)).status === 201, 'a second send of document 4 binds first'); }), { caseId: CASE, documentId: doc(4), fileVersion: 1 });
const jnBody = await jn.json();
check(jn.status === 200 && jnBody.result === 'existing', 'document 4: this send joins the receipt that won', `${jn.status} ${jnBody.result}`);
check(removerCalls === 0, 'across b) and c) the send code never called the remover', String(removerCalls));
check(copies() === before3 + 4, 'four copies were written by these sends and all four are still stored (one bound, three unbound)', `${before3} → ${copies()}`);

// ══ 4 · every removal door refuses before deleting anything ═════════════════════════════════════════
console.log('\n4 · EVERY REMOVAL PATH — refused, nothing removed, nothing claimed');
const w0 = world();
control(w0.split('\n')[0].split(',').filter((n) => n.startsWith('death-evidence:')).length === copies() && copies() > 0, 'the observation sees the evidence copies it must protect', String(copies()));
for (const g of [0, 60]) {
  const sw = await call(revA, '/api/claims/sweep_death_evidence_orphans', { graceMinutes: g });
  check(sw.status === 409 && sw.json?.error === 'deletion_paused', `API sweep (grace ${g}) → 409 deletion_paused`, `${sw.status} ${sw.json?.error}`);
}
const pg = await call(revA, '/api/claims/purge_death_evidence_case', { caseId: CASE2, reason: 'synthetic purge attempt' });
check(pg.status === 409 && pg.json?.error === 'deletion_paused', 'API purge of a CLOSED request → 409 deletion_paused', `${pg.status} ${pg.json?.error}`);
const cl = await rpc(revA, 'claim_death_evidence_orphans', { p_grace_minutes: 0, p_max: 100 });
check(!cl.ok && cl.message === 'deletion_paused', 'the claim routine, called directly → deletion_paused', cl.message);
const bp = await rpc(revA, 'begin_death_evidence_case_purge', { p_case: CASE2, p_reason: 'synthetic purge attempt' });
check(!bp.ok && bp.message === 'deletion_paused', 'the purge routine, called directly → deletion_paused', bp.message);
const fin = await rpc(revA, 'finish_death_evidence_case_purge', { p_case: CASE2 });
check(!fin.ok && fin.message === 'purge_not_started', 'finishing a purge that was never begun → purge_not_started', fin.message);
const everything = sql(`select string_agg(name, ',' order by name) from storage.objects where bucket_id = 'death-evidence';`).split(',');
const gate = await rpc({ token: SERVICE }, 'authorize_death_evidence_removal', { p_objects: everything });
check(gate.ok && gate.data.length === everything.length && gate.data.every((r) => r.removable === false && r.reason === 'paused'), 'the service gate, asked about EVERY stored copy → paused, for each', `${gate.data?.length} rows`);
const delCase = sqlTry(`delete from public.death_verification_cases where id = '${CASE2}';`);
check(!delCase.ok && delCase.error === 'evidence_copies_remain', 'deleting the closed request directly is refused while its copy exists (kept, not stranded)', delCase.error);
check(world() === w0, 'NOTHING changed: both buckets\' objects, the removal and purge ledgers, every attempt and receipt are identical');
check(sub2() === 'pending|', 'the interrupted attempt was not even closed: the claim refused before touching it');
check(sql(PAUSE_CHECK) === pause0, 'the existing deletion pauses read exactly as before (pause-check identical)');

// ══ 5 · later, through the authorized path ═══════════════════════════════════════════════════════════
if (LATER) {
  console.log('\n5 · LATER — 0070 applied (an owner decision, simulated LOCALLY); cleanup through the gate');
  sql(readFileSync(join(ROOT, 'db/migrations', M70), 'utf8'), M70);
  await stack.reloadSchema();
  control(gatePresent() && sql(`select public.death_evidence_removal_paused();`) === 'f', 'the gate exists and is granted: removal is no longer paused');
  const boundBefore = sql(`select string_agg(evidence_object, ',' order by evidence_object) from public.death_verification_evidence where evidence_object is not null;`);
  const early = await call(revA, '/api/claims/sweep_death_evidence_orphans', { graceMinutes: 0 });
  check(early.status === 200 && early.json?.claimed === 2 && early.json?.removed === 2, 'the sweep removes the two closed attempts\' copies (file_changed, joined); the pending one is left — it could still complete', JSON.stringify(early.json));
  sql(`update public.death_evidence_submissions set expires_at = clock_timestamp() - interval '1 minute' where document_id = '${doc(2)}';`);   // time passes, for that attempt only
  const late = await call(revA, '/api/claims/sweep_death_evidence_orphans', { graceMinutes: 0 });
  check(late.status === 200 && late.json?.claimed === 1 && late.json?.removed === 1 && sub2() === 'expired|unfinished', 'once expired, the interrupted copy is claimed, closed and removed', JSON.stringify(late.json));
  check(sql(`select string_agg(reason || ':' || status, ',' order by reason) from public.death_evidence_object_removals;`) === 'abandoned_copy:removed,abandoned_copy:removed,unfinished_submission:removed', 'each is recorded with why, and that it was removed');
  const boundAfter = sql(`select string_agg(e.evidence_object, ',' order by e.evidence_object) from public.death_verification_evidence e join storage.objects o on o.bucket_id = 'death-evidence' and o.name = e.evidence_object;`);
  check(boundAfter === boundBefore, 'every bound copy is still stored');
  check((await view(revB, R1)).status === 200, 'and still opens, verified');
  const pu = await call(revA, '/api/claims/purge_death_evidence_case', { caseId: CASE2, reason: 'synthetic purge, now allowed' });
  check(pu.status === 200 && pu.json?.result === 'copies_removed' && pu.json?.removed === 1, 'the closed request\'s copy is purged through the gate', JSON.stringify(pu.json));
}

await api.close();
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} checks passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
