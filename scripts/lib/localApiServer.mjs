/**
 * Serves the REAL API route modules on 127.0.0.1 for a local demonstration:
 *   POST /api/vault/grants/:action   → api/vault/grants/[action].ts
 *   POST /api/claims/:action         → api/claims/[action].ts
 *
 * Run under Node with type stripping and `--import scripts/lib/registerLocalApiHooks.mjs`.
 * The environment must already point SUPABASE_URL at a LOOPBACK Supabase; anything else is refused.
 * VERIFICATION ONLY.
 */
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

export async function startLocalApi({ root, port = 0 }) {
  const url = new URL(process.env.SUPABASE_URL ?? 'http://invalid');
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error(`refused: SUPABASE_URL is not loopback (${url.hostname})`);
  const grants = await import(pathToFileURL(join(root, 'api/vault/grants/[action].ts')).href);
  const claims = await import(pathToFileURL(join(root, 'api/claims/[action].ts')).href);
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const full = `http://127.0.0.1${req.url}`;
      const request = new Request(full, { method: req.method, headers: req.headers, body: req.method === 'GET' ? undefined : Buffer.concat(chunks) });
      const path = new URL(full).pathname;
      const handler = path.startsWith('/api/vault/grants/') ? grants : path.startsWith('/api/claims/') ? claims : null;
      const response = handler ? await handler.POST(request) : new Response('{"error":"not_found"}', { status: 404 });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'local_server_error', detail: String(e?.message ?? e).slice(0, 200) }));
    }
  });
  await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((ok) => server.close(ok)) };
}
