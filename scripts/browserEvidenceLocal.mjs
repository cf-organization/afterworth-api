/**
 * VERIFICATION ONLY — drives the REAL admin console (afterworth-admin, `next dev`) in system Chrome against
 * ONE disposable local Supabase stack and the real afterworth-api route modules served locally. Synthetic
 * people and files only; nothing hosted is touched (every browser request is asserted to be loopback).
 *
 *   node --experimental-transform-types --no-warnings --import ./scripts/lib/registerLocalApiHooks.mjs \
 *     scripts/browserEvidenceLocal.mjs --supabase-workdir <dir> --admin-root <afterworth-admin checkout> \
 *     --playwright <dir containing node_modules/playwright-core> --shots <dir> [--headed]
 *
 * ★ CREDENTIAL SCREENS. The login form is filled PASSWORD FIRST, never screenshotted, never enumerated, and
 * left before any evidence is taken. Screenshots are of single evidence items and the PDF frame only, never
 * the whole page (the case page can name the request's initiator). No address, password, token or TOTP
 * secret is printed or written.
 */
import { spawn } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { argv } from 'node:process';
import { ROOT, die, lit, openLocalStack, pdf, sha, says, totp, waitFor } from './lib/evidenceLocalStack.mjs';
import { startLocalApi } from './lib/localApiServer.mjs';

const arg = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : null);
const ADMIN_ROOT = arg('--admin-root') && resolve(arg('--admin-root'));
const PW = arg('--playwright') && resolve(arg('--playwright'));
const SHOTS = arg('--shots') && resolve(arg('--shots'));
if (!ADMIN_ROOT || !PW || !SHOTS) die('--admin-root, --playwright and --shots are required');
mkdirSync(SHOTS, { recursive: true });
const { chromium } = createRequire(join(PW, 'package.json'))('playwright-core');

const stack = openLocalStack(arg('--supabase-workdir'));
const { API, ANON, SERVICE, sql, person, stepUp, rpc, putObject } = stack;

let failed = 0, passed = 0;
const browserSaw = [], httpProved = [];
const check = (ok, kind, label, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${kind.padEnd(9)} ${label}${detail ? ` — ${detail}` : ''}`);
  if (ok) passed += 1; else failed += 1;
  (kind === 'BROWSER' ? browserSaw : httpProved).push(`${ok ? 'ok' : 'FAIL'} ${label}`);
};
const control = (ok, label, detail = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} [control] ${label}${detail ? ` — ${detail}` : ''}`); if (!ok) die(`positive control failed: ${label} ${detail}`); };

// ── synthetic files with large, distinct visible markers ─────────────────────────────────────────────
const MARK_A = 'MARKER A-7Q3', MARK_B = 'MARKER B-4K9';
const A = pdf('SYNTHETIC EVIDENCE - file A (test fixture)', MARK_A);
const B = pdf('SYNTHETIC EVIDENCE - file B (test fixture)', MARK_B);
const L = pdf('SYNTHETIC LEGACY - sent before 0079');
control(says(A, MARK_A) && !says(A, MARK_B) && says(B, MARK_B) && !says(B, MARK_A), 'each file carries its own marker and not the other');

// ── stack: built to 0078, a legacy receipt written by the old routine, then 0079 ────────────────────────
console.log('BUILD');
const built = await stack.buildFromZero({ holdFrom: 79, control });
const owner = await person('owner'), exec = await person('executor');
let revA = await person('reviewera'), revB = await person('reviewerb');
const E = '0e000000-0000-4000-8000-0000000000b1';
const DOC = '0e000000-0000-4000-8000-0000000000c1', LDOC = '0e000000-0000-4000-8000-0000000000c2';
const vp = (id, s = '') => `estates/${E}/vault/${id}${s}.pdf`;
sql(`insert into public.estates (id, owner_id, name) values ('${E}', '${owner.id}', 'Browser demo estate (synthetic)');
     insert into public.admins (user_id) values ('${revA.id}'), ('${revB.id}') on conflict do nothing;
     insert into public.document_type (value, display_name) values ('legal', 'Legal') on conflict do nothing;
     insert into public.document_sensitivity (value, display_name) values ('sealed', 'Sealed') on conflict do nothing;
     insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${E}', '${exec.id}', 'executor', 'active', '${owner.id}');
     update public.profiles set full_name = 'Synthetic Executor' where id = '${exec.id}';`, 'fixture');
for (const [id, bytes, title] of [[DOC, A, 'Synthetic certificate'], [LDOC, L, 'Synthetic legacy letter']]) {
  control(await putObject(owner.token, 'documents', vp(id), bytes) === 200, `owner uploads ${title}`);
  sql(`insert into public.documents (id, estate_id, owner_id, doc_type, title, storage_path, mime_type, size_bytes)
       values ('${id}', '${E}', '${owner.id}', 'legal', ${lit(title)}, ${lit(vp(id))}, 'application/pdf', ${bytes.length});`, title);
}
const c = await rpc(exec, 'initiate_death_verification_case', { p_estate: E });
control(c.ok, 'request opened by the executor');
const CASE = c.data;
const legacy = await rpc(exec, 'attach_death_verification_evidence', { p_case: CASE, p_document: LDOC });
control(legacy.ok, 'a legacy (pre-0079) receipt written by the old routine');
sql(readFileSync(built.mig79, 'utf8'), '0079');
await stack.reloadSchema();
revA = await stepUp(revA); revB = await stepUp(revB);

process.env.SUPABASE_URL = API; process.env.SUPABASE_PUBLISHABLE_KEY = ANON; process.env.SUPABASE_SECRET_KEY = SERVICE;
const api = await startLocalApi({ root: ROOT });
const submit = async (v) => {
  const r = await fetch(`${api.base}/api/vault/grants/submit_death_evidence`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${exec.token}` }, body: JSON.stringify({ caseId: CASE, documentId: DOC, fileVersion: v }) });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const sA = await submit(1);
control(sA.status === 201, 'the executor submits revision 1 (file A) through the real route');
const EA = sA.json.evidenceId;

// ── the real admin console, pointed at this stack only ──────────────────────────────────────────────
const PORT = 3974;
const next = spawn('npx', ['next', 'dev', '-H', '127.0.0.1', '-p', String(PORT)], {
  cwd: ADMIN_ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: API, NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON, AFTERWORTH_API_URL: api.base, NEXT_TELEMETRY_DISABLED: '1' },
});
let nextLog = ''; next.stdout.on('data', (d) => { nextLog += d; }); next.stderr.on('data', (d) => { nextLog += d; });
const CONSOLE = `http://127.0.0.1:${PORT}`;
const stopAll = async (browser) => { try { await browser?.close(); } catch { /* closed */ } try { process.kill(-next.pid, 'SIGTERM'); } catch { /* gone */ } await api.close(); };
control(await waitFor(async () => { try { return (await fetch(`${CONSOLE}/login`)).status === 200; } catch { return false; } }, 120000), 'the admin console (next dev) is serving on loopback');

const browser = await chromium.launch({ channel: 'chrome', headless: !argv.includes('--headed') });
try {
  const foreign = new Set();
  /** Signs in on the REAL login page: password first, then the address, then TOTP. No capture of any kind here. */
  async function signIn(p) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 1600 } });
    const page = await ctx.newPage();
    // Loopback only. Browser-internal schemes (blob:, data:, about:, the built-in PDF viewer) never leave the machine.
    page.on('request', (r) => { const u = new URL(r.url()); if (['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol) && !['127.0.0.1', 'localhost'].includes(u.hostname)) foreign.add(`${u.protocol}//${u.host}`); });
    await page.goto(`${CONSOLE}/login`);
    await page.getByPlaceholder('Password').fill(p.credentials.password);
    await page.getByPlaceholder('Email').fill(p.credentials.email);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByPlaceholder('6-digit code').waitFor({ timeout: 30000 });
    // A fresh 30-second window: never reuse the code the API-side step-up already spent.
    const win = () => Math.floor(Date.now() / 30000);
    const startedIn = win();
    control(await waitFor(async () => win() !== startedIn && Date.now() % 30000 > 1500, 32000), 'a fresh TOTP window');
    await page.getByPlaceholder('6-digit code').fill(totp(p.totpSecret));
    await page.getByRole('button', { name: 'Verify' }).click();
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 30000 });
    return { ctx, page };
  }
  const item = (page, text) => page.locator('li[data-testid="evidence-item"]').filter({ hasText: text });
  /** Opens a receipt's file in the browser; returns the bytes the BFF delivered and a screenshot of the frame. */
  async function openIn(page, li, shot) {
    const resp = page.waitForResponse((r) => r.url().endsWith('/api/death-evidence-file') && r.request().method() === 'POST', { timeout: 30000 });
    await li.getByRole('button', { name: /^Open submitted file/ }).click();
    const r = await resp;
    const bytes = Buffer.from(await r.body());
    await li.getByTestId('evidence-opened').waitFor({ timeout: 15000 });
    const frame = li.locator('iframe');
    await frame.waitFor();
    await page.waitForTimeout(2500); // let the PDF viewer paint
    await frame.screenshot({ path: join(SHOTS, shot) });
    return { status: r.status(), bytes };
  }
  const v1 = 'Submitted file: version 1', v2 = 'Submitted file: version 2';

  // ══ reviewer A: open A, read its marker, accept ═══════════════════════════════════════════════════
  console.log('\nREVIEWER A — open A, accept');
  const a = await signIn(revA);
  await a.page.goto(`${CONSOLE}/cases/${CASE}`);
  const liA = item(a.page, v1);
  await liA.waitFor({ timeout: 60000 });
  check(await liA.getByRole('button', { name: 'Record as accepted' }).isDisabled(), 'BROWSER', 'before opening, A\'s accept is disabled', await liA.getByTestId('accept-reason').textContent());
  const oA1 = await openIn(a.page, liA, '1-reviewerA-opens-A.png');
  check(oA1.status === 200 && says(oA1.bytes, MARK_A) && !says(oA1.bytes, MARK_B) && sha(oA1.bytes) === sha(A), 'BROWSER', `the bytes delivered to the browser for A's receipt carry ${MARK_A}`);
  await liA.getByRole('button', { name: 'Record as accepted' }).click();
  await waitFor(async () => (await item(a.page, v1).textContent()).includes('reviewed_accepted'), 15000);
  check((await item(a.page, v1).textContent()).includes('reviewed_accepted'), 'BROWSER', 'A\'s receipt shows reviewed_accepted after reviewer A records it');
  check(sql(`select review_status || '|' || (reviewed_by = '${revA.id}') from public.death_verification_evidence where id = '${EA}';`) === 'reviewed_accepted|true', 'DB', 'the database records A accepted by reviewer A');

  // ══ the owner replaces the Vault file with B; the executor submits B ═════════════════════════════════
  console.log('\nREPLACE WITH B, SUBMIT B');
  control(await putObject(owner.token, 'documents', vp(DOC, '-b'), B) === 200, 'the owner uploads B');
  const rep = await rpc(owner, 'replace_vault_document', { p_doc_id: DOC, p_new_storage_path: vp(DOC, '-b') });
  control(rep.ok && sql(`select file_version from public.documents where id = '${DOC}';`) === '2', 'the Vault document is now revision 2 (B)');
  const sB = await submit(2);
  check(sB.status === 201 && sB.json?.result === 'recorded', 'HTTP', 'the executor submits revision 2 (B): a new receipt');
  const EB = sB.json.evidenceId;

  // ══ back to A's receipt, then B's ════════════════════════════════════════════════════════════════
  console.log('\nREVIEWER A — A again, then B');
  await a.page.reload();
  const liA2 = item(a.page, v1), liB = item(a.page, v2);
  await liB.waitFor({ timeout: 60000 });
  check((await liA2.textContent()).includes('reviewed_accepted'), 'BROWSER', 'A\'s receipt still shows its decision after B arrived');
  await liA2.screenshot({ path: join(SHOTS, '2a-reviewerA-A-item-after-B.png') });
  const oA2 = await openIn(a.page, liA2, '2-reviewerA-reopens-A-after-B.png');
  check(oA2.status === 200 && says(oA2.bytes, MARK_A) && !says(oA2.bytes, MARK_B), 'BROWSER', `A's receipt, opened AFTER the replacement, still delivers ${MARK_A} — never B`);
  const tB = await liB.textContent();
  check(tB.includes('received') && !tB.includes('reviewed_') && !tB.includes('Note:'), 'BROWSER', 'B\'s receipt shows "received" — no decision, no note carried over from A');
  check(await liB.getByRole('button', { name: 'Record as accepted' }).isDisabled() && (await liB.getByTestId('accept-reason').textContent()) === 'Open the submitted file before accepting it.', 'BROWSER', 'B\'s accept is disabled until B itself is opened — A\'s acceptance confers nothing');
  await liB.screenshot({ path: join(SHOTS, '3-reviewerA-B-item-before-open.png') });
  const oB = await openIn(a.page, liB, '4-reviewerA-opens-B.png');
  check(oB.status === 200 && says(oB.bytes, MARK_B) && !says(oB.bytes, MARK_A) && sha(oB.bytes) === sha(B), 'BROWSER', `B's receipt delivers ${MARK_B}`);
  check(await liB.getByRole('button', { name: 'Record as accepted' }).isEnabled(), 'BROWSER', 'after opening B, reviewer A may now decide B (B is left undecided here)');
  check(sql(`select review_status || '|' || (reviewed_by is null) || '|' || (reviewed_at is null) from public.death_verification_evidence where id = '${EB}';`) === 'received|true|true', 'DB', 'the database: B received, no reviewer, no review time');
  const liL = item(a.page, 'Sent before files were kept');
  check(await liL.count() === 1 && await liL.getByRole('button', { name: /^Open submitted file/ }).count() === 0 && await liL.getByRole('button', { name: 'Record as accepted' }).isDisabled(), 'BROWSER', 'the legacy receipt is shown as unbound: no Open button, accept disabled with its reason');
  await liL.screenshot({ path: join(SHOTS, '5-legacy-item.png') });

  // ══ reviewer B cannot accept on reviewer A's open ═══════════════════════════════════════════════════
  console.log('\nREVIEWER B');
  const b = await signIn(revB);
  await b.page.goto(`${CONSOLE}/cases/${CASE}`);
  const liBb = item(b.page, v2);
  await liBb.waitFor({ timeout: 60000 });
  check(await liBb.getByRole('button', { name: 'Record as accepted' }).isDisabled(), 'BROWSER', 'reviewer B sees B\'s accept DISABLED although reviewer A opened B and it verified', await liBb.getByTestId('accept-reason').textContent());
  await liBb.screenshot({ path: join(SHOTS, '6-reviewerB-B-item.png') });
  const direct = await rpc(revB, 'admin_review_death_evidence', { p_evidence: EB, p_outcome: 'reviewed_accepted', p_note: 'synthetic' });
  check(!direct.ok && direct.message === 'evidence_file_not_verified', 'HTTP', 'and the server refuses reviewer B\'s accept if sent directly', direct.message);

  check(foreign.size === 0, 'BROWSER', 'every request the browser made went to loopback (nothing hosted)', [...foreign].join(', '));
} finally {
  await stopAll(browser);
}
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} checks passed, ${failed} failed (screenshots in the --shots directory)`);
process.exit(failed === 0 ? 0 : 1);
