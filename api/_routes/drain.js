// Volt — one scheduler tick for every platform. © 2026 Tshepho Joel.
//
// GET /api/drain   (header x-volt-cron: CRON_SECRET)
//
// The clock (GitHub Actions, and an external 5-minute pinger) calls this ONE URL. It runs the
// Instagram, Facebook and TikTok drains side by side, each through its own unchanged handler, so one
// platform's outage still can't block another. What this adds is the part the per-platform URLs
// never had:
//
//  1. A TRUTHFUL STATUS. A post that has used up its retries (or hit a dead token) used to come back
//     inside a 200 {ok:true}, so the run showed green while the post was lost. Now:
//       200  everything due went out, or is waiting on a retry
//       500  at least one post failed for good (it is marked errored on the Schedule page), or a
//            platform's drain itself errored (database unreachable, bad key)
//     A pinger that emails on a non-2xx tells someone the moment a post is lost, once per post.
//  2. A HEARTBEAT. Every run stamps volt_heartbeat ('drain') so Health and Schedule can show "last
//     ran 3 min ago" — a dead clock with an empty queue used to look exactly like a healthy one.
//     The table is optional (sql/heartbeat.sql); without it the drain still runs and says so.
//
// The per-platform ?action=drain URLs still work, for anything that calls them directly.

import { cronKeyOk, sbBase } from "../_guard.js";
import instagram from "./instagram.js";
import facebook from "./facebook.js";
import tiktok from "./tiktok.js";

const PLATFORMS = { instagram, facebook, tiktok };

// Run a route handler in-process and capture what it would have sent.
function call(handler, req) {
  return new Promise((resolve) => {
    let status = 200;
    const res = {
      setHeader() {}, getHeader() {},
      status(c) { status = c; return this; },
      json(b) { resolve({ status, body: b }); return this; },
      end() { resolve({ status, body: null }); return this; },
    };
    // A plain object, NOT Object.assign({}, req): on Vercel, req is a Node IncomingMessage whose
    // `headers` is a getter on the prototype, so a spread/assign copy silently drops it (and with it
    // the cron key — every platform answered "Bad cron key" on the first live run).
    const sub = {
      method: req.method, url: req.url, headers: req.headers, socket: req.socket, body: req.body,
      query: Object.assign({}, req.query, { action: "drain" }),
    };
    // First resolve wins: a handler that returns without answering still settles (as an error).
    Promise.resolve(handler(sub, res)).then(
      () => resolve({ status: 500, body: { error: "drain returned no response" } }),
      (e) => resolve({ status: 500, body: { error: (e && e.message) || "drain threw" } }));
  });
}

export function summarise(outcomes) {
  const platforms = {};
  let failed = 0, retrying = 0, published = 0, broken = [];
  for (const [name, o] of Object.entries(outcomes)) {
    const b = o.body || {};
    const results = Array.isArray(b.results) ? b.results : [];
    const p = {
      status: o.status,
      checked: b.checked || 0,
      published: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok && r.giveUp).length,
      retrying: results.filter((r) => !r.ok && !r.giveUp).length,
    };
    if (b.notSetUp) p.notSetUp = true;
    if (o.status !== 200) { p.error = String(b.error || "HTTP " + o.status).slice(0, 200); broken.push(name); }
    if (p.failed) p.failures = results.filter((r) => !r.ok && r.giveUp).map((r) => ({ id: r.id, error: String(r.error || "").slice(0, 200) }));
    failed += p.failed; retrying += p.retrying; published += p.published;
    platforms[name] = p;
  }
  return { ok: failed === 0 && broken.length === 0, published, failed, retrying, broken, platforms };
}

async function beat(detail) {
  const svc = process.env.SUPABASE_SERVICE_KEY;
  if (!svc) return "no-db";
  try {
    const r = await fetch(sbBase() + "/rest/v1/volt_heartbeat?on_conflict=name", {
      method: "POST",
      headers: { apikey: svc, Authorization: "Bearer " + svc, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ name: "drain", at: new Date().toISOString(), detail }),
    });
    if (r.ok) return "ok";
    return r.status === 404 ? "not-set-up" : "error";
  } catch (e) { return "error"; }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!process.env.CRON_SECRET) return res.status(503).json({ error: "CRON_SECRET is not set — scheduled posting is off." });
  if (!cronKeyOk(req)) return res.status(401).json({ error: "Bad cron key" });

  const names = Object.keys(PLATFORMS);
  const outs = await Promise.all(names.map((n) => call(PLATFORMS[n], req)));
  const outcomes = Object.fromEntries(names.map((n, i) => [n, outs[i]]));
  const s = summarise(outcomes);
  const heartbeat = await beat({ ok: s.ok, published: s.published, failed: s.failed, retrying: s.retrying, broken: s.broken });
  return res.status(s.ok ? 200 : 500).json(Object.assign({ heartbeat }, s));
}
