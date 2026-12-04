#!/usr/bin/env node
/**
 * 0079 · Two REAL connections send the same evidence to the same request at the same time.
 *
 * The SQL suite runs in one session, so it can prove what a repeat returns but not what two
 * concurrent transactions do. This script holds one transaction open mid-attach, starts a second,
 * and observes the second WAITING on the first before letting either finish.
 *
 * Scenarios (each on a fresh document, so counts cannot leak between them):
 *   1. race, first commits   → ONE receipt, ONE event, attributed to the first sender; the second
 *                              sender gets the same id.
 *   2. race, first rolls back → the second sender's receipt is created (nothing is lost).
 *   3. refused caller during an in-flight send → refused at once with the generic refusal; never
 *                              waits, never sees the id.
 *   4. LEGACY CONTROL: the pre-0079 routine with no identity index. The same race MUST produce two
 *                              receipts. If it does not, this script cannot detect the defect and
 *                              its other results mean nothing. The 0079 routine and index are put
 *                              back afterwards and re-checked.
 *
 * ★ IT FAILS LOUDLY WHEN IT CANNOT CHECK. No --database-url, or a non-local host, exits 2.
 *
 * Usage: node scripts/verifyEvidenceAttachConcurrency.mjs --database-url postgres://…@127.0.0.1:PORT/db
 *   The database must already carry the SQL suite schema (preamble + bundles), e.g. a container left
 *   up by `node scripts/verifySqlAuthorization.mjs --keep`. NEVER a hosted database.
 */
import { spawn, execFileSync } from 'node:child_process';

const i = process.argv.indexOf('--database-url');
const URL_ = i > 0 ? process.argv[i + 1] : null;
if (!URL_) {
  console.error('✗ CANNOT VERIFY — pass --database-url for a disposable local database.');
  process.exit(2);
}
const host = new URL(URL_).hostname;
if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
  console.error(`✗ REFUSING — ${host} is not a local database. This script creates users and rows.`);
  process.exit(2);
}

/** One psql connection, driven statement by statement. Each call resolves with that statement's output. */
class Session {
  constructor(name) {
    this.name = name;
    this.p = spawn('psql', [URL_, '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=0'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.out = '';
    this.err = '';
    this.p.stdout.on('data', (d) => { this.out += d; this.pump(); });
    this.p.stderr.on('data', (d) => { this.err += d; });
    this.waiters = [];
    this.seq = 0;
  }
  pump() {
    for (const w of [...this.waiters]) {
      const at = this.out.indexOf(w.marker);
      if (at >= 0) {
        const text = this.out.slice(0, at).trim();
        this.out = this.out.slice(at + w.marker.length);
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve(text);
      }
    }
  }
  run(sql) {
    const marker = `__END_${this.name}_${++this.seq}__`;
    return new Promise((resolve) => {
      this.waiters.push({ marker, resolve });
      this.p.stdin.write(`${sql}\n\\echo ${marker}\n`);
    });
  }
  async close() {
    this.p.stdin.end('\\q\n');
    await new Promise((r) => this.p.on('close', r));
  }
}

const admin = new Session('admin');
const q = (sql) => admin.run(sql);
const fails = [];
const check = (ok, label, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) fails.push(label);
};

/** A caller-scoped attempt that returns the id or 'ERR:<message>', usable inside an open transaction. */
await q(`
create schema if not exists conc;
grant usage on schema conc to authenticated;
create or replace function conc.try_attach(p_case uuid, p_doc uuid) returns text
 language plpgsql as $$
begin
  return public.attach_death_verification_evidence(p_case, p_doc)::text;
exception when others then
  return 'ERR:' || SQLERRM;
end $$;
grant execute on function conc.try_attach(uuid, uuid) to authenticated;`);

// Fixture: an estate with an owner, two active designees, a beneficiary, and an OPEN request opened
// through the real routine.
// ★ A DO BLOCK, NOT `select set_config(...)`: a select prints its value, which shifts every later
// result by one line (the first run of this script failed its own fixture control for exactly that).
const asCaller = (uid) => `do $$ begin perform set_config('request.jwt.claim.sub', '${uid}', true); end $$; set local role authenticated;`;

const users = [];
for (let k = 0; k < 4; k++) users.push(await q('insert into auth.users default values returning id;'));
const [OWNER, EXEC_A, EXEC_B, BENE] = users;
const ESTATE = await q(`insert into public.estates (owner_id, name) values ('${OWNER}', 'Concurrency estate') returning id;`);
await q(`
insert into public.estate_memberships (estate_id, user_id, role, status) values
  ('${ESTATE}', '${OWNER}', 'primary_user', 'approved'),
  ('${ESTATE}', '${BENE}',  'beneficiary',  'approved');
insert into public.estate_designations (estate_id, user_id, designation_type, status) values
  ('${ESTATE}', '${EXEC_A}', 'executor', 'active'),
  ('${ESTATE}', '${EXEC_B}', 'trustee',  'active');`);
const CASE = await q(`
begin;
${asCaller(EXEC_A)}
select public.initiate_death_verification_case('${ESTATE}');
commit;`);
const newDoc = (t) => q(`insert into public.documents (estate_id, title) values ('${ESTATE}', '${t}') returning id;`);
check(/^[0-9a-f-]{36}$/.test(CASE), 'fixture: an open request created through initiate_death_verification_case', CASE.slice(0, 80));

const waitingOn = async (pid) => {
  for (let k = 0; k < 50; k++) {
    const w = await q(`select coalesce(wait_event_type, '') from pg_stat_activity where pid = ${pid};`);
    if (w === 'Lock') return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};
const countRows = (doc) => q(`select count(*) from public.death_verification_evidence where case_id = '${CASE}' and document_id = '${doc}';`);
const countEvents = (doc) => q(`select count(*) from public.audit_logs where action = 'death_case.evidence_attached' and metadata->>'document_id' = '${doc}' and metadata->>'case_id' = '${CASE}';`);

async function race({ doc, firstEnds }) {
  const A = new Session('A');
  const B = new Session('B');
  await A.run(`begin; ${asCaller(EXEC_A)}`);
  const aNow = await A.run('select now();');
  const aId = await A.run(`select conc.try_attach('${CASE}', '${doc}');`);
  const bPid = await B.run('select pg_backend_pid();');
  await B.run(`begin; ${asCaller(EXEC_B)}`);
  const bPending = B.run(`select conc.try_attach('${CASE}', '${doc}');`);
  const bWaited = await waitingOn(bPid);
  await A.run(firstEnds === 'commit' ? 'commit;' : 'rollback;');
  const bId = await bPending;
  await B.run('commit;');
  await A.close();
  await B.close();
  return { aId, bId, bWaited, aNow };
}

// ── 1 · race, first commits ─────────────────────────────────────────────────────────────────────
console.log('1 · two executors send the same document at once; the first commits');
{
  const doc = await newDoc('Concurrency doc 1');
  const r = await race({ doc, firstEnds: 'commit' });
  check(r.bWaited, 'the second connection was observed WAITING on the first (a real race, not a sequence)');
  check(/^[0-9a-f-]{36}$/.test(r.aId) && r.bId === r.aId, 'both callers got the SAME receipt id', `${r.aId.slice(0, 8)} / ${r.bId.slice(0, 8)}`);
  check((await countRows(doc)) === '1', 'exactly one receipt');
  check((await countEvents(doc)) === '1', 'exactly one attachment event');
  const attr = await q(`select submitted_by = '${EXEC_A}' and submitted_at = '${r.aNow}'::timestamptz and review_status = 'received' from public.death_verification_evidence where id = '${r.aId}';`);
  check(attr === 't', 'the receipt keeps the FIRST sender, their time and review state');
  const actor = await q(`select actor_id = '${EXEC_A}' from public.audit_logs where action = 'death_case.evidence_attached' and target_id = '${r.aId}';`);
  check(actor === 't', 'the one event is attributed to the first sender');
}

// ── 2 · race, first rolls back ─────────────────────────────────────────────────────────────────
console.log('2 · the same race, but the first sender rolls back');
{
  const doc = await newDoc('Concurrency doc 2');
  const r = await race({ doc, firstEnds: 'rollback' });
  check(r.bWaited, 'the second connection was observed WAITING on the first');
  check(/^[0-9a-f-]{36}$/.test(r.bId) && r.bId !== r.aId, 'the second sender got its OWN receipt (nothing lost)');
  check((await countRows(doc)) === '1' && (await countEvents(doc)) === '1', 'one receipt, one event');
  const attr = await q(`select submitted_by = '${EXEC_B}' from public.death_verification_evidence where id = '${r.bId}';`);
  check(attr === 't', 'attributed to the sender whose insert took effect');
}

// ── 3 · refused caller during an in-flight send ─────────────────────────────────────────────────
console.log('3 · CONTROL: a beneficiary sends the same document while an executor’s send is in flight');
{
  const doc = await newDoc('Concurrency doc 3');
  const A = new Session('A3');
  const C = new Session('C3');
  await A.run(`begin; ${asCaller(EXEC_A)}`);
  const aId = await A.run(`select conc.try_attach('${CASE}', '${doc}');`);
  await C.run(`begin; ${asCaller(BENE)}`);
  const t0 = Date.now();
  const cRes = await C.run(`select conc.try_attach('${CASE}', '${doc}');`);
  const ms = Date.now() - t0;
  await C.run('rollback;');
  await A.run('commit;');
  check(cRes === 'ERR:not_authorized', 'refused with the generic refusal', cRes);
  check(!cRes.includes(aId), 'the refusal does not carry the receipt id');
  check(ms < 2000, 'refused at once, without waiting on the in-flight send', `${ms} ms`);
  check((await countRows(doc)) === '1' && (await countEvents(doc)) === '1', 'still one receipt, one event');
  await A.close();
  await C.close();
}

// ── 4 · legacy control ──────────────────────────────────────────────────────────────────────────
console.log('4 · LEGACY CONTROL: the pre-0079 routine with no identity index must produce a duplicate');
{
  const src = execFileSync('git', ['show', 'origin/main:db/functions/death_verification.sql'], { encoding: 'utf8' });
  const start = src.indexOf('create or replace function public.attach_death_verification_evidence');
  const end = src.indexOf('$function$;', start) + '$function$;'.length;
  const legacy = src.slice(start, end);
  check(start >= 0 && !legacy.includes('on conflict'), 'legacy routine read from origin/main, and it has no ON CONFLICT');
  const current = await q(`select pg_get_functiondef('public.attach_death_verification_evidence(uuid, uuid)'::regprocedure);`);
  await q(`drop index public.death_verification_evidence_case_document_key;\n${legacy}`);
  const doc = await newDoc('Concurrency doc 4');
  const r = await race({ doc, firstEnds: 'commit' });
  const rows = await countRows(doc);
  check(!r.bWaited && rows === '2' && (await countEvents(doc)) === '2',
    'legacy: the second connection did NOT wait, and the race recorded TWO receipts and two events (the defect is detectable)',
    `waited=${r.bWaited} rows=${rows}`);
  // Restore 0079: the duplicate pair must go first (this is a disposable database), then index + routine.
  await q(`delete from public.death_verification_evidence where case_id = '${CASE}' and document_id = '${doc}';
create unique index if not exists death_verification_evidence_case_document_key on public.death_verification_evidence (case_id, document_id);
${current};`);
  const back = await q('select public.death_evidence_attach_contract();');
  check(back === 'one_receipt_per_request_document', 'the 0079 routine and index are restored', back);
}

// Run every check twice? No: each scenario consumes its document. Determinism is shown by re-running
// the whole script, which builds a new estate each time.
await admin.close();
console.log(fails.length === 0 ? '\n✓ concurrency: all checks passed' : `\n✗ concurrency: ${fails.length} check(s) failed`);
process.exit(fails.length === 0 ? 0 : 1);
