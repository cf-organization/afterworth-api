/**
 * The shared harness for the 0079 local demonstrations (scripts/demoEvidenceRevisionLocal.mjs and
 * scripts/browserEvidenceLocal.mjs). VERIFICATION ONLY.
 *
 * Talks to ONE local Supabase stack started with the Supabase CLI in a scratch workdir whose project_id
 * starts with `aw-`, and only over loopback. It never prints an id, an address, a password, a token or a
 * TOTP secret: people get random example.test addresses and random passwords that stay in this process.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const die = (m) => { console.error(`✗ CANNOT VERIFY — ${m}`); process.exit(2); };
export const waitFor = async (pred, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await pred()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
export const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

// ── synthetic files ──────────────────────────────────────────────────────────────────────────────
/** A one-page PDF whose page reads `text` in large type. `marker`, if given, is drawn below it. */
export function pdf(text, marker = null) {
  const lines = [`BT /F1 24 Tf 72 720 Td (${text}) Tj ET`];
  if (marker) lines.push(`BT /F1 64 Tf 72 560 Td (${marker}) Tj ET`);
  const stream = lines.join('\n');
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let body = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, i) => { offs.push(body.length); body += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}
export const sha = (b) => createHash('sha256').update(b).digest('hex');
export const says = (buf, text) => Buffer.from(buf).toString('latin1').includes(text);

// ── TOTP (RFC 6238), computed in-process ────────────────────────────────────────────────────────────
const b32 = (s) => { const al = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '').toUpperCase()) bits += al.indexOf(c).toString(2).padStart(5, '0'); return Buffer.from(bits.match(/.{8}/g).map((x) => parseInt(x, 2))); };
export const totp = (secret, t = Date.now()) => {
  const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(Math.floor(t / 30000)));
  const h = createHmac('sha1', b32(secret)).update(ctr).digest(); const o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
};
export const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

export function openLocalStack(workdir) {
  if (!workdir) die('--supabase-workdir is required');
  const WORKDIR = resolve(workdir);
  const projectId = (readFileSync(join(WORKDIR, 'supabase/config.toml'), 'utf8').match(/^project_id\s*=\s*"([^"]+)"/m) ?? [])[1];
  if (!projectId || !projectId.startsWith('aw-')) die(`project_id must start with "aw-" (got ${projectId ?? 'none'}) — this harness only rebuilds its own scratch stack`);
  const status = JSON.parse(spawnSync('supabase', ['status', '-o', 'json', '--workdir', WORKDIR], { encoding: 'utf8' }).stdout || '{}');
  const API = status.API_URL;
  if (!API || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(API)) die(`API_URL is not loopback: ${API}`);
  const ANON = status.ANON_KEY, SERVICE = status.SERVICE_ROLE_KEY;
  if (!ANON || !SERVICE) die('local keys unavailable from supabase status');
  const DB = `supabase_db_${projectId}`;

  const psql = ['exec', '-i', DB, 'psql', '-U', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-tA', '-f', '-'];
  const sql = (s, what = 'sql') => {
    const r = spawnSync('docker', psql, { input: s, encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.status !== 0) die(`${what}: ${(r.stderr || '').split('\n').slice(0, 4).join(' ')}`);
    return r.stdout.trim();
  };
  /** Runs SQL and returns {ok, out, err} instead of dying — for statements that are SUPPOSED to fail. */
  const sqlTry = (s) => {
    const r = spawnSync('docker', psql, { input: s, encoding: 'utf8', maxBuffer: 64 << 20 });
    return { ok: r.status === 0, out: (r.stdout || '').trim(), err: r.stderr || '', error: ((r.stderr || '').match(/ERROR:\s+(\S+)/) ?? [])[1] ?? null };
  };
  /** A psql session held open in the background (for lock-ordering races). */
  const sqlAsync = (s) => new Promise((ok) => {
    const p = spawn('docker', psql);
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => ok({ code, out: out.trim(), err }));
    p.stdin.end(s);
  });

  const authFetch = async (path, { token = ANON, body, method = 'POST' } = {}) => {
    const r = await fetch(`${API}/auth/v1${path}`, { method, headers: { apikey: ANON, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };
  /** A real GoTrue user. `credentials` (address + password) stay in this process; never print them. */
  async function person(label) {
    const email = `${label}.${randomBytes(4).toString('hex')}@example.test`;
    const password = randomBytes(18).toString('base64url');
    const made = await authFetch('/admin/users', { token: SERVICE, body: { email, password, email_confirm: true } });
    if (made.status !== 200) die(`create ${label}: ${made.status}`);
    const s = await authFetch('/token?grant_type=password', { body: { email, password } });
    if (s.status !== 200) die(`sign in ${label}: ${s.status}`);
    return { id: made.json.id, token: s.json.access_token, label, credentials: { email, password } };
  }
  /** Enrols and verifies a TOTP factor; returns an aal2 session. The secret is kept for later sign-ins. */
  async function stepUp(p) {
    const f = await authFetch('/factors', { token: p.token, body: { factor_type: 'totp', friendly_name: 'synthetic' } });
    if (f.status !== 200) die(`enrol TOTP: ${f.status}`);
    const secret = f.json.totp.secret;                                    // never printed, never written
    const c = await authFetch(`/factors/${f.json.id}/challenge`, { token: p.token, body: {} });
    const v = await authFetch(`/factors/${f.json.id}/verify`, { token: p.token, body: { challenge_id: c.json.id, code: totp(secret) } });
    if (v.status !== 200) die(`verify TOTP: ${v.status}`);
    return { ...p, token: v.json.access_token, aal1: p.token, totpSecret: secret };
  }
  const rpc = async (p, fn, args) => {
    const r = await fetch(`${API}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: ANON, Authorization: `Bearer ${p.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
    const j = await r.json().catch(() => null);
    return r.ok ? { ok: true, data: j } : { ok: false, code: j?.code, message: j?.message };
  };
  const putObject = async (token, bucket, name, bytes, upsert = false) => (await fetch(`${API}/storage/v1/object/${bucket}/${name}`, { method: 'POST', headers: { apikey: ANON, Authorization: `Bearer ${token}`, 'Content-Type': 'application/pdf', 'x-upsert': String(upsert) }, body: bytes })).status;
  const getObject = async (token, bucket, name) => { const r = await fetch(`${API}/storage/v1/object/${bucket}/${name}`, { headers: { apikey: ANON, Authorization: `Bearer ${token}` } }); return { status: r.status, bytes: Buffer.from(await r.arrayBuffer()) }; };
  const removeObject = async (bucket, name) => (await fetch(`${API}/storage/v1/object/${bucket}`, { method: 'DELETE', headers: { apikey: ANON, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: [name] }) })).status;

  /**
   * Rebuilds the database from zero: reset → client default privileges revoked (a hosted project's tables
   * carry the bootstrap's explicit grants only, and 0063 pins that fingerprint) → Model C bootstrap →
   * db/migrations 0061… up to (not including) `holdFrom` → the platform's `documents` bucket.
   */
  async function buildFromZero({ holdFrom = 79, control = () => undefined } = {}) {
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
    for (const f of migs.filter((m) => +m.slice(0, 4) < holdFrom)) sql(readFileSync(join(ROOT, 'db/migrations', f), 'utf8'), `migration ${f}`);
    sql(`insert into storage.buckets (id, name, public) values ('documents', 'documents', false) on conflict (id) do nothing;`, 'documents bucket');
    await new Promise((r) => setTimeout(r, 1500)); // PostgREST schema cache reload
    return { phases: phases.length, applied: migs.filter((m) => +m.slice(0, 4) < holdFrom).map((m) => m.slice(0, 4)), mig79: join(ROOT, 'db/migrations', MIG79) };
  }
  const reloadSchema = async () => { sql(`notify pgrst, 'reload schema';`); await new Promise((r) => setTimeout(r, 1500)); };

  return { WORKDIR, projectId, API, ANON, SERVICE, DB, sql, sqlTry, sqlAsync, authFetch, person, stepUp, rpc, putObject, getObject, removeObject, buildFromZero, reloadSchema };
}
