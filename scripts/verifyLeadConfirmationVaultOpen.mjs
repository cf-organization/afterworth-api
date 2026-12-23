#!/usr/bin/env node
/**
 * A LEAD IS CONFIRMED ONLY ON EVIDENCE THE EXECUTOR CAN OPEN THROUGH THE VAULT — local verification
 * (migration 0082, Block 2).
 * ════════════════════════════════════════════════════════════════════════════════════════════════
 * Builds ONE throwaway Postgres container by the repository's documented virgin install
 * (db/bootstrap/README.md): platform shim → db/bootstrap in numeric order → EVERY db/migrations/0061+
 * in numeric order — so 0072, 0073, 0074, 0076, 0078, 0080 and 0082 are all present, as they would be
 * on a fresh database. It seeds SYNTHETIC people (fixed uuids, example.test addresses — nobody real)
 * and, for each case, reads three things as the EXECUTOR'S OWN SESSION and holds them together:
 *
 *     the flag     list_asset_leads → evidence[].reviewable        (what the lead screen is told)
 *     the Vault    document_file_view_hints, and the door the app calls, authorize_document_file_open
 *     confirming   verify_asset_lead, then the lead and the inventory read back
 *
 *   1 · the executor's own claim-evidence upload, alone: flag false, Vault refuses, confirmation
 *       refuses with evidence_not_reviewable, the lead is still unverified and no asset exists;
 *   2 · permission withdrawn AFTER the list was read: a true flag is observed, the owner turns file
 *       viewing off in a separate session (committed), and the confirmation with the original
 *       selection is refused — nothing about the lead or the inventory changes;
 *   3 · a mixed selection (one openable, one not) is refused whole; no asset;
 *   4 · positive controls on separate leads: a document openable by approval, and one openable by an
 *       effective after-release instruction (0078) — the Vault permits the open, the flag is true,
 *       and confirmation creates exactly one asset;
 *   R · re-applying db/functions/asset_leads.sql by itself — as one batch, statement by statement
 *       (read from another session after every statement) and in the documented three-file order —
 *       keeps this rule and keeps a masked document's title withheld. Re-running MIGRATION 0073 alone
 *       is shown to bring the own-upload case back (positive control; that command stays unsafe).
 *
 * ★ EVERY CALL IS A SEPARATE DATABASE SESSION. Each `run` starts its own psql process, so a read sees
 *   only what an earlier process COMMITTED.
 * ★ Leads are reported, investigated and given evidence through the REAL routines; the owner turns
 *   file viewing off through the REAL routine. Approvals and the advance instruction are seeded as rows
 *   while the estate is living, as scripts/verifyAssetLeads.mjs seeds its approval. auth.uid() reads a
 *   session setting — verification-only, NOT production DDL.
 * ★ IT CANNOT BE POINTED AT A REAL DATABASE. No --database-url, no project ref, no .env read; it talks
 *   only to the container it created (named aw-lead-confirm-…), through `docker exec`, and removes it
 *   in `finally`.
 * ★ EXITS 2 WITHOUT DOCKER.
 *
 * Usage: node scripts/verifyLeadConfirmationVaultOpen.mjs [--keep] [--migration <alternative 0082>]
 *          [--functions-file <alternative db/functions/asset_leads.sql>] [--mutants [--only <text>]]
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
const BOOT = join(ROOT, 'db/bootstrap'), MIG = join(ROOT, 'db/migrations');
const MIGS = readdirSync(MIG).filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) >= 61).sort();
const find = (prefix) => { const f = MIGS.find((m) => m.startsWith(prefix)); if (!f) throw new Error(`migration ${prefix}* not found`); return join(MIG, f); };
const argOf = (name) => { const i = process.argv.indexOf(name); return i >= 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]) : null; };
const M0082 = argOf('--migration') ?? find('0082_');
const FN_FILE = argOf('--functions-file') ?? join(ROOT, 'db/functions/asset_leads.sql');
const say = (m) => console.log(m);

/** md5 of migration 0076's list_asset_leads body, as installed. */
const BODY_0076 = '1188c9b92da3a4fd16a8e8778656963a';
const HELPER_BODY = `  select exists (
    select 1 from public.documents d
     where d.id = p_doc and d.estate_id = p_estate and p_user is not null
       and exists (select 1 from public.file_open_resolve(p_user, d.id)));`;

// ── --mutants: each deliberately broken copy of 0082 (or of the function file) must make this same verification FAIL (exit 1) ──
if (process.argv.includes('--mutants')) {
  const src = readFileSync(find('0082_'), 'utf8');
  const fnSrc = readFileSync(join(ROOT, 'db/functions/asset_leads.sql'), 'utf8');
  const m0073 = readFileSync(find('0073_'), 'utf8');
  const helper = (body) => (s) => s.replace(HELPER_BODY, body);
  const OWN_CASE = `  select exists (
    select 1 from public.documents d
     where d.id = p_doc and d.estate_id = p_estate and p_user is not null
       and (exists (select 1 from public.file_open_resolve(p_user, d.id))
            or (d.owner_id = p_user
                and position('estates/' || d.estate_id::text || '/claim-evidence/' in coalesce(d.storage_path, '')) = 1
                and public.is_estate_executor(d.estate_id, p_user))));`;
  /** 0073's verify_asset_lead with the per-document check taken out, appended to 0082: confirmation trusts whatever is named. */
  const verifyFrom = m0073.indexOf('create or replace function public.verify_asset_lead(');
  const verifyDef = m0073.slice(verifyFrom, m0073.indexOf('$function$;', verifyFrom) + '$function$;'.length);
  const CHECK = "           or not public.asset_lead_can_review_document(sel.doc_id, v_estate, v_uid)) then";
  const MUTANTS = [
    ['the own-upload case is back (0073\'s helper)', 'migration', helper(OWN_CASE)],
    ['anything in the estate counts as openable', 'migration', helper(`  select exists (select 1 from public.documents d where d.id = p_doc and d.estate_id = p_estate and p_user is not null);`)],
    ['a details grant is enough (the Vault\'s title rule, not its open rule)', 'migration', helper(`  select exists (select 1 from public.documents d where d.id = p_doc and d.estate_id = p_estate and p_user is not null and (public.can_access_document(d.id) or d.owner_id = p_user));`)],
    ['any own upload counts, whatever the Vault says', 'migration', helper(`  select exists (select 1 from public.documents d where d.id = p_doc and d.estate_id = p_estate and p_user is not null and (exists (select 1 from public.file_open_resolve(p_user, d.id)) or d.owner_id = p_user));`)],
    ['nothing is openable (the resolver is never asked)', 'migration', helper(`  select false;`)],
    ['the estate is not checked', 'migration', (s) => s.replace('where d.id = p_doc and d.estate_id = p_estate and p_user is not null', 'where d.id = p_doc and p_user is not null')],
    ['an after-release instruction does not count (only an approval does)', 'migration', helper(`  select exists (select 1 from public.documents d where d.id = p_doc and d.estate_id = p_estate and p_user is not null and exists (select 1 from public.file_open_resolve(p_user, d.id) r where r.opener <> 'instruction'));`)],
    ['0082 does not re-create the helper at all (0073\'s stays in place)', 'migration', (s) => s.replace(/create or replace function public\.asset_lead_can_review_document[\s\S]*?\$function\$;\n/, '')],
    ['a signed-in client may call the helper', 'migration', (s) => s.replace('revoke execute on function public.asset_lead_can_review_document(uuid, uuid, uuid) from public, anon, authenticated, service_role;', 'revoke execute on function public.asset_lead_can_review_document(uuid, uuid, uuid) from public, anon, service_role;\ngrant execute on function public.asset_lead_can_review_document(uuid, uuid, uuid) to authenticated;')],
    ['confirmation no longer asks the helper (an earlier true flag is trusted)', 'migration', (s) => `${s}\n${verifyDef.replace(CHECK, '           or false) then')}\n`],
    ['the function file still carries the own-upload case', 'functions', (s) => s.replace(HELPER_BODY, OWN_CASE)],
    ['the function file defines the helper twice — 0073\'s first, then 0082\'s', 'functions', (s) => { const at = s.indexOf('create or replace function public.asset_lead_can_review_document('); return `${s.slice(0, at)}create or replace function public.asset_lead_can_review_document(p_doc uuid, p_estate uuid, p_user uuid)\n returns boolean\n language sql\n security definer\n volatile\n set search_path to 'public'\nas $function$\n${OWN_CASE}\n$function$;\n${s.slice(at)}`; }],
  ];
  const onlyArg = process.argv.indexOf('--only');
  const only = onlyArg >= 0 ? (process.argv[onlyArg + 1] ?? '') : '';
  const SELECTED = MUTANTS.filter((m) => m[0].includes(only));
  if (SELECTED.length === 0) { console.error('REFUSED — no mutant selected'); process.exit(2); }
  const dir = mkdtempSync(join(tmpdir(), 'aw-lead-confirm-0082-mutants-'));
  let survived = 0, broken = 0;
  try {
    for (const [name, target, mutate] of SELECTED) {
      const base = target === 'migration' ? src : fnSrc;
      const out = mutate(base);
      if (out === base) { broken += 1; say(`  FAIL mutant did not apply: ${name}`); continue; }
      const p = join(dir, 'mutant.sql'); writeFileSync(p, out);
      const r = spawnSync(process.execPath, [SELF, target === 'migration' ? '--migration' : '--functions-file', p], { encoding: 'utf8', timeout: 900_000 });
      const failed = (r.stdout.match(/^  FAIL .*$/gm) ?? []);
      if (r.status === 1 && failed.length > 0) say(`  killed   ${name} — ${failed.length} check(s) failed, first: ${failed[0].trim().slice(5, 170)}`);
      else { survived += 1; say(`  SURVIVED ${name} (exit ${r.status})\n${(r.stderr || '').slice(0, 400)}`); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  say(`\nmutants: ${SELECTED.length} of ${MUTANTS.length} · killed ${SELECTED.length - survived - broken} · survived ${survived} · not applied ${broken}`);
  process.exit(survived + broken === 0 ? 0 : 1);
}

const CONTAINER = `aw-lead-confirm-${process.pid}`;
const KEEP = process.argv.includes('--keep');
const rm = () => { if (!KEEP) spawnSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' }); };   // only the container this run created, by exact name
const exec = (args, input) => spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-v', 'ON_ERROR_STOP=1', '-q', ...args, '-f', '-'], { input, encoding: 'utf8' });
const psql = (sql) => exec([], sql);
const errOf = (r) => ((r.stderr || '').split('\n').find((l) => /ERROR:/.test(l)) ?? (r.stderr || 'error')).replace(/^.*ERROR:\s*/, '').trim().slice(0, 300);
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed: ${errOf(r)}`); };
/** One statement in its own session, as a signed-in synthetic person (RLS and grants enforced) or, with uid null, as the database owner. */
const run = (uid, sql) => {
  const head = uid == null ? `select set_config('app.uid', '', false);` : `select set_config('app.uid', '${uid}', false);\nset role authenticated;`;
  const r = exec(['-tA', '-F', '\t'], `${head}\n\\echo <<R>>\n${sql.trim().replace(/;?$/, ';')}`);
  if (r.status !== 0) return { ok: false, err: errOf(r), rows: [] };
  return { ok: true, err: '', rows: r.stdout.slice(r.stdout.indexOf('<<R>>') + 5).split('\n').filter((l) => l.length > 0).map((l) => l.split('\t')) };
};
const q = (sql) => { const r = run(null, sql); if (!r.ok) throw new Error(`query failed: ${sql.slice(0, 160)} — ${r.err}`); return (r.rows.pop() ?? [''])[0]; };
const real = (uid, sql, what) => { const r = run(uid, sql); if (!r.ok) throw new Error(`fixture step failed (${what}): ${r.err}`); return r.rows[0]?.[0] ?? ''; };
const lit = (s) => (s == null ? 'null' : `'${String(s).replace(/'/g, "''")}'`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0, checks = 0;
const check = (ok, what) => { checks += 1; if (!ok) failures += 1; say(`${ok ? '  ok  ' : '  FAIL'} ${what}`); };
const isId = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v ?? '');

// SYNTHETIC identities.
const U = (n) => `0a820000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER = U(1), EXEC = U(2), RILEY = U(3);
const ESTATE = '0e820000-0000-4000-8000-000000000001', OTHER_ESTATE = '0e820000-0000-4000-8000-000000000002';
const D = (n) => `0d820000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const G = (n) => `0b820000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// name → [document id, grant id, title]
const DOCS = {
  OWN: [D(1), null, 'Executor own upload ZKQW-8201'],            // the executor's own claim-evidence upload
  APPROVED_A: [D(2), G(2), 'Approved then turned off ZKQW-8202'], // case 2
  APPROVED_B: [D(3), G(3), 'Approved, in a mixed pair ZKQW-8203'], // case 3, the openable one
  FULL_ONLY: [D(4), G(4), 'Full detail no approval ZKQW-8204'],   // case 3, details only: the file does not open
  APPROVED_C: [D(5), G(5), 'Approved control ZKQW-8205'],         // case 4a
  INSTRUCTED: [D(6), G(6), 'After release instruction ZKQW-8206'], // case 4b
  MASKED: [D(7), G(7), 'Lowered to limited ZKQW-8207'],           // title masking, for section R
};
const SHA = 'a'.repeat(64);
const docRow = (id, owner, title, kind) => `insert into public.documents (id, estate_id, owner_id, doc_type, doc_subtype, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${id}', '${ESTATE}', '${owner}', 'insurance', 'insurance_policy', ${lit(title)}, 'estates/${ESTATE}/${kind}/${id}.pdf', 'application/pdf', 1000, false, 'low');`;
const grant = (id, doc, cond = 'immediately') => `insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values ('${id}', '${ESTATE}', '${EXEC}', 'beneficiary', '${doc}', null, 'full_detail', '${cond}', 'active', '${OWNER}');`;
const approval = (name) => `insert into public.document_file_view_approvals (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id) values ('${ESTATE}', '${DOCS[name][0]}', '${EXEC}', '${DOCS[name][1]}', 1, '${SHA}', '${OWNER}');`;

const md5Of = (fn) => q(`select md5(p.prosrc) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = '${fn}'`);
/** The executor's own read of the lead list, in their session. */
const listed = () => { const raw = real(EXEC, `select public.list_asset_leads('${ESTATE}')`, 'the executor reads the lead list'); return { raw, leads: JSON.parse(raw).leads ?? [] }; };
const leadOf = (id) => listed().leads.find((l) => l.id === id) ?? null;
const flagOf = (lead, doc) => { const e = (leadOf(lead)?.evidence ?? []).find((x) => x.doc_id === doc); return e ? e.reviewable : undefined; };
/** The Vault's list hint for the executor: is this document marked openable? Pure — records nothing. */
const hint = (doc) => real(EXEC, `select count(*) from public.document_file_view_hints('${ESTATE}') where document_id = '${doc}'`, 'the Vault list hint') === '1';
/** The door the app itself calls, as the executor: the opener it answered with, or the refusal. */
const door = (doc) => { const r = run(EXEC, `select opener from public.authorize_document_file_open('${doc}')`); return r.ok ? (r.rows[0]?.[0] ?? '-') : `refused:${r.err}`; };
const confirm = (lead, docs, label = 'Confirmed from a lead') => { const r = run(EXEC, `select public.verify_asset_lead('${lead}', 'bankAccount', 'savingsAccount', ${lit(label)}, array[${docs.map((d) => `'${d}'`).join(', ')}]::uuid[], null, null, 'USD')`); return r.ok ? (r.rows[0]?.[0] ?? '') : `refused:${r.err}`; };
/** The lead row and the inventory, read back from the tables: status | asset | assets in the estate | asset–document links. */
const state = (lead) => q(`select (select status || '|' || coalesce(verified_asset_id::text, '-') || '|' || coalesce(verified_by::text, '-') from public.asset_leads where id = '${lead}') || '|' || (select count(*) from public.estate_assets where estate_id = '${ESTATE}') || '|' || (select count(*) from public.estate_asset_documents)`);
const assets = () => Number(q(`select count(*) from public.estate_assets where estate_id = '${ESTATE}'`));
const linksOf = (asset) => q(`select coalesce(string_agg(doc_id::text, ',' order by doc_id::text), '') from public.estate_asset_documents where asset_id = '${asset}'`);
const newLead = (summary, docs) => {
  const id = real(RILEY, `select public.submit_asset_lead('${ESTATE}', ${lit(summary)}, null)`, 'a beneficiary reports a lead');
  real(EXEC, `select public.start_asset_lead_investigation('${id}')`, 'the executor starts looking into it');
  for (const d of docs) real(EXEC, `select public.attach_asset_lead_evidence('${id}', '${d}')`, 'the executor attaches a document');
  return id;
};
const REFUSED = 'refused:evidence_not_reviewable';

try {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    console.error('✗ CANNOT VERIFY — Docker is not available. The rule must be EXECUTED, not described.');
    process.exit(2);
  }
  rm();
  must(spawnSync('docker', ['run', '-d', '--name', CONTAINER, '-e', 'POSTGRES_PASSWORD=verify', 'postgres:16'], { encoding: 'utf8' }), 'docker run');
  for (let i = 0; i < 60; i++) { if (spawnSync('docker', ['exec', CONTAINER, 'pg_isready', '-U', 'postgres'], { stdio: 'ignore' }).status === 0) break; await sleep(1000); }
  await sleep(1500);

  // ══ the documented virgin install: shim → bootstrap → every migration from 0061, in numeric order ══
  say('── setup: a fresh install (platform shim → db/bootstrap → db/migrations/0061+) ──');
  must(psql(readFileSync(join(BOOT, 'testing/PLATFORM_SHIM_NOT_PRODUCTION.sql'), 'utf8')), 'platform shim');
  const phases = readdirSync(BOOT).filter((f) => /^\d+_.*\.sql$/.test(f)).sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]));
  for (const f of phases) must(psql(readFileSync(join(BOOT, f), 'utf8')), `bootstrap ${f}`);
  // Local stand-ins for what a hosted project supplies, applied where the other verifiers apply them: AFTER 0072
  // (before 0063 they would trip that migration's own default-privilege guard). auth.users.raw_user_meta_data is
  // read by 0061's new-user trigger and is absent from the test shim's users table.
  const standIns = () => must(psql(`alter table auth.users add column if not exists raw_user_meta_data jsonb;
    alter table storage.objects add column if not exists metadata jsonb, add column if not exists created_at timestamptz default now();
    insert into storage.buckets (id, name) values ('documents', 'documents') on conflict do nothing;
    create or replace function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('app.uid', true), '')::uuid $fn$;
    alter role service_role bypassrls;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`), 'local stand-ins');
  const applied = [];
  for (const f of MIGS) {
    if (f.startsWith('0073_')) standIns();
    const r = exec(['-1'], readFileSync(f.startsWith('0082_') ? M0082 : join(MIG, f), 'utf8'));
    applied.push({ n: f.slice(0, 4), ok: r.status === 0, err: r.status === 0 ? '' : errOf(r) });
    if (r.status !== 0) say(`     ${f} — FAILED: ${errOf(r)}`);
  }
  const order = applied.filter((a) => a.ok).map((a) => a.n);
  say(`     bootstrap: ${phases.length} phases · migrations applied: ${order.join(' ')}`);
  check(applied.length > 10 && applied.every((a) => a.ok), `every migration from 0061 on applied, in numeric order (${order.length} of ${applied.length})`);
  const NEED = ['0072', '0073', '0074', '0076', '0078', '0080', '0082'];
  check(NEED.every((n) => order.includes(n)) && NEED.every((n, i) => i === 0 || order.indexOf(NEED[i - 1]) < order.indexOf(n)), `${NEED.join(', ')} are all present, applied in that order`);
  const LIST_0076 = md5Of('list_asset_leads'), HELPER = md5Of('asset_lead_can_review_document');
  const helperSrc = q(`select replace(p.prosrc, E'\\n', ' ') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'asset_lead_can_review_document'`);
  check(/file_open_resolve\(p_user, d\.id\)/.test(helperSrc) && !/claim-evidence|owner_id/.test(helperSrc), 'fresh install: the installed review helper asks the Vault\'s resolver and has no own-upload case');
  check(q(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in ('asset_lead_can_review_document', 'list_asset_leads', 'verify_asset_lead')`) === '3', 'exactly one each of the helper, the list and the confirmation routine exists');
  check(LIST_0076 === BODY_0076, `fresh install: list_asset_leads is the 0076 body (${BODY_0076}) — the title rule is the one in force`);
  check(['anon', 'authenticated', 'service_role'].every((r) => q(`select has_function_privilege('${r}', 'public.asset_lead_can_review_document(uuid, uuid, uuid)', 'execute')::text`) === 'false'), 'no client role may call the helper directly');

  // ══ fixture ══
  for (const [id, email, name] of [[OWNER, 'owner', 'Dana Sample'], [EXEC, 'executor', 'Erin Sample'], [RILEY, 'riley', 'Riley Sample']]) {
    must(psql(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', '${email}@example.test', now()) on conflict do nothing;
      insert into public.profiles (id, email, full_name) values ('${id}', '${email}@example.test', ${lit(name)}) on conflict (id) do update set full_name = excluded.full_name;`), 'user');
  }
  must(psql(`insert into public.estates (id, owner_id, name) values ('${ESTATE}', '${OWNER}', 'Confirmation Estate'), ('${OTHER_ESTATE}', '${OWNER}', 'Another Estate');
    insert into public.document_type (value, display_name) values ('insurance', 'Insurance') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('low', 'Low'), ('medium', 'Medium'), ('high', 'High'), ('restricted', 'Restricted'), ('sealed', 'Sealed') on conflict do nothing;
    insert into public.document_subtype (subtype, parent_doc_type, display_name) values ('insurance_policy', 'insurance', 'Insurance policy') on conflict do nothing;
    insert into public.estate_asset_category (value, display_name) values ('bankAccount', 'Bank account') on conflict do nothing;
    insert into public.estate_asset_subtype (subtype, parent_category, display_name, is_active) values ('savingsAccount', 'bankAccount', 'Savings account', true) on conflict do nothing;
    insert into public.estate_memberships (estate_id, user_id, role, status, approved_at) values ('${ESTATE}', '${RILEY}', 'beneficiary', 'approved', now());
    insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${ESTATE}', '${EXEC}', 'executor', 'active', '${OWNER}');
    ${Object.entries(DOCS).map(([name, [id, , title]]) => docRow(id, name === 'OWN' ? EXEC : OWNER, title, name === 'OWN' ? 'claim-evidence' : 'vault')).join('\n')}
    ${['APPROVED_A', 'APPROVED_B', 'FULL_ONLY', 'APPROVED_C', 'MASKED'].map((n) => grant(DOCS[n][1], DOCS[n][0])).join('\n')}
    ${grant(DOCS.INSTRUCTED[1], DOCS.INSTRUCTED[0], 'after_verified_death')}
    ${approval('APPROVED_A')} ${approval('APPROVED_B')} ${approval('APPROVED_C')}
    insert into public.document_file_view_instructions (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, instructed_by_user_id)
      values ('${ESTATE}', '${DOCS.INSTRUCTED[0]}', '${EXEC}', '${DOCS.INSTRUCTED[1]}', 1, '${SHA}', '${OWNER}');`), 'synthetic estate, people, documents, grants, three approvals and one advance instruction (estate still living)');
  must(psql(`insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'released');`), 'mark the estate released');
  check(q(`select count(*) from public.document_file_view_approvals where estate_id = '${ESTATE}' and ended_at is null`) === '3' && q(`select count(*) from public.document_file_view_instructions where estate_id = '${ESTATE}' and ended_at is null`) === '1', 'fixture precondition: after release, three approvals and the advance instruction are still live');
  const L1 = newLead('An account at a building society', [DOCS.OWN[0]]);
  const L2 = newLead('A second account, somewhere', [DOCS.APPROVED_A[0]]);
  const L3 = newLead('A third account, a mixed pair of papers', [DOCS.APPROVED_B[0], DOCS.FULL_ONLY[0], DOCS.OWN[0]]);
  const L4 = newLead('A fourth account, with an approved paper', [DOCS.APPROVED_C[0]]);
  const L5 = newLead('A fifth account, with an instructed paper', [DOCS.INSTRUCTED[0]]);
  const L6 = newLead('A sixth account, kept unconfirmed', [DOCS.MASKED[0], DOCS.OWN[0]]);
  const lowered = real(OWNER, `select visibility_tier from public.update_document_grant('${DOCS.MASKED[1]}', 'limited_detail')`, 'the owner lowers MASKED to limited detail');
  check(lowered === 'limited_detail' && q(`select count(*) from public.asset_leads where estate_id = '${ESTATE}' and status = 'investigating'`) === '6' && q(`select count(*) from public.asset_lead_evidence`) === '9', 'the fixture holds six leads under investigation and nine attachments, made through the real routines');
  const START_ASSETS = assets();
  check(START_ASSETS === 0, 'the estate starts with no assets');
  check(hint(DOCS.APPROVED_C[0]) === true && hint(DOCS.FULL_ONLY[0]) === false, 'instrument check: the Vault hint marks an approved document openable for the executor and a details-only one not — it can say both');

  // ══ 1 · the executor's own claim-evidence upload, alone ══
  say('\n── 1 · the executor\'s own claim-evidence upload is the only selection ──');
  const OWN = DOCS.OWN[0];
  check(q(`select owner_id::text || '|' || storage_path from public.documents where id = '${OWN}'`) === `${EXEC}|estates/${ESTATE}/claim-evidence/${OWN}.pdf` && (leadOf(L1)?.evidence ?? []).map((e) => e.doc_id).join() === OWN, 'fixture: the lead holds exactly one attachment — a document the executor uploaded, under the estate\'s claim-evidence folder');
  const s1 = state(L1), f1 = flagOf(L1, OWN), h1 = hint(OWN), d1 = door(OWN);
  const c1 = confirm(L1, [OWN]);
  say(`     measured: flag ${f1} · Vault hint ${h1 ? 'openable' : 'not openable'} · Vault door ${d1} · confirmation ${c1} · lead|asset|by|assets|links ${state(L1)}`);
  check(f1 === false, '1 · the lead flag is FALSE');
  check(h1 === false && d1 === 'refused:file_not_available', '1 · the Vault refuses: no openable hint, and the open-file door answers file_not_available');
  check(c1 === REFUSED, '1 · confirmation is REFUSED with evidence_not_reviewable');
  check(state(L1) === s1 && s1 === `investigating|-|-|${START_ASSETS}|0` && leadOf(L1)?.status === 'investigating' && leadOf(L1)?.asset_id == null, '1 · read back: the lead is still under investigation with no asset, and the estate has no asset and no asset–document link');

  // ══ 2 · permission withdrawn after the list was read ══
  say('\n── 2 · the owner turns file viewing off AFTER the executor read the list ──');
  const A = DOCS.APPROVED_A[0];
  const f2 = flagOf(L2, A), h2 = hint(A), s2 = state(L2);
  check(f2 === true && h2 === true, '2 · first, read by the executor: the flag is TRUE and the Vault marks the file openable');
  const off = real(OWNER, `select public.turn_off_document_file_view('${DOCS.APPROVED_A[1]}')`, 'the owner turns file viewing off, in a separate session');
  check(off === 'turned_off' && q(`select count(*) from public.document_file_view_approvals where document_id = '${A}' and ended_at is null`) === '0', '2 · in a SEPARATE SESSION the owner turned file viewing off through the real routine, and it is committed (another session reads the approval as ended)');
  const c2 = confirm(L2, [A]);
  say(`     measured: flag before ${f2} · turned off: ${off} · confirmation with the original selection ${c2} · flag now ${flagOf(L2, A)} · Vault door now ${door(A)} · ${state(L2)}`);
  check(c2 === REFUSED, '2 · ★ the confirmation, sent with the ORIGINAL selection, is REFUSED with evidence_not_reviewable — the earlier true flag decided nothing');
  check(state(L2) === s2 && /^investigating\|-\|-\|/.test(s2) && assets() === START_ASSETS, '2 · read back: the lead and the inventory are exactly as they were');
  check(flagOf(L2, A) === false && hint(A) === false && door(A) === 'refused:file_not_available', '2 · and a fresh read now says what the Vault says: flag false, not openable, the door refuses');

  // ══ 3 · a mixed selection ══
  say('\n── 3 · one openable and one non-openable document, selected together ──');
  const B = DOCS.APPROVED_B[0], F = DOCS.FULL_ONLY[0];
  const s3 = state(L3);
  check(flagOf(L3, B) === true && flagOf(L3, F) === false && flagOf(L3, OWN) === false && hint(B) === true && hint(F) === false, '3 · fixture: on this lead one attachment is openable (flag true, Vault openable) and two are not (a details-only grant, and the executor\'s own upload)');
  const c3a = confirm(L3, [B, F]), c3b = confirm(L3, [F, B]), c3c = confirm(L3, [B, OWN]);
  say(`     measured: {openable, details-only} ${c3a} · reversed ${c3b} · {openable, own upload} ${c3c} · ${state(L3)}`);
  check(c3a === REFUSED && c3b === REFUSED, '3 · ★ the whole selection is REFUSED, in either order');
  check(c3c === REFUSED, '3 · an openable document together with the executor\'s own upload is REFUSED as well');
  check(state(L3) === s3 && assets() === START_ASSETS, '3 · read back: no asset was created and the lead is unchanged');
  const a3 = confirm(L3, [B]);
  check(isId(a3) && assets() === START_ASSETS + 1 && linksOf(a3) === B, '3 · positive control: the openable document BY ITSELF does confirm this same lead — so it was the other document that refused the pair (one asset, linked to that document only)');

  // ══ 4 · positive controls, on separate leads ══
  say('\n── 4 · confirmation still works on evidence the Vault opens ──');
  for (const [tag, lead, name, opener] of [['4a', L4, 'APPROVED_C', 'grantee'], ['4b', L5, 'INSTRUCTED', 'instruction']]) {
    const doc = DOCS[name][0], before = assets();
    const f = flagOf(lead, doc), h = hint(doc), d = door(doc);
    const a = confirm(lead, [doc], `Confirmed ${tag}`);
    say(`     measured ${tag}: flag ${f} · Vault hint ${h ? 'openable' : 'not openable'} · Vault door opened as ${d} · confirmation ${isId(a) ? 'an asset id' : a} · assets ${before} → ${assets()} · ${state(lead).split('|')[0]}`);
    check(h === true && d === opener, `${tag} · the Vault PERMITS the open (${opener === 'grantee' ? 'by the owner\'s approval' : '★ by an effective after-release instruction, 0078'}): openable hint, and the door answers as ${opener}`);
    check(f === true, `${tag} · the flag is TRUE`);
    check(isId(a) && assets() === before + 1 && q(`select count(*) from public.estate_assets where id = '${a}' and estate_id = '${ESTATE}' and created_by = '${EXEC}' and verification_status = 'verified'`) === '1', `${tag} · confirmation creates EXACTLY ONE asset`);
    check(state(lead).startsWith(`verified|${a}|${EXEC}|`) && linksOf(a) === doc && leadOf(lead)?.status === 'verified' && leadOf(lead)?.asset_id === a, `${tag} · read back: the lead is verified, names that asset, and the asset is linked to that document only`);
  }
  check(assets() === START_ASSETS + 3 && q(`select count(*) from public.asset_leads where estate_id = '${ESTATE}' and status = 'verified'`) === '3' && q(`select count(*) from public.asset_leads where estate_id = '${ESTATE}' and status = 'investigating'`) === '3', 'in all: three assets from three confirmations on Vault-openable evidence; the three refused leads are still under investigation');
  check(q(`select (public.asset_lead_can_review_document('${DOCS.APPROVED_C[0]}', '${ESTATE}', '${EXEC}') and not public.asset_lead_can_review_document('${DOCS.APPROVED_C[0]}', '${OTHER_ESTATE}', '${EXEC}') and not public.asset_lead_can_review_document('${DOCS.APPROVED_C[0]}', '${ESTATE}', null) and not public.asset_lead_can_review_document('${DOCS.APPROVED_C[0]}', '${ESTATE}', '${RILEY}'))::text`) === 'true', 'asked directly: true for the executor in this estate; false under another estate\'s id, for no person, and for someone the Vault would not open it for');

  // ══ R · re-applying the function file keeps the rule, and keeps titles masked ══
  say('\n── R · db/functions/asset_leads.sql re-applied by itself keeps the rule and the title masking ──');
  const fnText = readFileSync(FN_FILE, 'utf8');
  const fnDir = (f) => readFileSync(join(ROOT, 'db/functions', f), 'utf8');
  const M = DOCS.MASKED[0];
  /** What the executor is told on the unconfirmed lead L6: the own upload's flag, and the masked document's title. */
  const view = () => { const l = listed(); const ev = l.leads.find((x) => x.id === L6)?.evidence ?? []; return { own: ev.find((e) => e.doc_id === OWN)?.reviewable, masked: ev.find((e) => e.doc_id === M) ?? null, raw: l.raw }; };
  const holds = (v) => v.own === false && !!v.masked && v.masked.title === null && !v.raw.includes(DOCS.MASKED[2]);
  const bodies = () => md5Of('asset_lead_can_review_document') === HELPER && md5Of('list_asset_leads') === LIST_0076;
  check(bodies() && holds(view()), 'R · precondition: the own upload\'s flag is false, and the limited-detail attachment is listed with its title withheld');
  check(listed().raw.includes(DOCS.APPROVED_C[2]), 'R · positive control: a real title IS found in the serialized answer (the search for the masked one can see a title)');

  /** The file as the statements a client would send one at a time: split at each `;` outside quotes, dollar-quotes and comments. */
  const statementsOf = (sql) => {
    const out = []; let start = 0, i = 0, tag = null;
    while (i < sql.length) {
      if (tag) { if (sql.startsWith(tag, i)) { i += tag.length; tag = null; } else i += 1; continue; }
      if (sql.startsWith('--', i)) { const n = sql.indexOf('\n', i); i = n < 0 ? sql.length : n; continue; }
      if (sql.startsWith('/*', i)) { const n = sql.indexOf('*/', i); i = n < 0 ? sql.length : n + 2; continue; }
      if (sql[i] === "'") { i += 1; while (i < sql.length) { if (sql[i] === "'" && sql[i + 1] === "'") i += 2; else if (sql[i] === "'") { i += 1; break; } else i += 1; } continue; }
      if (sql[i] === '$') { const m = /^\$[A-Za-z_]*\$/.exec(sql.slice(i, i + 40)); if (m) { tag = m[0]; i += tag.length; continue; } }
      if (sql[i] === ';') { out.push(sql.slice(start, i + 1)); start = i + 1; }
      i += 1;
    }
    return out.filter((x) => x.replace(/--[^\n]*/g, '').trim().length > 0);
  };
  const one = (x) => spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', '-'], { input: x, encoding: 'utf8' });
  const stmts = statementsOf(fnText);
  const defines = (x) => /create\s+(or\s+replace\s+)?function\s+public\.asset_lead_can_review_document\(/.test(x.replace(/--[^\n]*/g, ''));
  const defAt = stmts.map((x, i) => (defines(x) ? i : -1)).filter((i) => i >= 0);
  check(stmts.length > 40 && defAt.length >= 1, `R · the file was split into ${stmts.length} statements; the helper is first defined by statement ${defAt[0] + 1}`);

  // R1 · statement by statement, each committed on its own, read from another session after EVERY statement.
  const bad = []; let ran = 0;
  for (const [i, x] of stmts.entries()) {
    const r = one(x); if (r.status !== 0) { bad.push(`statement ${i + 1} failed: ${errOf(r)}`); break; }
    ran += 1;
    if (!bodies()) { bad.push(`after statement ${i + 1}: the helper or the list is not the current one`); continue; }
    if (defAt.includes(i) && !holds(view())) bad.push(`after statement ${i + 1} (the helper just defined): the rule or the masking is not in effect`);
  }
  check(ran === stmts.length && bad.length === 0, `R1 · ★ statement by statement: after each of the ${stmts.length} statements the committed helper is 0082's and the list is 0076's${bad.length ? ` — ${bad.slice(0, 3).join(' ; ')}` : ''}`);
  check(holds(view()) && confirm(L6, [OWN]) === REFUSED, 'R1 · and afterwards: own-upload flag false, title withheld, confirmation on the own upload refused');
  // R2 · as one batch.
  must(exec(['-1'], fnText), 'db/functions/asset_leads.sql by itself, as one batch');
  check(bodies() && holds(view()) && confirm(L6, [OWN]) === REFUSED, 'R2 · ★ as one batch: the same helper and list, own-upload flag false, title withheld, confirmation refused');
  // R3 · the documented order on a reset.
  for (const [f, text] of [['asset_leads.sql', fnText], ['death_evidence_read.sql', fnDir('death_evidence_read.sql')], ['lead_evidence_title.sql', fnDir('lead_evidence_title.sql')]]) must(exec(['-1'], text), `db/functions/${f}`);
  check(bodies() && holds(view()) && confirm(L6, [OWN]) === REFUSED, 'R3 · the documented three-file order (asset_leads → death_evidence_read → lead_evidence_title): the same');
  // Positive control, and the command that STAYS unsafe.
  must(exec(['-1'], readFileSync(find('0073_'), 'utf8')), 're-apply migration 0073 by itself');
  const reg = view();
  say(`     measured after MIGRATION 0073 by itself: own-upload flag ${reg.own} · masked title ${reg.masked?.title === null ? 'withheld' : 'SHOWN'}`);
  check(md5Of('asset_lead_can_review_document') !== HELPER && reg.own === true, 'R · positive control: re-applying MIGRATION 0073 by itself brings the own-upload case back (flag true) — these reads can see it, and that command remains unsafe');
  must(exec(['-1'], fnText), 'repair with db/functions/asset_leads.sql');
  check(bodies() && holds(view()) && confirm(L6, [OWN]) === REFUSED, 'R · and db/functions/asset_leads.sql by itself repairs it: flag false, title withheld, confirmation refused');
  check(assets() === START_ASSETS + 3 && state(L6).startsWith('investigating|-|-|'), 'R · nothing in this section created an asset or changed the lead');
} catch (e) {
  failures += 1;
  say(`  FAIL infrastructure: ${String(e.message ?? e).slice(0, 900)}`);
} finally {
  rm();
}

say(`\n${failures === 0 ? '✓' : '✗'} ${checks} checks · ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
