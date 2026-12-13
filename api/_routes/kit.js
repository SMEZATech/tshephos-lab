// Volt — Kit (ConvertKit) proxy. © 2026 Tshepho Joel. All rights reserved.
// Creates a DRAFT broadcast in Kit from the newsletter HTML, so it can be reviewed
// and sent from inside Kit. The Kit key stays on the server (web) or is supplied by
// the desktop app per-user via the x-kit-key header.
//
// Web: set KIT_API_KEY in Vercel (Project Settings → Environment Variables), then redeploy.
// Desktop: the app sends x-client:desktop + x-kit-key:<user key>.
// Get a V4 API key in Kit → Settings → Developer (Advanced → API Keys).
// Docs: https://developers.kit.com/api-reference/broadcasts/create-a-broadcast

import { blocked, rateLimit, isOwner, orgKeyFor } from "../_guard.js";

const KIT_BASE = "https://api.kit.com/v4";
const KIT_URL = KIT_BASE + "/broadcasts";

// WHO a Volt draft goes to, on SME South Africa's own Kit account. A draft created with no
// subscriber_filter defaults to EVERY subscriber in Kit, and several ~53k full-list sends went out
// that way (the worst opens, clicks and unsubscribes of the quarter). The ids are that account's
// segments; "newsletter" is exactly the filter the team's own Tuesday sends use.
const SEG = { newsletter: 492072, funding: 489787, cold: 534489, community: 559310 };
export const AUDIENCES = {
  newsletter: { label: "Newsletter list (Tuesday standard)", filter: [{ all: [{ type: "segment", ids: [SEG.newsletter] }] }, { none: [{ type: "segment", ids: [SEG.funding, SEG.cold, SEG.community] }] }] },
  funding:    { label: "Business Funding segment",           filter: [{ all: [{ type: "segment", ids: [SEG.funding] }] }, { none: [{ type: "cold_subscribers" }] }] },
  wide:       { label: "Wide: everyone except cold, Funding and Community", filter: [{ none: [{ type: "cold_subscribers" }, { type: "segment", ids: [SEG.funding, SEG.community] }] }] },
  all:        { label: "Whole list (no filter)",             filter: null },
};
const MAX_TEST_RECIPIENTS = 3;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Kit resolves Liquid merge tags at send time; Resend does not, so a raw test would show
// "Hi {{ subscriber.first_name | default: "Boss" }}" and read as broken. Resolve them to the
// values Kit would use, so the proof looks exactly like the real send.
function resolveMergeTags(html) {
  return String(html)
    // The greeting lives in an <input value='...'>, so by the time it reaches the HTML the quotes
    // are entity-encoded (&quot;). Normalise quotes INSIDE Liquid tags first, or `default:` never
    // matches and the tag gets stripped — which is what produced a nameless "Hi 👋 ,".
    .replace(/\{\{[\s\S]*?\}\}/g, (m) => m
      .replace(/&quot;|&#0*34;/gi, '"')
      .replace(/&apos;|&#0*39;/gi, "'")
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'"))
    // {{ anything | default: "Value" }} → Value
    .replace(/\{\{\s*[^}]*?\|\s*default\s*:\s*["']([^"']*)["']\s*\}\}/g, "$1")
    // common bare tags → a plausible stand-in
    .replace(/\{\{\s*subscriber\.first_name\s*\}\}/gi, "Boss")
    .replace(/\{\{\s*subscriber\.email_address\s*\}\}/gi, "you@example.co.za")
    // anything still unresolved → drop it rather than show raw Liquid
    .replace(/\{\{[^}]*\}\}/g, "");
}

// Send a TEST copy of the newsletter to a real inbox, BEFORE anything reaches Kit — so the draft
// can be finalised inside Volt. Lives here rather than in its own api/ file because Vercel's Hobby
// plan caps a deployment at 12 Serverless Functions and we were exactly at the ceiling; both
// concerns are "get this newsletter delivered", so they belong together.
// Provider: Resend free tier (3,000/month, 100/day). RESEND_API_KEY (+ optional RESEND_FROM) in
// Vercel; desktop supplies x-resend-key.
async function handleTestSend(req, res, body) {
  // Personal key if the desktop user set one, otherwise the org key in Vercel. The old
  // desktop-must-bring-its-own-key rule left the desktop app dead-ended on a Settings field
  // that didn't exist — for a shared org account, the env key IS the right key.
  const key = (req.headers["x-resend-key"] && String(req.headers["x-resend-key"]).trim()) || process.env.RESEND_API_KEY || "";
  if (!key) {
    return res.status(503).json({
      error: "NOT_CONFIGURED",
      message: "Test sending isn't set up yet. Add RESEND_API_KEY in Vercel (resend.com — 3,000 emails/month free), then redeploy.",
    });
  }

  const to = (Array.isArray(body.to) ? body.to : String(body.to || "").split(","))
    .map((s) => String(s || "").trim()).filter(Boolean).slice(0, MAX_TEST_RECIPIENTS);
  if (!to.length) return res.status(400).json({ error: "Add at least one email address to send the test to." });
  const bad = to.filter((e) => !EMAIL_RE.test(e));
  if (bad.length) return res.status(400).json({ error: "That doesn't look like a valid email address: " + bad[0] });

  // WHO a test may go to. This endpoint sends FROM the company's own address with the org's mail key,
  // so without a rule any signed-in user could mail anyone as the company (phishing, and a hit to the
  // domain's reputation). A test exists so a person can see their own newsletter: their own address,
  // or a teammate on the same COMPANY domain. The workspace owner may test to anyone.
  {
    const me = String((req.volt && req.volt.user && req.volt.user.email) || "").toLowerCase();
    const orgKey = req.volt && req.volt.user ? orgKeyFor(req.volt.user) : "";
    const companyDomain = orgKey && !orgKey.startsWith("user:") ? orgKey : "";
    if (!isOwner(req.volt)) {
      const outside = to.find((e) => {
        const addr = e.toLowerCase();
        return addr !== me && !(companyDomain && addr.endsWith("@" + companyDomain));
      });
      if (outside) return res.status(403).json({ error: "For safety, test emails can only go to your own address or a teammate on your company domain.", code: "RECIPIENT_NOT_ALLOWED" });
    }
    // A daily ceiling on top of the per-minute limit.
    const rl = await rateLimit(req, { id: "kit-test-day", limit: 30, windowSec: 86400 });
    if (!rl.ok) return res.status(429).json({ error: "Daily test-send limit reached. Try again tomorrow." });
  }

  const html = String(body.html || "").trim();
  if (!html) return res.status(400).json({ error: "Build the email first — there's nothing to send." });
  const subject = String(body.subject || "").trim();
  if (!subject) return res.status(400).json({ error: "Add an email subject before sending a test." });

  // SME South Africa's real sending mailer. RESEND_FROM overrides it; the resend.dev sandbox is
  // only the last resort (it can't deliver to anyone but the Resend account owner).
  const from = process.env.RESEND_FROM || "SME South Africa <info@smesouthafrica.co.za>";
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({
        from, to,
        subject: "[⚡ Volt Test] " + subject,   // unmistakably Volt, never mistakable for the real send
        html: resolveMergeTags(html),
        ...(body.previewText ? { text: String(body.previewText).slice(0, 300) } : {}),
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (data && (data.message || (data.error && (data.error.message || data.error)))) || ("Send failed (" + r.status + ")");
      if (/domain is not verified|only send testing emails/i.test(String(msg))) {
        return res.status(400).json({
          error: "Resend won't deliver to that address yet. Until your sending domain is verified in Resend, test sends only reach the Resend account owner's own email. Verify the domain in Resend → Domains, then set RESEND_FROM.",
        });
      }
      return res.status(r.status === 401 || r.status === 403 ? 401 : 502).json({ error: String(msg).slice(0, 300) });
    }
    return res.status(200).json({ ok: true, id: (data && data.id) || null, to, from });
  } catch (err) {
    return res.status(502).json({ error: (err && err.message) || "Test send error" });
  }
}

// ---- Send history (?action=history) ----
const HISTORY_CACHE = new Map();             // per warm instance; Kit's numbers move slowly
const HISTORY_TTL_MS = 15 * 60 * 1000;
const RESEND_RE = /^\s*(resend(ing)?\s*[:\-–]|re\s*:)/i;
const SERIES = { 2: "tuesday", 3: "wednesday", 4: "thursday" };   // weekday in SAST → newsletter series

// SAST is UTC+2 all year (no daylight saving), so a fixed shift is exact.
function sast(iso) {
  const d = new Date(new Date(iso).getTime() + 2 * 3600 * 1000);
  return { weekday: d.getUTCDay(), hour: d.getUTCHours(), date: d.toISOString().slice(0, 10) };
}

// Pure: one Kit broadcast + its stats → the row Stats and Pre-flight read. Exported for tests.
export function historyRow(b, st) {
  const sentAt = b.send_at || b.published_at;
  const t = sast(sentAt);
  const recipients = st.recipients || 0;
  const opens = st.emails_opened != null ? st.emails_opened : Math.round((st.open_rate || 0) * recipients / 100);
  const clickers = Math.round((st.click_rate || 0) * recipients / 100);
  const totalClicks = st.total_clicks || 0;
  return {
    id: b.id, subject: b.subject || "(no subject)", sentAt, date: t.date, hour: t.hour,
    series: SERIES[t.weekday] || "other",
    resend: RESEND_RE.test(b.subject || ""),
    recipients, opens, clickers, totalClicks,
    unsubscribes: st.unsubscribes || 0,
    // Security scanners "click" every link in an email. Many clicks from few people is their shape
    // (mid-October 2026: 2,687 clicks from ~316 people), and it flatters the click numbers.
    botSuspect: totalClicks >= 200 && clickers > 0 && totalClicks / clickers > 6,
  };
}

const median = (xs) => { if (!xs.length) return null; const s = xs.slice().sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const r2 = (x) => x == null ? null : Math.round(x * 100) / 100;

// WEIGHTED: total opens over total recipients, so a 53k send counts 53k times and a 6k resend 6k.
function weigh(rows) {
  const t = rows.reduce((a, r) => ({ recipients: a.recipients + r.recipients, opens: a.opens + r.opens, clickers: a.clickers + r.clickers, unsubscribes: a.unsubscribes + r.unsubscribes }), { recipients: 0, opens: 0, clickers: 0, unsubscribes: 0 });
  const pct = (x) => t.recipients ? r2(x / t.recipients * 100) : null;
  return {
    n: rows.length, recipients: t.recipients, opens: t.opens, clickers: t.clickers, unsubscribes: t.unsubscribes,
    openRate: pct(t.opens), clickRate: pct(t.clickers), unsubRate: pct(t.unsubscribes),
    clickToOpen: t.opens ? r2(t.clickers / t.opens * 100) : null,
    medianOpenRate: r2(median(rows.map((r) => r.opens / r.recipients * 100))),
  };
}

// Same band edges as Pre-flight's old hand-made table, so its wording still fits.
const BANDS = [{ max: 8000, label: "up to 8k" }, { max: 15000, label: "8–15k" }, { max: 25000, label: "15–25k" }, { max: Infinity, label: "over 25k" }];

// Pure: rows → everything Stats and Pre-flight show. Exported for tests.
export function summariseHistory(rows) {
  const clean = rows.filter((r) => !r.botSuspect);              // bot clicks would flatter click rates
  const originals = clean.filter((r) => !r.resend);
  const series = {};
  for (const s of ["tuesday", "wednesday", "thursday", "other"]) {
    const rs = originals.filter((r) => r.series === s);
    if (rs.length) series[s] = Object.assign(weigh(rs), { medianRecipients: Math.round(median(rs.map((r) => r.recipients))) });
  }
  const bands = BANDS.map((b, i) => {
    const lo = i ? BANDS[i - 1].max : 0;
    const rs = originals.filter((r) => r.recipients > lo && r.recipients <= b.max);
    return {
      max: b.max === Infinity ? null : b.max, label: b.label, n: rs.length,
      open: rs.length ? r2(median(rs.map((r) => r.opens / r.recipients * 100))) : null,
      opens: rs.length ? Math.round(median(rs.map((r) => r.opens))) : null,
      clicks: rs.length ? Math.round(median(rs.map((r) => r.clickers))) : null,
    };
  });
  const hours = {};
  for (const r of originals) (hours[r.hour] = hours[r.hour] || []).push(r.opens / r.recipients * 100);
  const hourMedians = {};
  for (const h of Object.keys(hours)) hourMedians[h] = { o: r2(median(hours[h])), n: hours[h].length };
  return {
    all: weigh(clean), originals: weigh(originals), resends: weigh(clean.filter((r) => r.resend)),
    series, bands, hours: hourMedians,
    botSuspect: rows.filter((r) => r.botSuspect).map((r) => ({ id: r.id, date: r.date, subject: r.subject, totalClicks: r.totalClicks, clickers: r.clickers })),
  };
}

async function readHistory(kitHeaders, days) {
  const cutoff = Date.now() - days * 86400000;
  const sent = [];
  let after = "";
  for (let page = 0; page < 6; page++) {
    const r = await fetch(KIT_URL + "?per_page=100" + (after ? "&after=" + encodeURIComponent(after) : ""), { headers: kitHeaders });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error((d && (d.message || d.error)) || ("Kit request failed (" + r.status + ")")); e.status = r.status; throw e; }
    const list = (d && d.broadcasts) || [];
    let older = false;
    for (const b of list) {
      const when = b && (b.send_at || b.published_at);
      if (!when) continue;                                   // drafts
      const ms = new Date(when).getTime();
      if (ms > Date.now()) continue;                         // scheduled, not sent yet
      if (b.status && b.status !== "completed") continue;    // sending / aborted
      if (ms < cutoff) { older = true; continue; }
      sent.push(b);
    }
    const pg = d && d.pagination;
    if (older || !pg || !pg.has_next_page || !pg.end_cursor) break;
    after = pg.end_cursor;
  }
  sent.sort((a, b) => new Date(b.send_at || b.published_at) - new Date(a.send_at || a.published_at));
  const capped = sent.slice(0, 80);
  // Stats are one call per send; 6 at a time keeps well inside Kit's rate limit.
  const rows = new Array(capped.length);
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < capped.length) {
      const i = next++;
      let st = {};
      try {
        const sr = await fetch(KIT_URL + "/" + capped[i].id + "/stats", { headers: kitHeaders });
        const sd = await sr.json().catch(() => ({}));
        st = (sd && sd.broadcast && sd.broadcast.stats) || (sd && sd.stats) || {};
      } catch (e) {}
      rows[i] = historyRow(capped[i], st);
    }
  }));
  const sends = rows.filter((r) => r && r.recipients > 0);
  return { days, generatedAt: new Date().toISOString(), truncated: sent.length > capped.length, sends, summary: summariseHistory(sends) };
}

export default async function handler(req, res) {
  if (req.method !== "OPTIONS" && req.method !== "GET" && req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (await blocked(req, res, { methods: "GET, POST, OPTIONS", method: req.method, id: "kit", limit: 20, windowSec: 60 })) return;

  // Test send is its own path — it needs the Resend key, not the Kit key, so branch before
  // the Kit key check below (otherwise a Kit-less account could never send a test).
  if (req.method === "POST") {
    let early = {};
    try { early = (req.body && typeof req.body === "object") ? req.body : JSON.parse(req.body || "{}"); } catch (e) {}
    if (String(early.action || "") === "test") return handleTestSend(req, res, early);
  }

  // Resolve the Kit API key: a personal key (⚙ Settings, sent as x-kit-key) wins if present,
  // otherwise the org key in Vercel — desktop users without a personal key were dead-ended.
  const personalKey = (req.headers["x-kit-key"] && String(req.headers["x-kit-key"]).trim()) || "";
  // The Vercel key is SME South Africa's own Kit account (its subscriber list and broadcasts). It is
  // only for the company workspace: a personal-address account (a private client on
  // ALLOWED_EMAIL_EXTRA, which gets its own one-person workspace) must bring its own Kit key.
  const companyAccount = !!(req.volt && req.volt.user && !orgKeyFor(req.volt.user).startsWith("user:"));
  if (!personalKey && !companyAccount) {
    return res.status(403).json({
      error: "OWN_KIT_KEY_REQUIRED",
      message: "Connect your own Kit account: add your Kit API key in ⚙ Settings.",
    });
  }
  const kitKey = personalKey || process.env.KIT_API_KEY;
  if (!kitKey) {
    return res.status(503).json({
      error: "NOT_CONFIGURED",
      message: "Kit isn't connected. Add KIT_API_KEY in Vercel (or a personal key in ⚙ Settings), then redeploy.",
    });
  }

  const kitHeaders = { "Content-Type": "application/json", Accept: "application/json", "X-Kit-Api-Key": kitKey };

  // ---- Read: a handful of REAL subscribers, for the Email builder's "preview as" picker ----
  // Deliberately small (6) and read-only: this exists so a merge tag's real resolved value can be
  // checked before send, not to browse the list. Kit v4's /subscribers returns first_name +
  // email_address at the top level and any custom fields (industry, business_name, city — the
  // same keys Volt's own MERGE_FIELDS write into {{ subscriber.* }} tags) under `fields`.
  if (req.method === "GET" && req.query && req.query.action === "subscribers") {
    // Real subscribers' names and emails: the workspace owner only on the company list (the page's
    // "preview as" picker quietly does without it for everyone else). Your own Kit key, your own list.
    if (!personalKey && !isOwner(req.volt)) {
      return res.status(403).json({ error: "OWNER_ONLY", message: "Only the workspace owner can preview as a real subscriber." });
    }
    try {
      const sr = await fetch(KIT_BASE + "/subscribers?per_page=6&status=active", { headers: kitHeaders });
      const sd = await sr.json().catch(() => ({}));
      if (!sr.ok) {
        const auth = sr.status === 401 || sr.status === 403;
        return res.status(auth ? 401 : 502).json({ error: (sd && (sd.message || sd.error)) || ("Kit request failed (" + sr.status + ")") });
      }
      const list = (sd && sd.subscribers) || [];
      const subs = list.slice(0, 6).map((s) => ({
        id: s.id,
        firstName: s.first_name || "",
        email: s.email_address || "",
        fields: (s.fields && typeof s.fields === "object") ? s.fields : {},
      }));
      return res.status(200).json({ subscribers: subs });
    } catch (err) {
      return res.status(502).json({ error: (err && err.message) || "Kit read error" });
    }
  }

  // ---- Read: every COMPLETED send in the last N days, with full stats (Stats + Pre-flight) ----
  // The 8-send read below can't support a benchmark: it mixes scheduled sends in, can't separate
  // Tuesday from Thursday, and its unweighted average lets a 6k resend count as much as a 53k blast.
  // Aggregate numbers only (no subscriber data), so any signed-in teammate may read it.
  if (req.method === "GET" && req.query && req.query.action === "history") {
    try {
      const days = Math.max(7, Math.min(180, parseInt(req.query.days || "90", 10) || 90));
      const key = kitKey + ":" + days;
      const hit = HISTORY_CACHE.get(key);
      if (hit && Date.now() - hit.at < HISTORY_TTL_MS) return res.status(200).json(hit.body);
      const body = await readHistory(kitHeaders, days);
      HISTORY_CACHE.set(key, { at: Date.now(), body });
      return res.status(200).json(body);
    } catch (err) {
      const auth = err && (err.status === 401 || err.status === 403);
      return res.status(auth ? 401 : 502).json({ error: (err && err.message) || "Kit history read failed" });
    }
  }

  // ---- Read: the links clicked in one send (Stats → "what people clicked") ----
  if (req.method === "GET" && req.query && req.query.action === "clicks") {
    const id = String(req.query.id || "").replace(/\D/g, "");
    if (!id) return res.status(400).json({ error: "Which broadcast?" });
    try {
      const r = await fetch(KIT_URL + "/" + id + "/clicks?per_page=100", { headers: kitHeaders });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status === 404 ? 404 : 502).json({ error: (d && (d.message || d.error)) || ("Kit request failed (" + r.status + ")") });
      const clicks = ((d.broadcast && d.broadcast.clicks) || d.clicks || [])
        .map((c) => ({ url: String(c.url || ""), clicks: c.unique_clicks || 0 }))
        .sort((a, b) => b.clicks - a.clicks);
      return res.status(200).json({ id, clicks });
    } catch (err) {
      return res.status(502).json({ error: (err && err.message) || "Kit clicks read failed" });
    }
  }

  // ---- Read: recent broadcasts + their open/click stats (Stats module) ----
  if (req.method === "GET") {
    try {
      const lr = await fetch(KIT_URL + "?per_page=30", { headers: kitHeaders });
      const ld = await lr.json().catch(() => ({}));
      if (!lr.ok) {
        const auth = lr.status === 401 || lr.status === 403;
        return res.status(auth ? 401 : 502).json({ error: (ld && (ld.message || ld.error)) || ("Kit request failed (" + lr.status + ")") });
      }
      let list = (ld && ld.broadcasts) || [];
      // Sent newsletters only, most recent first, capped (each needs its own stats call).
      list = list.filter((b) => b && (b.published_at || b.send_at)).slice(0, 8);
      const withStats = await Promise.all(list.map(async (b) => {
        let st = {};
        try {
          const sr = await fetch(KIT_URL + "/" + b.id + "/stats", { headers: kitHeaders });
          const sd = await sr.json().catch(() => ({}));
          st = (sd && sd.broadcast && sd.broadcast.stats) || (sd && sd.stats) || {};
        } catch (e) {}
        return {
          id: b.id, subject: b.subject || "(no subject)",
          sentAt: b.send_at || b.published_at || null,
          recipients: st.recipients != null ? st.recipients : null,
          openRate: st.open_rate != null ? st.open_rate : null,
          clickRate: st.click_rate != null ? st.click_rate : null,
          unsubscribes: st.unsubscribes != null ? st.unsubscribes : null,
        };
      }));
      return res.status(200).json({ broadcasts: withStats });
    } catch (err) {
      return res.status(502).json({ error: (err && err.message) || "Kit read error" });
    }
  }

  try {
    const body = (req.body && typeof req.body === "object") ? req.body : JSON.parse(req.body || "{}");
    const html = String(body.html || "").trim();
    const subject = String(body.subject || "").trim();
    const previewText = String(body.previewText || body.preview_text || "").trim();
    if (!html) return res.status(400).json({ error: "Missing email HTML." });
    if (!subject) return res.status(400).json({ error: "Add an email subject before sending to Kit." });

    // send_at:null + public:false → a DRAFT the user finalises (audience, schedule) inside Kit.
    const payload = {
      subject,
      preview_text: previewText,
      description: subject,
      content: html,
      public: false,
      published_at: null,
      send_at: null,
    };

    // Audience. Company account only (a personal Kit key has its own segments, so it gets Kit's
    // default and picks in Kit). Unknown or missing → the Tuesday standard, never the whole list;
    // the whole list needs confirmAll, which the page only sends after an explicit confirmation.
    let audience = null;
    if (!personalKey) {
      const want = String(body.audience || "newsletter");
      audience = AUDIENCES[want] ? want : "newsletter";
      if (audience === "all" && body.confirmAll !== true) {
        return res.status(400).json({ error: "WHOLE_LIST_UNCONFIRMED", message: "Sending to the whole list needs an explicit confirmation." });
      }
      if (AUDIENCES[audience].filter) payload.subscriber_filter = AUDIENCES[audience].filter;
    }

    const post = (p) => fetch(KIT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-Kit-Api-Key": kitKey },
      body: JSON.stringify(p),
    });
    let r = await post(payload);
    let audienceWarning = null;
    // If Kit ever refuses the filter (a segment deleted, an API change), still create the draft (a
    // Tuesday must never be blocked by targeting) but say loudly that the audience is NOT set.
    if (r.status === 422 && payload.subscriber_filter) {
      const { subscriber_filter, ...bare } = payload;
      r = await post(bare);
      audienceWarning = "Kit refused Volt's audience filter, so this draft has NO audience set and would go to the whole list. Set the audience in Kit before sending.";
      audience = null;
    }
    const txt = await r.text();
    let data; try { data = JSON.parse(txt); } catch { data = txt; }

    if (!r.ok) {
      const msg =
        (data && (data.message || (Array.isArray(data.errors) ? data.errors.join("; ") : data.error))) ||
        (typeof data === "string" ? data.slice(0, 300) : "") ||
        ("Kit request failed (" + r.status + ")");
      const auth = r.status === 401 || r.status === 403;
      return res.status(auth ? 401 : 502).json({ error: msg });
    }

    const b = (data && data.broadcast) || data || {};
    return res.status(200).json({
      ok: true,
      id: b.id || null,
      publicUrl: b.public_url || null,
      audience,
      audienceLabel: audience ? AUDIENCES[audience].label : null,
      audienceWarning,
    });
  } catch (err) {
    return res.status(502).json({ error: (err && err.message) || "Kit error" });
  }
}
