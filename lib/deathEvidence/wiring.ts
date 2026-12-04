/**
 * Production wiring for lib/deathEvidence/evidenceFiles.ts — the one place the credentials, buckets and
 * storage endpoints are bound. Used by `api/vault/grants/[action].ts` (submit_death_evidence) and
 * `api/claims/[action].ts` (view_death_evidence).
 *
 * The service credential is used for exactly two things: the ATTESTING routines (a closed list,
 * enforced here as well as by the type) and object reads/writes of paths a caller-run routine named.
 */
import { createClient } from "@supabase/supabase-js";
import { getAuthedSupabaseClient } from "../auth.js";
import { EVIDENCE_ATTESTING_ROUTINES, EVIDENCE_BUCKET, type EvidenceFileDeps } from "./evidenceFiles.js";
import type { StoredObjectStream } from "../vault/fileViewing.js";

const DOCUMENTS_BUCKET = "documents";

function config(): { url: string; key: string } | null {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) {
    console.error("death evidence files: SUPABASE_URL / SUPABASE_SECRET_KEY not configured");
    return null;
  }
  return { url: url.replace(/\/+$/, ""), key };
}

const objectUrl = (base: string, bucket: string, name: string): string =>
  `${base}/storage/v1/object/${bucket}/${name.split("/").map(encodeURIComponent).join("/")}`;

async function openStream(bucket: string, name: string, signal: AbortSignal): Promise<StoredObjectStream | null> {
  const c = config();
  if (!c) return null;
  const res = await fetch(objectUrl(c.url, bucket, name), {
    method: "GET", signal, redirect: "error", cache: "no-store",
    headers: { Authorization: `Bearer ${c.key}`, apikey: c.key },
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
}

export function productionEvidenceFileDeps(jwt: string): EvidenceFileDeps {
  const authed = getAuthedSupabaseClient(jwt);
  return {
    rpc: async (fn, args) => {
      const { data, error } = await authed.rpc(fn, args);
      return { data, error: error ? { code: error.code, message: error.message } : null };
    },
    serviceRpc: async (fn, args) => {
      if (!(EVIDENCE_ATTESTING_ROUTINES as readonly string[]).includes(fn)) {
        return { data: null, error: { code: "42501", message: "not_an_attesting_routine" } };
      }
      const c = config();
      if (!c) return { data: null, error: { code: "config", message: "not_configured" } };
      const admin = createClient(c.url, c.key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
      const { data, error } = await admin.rpc(fn, args);
      return { data, error: error ? { code: error.code, message: error.message } : null };
    },
    openVaultObject: (path, signal) => openStream(DOCUMENTS_BUCKET, path, signal),
    openEvidenceObject: (name, signal) => openStream(EVIDENCE_BUCKET, name, signal),
    putEvidenceObject: async (name, bytes, mimeType) => {
      const c = config();
      if (!c) return false;
      // x-upsert false: an existing object is never overwritten; the name is a database-generated id.
      const res = await fetch(objectUrl(c.url, EVIDENCE_BUCKET, name), {
        method: "POST", redirect: "error", cache: "no-store",
        headers: { Authorization: `Bearer ${c.key}`, apikey: c.key, "Content-Type": mimeType, "x-upsert": "false" },
        body: bytes as BodyInit,
      });
      await res.body?.cancel().catch(() => undefined);
      return res.ok;
    },
    removeEvidenceObject: async (name) => {
      const c = config();
      if (!c) return false;
      const res = await fetch(`${c.url}/storage/v1/object/${EVIDENCE_BUCKET}`, {
        method: "DELETE", redirect: "error", cache: "no-store",
        headers: { Authorization: `Bearer ${c.key}`, apikey: c.key, "Content-Type": "application/json" },
        body: JSON.stringify({ prefixes: [name] }),
      });
      await res.body?.cancel().catch(() => undefined);
      return res.ok;
    },
    sha256Hex: async (bytes) => {
      const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    },
    log: (message) => console.error(message),
  };
}
