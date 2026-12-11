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
    this.p.stdin.write(sql.trim().replace(/;?$/, ';') + `\n\\echo <<DONE ${k}>>\n`); return promise; }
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
const N_ESTATES = 12;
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
  must(exec(['-1'], readFileSync(M0072, 'utf8')), '0072');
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

  if (STATE === 'production') {
    // ══ Q · the database first, while c648b2ae is what serves ══
    say(`\n── Q · production starting state: 0072 present, 0078 absent; the API library as at ${OLD_API_SHA.slice(0, 8)} ──`);
    check((await oldAllow(11)) === '200:allowed', 'BEFORE 0078 — old API: the owner allows an immediate grant (prepare, confirm)');
    check((await oldOpen(IVY, 11)) === '200:the stored bytes', 'BEFORE 0078 — old API: that person opens the file and receives the stored bytes');
    check((await oldOpen(DANA, 11)) === '200:the stored bytes' && (await oldOpen(RILEY, 11)) === '404:file_not_available', 'BEFORE 0078 — old API: the owner opens; an after-death grantee is refused');
    const before = [await oldState(11), await oldHints(IVY, 11), await oldHints(RILEY, 11)].join(' · ');
    const alone = apply0080();
    check(alone.status !== 0 && /0080_prerequisite_missing/.test(alone.stderr), '0080 WITHOUT 0078 refuses by its guard and changes nothing');
    must(exec(['-1'], readFileSync(M0078, 'utf8')), '0078');
    if (FIX) must(apply0080(), '0080');
    say(`   applied: 0078${FIX ? ' + 0080' : ''}`);
    check((await oldOpen(IVY, 11)) === '200:the stored bytes', 'AFTER 0078+0080 — old API: the approval made before the migration still opens, same bytes');
    check((await oldAllow(12)) === '200:allowed' && (await oldOpen(IVY, 12)) === '200:the stored bytes', 'AFTER — old API: a NEW immediate approval is prepared, confirmed and opened');
    check((await oldOpen(DANA, 11)) === '200:the stored bytes' && (await oldOpen(RILEY, 11)) === '404:file_not_available', 'AFTER — old API: the owner opens; an after-death grantee is refused');
    const after = [await oldState(11), await oldHints(IVY, 11), await oldHints(RILEY, 11)].join(' · ');
    check(before === after && /· true · false$/.test(after), `AFTER — old API: the owner's state read and both hints answer exactly as before (${after}) — the approved person is hinted, the after-death grantee is not`);
    const turnedOff = await (await old.turnOffDocumentFileView(oldDeps(DANA), GI(12))).json();
    check(turnedOff.result === 'turned_off' && (await oldOpen(IVY, 12)) === '404:file_not_available', 'AFTER — old API: turning an approval off still ends the open');
    check(q(`select count(*) from public.document_file_view_instructions`) === '0', 'the old API has no route that creates an instruction: none exists');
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
    if (FIX) {
      must(apply0080(), '0080');
      const s1 = snap();
      check(s1[0] === s0[0], '0080 leaves the existing instruction row byte-identical');
      check(s1[1] === s0[1], '0080 leaves every audit row byte-identical (none added, none changed)');
      check(s1[2] === s0[2], '0080 leaves every confirmation row byte-identical');
      check(s1[3] === s0[3], '0080 leaves every other 0078 routine (source, privileges, result columns) identical');
      check(s1[4] === s0[4] && fingerprint(BEGIN_FN) !== b0, '0080 changes ONLY the body of begin_after_release_file_view (same signature, result, privileges)');
      must(apply0080(), '0080 again');
      check(snap().join() === s1.join(), '0080 applied a second time changes nothing');
    }
    check(confirm(inFlight, 9) === 'instructed', 'the dialog that was in flight completes afterwards');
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
    const k0 = keep();
    const ivyBefore = open(IVY);
    must(exec(['-1'], readFileSync(SUSPEND, 'utf8')), 'suspend');
    check(keep() === k0, 'SUSPEND: every instruction, confirmation and instruction audit row is byte-identical');
    check(open(RILEY) === 'file_not_available' && open(DANA) === 'owner', 'SUSPEND: the instruction no longer opens the file; the owner still does');
    check(ivy === '200:allowed' && ivyBefore === 'grantee' && open(IVY) === ivyBefore, 'SUSPEND: a 0072 immediate approval opens exactly as it did before the suspension');
    check(/permission denied/.test(one(DANA, beginSql(11))), 'SUSPEND: no new dialog can be opened (the owner routine is closed to clients)');
    check(one(DANA, `select after_release_instructed from public.document_file_view_state('${D(n)}') where grant_id = '${G(n)}'`) === 't', 'SUSPEND: the owner still sees the instruction as recorded');
    must(exec(['-1'], readFileSync(RESUME, 'utf8')), 'resume');
    check(keep() === k0 && open(RILEY) === 'instruction', 'RESUME: the same instruction opens again; nothing was rewritten');
    check(fingerprint(`select md5(p.prosrc) as x from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'file_open_resolve'`) === fingerprint(`select md5(${lit(readFileSync(M0078, 'utf8').match(/create function public\.file_open_resolve[\s\S]*?as \$function\$([\s\S]*?)\$function\$;/)[1])}) as x`), 'RESUME: the resolver source is 0078’s, byte for byte');
    check(/^[0-9a-f-]{36}\|false$/.test(one(DANA, beginSql(11))), 'RESUME: the owner can open a dialog again'); }

  say(`\n${checks} checks · ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error(`✗ COULD NOT VERIFY — ${String(e.message).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')}`);
  process.exitCode = 2;
} finally { rm(); rmSync(dir, { recursive: true, force: true }); }
