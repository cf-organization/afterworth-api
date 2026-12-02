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
 * And the two that followed: the confirmation is a SERVER-HELD reference whose digest is attested before
 * any dialog (changed bytes are refused at Allow with everything else unchanged; single use; expiry),
 * and a digest, a content mismatch and a release can be recorded ONLY on the API's server connection —
 * proven through real role-switched sessions under Supabase-style default privileges — while that
 * connection can do nothing without a row a person's own session created.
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
 * Usage: node scripts/verifyVaultFileViewing.mjs [--keep] [--migration <alternative 0072>] [--mutants [--shard k/n] [--only <text>]]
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
    ['the binding check does not compare the version the owner was shown', (s) => s.replace("if v_version is distinct from p_file_version then", "if false then")],
    ['the binding check skips eligibility', (s) => s.replace("or not public.file_view_eligible(p_grant_id) then\n    raise exception 'file_view_not_eligible'", "or false then\n    raise exception 'file_view_not_eligible'")],
    ['ownership is not part of the binding check (a non-owner may have the file read, and ownership is not asked again after the lock)', (s) => s.replace("-- One answer for \"no such grant\" and \"not yours\", so the call is not an existence oracle.\n  if not found or not public.file_view_owner_is(p_owner_id, g.estate_id) then", "if not found then")],
    // NOT a mutant: removing the completion's OWN ownership check (the one before the lock) changes no
    // outcome — the binding check after the lock refuses the same person. It exists so somebody who is not
    // the owner cannot queue on an estate's lock. Recorded as an EQUIVALENT mutant for outcomes.
    ['Allow looks at the binding BEFORE the lock and not after', (s) => s.replace("  perform public.file_view_take_locks(c.estate_id);\n  -- AFTER the locks: the reference itself", "  g := public.file_view_check_binding(c.requested_by_user_id, c.estate_id, c.document_id,\n                                      c.grantee_user_id, c.grant_id, c.file_version);\n  perform public.file_view_take_locks(c.estate_id);\n  -- AFTER the locks: the reference itself").replace("  -- AFTER the locks: ownership, the five-part binding, eligibility and the version, all asked again.\n  g := public.file_view_check_binding(c.requested_by_user_id, c.estate_id, c.document_id,\n                                      c.grantee_user_id, c.grant_id, c.file_version);\n", "")],
    ['the confirmation is not bound to the estate', (s) => s.replace("if g.estate_id is distinct from p_estate_id\n     or g.document_id", "if g.document_id")],
    ['the confirmation is not bound to the document', (s) => s.replace("\n     or g.document_id is distinct from p_document_id\n", "\n")],
    ['the confirmation is not bound to the person', (s) => s.replace("\n     or g.grantee_user_id is distinct from p_grantee_user_id then\n    raise exception 'file_view_binding_changed'", " then\n    raise exception 'file_view_binding_changed'")],
    ['claim evidence may be read for an approval', (s) => s.replace("if v_path is null or position('estates/' || g.estate_id::text || '/vault/' in v_path) <> 1 then", "if false then")],
    ['the first approval read is recorded as an open attempt', (s) => s.replace("perform public.write_audit('document.file_view_approval_read'", "perform public.write_audit('document.file_open_attempted'")],
    ['the first approval read is not recorded', (s) => s.replace("perform public.write_audit('document.file_view_approval_read'", "perform public.write_audit('document.file_noted'")],
    ['the second approval read (at Allow) is not recorded', (s) => s.replace("'file_version', c.file_version, 'confirmation_id', c.id, 'phase', 'allow',", "'file_version', c.file_version, 'confirmation_id', c.id, 'phase', 'none',")],
    // ── the confirmation reference ──
    ['Allow does not compare the bytes read now with the bytes digested before the dialog', (s) => s.replace("if p_content_sha256 is distinct from c.content_sha256 then\n    update", "if false then\n    update")],
    ['changed bytes do not spend the reference', (s) => s.replace("set used_at = clock_timestamp(), outcome = 'content_changed' where id = c.id;", "set used_at = null where id = c.id;")],
    ['changed bytes are not audited', (s) => s.replace("perform public.file_view_audit(c.requested_by_user_id, 'document.file_view_confirmation_content_changed'", "perform public.file_view_audit(c.requested_by_user_id, 'document.file_noted'")],
    ['a spent reference can be completed again', (s) => s.replace("if not found or c.attested_at is null or c.used_at is not null or c.expires_at <= clock_timestamp() then", "if not found or c.attested_at is null or c.expires_at <= clock_timestamp() then")],
    ['a spent reference still passes the Allow gate', (s) => s.replace("  if c.used_at is not null then\n    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';\n  end if;\n", "")],
    ['an approval does not spend its reference', (s) => s.replace("set used_at = clock_timestamp(), outcome = 'allowed' where id = c.id;", "set used_at = null where id = c.id;")],
    ['an expired reference can be completed', (s) => s.replace("if not found or c.attested_at is null or c.used_at is not null or c.expires_at <= clock_timestamp() then", "if not found or c.attested_at is null or c.used_at is not null then")],
    ['an expired reference passes the Allow gate', (s) => s.replace("or c.attested_at is null\n     or c.expires_at <= clock_timestamp() then\n    raise exception 'file_view_confirmation_invalid'", "or c.attested_at is null then\n    raise exception 'file_view_confirmation_invalid'")],
    ['an expired reference can be attested', (s) => s.replace("if not found or c.used_at is not null or c.attested_at is not null or c.expires_at <= clock_timestamp() then", "if not found or c.used_at is not null or c.attested_at is not null then")],
    ['a reference lasts ten days', (s) => s.replace("clock_timestamp() + interval '10 minutes'", "clock_timestamp() + interval '10 days'")],
    ['an unattested confirmation can be completed', (s) => s.replace("if not found or c.attested_at is null or c.used_at is not null or c.expires_at <= clock_timestamp() then", "if not found or c.used_at is not null or c.expires_at <= clock_timestamp() then")],
    ['an unattested confirmation passes the Allow gate', (s) => s.replace("or c.requested_by_user_id is distinct from v_uid or c.attested_at is null\n", "or c.requested_by_user_id is distinct from v_uid\n")],
    ['a reference passes the Allow gate for somebody who did not ask for it', (s) => s.replace("  if not found or c.requested_by_user_id is distinct from v_uid then\n", "  if not found then\n").replace("  if not found or c.requested_by_user_id is distinct from v_uid or c.attested_at is null\n", "  if not found or c.attested_at is null\n")],
    ['a digest can be attested twice', (s) => s.replace("if not found or c.used_at is not null or c.attested_at is not null or c.expires_at <= clock_timestamp() then", "if not found or c.used_at is not null or c.expires_at <= clock_timestamp() then")],
    // ── single use on every answer; Turn off; after the lock ──
    ['"already allowed" at the gate does not spend the reference', (s) => s.replace("set used_at = clock_timestamp(), outcome = 'already_allowed'\n     where id = c.id and used_at is null;\n    get diagnostics v_spent = row_count;", "set used_at = clock_timestamp(), outcome = 'already_allowed'\n     where false;\n    v_spent := 1;")],
    ['the Allow gate decides WITHOUT the estate lock', (s) => s.replace("  perform public.file_view_take_locks(c.estate_id);\n  -- AFTER the lock: the reference itself, read again", "  -- AFTER the lock: the reference itself, read again")],
    ['the Allow gate takes the lock but does not read the reference again', (s) => s.replace("  select * into c from public.document_file_view_confirmations where id = p_confirmation_id for update;\n  if not found or c.requested_by_user_id is distinct from v_uid or c.attested_at is null", "  if not found or c.requested_by_user_id is distinct from v_uid or c.attested_at is null")],
    ['the Allow gate says "already allowed" without having spent exactly one reference', (s) => s.replace("    if v_spent <> 1 then\n", "    if false then\n")],
    ['"already allowed" at the completion does not spend the reference', (s) => s.replace("set used_at = clock_timestamp(), outcome = 'already_allowed' where id = c.id;", "set used_at = null where id = c.id;")],
    ['Turn off leaves outstanding confirmations usable', (s) => s.replace("set used_at = clock_timestamp(), outcome = 'turned_off'\n   where grant_id = p_grant_id and used_at is null;", "set used_at = clock_timestamp(), outcome = 'turned_off'\n   where false;")],
    ['Turn off spends confirmations only when there was an approval to end', (s) => s.replace("  returning id into v_id;\n  update public.document_file_view_confirmations\n     set used_at = clock_timestamp(), outcome = 'turned_off'", "  returning id into v_id;\n  if v_id is null then return 'already_off'; end if;\n  update public.document_file_view_confirmations\n     set used_at = clock_timestamp(), outcome = 'turned_off'")],
    ['Turn off spends every confirmation in the estate, not just that grant\'s', (s) => s.replace("set used_at = clock_timestamp(), outcome = 'turned_off'\n   where grant_id = p_grant_id and used_at is null;", "set used_at = clock_timestamp(), outcome = 'turned_off'\n   where estate_id = g.estate_id and used_at is null;")],
    ['the reference is validated BEFORE the estate lock and not after', (s) => s.replace("  select * into c from public.document_file_view_confirmations where id = p_confirmation_id;\n  if not found then\n    raise exception 'file_view_confirmation_invalid'", "  select * into c from public.document_file_view_confirmations where id = p_confirmation_id;\n  if not found or c.attested_at is null or c.used_at is not null or c.expires_at <= clock_timestamp() then\n    raise exception 'file_view_confirmation_invalid'").replace("  select * into c from public.document_file_view_confirmations where id = p_confirmation_id for update;\n  if not found or c.attested_at is null or c.used_at is not null or c.expires_at <= clock_timestamp() then\n    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';\n  end if;\n  -- AFTER the locks: ownership", "  select * into c from public.document_file_view_confirmations where id = p_confirmation_id for update;\n  if not found then\n    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';\n  end if;\n  -- AFTER the locks: ownership")],
    ['expiry is asked before the estate lock and not again after it', (s) => s.replace("  select * into c from public.document_file_view_confirmations where id = p_confirmation_id;\n  if not found then\n    raise exception 'file_view_confirmation_invalid'", "  select * into c from public.document_file_view_confirmations where id = p_confirmation_id;\n  if not found or c.expires_at <= clock_timestamp() then\n    raise exception 'file_view_confirmation_invalid'").replace("  if not found or c.attested_at is null or c.used_at is not null or c.expires_at <= clock_timestamp() then\n    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';\n  end if;\n  -- AFTER the locks: ownership", "  if not found or c.attested_at is null or c.used_at is not null then\n    raise exception 'file_view_confirmation_invalid' using errcode = 'P0001';\n  end if;\n  -- AFTER the locks: ownership")],
    // ── who may attest, and on whose authority ──
    ['a signed-in client may attest a digest', (s) => s.replace("revoke execute on function public.attest_document_file_view_confirmation(uuid, text) from public, anon, authenticated;", "revoke execute on function public.attest_document_file_view_confirmation(uuid, text) from public, anon;")],
    ['a signed-in client may complete an Allow with a digest of their choosing', (s) => s.replace("revoke execute on function public.complete_document_file_view_allow(uuid, text) from public, anon, authenticated;", "revoke execute on function public.complete_document_file_view_allow(uuid, text) from public, anon;")],
    ['a signed-in client may record a release or a content mismatch', (s) => s.replace("revoke execute on function public.release_document_file_open(uuid, text) from public, anon, authenticated;", "revoke execute on function public.release_document_file_open(uuid, text) from public, anon;")],
    ['the server connection may open a confirmation by itself', (s) => s.replace("revoke execute on function public.begin_document_file_view_confirmation(uuid, uuid, uuid, uuid, integer) from public, anon, service_role;", "revoke execute on function public.begin_document_file_view_confirmation(uuid, uuid, uuid, uuid, integer) from public, anon;")],
    ['the server connection may authorize an open by itself', (s) => s.replace("revoke execute on function public.authorize_document_file_open(uuid) from public, anon, service_role;", "revoke execute on function public.authorize_document_file_open(uuid) from public, anon;")],
    ['the attestation does not ask about the person who requested the confirmation', (s) => s.replace("  perform public.file_view_check_binding(c.requested_by_user_id, c.estate_id, c.document_id,\n                                         c.grantee_user_id, c.grant_id, c.file_version);\n", "")],
    ['asking whether a NAMED person owns an estate always says yes', (s) => s.replace("select p_user_id is not null and exists (", "select p_user_id is not null or exists (")],
    ['events attested by the API are recorded against nobody', (s) => s.replace("values (p_actor, p_estate, p_action, 'documents', p_target,", "values (null, p_estate, p_action, 'documents', p_target,")],
    ['clients may read the confirmations table', (s) => s.replace("revoke all on table public.document_file_view_confirmations from public, anon, authenticated, service_role;", "")],
    ['clients may read the attempts table', (s) => s.replace("revoke all on table public.document_file_open_attempts from public, anon, authenticated, service_role;", "")],
    ['the internal resolver is callable by clients', (s) => s.replace("revoke execute on function public.file_open_resolve(uuid, uuid) from public, anon, authenticated, service_role;", "")],
    // ── attempt and release ──
    ['the release does not need the SAME approval', (s) => s.replace("\n     or r.approval_id is distinct from t.approval_id then", " then")],
    ['the release does not compare the digest', (s) => s.replace("if r.opener = 'grantee' and r.content_sha256 is distinct from p_content_sha256 then", "if false then")],
    ['the release ignores the file version the attempt was for', (s) => s.replace("if not found or r.file_version is distinct from t.file_version\n", "if not found\n")],
    ['an attempt can be released twice', (s) => s.replace("if not found or t.resolved_at is not null or t.expires_at <= clock_timestamp() then", "if not found or t.expires_at <= clock_timestamp() then")],
    ['an expired attempt can be released', (s) => s.replace("if not found or t.resolved_at is not null or t.expires_at <= clock_timestamp() then", "if not found or t.resolved_at is not null then")],
    ['the release decides for whoever first authorized ANY open of the document, not the person on the attempt', (s) => s.replace("select * into r from public.file_open_resolve(t.caller_user_id, t.document_id);", "select * into r from public.file_open_resolve((select x.caller_user_id from public.document_file_open_attempts x where x.document_id = t.document_id order by x.created_at limit 1), t.document_id);")],
    ['a content mismatch refuses but does not end the approval', (s) => s.replace("where id = r.approval_id and ended_at is null\n    returning id into v_id;", "where false\n    returning id into v_id;\n    v_id := r.approval_id;")],
    ['a content mismatch is not audited', (s) => s.replace("perform public.file_view_audit(t.caller_user_id, 'document.file_open_content_mismatch'", "perform public.file_view_audit(t.caller_user_id, 'document.file_noted'")],
    ['a release is not recorded', (s) => s.replace("perform public.file_view_audit(t.caller_user_id, 'document.file_open_released'", "perform public.file_view_audit(t.caller_user_id, 'document.file_noted'")],
    ['the attempt does not say which approval it is under', (s) => s.replace("r.content_sha256, v_max, r.approval_id, v_size, v_id;", "r.content_sha256, v_max, null::uuid, v_size, v_id;")],
    ['an open attempt substitutes the document row size when storage has none', (s) => s.replace("from storage.objects o where o.bucket_id = 'documents' and o.name = r.storage_path;", "from storage.objects o where o.bucket_id = 'documents' and o.name = r.storage_path;\n  v_size := coalesce(v_size, r.size_bytes);")],
    ['an approval read invents a size when storage has none', (s) => s.replace("from storage.objects o where o.bucket_id = 'documents' and o.name = v_path;", "from storage.objects o where o.bucket_id = 'documents' and o.name = v_path;\n  v_size := coalesce(v_size, 1024);")],
    ['the isolation guard is removed', (s) => s.replace("if current_setting('transaction_isolation') <> 'read committed' then", "if false then")],
    ['the release condition is not part of eligibility', (s) => s.replace("and coalesce(public.release_condition_satisfied(\n           g.release_condition, g.approved_at, 'standard', public.estate_lifecycle_state(g.estate_id)), false);", ";")],
    ['claim evidence is served through this door', (s) => s.replace("if d.storage_path is null or position('estates/' || d.estate_id::text || '/vault/' in d.storage_path) <> 1 then\n    return;\n  end if;", "")],
    ['clients may read the approvals table', (s) => s.replace("revoke all on table public.document_file_view_approvals from public, anon, authenticated, service_role;", "grant select on table public.document_file_view_approvals to authenticated;\ndrop policy if exists p_open on public.document_file_view_approvals;\ncreate policy p_open on public.document_file_view_approvals for select to authenticated using (true);")],
    ['a new approval can be recorded after the estate is released', (s) => s.replace("if public.release_condition_satisfied(\n          'after_verified_death', null, 'standard', public.estate_lifecycle_state(g.estate_id))\n     or not public.file_view_eligible(p_grant_id) then", "if not public.file_view_eligible(p_grant_id) then")],
    ['an open attempt is not recorded', (s) => s.replace("perform public.write_audit('document.file_open_attempted', 'documents', p_document_id", "perform public.write_audit('document.file_noted', 'documents', p_document_id")],
  ];
  // --shard k/n runs every n-th mutant starting at k (1-based), so the set can be run as n parallel processes.
  const shardArg = process.argv.indexOf('--shard');
  const [shardK, shardN] = shardArg >= 0 ? (process.argv[shardArg + 1] ?? '').split('/').map(Number) : [1, 1];
  if (!(Number.isInteger(shardK) && Number.isInteger(shardN) && shardN >= 1 && shardK >= 1 && shardK <= shardN)) { console.error('REFUSED — --shard expects k/n with 1 <= k <= n'); process.exit(2); }
  // --only <text> runs just the mutants whose name contains the text.
  const onlyArg = process.argv.indexOf('--only');
  const only = onlyArg >= 0 ? (process.argv[onlyArg + 1] ?? '') : '';
  const SELECTED = MUTANTS.filter((m, i) => i % shardN === shardK - 1 && m[0].includes(only));
  if (SELECTED.length === 0) { console.error('REFUSED — no mutant selected'); process.exit(2); }
  const dir = mkdtempSync(join(tmpdir(), 'aw-0072-mutants-'));
  let survived = 0, broken = 0;
  try {
    for (const [name, mutate] of SELECTED) {
      const out = mutate(src);
      if (out === src) { broken += 1; say(`  FAIL mutant did not apply: ${name}`); continue; }
      const p = join(dir, 'mutant.sql'); writeFileSync(p, out);
      const r = spawnSync(process.execPath, [SELF, '--migration', p], { encoding: 'utf8', timeout: 900_000 });   // a mutant that hangs is NOT counted as killed
      const failed = (r.stdout.match(/^  FAIL .*$/gm) ?? []);
      if (r.status === 1 && failed.length > 0) say(`  killed   ${name} — ${failed.length} check(s) failed, first: ${failed[0].trim().slice(5, 150)}`);
      else { survived += 1; say(`  SURVIVED ${name} (exit ${r.status})\n${(r.stderr || '').slice(0, 400)}`); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  say(`\nmutants: ${SELECTED.length}${shardN > 1 ? ` (shard ${shardK}/${shardN} of ${MUTANTS.length})` : ''} · killed ${SELECTED.length - survived - broken} · survived ${survived} · not applied ${broken}`);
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
const SVC = 'set role service_role;';
/** One statement on the API's server connection: no signed-in person, the service role. */
const svc = (sql, pre = '') => run(null, sql, `${SVC}\n${pre}`);
const isRef = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v ?? '');
/** The owner asks to see the confirmation: `reference|path|stored size|ceiling|already allowed`, or the refusal. */
const begin = (uid, g, version, over = {}) => { const r = run(uid, `select coalesce(confirmation_id::text, '-') || '|' || coalesce(storage_path, '-') || '|' || coalesce(stored_size_bytes::text, '-') || '|' || coalesce(max_upload_bytes::text, '-') || '|' || already_allowed from public.begin_document_file_view_confirmation(${bindArgs(g, version, bindingOf(g, over))})`); return r.ok ? (r.rows[0]?.[0] ?? 'no_row') : `refused:${r.err}`; };
const attestSql = (ref, sha) => `select public.attest_document_file_view_confirmation(${lit(ref)}, ${lit(sha)})`;
const attest = (ref, sha) => { const r = svc(attestSql(ref, sha)); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
/** The owner pressed Allow: `path|stored size|ceiling|already allowed`, or the refusal. */
const gateSql = (ref) => `select coalesce(storage_path, '-') || '|' || coalesce(stored_size_bytes::text, '-') || '|' || coalesce(max_upload_bytes::text, '-') || '|' || already_allowed from public.authorize_document_file_view_allow(${lit(ref)})`;
const gate = (uid, ref) => { const r = run(uid, gateSql(ref)); return r.ok ? (r.rows[0]?.[0] ?? 'no_row') : `refused:${r.err}`; };
const completeSql = (ref, sha) => `select public.complete_document_file_view_allow(${lit(ref)}, ${lit(sha)})`;
const complete = (ref, sha, pre = '') => { const r = svc(completeSql(ref, sha), pre); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
/** BEFORE THE DIALOG, the way the API does it: the owner's session opens the confirmation, the server connection attests the digest. Returns the reference, `already_allowed`, or the refusal. */
const prepare = (uid, g, version, sha = SHA('a'), over = {}) => { const b = begin(uid, g, version, over); if (b.startsWith('refused:')) return b; const [ref, , , , already] = b.split('|'); if (already === 'true') return 'already_allowed'; const a = attest(ref, sha); return a === 't' ? ref : a; };
/** THE WHOLE LEGITIMATE PATH: prepare (digest `sha`), then Allow with the bytes hashing to `shaAtAllow` (the same, unless a test changes the bytes in between). */
const allow = (uid, g, version, sha = SHA('a'), over = {}, shaAtAllow = sha) => { const ref = prepare(uid, g, version, sha, over); if (!isRef(ref)) return ref; const gt = gate(uid, ref); if (gt.startsWith('refused:')) return gt; if (gt.endsWith('|true')) return 'already_allowed'; return complete(ref, shaAtAllow); };
/** The gate for the server's FIRST approval read: `path|stored size|ceiling|already allowed`, or the refusal. */
const approvalRead = (uid, g, version, over = {}) => { const b = begin(uid, g, version, over); return b.startsWith('refused:') ? b : b.split('|').slice(1).join('|'); };
/** An attempt: `opener:version:approval id:stored size` (the approval the attempt was authorized under), or the refusal. Its id is kept in `lastAttempt`. */
let lastAttempt = null;
const attempt = (uid, d) => { const r = run(uid, `select opener || ':' || file_version || ':' || coalesce(approval_id::text, '-') || ':' || coalesce(stored_size_bytes::text, '-') || '|' || attempt_id from public.authorize_document_file_open('${d}')`); if (!r.ok) { lastAttempt = null; return `refused:${r.err}`; } const [shape, id] = (r.rows[0]?.[0] ?? 'no_row|').split('|'); lastAttempt = id || null; return shape; };
/** Authorize an open as this person and return the attempt's id (null when refused). */
const attemptId = (uid, d) => { attempt(uid, d); return lastAttempt; };
const releaseSql = (id, sha) => `select public.release_document_file_open(${id ? lit(id) : 'null'}, ${lit(sha)})`;
/** The last look, stated on the API's server connection: THIS attempt, and the digest of the buffer held. */
const release = (id, sha) => { const r = svc(releaseSql(id, sha)); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
const liveApproval = (uid, d) => { const r = run(null, `select id || '|' || content_sha256 from public.document_file_view_approvals where grantee_user_id = '${uid}' and document_id = '${d}' and ended_at is null`); return r.ok && r.rows[0] ? r.rows[0][0].split('|') : [null, SHA('0')]; };
const turnOff = (uid, g) => { const r = run(uid, `select public.turn_off_document_file_view('${g}')`); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
/** A whole open asked the way a correct server asks it: authorize as the person, then release THAT attempt with the live approval's digest. 'f' when the person is refused at the door. */
const confirm = (uid, d) => { const id = attemptId(uid, d); if (id === null) return 'f'; return release(id, liveApproval(uid, d)[1]); };
const sees = (uid, d) => { const r = run(uid, `select count(*) from public.documents where id = '${d}'`); return r.ok ? r.rows[0][0] : `refused:${r.err}`; };
const hints = (uid) => { const r = run(uid, `select coalesce(string_agg(document_id::text, ',' order by document_id::text), '') from public.document_file_view_hints('${ESTATE}')`); return r.ok ? (r.rows[0]?.[0] ?? '') : `refused:${r.err}`; };   // an empty answer prints an empty line, which the row reader drops
const live = (g) => q(`select count(*) from public.document_file_view_approvals where grant_id = '${g}' and ended_at is null`);
const endedWhy = (g) => q(`select coalesce(string_agg(ended_reason, ',' order by ended_at), '') from public.document_file_view_approvals where grant_id = '${g}' and ended_at is not null`);
const version = (d) => q(`select file_version from public.documents where id = '${d}'`);
const audits = (action) => Number(q(`select count(*) from public.audit_logs where action = ${lit(action)}`));
const lastAudit = (action) => q(`select coalesce(actor_id::text, '-') || '|' || coalesce(metadata->>'attested_by', '-') from public.audit_logs where action = ${lit(action)} order by id desc limit 1`);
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
  delete from public.document_file_open_attempts;
  delete from public.document_file_view_confirmations;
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
    alter role service_role bypassrls;
    -- ★ AS ON A HOSTED PROJECT: every new function and table in public is handed to the three API roles
    --   by default. 0072's own revokes are therefore what keeps a client out — and are what is tested.
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`), 'verification overrides');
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
  const NOREF = D(998);
  const before = [...[`select * from public.authorize_document_file_open('${D(1)}')`, `select * from public.document_file_view_state('${D(1)}')`,
    `select * from public.begin_document_file_view_confirmation('${ESTATE}', '${D(1)}', '${RILEY}', '${G(1)}', 1)`, gateSql(NOREF)].map((sql) => run(OWNER, sql)),
    ...[attestSql(NOREF, SHA('a')), completeSql(NOREF, SHA('a')), releaseSql(NOREF, SHA('a'))].map((sql) => svc(sql))];
  check(before.length === 7 && before.every((r) => !r.ok && /does not exist/.test(r.err)), 'before 0072: the open, the panel state, the confirmation and the Allow gate (as an owner), and the attest, the completion and the release (on the server connection) all get "does not exist" — there is nothing to authorize a read');
  const sql0072 = readFileSync(M0072, 'utf8');
  must(exec(['-1'], sql0072), '0072 on the bootstrap WITHOUT 0070, as one transaction');
  check(version(OLDDOC) === '1', 'a document that existed before 0072 is file version 1');
  must(psql(readFileSync(M0070, 'utf8')), 'migration 0070');
  const defs = () => q(`select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc), ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`);
  const d1 = defs();
  must(exec(['-1'], sql0072), '0072 a second time, after 0070');
  check(defs() === d1, 're-applying 0072 changes no routine definition');
  const ROUTINES = ['documents_file_version', 'document_file_view_approvals_guard', 'file_view_take_locks', 'file_view_eligible', 'file_view_end_ineligible', 'documents_file_view_rule', 'access_grants_file_view_rule', 'estate_lifecycle_file_view_rule', 'file_view_owner_is', 'file_view_audit', 'file_view_check_binding', 'begin_document_file_view_confirmation', 'attest_document_file_view_confirmation', 'authorize_document_file_view_allow', 'complete_document_file_view_allow', 'turn_off_document_file_view', 'file_open_resolve', 'authorize_document_file_open', 'release_document_file_open', 'document_file_view_hints', 'document_file_view_state'];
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
  check(allow(OWNER, G_S1, 1, 'not-a-digest') === 'refused:invalid_request' && live(G_S1) === '0', 'a malformed digest cannot be attested, and nothing is recorded');
  check(allow(OWNER, G_R1, 1, SHA('b')) === 'already_allowed' && open(RILEY, DOC1) === `grantee:1:${SHA('a')}`, 'allowing twice keeps the one approval, and its original digest');

  // ══ 7–10 · replacement, turning off, re-checking ══
  say('\n── 7–10 · a replaced file, turning it off, and the second open ──');
  putObject(vault(DOC1, 'r1'));
  const pending7 = attemptId(RILEY, DOC1);   // an open authorized under version 1, still pending when the file is replaced
  const replaced = asOwner(`select public.replace_vault_document('${DOC1}', ${lit(vault(DOC1, 'r1'))})`);
  check(replaced.ok && version(DOC1) === '2', `case 7 — the owner replaces the file through the real routine: the document is now version 2 (${replaced.ok ? 'ok' : replaced.err})`);
  check(isRefused(open(RILEY, DOC1)) && endedWhy(G_R1) === 'file_replaced' && sees(RILEY, DOC1) === '1', '  …Riley is refused, the approval ended as file_replaced, and her details are unchanged');
  check(pending7 !== null && release(pending7, SHA('a')) === 'f', '  …the last look for the open that was pending under the old version answers no');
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
  check(confirm(RILEY, DOC1) === 't', 'positive control: an authorized open, and its last look, both say yes');
  const pending21 = attemptId(RILEY, DOC1), pendingOwner21 = attemptId(OWNER, DOC1);
  must(psql(`select set_config('app.uid', '${OWNER}', false); select public.replace_vault_document('${DOC1}', ${lit(vault(DOC1, 'r3'))});`), 'replace between authorization and sending');
  check(pending21 !== null && release(pending21, SHA('a')) === 'f', 'case 21 — replaced after authorization, before any byte: the last look says no');
  check(pendingOwner21 !== null && release(pendingOwner21, SHA('a')) === 'f', '  …for the OWNER\'s pending open as well: an attempt is for one file version, and is not released for another');
  check(isRefused(open(RILEY, DOC1)) && confirm(RILEY, DOC1) === 'f', 'cases 22–23 — every new request is refused until the owner approves version 2');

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
    check(allow(OWNER, G_R1, 1, SHA('a'), over) === 'refused:file_view_binding_changed' && live(G_R1) === '0', `Allow is refused when the confirmation names ${what}: nothing is approved`);
  }
  check(approvalRead(OWNER, G_R1, 2) === 'refused:file_view_file_changed' && approvalRead(OWNER, G_LOW, 1) === 'refused:file_view_not_eligible', 'the approval read is refused for another version, and for a grant that is not eligible');
  check(approvalRead(RILEY, G_R1, 1) === 'refused:not_estate_owner' && approvalRead(OTHER_OWNER, G_R1, 1) === 'refused:not_estate_owner' && approvalRead(OWNER, G(999), 1) === 'refused:not_estate_owner', 'only the estate owner may have the file read for an approval (a missing grant is the same answer)');
  check(q(`select public.file_view_eligible('${G_EV}')`) === 't' && approvalRead(OWNER, G_EV, 1) === 'refused:file_view_not_eligible' && allow(OWNER, G_EV, 1) === 'refused:file_view_not_eligible', 'claim evidence is never read for an approval, nor approved, through this door — even on an otherwise eligible grant');
  // ★ the binding changes WHILE the confirmation is open: the reference was issued, then the grant is re-bound
  const refShown = prepare(OWNER, G_R1, 1), refShown2 = prepare(OWNER, G_R1, 1);
  check(isRef(refShown) && isRef(refShown2) && gate(OWNER, refShown).endsWith('|false'), 'precondition: two confirmations were prepared for Riley, and the first passes the Allow gate while nothing has changed');
  must(psql(`update public.access_grants set grantee_user_id = '${STRANGER}' where id = '${G_R1}';`), 're-bind the grant while the confirmation is open');
  check(q(`select public.file_view_eligible('${G_R1}')`) === 't', 'precondition: the re-bound grant is itself still eligible (so only the binding can refuse it)');
  check(gate(OWNER, refShown2) === 'refused:file_view_binding_changed' && complete(refShown, SHA('a')) === 'refused:file_view_binding_changed' && q(`select count(*) from public.document_file_view_approvals`) === '0' && isRefused(open(STRANGER, DOC1)) && isRefused(open(RILEY, DOC1)),
    '★ the grant was re-bound to another person during the confirmation: the Allow gate refuses, and so does the completion for a reference that had already passed the gate — nobody is approved, neither the person shown nor the person it now names');
  must(psql(`update public.access_grants set grantee_user_id = '${RILEY}' where id = '${G_R1}';`), 'the grant is Riley\'s again');
  check(complete(refShown, SHA('a')) === 'allowed' && allow(OWNER, G_S1, 1, SHA('b')) === 'allowed', 'positive control: with the binding as it was shown again, the SAME reference is honoured — and a fresh confirmation for another person is recorded');
  check(q(`select count(*) from public.audit_logs where action = 'document.file_view_allowed' and metadata->>'content_sha256' = ${lit(SHA('b'))}`) === '1', '  …and the approval\'s audit record carries the digest it was given for');
  check(approvalRead(OWNER, G_S1, 1) === '-|-|-|true', 'an approval read for a person already allowed authorizes no read at all');

  // ══ the confirmation reference: bytes are bound BEFORE the dialog ══
  say('\n── the confirmation reference: the digest is established before the dialog, and changed bytes are refused at Allow ──');
  reset(); putObject(vault(DOC1));
  const cc0 = audits('document.file_view_confirmation_content_changed'), al0 = audits('document.file_view_allowed');
  const refA = prepare(OWNER, G_R1, 1, SHA('a'));
  check(isRef(refA) && q(`select content_sha256 || '|' || (attested_at is not null) || '|' || (used_at is null) || '|' || requested_by_user_id from public.document_file_view_confirmations where id = '${refA}'`) === `${SHA('a')}|true|true|${OWNER}`,
    'positive control: preparing a confirmation records the digest the server read, against the person who asked — before any Allow');
  check(q(`select count(*) from public.document_file_view_approvals`) === '0' && isRefused(open(RILEY, DOC1)), '  …and approves nothing: Riley cannot open the file on the strength of a prepared confirmation');
  const sameEverything = q(`select storage_path || '|' || file_version from public.documents where id = '${DOC1}'`);
  check(complete(refA, SHA('b')) === 'content_changed' && q(`select storage_path || '|' || file_version from public.documents where id = '${DOC1}'`) === sameEverything && live(G_R1) === '0' && isRefused(open(RILEY, DOC1))
     && audits('document.file_view_confirmation_content_changed') === cc0 + 1 && audits('document.file_view_allowed') === al0,
    '★ the bytes read at Allow differ from the bytes digested before the dialog — same path, same version, same five identities: REFUSED, nothing approved, the finding audited');
  check(lastAudit('document.file_view_confirmation_content_changed') === `${OWNER}|api`, '  …recorded against the owner whose confirmation it was, and marked as attested by the API');
  check(complete(refA, SHA('a')) === 'refused:file_view_confirmation_invalid' && gate(OWNER, refA) === 'refused:file_view_confirmation_invalid' && live(G_R1) === '0', '★ that reference is SPENT: the right digest afterwards does not help');
  reset(); putObject(vault(DOC1));          // a clean slate: what follows must not depend on how the checks above came out
  const refB = prepare(OWNER, G_R1, 1, SHA('a'));
  check(gate(OWNER, refB) === `${vault(DOC1)}|1024|${q('select max_upload_bytes from public.upload_policy where id = 1')}|false` && complete(refB, SHA('a')) === 'allowed' && open(RILEY, DOC1) === `grantee:1:${SHA('a')}`,
    'positive control: unchanged bytes — the gate hands over the object for the second read, the completion records the approval with the ATTESTED digest, and Riley opens');
  check(lastAudit('document.file_view_allowed') === `${OWNER}|api` && q(`select approved_by_user_id from public.document_file_view_approvals where grant_id = '${G_R1}' and ended_at is null`) === OWNER, '  …approved by, and audited against, the owner — not the server connection');
  check(complete(refB, SHA('a')) === 'refused:file_view_confirmation_invalid' && gate(OWNER, refB) === 'refused:file_view_confirmation_invalid' && q(`select count(*) from public.document_file_view_approvals where grant_id = '${G_R1}'`) === '1', '★ single use: a reference that recorded an approval cannot be presented again');
  // unattested, somebody else's, expired, attested twice
  const bare = begin(OWNER, G_S1, 1).split('|')[0];
  check(isRef(bare) && gate(OWNER, bare) === 'refused:file_view_confirmation_invalid' && complete(bare, SHA('a')) === 'refused:file_view_confirmation_invalid' && live(G_S1) === '0', '★ a confirmation whose digest was never attested cannot be allowed — by the gate or by the completion');
  check(attest(bare, SHA('a')) === 't' && attest(bare, SHA('b')) === 'refused:file_view_confirmation_invalid' && q(`select content_sha256 from public.document_file_view_confirmations where id = '${bare}'`) === SHA('a'), 'a digest is attested once: a second attestation is refused and the first digest stands');
  check(gate(RILEY, bare) === 'refused:file_view_confirmation_invalid' && gate(OTHER_OWNER, bare) === 'refused:file_view_confirmation_invalid' && gate(STRANGER, bare) === 'refused:file_view_confirmation_invalid' && gate(OWNER, G(999)) === 'refused:file_view_confirmation_invalid',
    '★ a reference is usable only by the person who asked for it: the grantee, another owner, a stranger and an unknown reference get the one answer');
  check(gate(OWNER, bare).endsWith('|false'), 'positive control: the same reference passes the gate for the owner who asked');
  must(psql(`update public.document_file_view_confirmations set expires_at = clock_timestamp() - interval '1 second' where id = '${bare}';`), 'the reference expires');
  check(gate(OWNER, bare) === 'refused:file_view_confirmation_invalid' && complete(bare, SHA('a')) === 'refused:file_view_confirmation_invalid' && live(G_S1) === '0', '★ an expired reference is refused by the gate and by the completion');
  const late = begin(OWNER, G_BOTH_DOC, 1).split('|')[0];   // a grant nothing above has touched, so this does not depend on how the checks above came out
  must(psql(`update public.document_file_view_confirmations set expires_at = clock_timestamp() - interval '1 second' where id = '${late}';`), 'a second reference expires before it is attested');
  check(attest(late, SHA('a')) === 'refused:file_view_confirmation_invalid', '  …and an expired reference cannot be attested');
  const gr0 = Number(q(`select count(*) from public.audit_logs where action = 'document.file_view_approval_read' and metadata->>'phase' = 'allow'`));
  const refG = prepare(OWNER, G_PRO, 1);
  check(gate(OWNER, refG).endsWith('|false') && Number(q(`select count(*) from public.audit_logs where action = 'document.file_view_approval_read' and metadata->>'phase' = 'allow'`)) === gr0 + 1 && lastAudit('document.file_view_approval_read') === `${OWNER}|-`, 'the second read (at Allow) is recorded as an approval read of its own, against the owner who pressed Allow');
  const refRep = prepare(OWNER, G_R2, 1);
  must(psql(`update public.documents set storage_path = ${lit(vault(DOC2, 'c1'))} where id = '${DOC2}';`), 'the second document\'s file is replaced while its confirmation is open');
  check(isRef(refRep) && gate(OWNER, refRep) === 'refused:file_view_file_changed' && complete(refRep, SHA('a')) === 'refused:file_view_file_changed' && live(G_R2) === '0', '★ a reference prepared for version 1 is refused once the file is version 2 — by the gate and by the completion');
  check(Number(q(`select extract(epoch from (expires_at - created_at)) from public.document_file_view_confirmations where id = '${refB}'`)) > 590 && Number(q(`select extract(epoch from (expires_at - created_at)) from public.document_file_view_confirmations where id = '${refB}'`)) < 610, 'a reference lasts ten minutes');

  // ══ single use on EVERY answer; Turn off is the last word ══
  say('\n── a reference is spent by every answer, and Turn off spends the outstanding ones ──');
  reset(); putObject(vault(DOC1));
  const usedAs = (ref) => q(`select coalesce(outcome, '-') || '|' || (used_at is not null) from public.document_file_view_confirmations where id = '${ref}'`);
  const sA = prepare(OWNER, G_R1, 1), sX = prepare(OWNER, G_R1, 1), sC = prepare(OWNER, G_R1, 1);
  check([sA, sX, sC].every(isRef) && gate(OWNER, sC).endsWith('|false') && gate(OWNER, sX).endsWith('|false') && complete(sX, SHA('a')) === 'allowed', 'precondition: three confirmations for Riley are outstanding; one is used to allow her');
  check(gate(OWNER, sA) === '-|-|-|true' && usedAs(sA) === 'already_allowed|true', '★ a reference answered "already allowed" AT THE GATE is spent by that answer');
  check(gate(OWNER, sA) === 'refused:file_view_confirmation_invalid', '  …presenting it again is refused');
  check(complete(sC, SHA('a')) === 'already_allowed' && usedAs(sC) === 'already_allowed|true' && gate(OWNER, sC) === 'refused:file_view_confirmation_invalid', '★ a reference answered "already allowed" BY THE COMPLETION is spent by that answer');
  const nConf = q(`select count(*) from public.document_file_view_confirmations`);
  check(begin(OWNER, G_R1, 1) === '-|-|-|-|true' && q(`select count(*) from public.document_file_view_confirmations`) === nConf, '★ preparing for a person who is already allowed issues NO reference (no row is created)');
  check(turnOff(OWNER, G_R1) === 'turned_off' && complete(sA, SHA('a')) === 'refused:file_view_confirmation_invalid' && complete(sC, SHA('a')) === 'refused:file_view_confirmation_invalid' && live(G_R1) === '0' && isRefused(open(RILEY, DOC1)),
    '★ after Turn off, a reference that was acknowledged as "already allowed" cannot restore access — not even on the server connection');
  // outstanding confirmations from BEFORE a Turn off
  reset(); putObject(vault(DOC1));
  const oldAttested = prepare(OWNER, G_R1, 1), oldBare = begin(OWNER, G_R1, 1).split('|')[0], otherGrant = prepare(OWNER, G_S1, 1);
  check(allow(OWNER, G_R1, 1) === 'allowed' && usedAs(oldAttested) === '-|false' && usedAs(oldBare) === '-|false', 'precondition: Riley is allowed, and two earlier confirmations for her grant (one attested, one not) are still outstanding');
  const off0 = audits('document.file_view_allowed');
  check(turnOff(OWNER, G_R1) === 'turned_off' && usedAs(oldAttested) === 'turned_off|true' && usedAs(oldBare) === 'turned_off|true', '★ Turn off spends every outstanding confirmation for that grant');
  check(q(`select metadata->>'confirmations_spent' from public.audit_logs where action = 'document.file_view_turned_off' order by id desc limit 1`) === '2', '  …and says how many in its audit record');
  check(gate(OWNER, oldAttested) === 'refused:file_view_confirmation_invalid' && complete(oldAttested, SHA('a')) === 'refused:file_view_confirmation_invalid' && attest(oldBare, SHA('a')) === 'refused:file_view_confirmation_invalid'
     && live(G_R1) === '0' && audits('document.file_view_allowed') === off0 && isRefused(open(RILEY, DOC1)), '★ an outstanding confirmation from before the Turn off cannot restore access: gate, completion and attestation all refuse, and nothing is approved');
  check(usedAs(otherGrant) === '-|false' && gate(OWNER, otherGrant).endsWith('|false'), '  …while a confirmation for ANOTHER person\'s grant is untouched');
  check(allow(OWNER, G_R1, 1) === 'allowed' && open(RILEY, DOC1).startsWith('grantee:1'), '★ a confirmation prepared AFTER the Turn off is a new decision: it is honoured, and Riley opens');
  const idle = prepare(OWNER, G_PRO, 1);
  check(turnOff(OWNER, G_PRO) === 'already_off' && usedAs(idle) === 'turned_off|true' && complete(idle, SHA('a')) === 'refused:file_view_confirmation_invalid' && live(G_PRO) === '0', '★ Turn off with nothing to end still spends the outstanding confirmations for that grant');

  // ══ the server connection is not the authorization ══
  say('\n── the API\'s server connection can attest, and can do nothing a person\'s own session did not start ──');
  reset(); putObject(vault(DOC1));
  check(['select * from public.begin_document_file_view_confirmation' + `('${ESTATE}', '${DOC1}', '${RILEY}', '${G_R1}', 1)`, `select * from public.authorize_document_file_open('${DOC1}')`].every((sql) => { const r = svc(sql); return !r.ok && /permission denied/.test(r.err); })
     && q(`select count(*) from public.document_file_view_confirmations`) === '0' && q(`select count(*) from public.document_file_open_attempts`) === '0',
    '★ the server connection cannot open a confirmation or authorize an open: there is no row for it to attest against unless a signed-in person made one');
  check(complete(G(999), SHA('a')) === 'refused:file_view_confirmation_invalid' && attest(G(999), SHA('a')) === 'refused:file_view_confirmation_invalid' && release(G(999), SHA('a')) === 'f' && release(null, SHA('a')) === 'f', '  …and a reference or an attempt it invents is refused');
  const [o1, o2, o3] = [[OWNER, ESTATE], [RILEY, ESTATE], [OTHER_OWNER, ESTATE], [OWNER, ESTATE2], [OTHER_OWNER, ESTATE2]].reduce((acc, [u, e]) => { const named = q(`select public.file_view_owner_is('${u}', '${e}')`); const own = run(u, `select public.is_estate_owner('${e}')`).rows[0][0]; acc[0].push(named); acc[1].push(own); return acc; }, [[], []]).concat([null]);
  check(o1.join('') === o2.join('') && o1.join('') === 'tffft' && q(`select public.file_view_owner_is(null, '${ESTATE}')`) === 'f', `ownership asked about a NAMED person is the same question as is_estate_owner asked by that person (${o1.join('')} = ${o2.join('')}), and nobody is never an owner`);
  void o3;
  const refOwn = prepare(OWNER, G_R1, 1), refOwn2 = begin(OWNER, G_S1, 1).split('|')[0];
  must(psql(`update public.estates set owner_id = '${OTHER_OWNER}' where id = '${ESTATE}';`), 'the estate changes hands after the confirmations were opened');
  check(complete(refOwn, SHA('a')) === 'refused:not_estate_owner' && attest(refOwn2, SHA('a')) === 'refused:not_estate_owner' && q(`select count(*) from public.document_file_view_approvals`) === '0',
    '★ the person recorded on the confirmation no longer owns the estate: the server connection is refused the completion AND the attestation — its privilege is not their authorization');
  must(psql(`update public.estates set owner_id = '${OWNER}' where id = '${ESTATE}';`), 'ownership restored');
  check(complete(refOwn, SHA('a')) === 'allowed', 'positive control: with that person the owner again, the same call records the approval');

  // ══ attempt, release, mismatch ══
  say('\n── an attempt is not a release: the last look needs an unresolved attempt, the SAME live approval and the SAME digest ──');
  reset(); putObject(vault(DOC1)); allow(OWNER, G_R1, 1, SHA('a'));
  const [A1] = liveApproval(RILEY, DOC1);
  const at0 = audits('document.file_open_attempted'), rel0 = audits('document.file_open_released');
  check(attempt(RILEY, DOC1) === `grantee:1:${A1}:1024` && isRef(lastAttempt) && audits('document.file_open_attempted') === at0 + 1 && audits('document.file_open_released') === rel0, 'an attempt is recorded as an attempt, names the approval it is under and the stored size, has an id — and is not a release');
  const T1 = lastAttempt;
  check(release(T1, 'nope') === 'f' && audits('document.file_open_released') === rel0 && q(`select resolved_at is null from public.document_file_open_attempts where id = '${T1}'`) === 't', 'a malformed digest releases nothing and leaves the attempt as it was');
  check(release(T1, SHA('a')) === 't' && audits('document.file_open_released') === rel0 + 1 && audits('document.file_open_attempted') === at0 + 1, 'positive control: the attempt, with the approved digest, is released — and THAT is recorded as a release');
  check(lastAudit('document.file_open_released') === `${RILEY}|api`, '  …recorded against the person who opened it, and marked as attested by the API');
  check(release(T1, SHA('a')) === 'f' && audits('document.file_open_released') === rel0 + 1 && live(G_R1) === '1', '★ one release per attempt: the same attempt cannot be released twice');
  const T2 = attemptId(RILEY, DOC1);
  must(psql(`update public.document_file_open_attempts set expires_at = clock_timestamp() - interval '1 second' where id = '${T2}';`), 'an attempt expires');
  check(release(T2, SHA('a')) === 'f' && audits('document.file_open_released') === rel0 + 1, '★ an expired attempt is not released');
  const TO = attemptId(OWNER, DOC1);
  check(release(TO, SHA('9')) === 't' && lastAudit('document.file_open_released') === `${OWNER}|api`, 'the owner is released under no approval, whatever the digest of their own file');
  must(psql(`delete from storage.objects where bucket_id = 'documents' and name = ${lit(vault(DOC2))};`), 'no stored object for the second document');
  check(attempt(OWNER, DOC2) === 'owner:1:-:-', 'an attempt on an object storage has no size for says so (the server then reads nothing) — the document row\'s own size is never substituted');
  // the person on the attempt is asked about AGAIN at release
  const TS = attemptId(RILEY, DOC1);
  must(psql(`update public.document_file_open_attempts set caller_user_id = '${STRANGER}' where id = '${TS}';`), 'verification only: the attempt is made to name somebody with no access');
  check(release(TS, SHA('a')) === 'f' && audits('document.file_open_released') === rel0 + 2, '★ the release decides for the person recorded ON THE ATTEMPT, now: an attempt naming somebody with no access is not released');
  // ★ Turn off, then a fresh Allow of THE SAME BYTES, while the earlier open is still pending
  check(attempt(RILEY, DOC1) === `grantee:1:${A1}:1024`, 'an open is authorized under approval 1 and is pending (its bytes are being read)');
  const TP = lastAttempt;
  check(turnOff(OWNER, G_R1) === 'turned_off' && allow(OWNER, G_R1, 1, SHA('a')) === 'allowed', '  …the owner turns it off and allows again — same person, same version, same digest');
  const [A2, A2sha] = liveApproval(RILEY, DOC1);
  check(A2 !== null && A2 !== A1 && A2sha === SHA('a'), 'precondition: the fresh approval is a different approval with the SAME digest (so only its identity can tell them apart)');
  const relBefore = audits('document.file_open_released');
  check(release(TP, SHA('a')) === 'f' && audits('document.file_open_released') === relBefore && live(G_R1) === '1', '★ the earlier pending open is NOT released under the new approval — and the new approval is not harmed by the attempt');
  check(attempt(RILEY, DOC1) === `grantee:1:${A2}:1024` && release(lastAttempt, SHA('a')) === 't', '  …a fresh open, authorized under the new approval, is released');
  // ★ content mismatch
  const mm0 = audits('document.file_open_content_mismatch');
  const TM = attemptId(RILEY, DOC1);
  check(release(TM, SHA('e')) === 'f' && live(G_R1) === '0' && endedWhy(G_R1) === 'owner_turned_off,content_mismatch' && audits('document.file_open_content_mismatch') === mm0 + 1,
    '★ the bytes held differ from the approved digest: not released, the approval is ENDED as content_mismatch, and the finding is audited');
  check(lastAudit('document.file_open_content_mismatch') === `${RILEY}|api` && q(`select outcome from public.document_file_open_attempts where id = '${TM}'`) === 'content_mismatch', '  …recorded against the person whose open found it, as attested by the API');
  check(isRefused(open(RILEY, DOC1)) && release(TM, SHA('a')) === 'f' && audits('document.file_open_content_mismatch') === mm0 + 1, '  …every later open is refused, the right digest no longer helps, and the finding is recorded once');
  check(/file_view_approval_ended_is_final/.test(run(null, `update public.document_file_view_approvals set ended_at = null, ended_reason = null where id = '${A2}'`).err), '  …and that ending is final like every other');
  check(allow(OWNER, G_R1, 1, SHA('e')) === 'allowed' && open(RILEY, DOC1) === `grantee:1:${SHA('e')}`, '  …until the owner looks again and allows it afresh');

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
  const pendSam = attemptId(SAM, DOC1), pendRiley = attemptId(RILEY, DOC1);
  must(psql(`alter table public.access_grants disable trigger access_grants_file_view_rule;
    update public.access_grants set visibility_tier = 'limited_detail' where id = '${G_S1}';`), 'downgrade Sam with the grant rule off');
  check(live(G_S1) === '1', 'precondition: with the rule off, Sam\'s approval is still live after the downgrade');
  check(isRefused(open(SAM, DOC1)) && pendSam !== null && release(pendSam, SHA('a')) === 'f' && hints(SAM) === '', '★ a live approval over a grant that is no longer eligible: refused, the pending open\'s last look says no, hint empty');
  check(open(RILEY, DOC1).startsWith('grantee:1'), 'positive control: Riley, untouched, still opens');
  must(psql(`alter table public.documents disable trigger documents_file_view_rule;
    update public.documents set storage_path = ${lit(vault(DOC1, 'x1'))} where id = '${DOC1}';`), 'replace the file with the document rule off');
  check(live(G_R1) === '1' && version(DOC1) === '2', 'precondition: with the rule off, Riley\'s version-1 approval is still live and the document is version 2');
  check(isRefused(open(RILEY, DOC1)) && pendRiley !== null && release(pendRiley, SHA('a')) === 'f' && hints(RILEY) === '', '★ a live approval for version 1 over a version-2 file: refused, the pending open\'s last look says no, hint empty');
  const stOff = asOwner(`select allowed from public.document_file_view_state('${DOC1}') where grant_id = '${G_R1}'`);
  check(stOff.ok && stOff.rows[0][0] === 'f', '  …and the owner\'s panel does not show it as allowed');
  must(psql(`alter table public.access_grants enable trigger access_grants_file_view_rule; alter table public.documents enable trigger documents_file_view_rule;`), 're-enable the rules');

  // ══ permissions — through the real privileges of the three API roles ══
  say('\n── permissions: what each role can and cannot do, asked of the database as that role ──');
  const denied = (r) => !r.ok && /permission denied/.test(r.err);
  reset(); putObject(vault(DOC1)); allow(OWNER, G_R1, 1);
  const refP = prepare(OWNER, G_S1, 1), bareP = begin(OWNER, G_PRO, 1).split('|')[0], attP = attemptId(RILEY, DOC1);
  const TABLES = ['document_file_view_approvals', 'document_file_view_confirmations', 'document_file_open_attempts'];
  for (const [who, uid, role] of [['a signed-in user', OWNER, null], ['anon', null, 'anon'], ['the service role', null, 'service_role']]) {
    const pre = role ? `set role ${role};` : '';
    check(TABLES.every((t) => [`select count(*) from public.${t}`, `delete from public.${t}`, `update public.${t} set id = id`, `insert into public.${t} select * from public.${t}`].every((sql) => denied(run(uid, sql, pre)))), `${who} cannot read or write the approvals, confirmations or attempts tables`);
    check([`select public.file_view_eligible('${G_R1}')`, `select public.file_view_take_locks('${ESTATE}')`, `select public.file_view_end_ineligible('${ESTATE}')`, `select * from public.file_open_resolve('${RILEY}', '${DOC1}')`, `select public.file_view_check_binding('${OWNER}', '${ESTATE}', '${DOC1}', '${RILEY}', '${G_R1}', 1)`, `select public.file_view_owner_is('${OWNER}', '${ESTATE}')`, `select public.file_view_audit('${OWNER}', 'document.file_open_released', '${DOC1}', '${ESTATE}', '{}'::jsonb)`].every((sql) => denied(run(uid, sql, pre))), `${who} cannot call the internal routines`);
  }
  const CALLER = [`select * from public.begin_document_file_view_confirmation('${ESTATE}', '${DOC1}', '${SAM}', '${G_S1}', 1)`, gateSql(refP), `select public.turn_off_document_file_view('${G_R1}')`, `select * from public.authorize_document_file_open('${DOC1}')`, `select * from public.document_file_view_hints('${ESTATE}')`, `select * from public.document_file_view_state('${DOC1}')`];
  const ATTESTING = [attestSql(bareP, SHA('a')), completeSql(refP, SHA('a')), releaseSql(attP, SHA('a'))];
  check(CALLER.every((sql) => denied(run(null, sql, 'set role anon;')) && denied(svc(sql))), 'anon and the service role can call none of the six caller routines');
  const facts = () => q(`select (select count(*) from public.document_file_view_approvals) || '|' || (select count(*) from public.document_file_view_confirmations where attested_at is not null) || '|' || (select count(*) from public.document_file_open_attempts where resolved_at is not null) || '|' || (select count(*) from public.audit_logs where action in ('document.file_open_released', 'document.file_open_content_mismatch', 'document.file_view_allowed', 'document.file_view_confirmation_content_changed'))`);
  const factsBefore = facts();
  for (const [who, uid, role] of [['★ a signed-in OWNER', OWNER, null], ['★ a signed-in grantee', RILEY, null], ['anon', null, 'anon']]) {
    const pre = role ? `set role ${role};` : '';
    check(ATTESTING.every((sql) => denied(run(uid, sql, pre))) && facts() === factsBefore, `${who} cannot attest a digest, complete an Allow, or record a release or a content mismatch — permission denied, and nothing is recorded`);
  }
  check(q(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace, unnest(array['anon', 'authenticated']) r where n.nspname = 'public' and p.proname in (${ROUTINES.map(lit).join(',')}) and 'p_content_sha256' = any(coalesce(p.proargnames, '{}')) and has_function_privilege(r, p.oid, 'execute')`) === '0'
     && q(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in (${ROUTINES.map(lit).join(',')}) and 'p_content_sha256' = any(coalesce(p.proargnames, '{}'))`) === '3',
    'no routine a client role can execute takes a digest at all (three routines take one; all three are API-only)');
  check(run(OWNER, CALLER[5]).ok && run(OWNER, gateSql(refP)).ok, 'positive control: a signed-in owner CAN call a caller routine (so the denials above are not a broken probe)');
  check(attest(bareP, SHA('a')) === 't' && complete(refP, SHA('a')) === 'allowed' && release(attP, SHA('a')) === 't' && facts() !== factsBefore, 'positive control: the SAME three statements, on the server connection, are accepted — the legitimate API path works');

  // ══ isolation ══
  say('\n── isolation: a transaction that is not READ COMMITTED is refused, and changes nothing ──');
  reset(); allow(OWNER, G_R1, 1);
  const rr = (sql) => run(OWNER, `commit`, `begin isolation level repeatable read;\n${sql};`);
  const r1 = rr(`update public.access_grants set visibility_tier = 'range_only' where id = '${G_R1}'`);
  check(!r1.ok && /file_view_isolation_unsupported/.test(r1.err) && live(G_R1) === '1' && q(`select visibility_tier from public.access_grants where id = '${G_R1}'`) === 'full_detail', 'a repeatable-read downgrade of a document grant is refused: the grant and the approval are unchanged');
  const refIso = prepare(OWNER, G_S1, 1);
  const r2 = svc('commit', `begin isolation level repeatable read;\n${completeSql(refIso, SHA('a'))};`);
  check(isRef(refIso) && !r2.ok && /file_view_isolation_unsupported/.test(r2.err) && live(G_S1) === '0', 'a repeatable-read Allow is refused and records nothing');
  check(complete(refIso, SHA('a')) === 'allowed', '  …and the same reference, at the default isolation, is honoured (the refusal spent nothing)');
  const r3 = rr(`update public.access_grants set visibility_tier = 'range_only' where id = '${G_CAT}'`);
  check(r3.ok && q(`select visibility_tier from public.access_grants where id = '${G_CAT}'`) === 'range_only', 'a category grant is outside the rule: the same repeatable-read write to it succeeds');

  // ══ two connections ══
  say('\n── two connections: Allow racing a loss of eligibility, in both orders ──');
  reset();
  // O = the signed-in owner's connection, V = the API's server connection, P = a privileged writer.
  const O = await new Session().init(), V = await new Session().init(), P = await new Session().init();
  await O.run(`select set_config('app.uid', '${OWNER}', false)`); await O.run('set role authenticated');
  await V.run(`select set_config('app.uid', '', false)`); await V.run('set role service_role');
  const ref1 = prepare(OWNER, G_R1, 1), ref2 = prepare(OWNER, G_S1, 1), ref3 = prepare(OWNER, G_PRO, 1);
  check([ref1, ref2, ref3].every(isRef), 'precondition: three confirmations are prepared before the races');
  await O.run('begin'); await O.run(`update public.access_grants set visibility_tier = 'range_only' where id = '${G_R1}'`);
  let done = false; const pV = V.start(completeSql(ref1, SHA('a'))).then((v) => { done = true; return v; });
  await sleep(1200);
  const waited = !done; await O.run('commit'); const ansV = await pV;
  check(waited && /file_view_not_eligible/.test(ansV) && live(G_R1) === '0', `loss first, Allow second: Allow WAITED for the loss to commit, then recorded nothing (${ansV.split('\n').pop()})`);
  await V.run('rollback');
  await V.run('begin'); const ansA = await V.run(completeSql(ref2, SHA('a')));
  done = false; const pO = O.start(`update public.access_grants set visibility_tier = 'range_only' where id = '${G_S1}'`).then((v) => { done = true; return v; });
  await sleep(1200);
  const waited2 = !done; await V.run('commit'); await pO;
  check(waited2 && /allowed/.test(ansA) && live(G_S1) === '0' && endedWhy(G_S1) === 'eligibility_lost', 'Allow first, loss second: the loss WAITED for Allow to commit, then ended the approval it had just recorded');
  await V.run('begin'); await V.run(completeSql(ref3, SHA('a'))); await V.run('rollback');
  check(live(G_PRO) === '0' && q(`select used_at is null from public.document_file_view_confirmations where id = '${ref3}'`) === 't', 'a rolled-back Allow leaves no approval, and its reference unspent');
  // ★ the binding, and ownership, change while Allow is WAITING for the estate lock
  reset();
  const refR1 = prepare(OWNER, G_R1, 1), refR2 = prepare(OWNER, G_R2, 1);
  check(isRef(refR1) && isRef(refR2) && gate(OWNER, refR1).endsWith('|false') && gate(OWNER, refR2).endsWith('|false'), 'precondition: both references passed the Allow gate BEFORE anything changed');
  await P.run('begin'); await P.run(`update public.access_grants set grantee_user_id = '${STRANGER}' where id = '${G_R1}'`);
  done = false; const pV3 = V.start(completeSql(refR1, SHA('a'))).then((v) => { done = true; return v; });
  await sleep(1200);
  const waited3 = !done; await P.run('commit'); const ansV3 = await pV3;
  check(waited3 && /file_view_binding_changed/.test(ansV3) && q(`select count(*) from public.document_file_view_approvals`) === '0', `★ re-bound first, Allow second: Allow WAITED, looked again after the lock, and approved nobody (${ansV3.split('\n').pop()})`);
  await V.run('rollback');
  await P.run('begin'); await P.run(`update public.access_grants set updated_at = now() where id = '${G_R2}'`); await P.run(`update public.estates set owner_id = '${OTHER_OWNER}' where id = '${ESTATE}'`);
  done = false; const pV4 = V.start(completeSql(refR2, SHA('a'))).then((v) => { done = true; return v; });
  await sleep(1200);
  const waited4 = !done; await P.run('commit'); const ansV4 = await pV4;
  check(waited4 && /not_estate_owner/.test(ansV4) && live(G_R2) === '0', `★ ownership moved while Allow waited: the requester's ownership is asked AGAIN after the lock, and nothing is approved (${ansV4.split('\n').pop()})`);
  await V.run('rollback');
  must(psql(`update public.estates set owner_id = '${OWNER}' where id = '${ESTATE}';`), 'ownership restored');
  check(complete(refR2, SHA('a')) === 'allowed', 'positive control: with ownership back, the same reference is honoured');
  // ★ Turn off wins a race with a completion that is already waiting
  reset(); putObject(vault(DOC1));
  const raceRef = prepare(OWNER, G_R1, 1);
  check(isRef(raceRef) && gate(OWNER, raceRef).endsWith('|false'), 'precondition: a confirmation passed the Allow gate before the owner turned file viewing off');
  await O.run('begin'); const offAns = await O.run(`select public.turn_off_document_file_view('${G_R1}')`);
  done = false; const pV5 = V.start(completeSql(raceRef, SHA('a'))).then((v) => { done = true; return v; });
  await sleep(1200);
  const waited5 = !done; await O.run('commit'); const ansV5 = await pV5;
  check(waited5 && /already_off/.test(offAns) && /file_view_confirmation_invalid/.test(ansV5) && live(G_R1) === '0', `★ Turn off first, a delayed completion second: the completion WAITED, looked at its reference again after the lock, found it spent, and approved nothing (${ansV5.split('\n').pop()})`);
  await V.run('rollback');
  // ★ the reference expires WHILE the completion waits for the estate lock
  const expRef = prepare(OWNER, G_S1, 1);
  const allowed0 = audits('document.file_view_allowed');
  must(psql(`update public.document_file_view_confirmations set expires_at = clock_timestamp() + interval '3 seconds' where id = '${expRef}';`), 'verification only: the reference is given three seconds to live');
  check(gate(OWNER, expRef).endsWith('|false'), 'precondition: the reference is still valid when Allow is pressed (it passes the gate)');
  await P.run('begin'); await P.run(`update public.access_grants set updated_at = now() where id = '${G_S1}'`);   // holds the estate lock
  done = false; const pV6 = V.start(completeSql(expRef, SHA('a'))).then((v) => { done = true; return v; });
  await sleep(4500);
  const waited6 = !done; const expiredByNow = q(`select expires_at <= clock_timestamp() from public.document_file_view_confirmations where id = '${expRef}'`) === 't';
  await P.run('commit'); const ansV6 = await pV6;
  check(waited6 && expiredByNow && /file_view_confirmation_invalid/.test(ansV6) && live(G_S1) === '0' && audits('document.file_view_allowed') === allowed0 && q(`select used_at is null from public.document_file_view_confirmations where id = '${expRef}'`) === 't',
    `★ the reference expired while the completion waited for the lock: expiry is asked AGAIN after the lock — no approval, no "allowed" event (${ansV6.split('\n').pop()})`);
  await V.run('rollback');
  // ══ the Allow GATE decides under the estate lock ══
  say('\n── two connections: the Allow gate against Turn off, against itself, and against a loss it cannot see yet ──');
  const O2 = await new Session().init(), V2 = await new Session().init();
  await O2.run(`select set_config('app.uid', '${OWNER}', false)`); await O2.run('set role authenticated');
  await V2.run(`select set_config('app.uid', '', false)`); await V2.run('set role service_role');
  const last = (v) => v.split('\n').pop();
  /** Riley is allowed, and one earlier confirmation for her is still outstanding. */
  const allowedWithOutstanding = () => { reset(); putObject(vault(DOC1)); const older = prepare(OWNER, G_R1, 1); const ok = allow(OWNER, G_R1, 1) === 'allowed'; return isRef(older) && ok && open(RILEY, DOC1).startsWith('grantee:1') ? older : null; };

  // (1) Turn off wins first
  const g1 = allowedWithOutstanding();
  await O.run('begin'); const off1 = await O.run(`select public.turn_off_document_file_view('${G_R1}')`);
  done = false; const pG1 = O2.start(gateSql(g1)).then((v) => { done = true; return v; });
  await sleep(1200);
  const waitedG1 = !done; await O.run('commit'); const ansG1 = await pG1;
  check(g1 !== null && waitedG1 && /turned_off/.test(off1) && /file_view_confirmation_invalid/.test(ansG1) && live(G_R1) === '0' && isRefused(open(RILEY, DOC1)) && complete(g1, SHA('a')) === 'refused:file_view_confirmation_invalid',
    `★ (1) Turn off first, the older Allow second: the gate WAITED for the estate lock, read its reference again, and REFUSED — Riley cannot open, and the reference is dead on the server connection too (${last(ansG1)})`);

  // (2) "already allowed" wins first
  const g2 = allowedWithOutstanding();
  await O2.run('begin'); const ansG2 = await O2.run(gateSql(g2));
  done = false; const pOff2 = O.start(`select public.turn_off_document_file_view('${G_R1}')`).then((v) => { done = true; return v; });
  await sleep(1200);
  const waitedOff2 = !done; await O2.run('commit'); const off2 = await pOff2;
  check(g2 !== null && /\|true$/.test(last(ansG2)) && waitedOff2 && /turned_off/.test(off2) && usedAs(g2) === 'already_allowed|true' && live(G_R1) === '0' && isRefused(open(RILEY, DOC1)),
    `★ (2) "already allowed" first, Turn off second: the acknowledgement spent the reference once, Turn off WAITED and then ended the approval — access is off`);
  check(gate(OWNER, g2) === 'refused:file_view_confirmation_invalid' && complete(g2, SHA('a')) === 'refused:file_view_confirmation_invalid' && live(G_R1) === '0' && isRefused(open(RILEY, DOC1)), '  …and the acknowledged reference cannot bring it back, by the gate or by the completion');

  // (3a) two submissions of ONE reference, both heading for "already allowed"
  const g3 = allowedWithOutstanding();
  await O2.run('begin'); const first3 = await O2.run(gateSql(g3));
  done = false; const pSecond3 = O.start(gateSql(g3)).then((v) => { done = true; return v; });
  await sleep(1200);
  const waited3a = !done; await O2.run('commit'); const second3 = await pSecond3;
  const acks3 = [first3, second3].filter((v) => /\|true$/.test(last(v))).length, invalid3 = [first3, second3].filter((v) => /file_view_confirmation_invalid/.test(v)).length;
  check(g3 !== null && waited3a && acks3 === 1 && invalid3 === 1 && usedAs(g3) === 'already_allowed|true' && q(`select count(*) from public.document_file_view_approvals where grant_id = '${G_R1}'`) === '1',
    `★ (3a) one reference submitted twice at once (gate path): the second WAITED; exactly ONE is acknowledged and the other is refused (${acks3} acknowledged, ${invalid3} refused: ${last(second3)})`);

  // (3b) two submissions of ONE reference at the COMPLETION
  reset(); putObject(vault(DOC1));
  const c3 = prepare(OWNER, G_R1, 1);
  await V.run('begin'); const firstC = await V.run(completeSql(c3, SHA('a')));
  done = false; const pSecondC = V2.start(completeSql(c3, SHA('a'))).then((v) => { done = true; return v; });
  await sleep(1200);
  const waited3b = !done; await V.run('commit'); const secondC = await pSecondC;
  const okC = [firstC, secondC].filter((v) => /^(allowed|already_allowed)$/.test(last(v))).length, badC = [firstC, secondC].filter((v) => /file_view_confirmation_invalid/.test(v)).length;
  check(isRef(c3) && waited3b && okC === 1 && badC === 1 && q(`select count(*) from public.document_file_view_approvals where grant_id = '${G_R1}'`) === '1' && q(`select count(*) from public.audit_logs where action = 'document.file_view_allowed' and metadata->>'confirmation_id' = '${c3}'`) === '1',
    `★ (3b) one reference submitted twice at once (completing path): the second WAITED; exactly ONE success, ONE approval, ONE "allowed" event (${last(firstC)} / ${last(secondC)})`);
  await V2.run('rollback');

  // (4) a loss the gate cannot see yet: the approval is being ended by an uncommitted downgrade
  const g4 = allowedWithOutstanding();
  await O.run('begin'); await O.run(`update public.access_grants set visibility_tier = 'range_only' where id = '${G_R1}'`);
  done = false; const pG4 = O2.start(gateSql(g4)).then((v) => { done = true; return v; });
  await sleep(1200);
  const waitedG4 = !done; await O.run('commit'); const ansG4 = await pG4;
  check(g4 !== null && waitedG4 && /file_view_not_eligible/.test(ansG4) && usedAs(g4) === '-|false' && live(G_R1) === '0',
    `★ (4) the approval was being ended by an uncommitted downgrade: the gate WAITED rather than acknowledge an approval that was about to go — it is the estate lock, not a row lock, that made it wait (${last(ansG4)})`);
  O2.end(); V2.end();
  O.end(); V.end(); P.end();

  // ══ THROUGH THE API LIBRARY, AGAINST THIS DATABASE ══
  // lib/vault/fileViewing.ts itself — prepare, allow, turn off, open — with its two connections wired to
  // real role-switched sessions here (the caller: `authenticated` + that person; the server: `service_role`
  // with nobody signed in) and a scripted bucket. Nothing is faked about WHO may do what.
  say('\n── through the API library and the real database: a spent or outdated reference cannot restore access ──');
  const api = await import(join(ROOT, 'lib/vault/fileViewing.ts'));
  const { createHash } = await import('node:crypto');
  const SCALAR = new Set(['turn_off_document_file_view', 'attest_document_file_view_confirmation', 'complete_document_file_view_allow', 'release_document_file_open']);
  const callDb = (head, fn, args) => new Promise((resolveCall) => {
    const named = Object.entries(args).map(([k, v]) => `${k} => ${v === null ? 'null' : typeof v === 'number' ? v : lit(v)}`).join(', ');
    const sql = `${head}\n\\echo <<R>>\n${SCALAR.has(fn) ? `select to_json(public.${fn}(${named}))` : `select coalesce(json_agg(t), '[]'::json) from public.${fn}(${named}) t`};`;
    const p = spawn('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-f', '-']);
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => {
      if (code !== 0) { const m = /ERROR:\s+([0-9A-Z]{5}):\s+(.*)/.exec(err); resolveCall({ data: null, error: { code: m ? m[1] : 'XX000', message: m ? m[2] : err.slice(0, 200) } }); return; }
      resolveCall({ data: JSON.parse(out.slice(out.indexOf('<<R>>') + 5).trim()), error: null });
    });
    p.stdin.end(sql);
  });
  const bucket = new Map();
  const BYTES = (seed) => { const b = new Uint8Array(1024); for (let i = 0; i < b.length; i++) b[i] = (i * 31 + seed) % 251; return b; };
  const apiCalls = [];
  /** How many advisory locks any session held at the moment the library read from storage. */
  const locksDuringRead = [];
  /** Verification only: something to do at the instant the library is about to ask for the completion. */
  let beforeCompletion = null;
  const apiDeps = (uid) => ({
    rpc: (fn, args) => { apiCalls.push(`caller:${fn}`); return callDb(`select set_config('app.uid', '${uid}', false);\nset role authenticated;`, fn, args); },
    serviceRpc: async (fn, args) => { if (fn === 'complete_document_file_view_allow' && beforeCompletion) { const hook = beforeCompletion; beforeCompletion = null; await hook(); } apiCalls.push(`server:${fn}`); return callDb(`select set_config('app.uid', '', false);\nset role service_role;`, fn, args); },
    openObject: async (path) => { locksDuringRead.push(q(`select count(*) from pg_locks where locktype = 'advisory'`)); const b = bucket.get(path); return b ? { declaredLength: b.byteLength, body: new Blob([b]).stream() } : null; },
    sha256Hex: async (bytes) => createHash('sha256').update(bytes).digest('hex'),
  });
  const bindingFor = (g) => { const b = bindingOf(g); return { estateId: b.estate, documentId: b.doc, granteeUserId: b.person, grantId: g, fileVersion: 1 }; };
  const body = async (res) => { const j = await res.json().catch(() => ({})); return `${res.status}:${j.result ?? j.error ?? '?'}`; };
  const apiPrepare = async (g) => { const res = await api.prepareDocumentFileView(apiDeps(OWNER), bindingFor(g)); const j = await res.json(); return res.status === 200 && j.result === 'ready' ? j.confirmationRef : `${res.status}:${j.result ?? j.error}`; };
  const apiAllow = async (ref, uid = OWNER) => body(await api.allowDocumentFileView(apiDeps(uid), ref));
  const apiTurnOff = async (g) => body(await api.turnOffDocumentFileView(apiDeps(OWNER), g));
  const apiOpen = async (uid, d) => { const res = await api.openDocumentFile(apiDeps(uid), d); if (res.status !== 200) return `${res.status}`; const got = new Uint8Array(await res.arrayBuffer()); return `200:${createHash('sha256').update(got).digest('hex')}`; };
  const fresh = (seed) => { reset(); putObject(vault(DOC1)); bucket.clear(); bucket.set(vault(DOC1), BYTES(seed)); apiCalls.length = 0; return createHash('sha256').update(BYTES(seed)).digest('hex'); };

  // positive control first: the whole legitimate path, through the library
  const dg1 = fresh(1);
  const pc = await apiPrepare(G_R1);
  check(isRef(pc) && await apiAllow(pc) === '200:allowed' && await apiOpen(RILEY, DOC1) === `200:${dg1}` && q(`select content_sha256 from public.document_file_view_approvals where grant_id = '${G_R1}' and ended_at is null`) === dg1,
    'positive control — prepare, Allow and Riley\'s open all succeed through the library; the approval carries the digest of the bytes the server read, and Riley receives exactly those bytes');
  check(apiCalls.join(',') === ['caller:begin_document_file_view_confirmation', 'server:attest_document_file_view_confirmation', 'caller:authorize_document_file_view_allow', 'server:complete_document_file_view_allow', 'caller:authorize_document_file_open', 'server:release_document_file_open'].join(','),
    '  …with each routine reached on the connection it belongs to (the database would have refused any other)');
  check(locksDuringRead.length === 3 && locksDuringRead.every((n) => n === '0'), `  …and every storage read (prepare, Allow, open) happened with NO estate lock held by anybody (${locksDuringRead.join(',')}) — the lock covers the database decisions only`);
  check(await apiPrepare(G_R1) === '200:already_allowed' && await apiAllow(pc) === '409:file_view_confirmation_invalid', '  …preparing again issues no reference, and the used reference is refused');

  // RUN 1 — a reference acknowledged as already_allowed cannot later restore access after Turn off
  fresh(2);
  const r1a = await apiPrepare(G_R1), r1b = await apiPrepare(G_R1);
  const run1 = [await apiAllow(r1b), await apiAllow(r1a), await apiOpen(RILEY, DOC1).then((v) => v.slice(0, 3)), await apiTurnOff(G_R1), await apiAllow(r1a), await apiOpen(RILEY, DOC1)];
  check(isRef(r1a) && isRef(r1b) && run1.join(' | ') === '200:allowed | 200:already_allowed | 200 | 200:turned_off | 409:file_view_confirmation_invalid | 404' && live(G_R1) === '0',
    `★ RUN 1 — a reference acknowledged as "already allowed", presented again after Turn off, does NOT restore access: ${run1.join(' | ')}; no live approval`);
  check(q(`select count(*) from public.document_file_view_approvals where grant_id = '${G_R1}'`) === '1' && q(`select count(*) from public.audit_logs where action = 'document.file_view_allowed' and target_id = '${DOC1}' and created_at >= (select min(created_at) from public.document_file_view_confirmations)`) === '1', '  …exactly one approval was ever recorded in this run, and exactly one "allowed" event');

  // RUN 2 — an outstanding confirmation from before Turn off cannot restore access; a fresh one can
  const dg3 = fresh(3);
  const r2old = await apiPrepare(G_R1), r2use = await apiPrepare(G_R1);
  const run2 = [await apiAllow(r2use), await apiTurnOff(G_R1), await apiAllow(r2old), await apiOpen(RILEY, DOC1)];
  const liveAfterOld = live(G_R1);
  const r2new = await apiPrepare(G_R1);
  const run2b = [await apiAllow(r2new), await apiOpen(RILEY, DOC1)];
  check(isRef(r2old) && isRef(r2use) && run2.join(' | ') === '200:allowed | 200:turned_off | 409:file_view_confirmation_invalid | 404' && liveAfterOld === '0',
    `★ RUN 2a — a confirmation left outstanding from before the Turn off does NOT restore access: ${run2.join(' | ')}; no live approval`);
  check(isRef(r2new) && r2new !== r2old && run2b.join(' | ') === `200:allowed | 200:${dg3}` && live(G_R1) === '1', `★ RUN 2b — a confirmation prepared AFTER the Turn off does: ${run2b.map((v) => v.slice(0, 11)).join(' | ')}; one live approval`);

  // RUN 3 — a confirmation that expires while waiting for the lock records no approval
  fresh(4);
  const run3Ref = await apiPrepare(G_R1);
  const allowedBefore3 = audits('document.file_view_allowed');
  must(psql(`update public.document_file_view_confirmations set expires_at = clock_timestamp() + interval '4 seconds' where id = '${run3Ref}';`), 'verification only: the reference is given four seconds to live');
  const H = await new Session().init();
  // The second connection takes the estate lock at the instant the library has passed the gate and read
  // the file, and is about to ask for the completion — so it is the COMPLETION that waits.
  beforeCompletion = async () => { await H.run('begin'); await H.run(`update public.access_grants set updated_at = now() where id = '${G_R1}'`); };
  let done3 = false; const pending3 = apiAllow(run3Ref).then((v) => { done3 = true; return v; });
  await sleep(6000);
  const waiting3 = !done3; const expired3 = q(`select expires_at <= clock_timestamp() from public.document_file_view_confirmations where id = '${run3Ref}'`) === 't';
  const reachedCompletion = apiCalls.includes('server:complete_document_file_view_allow');
  await H.run('commit'); const ans3 = await pending3; H.end();
  check(isRef(run3Ref) && waiting3 && expired3 && reachedCompletion && ans3 === '409:file_view_confirmation_invalid' && q(`select count(*) from public.document_file_view_approvals where grant_id = '${G_R1}'`) === '0' && audits('document.file_view_allowed') === allowedBefore3 && await apiOpen(RILEY, DOC1) === '404',
    `★ RUN 3 — the reference passed the gate, the file was read, the completion WAITED for the estate lock past the expiry, and on release it recorded nothing: ${ans3}; no approval row, no "allowed" event, Riley still refused`);

  // ══ the runbook's own SQL ══
  say('\n── the runbook: postcheck, rollback, and applying again ──');
  const POST_EXPECTED = '21|5|3|0|0|6|0|0|3|0|0|0|0|0|t|t';
  const postcheck = () => { const c = firstRow(runbookSql('postcheck-0072')).split('|'); c.splice(2, 1); return c.join('|'); };   // column 3 (documents not at version 1) depends on the fixture; asserted separately
  check(postcheck() === POST_EXPECTED, `the runbook postcheck answers as documented: ${postcheck()}`);
  check(firstRow(runbookSql('preflight-0072')).split('|')[1] === '21', 'the preflight reports 0072 as already applied (21)');
  const others = () => q(`select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc), ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname not in (${ROUTINES.map(lit).join(',')})`);
  const othersBefore = others(), docsBefore = q(`select count(*) from public.documents`), grantsBefore = q(`select md5(string_agg(g::text, ',' order by g.id)) from public.access_grants g`);
  must(psql(runbookSql('rollback-0072')), 'runbook rollback');
  check(q(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in (${ROUTINES.map(lit).join(',')})`) === '0'
     && q(`select count(*) from pg_trigger where not tgisinternal and tgname ~ 'file_view|documents_file_version'`) === '0'
     && q(`select to_regclass('public.document_file_view_approvals') is null and to_regclass('public.document_file_view_confirmations') is null and to_regclass('public.document_file_open_attempts') is null`) === 't'
     && q(`select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'documents' and column_name = 'file_version'`) === '0',
    'rollback removes all twenty-one routines, all five triggers, the three tables and the version column');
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
