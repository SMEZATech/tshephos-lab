// Volt — CSP violation sink. © 2026 Tshepho Joel.
//
// vercel.json ships a Content-Security-Policy-Report-Only header (Dec 2026 audit, E5). Browsers POST a
// small JSON report here whenever a page does something the policy WOULD block, so the policy can be
// tightened from real usage instead of guesswork, with nothing broken while it learns. Reports are only
// written to the function log (one trimmed line each): no table, no user data, nothing stored.
// Unauthenticated on purpose (browsers send reports without cookies), so it is tiny and capped.

const clip = (s, n) => String(s == null ? "" : s).replace(/[?#].*$/, "").slice(0, n);

export function summarise(body) {
  const r = (body && (body["csp-report"] || body)) || {};
  const first = Array.isArray(body) ? (body[0] && body[0].body) || {} : r;
  return {
    page: clip(first["document-uri"] || first.documentURL || first.url, 120),
    directive: clip(first["effective-directive"] || first["violated-directive"] || first.effectiveDirective, 40),
    blocked: clip(first["blocked-uri"] || first.blockedURL || first.blocked, 120),
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).end();
  try {
    let body = req.body;
    if (typeof body === "string") { if (body.length > 8000) return res.status(413).end(); body = JSON.parse(body || "{}"); }
    console.warn("[csp]", JSON.stringify(summarise(body)));
  } catch (_) {}
  return res.status(204).end();
}
