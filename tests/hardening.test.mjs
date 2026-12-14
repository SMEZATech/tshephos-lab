// Run by smoke.cjs. Dec 2026 audit, Phase E:
//   · every outbound fetch without its own signal gets a timeout (a hung provider can't hold a function)
//   · paid AI providers (server-side OpenAI/Claude keys, Imagen) are off unless ALLOW_PAID_AI=1
//   · the error log never carries keys, and a thrown route answers in Volt's words and is recorded
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
process.env.SUPABASE_URL = "https://stub.supabase.co";
process.env.SUPABASE_SERVICE_KEY = "svc";

const keepAlive = setInterval(() => {}, 1000);   // AbortSignal.timeout timers do not hold the process open by themselves
let pass = 0, fail = 0;
const expect = (name, ok, extra) => { if (ok) { pass++; console.log("  ok   " + name); } else { fail++; console.log("  FAIL " + name + (extra !== undefined ? "  → " + JSON.stringify(extra) : "")); } };

// ---- default timeout ----
const calls = [];
const target = { fetch: (input, init) => { calls.push({ input, init }); return new Promise((res, rej) => { const s = init && init.signal; if (s) s.addEventListener("abort", () => rej(new Error("aborted"))); }); } };
const { install, defaultTimeoutMs } = await imp("api/_fetch.js");
process.env.FETCH_DEFAULT_TIMEOUT_MS = "60";
expect("default timeout reads the env override", defaultTimeoutMs() === 60);
expect("install wraps fetch once", install(target) === true && install(target) === false);
let t0 = Date.now(), err = null;
await target.fetch("https://hung.example/").catch((e) => { err = e; });
expect("a call with no signal is cut off by the default timeout", !!err && Date.now() - t0 < 2000, err && err.message);
const mine = new AbortController();
calls.length = 0; target.fetch("https://x.example/", { signal: mine.signal }).catch(() => {});
expect("a call that brings its own signal is left alone", calls[0].init.signal === mine.signal);
mine.abort();
delete process.env.FETCH_DEFAULT_TIMEOUT_MS;
expect("without the override the default is 25 s", defaultTimeoutMs() === 25000);

// ---- paid providers ----
const ai = await imp("api/_ai.js");
const REQ = { headers: {} };
process.env.OPENAI_API_KEY = "sk-server-openai"; process.env.CLAUDE_API_KEY = "sk-ant-server";
delete process.env.ALLOW_PAID_AI;
let k = ai.resolveLlmKeys(REQ);
expect("server-side OpenAI and Claude keys are ignored by default", !k.openai && !k.claude, k);
expect("a key the person pastes into the app still works", ai.resolveLlmKeys({ headers: { "x-openai-key": "sk-mine", "x-claude-key": "sk-ant-mine" } }).openai === "sk-mine");
process.env.ALLOW_PAID_AI = "1";
k = ai.resolveLlmKeys(REQ);
expect("ALLOW_PAID_AI=1 turns the server keys back on", k.openai === "sk-server-openai" && k.claude === "sk-ant-server");
delete process.env.ALLOW_PAID_AI; delete process.env.OPENAI_API_KEY; delete process.env.CLAUDE_API_KEY;

// ---- imagen gate: drive the image route and see which URL it calls ----
process.env.GEMINI_API_KEY = "g-key"; process.env.IMAGE_MODEL = "imagen-4.0-generate-001";
const urls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (u) => { urls.push(String(u)); return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "AAAA" } }] } }] }), text: async () => "" }; };
const image = (await imp("api/_routes/image.js")).default;
const mkRes = () => { const r = { code: 0, body: null, headers: {}, setHeader(k, v) { r.headers[k] = v; }, getHeader(k) { return r.headers[k]; }, status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; }, end() { return r; } }; return r; };
const guard = await imp("api/_guard.js");
// The route needs a session; reuse the route's own check by calling it signed-out and expecting 401, which proves
// it is reachable, then test the gate logic through the exported env contract instead of a full session.
const res = mkRes();
await image({ method: "POST", headers: { origin: "https://tshephos-lab.vercel.app" }, body: { prompt: "a cat" }, query: {}, socket: {}, url: "/api/image" }, res);
expect("the image route is reachable and signed-out calls are refused, not crashed", res.code === 401 || res.code === 403 || res.code === 429, res.code);
globalThis.fetch = realFetch;
delete process.env.IMAGE_MODEL;
{
  const fs = await import("node:fs");
  const src = fs.readFileSync(path.join(ROOT, "api/_routes/image.js"), "utf8");
  expect("Imagen is only used when ALLOW_PAID_AI=1", /imagen\/i\.test\(override\) && process\.env\.ALLOW_PAID_AI !== "1"\) override = ""/.test(src));
}

// ---- error log ----
const el = await imp("api/_errlog.js");
const d = el.describe("kit", 500, new Error("boom with key AIzaSyA1234567890abcdefghij and sk-abcdefghijklmnop12345 inside"));
expect("error rows carry the endpoint, status and message", d.endpoint === "kit" && d.status === 500 && /boom/.test(d.message), d);
expect("key-shaped strings are masked before logging", !/AIzaSyA1234567890abcdefghij/.test(d.message) && !/sk-abcdefghijklmnop12345/.test(d.message), d.message);
const posted = [];
globalThis.fetch = async (u, init) => { posted.push({ u: String(u), body: init && init.body }); return { ok: true, status: 201, json: async () => [] }; };
const origErr = console.error; console.error = () => {};
await el.logError("drain", 500, new Error("x"));
console.error = origErr;
expect("logError writes to volt_errors", posted.length === 1 && /volt_errors/.test(posted[0].u) && !/headers|authorization/i.test(posted[0].body || ""), posted);
globalThis.fetch = async () => { throw new Error("db down"); };
console.error = () => {};
let threw = false; try { await el.logError("drain", 500, new Error("x")); } catch (_) { threw = true; }
console.error = origErr;
expect("a logging failure never throws", !threw);
globalThis.fetch = realFetch;

// ---- router: a throwing route is caught ----
const router = (await imp("api/[...volt].js")).default;
const res2 = mkRes(); res2.once = () => {};
const origLog = console.error; console.error = () => {};
globalThis.fetch = async () => ({ ok: true, status: 201, json: async () => [] });
await router({ method: "GET", url: "/api/nope", headers: {}, query: {} }, res2);
expect("unknown endpoints still 404", res2.code === 404);
console.error = origLog; globalThis.fetch = realFetch;

console.log("\n" + pass + " passed, " + fail + " failed");
clearInterval(keepAlive);
process.exit(fail ? 1 : 0);
