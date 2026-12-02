#!/usr/bin/env node
/**
 * VAULT FILE VIEWING — local verification (migration 0072).
 * ════════════════════════════════════════════════════════════════════════════════════════════════
 * Builds a throwaway Postgres container from db/bootstrap + 0065 + 0070 + 0072, seeds SYNTHETIC people
 * (fixed uuids, example.test addresses — nobody real) and proves the acceptance cases recorded with the
 * approved rule (mobile docs/open-product-decisions.md, "Opening a Vault file"), at the database:
 * who may open a file, that a loss of eligibility ends the approval for good, that an edit which never
 * changes eligibility ends nothing, that a replaced file needs fresh approval, that every refusal is
 * the same, and that the ending rule holds for a DIRECT table write and under two racing connections.
 *
 * It also proves the review corrections of 2026-12-01: the confirmation's five-part binding (checked
 * again after the lock), attempt vs release vs approval read as separate audit events, release only
 * under the SAME live approval and digest, and a content mismatch ending the approval.
 *
 * What it does NOT prove: anything about bytes. Computing the digest, the bounded read and the response
 * are the API's (test/vaultFileViewing.test.ts). Nothing here touches a deployed project.
 *
 * ★ IT CANNOT BE POINTED AT A REAL DATABASE. No --database-url, no project ref, no .env read; it talks
 *   only to the container it created, through `docker exec`, and removes it in `finally`.
 * ★ auth.uid() IS OVERRIDDEN TO READ A SESSION SETTING — verification-only, NOT production DDL.
 * ★ EXITS 2 WITHOUT DOCKER. A runner that cannot execute this fails rather than passing.
 * ★ POSITIVE CONTROLS FIRST: a served open is proven before any refusal is believed.
 *
 * Usage: node scripts/verifyVaultFileViewing.mjs [--keep] [--migration <alternative 0072>] [--mutants]
 */
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';

for (const f of ['--database-url', '--db-url', '--project-ref', '--linked', '--remote', '--production', '--host', '--dsn']) {
  if (process.argv.some((a) => a.split('=')[0] === f)) { console.error(`REFUSED — ${f} is not accepted. This verification only ever targets a container it creates itself.`); process.exit(2); }
}
const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), '..');
const BOOT = join(ROOT, 'db/bootstrap');
const MIGS = readdirSync(join(ROOT, 'db/migrations'));
const find = (prefix) => { const f = MIGS.find((m) => m.startsWith(prefix)); if (!f) throw new Error(`migration ${prefix}* not found`); return join(ROOT, 'db/migrations', f); };
const M0065 = find('0065_'), M0070 = find('0070_');
const migArg = process.argv.indexOf('--migration');
const M0072 = migArg >= 0 && process.argv[migArg + 1] ? resolve(process.argv[migArg + 1]) : find('0072_');
const say = (m) => console.log(m);
const RUNBOOK = join(ROOT, 'docs/vault-file-viewing.md');
/** A fenced sql block from the runbook, found by its first-line marker — so what runs here is what an operator would paste. */
const runbookSql = (marker) => { const m = [...readFileSync(RUNBOOK, 'utf8').matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]).filter((b) => b.startsWith(`-- ${marker} `)); if (m.length !== 1) throw new Error(`runbook block "${marker}" not found exactly once`); return m[0]; };

// ── --mutants: each deliberately broken copy of 0072 must make this same verification FAIL (exit 1) ──
if (process.argv.includes('--mutants')) {
  const src = readFileSync(find('0072_'), 'utf8');
  const MUTANTS = [
    ['the documents ending rule never fires', (s) => s.replace("when (old.sensitivity  is distinct from new.sensitivity", "when (false and old.sensitivity  is distinct from new.sensitivity")],
    ['the grants ending rule lives only in routines (trigger removed)', (s) => s.replace("when (old.document_id is not null or new.document_id is not null)", "when (false)")],
    ['a replaced file keeps its version', (s) => s.replace("new.file_version := old.file_version + 1;", "new.file_version := old.file_version;")],
    ['an ended approval can be reinstated', (s) => s.replace("if old.ended_at is not null then\n    raise exception 'file_view_approval_ended_is_final' using errcode = 'P0001';\n  end if;", "")],
    ['any tier is eligible', (s) => s.replace(" or g.visibility_tier <> 'full_detail' then", " then")],
    // NOT a mutant: dropping `g.document_id is null` from file_view_eligible changes nothing observable — a
    // category grant then fails the very next statement (no document row has a null id). It was run, it
    // survived, and it is recorded here as an EQUIVALENT mutant rather than quietly removed.
    ['the open ignores the file version', (s) => s.replace("if not found or a.file_version is distinct from d.file_version then return; end if;", "if not found then return; end if;")],
    ['the open skips the eligibility re-check', (s) => s.replace("if not public.file_view_eligible(a.grant_id) then return; end if;", "")],
    ['Allow does not compare the version the owner was shown', (s) => s.replace("if v_version is distinct from p_file_version then", "if false then")],
    ['Allow re-reads nothing after the lock and skips eligibility', (s) => s.replace("or not public.file_view_eligible(p_grant_id) then\n    raise exception 'file_view_not_eligible'", "or false then\n    raise exception 'file_view_not_eligible'")],
    ['ownership is not part of the binding check (a non-owner may have the file read, and ownership is not asked again after the lock)', (s) => s.replace("-- One answer for \"no such grant\" and \"not yours\", so the call is not an existence oracle.\n  if not found or not public.is_estate_owner(g.estate_id) then", "if not found then")],
    // NOT a mutant: removing Allow's OWN ownership check (the one before the lock) changes no outcome — the
    // binding check after the lock refuses the same caller. It exists so a non-owner cannot queue on an
    // estate's lock. Recorded as an EQUIVALENT mutant for outcomes rather than quietly left out.
    ['Allow looks at the binding BEFORE the lock and not after', (s) => s.replace("perform public.file_view_take_locks(g.estate_id);\n  -- AFTER the locks: ownership, the five-part binding, eligibility and the version, all asked again.\n  g := public.file_view_check_binding(p_estate_id, p_document_id, p_grantee_user_id, p_grant_id, p_file_version);", "g := public.file_view_check_binding(p_estate_id, p_document_id, p_grantee_user_id, p_grant_id, p_file_version);\n  perform public.file_view_take_locks(g.estate_id);")],
    ['the confirmation is not bound to the estate', (s) => s.replace("if g.estate_id is distinct from p_estate_id\n     or g.document_id", "if g.document_id")],
    ['the confirmation is not bound to the document', (s) => s.replace("\n     or g.document_id is distinct from p_document_id\n", "\n")],
    ['the confirmation is not bound to the person', (s) => s.replace("\n     or g.grantee_user_id is distinct from p_grantee_user_id then\n    raise exception 'file_view_binding_changed'", " then\n    raise exception 'file_view_binding_changed'")],
    ['claim evidence may be read for an approval', (s) => s.replace("if v_path is null or position('estates/' || g.estate_id::text || '/vault/' in v_path) <> 1 then", "if false then")],
    ['an approval read is recorded as an open attempt', (s) => s.replace("perform public.write_audit('document.file_view_approval_read'", "perform public.write_audit('document.file_open_attempted'")],
    ['an approval read is not recorded', (s) => s.replace("perform public.write_audit('document.file_view_approval_read'", "perform public.write_audit('document.file_noted'")],
    ['the release does not need the SAME approval', (s) => s.replace("if p_approval_id is null or r.approval_id is distinct from p_approval_id then return false; end if;", "")],
    ['the release does not compare the digest', (s) => s.replace("if r.content_sha256 is distinct from p_content_sha256 then\n      perform", "if false then\n      perform")],
    ['the release ignores the file version asked about', (s) => s.replace("if not found or r.file_version is distinct from p_file_version then return false; end if;", "if not found then return false; end if;")],
    ['a content mismatch refuses but does not end the approval', (s) => s.replace("where id = r.approval_id and ended_at is null\n      returning id into v_id;", "where false\n      returning id into v_id;\n      v_id := r.approval_id;")],
    ['a content mismatch is not audited', (s) => s.replace("perform public.write_audit('document.file_open_content_mismatch'", "perform public.write_audit('document.file_noted'")],
    ['a release is not recorded', (s) => s.replace("perform public.write_audit('document.file_open_released'", "perform public.write_audit('document.file_noted'")],
    ['an owner may be released under an approval id', (s) => s.replace("elsif p_approval_id is not null then\n    return false;", "elsif false then\n    return false;")],
    ['the attempt does not say which approval it is under', (s) => s.replace("r.content_sha256, v_max, r.approval_id, v_size;", "r.content_sha256, v_max, null::uuid, v_size;")],
    ['an open attempt substitutes the document row size when storage has none', (s) => s.replace("from storage.objects o where o.bucket_id = 'documents' and o.name = r.storage_path;", "from storage.objects o where o.bucket_id = 'documents' and o.name = r.storage_path;\n  v_size := coalesce(v_size, r.size_bytes);")],
    ['an approval read invents a size when storage has none', (s) => s.replace("from storage.objects o where o.bucket_id = 'documents' and o.name = v_path;", "from storage.objects o where o.bucket_id = 'documents' and o.name = v_path;\n  v_size := coalesce(v_size, 1024);")],
    ['the isolation guard is removed', (s) => s.replace("if current_setting('transaction_isolation') <> 'read committed' then", "if false then")],
    ['the release condition is not part of eligibility', (s) => s.replace("and coalesce(public.release_condition_satisfied(\n           g.release_condition, g.approved_at, 'standard', public.estate_lifecycle_state(g.estate_id)), false);", ";")],
    ['claim evidence is served through this door', (s) => s.replace("if d.storage_path is null or position('estates/' || d.estate_id::text || '/vault/' in d.storage_path) <> 1 then\n    return;\n  end if;", "")],
    ['clients may read the approvals table', (s) => s.replace("revoke all on table public.document_file_view_approvals from public, anon, authenticated, service_role;", "grant select on table public.document_file_view_approvals to authenticated;\ndrop policy if exists p_open on public.document_file_view_approvals;\ncreate policy p_open on public.document_file_view_approvals for select to authenticated using (true);")],
    ['a new approval can be recorded after the estate is released', (s) => s.replace("if public.release_condition_satisfied(\n          'after_verified_death', null, 'standard', public.estate_lifecycle_state(g.estate_id))\n     or not public.file_view_eligible(p_grant_id) then", "if not public.file_view_eligible(p_grant_id) then")],
    ['an open attempt is not recorded', (s) => s.replace("perform public.write_audit('document.file_open_attempted', 'documents', p_document_id", "perform public.write_audit('document.file_noted', 'documents', p_document_id")],
  ];
  const dir = mkdtempSync(join(tmpdir(), 'aw-0072-mutants-'));
  let survived = 0, broken = 0;
  try {
    for (const [name, mutate] of MUTANTS) {
      const out = mutate(src);
      if (out === src) { broken += 1; say(`  FAIL mutant did not apply: ${name}`); continue; }
      const p = join(dir, 'mutant.sql'); writeFileSync(p, out);
      const r = spawnSync(process.execPath, [SELF, '--migration', p], { encoding: 'utf8' });
      const failed = (r.stdout.match(/^  FAIL .*$/gm) ?? []);
      if (r.status === 1 && failed.length > 0) say(`  killed   ${name} — ${failed.length} check(s) failed, first: ${failed[0].trim().slice(5, 150)}`);
      else { survived += 1; say(`  SURVIVED ${name} (exit ${r.status})\n${(r.stderr || '').slice(0, 400)}`); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  say(`\nmutants: ${MUTANTS.length} · killed ${MUTANTS.length - survived - broken} · survived ${survived} · not applied ${broken}`);
  process.exit(survived + broken === 0 ? 0 : 1);
}

const CONTAINER = `aw-file-viewing-${process.pid}`;
const KEEP = process.argv.includes('--keep');
const rm = () => { if (!KEEP) spawnSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' }); };   // only the container this run created, by exact name
const exec = (args, input) => spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-v', 'ON_ERROR_STOP=1', '-q', ...args, '-f', '-'], { input, encoding: 'utf8' });
const psql = (sql) => exec([], sql);
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed:\n${(r.stderr || '').slice(0, 1500)}`); };
const errOf = (r) => ((r.stderr || '').split('\n').find((l) => /ERROR:/.test(l)) ?? 'error').replace(/^.*ERROR:\s*/, '').trim();
/** Run one statement and return its rows (tab separated), as postgres or as a signed-in synthetic user. Output is read AFTER a marker, never "the last line". */
const run = (uid, sql, pre = '') => {
  const head = uid == null ? `select set_config('app.uid', '', false);` : `select set_config('app.uid', '${uid}', false);\nset role authenticated;`;
  const r = exec(['-tA', '-F', '\t'], `${head}\n${pre}\n\\echo <<R>>\n${sql.trim().replace(/;?$/, ';')}`);
  if (r.status !== 0) return { ok: false, err: errOf(r), rows: [] };
  const after = r.stdout.slice(r.stdout.indexOf('<<R>>') + 5);
  return { ok: true, err: '', rows: after.split('\n').filter((l) => l.length > 0).map((l) => l.split('\t')) };
};
const q = (sql) => { const r = run(null, sql); if (!r.ok) throw new Error(`query failed: ${sql.slice(0, 160)}\n${r.err}`); return (r.rows.pop() ?? [''])[0]; };
const lit = (s) => (s == null ? 'null' : `'${String(s).replace(/'/g, "''")}'`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0, checks = 0;
const check = (ok, what) => { checks += 1; if (!ok) failures += 1; say(`${ok ? '  ok  ' : '  FAIL'} ${what}`); };

// ── synthetic identities ──
const U = (n) => `0a720000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER = U(1), RILEY = U(2), SAM = U(3), CAT = U(4), LOWER = U(5), PRO = U(6), STRANGER = U(7), OTHER_OWNER = U(8), BOTH = U(9);
const ESTATE = '0e720000-0000-4000-8000-000000000001', ESTATE2 = '0e720000-0000-4000-8000-000000000002';
const D = (n) => `0d720000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DOC1 = D(1), DOC2 = D(2), EVIDENCE = D(3), FOREIGN = D(4), OLDDOC = D(5);
const G = (n) => `0c720000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const G_R1 = G(1), G_S1 = G(2), G_R2 = G(3), G_CAT = G(4), G_LOW = G(5), G_PRO = G(6), G_BOTH_DOC = G(7), G_BOTH_CAT = G(8);
const vault = (d, token = '') => `estates/${ESTATE}/vault/${d}${token ? '-' + token : ''}.pdf`;
const SHA = (c) => c.repeat(64);
const REFUSED = 'file_not_available';

const open = (uid, d) => { const r = run(uid, `select opener || ':' || file_version || ':' || coalesce(content_sha256, '-') from public.authorize_document_file_open('${d}')`); return r.ok ? (r.rows[0]?.[0] ?? 'no_row') : `refused:${r.err}`; };
/** What the owner's confirmation names for this grant AS IT STANDS NOW (read as postgres), unless a test overrides a part of it. */
const bindingOf = (g, over = {}) => { const r = run(null, `select estate_id, coalesce(document_id::text, ''), grantee_user_id from public.access_grants where id = '${g}'`); const [estate, doc, person] = r.ok && r.rows[0] ? r.rows[0] : [ESTATE, '', U(999)]; return { estate, doc: doc || DOC1, person, ...over }; };
const bindArgs = (g, version, b) => `'${b.estate}', '${b.doc}', '${b.person}', '${g}', ${version}`;
const allowSql = (g, version, sha = SHA('a'), over = {}) => `select public.allow_document_file_view(${bindArgs(g, version, bindingOf(g, over))}, ${lit(sha)})`;
const allow = (uid, g, version, sha = SHA('a'), pre = '', over = {}) => { const r = run(uid, allowSql(g, version, sha, over), pre); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
/** The gate for the server's approval read: `path|stored size|ceiling|already allowed`, or the refusal. */
const approvalRead = (uid, g, version, over = {}) => { const r = run(uid, `select coalesce(storage_path, '-') || '|' || coalesce(stored_size_bytes::text, '-') || '|' || coalesce(max_upload_bytes::text, '-') || '|' || already_allowed from public.authorize_document_file_approval_read(${bindArgs(g, version, bindingOf(g, over))})`); return r.ok ? (r.rows[0]?.[0] ?? 'no_row') : `refused:${r.err}`; };
/** An attempt: `opener:version:approval id:stored size` (the approval the attempt was authorized under), or the refusal. */
const attempt = (uid, d) => { const r = run(uid, `select opener || ':' || file_version || ':' || coalesce(approval_id::text, '-') || ':' || coalesce(stored_size_bytes::text, '-') from public.authorize_document_file_open('${d}')`); return r.ok ? (r.rows[0]?.[0] ?? 'no_row') : `refused:${r.err}`; };
const release = (uid, d, v, approval, sha) => { const r = run(uid, `select public.release_document_file_open('${d}', ${v}, ${approval ? lit(approval) : 'null'}, ${lit(sha)})`); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
const liveApproval = (uid, d) => { const r = run(null, `select id || '|' || content_sha256 from public.document_file_view_approvals where grantee_user_id = '${uid}' and document_id = '${d}' and ended_at is null`); return r.ok && r.rows[0] ? r.rows[0][0].split('|') : [null, SHA('0')]; };
const turnOff = (uid, g) => { const r = run(uid, `select public.turn_off_document_file_view('${g}')`); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
/** The last look, asked the way a correct server asks it: under the caller's live approval (if any) and with that approval's digest. */
const confirm = (uid, d, v) => { const [id, sha] = liveApproval(uid, d); return release(uid, d, v, id, sha); };
const sees = (uid, d) => { const r = run(uid, `select count(*) from public.documents where id = '${d}'`); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
const hints = (uid) => { const r = run(uid, `select coalesce(string_agg(document_id::text, ',' order by document_id::text), '') from public.document_file_view_hints('${ESTATE}')`); return r.ok ? (r.rows[0]?.[0] ?? '') : `refused:${r.err}`; };   // an empty answer prints an empty line, which the row reader drops
const live = (g) => q(`select count(*) from public.document_file_view_approvals where grant_id = '${g}' and ended_at is null`);
const endedWhy = (g) => q(`select coalesce(string_agg(ended_reason, ',' order by ended_at), '') from public.document_file_view_approvals where grant_id = '${g}' and ended_at is not null`);
const version = (d) => q(`select file_version from public.documents where id = '${d}'`);
const audits = (action) => Number(q(`select count(*) from public.audit_logs where action = ${lit(action)}`));
const asOwner = (sql, pre = '') => run(OWNER, sql, pre);
const refusals = new Set();
const isRefused = (answer) => { if (typeof answer === 'string' && answer.startsWith('refused:')) { refusals.add(answer.slice(8)); return answer === `refused:${REFUSED}`; } return false; };

const grantRow = (id, grantee, role, { doc = null, category = null, tier = 'full_detail', rc = 'immediately', approved = false, estate = ESTATE, by = OWNER } = {}) =>
  `insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id, approved_at) values ('${id}', '${estate}', '${grantee}', ${lit(role)}, ${doc ? lit(doc) : 'null'}, ${lit(category)}, ${lit(tier)}, ${lit(rc)}, 'active', '${by}', ${approved ? 'now()' : 'null'});`;
const docRow = (id, title, path, { estate = ESTATE, owner = OWNER, sensitivity = 'high' } = {}) =>
  `insert into public.documents (id, estate_id, owner_id, doc_type, doc_subtype, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${id}', '${estate}', '${owner}', 'insurance', 'insurance_policy', ${lit(title)}, ${lit(path)}, 'application/pdf', 1024, false, ${lit(sensitivity)});`;
const putObject = (path) => must(psql(`insert into storage.objects (bucket_id, name, metadata) values ('documents', ${lit(path)}, '{"size": 1024, "mimetype": "application/pdf"}') on conflict do nothing;`), `object ${path}`);

/** Back to the same starting state: every approval, grant, document and lifecycle row re-created. */
const reset = () => must(psql(`
  delete from public.document_file_view_approvals;
  delete from public.access_grants where estate_id in ('${ESTATE}', '${ESTATE2}');
  delete from public.storage_deletion_outbox where estate_id in ('${ESTATE}', '${ESTATE2}');
  delete from public.documents where estate_id in ('${ESTATE}', '${ESTATE2}');
  delete from public.estate_lifecycle where estate_id in ('${ESTATE}', '${ESTATE2}');
  ${docRow(DOC1, 'Insurance policy', vault(DOC1))}
  ${docRow(DOC2, 'Property deed', vault(DOC2))}
  ${docRow(EVIDENCE, 'Death certificate', `estates/${ESTATE}/claim-evidence/${EVIDENCE}.pdf`)}
  ${docRow(FOREIGN, 'Other estate policy', `estates/${ESTATE2}/vault/${FOREIGN}.pdf`, { estate: ESTATE2, owner: OTHER_OWNER })}
  ${grantRow(G_R1, RILEY, 'beneficiary', { doc: DOC1 })}
  ${grantRow(G_S1, SAM, 'beneficiary', { doc: DOC1 })}
  ${grantRow(G_R2, RILEY, 'beneficiary', { doc: DOC2 })}
  ${grantRow(G_CAT, CAT, 'beneficiary', { category: 'estate_documents' })}
  ${grantRow(G_LOW, LOWER, 'beneficiary', { doc: DOC1, tier: 'limited_detail' })}
  ${grantRow(G_PRO, PRO, 'professional_delegate', { doc: DOC1 })}
  ${grantRow(G_BOTH_DOC, BOTH, 'beneficiary', { doc: DOC1 })}
  ${grantRow(G_BOTH_CAT, BOTH, 'beneficiary', { category: 'estate_documents', tier: 'limited_detail' })}
`), 'reset fixture');

class Session { constructor() { this.buf = ''; this.n = 0; this.w = new Map();
    this.p = spawn('docker', ['exec', '-i', CONTAINER, 'sh', '-c', 'psql -U postgres -X -q -At 2>&1']);
    this.p.stdout.on('data', (d) => { this.buf += d.toString(); for (const [k, v] of this.w) { const i = this.buf.indexOf(`<<DONE ${k}>>`); if (i >= 0) { this.w.delete(k); v.resolve(this.buf.slice(v.from, i).trim()); } } }); }
  start(sql) { const k = ++this.n; const from = this.buf.length; let res; const promise = new Promise((r) => (res = r)); this.w.set(k, { from, resolve: res });
    this.p.stdin.write(sql.trim().replace(/;?$/, ';') + `\n\\echo <<DONE ${k}>>\n`); return promise; }
  run(sql) { return this.start(sql); }
  async init() { await this.run('\\set VERBOSITY terse'); this.pid = (await this.run('select pg_backend_pid()')).trim(); return this; }
  end() { this.p.stdin.end(); } }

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
  must(psql(readFileSync(M0065, 'utf8')), 'migration 0065 (upload policy)');
  must(psql(`alter table storage.objects add column if not exists metadata jsonb, add column if not exists created_at timestamptz default now();
    create unique index if not exists verify_objects_name on storage.objects (bucket_id, name);
    insert into storage.buckets (id, name) values ('documents', 'documents') on conflict do nothing;
    create or replace function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('app.uid', true), '')::uuid $fn$;
    grant select, insert, update, delete on storage.objects to service_role;
    alter role service_role bypassrls;`), 'verification overrides');
  for (const [id, email] of [[OWNER, 'owner'], [RILEY, 'riley'], [SAM, 'sam'], [CAT, 'cat'], [LOWER, 'lower'], [PRO, 'pro'], [STRANGER, 'stranger'], [OTHER_OWNER, 'other-owner'], [BOTH, 'both']])
    must(psql(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', '${email}@example.test', now()) on conflict do nothing;`), 'user');
  must(psql(`insert into public.estates (id, owner_id, name) values ('${ESTATE}', '${OWNER}', 'Oak Grove Estate'), ('${ESTATE2}', '${OTHER_OWNER}', 'Birch Lane Estate');
    insert into public.document_type (value, display_name) values ('insurance', 'Insurance') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('low', 'Low'), ('medium', 'Medium'), ('high', 'High'), ('restricted', 'Restricted'), ('sealed', 'Sealed') on conflict do nothing;
    insert into public.document_subtype (subtype, parent_doc_type, display_name) values ('insurance_policy', 'insurance', 'Insurance policy') on conflict do nothing;`), 'estates and synthetic catalogs');
  say(`bootstrap applied: ${phases.length} phases + 0065`);

  // ══ P · applying 0072 ══
  say('\n── P · 0072 applies, twice, with and without 0070, and existing documents become version 1 ──');
  must(psql(docRow(OLDDOC, 'Older document', vault(OLDDOC))), 'a document that exists BEFORE 0072');
  const firstRow = (sql) => { const r = run(null, sql); if (!r.ok) throw new Error(`runbook query failed: ${r.err}`); return (r.rows[0] ?? []).join('|'); };
  const pre = firstRow(runbookSql('preflight-0072')).split('|');
  check(pre[0] === '0' && pre[1] === '0' && pre[2] === 'read committed', `the runbook preflight, before applying: nothing missing, nothing applied, read committed (${pre.slice(0, 3).join(' | ')})`);
  // On the database as it is BEFORE 0072, the routines an open or an Allow must pass through do not exist.
  const before = [`select * from public.authorize_document_file_open('${D(1)}')`, `select * from public.document_file_view_state('${D(1)}')`,
    `select * from public.authorize_document_file_approval_read('${ESTATE}', '${D(1)}', '${RILEY}', '${G(1)}', 1)`, `select public.release_document_file_open('${D(1)}', 1, null, ${lit(SHA('a'))})`,
    `select public.allow_document_file_view('${ESTATE}', '${D(1)}', '${RILEY}', '${G(1)}', 1, ${lit(SHA('a'))})`].map((sql) => run(OWNER, sql));
  check(before.length === 5 && before.every((r) => !r.ok && /does not exist/.test(r.err)), 'before 0072: an owner calling the open, the release, the approval read, Allow or the panel state gets "does not exist" — there is nothing to authorize a read');
  const sql0072 = readFileSync(M0072, 'utf8');
  must(exec(['-1'], sql0072), '0072 on the bootstrap WITHOUT 0070, as one transaction');
  check(version(OLDDOC) === '1', 'a document that existed before 0072 is file version 1');
  must(psql(readFileSync(M0070, 'utf8')), 'migration 0070');
  const defs = () => q(`select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc), ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`);
  const d1 = defs();
  must(exec(['-1'], sql0072), '0072 a second time, after 0070');
  check(defs() === d1, 're-applying 0072 changes no routine definition');
  const ROUTINES = ['documents_file_version', 'document_file_view_approvals_guard', 'file_view_take_locks', 'file_view_eligible', 'file_view_end_ineligible', 'documents_file_view_rule', 'access_grants_file_view_rule', 'estate_lifecycle_file_view_rule', 'allow_document_file_view', 'turn_off_document_file_view', 'file_open_resolve', 'authorize_document_file_open', 'release_document_file_open', 'file_view_check_binding', 'authorize_document_file_approval_read', 'document_file_view_hints', 'document_file_view_state'];
  check(q(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in (${ROUTINES.map(lit).join(',')})`) === String(ROUTINES.length), `all ${ROUTINES.length} routines exist, once each`);
  check(q(`select count(*) from pg_trigger where not tgisinternal and tgname in ('documents_file_version', 'documents_file_view_rule', 'access_grants_file_view_rule', 'estate_lifecycle_file_view_rule', 'document_file_view_approvals_guard')`) === '5', 'all five triggers exist');
  must(psql(`delete from public.documents where id = '${OLDDOC}';`), 'tidy');

  // ══ 1–6 · who may open ══
  say('\n── 1–6 · who may open the file ──');
  reset();
  check(sees(RILEY, DOC1) === '1', 'positive control: Riley sees the Insurance policy row through her grant');
  check(isRefused(open(RILEY, DOC1)), 'case 1 — Riley is eligible but nothing was allowed: refused');
  check(sees(RILEY, DOC1) === '1', '  …and her details are still visible');
  const opensBefore = audits('document.file_open_attempted');
  check(allow(OWNER, G_R1, 1, SHA('a')) === 'allowed', 'case 2 — the owner allows Riley for version 1');
  check(open(RILEY, DOC1) === `grantee:1:${SHA('a')}`, '  …Riley opens it: version 1, with the digest of the bytes that were approved');
  check(audits('document.file_open_attempted') === opensBefore + 1 && audits('document.file_view_allowed') >= 1, '  …and both the approval and the open are recorded');
  check(isRefused(open(SAM, DOC1)), 'case 3 — Sam, equally eligible, was not allowed: refused');
  check(isRefused(open(RILEY, DOC2)), 'case 4 — Riley is eligible on a second document that was not allowed: refused');
  check(allow(OWNER, G_CAT, 1) === 'refused:file_view_binding_changed' && isRefused(open(CAT, DOC1)) && sees(CAT, DOC1) === '1', 'case 5 — estate-wide Vault access: cannot be allowed (it is not a grant on this document), cannot open (and does see the row)');
  check(allow(OWNER, G_LOW, 1) === 'refused:file_view_not_eligible' && isRefused(open(LOWER, DOC1)), 'case 6 — a lower tier: cannot be allowed, cannot open');
  check(open(OWNER, DOC1) === 'owner:1:-', 'the owner opens their own file, with no approval involved');
  check(isRefused(open(STRANGER, DOC1)) && isRefused(open(OTHER_OWNER, DOC1)), 'a stranger, and the owner of ANOTHER estate, are refused');
  check(isRefused(open(OWNER, EVIDENCE)), 'claim evidence is never served through this door, even to the estate owner');
  check(isRefused(open(OWNER, D(999))), 'a document that does not exist is the same refusal');
  check(allow(RILEY, G_R1, 1) === 'refused:not_estate_owner' && allow(STRANGER, G_S1, 1) === 'refused:not_estate_owner' && allow(OWNER, G(999), 1) === 'refused:not_estate_owner' && live(G_S1) === '0',
    'only the estate owner may allow — the grantee, a stranger and an unknown grant get one identical answer, and nothing is recorded');
  check(allow(OWNER, G_S1, 1, 'not-a-digest') === 'refused:invalid_request' && live(G_S1) === '0', 'a malformed digest is refused and records nothing');
  check(allow(OWNER, G_R1, 1, SHA('b')) === 'already_allowed' && open(RILEY, DOC1) === `grantee:1:${SHA('a')}`, 'allowing twice keeps the one approval, and its original digest');

  // ══ 7–10 · replacement, turning off, re-checking ══
  say('\n── 7–10 · a replaced file, turning it off, and the second open ──');
  putObject(vault(DOC1, 'r1'));
  const replaced = asOwner(`select public.replace_vault_document('${DOC1}', ${lit(vault(DOC1, 'r1'))})`);
  check(replaced.ok && version(DOC1) === '2', `case 7 — the owner replaces the file through the real routine: the document is now version 2 (${replaced.ok ? 'ok' : replaced.err})`);
  check(isRefused(open(RILEY, DOC1)) && endedWhy(G_R1) === 'file_replaced' && sees(RILEY, DOC1) === '1', '  …Riley is refused, the approval ended as file_replaced, and her details are unchanged');
  check(confirm(RILEY, DOC1, 1) === 'f', '  …the second look for the old version answers no');
  check(allow(OWNER, G_R1, 2, SHA('c')) === 'allowed' && open(RILEY, DOC1) === `grantee:2:${SHA('c')}`, 'case 8 — the owner allows version 2, and Riley opens version 2');
  const grantBefore = q(`select md5(g::text) from public.access_grants g where id = '${G_R1}'`);
  check(turnOff(RILEY, G_R1) === 'refused:not_estate_owner' && live(G_R1) === '1', 'only the owner may turn it off');
  check(turnOff(OWNER, G_R1) === 'turned_off' && isRefused(open(RILEY, DOC1)), 'case 9 — the owner turns file viewing off: refused');
  check(q(`select md5(g::text) from public.access_grants g where id = '${G_R1}'`) === grantBefore && sees(RILEY, DOC1) === '1', '  …and the grant row is byte-for-byte unchanged: details stay');
  check(turnOff(OWNER, G_R1) === 'already_off', '  …turning it off again does nothing');
  check(allow(OWNER, G_R1, 2, SHA('d')) === 'allowed', 'the owner may choose again after turning it off');
  const n0 = audits('document.file_open_attempted');
  check(open(RILEY, DOC1).startsWith('grantee:2') && open(RILEY, DOC1).startsWith('grantee:2') && audits('document.file_open_attempted') === n0 + 2, 'case 10 — a second open is checked and recorded again, not served on the strength of the first');

  // ══ 11–15 · eligibility lost and restored between opens ══
  say('\n── 11–15 · eligibility lost, then restored, with no attempt in between ──');
  const lostAndRestored = (label, lose, restore, why = 'eligibility_lost') => {
    reset(); check(allow(OWNER, G_R1, 1) === 'allowed' && open(RILEY, DOC1).startsWith('grantee:1'), `  precondition (${label}): allowed and openable`);
    const a = lose(); const mid = live(G_R1); const b = restore();
    const eligibleAgain = q(`select public.file_view_eligible('${G_R1}')`) === 't';
    check(a.ok && b.ok && mid === '0' && eligibleAgain && isRefused(open(RILEY, DOC1)) && endedWhy(G_R1) === why,
      `${label}: the approval ended at the loss (${why}), eligibility is back, and the open is still refused${a.ok && b.ok ? '' : ` [${a.err || b.err}]`}`);
    check(allow(OWNER, G_R1, Number(version(DOC1))) === 'allowed' && open(RILEY, DOC1).startsWith('grantee:'), `case 15 (${label}): the owner approves again and Riley opens`);
  };
  lostAndRestored('case 11 — tier lowered then raised, through the grant routine',
    () => asOwner(`select count(*) from public.update_document_grant('${G_R1}', 'limited_detail')`), () => asOwner(`select count(*) from public.update_document_grant('${G_R1}', 'full_detail')`));
  lostAndRestored('case 11b — the same by a DIRECT table update as the signed-in owner',
    () => asOwner(`update public.access_grants set visibility_tier = 'range_only' where id = '${G_R1}'`), () => asOwner(`update public.access_grants set visibility_tier = 'full_detail' where id = '${G_R1}'`));
  lostAndRestored('case 12 — sealed then unsealed, through the document routine',
    () => asOwner(`select public.update_vault_document('${DOC1}', null, null, 'sealed')`), () => asOwner(`select public.update_vault_document('${DOC1}', null, null, 'high')`));
  lostAndRestored('case 12b — restricted then high (a beneficiary is not allowed Restricted)',
    () => asOwner(`select public.update_vault_document('${DOC1}', null, null, 'restricted')`), () => asOwner(`select public.update_vault_document('${DOC1}', null, null, 'high')`));
  lostAndRestored('case 13 — the release condition stops being met, then is met again',
    () => run(null, `update public.access_grants set release_condition = 'after_owner_approval', approved_at = null where id = '${G_R1}'`), () => run(null, `update public.access_grants set approved_at = now() where id = '${G_R1}'`));
  lostAndRestored('case 14a — revoked by status, then made active again by a direct write',
    () => asOwner(`select count(*) from public.revoke_document_grant('${G_R1}')`), () => run(null, `update public.access_grants set status = 'active', revoked_at = null, revoked_by_user_id = null where id = '${G_R1}'`));
  lostAndRestored('re-binding the grant to another person and back',
    () => run(null, `update public.access_grants set grantee_user_id = '${STRANGER}' where id = '${G_R1}'`), () => run(null, `update public.access_grants set grantee_user_id = '${RILEY}' where id = '${G_R1}'`), 'binding_changed');
  reset(); allow(OWNER, G_R1, 1);
  must(psql(`select set_config('app.uid', '${OWNER}', false); select public.revoke_document_grant('${G_R1}');`), 'revoke');
  const G_NEW = G(50);
  must(psql(grantRow(G_NEW, RILEY, 'beneficiary', { doc: DOC1 })), 'a NEW eligible grant for Riley on the same document');
  check(q(`select public.file_view_eligible('${G_NEW}')`) === 't' && isRefused(open(RILEY, DOC1)) && live(G_NEW) === '0', 'case 14 — grant revoked and a new eligible one created: refused, and the old approval does not attach to the new grant');
  check(allow(OWNER, G_NEW, 1) === 'allowed' && open(RILEY, DOC1).startsWith('grantee:1'), 'case 15 — the owner approves against the new grant and Riley opens');
  // defence in depth: no routine can produce a lifecycle-conditioned approval today, so one is injected to prove the lifecycle rule runs
  reset();
  must(psql(`update public.access_grants set release_condition = 'after_verified_death' where id = '${G_R1}';
    insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'released');
    insert into public.document_file_view_approvals (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id) values ('${ESTATE}', '${DOC1}', '${RILEY}', '${G_R1}', 1, ${lit(SHA('e'))}, '${OWNER}');`), 'inject a lifecycle-conditioned approval');
  check(open(RILEY, DOC1).startsWith('grantee:1'), 'positive control: at released, the injected death-conditioned approval opens');
  must(psql(`delete from public.estate_lifecycle where estate_id = '${ESTATE}';`), 'lifecycle row removed');
  check(live(G_R1) === '0' && endedWhy(G_R1) === 'eligibility_lost' && isRefused(open(RILEY, DOC1)), 'a lifecycle change that un-satisfies the release condition ends the approval (lifecycle table rule)');

  // ══ 16–18 · edits that never change eligibility ══
  say('\n── 16–18 · edits that never change eligibility end nothing ──');
  reset(); allow(OWNER, G_R1, 1);
  const approvalId = q(`select id from public.document_file_view_approvals where grant_id = '${G_R1}' and ended_at is null`);
  const stillSame = () => q(`select id from public.document_file_view_approvals where grant_id = '${G_R1}' and ended_at is null`) === approvalId && open(RILEY, DOC1).startsWith('grantee:1');
  check(asOwner(`select public.update_vault_document('${DOC1}', 'Insurance policy (home)', null, null)`).ok && stillSame(), 'case 16 — renaming the document: served, same approval');
  check(asOwner(`select public.update_vault_document('${DOC1}', null, null, 'medium')`).ok && stillSame(), 'case 17 — sensitivity changed between two levels that both allow the grant: served, same approval');
  check(asOwner(`select count(*) from public.update_document_grant('${G_R1}', 'full_detail')`).ok && stillSame(), 'case 18 — the grant saved with the same tier: served, same approval');
  check(asOwner(`update public.access_grants set updated_at = now() where id = '${G_S1}'`).ok && stillSame(), 'another person\'s grant on the same document is edited: Riley\'s approval is untouched');
  check(q(`select count(*) from public.document_file_view_approvals where ended_at is not null`) === '0', '  …and nothing at all was ended in this section (the endings above are not unconditional)');

  // ══ 19–23 · the two races, as the database sees them ══
  say('\n── 19–23 · replacement around the owner\'s confirmation and around the open ──');
  reset(); putObject(vault(DOC1, 'r2'));
  must(psql(`select set_config('app.uid', '${OWNER}', false); select public.replace_vault_document('${DOC1}', ${lit(vault(DOC1, 'r2'))});`), 'replace while the confirmation is open');
  check(allow(OWNER, G_R1, 1) === 'refused:file_view_file_changed' && live(G_R1) === '0' && isRefused(open(RILEY, DOC1)), 'case 19 — the owner confirms for version 1 after the file became version 2: nothing recorded, told the file changed');
  check(allow(OWNER, G_R1, 2) === 'allowed' && open(RILEY, DOC1).startsWith('grantee:2'), 'case 20 — the owner confirms for version 2: served');
  reset(); allow(OWNER, G_R1, 1); putObject(vault(DOC1, 'r3'));
  const authorised = open(RILEY, DOC1);
  check(authorised.startsWith('grantee:1') && confirm(RILEY, DOC1, 1) === 't', 'positive control: an authorized open, and its second look, both say yes');
  must(psql(`select set_config('app.uid', '${OWNER}', false); select public.replace_vault_document('${DOC1}', ${lit(vault(DOC1, 'r3'))});`), 'replace between authorization and sending');
  check(confirm(RILEY, DOC1, 1) === 'f', 'case 21 — replaced after authorization, before any byte: the second look says no');
  check(isRefused(open(RILEY, DOC1)) && confirm(RILEY, DOC1, 2) === 'f', 'cases 22–23 — every new request is refused until the owner approves version 2 (the second look for version 2 says no as well)');

  // ══ 24–28 · revoking, and the display hint ══
  say('\n── 24–28 · revoking the document grant, and the display hint ──');
  reset(); allow(OWNER, G_R1, 1);
  check(hints(RILEY) === DOC1, 'positive control: the hint names the one document Riley can open');
  must(psql(`select set_config('app.uid', '${OWNER}', false); select public.revoke_document_grant('${G_R1}');`), 'revoke');
  check(sees(RILEY, DOC1) === '0' && isRefused(open(RILEY, DOC1)) && hints(RILEY) === '', 'case 24 — no other access: the document leaves Riley\'s Vault, the open is refused, the hint is empty');
  check(allow(OWNER, G_BOTH_DOC, 1) === 'allowed' && open(BOTH, DOC1).startsWith('grantee:1'), 'precondition: a person with BOTH a document grant and estate-wide access is allowed and opens');
  must(psql(`select set_config('app.uid', '${OWNER}', false); select public.revoke_document_grant('${G_BOTH_DOC}');`), 'revoke the document grant only');
  check(sees(BOTH, DOC1) === '1' && isRefused(open(BOTH, DOC1)), 'case 25 — the row remains through the estate-wide access, and the open is refused');
  const G_NEW2 = G(51); must(psql(grantRow(G_NEW2, BOTH, 'beneficiary', { doc: DOC1 })), 'new document grant');
  check(isRefused(open(BOTH, DOC1)) && allow(OWNER, G_NEW2, 1) === 'allowed' && open(BOTH, DOC1).startsWith('grantee:1'), 'case 26 — a new document grant: refused until the owner approves again');
  check(hints(OWNER).split(',').sort().join(',') === [DOC1, DOC2].sort().join(',') && hints(STRANGER) === '', 'the owner\'s hint is every Vault document and never the claim evidence; a stranger\'s is empty');
  check(isRefused(open(SAM, DOC1)) && hints(SAM) === '', 'case 28 — a request sent where the hint said no is decided by the checks alone');
  const st = asOwner(`select grant_id || '/' || eligible || '/' || allowed || '/' || file_version from public.document_file_view_state('${DOC1}') order by grant_id`);
  const stMap = new Map(st.rows.map(([l]) => { const [g, ...rest] = l.split('/'); return [g, rest.join('/')]; }));
  check(st.ok && stMap.get(G_S1) === 'true/false/1' && stMap.get(G_LOW) === 'false/false/1' && stMap.get(G_NEW2) === 'true/true/1' && !stMap.has(G_R1), `the owner's panel state: eligible-not-allowed, not-eligible, allowed; a revoked grant is not listed (${[G_S1, G_LOW, G_NEW2].map((g) => stMap.get(g)).join(' | ')})`);
  check(!run(RILEY, `select * from public.document_file_view_state('${DOC1}')`).ok && !run(STRANGER, `select * from public.document_file_view_state('${DOC1}')`).ok, '  …and nobody but the owner may read that state');

  // ══ after release ══
  say('\n── after the estate is released ──');
  reset(); allow(OWNER, G_R1, 1);
  must(psql(`insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'released');`), 'release');
  check(open(RILEY, DOC1).startsWith('grantee:1') && live(G_R1) === '1', 'an approval made before release survives release');
  check(allow(OWNER, G_S1, 1) === 'refused:file_view_not_eligible' && live(G_S1) === '0', 'no new approval can be recorded once the estate is released');
  check(turnOff(OWNER, G_R1) === 'turned_off' && isRefused(open(RILEY, DOC1)), 'turning off still works after release');

  // ══ the confirmation's binding ══
  say('\n── the owner\'s confirmation is bound to estate, document, person, grant, version (and the server\'s digest) ──');
  reset(); putObject(vault(DOC1));
  const G_EV = G(60); must(psql(grantRow(G_EV, RILEY, 'beneficiary', { doc: EVIDENCE })), 'an otherwise-eligible grant on the claim-evidence document');
  const readsBefore = audits('document.file_view_approval_read'), attemptsBefore = audits('document.file_open_attempted');
  check(approvalRead(OWNER, G_R1, 1) === `${vault(DOC1)}|1024|${q('select max_upload_bytes from public.upload_policy where id = 1')}|false`, `positive control — the approval read is authorized: the path, what STORAGE says the object weighs, the ceiling (${approvalRead(OWNER, G_R1, 1)})`);
  check(audits('document.file_view_approval_read') === readsBefore + 2 && audits('document.file_open_attempted') === attemptsBefore, '  …recorded as an approval read each time, and NOT as an open attempt');
  must(psql(`delete from storage.objects where bucket_id = 'documents' and name = ${lit(vault(DOC2))};`), 'no stored object for the second document');
  check(approvalRead(OWNER, G_R2, 1).split('|')[1] === '-', 'an object storage has no size for is reported with no size (the server then reads nothing)');
  const wrong = [['another estate', { estate: ESTATE2 }], ['another document', { doc: DOC2 }], ['another person', { person: SAM }]];
  for (const [what, over] of wrong) {
    const n = audits('document.file_view_approval_read');
    check(approvalRead(OWNER, G_R1, 1, over) === 'refused:file_view_binding_changed' && audits('document.file_view_approval_read') === n, `the approval read is refused when the confirmation names ${what}: nothing is authorized, nothing recorded`);
    check(allow(OWNER, G_R1, 1, SHA('a'), '', over) === 'refused:file_view_binding_changed' && live(G_R1) === '0', `Allow is refused when the confirmation names ${what}: nothing is approved`);
  }
  check(approvalRead(OWNER, G_R1, 2) === 'refused:file_view_file_changed' && approvalRead(OWNER, G_LOW, 1) === 'refused:file_view_not_eligible', 'the approval read is refused for another version, and for a grant that is not eligible');
  check(approvalRead(RILEY, G_R1, 1) === 'refused:not_estate_owner' && approvalRead(OTHER_OWNER, G_R1, 1) === 'refused:not_estate_owner' && approvalRead(OWNER, G(999), 1) === 'refused:not_estate_owner', 'only the estate owner may have the file read for an approval (a missing grant is the same answer)');
  check(q(`select public.file_view_eligible('${G_EV}')`) === 't' && approvalRead(OWNER, G_EV, 1) === 'refused:file_view_not_eligible' && allow(OWNER, G_EV, 1) === 'refused:file_view_not_eligible', 'claim evidence is never read for an approval, nor approved, through this door — even on an otherwise eligible grant');
  // ★ the binding changes WHILE the confirmation is open: the grant is re-bound to another person
  const shown = bindingOf(G_R1);
  must(psql(`update public.access_grants set grantee_user_id = '${STRANGER}' where id = '${G_R1}';`), 're-bind the grant while the confirmation is open');
  check(q(`select public.file_view_eligible('${G_R1}')`) === 't', 'precondition: the re-bound grant is itself still eligible (so only the binding can refuse it)');
  check(allow(OWNER, G_R1, 1, SHA('a'), '', shown) === 'refused:file_view_binding_changed' && q(`select count(*) from public.document_file_view_approvals`) === '0' && isRefused(open(STRANGER, DOC1)) && isRefused(open(RILEY, DOC1)),
    '★ the grant was re-bound to another person during the confirmation: refused — nobody is approved, neither the person shown nor the person it now names');
  check(allow(OWNER, G_R1, 1) === 'allowed' && allow(OWNER, G_S1, 1, SHA('b')) === 'allowed', 'positive control: a confirmation that names what is there now is recorded');
  check(q(`select count(*) from public.audit_logs where action = 'document.file_view_allowed' and metadata->>'content_sha256' = ${lit(SHA('b'))}`) === '1', '  …and the approval\'s audit record carries the digest it was given for');
  check(approvalRead(OWNER, G_S1, 1) === '-|-|-|true', 'an approval read for a person already allowed authorizes no read at all');

  // ══ attempt, release, mismatch ══
  say('\n── an attempt is not a release: the last look needs the SAME live approval and the SAME digest ──');
  reset(); putObject(vault(DOC1)); allow(OWNER, G_R1, 1, SHA('a'));
  const [A1] = liveApproval(RILEY, DOC1);
  const at0 = audits('document.file_open_attempted'), rel0 = audits('document.file_open_released');
  check(attempt(RILEY, DOC1) === `grantee:1:${A1}:1024` && audits('document.file_open_attempted') === at0 + 1 && audits('document.file_open_released') === rel0, 'an attempt is recorded as an attempt, names the approval it is under and the stored size — and is not a release');
  check(release(RILEY, DOC1, 1, A1, SHA('a')) === 't' && audits('document.file_open_released') === rel0 + 1 && audits('document.file_open_attempted') === at0 + 1, 'positive control: the same approval and the same digest are released, and THAT is recorded as a release');
  check(release(RILEY, DOC1, 9, A1, SHA('a')) === 'f' && release(RILEY, DOC1, 1, null, SHA('a')) === 'f' && release(RILEY, DOC1, 1, G(999), SHA('a')) === 'f' && release(RILEY, DOC1, 1, A1, 'nope') === 'f'
     && audits('document.file_open_released') === rel0 + 1 && live(G_R1) === '1', 'another version, no approval, an approval that is not the live one, or a malformed digest: not released, nothing recorded, and the approval is untouched');
  check(release(OWNER, DOC1, 1, null, SHA('9')) === 't' && release(OWNER, DOC1, 9, null, SHA('9')) === 'f' && release(OWNER, DOC1, 1, A1, SHA('a')) === 'f' && release(STRANGER, DOC1, 1, A1, SHA('a')) === 'f', 'the owner is released under no approval (never under someone else\'s, never for another version); a stranger presenting a real approval id is not');
  must(psql(`delete from storage.objects where bucket_id = 'documents' and name = ${lit(vault(DOC2))};`), 'no stored object for the second document');
  check(attempt(OWNER, DOC2) === 'owner:1:-:-', 'an attempt on an object storage has no size for says so (the server then reads nothing) — the document row\'s own size is never substituted');
  // ★ Turn off, then a fresh Allow of THE SAME BYTES, while the earlier open is still pending
  check(attempt(RILEY, DOC1) === `grantee:1:${A1}:1024`, 'an open is authorized under approval 1 and is pending (its bytes are being read)');
  check(turnOff(OWNER, G_R1) === 'turned_off' && allow(OWNER, G_R1, 1, SHA('a')) === 'allowed', '  …the owner turns it off and allows again — same person, same version, same digest');
  const [A2, A2sha] = liveApproval(RILEY, DOC1);
  check(A2 !== null && A2 !== A1 && A2sha === SHA('a'), 'precondition: the fresh approval is a different approval with the SAME digest (so only its identity can tell them apart)');
  const relBefore = audits('document.file_open_released');
  check(release(RILEY, DOC1, 1, A1, SHA('a')) === 'f' && audits('document.file_open_released') === relBefore && live(G_R1) === '1', '★ the earlier pending open is NOT released under the new approval — and the new approval is not harmed by the attempt');
  check(attempt(RILEY, DOC1) === `grantee:1:${A2}:1024` && release(RILEY, DOC1, 1, A2, SHA('a')) === 't', '  …a fresh open, authorized under the new approval, is released');
  // ★ content mismatch
  const mm0 = audits('document.file_open_content_mismatch');
  check(release(RILEY, DOC1, 1, A2, SHA('e')) === 'f' && live(G_R1) === '0' && endedWhy(G_R1) === 'owner_turned_off,content_mismatch' && audits('document.file_open_content_mismatch') === mm0 + 1,
    '★ the bytes held differ from the approved digest: not released, the approval is ENDED as content_mismatch, and the finding is audited');
  check(isRefused(open(RILEY, DOC1)) && release(RILEY, DOC1, 1, A2, SHA('a')) === 'f' && audits('document.file_open_content_mismatch') === mm0 + 1, '  …every later open is refused, the right digest no longer helps, and the finding is recorded once');
  check(/file_view_approval_ended_is_final/.test(run(null, `update public.document_file_view_approvals set ended_at = null, ended_reason = null where id = '${A2}'`).err), '  …and that ending is final like every other');
  check(allow(OWNER, G_R1, 1, SHA('e')) === 'allowed' && open(RILEY, DOC1) === `grantee:1:${SHA('e')}`, '  …until the owner looks again and allows it afresh');
  check(release(SAM, DOC1, 1, liveApproval(RILEY, DOC1)[0], SHA('0')) === 'f' && live(G_R1) === '1', 'somebody else presenting Riley\'s approval with a wrong digest ends nothing');

  // ══ 29 · one refusal ══
  say('\n── 29 · every refusal is the same ──');
  check(refusals.size === 1 && refusals.has(REFUSED), `every refused open above gave the one answer "${REFUSED}" (${[...refusals].join(' | ')})`);

  // ══ the approval record ══
  say('\n── the approval record ──');
  reset(); allow(OWNER, G_R1, 1); turnOff(OWNER, G_R1);
  check(/file_view_approval_ended_is_final/.test(run(null, `update public.document_file_view_approvals set ended_at = null, ended_reason = null where grant_id = '${G_R1}'`).err), 'an ended approval cannot be reinstated, even by a direct write');
  allow(OWNER, G_S1, 1);
  check(/file_view_approval_immutable/.test(run(null, `update public.document_file_view_approvals set file_version = 9 where grant_id = '${G_S1}' and ended_at is null`).err)
     && /file_view_approval_immutable/.test(run(null, `update public.document_file_view_approvals set grantee_user_id = '${STRANGER}' where grant_id = '${G_S1}' and ended_at is null`).err), 'a live approval can only be ended — its version and its person cannot be rewritten');
  check(/duplicate key|one_live/.test(run(null, `insert into public.document_file_view_approvals (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id) values ('${ESTATE}', '${DOC1}', '${SAM}', '${G_S1}', 1, ${lit(SHA('f'))}, '${OWNER}')`).err), 'at most one live approval per person and document');
  check(run(null, `update public.documents set file_version = 40 where id = '${DOC2}'`).ok && version(DOC2) === '1', 'a file version cannot be set by hand');

  // ══ the open's own checks ══
  // The ending rule normally ends an approval before an open can meet it, which would let the open's own
  // version and eligibility checks be deleted unnoticed. So the rule is switched OFF here (verification
  // only), a live approval is left standing over a lost eligibility and over a replaced file, and the
  // open must still refuse.
  say('\n── the open decides for itself, even where the ending rule did not run ──');
  reset(); allow(OWNER, G_R1, 1); allow(OWNER, G_S1, 1);
  must(psql(`alter table public.access_grants disable trigger access_grants_file_view_rule;
    update public.access_grants set visibility_tier = 'limited_detail' where id = '${G_S1}';`), 'downgrade Sam with the grant rule off');
  check(live(G_S1) === '1', 'precondition: with the rule off, Sam\'s approval is still live after the downgrade');
  check(isRefused(open(SAM, DOC1)) && confirm(SAM, DOC1, 1) === 'f' && hints(SAM) === '', '★ a live approval over a grant that is no longer eligible: refused, second look no, hint empty');
  check(open(RILEY, DOC1).startsWith('grantee:1'), 'positive control: Riley, untouched, still opens');
  must(psql(`alter table public.documents disable trigger documents_file_view_rule;
    update public.documents set storage_path = ${lit(vault(DOC1, 'x1'))} where id = '${DOC1}';`), 'replace the file with the document rule off');
  check(live(G_R1) === '1' && version(DOC1) === '2', 'precondition: with the rule off, Riley\'s version-1 approval is still live and the document is version 2');
  check(isRefused(open(RILEY, DOC1)) && confirm(RILEY, DOC1, 2) === 'f' && confirm(RILEY, DOC1, 1) === 'f' && hints(RILEY) === '', '★ a live approval for version 1 over a version-2 file: refused, second look no for either version, hint empty');
  const stOff = asOwner(`select allowed from public.document_file_view_state('${DOC1}') where grant_id = '${G_R1}'`);
  check(stOff.ok && stOff.rows[0][0] === 'f', '  …and the owner\'s panel does not show it as allowed');
  must(psql(`alter table public.access_grants enable trigger access_grants_file_view_rule; alter table public.documents enable trigger documents_file_view_rule;`), 're-enable the rules');

  // ══ permissions ══
  say('\n── permissions ──');
  const denied = (r) => !r.ok && /permission denied/.test(r.err);
  for (const [who, uid, role] of [['a signed-in user', OWNER, null], ['anon', null, 'anon'], ['the service role', null, 'service_role']]) {
    const pre = role ? `set role ${role};` : '';
    check(['select count(*) from public.document_file_view_approvals', `delete from public.document_file_view_approvals`, `update public.document_file_view_approvals set ended_at = now(), ended_reason = 'owner_turned_off'`].every((s) => denied(run(uid, s, pre))), `${who} cannot read or write the approvals table`);
    check([`select public.file_view_eligible('${G_R1}')`, `select public.file_view_take_locks('${ESTATE}')`, `select public.file_view_end_ineligible('${ESTATE}')`, `select * from public.file_open_resolve('${DOC1}')`, `select public.file_view_check_binding('${ESTATE}', '${DOC1}', '${RILEY}', '${G_R1}', 1)`].every((s) => denied(run(uid, s, pre))), `${who} cannot call the internal routines`);
  }
  check([allowSql(G_R1, 1), `select * from public.authorize_document_file_approval_read('${ESTATE}', '${DOC1}', '${RILEY}', '${G_R1}', 1)`, `select public.turn_off_document_file_view('${G_R1}')`, `select * from public.authorize_document_file_open('${DOC1}')`, `select public.release_document_file_open('${DOC1}', 1, null, ${lit(SHA('a'))})`, `select * from public.document_file_view_hints('${ESTATE}')`, `select * from public.document_file_view_state('${DOC1}')`].every((s) => denied(run(null, s, 'set role anon;')) && denied(run(null, s, 'set role service_role;'))), 'anon and the service role can call none of the seven caller routines');
  check(run(OWNER, `select public.release_document_file_open('${DOC1}', 1, null, ${lit(SHA('a'))})`).ok, 'positive control: a signed-in user CAN call a caller routine (so the denials above are not a broken probe)');

  // ══ isolation ══
  say('\n── isolation: a transaction that is not READ COMMITTED is refused, and changes nothing ──');
  reset(); allow(OWNER, G_R1, 1);
  const rr = (sql) => run(OWNER, `commit`, `begin isolation level repeatable read;\n${sql};`);
  const r1 = rr(`update public.access_grants set visibility_tier = 'range_only' where id = '${G_R1}'`);
  check(!r1.ok && /file_view_isolation_unsupported/.test(r1.err) && live(G_R1) === '1' && q(`select visibility_tier from public.access_grants where id = '${G_R1}'`) === 'full_detail', 'a repeatable-read downgrade of a document grant is refused: the grant and the approval are unchanged');
  const r2 = rr(allowSql(G_S1, 1));
  check(!r2.ok && /file_view_isolation_unsupported/.test(r2.err) && live(G_S1) === '0', 'a repeatable-read Allow is refused and records nothing');
  const r3 = rr(`update public.access_grants set visibility_tier = 'range_only' where id = '${G_CAT}'`);
  check(r3.ok && q(`select visibility_tier from public.access_grants where id = '${G_CAT}'`) === 'range_only', 'a category grant is outside the rule: the same repeatable-read write to it succeeds');

  // ══ two connections ══
  say('\n── two connections: Allow racing a loss of eligibility, in both orders ──');
  reset();
  const A = await new Session().init(), B = await new Session().init();
  const asSess = async (s, uid) => { await s.run(`select set_config('app.uid', '${uid}', false)`); await s.run('set role authenticated'); };
  await asSess(A, OWNER); await asSess(B, OWNER);
  await A.run('begin'); await A.run(`update public.access_grants set visibility_tier = 'range_only' where id = '${G_R1}'`);
  let done = false; const pB = B.start(allowSql(G_R1, 1)).then((v) => { done = true; return v; });
  await sleep(1200);
  const waited = !done; await A.run('commit'); const ansB = await pB;
  check(waited && /file_view_not_eligible/.test(ansB) && live(G_R1) === '0', `loss first, Allow second: Allow WAITED for the loss to commit, then recorded nothing (${ansB.split('\n').pop()})`);
  await B.run('rollback');
  await A.run('begin'); const ansA = await A.run(allowSql(G_S1, 1));
  done = false; const pB2 = B.start(`update public.access_grants set visibility_tier = 'range_only' where id = '${G_S1}'`).then((v) => { done = true; return v; });
  await sleep(1200);
  const waited2 = !done; await A.run('commit'); await pB2;
  check(waited2 && /allowed/.test(ansA) && live(G_S1) === '0' && endedWhy(G_S1) === 'eligibility_lost', 'Allow first, loss second: the loss WAITED for Allow to commit, then ended the approval it had just recorded');
  await A.run('begin'); await A.run(allowSql(G_PRO, 1)); await A.run('rollback');
  check(live(G_PRO) === '0', 'a rolled-back Allow leaves no approval');
  // ★ the binding, and ownership, change while Allow is WAITING for the estate lock
  reset();
  const shownR1 = bindingOf(G_R1);
  await A.run(`select set_config('app.uid', '', false)`); await A.run('reset role');
  await A.run('begin'); await A.run(`update public.access_grants set grantee_user_id = '${STRANGER}' where id = '${G_R1}'`);
  done = false; const pB3 = B.start(`select public.allow_document_file_view(${bindArgs(G_R1, 1, shownR1)}, ${lit(SHA('a'))})`).then((v) => { done = true; return v; });
  await sleep(1200);
  const waited3 = !done; await A.run('commit'); const ansB3 = await pB3;
  check(waited3 && /file_view_binding_changed/.test(ansB3) && q(`select count(*) from public.document_file_view_approvals`) === '0', `★ re-bound first, Allow second: Allow WAITED, looked again after the lock, and approved nobody (${ansB3.split('\n').pop()})`);
  await B.run('rollback');
  const shownR2 = bindingOf(G_R2);
  await A.run('begin'); await A.run(`update public.access_grants set updated_at = now() where id = '${G_R2}'`); await A.run(`update public.estates set owner_id = '${OTHER_OWNER}' where id = '${ESTATE}'`);
  done = false; const pB4 = B.start(`select public.allow_document_file_view(${bindArgs(G_R2, 1, shownR2)}, ${lit(SHA('a'))})`).then((v) => { done = true; return v; });
  await sleep(1200);
  const waited4 = !done; await A.run('commit'); const ansB4 = await pB4;
  check(waited4 && /not_estate_owner/.test(ansB4) && live(G_R2) === '0', `★ ownership moved while Allow waited: ownership is asked AGAIN after the lock, and nothing is approved (${ansB4.split('\n').pop()})`);
  await B.run('rollback');
  must(psql(`update public.estates set owner_id = '${OWNER}' where id = '${ESTATE}';`), 'ownership restored');
  check(allow(OWNER, G_R2, 1) === 'allowed', 'positive control: with ownership back, the same confirmation is recorded');
  A.end(); B.end();

  // ══ the runbook's own SQL ══
  say('\n── the runbook: postcheck, rollback, and applying again ──');
  const POST_EXPECTED = '17|5|t|0|f|f|f|t|f|f|t|f|f|t|t|f|t';
  const postcheck = () => { const c = firstRow(runbookSql('postcheck-0072')).split('|'); c.splice(2, 1); return c.join('|'); };   // column 3 (documents not at version 1) depends on the fixture; asserted separately
  check(postcheck() === POST_EXPECTED, `the runbook postcheck answers as documented: ${postcheck()}`);
  check(firstRow(runbookSql('preflight-0072')).split('|')[1] === '17', 'the preflight reports 0072 as already applied (17)');
  const others = () => q(`select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc), ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname not in (${ROUTINES.map(lit).join(',')})`);
  const othersBefore = others(), docsBefore = q(`select count(*) from public.documents`), grantsBefore = q(`select md5(string_agg(g::text, ',' order by g.id)) from public.access_grants g`);
  must(psql(runbookSql('rollback-0072')), 'runbook rollback');
  check(q(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in (${ROUTINES.map(lit).join(',')})`) === '0'
     && q(`select count(*) from pg_trigger where not tgisinternal and tgname ~ 'file_view|documents_file_version'`) === '0'
     && q(`select to_regclass('public.document_file_view_approvals') is null`) === 't'
     && q(`select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'documents' and column_name = 'file_version'`) === '0',
    'rollback removes all seventeen routines, all five triggers, the approvals table and the version column');
  check(others() === othersBefore && q(`select count(*) from public.documents`) === docsBefore && q(`select md5(string_agg(g::text, ',' order by g.id)) from public.access_grants g`) === grantsBefore,
    '…and leaves every other routine, every document and every grant exactly as it was');
  check(asOwner(`select count(*) from public.update_document_grant('${G_S1}', 'full_detail')`).ok && asOwner(`select public.update_vault_document('${DOC2}', 'Property deed (land)', null, null)`).ok,
    '…after which the grant and document routines work as before');
  must(exec(['-1'], sql0072), '0072 applied again after the rollback');
  check(postcheck() === POST_EXPECTED && q(`select count(*) from public.documents where file_version <> 1`) === '0', 'applying again after a rollback restores the documented state, with every document back at version 1');

  say(`\n${failures === 0 ? '✓' : '✗'} ${checks} checks, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error(`✗ ${e.message}`);
  process.exitCode = 2;
} finally {
  rm();
}
