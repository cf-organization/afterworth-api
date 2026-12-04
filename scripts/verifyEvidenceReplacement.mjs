#!/usr/bin/env node
/**
 * 0079 · THE REPLACEMENT QUESTION — what a death-verification evidence receipt identifies, and what
 * happens to it when the owner replaces the Vault file under the same document id.
 * ════════════════════════════════════════════════════════════════════════════════════════════════
 * Builds the nonprod migration stack in a container it creates and destroys — the Model C bootstrap
 * (through 0060), then every db/migrations file numbered 0061 and above on this branch (0079 included),
 * plus any `--with-migration <file>` (e.g. 0074 from PR #131) — and then, through the REAL routines:
 *
 *   1. the owner's Vault document D holds synthetic PDF A;
 *   2. an executor opens a request and submits D           → evidence receipt R;
 *   3. an admin reviews R as accepted;
 *   4. the owner replaces D's file with visibly different synthetic PDF B (replace_vault_document);
 *   5. what the reviewer's case file says before and after; whether ANY reviewer path reads the bytes;
 *   6. the executor submits D again (now B)                → what comes back, under 0079 and under the
 *      pre-0079 routine (in a rolled-back transaction).
 *
 * It distinguishes the Vault document id, the file (storage object name, size, digest) and the evidence
 * row at every step. It CHANGES NOTHING about the identity rule; it reports.
 *
 * Synthetic bytes: Postgres holds no file bytes (they live in the storage service). Each PDF's bytes are
 * generated here, and the storage object row carries their size and an md5 eTag, as the platform's
 * storage.objects metadata does. The document's sha256 column is set to A's digest at creation so that
 * whether replacement keeps it current is observable (the mobile app itself leaves it NULL).
 *
 * Verification-only, and NOT evidence of anything: auth.uid() reads a session setting; the admin gate's
 * freshness legs (auth.jwt, aal2_is_current) are stubbed so the real review routine can run.
 *
 * ★ NO REMOTE TARGET IS EXPRESSIBLE. No --database-url, no project ref, no .env read.
 * ★ EXITS 2 WITHOUT DOCKER, and 2 when a positive control fails (the instrument is broken).
 *
 * Usage: node scripts/verifyEvidenceReplacement.mjs [--with-migration <file>]... [--pg-image postgres:17] [--keep]
 * Exit:  0 every observation recorded as stated · 1 an observation differed · 2 could not verify
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lit, startStack } from './lib/nonprodStack.mjs';

for (const f of ['--database-url', '--db-url', '--project-ref', '--linked', '--remote', '--production', '--host', '--dsn']) {
  if (process.argv.some((a) => a.split('=')[0] === f)) { console.error(`REFUSED — ${f} is not accepted. This only ever targets a container it creates.`); process.exit(2); }
}
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const PG_IMAGE = argv.includes('--pg-image') ? argv[argv.indexOf('--pg-image') + 1] : 'postgres:17';
const extra = argv.flatMap((a, i) => (a === '--with-migration' ? [resolve(argv[i + 1])] : []));
let stack = null;
const cleanup = () => stack?.cleanup();
const die = (m) => { console.error(`✗ CANNOT VERIFY — ${m}`); cleanup(); process.exit(2); };

const observations = [];
let failed = 0;
const observe = (ok, label, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'DIFF'} ${label}${detail ? `\n         ${detail}` : ''}`);
  observations.push({ ok, label });
  if (!ok) failed += 1;
};
const control = (ok, label, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} [control] ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) die(`positive control failed: ${label}`);
};

/** A minimal one-page PDF whose page visibly reads `text`. Synthetic; describes no real person. */
function pdf(text) {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offs = [];
  objs.forEach((o, i) => { offs.push(body.length); body += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}
const digest = (b, alg) => createHash(alg).update(b).digest('hex');

// ── synthetic people and things (fixed uuids; example.test; nobody real) ──
const OWNER = '0e000000-0000-4000-8000-000000000001';
const EXEC = '0e000000-0000-4000-8000-000000000002';
const ADMIN = '0e000000-0000-4000-8000-000000000003';
const ESTATE = '0e000000-0000-4000-8000-0000000000e1';
const DOC = '0e000000-0000-4000-8000-0000000000d1';
const A = pdf('SYNTHETIC EVIDENCE A - death certificate (test fixture)');
const B = pdf('SYNTHETIC EVIDENCE B - a DIFFERENT file (test fixture)');
const PATH_A = `estates/${ESTATE}/vault/${DOC}.pdf`;
const PATH_B = `estates/${ESTATE}/vault/${DOC}-b2.pdf`;

try {
  try {
    stack = startStack({ root: ROOT, name: 'aw-0079-replace', pgImage: PG_IMAGE, extra, keep: KEEP });
  } catch (e) { die(e.message); }
  const { psql, asUser } = stack;
  const must = (sql, what) => { try { return stack.must(sql, what); } catch (e) { return die(e.message); } };
  console.log(`STACK (${PG_IMAGE}, container ${stack.container})`);
  console.log(`  bootstrap ${stack.phases} phases, then ${stack.applied.join(' ')}`);
  control(must(`select public.death_evidence_attach_contract();`, 'contract') === 'one_receipt_per_request_document', '0079 is in force on this stack');

  // ══ fixture ════════════════════════════════════════════════════════════════════════════════════
  must(`
    insert into auth.users (id, email, email_confirmed_at) values
      ('${OWNER}', 'owner@example.test', now()), ('${EXEC}', 'executor@example.test', now()), ('${ADMIN}', 'admin@example.test', now());
    insert into public.estates (id, owner_id, name) values ('${ESTATE}', '${OWNER}', 'Replacement estate (synthetic)');
    insert into public.admins (user_id) values ('${ADMIN}') on conflict do nothing;
    insert into public.document_type (value, display_name) values ('legal', 'Legal') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('sealed', 'Sealed') on conflict do nothing;
    insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${ESTATE}', '${EXEC}', 'executor', 'active', '${OWNER}');
    insert into storage.objects (bucket_id, name, owner, metadata) values
      ('documents', ${lit(PATH_A)}, '${OWNER}', ${lit(JSON.stringify({ size: A.length, mimetype: 'application/pdf', eTag: digest(A, 'md5') }))});
    insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes, sha256, created_at)
      values ('${DOC}', '${ESTATE}', '${OWNER}', 'legal', 'Death certificate (synthetic)', ${lit(PATH_A)}, 'application/pdf', ${A.length}, '${digest(A, 'sha256')}', now() - interval '1 day');`,
  'synthetic estate, executor, admin and document D = PDF A');

  const docState = () => must(`select json_build_object('id', id, 'storage_path', storage_path, 'size_bytes', size_bytes, 'sha256', sha256, 'title', title, 'created_at', created_at)::text from public.documents where id = '${DOC}';`, 'doc');
  const objectETag = (path) => must(`select metadata->>'eTag' from storage.objects where bucket_id = 'documents' and name = ${lit(path)};`, 'object');
  const rows = () => must(`select coalesce(json_agg(json_build_object('id', id, 'document_id', document_id, 'submitted_by', submitted_by, 'review_status', review_status, 'review_note', review_note) order by submitted_at)::text, '[]') from public.death_verification_evidence where document_id = '${DOC}';`, 'rows');
  const events = () => must(`select count(*) from public.audit_logs where action = 'death_case.evidence_attached' and metadata->>'document_id' = '${DOC}';`, 'events');
  const caseFile = (c) => { const v = asUser(ADMIN, `select (public.admin_get_death_verification_case('${c}')->'evidence')::text;`); if (v.startsWith('ERR:')) die(`admin case file: ${v}`); return v; };

  console.log('\n1 · the executor submits D while it holds PDF A, and the reviewer accepts it');
  const CASE = asUser(EXEC, `select public.initiate_death_verification_case('${ESTATE}');`);
  control(/^[0-9a-f-]{36}$/.test(CASE), 'a request opened through initiate_death_verification_case', CASE.slice(0, 60));
  const R = asUser(EXEC, `select public.attach_death_verification_evidence('${CASE}', '${DOC}');`);
  control(/^[0-9a-f-]{36}$/.test(R), 'receipt R created through attach_death_verification_evidence', R.slice(0, 60));
  const reviewed = asUser(ADMIN, `select public.admin_review_death_evidence('${R}', 'reviewed_accepted', 'synthetic: certificate A checked');`);
  control(reviewed === 'reviewed_accepted', 'the admin review routine recorded an outcome for R', reviewed);
  const docA = JSON.parse(docState());
  const fileBefore = caseFile(CASE);
  control(fileBefore.includes(R) && fileBefore.includes('reviewed_accepted'), "the reviewer's case file lists R as accepted");
  const evidenceRowCols = must(`select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns where table_schema = 'public' and table_name = 'death_verification_evidence';`, 'cols');
  observe(!/storage|path|sha|digest|version|size|etag/i.test(evidenceRowCols),
    'the evidence row records the Vault document id only — no storage object, size, digest or version', evidenceRowCols);

  console.log('\n2 · the owner replaces D with visibly different PDF B through the supported routine');
  control(digest(A, 'sha256') !== digest(B, 'sha256') && A.toString('latin1').includes('EVIDENCE A') && B.toString('latin1').includes('EVIDENCE B'), 'A and B are different bytes with different visible text',
    `A sha256 ${digest(A, 'sha256').slice(0, 12)}… / B sha256 ${digest(B, 'sha256').slice(0, 12)}…`);
  must(`insert into storage.objects (bucket_id, name, owner, metadata) values ('documents', ${lit(PATH_B)}, '${OWNER}', ${lit(JSON.stringify({ size: B.length, mimetype: 'application/pdf', eTag: digest(B, 'md5') }))});`, 'object B');
  const replaced = asUser(OWNER, `select public.replace_vault_document('${DOC}', ${lit(PATH_B)});`);
  observe(/^[0-9a-f-]{36}$/.test(replaced), 'replacement is ACCEPTED while D is attached to an open request (no evidence block exists)', replaced.slice(0, 80));
  const docB = JSON.parse(docState());
  observe(docB.id === docA.id && docB.title === docA.title && docB.created_at === docA.created_at,
    'the Vault document id, title and created_at are unchanged');
  observe(docB.storage_path === PATH_B && docA.storage_path === PATH_A && docB.size_bytes === B.length,
    'the file changed: storage object A → B, size follows B', `${docA.storage_path.split('/').pop()} (${docA.size_bytes} B, eTag ${objectETag(PATH_A).slice(0, 8)}…) → ${docB.storage_path.split('/').pop()} (${docB.size_bytes} B, eTag ${objectETag(PATH_B).slice(0, 8)}…)`);
  observe(docB.sha256 === digest(A, 'sha256'),
    "documents.sha256 is NOT updated: it still names A's digest while D now holds B");

  console.log("\n3 · what the reviewer sees, and whether any reviewer path reads the file");
  const fileAfter = caseFile(CASE);
  observe(fileAfter === fileBefore,
    "the reviewer's case file is BYTE-IDENTICAL before and after the replacement — nothing shows that the file changed");
  observe(fileAfter.includes(R) && fileAfter.includes('reviewed_accepted'),
    "R still reads 'reviewed_accepted', and R resolves to D, which now holds B: A's outcome now appears to apply to B");
  const projected = JSON.parse(fileAfter)[0] ?? {};
  observe(!('storage_path' in projected) && !('sha256' in projected) && !('size_bytes' in projected),
    'the case file carries no storage path, digest or size for evidence', Object.keys(projected).join(','));
  // ★ COMMENTS ARE STRIPPED BEFORE MATCHING. The case-file routine's own comment says "No storage_path";
  //   a raw-source match counted that sentence as a file door (the first run of this script did exactly that).
  const code = "regexp_replace(p.prosrc, '--[^\\n]*', '', 'g')";
  const doors = (where) => must(`select coalesce(string_agg(p.proname, ',' order by p.proname), '') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and ${where};`, 'catalog');
  const deathDoor = `${code} ilike '%death_verification_evidence%' and (${code} ilike '%storage_path%' or ${code} ilike '%storage.objects%')`;
  const byteDoorsClaims = doors(`${code} ilike '%claim_packets%' and ${code} ilike '%storage_path%' and p.proname like 'admin_%'`);
  control(byteDoorsClaims.includes('admin_authorize_claim_evidence'), 'the comment-stripped search finds the known admin byte door for CLAIM evidence', byteDoorsClaims);
  // Detection fixture: a routine that DOES join death evidence to a file path must be found (rolled back).
  const fixture = psql(`begin;
create function public.zz_fixture_death_evidence_path(p uuid) returns text language sql as $fn$
  -- a comment that says nothing
  select d.storage_path from public.death_verification_evidence e join public.documents d on d.id = e.document_id where e.id = p $fn$;
select coalesce(string_agg(p.proname, ','), '') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and ${deathDoor};
rollback;`);
  control(fixture.status === 0 && fixture.stdout.includes('zz_fixture_death_evidence_path'), 'the same search FINDS a planted routine that joins death evidence to storage_path');
  const commentOnly = doors(`p.proname = 'admin_get_death_verification_case' and p.prosrc ilike '%storage_path%'`);
  control(commentOnly === 'admin_get_death_verification_case', 'the case-file routine mentions storage_path in its source (a comment) — the reason stripping is needed');
  const byteDoorsDeath = doors(deathDoor);
  observe(byteDoorsDeath === '', 'NO routine joins death-verification evidence to a storage path or object: the reviewer has no file-read path', byteDoorsDeath || '(none)');

  console.log('\n4 · the executor submits D again — now holding B');
  const eventsBefore = events();
  const again = asUser(EXEC, `select public.attach_death_verification_evidence('${CASE}', '${DOC}');`);
  const after = JSON.parse(rows());
  observe(again === R, 'under 0079 the repeat returns the ORIGINAL receipt R', `${again.slice(0, 8)}… vs ${R.slice(0, 8)}…`);
  observe(after.length === 1 && after[0].review_status === 'reviewed_accepted' && events() === eventsBefore,
    "…still one row, still 'reviewed_accepted' (A's outcome), and no new attachment event: submitting B is answered with A's reviewed receipt");

  // The same step against the pre-0079 routine, in a transaction that is rolled back.
  const src = execFileSync('git', ['show', 'origin/main:db/functions/death_verification.sql'], { cwd: ROOT, encoding: 'utf8' });
  const s0 = src.indexOf('create or replace function public.attach_death_verification_evidence');
  const legacy = src.slice(s0, src.indexOf('$function$;', s0) + '$function$;'.length);
  control(s0 >= 0 && !legacy.includes('on conflict'), 'the pre-0079 routine is read from origin/main and has no ON CONFLICT');
  const legacyRun = psql(`begin;
drop index public.death_verification_evidence_case_document_key;
${legacy}
select set_config('app.uid', '${EXEC}', true);
set local role authenticated;
select public.attach_death_verification_evidence('${CASE}', '${DOC}');
reset role;
select json_agg(review_status order by submitted_at)::text from public.death_verification_evidence where document_id = '${DOC}';
rollback;`);
  const legacyOut = legacyRun.stdout.trim().split('\n');
  observe(legacyRun.status === 0 && legacyOut.at(-1) === '["reviewed_accepted", "received"]',
    "pre-0079: the same repeat creates a SECOND receipt in 'received' — R keeps A's outcome either way", legacyOut.at(-1));
  control(JSON.parse(rows()).length === 1 && must(`select public.death_evidence_attach_contract();`, 'contract') === 'one_receipt_per_request_document', 'the rolled-back legacy step left 0079 and one row in place');
} finally {
  cleanup();
}

console.log(`\n${failed === 0 ? '✓' : '✗'} ${observations.length - failed}/${observations.length} observations as stated`);
console.log('FINDING: a review outcome recorded for file A stays on the receipt, and the receipt resolves through the');
console.log('Vault document id to whatever file the document holds now. Replacing A with B under the same id');
console.log("carries A's outcome to B; under 0079 resubmitting B returns that same reviewed receipt.");
process.exit(failed === 0 ? 0 : 1);
