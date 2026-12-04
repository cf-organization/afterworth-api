#!/usr/bin/env node
/**
 * 0079 acceptance demonstration — real Postgres, real Supabase Auth (MFA), real Storage, real HTTP.
 *
 * Runs against a LOCAL Supabase stack started with the Supabase CLI in a scratch workdir whose
 * project_id starts with `aw-` (never another project's containers). It rebuilds that database from zero:
 *   reset → client default privileges revoked (see ★ below) → Model C bootstrap → db/migrations 0061…0078
 *   → synthetic people, estate, request, files → a LEGACY receipt via the pre-0079 routine → preflight
 *   → 0079 → preflight → the demonstration.
 * The API's real route modules are served on 127.0.0.1 (scripts/lib/localApiServer.mjs).
 *
 * Every check is tagged with the layers it went through:
 *   [PG]       a routine or table, read or called in Postgres
 *   [STORAGE]  bytes written to / read from the local Storage service
 *   [HTTP]     the API route modules over HTTP, with a real Supabase Auth JWT
 *   [AUTH]     a real GoTrue session (aal1, or aal2 from a real TOTP verification)
 *
 * ★ The local platform grants every new public table to anon/authenticated/service_role by default
 *   privilege. A hosted project's tables carry the bootstrap's explicit grants only, and 0063 pins that
 *   fingerprint, so the defaults are revoked before the bootstrap. Verification environment only.
 *
 * Synthetic only: PDFs whose page reads SYNTHETIC EVIDENCE A / B, example.test people with random
 * passwords that never leave this process, a TOTP secret that never leaves this process. Ids are not
 * printed. Nothing here can name a remote target: loopback is enforced and no URL flag exists.
 *
 * Usage: node --experimental-transform-types --no-warnings --import ./scripts/lib/registerLocalApiHooks.mjs \
 *          scripts/demoEvidenceRevisionLocal.mjs --supabase-workdir <dir>
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLocalApi } from './lib/localApiServer.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const WORKDIR = argv.includes('--supabase-workdir') ? resolve(argv[argv.indexOf('--supabase-workdir') + 1]) : null;
const die = (m) => { console.error(`✗ CANNOT VERIFY — ${m}`); process.exit(2); };
if (!WORKDIR) die('--supabase-workdir is required');

const projectId = (readFileSync(join(WORKDIR, 'supabase/config.toml'), 'utf8').match(/^project_id\s*=\s*"([^"]+)"/m) ?? [])[1];
if (!projectId || !projectId.startsWith('aw-')) die(`project_id must start with "aw-" (got ${projectId ?? 'none'}) — this script only rebuilds its own scratch stack`);
const status = JSON.parse(spawnSync('supabase', ['status', '-o', 'json', '--workdir', WORKDIR], { encoding: 'utf8' }).stdout || '{}');
const API = status.API_URL;
if (!API || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(API)) die(`API_URL is not loopback: ${API}`);
const ANON = status.ANON_KEY, SERVICE = status.SERVICE_ROLE_KEY;
if (!ANON || !SERVICE) die('local keys unavailable from supabase status');
const DB = `supabase_db_${projectId}`;

// ── output ─────────────────────────────────────────────────────────────────────────────────────────
let failed = 0, passed = 0;
const check = (ok, layers, label, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${layers.padEnd(22)} ${label}${detail ? ` — ${detail}` : ''}`);
  if (ok) passed += 1; else failed += 1;
};
const control = (ok, label, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} [control]              ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) die(`positive control failed: ${label} ${detail}`);
};

// ── Postgres (docker exec into THIS project's db container only) ────────────────────────────────────
const sql = (s, what = 'sql') => {
  const r = spawnSync('docker', ['exec', '-i', DB, 'psql', '-U', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-tA', '-f', '-'], { input: s, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) die(`${what}: ${(r.stderr || '').split('\n').slice(0, 4).join(' ')}`);
  return r.stdout.trim();
};
/** A psql session held open in the background (for lock-ordering races). */
const sqlAsync = (s) => new Promise((ok) => {
  const p = spawn('docker', ['exec', '-i', DB, 'psql', '-U', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-tA', '-f', '-']);
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code) => ok({ code, out: out.trim(), err }));
  p.stdin.end(s);
});
const waitFor = async (pred, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (pred()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

// ── synthetic files ────────────────────────────────────────────────────────────────────────────────
function pdf(text) {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let body = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, i) => { offs.push(body.length); body += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}
const sha = (b) => createHash('sha256').update(b).digest('hex');
const A = pdf('SYNTHETIC EVIDENCE A - death certificate (test fixture)');
const B = pdf('SYNTHETIC EVIDENCE B - a DIFFERENT file (test fixture)');
const says = (buf, text) => Buffer.from(buf).toString('latin1').includes(text);

// ── Supabase Auth (real GoTrue) ───────────────────────────────────────────────────────────────────
const authFetch = async (path, { token = ANON, body, method = 'POST' } = {}) => {
  const r = await fetch(`${API}/auth/v1${path}`, { method, headers: { apikey: ANON, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
async function person(label) {
  const email = `${label}.${randomBytes(4).toString('hex')}@example.test`;
  const password = randomBytes(18).toString('base64url');
  const made = await authFetch('/admin/users', { token: SERVICE, body: { email, password, email_confirm: true } });
  if (made.status !== 200) die(`create ${label}: ${made.status}`);
  const s = await authFetch('/token?grant_type=password', { body: { email, password } });
  if (s.status !== 200) die(`sign in ${label}: ${s.status}`);
  return { id: made.json.id, token: s.json.access_token, label };
}
const b32 = (s) => { const al = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '').toUpperCase()) bits += al.indexOf(c).toString(2).padStart(5, '0'); return Buffer.from(bits.match(/.{8}/g).map((x) => parseInt(x, 2))); };
const totp = (secret, t = Date.now()) => {
  const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(Math.floor(t / 30000)));
  const h = createHmac('sha1', b32(secret)).update(ctr).digest(); const o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
};
async function stepUp(p) {
  const f = await authFetch('/factors', { token: p.token, body: { factor_type: 'totp', friendly_name: 'synthetic' } });
  if (f.status !== 200) die(`enrol TOTP: ${f.status}`);
  const secret = f.json.totp.secret;                                    // never printed, never stored
  const c = await authFetch(`/factors/${f.json.id}/challenge`, { token: p.token, body: {} });
  const v = await authFetch(`/factors/${f.json.id}/verify`, { token: p.token, body: { challenge_id: c.json.id, code: totp(secret) } });
  if (v.status !== 200) die(`verify TOTP: ${v.status}`);
  return { ...p, token: v.json.access_token, aal1: p.token };
}
const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

// ── PostgREST and Storage as a person ────────────────────────────────────────────────────────────────
const rpc = async (p, fn, args) => {
  const r = await fetch(`${API}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: ANON, Authorization: `Bearer ${p.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  const j = await r.json().catch(() => null);
  return r.ok ? { ok: true, data: j } : { ok: false, code: j?.code, message: j?.message };
};
const putObject = async (token, bucket, name, bytes, upsert = false) => (await fetch(`${API}/storage/v1/object/${bucket}/${name}`, { method: 'POST', headers: { apikey: ANON, Authorization: `Bearer ${token}`, 'Content-Type': 'application/pdf', 'x-upsert': String(upsert) }, body: bytes })).status;
const getObject = async (token, bucket, name) => { const r = await fetch(`${API}/storage/v1/object/${bucket}/${name}`, { headers: { apikey: ANON, Authorization: `Bearer ${token}` } }); return { status: r.status, bytes: Buffer.from(await r.arrayBuffer()) }; };
const removeObject = async (bucket, name) => (await fetch(`${API}/storage/v1/object/${bucket}`, { method: 'DELETE', headers: { apikey: ANON, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: [name] }) })).status;

// ══ 0 · build the local stack from zero ═══════════════════════════════════════════════════════════
console.log(`LOCAL STACK ${projectId} (${API})`);
if (spawnSync('supabase', ['db', 'reset', '--local', '--workdir', WORKDIR], { stdio: 'ignore' }).status !== 0) die('supabase db reset failed');
sql(`alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated, service_role;
     alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated, service_role;
     alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated, service_role;`, 'default privileges');
const BOOT = join(ROOT, 'db/bootstrap');
const phases = readdirSync(BOOT).filter((f) => /^\d+_.*\.sql$/.test(f)).sort((a, b) => parseInt(a) - parseInt(b));
control(phases.length > 0, 'bootstrap phases found', String(phases.length));
for (const f of phases) sql(readFileSync(join(BOOT, f), 'utf8'), `bootstrap ${f}`);
const migs = readdirSync(join(ROOT, 'db/migrations')).filter((f) => /^\d{4}_.*\.sql$/.test(f)).filter((f) => +f.slice(0, 4) >= 61).sort();
const MIG79 = migs.find((f) => f.startsWith('0079_'));
control(Boolean(MIG79) && migs.some((f) => f.startsWith('0072_')) && migs.some((f) => f.startsWith('0074_')), '0072, 0074 and 0079 present in db/migrations');
for (const f of migs.filter((m) => +m.slice(0, 4) < 79)) sql(readFileSync(join(ROOT, 'db/migrations', f), 'utf8'), `migration ${f}`);
console.log(`  bootstrap ${phases.length} phases, migrations ${migs.filter((m) => +m.slice(0, 4) < 79).map((m) => m.slice(0, 4)).join(' ')} (0079 held back)`);
await new Promise((r) => setTimeout(r, 1500)); // PostgREST schema cache reload

// ── people (real Auth), estate, documents (real Storage) ─────────────────────────────────────────────
const owner = await person('owner'), exec = await person('executor'), exec2 = await person('coexecutor'), stranger = await person('stranger');
let admin = await person('reviewer');
const executorAsAdmin = exec;
const E = '0e000000-0000-4000-8000-0000000000e1';
const docId = (n) => `0e000000-0000-4000-8000-0000000000d${n}`;
// The platform's `documents` bucket (a hosted project has it; the bootstrap does not create buckets).
sql(`insert into storage.buckets (id, name, public) values ('documents', 'documents', false) on conflict (id) do nothing;`, 'documents bucket');
control(sql(`select count(*) from storage.buckets where id = 'death-evidence';`) === '0', 'no evidence bucket before 0079 (0079 creates it)');
sql(`insert into public.estates (id, owner_id, name) values ('${E}', '${owner.id}', 'Local demo estate (synthetic)');
     insert into public.admins (user_id) values ('${admin.id}') on conflict do nothing;
     insert into public.document_type (value, display_name) values ('legal', 'Legal') on conflict do nothing;
     insert into public.document_sensitivity (value, display_name) values ('sealed', 'Sealed') on conflict do nothing;
     insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values
       ('${E}', '${exec.id}', 'executor', 'active', '${owner.id}'), ('${E}', '${exec2.id}', 'executor', 'active', '${owner.id}');`, 'fixture');
const vaultPath = (n, suffix = '') => `estates/${E}/vault/${docId(n)}${suffix}.pdf`;
const DOCS = { 1: A, 2: A, 3: pdf('SYNTHETIC EVIDENCE C - race fixture'), 4: pdf('SYNTHETIC EVIDENCE D - two senders'), 5: pdf('SYNTHETIC LEGACY - sent before 0079'), 6: pdf('SYNTHETIC EVIDENCE F - prepared, never sent') };
for (const [n, bytes] of Object.entries(DOCS)) {
  const st = await putObject(owner.token, 'documents', vaultPath(n), bytes);
  if (st !== 200) die(`owner upload ${n}: ${st}`);
  sql(`insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes)
       values ('${docId(n)}', '${E}', '${owner.id}', 'legal', 'Synthetic document ${n}', ${lit(vaultPath(n))}, 'application/pdf', ${bytes.length});`, `document ${n}`);
}
control(sql(`select count(*) from storage.objects where bucket_id = 'documents' and name like 'estates/${E}/vault/%';`) === '6', 'six Vault objects in real Storage, uploaded with the owner\'s own token');

const c = await rpc(exec, 'initiate_death_verification_case', { p_estate: E });
control(c.ok, 'a request opened by the executor over PostgREST', c.message ?? '');
const CASE = c.data;
admin = await stepUp(admin);
control(claimsOf(admin.token).aal === 'aal2', 'the reviewer holds a real aal2 session (GoTrue TOTP verify)');

// ══ 1 · a legacy receipt, written by the pre-0079 routine, and accepted ═══════════════════════════════
console.log('\n1 · BEFORE 0079: a receipt with no file binding');
const legacy = await rpc(exec, 'attach_death_verification_evidence', { p_case: CASE, p_document: docId(5) });
control(legacy.ok, 'legacy send recorded by the pre-0079 routine');
const legacy2 = await rpc(exec, 'attach_death_verification_evidence', { p_case: CASE, p_document: docId(5) });
control(legacy2.ok && legacy2.data !== legacy.data, 'pre-0079 a repeat made a second receipt (a historical duplicate)');
const accL = await rpc(admin, 'admin_review_death_evidence', { p_evidence: legacy.data, p_outcome: 'reviewed_accepted', p_note: 'synthetic: legacy acceptance' });
control(accL.ok, 'the legacy receipt accepted under the pre-0079 rules');
const legacyBefore = sql(`select row_to_json(e)::text from public.death_verification_evidence e where id = '${legacy.data}';`);
const preflight = () => sql(readFileSync(join(ROOT, 'db/verification/0079_death_evidence_revision_preflight.sql'), 'utf8'), 'preflight');
const pre = preflight().split('\n');
check(pre[0] === 'summary|2|0|2|1|0|1|0', '[PG]', 'preflight before 0079: 2 receipts, 0 bound, 2 unknown-revision, 1 accepted, 1 duplicate pair', pre[0]);

console.log('\n2 · APPLY 0079');
const catalog = () => new Map(sql(`
  select 'fn ' || p.proname || '(' || oidvectortypes(p.proargtypes) || ')' || '=' || md5(p.prosrc || coalesce(p.proacl::text, '') || p.prosecdef::text)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
  union all
  select 'rel ' || c.relname || '=' || md5(coalesce(c.relacl::text, '') || c.relrowsecurity::text ||
         coalesce((select string_agg(a.attname || ':' || a.atttypid::regtype::text, ',' order by a.attnum) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped), ''))
    from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'v')
  union all
  select 'policy ' || c.relname || '.' || p.polname from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public', 'storage')
  union all
  select 'bucket ' || id || '=' || coalesce(public::text, '') from storage.buckets;`).split('\n').map((l) => l.split('=')).map(([k, v]) => [k, v ?? '']));
const before = catalog();
control(before.size > 200 && before.has('fn attach_death_verification_evidence(uuid, uuid)'), 'the catalog snapshot sees the routines it will compare', String(before.size));
sql(readFileSync(join(ROOT, 'db/migrations', MIG79), 'utf8'), MIG79);
const after = catalog();
const changed = [...after].filter(([k, v]) => before.has(k) && before.get(k) !== v).map(([k]) => k).sort();
const added = [...after.keys()].filter((k) => !before.has(k)).sort();
const removed = [...before.keys()].filter((k) => !after.has(k));
check(changed.join(' ') === 'fn admin_review_death_evidence(uuid, text, text) fn attach_death_verification_evidence(uuid, uuid) fn list_death_verification_evidence(uuid) rel death_verification_evidence', '[PG]', 'existing objects changed by 0079: exactly the three routines and the receipt table', changed.join(', '));
check(removed.length === 0, '[PG]', 'nothing removed', removed.join(', '));
check(added.join(' ') === ['bucket death-evidence', 'fn abandon_death_evidence_submission(uuid, text)', 'fn admin_authorize_death_evidence_file(uuid)', 'fn admin_death_evidence_files(uuid)', 'fn begin_death_evidence_submission(uuid, uuid, integer)', 'fn complete_death_evidence_file_open(uuid, text, bigint)', 'fn complete_death_evidence_submission(uuid, text, text, bigint)', 'fn death_evidence_attach_contract()', 'fn death_evidence_current_revision(uuid, uuid)', 'fn death_evidence_file_opens_append_only()', 'fn death_evidence_gate(uuid, uuid)', 'fn death_verification_evidence_binding_guard()', 'rel death_evidence_file_opens', 'rel death_evidence_submissions'].join(' '), '[PG][STORAGE]', 'added: one private bucket, two tables, twelve routines — and no storage policy', added.join(', '));
sql(`notify pgrst, 'reload schema';`);
await new Promise((r) => setTimeout(r, 1500));
const contract = await rpc(exec, 'death_evidence_attach_contract', {});
check(contract.data === 'one_receipt_per_request_revision', '[PG][HTTP:rest][AUTH]', 'contract answered to a signed-in executor', String(contract.data));
check(sql(`select row_to_json(e)::text from public.death_verification_evidence e where id = '${legacy.data}';`).replace(/,"file_version".*$/, '}') === legacyBefore.replace(/}$/, '}'), '[PG]', 'the legacy receipt is byte-identical in every pre-0079 column');
check(sql(`select concat_ws('|', review_status, file_version is null, evidence_object is null) from public.death_verification_evidence where id = '${legacy.data}';`) === 'reviewed_accepted|t|t', '[PG]', 'legacy acceptance kept; revision left UNKNOWN (null), no digest backfilled');
const post = preflight().split('\n');
check(post[0] === 'summary|2|0|2|1|0|1|0', '[PG]', 'preflight after 0079 reports the same history, unchanged', post[0]);
const oldSend = await rpc(exec, 'attach_death_verification_evidence', { p_case: CASE, p_document: docId(1) });
check(!oldSend.ok && oldSend.message === 'client_update_required', '[PG][HTTP:rest][AUTH]', 'the revision-blind send now refuses (an old client)', oldSend.message);
const oldStranger = await rpc(stranger, 'attach_death_verification_evidence', { p_case: CASE, p_document: docId(1) });
check(!oldStranger.ok && oldStranger.message === 'not_authorized', '[PG][HTTP:rest][AUTH]', '…and a stranger still gets the generic refusal first', oldStranger.message);

// ══ the API, served locally from the real route modules ═════════════════════════════════════════════
process.env.SUPABASE_URL = API; process.env.SUPABASE_PUBLISHABLE_KEY = ANON; process.env.SUPABASE_SECRET_KEY = SERVICE;
const api = await startLocalApi({ root: ROOT });
const call = async (p, path, body) => {
  const r = await fetch(`${api.base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(p ? { Authorization: `Bearer ${p.token}` } : {}) }, body: JSON.stringify(body) });
  const bytes = Buffer.from(await r.arrayBuffer());
  let json = null; try { json = JSON.parse(bytes.toString('utf8')); } catch { /* bytes */ }
  return { status: r.status, bytes, json, headers: r.headers };
};
const submit = (p, n, v) => call(p, '/api/vault/grants/submit_death_evidence', { caseId: CASE, documentId: docId(n), fileVersion: v });
const open = (p, ev) => call(p, '/api/claims/view_death_evidence', { evidenceId: ev });
const review = (ev, outcome) => rpc(admin, 'admin_review_death_evidence', { p_evidence: ev, p_outcome: outcome, p_note: 'synthetic' });
const row = (ev) => sql(`select concat_ws('|', review_status, file_version, evidence_sha256) from public.death_verification_evidence where id = '${ev}';`);
const events = (n) => +sql(`select count(*) from public.audit_logs where action = 'death_case.evidence_attached' and metadata->>'document_id' = '${docId(n)}';`);
const copies = (n) => +sql(`select count(*) from storage.objects o join public.death_evidence_submissions s on o.name = format('cases/%s/%s', s.case_id, s.id) where o.bucket_id = 'death-evidence' and s.document_id = '${docId(n)}';`);

// ══ 3 · submit A, open A, accept A ═══════════════════════════════════════════════════════════════════
console.log('\n3 · SUBMIT A, OPEN A AS THE REVIEWER, ACCEPT');
const rev1 = await rpc(exec, 'death_evidence_current_revision', { p_case: CASE, p_document: docId(1) });
check(rev1.data?.file_version === 1 && rev1.data?.evidence_id === null, '[PG][HTTP:rest][AUTH]', 'the executor reads the current revision before sending: v1, not yet sent');
const sA = await submit(exec, 1, 1);
const EA = sA.json?.evidenceId;
check(sA.status === 201 && sA.json?.result === 'recorded', '[HTTP][PG][STORAGE][AUTH]', 'A submitted as revision 1: a new receipt', `${sA.status}`);
check(row(EA) === `received|1|${sha(A)}`, '[PG]', 'the receipt binds revision 1 and A\'s SHA-256');
check(copies(1) === 1, '[PG][STORAGE]', 'one evidence copy exists in the private bucket');
const refusedEarly = await review(EA, 'reviewed_accepted');
check(!refusedEarly.ok && refusedEarly.message === 'evidence_file_not_verified', '[PG][HTTP:rest][AUTH]', 'acceptance is refused before the reviewer has opened the bytes', refusedEarly.message);
const oA = await open(admin, EA);
check(oA.status === 200 && sha(oA.bytes) === sha(A) && says(oA.bytes, 'SYNTHETIC EVIDENCE A'), '[HTTP][STORAGE][PG][AUTH]', 'the reviewer opens A — the exact bytes, verified against the receipt', `${oA.status}`);
check(oA.headers.get('x-evidence-sha256') === sha(A), '[HTTP]', 'the response names the verified digest');
check(row(EA).startsWith('received|'), '[PG]', 'opening is NOT a review: the receipt is still received');
check(sql(`select count(*) from public.audit_logs where action = 'death_case.evidence_file_opened' and target_id = '${EA}';`) === '1', '[PG]', 'the open is audited as its own event');
const acc = await review(EA, 'reviewed_accepted');
check(acc.ok && row(EA).startsWith('reviewed_accepted|1|'), '[PG][HTTP:rest][AUTH]', 'the reviewer accepts A');

// ══ 4 · replace the Vault file with B ══════════════════════════════════════════════════════════════
console.log('\n4 · THE OWNER REPLACES THE VAULT FILE WITH B');
check(await putObject(owner.token, 'documents', vaultPath(1, '-b2'), B) === 200, '[STORAGE][AUTH]', 'the owner uploads B');
const rep = await rpc(owner, 'replace_vault_document', { p_doc_id: docId(1), p_new_storage_path: vaultPath(1, '-b2') });
check(rep.ok && sql(`select file_version from public.documents where id = '${docId(1)}';`) === '2', '[PG][HTTP:rest][AUTH]', 'replace accepted (the owner keeps that ability); the document is now revision 2');
const oA2 = await open(admin, EA);
check(oA2.status === 200 && sha(oA2.bytes) === sha(A) && says(oA2.bytes, 'SYNTHETIC EVIDENCE A') && !says(oA2.bytes, 'EVIDENCE B'), '[HTTP][STORAGE][PG][AUTH]', 'the ORIGINAL receipt still opens A, not B');
check(row(EA).startsWith('reviewed_accepted|1|'), '[PG]', 'and still carries its decision');
const KEYS = 'doc_id,evidence_id,file_version,submitted_at,submitted_by_me,title';
const listed = async () => (await rpc(exec, 'list_death_verification_evidence', { p_case: CASE })).data?.evidence?.find((e) => e.evidence_id === EA);
const hidden = await listed();
check(hidden?.doc_id === null && hidden?.file_version === null && Object.keys(hidden).sort().join(',') === KEYS, '[PG][HTTP:rest][AUTH]', 'without a Vault grant the executor\'s list withholds the document AND its revision (0074 rule), and has no review outcome');
sql(`insert into public.document_sensitivity (value, display_name) values ('medium', 'Medium') on conflict do nothing;
     update public.documents set sensitivity = 'medium' where id = '${docId(1)}';
     insert into public.access_grants (estate_id, grantee_user_id, grantee_role, document_id, visibility_tier, release_condition, status, granted_by_user_id)
     values ('${E}', '${exec.id}', 'beneficiary', '${docId(1)}', 'full_detail', 'immediately', 'active', '${owner.id}');`, 'grant');
const shown = await listed();
check(shown?.doc_id === docId(1) && shown?.file_version === 1 && Object.keys(shown).sort().join(',') === KEYS, '[PG][HTTP:rest][AUTH]', 'with a grant, the list names the document and revision 1 — still no review outcome');

// ══ 5 · submit B ═══════════════════════════════════════════════════════════════════════════════════
console.log('\n5 · SUBMIT B');
const rev2 = await rpc(exec, 'death_evidence_current_revision', { p_case: CASE, p_document: docId(1) });
check(rev2.data?.file_version === 2 && rev2.data?.evidence_id === null, '[PG][HTTP:rest][AUTH]', 'the current revision is 2 and it has not been sent');
const sB = await submit(exec, 1, 2);
const EB = sB.json?.evidenceId;
check(sB.status === 201 && EB && EB !== EA, '[HTTP][PG][STORAGE][AUTH]', 'B is a DIFFERENT receipt', `${sB.status}`);
check(row(EB) === `received|2|${sha(B)}`, '[PG]', 'B\'s receipt: revision 2, B\'s digest, NO review outcome');
const oB = await open(admin, EB);
check(oB.status === 200 && sha(oB.bytes) === sha(B) && says(oB.bytes, 'SYNTHETIC EVIDENCE B'), '[HTTP][STORAGE][PG][AUTH]', 'opening B\'s receipt returns B\'s bytes');
check(row(EB).startsWith('received|'), '[PG]', 'B remains unreviewed after being opened');
check(events(1) === 2, '[PG]', 'two attachment events for the document — one per revision');

// ══ 6 · retries ═══════════════════════════════════════════════════════════════════════════════════
console.log('\n6 · RETRIES');
const retryB = await submit(exec, 1, 2);
check(retryB.status === 200 && retryB.json?.evidenceId === EB, '[HTTP][PG][AUTH]', 'a retry for B returns B\'s receipt');
const lateA = await submit(exec, 1, 1);
check(lateA.status === 200 && lateA.json?.evidenceId === EA, '[HTTP][PG][AUTH]', 'a LATE retry for A, after B exists, returns A\'s receipt — never B\'s');
check(events(1) === 2 && copies(1) === 2, '[PG][STORAGE]', 'retries wrote no event and no copy');
// a send prepared for revision 1 of document 6, which never reached the server before the file changed
check(await putObject(owner.token, 'documents', vaultPath(6, '-b2'), B) === 200 && (await rpc(owner, 'replace_vault_document', { p_doc_id: docId(6), p_new_storage_path: vaultPath(6, '-b2') })).ok, '[PG][STORAGE][AUTH]', '(document 6 replaced before its prepared send arrives)');
const stale = await submit(exec, 6, 1);
check(stale.status === 409 && stale.json?.error === 'evidence_file_changed' && events(6) === 0, '[HTTP][PG][AUTH]', 'a send prepared for A of a document now holding B is REFUSED, nothing attached', `${stale.status} ${stale.json?.error}`);

// ══ 7 · a replacement racing an in-flight submission ═════════════════════════════════════════════════
console.log('\n7 · REPLACEMENT RACING AN IN-FLIGHT SUBMISSION (document 3)');
check(await putObject(owner.token, 'documents', vaultPath(3, '-b2'), B) === 200, '[STORAGE][AUTH]', '(the owner has uploaded the replacement bytes)');
// The owner's replace is IN PROGRESS (row updated, not committed) while the executor's send runs.
const holder = sqlAsync(`begin;
  set local role authenticated;
  select set_config('request.jwt.claims', ${lit(JSON.stringify({ sub: owner.id, role: 'authenticated' }))}, true);
  select public.replace_vault_document('${docId(3)}', ${lit(vaultPath(3, '-b2'))}) is not null;
  select pg_sleep(4);
  commit;`);
control(await waitFor(() => sql(`select count(*) from pg_stat_activity where query like '%pg_sleep(4)%' and state = 'active' and pid <> pg_backend_pid();`) === '1'), 'the replace is held open in its own transaction');
const racing = await submit(exec, 3, 1);
const held = await holder;
control(held.code === 0, 'the replace committed', held.err.slice(0, 120));
check(racing.status === 409 && racing.json?.error === 'evidence_file_changed', '[HTTP][PG][STORAGE][AUTH]', 'the in-flight send for A is REFUSED when the replace commits first — never bound to B', `${racing.status} ${racing.json?.error}`);
check(events(3) === 0 && +sql(`select count(*) from public.death_verification_evidence where document_id = '${docId(3)}';`) === 0, '[PG]', 'no receipt and no event for document 3');
check(copies(3) === 0 && sql(`select refusal from public.death_evidence_submissions where document_id = '${docId(3)}';`) === 'file_changed', '[PG][STORAGE]', 'the copy it made was removed; the attempt records why');

// ══ 8 · two clients submitting the same revision ═══════════════════════════════════════════════════
console.log('\n8 · TWO CLIENTS, SAME REVISION (document 4)');
// Hold inserts into the receipt table, so both sends have copied their bytes and are both waiting to bind.
const gate = sqlAsync(`begin; lock table public.death_verification_evidence in share row exclusive mode; select pg_sleep(4.2); commit;`);
control(await waitFor(() => sql(`select count(*) from pg_stat_activity where query like '%pg_sleep(4.2)%' and state = 'active' and pid <> pg_backend_pid();`) === '1'), 'receipt inserts are held');
const [s1, s2] = await Promise.all([submit(exec, 4, 1), submit(exec2, 4, 1)]);
await gate;
const ids = [s1.json?.evidenceId, s2.json?.evidenceId];
check(ids[0] && ids[0] === ids[1], '[HTTP][PG][STORAGE][AUTH]', 'both senders receive the SAME receipt', `${s1.status}/${s2.status}`);
check([s1.status, s2.status].sort().join(',') === '200,201', '[HTTP]', 'one recorded it (201), the other joined it (200)');
check(+sql(`select count(*) from public.death_verification_evidence where document_id = '${docId(4)}';`) === 1 && events(4) === 1, '[PG]', 'one receipt, one attachment event');
check(sql(`select string_agg(state, ',' order by state) from public.death_evidence_submissions where document_id = '${docId(4)}';`) === 'bound,joined', '[PG]', 'both attempts recorded: one bound, one joined');
check(copies(4) === 1, '[PG][STORAGE]', 'the surplus copy was removed; one copy remains');
const ED = ids[0];

// ══ 9 · who may not ═════════════════════════════════════════════════════════════════════════════════
console.log('\n9 · UNAUTHORIZED CALLERS');
const nS = await submit(stranger, 1, 2);
check(nS.status === 403, '[HTTP][PG][AUTH]', 'a stranger cannot submit', `${nS.status}`);
const nNoAuth = await submit(null, 1, 2);
check(nNoAuth.status === 401, '[HTTP]', 'no token: 401', `${nNoAuth.status}`);
const nExecOpen = await open(executorAsAdmin, EA);
check(nExecOpen.status === 403 && nExecOpen.json?.error === 'admin_required', '[HTTP][PG][AUTH]', 'the executor cannot use the reviewer\'s door', nExecOpen.json?.error);
const nAal1 = await open({ token: admin.aal1 }, EA);
check(nAal1.status === 403 && nAal1.json?.error === 'mfa_required', '[HTTP][PG][AUTH]', 'the reviewer without MFA (aal1) is refused', nAal1.json?.error);
const vaultAsAdmin = await call(admin, '/api/vault/grants/open_file', { documentId: docId(1) });
check(vaultAsAdmin.status === 404, '[HTTP][PG][AUTH]', 'the reviewer gains NO Vault access: open_file on the document is refused', `${vaultAsAdmin.status}`);
const direct = await getObject(admin.token, 'death-evidence', `cases/${CASE}`);
const directExec = await getObject(exec.token, 'documents', vaultPath(1, '-b2'));
const copyName = sql(`select evidence_object from public.death_verification_evidence where id = '${EA}';`);
const directCopy = await getObject(exec.token, 'death-evidence', copyName);
const directCopyAdmin = await getObject(admin.token, 'death-evidence', copyName);
control((await getObject(SERVICE, 'death-evidence', copyName)).status === 200 && (await getObject(owner.token, 'documents', vaultPath(1, '-b2'))).status === 200, 'the same objects ARE readable (service key; the owner) — so the refusals below are policy, not absence');
check(directCopy.status >= 400 && directCopyAdmin.status >= 400 && direct.status >= 400, '[STORAGE][AUTH]', 'no client token can read an evidence copy directly (executor or reviewer)', `${directCopy.status}/${directCopyAdmin.status}`);
check(directExec.status >= 400, '[STORAGE][AUTH]', 'the executor still cannot read the Vault object directly (unchanged)', `${directExec.status}`);
const callService = await rpc(exec, 'complete_death_evidence_submission', { p_submission: CASE, p_evidence_object: 'x', p_sha256: 'x', p_size_bytes: 1 });
check(!callService.ok, '[PG][HTTP:rest][AUTH]', 'a client cannot call an attesting routine', callService.code ?? '');

// ══ 10 · missing or mismatched stored bytes ═══════════════════════════════════════════════════════════
console.log('\n10 · MISSING OR MISMATCHED STORED BYTES');
const bName = sql(`select evidence_object from public.death_verification_evidence where id = '${EB}';`);
check(await removeObject('death-evidence', bName) === 200, '[STORAGE]', '(B\'s stored copy deleted out of band)');
const oMissing = await open(admin, EB);
check(oMissing.status === 409 && oMissing.json?.error === 'evidence_file_missing' && /cannot be accepted/.test(oMissing.json?.reason ?? ''), '[HTTP][STORAGE][PG][AUTH]', 'opening B now refuses with the reason', oMissing.json?.error);
const accMissing = await review(EB, 'reviewed_accepted');
check(!accMissing.ok && accMissing.message === 'evidence_file_not_verified' && row(EB).startsWith('received|'), '[PG][HTTP:rest][AUTH]', 'and B cannot be accepted', accMissing.message);
const dName = sql(`select evidence_object from public.death_verification_evidence where id = '${ED}';`);
check(await putObject(SERVICE, 'death-evidence', dName, pdf('SYNTHETIC TAMPERED BYTES'), true) === 200, '[STORAGE]', '(document 4\'s copy overwritten out of band)');
const oMis = await open(admin, ED);
check(oMis.status === 409 && oMis.json?.error === 'evidence_file_mismatch' && oMis.bytes.length < 400, '[HTTP][STORAGE][PG][AUTH]', 'a mismatched copy is refused and NO bytes are sent', oMis.json?.error);
const accMis = await review(ED, 'reviewed_accepted');
check(!accMis.ok && accMis.message === 'evidence_file_not_verified', '[PG][HTTP:rest][AUTH]', 'and cannot be accepted', accMis.message);
const rejMis = await review(ED, 'reviewed_rejected');
check(rejMis.ok, '[PG][HTTP:rest][AUTH]', 'rejecting it remains possible');
const oLegacy = await open(admin, legacy.data);
check(oLegacy.status === 409 && oLegacy.json?.error === 'evidence_file_unbound', '[HTTP][PG][AUTH]', 'a legacy receipt cannot be opened: which bytes were sent is unknown', oLegacy.json?.error);
const accLegacy2 = await review(legacy2.data, 'reviewed_accepted');
check(!accLegacy2.ok && accLegacy2.message === 'evidence_file_unbound', '[PG][HTTP:rest][AUTH]', 'the unreviewed legacy duplicate cannot be newly accepted', accLegacy2.message);
check(sql(`select review_status from public.death_verification_evidence where id = '${legacy.data}';`) === 'reviewed_accepted', '[PG]', 'the historical acceptance is still there');
const failures = sql(`select string_agg(metadata->>'outcome', ',' order by created_at) from public.audit_logs where action = 'death_case.evidence_file_check_failed';`);
check(failures === 'missing,mismatch', '[PG]', 'each failed check is audited with its outcome', failures);

// ══ 11 · the binding cannot be edited ══════════════════════════════════════════════════════════════
console.log('\n11 · THE BINDING IS IMMUTABLE');
const edit = spawnSync('docker', ['exec', '-i', DB, 'psql', '-U', 'postgres', '-X', '-tA', '-c', `update public.death_verification_evidence set evidence_sha256 = '${sha(B)}' where id = '${EA}';`], { encoding: 'utf8' });
check(/evidence_binding_immutable/.test(edit.stderr), '[PG]', 'even the database owner cannot rebind a receipt', (edit.stderr.match(/ERROR:\s+(\S+)/) ?? [])[1]);
const bind = spawnSync('docker', ['exec', '-i', DB, 'psql', '-U', 'postgres', '-X', '-tA', '-c', `update public.death_verification_evidence set file_version = 1, evidence_object = 'x', evidence_sha256 = '${sha(A)}', evidence_size_bytes = 1, evidence_mime_type = 'application/pdf', submission_id = gen_random_uuid() where id = '${legacy.data}';`], { encoding: 'utf8' });
check(/evidence_binding_immutable/.test(bind.stderr), '[PG]', 'a legacy receipt cannot be bound after the fact');

await api.close();
const asked = [...new Set(globalThis.__awBucketsAsked ?? [])].sort().join(',');
check(asked === 'claims_view_death_evidence,vault_grants_open_file,vault_grants_submit_death_evidence', '[HTTP]', 'the routes asked the rate limiter for their real buckets (limiter stubbed locally)', asked);
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} checks passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
