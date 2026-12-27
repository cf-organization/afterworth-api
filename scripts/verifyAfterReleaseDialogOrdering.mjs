#!/usr/bin/env node
/**
 * AFTER-RELEASE FILE VIEW — a pending dialog and the change that invalidates it, IN TWO SESSIONS (0080).
 * ═══════════════════════════════════════════════════════════════════════════════════════════════
 * THE INVARIANT. Once a change to the grant, the document, the estate's owner or the estate's lifecycle
 * invalidates a pending confirmation, restoring eligibility must not make that confirmation usable
 * again.
 *
 * scripts/verifyAfterReleaseFileView.mjs proves this one statement after another. This script stages the
 * OVERLAP it cannot: session A makes the invalidating change and holds its transaction open; session B,
 * the owner, opens a dialog; A commits; eligibility is restored; the owner presses Confirm.
 *
 *   --state nonprod      0072 + 0078 already applied, with a LIVE instruction, its audit history and a
 *                        pending dialog on the database; then 0080. The instruction, every audit row and
 *                        every other 0078 routine must be byte-identical afterwards.           (default)
 *   --state production   0072 only (what 0078 needs, 0078 absent); 0080 alone must refuse; then 0078, 0080.
 *                        Before 0078+0080 and after, the API library AS IT IS AT c648b2ae (the build that
 *                        serves production today) is executed against this database.
 *   --without-fix        do not apply 0080. The same checks then FAIL: that is the regression control.
 *
 * Also rehearsed, both states: db/hotfix/after_release_suspend.sql / _resume.sql — switching the feature
 * off after an owner has instructed, with no row removed.
 *
 * Also executed, read from docs/after-release-file-view.md (never from a copy kept here):
 *   inventory-0078   one row per preflight prerequisite; each row is made to say "missing" on its own.
 *   postcheck-0080   must print one line for the corrected routine and another for the original and for
 *                    three broken variants. postcheck-0078 prints the same line for all of them.
 *   cutover-0080     staged with calls to the OLD routine still running, and uncommitted, while 0080 is
 *                    applied: the reading must say "wait" until none of their dialogs can complete.
 * Suspension is tested as TWO properties: no new dialog starts; a dialog prepared earlier cannot complete.
 * And the owner's withdraw is exercised while suspended.
 *
 * ★ IT CANNOT BE POINTED AT A REAL DATABASE. It talks only to the container it created (aw-b3do-<pid>),
 *   through `docker exec`, and removes it in `finally`. ★ EXITS 2 WITHOUT DOCKER. ★ Never prints an id.
 */
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

for (const f of ['--database-url', '--db-url', '--project-ref', '--linked', '--remote', '--production', '--host', '--dsn']) {
  if (process.argv.some((a) => a.split('=')[0] === f)) { console.error(`REFUSED — ${f} is not accepted. This verification only ever targets a container it creates itself.`); process.exit(2); }
}
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BOOT = join(ROOT, 'db/bootstrap');
const MIGS = readdirSync(join(ROOT, 'db/migrations'));
const find = (prefix) => { const f = MIGS.find((m) => m.startsWith(prefix)); if (!f) throw new Error(`migration ${prefix}* not found`); return join(ROOT, 'db/migrations', f); };
const fixArg = process.argv.indexOf('--fix-file');   // a deliberately broken copy of 0080, for mutation runs
const M0065 = find('0065_'), M0072 = find('0072_'), M0078 = find('0078_'), M0080 = fixArg >= 0 && process.argv[fixArg + 1] ? resolve(process.argv[fixArg + 1]) : find('0080_');
const SUSPEND = join(ROOT, 'db/hotfix/after_release_suspend.sql'), RESUME = join(ROOT, 'db/hotfix/after_release_resume.sql');
const RUNBOOK = join(ROOT, 'docs/after-release-file-view.md');
/** A runbook block, read from the document an operator pastes from — never a copy kept here. */
const runbookSql = (marker) => { const m = [...readFileSync(RUNBOOK, 'utf8').matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]).filter((b) => b.startsWith(`-- ${marker} `) || b.startsWith(`-- ${marker}\n`)); if (m.length !== 1) throw new Error(`runbook block "${marker}" not found exactly once`); return m[0]; };
const stateArg = process.argv.indexOf('--state');
const STATE = stateArg >= 0 ? process.argv[stateArg + 1] : 'nonprod';
if (!['nonprod', 'production'].includes(STATE)) { console.error('REFUSED — --state expects nonprod or production'); process.exit(2); }
const FIX = !process.argv.includes('--without-fix');
const OLD_API_SHA = 'c648b2ae26156ed9712e7e284b0c58b5e159894c';
const say = (m) => console.log(m);

const CONTAINER = `aw-b3do-${process.pid}`;
const rm = () => spawnSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' });   // only the container this run created, by exact name
const exec = (args, input) => spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-v', 'ON_ERROR_STOP=1', '-q', ...args, '-f', '-'], { input, encoding: 'utf8' });
const psql = (sql) => exec([], sql);
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed:\n${(r.stderr || '').slice(0, 1500)}`); };
const errOf = (r) => ((r.stderr || '').split('\n').find((l) => /ERROR:/.test(l)) ?? 'error').replace(/^.*ERROR:\s*/, '').trim();
const run = (uid, sql, pre = '') => {
  const head = uid == null ? `select set_config('app.uid', '', false);` : `select set_config('app.uid', '${uid}', false);\nset role authenticated;`;
  const r = exec(['-tA', '-F', '\t'], `\\set VERBOSITY verbose\n${head}\n${pre}\n\\echo <<R>>\n${sql.trim().replace(/;?$/, ';')}`);
  if (r.status !== 0) return { ok: false, err: errOf(r), rows: [] };
  const after = r.stdout.slice(r.stdout.indexOf('<<R>>') + 5);
  return { ok: true, err: '', rows: after.split('\n').filter((l) => l.length > 0).map((l) => l.split('\t')) };
};
const q = (sql) => { const r = run(null, sql); if (!r.ok) throw new Error(`query failed: ${sql.slice(0, 160)}\n${r.err}`); return (r.rows.pop() ?? [''])[0]; };
const one = (uid, sql) => { const r = run(uid, sql); return r.ok ? (r.rows[0]?.[0] ?? 'no_row') : `refused:${r.err}`; };
const lit = (s) => (s == null ? 'null' : `'${String(s).replace(/'/g, "''")}'`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const code = (v) => String(v).replace(/^refused:/, '').replace(/^[0-9A-Z]{5}:\s*/, '');
/** An INDEPENDENT connection: its own backend, its own transaction. Statements run in order; answers are read by marker. */
class Session { constructor() { this.buf = ''; this.n = 0; this.w = new Map();
    this.p = spawn('docker', ['exec', '-i', CONTAINER, 'sh', '-c', 'psql -U postgres -X -q -At 2>&1']);
    this.p.stdout.on('data', (d) => { this.buf += d.toString(); for (const [k, v] of this.w) { const i = this.buf.indexOf(`<<DONE ${k}>>`); if (i >= 0) { this.w.delete(k); v.resolve(this.buf.slice(v.from, i).trim()); } } }); }
  run(sql) { const k = ++this.n; const from = this.buf.length; let res; const promise = new Promise((r) => (res = r)); this.w.set(k, { from, resolve: res });
    this.p.stdin.write(sql.trim().replace(/;?$/, ';') + `\n\\echo <<DONE ${k}>>\n`);
    // A staged wait is seconds long. Anything still unanswered after two minutes is a broken stage: fail loudly, never hang.
    return Promise.race([promise, new Promise((_, rej) => { const t = setTimeout(() => rej(new Error(`a session statement did not return in 120s: ${sql.slice(0, 80)}`)), 120000); t.unref(); promise.then(() => clearTimeout(t)); })]); }
  async init() { await this.run('\\set VERBOSITY verbose'); this.pid = (await this.run('select pg_backend_pid()')).trim(); return this; }
  end() { this.p.stdin.end(); } }

let failures = 0, checks = 0;
const check = (ok, what) => { checks += 1; if (!ok) failures += 1; say(`${ok ? '  ok  ' : '  FAIL'} ${what}`); };

// ── synthetic identities (fixed uuids, example.test — nobody real) ──
const U = (n) => `0b800000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DANA = U(1), RILEY = U(2), SAM = U(3), OTHER = U(4), EXEC = U(8), ADMIN = U(9), IVY = U(10);
const E = (n) => `0e800000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const D = (n) => `0d800000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const G = (n) => `0c800000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const GI = (n) => `0c800000-0000-4000-8000-9${String(n).padStart(11, '0')}`;   // the immediate grant (Ivy) of estate n
const GS = (n) => `0c800000-0000-4000-8000-8${String(n).padStart(11, '0')}`;   // Sam's after-death grant of estate n
const N_ESTATES = 20;
const vault = (e, d) => `estates/${e}/vault/${d}.pdf`;
const BYTES = (n) => Buffer.from(`%PDF-1.7 synthetic file of estate ${n} - not a real document`);
const shaOf = (b) => createHash('sha256').update(b).digest('hex');
const SVC = 'set role service_role;';
const svc = (sql) => run(null, sql, SVC);

const beginSql = (n, grantee = RILEY, g = G(n)) => `select coalesce(confirmation_id::text, '-') || '|' || already_instructed from public.begin_after_release_file_view('${E(n)}', '${D(n)}', '${grantee}', '${g}', 1)`;
const attest = (ref, sha) => { const r = svc(`select public.attest_after_release_file_view(${lit(ref)}, ${lit(sha)})`); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
const gateRow = (uid, ref) => { const r = run(uid, `select (storage_path is not null)::text || '|' || already_instructed from public.authorize_after_release_file_view_confirm(${lit(ref)})`); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
const complete = (ref, sha) => { const r = svc(`select public.complete_after_release_file_view(${lit(ref)}, ${lit(sha)})`); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
/** The owner presses Confirm on an existing reference: gate, then complete. */
const confirm = (ref, n) => { const gt = gateRow(DANA, ref); if (gt.startsWith('refused:')) return gt; if (gt.endsWith('|true')) return 'already_instructed'; return complete(ref, shaOf(BYTES(n))); };
/** A whole FRESH dialog: begin, attest, confirm. */
const instruct = (n, grantee = RILEY, g = G(n)) => { const b = one(DANA, beginSql(n, grantee, g)); if (b.startsWith('refused:')) return b; const [ref, already] = b.split('|'); if (already === 'true') return 'already_instructed'; const a = attest(ref, shaOf(BYTES(n))); if (a !== 't') return a; return confirm(ref, n); };
const liveIns = (g) => q(`select count(*) from public.document_file_view_instructions where grant_id = '${g}' and ended_at is null`);
const pending = (g) => q(`select count(*) from public.document_file_view_instruction_confirmations where grant_id = '${g}' and used_at is null`);
const outcomeOf = (ref) => q(`select coalesce((select outcome from public.document_file_view_instruction_confirmations where id = ${lit(ref)}), 'pending')`);
const lifecycle = (n) => q(`select public.estate_lifecycle_state('${E(n)}')`);
const seam = (n, to, kase) => must(psql(`select public.apply_estate_lifecycle_transition('${E(n)}', ${lit(to)}, ${kase ? lit(kase) : 'null'}, 'verification: sanctioned seam');`), `transition to ${to}`);
const real = (uid, sql, what) => { const v = one(uid, sql); if (String(v).startsWith('refused:')) throw new Error(`fixture step failed (${what}): ${v}`); return v; };
let TOP = null;
const toReleased = (n) => { const k = real(EXEC, `select public.initiate_death_verification_case('${E(n)}')`, 'initiate');
  real(ADMIN, `select public.admin_set_attained_verification_level('${k}', '${TOP}', 'synthetic basis')`, 'level'); real(ADMIN, `select public.admin_decide_death_verification_case('${k}', 'verify', 'synthetic decision')`, 'verify');
  seam(n, 'owner_notification_dispatched', k); seam(n, 'challenge_window', k); must(psql(`update public.estate_lifecycle set challenge_window_started_at = now() where estate_id = '${E(n)}';`), 'window clock'); seam(n, 'released', k); };
const fingerprint = (sql) => q(`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) || ':' || count(*) from (${sql}) x`);

// ── the API library exactly as c648b2ae has it, run against this database ──
const namedArgs = (args) => Object.entries(args).map(([k, v]) => `${k} => ${typeof v === 'number' ? v : lit(v)}`).join(', ');
const SCALAR = new Set(['turn_off_document_file_view', 'attest_document_file_view_confirmation', 'complete_document_file_view_allow', 'release_document_file_open']);
const rpcAs = (uid, pre) => async (fn, args) => {
  const sql = SCALAR.has(fn) ? `select to_json(public.${fn}(${namedArgs(args)}))` : `select coalesce(json_agg(row_to_json(x)), '[]'::json) from (select * from public.${fn}(${namedArgs(args)})) x`;
  const r = run(uid, sql, pre);
  if (!r.ok) { const m = /^([0-9A-Z]{5}):\s*(.*)$/.exec(r.err); return { data: null, error: { code: m ? m[1] : undefined, message: m ? m[2] : r.err } }; }
  return { data: JSON.parse(r.rows.map((x) => x.join('\t')).join('\n')), error: null };
};
const oldDeps = (uid) => ({
  rpc: rpcAs(uid, ''), serviceRpc: rpcAs(null, SVC),
  openObject: async (path) => { const m = /^estates\/[0-9a-f-]+\/vault\/0d800000-0000-4000-8000-0*(\d+)\.pdf$/.exec(path); if (!m) return null; const b = BYTES(Number(m[1])); return { declaredLength: b.byteLength, body: new Blob([b]).stream() }; },
  sha256Hex: async (bytes) => shaOf(Buffer.from(bytes)),
});

let old = null;
const dir = mkdtempSync(join(tmpdir(), 'aw-0080-'));
try {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) { console.error('✗ CANNOT VERIFY — Docker is not available. The rule must be EXECUTED, not described.'); process.exit(2); }
  say(`state: ${STATE} · 0080 ${FIX ? 'applied' : 'NOT applied (regression control: failures below are the finding)'}`);
  rm();
  must(spawnSync('docker', ['run', '-d', '--name', CONTAINER, '-e', 'POSTGRES_PASSWORD=verify', 'postgres:16'], { encoding: 'utf8' }), 'docker run');
  for (let i = 0; i < 60; i++) { if (spawnSync('docker', ['exec', CONTAINER, 'pg_isready', '-U', 'postgres'], { stdio: 'ignore' }).status === 0) break; await sleep(1000); }
  await sleep(1500);
  must(psql(readFileSync(join(BOOT, 'testing/PLATFORM_SHIM_NOT_PRODUCTION.sql'), 'utf8')), 'platform shim');
  const phases = readdirSync(BOOT).filter((f) => /^\d+_.*\.sql$/.test(f)).sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]));
  for (const f of phases) must(psql(readFileSync(join(BOOT, f), 'utf8')), `bootstrap ${f}`);
  must(psql(readFileSync(M0065, 'utf8')), 'migration 0065 (upload policy)');
  must(psql(`alter table storage.objects add column if not exists metadata jsonb, add column if not exists created_at timestamptz default now();
    create unique index if not exists verify_objects_name on storage.objects (bucket_id, name);
    insert into storage.buckets (id, name) values ('documents', 'documents') on conflict do nothing;
    create or replace function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('app.uid', true), '')::uuid $fn$;
    -- ★ VERIFICATION-ONLY: the admin gate's session-freshness legs. Not production DDL.
    create or replace function auth.jwt() returns jsonb language sql stable as $fn$ select jsonb_build_object('iat', extract(epoch from now())::bigint, 'aal', 'aal2') $fn$;
    create or replace function public.aal2_is_current() returns boolean language sql stable as $fn$ select true $fn$;
    grant select, insert, update, delete on storage.objects to service_role;
    alter role service_role bypassrls;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`), 'verification overrides');
  for (const [id, who] of [[DANA, 'dana'], [RILEY, 'riley'], [SAM, 'sam'], [OTHER, 'other'], [EXEC, 'executor'], [ADMIN, 'operator'], [IVY, 'ivy']])
    must(psql(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', '${who}@example.test', now()) on conflict do nothing;`), 'user');
  must(psql(`insert into public.admins (user_id) values ('${ADMIN}') on conflict do nothing;
    insert into public.document_type (value, display_name) values ('insurance', 'Insurance') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('low', 'Low'), ('medium', 'Medium'), ('high', 'High'), ('restricted', 'Restricted'), ('sealed', 'Sealed') on conflict do nothing;
    insert into public.document_subtype (subtype, parent_doc_type, display_name) values ('insurance_policy', 'insurance', 'Insurance policy') on conflict do nothing;
    insert into public.release_safety_policy (id, challenge_window) values (true, interval '7 days') on conflict (id) do update set challenge_window = excluded.challenge_window;`), 'catalogs');
  const grantRow = (id, n, grantee, rc) => `insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values ('${id}', '${E(n)}', '${grantee}', 'beneficiary', '${D(n)}', null, 'full_detail', '${rc}', 'active', '${DANA}');`;
  for (let n = 1; n <= N_ESTATES; n++) {
    must(psql(`insert into public.estates (id, owner_id, name) values ('${E(n)}', '${DANA}', 'Synthetic estate ${n}');
      insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${E(n)}', '${EXEC}', 'executor', 'active', '${DANA}');
      insert into public.documents (id, estate_id, owner_id, doc_type, doc_subtype, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${D(n)}', '${E(n)}', '${DANA}', 'insurance', 'insurance_policy', 'Insurance policy', ${lit(vault(E(n), D(n)))}, 'application/pdf', ${BYTES(n).byteLength}, false, 'high');
      insert into storage.objects (bucket_id, name, metadata) values ('documents', ${lit(vault(E(n), D(n)))}, '{"size": ${BYTES(n).byteLength}, "mimetype": "application/pdf"}') on conflict do nothing;
      ${grantRow(G(n), n, RILEY, 'after_verified_death')} ${grantRow(GS(n), n, SAM, 'after_verified_death')} ${grantRow(GI(n), n, IVY, 'immediately')}`), `estate ${n}`);
  }
  TOP = q(`select enumlabel from pg_enum where enumtypid = 'public.verification_level'::regtype order by enumsortorder desc limit 1`);
  // ══ I · the owner's read-only inventory for a failed preflight-0078 ══
  const rowsOf = (sql, pre = '') => { const r = run(null, sql, pre); if (!r.ok) throw new Error(`runbook block failed: ${r.err}`); return r.rows; };
  const line = (sql, pre = '') => rowsOf(sql, pre).pop().join(' | ');
  const INV = runbookSql('inventory-0078'), PRE78 = runbookSql('preflight-0078');
  const missing = (rows) => rows.filter((r) => r[5] === 'missing').map((r) => r[2].replace(/^public\./, ''));
  const FROM_0072 = ['file_open_resolve', 'authorize_document_file_open', 'release_document_file_open', 'document_file_view_hints', 'document_file_view_state', 'file_view_take_locks', 'file_view_owner_is', 'file_view_audit', 'document_file_open_attempts', 'document_file_view_approvals', 'documents.file_version'];
  say('\n── I · inventory-0078: one row per prerequisite, same predicates as the preflight ──');
  { const inv = rowsOf(INV); const pre = line(PRE78).split(' | ');
    check(inv.length === 19 && inv.every((r) => r.length === 6), `the inventory returns 19 rows of 6 columns on a database WITHOUT 0072 (no error from any absent object)`);
    check(pre[0] === '11' && pre[1] === '0', `positive control: preflight-0078 without 0072 answers ${pre.join(' | ')} — the count the owner saw`);
    check(String(missing(inv.slice(0, 18)).length) === pre[0], 'the number of missing rows equals the preflight count');
    check(missing(inv).slice().sort().join() === FROM_0072.slice().sort().join(), 'without 0072, the missing rows are exactly the eleven objects 0072 creates, and nothing else');
    check(JSON.stringify(rowsOf(INV)) === JSON.stringify(inv), 'run twice, the inventory answers identically'); }
  must(exec(['-1'], readFileSync(M0072, 'utf8')), '0072');
  { const inv = rowsOf(INV);
    check(missing(inv).length === 0 && line(PRE78).startsWith('0 | 0 | '), 'with 0072: every row present, and the preflight count is 0');
    // Every row must be able to say "missing": take each object away inside a transaction that is rolled back.
    const gone = (kind, object) => kind === 'function' ? `do $m$ declare r record; i int := 0; begin for r in select p.oid::regprocedure::text as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = ${lit(object)} loop i := i + 1; execute format('alter function %s rename to %I', r.sig, 'zz_gone_' || i); end loop; if i = 0 then raise exception 'nothing to rename'; end if; end $m$;`
      : kind === 'table' ? `alter table public.${object} rename to zz_gone;` : `alter table public.documents rename column file_version to zz_gone;`;
    let exact = 0; const wrong = [];
    for (const r of inv.slice(0, 18)) { const object = r[2].replace(/^public\./, '');
      const got = rowsOf(`begin; ${gone(r[1], object)} ${INV.trim().replace(/;$/, '')}; rollback`);
      const pre = rowsOf(`begin; ${gone(r[1], object)} ${PRE78.trim().replace(/;$/, '')}; rollback`).pop()[0];
      const expect = object === 'documents' ? ['documents', 'documents.file_version'] : [object];
      if (missing(got).join() === expect.join() && pre === String(expect.length)) exact += 1; else wrong.push(object); }
    check(exact === 18, `each of the 18 objects, taken away alone (rolled back), turns exactly its own row to missing and moves the preflight count with it${wrong.length ? ` — WRONG: ${wrong.join(', ')}` : ''}`);
    const iso = rowsOf(INV, `set default_transaction_isolation = 'repeatable read';`).pop();
    check(iso[4] === 'repeatable read' && iso[5] === 'missing', 'row 19 reports another default isolation as missing, with the value found');
    check(missing(rowsOf(INV)).length === 0, 'after the rolled-back removals the database is as it was: nothing missing'); }
  say(`bootstrap applied: ${phases.length} phases + 0065 + 0072; ${N_ESTATES} synthetic estates`);

  // The library as production serves it today.
  const oldSrc = spawnSync('git', ['-C', ROOT, 'show', `${OLD_API_SHA}:lib/vault/fileViewing.ts`], { encoding: 'utf8' });
  must(oldSrc, `git show ${OLD_API_SHA.slice(0, 8)}:lib/vault/fileViewing.ts`);
  writeFileSync(join(dir, 'oldFileViewing.ts'), oldSrc.stdout);
  old = await import(pathToFileURL(join(dir, 'oldFileViewing.ts')).href);
  const oldOpen = async (uid, n) => { const res = await old.openDocumentFile(oldDeps(uid), D(n)); const body = Buffer.from(await res.arrayBuffer()); return res.status === 200 ? `200:${shaOf(body) === shaOf(BYTES(n)) ? 'the stored bytes' : 'OTHER BYTES'}` : `${res.status}:${(() => { try { return JSON.parse(body.toString()).error; } catch { return '?'; } })()}`; };
  const oldAllow = async (n) => { const p = await old.prepareDocumentFileView(oldDeps(DANA), { estateId: E(n), documentId: D(n), granteeUserId: IVY, grantId: GI(n), fileVersion: 1 }); const pj = await p.json(); if (p.status !== 200 || pj.result !== 'ready') return `prepare ${p.status} ${pj.result ?? pj.error}`; const a = await old.allowDocumentFileView(oldDeps(DANA), pj.confirmationRef); const aj = await a.json(); return `${a.status}:${aj.result ?? aj.error}`; };
  const oldState = async (n) => { const s = await old.readFileViewState(oldDeps(DANA), D(n)); return s instanceof Response ? `refused ${s.status}` : `${s.grants.length} grants, version ${s.fileVersion}, allowed ${s.grants.filter((x) => x.allowed).length}`; };
  const oldHints = async (uid, n) => (await old.readOpenableDocumentIds(oldDeps(uid).rpc, E(n))).has(D(n));

  const apply0080 = () => exec(['-1'], readFileSync(M0080, 'utf8'));
  const OTHER_0078 = `select p.proname || md5(p.prosrc) || coalesce(p.proacl::text, '-') || pg_get_function_result(p.oid) as x from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname <> 'begin_after_release_file_view' and (p.proname like '%after_release%' or p.proname in ('file_open_resolve', 'authorize_document_file_open', 'release_document_file_open', 'document_file_view_hints', 'document_file_view_state', 'document_file_view_instructions_guard'))`;
  const BEGIN_FN = `select md5(p.prosrc) as x from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'begin_after_release_file_view'`;
  const BEGIN_SHAPE = `select coalesce(p.proacl::text, '-') || pg_get_function_result(p.oid) || p.oid::regprocedure::text as x from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'begin_after_release_file_view'`;
  const INSTRUCTIONS = `select i::text as x from public.document_file_view_instructions i`;
  const AUDIT = `select a::text as x from public.audit_logs a`;
  const CONFIRMATIONS = `select c::text as x from public.document_file_view_instruction_confirmations c`;

  const POST80 = runbookSql('postcheck-0080'), PRE80 = runbookSql('preflight-0080'), CUTOVER = runbookSql('cutover-0080');
  const doc = readFileSync(RUNBOOK, 'utf8');
  const EXPECT_FIXED = /Expected after 0080: `([^`]+)`/.exec(doc)[1], EXPECT_ORIGINAL = /The original 0078 routine prints\s+`([^`]+)`/.exec(doc)[1];
  const reading = () => { const r = rowsOf(CUTOVER).pop(); return { observed: r[0], sees: r[1], old: Number(r[2]), idle: Number(r[3]), pend: Number(r[4]), latest: r[5], verdict: r[6] }; };
  const postcheckBefore = () => {
    say('\n── P · postcheck-0080 tells the corrected routine from the original ──');
    check(EXPECT_FIXED !== EXPECT_ORIGINAL && line(POST80) === EXPECT_ORIGINAL, `on 0078 as applied, postcheck-0080 prints the ORIGINAL's line (${line(POST80)})`);
    check(line(PRE80) === '0 | 0 | read committed', 'preflight-0080 on 0078: nothing missing, not yet corrected, read committed');
    check(reading().verdict.startsWith('not applied'), 'cutover-0080 before 0080 refuses to give a verdict: not applied'); };
  const postcheckAfter = (post78Before) => {
    check(line(POST80) === EXPECT_FIXED, `after 0080, postcheck-0080 prints the CORRECTED line (${line(POST80)})`);
    check(line(PRE80) === '0 | 1 | read committed', 'preflight-0080 after 0080 says already corrected');
    check(line(runbookSql('postcheck-0078')) === post78Before, 'postcheck-0078 prints the SAME line before and after 0080 — it cannot tell them apart');
    const src = readFileSync(find('0080_'), 'utf8'); const LOCK = '  perform public.file_view_take_locks(g.estate_id);\n';
    const CHECK = '  g := public.after_release_check_binding(v_uid, p_estate_id, p_document_id, p_grantee_user_id, p_grant_id, p_file_version);\n';
    const INS = '  returning id into v_id;\n';
    const mutants = { 'no lock': [src.replace(LOCK, ''), '1 | 0 | 2 | 0'], 'no second check': [src.slice(0, src.lastIndexOf(CHECK)) + src.slice(src.lastIndexOf(CHECK) + CHECK.length), '1 | 1 | 1 | 0'], 'lock after the insert': [src.replace(LOCK, '').replace(INS, INS + LOCK), '1 | 1 | 2 | 0'] };
    for (const [name, [text, head]] of Object.entries(mutants)) { if (text === src) throw new Error(`mutant "${name}" did not change the source`);
      const got = rowsOf(`begin; ${text.trim().replace(/;$/, '')}; ${POST80.trim().replace(/;$/, '')}; rollback`).pop().join(' | ');
      check(got.startsWith(head + ' | ') && got !== EXPECT_FIXED, `mutant (${name}, rolled back): postcheck-0080 does NOT print the corrected line (${got})`); }
    check(line(POST80) === EXPECT_FIXED, 'after the rolled-back mutants the routine is the corrected one again'); };

  /** Old-body calls in flight when 0080 commits. Stage BEFORE the apply; finish() AFTER it. */
  const stageCutover = async () => {
    say('\n── T · cutover: calls to the OLD routine still running, and uncommitted, when 0080 is applied ──');
    const [A, X, Y, B13, B16, B14, C] = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(() => new Session().init()));
    const asOwner = async (S) => { await S.run(`select set_config('app.uid', '${DANA}', false)`); await S.run('set role authenticated'); };
    const waiting = (...ss) => q(`select count(*) from pg_stat_activity where pid in (${ss.map((x) => x.pid).join(',')}) and state = 'active' and wait_event_type = 'Lock'`);
    const until = async (f, want) => { for (let i = 0; i < 40; i++) { if (f() === want) return true; await sleep(250); } return false; };
    const uuid = /^[0-9a-f-]{36}\|false$/;
    // A: an invalidating change on two estates, uncommitted. Y: an old-body call finished but not committed.
    await A.run('begin'); const ch = await A.run(`update public.access_grants set visibility_tier = 'limited_detail' where id in ('${G(13)}', '${G(16)}')`);
    if (/ERROR/.test(ch)) throw new Error(`cutover staging: the change failed: ${ch.slice(0, 200)}`);
    await asOwner(Y); await Y.run('begin'); const yRef = await Y.run(beginSql(15));
    // X: verification-only — holds the three document rows, so an old-body call stops AT its insert (the
    // confirmation's foreign key has to lock the document row) after it has read everything.
    await X.run('begin'); await X.run(`select count(*) from (select 1 from public.documents where id in ('${D(13)}', '${D(16)}', '${D(14)}') for update) x`);
    for (const S of [B13, B16, B14]) await asOwner(S);
    const p13 = B13.run(beginSql(13)), p16 = B16.run(beginSql(16)), p14 = B14.run(beginSql(14));
    check(uuid.test(yRef) && (await until(() => waiting(B13, B16, B14), '3')), 'staged: three old-body calls are running, stopped at their insert (two of them during an uncommitted change); a fourth has finished but not committed');
    const finish = async () => {
      const r1 = reading();
      check(r1.sees === 't' && r1.old === 3 && r1.idle === 3 && r1.verdict.startsWith('wait: a call that began before 0080'), `reading 1, right after 0080: ${r1.old} old calls possibly running, ${r1.idle} open idle transactions → "${r1.verdict.slice(0, 40)}…"`);
      await A.run('commit'); await Y.run('commit');
      const r2 = reading();
      check(r2.old === 3 && r2.idle === 1 && r2.verdict.startsWith('wait: a call'), `reading 2, the uncommitted ones committed: the three running old calls are still counted (${r2.old} old, ${r2.idle} idle)`);
      await X.run('commit');
      const [a13, a16, a14] = await Promise.all([p13, p16, p14]);
      // Z: verification-only — holds estate 17's lock, so a call to the CORRECTED routine waits where it should.
      const Z = await new Session().init(); await Z.run('begin'); await Z.run(`select public.file_view_take_locks('${E(17)}')`);
      await asOwner(C); const pC = C.run(beginSql(17));
      const cWaits = await until(() => waiting(C), '1'); const rC = reading();
      check(cWaits && rC.old === 0, `a call to the CORRECTED routine, started after 0080 and still running, is NOT counted as an old call (${rC.old} old) — positive control: it is active and waiting`);
      await Z.run('commit'); Z.end();
      const aC = await pC;
      if (![a13, a16, a14, aC].every((v) => uuid.test(v))) throw new Error('cutover staging: a staged call did not return a reference');
      const ref = (v) => v.split('|')[0];
      const r3 = reading(); const direct = Number(q(`select count(*) from public.document_file_view_instruction_confirmations where used_at is null and expires_at > clock_timestamp()`));
      check(r3.old === 0 && r3.idle === 0 && r3.pend === direct && r3.pend >= 5 && r3.verdict.startsWith('wait: fully effective no later than '), `reading 3, old calls finished: 0 running, 0 idle, ${r3.pend} pending → "${r3.verdict.slice(0, 36)}…"`);
      check(q(`select ${lit(r3.latest)}::timestamptz <= ${lit(r3.observed)}::timestamptz + interval '10 minutes' and ${lit(r3.latest)}::timestamptz > ${lit(r3.observed)}::timestamptz`) === 't', 'the moment it names is in the future and at most ten minutes after the reading');
      check(pending(G(13)) === '1' && pending(G(16)) === '1', 'the old body wrote its confirmations AFTER 0080 was in place, and the change that committed meanwhile spent neither');
      must(psql(`update public.access_grants set visibility_tier = 'full_detail' where id in ('${G(13)}', '${G(16)}');`), 'restore');
      check(attest(ref(a13), shaOf(BYTES(13))) === 't' && confirm(ref(a13), 13) === 'instructed', '★ WHY THE WAIT: inside its ten minutes, a dialog the old body opened during a change still completes after 0080 is applied');
      check(attest(ref(aC), shaOf(BYTES(17))) === 't' && confirm(ref(aC), 17) === 'instructed', 'control: a dialog from the corrected routine, opened during the transition, completes');
      must(psql(`drop table if exists public.verify_kept_audit; create table public.verify_kept_audit as select a.id, a::text as x from public.audit_logs a;`), 'audit snapshot');
      const insBefore = fingerprint(INSTRUCTIONS), auditBefore = fingerprint('select x from public.verify_kept_audit');
      check(Number(insBefore.split(':')[1]) >= 2 && Number(auditBefore.split(':')[1]) >= 5, `positive control: ${insBefore.split(':')[1]} confirmed instructions and ${auditBefore.split(':')[1]} audit rows exist before the wait`);
      // ★ VERIFICATION-ONLY: eleven minutes pass. The clock is moved by ageing the pending rows; an operator never edits them.
      must(psql(`update public.document_file_view_instruction_confirmations set created_at = created_at - interval '11 minutes', expires_at = expires_at - interval '11 minutes' where used_at is null;`), 'eleven minutes pass');
      const r4 = reading();
      check(r4.verdict === 'fully effective' && r4.pend === 0 && r4.old === 0 && r4.idle === 0, `reading 4, after the named moment: "${r4.verdict}"`);
      const dead = [[a16, 16], [a14, 14], [yRef, 15]].map(([v, n]) => { attest(ref(v), shaOf(BYTES(n))); return code(confirm(ref(v), n)); });
      check(dead.every((d) => d === 'file_view_confirmation_invalid') && [16, 14, 15].every((n) => liveIns(G(n)) === '0'), `★ after it, no dialog the old body created can complete — the overlapped one, the plain one, the late-committed one (${[...new Set(dead)].join(', ')})`);
      check(fingerprint(INSTRUCTIONS) === insBefore, 'every confirmed instruction is byte-identical across the wait and the refused attempts');
      check(fingerprint('select a::text as x from public.audit_logs a where a.id in (select id from public.verify_kept_audit)') === auditBefore, 'every audit row that existed is byte-identical; none was removed');
      check(instruct(16) === 'instructed', 'control: a fresh dialog on the same grant works');
      must(psql('drop table public.verify_kept_audit;'), 'drop snapshot');
      for (const S of [A, X, Y, B13, B16, B14, C]) S.end();
    };
    return { finish };
  };

  let cut = null;
  if (STATE === 'production') {
    // ══ Q · the database first, while c648b2ae is what serves ══
    say(`\n── Q · production starting state: 0072 present, 0078 absent; the API library as at ${OLD_API_SHA.slice(0, 8)} ──`);
    check((await oldAllow(11)) === '200:allowed', 'BEFORE 0078 — old API: the owner allows an immediate grant (prepare, confirm)');
    check((await oldOpen(IVY, 11)) === '200:the stored bytes', 'BEFORE 0078 — old API: that person opens the file and receives the stored bytes');
    check((await oldOpen(DANA, 11)) === '200:the stored bytes' && (await oldOpen(RILEY, 11)) === '404:file_not_available', 'BEFORE 0078 — old API: the owner opens; an after-death grantee is refused');
    const before = [await oldState(11), await oldHints(IVY, 11), await oldHints(RILEY, 11)].join(' · ');
    const alone = apply0080();
    check(alone.status !== 0 && /0080_prerequisite_missing/.test(alone.stderr), '0080 WITHOUT 0078 refuses by its guard and changes nothing');
    check(line(PRE80).startsWith('3 | 0 | '), `preflight-0080 without 0078: the three objects 0078 creates are missing; the lock routine (0072) is there (${line(PRE80)})`);
    must(exec(['-1'], readFileSync(M0078, 'utf8')), '0078');
    const post78 = line(runbookSql('postcheck-0078'));
    if (FIX) { postcheckBefore(); cut = await stageCutover(); must(apply0080(), '0080'); postcheckAfter(post78); await cut.finish(); }
    say(`\n   applied: 0078${FIX ? ' + 0080' : ''} — the API library as at ${OLD_API_SHA.slice(0, 8)} again`);
    const insCount = q(`select count(*) from public.document_file_view_instructions`);
    check((await oldOpen(IVY, 11)) === '200:the stored bytes', 'AFTER 0078+0080 — old API: the approval made before the migration still opens, same bytes');
    check((await oldAllow(12)) === '200:allowed' && (await oldOpen(IVY, 12)) === '200:the stored bytes', 'AFTER — old API: a NEW immediate approval is prepared, confirmed and opened');
    check((await oldOpen(DANA, 11)) === '200:the stored bytes' && (await oldOpen(RILEY, 11)) === '404:file_not_available', 'AFTER — old API: the owner opens; an after-death grantee is refused');
    const after = [await oldState(11), await oldHints(IVY, 11), await oldHints(RILEY, 11)].join(' · ');
    check(before === after && /· true · false$/.test(after), `AFTER — old API: the owner's state read and both hints answer exactly as before (${after}) — the approved person is hinted, the after-death grantee is not`);
    const turnedOff = await (await old.turnOffDocumentFileView(oldDeps(DANA), GI(12))).json();
    check(turnedOff.result === 'turned_off' && (await oldOpen(IVY, 12)) === '404:file_not_available', 'AFTER — old API: turning an approval off still ends the open');
    check(q(`select count(*) from public.document_file_view_instructions`) === insCount, 'the old API has no route that creates an instruction: the count did not move while it served');
  } else {
    // ══ N · nonprod starting state: 0078 applied, an instruction and its history already there ══
    say('\n── N · nonprod starting state: 0078 applied, a LIVE instruction with history, one dialog in flight ──');
    must(exec(['-1'], readFileSync(M0078, 'utf8')), '0078');
    check(instruct(10) === 'instructed' && liveIns(G(10)) === '1', 'an instruction is created under 0078 as applied (the existing one)');
    const inFlight = one(DANA, beginSql(9)).split('|')[0];
    check(attest(inFlight, shaOf(BYTES(9))) === 't', 'a second dialog is opened and attested, not yet confirmed (in flight during the migration)');
    const snap = () => [fingerprint(INSTRUCTIONS), fingerprint(AUDIT), fingerprint(CONFIRMATIONS), fingerprint(OTHER_0078), fingerprint(BEGIN_SHAPE)];
    const s0 = snap(); const b0 = fingerprint(BEGIN_FN);
    check(Number(s0[0].split(':')[1]) === 1 && Number(s0[1].split(':')[1]) >= 3, `positive control: the snapshot sees 1 instruction and ${s0[1].split(':')[1]} audit rows`);
    const post78 = line(runbookSql('postcheck-0078'));
    if (FIX) {
      postcheckBefore(); cut = await stageCutover();
      must(apply0080(), '0080');
      const s1 = snap();
      check(s1[0] === s0[0], '0080 leaves the existing instruction row byte-identical');
      check(s1[1] === s0[1], '0080 leaves every audit row byte-identical (none added, none changed)');
      check(s1[2] === s0[2], '0080 leaves every confirmation row byte-identical');
      check(s1[3] === s0[3], '0080 leaves every other 0078 routine (source, privileges, result columns) identical');
      check(s1[4] === s0[4] && fingerprint(BEGIN_FN) !== b0, '0080 changes ONLY the body of begin_after_release_file_view (same signature, result, privileges)');
      must(apply0080(), '0080 again');
      check(snap().join() === s1.join(), '0080 applied a second time changes nothing');
      postcheckAfter(post78);
    }
    check(confirm(inFlight, 9) === 'instructed', 'the dialog that was in flight completes afterwards (pending before 0080, used inside its ten minutes)');
    if (cut) await cut.finish();
  }

  // ══ O · the overlap ══
  say('\n── O · session A changes and holds its transaction; session B (the owner) opens a dialog; A commits; eligibility is restored; Confirm ──');
  const overlap = async (name, n, changeSql, restore, { changeAs = null } = {}) => {
    const A = await new Session().init(), B = await new Session().init();
    try {
      await A.run('begin');
      if (changeAs) { await A.run(`select set_config('app.uid', '${changeAs}', true)`); await A.run('set local role authenticated'); }
      const changed = await A.run(changeSql);
      if (/ERROR/.test(changed)) throw new Error(`${name}: the invalidating change itself failed: ${changed.slice(0, 200)}`);
      if (changeAs) await A.run('reset role');
      await B.run(`select set_config('app.uid', '${DANA}', false)`); await B.run('set role authenticated');
      const pB = B.run(beginSql(n));
      const first = await Promise.race([pB.then((v) => ({ v })), sleep(2500).then(() => ({ waited: true }))]);
      let ref = null, attested = '-';
      if (!first.waited && /^[0-9a-f-]{36}\|false$/.test(first.v)) { ref = first.v.split('|')[0]; attested = attest(ref, shaOf(BYTES(n))); }
      await A.run('commit');
      const answer = first.waited ? await pB : first.v;
      if (first.waited && /^[0-9a-f-]{36}\|false$/.test(answer)) { ref = answer.split('|')[0]; attested = attest(ref, shaOf(BYTES(n))); }
      const stillPending = pending(G(n));
      await restore();
      let confirmed = '-';
      if (ref) { if (attested !== 't') attested = attest(ref, shaOf(BYTES(n))); confirmed = confirm(ref, n); }
      const what = first.waited ? `the dialog WAITED for the change, then: ${ref ? 'a reference' : code((answer.match(/ERROR:\s*(.*)/) ?? [, answer])[1]).slice(0, 60)}` : `the dialog did NOT wait and got ${ref ? 'a reference' : 'a refusal'}`;
      say(`     ${name}: ${what}; pending after the change committed: ${stillPending}; after restoring, Confirm → ${ref ? code(confirmed) : 'nothing to confirm'}`);
      check(confirmed !== 'instructed' && liveIns(G(n)) === '0', `★ ${name}: a dialog opened during the change does not become an instruction once eligibility is restored`);
      check(stillPending === '0', `  ${name}: no confirmation for that grant is left pending once the change has committed`);
      check(instruct(n) === 'instructed' && liveIns(G(n)) === '1', `  control — ${name}: a FRESH dialog after the restore works`);
    } finally { A.end(); B.end(); }
  };
  await overlap('grant tier lowered, then restored', 1,
    `update public.access_grants set visibility_tier = 'limited_detail' where id = '${G(1)}'`,
    async () => must(psql(`update public.access_grants set visibility_tier = 'full_detail' where id = '${G(1)}';`), 'restore'));
  await overlap('grant revoked, then restored', 2,
    `update public.access_grants set status = 'revoked' where id = '${G(2)}'`,
    async () => must(psql(`update public.access_grants set status = 'active' where id = '${G(2)}';`), 'restore'));
  await overlap('release condition changed, then restored', 3,
    `update public.access_grants set release_condition = 'immediately' where id = '${G(3)}'`,
    async () => must(psql(`update public.access_grants set release_condition = 'after_verified_death' where id = '${G(3)}';`), 'restore'));
  await overlap('document sealed, then restored', 4,
    `update public.documents set sensitivity = 'sealed' where id = '${D(4)}'`,
    async () => must(psql(`update public.documents set sensitivity = 'high' where id = '${D(4)}';`), 'restore'));
  await overlap('estate owner changed, then changed back', 5,
    `update public.estates set owner_id = '${OTHER}' where id = '${E(5)}'`,
    async () => must(psql(`update public.estates set owner_id = '${DANA}' where id = '${E(5)}';`), 'restore'));
  await overlap('death case opened, then rejected (estate active again)', 6,
    `select public.initiate_death_verification_case('${E(6)}')`,
    async () => { const k = q(`select id from public.death_verification_cases where estate_id = '${E(6)}' order by created_at desc limit 1`);
      real(ADMIN, `select public.admin_decide_death_verification_case('${k}', 'reject', 'synthetic rejection')`, 'reject'); if (lifecycle(6) !== 'active') throw new Error(`estate 6 is ${lifecycle(6)}, expected active`); },
    { changeAs: EXEC });
  await overlap('grant re-bound to another person, then back', 7,
    `update public.access_grants set grantee_user_id = '${OTHER}' where id = '${G(7)}'`,
    async () => must(psql(`update public.access_grants set grantee_user_id = '${RILEY}' where id = '${G(7)}';`), 'restore'));

  // The other ordering, which the sequential verifier already covers — kept here as the control that the
  // dialog is not simply refused always.
  say('\n── C · the other order: the dialog is committed first, then the change ──');
  { const b = one(DANA, beginSql(8)); const ref = b.split('|')[0];
    check(/^[0-9a-f-]{36}\|false$/.test(b) && attest(ref, shaOf(BYTES(8))) === 't', 'control: with nothing in the way, the owner opens a dialog at once and it is attested');
    must(psql(`update public.access_grants set visibility_tier = 'limited_detail' where id = '${G(8)}';`), 'lower');
    check(outcomeOf(ref) === 'invalidated', 'the change spends it (invalidated)');
    must(psql(`update public.access_grants set visibility_tier = 'full_detail' where id = '${G(8)}';`), 'restore');
    check(code(confirm(ref, 8)) === 'file_view_confirmation_invalid' && liveIns(G(8)) === '0', 'restored: the spent reference is refused');
    check(instruct(8) === 'instructed', 'a fresh dialog works'); }

  // ══ R · switching the feature off after an owner has instructed, with nothing removed ══
  say('\n── R · suspend / resume (db/hotfix), after an instruction exists and the estate is released ──');
  { const n = 8;   // Riley instructed above; Sam holds the same grant with no instruction; Ivy gets an immediate approval
    const ivy = await oldAllow(n);
    toReleased(n);
    const open = (uid) => { const r = run(uid, `select opener from public.authorize_document_file_open('${D(n)}')`); return r.ok ? r.rows[0][0] : code(r.err); };
    check(open(RILEY) === 'instruction' && open(SAM) === 'file_not_available', 'positive control: after release the instructed person opens; the uninstructed one is refused');
    check((await oldOpen(RILEY, n)) === '404:file_not_available', `the API as at ${OLD_API_SHA.slice(0, 8)} refuses an instruction opener (an API rollback alone closes the open, removing nothing)`);
    const keep = () => [fingerprint(`${INSTRUCTIONS} where i.estate_id = '${E(n)}'`), fingerprint(`select a::text as x from public.audit_logs a where a.action in ('document.after_release_instructed', 'document.after_release_approval_read', 'document.after_release_withdrawn')`), fingerprint(CONFIRMATIONS)].join();
    // Prepared BEFORE the suspension: P attested and ready to confirm; P2 to be withdrawn; P3 not yet attested.
    const P = one(DANA, beginSql(18)).split('|')[0], P2 = one(DANA, beginSql(19)).split('|')[0], P3 = one(DANA, beginSql(20)).split('|')[0];
    check(attest(P, shaOf(BYTES(18))) === 't' && outcomeOf(P2) === 'pending' && outcomeOf(P3) === 'pending', 'before the suspension: three dialogs are prepared (one attested and ready to confirm)');
    const PRIV = `select string_agg(p.proname || ':' || r.role || ':' || has_function_privilege(r.role, p.oid, 'execute'), ',' order by p.proname, r.role) from pg_proc p join pg_namespace n on n.oid = p.pronamespace, unnest(array['anon', 'authenticated', 'service_role', 'public']) as r(role) where n.nspname = 'public' and p.proname in ('begin_after_release_file_view', 'attest_after_release_file_view', 'authorize_after_release_file_view_confirm', 'complete_after_release_file_view', 'withdraw_after_release_file_view', 'file_open_resolve')`;
    const priv0 = q(PRIV);
    check(/complete_after_release_file_view:service_role:true/.test(priv0) && /withdraw_after_release_file_view:authenticated:true/.test(priv0), 'positive control: before the suspension the service role may complete and the owner may withdraw');
    const k0 = keep();
    const ivyBefore = open(IVY);
    must(exec(['-1'], readFileSync(SUSPEND, 'utf8')), 'suspend');
    check(keep() === k0, 'SUSPEND: every instruction, confirmation and instruction audit row is byte-identical');
    check(open(RILEY) === 'file_not_available' && open(DANA) === 'owner', 'SUSPEND: the instruction no longer opens the file; the owner still does');
    check(ivy === '200:allowed' && ivyBefore === 'grantee' && open(IVY) === ivyBefore, 'SUSPEND: a 0072 immediate approval opens exactly as it did before the suspension');
    check(/permission denied/.test(one(DANA, beginSql(11))), 'SUSPEND: no new dialog can be opened (the owner routine is closed to clients)');
    check(one(DANA, `select after_release_instructed from public.document_file_view_state('${D(n)}') where grant_id = '${G(n)}'`) === 't', 'SUSPEND: the owner still sees the instruction as recorded');
    // A separate property from "no new dialog": a dialog prepared BEFORE the suspension cannot complete.
    const privS = q(PRIV); const changed = priv0.split(',').filter((x, i) => x !== privS.split(',')[i]);
    check(changed.length === 4 && changed.every((x) => x.endsWith(':true')), `SUSPEND closes exactly four doors (${changed.map((x) => x.replace(/:true$/, '').replace(/_after_release_file_view(_confirm)?/, '')).join(', ')}); withdraw is not one of them`);
    check(/permission denied/.test(gateRow(DANA, P)), 'SUSPEND · prepared dialog: the owner’s Confirm is refused at the gate');
    check(/permission denied/.test(complete(P, shaOf(BYTES(18)))), 'SUSPEND · prepared dialog: the completing step is refused to the service role too (a request already past the gate cannot finish)');
    check(/permission denied/.test(attest(P3, shaOf(BYTES(20)))), 'SUSPEND · prepared dialog: the attesting step is refused to the service role');
    check(outcomeOf(P) === 'pending' && liveIns(G(18)) === '0' && keep() === k0, 'SUSPEND · the prepared dialog is paused, not spent: still pending, no instruction, and the refused attempts wrote nothing');
    // The owner's withdraw, while suspended.
    const wAudit = () => q(`select count(*) from public.audit_logs where action = 'document.after_release_withdrawn'`); const w0 = Number(wAudit());
    check(liveIns(G(1)) === '1' && lifecycle(1) === 'active', 'positive control: a living estate holds a live instruction to withdraw');
    check(one(DANA, `select public.withdraw_after_release_file_view('${G(1)}')`) === 'withdrawn' && liveIns(G(1)) === '0'
      && q(`select ended_reason from public.document_file_view_instructions where grant_id = '${G(1)}' order by ended_at desc limit 1`) === 'owner_withdrew' && Number(wAudit()) === w0 + 1,
      'SUSPEND · the owner withdraws a live instruction: withdrawn, ended as owner_withdrew, one audit event');
    check(one(DANA, `select public.withdraw_after_release_file_view('${G(19)}')`) === 'not_instructed' && outcomeOf(P2) === 'withdrawn', 'SUSPEND · the owner withdraws where only a prepared dialog exists: that dialog is spent (withdrawn) and can never complete');
    check(code(one(DANA, `select public.withdraw_after_release_file_view('${G(n)}')`)) === 'after_release_released' && liveIns(G(n)) === '1', 'SUSPEND · after release a withdraw is refused, as it is when not suspended; the instruction stays');
    check(/not_estate_owner/.test(one(RILEY, `select public.withdraw_after_release_file_view('${G(2)}')`)) && liveIns(G(2)) === '1', 'SUSPEND · someone who is not the owner cannot withdraw');
    const kS = keep();
    must(exec(['-1'], readFileSync(RESUME, 'utf8')), 'resume');
    check(keep() === kS && open(RILEY) === 'instruction', 'RESUME: the same instruction opens again; nothing was rewritten');
    check(q(PRIV) === priv0, 'RESUME: every privilege on the six routines is exactly what it was before the suspension');
    check(confirm(P, 18) === 'instructed' && code(confirm(P2, 19)) === 'file_view_confirmation_invalid', 'RESUME inside the ten minutes: the paused dialog completes; the withdrawn one never does');
    check(fingerprint(`select md5(p.prosrc) as x from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'file_open_resolve'`) === fingerprint(`select md5(${lit(readFileSync(M0078, 'utf8').match(/create function public\.file_open_resolve[\s\S]*?as \$function\$([\s\S]*?)\$function\$;/)[1])}) as x`), 'RESUME: the resolver source is 0078’s, byte for byte');
    check(/^[0-9a-f-]{36}\|false$/.test(one(DANA, beginSql(11))), 'RESUME: the owner can open a dialog again'); }

  say(`\n${checks} checks · ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error(`✗ COULD NOT VERIFY — ${String(e.message).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')}`);
  process.exitCode = 2;
} finally { rm(); rmSync(dir, { recursive: true, force: true }); }
