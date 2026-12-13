// Run by smoke.cjs. The Vercel Kit key is SME South Africa's own account: real subscribers' names and
// emails go to the workspace owner only, and a personal-address (private client) account can never use
// the company key at all. Drives the real blocked()/requireSession and the kit handler against stubs.
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

process.env.SUPABASE_URL = "https://stub.supabase.co";
process.env.SUPABASE_SERVICE_KEY = "svc";
process.env.VOLT_ADMIN_EMAIL = "joel@smesouthafrica.co.za";
process.env.KIT_API_KEY = "company-kit-key";
process.env.ALLOWED_EMAIL_EXTRA = "client@gmail.com";
delete process.env.STUDIO_ONLY_EMAILS;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.ALLOW_UNCONFIRMED_EMAIL;

const OK = "2026-09-01T00:00:00Z";
const USERS = {
  joel: { id: "u-joel", email: "joel@smesouthafrica.co.za", email_confirmed_at: OK },
  thabo: { id: "u-thabo", email: "thabo@smesouthafrica.co.za", email_confirmed_at: OK },
  client: { id: "u-client", email: "client@gmail.com", email_confirmed_at: OK },
};
const kitCalls = [];
let rejectFilter = false;
// A small send history (times are UTC; SAST is +2): a Tuesday 07:00 SAST, a Thursday, a resend, a
// full-list blast, one with scanner-shaped clicks, a scheduled one and a draft that must be ignored.
const ago = (d, h) => { const t = new Date(Date.now() - d * 86400000); t.setUTCHours(h, 0, 0, 0); return t.toISOString(); };
const dayOf = (wd, weeksBack, h) => { const t = new Date(); t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() - wd + 7) % 7) - 7 * weeksBack); t.setUTCHours(h, 0, 0, 0); return t.toISOString(); };
const BROADCASTS = [
  { id: 1, subject: "Tuesday original", send_at: dayOf(2, 1, 5), status: "completed" },
  { id: 2, subject: "Thursday original", send_at: dayOf(4, 1, 7), status: "completed" },
  { id: 3, subject: "Resending: Tuesday original", send_at: dayOf(4, 1, 5), status: "completed" },
  { id: 4, subject: "Full list blast", send_at: dayOf(1, 2, 7), status: "completed" },
  { id: 5, subject: "Scanner clicks", send_at: dayOf(2, 3, 7), status: "completed" },
  { id: 6, subject: "Scheduled", send_at: new Date(Date.now() + 86400000).toISOString(), status: "scheduled" },
  { id: 7, subject: "Draft", send_at: null, published_at: null, status: "draft" },
  { id: 8, subject: "Too old", send_at: ago(200, 7), status: "completed" },
];
const STATS = {
  1: { recipients: 20000, emails_opened: 4000, open_rate: 20, click_rate: 0.25, total_clicks: 60, unsubscribes: 10 },
  2: { recipients: 24000, emails_opened: 3600, open_rate: 15, click_rate: 0.2, total_clicks: 55, unsubscribes: 12 },
  3: { recipients: 16000, emails_opened: 1200, open_rate: 7.5, click_rate: 0.05, total_clicks: 9, unsubscribes: 4 },
  4: { recipients: 53000, emails_opened: 5300, open_rate: 10, click_rate: 0.04, total_clicks: 25, unsubscribes: 60 },
  5: { recipients: 20000, emails_opened: 3000, open_rate: 15, click_rate: 1.5, total_clicks: 2700, unsubscribes: 5 },
};
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: new Headers({ "content-type": "application/json" }), json: async () => body, text: async () => JSON.stringify(body) });
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  if (u.hostname === "api.kit.com") {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    kitCalls.push({ path: u.pathname, key: init.headers && init.headers["X-Kit-Api-Key"], method, body });
    if (method === "POST") {
      if (rejectFilter && body.subscriber_filter) return json(422, { errors: ["bad filter"] });
      return json(201, { broadcast: { id: 99 } });
    }
    if (u.pathname.endsWith("/subscribers")) return json(200, { subscribers: [{ id: 1, first_name: "Real", email_address: "real@example.com", fields: {} }] });
    if (u.pathname.endsWith("/broadcasts")) return json(200, { broadcasts: BROADCASTS, pagination: { has_next_page: false } });
    const sm = u.pathname.match(/\/broadcasts\/(\d+)\/stats$/);
    if (sm) return json(200, { broadcast: { stats: STATS[sm[1]] || {} } });
    return json(200, { broadcasts: [] });
  }
  if (u.hostname !== "stub.supabase.co") return json(200, {});
  if (u.pathname === "/auth/v1/user") { const t = String((init.headers && init.headers.Authorization) || "").slice(7); return USERS[t] ? json(200, USERS[t]) : json(401, {}); }
  if (u.pathname.startsWith("/rest/v1/org")) return json(200, [{ id: "org-1" }]);
  if (u.pathname.startsWith("/rest/v1/member")) return json(200, [{ user_id: "x" }]);
  return json(200, []);
};

const { default: kit, AUDIENCES } = await imp("api/_routes/kit.js");

let pass = 0, fail = 0;
const expect = (name, cond, detail) => { if (cond) { pass++; console.log("  ok   " + name); } else { fail++; console.log("  FAIL " + name + "  → " + JSON.stringify(detail).slice(0, 300)); } };
let ip = 0;
const mkReq = (user, query, extra) => ({ method: "GET", url: "/api/kit", query: query || {}, headers: Object.assign({ origin: "https://tshephos-lab.vercel.app" }, user ? { authorization: "Bearer " + user } : {}, extra || {}), socket: { remoteAddress: "10.2.0." + (++ip) } });
async function run(req) {
  let status = 0, payload = null;
  const res = { setHeader() {}, status(c) { status = c; return this; }, json(b) { payload = b; return this; }, end() { return this; } };
  await kit(req, res);
  return { status, body: payload };
}

let r = await run(mkReq("joel", { action: "subscribers" }));
expect("owner reads subscribers with the company key", r.status === 200 && r.body.subscribers.length === 1, r);

kitCalls.length = 0;
r = await run(mkReq("thabo", { action: "subscribers" }));
expect("a teammate gets 403 on subscribers", r.status === 403 && r.body.error === "OWNER_ONLY", r);
expect("…and Kit is never called", kitCalls.length === 0, kitCalls);

r = await run(mkReq("thabo"));
expect("a teammate still reads broadcast stats (Stats page)", r.status === 200, r);

kitCalls.length = 0;
r = await run(mkReq("client"));
expect("a personal-address account can't use the company key", r.status === 403 && r.body.error === "OWN_KIT_KEY_REQUIRED", r);
r = await run(mkReq("client", { action: "subscribers" }));
expect("…nor read the company's subscribers", r.status === 403, r);
expect("…and Kit is never called with the company key", !kitCalls.some((c) => c.key === "company-kit-key"), kitCalls);

kitCalls.length = 0;
r = await run(mkReq("client", { action: "subscribers" }, { "x-kit-key": "clients-own-key" }));
expect("with its own key it reads its own list", r.status === 200 && kitCalls.every((c) => c.key === "clients-own-key"), { r, kitCalls });

r = await run(mkReq(null, { action: "subscribers" }));
expect("signed out gets 401", r.status === 401, r);

// ---- Draft audience: a Volt draft never reaches the whole list by accident ----
const draft = (user, body, extra) => run(Object.assign(mkReq(user, {}, extra), { method: "POST", body: Object.assign({ subject: "S", html: "<p>x</p>" }, body) }));
const lastPost = () => kitCalls.filter((c) => c.method === "POST").pop();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

kitCalls.length = 0;
r = await draft("thabo", {});
expect("a draft with no audience chosen gets the Tuesday Newsletter filter", r.status === 200 && r.body.audience === "newsletter" && same(lastPost().body.subscriber_filter, AUDIENCES.newsletter.filter), { r, post: lastPost() });
r = await draft("thabo", { audience: "nonsense" });
expect("an unknown audience falls back to the Newsletter filter, not the whole list", r.body.audience === "newsletter" && !!lastPost().body.subscriber_filter, r.body);
r = await draft("thabo", { audience: "funding" });
expect("the Funding audience targets the Business Funding segment", r.body.audience === "funding" && /489787/.test(JSON.stringify(lastPost().body.subscriber_filter)), lastPost().body);
kitCalls.length = 0;
r = await draft("thabo", { audience: "all" });
expect("the whole list without confirmation is refused, and nothing reaches Kit", r.status === 400 && r.body.error === "WHOLE_LIST_UNCONFIRMED" && !lastPost(), r);
r = await draft("thabo", { audience: "all", confirmAll: true });
expect("the whole list with confirmation sends no filter", r.status === 200 && !("subscriber_filter" in lastPost().body), lastPost().body);
r = await draft("client", { audience: "newsletter" }, { "x-kit-key": "clients-own-key" });
expect("a personal Kit key never gets SME SA's segment ids", r.status === 200 && !("subscriber_filter" in lastPost().body) && r.body.audience === null, lastPost().body);
rejectFilter = true; kitCalls.length = 0;
r = await draft("thabo", {});
expect("if Kit refuses the filter, the draft is still created with a loud warning", r.status === 200 && r.body.id === 99 && /NO audience/.test(r.body.audienceWarning || "") && kitCalls.filter((c) => c.method === "POST").length === 2, r.body);
rejectFilter = false;

// ---- Send history: what Stats and Pre-flight now read ----
r = await run(mkReq("thabo", { action: "history", days: "90" }));
const H = r.body || {};
const ids = (H.sends || []).map((s) => s.id).sort();
expect("history: completed sends in the window only (no scheduled, draft or too-old)", r.status === 200 && JSON.stringify(ids) === "[1,2,3,4,5]", ids);
const s1 = H.sends.find((s) => s.id === 1), s3 = H.sends.find((s) => s.id === 3);
expect("history: weekday and hour are South African time", s1.series === "tuesday" && s1.hour === 7, s1);
expect("history: resends are recognised", s3.resend === true && s1.resend === false, s3);
expect("history: scanner-shaped clicks are flagged", H.sends.find((s) => s.id === 5).botSuspect === true && H.summary.botSuspect.length === 1, H.summary.botSuspect);
const S = H.summary;
expect("summary: originals are weighted by recipients (bot send left out)", S.originals.n === 3 && S.originals.recipients === 97000 && S.originals.openRate === Math.round(12900 / 97000 * 10000) / 100, S.originals);
expect("summary: click rate keeps two decimals", S.originals.clickRate === Math.round((50 + 48 + 21) / 97000 * 10000) / 100 && S.originals.clickRate > 0, S.originals);
expect("summary: Tuesday and Thursday are reported separately", S.series.tuesday && S.series.tuesday.n === 1 && S.series.thursday && S.series.thursday.openRate === 15, S.series);
expect("summary: resends are kept out of the series and bands", S.resends.n === 1 && S.bands.reduce((n, b) => n + b.n, 0) === 3, { resends: S.resends, bands: S.bands });
const over = S.bands.find((b) => b.label === "over 25k");
expect("summary: the full-list blast lands in the over-25k band", over.n === 1 && over.open === 10, over);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
