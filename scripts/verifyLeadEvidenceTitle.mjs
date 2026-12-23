#!/usr/bin/env node
/**
 * LEAD EVIDENCE TITLES FOLLOW THE VAULT — local verification (migration 0076, the Block 2 correction).
 * ════════════════════════════════════════════════════════════════════════════════════════════════
 * Builds a throwaway Postgres container from db/bootstrap + 0064–0069, 0071, 0072, 0073, 0074 and 0076
 * (and 0082 before the function file is re-applied — that file carries 0082's review helper),
 * seeds SYNTHETIC people (fixed uuids, example.test addresses — nobody real), and reads the ACTUAL
 * `list_asset_leads` response as an executor and an assigned professional.
 *
 * ★ EVERY ATTACHMENT IS HELD TO THE VAULT'S OWN ANSWER. For the same person and document it runs the
 *   Vault list's two reads under RLS and the Vault's own tier rule (lib/vault/documentDisclosure.ts,
 *   the code api/vault/documents.ts calls): no row → the attachment must be absent from the lead;
 *   a row below full detail → listed with a null title; full detail → listed with the real title.
 *
 * ★ RE-APPLYING THE FUNCTION FILE BY ITSELF KEEPS THE RULE, EVEN STOPPED PARTWAY (section F). With 0076
 *   installed and a document at limited detail, db/functions/asset_leads.sql is applied alone, one
 *   statement at a time, each committed in its own session, and STOPPED at the statement that defines
 *   list_asset_leads; another session must still read the 0076 routine and a withheld title. It is then
 *   completed as one batch, statement by statement (read after every statement), and in the documented
 *   three-file order. As a positive control MIGRATION 0073 re-applied alone is shown to restore the
 *   earlier rule; that command stays unsafe.
 *
 * ★ BEFORE AND AFTER ON THE SAME DATA. Before 0076 is applied, 0073's version is read on a document whose
 *   grant was lowered, and must SHOW the title (the defect, demonstrated); after, the same read must not.
 *   Everything in the answer apart from the evidence titles is required to be byte-identical across the
 *   two versions.
 *
 * Leads are reported, investigated, assigned and given evidence through the REAL 0073 routines, and the
 * owner lowers and revokes grants through the REAL grant routines. auth.uid() reads a session setting;
 * the estate is marked released by inserting its lifecycle row, as the 0073 verifier does.
 *
 * ★ IT CANNOT BE POINTED AT A REAL DATABASE. No --database-url, no project ref, no .env read; it talks
 *   only to the container it created (named aw-b2fix-…), through `docker exec`, and removes it in `finally`.
 * ★ EXITS 2 WITHOUT DOCKER.
 *
 * Usage: node scripts/verifyLeadEvidenceTitle.mjs [--keep] [--migration <alternative 0076>] [--mutants [--shard k/n] [--only <text>]]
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
const BOOT = join(ROOT, 'db/bootstrap');
const MIGS = readdirSync(join(ROOT, 'db/migrations'));
const find = (prefix) => { const f = MIGS.find((m) => m.startsWith(prefix)); if (!f) throw new Error(`migration ${prefix}* not found`); return join(ROOT, 'db/migrations', f); };
const migArg = process.argv.indexOf('--migration');
const M0076 = migArg >= 0 && process.argv[migArg + 1] ? resolve(process.argv[migArg + 1]) : find('0076_');
const say = (m) => console.log(m);
const RUNBOOK = join(ROOT, 'docs/lead-evidence-title.md');
const runbookSql = (marker) => { const m = [...readFileSync(RUNBOOK, 'utf8').matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]).filter((b) => b.startsWith(`-- ${marker}`)); if (m.length !== 1) throw new Error(`runbook block "${marker}" found ${m.length} times`); return m[0]; };

const TITLE_KEY = "'title', case when s.shown = 'title' then d.title else null end,";
const FILTER = "and s.shown in ('row', 'title')), '[]'::jsonb))";
const SHOWN = 'cross join lateral (select public.vault_document_disclosure(e.doc_id) as shown) s';

// ── --mutants: each deliberately broken copy of 0076 must make this same verification FAIL (exit 1) ──
if (process.argv.includes('--mutants')) {
  const src = readFileSync(find('0076_'), 'utf8');
  const MUTANTS = [
    ['the title is returned whenever the document is listed (the original 0073 defect)', (s) => s.replace(TITLE_KEY, "'title', d.title,")],
    ["'row' is treated as 'title' (a masked row shows its real title)", (s) => s.replace(TITLE_KEY, "'title', case when s.shown in ('row', 'title') then d.title else null end,")],
    ["an attachment the Vault shows no row for is still listed", (s) => s.replace(FILTER, "and s.shown in ('none', 'row', 'title')), '[]'::jsonb))")],
    ["an attachment the Vault shows no row for is listed with nulls", (s) => s.replace("'doc_id', e.doc_id,", "'doc_id', case when s.shown = 'none' then null else e.doc_id end,").replace(FILTER, "and true), '[]'::jsonb))")],
    ['the document id is withheld at a tier that permits the row', (s) => s.replace("'doc_id', e.doc_id,", "'doc_id', case when s.shown = 'title' then e.doc_id else null end,")],
    ['a withheld title comes back as a placeholder string', (s) => s.replace(TITLE_KEY, "'title', case when s.shown = 'title' then d.title else 'Protected Document' end,")],
    ["a masked row is left out (the row rule is treated as 'title only')", (s) => s.replace(FILTER, "and s.shown = 'title'), '[]'::jsonb))")],
    ['the disclosure is asked about the lead, not the document', (s) => s.replace(SHOWN, "cross join lateral (select case when public.vault_document_disclosure(e.doc_id) is null then 'none' else 'title' end as shown) s")],
    ['reviewable is true for everything listed', (s) => s.replace("'reviewable', public.asset_lead_can_review_document(e.doc_id, l.estate_id, v_uid))\n                              order by e.attached_at, e.doc_id)\n                         from public.asset_lead_evidence e\n                         join public.documents d on d.id = e.doc_id\n                         cross join", "'reviewable', true)\n                              order by e.attached_at, e.doc_id)\n                         from public.asset_lead_evidence e\n                         join public.documents d on d.id = e.doc_id\n                         cross join")],
    ['the evidence order is reversed', (s) => s.replace("order by e.attached_at, e.doc_id)\n                         from public.asset_lead_evidence e\n                         join public.documents d on d.id = e.doc_id\n                         cross join", "order by e.attached_at desc, e.doc_id desc)\n                         from public.asset_lead_evidence e\n                         join public.documents d on d.id = e.doc_id\n                         cross join")],
    ['a count of the attachments is added to the row', (s) => s.replace("'assigned', l.assigned_professional_id is not null,", "'assigned', l.assigned_professional_id is not null, 'evidence_total', (select count(*) from public.asset_lead_evidence z where z.lead_id = l.id),")],
    ['the lead list is no longer revoked from anon', (s) => s.replace('revoke execute on function public.list_asset_leads(uuid) from public, anon, service_role;', 'revoke execute on function public.list_asset_leads(uuid) from public, service_role;')],
    ['a key outside the evidence changes (submitter_role dropped)', (s) => s.replace("'submitter_role', l.submitter_role,", '')],
    ['the gate changes (an outsider is told leads are not open)', (s) => s.replace("if v_role is null then raise exception 'not_estate_participant' using errcode = '42501'; end if;", "if v_role is null then raise exception 'leads_not_open' using errcode = 'P0001'; end if;")],
    ['0076 does not re-create the function at all (0073 stays in place)', (s) => s.replace(/create or replace function public\.list_asset_leads[\s\S]*?\$function\$;\n/, '')],
  ];
  const shardArg = process.argv.indexOf('--shard');
  const [shardK, shardN] = shardArg >= 0 ? (process.argv[shardArg + 1] ?? '').split('/').map(Number) : [1, 1];
  if (!(Number.isInteger(shardK) && Number.isInteger(shardN) && shardN >= 1 && shardK >= 1 && shardK <= shardN)) { console.error('REFUSED — --shard expects k/n with 1 <= k <= n'); process.exit(2); }
  const onlyArg = process.argv.indexOf('--only');
  const only = onlyArg >= 0 ? (process.argv[onlyArg + 1] ?? '') : '';
  const SELECTED = MUTANTS.filter((m, i) => i % shardN === shardK - 1 && m[0].includes(only));
  if (SELECTED.length === 0) { console.error('REFUSED — no mutant selected'); process.exit(2); }
  const dir = mkdtempSync(join(tmpdir(), 'aw-b2fix-0076-mutants-'));
  let survived = 0, broken = 0;
  try {
    for (const [name, mutate] of SELECTED) {
      const out = mutate(src);
      if (out === src) { broken += 1; say(`  FAIL mutant did not apply: ${name}`); continue; }
      const p = join(dir, 'mutant.sql'); writeFileSync(p, out);
      const r = spawnSync(process.execPath, [SELF, '--migration', p], { encoding: 'utf8', timeout: 900_000 });
      const failed = (r.stdout.match(/^  FAIL .*$/gm) ?? []);
      if (r.status === 1 && failed.length > 0) say(`  killed   ${name} — ${failed.length} check(s) failed, first: ${failed[0].trim().slice(5, 150)}`);
      else { survived += 1; say(`  SURVIVED ${name} (exit ${r.status})\n${(r.stderr || '').slice(0, 400)}`); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  say(`\nmutants: ${SELECTED.length}${shardN > 1 ? ` (shard ${shardK}/${shardN})` : ''} of ${MUTANTS.length} · killed ${SELECTED.length - survived - broken} · survived ${survived} · not applied ${broken}`);
  process.exit(survived + broken === 0 ? 0 : 1);
}

const CONTAINER = `aw-b2fix-title-${process.pid}`;
const KEEP = process.argv.includes('--keep');
const rm = () => { if (!KEEP) spawnSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' }); };   // only the container this run created, by exact name
const exec = (args, input) => spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-v', 'ON_ERROR_STOP=1', '-q', ...args, '-f', '-'], { input, encoding: 'utf8' });
const psql = (sql) => exec([], sql);
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed: ${((r.stderr || '') + (r.stdout || '')).replace(/\s+/g, ' ').slice(0, 600)}`); };
const errOf = (r) => ((r.stderr || '').split('\n').find((l) => /ERROR:/.test(l)) ?? 'error').replace(/^.*ERROR:\s*/, '').trim();
const run = (uid, sql, pre = '') => {
  const head = uid == null ? `select set_config('app.uid', '', false);` : `select set_config('app.uid', '${uid}', false);\nset role authenticated;`;
  const r = exec(['-tA', '-F', '\t'], `${pre}\n${head}\n\\echo <<R>>\n${sql.trim().replace(/;?$/, ';')}`);
  if (r.status !== 0) return { ok: false, err: errOf(r), rows: [] };
  const after = r.stdout.slice(r.stdout.indexOf('<<R>>') + 5);
  return { ok: true, err: '', rows: after.split('\n').filter((l) => l.length > 0).map((l) => l.split('\t')) };
};
const q = (sql) => { const r = run(null, sql); if (!r.ok) throw new Error(`query failed: ${sql.slice(0, 160)}\n${r.err}`); return (r.rows.pop() ?? [''])[0]; };
const as = (uid, sql) => { const r = run(uid, sql); return r.ok ? (r.rows[0]?.[0] ?? '') : `refused:${r.err}`; };
const lit = (s) => (s == null ? 'null' : `'${String(s).replace(/'/g, "''")}'`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fullError = (uid, sql) => { const r = exec(['-tA', '-v', 'VERBOSITY=verbose'], `select set_config('app.uid', '${uid}', false);\nset role authenticated;\n${sql.trim().replace(/;?$/, ';')}`); return r.status === 0 ? 'NO ERROR' : (r.stderr || '').replace(/^psql:<stdin>:\d+: /gm, '').trim(); };

let failures = 0, checks = 0;
const check = (ok, what) => { checks += 1; if (!ok) failures += 1; say(`${ok ? '  ok  ' : '  FAIL'} ${what}`); };
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);

// SYNTHETIC identities.
const U = (n) => `0a760000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER = U(1), EXEC = U(2), RILEY = U(3), PRO = U(4), PRO2 = U(5), STRANGER = U(6);
const ESTATE = '0e760000-0000-4000-8000-000000000001';
const D = (n) => `0d760000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DOC_R = D(1), DOC_X = D(2), DOC_OWN = D(3), DOC_P = D(4), DOC_L = D(5), DOC_S = D(6);
const T = { [DOC_R]: 'Regression statement QVZK-7631', [DOC_X]: 'Matrix statement WJHP-4302', [DOC_OWN]: 'Own upload RTGS-2108', [DOC_P]: 'Professional note MNBV-5521', [DOC_L]: 'Leak demonstration LKXQ-8890', [DOC_S]: 'Shared policy PLCY-1144' };
const G = (n) => `0b760000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const G_R = G(1), G_X = G(2), G_L = G(3), G_PR = G(4), G_PP = G(5), G_PS = G(6), G_ES = G(7);

const docRow = (id, owner, kind = 'vault') => `insert into public.documents (id, estate_id, owner_id, doc_type, doc_subtype, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${id}', '${ESTATE}', '${owner}', 'insurance', 'insurance_policy', ${lit(T[id])}, 'estates/${ESTATE}/${kind}/${id}.pdf', 'application/pdf', 1024, false, 'low');`;
const grant = (id, who, role, { doc = null, tier }) => `insert into public.access_grants (${id ? 'id, ' : ''}estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values (${id ? `'${id}', ` : ''}'${ESTATE}', '${who}', '${role}', ${doc ? `'${doc}'` : 'null'}, ${doc ? 'null' : `'estate_documents'`}, '${tier}', 'immediately', 'active', '${OWNER}');`;
const member = (user, role) => `insert into public.estate_memberships (estate_id, user_id, role, status, approved_at) values ('${ESTATE}', '${user}', '${role}', 'approved', now());`;

const listSql = `select public.list_asset_leads('${ESTATE}')`;
const listOf = (uid) => { const r = run(uid, listSql); if (!r.ok) return { refused: r.err }; return { raw: r.rows[0][0], ...JSON.parse(r.rows[0][0]) }; };
const leadIn = (ans, id) => (ans.leads ?? []).find((l) => l.id === id) ?? null;
const real = (uid, sql, what) => { const v = as(uid, sql); if (String(v).startsWith('refused:')) throw new Error(`fixture step failed (${what}): ${v}`); return v; };

try {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    console.error('✗ CANNOT VERIFY — Docker is not available. The rule must be EXECUTED, not described.');
    process.exit(2);
  }
  rm();
  must(spawnSync('docker', ['run', '-d', '--name', CONTAINER, '-e', 'POSTGRES_PASSWORD=verify', 'postgres:16'], { encoding: 'utf8' }), 'docker run');
  for (let i = 0; i < 60; i++) { if (spawnSync('docker', ['exec', CONTAINER, 'pg_isready', '-U', 'postgres'], { stdio: 'ignore' }).status === 0) break; await sleep(1000); }
  await sleep(1500);
  must(psql(readFileSync(join(BOOT, 'testing/PLATFORM_SHIM_NOT_PRODUCTION.sql'), 'utf8')), 'platform shim');
  const phases = readdirSync(BOOT).filter((f) => /^\d+_.*\.sql$/.test(f)).sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]));
  for (const f of phases) must(psql(readFileSync(join(BOOT, f), 'utf8')), `bootstrap ${f}`);
  for (const p of ['0064_', '0065_', '0066_', '0067_', '0068_', '0069_', '0071_', '0072_']) must(psql(readFileSync(find(p), 'utf8')), `migration ${p}`);
  must(psql(`alter table storage.objects add column if not exists metadata jsonb, add column if not exists created_at timestamptz default now();
    insert into storage.buckets (id, name) values ('documents', 'documents') on conflict do nothing;
    create or replace function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('app.uid', true), '')::uuid $fn$;
    alter role service_role bypassrls;
    -- ★ AS ON A HOSTED PROJECT: every new function and table in public is handed to the three API roles by default.
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`), 'verification overrides');
  must(exec(['-1'], readFileSync(find('0073_'), 'utf8')), '0073');
  must(exec(['-1'], readFileSync(find('0074_'), 'utf8')), '0074');
  for (const [id, email, name] of [[OWNER, 'owner', 'Dana Sample'], [EXEC, 'executor', null], [RILEY, 'riley', 'Riley Sample'], [PRO, 'pro', 'Avery Sample'], [PRO2, 'pro2', 'Blake Sample'], [STRANGER, 'stranger', 'Sam Sample']]) {
    must(psql(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', '${email}@example.test', now()) on conflict do nothing;
      insert into public.profiles (id, email, full_name) values ('${id}', '${email}@example.test', ${lit(name)}) on conflict (id) do update set full_name = excluded.full_name;`), 'user');
  }
  must(psql(`insert into public.estates (id, owner_id, name) values ('${ESTATE}', '${OWNER}', 'Elm Court Estate');
    insert into public.document_type (value, display_name) values ('insurance', 'Insurance') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('low', 'Low'), ('medium', 'Medium'), ('high', 'High'), ('restricted', 'Restricted'), ('sealed', 'Sealed') on conflict do nothing;
    insert into public.document_subtype (subtype, parent_doc_type, display_name) values ('insurance_policy', 'insurance', 'Insurance policy') on conflict do nothing;
    ${member(RILEY, 'beneficiary')} ${member(PRO, 'professional_delegate')} ${member(PRO2, 'professional_delegate')}
    insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${ESTATE}', '${EXEC}', 'executor', 'active', '${OWNER}');
    ${docRow(DOC_R, OWNER)} ${docRow(DOC_X, OWNER)} ${docRow(DOC_OWN, EXEC, 'claim-evidence')} ${docRow(DOC_P, OWNER)} ${docRow(DOC_L, OWNER)} ${docRow(DOC_S, OWNER)}
    ${grant(G_R, EXEC, 'beneficiary', { doc: DOC_R, tier: 'full_detail' })}
    ${grant(G_X, EXEC, 'beneficiary', { doc: DOC_X, tier: 'full_detail' })}
    ${grant(G_L, EXEC, 'beneficiary', { doc: DOC_L, tier: 'full_detail' })}
    ${grant(G_ES, EXEC, 'beneficiary', { doc: DOC_S, tier: 'full_detail' })}
    ${grant(G_PR, PRO, 'professional_delegate', { doc: DOC_R, tier: 'limited_detail' })}
    ${grant(G_PP, PRO, 'professional_delegate', { doc: DOC_P, tier: 'full_detail' })}
    ${grant(G_PS, PRO, 'professional_delegate', { doc: DOC_S, tier: 'full_detail' })}
    insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'released');`), 'synthetic estate, people, documents and grants');
  say(`bootstrap applied: ${phases.length} phases + 0064–0069, 0071, 0072, 0073, 0074`);

  // ══ fixture, through the real 0073 routines ══
  // Lead A: assigned to the professional; evidence R, X, OWN (executor), P (professional), S (both can see).
  const LEAD_A = real(RILEY, `select public.submit_asset_lead('${ESTATE}', 'Dana mentioned an account at a credit union', null)`, 'Riley reports lead A');
  // Lead B: the twin of A, never given R — what A must look like once R is gone.
  const LEAD_B = real(RILEY, `select public.submit_asset_lead('${ESTATE}', 'Dana mentioned an account at a credit union', null)`, 'Riley reports lead B');
  // Lead C: no evidence at all — the regression fixture for everything outside the evidence.
  const LEAD_C = real(RILEY, `select public.submit_asset_lead('${ESTATE}', 'A safe deposit box, maybe', 'Harbor Bank')`, 'Riley reports lead C');
  // Lead L: the leak demonstration.
  const LEAD_L = real(RILEY, `select public.submit_asset_lead('${ESTATE}', 'A pension statement exists', null)`, 'Riley reports lead L');
  for (const l of [LEAD_A, LEAD_B, LEAD_L]) real(EXEC, `select public.start_asset_lead_investigation('${l}')`, 'investigate');
  for (const l of [LEAD_A, LEAD_B]) real(EXEC, `select public.assign_asset_lead('${l}', '${PRO}')`, 'assign to the professional');
  real(EXEC, `select public.attach_asset_lead_evidence('${LEAD_A}', '${DOC_R}')`, 'executor attaches R to A');
  for (const l of [LEAD_A, LEAD_B]) {
    real(EXEC, `select public.attach_asset_lead_evidence('${l}', '${DOC_X}')`, 'executor attaches X');
    real(EXEC, `select public.attach_asset_lead_evidence('${l}', '${DOC_OWN}')`, 'executor attaches their own upload');
    real(PRO, `select public.attach_asset_lead_evidence('${l}', '${DOC_P}')`, 'professional attaches P');
    real(EXEC, `select public.attach_asset_lead_evidence('${l}', '${DOC_S}')`, 'executor attaches S');
  }
  real(EXEC, `select public.attach_asset_lead_evidence('${LEAD_L}', '${DOC_L}')`, 'executor attaches L');
  check(q(`select count(*) from public.asset_lead_evidence`) === '10' && q(`select count(*) from public.asset_leads`) === '4', 'the fixture holds 4 leads and 10 attachments, made through the real 0073 routines');

  // ══ P0 · 0073, before the correction: the defect, demonstrated; and the answers to compare against ══
  say('\n── P0 · before 0076: 0073\'s list on the same data ──');
  check(runbookSqlRow('preflight-0076') === '0|0', `the runbook preflight before applying: nothing missing, not applied (${runbookSqlRow('preflight-0076')})`);
  // The owner lowers L to limited detail (row, masked name) — through the real routine.
  const lowerL = as(OWNER, `select visibility_tier from public.update_document_grant('${G_L}', 'limited_detail')`);
  check(lowerL === 'limited_detail', `the owner lowers L's grant to limited detail through update_document_grant (${lowerL})`);
  const before = { exec: listOf(EXEC), pro: listOf(PRO), riley: listOf(RILEY), stranger: fullError(STRANGER, listSql), pro2: listOf(PRO2) };
  const leakItem = (leadIn(before.exec, LEAD_L)?.evidence ?? []).find((e) => e.doc_id === DOC_L);
  say(`     measured before (0073, L at limited detail): ${JSON.stringify(leakItem ?? null)}`);
  check(!!leakItem && leakItem.title === T[DOC_L] && before.exec.raw.includes(T[DOC_L]), '★ THE DEFECT, DEMONSTRATED: under 0073 the executor\'s lead list carries L\'s REAL title although the Vault lists L for them only under a masked name');

  // ══ P · applying 0076 ══
  say('\n── P · 0076 applies twice and changes only list_asset_leads ──');
  const others = () => q(`select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc) || coalesce(p.proacl::text, '-') || p.provolatile::text || p.prosecdef::text, ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname <> 'list_asset_leads'`);
  const relations = () => q(`select md5(coalesce(string_agg(c.oid::regclass::text || c.relkind::text || coalesce(c.relacl::text, '-') || c.relrowsecurity::text, ',' order by c.oid::regclass::text), '')) || ':' || (select count(*) from pg_policies) || ':' || (select count(*) from pg_trigger where not tgisinternal) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public', 'storage')`);
  const body73 = q(`select md5(prosrc) from pg_proc where proname = 'list_asset_leads'`);
  const othersBefore = others(), relationsBefore = relations();
  const sql0076 = readFileSync(M0076, 'utf8');
  must(exec(['-1'], sql0076), '0076 as one transaction');
  must(exec(['-1'], sql0076), '0076 applied a second time');
  const POST = '1|1|1|1|1|0|0|0|0';
  check(runbookSqlRow('postcheck-0076') === POST, `the runbook postcheck answers as documented: ${runbookSqlRow('postcheck-0076')}`);
  check(runbookSqlRow('preflight-0076') === '0|1', 'the preflight now reports 0076 as applied (and told 0073\'s body apart from it)');
  check(others() === othersBefore, 'every other routine in public — body, privileges, volatility, security — is exactly as it was (attach, detach, verify and 0074\'s helper included)');
  check(relations() === relationsBefore, 'no table, privilege, RLS setting, policy or trigger changed');
  check(q(`select md5(prosrc) from pg_proc where proname = 'list_asset_leads'`) !== body73, 'list_asset_leads itself was re-created');

  // ══ 6 · regression: everything outside the evidence titles is unchanged ══
  say('\n── 6 · regression: the same data, before and after ──');
  const after = { exec: listOf(EXEC), pro: listOf(PRO), riley: listOf(RILEY), stranger: fullError(STRANGER, listSql), pro2: listOf(PRO2) };
  const leakAfter = (leadIn(after.exec, LEAD_L)?.evidence ?? []).find((e) => e.doc_id === DOC_L);
  say(`     measured after  (0076, L at limited detail): ${JSON.stringify(leakAfter ?? null)}`);
  check(!!leakAfter && leakAfter.title === null && !after.exec.raw.includes(T[DOC_L]), '★ THE CORRECTION, ON THE SAME DATA: L is still listed for the executor, with its title withheld, and the title is nowhere in the answer');
  const untitled = (ans) => JSON.stringify({ viewer: ans.viewer, leads: (ans.leads ?? []).map((l) => ({ ...l, evidence: l.evidence?.map((e) => ({ doc_id: e.doc_id, reviewable: e.reviewable })) })) });
  check(untitled(before.exec) === untitled(after.exec) && untitled(before.pro) === untitled(after.pro), 'for the executor and the professional, every lead, key, order, document id and reviewable flag is identical before and after — only titles differ');
  check(before.riley.raw === after.riley.raw && before.pro2.raw === after.pro2.raw && before.stranger === after.stranger && /not_estate_participant/.test(after.stranger), "the reporter's answer, an unassigned professional's answer and a stranger's refusal are byte-identical before and after");
  check(same(leadIn(before.exec, LEAD_C), leadIn(after.exec, LEAD_C)) && leadIn(after.exec, LEAD_C)?.evidence?.length === 0, 'a lead with no evidence is byte-identical before and after');
  const titledChanged = (b, a) => (b.leads ?? []).flatMap((l) => (l.evidence ?? []).map((e) => [l.id, e])).filter(([lid, e]) => { const x = (leadIn(a, lid)?.evidence ?? []).find((y) => y.doc_id === e.doc_id); return x && x.title !== e.title; }).length;
  check(titledChanged(before.exec, after.exec) > 0 && titledChanged(before.pro, after.pro) > 0, 'positive control: some titles DID change, for both viewers — the comparison above is not vacuous');

  // ══ F · db/functions/asset_leads.sql applied BY ITSELF on a database that already has 0076 ══
  // The file defines list_asset_leads ONCE, with 0076's text. It must keep the Vault title rule however it is
  // applied — and wherever it is STOPPED. L is still at limited detail here: the Vault lists it for the
  // executor under a masked name, so the earlier rule, were it ever installed, would show L's real title.
  // ★ EVERY READ BELOW IS A SEPARATE DATABASE SESSION. `q`, `listOf` and `exec` each start their own psql
  //   process, so a read sees only what an earlier process COMMITTED — never the applying session's own state.
  // Sections 1–5 below then run on the database this section leaves behind.
  say('\n── F · re-applying the asset-lead function file by itself keeps the Vault title rule ──');
  // ★ 0082 FIRST. The function file carries 0082's review helper (the Vault's own file-open decision), so the
  //   database it is re-applied to is one that has 0082 — as any database holding that file's contents does.
  //   What 0082 does is proven in scripts/verifyLeadConfirmationVaultOpen.mjs; here it must change that one
  //   helper and nothing else, and every "nothing else changed" reference below is taken after it.
  const helperMd5 = () => q(`select md5(prosrc) from pg_proc where proname = 'asset_lead_can_review_document'`);
  const othersButHelper = () => q(`select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc) || coalesce(p.proacl::text, '-') || p.provolatile::text || p.prosecdef::text, ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname not in ('list_asset_leads', 'asset_lead_can_review_document')`);
  const helper73 = helperMd5(), restBefore82 = othersButHelper(), listBefore82 = q(`select md5(prosrc) from pg_proc where proname = 'list_asset_leads'`), relationsBefore82 = relations();
  must(exec(['-1'], readFileSync(find('0082_'), 'utf8')), '0082');
  must(exec(['-1'], readFileSync(find('0082_'), 'utf8')), '0082 applied a second time');
  check(helperMd5() !== helper73 && othersButHelper() === restBefore82 && q(`select md5(prosrc) from pg_proc where proname = 'list_asset_leads'`) === listBefore82 && relations() === relationsBefore82, 'F · 0082 applies twice and re-creates the review helper and NOTHING else: list_asset_leads, every other routine, and every table, privilege, policy and trigger are as they were');
  const othersWith0082 = others();
  const fnFile = (f) => readFileSync(join(ROOT, 'db/functions', f), 'utf8');
  const bodyNow = () => q(`select md5(prosrc) from pg_proc where proname = 'list_asset_leads'`);
  const which = (m) => (m === body76 ? '0076' : m === body73 ? '0073' : 'other');
  const seenL = () => { const a = listOf(EXEC); return { item: (leadIn(a, LEAD_L)?.evidence ?? []).find((e) => e.doc_id === DOC_L) ?? null, raw: a.raw ?? '' }; };
  const withheld = (v) => !!v.item && v.item.doc_id === DOC_L && v.item.title === null && !v.raw.includes(T[DOC_L]);
  const body76 = bodyNow(), othersF = others(), relationsF = relations();
  check(body76 !== body73 && withheld(seenL()), 'F · precondition: 0076 is installed and L is listed for the executor with its title withheld');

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
  const stmts = statementsOf(fnFile('asset_leads.sql'));
  const isListDef = (x) => /create\s+(or\s+replace\s+)?function\s+public\.list_asset_leads\(/.test(x.replace(/--[^\n]*/g, ''));
  const defAt = stmts.map((x, i) => (isListDef(x) ? i : -1)).filter((i) => i >= 0);
  check(stmts.length > 40 && stmts.join('').replace(/\s+/g, '') === fnFile('asset_leads.sql').replace(/\s+/g, '').slice(-stmts.join('').replace(/\s+/g, '').length), `F · the file was split into ${stmts.length} statements, and together they are the file's own text`);
  check(defAt.length === 1, `F · exactly one of those statements defines list_asset_leads (statement ${defAt[0] + 1} of ${stmts.length})`);
  /** One statement, in its own session, committed when that session ends. */
  const one = (x) => spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', '-'], { input: x, encoding: 'utf8' });

  // I · INTERRUPTED. Statement by statement, each committed on its own, up to and including the statement that defines
  //     list_asset_leads — the point where a file carrying 0073's definition first makes the earlier rule visible — and STOP.
  let sent = 0, sendErr = '';
  for (const x of stmts.slice(0, defAt[0] + 1)) { const r = one(x); if (r.status !== 0) { sendErr = errOf(r); break; } sent += 1; }
  const stopBody = bodyNow(), stopView = seenL();
  say(`     measured, STOPPED after statement ${sent} of ${stmts.length} (list_asset_leads just defined), read from another session: body ${which(stopBody)} · L ${JSON.stringify(stopView.item ? { title: stopView.item.title } : null)}`);
  check(sent === defAt[0] + 1 && sendErr === '', `FI · the file was applied statement by statement and stopped after statement ${defAt[0] + 1}; the remaining ${stmts.length - defAt[0] - 1} were never sent`);
  check(stopBody === body76, 'FI · ★ INTERRUPTED: the committed list_asset_leads, read from another session, is the 0076 body');
  check(withheld(stopView), 'FI · ★ INTERRUPTED: the limited-detail attachment is PRESENT with its title WITHHELD, and the title is nowhere in the answer');
  check(others() === othersF && relations() === relationsF, 'FI · INTERRUPTED: every other routine, table, privilege, policy and trigger is exactly as it was');

  // 1 · COMPLETED, as one batch.
  must(exec(['-1'], fnFile('asset_leads.sql')), 'db/functions/asset_leads.sql by itself, as one batch');
  const f1 = seenL();
  say(`     measured after asset_leads.sql by itself, COMPLETED (one batch): body ${which(bodyNow())} · L ${JSON.stringify(f1.item ? { title: f1.item.title } : null)}`);
  check(bodyNow() === body76 && withheld(f1), 'F1 · ★ COMPLETED as one batch: the 0076 body, and the limited-detail attachment still present with its title withheld');
  check(others() === othersF && relations() === relationsF, 'F1 · every other routine, table, privilege, policy and trigger is exactly as it was before this section');

  // 2 · COMPLETED statement by statement — and read from another session after EVERY statement, so no stopping point is left unexamined.
  const bad = []; let ran = 0;
  for (const [i, x] of stmts.entries()) {
    const r = one(x); if (r.status !== 0) { bad.push(`statement ${i + 1} failed: ${errOf(r)}`); break; }
    ran += 1;
    const b = bodyNow(); if (b !== body76) { bad.push(`after statement ${i + 1}: body ${which(b)}`); continue; }
    if (!withheld(seenL())) bad.push(`after statement ${i + 1}: the title is not withheld`);
  }
  check(ran === stmts.length && bad.length === 0, `F2 · ★ COMPLETED statement by statement: after each of the ${stmts.length} statements the committed routine is the 0076 body and the title is withheld${bad.length ? ` — ${bad.slice(0, 3).join(' ; ')}` : ''}`);
  check(others() === othersF && relations() === relationsF, 'F2 · and nothing else changed');

  // 3 · COMPLETED, the documented order on a reset: asset_leads.sql → death_evidence_read.sql → lead_evidence_title.sql.
  for (const f of ['asset_leads.sql', 'death_evidence_read.sql', 'lead_evidence_title.sql']) must(exec(['-1'], fnFile(f)), `db/functions/${f}`);
  check(bodyNow() === body76 && withheld(seenL()) && others() === othersF && relations() === relationsF, 'F3 · COMPLETED three-file order: the 0076 body, the title withheld, nothing else changed');

  // Positive control, and the command that STAYS unsafe: MIGRATION 0073 re-applied by itself still carries its own
  // definition. The same reads that passed above must be able to see the earlier rule — and they do.
  must(exec(['-1'], readFileSync(find('0073_'), 'utf8')), 're-apply migration 0073 by itself');
  const reg = seenL();
  say(`     measured after MIGRATION 0073 by itself: body ${which(bodyNow())} · L ${JSON.stringify(reg.item ? { title: reg.item.title } : null)}`);
  check(bodyNow() === body73 && !!reg.item && reg.item.title === T[DOC_L], 'F · positive control: re-applying MIGRATION 0073 by itself restores the earlier body and SHOWS the masked title — that command remains unsafe');
  must(exec(['-1'], fnFile('asset_leads.sql')), 'repair with db/functions/asset_leads.sql');
  check(bodyNow() === body76 && withheld(seenL()) && others() === othersF && relations() === relationsF, 'F · and db/functions/asset_leads.sql by itself repairs it: the 0076 body, the title withheld, nothing else changed');
  check(runbookSqlRow('postcheck-0076') === POST && runbookSqlRow('preflight-0076') === '0|1', 'F · the runbook postcheck and preflight read the database as 0076 applied');

  // ══ the Vault's own answer, for one person, beside the lead list read in the same call ══
  const V = await import(join(ROOT, 'lib/vault/documentDisclosure.ts'));
  const both = (uid, pre = '') => {
    const r = exec(['-tA', '-F', '\t'], `${pre}\nselect set_config('app.uid', '${uid}', false);\nset role authenticated;
\\echo <<DOCS>>
select id, owner_id, title from public.documents where estate_id = '${ESTATE}' order by created_at desc;
\\echo <<GRANTS>>
select coalesce(document_id::text, ''), coalesce(category, ''), visibility_tier from public.access_grants where estate_id = '${ESTATE}' and grantee_user_id = '${uid}' and status = 'active';
\\echo <<READER>>
${listSql};`);
    if (r.status !== 0) return { error: errOf(r) };
    const part = (from, to) => r.stdout.slice(r.stdout.indexOf(from) + from.length, to ? r.stdout.indexOf(to) : undefined).split('\n').filter((l) => l.length > 0).map((l) => l.split('\t'));
    const rows = part('<<DOCS>>', '<<GRANTS>>').map(([id, owner_id, title]) => ({ id, owner_id, title }));
    const grants = part('<<GRANTS>>', '<<READER>>').map(([document_id, category, visibility_tier]) => ({ document_id: document_id || null, category: category || null, visibility_tier }));
    const tierOf = V.effectiveTierResolver(grants, uid);
    const raw = part('<<READER>>')[0]?.[0] ?? ''; let reader; try { reader = JSON.parse(raw); } catch { return { error: `unparseable: ${raw}` }; }
    /** What the Vault shows this person for one document: null (no row) or { doc_id, title|null }. */
    const vault = (doc) => { const row = rows.find((x) => x.id === doc); return row ? { doc_id: doc, title: V.showsRealTitle(tierOf(row)) ? row.title : null } : null; };
    /** What the lead list says about one attachment: null (absent) or { doc_id, title }. */
    const item = (lead, doc) => { const l = (reader.leads ?? []).find((x) => x.id === lead); const e = (l?.evidence ?? []).find((x) => x.doc_id === doc); return e ? { doc_id: e.doc_id, title: e.title } : null; };
    return { rows, grants, raw, reader, vault, item };
  };
  const asOwner = run(OWNER, `select count(*) from public.documents where estate_id = '${ESTATE}'`), execGrants = run(EXEC, `select count(*) from public.access_grants where estate_id = '${ESTATE}' and grantee_user_id = '${EXEC}' and status = 'active'`);
  check(asOwner.ok && asOwner.rows[0][0] === '6' && execGrants.ok && execGrants.rows[0][0] === '4', 'the Vault\'s two reads work under RLS here: the owner is served all 6 documents, the executor reads their own 4 grants');

  // ══ 1–3 · one document, as its access goes from full, to a masked row, to nothing ══
  say('\n── 1–3 · the executor\'s view of R: full detail → lowered → revoked, on the real lead list ──');
  const s1 = both(EXEC);
  say(`     measured 1 (full detail):    ${JSON.stringify(s1.item(LEAD_A, DOC_R))}`);
  check(!s1.error && same(s1.item(LEAD_A, DOC_R), { doc_id: DOC_R, title: T[DOC_R] }) && same(s1.vault(DOC_R), { doc_id: DOC_R, title: T[DOC_R] }), '1 · full detail: R is listed with its real title, as the Vault shows it');
  check(!s1.error && s1.raw.includes(T[DOC_R]), '1 · positive control: the title string IS found in the serialized response (the search below can see it)');
  const lowered = as(OWNER, `select visibility_tier from public.update_document_grant('${G_R}', 'limited_detail')`);
  const s2 = both(EXEC);
  say(`     measured 2 (limited detail): ${JSON.stringify(s2.item(LEAD_A, DOC_R))}`);
  check(lowered === 'limited_detail' && !s2.error && same(s2.vault(DOC_R), { doc_id: DOC_R, title: null }), '2 · the owner lowered R to limited detail through the real routine: the Vault still lists the row, under a masked name');
  check(!s2.error && !s2.raw.includes(T[DOC_R]) && !/QVZK|Protected Document/.test(s2.raw), '2 · on the next read the real title appears NOWHERE in the entire serialized response, and no placeholder stands in for it');
  check(!s2.error && same(s2.item(LEAD_A, DOC_R), { doc_id: DOC_R, title: null }), '2 · the attachment remains, with its document id and a null title');
  const revokeCall = as(OWNER, `select count(*) from public.revoke_document_grant('${G_R}')`);
  const revoked = !String(revokeCall).startsWith('refused:') && q(`select status from public.access_grants where id = '${G_R}'`) === 'revoked' ? 't' : `no (${revokeCall})`;
  const s3 = both(EXEC);
  const A3 = leadIn(s3.reader, LEAD_A), B3 = leadIn(s3.reader, LEAD_B);
  say(`     measured 3 (no access):      ${JSON.stringify(s3.item(LEAD_A, DOC_R))}`);
  check(revoked === 't' && !s3.error && s3.vault(DOC_R) === null && s3.item(LEAD_A, DOC_R) === null, '3 · the owner revoked R through the real routine: the Vault shows no row, and the attachment is GONE from the lead');
  check(!s3.error && !s3.raw.includes(T[DOC_R]) && !s3.raw.includes(DOC_R), '3 · neither R\'s title nor its document id is anywhere in the response');
  const strip = (l) => { if (!l) return null; const { id, submitted_at, ...rest } = l; return rest; };
  check(!!A3 && !!B3 && same(strip(A3), strip(B3)), '3 · ★ lead A, which HAD R, is now indistinguishable from its twin lead B, which never did: every key, the evidence list and its order are identical (only the lead\'s own id and time differ)');
  check(q(`select count(*) from public.asset_lead_evidence where lead_id = '${LEAD_A}' and doc_id = '${DOC_R}'`) === '1', '3 · and the attachment itself still exists — it is withheld from this viewer, not removed');
  check(!/count|total|hidden|withheld/i.test(Object.keys(A3 ?? {}).join(' ')), '3 · no key counts or hints at withheld attachments');

  // ══ 5 · own upload, and the professional's view ══
  say('\n── 5 · the executor\'s own upload, and the assigned professional ──');
  say(`     measured 5 (own upload):     ${JSON.stringify(s3.item(LEAD_A, DOC_OWN))}`);
  check(!s3.error && same(s3.item(LEAD_A, DOC_OWN), { doc_id: DOC_OWN, title: T[DOC_OWN] }), '5 · the executor\'s own upload keeps its title, with no grant of any kind');
  const p = both(PRO);
  const pv = [DOC_R, DOC_X, DOC_OWN, DOC_P, DOC_S].map((doc) => ({ doc, item: p.item(LEAD_A, doc), vault: doc === DOC_P ? 'own-or-granted' : p.vault(doc) }));
  say(`     measured 5 (professional):   ${pv.map((x) => `${Object.keys(T).indexOf(x.doc)}:${JSON.stringify(x.item ? { title: x.item.title } : null)}`).join(' ')}`);
  check(!p.error && same(p.item(LEAD_A, DOC_R), p.vault(DOC_R)) && same(p.item(LEAD_A, DOC_R), { doc_id: DOC_R, title: null }), "5 · the professional holds limited detail on R: listed with its title withheld, as the Vault shows it to them");
  check(!p.error && p.item(LEAD_A, DOC_OWN) === null && p.vault(DOC_OWN) === null && p.item(LEAD_A, DOC_X) === null && p.vault(DOC_X) === null, "5 · the executor's upload and X, which the Vault does not show the professional, are absent from the professional's lead");
  check(!p.error && same(p.item(LEAD_A, DOC_S), { doc_id: DOC_S, title: T[DOC_S] }) && same(p.vault(DOC_S), { doc_id: DOC_S, title: T[DOC_S] }) && same(p.item(LEAD_A, DOC_P), { doc_id: DOC_P, title: T[DOC_P] }), '5 · documents the professional holds at full detail are listed with their titles');
  check(!p.error && !p.raw.includes(T[DOC_R]) && !p.raw.includes(T[DOC_OWN]) && !p.raw.includes(DOC_OWN) && !p.raw.includes(T[DOC_X]), "5 · nothing in the professional's whole answer names a withheld title or an absent document");

  // ══ 4 · document grant × category grant, every pairing, against the Vault itself ══
  say('\n── 4 · document grant × category grant: the lead list equals the Vault for every pairing ──');
  const TIERS = [null, 'hidden', 'range_only', 'category_summary', 'limited_detail', 'full_detail'];
  const cells = [], differ = [], states = { title: 0, row: 0, none: 0 };
  for (const dTier of TIERS) for (const cTier of TIERS) {
    const pre = `delete from public.access_grants where estate_id = '${ESTATE}' and grantee_user_id = '${EXEC}' and (document_id = '${DOC_X}' or category = 'estate_documents');
      ${dTier ? grant(null, EXEC, 'beneficiary', { doc: DOC_X, tier: dTier }) : ''} ${cTier ? grant(null, EXEC, 'beneficiary', { tier: cTier }) : ''}`;
    const b = both(EXEC, pre);
    const c = { dTier, cTier, error: b.error, item: b.error ? 'error' : b.item(LEAD_A, DOC_X), vault: b.error ? 'error' : b.vault(DOC_X), raw: b.raw ?? '' };
    cells.push(c);
    if (c.error || !same(c.item, c.vault)) differ.push(`${dTier ?? '-'}/${cTier ?? '-'}: list ${JSON.stringify(c.item)} vault ${JSON.stringify(c.vault)} ${c.error ?? ''}`);
    else states[c.item === null ? 'none' : c.item.title ? 'title' : 'row'] += 1;
    if (!c.error && !(c.item && c.item.title) && c.raw.includes(T[DOC_X])) differ.push(`${dTier ?? '-'}/${cTier ?? '-'}: X's title is in the response text although it is not shown`);
  }
  const cell = (d, c) => cells.find((x) => x.dTier === d && x.cTier === c) ?? {};
  check(cells.length === 36 && differ.length === 0, `4 · all 36 pairings: what the lead list says about X equals what the Vault shows the same person${differ.length ? ` — DIFFERENCES: ${differ.slice(0, 4).join(' ; ')}` : ''}`);
  check(states.title > 0 && states.row > 0 && states.none > 0, `4 · and the pairings exercise all three outcomes (title ${states.title}, masked row ${states.row}, absent ${states.none})`);
  say(`     measured 4a (category full, document limited): list ${JSON.stringify(cell('limited_detail', 'full_detail').item)} · vault ${JSON.stringify(cell('limited_detail', 'full_detail').vault)}`);
  say(`     measured 4b (category limited, document full): list ${JSON.stringify(cell('full_detail', 'limited_detail').item)} · vault ${JSON.stringify(cell('full_detail', 'limited_detail').vault)}`);
  check(same(cell('limited_detail', 'full_detail').item, { doc_id: DOC_X, title: null }), '4a · a higher category grant with a lower document grant: the document grant decides — masked row, no title');
  check(same(cell('full_detail', 'limited_detail').item, { doc_id: DOC_X, title: T[DOC_X] }), '4b · a lower category grant with a higher document grant: the document grant decides — real title');

  // ══ privileges and the rollback ══
  say('\n── R · who may call, and the runbook rollback ──');
  check(/permission denied/.test(as(STRANGER, listSql).startsWith('refused:') ? (() => { const r = exec(['-tA'], `select set_config('app.uid', '', false); set role anon;\n${listSql};`); return r.stderr; })() : 'no'), 'anon cannot execute list_asset_leads');
  check(/permission denied/.test(exec(['-tA'], `set role authenticated;\nselect public.vault_document_disclosure('${DOC_X}');`).stderr ?? ''), "a signed-in client still cannot call 0074's internal helper directly");
  must(exec(['-1'], runbookSql('rollback-0076')), 'runbook rollback');
  check(q(`select md5(prosrc) from pg_proc where proname = 'list_asset_leads'`) === body73 && runbookSqlRow('preflight-0076') === '0|0', "the runbook rollback restores 0073 revision 2's list_asset_leads exactly (same body), and the preflight reads it as not applied");
  // ★ 0076 STATES ITS OWN PRIVILEGES. `create or replace` keeps whatever grants are there, so a database
  //   whose list_asset_leads was handed to anon must be put right by 0076's own revoke, not by luck.
  must(psql(`grant execute on function public.list_asset_leads(uuid) to anon, service_role;`), 'loosen the grants before re-applying');
  check(q(`select has_function_privilege('anon', 'public.list_asset_leads(uuid)', 'execute')::text`) === 'true', 'precondition: before re-applying, anon CAN execute list_asset_leads');
  must(exec(['-1'], sql0076), 're-apply after rollback');
  check(runbookSqlRow('postcheck-0076') === POST && others() === othersWith0082, 're-applying gives the same postcheck line and leaves everything else as it was');
} catch (e) {
  failures += 1;
  say(`  FAIL infrastructure: ${String(e.message ?? e).slice(0, 900)}`);
} finally {
  rm();
}

function runbookSqlRow(marker) { const r = run(null, runbookSql(marker)); if (!r.ok) throw new Error(`runbook ${marker}: ${r.err}`); return (r.rows[0] ?? []).join('|'); }

say(`\n${failures === 0 ? '✓' : '✗'} ${checks} checks · ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
