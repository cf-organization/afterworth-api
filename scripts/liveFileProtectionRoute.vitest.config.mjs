// Runs ONE file, and only when scripts/verifyLiveFileProtection.mjs invokes it against the container it
// created. It is not part of `npm test` (the default include does not match `.dbtest.ts`).
import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['scripts/liveFileProtectionRoute.dbtest.ts'] } });
