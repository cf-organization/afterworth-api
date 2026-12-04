/**
 * The nonprod migration stack, in a container this process creates and destroys.
 *
 * Model C: the platform shim (test infrastructure, never production), the bootstrap phases (through
 * 0060), then db/migrations 0061+ in number order, plus any extra migration files supplied (e.g. 0074
 * from an unmerged PR). `upTo` stops before a given number, so a caller can snapshot the catalog and then
 * apply the migration under test itself.
 *
 * Verification-only and NOT evidence of anything: auth.uid() reads a session setting; the admin gate's
 * freshness legs (auth.jwt, aal2_is_current) are stubbed AFTER the migrations (0064 replaces the latter);
 * the shim gains the platform columns the migrations read (auth.users.raw_user_meta_data, storage
 * metadata).
 *
 * ★ NO REMOTE TARGET IS EXPRESSIBLE. It talks only to the container it named, through `docker exec`.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

export const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;
const num = (p) => Number(basename(p).slice(0, 4));

export function startStack({ root, name, pgImage = 'postgres:17', extra = [], upTo = Infinity, keep = false }) {
  const BOOT = join(root, 'db/bootstrap');
  const container = `${name}-${process.pid}`;
  const cleanup = () => { if (!keep) spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore' }); };
  const fail = (m) => { const e = new Error(m); e.cannotVerify = true; throw e; };

  const psql = (sql) => spawnSync('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-tA', '-f', '-'],
    { input: sql, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const must = (sql, what) => { const r = psql(sql); if (r.status !== 0) fail(`${what}: ${(r.stderr || '').split('\n').slice(0, 6).join(' ')}`); return r.stdout.trim(); };
  /** One statement as a signed-in person; the value, or 'ERR:<message>'. */
  const asUser = (uid, sql) => {
    const r = psql(`select set_config('app.uid', ${lit(uid)}, false);\nset role authenticated;\n${sql}`);
    if (r.status !== 0) return `ERR:${(r.stderr.match(/ERROR:\s+(.*)/) ?? [, r.stderr])[1].trim()}`;
    return r.stdout.trim().split('\n').slice(1).join('\n').trim();
  };

  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) fail('Docker is unavailable');
  cleanup();
  if (spawnSync('docker', ['run', '-d', '--name', container, '-e', 'POSTGRES_PASSWORD=verify', pgImage], { encoding: 'utf8' }).status !== 0) fail('docker run failed');
  let ready = false;
  for (let i = 0; i < 90 && !ready; i++) { ready = spawnSync('docker', ['exec', container, 'pg_isready', '-U', 'postgres'], { stdio: 'ignore' }).status === 0; if (!ready) spawnSync('sleep', ['1']); }
  if (!ready) fail('postgres never became ready');
  spawnSync('sleep', ['2']);

  must(readFileSync(join(BOOT, 'testing/PLATFORM_SHIM_NOT_PRODUCTION.sql'), 'utf8'), 'platform shim');
  const phases = readdirSync(BOOT).filter((f) => /^\d+_.*\.sql$/.test(f)).sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]));
  if (phases.length === 0) fail('no bootstrap phases — an empty build proves nothing');
  for (const f of phases) must(readFileSync(join(BOOT, f), 'utf8'), `bootstrap ${f}`);
  must(`
    create or replace function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('app.uid', true), '')::uuid $fn$;
    create or replace function auth.jwt() returns jsonb language sql stable as $fn$ select jsonb_build_object('iat', extract(epoch from now())::bigint, 'aal', 'aal2') $fn$;
    -- 0061's new-user trigger reads the platform's auth.users.raw_user_meta_data, which the shim omits.
    alter table auth.users add column if not exists raw_user_meta_data jsonb;
    alter table storage.objects add column if not exists metadata jsonb, add column if not exists created_at timestamptz default now();
    -- The platform's buckets carry a public flag (0079 creates a private bucket and checks it).
    alter table storage.buckets add column if not exists public boolean default false;
    create unique index if not exists verify_objects_name on storage.objects (bucket_id, name);
    insert into storage.buckets (id, name) values ('documents', 'documents') on conflict do nothing;`, 'verification overrides');

  const all = readdirSync(join(root, 'db/migrations')).filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) >= 61)
    .map((f) => join(root, 'db/migrations', f)).concat(extra).sort((a, b) => num(a) - num(b));
  const applied = all.filter((m) => num(m) < upTo);
  for (const m of applied) must(readFileSync(m, 'utf8'), `migration ${basename(m)}`);
  // ★ AFTER the migrations: 0064 replaces aal2_is_current, so a stub applied earlier is overwritten.
  must(`create or replace function public.aal2_is_current() returns boolean language sql stable as $fn$ select true $fn$;`, 'admin freshness stub');

  return {
    container, psql, must, asUser, cleanup,
    phases: phases.length,
    applied: applied.map((m) => basename(m).slice(0, 4)),
    pending: all.filter((m) => num(m) >= upTo),
  };
}
