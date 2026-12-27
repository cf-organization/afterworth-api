/**
 * THE VAULT'S FIELD-MASKING RULE — which tier the caller holds on one document row, and whether that
 * tier shows the real title.
 *
 * Moved here, unchanged, from api/vault/documents.ts so that it can be executed outside the route:
 * scripts/verifyDeathEvidenceRead.mjs runs THIS code against a real database and holds
 * `public.vault_document_disclosure` (migration 0074) to its answers, so the two cannot drift.
 *
 * It decides FIELDS only. Which rows the caller receives at all is RLS (`documents_read`), not this.
 *
 * No imports, on purpose: it must stay loadable by a plain script.
 */

/** One of the caller's own active grants in the estate (RLS scopes the read to grantee = caller). */
export interface CallerGrantRow {
  document_id: string | null;
  category: string | null;
  visibility_tier: string;
}

/**
 * The tier for one row: the caller's own upload -> full_detail; else the per-document grant -> the
 * 'estate_documents' category grant -> masked-by-default ('hidden'). A document grant always wins
 * over the category grant, whichever is higher.
 */
export function effectiveTierResolver(
  grants: readonly CallerGrantRow[],
  callerId: string,
): (row: { id: string; owner_id: string }) => string {
  const perDocTier = new Map<string, string>();
  let categoryDocTier: string | null = null;
  for (const g of grants) {
    if (g.document_id) {
      perDocTier.set(g.document_id, g.visibility_tier);
    } else if (g.category === "estate_documents") {
      categoryDocTier = g.visibility_tier;
    }
  }
  return (row) => {
    if (row.owner_id && row.owner_id.toLowerCase() === callerId) {
      return "full_detail";
    }
    return perDocTier.get(row.id) ?? categoryDocTier ?? "hidden";
  };
}

/** Below full_detail the Vault withholds the real title (and the file name and subtype). */
export function showsRealTitle(tier: string): boolean {
  return tier === "full_detail";
}
