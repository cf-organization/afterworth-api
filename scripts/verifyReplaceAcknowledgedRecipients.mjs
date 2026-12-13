#!/usr/bin/env node
/**
 * REPLACING A VAULT FILE IS BOUND TO THE WARNING THE OWNER ACKNOWLEDGED (0081), EXECUTED.
 * ═══════════════════════════════════════════════════════════════════════════════════════════════
 * THE INVARIANT. The file is switched only if it is still the version the owner looked at and every
 * person who currently holds a permission to open it was on the list the owner acknowledged.
 *
 * Builds a throwaway database (bootstrap + 0065, 0072, 0078, 0080, 0081), then:
 *   · the two observed cases (nobody → one person; one → two), an after-release instruction, a version
 *     change with the same people, an installed two-argument client, and the reverse order (a dialog
 *     prepared for the old version, confirmed after the replacement);
 *   · on every refusal: the file, its version, every permission row, the cleanup queue and the audit
 *     trail are byte-identical before and after;
 *   · a fresh acknowledgement then succeeds exactly once;
 *   · TWO INDEPENDENT SESSIONS: a permission being written while the replacement waits on the estate
 *     lock, and the other order;
 *   · privileges read from the catalog AND exercised as each role.
 *
 *   --without-fix     do not apply 0081. The checks then FAIL: that is the regression control.
 *   --fix-file <sql>  apply this file instead of 0081 (a deliberately broken copy).
 *   --mutants         re-run against eight broken copies of 0081; every one must FAIL.
 *
 * ★ IT CANNOT BE POINTED AT A REAL DATABASE. It talks only to the container it created (aw-rpl-<pid>),
 *   through `docker exec`, and removes it in `finally`. ★ EXITS 2 WITHOUT DOCKER. ★ Never prints an id.
 */
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

for (const f of ['--database-url', '--db-url', '--project-ref', '--linked', '--remote', '--production', '--host', '--dsn']) {
  if (process.argv.some((a) => a.split('=')[0] === f)) { console.error(`REFUSED — ${f} is not accepted. This verification only ever targets a container it creates itself.`); process.exit(2); }
}
const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), '..');
const BOOT = join(ROOT, 'db/bootstrap');
const MIGS = readdirSync(join(ROOT, 'db/migrations'));
const find = (prefix) => { const f = MIGS.find((m) => m.startsWith(prefix)); if (!f) throw new Error(`migration ${prefix}* not found`); return join(ROOT, 'db/migrations', f); };
const fixArg = process.argv.indexOf('--fix-file');
const M0081 = fixArg >= 0 && process.argv[fixArg + 1] ? resolve(process.argv[fixArg + 1]) : find('0081_');
const FIX = !process.argv.includes('--without-fix');
const RUNBOOK = join(ROOT, 'docs/replace-acknowledged-recipients.md');
/** A runbook block, read from the document an operator pastes from — never a copy kept here. */
const runbookSql = (marker) => { const m = [...readFileSync(RUNBOOK, 'utf8').matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]).filter((b) => b.startsWith(`-- ${marker} `) || b.startsWith(`-- ${marker}\n`)); if (m.length !== 1) throw new Error(`runbook block "${marker}" not found exactly once`); return m[0]; };
const say = (m) => console.log(m);

// ── --mutants: eight broken copies, each must make this script exit 1 ──
if (process.argv.includes('--mutants')) {
  const src = readFileSync(find('0081_'), 'utf8');
  const swap = (from, to) => { if (src.split(from).length !== 2) throw new Error(`mutant anchor not found exactly once: ${from.slice(0, 60)}`); return src.replace(from, to); };
  const MUTANTS = [
    ['the version is not compared', swap('if v_version is distinct from p_file_version then', 'if false then')],
    ['the acknowledged list is not compared', swap('where not (h.u = any(v_ack))) then', 'where false) then')],
    ['an installed client is let through with people affected', swap('elsif cardinality(v_affected) > 0 then', 'elsif false then')],
    ['the estate lock is not taken before the holders are read', swap('  perform public.file_view_take_locks(v_estate);\n', '')],
    ['after-release instructions are not counted', swap("          union\n          select i.grantee_user_id\n            from public.document_file_view_instructions i\n           where i.document_id = p_doc_id and i.ended_at is null) s;", '          ) s;')],
    ['a person with two permissions is counted twice', swap('          union\n', '          union all\n')],
    ['a null in the list is compared as "unknown"', swap('v_ack := array_remove(p_acknowledged_user_ids, null);', 'v_ack := p_acknowledged_user_ids;')],
    ['the attested form is granted to every role', swap('grant  execute on function public.replace_vault_document(uuid, text, integer, uuid[]) to authenticated;', 'grant  execute on function public.replace_vault_document(uuid, text, integer, uuid[]) to anon, authenticated, service_role;')],
  ];
  const dir = mkdtempSync(join(tmpdir(), 'aw-0081-mut-'));
  let survived = 0;
  try {
    const clean = spawnSync(process.execPath, [SELF], { encoding: 'utf8' });
    say(`${clean.status === 0 ? '  ok  ' : '  FAIL'} control: the unmodified 0081 passes (exit ${clean.status})`);
    if (clean.status !== 0) survived += 1;
    const without = spawnSync(process.execPath, [SELF, '--without-fix'], { encoding: 'utf8' });
    say(`${without.status === 1 ? '  ok  ' : '  FAIL'} control: without 0081 the checks fail (exit ${without.status})`);
    if (without.status !== 1) survived += 1;
    MUTANTS.forEach(([what, sql], i) => { const f = join(dir, `m${i + 1}.sql`); writeFileSync(f, sql);
      const r = spawnSync(process.execPath, [SELF, '--fix-file', f], { encoding: 'utf8' });
      const failing = (r.stdout.match(/^ {2}FAIL .*$/gm) ?? []).length;
      const killed = r.status === 1 && failing > 0;
      if (!killed) survived += 1;
      say(`${killed ? '  ok  ' : '  FAIL'} mutant ${i + 1} — ${what}: ${killed ? `killed (${failing} failing check${failing === 1 ? '' : 's'})` : `SURVIVED (exit ${r.status})`}`); });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  say(survived === 0 ? `\n✓ both controls hold and all ${MUTANTS.length} mutants were killed` : `\n✗ ${survived} control(s)/mutant(s) did not behave`);
  process.exit(survived === 0 ? 0 : 1);
}

const CONTAINER = `aw-rpl-${process.pid}`;
const rm = () => spawnSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' });   // only the container this run created, by exact name
const exec = (args, input) => spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-v', 'ON_ERROR_STOP=1', '-q', ...args, '-f', '-'], { input, encoding: 'utf8' });
const psql = (sql) => exec([], sql);
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed:\n${(r.stderr || '').slice(0, 1500)}`); };
const errOf = (r) => ((r.stderr || '').split('\n').find((l) => /ERROR:/.test(l)) ?? 'error').replace(/^.*ERROR:\s*/, '').trim();
const SVC = 'set role service_role;';
const run = (uid, sql, pre = '') => {
  const head = uid == null ? `select set_config('app.uid', '', false);` : `select set_config('app.uid', '${uid}', false);\nset role authenticated;`;
  const r = exec(['-tA', '-F', '\t'], `${head}\n${pre}\n\\echo <<R>>\n${sql.trim().replace(/;?$/, ';')}`);
  if (r.status !== 0) return { ok: false, err: errOf(r), rows: [] };
  const after = r.stdout.slice(r.stdout.indexOf('<<R>>') + 5);
  return { ok: true, err: '', rows: after.split('\n').filter((l) => l.length > 0).map((l) => l.split('\t')) };
};
const q = (sql) => { const r = run(null, sql); if (!r.ok) throw new Error(`query failed: ${sql.slice(0, 160)}\n${r.err}`); return (r.rows.pop() ?? [''])[0]; };
const one = (uid, sql, pre = '') => { const r = run(uid, sql, pre); return r.ok ? (r.rows[0]?.[0] ?? 'no_row') : `refused:${r.err}`; };
const lit = (s) => (s == null ? 'null' : `'${String(s).replace(/'/g, "''")}'`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** An INDEPENDENT connection: its own backend, its own transaction. */
class Session { constructor() { this.buf = ''; this.n = 0; this.w = new Map();
    this.p = spawn('docker', ['exec', '-i', CONTAINER, 'sh', '-c', 'psql -U postgres -X -q -At 2>&1']);
    this.p.stdout.on('data', (d) => { this.buf += d.toString(); for (const [k, v] of this.w) { const i = this.buf.indexOf(`<<DONE ${k}>>`); if (i >= 0) { this.w.delete(k); v.resolve(this.buf.slice(v.from, i).trim()); } } }); }
  run(sql) { const k = ++this.n; const from = this.buf.length; let res; const promise = new Promise((r) => (res = r)); this.w.set(k, { from, resolve: res });
    this.p.stdin.write(sql.trim().replace(/;?$/, ';') + `\n\\echo <<DONE ${k}>>\n`);
    return Promise.race([promise, new Promise((_, rej) => { const t = setTimeout(() => rej(new Error(`a session statement did not return in 120s: ${sql.slice(0, 80)}`)), 120000); t.unref(); promise.then(() => clearTimeout(t)); })]); }
  end() { this.p.stdin.end(); } }

let failures = 0, checks = 0;
const check = (ok, what) => { checks += 1; if (!ok) failures += 1; say(`${ok ? '  ok  ' : '  FAIL'} ${what}`); };

// ── synthetic identities (fixed uuids, example.test — nobody real) ──
const U = (n) => `0b810000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DANA = U(1), RILEY = U(2), IVY = U(3), OMAR = U(4), STRANGER = U(5);
const E = (n) => `0e810000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const D = (n) => `0d810000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const GR = (n) => `0c810000-0000-4000-8000-1${String(n).padStart(11, '0')}`;   // Riley — after verified death
const GI = (n) => `0c810000-0000-4000-8000-2${String(n).padStart(11, '0')}`;   // Ivy — immediately
const GO = (n) => `0c810000-0000-4000-8000-3${String(n).padStart(11, '0')}`;   // Omar — immediately
const N_ESTATES = 14;
const vault = (n, token) => `estates/${E(n)}/vault/${D(n)}${token ? `-${token}` : ''}.pdf`;
const BYTES = (n, token = '') => Buffer.from(`%PDF-1.7 synthetic file of estate ${n} ${token} - not a real document`);
const shaOf = (b) => createHash('sha256').update(b).digest('hex');
const svc = (sql) => one(null, sql, SVC);

/** A whole approval, through the real routines: begin (owner), attest (server), gate (owner), complete (server). */
const beginAllow = (n, who, g, v) => one(DANA, `select confirmation_id from public.begin_document_file_view_confirmation('${E(n)}', '${D(n)}', '${who}', '${g}', ${v})`);
const prepareAllow = (n, who, g, v, sha) => { const ref = beginAllow(n, who, g, v); if (ref.startsWith('refused:')) return ref; const a = svc(`select public.attest_document_file_view_confirmation('${ref}', '${sha}')`); return a === 't' ? ref : a; };
const confirmAllow = (ref, sha) => { const gt = one(DANA, `select (storage_path is not null)::text from public.authorize_document_file_view_allow('${ref}')`); if (gt.startsWith('refused:')) return gt; return svc(`select public.complete_document_file_view_allow('${ref}', '${sha}')`); };
const approve = (n, who, g, v = 1, sha = shaOf(BYTES(n))) => { const ref = prepareAllow(n, who, g, v, sha); return ref.startsWith('refused:') ? ref : confirmAllow(ref, sha); };
const prepareInstruct = (n, who, g, v, sha) => { const ref = one(DANA, `select confirmation_id from public.begin_after_release_file_view('${E(n)}', '${D(n)}', '${who}', '${g}', ${v})`); if (ref.startsWith('refused:')) return ref; const a = svc(`select public.attest_after_release_file_view('${ref}', '${sha}')`); return a === 't' ? ref : a; };
const confirmInstruct = (ref, sha) => { const gt = one(DANA, `select (storage_path is not null)::text from public.authorize_after_release_file_view_confirm('${ref}')`); if (gt.startsWith('refused:')) return gt; return svc(`select public.complete_after_release_file_view('${ref}', '${sha}')`); };
const instruct = (n, who, g, v = 1, sha = shaOf(BYTES(n))) => { const ref = prepareInstruct(n, who, g, v, sha); return ref.startsWith('refused:') ? ref : confirmInstruct(ref, sha); };
/** The replacement object is uploaded BEFORE the routine is called, as the client does. */
const stage = (n, token) => { must(psql(`insert into storage.objects (bucket_id, name, metadata) values ('documents', ${lit(vault(n, token))}, '{"size": ${BYTES(n, token).byteLength}, "mimetype": "application/pdf"}');`), 'stage object'); return vault(n, token); };
const arr = (ids) => (ids == null ? 'null' : `array[${ids.map((i) => (i == null ? 'null' : `'${i}'`)).join(', ')}]::uuid[]`);
const replace4sql = (n, path, v, ids) => `select public.replace_vault_document('${D(n)}'::uuid, ${lit(path)}, ${v == null ? 'null' : v}::integer, ${arr(ids)})`;
const replace4 = (uid, n, path, v, ids) => code(one(uid, replace4sql(n, path, v, ids)));
const replace2 = (uid, n, path) => code(one(uid, `select public.replace_vault_document('${D(n)}'::uuid, ${lit(path)})`));
const code = (v) => (String(v).startsWith('refused:') ? String(v).replace(/^refused:/, '').replace(/^[0-9A-Z]{5}:\s*/, '') : 'replaced');
const versionOf = (n) => q(`select file_version from public.documents where id = '${D(n)}'`);
/** What the owner's client reads: the version, and who holds a permission — from the state read, exactly as the app does. */
const warning = (n) => ({ v: Number(one(DANA, `select public.vault_document_file_version('${D(n)}')`)),
  ids: one(DANA, `select coalesce(string_agg(distinct grantee_user_id::text, ','), 'nobody') from public.document_file_view_state('${D(n)}') where allowed or after_release_instructed`).split(',').filter((x) => /^[0-9a-f-]{36}$/.test(x)) });
/** Everything a refusal must leave alone. */
const snap = (n) => q(`select md5(row(d.storage_path, d.file_version, d.mime_type, d.size_bytes)::text
    || (select coalesce(string_agg(a::text, '|' order by a.id), '') from public.document_file_view_approvals a where a.document_id = d.id)
    || (select coalesce(string_agg(i::text, '|' order by i.id), '') from public.document_file_view_instructions i where i.document_id = d.id)
    || (select coalesce(string_agg(o::text, '|' order by o.id), '') from public.storage_deletion_outbox o where o.estate_id = d.estate_id)
    || (select count(*) from public.audit_logs l where l.estate_id = d.estate_id and l.action = 'document.replaced'))
    from public.documents d where d.id = '${D(n)}'`);
const live = (n) => q(`select (select count(*) from public.document_file_view_approvals where document_id = '${D(n)}' and ended_at is null) || ' approval(s), ' || (select count(*) from public.document_file_view_instructions where document_id = '${D(n)}' and ended_at is null) || ' instruction(s)'`);
const queued = (n) => q(`select count(*) from public.storage_deletion_outbox where estate_id = '${E(n)}'`);

/** A stale acknowledgement is refused with nothing changed; a fresh one succeeds once. */
const staleThenFresh = (n, label, change, expected) => {
  say(`\n── ${label} ──`);
  const w = warning(n); const path = stage(n, 'r1');
  change();
  const before = snap(n);
  const r = replace4(DANA, n, path, w.v, w.ids);
  check(r === expected, `the acknowledgement of version ${w.v} and ${w.ids.length} ${w.ids.length === 1 ? 'person' : 'people'} is refused: ${r}`);
  check(snap(n) === before, `nothing changed: same file and version, same permission rows (${live(n)}), cleanup queue ${queued(n)}, no replacement event`);
  check(q(`select count(*) from storage.objects where name = ${lit(path)}`) === '1' && q(`select count(*) from public.storage_deletion_outbox where object_path = ${lit(path)}`) === '0', 'the uploaded object is still stored, bound to nothing, and no cleanup job names it');
  const w2 = warning(n);
  check(JSON.stringify(w2) !== JSON.stringify(w), `a reread differs from what was shown (version ${w.v} → ${w2.v}, ${w.ids.length} → ${w2.ids.length} people)`);
  const v0 = Number(versionOf(n));
  check(replace4(DANA, n, path, w2.v, w2.ids) === 'replaced', 'a fresh acknowledgement succeeds');
  check(Number(versionOf(n)) === v0 + 1 && live(n) === '0 approval(s), 0 instruction(s)', `the version moved ${v0} → ${versionOf(n)} and every permission on the old file ended`);
  check(replace4(DANA, n, stage(n, 'r2'), w2.v, w2.ids) === 'replace_file_version_changed' && Number(versionOf(n)) === v0 + 1, 'the same acknowledgement cannot be used a second time');
};

const dir = mkdtempSync(join(tmpdir(), 'aw-0081-'));
try {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) { console.error('✗ CANNOT VERIFY — Docker is not available. The rule must be EXECUTED, not described.'); process.exit(2); }
  say(`0081 ${!FIX ? 'NOT applied (regression control: failures below are the finding)' : fixArg >= 0 ? 'replaced by a modified copy' : 'applied'}`);
  rm();
  must(spawnSync('docker', ['run', '-d', '--name', CONTAINER, '-e', 'POSTGRES_PASSWORD=verify', 'postgres:16'], { encoding: 'utf8' }), 'docker run');
  for (let i = 0; i < 60; i++) { if (spawnSync('docker', ['exec', CONTAINER, 'pg_isready', '-U', 'postgres'], { stdio: 'ignore' }).status === 0) break; await sleep(1000); }
  await sleep(1500);
  must(psql(readFileSync(join(BOOT, 'testing/PLATFORM_SHIM_NOT_PRODUCTION.sql'), 'utf8')), 'platform shim');
  const phases = readdirSync(BOOT).filter((f) => /^\d+_.*\.sql$/.test(f)).sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]));
  for (const f of phases) must(psql(readFileSync(join(BOOT, f), 'utf8')), `bootstrap ${f}`);
  must(psql(readFileSync(find('0065_'), 'utf8')), 'migration 0065 (upload policy)');
  must(psql(`alter table storage.objects add column if not exists metadata jsonb, add column if not exists created_at timestamptz default now();
    create unique index if not exists verify_objects_name on storage.objects (bucket_id, name);
    insert into storage.buckets (id, name) values ('documents', 'documents') on conflict do nothing;
    create or replace function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('app.uid', true), '')::uuid $fn$;
    grant select, insert, update, delete on storage.objects to service_role;
    alter role service_role bypassrls;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`), 'verification overrides');
  for (const [id, who] of [[DANA, 'dana'], [RILEY, 'riley'], [IVY, 'ivy'], [OMAR, 'omar'], [STRANGER, 'stranger']])
    must(psql(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', '${who}@example.test', now()) on conflict do nothing;`), 'user');
  must(psql(`insert into public.document_type (value, display_name) values ('insurance', 'Insurance') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('low', 'Low'), ('medium', 'Medium'), ('high', 'High'), ('restricted', 'Restricted'), ('sealed', 'Sealed') on conflict do nothing;
    insert into public.document_subtype (subtype, parent_doc_type, display_name) values ('insurance_policy', 'insurance', 'Insurance policy') on conflict do nothing;`), 'catalogs');
  for (const m of ['0072_', '0078_', '0080_']) must(exec(['-1'], readFileSync(find(m), 'utf8')), m);
  const grantRow = (id, n, grantee, rc) => `insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values ('${id}', '${E(n)}', '${grantee}', 'beneficiary', '${D(n)}', null, 'full_detail', '${rc}', 'active', '${DANA}');`;
  for (let n = 1; n <= N_ESTATES; n++) {
    must(psql(`insert into public.estates (id, owner_id, name) values ('${E(n)}', '${DANA}', 'Synthetic estate ${n}');
      insert into public.documents (id, estate_id, owner_id, doc_type, doc_subtype, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${D(n)}', '${E(n)}', '${DANA}', 'insurance', 'insurance_policy', 'Insurance policy', ${lit(vault(n))}, 'application/pdf', ${BYTES(n).byteLength}, false, 'high');
      insert into storage.objects (bucket_id, name, metadata) values ('documents', ${lit(vault(n))}, '{"size": ${BYTES(n).byteLength}, "mimetype": "application/pdf"}');
      ${grantRow(GR(n), n, RILEY, 'after_verified_death')} ${grantRow(GI(n), n, IVY, 'immediately')} ${grantRow(GO(n), n, OMAR, 'immediately')}`), `estate ${n}`);
  }
  const aclBefore = q(`select coalesce(proacl::text, 'default') from pg_proc where oid = 'public.replace_vault_document(uuid, text)'::regprocedure`);
  const bodyBefore = q(`select md5(prosrc) from pg_proc where oid = 'public.replace_vault_document(uuid, text)'::regprocedure`);
  const lineOf = (sql) => { const r = run(null, sql); if (!r.ok) throw new Error(`runbook block failed: ${r.err}`); return r.rows; };
  { const pre = lineOf(runbookSql('preflight-0081')).pop();
    check(pre.slice(0, 5).join('|') === 't|t|t|t|read committed' && pre[5] === aclBefore, 'runbook preflight-0081 before applying: every prerequisite present, not yet applied, and it reports the two-argument privileges'); }
  if (FIX) must(exec(['-1'], readFileSync(M0081, 'utf8')), '0081');
  say(`bootstrap + 0065 + 0072 + 0078 + 0080${FIX ? ' + 0081' : ''}; ${N_ESTATES} synthetic estates, three people granted each document`);

  // Positive controls: the fixture's own tools work, so a later "0 people" is a reading and not a blind spot.
  check(approve(14, IVY, GI(14)) === 'allowed' && instruct(14, RILEY, GR(14)) === 'instructed' && live(14) === '1 approval(s), 1 instruction(s)', 'positive control: an approval and an instruction can be created, and are counted');

  check(warning(14).v === 1 && warning(14).ids.slice().sort().join() === [RILEY, IVY].sort().join() && warning(13).ids.length === 0, 'positive control: the warning read names exactly the two holders, and nobody where nobody holds anything');
  staleThenFresh(1, 'A · shown NOBODY, then one person is approved', () => check(approve(1, IVY, GI(1)) === 'allowed', 'another session approves one person'), 'replace_recipients_changed');
  check(approve(2, IVY, GI(2)) === 'allowed', 'setup B: one person approved');
  staleThenFresh(2, 'B · shown ONE person, then a second is approved', () => check(approve(2, OMAR, GO(2)) === 'allowed', 'another session approves a second person'), 'replace_recipients_changed');
  staleThenFresh(3, 'C · shown NOBODY, then an after-release instruction is left', () => check(instruct(3, RILEY, GR(3)) === 'instructed', 'another session leaves an after-release instruction'), 'replace_recipients_changed');
  check(approve(4, IVY, GI(4)) === 'allowed', 'setup D: one person approved at version 1');
  staleThenFresh(4, 'D · the SAME person, but the file was replaced and they were approved again', () => { const w = warning(4);
    check(replace4(DANA, 4, stage(4, 'mid'), w.v, w.ids) === 'replaced' && approve(4, IVY, GI(4), 2, shaOf(BYTES(4, 'mid'))) === 'allowed', 'another session replaces the file and approves the same person for version 2'); }, 'replace_file_version_changed');

  say('\n── E · an installed client: two arguments, no version, no list ──');
  check(replace2(DANA, 5, stage(5, 'r1')) === 'replaced', 'granted to three people, none of whom may open it: the installed client still replaces');
  check(approve(5, IVY, GI(5), 2, shaOf(BYTES(5, 'r1'))) === 'allowed', 'one person is approved');
  { const before = snap(5); const r = replace2(DANA, 5, stage(5, 'r2'));
    check(r === 'replace_update_required' && snap(5) === before, `with one person affected the installed client is refused, nothing changed: ${r}`); }
  check(instruct(6, RILEY, GR(6)) === 'instructed', 'an after-release instruction is left on another document');
  { const before = snap(6); const r = replace2(DANA, 6, stage(6, 'r1'));
    check(r === 'replace_update_required' && snap(6) === before, `with one instruction the installed client is refused, nothing changed: ${r}`); }

  say('\n── F · REVERSE ORDER: a dialog prepared for the old version, confirmed after the replacement ──');
  { const ref = prepareAllow(7, IVY, GI(7), 1, shaOf(BYTES(7))); const w = warning(7);
    check(!ref.startsWith('refused:') && w.ids.length === 0, 'the owner opens an "allow opening" dialog for version 1; a pending dialog is not a permission');
    check(replace4(DANA, 7, stage(7, 'r1'), w.v, w.ids) === 'replaced', 'the replacement commits');
    const c = confirmAllow(ref, shaOf(BYTES(7)));
    check(c !== 'allowed' && live(7) === '0 approval(s), 0 instruction(s)', `Confirm on the old dialog authorizes nothing for the new bytes: ${code(c) === 'replaced' ? c : code(c)}`);
    const refI = prepareInstruct(8, RILEY, GR(8), 1, shaOf(BYTES(8))); const w8 = warning(8);
    check(!refI.startsWith('refused:') && replace4(DANA, 8, stage(8, 'r1'), w8.v, w8.ids) === 'replaced', 'the same with an after-release dialog: the replacement commits');
    const ci = confirmInstruct(refI, shaOf(BYTES(8)));
    check(ci !== 'instructed' && live(8) === '0 approval(s), 0 instruction(s)', `Confirm on the old after-release dialog instructs nothing: ${code(ci) === 'replaced' ? ci : code(ci)}`); }

  say('\n── G · TWO SESSIONS: the permission and the replacement overlap ──');
  { const waiting = () => Number(q(`select count(*) from pg_locks where locktype = 'advisory' and not granted`));
    const until = async (k) => { for (let i = 0; i < 150; i++) { if (waiting() >= k) return true; await sleep(100); } return false; };
    const asOwner = `select set_config('app.uid', '${DANA}', false); set role authenticated`;
    // G1 — the approval's final step holds the estate lock, uncommitted, while the replacement is sent.
    { const n = 9; const sha = shaOf(BYTES(n)); const ref = prepareAllow(n, IVY, GI(n), 1, sha); const w = warning(n); const path = stage(n, 'r1');
      one(DANA, `select (storage_path is not null)::text from public.authorize_document_file_view_allow('${ref}')`);
      const A = new Session(), B = new Session();
      try { await A.run('begin'); await A.run('set local role service_role'); const done = await A.run(`select public.complete_document_file_view_allow('${ref}', '${sha}')`);
        await B.run(asOwner); const pending = B.run(replace4sql(n, path, w.v, w.ids));
        check(done === 'allowed' && await until(1), 'the approval is written but not committed; the replacement, acknowledged for nobody, is WAITING');
        check(versionOf(n) === '1', 'while it waits the file is unchanged');
        await A.run('commit'); const out = await pending;
        check(/replace_recipients_changed/.test(out), `the approval commits; the replacement is then refused: ${/replace_\w+/.exec(out)?.[0] ?? out.slice(0, 80)}`);
        check(versionOf(n) === '1' && live(n) === '1 approval(s), 0 instruction(s)' && queued(n) === '0', 'the file is version 1, the approval is live, nothing is queued');
      } finally { A.end(); B.end(); } }
    // G2 — the replacement holds the locks, uncommitted, while the approval's final step is sent.
    { const n = 10; const sha = shaOf(BYTES(n)); const ref = prepareAllow(n, IVY, GI(n), 1, sha); const w = warning(n); const path = stage(n, 'r1');
      one(DANA, `select (storage_path is not null)::text from public.authorize_document_file_view_allow('${ref}')`);
      const A = new Session(), B = new Session();
      try { await A.run('begin'); await A.run(`select set_config('app.uid', '${DANA}', true)`); await A.run('set local role authenticated'); const done = await A.run(replace4sql(n, path, w.v, w.ids));
        await B.run('set role service_role'); const pending = B.run(`select public.complete_document_file_view_allow('${ref}', '${sha}')`);
        check(/^[0-9a-f-]{36}$/.test(done) && await until(1), 'the replacement is done but not committed; the approval prepared for version 1 is WAITING');
        await A.run('commit'); const out = await pending;
        check(!/^allowed$/.test(out) && versionOf(n) === '2' && live(n) === '0 approval(s), 0 instruction(s)', `the replacement commits; the approval is then refused and nothing may open version 2: ${/file_view_\w+/.exec(out)?.[0] ?? out.slice(0, 80)}`);
      } finally { A.end(); B.end(); } }
    // G3 — a metadata edit holds the document row; the replacement waits for it and neither is a deadlock victim.
    { const n = 11; const w = warning(n); const path = stage(n, 'r1'); const A = new Session(), B = new Session();
      try { await A.run('begin'); await A.run(`update public.documents set title = 'Edited title' where id = '${D(n)}'`);
        await B.run(asOwner); const pending = B.run(replace4sql(n, path, w.v, w.ids)); await sleep(1500);
        const blocked = q(`select count(*) from pg_stat_activity where wait_event_type = 'Lock' and query like '%replace_vault_document%' and pid <> pg_backend_pid()`);
        await A.run('commit'); const out = await pending;
        check(blocked === '1' && /^[0-9a-f-]{36}$/.test(out) && !/deadlock/.test(out), 'behind an uncommitted metadata edit the replacement waits, then completes: no deadlock');
      } finally { A.end(); B.end(); } } }

  say('\n── H · the acknowledged list ──');
  { const n = 12; check(approve(n, IVY, GI(n)) === 'allowed', 'one person is approved');
    // SYNTHETIC ROW (verification only): the same person also holds an instruction, so "each person once" has something to merge.
    must(psql(`insert into public.document_file_view_instructions (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, instructed_by_user_id) values ('${E(n)}', '${D(n)}', '${IVY}', '${GI(n)}', 1, '${shaOf(BYTES(n))}', '${DANA}');`), 'synthetic instruction');
    check(live(n) === '1 approval(s), 1 instruction(s)', 'precondition: that one person holds TWO permissions');
    check(q(`select cardinality(public.replace_affected_user_ids('${D(n)}'))`) === '1', 'a person with an approval and an instruction is counted once');
    const path = stage(n, 'r1'); const before = snap(n);
    check(replace4(DANA, n, path, 1, []) === 'replace_recipients_changed', 'an empty list is refused');
    check(replace4(DANA, n, path, 1, [null]) === 'replace_recipients_changed', 'a list holding only null is refused (never "unknown")');
    check(replace4(DANA, n, path, 1, [OMAR]) === 'replace_recipients_changed', 'a list naming somebody else is refused');
    check(replace4(DANA, n, path, 1, null) === 'replace_attestation_required' && replace4(DANA, n, path, null, [IVY]) === 'replace_attestation_required', 'no list, or no version, is refused');
    check(snap(n) === before, 'none of those changed anything');
    check(replace4(DANA, n, path, 1, [OMAR, IVY, IVY]) === 'replaced', 'acknowledging more people than are affected (one of them twice) is accepted'); }

  say('\n── I · preserved checks, and privileges ──');
  { const n = 13; const path = stage(n, 'r1'); const before = snap(n);
    const blocked = (what, expected, setup, undo, p = path) => { must(psql(setup), 'setup'); const r = replace4(DANA, n, p, 1, []); must(psql(undo), 'undo'); check(r === expected, `${what}: ${r}`); };
    blocked('an active claim uses the file', 'blocked_active_claim', `insert into public.claim_packets (estate_id, requested_by, death_certificate_doc_id) values ('${E(n)}', '${STRANGER}', '${D(n)}');`, `delete from public.claim_packets where death_certificate_doc_id = '${D(n)}';`);
    blocked('a legal hold', 'blocked_legal_hold', `insert into public.legal_holds (doc_id, reason, placed_by) values ('${D(n)}', 'synthetic', '${DANA}');`, `delete from public.legal_holds where doc_id = '${D(n)}';`);
    blocked('a future retention date', 'blocked_retention', `update public.documents set retention_until = now() + interval '1 day' where id = '${D(n)}';`, `update public.documents set retention_until = null where id = '${D(n)}';`);
    blocked('a path that is not this document\'s', 'vault_path_mismatch', 'select 1;', 'select 1;', vault(12, 'zz'));
    blocked('the current object', 'replace_same_object', 'select 1;', 'select 1;', vault(n));
    blocked('an object never uploaded', 'vault_object_missing', 'select 1;', 'select 1;', vault(n, 'missing'));
    check(snap(n) === before, 'none of the six changed anything');
    const acl = (sig) => q(`select coalesce(proacl::text, 'default') from pg_proc where oid = '${sig}'::regprocedure`);
    const clientRoles = (a) => ['anon', 'authenticated', 'service_role'].filter((r) => new RegExp(`(^|[{,])${r}=X`).test(a)).join('+') || 'none';
    check(clientRoles(acl('public.replace_vault_document(uuid, text, integer, uuid[])')) === 'authenticated' && clientRoles(acl('public.vault_document_file_version(uuid)')) === 'authenticated', 'catalog: the attested form and the version read are executable by authenticated only');
    check(clientRoles(acl('public.replace_vault_document_locked(uuid, text, boolean, integer, uuid[])')) === 'none' && clientRoles(acl('public.replace_affected_user_ids(uuid)')) === 'none', 'catalog: the two internal routines are executable by no client role');
    check(acl('public.replace_vault_document(uuid, text)') === aclBefore, `catalog: the two-argument form's privileges are exactly what they were before 0081 (${clientRoles(aclBefore)})`);
    const as = (role, sql) => { const r = exec(['-tA'], `select set_config('app.uid', '', false); set role ${role};\n${sql};`); return r.status === 0 ? 'ran' : errOf(r).replace(/^[0-9A-Z]{5}:\s*/, ''); };
    check(/permission denied/.test(as('anon', replace4sql(n, path, 1, []))) && /permission denied/.test(as('service_role', replace4sql(n, path, 1, []))), 'exercised: anon and the service role cannot execute the attested form');
    check(/permission denied/.test(as('authenticated', `select public.replace_vault_document_locked('${D(n)}', ${lit(path)}, true, 1, '{}')`)) && /permission denied/.test(as('authenticated', `select public.replace_affected_user_ids('${D(n)}')`)), 'exercised: a signed-in client cannot call either internal routine');
    check(replace4(STRANGER, n, path, 1, []) === 'not_estate_owner' && replace2(STRANGER, n, path) === 'not_estate_owner' && code(one(STRANGER, `select public.vault_document_file_version('${D(n)}')`)) === 'not_estate_owner', 'authorization: a signed-in person who is not the owner is refused by all three');
    check(code(one(null, replace4sql(n, path, 1, []), 'set role authenticated;')) === 'auth_required', 'authorization: execute rights without a signed-in user are refused (auth_required)');
    check(snap(n) === before, 'the document is untouched by all of those');
    check(replace4(DANA, n, path, 1, []) === 'replaced', 'and the owner, with nothing in the way, replaces');
    check(q(`select reason || '/' || status || '/' || (object_path = ${lit(vault(n))})::text from public.storage_deletion_outbox where estate_id = '${E(n)}'`) === 'document_replaced/pending/true', 'one cleanup job, for the FORMER object');
    check(q(`select (metadata->>'attested') || '/' || (metadata->>'file_version') || '/' || (metadata->>'affected_people') || '/' || (metadata->>'via') from public.audit_logs where estate_id = '${E(n)}' and action = 'document.replaced'`) === 'true/1/0/replace_vault_document', 'the audit event records that it was attested, the version and how many people were affected'); }

  say('\n── J · the runbook: postcheck, then rollback ──');
  { const post = lineOf(runbookSql('postcheck-0081'));
    const roles = (a) => ['anon', 'authenticated', 'service_role'].filter((r) => new RegExp(`(^|[{,])${r}=X`).test(a)).join('+') || 'none';
    const by = Object.fromEntries(post.map((r) => [r[0].replace(/^public\./, ''), r]));
    check(post.length === 5 && post.every((r) => r[1] === 't'), 'postcheck-0081 lists the five routines, all security definer');
    check(roles(by['replace_vault_document(uuid,text,integer,uuid[])']?.[2] ?? '') === 'authenticated' && roles(by['vault_document_file_version(uuid)']?.[2] ?? '') === 'authenticated'
      && roles(by['replace_vault_document_locked(uuid,text,boolean,integer,uuid[])']?.[2] ?? 'x') === 'none' && roles(by['replace_affected_user_ids(uuid)']?.[2] ?? 'x') === 'none', 'postcheck-0081 shows the privileges the document says to expect');
    check(by['replace_vault_document(uuid,text)']?.[2] === aclBefore && by['replace_vault_document(uuid,text)']?.[3] === 't', 'postcheck-0081 shows the two-argument form with its earlier privileges, now running the locked body');
    check(lineOf(runbookSql('preflight-0081')).pop()[3] === 'f', 'preflight-0081 after applying reports "already applied"');
    must(psql(runbookSql('rollback-0081')), 'rollback-0081');
    check(q(`select md5(prosrc) from pg_proc where oid = 'public.replace_vault_document(uuid, text)'::regprocedure`) === bodyBefore, 'rollback-0081 restores the two-argument routine byte for byte');
    check(q(`select coalesce(proacl::text, 'default') from pg_proc where oid = 'public.replace_vault_document(uuid, text)'::regprocedure`) === aclBefore, '…with the privileges it had');
    check(q(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and (p.proname in ('replace_vault_document_locked', 'replace_affected_user_ids', 'vault_document_file_version') or (p.proname = 'replace_vault_document' and p.pronargs = 4))`) === '0', '…and removes the four routines 0081 added');
    // The defect is back, which is what a rollback means: positive control that the checks above measured 0081 and not the fixture.
    check(approve(14, OMAR, GO(14)) === 'allowed' && replace2(DANA, 14, stage(14, 'rb')) === 'replaced' && live(14) === '0 approval(s), 0 instruction(s)', 'after the rollback the old routine replaces a file three people could open, asking about nobody — the behaviour 0081 removes');
    must(exec(['-1'], readFileSync(M0081, 'utf8')), '0081 again');
    check(lineOf(runbookSql('postcheck-0081')).length === 5, '0081 applies again cleanly after its rollback'); }

  say(failures === 0 ? `\n✓ ${checks} checks passed` : `\n✗ ${failures} of ${checks} checks FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error(`✗ COULD NOT VERIFY — ${String(e?.message ?? e).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22,}/g, '<id>').slice(0, 1200)}`);
  process.exitCode = FIX ? 2 : 1;
} finally { rm(); rmSync(dir, { recursive: true, force: true }); }
