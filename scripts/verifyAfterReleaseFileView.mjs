#!/usr/bin/env node
/**
 * AFTER-RELEASE FILE VIEW — local verification (migration 0078).
 * ════════════════════════════════════════════════════════════════════════════════════════════════
 * Builds a throwaway Postgres container from db/bootstrap + 0065 + 0072 + 0078, seeds SYNTHETIC people
 * (fixed uuids, example.test addresses — nobody real) and proves the owner's v1 decisions for the
 * advance instruction "let this person open this file after my death" (docs/after-release-file-view.md):
 *
 *   a · instructed, and refused at EVERY state before release (active, pending, verified, notice
 *       dispatched, challenge window open, challenge window elapsed) — the predicate measured at each;
 *   b · after release the instructed person's open returns the APPROVED version's path, and the attempt
 *       names the instruction; a second person with the same grant and no instruction is refused while
 *       his document-details read still works;
 *   c · a replacement before release ends the instruction for good; after release the replacement is
 *       refused and the first version's path is never returned; re-instructing once a case has started
 *       is refused as not living;
 *   d · withdrawal works during a running case and is refused after release; creation is refused
 *       during a case;
 *   e · revoke-then-restore (and lowered tier, sealed, changed release condition) leaves it ENDED;
 *   f · changing an immediate grant to after-death creates nothing;
 *   g · executor, professional, stranger, operator and the grantee cannot create or withdraw, with
 *       byte-identical refusals; after release nobody can withdraw;
 *   h · 0072's immediate approvals behave as before with 0078 applied, and the rollback restores 0072.
 *
 * HOW THE ESTATE IS RELEASED. The case is opened and VERIFIED through the real routines (executor
 * initiation; operator level and decision, with the admin gate's session-freshness legs stubbed). The
 * three remaining steps — notice dispatched, window opened, released — go through the sanctioned seam
 * `apply_estate_lifecycle_transition`, which enforces the closed transition map. The real
 * `authorize_release` door needs a provider-accepted owner notice, a configured window and a second
 * operator; none of that is part of this rule and none of it is simulated.
 *
 * What it does NOT prove: anything about bytes (test/afterReleaseFileView.test.ts, storage mocked), or
 * anything about a deployed project. Real bytes need a hosted run.
 *
 * ★ IT CANNOT BE POINTED AT A REAL DATABASE. No --database-url, no project ref, no .env read; it talks
 *   only to the container it created (aw-b3fv-<pid>), through `docker exec`, and removes it in `finally`.
 * ★ EXITS 2 WITHOUT DOCKER. ★ POSITIVE CONTROLS FIRST. ★ Never prints a fixture id or a path.
 *
 * Usage: node scripts/verifyAfterReleaseFileView.mjs [--keep] [--migration <alternative 0078>] [--mutants [--shard k/n] [--only <text>]]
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
const M0065 = find('0065_'), M0072 = find('0072_');
const migArg = process.argv.indexOf('--migration');
const M0078 = migArg >= 0 && process.argv[migArg + 1] ? resolve(process.argv[migArg + 1]) : find('0078_');
const say = (m) => console.log(m);
const RUNBOOK = join(ROOT, 'docs/after-release-file-view.md');
const runbookSql = (marker) => { const m = [...readFileSync(RUNBOOK, 'utf8').matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]).filter((b) => b.startsWith(`-- ${marker} `) || b.startsWith(`-- ${marker}\n`)); if (m.length !== 1) throw new Error(`runbook block "${marker}" not found exactly once`); return m[0]; };

// ── --mutants: each deliberately broken copy of 0078 must make this same verification FAIL (exit 1) ──
if (process.argv.includes('--mutants')) {
  const src = readFileSync(find('0078_'), 'utf8');
  const RESOLVER_GATE = "  if not coalesce(public.release_condition_satisfied(\n       'after_verified_death', null, 'standard', public.estate_lifecycle_state(d.estate_id)), false) then\n    return;\n  end if;\n";
  const MUTANTS = [
    // ── decision 3: effective only once released ──
    ['the opener does not ask whether the estate is released', (s) => s.replace(RESOLVER_GATE, '')],
    ['the opener is effective from death_verified (the premise the instruction rested on)', (s) => s.replace(RESOLVER_GATE, "  if public.estate_lifecycle_state(d.estate_id) not in ('death_verified', 'owner_notification_dispatched', 'challenge_window', 'released') then\n    return;\n  end if;\n")],
    ['the opener is effective once a challenge window is open', (s) => s.replace(RESOLVER_GATE, "  if public.estate_lifecycle_state(d.estate_id) not in ('challenge_window', 'released') then\n    return;\n  end if;\n")],
    // ── decision 4: bound to the approved version and digest; ended for good ──
    ['a replacement does not end the instruction', (s) => s.replace("    update public.document_file_view_instructions\n       set ended_at = clock_timestamp(), ended_reason = 'file_replaced'\n     where document_id = new.id and ended_at is null;\n", '')],
    ['a replacement ends nothing AND the opener ignores the version (the version binding dropped)', (s) => s.replace("    update public.document_file_view_instructions\n       set ended_at = clock_timestamp(), ended_reason = 'file_replaced'\n     where document_id = new.id and ended_at is null;\n", '').replace("if not found or i.file_version is distinct from d.file_version then return; end if;", "if not found then return; end if;")],
    // NOT a mutant on its own: dropping ONLY the opener's version comparison changes nothing observable,
    // because the replacement trigger has already ended the instruction. Run, survived, recorded here
    // as EQUIVALENT; the compound mutant above is what proves the version binding is load-bearing.
    ['the release does not compare the instruction\'s digest', (s) => s.replace("if r.opener in ('grantee', 'instruction') and r.content_sha256 is distinct from p_content_sha256 then", "if r.opener = 'grantee' and r.content_sha256 is distinct from p_content_sha256 then")],
    ['an ended instruction is revived by restoring the grant', (s) => s.replace("  if old.ended_at is not null then\n    raise exception 'after_release_instruction_ended_is_final' using errcode = 'P0001';\n  end if;\n", '').replace("  perform public.after_release_end_ineligible(old.estate_id);\n  return null;", "  update public.document_file_view_instructions set ended_at = null, ended_reason = null\n   where grant_id = new.id and ended_at is not null and public.after_release_qualifies(new.id);\n  perform public.after_release_end_ineligible(old.estate_id);\n  return null;")],
    ['an ended instruction can be reinstated by a direct write (guard removed)', (s) => s.replace("  if old.ended_at is not null then\n    raise exception 'after_release_instruction_ended_is_final' using errcode = 'P0001';\n  end if;\n", '')],
    ['a grant that stops qualifying does not end the instruction', (s) => s.replace("   where i.estate_id = p_estate and i.ended_at is null and not public.after_release_qualifies(i.grant_id);", "   where false;")],
    ['a re-bound grant keeps its instruction', (s) => s.replace("       set ended_at = clock_timestamp(), ended_reason = 'binding_changed'\n     where grant_id = old.id and ended_at is null;", "       set ended_at = clock_timestamp(), ended_reason = 'binding_changed'\n     where false;")],
    // ── decision 1: who qualifies ──
    ['a category grant qualifies (for every document in its estate)', (s) => s.replace("  if not found or g.status <> 'active' or g.document_id is null or g.visibility_tier <> 'full_detail'\n     or g.release_condition is distinct from 'after_verified_death' then\n    return false;\n  end if;", "  if not found or g.status <> 'active' or g.visibility_tier <> 'full_detail'\n     or g.release_condition is distinct from 'after_verified_death' then\n    return false;\n  end if;\n  if g.document_id is null then return true; end if;").replace("     or g.document_id is distinct from p_document_id\n     or g.grantee_user_id is distinct from p_grantee_user_id then\n    raise exception 'file_view_binding_changed'", "     or (g.document_id is not null and g.document_id is distinct from p_document_id)\n     or g.grantee_user_id is distinct from p_grantee_user_id then\n    raise exception 'file_view_binding_changed'")],
    ['any tier qualifies', (s) => s.replace(" or g.document_id is null or g.visibility_tier <> 'full_detail'\n", " or g.document_id is null\n")],
    ['an immediate grant qualifies', (s) => s.replace("     or g.release_condition is distinct from 'after_verified_death' then\n    return false;", "     then\n    return false;")],
    ['grantability for the document\'s sensitivity is not asked', (s) => s.replace("  return coalesce(public.document_grantable(g.grantee_role, v_sens), false);\n", "  return true;\n")],
    ['Sam opens without an instruction (any live instruction on the document will do)', (s) => s.replace("   where it.document_id = d.id and it.grantee_user_id = p_user_id and it.ended_at is null;", "   where it.document_id = d.id and it.ended_at is null limit 1;").replace("  if not found or g.grantee_user_id is distinct from p_user_id or g.document_id is distinct from d.id then return; end if;\n", '')],
    // ── decision 2: create only while living; withdraw before release only ──
    ['an instruction can be created during a running case', (s) => s.replace("  select public.estate_lifecycle_state(p_estate) = 'active';", "  select public.estate_lifecycle_state(p_estate) in ('active', 'death_verification_pending', 'death_verified', 'owner_notification_dispatched', 'challenge_window', 'challenge_halted');")],
    ['an instruction can be created at any time, after release included', (s) => s.replace("  select public.estate_lifecycle_state(p_estate) = 'active';", "  select true;")],
    ['a withdrawal is allowed after release', (s) => s.replace("  if coalesce(public.release_condition_satisfied(\n       'after_verified_death', null, 'standard', public.estate_lifecycle_state(g.estate_id)), false) then\n    raise exception 'after_release_released'", "  if false then\n    raise exception 'after_release_released'")],
    ['a withdrawal leaves outstanding confirmations usable', (s) => s.replace("     set used_at = clock_timestamp(), outcome = 'withdrawn'\n   where grant_id = p_grant_id and used_at is null;", "     set used_at = clock_timestamp(), outcome = 'withdrawn'\n   where false;")],
    ['someone who is not the owner may withdraw (both ownership checks removed)', (s) => s.replace("  select * into g from public.access_grants where id = p_grant_id;\n  if not found or not public.is_estate_owner(g.estate_id) then\n    raise exception 'not_estate_owner' using errcode = '42501';\n  end if;\n\n  -- The ORIGINAL binding, as the owner asked about it.\n  v_estate := g.estate_id;", "  select * into g from public.access_grants where id = p_grant_id;\n  if not found then\n    raise exception 'not_estate_owner' using errcode = '42501';\n  end if;\n\n  -- The ORIGINAL binding, as the owner asked about it.\n  v_estate := g.estate_id;").replace("  if not found or g.estate_id is distinct from v_estate or not public.is_estate_owner(g.estate_id) then", "  if not found or g.estate_id is distinct from v_estate then")],
    ['someone who is not the owner may create', (s) => s.replace("  if not found or not public.file_view_owner_is(p_owner_id, g.estate_id) then\n    raise exception 'not_estate_owner' using errcode = '42501';\n  end if;\n  if g.estate_id is distinct from p_estate_id", "  if not found then\n    raise exception 'not_estate_owner' using errcode = '42501';\n  end if;\n  if g.estate_id is distinct from p_estate_id")],
    ['the server connection may create an instruction by itself', (s) => s.replace("revoke execute on function public.begin_after_release_file_view(uuid, uuid, uuid, uuid, integer) from public, anon, service_role;", "revoke execute on function public.begin_after_release_file_view(uuid, uuid, uuid, uuid, integer) from public, anon;")],
    ['a signed-in client may complete an instruction with a digest of their choosing', (s) => s.replace("revoke execute on function public.complete_after_release_file_view(uuid, text) from public, anon, authenticated;", "revoke execute on function public.complete_after_release_file_view(uuid, text) from public, anon;")],
    ['clients may read the instructions table', (s) => s.replace("revoke all on table public.document_file_view_instructions from public, anon, authenticated, service_role;", "grant select on table public.document_file_view_instructions to authenticated;\ndrop policy if exists p_open on public.document_file_view_instructions;\ncreate policy p_open on public.document_file_view_instructions for select to authenticated using (true);")],
    // ── the confirmation and the record ──
    ['changed bytes at confirm still record the instruction', (s) => s.replace("  if p_content_sha256 is distinct from c.content_sha256 then\n    update public.document_file_view_instruction_confirmations\n       set used_at = clock_timestamp(), outcome = 'content_changed'", "  if false then\n    update public.document_file_view_instruction_confirmations\n       set used_at = clock_timestamp(), outcome = 'content_changed'")],
    // ── pending confirmations die with eligibility; withdrawal decides under the lock ──
    ['pending confirmations survive a grant that stops qualifying', (s) => s.replace("  update public.document_file_view_instruction_confirmations c\n     set used_at = clock_timestamp(), outcome = 'invalidated'\n   where c.estate_id = p_estate and c.used_at is null and not public.after_release_qualifies(c.grant_id);\n", '')],
    ['pending confirmations survive a re-bound grant', (s) => s.replace("    update public.document_file_view_instruction_confirmations\n       set used_at = clock_timestamp(), outcome = 'invalidated'\n     where grant_id = old.id and used_at is null;\n", '')],
    ['pending confirmations survive a replaced file', (s) => s.replace("    update public.document_file_view_instruction_confirmations\n       set used_at = clock_timestamp(), outcome = 'invalidated'\n     where document_id = new.id and used_at is null;\n", '')],
    ['pending confirmations survive a change of the estate owner', (s) => s.replace("  when (old.owner_id is distinct from new.owner_id)\n  execute function public.estates_after_release_rule();", "  when (false)\n  execute function public.estates_after_release_rule();")],
    ['the withdrawal does not re-check ownership under the lock (recheck deleted)', (s) => s.replace("  -- AFTER the lock: the grant and ownership, read again — and the grant still in the estate locked.\n  select * into g from public.access_grants where id = p_grant_id;\n  if not found or g.estate_id is distinct from v_estate or not public.is_estate_owner(g.estate_id) then\n    raise exception 'not_estate_owner' using errcode = '42501';\n  end if;\n", '')],
    ['the withdrawal re-checks ownership BEFORE the lock (recheck moved)', (s) => { const block = "  -- AFTER the lock: the grant and ownership, read again — and the grant still in the estate locked.\n  select * into g from public.access_grants where id = p_grant_id;\n  if not found or g.estate_id is distinct from v_estate or not public.is_estate_owner(g.estate_id) then\n    raise exception 'not_estate_owner' using errcode = '42501';\n  end if;\n"; return s.replace(block, '').replace("  perform public.file_view_take_locks(v_estate);\n", block + "  perform public.file_view_take_locks(v_estate);\n"); }],
    ['the withdrawal does not compare the grant\'s binding with the original under the lock', (s) => s.replace("  if g.document_id is distinct from v_doc or g.grantee_user_id is distinct from v_person then\n    raise exception 'file_view_binding_changed' using errcode = 'P0001';\n  end if;\n", '')],
    // ── consent lifetime ──
    ['opening a death case leaves pending confirmations usable', (s) => s.replace("  if coalesce(public.after_release_estate_living(new.estate_id), false) then\n    return null;\n  end if;\n  perform public.file_view_take_locks(new.estate_id);", "  return null;\n  perform public.file_view_take_locks(new.estate_id);")],
    ['opening a death case also ends confirmed instructions', (s) => s.replace("   where estate_id = new.estate_id and used_at is null;\n  return null;", "   where estate_id = new.estate_id and used_at is null;\n  update public.document_file_view_instructions set ended_at = clock_timestamp(), ended_reason = 'eligibility_lost'\n   where estate_id = new.estate_id and ended_at is null;\n  return null;")],
    ['an owner change leaves the former owner\'s instructions live', (s) => s.replace("  update public.document_file_view_instructions\n     set ended_at = clock_timestamp(), ended_reason = 'owner_changed'\n   where estate_id = new.id and ended_at is null;\n", '')],
    ['changing the owner back revives the instructions the change ended', (s) => s.replace("  if old.ended_at is not null then\n    raise exception 'after_release_instruction_ended_is_final' using errcode = 'P0001';\n  end if;\n", '').replace("   where estate_id = new.id and used_at is null;\n  return null;", "   where estate_id = new.id and used_at is null;\n  update public.document_file_view_instructions set ended_at = null, ended_reason = null\n   where estate_id = new.id and ended_reason = 'owner_changed' and instructed_by_user_id = new.owner_id;\n  return null;")],
    ['the attempt does not name the instruction (and the opener is recorded as a grantee)', (s) => s.replace("  values (r.estate_id, p_document_id, v_uid, r.opener, r.approval_id, r.instruction_id, r.file_version,", "  values (r.estate_id, p_document_id, v_uid, case when r.opener = 'instruction' then 'grantee' else r.opener end, r.approval_id, null, r.file_version,")],
    ['the open audit does not name the instruction', (s) => s.replace("'approval_id', r.approval_id, 'instruction_id', r.instruction_id, 'grant_id', r.grant_id,\n                       'attempt_id', v_id, 'via', 'authorize_document_file_open'", "'approval_id', r.approval_id, 'grant_id', r.grant_id,\n                       'attempt_id', v_id, 'via', 'authorize_document_file_open'")],
    ['the owner\'s state calls an instruction withdrawable after release', (s) => s.replace("           x.instructed and not v_released", "           x.instructed")],
    ['an immediate approval now falls through to the instruction branch only (0072 approvals stop opening)', (s) => s.replace("      return query select 'grantee'::text, a.id, a.grant_id, d.estate_id, d.storage_path,\n                          d.mime_type, d.size_bytes, d.file_version, a.content_sha256, null::uuid;\n      return;", "      null;")],
  ];
  const shardArg = process.argv.indexOf('--shard');
  const [shardK, shardN] = shardArg >= 0 ? (process.argv[shardArg + 1] ?? '').split('/').map(Number) : [1, 1];
  if (!(Number.isInteger(shardK) && Number.isInteger(shardN) && shardN >= 1 && shardK >= 1 && shardK <= shardN)) { console.error('REFUSED — --shard expects k/n with 1 <= k <= n'); process.exit(2); }
  const onlyArg = process.argv.indexOf('--only');
  const only = onlyArg >= 0 ? (process.argv[onlyArg + 1] ?? '') : '';
  const SELECTED = MUTANTS.filter((m, i) => i % shardN === shardK - 1 && m[0].includes(only));
  if (SELECTED.length === 0) { console.error('REFUSED — no mutant selected'); process.exit(2); }
  const dir = mkdtempSync(join(tmpdir(), 'aw-0078-mutants-'));
  let survived = 0, broken = 0;
  try {
    for (const [name, mutate] of SELECTED) {
      const out = mutate(src);
      if (out === src) { broken += 1; say(`  FAIL mutant did not apply: ${name}`); continue; }
      const p = join(dir, 'mutant.sql'); writeFileSync(p, out);
      const r = spawnSync(process.execPath, [SELF, '--migration', p], { encoding: 'utf8', timeout: 900_000 });
      const failed = ((r.stdout ?? '').match(/^  FAIL .*$/gm) ?? []);
      if (r.status === 1 && failed.length > 0) say(`  killed   ${name} — ${failed.length} check(s) failed, first: ${failed[0].trim().slice(5, 150)}`);
      else { survived += 1; say(`  SURVIVED ${name} (exit ${r.status})\n${(r.stderr || '').slice(0, 400)}`); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  say(`\nmutants: ${SELECTED.length}${shardN > 1 ? ` (shard ${shardK}/${shardN} of ${MUTANTS.length})` : ''} · killed ${SELECTED.length - survived - broken} · survived ${survived} · not applied ${broken}`);
  process.exit(survived + broken === 0 ? 0 : 1);
}

const CONTAINER = `aw-b3fv-${process.pid}`;
const KEEP = process.argv.includes('--keep');
const rm = () => { if (!KEEP) spawnSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' }); };   // only the container this run created, by exact name
const exec = (args, input) => spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-v', 'ON_ERROR_STOP=1', '-q', ...args, '-f', '-'], { input, encoding: 'utf8' });
const psql = (sql) => exec([], sql);
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed:\n${(r.stderr || '').slice(0, 1500)}`); };
const errOf = (r) => ((r.stderr || '').split('\n').find((l) => /ERROR:/.test(l)) ?? 'error').replace(/^.*ERROR:\s*/, '').trim();
/** One statement as postgres (uid null), a signed-in synthetic user, or with a role switch in `pre`. Output read after a marker. */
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
/** A second (and third) connection, for staging a race: statements run in order, answers read by marker. */
class Session { constructor() { this.buf = ''; this.n = 0; this.w = new Map();
    this.p = spawn('docker', ['exec', '-i', CONTAINER, 'sh', '-c', 'psql -U postgres -X -q -At 2>&1']);
    this.p.stdout.on('data', (d) => { this.buf += d.toString(); for (const [k, v] of this.w) { const i = this.buf.indexOf(`<<DONE ${k}>>`); if (i >= 0) { this.w.delete(k); v.resolve(this.buf.slice(v.from, i).trim()); } } }); }
  run(sql) { const k = ++this.n; const from = this.buf.length; let res; const promise = new Promise((r) => (res = r)); this.w.set(k, { from, resolve: res });
    this.p.stdin.write(sql.trim().replace(/;?$/, ';') + `\n\\echo <<DONE ${k}>>\n`); return promise; }
  async init() { await this.run('\\set VERBOSITY terse'); this.pid = (await this.run('select pg_backend_pid()')).trim(); return this; }
  end() { this.p.stdin.end(); } }
/** `42501: not_estate_owner` → `not_estate_owner`; the code is kept by `full`. */
const code = (v) => String(v).replace(/^refused:/, '').replace(/^[0-9A-Z]{5}:\s*/, '');

let failures = 0, checks = 0;
const check = (ok, what) => { checks += 1; if (!ok) failures += 1; say(`${ok ? '  ok  ' : '  FAIL'} ${what}`); };

// ── synthetic identities: Dana owns; Riley and Sam hold the same after-death grant; the rest are refused ──
const U = (n) => `0b780000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DANA = U(1), RILEY = U(2), SAM = U(3), CAT = U(4), LOW = U(5), PRO = U(6), STRANGER = U(7), EXEC = U(8), ADMIN = U(9), IVY = U(10);
const E = (n) => `0e780000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const E1 = E(1), E2 = E(2), E3 = E(3);
const D = (n) => `0d780000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const INS1 = D(1), INS2 = D(2), INS3 = D(3);
const G = (n) => `0c780000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const G1R = G(1), G1S = G(2), G1C = G(3), G1L = G(4), G1P = G(5), G1I = G(6), G2R = G(7), G3R = G(8), G3S = G(9), G3I = G(10);
const vault = (e, d, token = '') => `estates/${e}/vault/${d}${token ? '-' + token : ''}.pdf`;
const SHA = (c) => c.repeat(64);
const REFUSED = 'P0002: file_not_available';
const SVC = 'set role service_role;';
const svc = (sql) => run(null, sql, SVC);

const grantRow = (id, estate, grantee, role, { doc = null, category = null, tier = 'full_detail', rc = 'after_verified_death' } = {}) =>
  `insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values ('${id}', '${estate}', '${grantee}', ${lit(role)}, ${doc ? lit(doc) : 'null'}, ${lit(category)}, ${lit(tier)}, ${lit(rc)}, 'active', '${DANA}');`;
const docRow = (id, estate, title) =>
  `insert into public.documents (id, estate_id, owner_id, doc_type, doc_subtype, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${id}', '${estate}', '${DANA}', 'insurance', 'insurance_policy', ${lit(title)}, ${lit(vault(estate, id))}, 'application/pdf', 1024, false, 'high');`;
const putObject = (path) => must(psql(`insert into storage.objects (bucket_id, name, metadata) values ('documents', ${lit(path)}, '{"size": 1024, "mimetype": "application/pdf"}') on conflict do nothing;`), 'object');

// ── the instruction, the way the API does it ──
const bindingOf = (g) => run(null, `select estate_id, document_id, grantee_user_id from public.access_grants where id = '${g}'`).rows[0] ?? [E1, INS1, U(999)];
const beginSql = (g, version, b = bindingOf(g)) => `select coalesce(confirmation_id::text, '-') || '|' || already_instructed || '|' || coalesce((expires_at > clock_timestamp() + interval '9 minutes' and expires_at <= clock_timestamp() + interval '10 minutes')::text, '-') from public.begin_after_release_file_view('${b[0]}', ${b[1] ? `'${b[1]}'` : `'${INS1}'`}, '${b[2]}', '${g}', ${version})`;
const begin = (uid, g, version, b) => one(uid, beginSql(g, version, b));
const attest = (ref, sha) => { const r = svc(`select public.attest_after_release_file_view(${lit(ref)}, ${lit(sha)})`); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
const gateRow = (uid, ref) => { const r = run(uid, `select (storage_path is not null)::text || '|' || already_instructed from public.authorize_after_release_file_view_confirm(${lit(ref)})`); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
const complete = (ref, sha) => { const r = svc(`select public.complete_after_release_file_view(${lit(ref)}, ${lit(sha)})`); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
/** prepare: begin as the owner + attest on the server connection. Returns the reference, 'already_instructed', or the refusal. */
const prepare = (uid, g, version, sha = SHA('a')) => { const b = begin(uid, g, version); if (b.startsWith('refused:')) return b; const [ref, already] = b.split('|'); if (already === 'true') return 'already_instructed'; const a = attest(ref, sha); return a === 't' ? ref : a; };
/** The whole legitimate path: prepare, the owner confirms, the server reads again and completes. */
const instruct = (uid, g, version, sha = SHA('a'), shaAtConfirm = sha) => { const ref = prepare(uid, g, version, sha); if (!/^[0-9a-f-]{36}$/.test(ref)) return ref; const gt = gateRow(uid, ref); if (gt.startsWith('refused:')) return gt; if (gt.endsWith('|true')) return 'already_instructed'; return complete(ref, shaAtConfirm); };
const withdraw = (uid, g) => one(uid, `select public.withdraw_after_release_file_view('${g}')`);
const stateOf = (uid, doc, g) => one(uid, `select coalesce(string_agg(eligible || '|' || allowed || '|' || after_release_eligible || '|' || after_release_instructed || '|' || after_release_withdrawable, ','), 'none') from public.document_file_view_state('${doc}') where grant_id = '${g}'`);
const liveIns = (g) => q(`select count(*) from public.document_file_view_instructions where grant_id = '${g}' and ended_at is null`);
const endedWhy = (g) => q(`select coalesce(string_agg(ended_reason, ',' order by ended_at), '') from public.document_file_view_instructions where grant_id = '${g}' and ended_at is not null`);
const insRows = (g) => q(`select count(*) from public.document_file_view_instructions where grant_id = '${g}'`);
const liveInsId = (g) => q(`select coalesce((select id::text from public.document_file_view_instructions where grant_id = '${g}' and ended_at is null), '-')`);
/** An open, as the person: `{ shape: opener:version:pathLabel, instruction, attempt, sha }`, or a refusal. */
let PATHS = {};
const label = (p) => Object.entries(PATHS).find(([, v]) => v === p)?.[0] ?? (p ? 'an unlisted path' : '-');
const openAs = (uid, doc) => {
  const r = run(uid, `select opener || '|' || file_version || '|' || storage_path || '|' || coalesce(instruction_id::text, '-') || '|' || coalesce(approval_id::text, '-') || '|' || attempt_id || '|' || coalesce(content_sha256, '-') from public.authorize_document_file_open('${doc}')`);
  if (!r.ok) return { refused: r.err, shape: `refused:${code(r.err)}` };
  const [opener, version, path, instruction, approval, attempt, sha] = (r.rows[0]?.[0] ?? '').split('|');
  return { shape: `${opener}:${version}:${label(path)}`, opener, path, instruction, approval, attempt, sha };
};
const refusedOpen = (uid, doc) => openAs(uid, doc).refused === REFUSED;
const release = (attempt, sha) => { const r = svc(`select public.release_document_file_open(${lit(attempt)}, ${lit(sha)})`); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
const hints = (uid, estate, doc) => one(uid, `select count(*) from public.document_file_view_hints('${estate}') where document_id = '${doc}'`);
const sees = (uid, doc) => one(uid, `select count(*) from public.documents where id = '${doc}'`);
const predicate = (estate) => q(`select coalesce(public.release_condition_satisfied('after_verified_death', null, 'standard', public.estate_lifecycle_state('${estate}')), false)`);
const lifecycle = (estate) => q(`select public.estate_lifecycle_state('${estate}')`);
const seam = (estate, to, kase) => must(psql(`select public.apply_estate_lifecycle_transition('${estate}', ${lit(to)}, ${kase ? lit(kase) : 'null'}, 'verification: sanctioned seam');`), `transition to ${to}`);
const real = (uid, sql, what) => { const v = one(uid, sql); if (String(v).startsWith('refused:')) throw new Error(`fixture step failed (${what}): ${v}`); return v; };
const startCase = (estate) => real(EXEC, `select public.initiate_death_verification_case('${estate}')`, 'initiate a case');
let TOP = null;
const verifyCase = (kase) => { real(ADMIN, `select public.admin_set_attained_verification_level('${kase}', '${TOP}', 'synthetic basis')`, 'attain a level'); return real(ADMIN, `select public.admin_decide_death_verification_case('${kase}', 'verify', 'synthetic decision')`, 'verify the case'); };
const openWindow = (estate, kase) => { seam(estate, 'challenge_window', kase); must(psql(`update public.estate_lifecycle set challenge_window_started_at = now() where estate_id = '${estate}';`), 'window clock'); };
const releaseEstate = (estate, kase) => { seam(estate, 'released', kase); };
/** Walk a verified case to the window, then release it. */
const toReleased = (estate) => { const k = startCase(estate); verifyCase(k); seam(estate, 'owner_notification_dispatched', k); openWindow(estate, k); releaseEstate(estate, k); return k; };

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
    -- ★ VERIFICATION-ONLY: the admin gate's session-freshness legs. Not production DDL, not evidence about the gate.
    create or replace function auth.jwt() returns jsonb language sql stable as $fn$ select jsonb_build_object('iat', extract(epoch from now())::bigint, 'aal', 'aal2') $fn$;
    create or replace function public.aal2_is_current() returns boolean language sql stable as $fn$ select true $fn$;
    grant select, insert, update, delete on storage.objects to service_role;
    alter role service_role bypassrls;
    -- ★ AS ON A HOSTED PROJECT: every new function and table in public is handed to the three API roles
    --   by default. 0078's own revokes are therefore what keeps a client out — and are what is tested.
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`), 'verification overrides');
  for (const [id, who] of [[DANA, 'dana'], [RILEY, 'riley'], [SAM, 'sam'], [CAT, 'cat'], [LOW, 'low'], [PRO, 'pro'], [STRANGER, 'stranger'], [EXEC, 'executor'], [ADMIN, 'operator'], [IVY, 'ivy']])
    must(psql(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', '${who}@example.test', now()) on conflict do nothing;`), 'user');
  must(psql(`insert into public.estates (id, owner_id, name) values ('${E1}', '${DANA}', 'Oak Grove Estate'), ('${E2}', '${DANA}', 'Birch Lane Estate'), ('${E3}', '${DANA}', 'Cedar Row Estate');
    insert into public.admins (user_id) values ('${ADMIN}') on conflict do nothing;
    insert into public.document_type (value, display_name) values ('insurance', 'Insurance') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('low', 'Low'), ('medium', 'Medium'), ('high', 'High'), ('restricted', 'Restricted'), ('sealed', 'Sealed') on conflict do nothing;
    insert into public.document_subtype (subtype, parent_doc_type, display_name) values ('insurance_policy', 'insurance', 'Insurance policy') on conflict do nothing;
    insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values
      ('${E1}', '${EXEC}', 'executor', 'active', '${DANA}'), ('${E2}', '${EXEC}', 'executor', 'active', '${DANA}'), ('${E3}', '${EXEC}', 'executor', 'active', '${DANA}');
    insert into public.release_safety_policy (id, challenge_window) values (true, interval '7 days') on conflict (id) do update set challenge_window = excluded.challenge_window;
    ${docRow(INS1, E1, 'Insurance policy')} ${docRow(INS2, E2, 'Insurance policy')} ${docRow(INS3, E3, 'Insurance policy')}
    ${grantRow(G1R, E1, RILEY, 'beneficiary', { doc: INS1 })}
    ${grantRow(G1S, E1, SAM, 'beneficiary', { doc: INS1 })}
    ${grantRow(G1C, E1, CAT, 'beneficiary', { category: 'estate_documents' })}
    ${grantRow(G1L, E1, LOW, 'beneficiary', { doc: INS1, tier: 'limited_detail' })}
    ${grantRow(G1P, E1, PRO, 'professional_delegate', { doc: INS1 })}
    ${grantRow(G1I, E1, IVY, 'beneficiary', { doc: INS1, rc: 'immediately' })}
    ${grantRow(G2R, E2, RILEY, 'beneficiary', { doc: INS2 })}
    ${grantRow(G3R, E3, RILEY, 'beneficiary', { doc: INS3 })}
    ${grantRow(G3S, E3, SAM, 'beneficiary', { doc: INS3 })}
    ${grantRow(G3I, E3, IVY, 'beneficiary', { doc: INS3, rc: 'immediately' })}`), 'synthetic estates, designations, documents and grants');
  for (const [e, d] of [[E1, INS1], [E2, INS2], [E3, INS3]]) putObject(vault(e, d));
  PATHS = { 'v1 path (estate 1)': vault(E1, INS1), 'v1 path (estate 2)': vault(E2, INS2), 'v2 path (estate 2)': vault(E2, INS2, 'v2'), 'v1 path (estate 3)': vault(E3, INS3) };
  TOP = q(`select enumlabel from pg_enum where enumtypid = 'public.verification_level'::regtype order by enumsortorder desc limit 1`);
  say(`bootstrap applied: ${phases.length} phases + 0065`);

  // ══ P · applying 0072, then 0078 ══
  say('\n── P · 0078 needs 0072, applies twice, and the runbook answers as documented ──');
  const firstRow = (sql) => { const r = run(null, sql); if (!r.ok) throw new Error(`runbook query failed: ${r.err}`); return (r.rows[0] ?? []).join(' | '); };
  const sql0078 = readFileSync(M0078, 'utf8');
  const without = exec(['-1'], sql0078);
  check(without.status !== 0 && /0078_prerequisite_missing/.test(without.stderr), 'on a database WITHOUT 0072, 0078 refuses by its guard and changes nothing');
  const preMissing = firstRow(runbookSql('preflight-0078')).split(' | ');
  check(Number(preMissing[0]) > 0 && preMissing[1] === '0', `…and the runbook preflight reports prerequisites missing and nothing applied (${preMissing.join(' | ')})`);
  must(exec(['-1'], readFileSync(M0072, 'utf8')), '0072');
  const ROUTINES_0072 = ['file_open_resolve', 'authorize_document_file_open', 'release_document_file_open', 'document_file_view_hints', 'document_file_view_state'];
  const sig0072 = () => q(`select md5(string_agg(p.oid::regprocedure::text || pg_get_function_result(p.oid) || md5(p.prosrc) || coalesce(p.proacl::text, '-'), ',' order by p.proname)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in (${ROUTINES_0072.map(lit).join(',')})`);
  const others = () => q(`select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc) || coalesce(p.proacl::text, '-'), ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname not in (${ROUTINES_0072.map(lit).join(',')}) and p.proname not like '%after_release%' and p.proname <> 'document_file_view_instructions_guard'`);
  const sig72Before = sig0072(), othersBefore = others();
  check(firstRow(runbookSql('preflight-0078')) === '0 | 0 | read committed', `the runbook preflight on 0072: nothing missing, nothing applied, read committed (${firstRow(runbookSql('preflight-0078'))})`);
  must(exec(['-1'], sql0078), '0078 as one transaction');
  must(exec(['-1'], sql0078), '0078 applied a second time');
  const POST_EXPECTED = '2 | 2 | 0 | 0 | 1 | 5 | 14 | 3 | 2 | 0 | 9 | 0 | 1 | 3';
  check(firstRow(runbookSql('postcheck-0078')) === POST_EXPECTED, `the runbook postcheck answers as documented: ${firstRow(runbookSql('postcheck-0078'))}`);
  check(firstRow(runbookSql('preflight-0078')) === '0 | 17 | read committed', `the preflight now reports 0078 as applied (${firstRow(runbookSql('preflight-0078'))})`);
  check(others() === othersBefore, 'every routine outside 0078 and the five re-created 0072 routines is exactly as it was');

  // ══ positive controls ══
  say('\n── positive controls: the owner opens; the matcher can say yes ──');
  check(openAs(DANA, INS1).shape === 'owner:1:v1 path (estate 1)', 'Dana (owner) opens her own file at version 1 — the open path works');
  check(predicate(E1) === 'f' && lifecycle(E1) === 'active', 'estate 1 starts active, and the after-death predicate is false there');

  // ══ decision 1: what qualifies ══
  say('\n── decision 1: one person, one document-specific full-detail after-death grant ──');
  check(stateOf(DANA, INS1, G1R) === 'false|false|true|false|false', `Riley's grant: not 0072-eligible (after-death), instruction possible, none yet (${stateOf(DANA, INS1, G1R)})`);
  check(code(begin(DANA, G1C, 1, [E1, INS1, CAT])) === 'file_view_binding_changed' && insRows(G1C) === '0', 'a CATEGORY grant cannot carry an instruction for a document (refused, nothing recorded)');
  check(code(begin(DANA, G1L, 1)) === 'after_release_not_eligible' && stateOf(DANA, INS1, G1L).split('|')[2] === 'false', 'a limited-detail document grant does not qualify (after_release_not_eligible; state says not eligible)');
  check(code(begin(DANA, G1I, 1)) === 'after_release_not_eligible' && stateOf(DANA, INS1, G1I).split('|')[2] === 'false', 'an IMMEDIATE full-detail grant does not qualify — that is 0072\'s approval, a separate record');
  check(code(begin(DANA, G1R, 2)) === 'file_view_file_changed', 'a confirmation for a version the file is not at is refused (file_view_file_changed)');
  check(code(begin(DANA, G1R, 1, [E1, INS1, SAM])) === 'file_view_binding_changed', 'a confirmation naming another person than the grant\'s is refused (file_view_binding_changed)');

  // ══ a · instruct, then refused at every state before release ══
  say('\n── a · Dana instructs Riley; before release Riley is refused at every state ──');
  check(instruct(DANA, G1R, 1) === 'instructed' && liveIns(G1R) === '1', 'Dana instructs Riley for "Insurance policy" v1: instructed, one live instruction');
  check(stateOf(DANA, INS1, G1R) === 'false|false|true|true|true', `…the owner's state: instructed and withdrawable (${stateOf(DANA, INS1, G1R)})`);
  check(prepare(DANA, G1R, 1) === 'already_instructed' && liveIns(G1R) === '1', 'a second instruction for the same person and document answers already_instructed, still one live row');
  const ATT0 = q(`select count(*) from public.document_file_open_attempts`);
  const states = [];
  const atState = (name) => { const r = openAs(RILEY, INS1); const ok = r.refused === REFUSED && hints(RILEY, E1, INS1) === '0' && predicate(E1) === 'f' && lifecycle(E1) === name; states.push(`${name}: ${r.shape}, predicate ${predicate(E1)}`); check(ok, `Riley at ${name}: ${r.shape}; no Open hint; predicate ${predicate(E1)}`); };
  atState('active');
  const CASE1 = startCase(E1);
  atState('death_verification_pending');
  // d · creation during a case is refused; withdrawal is not (proved on estate 3 with a real withdrawal)
  check(code(begin(DANA, G1S, 1)) === 'after_release_not_living' && insRows(G1S) === '0', 'd · while a case is underway Dana cannot create one for Sam (after_release_not_living)');
  check(stateOf(DANA, INS1, G1S) === 'false|false|false|false|false' && stateOf(DANA, INS1, G1R) === 'false|false|false|true|true', '…the state shows Sam not eligible now, and Riley still instructed and withdrawable');
  check(verifyCase(CASE1) === 'verified', 'an operator verifies the case through the real routine');
  atState('death_verified');
  seam(E1, 'owner_notification_dispatched', CASE1);
  atState('owner_notification_dispatched');
  openWindow(E1, CASE1);
  atState('challenge_window');
  must(psql(`update public.release_safety_policy set challenge_window = interval '1 second'; update public.estate_lifecycle set challenge_window_started_at = now() - interval '1 day' where estate_id = '${E1}';`), 'the window elapses');
  check(q(`select (now() > challenge_window_started_at + public.challenge_window_duration())::text from public.estate_lifecycle where estate_id = '${E1}'`) === 'true', 'the challenge window has ELAPSED (started a day ago, one second long) and the estate is still not released');
  atState('challenge_window');
  check(q(`select count(*) from public.document_file_open_attempts`) === ATT0 && liveIns(G1R) === '1', '…six refusals, no open attempt recorded, and the instruction is still live through all of it');
  must(psql(`update public.release_safety_policy set challenge_window = interval '7 days';`), 'policy back');

  // ══ b · release ══
  say('\n── b · released through the sanctioned seam: Riley opens the approved version, Sam does not ──');
  const samBefore = sees(SAM, INS1);
  say(`  (measured) before release Sam's document-details read returns ${samBefore} row(s) for the document`);
  releaseEstate(E1, CASE1);
  check(lifecycle(E1) === 'released' && predicate(E1) === 't', 'estate 1 is released, and only now is the after-death predicate true');
  const rOpen = openAs(RILEY, INS1);
  const INS_ID = liveInsId(G1R);
  check(rOpen.shape === 'instruction:1:v1 path (estate 1)' && rOpen.sha === SHA('a'), `Riley's open after release: ${rOpen.shape}, bound to the approved digest`);
  check(rOpen.instruction === INS_ID && rOpen.approval === '-', '…the authorization names Riley\'s instruction, and no 0072 approval');
  check(/^[0-9a-f-]{36}$/.test(rOpen.attempt ?? '') && q(`select opener || '|' || coalesce((instruction_id = '${INS_ID}')::text, 'null') || '|' || (approval_id is null)::text from public.document_file_open_attempts where id = '${rOpen.attempt}'`) === 'instruction|true|true', '…the recorded ATTEMPT names the instruction (opener instruction)');
  check(q(`select (metadata->>'instruction_id' = '${INS_ID}')::text || '|' || (metadata->>'opener') from public.audit_logs where action = 'document.file_open_attempted' order by id desc limit 1`) === 'true|instruction', '…and so does the audit row');
  check(release(rOpen.attempt, SHA('a')) === 't', '…the release with the approved digest is granted');
  check(hints(RILEY, E1, INS1) === '1', 'Riley now finds the Open control (the hint asks the same resolver)');
  const sOpen = openAs(SAM, INS1);
  check(sOpen.refused === REFUSED && hints(SAM, E1, INS1) === '0', `Sam, same grant, no instruction: ${sOpen.shape}; no Open hint`);
  check(sees(SAM, INS1) === '1', '…while Sam\'s document-details read still works after release');
  for (const [who, uid] of [['Cat (category grant)', CAT], ['Low (limited detail)', LOW], ['the professional', PRO], ['a stranger', STRANGER], ['the executor', EXEC], ['the operator', ADMIN]]) check(openAs(uid, INS1).refused === REFUSED, `${who} cannot open it after release: same refusal`);

  // g · after release nobody can withdraw or create
  say('\n── g/d · after release nobody can withdraw, and nobody can create ──');
  check(code(withdraw(DANA, G1R)) === 'after_release_released' && liveIns(G1R) === '1', 'Dana cannot withdraw after release (after_release_released); the instruction is untouched');
  check(stateOf(DANA, INS1, G1R) === 'false|false|false|true|false', `…and her state says instructed, not withdrawable (${stateOf(DANA, INS1, G1R)})`);
  check(code(begin(DANA, G1S, 1)) === 'after_release_not_living', 'Dana cannot create one for Sam after release (after_release_not_living)');
  const OUTSIDERS = [['the executor', EXEC], ['the professional', PRO], ['a stranger', STRANGER], ['Riley', RILEY], ['the operator', ADMIN]];
  const wRef = withdraw(DANA, U(999)).replace(/^refused:/, '');
  const wAfter = OUTSIDERS.map(([, uid]) => withdraw(uid, G1R).replace(/^refused:/, ''));
  check(wAfter.every((e) => e === wRef) && wRef === '42501: not_estate_owner' && liveIns(G1R) === '1', `after release, ${OUTSIDERS.length} non-owners withdrawing get the same bytes as a nonexistent grant (${wRef})`);
  check(!svc(`select public.withdraw_after_release_file_view('${G1R}')`).ok && /permission denied/.test(svc(`select public.withdraw_after_release_file_view('${G1R}')`).err), 'the server connection cannot withdraw (no execute privilege) — no operator override');

  // h · 0072 alongside
  say('\n── h · 0072\'s immediate approval, with 0078 applied ──');
  // An immediate approval for Ivy, opened after release (0072 does not create new approvals after release, so the approval was made on estate 3 below — here, its refusal).
  check(stateOf(DANA, INS1, G1I).split('|').slice(0, 2).join('|') === 'false|false', '0072: after release no new immediate approval is offered (eligible false), exactly as 0072 decides');

  // ══ the content-mismatch ending ══
  const r2 = openAs(RILEY, INS1);
  check(release(r2.attempt, SHA('b')) === 'f' && liveIns(G1R) === '0' && endedWhy(G1R) === 'content_mismatch', 'stored bytes that differ from the approved digest are refused, and END the instruction (content_mismatch)');
  check(refusedOpen(RILEY, INS1), '…after which Riley is refused');

  // ══ c · replacement, on a fresh estate ══
  say('\n── c · estate 2: v1 instructed, replaced with v2 before release ──');
  check(instruct(DANA, G2R, 1) === 'instructed', 'Dana instructs Riley for v1');
  check(stateOf(DANA, INS2, G2R).split('|')[3] === 'true', 'the state carries instructed = true — the replacement warning lists Riley (flags suffice)');
  // a rejected case ends nothing
  const CASE2a = startCase(E2);
  real(ADMIN, `select public.admin_decide_death_verification_case('${CASE2a}', 'reject', 'synthetic rejection')`, 'reject');
  check(lifecycle(E2) === 'active' && liveIns(G2R) === '1', 'a case that is opened and REJECTED returns the estate to active and leaves the instruction exactly as it was');
  putObject(vault(E2, INS2, 'v2'));
  check(one(DANA, `select public.replace_vault_document('${INS2}', ${lit(vault(E2, INS2, 'v2'))}) is not null`) === 't' && q(`select file_version from public.documents where id = '${INS2}'`) === '2', 'Dana replaces the file through the real routine: version 2');
  check(liveIns(G2R) === '0' && endedWhy(G2R) === 'file_replaced', 'the instruction ENDED, reason file_replaced');
  check(stateOf(DANA, INS2, G2R) === 'false|false|true|false|false', `…the state: not instructed, a new one possible while living (${stateOf(DANA, INS2, G2R)})`);
  const CASE2 = startCase(E2);
  check(code(begin(DANA, G2R, 2)) === 'after_release_not_living' && insRows(G2R) === '1', 'once a case has started, re-instructing (for v2) is refused: after_release_not_living');
  verifyCase(CASE2); seam(E2, 'owner_notification_dispatched', CASE2); openWindow(E2, CASE2); releaseEstate(E2, CASE2);
  const c2 = openAs(RILEY, INS2);
  check(lifecycle(E2) === 'released' && c2.refused === REFUSED, `after release Riley is refused for v2: ${c2.shape}`);
  check(q(`select count(*) from public.document_file_open_attempts where document_id = '${INS2}' and caller_user_id = '${RILEY}'`) === '0', '…no attempt was ever authorized for Riley on that document, so the v1 path was never returned to him');
  check(code(withdraw(DANA, G2R)) === 'after_release_released', '…and nothing can be withdrawn there either');

  // ══ e, f, d · estate 3 ══
  say('\n── e · revoke then restore, and the other ways a grant stops qualifying, on estate 3 ──');
  const endsAndStays = (what, mutate, restore, reason) => {
    // A step that ERRORS here (e.g. a restore that collides with a revived row) is a failed check, not a
    // crashed run: the property under test is exactly what the error is about.
    try {
      const ok1 = instruct(DANA, G3S, 1) === 'instructed';
      const before = Number(insRows(G3S));
      mutate();
      const ended = liveIns(G3S) === '0' && endedWhy(G3S).split(',').pop() === reason;
      restore();
      const stays = liveIns(G3S) === '0' && Number(insRows(G3S)) === before && stateOf(DANA, INS3, G3S).split('|')[3] === 'false';
      check(ok1 && ended && stays, `${what}: the instruction ended (${endedWhy(G3S).split(',').pop()}) and restoring did NOT revive it`);
    } catch (e) {
      check(false, `${what}: a step failed — ${String(e.message).split('\n').slice(0, 2).join(' ').slice(0, 160)}`);
    }
  };
  endsAndStays('revoke_document_grant, then the grant set active again', () => real(DANA, `select count(*) from public.revoke_document_grant('${G3S}')`, 'revoke'), () => must(psql(`update public.access_grants set status = 'active', revoked_at = null where id = '${G3S}';`), 'restore (no restore routine exists; a direct write)'), 'eligibility_lost');
  endsAndStays('tier lowered to limited_detail through update_document_grant, then raised back', () => real(DANA, `select count(*) from public.update_document_grant('${G3S}', 'limited_detail')`, 'lower'), () => real(DANA, `select count(*) from public.update_document_grant('${G3S}', 'full_detail')`, 'raise'), 'eligibility_lost');
  endsAndStays('document made sealed through update_vault_document, then back to high', () => real(DANA, `select public.update_vault_document('${INS3}', null, null, 'sealed') is not null`, 'seal'), () => real(DANA, `select public.update_vault_document('${INS3}', null, null, 'high') is not null`, 'unseal'), 'eligibility_lost');
  endsAndStays('release condition changed to immediately, then back to after_verified_death', () => must(psql(`update public.access_grants set release_condition = 'immediately' where id = '${G3S}';`), 'rc'), () => must(psql(`update public.access_grants set release_condition = 'after_verified_death' where id = '${G3S}';`), 'rc back'), 'eligibility_lost');
  endsAndStays('grant re-bound to another person, then back', () => must(psql(`update public.access_grants set grantee_user_id = '${CAT}' where id = '${G3S}';`), 'rebind'), () => must(psql(`update public.access_grants set grantee_user_id = '${SAM}' where id = '${G3S}';`), 'rebind back'), 'binding_changed');
  const reinstate = run(null, `update public.document_file_view_instructions set ended_at = null, ended_reason = null where grant_id = '${G3S}'`);
  check(!reinstate.ok && /after_release_instruction_ended_is_final/.test(reinstate.err) && liveIns(G3S) === '0', 'a DIRECT write cannot reinstate an ended instruction (after_release_instruction_ended_is_final)');
  check(!run(SAM, `select count(*) from public.document_file_view_instructions`).ok && !run(DANA, `select count(*) from public.document_file_view_instruction_confirmations`).ok, 'no signed-in client can read the instructions or their confirmations');

  say('\n── f · changing an immediate full-detail grant to after-death creates nothing ──');
  // 0072 first: Ivy's immediate approval works with 0078 applied (h).
  const ivyRef = one(DANA, `select coalesce(confirmation_id::text, '-') || '|' || already_allowed from public.begin_document_file_view_confirmation('${E3}', '${INS3}', '${IVY}', '${G3I}', 1)`).split('|')[0];
  const ivyAllowed = svc(`select public.attest_document_file_view_confirmation(${lit(ivyRef)}, ${lit(SHA('c'))})`).ok && run(DANA, `select * from public.authorize_document_file_view_allow(${lit(ivyRef)})`).ok && svc(`select public.complete_document_file_view_allow(${lit(ivyRef)}, ${lit(SHA('c'))})`).rows[0]?.[0] === 'allowed';
  const ivyOpen = openAs(IVY, INS3);
  check(ivyAllowed && ivyOpen.shape === 'grantee:1:v1 path (estate 3)' && ivyOpen.instruction === '-' && ivyOpen.approval !== '-' && release(ivyOpen.attempt, SHA('c')) === 't', `h · 0072 with 0078 applied: Dana allows Ivy now; Ivy opens as ${ivyOpen.shape} under the approval, no instruction, and is released`);
  check(code(withdraw(DANA, G3I)) === 'not_instructed' && q(`select count(*) from public.document_file_view_approvals where grant_id = '${G3I}' and ended_at is null`) === '1', 'h · withdrawing an instruction on an immediate grant answers not_instructed and does not touch the 0072 approval');
  must(psql(`update public.access_grants set release_condition = 'after_verified_death' where id = '${G3I}';`), 'Ivy\'s grant changed to after-death');
  check(insRows(G3I) === '0' && q(`select count(*) from public.document_file_view_instruction_confirmations where grant_id = '${G3I}'`) === '0', 'f · no instruction and no confirmation exists for Ivy after the change');
  check(q(`select coalesce(string_agg(ended_reason, ','), '') from public.document_file_view_approvals where grant_id = '${G3I}'`) === 'eligibility_lost' && refusedOpen(IVY, INS3), 'f · 0072 behaves as before: the immediate approval ENDED (eligibility_lost) and Ivy is refused');
  check(stateOf(DANA, INS3, G3I) === 'false|false|true|false|false', `f · the state now offers an instruction for Ivy, not created (${stateOf(DANA, INS3, G3I)})`);

  say('\n── g · nobody but the owner can create or withdraw, before release ──');
  check(instruct(DANA, G3R, 1) === 'instructed' && instruct(DANA, G3S, 1) === 'instructed', 'Dana instructs Riley and Sam on estate 3');
  const cRef = run(DANA, beginSql(U(999), 1, [E3, INS3, RILEY])).err;
  const cOut = OUTSIDERS.map(([, uid]) => run(uid, beginSql(G3I, 1, [E3, INS3, IVY])).err);
  check(cRef === '42501: not_estate_owner' && cOut.every((e) => e === cRef) && insRows(G3I) === '0', `${OUTSIDERS.length} non-owners creating get the same bytes as a nonexistent grant (${cRef}), nothing recorded`);
  const wOut = OUTSIDERS.map(([, uid]) => withdraw(uid, G3R).replace(/^refused:/, ''));
  check(wOut.every((e) => e === wRef) && liveIns(G3R) === '1', `${OUTSIDERS.length} non-owners withdrawing get the same bytes (${wRef}), the instruction untouched`);
  check(!svc(beginSql(G3I, 1, [E3, INS3, IVY])).ok && !run(null, `select public.begin_after_release_file_view('${E3}', '${INS3}', '${IVY}', '${G3I}', 1)`, 'set role anon;').ok, 'the server connection and an anonymous caller cannot create one');
  check(!run(DANA, `select public.complete_after_release_file_view('${U(999)}', ${lit(SHA('a'))})`).ok && /permission denied/.test(run(DANA, `select public.complete_after_release_file_view('${U(999)}', ${lit(SHA('a'))})`).err), 'a signed-in client cannot complete an instruction with a digest of their choosing');

  say('\n── d · withdrawal during a running case, then release ──');
  const pending = prepare(DANA, G3I, 1);
  const CASE3 = startCase(E3);
  check(code(begin(DANA, G3I, 1)) === 'after_release_not_living', 'during the case Dana cannot create one for Ivy');
  check(withdraw(DANA, G3R) === 'withdrawn' && liveIns(G3R) === '0' && endedWhy(G3R) === 'owner_withdrew', 'during the case Dana WITHDRAWS Riley\'s: withdrawn (owner_withdrew)');
  check(code(begin(DANA, G3R, 1)) === 'after_release_not_living', '…and cannot put it back while the case runs');
  check(withdraw(DANA, G3R) === 'not_instructed', '…a second withdrawal answers not_instructed');
  check(/^[0-9a-f-]{36}$/.test(pending) && code(gateRow(DANA, pending)) === 'after_release_not_living', 'a confirmation prepared before the case cannot be confirmed during it (after_release_not_living)');
  verifyCase(CASE3); seam(E3, 'owner_notification_dispatched', CASE3); openWindow(E3, CASE3);
  check(liveIns(G3S) === '1' && lifecycle(E3) === 'challenge_window', 'Sam\'s instruction is still live with the challenge window open');
  releaseEstate(E3, CASE3);
  check(code(withdraw(DANA, G3S)) === 'after_release_released' && liveIns(G3S) === '1', 'after release Dana cannot withdraw Sam\'s (after_release_released)');
  const s3 = openAs(SAM, INS3), r3 = openAs(RILEY, INS3), i3 = openAs(IVY, INS3);
  check(s3.shape === 'instruction:1:v1 path (estate 3)' && r3.refused === REFUSED && i3.refused === REFUSED, `after release: Sam (kept) ${s3.shape}; Riley (withdrawn during the case) ${r3.shape}; Ivy (changed to after-death, never instructed) ${i3.shape}`);

  // ══ withdraw spends outstanding confirmations ══
  // (on estate 1 Sam has no instruction; estate 3's outstanding confirmation is covered above. One more, living:)
  say('\n── confirmations: changed bytes and withdrawal ──');
  must(psql(`insert into public.estates (id, owner_id, name) values ('${E(4)}', '${DANA}', 'Elm Court Estate'); ${docRow(D(4), E(4), 'Insurance policy')} ${grantRow(G(11), E(4), RILEY, 'beneficiary', { doc: D(4) })}`), 'estate 4');
  check(instruct(DANA, G(11), 1, SHA('a'), SHA('b')) === 'content_changed' && insRows(G(11)) === '0', 'bytes that changed between the dialog and Confirm record nothing (content_changed)');
  const outstanding = prepare(DANA, G(11), 1);
  check(instruct(DANA, G(11), 1) === 'instructed' && withdraw(DANA, G(11)) === 'withdrawn', 'instructed, then withdrawn while living');
  check(code(gateRow(DANA, outstanding)) === 'file_view_confirmation_invalid' && liveIns(G(11)) === '0', 'a confirmation left outstanding from before the withdrawal cannot restore it (spent by the withdrawal)');

  // ══ the runbook rollback ══

  // ══ pending confirmations die with eligibility ══
  say('\n── old dialog: a confirmation spent by a loss of eligibility never completes, even after a restore ──');
  const E5 = E(5), D5 = D(5), G5 = G(13);
  must(psql(`insert into public.estates (id, owner_id, name) values ('${E5}', '${DANA}', 'Ash Hollow Estate'); ${docRow(D5, E5, 'Insurance policy')} ${grantRow(G5, E5, RILEY, 'beneficiary', { doc: D5 })}`), 'estate 5');
  putObject(vault(E5, D5)); PATHS['v1 path (estate 5)'] = vault(E5, D5);
  const audits = (action) => Number(q(`select count(*) from public.audit_logs where action = ${lit(action)}`));
  const outcomeOf = (ref) => q(`select coalesce(outcome, 'pending') from public.document_file_view_instruction_confirmations where id = ${lit(ref)}`);
  const ver5 = () => Number(q(`select file_version from public.documents where id = '${D5}'`));
  const oldDialog = (what, lose, restore, expect = 'file_view_confirmation_invalid') => {
    try {
      const ref = prepare(DANA, G5, ver5());
      const isRefOk = /^[0-9a-f-]{36}$/.test(ref) && outcomeOf(ref) === 'pending';
      lose(); restore();
      const inst0 = audits('document.after_release_instructed'), rows0 = insRows(G5);
      const g = gateRow(DANA, ref), c = complete(ref, SHA('a'));
      check(isRefOk && code(g) === expect && code(c) === 'file_view_confirmation_invalid' && outcomeOf(ref) === 'invalidated'
        && insRows(G5) === rows0 && liveIns(G5) === '0' && audits('document.after_release_instructed') === inst0,
        `${what}: the OLD reference is spent (invalidated); Confirm → ${code(g)}, completion → ${code(c)}; no instruction row, no "instructed" event`);
      const fresh = instruct(DANA, G5, ver5());
      check(fresh === 'instructed' && liveIns(G5) === '1', `  …positive control: a FRESH prepare + confirm after the restore succeeds (${fresh})`);
      check(withdraw(DANA, G5) === 'withdrawn', '  …(withdrawn again, to start the next case clean)');
    } catch (e) { check(false, `${what}: a step failed — ${String(e.message).split('\n').slice(0, 2).join(' ').slice(0, 160)}`); }
  };
  const sql = (s, what) => () => must(psql(s), what);
  oldDialog('revoked, then the grant set active again', () => real(DANA, `select count(*) from public.revoke_document_grant('${G5}')`, 'revoke'), sql(`update public.access_grants set status = 'active', revoked_at = null where id = '${G5}';`, 'restore'));
  oldDialog('tier lowered, then raised back', () => real(DANA, `select count(*) from public.update_document_grant('${G5}', 'limited_detail')`, 'lower'), () => real(DANA, `select count(*) from public.update_document_grant('${G5}', 'full_detail')`, 'raise'));
  oldDialog('sealed, then back to high', () => real(DANA, `select public.update_vault_document('${D5}', null, null, 'sealed') is not null`, 'seal'), () => real(DANA, `select public.update_vault_document('${D5}', null, null, 'high') is not null`, 'unseal'));
  oldDialog('release condition changed, then changed back', sql(`update public.access_grants set release_condition = 'immediately' where id = '${G5}';`, 'rc'), sql(`update public.access_grants set release_condition = 'after_verified_death' where id = '${G5}';`, 'rc back'));
  oldDialog('grant re-bound to another person, then back', sql(`update public.access_grants set grantee_user_id = '${CAT}' where id = '${G5}';`, 'rebind'), sql(`update public.access_grants set grantee_user_id = '${RILEY}' where id = '${G5}';`, 'rebind back'));
  oldDialog('the estate\'s owner changed, then changed back', sql(`update public.estates set owner_id = '${STRANGER}' where id = '${E5}';`, 'owner away'), sql(`update public.estates set owner_id = '${DANA}' where id = '${E5}';`, 'owner back'));
  putObject(vault(E5, D5, 'v2')); PATHS['v2 path (estate 5)'] = vault(E5, D5, 'v2');
  oldDialog('the file replaced (no restore exists: the version only grows)', () => real(DANA, `select public.replace_vault_document('${D5}', ${lit(vault(E5, D5, 'v2'))}) is not null`, 'replace'), () => undefined, 'file_view_file_changed');
  // a confirmation that is NOT disturbed is not spent — the invalidation is targeted
  const undisturbed = prepare(DANA, G5, ver5());
  real(DANA, `select count(*) from public.update_document_grant('${G1S}', 'full_detail')`, 'an edit elsewhere');
  check(outcomeOf(undisturbed) === 'pending' && gateRow(DANA, undisturbed) === 'true|false' && complete(undisturbed, SHA('a')) === 'instructed', 'a pending confirmation nothing disturbed stays usable, and completes (positive control)');
  check(withdraw(DANA, G5) === 'withdrawn', '  …(withdrawn, for the race below)');

  // ══ the withdrawal decides under the lock ══
  say('\n── stale withdrawal: ownership changes while the withdrawal waits for the estate lock ──');
  const race = async (whileWaiting) => {
    const H = await new Session().init(), W = await new Session().init();
    try {
      await W.run(`select set_config('app.uid', '${DANA}', false)`); await W.run('set role authenticated');
      await H.run('begin'); await H.run(`select public.file_view_take_locks('${E5}')`);
      let done = false; const pending = W.run(`select public.withdraw_after_release_file_view('${G5}')`).then((v) => { done = true; return v; });
      await sleep(1500);
      const waiting = !done && q(`select count(*) from pg_stat_activity where pid = ${W.pid} and wait_event_type = 'Lock'`) === '1';
      const held = whileWaiting ? await whileWaiting(H) : null;
      await H.run('commit');
      return { waiting, answer: await pending, held };
    } finally { H.end(); W.end(); }
  };
  check(instruct(DANA, G5, ver5()) === 'instructed', 'Dana instructs Riley on estate 5');
  const ctrl = await race(null);
  check(ctrl.waiting && ctrl.answer === 'withdrawn' && liveIns(G5) === '0', `positive control: a withdrawal that WAITED on the held estate lock completes once it is released (${ctrl.answer})`);
  check(instruct(DANA, G5, ver5()) === 'instructed', 'Dana instructs Riley again');
  const w0 = audits('document.after_release_withdrawn'), ended0 = q(`select count(*) from public.document_file_view_instructions where grant_id = '${G5}' and ended_at is not null`);
  const stale = await race((H) => H.run(`update public.estates set owner_id = '${STRANGER}' where id = '${E5}'`));
  const nonOwner = withdraw(PRO, G5).replace(/^refused:[0-9A-Z]{5}: /, '');
  check(stale.waiting && /ERROR:\s+not_estate_owner/.test(stale.answer) && nonOwner === 'not_estate_owner',
    `★ Dana passed the pre-lock check, WAITED, and lost ownership before the lock was released: refused with the non-owner's refusal (${stale.answer.replace(/^.*ERROR:\s+/s, '').split('\n')[0]} / ${nonOwner})`);
  check(audits('document.after_release_withdrawn') === w0 && endedWhy(G5).split(',').pop() === 'owner_changed' && !endedWhy(G5).split(',').slice(Number(ended0)).includes('owner_withdrew'),
    '  …and the withdrawal wrote nothing: no withdrawal audit row; the instruction was ended by the OWNER CHANGE itself (owner_changed), not by the stale withdrawal');
  must(psql(`update public.estates set owner_id = '${DANA}' where id = '${E5}';`), 'owner back');
  check(liveIns(G5) === '0' && withdraw(DANA, G5) === 'not_instructed', '  …changing the owner back revives nothing: no live instruction, and a withdrawal now answers not_instructed');

  say('\n── stale withdrawal: the grant is re-bound to a new recipient while the withdrawal waits ──');
  check(instruct(DANA, G5, ver5()) === 'instructed', 'Dana instructs Riley on grant G (estate 5)');
  const w1 = audits('document.after_release_withdrawn');
  const rebound = await race(async (H) => {
    // Inside the lock holder's transaction: re-bind G to Sam, then give SAM a confirmed instruction (A) and
    // a second, pending confirmation (B) on G — exactly as Dana's own session and the API would.
    await H.run(`update public.access_grants set grantee_user_id = '${SAM}' where id = '${G5}'`);
    await H.run(`select set_config('app.uid', '${DANA}', true)`);
    const v = ver5();
    const A = (await H.run(`select confirmation_id from public.begin_after_release_file_view('${E5}', '${D5}', '${SAM}', '${G5}', ${v})`)).split('\n').pop();
    const B = (await H.run(`select confirmation_id from public.begin_after_release_file_view('${E5}', '${D5}', '${SAM}', '${G5}', ${v})`)).split('\n').pop();
    const at = [await H.run(`select public.attest_after_release_file_view('${A}', ${lit(SHA('a'))})`), await H.run(`select public.attest_after_release_file_view('${B}', ${lit(SHA('a'))})`)];
    const gt = await H.run(`select already_instructed from public.authorize_after_release_file_view_confirm('${A}')`);
    const done = await H.run(`select public.complete_after_release_file_view('${A}', ${lit(SHA('a'))})`);
    return { A, B, ok: at.join() === 't,t' && gt === 'f' && done === 'instructed' };
  });
  const samLive = q(`select count(*) from public.document_file_view_instructions where grant_id = '${G5}' and grantee_user_id = '${SAM}' and ended_at is null`);
  check(rebound.held.ok && rebound.waiting && /ERROR:\s+file_view_binding_changed/.test(rebound.answer),
    `★ Dana's withdrawal of G (asked about Riley) WAITED while G was re-bound to Sam and Sam was instructed: refused (${rebound.answer.replace(/^.*ERROR:\s+/s, '').split('\n')[0]}) — an existing 409 code`);
  check(samLive === '1' && endedWhy(G5).split(',').pop() === 'binding_changed' && audits('document.after_release_withdrawn') === w1 && outcomeOf(rebound.held.B) === 'pending',
    '  …and touched nothing: Sam\'s instruction is live, Riley\'s ended by the re-binding (binding_changed), no withdrawal audit, Sam\'s pending confirmation still pending');
  check(gateRow(DANA, rebound.held.B) === 'false|true' && outcomeOf(rebound.held.B) === 'already_instructed',
    '  …positive control: the pending confirmation is still USABLE — confirming it answers already_instructed (Sam is instructed), not file_view_confirmation_invalid');
  check(withdraw(DANA, G5) === 'withdrawn' && q(`select count(*) from public.document_file_view_instructions where grant_id = '${G5}' and grantee_user_id = '${SAM}' and ended_reason = 'owner_withdrew'`) === '1',
    '  …and a FRESH withdrawal, asked about the grant as it now stands, withdraws Sam\'s instruction');

  // ══ consent lifetime ══
  say('\n── consent lifetime: a death case spends pending dialogs; a rejected case does not revive them; an owner change ends instructions ──');
  const E7 = E(7), D7 = D(7), G7R = G(21), G7S = G(22), G7I = G(23);
  must(psql(`insert into public.estates (id, owner_id, name) values ('${E7}', '${DANA}', 'Fir Glen Estate');
    insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${E7}', '${EXEC}', 'executor', 'active', '${DANA}');
    ${docRow(D7, E7, 'Insurance policy')} ${grantRow(G7R, E7, RILEY, 'beneficiary', { doc: D7 })} ${grantRow(G7S, E7, SAM, 'beneficiary', { doc: D7 })} ${grantRow(G7I, E7, IVY, 'beneficiary', { doc: D7 })}`), 'estate 7');
  putObject(vault(E7, D7)); PATHS['v1 path (estate 7)'] = vault(E7, D7);
  check(instruct(DANA, G7R, 1) === 'instructed', 'Dana instructs Riley (confirmed)');
  const P1 = prepare(DANA, G7S, 1);
  check(/^[0-9a-f-]{36}$/.test(P1) && outcomeOf(P1) === 'pending', '…and opens a dialog for Sam (prepared, not confirmed)');
  const CASE7 = startCase(E7);
  check(lifecycle(E7) === 'death_verification_pending' && outcomeOf(P1) === 'invalidated' && liveIns(G7R) === '1',
    'a · the executor opens a death case through the real routine: Sam\'s pending dialog is spent (invalidated); Riley\'s confirmed instruction stays live');
  real(ADMIN, `select public.admin_decide_death_verification_case('${CASE7}', 'reject', 'synthetic rejection')`, 'reject');
  const g1 = gateRow(DANA, P1), c1 = complete(P1, SHA('a'));
  check(lifecycle(E7) === 'active' && code(g1) === 'file_view_confirmation_invalid' && code(c1) === 'file_view_confirmation_invalid' && insRows(G7S) === '0',
    `b · the case is rejected and the estate is active again — the old dialog stays dead (${code(g1)}), nothing recorded`);
  check(instruct(DANA, G7S, 1) === 'instructed' && liveIns(G7R) === '1', 'b · positive control: a FRESH prepare + confirm for Sam succeeds; Riley\'s is still live');
  const P2 = prepare(DANA, G7I, 1);
  must(psql(`update public.estates set owner_id = '${STRANGER}' where id = '${E7}';`), 'owner change');
  check(liveIns(G7R) === '0' && liveIns(G7S) === '0' && endedWhy(G7R) === 'owner_changed' && endedWhy(G7S) === 'owner_changed' && outcomeOf(P2) === 'invalidated',
    'c · an owner change ENDS the former owner\'s instructions (owner_changed, both) and spends the pending dialog for Ivy');
  must(psql(`update public.estates set owner_id = '${DANA}' where id = '${E7}';`), 'owner back');
  const g2 = gateRow(DANA, P2);
  check(liveIns(G7R) === '0' && liveIns(G7S) === '0' && stateOf(DANA, D7, G7R).split('|')[3] === 'false' && code(g2) === 'file_view_confirmation_invalid',
    `c · changing the owner back revives neither: no live instruction, the state says not instructed, the old dialog is refused (${code(g2)})`);
  const re = run(null, `update public.document_file_view_instructions set ended_at = null, ended_reason = null where grant_id = '${G7R}'`);
  check(!re.ok && /after_release_instruction_ended_is_final/.test(re.err), 'c · a direct write cannot reinstate it either (ended is final)');
  const again = prepare(DANA, G7R, 1);
  check(/^[0-9a-f-]{36}$/.test(again) && gateRow(DANA, again) === 'true|false' && complete(again, SHA('a')) === 'instructed' && insRows(G7R) === '2' && liveIns(G7R) === '1',
    'c · through the routines Dana gets a NEW dialog (not "already instructed") and a NEW instruction row — the ended one stays ended');

  // ══ the owner journey, server side ══
  say('\n── owner journey: the grant made through create_document_grant (the Share flow\'s routine), then prepare → confirm → release → open ──');
  const E6 = E(6), D6 = D(6);
  must(psql(`insert into public.estates (id, owner_id, name) values ('${E6}', '${DANA}', 'Pine Ridge Estate');
    insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${E6}', '${EXEC}', 'executor', 'active', '${DANA}');
    ${docRow(D6, E6, 'Insurance policy')}`), 'estate 6');
  putObject(vault(E6, D6)); PATHS['v1 path (estate 6)'] = vault(E6, D6);
  const share = (who, rc) => one(DANA, `select id from public.create_document_grant('${E6}', '${who}', 'beneficiary', '${D6}', 'full_detail', ${lit(rc)})`);
  const GJR = share(RILEY, 'after_verified_death'), GJS = share(SAM, 'after_verified_death'), GJI = share(IVY, 'immediately');
  check([GJR, GJS, GJI].every((x) => /^[0-9a-f-]{36}$/.test(x)) && lifecycle(E6) === 'active', 'Dana shares "Insurance policy" through create_document_grant as herself: Riley and Sam full_detail after_verified_death, Ivy full_detail immediately');
  check(q(`select count(*) from public.document_file_view_instructions where estate_id = '${E6}'`) === '0' && q(`select count(*) from public.document_file_view_instruction_confirmations where estate_id = '${E6}'`) === '0',
    'creating the after-death grants created NO instruction and NO confirmation');
  check(stateOf(DANA, D6, GJR) === 'false|false|true|false|false' && code(begin(DANA, GJI, 1)) === 'after_release_not_eligible',
    'Riley\'s grant offers an instruction; Ivy\'s IMMEDIATE grant is refused for one (after_release_not_eligible)');
  check(instruct(DANA, GJR, 1) === 'instructed', 'prepare → confirm for Riley: instructed');
  toReleased(E6);
  const jo = openAs(RILEY, D6);
  check(lifecycle(E6) === 'released' && jo.shape === 'instruction:1:v1 path (estate 6)' && jo.sha === SHA('a') && release(jo.attempt, SHA('a')) === 't',
    `d · after release Riley opens: ${jo.shape}, the approved digest, released`);
  check(refusedOpen(SAM, D6) && sees(SAM, D6) === '1', 'd · Sam (same after-death grant, no instruction) is refused, while his details read works');

  say('\n── the runbook: rollback restores 0072 exactly, and 0078 applies again ──');
  const docsBefore = q(`select md5(string_agg(d::text, ',' order by d.id)) from public.documents d`), grantsBefore = q(`select md5(string_agg(g::text, ',' order by g.id)) from public.access_grants g`);
  must(psql(runbookSql('rollback-0078')), 'runbook rollback');
  check(sig0072() === sig72Before, 'after the rollback the five 0072 routines are byte-for-byte 0072\'s again (result, body, privileges)');
  check(others() === othersBefore && q(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and (p.proname like '%after_release%' or p.proname = 'document_file_view_instructions_guard')`) === '0'
     && q(`select (to_regclass('public.document_file_view_instructions') is null and to_regclass('public.document_file_view_instruction_confirmations') is null)::text`) === 'true'
     && q(`select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'document_file_open_attempts' and column_name = 'instruction_id'`) === '0'
     && q(`select count(*) from pg_trigger where not tgisinternal and tgname ~ 'after_release|document_file_view_instructions_guard'`) === '0',
    'every 0078 routine, both tables and the attempt column are gone, and every other routine is as it was');
  check(q(`select md5(string_agg(d::text, ',' order by d.id)) from public.documents d`) === docsBefore && q(`select md5(string_agg(g::text, ',' order by g.id)) from public.access_grants g`) === grantsBefore, '…every document and grant is untouched');
  check(firstRow(runbookSql('preflight-0078')) === '0 | 0 | read committed', 'the preflight reads "not applied" again');
  must(exec(['-1'], sql0078), '0078 applied again after the rollback');
  check(firstRow(runbookSql('postcheck-0078')) === POST_EXPECTED, 'applying again restores the documented postcheck');

  say(`\nstates measured on estate 1 before release:\n${states.map((s) => `    ${s}`).join('\n')}`);
  say(`\n${failures === 0 ? '✓' : '✗'} ${checks} checks, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error(`✗ ${e.message}`);
  // A crash AFTER a failed check is a consequence of that failure (the run is already red, and a mutant
  // that produced it is killed). A crash with every check so far green means the harness itself could not
  // run: that is never a pass and never a kill.
  say(`\n✗ stopped after ${checks} checks, ${failures} failed${failures > 0 ? ' — the stop follows a failed check' : ' — the verification could not run'}`);
  process.exitCode = failures > 0 ? 1 : 2;
} finally {
  rm();
}
