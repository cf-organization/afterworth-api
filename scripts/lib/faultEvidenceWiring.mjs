/**
 * VERIFICATION ONLY. Wraps the REAL production wiring (lib/deathEvidence/wiring.ts) so the local API
 * process dies — exit 137, as if killed — the moment the route is about to call one named service
 * routine. `AW_LOCAL_FAULT=exit_before:<routine>`. Everything before that point is the real code path:
 * the real begin routine, the real Vault read, the real hash, the real write of the protected copy.
 * Loaded only through scripts/lib/localApiHooks.mjs, only when AW_LOCAL_FAULT is set.
 */
import * as real from '../../lib/deathEvidence/wiring.ts';

const [kind, routine] = (process.env.AW_LOCAL_FAULT ?? '').split(':');

export function productionEvidenceFileDeps(jwt) {
  const deps = real.productionEvidenceFileDeps(jwt);
  if (kind !== 'exit_before' || !routine) return deps;
  return {
    ...deps,
    serviceRpc: async (fn, args) => {
      if (fn === routine) {
        process.stderr.write(`FAULT: process exits before ${fn}\n`);
        process.exit(137);
      }
      return deps.serviceRpc(fn, args);
    },
  };
}
