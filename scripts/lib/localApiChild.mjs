/**
 * VERIFICATION ONLY. Serves the real API route modules in a CHILD process (so it can be killed), and
 * prints `READY <base url>` on stdout. Environment as for startLocalApi; AW_LOCAL_FAULT optional.
 */
import { startLocalApi } from './localApiServer.mjs';

const api = await startLocalApi({ root: process.env.AW_API_ROOT });
process.stdout.write(`READY ${api.base}\n`);
