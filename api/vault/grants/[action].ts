/**
 * POST /api/vault/grants/[action]   where action ∈ {create, create_asset, revoke, approve, list, list_asset, update_asset, update_document,
 *                                                    file_view_state, prepare_file_view, allow_file_view, turn_off_file_view, open_file,
 *                                                    prepare_after_release_file_view, confirm_after_release_file_view,
 *                                                    withdraw_after_release_file_view}
 *
 * ONE serverless function serving all four document-grant routes — consolidated to fit the
 * Vercel Hobby 12-function-per-deployment cap (matches the access-requests/[action].ts
 * pattern already in prod). The public URLs are UNCHANGED
 * (/api/vault/grants/{create,revoke,approve,list}); only the packaging is a single dynamic
 * route, so the iOS caller (LiveDocumentGrantService) needs NO change. Each mutating action
 * is a thin wrapper over its owner-gated SECURITY DEFINER RPC; `list` is a plain RLS-scoped
 * select. The RPCs/RLS are the security boundary; this forwards the caller's JWT
 * (auth.uid() = the caller) and passes the RPC's status + message through. See
 * db/functions/ + docs/live-data-migration.md Appendix A.2.
 *
 * Bodies:
 *   create      { estateId, granteeUserId, granteeRole, documentId, visibilityTier,
 *                 releaseCondition, professionalType?, requiresStepUp? }   -> { grant }
 *   create_asset{ estateId, granteeUserId, granteeRole, category, visibilityTier,
 *                 releaseCondition, professionalType?, requiresStepUp? }   -> { grant }  (category-scoped)
 *   revoke      { grantId }                                               -> { grant }
 *   approve     { grantId }                                               -> { grant }
 *   list        { estateId, documentId }                                  -> { grants: [] }  (RLS-scoped, doc grants, active)
 *   list_asset  { estateId, granteeUserId }                               -> { grants: [] }  (RLS-scoped, category grants, active)
 *   update_asset    { grantId, visibilityTier }                          -> { grant }  (in-place tier edit, category)
 *   update_document { grantId, visibilityTier }                          -> { grant }  (in-place tier edit, document)
 *   file_view_state    { documentId }                                    -> { estateId, documentId, fileVersion, grants: [{ grantId, granteeUserId, eligible, allowed,
 *                                                                          afterRelease: { eligible, instructed, withdrawable } }] }  (owner)
 *   prepare_file_view  { estateId, documentId, granteeUserId, grantId, fileVersion } -> { result: "ready", confirmationRef, expiresAt, fileVersion } | { result: "already_allowed", fileVersion }
 *                      (owner; BEFORE the dialog: the server reads and digests the file; 409 file_view_binding_changed | file_view_file_changed | file_view_not_eligible)
 *   allow_file_view    { confirmationRef } -> { result }  (owner; 409 file_view_confirmation_invalid | file_view_content_changed | file_view_binding_changed | file_view_file_changed | file_view_not_eligible)
 *   turn_off_file_view { grantId }                                       -> { result }  (owner)
 *   open_file          { documentId }                                    -> the file's bytes, or 404 file_not_available (no reason given)
 *   prepare_after_release_file_view { estateId, documentId, granteeUserId, grantId, fileVersion }
 *                      -> { result: "ready", confirmationRef, expiresAt, fileVersion } | { result: "already_instructed", fileVersion }
 *                      (owner; 409 file_view_binding_changed | file_view_file_changed | after_release_not_eligible | after_release_not_living)
 *   confirm_after_release_file_view { confirmationRef } -> { result: "instructed" | "already_instructed" }
 *                      (owner; 409 as allow_file_view, with after_release_not_eligible | after_release_not_living)
 *   withdraw_after_release_file_view { grantId } -> { result: "withdrawn" | "not_instructed" }  (owner; 409 after_release_released | file_view_binding_changed)
 * Errors (RPC SQLSTATE -> HTTP, message passed through): 42501->403, 23505->409, P0001->400,
 *   else 502. 401 auth, 400 bad body, 404 unknown action, 405 method.
 */

import { enforce } from "../../../lib/rateLimit.js";
import { verifyJwt, getAuthedSupabaseClient, AuthError } from "../../../lib/auth.js";
import { createClient } from "@supabase/supabase-js";
import type { PostgrestError } from "@supabase/supabase-js";
import { type GrantRow, toGrantWire, grantRpcErrorResponse } from "../../../lib/grants.js";
import {
  ATTESTING_ROUTINES, type FileViewingDeps, allowDocumentFileView, openDocumentFile, prepareDocumentFileView,
  readFileViewState, turnOffDocumentFileView,
  confirmAfterReleaseFileView, prepareAfterReleaseFileView, withdrawAfterReleaseFileView,
} from "../../../lib/vault/fileViewing.js";
import { submitDeathEvidence } from "../../../lib/deathEvidence/evidenceFiles.js";
import { productionEvidenceFileDeps } from "../../../lib/deathEvidence/wiring.js";

const DOCUMENTS_BUCKET = "documents";

/**
 * The real collaborators for lib/vault/fileViewing.ts. Every decision about WHO runs AS THE CALLER
 * (their JWT). The service credential is used for exactly two things: reading the one stored object
 * a routine has just authorized, and calling the three attesting routines (a digest, a release) that
 * a signed-in client has no privilege to execute. Those routines read who the person is from a row
 * that person's own session created; nothing here tells the database who the caller is.
 */
function fileViewingDeps(jwt: string): FileViewingDeps {
  const authed = getAuthedSupabaseClient(jwt);
  return {
    rpc: async (fn, args, opts) => {
      // `countRows`: the database's own row count comes back beside the rows, so a list the gateway
      // capped (200, the first N rows) can be told from a complete one.
      const { data, error, count } = opts?.countRows ? await authed.rpc(fn, args, { count: "exact" }) : await authed.rpc(fn, args);
      return { data, error: error ? { code: error.code, message: error.message } : null, count: count ?? null };
    },
    serviceRpc: async (fn, args) => {
      // A closed list, enforced here as well as by the type: the server connection never calls anything else.
      if (!(ATTESTING_ROUTINES as readonly string[]).includes(fn)) return { data: null, error: { code: "42501", message: "not_an_attesting_routine" } };
      const supabaseUrl = process.env.SUPABASE_URL;
      const serviceKey = process.env.SUPABASE_SECRET_KEY;
      if (!supabaseUrl || !serviceKey) {
        console.error("vault file viewing: SUPABASE_URL / SUPABASE_SECRET_KEY not configured");
        return { data: null, error: { code: "config", message: "not_configured" } };
      }
      const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
      const { data, error } = await admin.rpc(fn, args);
      return { data, error: error ? { code: error.code, message: error.message } : null };
    },
    openObject: async (path, signal) => {
      const supabaseUrl = process.env.SUPABASE_URL;
      const serviceKey = process.env.SUPABASE_SECRET_KEY;
      if (!supabaseUrl || !serviceKey) {
        console.error("vault file viewing: SUPABASE_URL / SUPABASE_SECRET_KEY not configured");
        return null;
      }
      // A STREAMED read (not the SDK's buffered download), so lib/vault/fileViewing.ts can stop the
      // transfer the moment it exceeds the ceiling, and on its time limit. Same object endpoint and
      // same service credential the SDK would use; the path is the one a routine just authorized.
      const url = `${supabaseUrl.replace(/\/+$/, "")}/storage/v1/object/${DOCUMENTS_BUCKET}/${path.split("/").map(encodeURIComponent).join("/")}`;
      const res = await fetch(url, {
        method: "GET", signal, redirect: "error", cache: "no-store",
        headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey },
      });
      if (!res.ok || res.body == null) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      const declared = res.headers.get("content-length");
      return {
        declaredLength: declared != null && /^[0-9]+$/.test(declared) ? Number(declared) : null,
        body: res.body as ReadableStream<Uint8Array>,
      };
    },
    sha256Hex: async (bytes) => {
      const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    },
    log: (message) => console.error(message),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS = new Set([
  "create", "create_asset", "revoke", "approve", "list", "list_asset", "update_asset", "update_document",
  // Vault file viewing (migration 0072). They live in this function because the deployment is at the
  // Hobby 12-function ceiling; all five are thin calls into lib/vault/fileViewing.ts.
  "file_view_state", "prepare_file_view", "allow_file_view", "turn_off_file_view", "open_file",
  // The owner's advance instruction (migration 0078), in the same function for the same reason.
  "prepare_after_release_file_view", "confirm_after_release_file_view", "withdraw_after_release_file_view",
  // Death-verification evidence (migration 0079): a representative sends ONE revision of a Vault file.
  // Here for the same ceiling reason; a thin call into lib/deathEvidence/evidenceFiles.ts.
  "submit_death_evidence",
]);
const ROLES = new Set(["beneficiary", "professional_delegate"]);
const TIERS = new Set([
  "hidden", "range_only", "category_summary", "limited_detail", "full_detail",
]);
// B2b: the asset-disclosure category grants (category-scoped, no document_id). Mirrors the list
// create_asset_grant itself accepts; that routine enforces ownership and the write-time ceiling.
// `estate_inventory` ("What the estate holds") was missing here while the routine and the app both
// had it, so the route refused every inventory grant before the database was asked.
// test/vaultGrantsCreateAssetRoute.test.ts pins this list against the routine's own.
const ASSET_CATEGORIES = new Set([
  "account_balances", "institution_names", "total_asset_value", "linked_account_details",
  "estate_inventory",
]);
const GRANT_COLUMNS =
  "id, estate_id, grantee_user_id, grantee_role, professional_type, document_id, " +
  "category, visibility_tier, release_condition, requires_step_up, status, " +
  "granted_by_user_id, created_at, updated_at, revoked_at, revoked_by_user_id, " +
  "approved_at, approved_by_user_id";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
function errorResponse(status: number, code: string): Response {
  return jsonResponse(status, { error: code });
}
function authErrorResponse(err: AuthError): Response {
  switch (err.kind) {
    case "missing": return errorResponse(401, "missing_token");
    case "malformed": return errorResponse(401, "malformed_token");
    case "expired": return errorResponse(401, "expired_token");
    case "invalid": return errorResponse(401, "invalid_token");
  }
}

// Resolve the {action} segment from the request URL (robust to absolute URL or bare path,
// query strings, and trailing slashes).
function actionFromUrl(rawUrl: string): string {
  let path = rawUrl;
  try {
    path = new URL(rawUrl).pathname;
  } catch {
    /* rawUrl may already be a path */
  }
  path = path.replace(/[?#].*$/, "").replace(/\/+$/, "");
  return path.slice(path.lastIndexOf("/") + 1);
}

// Shape a single-row grant RPC result (data/error) into the wire response: error -> mapped
// HTTP (or 502), success -> { grant: GrantWire }. Identical behavior to the former
// create/revoke/approve endpoints.
function grantRpcResult(
  data: unknown,
  error: PostgrestError | null,
  fn: string,
): Response {
  if (error) {
    const mapped = grantRpcErrorResponse(error.code, error.message);
    if (mapped) {
      console.error(`${fn} raised:`, error.code, error.message);
      return mapped;
    }
    console.error("Supabase RPC error (unmapped):", error);
    return errorResponse(502, "upstream_error");
  }
  if (!Array.isArray(data) || data.length === 0) {
    console.error(`${fn} returned unexpected shape:`, data);
    return errorResponse(502, "upstream_unexpected_shape");
  }
  return jsonResponse(200, { grant: toGrantWire(data[0] as GrantRow) });
}

export async function POST(req: Request): Promise<Response> {
  if (req.method !== "POST") {
    return errorResponse(405, "method_not_allowed");
  }

  const action = actionFromUrl(req.url);
  if (!ACTIONS.has(action)) {
    return errorResponse(404, "not_found");
  }

  let user;
  try {
    user = await verifyJwt(req);
  } catch (err) {
    if (err instanceof AuthError) return authErrorResponse(err);
    console.error("Unexpected auth error:", err);
    return errorResponse(502, "auth_upstream_error");
  }

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return errorResponse(400, "invalid_request");
  }
  if (raw === null || typeof raw !== "object") {
    return errorResponse(400, "invalid_request");
  }
  const o = raw as Record<string, unknown>;

  const rateLimitResponse = await enforce(req, `vault_grants_${action}`);
  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  // ----- Death-verification evidence (0079); see lib/deathEvidence/evidenceFiles.ts. -----
  if (action === "submit_death_evidence") {
    //   { caseId, documentId, fileVersion } -> 201 { result: "recorded", evidenceId, fileVersion }
    //                                        | 200 { result: "existing", evidenceId, fileVersion }
    //                                        | 409 { error: case_not_open | doc_not_in_estate | evidence_file_changed | ... }
    //   The revision is REQUIRED: the send names the bytes, it never takes "whatever is there now".
    const caseId = typeof o.caseId === "string" ? o.caseId.trim().toLowerCase() : "";
    const documentId = typeof o.documentId === "string" ? o.documentId.trim().toLowerCase() : "";
    const fileVersion = typeof o.fileVersion === "number" && Number.isInteger(o.fileVersion) && o.fileVersion >= 1 ? o.fileVersion : null;
    if (!UUID_RE.test(caseId) || !UUID_RE.test(documentId) || fileVersion === null) return errorResponse(400, "invalid_request");
    return submitDeathEvidence(productionEvidenceFileDeps(user.jwt), { caseId, documentId, fileVersion });
  }

  // ----- Vault file viewing (0072). Each is decided by its routine; see lib/vault/fileViewing.ts. -----
  if (action === "open_file") {
    //   { documentId } -> the file's bytes, or 404 file_not_available with no reason.
    const documentId = typeof o.documentId === "string" ? o.documentId.trim() : "";
    if (!UUID_RE.test(documentId)) return errorResponse(400, "invalid_request");
    return openDocumentFile(fileViewingDeps(user.jwt), documentId);
  }
  if (action === "file_view_state") {
    //   { documentId } -> { estateId, documentId, fileVersion, grants: [{ grantId, granteeUserId, eligible, allowed }] }   (owner only)
    const documentId = typeof o.documentId === "string" ? o.documentId.trim() : "";
    if (!UUID_RE.test(documentId)) return errorResponse(400, "invalid_request");
    const state = await readFileViewState(fileViewingDeps(user.jwt), documentId);
    return state instanceof Response ? state : jsonResponse(200, state);
  }
  if (action === "prepare_file_view") {
    //   { estateId, documentId, granteeUserId, grantId, fileVersion } -> { result: "ready", confirmationRef, expiresAt, fileVersion }
    //   BEFORE the owner is shown the dialog. ALL FIVE are required; none is defaulted or looked up here.
    const id = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : "");
    const estateId = id(o.estateId), documentId = id(o.documentId), granteeUserId = id(o.granteeUserId), grantId = id(o.grantId);
    const fileVersion = typeof o.fileVersion === "number" && Number.isInteger(o.fileVersion) && o.fileVersion >= 1 ? o.fileVersion : null;
    if (![estateId, documentId, granteeUserId, grantId].every((v) => UUID_RE.test(v)) || fileVersion === null) return errorResponse(400, "invalid_request");
    return prepareDocumentFileView(fileViewingDeps(user.jwt), { estateId, documentId, granteeUserId, grantId, fileVersion });
  }
  if (action === "allow_file_view") {
    //   { confirmationRef } -> { result: "allowed" | "already_allowed" }
    //   The reference names everything; the request carries nothing else that could disagree with it.
    const confirmationRef = typeof o.confirmationRef === "string" ? o.confirmationRef.trim().toLowerCase() : "";
    if (!UUID_RE.test(confirmationRef)) return errorResponse(400, "invalid_request");
    return allowDocumentFileView(fileViewingDeps(user.jwt), confirmationRef);
  }
  if (action === "prepare_after_release_file_view") {
    //   { estateId, documentId, granteeUserId, grantId, fileVersion } -> { result: "ready", confirmationRef, expiresAt, fileVersion }
    //   BEFORE the owner's dialog, exactly like prepare_file_view. ALL FIVE are required.
    const id = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : "");
    const estateId = id(o.estateId), documentId = id(o.documentId), granteeUserId = id(o.granteeUserId), grantId = id(o.grantId);
    const fileVersion = typeof o.fileVersion === "number" && Number.isInteger(o.fileVersion) && o.fileVersion >= 1 ? o.fileVersion : null;
    if (![estateId, documentId, granteeUserId, grantId].every((v) => UUID_RE.test(v)) || fileVersion === null) return errorResponse(400, "invalid_request");
    return prepareAfterReleaseFileView(fileViewingDeps(user.jwt), { estateId, documentId, granteeUserId, grantId, fileVersion });
  }
  if (action === "confirm_after_release_file_view") {
    //   { confirmationRef } -> { result: "instructed" | "already_instructed" }
    const confirmationRef = typeof o.confirmationRef === "string" ? o.confirmationRef.trim().toLowerCase() : "";
    if (!UUID_RE.test(confirmationRef)) return errorResponse(400, "invalid_request");
    return confirmAfterReleaseFileView(fileViewingDeps(user.jwt), confirmationRef);
  }
  if (action === "withdraw_after_release_file_view") {
    //   { grantId } -> { result: "withdrawn" | "not_instructed" }   (409 after_release_released)
    const grantId = typeof o.grantId === "string" ? o.grantId.trim() : "";
    if (!UUID_RE.test(grantId)) return errorResponse(400, "invalid_request");
    return withdrawAfterReleaseFileView(fileViewingDeps(user.jwt), grantId);
  }
  if (action === "turn_off_file_view") {
    //   { grantId } -> { result: "turned_off" | "already_off" }
    const grantId = typeof o.grantId === "string" ? o.grantId.trim() : "";
    if (!UUID_RE.test(grantId)) return errorResponse(400, "invalid_request");
    return turnOffDocumentFileView(fileViewingDeps(user.jwt), grantId);
  }

  const supabase = getAuthedSupabaseClient(user.jwt);

  // ----- list: plain RLS-scoped select (owner sees all; grantee sees own), active only -----
  if (action === "list") {
    const estateId = typeof o.estateId === "string" ? o.estateId.trim() : "";
    const documentId = typeof o.documentId === "string" ? o.documentId.trim() : "";
    if (![estateId, documentId].every((v) => UUID_RE.test(v))) {
      return errorResponse(400, "invalid_request");
    }

    const { data, error } = await supabase
      .from("access_grants")
      .select(GRANT_COLUMNS)
      .eq("estate_id", estateId)
      .eq("document_id", documentId)
      .eq("status", "active")
      .order("created_at", { ascending: false });

    if (error) {
      console.error("access_grants list error:", error);
      return errorResponse(502, "upstream_error");
    }
    // supabase-js can't infer a row type from a non-literal select string, so it widens to
    // GenericStringError[]; cast through unknown to the real row shape.
    const grants = ((data ?? []) as unknown as GrantRow[]).map(toGrantWire);
    return jsonResponse(200, { grants });
  }

  // ----- list_asset: RLS-scoped select of a grantee's ACTIVE category (asset) grants -----
  //   { estateId, granteeUserId } -> { grants: [] }. The asset counterpart of `list`: category
  //   grants have document_id NULL (never a document row), so this filters document_id IS NULL
  //   rather than by a documentId. Same RLS boundary as `list` and curl-proven on the live table:
  //   the owner sees the grantee's grants; a grantee sees only their own; a non-owner non-grantee
  //   member (e.g. a professional_delegate) sees NONE — the policy keys on ownership/grantee, not
  //   estate membership. Returns ALL asset categories; the iOS first cut manages account_balances
  //   only (the tier that gates the beneficiary asset view).
  if (action === "list_asset") {
    const estateId = typeof o.estateId === "string" ? o.estateId.trim() : "";
    const granteeUserId = typeof o.granteeUserId === "string" ? o.granteeUserId.trim() : "";
    if (![estateId, granteeUserId].every((v) => UUID_RE.test(v))) {
      return errorResponse(400, "invalid_request");
    }

    const { data, error } = await supabase
      .from("access_grants")
      .select(GRANT_COLUMNS)
      .eq("estate_id", estateId)
      .eq("grantee_user_id", granteeUserId)
      .is("document_id", null)
      .eq("status", "active")
      .order("created_at", { ascending: false });

    if (error) {
      console.error("access_grants list_asset error:", error);
      return errorResponse(502, "upstream_error");
    }
    const grants = ((data ?? []) as unknown as GrantRow[]).map(toGrantWire);
    return jsonResponse(200, { grants });
  }

  // ----- create: owner-gated, ceiling-enforced RPC -----
  if (action === "create") {
    const estateId = typeof o.estateId === "string" ? o.estateId.trim() : "";
    const granteeUserId = typeof o.granteeUserId === "string" ? o.granteeUserId.trim() : "";
    const documentId = typeof o.documentId === "string" ? o.documentId.trim() : "";
    const granteeRole = typeof o.granteeRole === "string" ? o.granteeRole : "";
    const visibilityTier = typeof o.visibilityTier === "string" ? o.visibilityTier : "";
    const releaseCondition = typeof o.releaseCondition === "string" ? o.releaseCondition : "";
    if (![estateId, granteeUserId, documentId].every((v) => UUID_RE.test(v))) {
      return errorResponse(400, "invalid_request");
    }
    if (!ROLES.has(granteeRole)) return errorResponse(400, "invalid_request");
    if (!TIERS.has(visibilityTier)) return errorResponse(400, "invalid_request");
    if (releaseCondition.length === 0) return errorResponse(400, "invalid_request");
    const professionalType = typeof o.professionalType === "string" ? o.professionalType : null;
    const requiresStepUp = typeof o.requiresStepUp === "boolean" ? o.requiresStepUp : false;

    const { data, error } = await supabase.rpc("create_document_grant", {
      p_estate_id: estateId,
      p_grantee_user_id: granteeUserId,
      p_grantee_role: granteeRole,
      p_document_id: documentId,
      p_visibility_tier: visibilityTier,
      p_release_condition: releaseCondition,
      p_professional_type: professionalType,
      p_requires_step_up: requiresStepUp,
    });
    return grantRpcResult(data, error, "create_document_grant");
  }

  // ----- create_asset: owner-gated, WRITE-TIME-ceiling-enforced asset-category grant (B2b) -----
  if (action === "create_asset") {
    const estateId = typeof o.estateId === "string" ? o.estateId.trim() : "";
    const granteeUserId = typeof o.granteeUserId === "string" ? o.granteeUserId.trim() : "";
    const category = typeof o.category === "string" ? o.category : "";
    const granteeRole = typeof o.granteeRole === "string" ? o.granteeRole : "";
    const visibilityTier = typeof o.visibilityTier === "string" ? o.visibilityTier : "";
    const releaseCondition = typeof o.releaseCondition === "string" ? o.releaseCondition : "";
    if (![estateId, granteeUserId].every((v) => UUID_RE.test(v))) {
      return errorResponse(400, "invalid_request");
    }
    if (!ASSET_CATEGORIES.has(category)) return errorResponse(400, "invalid_request");
    if (!ROLES.has(granteeRole)) return errorResponse(400, "invalid_request");
    if (!TIERS.has(visibilityTier)) return errorResponse(400, "invalid_request");
    if (releaseCondition.length === 0) return errorResponse(400, "invalid_request");
    const professionalType = typeof o.professionalType === "string" ? o.professionalType : null;
    const requiresStepUp = typeof o.requiresStepUp === "boolean" ? o.requiresStepUp : false;

    const { data, error } = await supabase.rpc("create_asset_grant", {
      p_estate_id: estateId,
      p_grantee_user_id: granteeUserId,
      p_grantee_role: granteeRole,
      p_category: category,
      p_visibility_tier: visibilityTier,
      p_release_condition: releaseCondition,
      p_professional_type: professionalType,
      p_requires_step_up: requiresStepUp,
    });
    return grantRpcResult(data, error, "create_asset_grant");
  }

  // ----- revoke: owner-gated RPC -----
  if (action === "revoke") {
    const grantId = typeof o.grantId === "string" ? o.grantId.trim() : "";
    if (!UUID_RE.test(grantId)) return errorResponse(400, "invalid_request");

    const { data, error } = await supabase.rpc("revoke_document_grant", {
      p_grant_id: grantId,
    });
    return grantRpcResult(data, error, "revoke_document_grant");
  }

  // ----- update_asset / update_document: in-place tier edit (replaces revoke+recreate) -----
  //   { grantId, visibilityTier } -> { grant }. Both re-enforce the ceiling on the NEW tier:
  //   update_asset_grant explicitly (asset_category_grantable — the trigger skips category grants);
  //   update_document_grant via the enforce_grant_ceiling trigger (BEFORE UPDATE). TIERS is validated
  //   here because the document trigger doesn't police the tier value.
  if (action === "update_asset" || action === "update_document") {
    const grantId = typeof o.grantId === "string" ? o.grantId.trim() : "";
    const visibilityTier = typeof o.visibilityTier === "string" ? o.visibilityTier : "";
    if (!UUID_RE.test(grantId)) return errorResponse(400, "invalid_request");
    if (!TIERS.has(visibilityTier)) return errorResponse(400, "invalid_request");

    const fn = action === "update_asset" ? "update_asset_grant" : "update_document_grant";
    const { data, error } = await supabase.rpc(fn, {
      p_grant_id: grantId,
      p_visibility_tier: visibilityTier,
    });
    return grantRpcResult(data, error, fn);
  }

  // ----- approve: owner-gated RPC (activates after_owner_approval grants) -----
  const grantId = typeof o.grantId === "string" ? o.grantId.trim() : "";
  if (!UUID_RE.test(grantId)) return errorResponse(400, "invalid_request");

  const { data, error } = await supabase.rpc("approve_document_grant", {
    p_grant_id: grantId,
  });
  return grantRpcResult(data, error, "approve_document_grant");
}
