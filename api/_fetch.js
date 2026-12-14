// Volt — default timeout for every outbound request. © 2026 Tshepho Joel.
//
// Dec 2026 audit: 75 fetch() calls in api/, most with no timeout. One provider that accepts the
// connection and never answers holds a serverless function until the platform kills it, and the
// person gets a bare gateway error instead of anything Volt could explain. Importing this file once
// (from _guard.js, which every handler loads) gives every call without its own AbortSignal a limit.
//
//   · calls that already pass a `signal` are left alone (the AI chain has its own budgets);
//   · FETCH_DEFAULT_TIMEOUT_MS overrides the default of 25 s;
//   · idempotent: importing it twice, or in a warm instance, wraps fetch only once.
// Underscore-prefixed on purpose: not a serverless function.

const MARK = Symbol.for("volt.fetch.timeout");

export function defaultTimeoutMs() {
  const n = Number(process.env.FETCH_DEFAULT_TIMEOUT_MS);
  return n > 0 ? n : 25000;
}

export function install(target = globalThis) {
  if (typeof target.fetch !== "function" || target.fetch[MARK]) return false;
  const real = target.fetch;
  const wrapped = function voltFetch(input, init) {
    if (init && init.signal) return real(input, init);
    if (typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function") return real(input, init);
    return real(input, Object.assign({}, init, { signal: AbortSignal.timeout(defaultTimeoutMs()) }));
  };
  wrapped[MARK] = true;
  target.fetch = wrapped;
  return true;
}

install();
