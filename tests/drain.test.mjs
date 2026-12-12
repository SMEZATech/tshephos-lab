// Run by smoke.cjs. /api/drain — the one scheduler tick — against a stubbed Supabase:
//   · a post that fails for good turns the run red (500); a post waiting on a retry does not
//   · a platform whose database read fails turns the run red
//   · every run stamps the heartbeat, and a missing heartbeat table never stops posting
//   · /api/queuehealth reports how long ago the scheduler last ran, and goes unhealthy when it's stale
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

process.env.SUPABASE_URL = "https://stub.supabase.co";
process.env.SUPABASE_SERVICE_KEY = "svc";
process.env.VOLT_ADMIN_EMAIL = "joel@smesouthafrica.co.za";
process.env.CRON_SECRET = "cron-secret";
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.ALLOWED_EMAIL_EXTRA;

const USERS = { thabo: { id: "u-thabo", email: "thabo@smesouthafrica.co.za", email_confirmed_at: "2026-09-01T00:00:00Z" } };
let beats = [];
let mode = {};
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const method = init.method || "GET";
  if (u.hostname !== "stub.supabase.co") return json(200, {});
  if (u.pathname === "/auth/v1/user") { const t = String(init.headers.Authorization || "").slice(7); return USERS[t] ? json(200, USERS[t]) : json(401, {}); }
  if (u.pathname.startsWith("/rest/v1/org_secret")) return json(200, []);   // nothing connected
  if (u.pathname.startsWith("/rest/v1/org")) return json(200, [{ id: "org-1" }]);
  if (u.pathname.startsWith("/rest/v1/member")) return json(200, [{ user_id: "x" }]);
  const table = u.pathname.replace("/rest/v1/", "");
  if (table === "volt_heartbeat") {
    if (mode.noHeartbeat) return json(404, { code: "PGRST205" });
    if (method === "POST") { beats.push(JSON.parse(init.body)); return json(201, null); }
    return json(200, mode.lastBeat ? [mode.lastBeat] : []);
  }
  if (/_queue$/.test(table)) {
    if (table === "ig_queue" && mode.igDown && method === "GET") return json(500, { message: "db down" });
    if (method === "PATCH") {
      // claim() asks for the row back; finish() doesn't care.
      const id = (u.search.match(/id=eq\.([^&]+)/) || [])[1];
      return json(200, /status=eq\.pending/.test(u.search) ? [{ id }] : []);
    }
    const status = (u.search.match(/status=eq\.([a-z]+)/) || [])[1];
    return json(200, (status === "pending" && /run_at=lte/.test(u.search) && mode.due && mode.due[table]) || []);
  }
  return json(200, []);
};

let pass = 0, fail = 0;
function expect(name, cond, detail) { if (cond) { pass++; console.log("  ok   " + name); } else { fail++; console.log("  FAIL " + name + "  → " + JSON.stringify(detail).slice(0, 400)); } }
async function call(handler, { user = null, query = {}, headers = {} } = {}) {
  let status = 0, payload = null;
  const req = { method: "GET", query, headers: { authorization: user ? "Bearer " + user : "", origin: "https://tshephos-lab.vercel.app", ...headers }, socket: { remoteAddress: "9.9.9." + (++call.n) } };
  const res = { setHeader() {}, status(c) { status = c; return this; }, json(b) { payload = b; return this; }, end() { return this; } };
  await handler(req, res);
  return { status, body: payload };
}
call.n = 0;
const drainMod = await imp("api/_routes/drain.js");
const drain = drainMod.default;
const qh = (await imp("api/_routes/queuehealth.js")).default;
const tick = () => call(drain, { headers: { "x-volt-cron": "cron-secret" } });
const row = (id, attempts) => ({ id, org_id: "org-1", kind: "story", image_url: "https://x/y.png", caption: "c", run_at: "2026-12-01T00:00:00Z", attempts });

console.log("Drain status:");
let r = await call(drain, { headers: { "x-volt-cron": "wrong" } });
expect("a bad cron key is refused", r.status === 401, r);

beats = []; mode = {};
r = await tick();
expect("nothing due: 200", r.status === 200 && r.body.ok === true, r);
expect("…all three platforms ran", ["instagram", "facebook", "tiktok"].every((p) => r.body.platforms[p] && r.body.platforms[p].status === 200), r.body);
expect("…and the heartbeat was stamped", beats.length === 1 && beats[0].name === "drain" && beats[0].detail.ok === true, beats);

beats = []; mode = { due: { ig_queue: [row("a", 0)] } };
r = await tick();
expect("a post failing its first try is a retry, not a red run", r.status === 200 && r.body.retrying === 1 && r.body.failed === 0, r.body);

beats = []; mode = { due: { ig_queue: [row("b", 2)], fb_queue: [row("c", 2)] } };
r = await tick();
expect("posts that used their last attempt turn the run red", r.status === 500 && r.body.failed === 2, r.body);
expect("…and say which posts and why", r.body.platforms.instagram.failures[0].id === "b" && /not connected/i.test(r.body.platforms.facebook.failures[0].error), r.body.platforms);
expect("…and the heartbeat records the failure", beats[0] && beats[0].detail.ok === false && beats[0].detail.failed === 2, beats);

beats = []; mode = { igDown: true };
r = await tick();
expect("a platform whose queue can't be read turns the run red", r.status === 500 && r.body.broken.includes("instagram"), r.body);
expect("…without stopping the other platforms", r.body.platforms.facebook.status === 200 && r.body.platforms.tiktok.status === 200, r.body.platforms);

// Like production: Node's IncomingMessage keeps `headers` as a getter on its prototype, which a
// spread/assign copy drops. The first live run failed exactly this way ("Bad cron key" x3).
{
  beats = []; mode = {};
  const proto = { get headers() { return { "x-volt-cron": "cron-secret", origin: "https://tshephos-lab.vercel.app" }; } };
  const req = Object.assign(Object.create(proto), { method: "GET", query: {}, socket: { remoteAddress: "9.9.9.200" } });
  let status = 0, body = null;
  await drain(req, { setHeader() {}, status(c) { status = c; return this; }, json(b) { body = b; return this; }, end() { return this; } });
  expect("headers on the request's prototype (as on Vercel) still reach every platform", status === 200 && Object.values(body.platforms).every((p) => p.status === 200), body);
}

beats = []; mode = { noHeartbeat: true };
r = await tick();
expect("no heartbeat table yet: posting still works and says so", r.status === 200 && r.body.heartbeat === "not-set-up", r.body);

console.log("Queue health:");
mode = { lastBeat: { at: new Date(Date.now() - 3 * 60000).toISOString(), detail: { ok: true } } };
r = await call(qh, { user: "thabo" });
expect("ran 3 min ago: healthy, and says when", r.status === 200 && r.body.summary.healthy === true && r.body.summary.lastDrainMinutesAgo === 3, r.body);
mode = { lastBeat: { at: new Date(Date.now() - 6 * 3600000).toISOString(), detail: { ok: true } } };
r = await call(qh, { user: "thabo" });
expect("ran 6 hours ago: stale, not healthy", r.body.summary.drainStale === true && r.body.summary.healthy === false, r.body.summary);
mode = { noHeartbeat: true };
r = await call(qh, { user: "thabo" });
expect("no heartbeat table: not counted against health", r.body.drain.notSetUp === true && r.body.summary.drainStale === false && r.body.summary.healthy === true, r.body);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
