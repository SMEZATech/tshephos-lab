// Volt — scheduled-post queue helpers shared by the Instagram, Facebook and TikTok drains.
// © 2026 Tshepho Joel. Underscore-prefixed on purpose: not a serverless function.
//
// A drain CLAIMS a row (pending → publishing) before it publishes, which is what stops two
// overlapping runs double-posting. The cost of that design: if the function dies after the claim
// (timeout, crash, a deploy rolling), the row sits in 'publishing' forever — the drain only selects
// 'pending', so nothing ever looks at it again. The post may or may not have gone out, and nobody is
// told. reapStuck() turns that silent loss into a VISIBLE error on the Schedule calendar.
//
// It deliberately does NOT retry. For Instagram especially, "stuck" can mean the post is already
// live and only the bookkeeping failed; an automatic retry would then post it twice. The honest
// state is "interrupted — check the platform", and a person decides.

import { sbPatch, sbBase, db } from "./_guard.js";

export const STUCK_MINUTES = 15;     // far longer than any real publish (IG polls ~40 s at most)
export const OVERDUE_MINUTES = 10;   // a due post still pending this long means the drain isn't running
// The clock ticks every 5 minutes; three missed ticks in a row means it has stopped or is starved.
export const DRAIN_STALE_MINUTES = 20;
export const QUEUES = { instagram: "ig_queue", facebook: "fb_queue", tiktok: "tiktok_queue" };

export async function reapStuck(table, minutes = STUCK_MINUTES) {
  const cutoff = new Date(Date.now() - minutes * 60000).toISOString();
  const rows = await sbPatch(table, "status=eq.publishing&updated_at=lt." + encodeURIComponent(cutoff), {
    status: "error",
    error: "Publishing was interrupted before it finished. Check the platform to see whether it went out before posting again.",
    updated_at: new Date().toISOString(),
  });
  return Array.isArray(rows) ? rows.length : 0;
}

// Is the queue table there at all? sbRest/select return null for ANY failure, which conflated "this
// platform's table was never created" (Facebook/TikTok queues exist only once their sql file has been run) with
// "the database is down". The first is a setup state and must not turn the drain red or raise the
// Schedule page's outage banner; the second must. Returns "ok" | "missing" | "unreachable".
export async function probeTable(table) {
  try {
    const svc = process.env.SUPABASE_SERVICE_KEY;
    const r = await fetch(sbBase() + "/rest/v1/" + table + "?select=id&limit=1", { headers: { apikey: svc, Authorization: "Bearer " + svc } });
    if (r.ok) return "ok";
    if (r.status === 404) return "missing";
    const b = await r.json().catch(() => ({}));
    return (b && (b.code === "42P01" || b.code === "PGRST205")) ? "missing" : "unreachable";
  } catch (e) { return "unreachable"; }
}

// One org's view of its queues. `unreachable` means the database call itself failed — which is a
// different (and worse) state than "no posts waiting".
// When did the scheduler last run? Read from the row api/_routes/drain.js stamps (sql/heartbeat.sql).
// Returns { notSetUp } until that table exists, so a missing table never reads as a dead clock.
export async function lastDrain(now = Date.now()) {
  if ((await probeTable("volt_heartbeat")) === "missing") return { notSetUp: true };
  try {
    const svc = process.env.SUPABASE_SERVICE_KEY;
    const r = await fetch(sbBase() + "/rest/v1/volt_heartbeat?select=at,detail&name=eq.drain&limit=1", { headers: { apikey: svc, Authorization: "Bearer " + svc } });
    if (!r.ok) return { unreachable: true };
    const rows = await r.json();
    if (!rows.length) return { never: true, stale: true };
    const minutesAgo = Math.max(0, Math.round((now - new Date(rows[0].at).getTime()) / 60000));
    return { at: rows[0].at, minutesAgo, stale: minutesAgo > DRAIN_STALE_MINUTES, lastOk: !!(rows[0].detail && rows[0].detail.ok) };
  } catch (e) { return { unreachable: true }; }
}

export async function queueHealth(orgId, now = Date.now()) {
  const store = db(orgId);
  const iso = (ms) => encodeURIComponent(new Date(ms).toISOString());
  const out = {};
  for (const [name, table] of Object.entries(QUEUES)) {
    if ((await probeTable(table)) === "missing") { out[name] = { notSetUp: true }; continue; }
    const overdue = await store.select(table, "select=id,run_at&status=eq.pending&run_at=lt." + iso(now - OVERDUE_MINUTES * 60000) + "&order=run_at.asc&limit=100");
    const stuck = await store.select(table, "select=id&status=eq.publishing&updated_at=lt." + iso(now - STUCK_MINUTES * 60000) + "&limit=100");
    const errors = await store.select(table, "select=id&status=eq.error&updated_at=gt." + iso(now - 24 * 3600000) + "&limit=100");
    if (overdue === null || stuck === null || errors === null) { out[name] = { unreachable: true }; continue; }
    out[name] = {
      overdue: overdue.length,
      oldestOverdueMinutes: overdue.length ? Math.round((now - new Date(overdue[0].run_at).getTime()) / 60000) : 0,
      stuck: stuck.length,
      errors24h: errors.length,
    };
  }
  const all = Object.values(out);
  const summary = {
    overdue: all.reduce((n, q) => n + (q.overdue || 0), 0),
    oldestOverdueMinutes: all.reduce((m, q) => Math.max(m, q.oldestOverdueMinutes || 0), 0),
    stuck: all.reduce((n, q) => n + (q.stuck || 0), 0),
    errors24h: all.reduce((n, q) => n + (q.errors24h || 0), 0),
    unreachable: all.some((q) => q.unreachable),
    notSetUp: Object.keys(out).filter((k) => out[k].notSetUp),
  };
  const drain = await lastDrain(now);
  summary.lastDrainMinutesAgo = drain.minutesAgo == null ? null : drain.minutesAgo;
  summary.drainStale = !!drain.stale;
  summary.healthy = !summary.unreachable && summary.overdue === 0 && summary.stuck === 0 && !drain.stale;
  return { queues: out, summary, drain };
}
