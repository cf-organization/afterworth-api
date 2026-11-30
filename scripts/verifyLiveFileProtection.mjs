#!/usr/bin/env node
/**
 * LIVE FILE PROTECTION — local verification (migration 0070).
 * ════════════════════════════════════════════════════════════════════════════════════════════════
 * Builds a throwaway Postgres container from db/bootstrap + 0065 (upload policy) + 0070, seeds SYNTHETIC
 * rows (fixed uuids, example.test addresses, invented paths — nothing real), and drives the REAL
 * orchestration in lib/storage/guardedRemoval.ts against the REAL SQL, with a SCRIPTED STORAGE REMOVER:
 * a function that records every path it is handed and deletes the matching synthetic `storage.objects`
 * row. No storage service exists here and no stored file is read, written or removed.
 *
 * It proves, for the owner-immediate purge, the scheduled purge and the orphan sweep:
 *   · a live or newly attached path is never passed to the remover;
 *   · a path already claimed for deletion cannot subsequently be attached;
 *   · a genuinely retired object can still be removed, and retried safely after a failure;
 *   · an attach and a claim racing for one path are ordered (two connections, observed wait), and a
 *     rolled-back side leaves the other free;
 *   · a non-read-committed transaction is refused rather than acting on a stale view;
 *   · claim-evidence paths follow the same rule, and no existing routine's definition changes;
 *   · a released path stays unattachable through queue maintenance, a repoint and estate deletion;
 *   · a guard outage spends none of the owner-immediate purge's retry budget;
 *   · the drain report distinguishes rows selected from removal attempts, and never says "ok" unasked;
 *   · a purge result is recorded only against the exact queue item AND the bucket and path handed to storage:
 *     a repointed or vanished row is never updated or reported as updated, and a late failure reverses nothing;
 *   · the permanent authorization ledger holds a SHA-256 digest and no path;
 *   · a protected row spends no storage retry and cannot keep removable rows out of the batch;
 *   · the runbook's pause check runs before and after 0070 and never calls a read-capable drain paused;
 *   · a queue entry claims only its own estate's files: a new or changed entry naming another estate is refused,
 *     and one that already exists authorizes no owner purge and is no claim for the scheduled drain.
 *
 * ★ IT CANNOT BE POINTED AT A REAL DATABASE. No --database-url, no project ref, no .env read; it talks
 *   only to the container it created, through `docker exec`, and removes it in `finally`.
 * ★ VERIFICATION-ONLY OVERRIDES, applied AFTER the bootstrap and the migrations and NOT production DDL:
 *   auth.uid() reads a session setting; admin_require_gate() reads a session setting; the platform shim's
 *   storage.objects gains the `metadata` and `created_at` columns the real platform table has; and the
 *   shim's service_role gains BYPASSRLS, as the platform's has — without it that role sees ZERO rows of an
 *   RLS-enabled table, so a rule that fires per row would appear to hold while never running.
 * ★ POSITIVE CONTROLS AND MUTANTS. Before 0070 the defect is REPRODUCED (a live file's row is removed by
 *   the scripted remover). Eleven mutants are applied to the container — the attach
 *   guard dropped, the claim guard dropped, the gate made permissive, the gate persisting nothing (the
 *   version first reviewed), the attach rule ignoring the authorization, the authorization made
 *   deletable, the purge record keyed by id alone, a late failure allowed to overwrite a success, and the
 *   batch ordered by age alone, the owner gate re-reading its target after the ownership check, and the estate
 *   binding removed — and each must be caught.
 * ★ THE HANDOFF IS HELD. The scripted remover runs a hook on entry — after the gate's transaction has
 *   committed and released its lock, before the object is removed — and the queue row is deleted or
 *   repointed, or the estate deleted, inside that gap.
 * ★ THE OWNER ROUTE IS ENTERED FOR REAL. scripts/liveFileProtectionRoute.dbtest.ts calls the exported POST
 *   handler with both database clients backed by this container; one test must run and pass per request.
 * ★ EVERY SQL BLOCK IN docs/live-file-protection.md IS RUN VERBATIM: preflight, postcheck, the two pauses,
 *   the pause check, the two resumes and the rollback.
 * ★ THE WIRE IS REAL TOO. Section 9 starts a disposable PostgREST container in front of the same database and
 *   drives the production client (`@supabase/supabase-js` `createClient`, configured as the route configures
 *   it) and the production decoders over HTTP. A local proxy supplies the `/rest/v1` prefix the hosted platform's
 *   gateway supplies. The signing secret is generated per run and never written anywhere.
 * ★ EXITS 2 WITHOUT DOCKER. A runner that cannot execute this fails rather than passing.
 *
 * Usage: node scripts/verifyLiveFileProtection.mjs [--keep]
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

for (const f of ['--database-url', '--db-url', '--project-ref', '--linked', '--remote', '--production', '--host', '--dsn']) {
  if (process.argv.some((a) => a.split('=')[0] === f)) { console.error(`REFUSED — ${f} is not accepted. This verification only ever targets a container it creates itself.`); process.exit(2); }
}
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BOOT = join(ROOT, 'db/bootstrap');
const MIGS = readdirSync(join(ROOT, 'db/migrations'));
const find = (prefix) => { const f = MIGS.find((m) => m.startsWith(prefix)); if (!f) throw new Error(`migration ${prefix}* not found`); return join(ROOT, 'db/migrations', f); };
const M0065 = find('0065_');
const M0070 = find('0070_');
const CONTAINER = `aw-live-file-protection-${process.pid}`;
const PGRST = `aw-live-file-protection-pgrst-${process.pid}`;
const PGRST_IMAGE = 'public.ecr.aws/supabase/postgrest:v14.10';
const KEEP = process.argv.includes('--keep');
const say = (m) => console.log(m);
const rm = () => { if (!KEEP) for (const c of [PGRST, CONTAINER]) spawnSync('docker', ['rm', '-f', c], { stdio: 'ignore' }); };   // only the two containers this run created, by exact name
const psql = (sql) => spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-f', '-'], { input: sql, encoding: 'utf8' });
const rows = (sql) => { const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-tA', '-F', '\t', '-f', '-'], { input: sql, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`query failed: ${sql.slice(0, 160)}\n${r.stderr}`); return r.stdout.split('\n').filter((l) => l.length > 0).map((l) => l.split('\t')); };
const q = (sql) => (rows(sql).pop() ?? [''])[0];
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed:\n${(r.stderr || '').slice(0, 1500)}`); };
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;
/** Run as a signed-in synthetic user (RLS role + auth.uid). */
const asUser = (uid, sql, admin = false) => psql(`select set_config('app.uid', '${uid}', false); select set_config('app.admin', '${admin ? 'on' : 'off'}', false); set role authenticated;\n${sql}`);
const refused = (r, name) => r.status !== 0 && new RegExp(name).test(r.stderr);

let failures = 0, checks = 0;
const check = (ok, what) => { checks += 1; if (!ok) failures += 1; say(`${ok ? '  ok  ' : '  FAIL'} ${what}`); };

// ── synthetic identities and paths ──
const OWNER = '0a000000-0000-4000-8000-000000000001', ADMIN = '0a000000-0000-4000-8000-000000000002', STRANGER = '0a000000-0000-4000-8000-000000000003', EXECUTOR = '0a000000-0000-4000-8000-000000000004';
const ESTATE = '0e000000-0000-4000-8000-000000000001', ESTATE2 = '0e000000-0000-4000-8000-000000000002', ESTATE3 = '0e000000-0000-4000-8000-000000000003';
const DOC_MD = join(ROOT, 'docs/live-file-protection.md');
/** A fenced sql block from the runbook, found by its first-line marker (followed by a space: one marker may be a prefix of another) — so what is executed here is what an operator would paste. */
const runbookSql = (marker) => { const m = [...readFileSync(DOC_MD, 'utf8').matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]).filter((b) => b.startsWith(`-- ${marker} `)); if (m.length !== 1) throw new Error(`runbook block "${marker}" not found exactly once`); return m[0]; };
const doc = (n) => `0d000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const vault = (n, token = '') => `estates/${ESTATE}/vault/${doc(n)}${token ? '-' + token : ''}.pdf`;
const evidence = (n) => `estates/${ESTATE}/claim-evidence/${doc(n)}.pdf`;

const putObject = (path, ageHours = 0) => must(psql(`insert into storage.objects (bucket_id, name, metadata, created_at) values ('documents', ${lit(path)}, '{"size": 1024, "mimetype": "application/pdf"}', now() - interval '${ageHours} hours') on conflict do nothing;`), `object ${path}`);
const attachDirect = (id, path) => psql(`insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${id}', '${ESTATE}', '${OWNER}', 'insurance', 'Insurance policy', ${lit(path)}, 'application/pdf', 1024, false, 'high');`);
const livePath = (id) => q(`select storage_path from public.documents where id = '${id}'`);
const objectExists = (path) => q(`select count(*) from storage.objects where bucket_id = 'documents' and name = ${lit(path)}`) === '1';
const outboxFor = (path) => rows(`select id, status, attempts, coalesce(last_error, '') from public.storage_deletion_outbox where object_path = ${lit(path)} order by requested_at`);

// ── the scripted storage remover + the real gate, wired to the REAL library ──
const { makeRemovalGate, isGuardedHandlerProof, purgeOne, purgeAndRecord, drainOutbox, sweepClaimed, settlePurgeHalf, readGuardInstallation, readPurgeBatch, makePurgeRecorder, emptyDrain, LIVE_PATH_PROTECTED } = await import(join(ROOT, 'lib/storage/guardedRemoval.ts'));
const remover = { calls: [], failNext: [], duringHandoff: null };
const remove = async (_bucket, path) => {
  remover.calls.push(path);
  // ★ THE HELD HANDOFF. By the time the remover is entered the gate's RPC has returned — its transaction has
  //   COMMITTED and its path lock is gone — and storage has not acted yet. Whatever runs here runs in that gap.
  if (remover.duringHandoff) { const hook = remover.duringHandoff; remover.duringHandoff = null; hook(path); }
  const i = remover.failNext.indexOf(path);
  if (i >= 0) { remover.failNext.splice(i, 1); return 'scripted storage failure'; }
  must(psql(`delete from storage.objects where bucket_id = 'documents' and name = ${lit(path)};`), 'scripted remove');
  return null;
};
/** The real gate, called as service_role exactly as the route's service-role client would. */
const gate = async (paths) => {
  const arr = `array[${paths.map(lit).join(',')}]::text[]`;
  const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-tA', '-F', '\t', '-f', '-'],
    { input: `set role service_role; select object_path, removable, coalesce(reason, '') from public.authorize_storage_removal(${arr});`, encoding: 'utf8' });
  if (r.status !== 0) return { ok: false, why: /does not exist/.test(r.stderr) ? 'unavailable' : 'error' };
  return { ok: true, rows: r.stdout.split('\n').filter(Boolean).map((l) => { const [object_path, removable, reason] = l.split('\t'); return { object_path, removable: removable === 't', reason: reason || null }; }) };
};
const deps = { gate, remove };
/** What the OLD drain did: a direct update keyed by id alone. Used only to reproduce the defect in section 0. */
const oldMark = async (id, patch) => must(psql(`update public.storage_deletion_outbox set status = ${lit(patch.status)}, attempts = ${patch.attempts}, last_error = ${patch.last_error === null ? 'null' : lit(patch.last_error)}${patch.status === 'purged' ? ', purged_at = now()' : ''} where id = '${id}';`), 'mark');
const pendingRows = () => rows(`select id, bucket, object_path, attempts from public.storage_deletion_outbox where status <> 'purged' and attempts < 10 order by requested_at`).map(([id, bucket, object_path, attempts]) => ({ id, bucket, object_path, attempts: Number(attempts) }));
/**
 * The route's service-role client, for the routines the guarded code calls: named arguments, run as
 * `service_role`, PostgreSQL's own SQLSTATE on failure. No PostgREST — see the header.
 */
const SCALAR = new Set(['record_storage_purge_outcome']);
const sqlLit = (v) => (v === null || v === undefined ? 'null' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : lit(v));
const serviceClient = { rpc: async (fn, args) => {
  if (!/^[a-z_]+$/.test(fn)) throw new Error('bad routine name');
  const named = Object.entries(args).map(([k, v]) => `${k} => ${sqlLit(v)}`).join(', ');
  const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-tA', '-f', '-'],
    { input: `\\set VERBOSITY verbose\nset role service_role;\nselect ${SCALAR.has(fn) ? `to_json(public.${fn}(${named}))` : `coalesce(json_agg(t), '[]'::json) from public.${fn}(${named}) t`};`, encoding: 'utf8' });
  if (r.status !== 0) { const m = /ERROR:\s+([0-9A-Z]{5}):\s+(.*)/.exec(r.stderr); if (process.env.AW_LFP_DEBUG) console.error(`[debug] ${fn}: ${r.stderr.slice(0, 400)}`); return { data: null, error: { code: m?.[1] ?? 'XX000', message: m?.[2] ?? 'unparsed' } }; }
  if (process.env.AW_LFP_DEBUG) console.error(`[debug] ${fn} → ${r.stdout.trim().slice(0, 300)}`);
  return { data: JSON.parse(r.stdout.trim()), error: null };            // json_agg spreads its rows over several lines: parse it whole
} };
/** The REAL recorder from the library over the REAL routine. */
const recorder = makePurgeRecorder(serviceClient);
const drainDeps = { gate, remove, record: recorder };
const batchRows = async (max = 50) => { const b = await readPurgeBatch(serviceClient, max, 10); if (!b.ok) throw new Error(`select_storage_purge_batch: ${b.why}`); return b.rows; };
/** The route's scheduled purge half, statement for statement: read the batch through its routine, then settle the drain. */
const scheduledPurge = async (max = 50) => { const batch = await readPurgeBatch(serviceClient, max, 10); return settlePurgeHalf(async () => (batch.ok ? drainOutbox(drainDeps, batch.rows) : emptyDrain('unavailable'))); };
/** A full drain summary, in the library's own key order, from the fields a check cares about. */
const S = (o) => { const base = { selected: o.selected, drained: o.selected, processed: 0, removalAttempts: 0, purged: 0, failed: 0, protected: 0, alreadyPurged: 0, unrecorded: 0, removedUnrecorded: 0, guard: 'ok' };
  for (const k of Object.keys(o)) base[k] = o[k]; return base; };
/** The runbook's pause check, verbatim, as { item: state }. */
const pauseCheck = () => Object.fromEntries(rows(runbookSql('pause-check')).map(([item, state]) => [item, state]));
const verdicts = (pchk) => ['old scheduled drain', 'old owner-immediate purge', 'old orphan sweep', 'guarded removal (all three paths need the gate)', 'FULLY PAUSED'].map((k) => (pchk[`VERDICT · ${k}`] ?? 'MISSING').split(' - ')[0]).join(' | ');
/** One queue row, every column a record could change. */
const rowState = (id) => (rows(`select object_path, status, attempts::text, coalesce(last_error, ''), protected_count::text, coalesce(purged_at::text, '') from public.storage_deletion_outbox where id = '${id}'`)[0] ?? ['(no row)']).join(' | ');
const record = async (path, ok, error) => must(asUser(ADMIN, `select public.record_orphan_claim_result(${lit(path)}, ${ok}, ${error === null ? 'null' : lit(error)});`, true), 'record orphan result');
const claimOrphans = (grace = 72) => { const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-tA', '-f', '-'],
  { input: `select set_config('app.uid', '${ADMIN}', false); select set_config('app.admin', 'on', false); set role authenticated; select object_name from public.claim_orphan_storage_objects(${grace}, 100);`, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('claim_orphan_storage_objects failed: ' + r.stderr); return r.stdout.split('\n').filter((l) => l.startsWith('estates/')); };
/** The read-only installation check, asked as service_role exactly as the route's service-role client would. */
const statusClient = { rpc: async (fn) => { const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-tA', '-f', '-'], { input: `set role service_role; select public.${fn}();`, encoding: 'utf8' });
  if (r.status !== 0) return { data: null, error: { code: /does not exist/.test(r.stderr) ? '42883' : /permission denied/.test(r.stderr) ? '42501' : 'XX000' } };
  return { data: JSON.parse(r.stdout.trim().split('\n').pop()), error: null }; } };
/** Everything a deletion path could change, in one string: the queue, both claim tables, the synthetic objects. */
const deletionState = () => JSON.stringify(rows(`select 'outbox', id::text, object_path, status, attempts::text, coalesce(last_error, '') from public.storage_deletion_outbox union all select 'object', '', name, '', '', '' from storage.objects union all select 'doc', id::text, storage_path, '', '', '' from public.documents order by 1, 3, 2`))
  + q(`select coalesce(to_regclass('public.storage_removal_authorizations')::text, '')`) + (q(`select to_regclass('public.storage_removal_authorizations') is not null`) === 't' ? q(`select count(*) from public.storage_removal_authorizations`) + '/' + q(`select count(*) from public.storage_orphan_claims`) : '');
/**
 * ONE request through the REAL route handler (api/claims/[action].ts POST) against this container — see
 * scripts/liveFileProtectionRoute.dbtest.ts. Returns whether the handler answered exactly as expected.
 */
const ownerRoute = (outboxId, expected, user = OWNER, handoffSql = '') => {
  const out = join(tmpdir(), `aw-lfp-route-${process.pid}.json`);
  const r = spawnSync('npx', ['vitest', 'run', '--config', 'scripts/liveFileProtectionRoute.vitest.config.mjs', '--reporter=json', `--outputFile=${out}`],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, AW_LFP_CONTAINER: CONTAINER, AW_LFP_USER: user, AW_LFP_OUTBOX_ID: outboxId, AW_LFP_EXPECT: JSON.stringify(expected), AW_LFP_RESULT: `${out}.result`, AW_LFP_HANDOFF_SQL: handoffSql } });
  let report = null; try { report = JSON.parse(readFileSync(out, 'utf8')); } catch { /* no report: the run did not happen */ }
  let line = '(no response captured)'; try { line = readFileSync(`${out}.result`, 'utf8'); } catch { /* the handler did not answer */ }
  spawnSync('rm', ['-f', out, `${out}.result`]);
  // ★ exactly one test must have RUN and passed — an empty or skipped run is a failure, never a pass
  return { ok: r.status === 0 && report?.numTotalTests === 1 && report?.numPassedTests === 1, ran: report?.numTotalTests === 1, line };
};
const outboxIdFor = (path) => q(`select id from public.storage_deletion_outbox where object_path = ${lit(path)} order by requested_at limit 1`);
const attemptsFor = (path) => q(`select status || '/' || attempts from public.storage_deletion_outbox where object_path = ${lit(path)} order by requested_at limit 1`);
const authorized = (path) => q(`select count(*) from public.storage_removal_authorizations where path_digest = public.storage_removal_digest('documents', ${lit(path)})`) === '1';
const noLiveFileTouched = () => rows(`select storage_path from public.documents`).every(([p]) => !remover.calls.includes(p) && objectExists(p));

// ── two independent connections, with an observer, for the ordering proofs ──
class Session { constructor() { this.buf = ''; this.n = 0; this.w = new Map();
    this.p = spawn('docker', ['exec', '-i', CONTAINER, 'sh', '-c', 'psql -U postgres -X -q -At 2>&1']);
    this.p.stdout.on('data', (d) => { this.buf += d.toString(); for (const [k, v] of this.w) { const i = this.buf.indexOf(`<<DONE ${k}>>`); if (i >= 0) { this.w.delete(k); v.resolve(this.buf.slice(v.from, i).trim()); } } }); }
  start(sql) { const k = ++this.n; const from = this.buf.length; let resolve; const promise = new Promise((r) => (resolve = r)); this.w.set(k, { from, resolve });
    this.p.stdin.write(sql.trim().replace(/;?$/, ';') + `\n\\echo <<DONE ${k}>>\n`); return promise; }
  run(sql) { return this.start(sql); }
  async init() { await this.run('\\set VERBOSITY terse'); this.pid = (await this.run('select pg_backend_pid()')).trim(); return this; }
  end() { this.p.stdin.end(); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    console.error('✗ CANNOT VERIFY — Docker is not available. The protection must be EXECUTED, not described.');
    process.exit(2);
  }
  rm();
  must(spawnSync('docker', ['run', '-d', '--name', CONTAINER, '-e', 'POSTGRES_PASSWORD=verify', 'postgres:16'], { encoding: 'utf8' }), 'docker run');
  for (let i = 0; i < 60; i++) { if (spawnSync('docker', ['exec', CONTAINER, 'pg_isready', '-U', 'postgres'], { stdio: 'ignore' }).status === 0) break; await sleep(1000); }
  await sleep(1500);
  must(psql(readFileSync(join(BOOT, 'testing/PLATFORM_SHIM_NOT_PRODUCTION.sql'), 'utf8')), 'platform shim');
  const phases = readdirSync(BOOT).filter((f) => /^\d+_.*\.sql$/.test(f)).sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]));
  for (const f of phases) must(psql(readFileSync(join(BOOT, f), 'utf8')), `bootstrap ${f}`);
  must(psql(readFileSync(M0065, 'utf8')), 'migration 0065 (upload policy)');
  say(`bootstrap applied: ${phases.length} phases + 0065`);

  // verification-only overrides (see header)
  must(psql(`alter table storage.objects add column if not exists metadata jsonb, add column if not exists created_at timestamptz default now();
    create unique index if not exists verify_objects_name on storage.objects (bucket_id, name);
    insert into storage.buckets (id, name) values ('documents', 'documents') on conflict do nothing;
    create or replace function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('app.uid', true), '')::uuid $fn$;
    create or replace function public.admin_require_gate() returns void language plpgsql security definer set search_path to 'public' as $fn$
      begin if coalesce(current_setting('app.admin', true), '') <> 'on' then raise exception 'admin_required' using errcode = '42501'; end if; end $fn$;
    grant select, insert, update, delete on storage.objects to service_role;
    alter role service_role bypassrls;`), 'verification overrides');
  for (const [id, email] of [[OWNER, 'owner@example.test'], [ADMIN, 'admin@example.test'], [STRANGER, 'stranger@example.test'], [EXECUTOR, 'executor@example.test']]) must(psql(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', ${lit(email)}, now()) on conflict do nothing;`), 'user');
  must(psql(`insert into public.estates (id, owner_id, name) values ('${ESTATE}', '${OWNER}', 'Oak Grove Estate');`), 'estate');
  // synthetic catalog rows the documents foreign keys need (verification-only; the real catalogs are seeded elsewhere)
  must(psql(`insert into public.document_type (value, display_name) values ('insurance', 'Insurance'), ('death_certificate', 'Death certificate'), ('id_document', 'ID document') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('high', 'High'), ('sealed', 'Sealed') on conflict do nothing;
    insert into public.document_subtype (subtype, parent_doc_type, display_name) values ('insurance_policy', 'insurance', 'Insurance policy') on conflict do nothing;
    insert into public.estates (id, owner_id, name) values ('${ESTATE2}', '${OWNER}', 'Birch Lane Estate');
    insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${ESTATE}', '${EXECUTOR}', 'executor', 'active', '${OWNER}'), ('${ESTATE2}', '${EXECUTOR}', 'executor', 'active', '${OWNER}');`), 'synthetic catalogs, second estate, executor designations');
  const defs = () => new Map(rows(`select p.oid::regprocedure::text, md5(p.prosrc) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`));

  // ══ 0 · POSITIVE CONTROL — the defect, reproduced on the database as it is BEFORE 0070 ══
  say('\n── 0 · before 0070: the defect is real (positive control) ──');
  putObject(vault(1)); must(attachDirect(doc(1), vault(1)), 'attach doc 1');
  putObject(vault(1, 'r1'));
  must(asUser(OWNER, `select public.replace_vault_document('${doc(1)}', ${lit(vault(1, 'r1'))});`), 'replace A→B');
  const back = asUser(OWNER, `select public.replace_vault_document('${doc(1)}', ${lit(vault(1))});`);
  check(back.status === 0 && livePath(doc(1)) === vault(1), 'replacing BACK to the earlier path is accepted, while its purge is still pending');
  check(outboxFor(vault(1)).some(([, status]) => status === 'pending'), '…and the live path has a pending purge row');
  for (const r of pendingRows()) { const err = await remove(r.bucket, r.object_path); await oldMark(r.id, err ? { status: 'failed', attempts: r.attempts + 1, last_error: err } : { status: 'purged', attempts: r.attempts + 1, last_error: null }); }   // the OLD drain: remove whatever it holds
  check(remover.calls.includes(vault(1)) && !objectExists(vault(1)) && livePath(doc(1)) === vault(1), '★ the old drain hands the LIVE path to the remover and the live file is gone');
  check(!noLiveFileTouched(), '…and the invariant check used below SEES that violation');
  must(psql(`delete from public.documents; delete from public.storage_deletion_outbox; delete from storage.objects;`), 'reset'); remover.calls.length = 0;

  // ══ 0b · GUARDED CODE FIRST — the new code on a database that does NOT have 0070 yet ══
  say('\n── 0b · guarded code, no 0070 yet: deletion pauses, nothing is lost, owner notices still run ──');
  putObject(vault(10)); must(attachDirect(doc(10), vault(10)), 'doc 10'); putObject(vault(10, 'r1'));
  must(asUser(OWNER, `select public.replace_vault_document('${doc(10)}', ${lit(vault(10, 'r1'))});`), 'retire a path');
  putObject(vault(11)); must(attachDirect(doc(11), vault(11)), 'doc 11'); must(asUser(OWNER, `select public.delete_vault_document('${doc(11)}');`), 'delete a document');
  const outboxSnapshot = () => JSON.stringify(rows(`select id, object_path, status, attempts, coalesce(last_error, ''), coalesce(purged_at::text, '') from public.storage_deletion_outbox order by id`));
  const snap0 = outboxSnapshot();
  check((await gate([vault(10)])).ok === false && (await gate([vault(10)])).why === 'unavailable', 'the gate routine does not exist on this database, and the gate reports exactly that');
  let notices = 0;
  // the route's two statements, in order: settle the purge half, then run the notice half (here a counting stand-in)
  const scheduled = async () => { const purge = await scheduledPurge(); return { purge, ownerNotices: await (async () => { notices += 1; return { ran: true }; })() }; };
  let paused = await scheduled();
  check(JSON.stringify(paused.purge) === JSON.stringify(S({ selected: 0, guard: 'unavailable' })) && pendingRows().length === 2, `scheduled drain pauses — the batch routine is absent, so nothing is selected though 2 rows wait: ${JSON.stringify(paused.purge)}`);
  check(notices === 1 && paused.ownerNotices?.ran === true, '★ the owner-notice half of the same invocation still runs');
  check(remover.calls.length === 0 && objectExists(vault(10)) && objectExists(vault(11)), '★ the remover was not called; both retired objects are still there');
  check(outboxSnapshot() === snap0 && JSON.parse(snap0).length === 2 && JSON.parse(snap0).every((r) => r[2] === 'pending' && r[3] === '0'), '★ the retryable work is intact: both rows still pending, attempts still 0, nothing marked');
  const immediate = await purgeOne(deps, { bucket: 'documents', path: vault(10) });
  check(immediate.kind === 'guard' && immediate.why === 'unavailable' && remover.calls.length === 0, 'owner-immediate purge: reports the missing guard, removes nothing');
  const sweepPaused = await sweepClaimed({ ...deps, record: async () => { throw new Error('must not record'); } }, [vault(10)]);
  check(sweepPaused.guard === 'unavailable' && sweepPaused.removed.length === 0, 'orphan sweep: reports the missing guard, removes and records nothing');
  check(refused(asUser(ADMIN, `select * from public.claim_orphan_storage_objects(72, 100);`, true), 'does not exist'), '…and its claim routine is absent, so the route answers 503 before any remove');
  const absent = await readGuardInstallation(statusClient);
  check(absent.guard === 'unavailable' && absent.ready === false && absent.status === null, `the read-only installation check says so too: ${JSON.stringify(absent)}`);

  // ── the runbook's PAUSE CHECK on a database WITHOUT 0070, and a partial pause it must not accept ──
  say('\n── 0b′ · pause check before 0070: absent routines named, read and update reported apart, a partial pause rejected ──');
  const READ_KEY = 'old · scheduled drain · queue READ by service_role (the 6 columns it needs)', UPDATE_KEY = 'old · scheduled drain · queue UPDATE by service_role (the 4 columns it writes)';
  const oldDrainSelect = () => psql(`set role service_role; select id, bucket, object_path, attempts from public.storage_deletion_outbox where status <> 'purged' and attempts < 10 order by requested_at limit 50;`);
  let pchk = pauseCheck();
  check(Object.keys(pchk).length === 14 && Object.entries(pchk).filter(([k]) => k.startsWith('guarded · ')).length === 5 && Object.entries(pchk).filter(([k]) => k.startsWith('guarded · ')).every(([, v]) => v === 'absent'),
    `★ the pause check RUNS before 0070 and reports all five guarded routines as "absent" (14 rows returned)`);
  check(pchk[READ_KEY] === 'yes' && pchk[UPDATE_KEY] === 'yes' && verdicts(pchk) === 'NOT PAUSED | NOT PAUSED | NOT PAUSED | ABSENT | no', `nothing paused yet: ${verdicts(pchk)}`);
  // THE PARTIAL PAUSE: update revoked, read left in place
  must(psql(`revoke update on table public.storage_deletion_outbox from service_role;`), 'partial pause: UPDATE only');
  pchk = pauseCheck();
  check(pchk[READ_KEY] === 'yes' && pchk[UPDATE_KEY] === 'no', `read and update are reported SEPARATELY: read "${pchk[READ_KEY]}", update "${pchk[UPDATE_KEY]}"`);
  check(pchk['VERDICT · old scheduled drain'].startsWith('NOT PAUSED - it can still read the queue and call storage') && pchk['VERDICT · FULLY PAUSED'] === 'no',
    `★ a partial pause is REJECTED — update revoked, read still works: "${pchk['VERDICT · old scheduled drain']}"; FULLY PAUSED: ${pchk['VERDICT · FULLY PAUSED']}`);
  const partialRead = oldDrainSelect();
  check(partialRead.status === 0 && refused(psql(`set role service_role; update public.storage_deletion_outbox set attempts = attempts where false;`), 'permission denied'),
    '…and the verdict is TRUE of the database: the old drain\'s own SELECT succeeds as service_role while its UPDATE is refused — it would read the queue and call storage');
  must(psql(`revoke select (object_path) on table public.storage_deletion_outbox from service_role; revoke select on table public.storage_deletion_outbox from service_role; grant select (id, status) on table public.storage_deletion_outbox to service_role;`), 'a column-level remnant');
  pchk = pauseCheck();
  check(pchk[READ_KEY] === 'partial (2 of 6)' && pchk['VERDICT · old scheduled drain'].startsWith('NOT PAUSED'), `a column-level grant left behind is seen and is not called paused: read "${pchk[READ_KEY]}"`);
  must(psql(`revoke select (id, status) on table public.storage_deletion_outbox from service_role; grant select, update on table public.storage_deletion_outbox to service_role;`), 'undo the partial pause');
  // THE DOCUMENTED PAUSE, before 0070
  must(psql(runbookSql('pause-unguarded-deletion')), 'runbook: pause unguarded deletion (no 0070)');
  pchk = pauseCheck();
  check(pchk[READ_KEY] === 'no' && pchk[UPDATE_KEY] === 'no' && verdicts(pchk) === 'PAUSED | PAUSED | PAUSED | ABSENT | yes', `★ pause-unguarded-deletion before 0070: ${verdicts(pchk)}`);
  check(pchk['VERDICT · guarded removal (all three paths need the gate)'] === 'ABSENT - 0070 is not applied; applying it makes guarded removal callable', '…and the check says what applying 0070 will do to that "yes"');
  check(refused(oldDrainSelect(), 'permission denied') && refused(asUser(OWNER, `select * from public.authorize_purge('${outboxIdFor(vault(10))}');`), 'permission denied') && refused(asUser(ADMIN, `select * from public.list_orphan_storage_objects(72, 100);`, true), 'permission denied') && outboxSnapshot() === snap0,
    '…and it is TRUE of the database: the old drain cannot read the queue, the old owner purge cannot authorize, the old sweep cannot list; no row changed');
  check(psql(runbookSql('pause-guarded-deletion')).status !== 0, 'pause-guarded-deletion has nothing to pause before 0070 and fails, as the runbook says');
  must(psql(runbookSql('resume-unguarded-deletion')), 'runbook: resume unguarded (to continue the run)');
  check(verdicts(pauseCheck()) === 'NOT PAUSED | NOT PAUSED | NOT PAUSED | ABSENT | no' && oldDrainSelect().status === 0, 'resume-unguarded-deletion restores it, and the check says so');

  // ── finding 3 · the owner ROUTE, a real outbox row at nine attempts, the guard unavailable ──
  say('\n── 0c · owner route, real row at 9 attempts, no guard: 503, no remover call, still 9 ──');
  for (const n of [12, 13]) { putObject(vault(n)); must(attachDirect(doc(n), vault(n)), `doc ${n}`); must(asUser(OWNER, `select public.delete_vault_document('${doc(n)}');`), `delete doc ${n}`); }
  must(psql(`update public.storage_deletion_outbox set attempts = 9 where object_path in (${lit(vault(12))}, ${lit(vault(13))});`), 'two rows at nine attempts');
  // positive control: the routine the route USED to call charges before any gate is asked — nine becomes ten and the drain loses the row
  must(asUser(OWNER, `select * from public.authorize_purge('${outboxIdFor(vault(13))}');`), 'the 0039 routine');
  check(attemptsFor(vault(13)) === 'pending/10' && !pendingRows().some((r) => r.object_path === vault(13)) && objectExists(vault(13)),
    'positive control — the DEFECT: authorize_purge alone takes a row from 9 to 10; the drain (attempts < 10) no longer selects it, and its object was never touched');
  const wrongOnPurpose = ownerRoute(outboxIdFor(vault(12)), { status: 200, body: { purged: true }, removes: 1 });
  check(wrongOnPurpose.ran && !wrongOnPurpose.ok && attemptsFor(vault(12)) === 'pending/9', `positive control — the route harness CAN fail: told to expect 200, it reports a mismatch (${wrongOnPurpose.line})`);
  const callsBefore = remover.calls.length;
  let viaRoute = ownerRoute(outboxIdFor(vault(12)), { status: 503, body: { error: 'removal_guard_unavailable' }, removes: 0 });
  check(viaRoute.ok, `★ POST purge_document through the real route, 0070 absent: ${viaRoute.line}`);
  check(attemptsFor(vault(12)) === 'pending/9' && objectExists(vault(12)) && remover.calls.length === callsBefore, '★ the real row is still pending at NINE attempts; nothing was removed');
  check(pendingRows().some((r) => r.object_path === vault(12)), '…so the scheduled drain can still select it');

  // ══ 1 · apply 0070 — twice — and show it changes no existing routine ══
  say('\n── 1 · 0070 applies, is idempotent, and alters no existing routine ──');
  const before = defs();
  must(psql(readFileSync(M0070, 'utf8')), 'migration 0070 (1st apply)');
  must(psql(readFileSync(M0070, 'utf8')), 'migration 0070 (2nd apply — idempotent)');
  must(psql(`create or replace function public.admin_require_gate() returns void language plpgsql security definer set search_path to 'public' as $fn$
      begin if coalesce(current_setting('app.admin', true), '') <> 'on' then raise exception 'admin_required' using errcode = '42501'; end if; end $fn$;`), 're-assert gate override');
  const after = defs();
  const changed = [...before].filter(([sig, md5]) => after.get(sig) !== md5).map(([sig]) => sig);
  const added = [...after.keys()].filter((sig) => !before.has(sig)).sort();
  check(before.size > 100 && changed.length === 0, `no pre-existing routine changed (${before.size} definitions compared by md5(prosrc))`);
  check(JSON.stringify(added) === JSON.stringify(['authorize_owner_purge(uuid)', 'authorize_storage_removal(text[])', 'claim_orphan_storage_objects(integer,integer)', 'documents_storage_path_guard()', 'record_orphan_claim_result(text,boolean,text)', 'record_storage_purge_outcome(uuid,text,text,text,text)', 'select_storage_purge_batch(integer,integer)', 'storage_deletion_outbox_live_guard()', 'storage_outbox_estate_consistent(uuid,text,text)', 'storage_path_claimed_for_deletion(text)', 'storage_path_guard_lock(text)', 'storage_path_is_live(text)', 'storage_removal_authorization_guard()', 'storage_removal_digest(text,text)', 'storage_removal_guard_status()']),
    `exactly the 15 new routines were added: ${added.join(', ')}`);
  for (const f of ['replace_vault_document(uuid,text)', 'delete_vault_document(uuid)', 'submit_claim_with_evidence', 'authorize_purge(uuid)', 'record_purge_result(uuid,boolean,text)', 'list_orphan_storage_objects(integer,integer)']) {
    const sig = [...before.keys()].find((s) => s.startsWith(f.split('(')[0] + '('));
    check(sig !== undefined && before.get(sig) === after.get(sig), `unchanged: ${f.split('(')[0]}`);
  }

  // ── finding 4 · the read-only installation check, on the installed guard ──
  say('\n── 1a · read-only installation check ──');
  const stateBeforeCheck = deletionState(), callsBeforeCheck = remover.calls.length;
  const installed = await readGuardInstallation(statusClient);
  check(installed.guard === 'ok' && installed.ready === true && JSON.stringify(installed.status) === JSON.stringify({ ready: true, isolation: 'read committed', claim_guard: true, attach_guard: true, gate_callable: true, authorization_guard: true, live_paths_claimed_for_deletion: 0, outbox_rows_naming_another_estate: 0 }),
    `installed and ready: ${JSON.stringify(installed.status)}`);
  check(deletionState() === stateBeforeCheck && remover.calls.length === callsBeforeCheck && q(`select count(*) from public.storage_deletion_outbox where status <> 'purged'`) === '4',
    '★ it changed nothing: the queue (4 rows waiting), both claim tables, the objects and the documents are identical, and no remover was called');
  check(q(`select provolatile from pg_proc where oid = 'public.storage_removal_guard_status()'::regprocedure`) === 's', 'the routine is STABLE…');
  must(psql(`create function public.verify_probe_stable_write() returns int language plpgsql stable as $fn$ begin insert into public.storage_orphan_claims (object_path, claimed_by) values ('probe', '${ADMIN}'); return 1; end $fn$;`), 'probe');
  check(refused(psql(`select public.verify_probe_stable_write();`), 'not allowed in a non-volatile function') && q(`select count(*) from public.storage_orphan_claims where object_path = 'probe'`) === '0', '…and positive control: PostgreSQL REFUSES a write inside a STABLE routine, so that is an enforced property, not a label');
  must(psql(`drop function public.verify_probe_stable_write();`), 'drop probe');
  check(refused(asUser(OWNER, `select public.storage_removal_guard_status();`), 'permission denied') && refused(asUser(ADMIN, `select public.storage_removal_guard_status();`, true), 'permission denied'), 'no signed-in user, admin or not, can call it');
  must(psql(`alter table public.documents disable trigger documents_storage_path_guard;`), 'disable attach guard');
  const disabled = await readGuardInstallation(statusClient);
  check(disabled.guard === 'ok' && disabled.ready === false && disabled.status.attach_guard === false, 'a guard that is present but DISABLED is reported: attach_guard false, ready false');
  must(psql(`alter table public.documents enable trigger documents_storage_path_guard;`), 're-enable attach guard');
  const inRR = q(`set role service_role; begin isolation level repeatable read; select public.storage_removal_guard_status()->>'ready' || '/' || (public.storage_removal_guard_status()->>'isolation'); rollback;`);
  check(inRR === 'false/repeatable read', `a connection that is not READ COMMITTED is reported, not assumed: ${inRR}`);

  // ── finding 3, continued · 0070 is present, but the GATE is unavailable ──
  say('\n── 1b · owner route, same row, 0070 present but the gate unavailable; then the guard returns ──');
  must(psql(`revoke execute on function public.authorize_storage_removal(text[]) from service_role;`), 'gate made unavailable to the service role');
  check((await gate([vault(12)])).ok === false, 'the gate now errors for the service role');
  const callsB = remover.calls.length;
  for (let i = 0; i < 3; i++) viaRoute = ownerRoute(outboxIdFor(vault(12)), { status: 503, body: { error: 'removal_guard_unavailable' }, removes: 0 });
  check(viaRoute.ok, `★ POST purge_document through the real route, three times, gate unavailable: ${viaRoute.line}`);
  check(attemptsFor(vault(12)) === 'pending/9' && objectExists(vault(12)) && remover.calls.length === callsB && !authorized(vault(12)), '★ still pending at NINE attempts after three outage requests; no remover call; nothing authorized');
  const stranger = ownerRoute(outboxIdFor(vault(12)), { status: 403, body: { error: 'forbidden' }, removes: 0 }, STRANGER);
  check(stranger.ok && attemptsFor(vault(12)) === 'pending/9', `owner authorization is preserved: another signed-in user is refused (${stranger.line})`);
  must(psql(`grant execute on function public.authorize_storage_removal(text[]) to service_role;`), 'gate restored');

  // the work that waited through the pause now drains — the same rows
  const selectedNow = await batchRows();
  check(selectedNow.some((r) => r.object_path === vault(12) && r.attempts === 9) && !selectedNow.some((r) => r.object_path === vault(13)), 'the guard is back: the drain SELECTS the nine-attempt row (and not the control row the old routine pushed to ten)');
  const resumed = { purge: await settlePurgeHalf(() => drainOutbox(drainDeps, selectedNow)) };
  check(resumed.purge.guard === 'ok' && resumed.purge.selected === 3 && resumed.purge.removalAttempts === 3 && resumed.purge.purged === 3 && !objectExists(vault(10)) && !objectExists(vault(11)) && !objectExists(vault(12)), `the paused rows are purged: ${JSON.stringify(resumed.purge)}`);
  check(attemptsFor(vault(12)) === 'purged/10' && remover.calls.filter((p) => p === vault(12)).length === 1, '★ that same row: removed by the scheduled drain on its tenth attempt — the only one in which storage was called');
  check(attemptsFor(vault(10)) === 'purged/1' && attemptsFor(vault(11)) === 'purged/1' && objectExists(vault(10, 'r1')) && noLiveFileTouched(), '…the other two each on their first counted attempt, and the live replacement untouched');
  // the route when the guard works: storage IS called, so the attempt IS charged
  putObject(vault(14)); must(attachDirect(doc(14), vault(14)), 'doc 14'); must(asUser(OWNER, `select public.delete_vault_document('${doc(14)}');`), 'delete doc 14');
  const okRoute = ownerRoute(outboxIdFor(vault(14)), { status: 200, body: { purged: true, recorded: true }, removes: 1 });
  check(okRoute.ok && attemptsFor(vault(14)) === 'purged/1' && !objectExists(vault(14)) && authorized(vault(14)), `positive control — the same route with a working guard removes a retired object and charges exactly one attempt: ${okRoute.line}`);
  putObject(vault(15)); must(attachDirect(doc(15), vault(15)), 'doc 15');
  must(psql(`alter table public.storage_deletion_outbox disable trigger storage_deletion_outbox_live_guard;
    insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by, attempts) values ('${ESTATE}', 'documents', ${lit(vault(15))}, 'document_replaced', '${OWNER}', 4);
    alter table public.storage_deletion_outbox enable trigger storage_deletion_outbox_live_guard;`), 'a pre-existing conflict: a LIVE path with a pending purge');
  const liveRoute = ownerRoute(outboxIdFor(vault(15)), { status: 409, body: { error: 'purge_blocked_live_path' }, removes: 0 });
  check(liveRoute.ok && attemptsFor(vault(15)) === 'failed/4' && q(`select protected_count from public.storage_deletion_outbox where object_path = ${lit(vault(15))}`) === '1' && objectExists(vault(15)) && !authorized(vault(15)), `the route asked to purge a LIVE path: refused, storage not called, not charged, nothing authorized: ${liveRoute.line}`);
  must(psql(`delete from public.documents; delete from public.storage_deletion_outbox; delete from storage.objects;`), 'reset'); remover.calls.length = 0;

  // ══ 1c · THE REAL ROUTINES STILL SUCCEED UNDER THE NEW TRIGGERS ══
  say('\n── 1c · create_vault_document and submit_claim_with_evidence, real routines, under the new triggers ──');
  putObject(vault(40));
  const created = asUser(OWNER, `select public.create_vault_document('${ESTATE}', '${doc(40)}', ${lit(vault(40))}, 'Insurance policy', 'insurance_policy', 'high');`);
  check(created.status === 0 && livePath(doc(40)) === vault(40) && q(`select doc_type || '/' || doc_subtype || '/' || sensitivity || '/' || size_bytes from public.documents where id = '${doc(40)}'`) === 'insurance/insurance_policy/high/1024',
    `★ create_vault_document SUCCEEDS: ${created.status === 0 ? 'row written with type, subtype, sensitivity and the size read from storage' : created.stderr.slice(0, 200)}`);
  putObject(evidence(50)); putObject(evidence(51));
  const submitted = asUser(EXECUTOR, `select public.submit_claim_with_evidence('${ESTATE}', '${doc(50)}', ${lit(evidence(50))}, '${doc(51)}', ${lit(evidence(51))});`);
  check(submitted.status === 0 && livePath(doc(50)) === evidence(50) && livePath(doc(51)) === evidence(51) && q(`select count(*) from public.claim_packets where estate_id = '${ESTATE}' and status = 'submitted'`) === '1',
    `★ submit_claim_with_evidence SUCCEEDS: ${submitted.status === 0 ? 'both evidence documents and the claim packet written in one call' : submitted.stderr.slice(0, 200)}`);
  // …and each is refused at a path that has been claimed for deletion, leaving nothing behind
  putObject(vault(41)); must(attachDirect(doc(41), vault(41)), 'doc 41'); must(asUser(OWNER, `select public.delete_vault_document('${doc(41)}');`), 'delete doc 41');
  check(refused(asUser(OWNER, `select public.create_vault_document('${ESTATE}', '${doc(41)}', ${lit(vault(41))}, 'Insurance policy', 'insurance_policy', 'high');`), 'storage_path_claimed_for_deletion') && livePath(doc(41)) === '',
    'create_vault_document at a path claimed for deletion is refused; no row');
  const ev2 = (n) => `estates/${ESTATE2}/claim-evidence/${doc(n)}.pdf`;
  putObject(ev2(60), 100); putObject(ev2(61));
  check(claimOrphans().includes(ev2(60)), 'an aged, unreferenced evidence object is claimed by the sweep');
  const submitRefused = asUser(EXECUTOR, `select public.submit_claim_with_evidence('${ESTATE2}', '${doc(60)}', ${lit(ev2(60))}, '${doc(61)}', ${lit(ev2(61))});`);
  check(refused(submitRefused, 'storage_path_claimed_for_deletion') && livePath(doc(60)) === '' && livePath(doc(61)) === '' && q(`select count(*) from public.claim_packets where estate_id = '${ESTATE2}'`) === '0',
    'submit_claim_with_evidence with one claimed path is refused as a whole: neither document, no claim packet');
  must(psql(`delete from public.claim_packets; delete from public.documents; delete from public.storage_deletion_outbox; delete from public.storage_orphan_claims; delete from storage.objects;`), 'reset'); remover.calls.length = 0;

  // ══ 2 · OWNER-IMMEDIATE PURGE ══
  say('\n── 2 · owner-immediate purge ──');
  putObject(vault(1)); must(attachDirect(doc(1), vault(1)), 'attach doc 1'); putObject(vault(1, 'r1'));
  must(asUser(OWNER, `select public.replace_vault_document('${doc(1)}', ${lit(vault(1, 'r1'))});`), 'replace A→B (real routine)');
  check(livePath(doc(1)) === vault(1, 'r1') && outboxFor(vault(1)).length === 1, 'replace through the real routine: the document points at B and A is queued');
  const backAgain = asUser(OWNER, `select public.replace_vault_document('${doc(1)}', ${lit(vault(1))});`);
  check(refused(backAgain, 'storage_path_claimed_for_deletion') && livePath(doc(1)) === vault(1, 'r1'), '★ replacing BACK to the path claimed for deletion is refused; the document still points at B');
  check(refused(attachDirect(doc(9), vault(1)), 'storage_path_claimed_for_deletion'), '★ a direct insert attaching the claimed path is refused too (the rule is on the table)');
  remover.failNext = [vault(1)];
  let r1 = await purgeOne(deps, { bucket: 'documents', path: vault(1) });
  check(r1.kind === 'failed' && objectExists(vault(1)), 'first remove fails (scripted): reported, object still there');
  check(refused(attachDirect(doc(9), vault(1)), 'storage_path_claimed_for_deletion'), '…and the path is still not attachable between attempts');
  r1 = await purgeOne(deps, { bucket: 'documents', path: vault(1) });
  check(r1.kind === 'purged' && !objectExists(vault(1)) && remover.calls.filter((p) => p === vault(1)).length === 2, 'retry: the retired object is removed (two remover calls, same path)');
  check(objectExists(vault(1, 'r1')) && noLiveFileTouched(), 'the live replacement was never handed to the remover and still exists');
  const liveAsk = await purgeOne(deps, { bucket: 'documents', path: vault(1, 'r1') });
  check(liveAsk.kind === 'protected' && liveAsk.reason === 'live' && !remover.calls.includes(vault(1, 'r1')), '★ asked to purge the LIVE path: refused by the gate, remover not called');
  must(asUser(OWNER, `select public.delete_vault_document('${doc(1)}');`), 'delete (real routine)');
  const del = await purgeOne(deps, { bucket: 'documents', path: vault(1, 'r1') });
  check(del.kind === 'purged' && !objectExists(vault(1, 'r1')), 'after delete through the real routine: the object is removable and is removed');
  check(refused(attachDirect(doc(1), vault(1, 'r1')), 'storage_path_claimed_for_deletion'), '★ re-creating the deleted document at the same path is refused (purged claim still stands)');

  // ══ 2b · FINDING 1 — the authorization survives the gap between the gate's commit and the storage call ══
  say('\n── 2b · handoff held after the gate has committed: the queue row changes or vanishes, the estate is deleted ──');
  must(psql(`insert into public.estates (id, owner_id, name) values ('${ESTATE3}', '${OWNER}', 'Cedar Row Estate');`), 'third estate');
  const path3 = (n) => `estates/${ESTATE3}/vault/${doc(n)}.pdf`;
  const retire = (n, path, estate = ESTATE) => { putObject(path);
    must(psql(`insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${doc(n)}', '${estate}', '${OWNER}', 'insurance', 'Insurance policy', ${lit(path)}, 'application/pdf', 1024, false, 'high');`), `doc ${n}`);
    must(asUser(OWNER, `select public.delete_vault_document('${doc(n)}');`), `delete doc ${n} (real routine)`); };
  retire(79, vault(79));                                    // a second, unrelated retired path to repoint a row AT
  const GAPS = [
    ['queue maintenance DELETES the outbox row', 70, vault(70), ESTATE, (p) => must(psql(`delete from public.storage_deletion_outbox where object_path = ${lit(p)};`), 'delete outbox row'),
      (p) => outboxFor(p).length === 0],
    ['the service role REPOINTS the outbox row at another retired path', 71, vault(71), ESTATE, (p) => must(psql(`set role service_role; update public.storage_deletion_outbox set object_path = ${lit(vault(79))} where object_path = ${lit(p)};`), 'repoint outbox row'),
      (p) => outboxFor(p).length === 0 && outboxFor(vault(79)).length === 2],
    ['the ESTATE is deleted and its outbox rows cascade away', 72, path3(72), ESTATE3, () => must(psql(`delete from public.estates where id = '${ESTATE3}';`), 'delete estate'),
      (p) => outboxFor(p).length === 0 && q(`select count(*) from public.estates where id = '${ESTATE3}'`) === '0'],
  ];
  for (const [name, n, path, estate, gap, gapHappened] of GAPS) {
    retire(n, path, estate);
    const seen = {};
    remover.duringHandoff = (p) => {
      seen.committed = authorized(p);                       // the gate's write is visible from ANOTHER connection: its transaction has committed
      seen.lockFree = q(`select count(*) from pg_locks where locktype = 'advisory'`) === '0';   // …and its path lock is gone
      gap(p); seen.gap = gapHappened(p);
      seen.direct = refused(attachDirect(doc(n + 100), p), 'storage_path_claimed_for_deletion');
      // the real routine requires the path to be the document's own (estates/<estate>/vault/<id>.pdf), so it is asked to
      // re-create the SAME document id at its old path. With the estate gone that routine has no estate to act in, so
      // the estate case is proven by the direct insert alone — and says so below.
      const cv = estate === ESTATE ? asUser(OWNER, `select public.create_vault_document('${ESTATE}', '${doc(n)}', ${lit(p)}, 'Insurance policy', 'insurance_policy', 'high');`) : null;
      seen.created = cv === null ? null : refused(cv, 'storage_path_claimed_for_deletion'); seen.createdErr = cv === null ? 'not applicable' : (cv.stderr || '').split('\n').find((l) => /ERROR/.test(l)) ?? `status ${cv.status}`;
      seen.objectStillThere = objectExists(p);              // storage has not acted yet
    };
    const res = await purgeOne(deps, { bucket: 'documents', path });
    check(seen.committed === true && seen.lockFree === true && seen.objectStillThere === true, `${name}: the handoff really was held AFTER the gate committed and released its lock, BEFORE the object was removed`);
    check(seen.gap === true, `   …and the change happened in that gap`);
    check(seen.direct === true && seen.created !== false && livePath(doc(n + 100)) === '' && livePath(doc(n)) === '', `★ ${name}: the authorized path is NOT attachable in the gap — ${seen.created === null ? 'a direct insert into another estate is refused (the real create routine cannot run for a deleted estate)' : 'a direct insert and the real create_vault_document are both refused'}${seen.direct && seen.created !== false ? '' : ` [direct ${seen.direct}; create: ${seen.createdErr}]`}`);
    check(res.kind === 'purged' && !objectExists(path) && noLiveFileTouched(), `   the retired object is then removed; no live document's file was handed to the remover`);
    check(refused(attachDirect(doc(n + 100), path), 'storage_path_claimed_for_deletion') && authorized(path), `   and the path stays unattachable afterwards, held by the authorization alone`);
  }
  // a live path never acquires an authorization — by the gate, or by anyone writing the table
  putObject(vault(73)); must(attachDirect(doc(73), vault(73)), 'doc 73 (live)');
  must(psql(`alter table public.storage_deletion_outbox disable trigger storage_deletion_outbox_live_guard;
    insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by) values ('${ESTATE}', 'documents', ${lit(vault(73))}, 'document_replaced', '${OWNER}');
    alter table public.storage_deletion_outbox enable trigger storage_deletion_outbox_live_guard;`), 'a pre-existing conflict');
  const callsLive = remover.calls.length;
  for (let i = 0; i < 3; i++) await purgeOne(deps, { bucket: 'documents', path: vault(73) });
  check(remover.calls.length === callsLive && objectExists(vault(73)) && !authorized(vault(73)), '★ a LIVE path with a pending purge, put to the gate three times: never reaches the remover and never acquires an authorization');
  check(refused(psql(`insert into public.storage_removal_authorizations (path_digest) values (public.storage_removal_digest('documents', ${lit(vault(73))}));`), 'storage_removal_authorization_unattested')
     && refused(psql(`select set_config('aw.storage_removal_path', ${lit(vault(73))}, false); insert into public.storage_removal_authorizations (path_digest) values (public.storage_removal_digest('documents', ${lit(vault(73))}));`), 'storage_path_live')
     && refused(psql(`select set_config('aw.storage_removal_path', ${lit(vault(74))}, false); insert into public.storage_removal_authorizations (path_digest) values (public.storage_removal_digest('documents', ${lit(vault(73))}));`), 'storage_removal_authorization_unattested')
     && !authorized(vault(73)), '…and even the table owner cannot write one for a live path: a bare insert is refused, naming the live path is refused as live, and naming a DIFFERENT path than the digest is refused');
  // immutable, for everyone
  const authCount = q(`select count(*) from public.storage_removal_authorizations`);
  check(Number(authCount) >= 3, `positive control: ${authCount} authorizations exist to be tampered with`);
  check(refused(psql(`delete from public.storage_removal_authorizations where path_digest = public.storage_removal_digest('documents', ${lit(vault(70))});`), 'storage_removal_authorization_immutable')
     && refused(psql(`update public.storage_removal_authorizations set authorized_at = now() where path_digest = public.storage_removal_digest('documents', ${lit(vault(70))});`), 'storage_removal_authorization_immutable')
     && refused(psql(`truncate public.storage_removal_authorizations;`), 'storage_removal_authorization_immutable')
     && q(`select count(*) from public.storage_removal_authorizations`) === authCount, '★ DELETE, UPDATE and TRUNCATE of an authorization are refused even for the table owner; the count is unchanged');
  check(['select count(*) from public.storage_removal_authorizations', `insert into public.storage_removal_authorizations (path_digest) values (sha256('x'::bytea))`, `delete from public.storage_removal_authorizations`].every((sql) => refused(psql(`set role service_role; ${sql};`), 'permission denied') && refused(asUser(OWNER, `${sql};`), 'permission denied')),
    'role boundaries: neither the service role nor a signed-in user can read, write or delete the authorization table');
  // legitimate retries still work — from the authorization, with or without the queue row
  retire(74, vault(74)); remover.failNext = [vault(74)];
  const try1 = await purgeOne(deps, { bucket: 'documents', path: vault(74) });
  must(psql(`delete from public.storage_deletion_outbox where object_path = ${lit(vault(74))};`), 'the queue row goes between attempts');
  const try2 = await purgeOne(deps, { bucket: 'documents', path: vault(74) });
  check(try1.kind === 'failed' && try2.kind === 'purged' && !objectExists(vault(74)) && remover.calls.filter((x) => x === vault(74)).length === 2, 'a failed remove is retried and succeeds from the authorization, even after its queue row has gone');
  const again = await purgeOne(deps, { bucket: 'documents', path: vault(70) });
  check(again.kind === 'purged' && q(`select count(*) from public.storage_removal_authorizations where path_digest = public.storage_removal_digest('documents', ${lit(vault(70))})`) === '1', 'asking again for an already-removed path is harmless and idempotent: still one authorization');

  // ══ 2c · THE PERMANENT LEDGER HOLDS A DIGEST, NOT A PATH ══
  say('\n── 2c · the authorization ledger: a SHA-256 digest of an unambiguous encoding, and no raw identifier ──');
  const { createHash } = await import('node:crypto');
  const len4 = (b) => { const x = Buffer.alloc(4); x.writeUInt32BE(b.length); return x; };
  const digestOf = (bucket, path) => { const b = Buffer.from(bucket, 'utf8'), pp = Buffer.from(path, 'utf8'); return createHash('sha256').update(Buffer.concat([len4(b), b, len4(pp), pp])).digest('hex'); };
  const ledgerColumns = rows(`select a.attname, format_type(a.atttypid, a.atttypmod) from pg_attribute a where a.attrelid = 'public.storage_removal_authorizations'::regclass and a.attnum > 0 and not a.attisdropped order by a.attnum`).map((r) => r.join(':')).join(',');
  check(ledgerColumns === 'path_digest:bytea,authorized_at:timestamp with time zone', `the ledger's only columns: ${ledgerColumns} — no bucket, path, estate id or document id`);
  check(q(`select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'storage_deletion_outbox' and data_type = 'text'`) !== '0', 'positive control: the same catalog query DOES see text columns on the queue table');
  check(q(`select encode(path_digest, 'hex') from public.storage_removal_authorizations where path_digest = public.storage_removal_digest('documents', ${lit(vault(70))})`) === digestOf('documents', vault(70)),
    '★ the stored value for a released path equals SHA-256(len4(bucket) ‖ bucket ‖ len4(path) ‖ path) computed independently in Node');
  check(q(`select encode(public.storage_removal_digest('documents', 'estates/é/x.pdf'), 'hex')`) === digestOf('documents', 'estates/é/x.pdf'), '…including for a non-ASCII path: lengths are BYTE lengths of the UTF-8 encoding');
  check(q(`select (public.storage_removal_digest('a', 'bc') <> public.storage_removal_digest('ab', 'c'))::text || (public.storage_removal_digest('documents', 'x') <> public.storage_removal_digest('documents', 'x '))::text || (public.storage_removal_digest('documents', 'X') <> public.storage_removal_digest('documents', 'x'))::text`) === 'truetruetrue'
     && q(`select (sha256(convert_to('a' || 'bc', 'UTF8')) = sha256(convert_to('ab' || 'c', 'UTF8')))::text`) === 'true',
    'the encoding is unambiguous and exact: (a,bc) ≠ (ab,c), a trailing space and a case change each give a different digest — while plain concatenation (positive control) collides');
  check(q(`select count(*) from public.storage_removal_authorizations where octet_length(path_digest) <> 32`) === '0' && refused(psql(`select set_config('aw.storage_removal_path', 'zz', false); insert into public.storage_removal_authorizations (path_digest) values ('\\x00'::bytea);`), 'storage_removal_authorization_unattested|digest_is_sha256'), 'every digest is 32 bytes, and nothing else can be stored');
  check(q(`select count(*) from public.estates where id = '${ESTATE3}'`) === '0' && authorized(path3(72)) && refused(attachDirect(doc(172), path3(72)), 'storage_path_claimed_for_deletion')
     && q(`select count(*) from public.storage_deletion_outbox where object_path = ${lit(path3(72))}`) === '0',
    '★ the estate is gone and so is its queue row; the digest alone still refuses an attach at that path');
  const status2c = (await readGuardInstallation(statusClient)).status;
  check(status2c.live_paths_claimed_for_deletion === Number(q(`select count(*) from public.documents d where public.storage_path_claimed_for_deletion(d.storage_path)`)) && status2c.live_paths_claimed_for_deletion >= 1,
    `the status check's inline digest agrees with storage_removal_digest: it counts the same ${status2c.live_paths_claimed_for_deletion} live path(s) with a standing claim`);

  // ══ 2d · COMPLETION IS BOUND TO THE QUEUE ITEM AND TO THE BUCKET AND PATH HANDED TO STORAGE ══
  say('\n── 2d · purge completion bound to the exact item and path: repoint, disappearance, database error, late failure ──');
  const itemFor = (path) => ({ id: outboxIdFor(path), bucket: 'documents', path });
  const spare = (n) => { putObject(vault(n)); return vault(n); };   // an unreferenced, unclaimed object a row can be repointed AT
  const repointSql = (id, to) => `set role service_role; update public.storage_deletion_outbox set object_path = ${lit(to)} where id = '${id}';`;
  // (i) the library, as the owner-immediate purge calls it
  retire(60, vault(60)); const A1 = itemFor(vault(60)), B1 = spare(61);
  remover.duringHandoff = () => must(psql(repointSql(A1.id, B1)), 'repoint A→B in the gap');
  let bound = await purgeAndRecord(drainDeps, A1);
  check(bound.result.kind === 'purged' && bound.record === 'row_repointed' && !objectExists(vault(60)), `★ A is removed while its queue row is repointed to B: the record answers "${bound.record}", not a success`);
  check(rowState(A1.id) === `${B1} | pending | 0 |  | 0 | ` && objectExists(B1), `★ B's row was NOT updated: it is exactly as the repoint left it — ${rowState(A1.id)} — and B is still in storage`);
  check(authorized(vault(60)) && !authorized(B1) && refused(attachDirect(doc(160), vault(60)), 'storage_path_claimed_for_deletion'), '…A stays unattachable; B was never released');
  const afterB = await scheduledPurge();
  check(afterB.purged >= 1 && afterB.unrecorded === 0 && !objectExists(B1) && rowState(A1.id).startsWith(`${B1} | purged | 1 |`), `B is then removed by the scheduled drain as its own item, on its first attempt: ${JSON.stringify(afterB)}`);
  // (ii) the REAL owner route, with the repoint held inside its storage call
  retire(62, vault(62)); const A2 = itemFor(vault(62)), B2 = spare(63);
  const routeRepoint = ownerRoute(A2.id, { status: 200, body: { purged: true, recorded: false }, removes: 1 }, OWNER, repointSql(A2.id, B2));
  check(routeRepoint.ok, `★ POST purge_document through the real route, row repointed during the storage call: ${routeRepoint.line}`);
  check(!objectExists(vault(62)) && objectExists(B2) && rowState(A2.id) === `${B2} | pending | 0 |  | 0 | `, `…the real row: ${rowState(A2.id)} — B pending, uncharged, unmarked; A gone`);
  // (iii) the scheduled drain: repoint, then disappearance
  retire(64, vault(64)); const A3 = itemFor(vault(64)), B3 = spare(65);
  must(psql(`update public.storage_deletion_outbox set protected_at = null, requested_at = now() - interval '1 day' where id = '${A3.id}'; update public.storage_deletion_outbox set requested_at = now() where id <> '${A3.id}';`), 'put A3 first in the batch');
  remover.duringHandoff = () => must(psql(repointSql(A3.id, B3)), 'repoint in the gap');
  const callsBind = remover.calls.length;
  let drained = await scheduledPurge(1);
  check(JSON.stringify(drained) === JSON.stringify(S({ selected: 1, processed: 1, removalAttempts: 1, unrecorded: 1, removedUnrecorded: 1 })) && remover.calls.slice(callsBind).join() === vault(64),
    `★ scheduled drain, row repointed in the gap: reported removed-but-UNRECORDED, never purged — ${JSON.stringify(drained)}`);
  check(rowState(A3.id) === `${B3} | pending | 0 |  | 0 | ` && objectExists(B3), `…and B stays pending: ${rowState(A3.id)}`);
  retire(66, vault(66)); const A4 = itemFor(vault(66)); retire(67, vault(67)); const bystander = itemFor(vault(67)), bystanderBefore = rowState(bystander.id);
  remover.duringHandoff = () => must(psql(`delete from public.storage_deletion_outbox where id = '${A4.id}';`), 'row deleted in the gap');
  bound = await purgeAndRecord(drainDeps, A4);
  check(bound.result.kind === 'purged' && bound.record === 'row_missing' && rowState(bystander.id) === bystanderBefore, `★ the row DISAPPEARS before the record: "${bound.record}" — zero rows matched is said, and no other item was touched`);
  // (iv) the write itself fails at the database
  retire(68, vault(68)); const A5 = itemFor(vault(68)), a5Before = rowState(A5.id);
  remover.duringHandoff = () => must(psql(`revoke execute on function public.record_storage_purge_outcome(uuid, text, text, text, text) from service_role;`), 'the record routine fails from here');
  bound = await purgeAndRecord(drainDeps, A5);
  check(bound.result.kind === 'purged' && bound.record === 'error' && rowState(A5.id) === a5Before, `★ the record FAILS at the database: reported "${bound.record}", and the row is not claimed as purged (${rowState(A5.id)})`);
  must(psql(`update public.storage_deletion_outbox set requested_at = now() - interval '2 days' where id = '${bystander.id}';`), 'bystander first');
  const failedDrain = await scheduledPurge(2);
  check(failedDrain.error === 'record_failed' && failedDrain.selected === 2 && failedDrain.processed === 1 && failedDrain.removalAttempts === 1 && failedDrain.purged === 0 && failedDrain.unrecorded === 1,
    `…through the drain: it stops with record_failed after ONE storage call and reports nothing as purged — ${JSON.stringify(failedDrain)}`);
  must(psql(`grant execute on function public.record_storage_purge_outcome(uuid, text, text, text, text) to service_role;`), 'record routine restored');
  const healed = await scheduledPurge();
  check(healed.error === undefined && healed.unrecorded === 0 && rowState(A5.id).startsWith(`${vault(68)} | purged | 1 |`) && rowState(bystander.id).startsWith(`${vault(67)} | purged | 1 |`), `the retry records them: ${JSON.stringify(healed)}`);
  // (v) a late failure cannot reverse a recorded success
  const purgedState = rowState(A5.id);
  const late = [await recorder(A5, 'remove_failed', 'a slower attempt timed out'), await recorder(A5, 'protected', null), await recorder(A5, 'removed', null)];
  check(late.join() === 'already_purged,already_purged,already_purged' && rowState(A5.id) === purgedState, `★ a LATE failure (and a late refusal, and a repeated success) each answer "already_purged" and change nothing: ${rowState(A5.id)}`);
  remover.failNext = [vault(68)];
  const lateDrain = await drainOutbox(drainDeps, [{ id: A5.id, bucket: 'documents', object_path: vault(68), attempts: 0 }]);
  check(JSON.stringify(lateDrain) === JSON.stringify(S({ selected: 1, processed: 1, removalAttempts: 1, alreadyPurged: 1 })) && rowState(A5.id) === purgedState, `…through the drain, a second worker whose storage call fails AFTER the success: ${JSON.stringify(lateDrain)}`);
  // (vi) what the routine refuses, and who may call it
  retire(69, vault(69)); const A6 = itemFor(vault(69)), a6Before = rowState(A6.id);
  check(await recorder(A6, 'removed', null) === 'not_authorized' && await recorder(A6, 'remove_failed', 'x') === 'not_authorized' && rowState(A6.id) === a6Before, 'a storage outcome attested for a path the gate never released is refused: not_authorized, row unchanged');
  check(await recorder({ ...A6, bucket: 'avatars' }, 'protected', null) === 'row_repointed' && await recorder({ ...A6, path: vault(69) + ' ' }, 'protected', null) === 'row_repointed' && rowState(A6.id) === a6Before, 'a different bucket, or a path differing by one trailing byte, matches nothing');
  check(await recorder(A6, 'purged', null) === 'error' && rowState(A6.id) === a6Before, 'an outcome word the routine does not know is an error, not a write');
  check(await recorder(A6, 'protected', null) === 'recorded' && rowState(A6.id) === `${vault(69)} | failed | 0 | ${LIVE_PATH_PROTECTED} | 1 | `, `positive control: a matching record DOES land — protected, with attempts untouched: ${rowState(A6.id)}`);
  const callRecord = `select public.record_storage_purge_outcome('${A6.id}', 'documents', ${lit(vault(69))}, 'removed', null)`;
  check(refused(asUser(OWNER, `${callRecord};`), 'permission denied') && refused(asUser(ADMIN, `${callRecord};`, true), 'permission denied') && refused(psql(`set role anon; ${callRecord};`), 'permission denied')
     && refused(asUser(OWNER, `select * from public.select_storage_purge_batch(50, 10);`), 'permission denied'),
    '★ only the server attests a storage call: the estate OWNER, an admin and anon are each refused the record routine, and a signed-in user cannot read the batch');

  // ══ 3 · SCHEDULED PURGE ══
  say('\n── 3 · scheduled purge drain ──');
  must(psql(`delete from public.documents; delete from public.storage_deletion_outbox; delete from storage.objects;`), 'reset'); remover.calls.length = 0;
  putObject(vault(2)); must(attachDirect(doc(2), vault(2)), 'doc 2'); putObject(vault(2, 'r1'));
  must(asUser(OWNER, `select public.replace_vault_document('${doc(2)}', ${lit(vault(2, 'r1'))});`), 'retire doc 2 path');
  putObject(vault(3)); must(attachDirect(doc(3), vault(3)), 'doc 3'); must(asUser(OWNER, `select public.delete_vault_document('${doc(3)}');`), 'delete doc 3');
  // a PRE-EXISTING conflict (written before the guards): a live claim-evidence file with a pending purge
  putObject(evidence(4)); must(attachDirect(doc(4), evidence(4)), 'evidence doc 4');
  must(psql(`alter table public.storage_deletion_outbox disable trigger storage_deletion_outbox_live_guard;
    insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by) values ('${ESTATE}', 'documents', ${lit(evidence(4))}, 'document_replaced', '${OWNER}');
    alter table public.storage_deletion_outbox enable trigger storage_deletion_outbox_live_guard;`), 'seed a legacy conflict');
  // the owner-run PREFLIGHT from docs/live-file-protection.md, executed verbatim against this known state
  const pre = rows(runbookSql('preflight-0070'))[0];
  check(pre.length === 7 && pre[0] === '1' && pre[1] === '1' && pre[2] === '0' && pre[3] === '3' && pre[4] === 'read committed' && pre[5] === 't' && pre[6] === '0',
    `the documented preflight runs and counts this state correctly: ${pre.join(' | ')} (1 live path with a pending purge, 3 purges pending)`);
  remover.failNext = [vault(3)];
  let s = await scheduledPurge();
  check(s.selected === 3 && s.processed === 3 && s.removalAttempts === 2 && s.purged === 1 && s.failed === 1 && s.protected === 1 && s.guard === 'ok', `drain — 3 selected, 2 removal attempts: ${JSON.stringify(s)}`);
  check(!remover.calls.includes(evidence(4)) && objectExists(evidence(4)) && noLiveFileTouched(), '★ the live claim-evidence path was never handed to the remover');
  check(outboxFor(evidence(4))[0][1] === 'failed' && outboxFor(evidence(4))[0][3] === LIVE_PATH_PROTECTED && outboxFor(evidence(4))[0][2] === '0' && q(`select protected_count from public.storage_deletion_outbox where object_path = ${lit(evidence(4))}`) === '1', `…and its row is marked ${LIVE_PATH_PROTECTED}, counted as protected, with NO storage retry spent (attempts 0)`);
  s = await scheduledPurge();
  check(s.purged === 1 && s.protected === 1 && !objectExists(vault(3)) && !remover.calls.includes(evidence(4)), 'second run: the failed row is retried and purged; the protected row is still never removed');
  check(outboxFor(evidence(4))[0][2] === '0' && q(`select protected_count from public.storage_deletion_outbox where object_path = ${lit(evidence(4))}`) === '2', '…and the protected row still has its whole storage budget: attempts 0, protected_count 2');
  check(objectExists(vault(2, 'r1')) && noLiveFileTouched(), 'the live documents are intact');
  check(refused(psql(`insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by) values ('${ESTATE}', 'documents', ${lit(vault(2, 'r1'))}, 'document_deleted', '${OWNER}');`), 'storage_path_live'), '★ queueing a LIVE path for deletion is refused');

  // ══ 3b · FINDING 4 — the drain report against the real gate ══
  say('\n── 3b · drain reporting: empty queue, first-row guard failure, guard failure after an earlier row ──');
  const gateCounter = { n: 0, failFrom: Infinity };
  const countedGate = async (paths) => { gateCounter.n += 1; return gateCounter.n >= gateCounter.failFrom ? { ok: false, why: 'unavailable' } : gate(paths); };
  const empty = await drainOutbox({ gate: countedGate, remove, record: recorder }, []);
  check(JSON.stringify(empty) === JSON.stringify(S({ selected: 0, guard: 'not_checked' })) && empty.drained === empty.selected && gateCounter.n === 0, `an EMPTY queue: the gate was not asked, and the report says "not_checked", not "ok": ${JSON.stringify(empty)}`);
  must(psql(`delete from public.storage_deletion_outbox;`), 'clear the queue');
  for (const n of [80, 81, 82]) retire(n, vault(n));
  must(psql(`update public.storage_deletion_outbox set requested_at = now() + (case object_path when ${lit(vault(80))} then interval '1 second' when ${lit(vault(81))} then interval '2 seconds' else interval '3 seconds' end);`), 'a known order');
  let before3b = remover.calls.length, queue = await batchRows();
  check(queue.length === 3 && queue[0].object_path === vault(80), 'precondition: three retired rows selected, in a known order');
  gateCounter.n = 0; gateCounter.failFrom = 1;
  let rep = await drainOutbox({ gate: countedGate, remove, record: recorder }, queue);
  check(JSON.stringify(rep) === JSON.stringify(S({ selected: 3, guard: 'unavailable' })) && remover.calls.length === before3b && [80, 81, 82].every((n) => attemptsFor(vault(n)) === 'pending/0'),
    `guard failure on the FIRST row: 3 selected, 0 attempted, every row untouched: ${JSON.stringify(rep)}`);
  gateCounter.n = 0; gateCounter.failFrom = 2;
  rep = await drainOutbox({ gate: countedGate, remove, record: recorder }, queue);
  check(JSON.stringify(rep) === JSON.stringify(S({ selected: 3, processed: 1, removalAttempts: 1, purged: 1, guard: 'unavailable' })) && rep.drained === 3,
    `★ guard failure AFTER an earlier row: the report keeps the completed work — ${JSON.stringify(rep)}`);
  check(attemptsFor(vault(80)) === 'purged/1' && !objectExists(vault(80)) && attemptsFor(vault(81)) === 'pending/0' && attemptsFor(vault(82)) === 'pending/0' && objectExists(vault(81)) && remover.calls.length === before3b + 1,
    '…and the database agrees: the first row purged on one attempt, the other two untouched and still retryable');
  gateCounter.failFrom = Infinity;
  rep = await drainOutbox({ gate: countedGate, remove, record: recorder }, await batchRows());
  check(rep.guard === 'ok' && rep.selected === 2 && rep.removalAttempts === 2 && rep.purged === 2, `the next run finishes them: ${JSON.stringify(rep)}`);

  // ══ 4 · ORPHAN SWEEP ══
  // ══ 3c · PROTECTED ROWS CANNOT STARVE THE BATCH, AND SPEND NO STORAGE RETRY ══
  say('\n── 3c · protected rows: tracked apart, ordered behind never-refused rows, no storage retry spent ──');
  must(psql(`delete from public.storage_deletion_outbox;`), 'clear the queue');
  must(psql(`alter table public.storage_deletion_outbox disable trigger storage_deletion_outbox_live_guard;
    insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity)
      select ('0d000000-0000-4000-8000-0000000003' || lpad(g::text, 2, '0'))::uuid, '${ESTATE}', '${OWNER}', 'insurance', 'Insurance policy', 'estates/${ESTATE}/vault/conflict-' || g || '.pdf', 'application/pdf', 1024, false, 'high' from generate_series(1, 6) g;
    insert into storage.objects (bucket_id, name, metadata) select 'documents', 'estates/${ESTATE}/vault/conflict-' || g || '.pdf', '{"size": 1024}' from generate_series(1, 6) g;
    insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by, requested_at)
      select '${ESTATE}', 'documents', 'estates/${ESTATE}/vault/conflict-' || g || '.pdf', 'document_replaced', '${OWNER}', now() - make_interval(days => 30 - g) from generate_series(1, 6) g;
    alter table public.storage_deletion_outbox enable trigger storage_deletion_outbox_live_guard;`), 'six standing conflicts: LIVE paths with OLD pending purges');
  retire(85, vault(85)); retire(86, vault(86));                 // two removable rows, NEWER than every conflict
  const byAgeAlone = rows(`select object_path from public.storage_deletion_outbox where status <> 'purged' and attempts < 10 order by requested_at limit 5`).map((r) => r[0]);
  check(byAgeAlone.length === 5 && byAgeAlone.every((x) => x.includes('/conflict-')), 'fixture precondition: ordered by age alone, a batch of 5 is ALL standing conflicts — the removable rows are never reached');
  const callsStarve = remover.calls.length;
  let st = await scheduledPurge(5);
  check(JSON.stringify(st) === JSON.stringify(S({ selected: 5, processed: 5, protected: 5 })) && remover.calls.length === callsStarve, `first batch of 5: five conflicts, all protected, storage never called — ${JSON.stringify(st)}`);
  st = await scheduledPurge(5);
  check(st.selected === 5 && st.purged === 2 && st.removalAttempts === 2 && st.protected === 3 && !objectExists(vault(85)) && !objectExists(vault(86)),
    `★ second batch: the one never-refused conflict, then BOTH removable rows are purged, then refused rows — ${JSON.stringify(st)}`);
  for (let i = 0; i < 11; i++) st = await scheduledPurge(5);
  check(q(`select count(*) || '/' || max(attempts) || '/' || min(protected_count) from public.storage_deletion_outbox where object_path like '%/conflict-%' and status <> 'purged'`).startsWith('6/0/') && Number(q(`select min(protected_count) from public.storage_deletion_outbox where object_path like '%/conflict-%'`)) >= 10 && st.selected === 5,
    `★ thirteen drains later all six conflicts are still selected (${st.selected} per batch), never removed, and have spent ZERO storage retries: ${q(`select 'attempts ' || max(attempts) || ', protected_count ' || min(protected_count) || '–' || max(protected_count) from public.storage_deletion_outbox where object_path like '%/conflict-%'`)}`);
  check(noLiveFileTouched() && rows(`select name from storage.objects where name like '%/conflict-%'`).length === 6, 'no live file was handed to the remover; all six are still in storage');
  // the conflict ends: that row is removable again, with its whole budget
  must(psql(`delete from public.documents where storage_path = 'estates/${ESTATE}/vault/conflict-1.pdf';`), 'one conflict ends (the document goes; not via the routine, so no second claim)');
  for (let i = 0; i < 2; i++) st = await scheduledPurge(5);
  check(q(`select status || '/' || attempts from public.storage_deletion_outbox where object_path = 'estates/${ESTATE}/vault/conflict-1.pdf'`) === 'purged/1', 'when a conflict ends, its row is purged on its FIRST storage attempt');
  must(psql(`delete from public.documents where storage_path like '%/conflict-%'; delete from public.storage_deletion_outbox where object_path like '%/conflict-%'; delete from storage.objects where name like '%/conflict-%';`), 'clear the conflicts');

  say('\n── 4 · orphan sweep ──');
  must(psql(`delete from public.storage_deletion_outbox;`), 'reset outbox'); remover.calls.length = 0;
  putObject(vault(5), 100); putObject(vault(6), 100); putObject(vault(7), 1); putObject(evidence(8), 100);
  const listed = rows(`select set_config('app.uid', '${ADMIN}', false); select set_config('app.admin', 'on', false); select object_name from public.list_orphan_storage_objects(72, 100);`).map((r) => r[0]).filter((p) => p.startsWith('estates/'));
  check([vault(5), vault(6), evidence(8)].every((p) => listed.includes(p)) && !listed.includes(vault(7)) && !listed.includes(vault(2, 'r1')), 'dry-run listing (unchanged routine): the three aged orphans; not the fresh object, not a live file');
  must(attachDirect(doc(6), vault(6)), 'a document attaches orphan 6 AFTER the listing');
  check(refused(asUser(STRANGER, `select * from public.claim_orphan_storage_objects(72, 100);`), 'admin_required'), 'a non-admin cannot claim');
  const claimed = claimOrphans();
  check(claimed.includes(vault(5)) && claimed.includes(evidence(8)) && !claimed.includes(vault(6)) && !claimed.includes(vault(7)), '★ the claim skips the object attached since the listing');
  check(refused(attachDirect(doc(5), vault(5)), 'storage_path_claimed_for_deletion'), '★ a claimed orphan can no longer be attached');
  remover.failNext = [vault(5)];
  let sw = await sweepClaimed({ ...deps, record }, listed);          // deliberately fed the STALE listing, not the claim
  check(!remover.calls.includes(vault(6)) && objectExists(vault(6)) && noLiveFileTouched(), '★ even fed the stale LISTING, the newly attached path is not passed to the remover');
  check(sw.removed.length === 1 && sw.removed[0] === evidence(8) && sw.failed === 1 && sw.protected === 1 && sw.removalAttempts === 2 && sw.guard === 'ok', `sweep: ${sw.claimed} put to the gate, ${sw.removalAttempts} removal attempts, removed ${sw.removed.length}, failed ${sw.failed}, protected ${sw.protected}`);
  check(q(`select status from public.storage_orphan_claims where object_path = ${lit(vault(5))}`) === 'failed', 'the failed remove is recorded on its claim');
  sw = await sweepClaimed({ ...deps, record }, claimOrphans());
  check(sw.removed.includes(vault(5)) && !objectExists(vault(5)) && q(`select status from public.storage_orphan_claims where object_path = ${lit(vault(5))}`) === 'purged', 'the next confirm retries it and it is removed');
  check(objectExists(vault(7)), 'the object younger than the grace period is untouched');
  const unclaimed = await purgeOne(deps, { bucket: 'documents', path: vault(7) });
  check(unclaimed.kind === 'protected' && unclaimed.reason === 'not_claimed' && !remover.calls.includes(vault(7)), 'a path nothing has claimed is not released by the gate');

  // ══ 5 · WHO MAY CLAIM A PATH — effective permissions, read from the catalog ══
  say('\n── 5 · effective permissions ──');
  const ROUTINES = ['authorize_storage_removal(text[])', 'storage_removal_guard_status()', 'claim_orphan_storage_objects(integer,integer)', 'record_orphan_claim_result(text,boolean,text)', 'authorize_owner_purge(uuid)', 'select_storage_purge_batch(integer,integer)', 'record_storage_purge_outcome(uuid,text,text,text,text)', 'storage_path_guard_lock(text)', 'storage_path_is_live(text)', 'storage_path_claimed_for_deletion(text)', 'storage_removal_digest(text,text)', 'storage_outbox_estate_consistent(uuid,text,text)', 'documents_storage_path_guard()', 'storage_deletion_outbox_live_guard()', 'storage_removal_authorization_guard()'];
  const matrix = () => {
    const out = [];
    const t = (tbl) => { const pub = q(`select count(*) from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a where c.oid = '${tbl}'::regclass and a.grantee = 0`);
      const per = ['anon', 'authenticated', 'service_role'].map((r) => ['select', 'insert', 'update', 'delete'].filter((p) => q(`select has_table_privilege('${r}', '${tbl}', '${p}')`) === 't').join(',') || 'none');
      out.push([`table ${tbl}`, pub === '0' ? 'none' : 'GRANTED', ...per]); };
    t('public.storage_removal_authorizations'); t('public.storage_orphan_claims'); t('public.storage_deletion_outbox');
    for (const fn of ROUTINES) { const sig = `public.${fn}`;
      const pub = q(`select count(*) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = '${sig}'::regprocedure and a.grantee = 0`);
      out.push([fn, pub === '0' ? 'no' : 'EXECUTE', ...['anon', 'authenticated', 'service_role'].map((r) => (q(`select has_function_privilege('${r}', '${sig}', 'execute')`) === 't' ? 'execute' : 'no'))]); }
    return out; };
  const EXPECTED = [
    ['table public.storage_removal_authorizations', 'none', 'none', 'none', 'none'],
    ['table public.storage_orphan_claims', 'none', 'none', 'none', 'none'],
    ['table public.storage_deletion_outbox', 'none', 'none', 'none', 'select,update'],
    ['authorize_storage_removal(text[])', 'no', 'no', 'no', 'execute'],
    ['storage_removal_guard_status()', 'no', 'no', 'no', 'execute'],
    ['claim_orphan_storage_objects(integer,integer)', 'no', 'no', 'execute', 'no'],
    ['record_orphan_claim_result(text,boolean,text)', 'no', 'no', 'execute', 'no'],
    ['authorize_owner_purge(uuid)', 'no', 'no', 'execute', 'no'],
    ['select_storage_purge_batch(integer,integer)', 'no', 'no', 'no', 'execute'],
    ['record_storage_purge_outcome(uuid,text,text,text,text)', 'no', 'no', 'no', 'execute'],
    ['storage_path_guard_lock(text)', 'no', 'no', 'no', 'no'],
    ['storage_path_is_live(text)', 'no', 'no', 'no', 'no'],
    ['storage_path_claimed_for_deletion(text)', 'no', 'no', 'no', 'no'],
    ['storage_removal_digest(text,text)', 'no', 'no', 'no', 'no'],
    ['storage_outbox_estate_consistent(uuid,text,text)', 'no', 'no', 'no', 'no'],
    ['documents_storage_path_guard()', 'no', 'no', 'no', 'no'],
    ['storage_deletion_outbox_live_guard()', 'no', 'no', 'no', 'no'],
    ['storage_removal_authorization_guard()', 'no', 'no', 'no', 'no'],
  ];
  const show = (m) => { say('       object                                            PUBLIC   anon     authenticated  service_role'); for (const r of m) say(`       ${r[0].padEnd(50)}${r[1].padEnd(9)}${r[2].padEnd(9)}${r[3].padEnd(15)}${r[4]}`); };
  // positive control: the probe CAN see a PUBLIC execute grant — a freshly created function has one by default
  must(psql(`create function public.verify_probe_default_acl() returns int language sql as $fn$ select 1 $fn$;`), 'probe');
  check(q(`select count(*) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = 'public.verify_probe_default_acl()'::regprocedure and a.grantee = 0`) === '1' && q(`select has_function_privilege('anon', 'public.verify_probe_default_acl()', 'execute')`) === 't',
    'positive control: a new function IS executable by PUBLIC (and so by anon) by default — the probe sees it');
  must(psql(`drop function public.verify_probe_default_acl();`), 'drop probe');
  const m1 = matrix(); show(m1);
  check(JSON.stringify(m1) === JSON.stringify(EXPECTED), 'effective permissions are exactly as documented (this database: the repository bootstrap\'s default privileges)');
  check(refused(asUser(OWNER, `select * from public.authorize_storage_removal(array[${lit(vault(7))}]);`), 'permission denied'), 'a signed-in user cannot call the gate');
  check(refused(asUser(OWNER, `select public.storage_path_guard_lock('x');`), 'permission denied'), '…nor the internal lock');
  check(refused(asUser(OWNER, `select count(*) from public.storage_orphan_claims;`), 'permission denied'), '…nor read the orphan claims');
  check(refused(asUser(OWNER, `insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by) values ('${ESTATE}', 'documents', 'x', 'document_deleted', '${OWNER}');`), 'permission denied'), '…nor claim a path by writing the outbox directly');
  check(refused(asUser(OWNER, `select public.record_orphan_claim_result('x', true, null);`, false), 'admin_required'), 'recording an orphan result needs the admin gate');
  must(psql(`insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by, attempts) values ('${ESTATE}', 'documents', ${lit(vault(91))}, 'document_deleted', '${OWNER}', 3);`), 'a retired outbox row for the owner-gate checks');
  check(asUser(OWNER, `select * from public.authorize_owner_purge('${outboxIdFor(vault(91))}');`).status === 0 && attemptsFor(vault(91)) === 'pending/3', 'positive control: the estate owner CAN call authorize_owner_purge, and it counts nothing');
  check(refused(asUser(STRANGER, `select * from public.authorize_owner_purge('${outboxIdFor(vault(91))}');`), 'not_estate_owner') && refused(asUser(OWNER, `select public.record_storage_purge_outcome('${outboxIdFor(vault(91))}', 'documents', ${lit(vault(91))}, 'removed', null);`), 'permission denied') && attemptsFor(vault(91)) === 'pending/3',
    'another signed-in user is refused by the owner gate inside authorize_owner_purge, and not even the OWNER may record an outcome; the row is unchanged');
  check(refused(psql(`set role service_role; select * from public.authorize_owner_purge('${outboxIdFor(vault(91))}');`), 'permission denied') && refused(psql(`set role anon; select * from public.authorize_owner_purge('${outboxIdFor(vault(91))}');`), 'permission denied'), '…and neither anon nor the service role may call the owner gate at all');
  // a retired row to repoint (section 4 emptied the outbox), and proof the target IS live — otherwise the refusal below would be vacuous
  must(psql(`insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by) values ('${ESTATE}', 'documents', ${lit(vault(90))}, 'document_deleted', '${OWNER}');`), 'seed a retired outbox row');
  check(livePath(doc(2)) === vault(2, 'r1') && q(`select count(*) from public.storage_deletion_outbox where object_path = ${lit(vault(90))}`) === '1', 'precondition: one retired outbox row exists, and the repoint target is a live document path');
  check(q(`set role service_role; select count(*) from public.storage_deletion_outbox where object_path = ${lit(vault(90))}`) === '1', 'positive control: service_role can SEE that row (so an update reaches it and the rule runs)');
  const repoint = psql(`set role service_role; update public.storage_deletion_outbox set object_path = ${lit(vault(2, 'r1'))} where object_path = ${lit(vault(90))};`);
  check(refused(repoint, 'storage_path_live') && q(`select count(*) from public.storage_deletion_outbox where object_path = ${lit(vault(2, 'r1'))}`) === '0', 'service_role repointing an outbox row at a LIVE path is refused by the claim rule');
  const benign = psql(`set role service_role; update public.storage_deletion_outbox set status = 'failed', attempts = attempts + 1, last_error = 'x' where object_path = ${lit(vault(90))};`);
  check(benign.status === 0 && q(`select status || '/' || attempts from public.storage_deletion_outbox where object_path = ${lit(vault(90))}`) === 'failed/1', '…while the status update the scheduled drain makes still succeeds and lands');

  // ══ 5b · ROLLBACK from the runbook, then re-apply under the MOST PERMISSIVE default privileges ══
  say('\n── 5b · runbook rollback, then 0070 again under "grant everything" default privileges ──');
  const claimsBefore = q(`select count(*) from public.storage_orphan_claims`);
  // ── the runbook's PAUSE and RESUME blocks, verbatim ──
  const PAUSABLE = [['table', 'service_role', 'public.storage_deletion_outbox', 'select'], ['table', 'service_role', 'public.storage_deletion_outbox', 'update'], ['fn', 'service_role', 'public.authorize_storage_removal(text[])'], ['fn', 'authenticated', 'public.authorize_purge(uuid)'], ['fn', 'authenticated', 'public.authorize_owner_purge(uuid)'], ['fn', 'authenticated', 'public.list_orphan_storage_objects(integer,integer)'], ['fn', 'authenticated', 'public.claim_orphan_storage_objects(integer,integer)'], ['fn', 'service_role', 'public.select_storage_purge_batch(integer,integer)']];
  const held = () => PAUSABLE.map(([kind, role, obj, priv]) => q(kind === 'table' ? `select has_table_privilege('${role}', '${obj}', '${priv}')` : `select has_function_privilege('${role}', '${obj}', 'execute')`)).join('');
  const acls = () => JSON.stringify(rows(`select 't', c.oid::regclass::text, coalesce((select string_agg(x::text, ',' order by x::text) from unnest(c.relacl) x), '') from pg_class c where c.oid = 'public.storage_deletion_outbox'::regclass union all select 'f', p.oid::regprocedure::text, coalesce((select string_agg(x::text, ',' order by x::text) from unnest(p.proacl) x), '') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in ('authorize_storage_removal', 'authorize_purge', 'authorize_owner_purge', 'list_orphan_storage_objects', 'claim_orphan_storage_objects', 'select_storage_purge_batch') order by 1, 2`));
  const noticePrivs = () => q(`select has_function_privilege('service_role', 'public.claim_owner_notices(integer)', 'execute')::text || has_table_privilege('service_role', 'public.owner_notice_outbox', 'select')::text`);
  /** The notice claim itself, called as the service role and rolled back: its outcome, whatever it is on this database. */
  const noticeCall = () => { const r = psql(`set role service_role; begin; select count(*) from public.claim_owner_notices(1); rollback;`); return r.status === 0 ? 'ok' : ((r.stderr || '').split('\n').find((l) => /ERROR/.test(l)) ?? 'error').replace(/^.*ERROR:\s*/, ''); };
  const aclsBaseline = acls(), noticeBaseline = noticePrivs(), noticeCallBaseline = noticeCall();
  check(held() === 'tttttttt', 'precondition: every handle the pause blocks revoke is currently held');
  retire(92, vault(92)); const pausedState = deletionState(), pausedCalls = remover.calls.length;
  must(psql(runbookSql('pause-guarded-deletion')), 'runbook: pause guarded deletion');
  check(held() === 'ttftftff', 'pause-guarded-deletion revokes exactly the four 0070 handles');
  pchk = pauseCheck();
  check(verdicts(pchk) === 'NOT PAUSED | NOT PAUSED | NOT PAUSED | PAUSED | no', `pause check after pause-guarded-deletion ALONE: guarded paused, old code not, so NOT fully paused — ${verdicts(pchk)}`);
  const pausedDrain = await scheduledPurge();
  const pausedOwner = ownerRoute(outboxIdFor(vault(92)), { status: 503, body: { error: 'removal_guard_unavailable' }, removes: 0 });
  const pausedSweep = await sweepClaimed({ ...deps, record }, [vault(92)]);
  check(pausedDrain.guard === 'unavailable' && pausedDrain.selected === 0 && pausedDrain.removalAttempts === 0 && pausedOwner.ok && pausedSweep.guard === 'error' && refused(asUser(ADMIN, `select * from public.claim_orphan_storage_objects(72, 100);`, true), 'permission denied') && remover.calls.length === pausedCalls && deletionState() === pausedState,
    `★ guarded deletion PAUSED: scheduled drain stops (${pausedDrain.guard}), owner route refuses (${pausedOwner.line}), sweep cannot claim or remove — nothing removed, nothing changed, no attempt counted`);
  const pausedStatus = await readGuardInstallation(statusClient);
  check(pausedStatus.guard === 'ok' && pausedStatus.ready === false && pausedStatus.status.gate_callable === false, 'the installation check reports the pause: gate_callable false, ready false');
  must(psql(runbookSql('pause-unguarded-deletion')), 'runbook: pause unguarded deletion');
  check(held() === 'ffffffff', 'pause-unguarded-deletion revokes the handles an OLD deployment needs: all eight are now gone');
  check(refused(psql(`set role service_role; select id from public.storage_deletion_outbox limit 1;`), 'permission denied') && refused(asUser(OWNER, `select * from public.authorize_purge('${outboxIdFor(vault(92))}');`), 'permission denied') && refused(asUser(ADMIN, `select * from public.list_orphan_storage_objects(72, 100);`, true), 'permission denied') && attemptsFor(vault(92)) === 'pending/0',
    '★ unguarded deletion PAUSED at the database: no deployment can read the purge queue, authorize an owner purge (and no attempt is counted), or list orphans');
  const noticeCallPaused = noticeCall();
  check(noticePrivs() === noticeBaseline && noticeBaseline.startsWith('true') && noticeCallPaused === noticeCallBaseline && !/permission denied/.test(noticeCallPaused),
    `owner safety notices are untouched by both pauses: the service role's privileges on claim_owner_notices are unchanged, and calling it answers exactly as before the pause ("${noticeCallBaseline}" → "${noticeCallPaused}")`);
  pchk = pauseCheck();
  check(verdicts(pchk) === 'PAUSED | PAUSED | PAUSED | PAUSED | yes' && pchk[READ_KEY] === 'no' && pchk[UPDATE_KEY] === 'no' && Object.entries(pchk).filter(([k]) => k.startsWith('guarded · ')).map(([, v]) => v).sort().join() === 'callable,revoked,revoked,revoked,revoked',
    `★ the runbook pause check AFTER 0070, both pauses applied: ${verdicts(pchk)} (each guarded routine reported: four revoked, the record routine callable)`);
  // ── WHAT 0070 DOES TO A PAUSE: it grants. Re-applying it un-pauses guarded removal and leaves the unguarded pause alone. ──
  must(psql(readFileSync(M0070, 'utf8')), 're-apply 0070 while both pauses are in place');
  pchk = pauseCheck();
  check(verdicts(pchk) === 'PAUSED | PAUSED | PAUSED | NOT PAUSED | no' && held() === 'fftftftt',
    `★ applying 0070 GRANTS: guarded removal is callable again and the database is no longer fully paused — ${verdicts(pchk)} — while everything pause-unguarded-deletion revoked stays revoked`);
  const callsRegrant = remover.calls.length;
  const regrantDrain = await scheduledPurge();
  check(regrantDrain.guard === 'ok' && regrantDrain.purged >= 1 && regrantDrain.unrecorded === 0 && remover.calls.slice(callsRegrant).includes(vault(92)) && !objectExists(vault(92)) && refused(oldDrainSelect(), 'permission denied'),
    `…and that is real: the guarded drain, which needs no table privilege, now removes the retired object (${JSON.stringify(regrantDrain)}) while the OLD drain still cannot read the queue`);
  // staying fully paused ACROSS 0070: the migration and pause-guarded-deletion in one transaction
  const oneTx = runbookSql('pause-guarded-deletion').replace(/^([\s\S]*?\nbegin;\n)/, (m) => m + readFileSync(M0070, 'utf8') + '\n');
  check(oneTx.includes('create table if not exists public.storage_orphan_claims') && (oneTx.match(/^begin;$/gm) ?? []).length === 1 && (oneTx.match(/^commit;$/gm) ?? []).length === 1, 'precondition: one transaction holding 0070 followed by the pause block\'s revokes');
  must(psql(oneTx), '0070 and pause-guarded-deletion in ONE transaction');
  pchk = pauseCheck();
  check(verdicts(pchk) === 'PAUSED | PAUSED | PAUSED | PAUSED | yes', `★ 0070 + pause-guarded-deletion in one transaction leaves the database FULLY PAUSED: ${verdicts(pchk)}`);
  must(psql(runbookSql('resume-sweep-listing')), 'runbook: resume ONLY the sweep listing');
  pchk = pauseCheck();
  check(verdicts(pchk) === 'PAUSED | PAUSED | NOT PAUSED | PAUSED | no' && held() === 'ffffftff', `resume-sweep-listing restores the orphan listing and NOTHING else — and the check shows what that costs: the OLD sweep is no longer paused (${verdicts(pchk)})`);
  must(psql(runbookSql('resume-unguarded-deletion')), 'runbook: resume unguarded'); must(psql(runbookSql('resume-guarded-deletion')), 'runbook: resume guarded');
  pchk = pauseCheck();
  check(held() === 'tttttttt' && acls() === aclsBaseline && verdicts(pchk) === 'NOT PAUSED | NOT PAUSED | NOT PAUSED | NOT PAUSED | no' && Object.entries(pchk).filter(([k]) => / · public\./.test(k)).every(([, v]) => v === 'callable'),
    '★ the two resume blocks restore every grant: each object\'s ACL entries are identical to before the pause, and the check reports all seven routines callable');
  retire(93, vault(93));
  const afterResume = await purgeOne(deps, { bucket: 'documents', path: vault(93) });
  check(afterResume.kind === 'purged' && !objectExists(vault(93)), 'after resume a retired object is removed normally');
  const authBefore = q(`select count(*) from public.storage_removal_authorizations`);
  must(psql(runbookSql('rollback-0070')), 'runbook rollback');
  const afterRollback = defs();
  check(ROUTINES.filter((fn) => fn !== 'storage_removal_authorization_guard()').every((fn) => !afterRollback.has(fn)) && q(`select count(*) from pg_trigger where not tgisinternal and tgname in ('documents_storage_path_guard', 'storage_deletion_outbox_live_guard')`) === '0', 'rollback removes fourteen routines and the two rule triggers');
  check(afterRollback.has('storage_removal_authorization_guard()') && refused(psql(`delete from public.storage_removal_authorizations;`), 'storage_removal_authorization_immutable') && refused(psql(`select set_config('aw.storage_removal_path', 'x', false); insert into public.storage_removal_authorizations (path_digest) values (sha256('x'::bytea));`), 'does not exist|storage_removal_authorization_unattested'),
    '…but an authorization stays immutable THROUGH the rollback, and none can be added without the rules (fails closed)');
  check([...before].every(([sig, md5]) => afterRollback.get(sig) === md5) && q(`select count(*) from public.storage_orphan_claims`) === claimsBefore && q(`select count(*) from public.storage_removal_authorizations`) === authBefore && Number(authBefore) > 0, `…restores every pre-existing routine untouched, and KEEPS the claim records and all ${authBefore} authorizations`);
  pchk = pauseCheck();
  check(verdicts(pchk) === 'NOT PAUSED | NOT PAUSED | NOT PAUSED | ABSENT | no' && Object.entries(pchk).filter(([k]) => k.startsWith('guarded · ')).every(([, v]) => v === 'absent'), `the pause check still runs after the rollback and reports the guarded routines absent again: ${verdicts(pchk)}`);
  check((await readGuardInstallation(statusClient)).guard === 'unavailable', '…the installation check reports the guard gone');
  check((await gate([vault(7)])).why === 'unavailable', '…and the guarded code sees a missing guard again (deletions would pause, as the runbook says)');
  must(psql(`drop table public.storage_orphan_claims; drop table public.storage_removal_authorizations; drop function public.storage_removal_authorization_guard();
    alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;`), 'permissive defaults (verification-only)');
  must(psql(readFileSync(M0070, 'utf8')), 're-apply 0070 under permissive defaults');
  const m2 = matrix();
  check(JSON.stringify(m2) === JSON.stringify(EXPECTED), '★ the SAME effective permissions under permissive default privileges — nothing is inherited');
  must(psql(`alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated, service_role;
    alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated, service_role;`), 'restore defaults');
  check(rows(runbookSql('postcheck-0070'))[0].join('|') === '15|4|t|f|f|f|f|f|t|t|f|path_digest:bytea,authorized_at:timestamp with time zone', `the runbook postcheck answers as documented: ${rows(runbookSql('postcheck-0070'))[0].join(' | ')}`);

  // ══ 6 · ORDERING — two connections, observed wait ══
  say('\n── 6 · an attach and a claim racing for one path (two connections) ──');
  const A = await new Session().init(), B = await new Session().init(), O = await new Session().init();
  const waiting = async (sn) => { for (let i = 0; i < 30; i++) { const r = (await O.run(`select wait_event from pg_stat_activity where pid = ${sn.pid} and wait_event_type = 'Lock'`)).trim(); if (r) return r; await sleep(100); } return null; };
  const insDoc = (id, path) => `insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, sensitivity) values ('${id}', '${ESTATE}', '${OWNER}', 'insurance', 'Insurance policy', ${lit(path)}, 'high')`;
  const insBox = (path) => `insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by) values ('${ESTATE}', 'documents', ${lit(path)}, 'document_deleted', '${OWNER}')`;
  const race = async (first, second, end) => { await A.run('begin'); const a = await A.run(first); const p = B.start(second); const w = await waiting(B); await A.run(end); const b = await p; return { a, w, b }; };
  let rc = await race(insBox(vault(20)), insDoc(doc(20), vault(20)), 'commit');
  check(rc.w === 'advisory' && /storage_path_claimed_for_deletion/.test(rc.b) && livePath(doc(20)) === '', `claim in flight → attach WAITED (${rc.w}); claim commits → attach refused`);
  rc = await race(insBox(vault(21)), insDoc(doc(21), vault(21)), 'rollback');
  check(rc.w === 'advisory' && !/ERROR/.test(rc.b) && livePath(doc(21)) === vault(21), 'claim in flight → attach waited; claim ROLLS BACK → attach succeeds');
  rc = await race(insDoc(doc(22), vault(22)), insBox(vault(22)), 'commit');
  check(rc.w === 'advisory' && /storage_path_live/.test(rc.b) && outboxFor(vault(22)).length === 0, 'attach in flight → claim WAITED; attach commits → claim refused');
  rc = await race(insDoc(doc(23), vault(23)), insBox(vault(23)), 'rollback');
  check(rc.w === 'advisory' && !/ERROR/.test(rc.b) && outboxFor(vault(23)).length === 1 && livePath(doc(23)) === '', 'attach in flight → claim waited; attach ROLLS BACK → claim succeeds');
  putObject(vault(24), 100);
  await A.run('begin'); await A.run(insDoc(doc(24), vault(24)));
  const pc = B.start(`select set_config('app.admin', 'on', false); select set_config('app.uid', '${ADMIN}', false); select object_name from public.claim_orphan_storage_objects(72, 100)`);
  const wc = await waiting(B); await A.run('commit'); const claimedNow = await pc;
  check(wc === 'advisory' && !claimedNow.includes(vault(24)) && q(`select count(*) from public.storage_orphan_claims where object_path = ${lit(vault(24))}`) === '0', 'attach in flight → orphan claim WAITED; attach commits → the object is not claimed');
  // the GATE takes the same lock: its authorization and an attach are ordered too
  await O.run(insBox(vault(29)));
  const askGate = (path) => `select removable::text || '/' || coalesce(reason, '') from public.authorize_storage_removal(array[${lit(path)}]::text[])`;
  await A.run('begin'); const ga = await A.run(askGate(vault(29))); const pg1 = B.start(insDoc(doc(29), vault(29))); const wg1 = await waiting(B);
  await O.run(`delete from public.storage_deletion_outbox where object_path = ${lit(vault(29))}`);      // the queue row goes while the gate's transaction is still open
  await A.run('commit'); const gb = await pg1;
  check(/true\//.test(ga) && wg1 === 'advisory' && /storage_path_claimed_for_deletion/.test(gb) && livePath(doc(29)) === '', `gate in flight → attach WAITED (${wg1}); the queue row is deleted meanwhile; gate commits → attach REFUSED by the authorization`);
  await O.run(insBox(vault(31)));
  await A.run('begin'); await A.run(askGate(vault(31))); const pg2 = B.start(insDoc(doc(31), vault(31))); const wg2 = await waiting(B);
  await O.run(`delete from public.storage_deletion_outbox where object_path = ${lit(vault(31))}`);
  await A.run('rollback'); const gb2 = await pg2;
  check(wg2 === 'advisory' && !/ERROR/.test(gb2) && livePath(doc(31)) === vault(31) && !authorized(vault(31)), 'gate in flight → attach waited; the gate ROLLS BACK (nothing was released) → no authorization exists and the attach succeeds');
  await O.run(`alter table public.storage_deletion_outbox disable trigger storage_deletion_outbox_live_guard`); await O.run(insBox(vault(32))); await O.run(`alter table public.storage_deletion_outbox enable trigger storage_deletion_outbox_live_guard`);
  await A.run('begin'); await A.run(`delete from public.storage_deletion_outbox where object_path = ${lit(vault(32))}`); await A.run(insDoc(doc(32), vault(32)));
  const pg3 = B.start(askGate(vault(32))); const wg3 = await waiting(B); await A.run('commit'); const gb3 = await pg3;
  check(wg3 === 'advisory' && /false\/live/.test(gb3) && !authorized(vault(32)), `attach in flight → the GATE waited; attach commits → the gate answers "${gb3.trim()}" and writes no authorization`);
  // unrelated paths do not queue behind each other
  await A.run('begin'); await A.run(insBox(vault(25)));
  const pu = B.start(insDoc(doc(26), vault(26))); const settledFast = await Promise.race([pu.then(() => true), sleep(700).then(() => false)]); await A.run('commit'); await pu;
  check(settledFast === true, 'a different path does not wait (the lock is per path)');
  // isolation
  for (const iso of ['repeatable read', 'serializable']) {
    await A.run(`begin isolation level ${iso}`); const e1 = await A.run(insDoc(doc(27), vault(27))); await A.run('rollback');
    await A.run(`begin isolation level ${iso}`); const e2 = await A.run(insBox(vault(28))); await A.run('rollback');
    await A.run(`begin isolation level ${iso}`); const e3 = await A.run(`update public.documents set title = 'Insurance policy (renamed)' where id = '${doc(21)}'`); const c3 = await A.run('commit');
    check(/storage_path_guard_isolation_unsupported/.test(e1) && /storage_path_guard_isolation_unsupported/.test(e2) && livePath(doc(27)) === '' && outboxFor(vault(28)).length === 0, `${iso}: attach and claim are both REFUSED, nothing written`);
    check(!/ERROR/.test(e3 + c3) && q(`select title from public.documents where id = '${doc(21)}'`) === 'Insurance policy (renamed)', `${iso}: a title-only edit is unaffected`);
  }

  // ══ 6b · THE OWNER GATE READS ITS TARGET ONCE ══
  say('\n── 6b · authorize_owner_purge held between its read and its ownership check: the target returned is the row authorized ──');
  // VERIFICATION-ONLY HOLD: the ownership predicate is wrapped so it waits on an advisory lock. The original is
  // renamed, called unchanged by the wrapper, and renamed back afterwards. Nothing about the routine under test changes.
  const HOLD = 424242;
  check(q(`select count(*) from pg_proc where oid = to_regprocedure('public.is_estate_owner(uuid)')`) === '1', 'precondition: the ownership predicate is_estate_owner(uuid) exists to be held');
  must(psql(`alter function public.is_estate_owner(uuid) rename to is_estate_owner_real;
    create function public.is_estate_owner(p uuid) returns boolean language plpgsql security definer set search_path to 'public' as $fn$
      begin perform pg_advisory_xact_lock_shared(${HOLD}); return public.is_estate_owner_real(p); end $fn$;`), 'hold the ownership check (verification-only)');
  const otherEstatePath = (n) => `estates/${ESTATE2}/vault/${doc(n)}.pdf`;
  const movedTo = (n) => vault(n, 'moved');                 // an unreferenced object in the SAME estate: the only kind of repoint the queue's guard allows
  /** Start the owner gate as the OWNER, hold it INSIDE the ownership check, repoint the row, release, and return what it answered. */
  const heldAuthorize = async (outboxId, repointTo) => {
    await A.run('begin'); await A.run(`select pg_advisory_xact_lock(${HOLD})`);
    await B.run(`select set_config('app.uid', '${OWNER}', false)`); await B.run(`select set_config('app.admin', 'off', false)`); await B.run('set role authenticated');
    const answer = B.start(`select v_bucket || '|' || v_path from public.authorize_owner_purge('${outboxId}')`);
    const w = await waiting(B);
    must(psql(repointSql(outboxId, repointTo)), 'repoint the row while the gate is held');
    const during = q(`select object_path from public.storage_deletion_outbox where id = '${outboxId}'`);
    await A.run('commit'); const out = (await answer).trim(); await B.run('reset role');
    return { w, during, out };
  };
  retire(50, vault(50)); const G1 = itemFor(vault(50)); putObject(movedTo(51)); putObject(otherEstatePath(51));
  check(refused(psql(repointSql(G1.id, otherEstatePath(51))), 'storage_path_estate_mismatch'), 'a repoint at ANOTHER estate\'s path is refused by the queue\'s guard, so the hold below repoints within the estate');
  let held1 = await heldAuthorize(G1.id, movedTo(51));
  check(held1.w === 'advisory' && held1.during === movedTo(51), `the gate was held inside its ownership check (${held1.w}), and the row was repointed at a different path in that hold`);
  check(held1.out === `documents|${vault(50)}` && held1.out !== `documents|${movedTo(51)}`, `★ the target returned is the one read WITH the estate that was authorized — not what the row was changed to afterwards`);
  // what the server then does with that target: gate, remove, record — bound to it
  const G1bound = await purgeAndRecord(drainDeps, { id: G1.id, bucket: 'documents', path: vault(50) });
  check(G1bound.result.kind === 'protected' && G1bound.result.reason === 'not_claimed' && G1bound.record === 'row_repointed' && objectExists(vault(50)) && objectExists(movedTo(51)) && !authorized(movedTo(51)) && rowState(G1.id).startsWith(`${movedTo(51)} | pending | 0 |`),
    `…and acting on that target is still bound to it: its only claim was repointed away, so the gate answers "${G1bound.result.reason}" and nothing is removed; the object the row now names is untouched, never released, and the row is not marked (${G1bound.record})`);
  // MUTANT — the routine as last reviewed: the estate is read, ownership is checked, and the target is read AGAIN by id
  must(psql(`create or replace function public.authorize_owner_purge(p_outbox_id uuid) returns table(v_bucket text, v_path text) language plpgsql security definer set search_path to 'public' as $fn$
    declare v_estate uuid;
    begin
      if auth.uid() is null then raise exception 'auth_required' using errcode = '42501'; end if;
      select o.estate_id into v_estate from public.storage_deletion_outbox o where o.id = p_outbox_id and o.status <> 'purged';
      if not found then raise exception 'outbox_not_found_or_purged' using errcode = 'P0002'; end if;
      if not public.is_estate_owner(v_estate) then raise exception 'not_estate_owner' using errcode = '42501'; end if;
      return query select o.bucket, o.object_path from public.storage_deletion_outbox o where o.id = p_outbox_id;
    end $fn$;`), 'mutant: two reads');
  retire(52, vault(52)); const G2 = itemFor(vault(52)); putObject(movedTo(53));
  const held2 = await heldAuthorize(G2.id, movedTo(53));
  check(held2.w === 'advisory' && held2.out === `documents|${movedTo(53)}`, `MUTANT (target re-read by id after the ownership check): the SAME hold returns the repointed path — one that was never the row authorized. The check above would fail`);
  must(psql(readFileSync(M0070, 'utf8')), 're-apply 0070 (undo the mutant)');
  must(psql(`drop function public.is_estate_owner(uuid); alter function public.is_estate_owner_real(uuid) rename to is_estate_owner;`), 'remove the hold');
  check(q(`select count(*) from pg_proc where proname in ('is_estate_owner', 'is_estate_owner_real')`) === '1' && q(`select md5(prosrc) from pg_proc where oid = 'public.is_estate_owner(uuid)'::regprocedure`) === before.get('is_estate_owner(uuid)'), 'the hold is gone and the ownership predicate is byte-identical to the one this run started with');
  // 403 and 404 are what they were
  retire(54, vault(54)); const G3 = itemFor(vault(54)); retire(55, vault(55)); const G4 = itemFor(vault(55));
  must(psql(`update public.storage_deletion_outbox set status = 'purged', purged_at = now() where id = '${G4.id}';`), 'an already-purged item');
  const errOf = (r) => ((r.stderr || '').split('\n').find((l) => /ERROR/.test(l)) ?? '').replace(/^.*ERROR:\s*/, '');
  const gateAs = (uid, id) => { const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-tA', '-f', '-'], { input: `\\set VERBOSITY verbose\nselect set_config('app.uid', '${uid}', false);\nset role authenticated;\nselect * from public.authorize_owner_purge('${id}');`, encoding: 'utf8' }); return r.status === 0 ? 'ok' : errOf(r); };
  check(gateAs(STRANGER, G3.id) === '42501: not_estate_owner' && gateAs('', G3.id) === '42501: auth_required', `refusals unchanged (→ 403): another signed-in user "${gateAs(STRANGER, G3.id)}", no user "${gateAs('', G3.id)}"`);
  check(gateAs(OWNER, '0b000000-0000-4000-8000-00000000dead') === 'P0002: outbox_not_found_or_purged' && gateAs(OWNER, G4.id) === 'P0002: outbox_not_found_or_purged' && gateAs(STRANGER, '0b000000-0000-4000-8000-00000000dead') === 'P0002: outbox_not_found_or_purged',
    'refusals unchanged (→ 404): an unknown item and an already-purged item are both outbox_not_found_or_purged, and an unknown item says so even to a non-owner, as before');
  const route404 = ownerRoute('0b000000-0000-4000-8000-00000000dead', { status: 404, body: { error: 'outbox_not_found' }, removes: 0 });
  const route403 = ownerRoute(G3.id, { status: 403, body: { error: 'forbidden' }, removes: 0 }, STRANGER);
  const route200 = ownerRoute(G3.id, { status: 200, body: { purged: true, recorded: true }, removes: 1 });
  check(route404.ok && route403.ok && route200.ok && rowState(G3.id).startsWith(`${vault(54)} | purged | 1 |`), `through the real route: 404 ${route404.line} · 403 ${route403.line} · and the owner still succeeds ${route200.line}`);

  // ══ 6c · TWO ESTATES — a queue entry claims only its own estate's files ══
  say('\n── 6c · two estates: a queue entry claims only its own estate\'s files ──');
  must(psql(`delete from public.storage_deletion_outbox;`), 'empty the queue'); remover.calls.length = 0;
  const insRow = (estate, path, as = '') => psql(`${as}insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by) values ('${estate}', 'documents', ${lit(path)}, 'document_deleted', '${OWNER}');`);
  const idOf = (path) => q(`select id from public.storage_deletion_outbox where object_path = ${lit(path)} order by requested_at limit 1`);
  const MISMATCH = 'storage_path_estate_mismatch';
  // (i) new or changed entries
  check(insRow(ESTATE, vault(110)).status === 0 && insRow(ESTATE2, ev2(111)).status === 0 && insRow(ESTATE2, otherEstatePath(112)).status === 0,
    'positive controls: an estate\'s own vault path, and a second estate\'s own vault and claim-evidence paths, are each accepted');
  check(refused(insRow(ESTATE, otherEstatePath(116)), MISMATCH) && refused(insRow(ESTATE, ev2(117)), MISMATCH) && q(`select count(*) from public.storage_deletion_outbox where object_path in (${lit(otherEstatePath(116))}, ${lit(ev2(117))})`) === '0',
    '★ a NEW entry in estate A naming estate B\'s vault file or claim-evidence file is refused; nothing is written');
  const R = idOf(vault(110)), rBefore = rowState(R) + q(`select estate_id from public.storage_deletion_outbox where id = '${R}'`);
  check(refused(psql(repointSql(R, otherEstatePath(116))), MISMATCH) && refused(psql(`update public.storage_deletion_outbox set object_path = ${lit(otherEstatePath(116))} where id = '${R}';`), MISMATCH), '★ a CHANGED path naming another estate is refused — for the service role and for the table owner alike');
  check(refused(psql(`set role service_role; update public.storage_deletion_outbox set estate_id = '${ESTATE2}' where id = '${R}';`), MISMATCH) && refused(psql(`update public.storage_deletion_outbox set estate_id = '${ESTATE2}' where id = '${R}';`), MISMATCH)
     && rowState(R) + q(`select estate_id from public.storage_deletion_outbox where id = '${R}'`) === rBefore, '★ an estate_id-ONLY update that leaves the path naming the old estate is refused; the row is unchanged');
  check(psql(`set role service_role; update public.storage_deletion_outbox set status = 'failed', last_error = 'x' where id = '${R}';`).status === 0, 'positive control: an update that touches neither path nor estate still lands');
  const upper = ESTATE.replace('0e', '0E');
  check(upper !== ESTATE && refused(insRow(ESTATE, `estates/${upper}/vault/${doc(118)}.pdf`), MISMATCH) && refused(insRow(ESTATE, `estates/not-an-id/vault/${doc(118)}.pdf`), MISMATCH) && refused(insRow(ESTATE, `estates/${ESTATE}`), MISMATCH) && refused(insRow(ESTATE, `estates/${ESTATE}x/vault/${doc(118)}.pdf`), MISMATCH),
    'the match is exact: the same id in another case, a malformed id, a key that stops at the id, and an id with a trailing character are each refused');
  check(insRow(ESTATE, `misc/${doc(119)}.pdf`).status === 0, 'a key outside estates/ is not estate-scoped and is not judged by this rule (the liveness rule still applies to it)');
  // the real routines, in the second estate
  putObject(otherEstatePath(120)); must(psql(`insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${doc(120)}', '${ESTATE2}', '${OWNER}', 'insurance', 'Insurance policy', ${lit(otherEstatePath(120))}, 'application/pdf', 1024, false, 'high');`), 'a document in the second estate');
  check(asUser(OWNER, `select public.delete_vault_document('${doc(120)}');`).status === 0 && q(`select estate_id from public.storage_deletion_outbox where object_path = ${lit(otherEstatePath(120))}`) === ESTATE2, 'the real delete_vault_document in the second estate still queues its own path');
  must(psql(`delete from public.storage_deletion_outbox;`), 'empty the queue');

  // (ii) an ALREADY-inconsistent entry: estate A's row, naming estate B's file. Written with the guard off, as a row from before the rule.
  const FB = otherEstatePath(113); putObject(FB);
  must(psql(`alter table public.storage_deletion_outbox disable trigger storage_deletion_outbox_live_guard;
    insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by) values ('${ESTATE}', 'documents', ${lit(FB)}, 'document_replaced', '${OWNER}');
    alter table public.storage_deletion_outbox enable trigger storage_deletion_outbox_live_guard;`), 'seed the inconsistent entry');
  const X = idOf(FB), xFresh = `${FB} | pending | 0 |  | 0 | `;
  check(q(`select estate_id from public.storage_deletion_outbox where id = '${X}'`) === ESTATE && FB.startsWith(`estates/${ESTATE2}/`) && q(`select count(*) from public.storage_deletion_outbox where object_path = ${lit(FB)}`) === '1' && objectExists(FB) && livePath(doc(113)) === '',
    'fixture precondition: ONE queue entry exists for B, it belongs to estate A, B is in storage, and nothing else claims B');
  const xStatus = (await readGuardInstallation(statusClient)).status;
  check(xStatus.outbox_rows_naming_another_estate === 1 && rows(runbookSql('preflight-0070'))[0][6] === '1' && q(`select public.storage_path_claimed_for_deletion(${lit(FB)})`) === 'f',
    'the installation check and the preflight each count that one entry, and it is NOT a claim on B');
  // a fresh OWNER request
  const xRoute = ownerRoute(X, { status: 409, body: { error: 'purge_blocked_estate_mismatch' }, removes: 0 });
  check(xRoute.ok, `★ a fresh owner request through the real route, by the owner of the ENTRY's estate: ${xRoute.line}`);
  check(rowState(X) === xFresh && objectExists(FB) && !authorized(FB) && !remover.calls.includes(FB), `★ zero storage calls for B, no removal authorization for B, no retry charged: ${rowState(X)}`);
  check(gateAs(OWNER, X) === `P0001: ${MISMATCH}` && gateAs(STRANGER, X) === '42501: not_estate_owner', `the owner gate itself: the owner "${gateAs(OWNER, X)}"; a non-owner is still refused FIRST as "${gateAs(STRANGER, X)}"`);
  // a SCHEDULED drain
  const xBatch = await batchRows(), xDrain = await scheduledPurge();
  check(xBatch.length === 0 && JSON.stringify(xDrain) === JSON.stringify(S({ selected: 0, guard: 'not_checked' })) && rowState(X) === xFresh && objectExists(FB) && !authorized(FB) && remover.calls.length === 0,
    `★ a scheduled drain: the entry is not selected — ${JSON.stringify(xDrain)} — zero storage calls, no authorization, no retry charged`);
  const xGate = await gate([FB]);
  const xStale = await drainOutbox(drainDeps, [{ id: X, bucket: 'documents', object_path: FB, attempts: 0 }]);
  check(xGate.ok && xGate.rows[0].removable === false && xGate.rows[0].reason === 'not_claimed' && JSON.stringify(xStale) === JSON.stringify(S({ selected: 1, processed: 1, protected: 1 })) && objectExists(FB) && !authorized(FB) && remover.calls.length === 0
     && q(`select attempts || '/' || protected_count from public.storage_deletion_outbox where id = '${X}'`) === '0/1',
    `★ and a worker still HOLDING the entry from an earlier batch: the gate answers "${xGate.rows?.[0]?.reason}", storage is not called, attempts stay 0 — ${JSON.stringify(xStale)}`);
  // it does not block the rightful estate
  const attachB = psql(`insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${doc(113)}', '${ESTATE2}', '${OWNER}', 'insurance', 'Insurance policy', ${lit(FB)}, 'application/pdf', 1024, false, 'high');`);
  check(attachB.status === 0 && livePath(doc(113)) === FB, 'estate B can still attach its own file: another estate\'s entry is not a claim on it');
  must(psql(`delete from public.documents where id = '${doc(113)}';`), 'detach again');
  // with an INDEPENDENT valid claim, B is removed — once, through its own estate's entry
  check(insRow(ESTATE2, FB).status === 0, 'estate B queues B itself: accepted');
  const Y = q(`select id from public.storage_deletion_outbox where object_path = ${lit(FB)} and estate_id = '${ESTATE2}'`);
  const yDrain = await scheduledPurge();
  check(JSON.stringify(yDrain) === JSON.stringify(S({ selected: 1, processed: 1, removalAttempts: 1, purged: 1 })) && remover.calls.join() === FB && !objectExists(FB) && rowState(Y).startsWith(`${FB} | purged | 1 |`)
     && q(`select status || '/' || attempts from public.storage_deletion_outbox where id = '${X}'`) === 'failed/0',
    `contrast — with its OWN estate's valid claim, B is removed exactly once, through that entry; estate A's entry is never worked: ${JSON.stringify(yDrain)}`);
  // POSITIVE CONTROL: a valid same-estate removal, by owner request and by drain
  retire(114, vault(114)); retire(115, vault(115));
  const sameRoute = ownerRoute(idOf(vault(114)), { status: 200, body: { purged: true, recorded: true }, removes: 1 });
  const sameDrain = await scheduledPurge();
  check(sameRoute.ok && !objectExists(vault(114)) && sameDrain.purged === 1 && !objectExists(vault(115)) && authorized(vault(114)) && authorized(vault(115)),
    `positive control — a same-estate removal still works both ways: owner request ${sameRoute.line}; drain ${JSON.stringify(sameDrain)}`);
  // MUTANT — the estate binding removed from the two readers of the queue
  const FB2 = otherEstatePath(121); putObject(FB2);
  must(psql(`alter table public.storage_deletion_outbox disable trigger storage_deletion_outbox_live_guard;
    insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by) values ('${ESTATE}', 'documents', ${lit(FB2)}, 'document_replaced', '${OWNER}');
    alter table public.storage_deletion_outbox enable trigger storage_deletion_outbox_live_guard;
    create or replace function public.storage_outbox_estate_consistent(p_estate uuid, p_bucket text, p_path text) returns boolean language sql immutable set search_path to 'public' as $fn$ select true $fn$;`), 'mutant: every entry is consistent');
  const mEstate = await scheduledPurge();
  check(mEstate.purged >= 1 && remover.calls.includes(FB2) && !objectExists(FB2) && authorized(FB2),
    `MUTANT (estate binding removed): estate A's entry gets estate B's file REMOVED and permanently authorized by the scheduled drain — the checks above would fail (${JSON.stringify(mEstate)})`);
  must(psql(readFileSync(M0070, 'utf8')), 're-apply 0070 (undo the mutant)');
  check(q(`select public.storage_outbox_estate_consistent('${ESTATE}', 'documents', ${lit(FB)})::text || public.storage_outbox_estate_consistent('${ESTATE2}', 'documents', ${lit(FB)})::text`) === 'falsetrue', 'the rule is back: B is consistent with estate B and with no other');
  must(psql(`delete from public.storage_deletion_outbox;`), 'empty the queue');
  A.end(); B.end(); O.end();

  // ══ 7 · MUTANTS — each protection removed in turn must be caught ══
  say('\n── 7 · mutants (the checks above can fail) ──');
  const reapply = () => { must(psql(readFileSync(M0070, 'utf8')), 're-apply 0070'); must(psql(`create or replace function public.admin_require_gate() returns void language plpgsql security definer set search_path to 'public' as $fn$ begin if coalesce(current_setting('app.admin', true), '') <> 'on' then raise exception 'admin_required' using errcode = '42501'; end if; end $fn$;`), 'gate override'); };
  must(psql(`drop trigger documents_storage_path_guard on public.documents;`), 'mutant 1');
  putObject(vault(30)); must(attachDirect(doc(30), vault(30)), 'doc 30'); putObject(vault(30, 'r1'));
  must(asUser(OWNER, `select public.replace_vault_document('${doc(30)}', ${lit(vault(30, 'r1'))});`), 'replace');
  check(asUser(OWNER, `select public.replace_vault_document('${doc(30)}', ${lit(vault(30))});`).status === 0, 'mutant 1 (attach guard dropped): replacing back is ACCEPTED again — the check in section 2 would fail');
  check((await purgeOne(deps, { bucket: 'documents', path: vault(30) })).kind === 'protected' && objectExists(vault(30)), '   …and even then the gate still refuses to remove the now-live path (second layer holds)');
  reapply();
  must(psql(`drop trigger storage_deletion_outbox_live_guard on public.storage_deletion_outbox;`), 'mutant 2');
  check(psql(`insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by) values ('${ESTATE}', 'documents', ${lit(vault(2, 'r1'))}, 'document_deleted', '${OWNER}');`).status === 0, 'mutant 2 (claim guard dropped): a LIVE path is queued — the check in section 3 would fail');
  reapply();
  must(psql(`create or replace function public.authorize_storage_removal(p_paths text[]) returns table(object_path text, removable boolean, reason text) language sql security definer set search_path to 'public' as $fn$ select p, true, null::text from unnest(p_paths) p $fn$;`), 'mutant 3');
  const calls = remover.calls.length;
  const m3 = await purgeOne(deps, { bucket: 'documents', path: vault(2, 'r1') });
  check(m3.kind === 'purged' && remover.calls.length === calls + 1 && !noLiveFileTouched(), 'mutant 3 (permissive gate): the LIVE path reaches the remover and the invariant check FAILS — as it must');
  reapply();
  // mutant 4 — the gate as first reviewed: it answers from the mutable queue and persists nothing
  must(psql(`create or replace function public.authorize_storage_removal(p_paths text[]) returns table(object_path text, removable boolean, reason text) language plpgsql security definer set search_path to 'public' as $fn$
    declare v_path text; begin
      for v_path in select distinct p from unnest(coalesce(p_paths, '{}'::text[])) as t(p) where p is not null order by p loop
        perform public.storage_path_guard_lock(v_path); object_path := v_path;
        if public.storage_path_is_live(v_path) then removable := false; reason := 'live';
        elsif not public.storage_path_claimed_for_deletion(v_path) then removable := false; reason := 'not_claimed';
        else removable := true; reason := null; end if;
        return next;
      end loop; end $fn$;`), 'mutant 4');
  retire(95, vault(95));
  remover.duringHandoff = (p) => { must(psql(`delete from public.storage_deletion_outbox where object_path = ${lit(p)};`), 'queue row deleted in the gap'); must(attachDirect(doc(195), p), 'attach in the gap'); };
  const m4 = await purgeOne(deps, { bucket: 'documents', path: vault(95) });
  check(m4.kind === 'purged' && livePath(doc(195)) === vault(95) && !objectExists(vault(95)) && !noLiveFileTouched(), 'mutant 4 (gate persists nothing — the reviewed version): the path IS attached in the gap and the now-LIVE file is removed. Finding 1, reproduced; section 2b would fail');
  must(psql(`delete from public.documents where id = '${doc(195)}';`), 'clear the casualty'); reapply();
  // mutant 5 — the attach rule ignores the authorization
  must(psql(`create or replace function public.storage_path_claimed_for_deletion(p_path text) returns boolean language sql security definer volatile set search_path to 'public' as $fn$
    select exists (select 1 from public.storage_deletion_outbox o where o.bucket = 'documents' and o.object_path = p_path) or exists (select 1 from public.storage_orphan_claims c where c.object_path = p_path) $fn$;`), 'mutant 5');
  retire(96, vault(96)); let m5Attached = null;
  remover.duringHandoff = (p) => { must(psql(`delete from public.storage_deletion_outbox where object_path = ${lit(p)};`), 'queue row deleted in the gap'); m5Attached = attachDirect(doc(196), p).status === 0; };
  await purgeOne(deps, { bucket: 'documents', path: vault(96) });
  check(m5Attached === true && authorized(vault(96)) && !noLiveFileTouched(), 'mutant 5 (attach rule ignores the authorization): the authorization is written but not honoured, and a live file is removed — section 2b would fail');
  must(psql(`delete from public.documents where id = '${doc(196)}';`), 'clear the casualty'); reapply();
  // mutant 6 — the authorization can be deleted
  must(psql(`drop trigger storage_removal_authorization_guard on public.storage_removal_authorizations;`), 'mutant 6');
  check(psql(`delete from public.storage_removal_authorizations where path_digest = public.storage_removal_digest('documents', ${lit(vault(96))});`).status === 0 && !authorized(vault(96)), 'mutant 6 (immutability trigger dropped): an authorization CAN be deleted — the immutability check in section 2b would fail');
  check((await readGuardInstallation(statusClient)).ready === false, '   …and the installation check notices: ready false');
  reapply();
  // mutant 7 — the purge record keyed by id alone (what the first version of the queue write did)
  must(psql(`create or replace function public.record_storage_purge_outcome(p_outbox_id uuid, p_bucket text, p_path text, p_outcome text, p_error text default null) returns text language plpgsql security definer set search_path to 'public' as $fn$
    begin
      if p_outcome = 'removed' then update public.storage_deletion_outbox set status = 'purged', purged_at = now(), last_error = null, attempts = attempts + 1 where id = p_outbox_id;
      else update public.storage_deletion_outbox set status = 'failed', last_error = left(coalesce(p_error, 'unknown'), 500), attempts = attempts + 1 where id = p_outbox_id; end if;
      return 'recorded'; end $fn$;`), 'mutant 7');
  retire(97, vault(97)); const A7 = itemFor(vault(97)), B7 = spare(98);
  remover.duringHandoff = () => must(psql(repointSql(A7.id, B7)), 'repoint in the gap');
  const m7 = await purgeAndRecord(drainDeps, A7);
  check(m7.record === 'recorded' && rowState(A7.id).startsWith(`${B7} | purged | 1 |`) && objectExists(B7), `mutant 7 (record keyed by id alone): B's row is reported PURGED while B is still in storage and will never be removed — section 2d would fail (${rowState(A7.id)})`);
  // mutant 8 — a late failure may overwrite a recorded success (same naive routine)
  retire(99, vault(99)); const A8 = itemFor(vault(99));
  await purgeAndRecord(drainDeps, A8); const m8 = await recorder(A8, 'remove_failed', 'late');
  check(m8 === 'recorded' && rowState(A8.id).startsWith(`${vault(99)} | failed | 2 | late`), `mutant 8 (no late-failure guard): a purged row goes BACK to failed — section 2d would fail (${rowState(A8.id)})`);
  reapply();
  // mutant 9 — the batch ordered by age alone
  must(psql(`create or replace function public.select_storage_purge_batch(p_max int default 50, p_max_attempts int default 10) returns table(id uuid, bucket text, object_path text, attempts int) language sql security definer stable set search_path to 'public' as $fn$
    select o.id, o.bucket, o.object_path, o.attempts from public.storage_deletion_outbox o where o.status <> 'purged' and o.attempts < p_max_attempts order by o.requested_at asc limit p_max $fn$;`), 'mutant 9');
  must(psql(`delete from public.storage_deletion_outbox;
    alter table public.storage_deletion_outbox disable trigger storage_deletion_outbox_live_guard;
    insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity)
      select ('0d000000-0000-4000-8000-0000000004' || lpad(g::text, 2, '0'))::uuid, '${ESTATE}', '${OWNER}', 'insurance', 'Insurance policy', 'estates/${ESTATE}/vault/conflict-' || g || '.pdf', 'application/pdf', 1024, false, 'high' from generate_series(1, 3) g;
    insert into storage.objects (bucket_id, name, metadata) select 'documents', 'estates/${ESTATE}/vault/conflict-' || g || '.pdf', '{"size": 1024}' from generate_series(1, 3) g;
    insert into public.storage_deletion_outbox (estate_id, bucket, object_path, reason, requested_by, requested_at)
      select '${ESTATE}', 'documents', 'estates/${ESTATE}/vault/conflict-' || g || '.pdf', 'document_replaced', '${OWNER}', now() - make_interval(days => 30 - g) from generate_series(1, 3) g;
    alter table public.storage_deletion_outbox enable trigger storage_deletion_outbox_live_guard;`), 'three standing conflicts, older than the removable row');
  retire(87, vault(87)); let m9 = null;
  for (let i = 0; i < 4; i++) m9 = await scheduledPurge(3);
  check(m9.protected === 3 && m9.purged === 0 && objectExists(vault(87)), `mutant 9 (batch ordered by age alone): four drains of 3 and the removable row is NEVER reached — section 3c would fail (${JSON.stringify(m9)})`);
  reapply();
  m9 = await scheduledPurge(3); m9 = await scheduledPurge(3);
  check(!objectExists(vault(87)), '   …and with the real ordering restored the same row is purged');
  must(psql(`delete from public.documents where storage_path like '%/conflict-%'; delete from public.storage_deletion_outbox where object_path like '%/conflict-%'; delete from storage.objects where name like '%/conflict-%';`), 'clear the conflicts');
  check((await readGuardInstallation(statusClient)).ready === true, 'after the last mutant is undone the installation check is ready again');


  // ══ 8 · RETIRING THE LEGACY PURGE RECORD (runbook phase 6) ══
  say('\n── 8 · legacy record_purge_result: what it allows, the runbook revoke, and the effective-privilege check ──');
  const legacyCheck = () => Object.fromEntries(rows(runbookSql('retire-legacy-purge-record-check')).map(([item, state]) => [item, state]));
  const LEGACY_AUTH = 'public.record_purge_result(uuid,boolean,text) · effective EXECUTE for authenticated';
  let lc = legacyCheck();
  check(Object.keys(lc).length === 7 && lc[LEGACY_AUTH] === 'yes' && lc['VERDICT · legacy purge record'].startsWith('NOT RETIRED'), `before: the check reports the signed-in grant — ${lc[LEGACY_AUTH]} — and "${lc['VERDICT · legacy purge record']}"`);
  retire(40, vault(40)); const L1 = itemFor(vault(40));
  const legacyCall = (id) => asUser(OWNER, `select public.record_purge_result('${id}', true, null);`);
  check(legacyCall(L1.id).status === 0 && rowState(L1.id).startsWith(`${vault(40)} | purged | 0 |`) && objectExists(vault(40)) && !authorized(vault(40)),
    'positive control — WHY it is retired: a signed-in owner marks an item PURGED with their own token; storage was never called, the object is still there, and the gate never released it');
  must(psql(runbookSql('retire-legacy-purge-record')), 'runbook: retire the legacy purge record');
  lc = legacyCheck();
  check(Object.entries(lc).filter(([k]) => !k.startsWith('VERDICT')).every(([, v]) => v === 'no') && lc['VERDICT · legacy purge record'] === 'RETIRED', `★ after the runbook block every effective privilege reads "no": ${lc['VERDICT · legacy purge record']}`);
  retire(41, vault(41)); const L2 = itemFor(vault(41));
  check(refused(legacyCall(L2.id), 'permission denied') && refused(asUser(OWNER, `select * from public.authorize_purge('${L2.id}');`), 'permission denied') && rowState(L2.id) === `${vault(41)} | pending | 0 |  | 0 | `, '…and it is TRUE of the database: the owner is refused both legacy routines and the item is unchanged');
  const afterRetire = ownerRoute(L2.id, { status: 200, body: { purged: true, recorded: true }, removes: 1 });
  check(afterRetire.ok && rowState(L2.id).startsWith(`${vault(41)} | purged | 1 |`) && !objectExists(vault(41)), `the guarded owner-immediate purge needs neither: ${afterRetire.line}`);
  must(psql(`grant execute on function public.record_purge_result(uuid, boolean, text) to public;`), 'a grant that survives through PUBLIC');
  lc = legacyCheck();
  check(lc[LEGACY_AUTH] === 'yes' && lc['public.record_purge_result(uuid,boolean,text) · granted to PUBLIC'] === 'yes' && lc['VERDICT · legacy purge record'].startsWith('NOT RETIRED') && q(`select count(*) from pg_proc p, aclexplode(p.proacl) a join pg_roles r on r.oid = a.grantee where p.oid = 'public.record_purge_result(uuid,boolean,text)'::regprocedure and r.rolname = 'authenticated'`) === '0',
    '★ the check reports the EFFECTIVE privilege: with no grant to "authenticated" at all, a grant to PUBLIC still shows as yes and the verdict is NOT RETIRED');
  must(psql(runbookSql('retire-legacy-purge-record')), 'runbook: retire again');
  must(psql(readFileSync(join(ROOT, 'db/functions/record_purge_result.sql'), 'utf8')), 're-run the 0039 source file');
  check(legacyCheck()['VERDICT · legacy purge record'].startsWith('NOT RETIRED'), 're-running db/functions/record_purge_result.sql undoes the retirement, as the runbook warns — and the check sees it');
  must(psql(runbookSql('retire-legacy-purge-record')), 'runbook: retire (final state for the wire section)');

  // ══ 9 · THE WIRE — a disposable local PostgREST, the production client, the production decoders ══
  say('\n── 9 · wire format: local PostgREST + @supabase/supabase-js createClient + the library\'s own decoders ──');
  const { createHmac, randomBytes } = await import('node:crypto');
  const http = await import('node:http');
  const { createClient } = await import('@supabase/supabase-js');
  const jwtSecret = randomBytes(48).toString('hex');                 // generated per run; never written, never printed
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const signedFor = (role) => { const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role, exp: Math.floor(Date.now() / 1000) + 900 })}`; return `${body}.${createHmac('sha256', jwtSecret).update(body).digest('base64url')}`; };
  const pgIp = spawnSync('docker', ['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', CONTAINER], { encoding: 'utf8' }).stdout.trim();
  must(spawnSync('docker', ['run', '-d', '--name', PGRST, '-p', '127.0.0.1::3000', '-e', `PGRST_DB_URI=postgres://postgres:verify@${pgIp}:5432/postgres`, '-e', 'PGRST_DB_SCHEMAS=public', '-e', 'PGRST_DB_ANON_ROLE=anon', '-e', `PGRST_JWT_SECRET=${jwtSecret}`, '-e', 'PGRST_SERVER_PORT=3000', PGRST_IMAGE], { encoding: 'utf8' }), 'docker run postgrest');
  const pgrstPort = spawnSync('docker', ['port', PGRST, '3000/tcp'], { encoding: 'utf8' }).stdout.trim().split('\n')[0].split(':').pop();
  const direct = `http://127.0.0.1:${pgrstPort}`;
  const serviceJwt = signedFor('service_role');
  const raw = async (fn, args, token = serviceJwt) => { const r = await fetch(`${direct}/rpc/${fn}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(args) }); return { status: r.status, contentType: r.headers.get('content-type'), body: await r.text() }; };
  let up = null; for (let i = 0; i < 60 && up === null; i++) { try { const r = await raw('storage_removal_guard_status', {}); if (r.status === 200) up = r; } catch { /* not listening yet */ } if (up === null) await sleep(500); }
  check(up !== null, `a disposable PostgREST (${PGRST_IMAGE.split('/').pop()}) is serving this run's database${up === null ? ' — NOT REACHED: ' + spawnSync('docker', ['logs', '--tail', '5', PGRST], { encoding: 'utf8' }).stderr.slice(0, 300) : ''}`);
  if (up === null) throw new Error('PostgREST did not start; the wire format cannot be verified');
  // the hosted platform serves PostgREST under /rest/v1; this local proxy supplies that prefix and nothing else
  const proxy = http.createServer((req, res) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
    const out = http.request({ host: '127.0.0.1', port: Number(pgrstPort), method: req.method, path: (req.url ?? '/').replace(/^\/rest\/v1/, ''), headers: { ...req.headers, host: `127.0.0.1:${pgrstPort}` } }, (r2) => { res.writeHead(r2.statusCode ?? 502, r2.headers); r2.pipe(res); });
    out.on('error', () => { res.writeHead(502); res.end(); }); out.end(Buffer.concat(chunks)); }); });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    // ★ THE PRODUCTION CLIENT, configured exactly as api/claims/[action].ts configures its service-role client
    const sb = createClient(`http://127.0.0.1:${proxy.address().port}`, serviceJwt, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
    const wireRecorder = makePurgeRecorder(sb), wireGate = makeRemovalGate(sb);
    const reload = async () => { must(psql(`notify pgrst, 'reload schema';`), 'reload the schema cache'); await sleep(1500); };
    const show = (r) => `HTTP ${r.status} · ${r.contentType} · body ${r.body.length > 160 ? r.body.slice(0, 160) + '…' : r.body}`;

    // (a) what is on the wire, before any client touches it
    retire(42, vault(42)); const W1 = itemFor(vault(42));
    const recArgs = (item, outcome, path = item.path) => ({ p_outbox_id: item.id, p_bucket: item.bucket, p_path: path, p_outcome: outcome, p_error: null });
    const rawRepointed = await raw('record_storage_purge_outcome', recArgs(W1, 'protected', vault(42) + '.other'));
    const rawRecorded = await raw('record_storage_purge_outcome', recArgs(W1, 'protected'));
    say(`       wire, recorded      → ${show(rawRecorded)}`);
    say(`       wire, row_repointed → ${show(rawRepointed)}`);
    check(rawRecorded.status === 200 && /^application\/json/.test(rawRecorded.contentType ?? '') && rawRecorded.body === '"recorded"', '★ on the wire a recorded outcome is HTTP 200, JSON, and the body is the bare JSON string "recorded"');
    check(rawRepointed.status === 200 && /^application\/json/.test(rawRepointed.contentType ?? '') && rawRepointed.body === '"row_repointed"', '★ on the wire a zero-row outcome is ALSO HTTP 200, with the bare JSON string "row_repointed" — so the status code alone can never mean "recorded"');
    // (b) what the production client hands the decoder
    const viaClient = await sb.rpc('record_storage_purge_outcome', recArgs(W1, 'protected', vault(42) + '.other'));
    say(`       client, row_repointed → ${JSON.stringify({ data: viaClient.data, error: viaClient.error, status: viaClient.status })} (typeof data: ${typeof viaClient.data})`);
    const viaClientOk = await sb.rpc('record_storage_purge_outcome', recArgs(W1, 'protected'));
    say(`       client, recorded      → ${JSON.stringify({ data: viaClientOk.data, error: viaClientOk.error, status: viaClientOk.status })} (typeof data: ${typeof viaClientOk.data})`);
    check(viaClient.data === 'row_repointed' && viaClient.error === null && typeof viaClient.data === 'string' && viaClientOk.data === 'recorded' && viaClientOk.error === null && typeof viaClientOk.data === 'string',
      '★ the production client receives { data: "recorded" | "row_repointed", error: null } — data is a plain string, not an array, not an object');
    // (c) the production decoder over the production client
    check(await wireRecorder(W1, 'protected', null) === 'recorded' && await wireRecorder({ ...W1, path: vault(42) + '.other' }, 'protected', null) === 'row_repointed' && rowState(W1.id) === `${vault(42)} | failed | 0 | ${LIVE_PATH_PROTECTED} | 3 | `,
      `★ makePurgeRecorder over that client decodes them as "recorded" and "row_repointed"; the row carries exactly the three matching records (${rowState(W1.id)})`);
    // (d) the whole path over the wire: gate → scripted remover → record, with the row repointed in the gap
    retire(43, vault(43)); const W2 = itemFor(vault(43)), W2b = spare(44);
    const wireDeps = { gate: wireGate, remove, record: wireRecorder };
    const wOk = await purgeAndRecord(wireDeps, itemFor(vault(42)));
    check(wOk.result.kind === 'purged' && wOk.record === 'recorded' && rowState(W1.id).startsWith(`${vault(42)} | purged | 1 |`) && !objectExists(vault(42)), `over the wire, a synthetic queue item end to end: gate released it, the scripted remover removed it, the record answered "${wOk.record}"`);
    remover.duringHandoff = () => must(psql(repointSql(W2.id, W2b)), 'repoint in the gap');
    const wRep = await purgeAndRecord(wireDeps, W2);
    check(wRep.result.kind === 'purged' && wRep.record === 'row_repointed' && rowState(W2.id) === `${W2b} | pending | 0 |  | 0 | ` && objectExists(W2b), `★ over the wire, A removed while its row is repointed to B: the client receives "${wRep.record}", and B stays pending (${rowState(W2.id).split(' | ').slice(1, 3).join('/')})`);
    // (e) the other routines' shapes, through the same client and decoders
    const { readPurgeBatch: rpb } = await import(join(ROOT, 'lib/storage/guardedRemoval.ts'));
    const wBatch = await rpb(sb, 50, 10), wStatus = await readGuardInstallation(sb), wGate = await wireGate([vault(43), W2b]);
    check(wBatch.ok === true && wBatch.rows.some((r) => r.id === W2.id && r.object_path === W2b && r.attempts === 0 && typeof r.attempts === 'number'), `the batch decodes over the wire (${wBatch.ok ? wBatch.rows.length + ' rows; ids are strings, attempts are numbers' : wBatch.why})`);
    check(wStatus.guard === 'ok' && wStatus.ready === true && wStatus.status.isolation === 'read committed', `the installation check decodes over the wire: ready ${wStatus.ready}, PostgREST's own connection is "${wStatus.status?.isolation}"`);
    check(wGate.ok === true && wGate.rows.length === 2 && wGate.rows.every((r) => typeof r.removable === 'boolean'), 'the gate decodes over the wire: one row per path, removable is a boolean');
    const wDrain = await settlePurgeHalf(async () => drainOutbox(wireDeps, (await rpb(sb, 50, 10)).rows));
    check(wDrain.error === undefined && wDrain.guard === 'ok' && wDrain.unrecorded === 0 && wDrain.purged >= 1 && !objectExists(W2b), `a whole drain over the wire records everything it removes: ${JSON.stringify(wDrain)}`);
    // (f) errors, as the client actually receives them
    retire(45, vault(45)); const W3 = itemFor(vault(45));
    const badWord = await sb.rpc('record_storage_purge_outcome', recArgs(W3, 'purged'));
    check(badWord.data === null && badWord.error?.code === '22023' && await wireRecorder(W3, 'purged', null) === 'error', `an unknown outcome word arrives as an error (HTTP ${badWord.status}, code ${badWord.error?.code}) and decodes to "error"`);
    must(psql(`revoke execute on function public.select_storage_purge_batch(int, int) from service_role; revoke execute on function public.record_storage_purge_outcome(uuid, text, text, text, text) from service_role;`), 'operator pause, as seen over the wire');
    const revoked = await sb.rpc('select_storage_purge_batch', { p_max: 50, p_max_attempts: 10 });
    say(`       client, revoked routine → ${JSON.stringify({ status: revoked.status, code: revoked.error?.code, message: revoked.error?.message })}`);
    const revokedBatch = await rpb(sb, 50, 10);
    check(revoked.error?.code === '42501' && /permission denied for function/i.test(revoked.error?.message ?? '') && revokedBatch.ok === false && revokedBatch.why === 'unavailable' && await wireRecorder(W3, 'protected', null) === 'error',
      `★ a REVOKED routine arrives as code ${revoked.error?.code} "${revoked.error?.message}" — the batch reads it as "unavailable" (a pause) and the recorder as "error"`);
    must(psql(`grant execute on function public.select_storage_purge_batch(int, int) to service_role; grant execute on function public.record_storage_purge_outcome(uuid, text, text, text, text) to service_role;`), 'regrant');
    must(psql(runbookSql('rollback-0070')), 'remove 0070 (for the missing-routine wire shape)'); await reload();
    const missing = await sb.rpc('select_storage_purge_batch', { p_max: 50, p_max_attempts: 10 });
    say(`       client, missing routine → ${JSON.stringify({ status: missing.status, code: missing.error?.code, message: (missing.error?.message ?? '').slice(0, 110) })}`);
    const missingBatch = await rpb(sb, 50, 10), missingGate = await wireGate([vault(45)]), missingStatus = await readGuardInstallation(sb);
    const missingProof = await raw('storage_removal_guard_status', {});
    check(missing.error?.code === 'PGRST202' && missingBatch.ok === false && missingBatch.why === 'unavailable' && missingGate.ok === false && missingGate.why === 'unavailable' && missingStatus.guard === 'unavailable' && await wireRecorder(W3, 'protected', null) === 'error',
      `★ a MISSING routine (0070 not applied) really is PostgREST's ${missing.error?.code}, HTTP ${missing.status}: batch, gate and installation check each read "unavailable"; the recorder reads "error"; nothing is removed`);
    check(missingProof.status === 404 && isGuardedHandlerProof(missingProof) === false && isGuardedHandlerProof(rawRecorded) === false, `…and neither PostgREST's own 404 (${missingProof.status}) nor a 200 JSON string from another endpoint is taken for the guarded HANDLER's answer`);
    must(psql(readFileSync(M0070, 'utf8')), 're-apply 0070'); await reload();
    check(await wireRecorder(W3, 'protected', null) === 'recorded' && (await readGuardInstallation(sb)).ready === true, 'with 0070 back and the cache reloaded the same client records again and the installation check is ready');
    // (g) who may call it, over the wire
    const asAuthenticated = await raw('record_storage_purge_outcome', recArgs(W3, 'removed'), signedFor('authenticated')), asAnon = await raw('record_storage_purge_outcome', recArgs(W3, 'removed'), signedFor('anon'));
    check([asAuthenticated, asAnon].every((r) => r.status >= 400 && /42501/.test(r.body)) && rowState(W3.id).startsWith(`${vault(45)} | failed | 0 |`), `over the wire a signed-in user's token and an anon token are each refused the record routine (HTTP ${asAuthenticated.status} / ${asAnon.status}, 42501); the item is not marked purged`);
  } finally {
    proxy.closeAllConnections?.(); await new Promise((r) => proxy.close(r));
  }
  say(`\n${checks} checks, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error('\n✗ VERIFICATION ERROR —', e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  rm();
}
