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
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { startLocalApi } from './lib/localApiServer.mjs';
import { ROOT, claimsOf, die, lit, openLocalStack, pdf, says, sha, waitFor } from './lib/evidenceLocalStack.mjs';

const argv = process.argv.slice(2);
const stack = openLocalStack(argv.includes('--supabase-workdir') ? argv[argv.indexOf('--supabase-workdir') + 1] : null);
const { WORKDIR, projectId, API, ANON, SERVICE, DB, sql, sqlTry, sqlAsync, person, stepUp, rpc, putObject, getObject, removeObject } = stack;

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

const A = pdf('SYNTHETIC EVIDENCE A - death certificate (test fixture)');
const B = pdf('SYNTHETIC EVIDENCE B - a DIFFERENT file (test fixture)');

// ══ 0 · build the local stack from zero ═══════════════════════════════════════════════════════════
console.log(`LOCAL STACK ${projectId} (${API})`);
const built = await stack.buildFromZero({ holdFrom: 79, control });
const MIG79 = basename(built.mig79);
console.log(`  bootstrap ${built.phases} phases, migrations ${built.applied.join(' ')} (0079 held back)`);

// ── people (real Auth), estate, documents (real Storage) ─────────────────────────────────────────────
const owner = await person('owner'), exec = await person('executor'), exec2 = await person('coexecutor'), stranger = await person('stranger');
let admin = await person('reviewer');
let adminB = await person('reviewerb');
const executorAsAdmin = exec;
const E = '0e000000-0000-4000-8000-0000000000e1';
const docId = (n) => `0e000000-0000-4000-8000-0000000000d${n}`;
control(sql(`select count(*) from storage.buckets where id = 'death-evidence';`) === '0', 'no evidence bucket before 0079 (0079 creates it)');
sql(`insert into public.estates (id, owner_id, name) values ('${E}', '${owner.id}', 'Local demo estate (synthetic)');
     insert into public.admins (user_id) values ('${admin.id}'), ('${adminB.id}') on conflict do nothing;
     insert into public.document_type (value, display_name) values ('legal', 'Legal') on conflict do nothing;
     insert into public.document_sensitivity (value, display_name) values ('sealed', 'Sealed') on conflict do nothing;
     insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values
       ('${E}', '${exec.id}', 'executor', 'active', '${owner.id}'), ('${E}', '${exec2.id}', 'executor', 'active', '${owner.id}');`, 'fixture');
const vaultPath = (n, suffix = '') => `estates/${E}/vault/${docId(n)}${suffix}.pdf`;
const DOCS = { 1: A, 2: A, 3: pdf('SYNTHETIC EVIDENCE C - race fixture'), 4: pdf('SYNTHETIC EVIDENCE D - two senders'), 5: pdf('SYNTHETIC LEGACY - sent before 0079'), 6: pdf('SYNTHETIC EVIDENCE F - prepared, never sent'),
  7: pdf('SYNTHETIC EVIDENCE G - concurrent success'), 8: pdf('SYNTHETIC EVIDENCE H - review boundary'), 9: pdf('SYNTHETIC EVIDENCE I - interrupted send') };
for (const [n, bytes] of Object.entries(DOCS)) {
  const st = await putObject(owner.token, 'documents', vaultPath(n), bytes);
  if (st !== 200) die(`owner upload ${n}: ${st}`);
  sql(`insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes)
       values ('${docId(n)}', '${E}', '${owner.id}', 'legal', 'Synthetic document ${n}', ${lit(vaultPath(n))}, 'application/pdf', ${bytes.length});`, `document ${n}`);
}
control(sql(`select count(*) from storage.objects where bucket_id = 'documents' and name like 'estates/${E}/vault/%';`) === '9', 'nine Vault objects in real Storage, uploaded with the owner\'s own token');

const c = await rpc(exec, 'initiate_death_verification_case', { p_estate: E });
control(c.ok, 'a request opened by the executor over PostgREST', c.message ?? '');
const CASE = c.data;
admin = await stepUp(admin);
adminB = await stepUp(adminB);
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

// ── replicas of the HOSTED shapes (synthetic; the hosted cases themselves are never touched) ──────────
//   V: a VERIFIED request whose evidence was accepted before 0079 (the shape of the already-verified cases)
//   R: an OPEN request with legacy receipts, one never reviewed (the shape of an open request with receipts)
const EV = '0e000000-0000-4000-8000-0000000000e3', ER = '0e000000-0000-4000-8000-0000000000e4';
const docV = '0e000000-0000-4000-8000-0000000000a1', docR1 = '0e000000-0000-4000-8000-0000000000a2', docR2 = '0e000000-0000-4000-8000-0000000000a3';
for (const [est, name] of [[EV, 'Replica verified estate (synthetic)'], [ER, 'Replica open-request estate (synthetic)']]) {
  sql(`insert into public.estates (id, owner_id, name) values ('${est}', '${owner.id}', ${lit(name)});
       insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${est}', '${exec.id}', 'executor', 'active', '${owner.id}');`, name);
}
for (const [id, est] of [[docV, EV], [docR1, ER], [docR2, ER]]) {
  const path = `estates/${est}/vault/${id}.pdf`;
  control(await putObject(owner.token, 'documents', path, pdf(`SYNTHETIC REPLICA ${id.slice(-2)}`)) === 200, `replica document ${id.slice(-2)} uploaded`);
  sql(`insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes)
       values ('${id}', '${est}', '${owner.id}', 'legal', 'Replica ${id.slice(-2)}', ${lit(path)}, 'application/pdf', ${pdf(`SYNTHETIC REPLICA ${id.slice(-2)}`).length});`, `replica doc ${id}`);
}
const cV = await rpc(exec, 'initiate_death_verification_case', { p_estate: EV });
const cR = await rpc(exec, 'initiate_death_verification_case', { p_estate: ER });
control(cV.ok && cR.ok, 'replica requests opened');
const CASE_V = cV.data, CASE_R = cR.data;
const recV = await rpc(exec, 'attach_death_verification_evidence', { p_case: CASE_V, p_document: docV });
control(recV.ok && (await rpc(admin, 'admin_review_death_evidence', { p_evidence: recV.data, p_outcome: 'reviewed_accepted', p_note: 'synthetic' })).ok, 'replica V: its evidence accepted under the pre-0079 rules');
const lvl = await rpc(admin, 'admin_set_attained_verification_level', { p_case: CASE_V, p_level: 'enhanced_kyc', p_basis: 'synthetic replica' });
const dec = await rpc(admin, 'admin_decide_death_verification_case', { p_case: CASE_V, p_decision: 'verify', p_note: 'synthetic replica' });
control(lvl.ok && dec.ok && sql(`select status from public.death_verification_cases where id = '${CASE_V}';`) === 'verified', 'replica V: request VERIFIED through the real decision routine', `${lvl.message ?? ''} ${dec.message ?? ''}`);
const recR1 = await rpc(exec, 'attach_death_verification_evidence', { p_case: CASE_R, p_document: docR1 });
const recR2 = await rpc(exec, 'attach_death_verification_evidence', { p_case: CASE_R, p_document: docR2 });
control(recR1.ok && recR2.ok, 'replica R: an open request with two legacy receipts, neither reviewed');
const replicaState = () => sql(`
  select string_agg(t, E'\n' order by t) from (
    select 'case ' || row_to_json(c)::text as t from public.death_verification_cases c where c.estate_id in ('${EV}', '${ER}')
    union all select 'receipt ' || (to_jsonb(e) - array['file_version','evidence_object','evidence_sha256','evidence_size_bytes','evidence_mime_type','submission_id'])::text from public.death_verification_evidence e where e.estate_id in ('${EV}', '${ER}')
    union all select 'lifecycle ' || row_to_json(l)::text from public.estate_lifecycle l where l.estate_id in ('${EV}', '${ER}')
  ) x;`);
const replicaBefore = replicaState();
control(replicaBefore.split('\n').filter((l) => l.startsWith('lifecycle ')).length === 2 && replicaBefore.split('\n').filter((l) => l.startsWith('receipt ')).length === 3, 'the replica snapshot sees both lifecycles and all three receipts');
const preflight = () => sql(readFileSync(join(ROOT, 'db/verification/0079_death_evidence_revision_preflight.sql'), 'utf8'), 'preflight');
const pre = preflight().split('\n');
check(pre[0] === 'summary|5|0|5|2|0|1|0', '[PG]', 'preflight before 0079 (main request + both replicas): 5 receipts, 0 bound, 5 unknown-revision, 2 accepted, 1 duplicate pair', pre[0]);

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
  select 'trigger ' || c.relname || '.' || t.tgname || '=' || t.tgenabled::text from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and not t.tgisinternal
  union all
  select 'bucket ' || id || '=' || coalesce(public::text, '') from storage.buckets;`).split('\n').map((l) => l.split('=')).map(([k, v]) => [k, v ?? '']));
const before = catalog();
control(before.size > 200 && before.has('fn attach_death_verification_evidence(uuid, uuid)'), 'the catalog snapshot sees the routines it will compare', String(before.size));
control([...before.keys()].some((k) => k.startsWith('trigger documents.')), 'the catalog snapshot sees existing triggers (so a new one cannot hide)');
sql(readFileSync(join(ROOT, 'db/migrations', MIG79), 'utf8'), MIG79);
const after = catalog();
const changed = [...after].filter(([k, v]) => before.has(k) && before.get(k) !== v).map(([k]) => k).sort();
const added = [...after.keys()].filter((k) => !before.has(k)).sort();
const removed = [...before.keys()].filter((k) => !after.has(k));
check(changed.join(' ') === 'fn admin_review_death_evidence(uuid, text, text) fn attach_death_verification_evidence(uuid, uuid) fn list_death_verification_evidence(uuid) rel death_verification_evidence', '[PG]', 'existing objects changed by 0079: exactly the three routines and the receipt table', changed.join(', '));
check(removed.length === 0, '[PG]', 'nothing removed', removed.join(', '));
check(added.join(' ') === ['bucket death-evidence', 'fn abandon_death_evidence_submission(uuid, text)', 'fn admin_authorize_death_evidence_file(uuid)', 'fn admin_death_evidence_files(uuid)', 'fn authorize_death_evidence_removal(text[])', 'fn begin_death_evidence_case_purge(uuid, text)', 'fn begin_death_evidence_submission(uuid, uuid, integer)', 'fn claim_death_evidence_orphans(integer, integer)', 'fn complete_death_evidence_file_open(uuid, text, bigint)', 'fn complete_death_evidence_submission(uuid, text, text, bigint)', 'fn death_evidence_attach_contract()', 'fn death_evidence_copies_guard()', 'fn death_evidence_current_revision(uuid, uuid)', 'fn death_evidence_file_opens_append_only()', 'fn death_evidence_gate(uuid, uuid)', 'fn death_evidence_object_lock(text)', 'fn death_evidence_removal_paused()', 'fn death_evidence_verified_by(uuid, uuid)', 'fn death_verification_evidence_binding_guard()', 'fn finish_death_evidence_case_purge(uuid)', 'fn record_death_evidence_removal(text, boolean, text)', 'rel death_evidence_case_purges', 'rel death_evidence_file_opens', 'rel death_evidence_object_removals', 'rel death_evidence_submissions', 'trigger death_evidence_file_opens.death_evidence_file_opens_append_only', 'trigger death_verification_cases.death_verification_cases_copies_guard', 'trigger death_verification_evidence.death_verification_evidence_binding_immutable', 'trigger death_verification_evidence.death_verification_evidence_copies_guard', 'trigger death_verification_evidence.death_verification_evidence_must_bind'].sort().join(' '), '[PG][STORAGE]', 'added: one private bucket, four tables, twenty routines, five triggers (two of them deletion guards on existing tables) — and no storage policy', added.join(', '));
sql(`notify pgrst, 'reload schema';`);
await new Promise((r) => setTimeout(r, 1500));
const contract = await rpc(exec, 'death_evidence_attach_contract', {});
check(contract.data === 'one_receipt_per_request_revision', '[PG][HTTP:rest][AUTH]', 'contract answered to a signed-in executor', String(contract.data));
check(sql(`select row_to_json(e)::text from public.death_verification_evidence e where id = '${legacy.data}';`).replace(/,"file_version".*$/, '}') === legacyBefore.replace(/}$/, '}'), '[PG]', 'the legacy receipt is byte-identical in every pre-0079 column');
check(sql(`select concat_ws('|', review_status, file_version is null, evidence_object is null) from public.death_verification_evidence where id = '${legacy.data}';`) === 'reviewed_accepted|t|t', '[PG]', 'legacy acceptance kept; revision left UNKNOWN (null), no digest backfilled');
const post = preflight().split('\n');
check(post[0] === 'summary|5|0|5|2|0|1|0', '[PG]', 'preflight after 0079 reports the same history, unchanged', post[0]);
const oldSend = await rpc(exec, 'attach_death_verification_evidence', { p_case: CASE, p_document: docId(1) });
check(!oldSend.ok && oldSend.message === 'client_update_required', '[PG][HTTP:rest][AUTH]', 'the revision-blind send now refuses (an old client)', oldSend.message);
const oldStranger = await rpc(stranger, 'attach_death_verification_evidence', { p_case: CASE, p_document: docId(1) });
check(!oldStranger.ok && oldStranger.message === 'not_authorized', '[PG][HTTP:rest][AUTH]', '…and a stranger still gets the generic refusal first', oldStranger.message);

console.log('\n2b · THE HOSTED SHAPES, REPLICATED: what 0079 does to a verified request and to an open one with legacy receipts');
check(replicaState() === replicaBefore, '[PG]', 'applying 0079 changes NOTHING on either replica: case rows, lifecycle rows and every pre-0079 receipt column are byte-identical');
check(sql(`select string_agg(review_status, ',' order by review_status) from public.death_verification_evidence where estate_id in ('${EV}', '${ER}') and file_version is null;`) === 'received,received,reviewed_accepted', '[PG]', 'the verified request keeps its accepted evidence; the open one keeps two unreviewed receipts, revision unknown');
const vList = await rpc(exec, 'list_death_verification_evidence', { p_case: CASE_V });
check(vList.ok && vList.data?.case_state === 'verified' && vList.data?.evidence?.length === 1, '[PG][HTTP:rest][AUTH]', 'the verified request still lists its evidence to the executor');
const rAcc = await rpc(admin, 'admin_review_death_evidence', { p_evidence: recR1.data, p_outcome: 'reviewed_accepted', p_note: 'synthetic' });
check(!rAcc.ok && rAcc.message === 'evidence_file_unbound', '[PG][HTTP:rest][AUTH]', 'on the open replica, a legacy receipt can no longer be ACCEPTED (which bytes were sent is unknown)', rAcc.message);
const rRej = await rpc(admin, 'admin_review_death_evidence', { p_evidence: recR1.data, p_outcome: 'reviewed_rejected', p_note: 'synthetic: superseded' });
check(rRej.ok && sql(`select review_status from public.death_verification_evidence where id = '${recR1.data}';`) === 'reviewed_rejected', '[PG][HTTP:rest][AUTH]', 'but it can still be REJECTED — the binding guard lets a decision through on a legacy row');
const vDecideAgain = await rpc(admin, 'admin_decide_death_verification_case', { p_case: CASE_V, p_decision: 'verify', p_note: 'synthetic replay' });
check(vDecideAgain.ok && vDecideAgain.data === 'verified', '[PG][HTTP:rest][AUTH]', 'the verified request\'s decision replays unchanged (0079 does not touch the decision routine)');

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
check(copies(3) === 1 && sql(`select concat_ws('|', state, refusal) from public.death_evidence_submissions where document_id = '${docId(3)}';`) === 'refused|file_changed', '[PG][STORAGE]', 'the copy it made is KEPT, unbound, for the gated sweep (a send never removes); the attempt is closed and records why');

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
check(copies(4) === 2, '[PG][STORAGE]', 'the surplus copy is KEPT, unbound, for the gated sweep (a send never removes); two copies, one bound');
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

// ══ 12 · the acceptance boundary ═══════════════════════════════════════════════════════════════════
console.log('\n12 · THE ACCEPTANCE BOUNDARY (document 8): whose open counts, and when');
const s8 = await submit(exec, 8, 1);
const E8 = s8.json?.evidenceId;
control(s8.status === 201 && E8, 'document 8 submitted');
const reviewAs = (p, ev, outcome) => rpc(p, 'admin_review_death_evidence', { p_evidence: ev, p_outcome: outcome, p_note: 'synthetic' });
const factsFor = async (p, ev) => (await rpc(p, 'admin_death_evidence_files', { p_case: CASE })).data?.find((f) => f.evidence_id === ev);
check((await open(admin, E8)).status === 200, '[HTTP][STORAGE][PG][AUTH]', 'reviewer A opens document 8: verified');
const bOnA = await reviewAs(adminB, E8, 'reviewed_accepted');
check(!bOnA.ok && bOnA.message === 'evidence_file_not_verified' && row(E8).startsWith('received|'), '[PG][HTTP:rest][AUTH]', 'reviewer B CANNOT accept on reviewer A\'s open', bOnA.message);
check((await factsFor(admin, E8))?.opened_verified_by_me === true && (await factsFor(adminB, E8))?.opened_verified_by_me === false, '[PG][HTTP:rest][AUTH]', 'the case screen\'s facts say so, per reviewer (A: yes, B: no)');
const name8 = sql(`select evidence_object from public.death_verification_evidence where id = '${E8}';`);
const orig8 = (await getObject(SERVICE, 'death-evidence', name8)).bytes;
control(sha(orig8) === sha(DOCS[8]), 'the stored copy holds document 8\'s bytes before the integrity failure is staged');
check(await putObject(SERVICE, 'death-evidence', name8, pdf('SYNTHETIC TAMPERED H'), true) === 200, '[STORAGE]', '(the stored copy is overwritten out of band)');
const failB = await open(adminB, E8);
check(failB.status === 409 && failB.json?.error === 'evidence_file_mismatch', '[HTTP][STORAGE][PG][AUTH]', 'a later check FAILS (reviewer B opens: mismatch)', failB.json?.error);
check(await putObject(SERVICE, 'death-evidence', name8, orig8, true) === 200 && sha((await getObject(SERVICE, 'death-evidence', name8)).bytes) === sha(DOCS[8]), '[STORAGE]', '(the original bytes are put back — the copy is intact again)');
const aStale = await reviewAs(admin, E8, 'reviewed_accepted');
check(!aStale.ok && aStale.message === 'evidence_file_not_verified', '[PG][HTTP:rest][AUTH]', 'reviewer A\'s open from BEFORE the failed check no longer counts, even though the bytes are intact now', aStale.message);
check((await factsFor(admin, E8))?.opened_verified_by_me === false, '[PG][HTTP:rest][AUTH]', 'and the case screen\'s facts withdraw it for A');
check((await open(adminB, E8)).status === 200, '[HTTP][STORAGE][PG][AUTH]', 'reviewer B reopens successfully');
const aOnB = await reviewAs(admin, E8, 'reviewed_accepted');
check(!aOnB.ok && aOnB.message === 'evidence_file_not_verified', '[PG][HTTP:rest][AUTH]', 'B\'s successful reopen does not count for A either', aOnB.message);
check((await open(admin, E8)).status === 200, '[HTTP][STORAGE][PG][AUTH]', 'reviewer A — the deciding reviewer — reopens THIS receipt successfully');
const aOk = await reviewAs(admin, E8, 'reviewed_accepted');
check(aOk.ok && sql(`select concat_ws('|', review_status, reviewed_by = '${admin.id}') from public.death_verification_evidence where id = '${E8}';`) === 'reviewed_accepted|t', '[PG][HTTP:rest][AUTH]', 'only now does A\'s acceptance go through');
const decided8 = sql(`select concat_ws('|', review_status, reviewed_by, reviewed_at, review_note) from public.death_verification_evidence where id = '${E8}';`);
check(await putObject(SERVICE, 'death-evidence', name8, pdf('SYNTHETIC TAMPERED H2'), true) === 200 && (await open(adminB, E8)).status === 409, '[HTTP][STORAGE][PG][AUTH]', '(after the decision, the copy is tampered again and a check fails)');
check(sql(`select concat_ws('|', review_status, reviewed_by, reviewed_at, review_note) from public.death_verification_evidence where id = '${E8}';`) === decided8, '[PG]', 'a failed check AFTER a decision does not rewrite it');
const bRewrite = await reviewAs(adminB, E8, 'reviewed_rejected');
check(!bRewrite.ok && bRewrite.message === 'evidence_already_reviewed', '[PG][HTTP:rest][AUTH]', 'nor can another reviewer overturn it', bRewrite.message);
const aReplay = await reviewAs(admin, E8, 'reviewed_accepted');
check(aReplay.ok && sql(`select concat_ws('|', review_status, reviewed_by, reviewed_at, review_note) from public.death_verification_evidence where id = '${E8}';`) === decided8
      && sql(`select count(*) from public.audit_logs where action = 'death_case.evidence_reviewed' and target_id = '${E8}';`) === '1', '[PG][HTTP:rest][AUTH]', 'a replay of the same decision re-stamps nothing and writes no second audit event');
check(row(EA).startsWith('reviewed_accepted|1|'), '[PG]', 'A\'s earlier decision (document 1) is untouched by all of this');
check(await putObject(SERVICE, 'death-evidence', name8, orig8, true) === 200, '[STORAGE]', '(document 8\'s copy restored for the sections below)');

// ══ 13 · the legacy path ═══════════════════════════════════════════════════════════════════════════
console.log('\n13 · LEGACY RECEIPTS → THE CURRENT REVISION IS SENT AS NEW EVIDENCE (document 5)');
const legacyRows = () => sql(`select string_agg(row_to_json(e)::text, E'\\n' order by id) from public.death_verification_evidence e where document_id = '${docId(5)}' and file_version is null;`);
const legacyBefore13 = legacyRows();
control(legacyBefore13.split('\n').length === 2, 'two unbound (pre-0079) receipts exist for document 5: one accepted, one never reviewed');
sql(`insert into public.document_sensitivity (value, display_name) values ('medium', 'Medium') on conflict do nothing;
     update public.documents set sensitivity = 'medium' where id = '${docId(5)}';
     insert into public.access_grants (estate_id, grantee_user_id, grantee_role, document_id, visibility_tier, release_condition, status, granted_by_user_id)
     values ('${E}', '${exec.id}', 'beneficiary', '${docId(5)}', 'full_detail', 'immediately', 'active', '${owner.id}');`, 'grant 5');
const items5 = async () => ((await rpc(exec, 'list_death_verification_evidence', { p_case: CASE })).data?.evidence ?? []).filter((e) => e.doc_id === docId(5));
const l5 = await items5();
check(l5.length === 2 && l5.every((e) => e.file_version === null), '[PG][HTTP:rest][AUTH]', 'the executor\'s list still shows both old receipts for the document, revision unknown');
const r5 = await rpc(exec, 'death_evidence_current_revision', { p_case: CASE, p_document: docId(5) });
check(r5.data?.file_version === 1 && r5.data?.evidence_id === null, '[PG][HTTP:rest][AUTH]', 'the current revision has NO receipt: an unbound receipt is not a receipt for any revision');
const s5 = await submit(exec, 5, 1);
const E5 = s5.json?.evidenceId;
check(s5.status === 201 && s5.json?.result === 'recorded' && row(E5) === `received|1|${sha(DOCS[5])}`, '[HTTP][PG][STORAGE][AUTH]', 'the executor sends it: a NEW bound receipt for revision 1, with its bytes', `${s5.status}`);
const l5b = await items5();
check(l5b.length === 3 && l5b.filter((e) => e.file_version === 1).length === 1 && l5b.filter((e) => e.file_version === null).length === 2, '[PG][HTTP:rest][AUTH]', 'listed side by side: the two old receipts and the new one');
check(legacyRows() === legacyBefore13, '[PG]', 'the old receipts are byte-identical — nobody rejected, edited or rebound them to proceed');
const f5 = ((await rpc(admin, 'admin_death_evidence_files', { p_case: CASE })).data ?? []).filter((f) => [legacy.data, legacy2.data, E5].includes(f.evidence_id));
check(f5.length === 3 && f5.filter((f) => !f.bound && f.file_version === null).length === 2 && f5.some((f) => f.evidence_id === E5 && f.bound && f.file_version === 1), '[PG][HTTP:rest][AUTH]', 'the reviewer can tell them apart: two unbound, one bound to revision 1');
const o5 = await open(admin, E5);
check(o5.status === 200 && says(o5.bytes, 'SYNTHETIC LEGACY'), '[HTTP][STORAGE][PG][AUTH]', 'the new receipt opens the document\'s bytes');
check((await review(E5, 'reviewed_accepted')).ok && row(E5).startsWith('reviewed_accepted|'), '[PG][HTTP:rest][AUTH]', 'and can be accepted');
check(sql(`select string_agg(review_status, ',' order by review_status) from public.death_verification_evidence where document_id = '${docId(5)}' and file_version is null;`) === 'received,reviewed_accepted', '[PG]', 'the never-reviewed legacy duplicate is still just "received" — it did not have to be rejected');

// ══ 14 · the storage lifecycle ══════════════════════════════════════════════════════════════════════
console.log('\n14 · STORAGE LIFECYCLE: an interrupted send, the orphan sweep, pauses, and deleting a case');
const E2 = '0e000000-0000-4000-8000-0000000000e2';
const docP = (n) => `0e000000-0000-4000-8000-0000000000f${n}`;
sql(`insert into public.estates (id, owner_id, name) values ('${E2}', '${owner.id}', 'Second demo estate (synthetic)');
     insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${E2}', '${exec.id}', 'executor', 'active', '${owner.id}');`, 'second estate');
for (const n of [1, 2]) {
  const path = `estates/${E2}/vault/${docP(n)}.pdf`;
  control(await putObject(owner.token, 'documents', path, pdf(`SYNTHETIC CASE P - document ${n}`)) === 200, `second estate document ${n} uploaded`);
  sql(`insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes)
       values ('${docP(n)}', '${E2}', '${owner.id}', 'legal', 'Case P document ${n}', ${lit(path)}, 'application/pdf', ${pdf(`SYNTHETIC CASE P - document ${n}`).length});`, `case P document ${n}`);
}
const cP = await rpc(exec, 'initiate_death_verification_case', { p_estate: E2 });
control(cP.ok, 'a second request (case P) opened on the second estate', cP.message ?? '');
const CASE_P = cP.data;
const objectsUnder = (c) => +sql(`select count(*) from storage.objects where bucket_id = 'death-evidence' and name like 'cases/${c}/%';`);
// Case P first gets ONLY an interrupted copy: no receipt exists, so only the CASE-level guard can stop its deletion.
const killedP = await interruptedSend(CASE_P, docP(2));
control(killedP.code === 137 && objectsUnder(CASE_P) === 1 && sql(`select count(*) from public.death_verification_evidence where case_id = '${CASE_P}';`) === '0', 'case P holds one interrupted copy and no receipt at all');
const delUnbound = sqlTry(`delete from public.death_verification_cases where id = '${CASE_P}';`);
check(!delUnbound.ok && delUnbound.error === 'evidence_copies_remain', '[PG]', 'a case whose only copy is UNBOUND (no receipt points at it) still cannot be deleted', delUnbound.error);
const sP1 = await call(exec, '/api/vault/grants/submit_death_evidence', { caseId: CASE_P, documentId: docP(1), fileVersion: 1 });
control(sP1.status === 201, 'case P: one bound copy');
const EP1 = sP1.json?.evidenceId;

/** The REAL route, in a child process that dies right before it would bind the copy. */
async function interruptedSend(caseId, documentId) {
  const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(ROOT, 'scripts/lib/registerLocalApiHooks.mjs'), join(ROOT, 'scripts/lib/localApiChild.mjs')],
    { env: { ...process.env, AW_API_ROOT: ROOT, AW_LOCAL_FAULT: 'exit_before:complete_death_evidence_submission' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((r) => child.on('exit', (code, sig) => r(code ?? sig)));
  const base = await new Promise((ok, no) => { let out = ''; child.stdout.on('data', (d) => { out += d; const m = out.match(/READY (\S+)/); if (m) ok(m[1]); }); setTimeout(() => no(new Error('child did not start')), 20000); });
  let answer = 'answered';
  try {
    await fetch(`${base}/api/vault/grants/submit_death_evidence`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${exec.token}` }, body: JSON.stringify({ caseId, documentId, fileVersion: 1 }) });
  } catch { answer = 'no answer'; }
  return { answer, code: await exited, fault: /FAULT: process exits before complete_death_evidence_submission/.test(err) };
}
const killed = await interruptedSend(CASE, docId(9));
check(killed.answer === 'no answer' && killed.code === 137 && killed.fault, '[HTTP]', 'the API process DIES after writing the copy and before binding it; the client gets no answer', `${killed.answer}, exit ${killed.code}`);
const orphanSub = sql(`select id from public.death_evidence_submissions where document_id = '${docId(9)}';`);
const ORPHAN = `cases/${CASE}/${orphanSub}`;
const exists = (name) => sql(`select count(*) from storage.objects where bucket_id = 'death-evidence' and name = ${lit(name)};`) === '1';
check(exists(ORPHAN) && sql(`select state from public.death_evidence_submissions where id = '${orphanSub}';`) === 'pending' && +sql(`select count(*) from public.death_verification_evidence where document_id = '${docId(9)}';`) === 0, '[PG][STORAGE]', 'left behind: the copy in storage, an attempt still pending, and NO receipt');

const sweep = (p, grace) => call(p, '/api/claims/sweep_death_evidence_orphans', { graceMinutes: grace });
const nExecSweep = await sweep(exec, 0);
check(nExecSweep.status === 403, '[HTTP][PG][AUTH]', 'the executor cannot sweep', `${nExecSweep.status} ${nExecSweep.json?.error}`);
const fresh = await sweep(admin, 0);
check(fresh.status === 200 && fresh.json?.claimed === 2 && fresh.json?.removed === 2 && copies(3) === 0 && copies(4) === 1, '[HTTP][PG][STORAGE][AUTH]', 'the sweep removes, through the gate, exactly the two copies the sends of sections 7 and 8 left behind', JSON.stringify(fresh.json));
check(sql(`select string_agg(concat_ws(':', r.reason, r.status, s.state), ',' order by s.state) from public.death_evidence_object_removals r join public.death_evidence_submissions s on r.submission_id = s.id where s.document_id in ('${docId(3)}', '${docId(4)}');`) === 'abandoned_copy:removed:joined,abandoned_copy:removed:refused', '[PG]', '…each recorded as an abandoned copy of a closed attempt (one joined, one refused)');
check(exists(ORPHAN), '[HTTP][PG][STORAGE][AUTH]', 'an attempt that has not expired is NOT an orphan — it may still complete — and is left alone');
// Ten minutes pass for the interrupted attempt only (its expiry is moved, nothing else).
sql(`update public.death_evidence_submissions set expires_at = clock_timestamp() - interval '1 minute' where id = '${orphanSub}';`);
const boundCopies = () => sql(`select count(*) from public.death_verification_evidence e join storage.objects o on o.bucket_id = 'death-evidence' and o.name = e.evidence_object;`);
const boundBefore = boundCopies();
// A CONCURRENT SUCCESSFUL submission: document 7's send has written its copy and is waiting to bind.
// NO KEY UPDATE: lets begin's foreign-key check (KEY SHARE) through, stops complete's FOR UPDATE.
const hold7 = sqlAsync(`begin; select 1 from public.documents where id = '${docId(7)}' for no key update; select pg_sleep(60.1); commit;`);   // released below by cancelling it
control(await waitFor(() => sql(`select count(*) from pg_stat_activity where query like '%pg_sleep(60.1)%' and state = 'active' and pid <> pg_backend_pid();`) === '1'), 'document 7\'s row is held, so its send will pause inside the bind');
const send7 = submit(exec, 7, 1);
const inBind7 = await waitFor(() => sql(`select count(*) from storage.objects o join public.death_evidence_submissions s on o.name = format('cases/%s/%s', s.case_id, s.id) where o.bucket_id = 'death-evidence' and s.document_id = '${docId(7)}' and s.state = 'pending';`) === '1', 10000);
if (!inBind7) { const r = await send7; control(false, 'document 7: copy written, attempt pending, bind in progress', `send answered ${r.status} ${r.json?.error ?? r.json?.result ?? ''}; attempts: ${sql(`select coalesce(string_agg(concat_ws(':', state, refusal), ','), 'none') from public.death_evidence_submissions where document_id = '${docId(7)}';`)}`); }
control(inBind7, 'document 7: copy written, attempt pending, bind in progress');
const stray = `cases/${CASE}/0e000000-0000-4000-8000-00000000ffff`;
check(await putObject(SERVICE, 'death-evidence', stray, pdf('SYNTHETIC STRAY')) === 200, '[STORAGE]', '(a stray object with no attempt at all is written to the bucket)');
const swept = await sweep(admin, 0);
check(swept.status === 200 && swept.json?.claimed === 2 && swept.json?.removed === 2, '[HTTP][PG][STORAGE][AUTH]', 'the sweep claims and removes exactly two: the interrupted copy and the stray', JSON.stringify(swept.json));
check(!exists(ORPHAN) && !exists(stray), '[STORAGE]', 'both are gone from storage');
check(sql(`select string_agg(concat_ws(':', reason, status), ',' order by reason) from public.death_evidence_object_removals where evidence_object in (${lit(ORPHAN)}, ${lit(stray)});`) === 'unfinished_submission:removed,unreferenced:removed', '[PG]', 'each is recorded with why it was an orphan, and that it was removed');
control(sql(`select count(*) from public.death_evidence_submissions where document_id = '${docId(7)}' and state = 'pending';`) === '1', 'document 7 was still mid-bind during the sweep');
sql(`select pg_cancel_backend(pid) from pg_stat_activity where query like '%pg_sleep(60.1)%' and state = 'active' and pid <> pg_backend_pid();`);
await hold7;
const r7 = await send7;
const E7 = r7.json?.evidenceId;
check(r7.status === 201 && r7.json?.result === 'recorded', '[HTTP][PG][STORAGE][AUTH]', 'the concurrent send of document 7 completes after the sweep: bound', `${r7.status}`);
const o7 = await open(admin, E7);
check(o7.status === 200 && says(o7.bytes, 'SYNTHETIC EVIDENCE G'), '[HTTP][STORAGE][PG][AUTH]', 'and its copy opens, verified — the sweep did not touch it');
check(+boundCopies() === +boundBefore + 1, '[PG][STORAGE]', 'every bound copy that existed before the sweep still exists', `${boundBefore} → ${boundCopies()}`);
const late = await rpc({ token: SERVICE }, 'complete_death_evidence_submission', { p_submission: orphanSub, p_evidence_object: ORPHAN, p_sha256: sha(DOCS[9]), p_size_bytes: DOCS[9].length });
check(late.ok && late.data?.[0]?.outcome === 'invalid' && sql(`select concat_ws('|', state, refusal) from public.death_evidence_submissions where id = '${orphanSub}';`) === 'expired|unfinished', '[PG][HTTP:rest]', 'the swept attempt is closed: a late bind of it is refused');
const again = await sweep(admin, 0);
check(again.status === 200 && again.json?.claimed === 0, '[HTTP][PG][AUTH]', 'a second sweep finds nothing', JSON.stringify(again.json));

// Existing deletion pauses are OBEYED (and not changed).
const gateAcl = () => sql(`select coalesce(proacl::text, '') from pg_proc where oid = 'public.authorize_storage_removal(text[])'::regprocedure;`);
const aclBefore = gateAcl();
control(/service_role=X/.test(aclBefore), 'the 0070 removal gate is executable by service_role (guarded deletion is NOT paused)');
sql(`revoke execute on function public.authorize_storage_removal(text[]) from service_role;`, 'pause');   // the gate line of docs/live-file-protection.md `pause-guarded-deletion`
const stray2 = `cases/${CASE}/0e000000-0000-4000-8000-00000000fffe`;
control(await putObject(SERVICE, 'death-evidence', stray2, pdf('SYNTHETIC STRAY 2')) === 200, 'a second stray object exists');
const pausedSweep = await sweep(admin, 0);
check(pausedSweep.status === 409 && pausedSweep.json?.error === 'deletion_paused' && exists(stray2), '[HTTP][PG][STORAGE][AUTH]', 'while guarded deletion is PAUSED the sweep refuses and removes nothing', `${pausedSweep.status} ${pausedSweep.json?.error}`);
const pausedGate = await rpc({ token: SERVICE }, 'authorize_death_evidence_removal', { p_objects: [stray2] });
check(pausedGate.ok && pausedGate.data?.[0]?.removable === false && pausedGate.data?.[0]?.reason === 'paused', '[PG][HTTP:rest]', 'and the evidence gate answers "paused" for any object');
sql(`grant execute on function public.authorize_storage_removal(text[]) to service_role;`, 'resume');
check(gateAcl() === aclBefore, '[PG]', 'the 0070 gate\'s privileges are exactly as they were (this demonstration\'s own pause, undone)');

// Deleting a case cannot strand its copies.
check(objectsUnder(CASE_P) === 2, '[STORAGE]', 'case P holds two objects: a bound copy and an interrupted one');
const delCase = sqlTry(`delete from public.death_verification_cases where id = '${CASE_P}';`);
check(!delCase.ok && delCase.error === 'evidence_copies_remain', '[PG]', 'deleting the case directly is REFUSED', delCase.error);
const delEstate = sqlTry(`delete from public.estates where id = '${E2}';`);
check(!delEstate.ok && delEstate.error === 'evidence_copies_remain', '[PG]', 'so is deleting its estate (the cascade reaches the case and stops)', delEstate.error);
const delReceipt = sqlTry(`delete from public.death_verification_evidence where id = '${EP1}';`);
check(!delReceipt.ok && delReceipt.error === 'evidence_copies_remain', '[PG]', 'and deleting the bound receipt alone', delReceipt.error);
const purge = (p) => call(p, '/api/claims/purge_death_evidence_case', { caseId: CASE_P, reason: 'synthetic cleanup demonstration' });
const pOpen = await purge(admin);
check(pOpen.status === 409 && pOpen.json?.error === 'case_still_open' && objectsUnder(CASE_P) === 2, '[HTTP][PG][AUTH]', 'an OPEN request cannot be purged', pOpen.json?.error);
const rejectP = await rpc(admin, 'admin_decide_death_verification_case', { p_case: CASE_P, p_decision: 'reject', p_note: 'synthetic: closed for the cleanup demonstration' });
control(rejectP.ok, 'case P is closed (rejected) by the reviewer, through the real decision routine', rejectP.message ?? '');
check((await purge(exec)).status === 403, '[HTTP][PG][AUTH]', 'the executor cannot purge');
const mainCopies = objectsUnder(CASE);
const purged = await purge(admin);
check(purged.status === 200 && purged.json?.result === 'copies_removed' && purged.json?.claimed === 2 && purged.json?.removed === 2, '[HTTP][PG][STORAGE][AUTH]', 'the reviewer purges case P: both copies removed through the gate', JSON.stringify(purged.json));
check(objectsUnder(CASE_P) === 0, '[STORAGE]', 'nothing of case P remains in the evidence bucket');
check(sql(`select string_agg(concat_ws(':', state, refusal), ',') from public.death_evidence_submissions where case_id = '${CASE_P}' and evidence_id is null;`) === 'refused:case_not_open', '[PG]', 'its interrupted attempt was closed by the purge (a closed case can never bind it), not left looking in flight');
check(sql(`select concat_ws('|', status, (select count(*) from public.death_verification_evidence where case_id = '${CASE_P}')) from public.death_verification_cases where id = '${CASE_P}';`) === 'rejected|1', '[PG]', 'the case and its receipt are KEPT — how long a decided case is kept is retention policy, unchanged here');
check(sql(`select state from public.death_evidence_case_purges where case_id = '${CASE_P}';`) === 'complete'
      && sql(`select string_agg(action, ',' order by action) from public.audit_logs where target_id = '${CASE_P}' and action like 'death_case.evidence_purge_%';`) === 'death_case.evidence_purge_completed,death_case.evidence_purge_requested', '[PG]', 'the purge is recorded complete, with its audit trail');
const replayPurge = await purge(admin);
check(replayPurge.status === 200 && replayPurge.json?.claimed === 0 && sql(`select count(*) from public.audit_logs where target_id = '${CASE_P}' and action = 'death_case.evidence_purge_completed';`) === '1', '[HTTP][PG][AUTH]', 'a repeated purge is a no-op: nothing claimed, no second completion event', JSON.stringify(replayPurge.json));
const delReceiptAfter = sqlTry(`begin; delete from public.death_verification_evidence where id = '${EP1}'; rollback;`);
check(delReceiptAfter.ok, '[PG]', 'the copies guard now lets the receipt be deleted (tried inside a transaction, rolled back)', delReceiptAfter.error ?? '');
const delCaseAfter = sqlTry(`begin; delete from public.death_verification_cases where id = '${CASE_P}'; rollback;`);
check(!delCaseAfter.ok && delCaseAfter.error !== 'evidence_copies_remain' && /estate_lifecycle/.test(delCaseAfter.err), '[PG]', 'and no longer stands in the way of deleting the case: what refuses now is the pre-existing estate_lifecycle reference to a decided case, not the copies', delCaseAfter.error ?? '');
check(sql(`select count(*) from public.death_verification_cases where id = '${CASE_P}';`) === '1', '[PG]', '(both trial deletions rolled back; case P is still there)');
check(sql(`select count(*) from public.estates where id = '${E2}';`) === '1', '[PG]', 'the estate itself is untouched');
check(objectsUnder(CASE) === mainCopies, '[STORAGE]', 'the FIRST case\'s copies are all still there', `${mainCopies}`);
const stillA = await open(admin, EA);
check(stillA.status === 200 && sha(stillA.bytes) === sha(A), '[HTTP][STORAGE][PG][AUTH]', 'and still open, verified: A\'s receipt returns A');
check((await open(admin, E5)).status === 200 && (await open(admin, E7)).status === 200, '[HTTP][STORAGE][PG][AUTH]', 'as do the legacy-path receipt and the concurrent one');
// tidy the pause demonstration's stray (it is an orphan, and nothing is paused now)
const tidy = await sweep(admin, 0);
check(tidy.status === 200 && tidy.json?.removed === 1 && !exists(stray2), '[HTTP][PG][STORAGE][AUTH]', 'after the pause is lifted, the stray left during it is swept', JSON.stringify(tidy.json));

// ══ 15 · rollback, then re-apply ═════════════════════════════════════════════════════════════════════
console.log('\n15 · ROLLBACK (the docs block, verbatim) — then RE-APPLY 0079');
const doc79 = readFileSync(join(ROOT, 'docs/death-evidence-revision-binding.md'), 'utf8');
const rb = (doc79.match(/```sql\n(-- rollback-0079\n[\s\S]*?)```/) ?? [])[1];
control(Boolean(rb) && /create or replace function public\.list_death_verification_evidence/i.test(rb), 'the rollback block is found in the runbook and restores the reader');
check(!/attach_death_verification_evidence|admin_review_death_evidence|death_verification_evidence_must_bind/i.test(rb.replace(/--[^\n]*/g, '')), '[DOC]', 'the rollback block does not touch attach, review or the bind-on-insert trigger (it lowers no gate)');
const boundRows = () => sql(`select string_agg(row_to_json(e)::text, E'\n' order by id) from public.death_verification_evidence e where file_version is not null;`);
const boundBefore15 = boundRows();
const copiesBefore15 = sql(`select count(*) from storage.objects where bucket_id = 'death-evidence';`);
control(boundBefore15.split('\n').length >= 5, 'several bound receipts exist before the rollback', String(boundBefore15.split('\n').length));
const unopened = sql(`select e.id from public.death_verification_evidence e where e.file_version is not null and e.review_status = 'received' and not exists (select 1 from public.death_evidence_file_opens o where o.evidence_id = e.id and o.outcome = 'verified') order by e.id limit 1;`);
control(/^[0-9a-f-]{36}$/.test(unopened), 'a bound receipt nobody has opened exists before the rollback');
sql(rb, 'rollback-0079');
await stack.reloadSchema();
const rolled = catalog();
const LIST = 'fn list_death_verification_evidence(uuid)', KEPT = ['fn admin_review_death_evidence(uuid, text, text)', 'fn attach_death_verification_evidence(uuid, uuid)'];
check(rolled.get(LIST) === before.get(LIST) && after.get(LIST) !== before.get(LIST), '[PG]', 'the reader is back to its EXACT pre-0079 fingerprint (body, privileges, definer) — and 0079 had changed it');
check(KEPT.every((k) => rolled.get(k) === after.get(k) && after.get(k) !== before.get(k)), '[PG]', 'attach and review KEEP their 0079 fingerprints: no gate is lowered');
check(!rolled.has('fn death_evidence_attach_contract()') && rolled.has('trigger death_verification_evidence.death_verification_evidence_must_bind'), '[PG]', 'the contract probe is gone; the bind-on-insert trigger stays');
check(rolled.has('rel death_evidence_submissions') && rolled.has('trigger death_verification_cases.death_verification_cases_copies_guard') && rolled.has('bucket death-evidence'), '[PG][STORAGE]', 'tables, the bucket and the deletion guards are kept');
check(boundRows() === boundBefore15 && sql(`select count(*) from storage.objects where bucket_id = 'death-evidence';`) === copiesBefore15, '[PG][STORAGE]', 'every bound receipt is byte-identical, and every copy is still there');
const probe = await rpc(exec, 'death_evidence_attach_contract', {});
check(!probe.ok && probe.code === 'PGRST202', '[PG][HTTP:rest][AUTH]', 'a #243 client now finds no revision contract, so it stays check-only', probe.code);
const oldAgain = await rpc(exec, 'attach_death_verification_evidence', { p_case: CASE, p_document: docId(6) });
check(!oldAgain.ok && oldAgain.message === 'client_update_required', '[PG][HTTP:rest][AUTH]', 'the pre-0079 attach still refuses: no receipt of unknown bytes can be minted while rolled back', oldAgain.message);
const blind = await rpc(adminB, 'admin_review_death_evidence', { p_evidence: unopened, p_outcome: 'reviewed_accepted', p_note: 'synthetic' });
check(!blind.ok && blind.message === 'evidence_file_not_verified', '[PG][HTTP:rest][AUTH]', 'a receipt nobody opened still cannot be accepted while rolled back', blind.message);
sql(readFileSync(join(ROOT, 'db/migrations', MIG79), 'utf8'), `${MIG79} re-applied`);
await stack.reloadSchema();
const reapplied = catalog();
const drift = [...new Set([...after.keys(), ...reapplied.keys()])].filter((k) => after.get(k) !== reapplied.get(k));
check(drift.length === 0, '[PG]', 're-applying 0079 restores exactly the post-0079 catalog', drift.join(', '));
check(boundRows() === boundBefore15, '[PG]', 'bound receipts untouched by the re-apply');
const s6 = await submit(exec, 6, 2);   // document 6 was replaced in section 6: its current revision is 2 (file B)
check(s6.status === 201 && s6.json?.result === 'recorded' && row(s6.json.evidenceId) === `received|2|${sha(B)}`, '[HTTP][PG][STORAGE][AUTH]', 'the new route works again: document 6 sent as its current revision', `${s6.status} ${s6.json?.error ?? ''}`);

console.log('\n16 · THE REPLICAS AT THE END');
const replicaEnd = replicaState().split('\n'), replicaStart = replicaBefore.split('\n');
const changedLines = replicaEnd.filter((l) => !replicaStart.includes(l));
check(changedLines.length === 1 && changedLines[0].startsWith('receipt ') && changedLines[0].includes('"reviewed_rejected"') && changedLines[0].includes(recR1.data)
      && replicaStart.filter((l) => !replicaEnd.includes(l)).length === 1, '[PG]', 'after every section, rollback and re-apply: the replicas differ from before 0079 ONLY by the one reject made on purpose');
check(+sql(`select count(*) from storage.objects where bucket_id = 'death-evidence' and (name like 'cases/${CASE_V}/%' or name like 'cases/${CASE_R}/%');`) === 0, '[STORAGE]', 'no evidence copy was ever created for either replica (nothing was submitted on them after 0079)');

await api.close();
const asked = [...new Set(globalThis.__awBucketsAsked ?? [])].sort().join(',');
check(asked === 'claims_purge_death_evidence_case,claims_sweep_death_evidence_orphans,claims_view_death_evidence,vault_grants_open_file,vault_grants_submit_death_evidence', '[HTTP]', 'the routes asked the rate limiter for their real buckets (limiter stubbed locally)', asked);
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} checks passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
