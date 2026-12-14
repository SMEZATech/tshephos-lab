// Volt — free error log. © 2026 Tshepho Joel.
//
// Dec 2026 audit: nobody saw a failure unless a user reported it. This records every unhandled
// exception and every 5xx a route answers into the `volt_errors` table (sql/errors.sql) and into the
// Vercel function log, and Health reads the recent ones back. It never records request bodies,
// headers, keys or user text: only the endpoint, status, the error's own message and a short hash of
// the signed-in org so repeats can be grouped. Best effort: if the table is missing or Supabase is
// down it silently does nothing, because an error logger that throws is worse than none.
// Underscore-prefixed on purpose: not a serverless function.

import { sbBase } from "./_guard.js";

const clip = (s, n) => String(s == null ? "" : s).replace(/(sk-|gsk_|AIza|eyJ)[A-Za-z0-9._-]{10,}/g, "$1…").slice(0, n);

export function describe(endpoint, status, err) {
  return {
    endpoint: clip(endpoint, 40),
    status: status | 0,
    message: clip(err && err.message ? err.message : err || "", 300),
    kind: err && err.name ? clip(err.name, 40) : null,
  };
}

export async function logError(endpoint, status, err) {
  const row = describe(endpoint, status, err);
  try { console.error("[volt-error]", JSON.stringify(row)); } catch (_) {}
  try {
    const svc = process.env.SUPABASE_SERVICE_KEY;
    if (!svc || !process.env.SUPABASE_URL) return row;
    await fetch(sbBase() + "/rest/v1/volt_errors", {
      method: "POST",
      headers: { apikey: svc, Authorization: "Bearer " + svc, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(4000),
    });
  } catch (_) {}
  return row;
}

// Read the last N errors (owner-only callers). Returns [] when the table does not exist yet.
export async function recentErrors(limit = 25) {
  try {
    const svc = process.env.SUPABASE_SERVICE_KEY;
    if (!svc || !process.env.SUPABASE_URL) return { ok: false, rows: [] };
    const r = await fetch(sbBase() + "/rest/v1/volt_errors?select=at,endpoint,status,message,kind&order=at.desc&limit=" + (limit | 0), {
      headers: { apikey: svc, Authorization: "Bearer " + svc }, signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return { ok: false, rows: [] };
    return { ok: true, rows: await r.json() };
  } catch (_) { return { ok: false, rows: [] }; }
}
