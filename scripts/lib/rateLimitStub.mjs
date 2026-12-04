/** VERIFICATION ONLY — see localApiHooks.mjs. Allows every call and records the bucket asked for. */
export const bucketsAsked = [];
globalThis.__awBucketsAsked = bucketsAsked;
export async function enforce(_req, bucket) {
  bucketsAsked.push(bucket);
  return null;
}
