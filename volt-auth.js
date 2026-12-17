/* Volt — real auth + per-user keys (v2, Supabase). © 2026 Tshepho Joel.
   Loaded on EVERY page (web + desktop). Gates the app on a real account, attaches the
   session token to every /api call, and on desktop passes the user's own provider keys.
   The public APP_KEY is retired — the server now requires a valid login instead. */
(function () {
  "use strict";

  /* ---------- brand config (Volt / Vantly) ----------
     ONE deployed codebase, TWO commercial identities. Which brand is active is decided at RUNTIME
     from the hostname this script is running on — never a build step, since these are plain static
     files served as-is (no bundler). Volt is the unconditional default: any hostname that isn't
     recognised as Vantly's falls straight through to today's exact Volt config, so Volt's own
     install (web + desktop, which serves pages from a local 127.0.0.1 origin, never this hostname)
     is byte-for-byte unaffected by any of this.
     Everything brand-specific lives HERE — visual chrome (gate/rail/settings text), which Supabase
     project owns the account data, and which deployment answers /api calls (see the fetch patch
     below) — so bringing up a new commercial brand is "add a row here", not "edit 15 files".
     VANTLY IS NOT LIVE YET: supabaseUrl/supabaseAnon/apiHost are deliberately blank placeholders
     until the Vantly Supabase + Vercel projects exist (Joel's own account-level steps — this repo
     has no ability to create either). Left blank on purpose rather than falling back to Volt's
     credentials: silently authenticating Vantly signups against VOLT's Supabase project would mix
     a future paying customer's data into Joel's own internal org — the one thing this whole
     multi-brand approach exists to avoid. Blank creds show a clear "not configured" gate instead of
     a broken or (worse) silently-wrong one. Fill in the three blanks below once those exist.
  */
  var BRANDS = {
    volt: {
      name: "Volt", wordmark: "Volt.", mark: "V",
      tagline: "SME South Africa’s marketing suite.",
      emailPlaceholder: "you@smesouthafrica.co.za",
      favicon: "", // unset = keep whatever <link rel=icon> each page already declares
      supabaseUrl: "https://ltnjjsadcvqmtczbtxii.supabase.co",
      supabaseAnon: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imx0bmpqc2FkY3ZxbXRjemJ0eGlpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODIxNDgyODIsImV4cCI6MjA5NzcyNDI4Mn0.3sUeA0nITk1BqPQZGrgluHqQNHm9jP6KlrRrsZG3Tps",
      apiHost: "https://tshephos-lab.vercel.app",
      // Footer bylines and the "what X has learned" strings read these instead of hardcoding a
      // name, so one brand's copy never shows up on the other's deployment.
      copyright: "Tshepho Joel",
      // admin.html reads this (window.voltBrandAdmins) instead of its own hardcoded list, so
      // "who can write org settings" lives in exactly one place per brand, same as everything else.
      adminEmails: ["joel@smesouthafrica.co.za", "joelbosega@gmail.com"],
    },
    vantly: {
      name: "Vantly", wordmark: "Vantly", mark: "V",
      tagline: "Your vantage point.",
      emailPlaceholder: "you@yourcompany.com",
      // The logomark from the brand guide, inlined as an SVG data URI so the tab icon ships with
      // the code rather than depending on a hosted file that could 404 on a fresh deployment.
      // Two ridgelines meeting at a summit with first light breaking over the join — the "vantage
      // point", on the ink ground so it holds against both light and dark browser chrome.
      favicon: "data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%20100%20100%27%3E%3Crect%20width%3D%27100%27%20height%3D%27100%27%20rx%3D%2722%27%20fill%3D%27%2312162a%27%2F%3E%3Cpolygon%20points%3D%2784%2C20%2073%2C20%2047%2C80%2055%2C80%27%20fill%3D%27%233a4070%27%2F%3E%3Cpolygon%20points%3D%2718%2C20%2029%2C20%2055%2C80%2047%2C80%27%20fill%3D%27%23e2924a%27%2F%3E%3Ccircle%20cx%3D%2750%27%20cy%3D%2740%27%20r%3D%277%27%20fill%3D%27%23f4c88b%27%2F%3E%3C%2Fsvg%3E",
      supabaseUrl: "https://wxiaumhgjzysivzaryuu.supabase.co",
      supabaseAnon: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind4aWF1bWhnanp5c2l2emFyeXV1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODg0OTEzODQsImV4cCI6MjEwNDA2NzM4NH0.EqmA8lDopq9ElNjnt2x5webSTueJ77FEyyiHrq9G-E8",
      apiHost: "https://vantly-xi.vercel.app", // update this once the real vantly.* domain is connected
      // Vantly's own admin — nothing to do with the SME South Africa list above.
      adminEmails: ["joelbosega@gmail.com"],
      copyright: "Vantly",
      // Modules that are OFF by default for this brand, hidden at the brand level rather than
      // left for an admin to switch off by hand. Joel's call: Vantly ships Create/Design/Video
      // first and the Publish + Measure families aren't commercially ready. An org CAN still turn
      // one back on from Admin (an explicit `true` in org settings wins over this list), so this
      // is a default, not a lock. Volt has no such field, so nothing changes there.
      hiddenModules: ["email", "schedule", "analytics"],
      // The Brand Kit a brand-new org sees before it has saved one of its own. Volt's pages
      // hardcode SME South Africa here, which is right for Volt and badly wrong for a Vantly
      // customer — their first visit would present someone else's company as their own brand.
      // Every field the pages read has to be present, not just the obvious ones: Object.assign
      // merges this OVER the hardcoded kit, so any key left out here keeps SME South Africa's
      // value — `voice` especially, which would otherwise steer a paying customer's copy toward
      // "South African SME founders".
      defaultBrandKit: {
        id: "vantly", name: "Your brand", primary: "#e2924a", secondary: "#12162a",
        tag: "", cta: "Learn more", url: "", logo: "",
        voice: "Clear, confident and useful. Plain language, short sentences, no hype or jargon. Writes like a capable specialist who respects the reader's time.",
      },
      // Full visual identity — see the Vantly Brand Identity artifact for the reasoning (dusk-to-
      // dawn palette, Fraunces + Public Sans, "vantage point" as two ridgelines meeting at first
      // light). Volt has no `theme` field at all, which is what keeps this whole block a no-op for
      // Volt's own deployment (see injectBrandStyles() below) rather than something to keep in sync.
      theme: {
        fontLink: "https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,440;0,9..144,600;0,9..144,800;1,9..144,440&family=Public+Sans:wght@400;500;600;700;800&display=swap",
        fd: "'Fraunces',Georgia,serif", fb: "'Public Sans',system-ui,sans-serif",
        bg: "#12162a", surface: "#191d36", surface2: "#212752",
        border: "rgba(244,239,230,.09)", border2: "rgba(244,239,230,.17)",
        text: "#f4efe6", dim: "#a29cc2", faint: "#6d688a",
        accent: "#e2924a", accentPress: "#c97a35", accentHi: "#f4c88b",
        // The same copper as `accent`, as a bare RGB triplet. Every page tints the accent for
        // glows/focus rings/badges via rgba(...) literals, which can't take a hex — those now read
        // rgba(var(--accent-rgb,182,255,61),alpha), so this one value re-points all 61 of them.
        accentRgb: "226,146,74",
        good: "#6bd39a", mid: "#f0b95e", low: "#e8746f", info: "#8ab4d8",
        glow1: "rgba(226,146,74,.14)", glow2: "rgba(58,64,112,.22)", glow3: "rgba(226,146,74,.06)",
        // Studio-only: it uses solid hex borders and three distinct panel depths where the other
        // pages use rgba tokens and two, so these have no equivalent in the block above.
        surfaceIn: "#0e1226", surfaceAlt: "#1b2040", surfaceHover: "#242a54",
        borderSolid: "#2b3057", borderHover: "#3d4478",
        // Every page also hardcodes a family of near-black Volt hexes that no token reached —
        // input wells, raised panels, card gradient ends, progress tracks. Those now read
        // var(--ink-*, <original Volt hex>), so these eight values re-point all ~227 of them and
        // a brand with no theme keeps its own literals untouched.
        ink: "#12162a", inkIn: "#0e1226", inkRaise: "#191d36", inkDeep: "#151a31",
        inkCard: "#161b33", inkTrack: "#212752", inkLine: "#2b3057", inkAbyss: "#0a0d1c",
      },
    },
  };
  function detectBrand() {
    try {
      var h = String(location.hostname || "").toLowerCase();
      if (h.indexOf("vantly") !== -1) return BRANDS.vantly;
    } catch (e) {}
    return BRANDS.volt;
  }
  var BRAND = detectBrand();
  // Deliberately NOT "|| BRANDS.volt.supabaseUrl" — an unconfigured Vantly must fail closed with a
  // clear message (see init()), never silently authenticate against Volt's real production project.
  var SUPABASE_URL = BRAND.supabaseUrl;
  var SUPABASE_ANON = BRAND.supabaseAnon;
  var BRAND_READY = !!(SUPABASE_URL && SUPABASE_ANON);
  window.voltBrandAdmins = BRAND.adminEmails || []; // admin.html's owner check reads this
  // Studio builds its whole palette through a Tailwind config object evaluated inline, so it can't
  // be re-skinned by CSS overrides alone the way the token-based pages can. It reads this instead —
  // this file loads first in <head>, so the value is always here before that config runs. Null for
  // Volt, which keeps Studio's own lime config exactly as written.
  window.voltBrandTheme = BRAND.theme || null;
  // Static markup fills these through [data-brand-name] / [data-brand-copyright] (see
  // applyBrandChrome); JS-built strings read the globals directly.
  window.voltBrandName = BRAND.name;
  window.voltBrandCopyright = BRAND.copyright || BRAND.name;
  window.voltBrandDefaultKit = BRAND.defaultBrandKit || null;
  // guide.html reads these to describe THIS brand's setup rather than Volt's.
  window.voltBrandApiHost = BRAND.apiHost || "";
  window.voltBrandEmailPlaceholder = BRAND.emailPlaceholder || "";
  window.voltBrandHiddenModules = BRAND.hiddenModules || [];
  var KEYS_LS = "volt_keys_v1";
  var sb = null, session = null;

  var KEYS = {
    gemini:     { label: "Google Gemini", sub: "Primary AI + captions + images · free", url: "https://aistudio.google.com/apikey" },
    gemini2:    { label: "Google Gemini (2nd key)", sub: "A 2nd Gemini key from ANOTHER Google account = separate free quota", url: "https://aistudio.google.com/apikey" },
    groq:       { label: "Groq", sub: "Fast AI fallback + Whisper captions · free", url: "https://console.groq.com/keys" },
    cerebras:   { label: "Cerebras", sub: "Very fast AI fallback · free tier", url: "https://cloud.cerebras.ai/" },
    openrouter: { label: "OpenRouter", sub: "AI fallback, many free models · free key", url: "https://openrouter.ai/keys" },
    mistral:    { label: "Mistral", sub: "AI fallback · free tier", url: "https://console.mistral.ai/api-keys/" },
    openai:     { label: "OpenAI", sub: "AI fallback (uses your credits)", url: "https://platform.openai.com/api-keys" },
    postiz:     { label: "Postiz", sub: "Live analytics, top posts & scheduling", url: "https://postiz.com" },
    kit:        { label: "Kit", sub: "Newsletters + email stats", url: "https://app.kit.com/account_settings/developer_settings" },
    wpUrl:      { label: "WordPress site URL", sub: "Hosts images (Studio → Scheduler, Email uploads)", url: "https://wordpress.org", ph: "https://smesouthafrica.co.za" },
    wpUser:     { label: "WordPress username", sub: "Your WP login username", url: "" },
    wpKey:      { label: "WordPress application password", sub: "WP → Users → Profile → Application Passwords", url: "https://wordpress.org/documentation/article/application-passwords/" },
  };
  // Providers that feed the AI failover chain (order = try order). Others (postiz/kit) are service keys.
  var AI_PROVIDERS = ["gemini", "gemini2", "groq", "cerebras", "openrouter", "mistral", "openai"];

  function isDesktop() { return !!window.voltNative; }

  /* ---------- same-origin asset URLs ----------
     Studio/Video/Freeform fetch external images (brand logos, featured images, scraped og:images)
     and hand the BYTES to the canvas worker. Cross-origin fetch needs CORS headers, and the place
     most of these actually live — WordPress uploads — sends none. It only ever worked because the
     desktop shell ran with webSecurity OFF, which is a real hole: remote pages executing with
     same-origin enforcement disabled, on a machine holding the user's API keys.
     voltAsset() routes those loads through /api/scrape?img=1 so they arrive from OUR origin. Then
     nothing depends on webSecurity being off and it can be turned back on.
     Pass-through (never proxied): data:/blob: URLs, and anything already on this origin. */
  window.voltAsset = function (url) {
    var u = String(url || "");
    if (!u || /^(data:|blob:)/i.test(u)) return u;
    if (!/^https?:\/\//i.test(u)) return u;                       // relative — already ours
    try { if (new URL(u, location.href).origin === location.origin) return u; } catch (e) {}
    // volt-auth.js ships byte-identical to every target (build-sync does NOT rewrite it), so the
    // base is resolved at runtime: origin-relative when we're already on a Volt origin — which
    // keeps preview deployments and local dev working — and absolute otherwise.
    var ours = /(^|\.)tshephos-lab[^.]*\.vercel\.app$/.test(location.hostname)
            || location.hostname === "localhost" || location.hostname === "127.0.0.1";
    var base = ours ? "/api/scrape" : "https://tshephos-lab.vercel.app/api/scrape";
    return base + "?img=1&url=" + encodeURIComponent(u);
  };
  function getKeys() { try { return JSON.parse(localStorage.getItem(KEYS_LS) || "{}"); } catch (e) { return {}; } }
  function saveKeys(k) { try { localStorage.setItem(KEYS_LS, JSON.stringify(k)); } catch (e) {} }
  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
  function firstName(email) { var n = String(email || "").split("@")[0].split(/[._-]+/)[0]; return n ? n.charAt(0).toUpperCase() + n.slice(1) : "there"; }

  /* ---------- fetch patch: attach the session token (+ desktop keys) to backend calls ---------- */
  function ollamaCfg() { try { return JSON.parse(localStorage.getItem("volt_ollama") || "{}"); } catch (e) { return {}; } }
  // Volt Brain beacon — record what the user does with generated content. Fire-and-forget,
  // never blocks or errors a user action. Goes through the patched fetch (adds the Bearer).
  window.voltEvent = function (contentId, event, detail) {
    try {
      fetch("https://tshephos-lab.vercel.app/api/brain", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "event", contentId: contentId || null, event: event, detail: detail || {} }),
        keepalive: true,
      }).catch(function () {});
    } catch (e) {}
  };
  /* ---------- crash reporting: a break for ANY user is visible to us, not just the one who hits it.
     Fire-and-forget, deduped, capped — never interferes with the page. ---------- */
  (function () {
    var sent = {}, count = 0, MAX = 8;
    function report(kind, msg, extra) {
      try {
        msg = String(msg || "").slice(0, 300);
        if (!msg || count >= MAX) return;
        var key = kind + "|" + msg;
        if (sent[key]) return;
        sent[key] = 1; count++;
        var page = (location.pathname.split("/").pop() || "index.html");
        fetch("https://tshephos-lab.vercel.app/api/brain", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "event", contentId: null, event: "client_error",
            detail: Object.assign({ kind: kind, message: msg, page: page, ua: navigator.userAgent.slice(0, 120) }, extra || {}) }),
          keepalive: true,
        }).catch(function () {});
      } catch (e) {}
    }
    window.addEventListener("error", function (e) {
      report("error", e && e.message, { src: e && e.filename ? String(e.filename).split("/").pop() : "", line: e && e.lineno });
    });
    window.addEventListener("unhandledrejection", function (e) {
      var r = e && e.reason;
      report("unhandledrejection", r && (r.message || r), {});
    });
    window.voltReportError = report;
  })();

  var _fetch = window.fetch ? window.fetch.bind(window) : null;
  if (_fetch) {
    // Local AI: when enabled on desktop, run Copy/Email generation on the user's Ollama.
    // Server builds the prompt + parses the result; only the LLM call runs locally (free).
    // Returns a Promise<Response> or null (null = use the normal cloud path).
    var runOllama = function (input, init, body, cfg) {
      return _fetch(input, Object.assign({}, init, { body: JSON.stringify(Object.assign({}, body, { mode: "build" })) }))
        .then(function (br) { if (!br.ok) return br; return br.json().then(function (built) {
          return window.voltNative.ollama({ url: cfg.url, model: cfg.model || "llama3.1", system: built.system, prompt: built.prompt, temperature: built.temperature })
            .then(function (out) {
              if (!out || !out.ok) return _fetch(input, init); // graceful fallback to cloud
              return _fetch(input, Object.assign({}, init, { body: JSON.stringify({ task: body.task, mode: "parse", raw: out.text }) }));
            });
        }); })
        .catch(function () { return _fetch(input, init); });
    };
    var maybeOllama = function (url, input, init) {
      if (!isDesktop() || !(window.voltNative && typeof window.voltNative.ollama === "function")) return null;
      var cfg = ollamaCfg(); if (!cfg.on) return null;
      if (!/\/api\/generate\b/.test(url)) return null;
      var bodyStr = (init && typeof init.body === "string") ? init.body : null; if (!bodyStr) return null;
      var body; try { body = JSON.parse(bodyStr); } catch (e) { return null; }
      var task = (body && body.task) || "copy";
      if (task !== "copy" && task !== "email") return null; // v1: only these run locally
      return runOllama(input, init, body, cfg);
    };
    // Every page on this codebase hardcodes its API calls as an ABSOLUTE
    // "https://tshephos-lab.vercel.app/api/..." URL rather than a relative "/api/...". That's
    // deliberate, not an oversight — the desktop app serves these same pages from a local
    // 127.0.0.1 server (see webSecurity's own comment elsewhere), where a relative path would hit
    // the wrong origin entirely. So a brand-aware deployment can't fix this by editing 15 files'
    // worth of URL constants to be relative; it has to rewrite the HOST at the one place every one
    // of those calls already passes through on its way out. A no-op for Volt (its apiHost equals
    // the literal already baked into every page) and for desktop (never Vantly's hostname).
    var API_REWRITE_FROM = BRANDS.volt.apiHost;
    var API_REWRITE_TO = (BRAND !== BRANDS.volt && BRAND.apiHost) ? BRAND.apiHost : null;
    function rewriteApiHost(input) {
      if (!API_REWRITE_TO) return input;
      if (typeof input === "string" && input.indexOf(API_REWRITE_FROM) === 0) {
        return API_REWRITE_TO + input.slice(API_REWRITE_FROM.length);
      }
      if (input && typeof input === "object" && typeof input.url === "string" && input.url.indexOf(API_REWRITE_FROM) === 0) {
        return new Request(API_REWRITE_TO + input.url.slice(API_REWRITE_FROM.length), input);
      }
      return input;
    }
    window.fetch = function (input, init) {
      input = rewriteApiHost(input);
      var url = (typeof input === "string") ? input : ((input && input.url) || "");
      if (/\/api\//.test(url)) {
        init = init || {};
        var h = new Headers(init.headers || (typeof input !== "string" && input.headers) || {});
        if (session && session.access_token) h.set("Authorization", "Bearer " + session.access_token);
        if (isDesktop()) {
          h.set("x-client", "desktop");
          var k = getKeys();
          if (k.gemini) h.set("x-gemini-key", String(k.gemini).trim());
          if (k.gemini2) h.set("x-gemini-key-2", String(k.gemini2).trim());
          if (k.groq) h.set("x-groq-key", String(k.groq).trim());
          if (k.cerebras) h.set("x-cerebras-key", String(k.cerebras).trim());
          if (k.openrouter) h.set("x-openrouter-key", String(k.openrouter).trim());
          if (k.mistral) h.set("x-mistral-key", String(k.mistral).trim());
          if (k.openai) h.set("x-openai-key", String(k.openai).trim());
          if (k.postiz) h.set("x-postiz-key", String(k.postiz).trim());
          if (k.postizUrl) h.set("x-postiz-url", String(k.postizUrl).trim());
          if (k.kit) h.set("x-kit-key", String(k.kit).trim());
          if (k.wpUrl) h.set("x-wp-url", String(k.wpUrl).trim());
          if (k.wpUser) h.set("x-wp-user", String(k.wpUser).trim());
          if (k.wpKey) h.set("x-wp-key", String(k.wpKey).trim());
        }
        init.headers = h;
      }
      var oll = maybeOllama(url, input, init);
      if (oll) return oll;
      var p = _fetch(input, init);
      // If the SERVER refuses this session (an account outside the allowed domain, or an unconfirmed
      // email), say so and return to the sign-in screen. Without this a Google sign-in from any
      // address loaded the whole app shell and then every tool failed with a bare 401 — a worse dead
      // end than being told up front.
      if (/\/api\//.test(url)) {
        p = p.then(function (resp) {
          if (resp && resp.status === 401) {
            try { resp.clone().json().then(function (b) { refuseSession(b && b.code); }).catch(function () {}); } catch (e) {}
          }
          return resp;
        });
      }
      return p;
    };
  }
  var _authRefusal = null, _refusing = false;
  function refuseSession(code) {
    if (_refusing || (code !== "NOT_AUTHORIZED" && code !== "EMAIL_UNCONFIRMED")) return;
    _refusing = true;
    _authRefusal = code === "EMAIL_UNCONFIRMED"
      ? "Please confirm your email address first. We sent you a link — check your inbox (and spam), then sign in again."
      : "Volt is invite-only for now, so this account can’t be used yet. To join the waitlist, email info@smesouthafrica.co.za.";
    try { if (sb) sb.auth.signOut(); else showGate(); } catch (e) { showGate(); }
  }

  /* ---------- styles ---------- */
  var CSS = '' +
    '#va-gate,#va-modal,#va-reset,#va-welcome{position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(6,7,10,.92);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);font-family:"Plus Jakarta Sans",system-ui,sans-serif;}' +
    '#va-modal,#va-reset,#va-welcome{z-index:100001;}' +
    '.va-tips{display:flex;flex-direction:column;gap:14px;margin:2px 0 6px;}' +
    '.va-tip{display:flex;gap:13px;align-items:flex-start;}' +
    '.va-tip-i{width:34px;height:34px;flex:none;display:grid;place-items:center;border-radius:10px;background:#0D0F15;border:1px solid rgba(255,255,255,.1);color:#B6FF3D;font-family:"JetBrains Mono",monospace;font-size:14px;font-weight:700;}' +
    '.va-tip-h{font-weight:700;font-size:14.5px;color:#ECEEF3;}' +
    '.va-tip-s{font-size:12.5px;color:#888F9D;line-height:1.45;}' +
    '.va-forgot{display:block;width:100%;margin-top:12px;background:none;border:none;color:#7FC8FF;font-family:"JetBrains Mono",monospace;font-size:11.5px;letter-spacing:.03em;cursor:pointer;text-align:center;}' +
    '.va-forgot:hover{color:#B6FF3D;text-decoration:underline;}' +
    // Google's own button spec (white fill, their 4-colour "G", 1px #747775 border) — this is
    // the one place brand tokens don't apply: Google's identity guidelines require their mark
    // rendered as issued, not recoloured to match the host product.
    '.va-google{width:100%;display:flex;align-items:center;justify-content:center;gap:10px;background:#fff;color:#1f1f1f;border:1px solid #747775;border-radius:11px;padding:11px 13px;font-family:"Plus Jakarta Sans",system-ui,sans-serif;font-weight:600;font-size:14.5px;cursor:pointer;transition:background .15s,box-shadow .15s;}' +
    '.va-google:hover{background:#f7f7f7;box-shadow:0 1px 2px rgba(0,0,0,.15);}' +
    '.va-google:disabled{opacity:.6;cursor:not-allowed;}' +
    '.va-divider{display:flex;align-items:center;gap:12px;margin:18px 0;color:#5B616D;font-family:"JetBrains Mono",monospace;font-size:11px;letter-spacing:.08em;text-transform:uppercase;}' +
    '.va-divider::before,.va-divider::after{content:"";flex:1;height:1px;background:rgba(255,255,255,.1);}' +
    '.va-card{width:100%;max-width:430px;background:linear-gradient(180deg,#14171F,#0f1218);border:1px solid rgba(255,255,255,.1);border-radius:22px;padding:30px;box-shadow:0 30px 80px -30px rgba(0,0,0,.9);color:#ECEEF3;}' +
    '.va-logo{font-family:"Unbounded","Plus Jakarta Sans",sans-serif;font-weight:800;font-size:32px;letter-spacing:-.02em;margin:0;}.va-logo .d{color:#B6FF3D;}' +
    '.va-sub{color:#888F9D;font-size:14px;margin:6px 0 20px;line-height:1.5;}' +
    '.va-lbl{display:block;font-family:"JetBrains Mono",monospace;font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888F9D;font-weight:700;margin:14px 0 6px;}' +
    '.va-input{width:100%;box-sizing:border-box;background:#0D0F15;border:1px solid rgba(255,255,255,.14);border-radius:11px;padding:12px 13px;color:#ECEEF3;font-family:inherit;font-size:14.5px;outline:none;transition:border-color .15s;}' +
    '.va-input:focus{border-color:#B6FF3D;}' +
    '.va-row{display:flex;gap:10px;margin-top:18px;}' +
    '.va-btn{flex:1;font-family:inherit;font-weight:800;font-size:14.5px;border:none;border-radius:11px;padding:13px;cursor:pointer;transition:transform .1s,opacity .15s;}' +
    '.va-btn:active{transform:translateY(1px);}.va-btn:disabled{opacity:.5;cursor:not-allowed;}' +
    '.va-primary{background:#B6FF3D;color:#0A0B0F;}.va-ghost{background:transparent;border:1px solid rgba(255,255,255,.14);color:#ECEEF3;}' +
    '.va-ghost:hover{border-color:#FF7C7C;color:#FF7C7C;}' +
    '.va-err{color:#FF7C7C;font-size:12.5px;margin-top:12px;min-height:14px;}' +
    '.va-foot{text-align:center;color:#4f5562;font-family:"JetBrains Mono",monospace;font-size:10.5px;letter-spacing:.05em;margin:18px 0 0;}' +
    '.va-keys{margin-top:20px;border-top:1px solid rgba(255,255,255,.09);padding-top:16px;}.va-keys-h{font-weight:800;font-size:14px;margin:0 0 4px;}.va-keys-note{color:#5B616D;font-size:12px;line-height:1.5;margin:0 0 14px;}' +
    '.va-field{margin-bottom:13px;}.va-field .nm{font-weight:700;font-size:13.5px;color:#ECEEF3;}.va-field .pw{font-size:11px;color:#5B616D;font-weight:400;}.va-get{font-family:"JetBrains Mono",monospace;font-size:10.5px;font-weight:700;color:#B6FF3D;text-decoration:none;float:right;}' +
    '.va-saved{color:#57E39A;font-size:12.5px;margin-top:10px;min-height:14px;text-align:center;}' +
    '#va-badge{position:fixed;top:14px;right:16px;z-index:90000;display:flex;align-items:center;gap:8px;background:rgba(20,23,31,.85);backdrop-filter:blur(6px);border:1px solid rgba(255,255,255,.12);border-radius:100px;padding:5px 6px 5px 13px;font-family:"Plus Jakarta Sans",sans-serif;}' +
    '#va-badge .who{font-size:12.5px;font-weight:700;color:#ECEEF3;}' +
    '#va-refresh,#va-gear{width:30px;height:30px;border-radius:50%;border:1px solid rgba(255,255,255,.14);background:#0D0F15;color:#B6FF3D;font-size:14px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:all .18s;}' +
    '#va-refresh:hover{background:#B6FF3D;color:#0A0B0F;transform:rotate(90deg);}#va-gear:hover{background:#B6FF3D;color:#0A0B0F;}' +
    '#va-toast{position:fixed;top:58px;right:16px;z-index:99999;background:#14171F;border:1px solid rgba(182,255,61,.4);color:#ECEEF3;font-family:"Plus Jakarta Sans",sans-serif;font-size:13px;font-weight:700;padding:10px 14px;border-radius:10px;box-shadow:0 12px 30px -10px rgba(0,0,0,.7);opacity:0;transition:opacity .2s;}#va-toast.show{opacity:1;}' +
    // ---- Volt left rail — the app's only navigation surface. Collapsed it is 72px of icons;
    // hovering expands it to 232px AS AN OVERLAY (position:fixed, so the page never reflows),
    // revealing group headers and full labels. Two real problems drove this shape:
    //   1. HEIGHT. The old 50px labelled tiles + 4 footer tiles needed 928px of vertical space.
    //      A 1366x768 laptop has ~660px, so ~5 modules sat below the fold — and because the
    //      scrollbar was hidden (width:0) nothing on screen hinted they existed. Now ~570px.
    //   2. SCENT. 11 modules in one flat column said nothing about which tool did what; they are
    //      now grouped Create / Design / Video / Publish / Measure.
    // Guide, Settings and Check-for-updates moved into the account menu, where people look for
    // them anyway — that is what bought the height back without hiding any module.
    'body{padding-left:72px !important;}' +
    '.topbar,.nav-tabs,#va-badge{display:none !important;}' +
    '#va-rail{position:fixed;left:0;top:0;bottom:0;width:72px;z-index:90000;background:linear-gradient(180deg,#0e1016,#0a0b0f);border-right:1px solid rgba(255,255,255,.08);display:flex;flex-direction:column;padding:12px 10px 10px;overflow-y:auto;overflow-x:hidden;transition:width .18s cubic-bezier(.2,.7,.2,1);font-family:"Plus Jakarta Sans",system-ui,sans-serif;}' +
    '#va-rail:hover{width:232px;box-shadow:24px 0 60px -30px rgba(0,0,0,.9);}' +
    '#va-rail::-webkit-scrollbar{width:0;}' +
    '#va-rail .r-logo{display:flex;align-items:center;gap:10px;height:32px;padding:0 7px;margin-bottom:8px;text-decoration:none;flex:none;overflow:hidden;}' +
    '#va-rail .r-logo .m{width:30px;height:30px;flex:none;border-radius:9px;background:#B6FF3D;color:#0A0B0F;display:grid;place-items:center;font-family:"Unbounded",system-ui;font-weight:800;font-size:16px;}' +
    '#va-rail .r-logo .lb{font-family:"Unbounded",system-ui;font-weight:800;font-size:16px;color:#ECEEF3;white-space:nowrap;opacity:0;transition:opacity .14s;}' +
    '#va-rail:hover .r-logo .lb{opacity:1;}' +
    '.r-grp{font-family:"JetBrains Mono",monospace;font-size:9px;letter-spacing:.14em;text-transform:uppercase;color:#4E5563;padding:0 9px;white-space:nowrap;opacity:0;height:0;overflow:hidden;transition:opacity .14s;flex:none;}' +
    '#va-rail:hover .r-grp{opacity:1;height:22px;line-height:26px;}' +
    '.r-gap{height:8px;flex:none;}#va-rail:hover .r-gap{height:2px;}' +
    '.r-tile{position:relative;display:flex;align-items:center;gap:12px;height:36px;padding:0 9px;border-radius:10px;color:#8C93A2;cursor:pointer;text-decoration:none;flex:none;transition:background .13s,color .13s;}' +
    '.r-tile .ic{width:20px;height:20px;flex:none;display:block;}.r-tile .ic svg{width:20px;height:20px;display:block;}' +
    '.r-tile .lb{font-size:13.5px;font-weight:600;white-space:nowrap;opacity:0;transition:opacity .14s;}' +
    '.r-tile .lb em{font-style:normal;font-weight:400;color:#5B616D;}' +
    '#va-rail:hover .r-tile .lb{opacity:1;}' +
    '.r-tile:hover{background:rgba(255,255,255,.06);color:#ECEEF3;}' +
    '.r-tile.on{background:rgba(182,255,61,.13);color:#B6FF3D;}' +
    '.r-tile.on::before{content:"";position:absolute;left:-10px;top:9px;bottom:9px;width:3px;border-radius:0 3px 3px 0;background:#B6FF3D;}' +
    '#va-rail .r-spacer{flex:1;min-height:6px;}' +
    '#va-rail .r-av{display:flex;align-items:center;gap:11px;height:40px;padding:0 6px;border-radius:10px;cursor:pointer;flex:none;}' +
    '#va-rail .r-av:hover{background:rgba(255,255,255,.06);}' +
    '#va-rail .r-av .cir{width:30px;height:30px;flex:none;border-radius:50%;background:linear-gradient(135deg,#B6FF3D,#57E39A);color:#0A0B0F;display:grid;place-items:center;font-weight:800;font-size:12.5px;font-family:"Unbounded",sans-serif;}' +
    '#va-rail .r-av .lb{font-size:12.5px;font-weight:600;color:#B9BFCB;white-space:nowrap;opacity:0;transition:opacity .14s;}' +
    '#va-rail:hover .r-av .lb{opacity:1;}' +
    // The account menu is appended to BODY, not into the rail: the rail is a scrolling box, and a
    // popover nested inside one gets clipped by its own overflow.
    '#va-pop{position:fixed;left:8px;z-index:90001;width:212px;background:#161A22;border:1px solid rgba(255,255,255,.13);border-radius:13px;padding:6px;box-shadow:0 20px 50px -14px rgba(0,0,0,.85);font-family:"Plus Jakarta Sans",system-ui,sans-serif;}' +
    '#va-pop .em{font-size:11px;color:#5B616D;padding:5px 10px 7px;font-family:"JetBrains Mono",monospace;overflow:hidden;text-overflow:ellipsis;}' +
    '#va-pop a,#va-pop button{display:flex;align-items:center;gap:10px;width:100%;box-sizing:border-box;padding:9px 10px;border-radius:9px;color:#C3C9D4;font-size:13px;font-weight:600;text-decoration:none;background:none;border:none;cursor:pointer;font-family:inherit;text-align:left;}' +
    '#va-pop a svg,#va-pop button svg{width:17px;height:17px;flex:none;}' +
    '#va-pop a:hover,#va-pop button:hover{background:rgba(255,255,255,.07);color:#ECEEF3;}' +
    '#va-pop .sep{height:1px;background:rgba(255,255,255,.09);margin:5px 4px;}' +
    '@media(max-width:640px){body{padding-left:0 !important;padding-bottom:62px !important;}#va-rail{flex-direction:row;align-items:center;top:auto;bottom:0;width:100% !important;height:62px;padding:0 6px;border-right:none;border-top:1px solid rgba(255,255,255,.08);overflow-x:auto;overflow-y:hidden;box-shadow:none !important;}#va-rail .r-logo,#va-rail .r-spacer,.r-grp,.r-gap{display:none !important;}.r-tile{height:48px;min-width:54px;justify-content:center;padding:0 10px;}.r-tile .lb,#va-rail .r-av .lb{display:none;}.r-tile.on::before{left:8px;right:8px;top:auto;bottom:2px;width:auto;height:3px;border-radius:3px 3px 0 0;}#va-pop{left:8px;right:8px;width:auto;}}';

  function injectCSS() { injectRainCSS(); if (document.getElementById("va-style")) return; var st = document.createElement("style"); st.id = "va-style"; st.textContent = CSS; document.head.appendChild(st); }

  // The one page-chrome detail volt-auth.js doesn't itself draw: each page's own <title>Volt —
  // X</title>. Rewriting it here (rather than editing every page's <head>) keeps this file the
  // single place a new brand gets wired up. Zero-op for Volt — every page's title already reads
  // "Volt — X", so the replace is a no-op string-for-itself swap, and the early return skips it
  // entirely anyway. BRAND.favicon is blank for both brands today (no icon asset made yet for
  // either); the hook is wired and ready for whenever one is supplied.
  function applyBrandChrome() {
    // Runs for EVERY brand, before the Volt early-return below. These placeholders are empty in
    // the markup, so skipping this leaves a hole where the product name should be — Volt's own
    // footer read "© 2026  · All rights reserved" until this moved above the guard.
    // Static copy that names the product. Pages write <span data-brand-name></span> rather than
    // the literal word, so the same markup reads "Volt" or "Vantly" with no per-brand template.
    try {
      [].forEach.call(document.querySelectorAll("[data-brand-name]"), function (el) { el.textContent = BRAND.name; });
      [].forEach.call(document.querySelectorAll("[data-brand-copyright]"), function (el) { el.textContent = BRAND.copyright || BRAND.name; });
    } catch (e) {}
    if (BRAND === BRANDS.volt) return;
    try {
      if (document.title && /^Volt\b/.test(document.title)) document.title = document.title.replace(/^Volt\b/, BRAND.name);
      // Copy Lab's own hero heading spells the brand name out as page content, not chrome — the
      // one such case found across Copy Lab/Campaign/SmartClip (Campaign and SmartClip's headings
      // were already brand-neutral copy). Rewritten by id rather than by matching "Volt" as text,
      // so it can't accidentally catch something that isn't actually the wordmark. The trailing
      // accent-coloured "." is Volt's own convention (from BRAND.wordmark ending in "."); Vantly's
      // wordmark has none, so the dot span is hidden rather than left dangling off "Vantly".
      var hero = document.getElementById("pageHeroLogo");
      if (hero && hero.firstChild && hero.firstChild.nodeType === 3) {
        hero.firstChild.textContent = BRAND.name;
        if (BRAND.wordmark.slice(-1) !== ".") { var dot = hero.querySelector(".accent"); if (dot) dot.style.display = "none"; }
      }
    } catch (e) {}
    if (BRAND.favicon) {
      try {
        var link = document.querySelector('link[rel="icon"]') || document.createElement("link");
        link.rel = "icon"; link.href = BRAND.favicon;
        if (!link.parentNode) document.head.appendChild(link);
      } catch (e) {}
    }
    injectBrandStyles();
  }

  // Full visual reskin, driven entirely by BRAND.theme — a no-op whenever that field is absent
  // (Volt has none). Two layers, because the app's colour system has two layers:
  //   1. Every page (Copy Lab, Campaign, SmartClip — Studio uses a different system, not covered
  //      here yet) already defines its OWN `:root{ --bg / --accent / --fd / ... }` tokens. Redefining
  //      those with `!important` re-skins all of them from this one file, with zero per-page edits.
  //   2. volt-auth.js's OWN injected CSS (the rail, the sign-in gate, popovers, the command palette)
  //      only threads a handful of rules through `var(--accent, #B6FF3D)` — most of it hardcodes the
  //      lime hex directly, since the rail predates this file having any notion of a second brand.
  //      Those need their OWN explicit overrides, listed out below rather than guessed at.
  // `!important` throughout is load-bearing, not decoration: this script runs and can inject before
  // the page's own <style> block has even been parsed (it's the first thing in <head>), so without
  // it a later same-specificity rule from the page would simply win the cascade and silently undo
  // this whole block.
  function injectBrandStyles() {
    var t = BRAND.theme; if (!t) return;
    if (t.fontLink && !document.querySelector('link[data-brand-font]')) {
      var fl = document.createElement("link"); fl.rel = "stylesheet"; fl.href = t.fontLink; fl.setAttribute("data-brand-font", "1");
      document.head.appendChild(fl);
    }
    if (document.getElementById("va-brand-theme")) return;
    var css =
      ":root{" +
        "--bg:" + t.bg + " !important;--surface:" + t.surface + " !important;--surface-2:" + t.surface2 + " !important;" +
        "--border:" + t.border + " !important;--border-2:" + t.border2 + " !important;" +
        "--text:" + t.text + " !important;--dim:" + t.dim + " !important;--faint:" + t.faint + " !important;" +
        "--accent:" + t.accent + " !important;--accent-press:" + t.accentPress + " !important;" +
        "--good:" + t.good + " !important;--mid:" + t.mid + " !important;--low:" + t.low + " !important;--info:" + t.info + " !important;" +
        "--fd:" + t.fd + " !important;--fb:" + t.fb + " !important;" +
        // Studio's markup carries ~18 inline style="color:#B6FF3D" attributes that no selector can
        // reach. Those now read var(--vt-accent,#B6FF3D) instead, so defining it here re-points all
        // of them at once; leaving it undefined (Volt) means every one falls back to its own lime.
        "--ink:" + t.ink + " !important;--ink-in:" + t.inkIn + " !important;--ink-raise:" + t.inkRaise + " !important;" +
        "--ink-deep:" + t.inkDeep + " !important;--ink-card:" + t.inkCard + " !important;--ink-track:" + t.inkTrack + " !important;" +
        "--ink-line:" + t.inkLine + " !important;--ink-abyss:" + t.inkAbyss + " !important;" +
        "--vt-accent:" + t.accent + ";--vt-display:" + t.fd + ";--accent-rgb:" + t.accentRgb + ";" +
      "}" +
      // the decorative ambient glow every one of these pages paints behind .wrap — hardcoded lime/
      // blue rgba literals, not tokens, so it needs its own rule rather than riding the block above.
      ".bg{background:" +
        "radial-gradient(820px 540px at 8% -6%," + t.glow1 + ",transparent 60%)," +
        "radial-gradient(720px 520px at 102% 4%," + t.glow2 + ",transparent 58%)," +
        "radial-gradient(600px 600px at 50% 120%," + t.glow3 + ",transparent 60%) !important;" +
      "}" +
      // volt-auth.js's own chrome — the rail, gate, popovers — hardcodes lime rather than reading
      // the tokens above (see the comment on injectBrandStyles). Explicit per-selector overrides.
      ".va-tip-i{color:" + t.accent + " !important;}" +
      ".va-forgot:hover{color:" + t.accent + " !important;}" +
      ".va-logo{font-family:" + t.fd + " !important;}.va-logo .d{color:" + t.accent + " !important;}" +
      ".va-input:focus{border-color:" + t.accent + " !important;}" +
      ".va-primary{background:" + t.accent + " !important;}" +
      ".va-get{color:" + t.accent + " !important;}" +
      "#va-refresh,#va-gear{color:" + t.accent + " !important;}" +
      "#va-refresh:hover,#va-gear:hover{background:" + t.accent + " !important;}" +
      "#va-rail{background:linear-gradient(180deg," + t.inkRaise + "," + t.ink + ") !important;}" +
      "#va-rail .r-logo .m{background:" + t.accent + " !important;color:" + t.ink + " !important;}" +
      ".r-tile.on{background:" + t.glow1 + " !important;color:" + t.accentHi + " !important;}" +
      ".r-tile.on::before{background:" + t.accent + " !important;}" +
      ".r-tile:hover{color:" + t.text + " !important;}" +
      "#va-rail .r-av .cir{background:linear-gradient(135deg," + t.accentHi + "," + t.accent + ") !important;color:" + t.ink + " !important;}" +
      ".va-acct-av{background:linear-gradient(135deg," + t.accent + "," + t.good + ") !important;}" +
      ".va-tab.active{background:" + t.glow1 + " !important;color:" + t.accentHi + " !important;}" +
      ".vk-item.sel{background:" + t.glow1 + " !important;}.vk-item.sel .vk-t{color:" + t.accentHi + " !important;}" +
      "#va-cmdk:hover{background:" + t.accent + " !important;border-color:" + t.accent + " !important;}" +
      "#va-rail .r-tile.on{color:" + t.accentHi + " !important;}" +
      // ---- Studio ----------------------------------------------------------------------------
      // Its Tailwind config is already brand-aware (studio.html reads window.voltBrandTheme), but
      // its own <style> block hardcodes the lime hex across ~15 component rules. Those are listed
      // out here rather than left to bleed lime through an otherwise copper page.
      // NOT touched on purpose: .bg-sme-red / .text-sme-navy / :root{--bp,--bs}. Those aren't app
      // chrome — they're the user's own Brand Kit colours driving the graphic being designed, and
      // re-skinning them would change the artwork, not the interface around it.
      "body{background-color:" + t.bg + " !important;font-family:" + t.fb + " !important;}" +
      "::-webkit-scrollbar-track{background:" + t.bg + " !important;}" +
      "::-webkit-scrollbar-thumb{background:" + t.borderSolid + " !important;}" +
      "::-webkit-scrollbar-thumb:hover{background:" + t.borderHover + " !important;}" +
      ".preview-bg{background-color:" + t.surfaceIn + " !important;background-image:radial-gradient(" + t.borderSolid + " 1px,transparent 1px) !important;}" +
      "input[type=range]{accent-color:" + t.accent + " !important;}" +
      "#toast{background-color:" + t.surface + " !important;border-color:" + t.borderSolid + " !important;}" +
      ".nav-tab{border-color:" + t.borderSolid + " !important;color:" + t.dim + " !important;}" +
      ".nav-tab:hover{color:" + t.text + " !important;border-color:" + t.accent + " !important;}" +
      ".nav-tab.active{background:" + t.accent + " !important;color:" + t.bg + " !important;border-color:" + t.accent + " !important;}" +
      "#progress-bar{background:linear-gradient(90deg," + t.accentPress + "," + t.accent + ") !important;}" +
      ".engine-badge{background:" + t.glow1 + " !important;color:" + t.accentHi + " !important;border-color:" + t.border2 + " !important;}" +
      ".vt-tabs{background:" + t.surface + " !important;border-color:" + t.borderSolid + " !important;}" +
      ".vt-tab{color:" + t.dim + " !important;}" +
      ".vt-tab:hover{color:" + t.text + " !important;}" +
      ".vt-tab.on{background:" + t.accent + " !important;color:" + t.bg + " !important;}" +
      ".vt-lbl{color:" + t.accentHi + " !important;}" +
      ".vt-sub{color:" + t.dim + " !important;}" +
      ".vt-note,.vt-lbl .hint{color:" + t.faint + " !important;}" +
      ".vt-card{background:" + t.surface + " !important;border-color:" + t.borderSolid + " !important;}" +
      ".vt-opt{background:" + t.surfaceAlt + " !important;color:" + t.dim + " !important;border-color:" + t.borderSolid + " !important;}" +
      ".vt-opt:hover{color:" + t.text + " !important;border-color:" + t.borderHover + " !important;background:" + t.surfaceHover + " !important;}" +
      ".vt-opt.on{background:" + t.accent + " !important;color:" + t.bg + " !important;border-color:" + t.accent + " !important;}" +
      "#ct-current{border-color:" + t.border2 + " !important;color:" + t.text + " !important;background:" + t.surface + " !important;}" +
      "#ct-current:hover{border-color:" + t.accent + " !important;background:" + t.surfaceHover + " !important;}" +
      ".vt-btn{background:" + t.surfaceAlt + " !important;color:" + t.text + " !important;border-color:" + t.borderSolid + " !important;}" +
      ".vt-btn:hover{background:" + t.surfaceHover + " !important;border-color:" + t.borderHover + " !important;}" +
      ".vt-btn-accent,.vt-btn-primary{background:" + t.accent + " !important;color:" + t.bg + " !important;border-color:" + t.accent + " !important;}" +
      ".vt-btn-accent:hover,.vt-btn-primary:hover{background:" + t.accentHi + " !important;border-color:" + t.accentHi + " !important;}" +
      ".vt-in,.bk-in{background:" + t.surfaceIn + " !important;color:" + t.text + " !important;border-color:" + t.borderSolid + " !important;}" +
      ".vt-in:focus,.bk-in:focus{border-color:" + t.accent + " !important;}" +
      ".vt-file::file-selector-button{background:" + t.surfaceAlt + " !important;color:" + t.text + " !important;border-color:" + t.borderSolid + " !important;}" +
      ".vt-file::file-selector-button:hover{background:" + t.surfaceHover + " !important;}" +
      ".bk-lbl{color:" + t.dim + " !important;}" +
      brandPolish(t);
    var st = document.createElement("style"); st.id = "va-brand-theme"; st.textContent = css;
    document.head.appendChild(st);
  }

  // ---- the design layer ------------------------------------------------------------------
  // Everything above re-points COLOUR. This is the part that makes Vantly feel like a product
  // someone pays for rather than a recoloured internal tool: elevation, focus, motion, and the
  // native controls the browser would otherwise draw in its own chrome. Kept separate from the
  // palette block on purpose — that one is a mechanical re-map and should stay easy to scan;
  // this one is design judgement and will get edited far more often.
  // Scoped to class names Studio does not use (it lives in a `vt-*` / Tailwind namespace), so
  // none of this reaches the design canvas — a hover transform on the artboard would be a bug,
  // not a flourish. Returns "" for any brand without a theme, so Volt is untouched.
  function brandPolish(t) {
    var a = t.accentRgb || "226,146,74";
    return (
      // Native <select> and file inputs are the two places the OS draws its own widget and the
      // page abruptly stops looking designed. SmartClip's whole control row is these.
      "select{-webkit-appearance:none !important;-moz-appearance:none !important;appearance:none !important;" +
        "background-image:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 8'%3E%3Cpath d='M1 1.5 6 6.5 11 1.5' stroke='%23a29cc2' stroke-width='1.8' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E\") !important;" +
        "background-repeat:no-repeat !important;background-position:right 13px center !important;" +
        "background-size:11px !important;padding-right:34px !important;cursor:pointer !important;}" +
      "select:hover{border-color:" + t.borderHover + " !important;}" +
      "input[type=file]{cursor:pointer !important;}" +
      "input[type=file]::file-selector-button{font-family:inherit !important;font-weight:700 !important;font-size:12.5px !important;" +
        "background:" + t.surfaceAlt + " !important;color:" + t.text + " !important;border:1px solid " + t.borderSolid + " !important;" +
        "border-radius:9px !important;padding:8px 14px !important;margin-right:12px !important;cursor:pointer !important;" +
        "transition:all .16s cubic-bezier(.4,0,.2,1) !important;}" +
      "input[type=file]::file-selector-button:hover{background:" + t.surfaceHover + " !important;border-color:" + t.accent + " !important;color:" + t.accentHi + " !important;}" +
      // One focus ring everywhere, rather than each page's own border-colour swap. A visible ring
      // is also the accessibility floor — a border recolour alone is far too easy to miss.
      "input:focus-visible,textarea:focus-visible,select:focus-visible{outline:none !important;" +
        "border-color:" + t.accent + " !important;box-shadow:0 0 0 3px rgba(" + a + ",.22) !important;}" +
      "button:focus-visible,a:focus-visible,[role=button]:focus-visible{outline:2px solid rgba(" + a + ",.75) !important;outline-offset:2px !important;}" +
      // Depth. The pages ship flat 1px borders; a soft ambient shadow plus a 1px top highlight is
      // what actually reads as a raised surface on a dark ground.
      ".card,.console,.stage,.clip{box-shadow:0 1px 0 rgba(244,239,230,.04) inset,0 2px 6px -2px rgba(0,0,0,.5),0 18px 44px -24px rgba(0,0,0,.85) !important;}" +
      ".card:hover{border-color:rgba(" + a + ",.34) !important;box-shadow:0 1px 0 rgba(244,239,230,.06) inset,0 4px 12px -3px rgba(0,0,0,.55),0 26px 60px -26px rgba(0,0,0,.9) !important;}" +
      // Primary action: warmth in the fill and a copper glow that grows on hover.
      ".btn:not(:disabled){background:linear-gradient(180deg," + t.accentHi + "," + t.accent + ") !important;color:" + t.ink + " !important;" +
        "box-shadow:0 1px 0 rgba(255,255,255,.28) inset,0 10px 26px -10px rgba(" + a + ",.65) !important;letter-spacing:-.01em !important;}" +
      ".btn:hover:not(:disabled){background:linear-gradient(180deg," + t.accentHi + "," + t.accentPress + ") !important;" +
        "box-shadow:0 1px 0 rgba(255,255,255,.3) inset,0 16px 36px -12px rgba(" + a + ",.8) !important;}" +
      ".btn:active:not(:disabled){box-shadow:0 1px 0 rgba(255,255,255,.2) inset,0 6px 16px -8px rgba(" + a + ",.6) !important;}" +
      // Secondary / segmented controls — the flattest thing on the page before this.
      ".seg button,.mini{transition:all .16s cubic-bezier(.4,0,.2,1) !important;}" +
      ".seg button:hover:not(.on){background:" + t.surfaceHover + " !important;border-color:" + t.borderHover + " !important;color:" + t.text + " !important;}" +
      ".seg button.on{background:linear-gradient(180deg," + t.accentHi + "," + t.accent + ") !important;color:" + t.ink + " !important;" +
        "box-shadow:0 6px 16px -8px rgba(" + a + ",.7) !important;}" +
      ".mini:hover{border-color:rgba(" + a + ",.5) !important;color:" + t.accentHi + " !important;}" +
      // Fraunces is an optical-size face; left on its default it renders the big display settings
      // soft. This also tightens the large sizes, which ship a touch loose for a display serif.
      ".title,h1,h2,.hero{font-optical-sizing:auto !important;letter-spacing:-.022em !important;}" +
      "::selection{background:rgba(" + a + ",.3);color:" + t.text + ";}" +
      "*{scrollbar-width:thin;scrollbar-color:" + t.borderHover + " transparent;}" +
      "::-webkit-scrollbar{width:10px;height:10px;}::-webkit-scrollbar-track{background:transparent;}" +
      "::-webkit-scrollbar-thumb{background:" + t.borderSolid + ";border-radius:99px;border:3px solid transparent;background-clip:content-box;}" +
      "::-webkit-scrollbar-thumb:hover{background:" + t.borderHover + ";border:3px solid transparent;background-clip:content-box;}" +
      // A single settle-in on first paint. Pages already animate their own result cards; this is
      // only the shell, and it is skipped entirely for anyone who asked for less motion.
      "@media (prefers-reduced-motion:no-preference){.wrap{animation:vtRise .5s cubic-bezier(.2,.7,.2,1) both;}" +
      "@keyframes vtRise{from{opacity:0;transform:translateY(10px);}to{opacity:1;transform:none;}}}" +
      // ---- volt-auth.js's own late-injected chrome -----------------------------------------
      // The sleep screen and the first-run welcome inject their CSS AFTER this stylesheet, so at
      // equal specificity they win — landing these needs the !important every rule here carries.
      // Both were built pure lime, and the sleep screen is the most-seen surface on an idle
      // machine, which makes a leak there the most visible one in the product.
      "#va-sleep .vs-corner{border-color:rgba(" + a + ",.5) !important;}" +
      "#va-sleep .vs-reactor{filter:drop-shadow(0 0 26px rgba(" + a + ",.5)) !important;}" +
      "#va-sleep .r1,#va-jarvis .r1{stroke:rgba(" + a + ",.55) !important;}" +
      "#va-sleep .r3,#va-jarvis .r3{stroke:rgba(" + a + ",.7) !important;}" +
      "#va-sleep .core,#va-jarvis .core{fill:rgba(" + a + ",.1) !important;stroke:rgba(" + a + ",.95) !important;}" +
      "#va-sleep .vs-console{border-color:rgba(" + a + ",.2) !important;}" +
      "#va-jarvis .vj-corner{border-color:rgba(" + a + ",.55) !important;}" +
      "#va-jarvis .vj-reactor{filter:drop-shadow(0 0 22px rgba(" + a + ",.4)) !important;}" +
      "#va-toast{border-color:rgba(" + a + ",.4) !important;background:" + t.surface + " !important;}" +
      ""
    );
  }

  /* ---------- sign-in gate ---------- */
  function showGate(errMsg) {
    injectCSS();
    hideBoot();
    if (_authRefusal && !errMsg) { errMsg = _authRefusal; _authRefusal = null; _refusing = false; }
    if (errMsg === "SETUP_INCOMPLETE") errMsg = BRAND.name + " isn’t fully set up yet — its Supabase project hasn’t been connected. Expected before launch, not a bug.";
    document.documentElement.style.overflow = "hidden";
    var g = document.getElementById("va-gate");
    if (!g) {
      g = document.createElement("div"); g.id = "va-gate";
      // Google's redirect-based OAuth flow needs the app running as a real page at a fixed
      // origin Google can redirect back to — that's the web deployment, not the desktop shell
      // (an Electron renderer has no such origin, and wiring a custom-protocol callback for it
      // is a separate, main-process-level change nobody's asked for yet). Web-only for now.
      var GOOGLE_G_SVG = '<svg width="18" height="18" viewBox="0 0 18 18"><path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z"/><path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.81.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z"/><path fill="#FBBC05" d="M3.97 10.72A5.4 5.4 0 0 1 3.68 9c0-.6.1-1.18.29-1.72V4.95H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.05l3.01-2.33z"/><path fill="#EA4335" d="M9 3.58c1.32 0 2.51.45 3.44 1.35l2.59-2.59C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z"/></svg>';
      var googleBlock = isDesktop() ? "" :
          '<button type="button" class="va-google" id="va-google"><span style="display:inline-flex;">' + GOOGLE_G_SVG + '</span>Continue with Google</button>' +
          '<div class="va-divider">or</div>';
      g.innerHTML =
        '<div class="va-card">' +
          '<p class="va-logo">' + esc(BRAND.wordmark.replace(/\.$/, "")) + (BRAND.wordmark.slice(-1) === "." ? '<span class="d">.</span>' : "") + '</p>' +
          '<p class="va-sub">' + esc(BRAND.tagline) + ' Sign in, or create an account to continue.</p>' +
          googleBlock +
          '<label class="va-lbl" for="va-email">Email</label>' +
          '<input class="va-input" id="va-email" type="email" autocomplete="username" placeholder="' + esc(BRAND.emailPlaceholder) + '" />' +
          '<label class="va-lbl" for="va-pw">Password</label>' +
          '<input class="va-input" id="va-pw" type="password" autocomplete="current-password" placeholder="6+ characters" />' +
          '<div class="va-err" id="va-err"></div>' +
          '<div class="va-row"><button class="va-btn va-primary" id="va-in">Sign in</button><button class="va-btn va-ghost" id="va-up">Create account</button></div>' +
          '<button class="va-forgot" id="va-forgot">Forgot password?</button>' +
          '<p class="va-foot">' + (BRAND === BRANDS.volt ? "For SME South Africa internal use." : "Powered by " + esc(BRAND.name) + ".") + '</p>' +
        '</div>';
      document.body.appendChild(g);
      var email = document.getElementById("va-email"), pw = document.getElementById("va-pw"), err = document.getElementById("va-err");
      var inB = document.getElementById("va-in"), upB = document.getElementById("va-up"), gB = document.getElementById("va-google");
      function busy(on) { inB.disabled = on; upB.disabled = on; if (gB) gB.disabled = on; }
      function fail(m) { err.textContent = m || ""; busy(false); }
      if (gB) gB.addEventListener("click", function () {
        if (!sb) return; busy(true); err.style.color = ""; err.textContent = "Redirecting to Google…";
        // No .then/.catch needed for the success path — signInWithOAuth navigates the whole
        // page away to Google immediately; supabase-js picks the session back up on its own
        // once Google redirects here, via the same onAuthStateChange listener init() already
        // wires up. A rejected promise here means the redirect itself never happened (provider
        // not enabled in this brand's Supabase project, network failure, etc.).
        sb.auth.signInWithOAuth({ provider: "google", options: { redirectTo: location.origin + location.pathname } })
          .then(function (r) { if (r.error) fail(r.error.message); })
          .catch(function (e) { fail(e.message); });
      });
      inB.addEventListener("click", function () {
        if (!sb) return; busy(true); err.textContent = "Signing in…";
        sb.auth.signInWithPassword({ email: email.value.trim(), password: pw.value })
          .then(function (r) {
            if (!r.error) return;
            fail(/not confirmed/i.test(r.error.message) ? "Please confirm your email first — check your inbox (and spam) for the link, then sign in." : r.error.message);
          }).catch(function (e) { fail(e.message); });
      });
      upB.addEventListener("click", function () {
        if (!sb) return;
        // A handful of individually-named personal addresses get their own private workspace (see
        // ALLOWED_EMAIL_EXTRA in api/_guard.js, which is the real enforcement — this is just the
        // matching client-side message so sign-up doesn't reject an address the server would accept).
        // Volt-only: Vantly is a commercial product open to any email, so this pre-flight check (a
        // nicer message, not the real gate — that's ALLOWED_EMAIL_DOMAIN server-side) only applies
        // to Volt's own domain-restricted internal deployment.
        if (BRAND === BRANDS.volt) {
          var EXTRA_ALLOWED = ["joelbosega@gmail.com"];
          var typed = email.value.trim().toLowerCase();
          if (!/@smesouthafrica\.co\.za$/i.test(typed) && EXTRA_ALLOWED.indexOf(typed) === -1) { fail("Please use your @smesouthafrica.co.za work email."); return; }
        }
        busy(true); err.textContent = "Creating account…";
        sb.auth.signUp({ email: email.value.trim(), password: pw.value })
          .then(function (r) { if (r.error) fail(r.error.message); else if (!r.data.session) fail("Account created. Check your email for a confirmation link, then come back and sign in."); })
          .catch(function (e) { fail(e.message); });
      });
      pw.addEventListener("keydown", function (e) { if (e.key === "Enter") inB.click(); });
      var fgB = document.getElementById("va-forgot");
      fgB.addEventListener("click", function () {
        if (!sb) return;
        var em = email.value.trim();
        if (!em) { fail("Type your email above first, then tap Forgot password."); email.focus(); return; }
        busy(true); err.style.color = ""; err.textContent = "Sending reset link…";
        sb.auth.resetPasswordForEmail(em, { redirectTo: location.origin + location.pathname })
          .then(function (r) {
            busy(false);
            if (r.error) { err.style.color = "#FF7C7C"; err.textContent = r.error.message; }
            else { err.style.color = "#57E39A"; err.textContent = "Check " + em + " for a reset link (check spam too)."; }
          })
          .catch(function (e) { fail(e.message); });
      });
      setTimeout(function () { email.focus(); }, 50);
    }
    if (errMsg) { var el = document.getElementById("va-err"); if (el) el.textContent = errMsg; }
  }

  /* ---------- set a new password (arrives here from the recovery email link) ---------- */
  function showReset() {
    injectCSS();
    hideBoot();
    var g = document.getElementById("va-gate"); if (g) g.remove();
    if (document.getElementById("va-reset")) return;
    document.documentElement.style.overflow = "hidden";
    var m = document.createElement("div"); m.id = "va-reset";
    m.innerHTML =
      '<div class="va-card">' +
        '<p class="va-logo">' + esc(BRAND.wordmark.replace(/\.$/, "")) + (BRAND.wordmark.slice(-1) === "." ? '<span class="d">.</span>' : "") + '</p>' +
        '<p class="va-sub">Set a new password for your account.</p>' +
        '<label class="va-lbl" for="va-newpw">New password</label>' +
        '<input class="va-input" id="va-newpw" type="password" autocomplete="new-password" placeholder="6+ characters" />' +
        '<div class="va-err" id="va-rerr"></div>' +
        '<div class="va-row"><button class="va-btn va-primary" id="va-setpw">Update password</button></div>' +
      '</div>';
    document.body.appendChild(m);
    var np = document.getElementById("va-newpw"), rerr = document.getElementById("va-rerr"), setB = document.getElementById("va-setpw");
    setB.addEventListener("click", function () {
      var p = np.value || "";
      if (p.length < 6) { rerr.style.color = "#FF7C7C"; rerr.textContent = "Use at least 6 characters."; return; }
      setB.disabled = true; rerr.style.color = ""; rerr.textContent = "Updating…";
      sb.auth.updateUser({ password: p }).then(function (r) {
        if (r.error) { setB.disabled = false; rerr.style.color = "#FF7C7C"; rerr.textContent = r.error.message; return; }
        try { history.replaceState(null, "", location.pathname); } catch (e) {}
        m.remove(); showToast("✓ Password updated — you're in."); showApp();
      }).catch(function (e) { setB.disabled = false; rerr.style.color = "#FF7C7C"; rerr.textContent = e.message; });
    });
    np.addEventListener("keydown", function (e) { if (e.key === "Enter") setB.click(); });
    setTimeout(function () { np.focus(); }, 50);
  }

  /* ---------- left rail + account menu ---------- */
  // Inline SVG, not emoji: emoji render at different weights/colours per OS and font, so the rail
  // looked like a different product on every machine. These inherit currentColor, so the active
  // and hover states actually apply to the icon.
  var RAIL_ICON = {
    search:'<circle cx="10.8" cy="10.8" r="6.8"/><path d="M15.8 15.8l4.4 4.4"/>',
    create:'<path d="M12 3l1.8 4.9L18.7 9.7l-4.9 1.8L12 16.4l-1.8-4.9L5.3 9.7l4.9-1.8z"/><path d="M18.5 15.5l.7 1.9 1.9.7-1.9.7-.7 1.9-.7-1.9-1.9-.7 1.9-.7z"/>',
    copy:'<path d="M14.5 4.5l5 5M4 20l1-4.2L15.6 5.2a1.7 1.7 0 012.4 0l.8.8a1.7 1.7 0 010 2.4L8.2 19 4 20z"/>',
    campaign:'<path d="M13 2.5L4.5 13.2h6.2L10 21.5l8.9-11H12z"/>',
    studio:'<path d="M12 2.8l8.5 4.6L12 12 3.5 7.4z"/><path d="M3.5 12L12 16.6 20.5 12M3.5 16.4L12 21l8.5-4.6"/>',
    freeform:'<path d="M9.5 14.5c-1.6.6-2 2.4-2.6 3.6-.5.9-1.3 1.2-2.4 1.3.9-.6 1-1.6 1.4-2.5.5-1.3 1.4-2.6 3.1-2.9z"/><path d="M11 13.2L19.4 4.8a1.9 1.9 0 012.7 2.7l-8.4 8.4"/>',
    video:'<rect x="2.8" y="5.2" width="18.4" height="13.6" rx="2.4"/><path d="M10 9.6l4.8 2.7-4.8 2.7z"/>',
    smartclip:'<circle cx="12" cy="12" r="8.2"/><circle cx="12" cy="12" r="3.2"/><path d="M12 1.5v3M12 19.5v3M1.5 12h3M19.5 12h3"/>',
    transcribe:'<rect x="3.5" y="3" width="17" height="18" rx="2.3"/><path d="M7.5 8.5h9M7.5 12.5h9M7.5 16.5h5"/>',
    email:'<rect x="2.6" y="4.8" width="18.8" height="14.4" rx="2.3"/><path d="M3.4 6.6l8.6 6 8.6-6"/>',
    schedule:'<rect x="3.2" y="5" width="17.6" height="16" rx="2.3"/><path d="M3.2 10h17.6M8.5 3v4M15.5 3v4"/>',
    stats:'<path d="M3.5 20.5h17"/><path d="M6.8 20.5v-6.2M11.6 20.5V7.4M16.4 20.5v-9.4"/>',
    guide:'<path d="M4 5.2A2.2 2.2 0 016.2 3H19v15.6H6.2A2.2 2.2 0 004 20.8z"/><path d="M4 18.6h15"/>',
    download:'<path d="M12 3v12m0 0l-4-4m4 4l4-4M4 17v3a1 1 0 001 1h14a1 1 0 001-1v-3"/>',
    gear:'<circle cx="12" cy="12" r="3"/><path d="M19.1 14.9a1.5 1.5 0 00.3 1.7l.1.1a1.9 1.9 0 11-2.7 2.7l-.1-.1a1.5 1.5 0 00-2.6 1.1v.2a1.9 1.9 0 01-3.8 0v-.1a1.5 1.5 0 00-2.6-1.1l-.1.1a1.9 1.9 0 11-2.7-2.7l.1-.1a1.5 1.5 0 00-1.1-2.6H3.8a1.9 1.9 0 010-3.8h.1a1.5 1.5 0 001.1-2.6l-.1-.1a1.9 1.9 0 112.7-2.7l.1.1a1.5 1.5 0 002.6-1.1V3.8a1.9 1.9 0 013.8 0v.1a1.5 1.5 0 002.6 1.1l.1-.1a1.9 1.9 0 112.7 2.7l-.1.1a1.5 1.5 0 001.1 2.6h.2a1.9 1.9 0 010 3.8h-.1a1.5 1.5 0 00-1.4.8z"/>',
    refresh:'<path d="M20.4 12a8.4 8.4 0 11-2.5-6"/><path d="M20.5 4.3v5.1h-5.1"/>',
    shield:'<path d="M12 3l7.5 3v5.6c0 4.6-3.1 8.2-7.5 9.4-4.4-1.2-7.5-4.8-7.5-9.4V6z"/><path d="M8.8 12.2l2.2 2.2 4.3-4.4"/>',
    exit:'<path d="M9.5 20.5H5.2A2.2 2.2 0 013 18.3V5.7a2.2 2.2 0 012.2-2.2h4.3"/><path d="M16 16.5l4.5-4.5L16 7.5M20.5 12H9.5"/>'
  };
  function railSvg(k) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + (RAIL_ICON[k] || "") + '</svg>';
  }
  // GROUPED, but note the name. build-sync.cjs regexes for this exact declaration and fails the
  // build if a routable page's href is missing from inside it, so: keep the variable named
  // RAIL_TILES, keep every href a literal here, and do NOT repeat that declaration's opening
  // text anywhere above this line — the guard's match is non-greedy, so an earlier copy of it
  // (in a comment, say) captures a few characters instead of this array and the check silently
  // passes for every page. That exact mistake was made and caught while writing this rail.
  var RAIL_TILES = [
    { h: "Create",  items: [ { t: "Create", i: "create", href: "home.html" }, { t: "Copy", i: "copy", href: "index.html" }, { t: "Campaign", i: "campaign", href: "campaign.html" } ] },
    { h: "Design",  items: [ { t: "Studio", i: "studio", href: "studio.html" }, { t: "Freeform", i: "freeform", href: "freeform.html" } ] },
    { h: "Video",   items: [ { t: "Video", i: "video", href: "video.html" }, { t: "SmartClip", i: "smartclip", href: "smartclip.html" }, { t: "Transcribe", i: "transcribe", href: "videotok.html" } ] },
    { h: "Publish", items: [ { t: "Email", i: "email", href: "email.html" }, { t: "Schedule", i: "schedule", href: "schedule.html" } ] },
    { h: "Measure", items: [ { t: "Stats", i: "stats", href: "analytics.html" } ] },
    { h: "Settings", items: [ { t: "Brand Kit", i: "gear", href: "brand-kit.html" } ] }
  ];
  // brand-kit.html is VANTLY's own page (web-only, titled "Vantly — Brand Kit", Vantly palette and
  // fonts). Volt's brand kit lives inside Studio, so Volt's rail must not link to it — it did, and
  // Volt users landed on a Vantly screen.
  if (BRAND === BRANDS.volt) RAIL_TILES = RAIL_TILES.filter(function (g) { return g.h !== "Settings"; });
  // CAMPAIGN IS OFF. /api/generate answers 501 "isn't wired up yet" for task=campaign (since 2026-08-13, commit
  // 0f22323) and the old creative spec only knew directions that are now retired, so the page promised a
  // campaign in 20 seconds and delivered an error. It stays out of the rail and the command palette (and
  // campaign.html says so) until the generator is rebuilt on the live directions. To turn it back on:
  // rebuild the handler in api/generate.js, then set this to true. One switch, three places.
  var CAMPAIGN_LIVE = false;
  window.voltCampaignLive = CAMPAIGN_LIVE;
  if (!CAMPAIGN_LIVE) RAIL_TILES = RAIL_TILES.map(function (g) { return { h: g.h, items: g.items.filter(function (it) { return it.href !== "campaign.html"; }) }; });
  /* ---------- "Get the desktop app" (web only) ---------- */
  // The desktop shell is a Windows installer published as a public GitHub release. version.json
  // (the same file that drives the in-app "update available" bar) carries the current download
  // address, so publishing a new release and bumping version.json updates every button below with
  // no code change. Offered only where it makes sense: on the WEB (never inside the shell itself),
  // for Volt (the installer is Volt's — Vantly has none), on Windows (it is a Windows installer).
  var DESKTOP_FALLBACK = "https://github.com/SMEZATech/tshephos-lab/releases/latest";
  // version.json is a plain unauthenticated file; whatever it says, a download link is only trusted
  // if it points at this project's own GitHub releases. Anything else falls back to the known-good one.
  function trustedDownload(u) { return (typeof u === "string" && /^https:\/\/github\.com\/SMEZATech\//.test(u)) ? u : DESKTOP_FALLBACK; }
  var _desk = { url: DESKTOP_FALLBACK, ver: "" };
  function desktopOffer() { return !isDesktop() && BRAND === BRANDS.volt && /Windows/i.test(navigator.userAgent || ""); }
  function loadDesktopInfo(cb) {
    fetch(VERSION_URL + "?ts=" + Date.now(), { cache: "no-store" })
      .then(function (r) { return r && r.ok ? r.json() : null; })
      .then(function (info) {
        if (!info) return;
        if (info.download) _desk.url = trustedDownload(info.download);
        if (info.desktopVersion) _desk.ver = String(info.desktopVersion);
      })
      .catch(function () {})
      .then(function () { if (cb) cb(); });
  }
  function desktopPaneHTML() {
    return '<p class="va-pane-h">🖥️ Desktop app</p>' +
      '<p style="color:var(--dim,#888F9D);font-size:13.5px;line-height:1.6;margin:6px 0 14px;">Volt for Windows. Everything works in the browser — the desktop app is for people who edit a lot of video: it exports faster, straight to MP4, and keeps your own API keys on your computer.</p>' +
      '<a class="va-btn va-primary" id="va-dl" href="' + esc(_desk.url) + '" target="_blank" rel="noopener" style="display:inline-block;text-decoration:none;text-align:center;">⬇ Download for Windows</a>' +
      '<p id="va-dl-ver" style="color:var(--faint,#5B616D);font-size:12px;margin:10px 0 0;font-family:var(--fm,monospace);"></p>' +
      '<p style="color:var(--dim,#888F9D);font-size:12.5px;line-height:1.6;margin:16px 0 0;">First install: Windows may show an “unknown publisher” notice. That is expected for this app — ask your admin for the one-time certificate step before installing.</p>';
  }
  function paintDesktopInfo() {
    var a = document.getElementById("va-dl"); if (a) a.href = _desk.url;
    var p = document.getElementById("vp-dl"); if (p) p.href = _desk.url;
    var v = document.getElementById("va-dl-ver"); if (v && _desk.ver) v.textContent = "Latest version: " + _desk.ver;
  }
  function closeRailPop() { var p = document.getElementById("va-pop"); if (p) p.remove(); }
  function toggleRailPop(anchor) {
    if (document.getElementById("va-pop")) { closeRailPop(); return; }
    var mail = (session && session.user && session.user.email) || "";
    var p = document.createElement("div"); p.id = "va-pop";
    p.innerHTML =
      '<div class="em">' + esc(mail) + "</div>" +
      '<a href="guide.html">' + railSvg("guide") + "Guide</a>" +
      '<button type="button" id="vp-set">' + railSvg("gear") + "Settings</button>" +
      (desktopOffer() ? '<a id="vp-dl" href="' + esc(_desk.url) + '" target="_blank" rel="noopener">' + railSvg("download") + "Get the desktop app</a>" : "") +
      '<button type="button" id="vp-upd">' + railSvg("refresh") + "Check for updates</button>" +
      '<div class="sep"></div>' +
      '<button type="button" id="vp-out">' + railSvg("exit") + "Sign out</button>";
    document.body.appendChild(p);
    if (desktopOffer()) loadDesktopInfo(paintDesktopInfo);
    // Anchor above the avatar, but never off the top of a short window.
    var r = anchor.getBoundingClientRect(), h = p.offsetHeight;
    p.style.top = Math.max(8, Math.min(r.top - h - 6, window.innerHeight - h - 8)) + "px";
    var b = function (id) { return document.getElementById(id); };
    if (b("vp-set")) b("vp-set").addEventListener("click", function () { closeRailPop(); showSettings(); });
    if (b("vp-upd")) b("vp-upd").addEventListener("click", function () { try { localStorage.setItem("volt_just_updated", "1"); } catch (e) {} location.reload(); });
    if (b("vp-out")) b("vp-out").addEventListener("click", function () { closeRailPop(); if (sb) sb.auth.signOut(); });
    setTimeout(function () {
      document.addEventListener("mousedown", function onDoc(e) {
        var pop = document.getElementById("va-pop");
        if (!pop) { document.removeEventListener("mousedown", onDoc); return; }
        if (!pop.contains(e.target) && !anchor.contains(e.target)) { closeRailPop(); document.removeEventListener("mousedown", onDoc); }
      });
    }, 0);
  }
  function welcomeBlurb() {
    var hidden = BRAND.hiddenModules || [];
    var has = function (k) { return hidden.indexOf(k) === -1; };
    var parts = ["copy", "graphics", "video"];
    if (has("email")) parts.push("email");
    if (has("analytics")) parts.push("the numbers");
    if (parts.length < 2) return parts.join("");
    return parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1];
  }
  function showBadge() { // builds the left rail — the app's only navigation surface
    injectCSS();
    var old = document.getElementById("va-rail"); if (old) old.remove();
    closeRailPop();
    var here = (location.pathname.split("/").pop() || "index.html").toLowerCase();
    if (here === "") here = "index.html";
    var kbd = isMac() ? "⌘K" : "Ctrl K";
    var rail = document.createElement("aside"); rail.id = "va-rail";
    var html =
      '<a class="r-logo" href="home.html" title="' + esc(BRAND.name) + '"><span class="m">' + esc(BRAND.mark) + '</span><span class="lb">' + esc(BRAND.wordmark) + '</span></a>' +
      '<div class="r-tile" id="r-cmdk" title="Command menu (' + kbd + ')"><span class="ic">' + railSvg("search") + '</span><span class="lb">Search <em>' + kbd + "</em></span></div>";
    RAIL_TILES.forEach(function (g) {
      html += '<div class="r-gap"></div><div class="r-grp">' + g.h + "</div>";
      g.items.forEach(function (x) {
        html += '<a class="r-tile' + (x.href.toLowerCase() === here ? " on" : "") + '" href="' + x.href + '" title="' + x.t + '"><span class="ic">' + railSvg(x.i) + '</span><span class="lb">' + x.t + "</span></a>";
      });
    });
    // ADMIN TAB: the owner's account only (BRAND.adminEmails, the same list admin.html checks; the server
    // enforces owner-only writes on its own). Built here, not in RAIL_TILES, because build-sync's rail guard
    // treats every tile there as a page for everyone, and admin is deliberately exempt from it.
    var meEmail = String((session && session.user && session.user.email) || "").toLowerCase();
    if (meEmail && (BRAND.adminEmails || []).indexOf(meEmail) !== -1) {
      html += '<div class="r-gap"></div><div class="r-grp">Owner</div>' +
        '<a class="r-tile' + (here === "admin.html" ? " on" : "") + '" href="admin.html" title="Admin"><span class="ic">' + railSvg("shield") + '</span><span class="lb">Admin</span></a>';
    }
    var who = firstName(session && session.user && session.user.email) || "Account";
    html += '<div class="r-spacer"></div>' +
      '<div class="r-av" id="r-av" title="Account"><span class="cir">' + esc(who.charAt(0).toUpperCase()) + '</span><span class="lb">' + esc(who) + "</span></div>";
    rail.innerHTML = html;
    document.body.appendChild(rail);
    var byId = function (id) { return document.getElementById(id); };
    if (byId("r-av")) byId("r-av").addEventListener("click", function (e) { e.stopPropagation(); toggleRailPop(byId("r-av")); });
    if (byId("r-cmdk")) byId("r-cmdk").addEventListener("click", function () { if (window.voltOpenCommand) window.voltOpenCommand(); });
    // The rail is built here, from showApp(), which runs only once a session resolves — i.e. AFTER
    // the DOMContentLoaded/load passes of applyOrgSettings have already been and gone. Re-applying
    // here is what actually removes a retired module's tile; refreshOrgSettings() can't be relied
    // on for it, since it bails early for an org that has no settings row saved yet.
    applyOrgSettings();
  }
  function showToast(msg) {
    injectCSS();
    var t = document.createElement("div"); t.id = "va-toast"; t.textContent = msg; document.body.appendChild(t);
    setTimeout(function () { t.classList.add("show"); }, 30);
    setTimeout(function () { t.classList.remove("show"); }, 2600);
    setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 3000);
  }

  /* ---------- desktop update notifier (WP-plugin style) ---------- */
  var VERSION_URL = "https://tshephos-lab.vercel.app/version.json";
  function cmpVer(a, b) { // -1 a<b, 0 equal, 1 a>b (major.minor.patch)
    var pa = String(a || "0").split("."), pb = String(b || "0").split(".");
    for (var i = 0; i < 3; i++) { var x = parseInt(pa[i], 10) || 0, y = parseInt(pb[i], 10) || 0; if (x > y) return 1; if (x < y) return -1; }
    return 0;
  }
  function maybeUpdateCheck() {
    // Only the desktop shell needs manual updating — web pages are always live from Vercel.
    if (!isDesktop() || typeof window.voltNative.getVersion !== "function") return;
    var cur = null;
    Promise.resolve(window.voltNative.getVersion())
      .then(function (v) { cur = v; return fetch(VERSION_URL + "?ts=" + Date.now(), { cache: "no-store" }); })
      .then(function (r) { return r && r.ok ? r.json() : null; })
      .then(function (info) {
        if (!info || !cur || !info.desktopVersion) return;
        if (cmpVer(info.desktopVersion, cur) <= 0) return; // already current
        var dis = null; try { dis = localStorage.getItem("volt_update_dismissed"); } catch (e) {}
        if (dis === info.desktopVersion) return; // user chose "Later" for this exact version
        showUpdateBanner(cur, info.desktopVersion, info.download || "", info.notes || "", /^[a-f0-9]{64}$/i.test(String(info.sha256 || "")) ? String(info.sha256).toLowerCase() : "");
      })
      .catch(function () {});
  }
  function showUpdateBanner(cur, latest, url, notes, sha256) {
    // The Friday Roundup nudge is synchronous and this check is async, so on a Friday the nudge always
    // got the (single) bar first and a real update notice was silently dropped. A real update outranks
    // the nudge: take its place. Any other existing bar (another update notice) still wins.
    var ex = document.getElementById("va-update-bar");
    if (ex) { if (ex.querySelector("#va-fb-go")) ex.remove(); else return; }
    if (!document.getElementById("va-ub-style")) {
      var st = document.createElement("style"); st.id = "va-ub-style";
      st.textContent =
        "#va-update-bar{position:fixed;top:0;left:72px;right:0;z-index:9998;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:9px 16px;background:linear-gradient(90deg,#1A1E28,#14171F);border-bottom:1px solid var(--border-2,rgba(255,255,255,.14));font-family:var(--fb,system-ui);font-size:13px;color:var(--text,#ECEEF3)}" +
        "body.va-has-update{padding-top:42px}" +
        "#va-update-bar .va-ub-cur{color:var(--faint,#5B616D)}" +
        "#va-update-bar .va-ub-actions{display:flex;align-items:center;gap:8px;flex:none}" +
        "#va-update-bar .va-ub-txt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
        "#va-update-bar .va-ub-btn{background:var(--accent,#B6FF3D);color:#0A0B0F;text-decoration:none;font-weight:600;padding:5px 12px;border-radius:8px;font-size:12px;white-space:nowrap}" +
        "#va-update-bar .va-ub-x{background:transparent;border:1px solid var(--border-2,rgba(255,255,255,.14));color:var(--dim,#888F9D);padding:5px 10px;border-radius:8px;cursor:pointer;font-size:12px}" +
        "@media(max-width:760px){#va-update-bar{left:0}}";
      document.head.appendChild(st);
    }
    var bar = document.createElement("div"); bar.id = "va-update-bar";
    bar.innerHTML =
      '<span class="va-ub-txt">✨ ' + esc(BRAND.name) + ' <b>' + esc(latest) + "</b> is available" + (notes ? " — " + esc(notes) : "") + ' <span class="va-ub-cur">(you have ' + esc(cur) + ")</span></span>" +
      '<span class="va-ub-actions">' +
        (url ? '<a class="va-ub-btn" href="' + esc(trustedDownload(url)) + '" target="_blank" rel="noopener"' + (sha256 ? ' title="Installer SHA-256 (check it with signing\\verify-installer.ps1 before running): ' + esc(sha256) + '"' : "") + '>Download update ↗</a>' : "") +
        '<button class="va-ub-x" id="va-ub-x">Later</button>' +
      "</span>";
    document.body.appendChild(bar);
    document.body.classList.add("va-has-update");
    var x = document.getElementById("va-ub-x");
    if (x) x.addEventListener("click", function () { try { localStorage.setItem("volt_update_dismissed", latest); } catch (e) {} bar.remove(); document.body.classList.remove("va-has-update"); });
  }

  /* ---------- content update notifier (for a tab left open across a deploy) ---------- */
  // "Web pages are always live from Vercel" is only true for a page that reloads. A tab left open
  // all day is running whatever JS was current when it loaded — Studio's field registry, a bug
  // fix, anything — and nothing ever told it a newer version had shipped. This polls a timestamp
  // build-sync.cjs stamps on every successful sync and, if it has moved on since THIS tab loaded,
  // offers a one-click refresh. Shares va-update-bar with the desktop shell notifier above so the
  // two can never stack — whichever has something to say fires first and wins.
  var CONTENT_VERSION_URL = "build-version.json";
  var CONTENT_POLL_MS = 4 * 60 * 1000;
  var _contentBuiltAt = null, _contentDismissed = false, _contentPollT = null;
  function maybeContentUpdateCheck() {
    fetch(CONTENT_VERSION_URL + "?ts=" + Date.now(), { cache: "no-store" })
      .then(function (r) { return r && r.ok ? r.json() : null; })
      .then(function (info) {
        if (!info || !info.builtAt) return;
        if (_contentBuiltAt == null) { _contentBuiltAt = info.builtAt; return; } // baseline: what THIS tab is running
        if (info.builtAt <= _contentBuiltAt || _contentDismissed) return;
        if (document.getElementById("va-update-bar")) return; // desktop shell notice takes priority
        showContentUpdateBanner();
      })
      .catch(function () {});
  }
  /* ---------- Friday Roundup nudge ---------- */
  // Joel's ask: every Friday, everyone using Volt should see a prompt to bundle the week's reads
  // into a Roundup post instead of posting articles one at a time. Dismiss is scoped to TODAY's
  // date, not "forever" — the whole point is it comes back next Friday. Shares the update banner's
  // DOM id/classes on purpose (same reason showContentUpdateBanner does): one shared stylesheet,
  // and it makes the two mutually exclusive for free — only one #va-update-bar can exist at a time,
  // and a real update notice deliberately outranks this weekly nudge.
  function maybeFridayRoundupNudge() {
    if (new Date().getDay() !== 5) return;   // 0=Sun … 5=Fri
    var today = new Date().toISOString().slice(0, 10);
    var dismissed = null; try { dismissed = localStorage.getItem("volt_friday_nudge_dismissed"); } catch (e) {}
    if (dismissed === today) return;
    if (document.getElementById("va-update-bar")) return; // a real update notice takes priority
    showFridayRoundupBanner();
  }
  function showFridayRoundupBanner() {
    if (document.getElementById("va-update-bar")) return;
    if (!document.getElementById("va-ub-style")) {
      var st = document.createElement("style"); st.id = "va-ub-style";
      st.textContent =
        "#va-update-bar{position:fixed;top:0;left:72px;right:0;z-index:9998;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:9px 16px;background:linear-gradient(90deg,#1A1E28,#14171F);border-bottom:1px solid var(--border-2,rgba(255,255,255,.14));font-family:var(--fb,system-ui);font-size:13px;color:var(--text,#ECEEF3)}" +
        "body.va-has-update{padding-top:42px}" +
        "#va-update-bar .va-ub-cur{color:var(--faint,#5B616D)}" +
        "#va-update-bar .va-ub-actions{display:flex;align-items:center;gap:8px;flex:none}" +
        "#va-update-bar .va-ub-txt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
        "#va-update-bar .va-ub-btn{background:var(--accent,#B6FF3D);color:#0A0B0F;text-decoration:none;font-weight:600;padding:5px 12px;border-radius:8px;font-size:12px;white-space:nowrap;border:none;cursor:pointer;font-family:inherit;}" +
        "#va-update-bar .va-ub-x{background:transparent;border:1px solid var(--border-2,rgba(255,255,255,.14));color:var(--dim,#888F9D);padding:5px 10px;border-radius:8px;cursor:pointer;font-size:12px}" +
        "@media(max-width:760px){#va-update-bar{left:0}}";
      document.head.appendChild(st);
    }
    var bar = document.createElement("div"); bar.id = "va-update-bar";
    bar.innerHTML =
      '<span class="va-ub-txt">📰 It’s Friday — bundle this week’s reads into one Roundup post</span>' +
      '<span class="va-ub-actions">' +
        '<a class="va-ub-btn" id="va-fb-go" href="studio.html?family=roundup">Open Roundup →</a>' +
        '<button class="va-ub-x" id="va-fb-x">Dismiss</button>' +
      "</span>";
    document.body.appendChild(bar);
    document.body.classList.add("va-has-update");
    var x = document.getElementById("va-fb-x");
    if (x) x.addEventListener("click", function () {
      try { localStorage.setItem("volt_friday_nudge_dismissed", new Date().toISOString().slice(0, 10)); } catch (e) {}
      bar.remove(); document.body.classList.remove("va-has-update");
    });
  }
  function showContentUpdateBanner() {
    if (document.getElementById("va-update-bar")) return;
    if (!document.getElementById("va-ub-style")) {
      // Same stylesheet the desktop notifier defines (same class names) — write it if this page
      // reaches an update before that one ever has.
      var st = document.createElement("style"); st.id = "va-ub-style";
      st.textContent =
        "#va-update-bar{position:fixed;top:0;left:72px;right:0;z-index:9998;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:9px 16px;background:linear-gradient(90deg,#1A1E28,#14171F);border-bottom:1px solid var(--border-2,rgba(255,255,255,.14));font-family:var(--fb,system-ui);font-size:13px;color:var(--text,#ECEEF3)}" +
        "body.va-has-update{padding-top:42px}" +
        "#va-update-bar .va-ub-cur{color:var(--faint,#5B616D)}" +
        "#va-update-bar .va-ub-actions{display:flex;align-items:center;gap:8px;flex:none}" +
        "#va-update-bar .va-ub-txt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
        "#va-update-bar .va-ub-btn{background:var(--accent,#B6FF3D);color:#0A0B0F;text-decoration:none;font-weight:600;padding:5px 12px;border-radius:8px;font-size:12px;white-space:nowrap;border:none;cursor:pointer;font-family:inherit;}" +
        "#va-update-bar .va-ub-x{background:transparent;border:1px solid var(--border-2,rgba(255,255,255,.14));color:var(--dim,#888F9D);padding:5px 10px;border-radius:8px;cursor:pointer;font-size:12px}" +
        "@media(max-width:760px){#va-update-bar{left:0}}";
      document.head.appendChild(st);
    }
    var bar = document.createElement("div"); bar.id = "va-update-bar";
    bar.innerHTML =
      '<span class="va-ub-txt">✨ ' + esc(BRAND.name) + ' has been updated since you opened this page</span>' +
      '<span class="va-ub-actions">' +
        '<button class="va-ub-btn" id="va-ub-refresh">Refresh now</button>' +
        '<button class="va-ub-x" id="va-ub-x">Later</button>' +
      "</span>";
    document.body.appendChild(bar);
    document.body.classList.add("va-has-update");
    var go = document.getElementById("va-ub-refresh");
    if (go) go.addEventListener("click", function () { try { localStorage.setItem("volt_just_updated", "1"); } catch (e) {} location.reload(); });
    var x = document.getElementById("va-ub-x");
    if (x) x.addEventListener("click", function () {
      _contentDismissed = true; // this tab; a reload (or a genuinely newer build later) can ask again
      bar.remove(); document.body.classList.remove("va-has-update");
    });
  }

  /* ---------- Sleep mode (Jarvis-style ambient screen after inactivity) ---------- */
  /* ==================================================================
     SLEEP / STANDBY UI  —  SAFE TO EDIT (visual only)
     Everything between this fence and the "END SLEEP UI" fence is the
     standby screen's look & feel. You (or Gemini) can freely restyle the
     canvas rain, console log, reactor and CSS here WITHOUT touching the
     rest of volt-auth.js. Do NOT rename these functions — they're called
     from init and the Settings > Sleep pane:
        getSleepCfg / setSleepCfg / initSleep / scheduleSleep
        onActivity  / showSleep(force) / hideSleep
     Keep #va-sleep as the root overlay id, and keep the wake behaviour
     (onActivity) intact so the screen dismisses on mouse/key.
     ================================================================== */
  var _sleepT = null, _sleepWired = false, _sleepRainT = null, _sleepLogT = null, _sleepResize = null, _sleepLogI = 0;
  // Fake "brain" telemetry — the lines that scroll in the standby console.
  // Purely cosmetic flavour text; tweak freely. {n}/{p} get random numbers.
  var SLEEP_LOG = [
    "core ▸ booting volt.intelligence …",
    "brain ▸ loading model weights …… ok",
    "brain ▸ analyzing {n} posts",
    "brain ▸ ranking ad angles — {p} candidates",
    "brain ▸ scoring hooks — top {p}%",
    "learn ▸ +{p} signals from live performance",
    "vision ▸ synthesising supporting image …",
    "queue ▸ {p} posts scheduled this week",
    "kit ▸ open-rate model refreshed",
    "stats ▸ recomputing engagement curve",
    "core ▸ all systems nominal — standby"
  ];
  function _sn(a, b) { return Math.floor(a + Math.random() * (b - a)); }
  function getSleepCfg() { try { return JSON.parse(localStorage.getItem("volt_sleep") || "{}"); } catch (e) { return {}; } }
  function setSleepCfg(c) { try { localStorage.setItem("volt_sleep", JSON.stringify(c)); } catch (e) {} }
  function initSleep() {
    if (!_sleepWired) {
      _sleepWired = true;
      ["mousemove", "mousedown", "keydown", "touchstart", "scroll", "wheel"].forEach(function (ev) {
        window.addEventListener(ev, onActivity, true);
      });
    }
    scheduleSleep();
  }
  function scheduleSleep() {
    clearTimeout(_sleepT);
    var cfg = getSleepCfg();
    if (!cfg.on) return;
    var ms = Math.max(1, parseInt(cfg.mins, 10) || 5) * 60000;
    _sleepT = setTimeout(showSleep, ms);
  }
  function onActivity() {
    if (document.getElementById("va-sleep")) hideSleep();
    else scheduleSleep();
  }
  // Matrix-style falling code rain, throttled to ~18fps to stay GPU-light.
  function startRain() {
    var cv = document.getElementById("va-sleep-rain"); if (!cv || !cv.getContext) return;
    var ctx = cv.getContext("2d");
    // The tail of this string spells the product name, so it can't stay hardcoded — a Vantly
    // machine idling into a screen that rains "VOLT" is the most visible brand leak in the app.
    var glyphs = "ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈ0123456789<>[]{}=+*/#$%⚡◇" + String(BRAND.name || "").toUpperCase();
    var _th = BRAND.theme || null;
    var _rainRgb = (_th && _th.accentRgb) || "182,255,61";
    var _rainFade = _th ? "rgba(10,12,26,.14)" : "rgba(6,7,10,.14)";
    var fs = 16, cols = 0, drops = [];
    function resize() {
      cv.width = window.innerWidth; cv.height = window.innerHeight;
      cols = Math.ceil(cv.width / fs);
      drops = []; for (var i = 0; i < cols; i++) drops[i] = Math.random() * -60;
    }
    resize(); _sleepResize = resize; window.addEventListener("resize", resize);
    var last = 0;
    function frame(ts) {
      _sleepRainT = requestAnimationFrame(frame);
      if (ts - last < 55) return; last = ts;
      ctx.fillStyle = _rainFade; ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.font = "600 " + fs + "px 'JetBrains Mono',monospace";
      for (var i = 0; i < cols; i++) {
        var ch = glyphs.charAt(Math.floor(Math.random() * glyphs.length));
        var x = i * fs, y = drops[i] * fs;
        if (drops[i] > 0 && Math.random() > 0.985) ctx.fillStyle = "rgba(236,238,243,.92)"; // bright lead glyph
        else ctx.fillStyle = "rgba(" + _rainRgb + "," + (0.22 + Math.random() * 0.5).toFixed(2) + ")";
        ctx.fillText(ch, x, y);
        if (y > cv.height && Math.random() > 0.975) drops[i] = 0;
        drops[i] += 0.6;
      }
    }
    _sleepRainT = requestAnimationFrame(frame);
  }
  function stopRain() {
    if (_sleepRainT) { cancelAnimationFrame(_sleepRainT); _sleepRainT = null; }
    if (_sleepResize) { window.removeEventListener("resize", _sleepResize); _sleepResize = null; }
  }
  function pushLog() {
    var box = document.getElementById("va-sleep-log"); if (!box) return;
    var raw = SLEEP_LOG[_sleepLogI % SLEEP_LOG.length]; _sleepLogI++;
    var line = raw.replace(/\{n\}/g, _sn(400, 2400).toLocaleString()).replace(/\{p\}/g, _sn(3, 42));
    var parts = line.split(" ▸ ");
    var html = parts.length > 1 ? '<span class="mut">' + esc(parts[0]) + "</span> ▸ " + esc(parts.slice(1).join(" ▸ ")) : esc(line);
    var d = document.createElement("div"); d.className = "ln"; d.innerHTML = html;
    box.appendChild(d);
    while (box.children.length > 6) box.removeChild(box.firstChild);
  }
  function showSleep(force) {
    var cfg = getSleepCfg(); if ((!cfg.on && force !== true) || document.getElementById("va-sleep")) return;
    if (document.getElementById("vk-ov") && document.getElementById("vk-ov").classList.contains("open")) return; // don't cover the command palette
    if (!document.getElementById("va-sleep-style")) {
      var st = document.createElement("style"); st.id = "va-sleep-style";
      st.textContent =
        "#va-sleep{position:fixed;inset:0;z-index:100010;display:flex;flex-direction:column;align-items:center;justify-content:center;cursor:none;opacity:0;transition:opacity .8s ease;overflow:hidden;" +
          "background:radial-gradient(circle at 50% 42%,rgba(8,15,10,.82),rgba(5,6,9,.97) 72%);}" +
        "#va-sleep.on{opacity:1;}" +
        "#va-sleep-rain{position:fixed;inset:0;z-index:0;opacity:.55;}" +
        "#va-sleep .vs-scan{position:fixed;inset:0;z-index:1;pointer-events:none;background:repeating-linear-gradient(0deg,rgba(0,0,0,.14) 0 1px,transparent 1px 3px);mix-blend-mode:overlay;animation:vsflick 6s steps(60) infinite;}" +
        "#va-sleep .vs-corner{position:fixed;width:52px;height:52px;z-index:2;border:2px solid rgba(182,255,61,.5);}" +
        "#va-sleep .vs-corner.tl{top:30px;left:30px;border-right:0;border-bottom:0;}#va-sleep .vs-corner.tr{top:30px;right:30px;border-left:0;border-bottom:0;}" +
        "#va-sleep .vs-corner.bl{bottom:30px;left:30px;border-right:0;border-top:0;}#va-sleep .vs-corner.br{bottom:30px;right:30px;border-left:0;border-top:0;}" +
        "#va-sleep .vs-stage{position:relative;z-index:3;display:flex;flex-direction:column;align-items:center;}" +
        "#va-sleep .vs-reactor{width:96px;height:96px;filter:drop-shadow(0 0 26px rgba(182,255,61,.5));}" +
        "#va-sleep .ring{fill:none;transform-origin:100px 100px;}" +
        "#va-sleep .r1{stroke:rgba(182,255,61,.55);stroke-width:1.5;stroke-dasharray:6 10;animation:vjspin 9s linear infinite;}" +
        "#va-sleep .r2{stroke:rgba(127,200,255,.6);stroke-width:1.5;stroke-dasharray:2 7;animation:vjspin 5s linear infinite reverse;}" +
        "#va-sleep .r3{stroke:rgba(182,255,61,.7);stroke-width:2;stroke-dasharray:46 14;animation:vjspin 16s linear infinite;}" +
        "#va-sleep .core{fill:rgba(182,255,61,.1);stroke:rgba(182,255,61,.95);stroke-width:2;transform-origin:100px 100px;animation:vjpulse 2s ease-in-out infinite;}" +
        "#va-sleep .vs-word{font-family:var(--fd,'Unbounded',system-ui);font-weight:800;font-size:32px;letter-spacing:4px;color:#fff;margin-top:14px;text-shadow:0 0 30px rgba(182,255,61,.35);animation:vsglitch 5.5s steps(1) infinite;}#va-sleep .vs-word span{color:var(--accent,#B6FF3D);}" +
        "#va-sleep .vs-console{margin-top:24px;width:min(520px,86vw);height:150px;overflow:hidden;border:1px solid rgba(182,255,61,.2);border-radius:12px;background:rgba(9,13,11,.5);padding:13px 16px;font-family:'JetBrains Mono',var(--fm,monospace);font-size:12.5px;line-height:1.68;color:rgba(182,255,61,.82);box-shadow:inset 0 0 44px rgba(182,255,61,.05);display:flex;flex-direction:column;justify-content:flex-end;}" +
        "#va-sleep .vs-console .ln{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:.85;animation:vsln .45s ease both;}" +
        "#va-sleep .vs-console .ln .mut{color:rgba(127,200,255,.72);}" +
        "#va-sleep .vs-console .prompt{opacity:.9;color:rgba(236,238,243,.85);}" +
        "#va-sleep .vs-console .cur{display:inline-block;width:8px;height:13px;background:var(--accent,#B6FF3D);margin-left:5px;vertical-align:-2px;animation:vscur 1s steps(1) infinite;}" +
        "#va-sleep .vs-standby{font-family:var(--fm,monospace);font-size:11px;letter-spacing:4px;text-transform:uppercase;color:var(--accent,#B6FF3D);margin-top:22px;opacity:.75;animation:vspulse 3s ease-in-out infinite;}" +
        "@keyframes vspulse{0%,100%{opacity:.4;}50%{opacity:.85;}}" +
        "@keyframes vsln{from{opacity:0;transform:translateY(5px);}to{opacity:.85;transform:none;}}" +
        "@keyframes vscur{50%{opacity:0;}}" +
        "@keyframes vsflick{0%,100%{opacity:.5;}48%{opacity:.5;}49%{opacity:.2;}50%{opacity:.7;}51%{opacity:.35;}}" +
        "@keyframes vsglitch{0%,92%,100%{text-shadow:0 0 30px rgba(182,255,61,.35);}93%{text-shadow:-2px 0 rgba(127,200,255,.9),2px 0 rgba(182,255,61,.9);}96%{text-shadow:2px 0 rgba(127,200,255,.9),-2px 0 rgba(182,255,61,.9);}}" +
        "@keyframes vjspin{to{transform:rotate(360deg);}}@keyframes vjpulse{0%,100%{opacity:.6;}50%{opacity:1;}}";
      document.head.appendChild(st);
    }
    var o = document.createElement("div"); o.id = "va-sleep";
    o.innerHTML =
      '<canvas id="va-sleep-rain"></canvas>' +
      '<div class="vs-scan"></div>' +
      '<div class="vs-corner tl"></div><div class="vs-corner tr"></div><div class="vs-corner bl"></div><div class="vs-corner br"></div>' +
      '<div class="vs-stage">' +
        '<svg class="vs-reactor" viewBox="0 0 200 200" aria-hidden="true">' +
          '<circle class="ring r3" cx="100" cy="100" r="86"></circle><circle class="ring r1" cx="100" cy="100" r="68"></circle>' +
          '<circle class="ring r2" cx="100" cy="100" r="50"></circle><circle class="core" cx="100" cy="100" r="30"></circle>' +
          '<circle cx="100" cy="100" r="6" fill="var(--accent,#B6FF3D)"></circle></svg>' +
        '<div class="vs-word">VOLT<span>_</span></div>' +
        '<div class="vs-console"><div id="va-sleep-log"></div>' +
          '<div class="ln prompt"><span class="mut">volt@brain</span>:~<span class="cur"></span></div></div>' +
        '<div class="vs-standby">◇ Standby — move to wake</div>' +
      '</div>';
    document.body.appendChild(o);
    startRain();
    _sleepLogI = 0; pushLog(); pushLog();
    _sleepLogT = setInterval(pushLog, 1600);
    requestAnimationFrame(function () { o.classList.add("on"); });
  }
  function hideSleep() {
    var o = document.getElementById("va-sleep"); if (!o) return;
    stopRain();
    clearInterval(_sleepLogT); _sleepLogT = null;
    o.style.opacity = "0"; setTimeout(function () { if (o.parentNode) o.parentNode.removeChild(o); }, 800);
  }
  /* ================= END SLEEP UI ================= */

  /* ---------- settings (keys on desktop + sign out) ---------- */
  function keyFieldsHTML() {
    var k = getKeys();
    var out = '<div class="va-keys"><p class="va-keys-h">Your API keys</p><p class="va-keys-note">Studio needs no key. Add as many AI keys as you like — ' + esc(BRAND.name) + ' tries them top-to-bottom and auto-falls-over to the next when one is rate-limited or out of quota. More keys = fewer interruptions.</p>';
    ["gemini", "gemini2", "groq", "cerebras", "openrouter", "mistral", "openai", "postiz", "kit", "wpUrl", "wpUser", "wpKey"].forEach(function (id) {
      var i = KEYS[id];
      var link = i.url ? '<a class="va-get" href="' + i.url + '" target="_blank" rel="noopener">' + (/wordpress|postiz/i.test(i.url) ? "Guide ↗" : "Get key ↗") + '</a>' : "";
      var ph = i.ph || ("Paste your " + i.label + (/wordpress|username/i.test(i.label) ? "" : " key"));
      out += '<div class="va-field"><div><span class="nm">' + i.label + ' <span class="pw">· ' + esc(i.sub) + '</span></span>' + link + '</div>' +
        '<input class="va-input" id="va-k-' + id + '" type="text" autocomplete="off" spellcheck="false" placeholder="' + esc(ph) + '" value="' + esc(k[id] || "") + '" style="margin-top:6px;" /></div>';
    });
    out += '<div class="va-field"><span class="nm">Postiz API URL <span class="pw">· blank = cloud</span></span><input class="va-input" id="va-k-postizUrl" type="text" autocomplete="off" placeholder="https://api.postiz.com/public/v1" value="' + esc(k.postizUrl || "") + '" style="margin-top:6px;" /></div></div>';
    return out;
  }
  function ollamaFieldsHTML() {
    var c = ollamaCfg();
    return '<div class="va-keys" style="margin-top:16px;">' +
      '<p class="va-keys-h">Local AI <span style="font-size:11px;color:#57E39A;font-weight:700;letter-spacing:.04em;">FREE · OFFLINE</span></p>' +
      '<p class="va-keys-note">Run Copy &amp; Email on your own machine with <b style="color:#ECEEF3;">Ollama</b> — no API cost, fully private. Install it from ollama.com, run <code style="color:#B6FF3D;">ollama pull llama3.1</code>, then switch this on. If it can’t reach Ollama it quietly falls back to the cloud.</p>' +
      '<label class="va-field" style="display:flex;align-items:center;gap:10px;cursor:pointer;"><input type="checkbox" id="va-oll-on" ' + (c.on ? "checked" : "") + ' style="width:18px;height:18px;accent-color:#B6FF3D;"><span class="nm">Use local AI for Copy &amp; Email</span></label>' +
      '<div class="va-field"><span class="nm">Model</span><input class="va-input" id="va-oll-model" type="text" autocomplete="off" spellcheck="false" placeholder="llama3.1" value="' + esc(c.model || "") + '" style="margin-top:6px;" /></div>' +
      '<div class="va-field"><span class="nm">Ollama URL <span class="pw">· blank = localhost</span></span><input class="va-input" id="va-oll-url" type="text" autocomplete="off" spellcheck="false" placeholder="http://127.0.0.1:11434" value="' + esc(c.url || "") + '" style="margin-top:6px;" /></div>' +
      '</div>';
  }
  function saveOllama() {
    var on = document.getElementById("va-oll-on"), m = document.getElementById("va-oll-model"), u = document.getElementById("va-oll-url");
    try { localStorage.setItem("volt_ollama", JSON.stringify({ on: !!(on && on.checked), model: (m && m.value.trim()) || "", url: (u && u.value.trim()) || "" })); } catch (e) {}
  }
  /* ---------- plan & usage (Phase C billing) ---------- */
  var BILL_API = "https://tshephos-lab.vercel.app/api/billing";
  function loadBilling() {
    var box = document.getElementById("va-bill");
    if (!box) return;
    box.innerHTML = '<p class="va-keys-note" style="margin:12px 0 2px;"><span class="spinner"></span> Loading plan…</p>';
    fetch(BILL_API + "?action=usage").then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); }).then(function (o) {
      if (!o.ok) { box.innerHTML = ""; return; }
      var j = o.j;
      // An UNCAPPED plan gets a plain count, not a progress bar. Showing "320 / 150" with a red
      // bar announced a limit that does not exist and cannot be collected on — it read as a
      // warning when the number is only there so you can watch cost.
      var capped = j.limit > 0;
      var pct = capped ? Math.min(100, Math.round((j.used / j.limit) * 100)) : 0;
      var html = '<div style="margin-top:14px;padding-top:14px;border-top:1px solid rgba(255,255,255,.09);">' +
        '<div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px;">' +
        '<span style="font-family:\'JetBrains Mono\',monospace;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#888F9D;">Plan &amp; usage</span>' +
        '<span style="font-size:12px;color:#ECEEF3;font-weight:700;">' + esc(j.label) + '</span></div>';
      if (capped) {
        html += '<div style="font-size:12px;color:#888F9D;margin-bottom:6px;">' + j.used + ' / ' + j.limit + ' AI generations this month</div>' +
          '<div style="height:7px;border-radius:99px;background:#1A1E28;overflow:hidden;margin-bottom:8px;"><i style="display:block;height:100%;width:' + pct + '%;background:' + (pct >= 90 ? "#FF7C7C" : "#B6FF3D") + ';"></i></div>';
      } else {
        html += '<div style="display:flex;align-items:baseline;gap:8px;margin-bottom:2px;">' +
          '<span style="font-family:\'Unbounded\',system-ui;font-size:26px;font-weight:800;color:#ECEEF3;line-height:1;">' + j.used + '</span>' +
          '<span style="font-size:12px;color:#888F9D;">AI generations this month</span></div>' +
          '<p class="va-keys-note" style="margin:6px 0 0;">No limit — this is here so you can see what you’re using, not to cap you.</p>';
      }
      if (j.billingReady) {
        html += '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;">';
        ["starter", "pro"].forEach(function (p) { if (p !== j.plan) html += '<button class="va-btn va-ghost va-up" data-plan="' + p + '" style="flex:1;">Upgrade to ' + p.charAt(0).toUpperCase() + p.slice(1) + '</button>'; });
        html += "</div>";
      } else if (capped && !j.enforced) {
        html += '<p class="va-keys-note" style="margin:2px 0 0;">Usage is tracked; limits aren’t enforced yet.</p>';
      }
      html += '<div id="va-bill-status" style="font-size:12px;color:#7FC8FF;margin-top:8px;"></div></div>';
      box.innerHTML = html;
      [].forEach.call(box.querySelectorAll(".va-up"), function (b) { b.addEventListener("click", function () { upgrade(b.dataset.plan); }); });
    }).catch(function () { box.innerHTML = ""; });
  }
  function upgrade(plan) {
    var st = document.getElementById("va-bill-status");
    if (st) st.textContent = "Starting secure checkout…";
    fetch(BILL_API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "subscribe", plan: plan }) })
      .then(function (r) { return r.json(); }).then(function (j) {
        if (j && j.authorization_url) { window.open(j.authorization_url, "_blank", "noopener"); if (st) st.textContent = "Complete payment in the new tab, then reopen Settings."; }
        else if (st) st.textContent = (j && j.error) || "Could not start checkout.";
      }).catch(function () { if (st) st.textContent = "Network error — try again."; });
  }
  function ensureAcctStyle() {
    if (document.getElementById("va-acct-style")) return;
    var st = document.createElement("style"); st.id = "va-acct-style";
    st.textContent =
      "#va-modal .va-acct{display:flex;width:min(760px,94vw);height:min(560px,88vh);background:var(--surface,#14171F);border:1px solid var(--border-2,rgba(255,255,255,.14));border-radius:18px;overflow:hidden;box-shadow:0 30px 80px rgba(0,0,0,.55);font-family:var(--fb,system-ui);}" +
      ".va-acct-nav{width:210px;flex:none;background:#0D0F15;border-right:1px solid var(--border,rgba(255,255,255,.09));padding:18px 14px;display:flex;flex-direction:column;gap:4px;}" +
      ".va-acct-me{display:flex;align-items:center;gap:11px;padding:6px 6px 16px;margin-bottom:8px;border-bottom:1px solid var(--border,rgba(255,255,255,.09));}" +
      ".va-acct-av{width:40px;height:40px;flex:none;border-radius:50%;background:linear-gradient(135deg,#B6FF3D,#57E39A);color:#0A0B0F;font-family:var(--fd,system-ui);font-weight:800;font-size:18px;display:flex;align-items:center;justify-content:center;}" +
      ".va-acct-me .nm{font-weight:700;font-size:14px;color:var(--text,#ECEEF3);}.va-acct-me .em{font-size:11px;color:var(--dim,#888F9D);overflow:hidden;text-overflow:ellipsis;max-width:130px;white-space:nowrap;}" +
      ".va-tab{display:flex;align-items:center;gap:9px;width:100%;text-align:left;background:transparent;border:0;color:var(--dim,#888F9D);font-family:var(--fb,system-ui);font-size:13.5px;font-weight:600;padding:10px 12px;border-radius:10px;cursor:pointer;transition:all .14s;}" +
      ".va-tab:hover{background:rgba(255,255,255,.05);color:var(--text,#ECEEF3);}" +
      ".va-tab.active{background:rgba(182,255,61,.12);color:var(--accent,#B6FF3D);}" +
      ".va-tab-out{margin-top:auto;color:var(--low,#FF7C7C);}.va-tab-out:hover{background:rgba(255,124,124,.1);color:var(--low,#FF7C7C);}" +
      ".va-acct-body{flex:1;padding:26px 28px;overflow-y:auto;position:relative;}" +
      ".va-acct-x{position:absolute;top:16px;right:18px;background:transparent;border:0;color:var(--dim,#888F9D);font-size:18px;cursor:pointer;line-height:1;}" +
      ".va-acct-x:hover{color:var(--text,#ECEEF3);}" +
      ".va-pane[hidden]{display:none;}" +
      ".va-pane-h{font-family:var(--fd,system-ui);font-weight:800;font-size:20px;color:var(--text,#ECEEF3);margin:0 0 4px;}" +
      ".va-pane-sub{font-size:13px;color:var(--dim,#888F9D);margin:0 0 20px;line-height:1.5;}" +
      ".va-info-row{display:flex;justify-content:space-between;gap:12px;padding:12px 0;border-bottom:1px solid var(--border,rgba(255,255,255,.09));font-size:13.5px;}" +
      ".va-info-row .l{color:var(--dim,#888F9D);}.va-info-row .r{color:var(--text,#ECEEF3);font-weight:600;}" +
      ".va-toggle-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 0;font-size:14px;color:var(--text,#ECEEF3);}" +
      "@media(max-width:640px){#va-modal .va-acct{flex-direction:column;height:min(90vh,760px);}.va-acct-nav{width:auto;flex-direction:row;flex-wrap:wrap;border-right:0;border-bottom:1px solid var(--border,rgba(255,255,255,.09));}.va-tab-out{margin-top:0;}.va-acct-me{width:100%;}}";
    document.head.appendChild(st);
  }
  function acctVal(id) { var el = document.getElementById("va-k-" + id); return el ? el.value.trim() : ""; }
  function sleepPaneHTML() {
    var cfg = getSleepCfg();
    var opts = [1, 2, 5, 10, 15, 30].map(function (n) { return '<option value="' + n + '"' + ((parseInt(cfg.mins, 10) || 5) === n ? " selected" : "") + '>' + n + " minute" + (n > 1 ? "s" : "") + "</option>"; }).join("");
    return '<p class="va-pane-h">🌙 Sleep mode</p>' +
      '<p class="va-pane-sub">When you go idle, ' + esc(BRAND.name) + ' drops into an ambient standby screen — a live clock and glowing reactor, great as a desk display. Any mouse move or key press wakes it instantly.</p>' +
      '<label class="va-toggle-row"><span>Enable sleep mode</span><input type="checkbox" id="va-sleep-on"' + (cfg.on ? " checked" : "") + ' style="width:18px;height:18px;accent-color:#B6FF3D;cursor:pointer;"></label>' +
      '<div class="va-field" style="margin-top:6px;"><span class="nm">Sleep after</span><select class="va-input" id="va-sleep-mins" style="margin-top:6px;cursor:pointer;">' + opts + "</select></div>" +
      '<button class="va-btn va-ghost" id="va-sleep-preview" style="margin-top:14px;">▶ Preview standby screen</button>';
  }
  function accountPaneHTML(email) {
    var org = (session && session.user && (session.user.user_metadata && session.user.user_metadata.org)) || "";
    var appv = (isDesktop() && window.voltNative && window.voltNative.isDesktop) ? "Desktop app" : "Web";
    return '<p class="va-pane-h">👤 Account</p>' +
      '<p class="va-pane-sub">You\'re signed in to ' + esc(BRAND.name) + '. Manage your keys, sleep mode and usage from the tabs on the left.</p>' +
      '<div class="va-info-row"><span class="l">Email</span><span class="r">' + esc(email) + '</span></div>' +
      (org ? '<div class="va-info-row"><span class="l">Organisation</span><span class="r">' + esc(org) + '</span></div>' : "") +
      '<div class="va-info-row"><span class="l">Running on</span><span class="r">' + appv + '</span></div>' +
      '<div style="margin-top:20px;border-top:1px solid var(--border,rgba(255,255,255,.09));padding-top:18px;">' +
        '<button class="va-btn va-ghost" id="va-cp-toggle" style="width:100%;">🔒 Change password</button>' +
        '<div id="va-cp-fields" hidden style="margin-top:12px;">' +
          '<input class="va-input" id="va-cp-new" type="password" placeholder="New password (min 6 characters)" autocomplete="new-password" spellcheck="false" style="margin-bottom:8px;">' +
          '<input class="va-input" id="va-cp-confirm" type="password" placeholder="Confirm new password" autocomplete="new-password" spellcheck="false">' +
          '<button class="va-btn va-primary" id="va-cp-save" style="width:100%;margin-top:10px;">Update password</button>' +
          '<div class="va-saved" id="va-cp-msg" style="margin-top:8px;"></div>' +
        '</div>' +
      '</div>' +
      '<div class="va-row" style="margin-top:22px;"><button class="va-btn va-primary" id="va-signout-2" style="background:var(--low,#FF7C7C);border-color:var(--low,#FF7C7C);color:#0A0B0F;">🚪 Sign out</button></div>';
  }
  function showSettings(initialTab) {
    injectCSS(); ensureAcctStyle();
    if (document.getElementById("va-modal")) return;
    var email = esc(session && session.user && session.user.email || "");
    var initial = ((email.charAt(0) || "V")).toUpperCase();
    var m = document.createElement("div"); m.id = "va-modal";
    m.innerHTML =
      '<div class="va-acct">' +
        '<div class="va-acct-nav">' +
          '<div class="va-acct-me"><div class="va-acct-av">' + initial + '</div><div class="va-acct-meta"><div class="nm">' + (esc(firstName(email)) || "Your account") + '</div><div class="em">' + email + "</div></div></div>" +
          '<button class="va-tab active" data-tab="account">👤 Account</button>' +
          (desktopOffer() ? '<button class="va-tab" data-tab="desktop">🖥️ Desktop app</button>' : "") +
          (isDesktop() ? '<button class="va-tab" data-tab="keys">🔑 API Keys</button>' : "") +
          '<button class="va-tab" data-tab="sleep">🌙 Sleep Mode</button>' +
          '<button class="va-tab" data-tab="billing">💳 Usage &amp; Billing</button>' +
          '<button class="va-tab va-tab-out" id="va-signout">🚪 Sign out</button>' +
        "</div>" +
        '<div class="va-acct-body">' +
          '<button class="va-acct-x" id="va-close">✕</button>' +
          '<div class="va-pane" data-pane="account">' + accountPaneHTML(email) + "</div>" +
          (desktopOffer() ? '<div class="va-pane" data-pane="desktop" hidden>' + desktopPaneHTML() + "</div>" : "") +
          (isDesktop() ? '<div class="va-pane" data-pane="keys" hidden><p class="va-pane-h">🔑 API Keys</p>' + keyFieldsHTML() + '<button class="va-btn va-primary" id="va-save" style="width:100%;margin-top:8px;">Save keys</button><div class="va-saved" id="va-saved"></div>' + ollamaFieldsHTML() + "</div>" : "") +
          '<div class="va-pane" data-pane="sleep" hidden>' + sleepPaneHTML() + "</div>" +
          '<div class="va-pane" data-pane="billing" hidden><p class="va-pane-h">💳 Usage &amp; Billing</p><div id="va-bill"></div></div>' +
        "</div>" +
      "</div>";
    document.body.appendChild(m);
    if (desktopOffer()) loadDesktopInfo(paintDesktopInfo);
    loadBilling();
    // Tab switching.
    function selectTab(name) {
      m.querySelectorAll(".va-tab[data-tab]").forEach(function (t) { t.classList.toggle("active", t.getAttribute("data-tab") === name); });
      m.querySelectorAll(".va-pane[data-pane]").forEach(function (p) { p.hidden = p.getAttribute("data-pane") !== name; });
    }
    m.querySelectorAll(".va-tab[data-tab]").forEach(function (t) { t.addEventListener("click", function () { selectTab(t.getAttribute("data-tab")); }); });
    if (initialTab) selectTab(initialTab);
    // Keys save + Ollama.
    ["va-oll-on", "va-oll-model", "va-oll-url"].forEach(function (id) { var el = document.getElementById(id); if (el) el.addEventListener("change", saveOllama); });
    var save = document.getElementById("va-save");
    if (save) save.addEventListener("click", function () {
      saveKeys({ gemini: acctVal("gemini"), gemini2: acctVal("gemini2"), groq: acctVal("groq"), cerebras: acctVal("cerebras"), openrouter: acctVal("openrouter"), mistral: acctVal("mistral"), openai: acctVal("openai"), postiz: acctVal("postiz"), postizUrl: acctVal("postizUrl"), kit: acctVal("kit"), wpUrl: acctVal("wpUrl"), wpUser: acctVal("wpUser"), wpKey: acctVal("wpKey") });
      var s = document.getElementById("va-saved"); if (s) { s.textContent = "Saved ✓"; setTimeout(function () { s.textContent = ""; }, 1500); }
    });
    // Sleep controls.
    function saveSleep() { var on = document.getElementById("va-sleep-on"), mn = document.getElementById("va-sleep-mins"); setSleepCfg({ on: !!(on && on.checked), mins: parseInt(mn && mn.value, 10) || 5 }); scheduleSleep(); }
    var so = document.getElementById("va-sleep-on"); if (so) so.addEventListener("change", saveSleep);
    var sm = document.getElementById("va-sleep-mins"); if (sm) sm.addEventListener("change", saveSleep);
    var sp = document.getElementById("va-sleep-preview"); if (sp) sp.addEventListener("click", function () { m.remove(); setTimeout(function () { showSleep(true); }, 120); });
    // Close + sign out.
    m.addEventListener("click", function (e) { if (e.target === m) m.remove(); });
    document.getElementById("va-close").addEventListener("click", function () { m.remove(); });
    function doSignOut() { if (sb) sb.auth.signOut(); m.remove(); }
    document.getElementById("va-signout").addEventListener("click", doSignOut);
    var so2 = document.getElementById("va-signout-2"); if (so2) so2.addEventListener("click", doSignOut);
    // Change password.
    var cpT = document.getElementById("va-cp-toggle");
    if (cpT) cpT.addEventListener("click", function () { var f = document.getElementById("va-cp-fields"); if (f) { f.hidden = !f.hidden; if (!f.hidden) { var n = document.getElementById("va-cp-new"); if (n) n.focus(); } } });
    var cpS = document.getElementById("va-cp-save");
    if (cpS) cpS.addEventListener("click", function () {
      var np = document.getElementById("va-cp-new"), cf = document.getElementById("va-cp-confirm"), msg = document.getElementById("va-cp-msg");
      var p = (np && np.value) || "", c = (cf && cf.value) || "";
      function setMsg(t, ok) { if (msg) { msg.textContent = t; msg.style.color = ok ? "#57E39A" : "#FF7C7C"; } }
      if (p.length < 6) return setMsg("Password must be at least 6 characters.");
      if (p !== c) return setMsg("Those passwords don’t match.");
      if (!sb) return setMsg("Not connected — try again.");
      cpS.disabled = true; setMsg("Updating…", true);
      sb.auth.updateUser({ password: p }).then(function (r) {
        cpS.disabled = false;
        if (r && r.error) return setMsg(r.error.message || "Couldn’t update password.");
        setMsg("✓ Password updated.", true);
        if (np) np.value = ""; if (cf) cf.value = "";
      }).catch(function (e) { cpS.disabled = false; setMsg((e && e.message) || "Something went wrong."); });
    });
  }

  /* ---------- app shown / hidden ---------- */
  /* ---------- command palette (Ctrl/Cmd-K) — jump to any tool, run any action ---------- */
  function isMac() { return /Mac|iPhone|iPad/.test(navigator.platform || ""); }
  var CMDK_CSS =
    '#vk-ov{position:fixed;inset:0;z-index:100050;display:none;align-items:flex-start;justify-content:center;padding:13vh 20px 20px;background:rgba(6,7,10,.55);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);font-family:"Plus Jakarta Sans",system-ui,sans-serif;}' +
    '#vk-ov.open{display:flex;}' +
    '#vk{width:100%;max-width:560px;background:linear-gradient(180deg,#171a22,#111319);border:1px solid rgba(255,255,255,.14);border-radius:16px;box-shadow:0 40px 100px -30px rgba(0,0,0,.9);overflow:hidden;animation:vkin .16s ease;}' +
    '@keyframes vkin{from{opacity:0;transform:translateY(-8px);}to{opacity:1;transform:none;}}' +
    '@media(prefers-reduced-motion:reduce){#vk{animation:none;}}' +
    '#vk-in{width:100%;box-sizing:border-box;border:none;background:transparent;color:#ECEEF3;font-family:inherit;font-size:17px;padding:18px 20px;outline:none;border-bottom:1px solid rgba(255,255,255,.09);}' +
    '#vk-in::placeholder{color:#5B616D;}' +
    '#vk-list{max-height:46vh;overflow-y:auto;padding:8px;}' +
    '.vk-item{display:flex;align-items:center;gap:13px;padding:10px 13px;border-radius:11px;cursor:pointer;}' +
    '.vk-item .vk-e{width:22px;text-align:center;font-size:16px;flex:none;}' +
    '.vk-item .vk-t{font-size:14.5px;color:#ECEEF3;font-weight:600;line-height:1.2;}' +
    '.vk-item .vk-s{font-size:12px;color:#888F9D;line-height:1.3;}' +
    '.vk-item.sel{background:rgba(182,255,61,.14);}.vk-item.sel .vk-t{color:#B6FF3D;}' +
    '.vk-empty{padding:22px;text-align:center;color:#5B616D;font-size:13px;}' +
    '#vk-foot{display:flex;gap:16px;padding:9px 16px;border-top:1px solid rgba(255,255,255,.09);color:#5B616D;font-family:"JetBrains Mono",monospace;font-size:10.5px;}' +
    '#vk-foot b{color:#888F9D;font-weight:700;}' +
    '#va-cmdk{font-family:"JetBrains Mono",monospace;font-size:10.5px;font-weight:700;color:#888F9D;background:#0D0F15;border:1px solid rgba(255,255,255,.14);border-radius:100px;padding:0 10px;height:30px;cursor:pointer;transition:all .18s;}' +
    '#va-cmdk:hover{color:#0A0B0F;background:#B6FF3D;border-color:#B6FF3D;}';

  // Pages can add their own commands: window.voltRegisterCommand({title, sub, emoji, run})
  window.voltRegisterCommand = function (c) { (window.__voltCmds = window.__voltCmds || []).push(c); };

  // Actions for the current tool — detected by which buttons exist + are enabled on this page.
  function pageCommands() {
    var page = (location.pathname.split("/").pop() || "index.html").toLowerCase();
    var defs = {
      "": [["gen", "Generate ad angles", "✨"], ["saveDraftBtn", "Save this brief", "💾"]],
      "index.html": [["gen", "Generate ad angles", "✨"], ["saveDraftBtn", "Save this brief", "💾"]],
      "analytics.html": [["run", "Analyze performance", "📊"]],
      "email.html": [["run", "Build the email", "✉️"], ["kitBtn", "Send to Kit", "📤"], ["saveDraftBtn", "Save draft", "💾"]],
      "video.html": [["capBtn", "Generate captions", "💬"], ["exportBtn", "Export the short", "⬇️"]],
      "smartclip.html": [["scan", "Find the moments", "🎯"], ["frameAll", "Auto-frame every clip", "🎞"], ["sendSel", "Send selected to the editor", "→"]],
      "studio.html": [["btn-download", "Download HD PNG", "🖼️"], ["btn-download-all", "Resize to all 3 formats", "✨"], ["btn-download-zip", "Export all 6 slides (ZIP)", "🗂️"]]
    };
    var list = defs[page] || [], out = [];
    list.forEach(function (a) {
      var el = document.getElementById(a[0]);
      if (el && !el.disabled) out.push({ title: a[1], sub: "This tool", emoji: a[2], run: function () { var b = document.getElementById(a[0]); if (b) b.click(); } });
    });
    return out;
  }
  function baseCommands() {
    var tools = [
      { t: "Copy Lab", s: "Write ranked ad angles", e: "✍️", href: "index.html" },
      { t: "Campaign", s: "One brief → whole campaign", e: "⚡", href: "campaign.html" },
      { t: "Studio", s: "Design graphics", e: "🎨", href: "studio.html" },
      { t: "Stats", s: "Performance & insights", e: "📊", href: "analytics.html" },
      { t: "Email", s: "Build a newsletter", e: "✉️", href: "email.html" },
      { t: "Video", s: "Make a short", e: "🎬", href: "video.html" },
      { t: "Guide", s: "How to use " + BRAND.name, e: "📖", href: "guide.html" }
    ];
    if (!CAMPAIGN_LIVE) tools = tools.filter(function (x) { return x.href !== "campaign.html"; });
    var here = (location.pathname.split("/").pop() || "index.html").toLowerCase();
    if (isStudioOnly()) tools = tools.filter(function (x) { return x.href === "studio.html"; });
    var cmds = tools.filter(function (x) { return x.href.toLowerCase() !== here; })
      .map(function (x) { return { title: "Go to " + x.t, sub: x.s, emoji: x.e, run: function () { location.href = x.href; } }; });
    cmds.push({ title: "Settings & API keys", sub: "Manage your account", emoji: "⚙️", run: showSettings });
    cmds.push({ title: "Check for updates", sub: "Reload the latest version", emoji: "↻", run: function () { try { localStorage.setItem("volt_just_updated", "1"); } catch (e) {} location.reload(); } });
    cmds.push({ title: "Sign out", sub: "", emoji: "🚪", run: function () { if (sb) sb.auth.signOut(); } });
    return pageCommands().concat(window.__voltCmds || []).concat(cmds);
  }
  function vkScore(q, s) {
    s = s.toLowerCase(); q = (q || "").trim().toLowerCase();
    if (!q) return 50;
    var idx = s.indexOf(q); if (idx >= 0) return 100 - idx;
    var qi = 0; for (var i = 0; i < s.length && qi < q.length; i++) { if (s[i] === q[qi]) qi++; }
    return qi === q.length ? 1 : -1;
  }
  var cmdkReady = false, vkSel = 0, vkItems = [];
  function initCmdK() {
    if (cmdkReady) return; cmdkReady = true;
    var st = document.createElement("style"); st.id = "va-cmdk-style"; st.textContent = CMDK_CSS; document.head.appendChild(st);
    var ov = document.createElement("div"); ov.id = "vk-ov";
    ov.innerHTML = '<div id="vk"><input id="vk-in" type="text" placeholder="Search ' + esc(BRAND.name) + ' — jump to a tool or run an action…" autocomplete="off" spellcheck="false" /><div id="vk-list"></div><div id="vk-foot"><span><b>↑↓</b> move</span><span><b>↵</b> open</span><span><b>esc</b> close</span></div></div>';
    document.body.appendChild(ov);
    var inp = document.getElementById("vk-in"), list = document.getElementById("vk-list");
    function closeK() { ov.classList.remove("open"); }
    function openK() { ov.classList.add("open"); inp.value = ""; vkSel = 0; render(""); setTimeout(function () { inp.focus(); }, 20); }
    window.voltOpenCommand = openK;
    function render(q) {
      var scored = [];
      baseCommands().forEach(function (c) { var sc = vkScore(q, c.title + " " + (c.sub || "")); if (sc >= 0) scored.push({ c: c, sc: sc }); });
      scored.sort(function (a, b) { return b.sc - a.sc; });
      vkItems = scored.map(function (x) { return x.c; });
      if (vkSel >= vkItems.length) vkSel = 0;
      if (!vkItems.length) { list.innerHTML = '<div class="vk-empty">No matches.</div>'; return; }
      list.innerHTML = vkItems.map(function (c, i) {
        return '<div class="vk-item' + (i === vkSel ? " sel" : "") + '" data-i="' + i + '"><span class="vk-e">' + (c.emoji || "•") + '</span><div><div class="vk-t">' + esc(c.title) + "</div>" + (c.sub ? '<div class="vk-s">' + esc(c.sub) + "</div>" : "") + "</div></div>";
      }).join("");
    }
    function setSel(i) { vkSel = i; var els = list.querySelectorAll(".vk-item"); for (var k = 0; k < els.length; k++) els[k].classList.toggle("sel", k === i); var s = els[i]; if (s) s.scrollIntoView({ block: "nearest" }); }
    function run(i) { var c = vkItems[i]; if (!c) return; closeK(); try { c.run(); } catch (e) {} }
    inp.addEventListener("input", function () { vkSel = 0; render(inp.value); });
    inp.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown") { e.preventDefault(); setSel(Math.min(vkItems.length - 1, vkSel + 1)); }
      else if (e.key === "ArrowUp") { e.preventDefault(); setSel(Math.max(0, vkSel - 1)); }
      else if (e.key === "Enter") { e.preventDefault(); run(vkSel); }
      else if (e.key === "Escape") { e.preventDefault(); closeK(); }
    });
    list.addEventListener("click", function (e) { var it = e.target.closest(".vk-item"); if (it) run(parseInt(it.dataset.i, 10)); });
    list.addEventListener("mousemove", function (e) { var it = e.target.closest(".vk-item"); if (it) { var i = parseInt(it.dataset.i, 10); if (i !== vkSel) setSel(i); } });
    ov.addEventListener("click", function (e) { if (e.target === ov) closeK(); });
    document.addEventListener("keydown", function (e) {
      if ((e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "K")) { e.preventDefault(); if (ov.classList.contains("open")) closeK(); else openK(); }
    });
  }

  /* ---------- module RESULTS persistence ----------
     The field autosave below only restores what you TYPED. This keeps what a module
     GENERATED (campaign results, copy angles, email body…) so leaving a tool and coming
     back doesn't start you from scratch. Per-module key, TTL'd, size-capped. */
  var STATE_TTL_DAYS = 14, STATE_MAX = 400000; // ~400KB per module
  window.voltState = {
    key: function (name) { return "volt_state_" + String(name || (location.pathname.split("/").pop() || "index")).toLowerCase(); },
    save: function (name, data) {
      try {
        if (data == null) return this.clear(name);
        var s = JSON.stringify({ t: Date.now(), v: data });
        if (s.length > STATE_MAX) return false;       // too big — skip rather than blow the quota
        localStorage.setItem(this.key(name), s);
        return true;
      } catch (e) { return false; }
    },
    load: function (name, maxAgeDays) {
      try {
        var raw = localStorage.getItem(this.key(name));
        if (!raw) return null;
        var d = JSON.parse(raw);
        if (!d || d.v == null) return null;
        var age = (Date.now() - (d.t || 0)) / 86400000;
        if (age > (maxAgeDays || STATE_TTL_DAYS)) { this.clear(name); return null; }
        return d.v;
      } catch (e) { return null; }
    },
    savedAt: function (name) {
      try { var d = JSON.parse(localStorage.getItem(this.key(name)) || "null"); return d && d.t ? new Date(d.t) : null; } catch (e) { return null; }
    },
    clear: function (name) { try { localStorage.removeItem(this.key(name)); } catch (e) {} return true; },
  };

  /* ---------- org settings: which modules / designs are retired ----------
     Written only by the owner (server-enforced in api/projects.js), READ by everyone — this is
     where the reading half happens. Cached so nav doesn't flicker on load; refreshed in the
     background. Retiring hides a thing from the pickers; it never deletes anything. */
  var OS_LS = "volt_orgsettings";
  function orgSettings() {
    try { var c = JSON.parse(localStorage.getItem(OS_LS) || "null"); return (c && c.v) || {}; } catch (e) { return {}; }
  }
  window.voltOrgSettings = orgSettings;
  // THE MONTHLY REFRESH: when a new design ships, the older ones are RETIRED (hidden from the pickers,
  // never deleted; every export already made is untouched) and listed here, in code, so it ships with the
  // release instead of waiting for someone to click through Admin. Bring one back after a couple of months by
  // deleting it from this list, or any time from Admin, Studio designs (an explicit "live" there wins over
  // this list). 2026-12: Arch joined Navy and Spotlight; the other five Creative looks rest.
  // `dirs` does the same for the premium families' directions ("family.dir"; studio.html premDirKeys).
  // 2026-12-08: every direction older than the December 2026 designs (studio-engine.js section F3) rests,
  // two new ones per family replace them. Bring one back by deleting its key here.
  var RETIRED_DIRS_2026_12 = {
    funding: "abce", solutions: "abc", newsletter: "abc", providers: "abcd", findpros: "abcd", feature: "abcd",
    founder: "abc", contributor: "ab", roundup: "abc", podcast: "abc", merch: "abc", hub: "abc", glossary: "abc",
    webinar: "abcdef", resources: "abc"
  };
  var RETIRED_BY_DEFAULT = { themes: { classic: 1, cinematic: 1, modern: 1, editorial: 1, bold: 1 }, dirs: {} };
  Object.keys(RETIRED_DIRS_2026_12).forEach(function (fam) {
    RETIRED_DIRS_2026_12[fam].split("").forEach(function (d) { RETIRED_BY_DEFAULT.dirs[fam + "." + d] = 1; });
  });
  window.voltRetiredDefaults = RETIRED_BY_DEFAULT;
  function retired(group, key) {
    // The Festive look is SEASONAL: outside the dates (or with the owner's Christmas switch off) it rests,
    // whatever anyone ticked; see FESTIVE_SEASON below.
    if (group === "themes" && key === "festive" && !festiveOn()) return true;
    var s = orgSettings(), v = s && s[group] && s[group][key];
    if (v === false) return true;      // the owner retired it in Admin
    if (v === true) return false;      // the owner re-enabled it in Admin: beats the list below
    return !!(RETIRED_BY_DEFAULT[group] && RETIRED_BY_DEFAULT[group][key]);
  }
  window.voltRetired = retired;
  // ALL LEGACY DESIGNS RETIRED (Joel, 17 Dec 2026, the night before the 2026 brand goes "full force"): once the
  // rebrand is released, SME South Africa work uses ONLY the 2026 designs. Every legacy SME design rests: the
  // ones with a 2026 twin (already, via api/_rebrand RETIRES) AND the ones without one (Creative looks, the
  // other Studio families incl. Stage Notes, the Sequence/Sponsored/HUB/Light emails, Q&A and Freeform video),
  // plus the legacy SME brand kit itself. Hidden, never deleted. Client brands (Serv and other private
  // workspaces) are untouched: those families are THEIR designs, not SME's legacy. The owner's switch is
  // Admin, Legacy designs (org settings legacy.live === true brings everything back for the whole team).
  function legacyRetired() {
    if (BRAND !== BRANDS.volt || !window.voltRebrandReleased) return false;
    var s = orgSettings();
    return !(s && s.legacy && s.legacy.live === true);
  }
  window.voltLegacyRetired = legacyRetired;

  /* ---------- the festive season: Christmas 2026 ----------
     ONE place holds the whole season: its dates, the wording on offer and the owner's switch. Studio and
     Campaign ask voltFestive() what to send the design engine (studio-engine.js draws the bunting, gift tag
     and sparkles on top of the finished design: festiveApply); Studio's Festive look asks voltRetired above.
     January needs no cleanup: after `until` every answer here is "off" by itself, and next year is a new id.
     The owner's Admin switch (seasonal[id] === false) turns it off early; nothing turns it on outside the
     dates. Volt only: Vantly shares this file and Studio, and never gets SME's red/green/gold Christmas. */
  var FESTIVE_SEASON = { id: "xmas-2026", from: "2026-12-01", until: "2027-01-06", ends: "6 January",
    tags: ["Season\u2019s Greetings", "Merry Christmas"] };
  window.voltFestiveSeason = BRAND === BRANDS.volt ? FESTIVE_SEASON : null;   // Vantly's pages never see a season
  function festiveToday() {
    var d = new Date();
    return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
  }
  function festiveInSeason() { var t = festiveToday(); return t >= FESTIVE_SEASON.from && t <= FESTIVE_SEASON.until; }
  function festiveOn() {
    if (BRAND !== BRANDS.volt) return false;
    var s = orgSettings(), v = s && s.seasonal && s.seasonal[FESTIVE_SEASON.id];
    if (v === false) return false;                 // the owner switched Christmas off in Admin
    return festiveInSeason();
  }
  window.voltFestiveOn = festiveOn;
  // What a render sends the engine: null when the season is off or this post opted out (tag === ""), else
  // { tag }. Called with no argument (Campaign) it gets the season's default wording.
  window.voltFestive = function (tag) {
    if (!festiveOn() || tag === "" || tag === null) return null;
    return { tag: String(tag || FESTIVE_SEASON.tags[0]).slice(0, 40) };
  };
  // Remember that this browser saw the season live, so the "Christmas is packed away" note in January goes
  // to people who actually had it, not to someone signing in for the first time on 8 January.
  try { if (festiveOn() && !localStorage.getItem("volt_festive_seen_" + FESTIVE_SEASON.id)) localStorage.setItem("volt_festive_seen_" + FESTIVE_SEASON.id, String(Date.now())); } catch (e) {}
  function hideModule(k) {
    var sel = 'a[href="' + k + '.html"]';
    [].forEach.call(document.querySelectorAll(sel), function (a) { a.style.display = "none"; });
  }
  // Brand-level module defaults (BRAND.hiddenModules). Runs ahead of the org-settings early-return
  // because a brand-new org has no saved settings at all and must STILL get the brand's default
  // module set — otherwise Vantly's first-ever sign-in shows the three families it doesn't ship.
  // An org that has explicitly re-enabled one (modules[k] === true) overrides the brand default.
  function applyBrandModules(s) {
    var hidden = BRAND.hiddenModules; if (!hidden || !hidden.length) return;
    var mods = (s && s.modules) || {};
    hidden.forEach(function (k) { if (mods[k] !== true) hideModule(k); });
  }
  // A rail group header ("Publish", "Measure") left standing over zero visible tiles reads as a
  // broken nav, so drop the header and its spacer once everything under it is hidden.
  function pruneRailGroups() {
    var rail = document.getElementById("va-rail"); if (!rail) return;
    var kids = [].slice.call(rail.children);
    kids.forEach(function (el, i) {
      if (!el.classList || !el.classList.contains("r-grp")) return;
      var anyVisible = false;
      for (var j = i + 1; j < kids.length; j++) {
        var nx = kids[j];
        if (nx.classList && (nx.classList.contains("r-grp") || nx.classList.contains("r-gap"))) break;
        if (nx.classList && nx.classList.contains("r-tile") && nx.style.display !== "none") { anyVisible = true; break; }
      }
      if (anyVisible) return;
      el.style.display = "none";
      var prev = kids[i - 1];
      if (prev && prev.classList && prev.classList.contains("r-gap")) prev.style.display = "none";
    });
  }
  /* ---------- Studio-only members ----------
     The owner can limit named people to Studio (STUDIO_ONLY_EMAILS in Vercel). The SERVER is what
     enforces it: every other tool's API refuses them (api/_guard.js). This half only makes the page
     match, so they see one tool instead of a wall of refusals. /api/access says whether this
     signed-in person is limited; the answer is cached so the menu is right from first paint. */
  var AC_LS = "volt_access";
  function accessState() { try { return JSON.parse(localStorage.getItem(AC_LS) || "null") || {}; } catch (e) { return {}; } }
  function isStudioOnly() { return !!accessState().studioOnly; }
  window.voltStudioOnly = isStudioOnly;
  function applyAccess() {
    if (!isStudioOnly()) return;
    [].forEach.call(document.querySelectorAll("#va-rail a.r-tile"), function (a) {
      var h = String(a.getAttribute("href") || "").split("?")[0].split("#")[0].split("/").pop().replace(/\.html$/, "").toLowerCase();
      if (h !== "studio") a.style.display = "none";
    });
    var logo = document.querySelector("#va-rail a.r-logo"); if (logo) logo.setAttribute("href", "studio.html");
    pruneRailGroups();
    // any other page is a dead end for them: go to Studio (the sign-in screens and Studio itself stay)
    var page = (location.pathname.split("/").pop() || "").replace(/\.html$/, "").toLowerCase();
    if (page !== "studio" && page !== "welcome" && page !== "signup" && page !== "reset") { try { location.replace("studio.html"); } catch (e) {} }
  }
  function refreshAccess() {
    fetch("https://tshephos-lab.vercel.app/api/access")
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || typeof d.studioOnly !== "boolean") return;
        var was = isStudioOnly();
        try { localStorage.setItem(AC_LS, JSON.stringify({ t: Date.now(), studioOnly: d.studioOnly })); } catch (e) {}
        if (d.studioOnly) applyAccess();
        else if (was) { try { location.reload(); } catch (e) {} }   // the limit was lifted: bring the full menu back
      })
      .catch(function () {});
  }
  window.addEventListener("volt:ready", refreshAccess);

  // Studio theme buttons (#theme-classic…): hide every retired look (the owner's Admin choice OR the monthly
  // list above) and tell the team once. Runs ahead of the "no settings row" early return below, so a brand-new
  // org gets the monthly list too.
  function applyThemeRetirements(s) {
    var keys = {};
    Object.keys(RETIRED_BY_DEFAULT.themes).forEach(function (k) { keys[k] = 1; });
    Object.keys((s && s.themes) || {}).forEach(function (k) { keys[k] = 1; });
    Object.keys(RETIRE_LABEL).forEach(function (k) { keys[k] = 1; });   // every known look, so the notice can name the ones still live
    var eff = {};
    Object.keys(keys).forEach(function (k) {
      var gone = retired("themes", k); eff[k] = !gone;
      var el = document.getElementById("theme-" + k); if (el) el.style.display = gone ? "none" : "";
    });
    announceRetired({ themes: eff });
  }
  function applyOrgSettings() {
    applyAccess();
    var s = orgSettings();
    applyBrandModules(s);
    applyThemeRetirements(s);
    if (!s || (!s.modules && !s.themes && !s.premium)) { pruneRailGroups(); return; }
    // nav tabs + rail entries for retired modules. Used to only hide an <a> carrying one of three
    // class names (tab / nav-tab / r-t) — leftover from the old per-page topbar this app no longer
    // uses (see "Nav lives in the rail"). The rail's real tile class is "r-tile", which matched
    // NONE of those, so retiring a module in Admin never actually removed it from the sidebar —
    // the one place every page's nav lives today. Hide any matching link, full stop; there's no
    // real case where a link to a retired module's page should stay visible somewhere.
    Object.keys(s.modules || {}).forEach(function (k) {
      if (s.modules[k] !== false) return;
      hideModule(k);
    });
    pruneRailGroups();
    // premium content types (#ct-funding…); the Studio theme buttons are handled by applyThemeRetirements
    Object.keys(s.premium || {}).forEach(function (k) {
      if (s.premium[k] === false) { var el = document.getElementById("ct-" + k); if (el) el.style.display = "none"; }
    });
    try { document.dispatchEvent(new CustomEvent("volt:orgsettings", { detail: s })); } catch (e) {}
  }
  // Tell the team WHY something vanished — once per retired design, not on every load. Without
  // this a design silently disappears and people assume the tool broke.
  var RETIRE_SEEN = "volt_retire_seen_v1";
  var RETIRE_LABEL = {
    classic: { n: "Classic", why: "our primary red", to: "Navy" },
    navy: { n: "Navy", why: "the navy look", to: "Classic" },
    cinematic: { n: "Cinematic", why: "the full-bleed look", to: "another design" },
    modern: { n: "Modern", why: "the light look", to: "another design" },
    editorial: { n: "Editorial", why: "the paper look", to: "Spotlight" },
    spotlight: { n: "Spotlight", why: "the warm-paper look", to: "another design" },
    arch: { n: "Arch", why: "the arch-window look", to: "another design" },
    bold: { n: "Bold", why: "the oversized-type look", to: "another design" },
    festive: { n: "Festive", why: "the Christmas look", to: "Navy" }
  };
  function announceRetired(s) {
    if (!s || !s.themes) return;
    var seen = {};
    try { seen = JSON.parse(localStorage.getItem(RETIRE_SEEN) || "{}"); } catch (e) {}
    // The festive flag is per SEASON (next Christmas must get its own note), the others are per look.
    var festKey = "festive:" + FESTIVE_SEASON.id;
    var fresh = Object.keys(s.themes).filter(function (k) { return s.themes[k] === false && !(k === "festive" ? seen[festKey] : seen[k]); });
    // The Festive look resting is the SEASON ending, not a refresh: it gets its own note, once, and only in a
    // browser that had it live (see festiveOn). Anyone else just never sees it.
    var xmasOver = fresh.indexOf("festive") >= 0;
    if (xmasOver) {
      fresh = fresh.filter(function (k) { return k !== "festive"; });
      // Switched off by the owner while the season is still running: not the season ending, so do not use
      // up the note. It shows (once) when the season really is over.
      if (festiveInSeason()) { if (!fresh.length) return; } else {
      seen[festKey] = Date.now();
      try { localStorage.setItem(RETIRE_SEEN, JSON.stringify(seen)); } catch (e) {}
      var hadIt = false;
      try { hadIt = !!localStorage.getItem("volt_festive_seen_" + FESTIVE_SEASON.id); } catch (e) {}
      if (!fresh.length) { if (hadIt && !festiveInSeason()) seasonOverNote(); return; }
      }
    }
    if (!fresh.length) return;
    var k = fresh[0], meta = RETIRE_LABEL[k] || { n: k, why: "that design", to: "another design" };
    // several at once (the monthly refresh) get ONE notice, not five
    var many = fresh.length > 1, andList = function (a) { return a.join(", ").replace(/, ([^,]*)$/, " and $1"); };
    var names = fresh.map(function (x) { return (RETIRE_LABEL[x] || { n: x }).n; });
    var live = Object.keys(s.themes).filter(function (x) { return s.themes[x] !== false; }).map(function (x) { return (RETIRE_LABEL[x] || { n: x }).n; });
    fresh.forEach(function (x) { seen[x] = Date.now(); });
    try { localStorage.setItem(RETIRE_SEEN, JSON.stringify(seen)); } catch (e) {}
    // A 2.6s toast is too easy to miss for something that changes what the team can use —
    // this stays until it's dismissed.
    setTimeout(function () {
      if (document.getElementById("va-retire")) return;
      var n = document.createElement("div");
      n.id = "va-retire";
      n.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:100060;max-width:390px;" +
        "background:linear-gradient(180deg,#14171F,#11141b);border:1px solid rgba(182,255,61,.35);" +
        "border-radius:14px;padding:16px 18px;box-shadow:0 18px 44px rgba(0,0,0,.55);" +
        "font-family:'Plus Jakarta Sans',system-ui,sans-serif;color:#ECEEF3;font-size:13.5px;line-height:1.55;";
      n.innerHTML =
        '<div style="font-weight:800;margin-bottom:6px;">🎨 ' + (many ? 'New month, new looks' : meta.n + ' has been retired') + '</div>' +
        (many
          ? '<div style="color:#888F9D;">' + andList(names) + ' are resting for a few months so the feed looks fresh' +
            (live.length ? ': Studio now offers <b style="color:#B6FF3D;">' + andList(live) + '</b>' : '') + '.</div>'
          : '<div style="color:#888F9D;">' + meta.why.charAt(0).toUpperCase() + meta.why.slice(1) +
            ' has been used a lot lately — time to switch things up. Studio now opens on <b style="color:#B6FF3D;">' +
            meta.to + '</b>.</div>') +
        '<div style="color:#5B616D;font-size:12px;margin-top:8px;">Nothing you\'ve already made has changed.</div>' +
        '<button style="margin-top:12px;background:#B6FF3D;color:#0A0B0F;border:none;border-radius:9px;' +
        'padding:8px 15px;font-weight:800;font-size:12.5px;cursor:pointer;font-family:inherit;">Got it</button>';
      n.querySelector("button").onclick = function () { n.remove(); };
      document.body.appendChild(n);
    }, 900);
  }
  function seasonOverNote() {
    setTimeout(function () {
      if (document.getElementById("va-retire")) return;
      var n = document.createElement("div");
      n.id = "va-retire";
      n.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:100060;max-width:390px;" +
        "background:linear-gradient(180deg,#14171F,#11141b);border:1px solid rgba(233,185,73,.45);" +
        "border-radius:14px;padding:16px 18px;box-shadow:0 18px 44px rgba(0,0,0,.55);" +
        "font-family:'Plus Jakarta Sans',system-ui,sans-serif;color:#ECEEF3;font-size:13.5px;line-height:1.55;";
      n.innerHTML = '<div style="font-weight:800;margin-bottom:6px;">\uD83C\uDF84 Christmas is packed away</div>' +
        '<div style="color:#888F9D;">The Christmas trim and the Festive look are off until next season.</div>' +
        '<div style="color:#5B616D;font-size:12px;margin-top:8px;">Nothing you\'ve already made has changed.</div>' +
        '<button style="margin-top:12px;background:#B6FF3D;color:#0A0B0F;border:none;border-radius:9px;' +
        'padding:8px 15px;font-weight:800;font-size:12.5px;cursor:pointer;font-family:inherit;">Got it</button>';
      n.querySelector("button").onclick = function () { n.remove(); };
      document.body.appendChild(n);
    }, 900);
  }
  window.voltApplyOrgSettings = applyOrgSettings;
  function refreshOrgSettings() {
    fetch("https://tshephos-lab.vercel.app/api/projects?type=orgsettings")
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var row = d && (d.projects || [])[0];
        if (!row) return;
        return fetch("https://tshephos-lab.vercel.app/api/projects?id=" + row.id)
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (full) {
            var v = full && full.project && full.project.data;
            if (!v) return;
            try { localStorage.setItem(OS_LS, JSON.stringify({ t: Date.now(), v: v })); } catch (e) {}
            applyOrgSettings();
          });
      })
      .catch(function () {});
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", applyOrgSettings);
  else applyOrgSettings();
  window.addEventListener("load", applyOrgSettings);
  window.addEventListener("volt:ready", refreshOrgSettings);

  /* ---------- SMESA 2026 rebrand preview (server-gated) ----------
     The 2026 templates are NOT in any app/*.js file — /api/rebrand serves them only to the
     addresses isRebrandPreviewer allows (Joel, until he says "release"), and answers 403 to
     everyone else. So this loader is all a page ever ships: ask once after sign-in, and only if
     the server says yes hand the definitions to the page. Kept in memory, never in localStorage,
     so nothing survives a sign-out into the next person's session on a shared browser.
     Pages call window.voltOnRebrand(fn) — fn(defs) runs once the defs arrive (or immediately, if
     they already have), and never runs at all for anyone else. Volt only; Vantly has no rebrand. */
  var _r26 = { defs: null, waiting: [], asked: false };
  window.voltOnRebrand = function (fn) {
    if (typeof fn !== "function") return;
    if (_r26.defs) { try { fn(_r26.defs); } catch (e) { console.warn("[rebrand]", e); } }
    else { _r26.waiting.push(fn); if (window.voltSession) loadRebrand(); }   // signed in already: ask now
  };
  // LAZY: the definitions are ~160 KB, so only the pages that USE them (Studio, Email, Video — they call
  // voltOnRebrand) ever ask. Copy, Stats, Schedule and the rest never fetch them, which matters once
  // the rebrand is released and every teammate would otherwise download them on every page.
  function loadRebrand() {
    if (_r26.asked || BRAND !== BRANDS.volt || !_r26.waiting.length) return;
    _r26.asked = true;
    fetch("https://tshephos-lab.vercel.app/api/rebrand", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !d.kit) return;
        _r26.defs = d;
        window.voltRebrand2026 = true;
        // Released (open to everyone): the Preview pills and "only you can see this" notes go away.
        if (d.released) {
          window.voltRebrandReleased = true;
          var rs = document.createElement("style"); rs.id = "va-r26-released";
          rs.textContent = ".r26-pill,.r26-only{display:none!important}";
          (document.head || document.documentElement).appendChild(rs);
        }
        var q = _r26.waiting.splice(0);
        q.forEach(function (fn) { try { fn(d); } catch (e) { console.warn("[rebrand]", e); } });
        try { window.dispatchEvent(new CustomEvent("volt:rebrand", { detail: d })); } catch (e) {}
      })
      .catch(function () {});
  }
  window.addEventListener("volt:ready", loadRebrand);
  // The "2026 · Preview" pill every gated option wears, so Joel always knows what he's looking at.
  (function () {
    var st = document.createElement("style");
    st.id = "va-r26-style";
    st.textContent = ".r26-pill{display:inline-block;vertical-align:middle;margin-left:6px;padding:2px 6px;border-radius:6px;" +
      "background:linear-gradient(135deg,#DC183C,#FF9900);color:#fff;font:800 9px/1.2 'Plus Jakarta Sans',Inter,system-ui,sans-serif;" +
      "letter-spacing:.06em;text-transform:uppercase;white-space:nowrap}";
    (document.head || document.documentElement).appendChild(st);
  })();

  /* ---------- universal autosave — never lose typed work ----------
     Text fields alone were not enough. A user would generate an email, edit it in the preview,
     set up a Studio design or a Video look, come back and find it gone — because none of that
     lives in an <input>. Autosave now covers four things:
       1. text inputs / textareas / selects with an id   (as before)
       2. checkboxes + radios                            (toggles: caption bg, show-footer, ...)
       3. [contenteditable][id]                          (the email preview editor)
       4. registered MODULE STATE via window.voltRegisterAutosave — each tool hands over a
          snapshot of its own state object, which is where the real work actually is.
     It also flushes on tab-hide and pagehide, because a debounce does not fire if you close fast. */
  function autosaveKey() { return "volt_autosave_" + (location.pathname.split("/").pop() || "index").toLowerCase(); }
  function autosaveSkip(el) {
    if (!el || !el.id || /^(va-|vk-)/.test(el.id)) return true;
    return el.hasAttribute("data-no-save");
  }
  function autosaveFields() {
    return [].slice.call(document.querySelectorAll("input[id],textarea[id],select[id]")).filter(function (el) {
      if (autosaveSkip(el)) return false;
      if (el.tagName === "INPUT") {
        var t = (el.type || "text").toLowerCase();
        if (["password", "file", "button", "submit", "reset", "hidden"].indexOf(t) >= 0) return false;
      }
      return true;
    });
  }
  function autosaveToggles() {
    return autosaveFields().filter(function (el) {
      var t = (el.type || "").toLowerCase(); return t === "checkbox" || t === "radio";
    });
  }
  function autosaveValueFields() {
    return autosaveFields().filter(function (el) {
      var t = (el.type || "").toLowerCase(); return t !== "checkbox" && t !== "radio";
    });
  }
  function autosaveEditables() {
    return [].slice.call(document.querySelectorAll("[contenteditable][id]")).filter(function (el) {
      return !autosaveSkip(el) && el.getAttribute("contenteditable") !== "false";
    });
  }

  // Module-state registry. A page calls this once with a snapshot()/restore() pair; snapshot must
  // return something JSON-serialisable, restore receives it back verbatim on the next load.
  var autosaveMods = {};
  window.voltRegisterAutosave = function (name, handlers) {
    if (!name || !handlers || typeof handlers.snapshot !== "function" || typeof handlers.restore !== "function") return;
    autosaveMods[name] = handlers;
    // A page may register AFTER the restore pass has already run (its init is async, or it waits
    // for fonts/worker). Catch it up immediately instead of silently losing the snapshot.
    if (autosaveRestored) {
      var saved = autosaveStored();
      if (saved && saved.mods && saved.mods[name] != null) {
        try { if (handlers.restore(saved.mods[name]) !== false) showToast("↩ Restored your unsaved work"); } catch (e) {}
      }
    }
  };
  function autosaveStored() {
    var raw; try { raw = localStorage.getItem(autosaveKey()); } catch (e) { return null; }
    if (!raw) return null; try { return JSON.parse(raw); } catch (e) { return null; }
  }

  var autosaveT, autosaveOn = false, autosaveRestored = false;
  function saveAutosave() {
    if (!autosaveOn) return;
    var m = {}, c = {}, e2 = {}, mods = {};
    autosaveValueFields().forEach(function (el) { if (el.value) m[el.id] = el.value; });
    autosaveToggles().forEach(function (el) { c[el.id] = !!el.checked; });
    autosaveEditables().forEach(function (el) { if (el.innerHTML && el.innerHTML.trim()) e2[el.id] = el.innerHTML; });
    Object.keys(autosaveMods).forEach(function (k) {
      try { var s = autosaveMods[k].snapshot(); if (s != null) mods[k] = s; } catch (err) {}
    });
    var payload = { t: Date.now(), m: m, c: c, e: e2, mods: mods };
    var empty = !Object.keys(m).length && !Object.keys(e2).length && !Object.keys(mods).length;
    try {
      if (empty) localStorage.removeItem(autosaveKey());
      else localStorage.setItem(autosaveKey(), JSON.stringify(payload));
    } catch (err) {
      // Quota blown (a Video look or a big email body can be large) — drop module state and retry
      // with just the fields, so a big snapshot never costs the user their typed copy too.
      try { localStorage.setItem(autosaveKey(), JSON.stringify({ t: payload.t, m: m, c: c, e: e2, mods: {} })); } catch (e3) {}
    }
  }
  function flushAutosave() { clearTimeout(autosaveT); saveAutosave(); }
  function restoreAutosave() {
    if (autosaveRestored) return; autosaveRestored = true;
    var data = autosaveStored();
    if (!data) return; var n = 0;
    var fire = function (el) { try { el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); } catch (e) {} };
    // Text: only fill fields that are currently EMPTY — never clobber a tool's defaults or a hand-off.
    if (data.m) autosaveValueFields().forEach(function (el) {
      var val = data.m[el.id];
      if (val != null && val !== "" && !el.value) { el.value = val; fire(el); n++; }
    });
    // Toggles: restore only when it DIFFERS from the current state, so we don't fire needless events.
    if (data.c) autosaveToggles().forEach(function (el) {
      var val = data.c[el.id];
      if (typeof val === "boolean" && el.checked !== val) { el.checked = val; fire(el); n++; }
    });
    // Editable regions: same empty-only rule, measured on text content so whitespace markup
    // from the editor doesn't read as "already has content".
    if (data.e) autosaveEditables().forEach(function (el) {
      var val = data.e[el.id];
      if (val && !(el.textContent || "").trim()) { el.innerHTML = val; n++; }
    });
    // Module state LAST — a tool's restore() typically re-renders from the fields above.
    if (data.mods) Object.keys(autosaveMods).forEach(function (k) {
      if (data.mods[k] == null) return;
      try { if (autosaveMods[k].restore(data.mods[k]) !== false) n++; } catch (err) {}
    });
    if (n) showToast("↩ Restored your unsaved work");
  }
  function initAutosave() {
    if (autosaveOn) return; autosaveOn = true;
    var touch = function (e) {
      var el = e && e.target; if (el && el.id && /^(va-|vk-)/.test(el.id)) return;
      clearTimeout(autosaveT); autosaveT = setTimeout(saveAutosave, 600);
    };
    document.addEventListener("input", touch, true);
    document.addEventListener("change", touch, true);          // selects, checkboxes, radios
    // The email/Studio editors mutate the DOM and JS state without any input event — a heartbeat
    // is the only thing that reliably catches "generated a draft then walked away".
    setInterval(function () { if (document.visibilityState !== "hidden") saveAutosave(); }, 15000);
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") flushAutosave(); });
    window.addEventListener("pagehide", flushAutosave);
    window.addEventListener("beforeunload", flushAutosave);
    window.voltAutosaveNow = flushAutosave;                     // pages can force a save after a generate
    if (document.readyState === "complete") setTimeout(restoreAutosave, 250);
    else window.addEventListener("load", function () { setTimeout(restoreAutosave, 250); });
  }

  /* ---------- first-run onboarding (shows once) ---------- */
  function vaTip(icon, h, s) { return '<div class="va-tip"><span class="va-tip-i">' + icon + '</span><div><div class="va-tip-h">' + h + '</div><div class="va-tip-s">' + s + '</div></div></div>'; }
  function maybeOnboard() {
    var done; try { done = localStorage.getItem("volt_onboarded_v1"); } catch (e) {}
    if (done) return;
    if (document.getElementById("va-welcome")) return;
    injectCSS();
    var m = document.createElement("div"); m.id = "va-welcome";
    m.innerHTML = '<div class="va-card">' +
      '<p class="va-logo">' + esc(BRAND.wordmark.replace(/\.$/, "")) + (BRAND.wordmark.slice(-1) === "." ? '<span class="d">.</span>' : "") + '</p>' +
      '<p class="va-sub" style="margin-bottom:18px;">Welcome, ' + esc(firstName(session && session.user && session.user.email)) + '. Your AI marketing suite — ' + welcomeBlurb() + ', all in one place.</p>' +
      '<div class="va-tips">' +
        vaTip("🎨", "Set your brand once", "Do it in Studio — every tool then uses your colours, logo and voice.") +
        vaTip(isMac() ? "⌘" : "^K", "Jump anywhere, instantly", "Press " + (isMac() ? "⌘K" : "Ctrl K") + " from any tool to switch or run an action.") +
        vaTip("💾", "Never lose your work", "Everything you type autosaves — reload and it's still there.") +
      '</div>' +
      '<div class="va-row"><button class="va-btn va-primary" id="va-welcome-go">Start creating</button></div>' +
    '</div>';
    document.body.appendChild(m);
    document.getElementById("va-welcome-go").addEventListener("click", function () {
      try { localStorage.setItem("volt_onboarded_v1", "1"); } catch (e) {}
      m.remove();
    });
  }

  /* ---------- personalized "Jarvis" welcome (everyone) ---------- */
  // How each person is addressed. The owner keeps "Master"; teammates are greeted formally by
  // honorific + surname. Supabase gives us an email and nothing else, so a surname has to be
  // recorded here (or arrive as `first.last@`) — it cannot be guessed from "karabo@...".
  //
  // Deliberately NO default honorific for people who aren't listed: guessing "Mr" from a name or
  // an email would misgender real colleagues, so unknown users are greeted by first name until
  // they're added below. Adding a teammate is one line.
  var PEOPLE = {
    "joel@smesouthafrica.co.za":   { name: "Joel", title: "Master" },
    "karabo@smesouthafrica.co.za": { surname: "Kgophane", title: "Mr" },
  };
  function greetingName(em) {
    var who = PEOPLE[em];
    if (who) {
      var label = who.surname || who.name || firstName(em);
      return (who.title ? who.title + " " : "") + label;
    }
    // `first.last@domain` carries a real surname — use it, but still without an assumed honorific.
    var local = String(em).split("@")[0], parts = local.split(/[._-]+/).filter(Boolean);
    if (parts.length > 1) {
      var last = parts[parts.length - 1];
      return last.charAt(0).toUpperCase() + last.slice(1);
    }
    return firstName(em);
  }
  function maybeGreetOwner() {
    try {
      var em = (session && session.user && session.user.email ? String(session.user.email) : "").toLowerCase();
      if (!em) return;
      if (sessionStorage.getItem("volt_greeted")) return; // once per app session
      sessionStorage.setItem("volt_greeted", "1");
      showOwnerGreeting("Welcome back, " + greetingName(em));
    } catch (e) {}
  }
  function showOwnerGreeting(text) {
    if (!document.getElementById("va-jarvis-style")) {
      var st = document.createElement("style"); st.id = "va-jarvis-style";
      st.textContent =
        // Backdrop: dark + faint HUD grid.
        "#va-jarvis{position:fixed;inset:0;z-index:100000;display:flex;flex-direction:column;align-items:center;justify-content:center;opacity:0;transition:opacity .45s ease;" +
          "background:radial-gradient(circle at 50% 42%,rgba(12,20,16,.92),rgba(8,9,12,.985)),repeating-linear-gradient(0deg,rgba(182,255,61,.05) 0 1px,transparent 1px 42px),repeating-linear-gradient(90deg,rgba(182,255,61,.05) 0 1px,transparent 1px 42px);backdrop-filter:blur(7px);}" +
        "#va-jarvis.show{opacity:1;}" +
        // HUD corner brackets.
        "#va-jarvis .vj-corner{position:fixed;width:46px;height:46px;border:2px solid rgba(182,255,61,.55);opacity:0;transition:opacity .6s ease .1s;}" +
        "#va-jarvis.show .vj-corner{opacity:1;}" +
        "#va-jarvis .vj-corner.tl{top:26px;left:26px;border-right:0;border-bottom:0;}#va-jarvis .vj-corner.tr{top:26px;right:26px;border-left:0;border-bottom:0;}" +
        "#va-jarvis .vj-corner.bl{bottom:26px;left:26px;border-right:0;border-top:0;}#va-jarvis .vj-corner.br{bottom:26px;right:26px;border-left:0;border-top:0;}" +
        // Arc reactor.
        "#va-jarvis .vj-reactor{width:180px;height:180px;filter:drop-shadow(0 0 22px rgba(182,255,61,.4));opacity:0;transform:scale(.7);transition:all .7s cubic-bezier(.2,.9,.3,1.2);}" +
        "#va-jarvis.show .vj-reactor{opacity:1;transform:scale(1);}" +
        "#va-jarvis .ring{fill:none;transform-origin:100px 100px;}" +
        "#va-jarvis .r1{stroke:rgba(182,255,61,.55);stroke-width:1.5;stroke-dasharray:6 10;animation:vjspin 9s linear infinite;}" +
        "#va-jarvis .r2{stroke:rgba(127,200,255,.6);stroke-width:1.5;stroke-dasharray:2 7;animation:vjspin 5s linear infinite reverse;}" +
        "#va-jarvis .r3{stroke:rgba(182,255,61,.7);stroke-width:2;stroke-dasharray:46 14;animation:vjspin 14s linear infinite;}" +
        "#va-jarvis .core{fill:rgba(182,255,61,.1);stroke:rgba(182,255,61,.95);stroke-width:2;transform-origin:100px 100px;animation:vjpulse 1.7s ease-in-out infinite;}" +
        "#va-jarvis .dot{fill:var(--accent,#B6FF3D);}" +
        // Boot lines + welcome.
        "#va-jarvis .vj-boot{margin-top:26px;text-align:center;font-family:var(--fm,monospace);font-size:12px;letter-spacing:2.5px;text-transform:uppercase;color:var(--accent,#B6FF3D);line-height:2;}" +
        "#va-jarvis .vj-line{opacity:0;animation:vjline .5s ease forwards;}" +
        "#va-jarvis .vj-hi{font-family:var(--fd,'Unbounded',system-ui);font-weight:800;font-size:clamp(30px,5.5vw,52px);color:#fff;margin:20px 0 6px;text-align:center;opacity:0;animation:vjhi .8s cubic-bezier(.2,.9,.3,1.1) forwards 1.4s;text-shadow:0 0 30px rgba(182,255,61,.35);}" +
        "#va-jarvis .vj-sub{font-family:var(--fb,system-ui);font-size:14px;color:var(--dim,#888F9D);opacity:0;animation:vjfade .7s ease forwards 1.9s;letter-spacing:.5px;}" +
        "@keyframes vjspin{to{transform:rotate(360deg);}}" +
        "@keyframes vjpulse{0%,100%{opacity:.6;}50%{opacity:1;}}" +
        "@keyframes vjline{from{opacity:0;transform:translateY(6px);}to{opacity:.9;transform:translateY(0);}}" +
        "@keyframes vjhi{from{opacity:0;transform:translateY(12px) scale(.96);filter:blur(4px);}to{opacity:1;transform:none;filter:blur(0);}}" +
        "@keyframes vjfade{to{opacity:1;}}";
      document.head.appendChild(st);
    }
    var o = document.createElement("div"); o.id = "va-jarvis";
    o.innerHTML =
      '<div class="vj-corner tl"></div><div class="vj-corner tr"></div><div class="vj-corner bl"></div><div class="vj-corner br"></div>' +
      '<svg class="vj-reactor" viewBox="0 0 200 200" aria-hidden="true">' +
        '<circle class="ring r3" cx="100" cy="100" r="86"></circle>' +
        '<circle class="ring r1" cx="100" cy="100" r="68"></circle>' +
        '<circle class="ring r2" cx="100" cy="100" r="50"></circle>' +
        '<circle class="core" cx="100" cy="100" r="30"></circle>' +
        '<circle class="dot" cx="100" cy="100" r="6"></circle>' +
      '</svg>' +
      '<div class="vj-boot">' +
        '<div class="vj-line" style="animation-delay:.25s">◇ ' + esc(BRAND.name) + ' Intelligence — Online</div>' +
        '<div class="vj-line" style="animation-delay:.65s">▸ Calibrating modules … OK</div>' +
        '<div class="vj-line" style="animation-delay:1.05s">▸ Secure session verified</div>' +
      '</div>' +
      '<div class="vj-hi">' + esc(text) + '</div>' +
      '<div class="vj-sub">All systems ready.</div>';
    document.body.appendChild(o);
    o.addEventListener("click", function () { dismiss(); });
    requestAnimationFrame(function () { o.classList.add("show"); });
    function dismiss() { if (!o.parentNode) return; o.style.opacity = "0"; setTimeout(function () { if (o.parentNode) o.parentNode.removeChild(o); }, 450); }
    setTimeout(dismiss, 4200);
  }

  function showApp() {
    var g = document.getElementById("va-gate"); if (g) g.remove();
    hideBoot();
    document.documentElement.style.overflow = "";
    showBadge();
    initCmdK();
    initAutosave();
    maybeOnboard();
    maybeUpdateCheck();
    maybeContentUpdateCheck();
    if (!_contentPollT) _contentPollT = setInterval(maybeContentUpdateCheck, CONTENT_POLL_MS);
    maybeFridayRoundupNudge();
    maybeGreetOwner();
    initSleep();
    // Signal pages that a session is ready, so they can load per-account data (Phase B).
    window.voltSession = session;
    try { window.dispatchEvent(new Event("volt:ready")); } catch (e) {}
    var f = null; try { f = localStorage.getItem("volt_just_updated"); } catch (e) {}
    if (f) { try { localStorage.removeItem("volt_just_updated"); } catch (e) {} showToast("✓ You're on the latest version"); }
  }

  /* ---------- lightning rain: THE loading state ---------- */
  // Joel, 2026-09-29: "going forward when there is loading, render the lightning design like
  // rain drops." So loading has ONE look across the whole app, and it lives here, in the file
  // every page already loads first:
  //   · .spinner — every page's little inline spinner (7 pages each defined their own spinning
  //     ring) is restyled into bolts falling through a 14px window. No page needed editing.
  //   · .skel — the skeleton cards shown while results load get bolts raining through them.
  //   · the boot screen — a full-screen downpour while the session is checked (this used to flash
  //     the sign-in form on every page load, even for someone already signed in).
  //   · window.voltRain.mount(el) / .overlay(label) — for any NEW loading state. Use these; don't
  //     add another spinner.
  // The glyph is Volt's own bolt (the same path as the rail's Campaign icon). Another brand gets a
  // plain raindrop — a Vantly screen raining Volt's lightning would be a brand leak (same reason
  // the sleep screen's rain spells BRAND.name, not "VOLT").
  var RAIN_IS_VOLT = BRAND === BRANDS.volt;
  var RAIN_PATH = RAIN_IS_VOLT ? "M13 2.5L4.5 13.2h6.2L10 21.5l8.9-11H12z"
                               : "M12 2.5C12 2.5 5 11 5 15.5a7 7 0 0 0 14 0C19 11 12 2.5 12 2.5z";
  var RAIN_RGB = (BRAND.theme && BRAND.theme.accentRgb) || "182,255,61";
  function rainSvgUri(inner, vb) {
    return 'url("data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + vb + '">' + inner + '</svg>') + '")';
  }
  // One glyph, for the inline spinner. A tile of scattered glyphs, for skeletons — scattered so a
  // repeating mask reads as rain, not wallpaper.
  var RAIN_ONE = rainSvgUri('<path d="' + RAIN_PATH + '"/>', "0 0 24 24");
  var RAIN_TILE = rainSvgUri([[14, 6, 1.1], [112, 44, 1.5], [168, 4, .9], [58, 108, 1.3], [150, 150, 1], [8, 186, .85], [196, 96, 1.2]]
    .map(function (p) { return '<path transform="translate(' + p[0] + ' ' + p[1] + ') scale(' + p[2] + ')" d="' + RAIN_PATH + '"/>'; }).join(""), "0 0 230 240");
  function rainCSS() {
    var m = function (img, pos) { return "-webkit-mask:" + img + " " + pos + ";mask:" + img + " " + pos + ";"; };
    return "" +
      // Inline spinner. !important because every page ships its own .spinner (a bordered ring on
      // a rotate animation) and this has to win regardless of which loaded first.
      // Loading look (Joel, 2026-10-12: the lightning rain is OUT — plain spinner, no animation theatre).
      // !important because every page ships its own .spinner and this has to win regardless of order.
      ".spinner{display:inline-block;width:16px !important;height:16px !important;border:2px solid currentColor !important;border-right-color:transparent !important;border-radius:50% !important;background:none !important;position:relative !important;vertical-align:-3px;color:rgb(" + RAIN_RGB + ");animation:vrSpin .7s linear infinite !important;}" +
      "button .spinner,[class*=btn] .spinner{color:inherit;}" +
      ".spinner.hidden{display:none !important;}" +
      "@keyframes vrSpin{to{transform:rotate(360deg)}}" +
      // Boot screen.
      "#va-boot{position:fixed;inset:0;z-index:100000;background:#06070A;display:flex;align-items:center;justify-content:center;transition:opacity .45s ease;font-family:'Plus Jakarta Sans',system-ui,sans-serif;}" +
      "#va-boot.out{opacity:0;pointer-events:none;}" +
      "#va-boot canvas,.vr-cv{position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none;}" +
      "#va-boot .vb-in{position:relative;text-align:center;}" +
      "#va-boot .vb-logo{font-family:Unbounded,system-ui,sans-serif;font-weight:800;font-size:38px;color:#ECEEF3;margin:0;letter-spacing:-.01em;}" +
      "#va-boot .vb-logo .d{color:rgb(" + RAIN_RGB + ");}" +
      "#va-boot .vb-sub{font-family:'JetBrains Mono',monospace;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#888F9D;margin:10px 0 0;}" +
      ".vr-host{position:relative;overflow:hidden;}" +
      "#va-rainov{position:fixed;inset:0;z-index:99990;background:rgba(6,7,10,.82);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;transition:opacity .3s;}" +
      "#va-rainov .vr-lbl{position:relative;font-family:'JetBrains Mono',monospace;font-size:13px;color:#ECEEF3;background:rgba(10,11,15,.7);border:1px solid rgba(255,255,255,.1);padding:10px 16px;border-radius:12px;}" +
      "#va-boot .vb-spin{margin:16px auto 0;}" +
      "@media(prefers-reduced-motion:reduce){.spinner{animation-duration:2s !important;}}";
  }
  function injectRainCSS() {
    if (document.getElementById("va-rain-style")) return;
    var st = document.createElement("style"); st.id = "va-rain-style"; st.textContent = rainCSS();
    (document.head || document.documentElement).appendChild(st);
  }

  // Canvas downpour. Bigger drops are "nearer": faster, brighter, with a longer streak; each one
  // lands with a small splash and respawns at the top. Stops by itself once the canvas leaves the
  // page, so a caller that forgets stop() can't leak an animation loop.
  function rainOn(cv, opts) {
    return { stop: function () {} };   // lightning rain removed 2026-10-12 — kept as a no-op so callers need no change
  }
  function _rainOnOld(cv, opts) {
    opts = opts || {};
    var ctx = cv.getContext && cv.getContext("2d"); if (!ctx) return { stop: function () {} };
    var glyph = (typeof Path2D === "function") ? new Path2D(RAIN_PATH) : null;
    var rgb = opts.rgb || RAIN_RGB, dpr = Math.min(2, window.devicePixelRatio || 1);
    var still = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    var W = 0, H = 0, drops = [], splashes = [], raf = 0, stopped = false, SLANT = 0.14;
    function spawn(d, anywhere) {
      var z = Math.random();                               // depth: 0 far … 1 near
      d.s = (9 + z * 20) * dpr;                            // glyph size
      d.v = (5 + z * 9) * dpr * (opts.speed || 1);         // px per frame
      d.a = 0.25 + z * 0.75;
      d.x = Math.random() * (W + H * SLANT) - H * SLANT;
      d.y = anywhere ? Math.random() * H : -d.s - Math.random() * H * 0.5;
      return d;
    }
    function resize() {
      W = cv.width = Math.max(1, Math.round(cv.clientWidth * dpr));
      H = cv.height = Math.max(1, Math.round(cv.clientHeight * dpr));
      var n = Math.round(Math.min(140, Math.max(14, (W * H) / (dpr * dpr) / (opts.sparse ? 17000 : 11000))));
      drops = []; for (var i = 0; i < n; i++) drops.push(spawn({}, true));
    }
    function drawGlyph(x, y, s, a) {
      ctx.save(); ctx.translate(x - s / 2, y - s); ctx.scale(s / 24, s / 24);
      ctx.fillStyle = "rgba(" + rgb + "," + a + ")";
      if (glyph) ctx.fill(glyph); else ctx.fillRect(8, 2, 8, 20);
      ctx.restore();
    }
    function frame() {
      if (stopped || !cv.isConnected) return;
      raf = requestAnimationFrame(frame);
      if (cv.clientWidth * dpr !== W || cv.clientHeight * dpr !== H) resize();
      ctx.clearRect(0, 0, W, H);
      for (var i = 0; i < drops.length; i++) {
        var d = drops[i], len = d.v * 4.5;
        // the streak: a fading line trailing up and back along the fall
        var g = ctx.createLinearGradient(d.x - len * SLANT, d.y - d.s - len, d.x, d.y - d.s * 0.6);
        g.addColorStop(0, "rgba(" + rgb + ",0)"); g.addColorStop(1, "rgba(" + rgb + "," + (d.a * 0.45) + ")");
        ctx.strokeStyle = g; ctx.lineWidth = Math.max(1, d.s * 0.07); ctx.lineCap = "round";
        ctx.beginPath(); ctx.moveTo(d.x - len * SLANT, d.y - d.s - len); ctx.lineTo(d.x, d.y - d.s * 0.6); ctx.stroke();
        drawGlyph(d.x, d.y, d.s, d.a);
        d.y += d.v; d.x += d.v * SLANT;
        if (d.y > H) { if (d.a > 0.5) splashes.push({ x: d.x, r: d.s * 0.2, a: d.a, s: d.s }); spawn(d, false); }
      }
      for (var j = splashes.length - 1; j >= 0; j--) {
        var p = splashes[j];
        ctx.strokeStyle = "rgba(" + rgb + "," + (p.a * 0.7) + ")"; ctx.lineWidth = Math.max(1, p.s * 0.06);
        ctx.beginPath(); ctx.ellipse(p.x, H - 2 * dpr, p.r, p.r * 0.28, 0, Math.PI, 0); ctx.stroke();
        p.r += p.s * 0.09; p.a -= 0.06;
        if (p.a <= 0) splashes.splice(j, 1);
      }
    }
    resize();
    if (still) {   // reduced motion: one quiet, static scatter — no animation loop at all
      for (var k = 0; k < drops.length; k++) drawGlyph(drops[k].x, drops[k].y, drops[k].s, drops[k].a * 0.5);
    } else frame();
    return { stop: function () { stopped = true; cancelAnimationFrame(raf); } };
  }
  function rainCanvas(host) {
    return document.createElement("canvas");   // detached: nothing is drawn any more
  }
  function _rainCanvasOld(host) {
    var cv = document.createElement("canvas"); cv.className = "vr-cv"; cv.setAttribute("aria-hidden", "true");
    host.insertBefore(cv, host.firstChild);
    return cv;
  }
  var RAIN_MIN_MS = 0; // no artificial minimum any more (the rain that needed one is gone)
  function rainDelay(startedAt, cb) { var left = RAIN_MIN_MS - (Date.now() - startedAt); if (left > 0) setTimeout(cb, left); else cb(); }

  window.voltRain = {
    // Rain inside any element (a results panel, a preview box). Returns { stop() }.
    mount: function (el, opts) {
      injectRainCSS();
      if (!el) return { stop: function () {} };
      el.classList.add("vr-host");
      var startedAt = Date.now();
      var cv = rainCanvas(el), h = rainOn(cv, Object.assign({ sparse: true }, opts || {}));
      return { stop: function () { rainDelay(startedAt, function () { h.stop(); cv.remove(); el.classList.remove("vr-host"); }); } };
    },
    // A full-screen downpour with a label, for a blocking wait. Returns { update(label), done() }.
    overlay: function (label) {
      injectRainCSS();
      var ov = document.createElement("div"); ov.id = "va-rainov"; ov.setAttribute("role", "status");
      ov.innerHTML = '<div class="vr-lbl"></div>';
      ov.firstChild.textContent = label || "Working…";
      document.body.appendChild(ov);
      var startedAt = Date.now();
      var h = rainOn(rainCanvas(ov));
      return {
        update: function (t) { ov.lastChild.textContent = t; },
        done: function () { rainDelay(startedAt, function () { ov.style.opacity = "0"; setTimeout(function () { h.stop(); ov.remove(); }, 450); }); }
      };
    },
    path: RAIN_PATH
  };

  // Boot screen: covers the page (same job the gate used to do on load — nothing shows
  // unauthenticated) but says "one moment" instead of asking an already-signed-in person to sign in.
  var _bootRain = null, _bootShownAt = 0;
  function showBoot() {
    injectRainCSS();
    if (document.getElementById("va-boot")) return;
    document.documentElement.style.overflow = "hidden";
    var b = document.createElement("div"); b.id = "va-boot"; b.setAttribute("role", "status");
    b.innerHTML = '<div class="vb-in"><p class="vb-logo">' + esc(BRAND.wordmark.replace(/\.$/, "")) + (BRAND.wordmark.slice(-1) === "." ? '<span class="d">.</span>' : "") + '</p>' +
      '<p class="vb-sub">Loading…</p><span class="spinner vb-spin" style="display:block"></span></div>';
    (document.body || document.documentElement).appendChild(b);
    _bootShownAt = Date.now();
    _bootRain = rainOn(rainCanvas(b));
  }
  function hideBoot() {
    var b = document.getElementById("va-boot"); if (!b || b._hiding) return;
    b._hiding = true;
    rainDelay(_bootShownAt, function () {
      b.classList.add("out");
      setTimeout(function () { if (_bootRain) _bootRain.stop(); _bootRain = null; b.remove(); }, 450);
    });
  }

  /* ---------- init ---------- */
  function loadSb(cb) {
    if (window.supabase && window.supabase.createClient) return cb();
    var s = document.createElement("script");
    // PINNED to an exact version with a Subresource Integrity hash. This is the library that holds the
    // user's session token on every page, loaded from a third-party CDN; with a floating "@2" a
    // compromised or buggy release would reach every user instantly and could read the session. With
    // the hash, the browser refuses the file unless it is byte-identical to the one reviewed here
    // (2.117.2 — verified identical to what "@2" served when this was pinned). To upgrade: pick the
    // new version, recompute the hash (openssl dgst -sha384 -binary file | openssl base64 -A), test.
    s.src = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.117.2/dist/umd/supabase.min.js";
    s.integrity = "sha384-WgXwGL6fUsYJWNaKJgVbrJKGRQwc1vieh2oy4kw9nXqpNDz3tdSsqEYUgeHD/NuF";
    s.crossOrigin = "anonymous";
    s.onload = cb;
    s.onerror = function () { showGate("Couldn’t load sign-in. Check your connection and reload."); };
    document.head.appendChild(s);
  }
  function init() {
    injectCSS();
    applyBrandChrome();
    if (!BRAND_READY) { showGate("SETUP_INCOMPLETE"); return; } // fail closed, never touch Volt's real project
    // Cover the page immediately so nothing shows unauthenticated — with the lightning-rain boot
    // screen, not the sign-in form: most loads are someone already signed in, and flashing a
    // login form at them on every page was the old behaviour. The form only appears once we KNOW
    // there's no session (or if the check hangs — 9s is a broken network, not a slow one).
    showBoot();
    setTimeout(function () { if (document.getElementById("va-boot") && !session) showGate(); }, 9000);
    loadSb(function () {
      sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON);
      // A brand-neutral marketing page (signup.html, say) can carry its own polished form and
      // still need the real client to submit against — exposed as soon as it exists, not gated
      // behind a session or 'volt:ready' (that event only fires once a session already exists,
      // which is exactly backwards for a page whose whole job is creating one).
      window._voltSupabase = sb;
      var recovering = /type=recovery/.test(location.hash || "");
      sb.auth.getSession().then(function (r) {
        session = r.data.session;
        if (recovering) showReset();
        else if (session) showApp();
        else showGate();
        sb.auth.onAuthStateChange(function (_e, s) {
          session = s;
          if (_e === "PASSWORD_RECOVERY") { showReset(); return; }
          if (s) showApp(); else showGate();
        });
      });
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
