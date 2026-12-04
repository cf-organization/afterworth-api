/**
 * Module hooks for serving the API's TypeScript route modules under plain Node (type stripping).
 *
 *   · `./x.js` written in a .ts module resolves to `./x.ts` when that file exists (the repo's convention).
 *   · `lib/rateLimit.js` resolves to a pass-through stub. The real limiter needs Upstash, which has no local
 *     equivalent here; rate limiting is not what the local demonstration exercises, and the stub records
 *     every bucket name it is asked for so the caller can show the real route asked for the real bucket.
 *
 * VERIFICATION ONLY. Never loaded by the deployed API.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const STUB = new URL('./rateLimitStub.mjs', import.meta.url).href;
const FAULT = new URL('./faultEvidenceWiring.mjs', import.meta.url).href;

export async function resolve(specifier, context, next) {
  if (context.parentURL?.startsWith('file:') && (specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js')) {
    const target = new URL(specifier, context.parentURL);
    if (target.pathname.endsWith('/lib/rateLimit.js')) return { url: STUB, shortCircuit: true };
    // Fault injection for the interruption demonstration: the route's wiring is wrapped so the process
    // DIES at a named step. Only when AW_LOCAL_FAULT is set (scripts/lib/localApiChild.mjs).
    if (process.env.AW_LOCAL_FAULT && target.pathname.endsWith('/lib/deathEvidence/wiring.js') && !context.parentURL.endsWith('/faultEvidenceWiring.mjs')) {
      return { url: FAULT, shortCircuit: true };
    }
    const ts = fileURLToPath(target).replace(/\.js$/, '.ts');
    if (existsSync(ts)) return { url: pathToFileURL(ts).href, shortCircuit: true };
  }
  return next(specifier, context);
}
