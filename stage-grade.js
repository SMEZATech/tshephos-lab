/* Volt — StageGrade: "Stage colour fix". © 2026 Tshepho Joel.
 *
 * The in-app version of colour grade v3 (review/litha-shorts/grade_v3.py, approved 17 Dec 2026). Stage light
 * leaves a speaker's skin with very little real colour, so ordinary grading turns compression noise into grey,
 * lilac and orange patches that wander across the face. This fixes the colour of SKIN from the one thing that is
 * still reliable, its brightness, and keeps every real pixel: nothing is regenerated or invented.
 *
 * PER FRAME
 *   1. Base look: a regularised 3D LUT learned from a reference grade of the Funding Summit stage
 *      (fit_lut3d_reg.py), OR, after "Match a reference frame", per-channel tone matching to that frame.
 *   2. Skin chroma from luma: on a 160 px probe, fit skin colour as a smooth curve of brightness (robust
 *      per-brightness medians), smoothed over time and reset at a shot change. Skin is rebuilt from the curve
 *      plus only its BROAD natural variation; grey islands inside the face region are rebuilt fully. With a
 *      reference set, the reference's own skin curve is the target.
 *   3. Edge cleanup: colour follows luma edges (joint bilateral), so no colour halo round the head.
 *   4. Skin-aware relight: a gentle mid-tone lift when the skin sits darker than natural.
 *   5. Luma-only sharpening. Thin dark structure (glasses, brows) is protected by an edge gate.
 *
 * SCORECARD: while recording (an export), every measured frame adds skin hue, hue spread and skin brightness;
 * report() turns that into a verdict and flags (wandering skin colour, off skin tone, flicker).
 *
 * measure()/report() are pure and run in Node (stage-grade-test.cjs). The renderer needs WebGL.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.StageGrade = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var LUT_URL = 'data:image/png;base64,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';
  var N = 33;
  var K = [0.2126, 0.7152, 0.0722];
  var SKIN_BAND = [112, 150];   // Cb/Cr hue angle of natural skin, light to deep
  var P = { seedLo: 95, seedHi: 160, tol: 0.045, strength: 0.85, keepBroad: 0.5, regionTol: 0.12, edgeG: 0.45,
            targetSkinY: 0.46, liftGain: 0.6, liftMax: 0.07, ema: 0.08 };
  var PW = 160;            // probe width

  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }

  /* ---------- LUT (CPU side, for the probe) ---------- */
  // atlas pixels (RGBA, width N*N, height N, x = b*N + r, y = g) -> Float32Array [((b*N+g)*N+r)*3]
  function lutFromAtlas(rgba) {
    var L = new Float32Array(N * N * N * 3);
    for (var g = 0; g < N; g++) for (var b = 0; b < N; b++) for (var r = 0; r < N; r++) {
      var s = (g * N * N + b * N + r) * 4, d = ((b * N + g) * N + r) * 3;
      L[d] = rgba[s] / 255; L[d + 1] = rgba[s + 1] / 255; L[d + 2] = rgba[s + 2] / 255;
    }
    return L;
  }
  function lutApply(L, r, g, b, out) {
    var x = r * (N - 1), y = g * (N - 1), z = b * (N - 1);
    var x0 = Math.min(N - 2, x | 0), y0 = Math.min(N - 2, y | 0), z0 = Math.min(N - 2, z | 0);
    var fx = x - x0, fy = y - y0, fz = z - z0;
    for (var c = 0; c < 3; c++) {
      var v = 0;
      for (var dz = 0; dz < 2; dz++) for (var dy = 0; dy < 2; dy++) for (var dx = 0; dx < 2; dx++) {
        var w = (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy) * (dz ? fz : 1 - fz);
        v += w * L[(((z0 + dz) * N + (y0 + dy)) * N + (x0 + dx)) * 3 + c];
      }
      out[c] = v;
    }
  }

  /* ---------- small maths ---------- */
  // weighted least squares polynomial (deg 1 or 2), returns [a2, a1, a0]
  function polyfit(xs, ys, ws, deg) {
    var n = deg + 1, A = [], B = [], i, j, k;
    for (i = 0; i < n; i++) { A.push(new Array(n).fill(0)); B.push(0); }
    for (k = 0; k < xs.length; k++) {
      var p = []; for (i = 0; i < n; i++) p.push(Math.pow(xs[k], deg - i));
      for (i = 0; i < n; i++) { B[i] += ws[k] * p[i] * ys[k]; for (j = 0; j < n; j++) A[i][j] += ws[k] * p[i] * p[j]; }
    }
    for (i = 0; i < n; i++) {           // Gauss-Jordan
      var piv = i; for (k = i + 1; k < n; k++) if (Math.abs(A[k][i]) > Math.abs(A[piv][i])) piv = k;
      var t = A[i]; A[i] = A[piv]; A[piv] = t; var tb = B[i]; B[i] = B[piv]; B[piv] = tb;
      if (Math.abs(A[i][i]) < 1e-12) return null;
      for (k = 0; k < n; k++) if (k !== i) { var f = A[k][i] / A[i][i]; for (j = 0; j < n; j++) A[k][j] -= f * A[i][j]; B[k] -= f * B[i]; }
    }
    var out = []; for (i = 0; i < n; i++) out.push(B[i] / A[i][i]);
    while (out.length < 3) out.unshift(0);
    return out;
  }
  function curveAt(T, x) { var f = clamp(x, 0, 1) * 255, i = Math.min(254, f | 0), t = f - i; return T[i] + (T[i + 1] - T[i]) * t; }
  function sq(x) { return x * x; }
  function pv(c, x) { return (c[0] * x + c[1]) * x + c[2]; }
  function median(a) { if (!a.length) return 0; var s = Float32Array.from(a).sort(); return s[s.length >> 1]; }
  function blur(src, w, h, r) {     // two box passes ~ gaussian
    var a = box(src, w, h, r); return box(a, w, h, r);
  }
  function box(src, w, h, r) {
    var tmp = new Float32Array(w * h), out = new Float32Array(w * h), x, y, s, c, d;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) { s = 0; c = 0; for (d = -r; d <= r; d++) { var xx = x + d; if (xx < 0 || xx >= w) continue; s += src[y * w + xx]; c++; } tmp[y * w + x] = s / c; }
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) { s = 0; c = 0; for (d = -r; d <= r; d++) { var yy = y + d; if (yy < 0 || yy >= h) continue; s += tmp[yy * w + x]; c++; } out[y * w + x] = s / c; }
    return out;
  }

  /* ---------- reference frame ("match this frame") ---------- */
  // Deliberately simple, after three richer attempts failed on real stage footage (17 Dec 2026): per-channel
  // histogram matching (the white screen dominates every histogram, faces went magenta), a mid-tone colour shift
  // (tinted the screen) and per-channel white-balance gains (pink screen, magenta skin: gains on noisy, nearly
  // colourless skin amplify the noise). What holds up: keep the v3 base look, which already neutralises LED-screen
  // stage light, then take the reference's BRIGHTNESS (one tone curve for all three channels, so hue is kept) and
  // its SKIN COLOUR (the target of the skin model). A venue lit very differently may still need its own LUT.
  function lumaCdf(Y, n) {
    var hist = new Float32Array(256), p, v, acc = 0;
    for (p = 0; p < n; p++) hist[clamp(Math.round(Y[p] * 255), 0, 255)]++;
    var cdf = new Float32Array(256); for (v = 0; v < 256; v++) { acc += hist[v]; cdf[v] = acc / n; }
    return cdf;
  }
  function measureRef(rgba, w, h) {
    var n = w * h, Y = new Float32Array(n), CB = new Float32Array(n), CR = new Float32Array(n);
    for (var p = 0; p < n; p++) { var r = rgba[p * 4] / 255, g = rgba[p * 4 + 1] / 255, b = rgba[p * 4 + 2] / 255, y = K[0] * r + K[1] * g + K[2] * b; Y[p] = y; CB[p] = (b - y) / 1.8556; CR[p] = (r - y) / 1.5748; }
    var cdf = lumaCdf(Y, n), inv = new Array(256), j = 0;
    for (var i = 0; i < 256; i++) { var want = (i + 0.5) / 256; while (j < 255 && cdf[j] < want) j++; inv[i] = j / 255; }
    var fit = fitSkin(Y, CB, CR, n);
    return { v: 4, inv: inv, skin: fit ? { cb: fit.cb, cr: fit.cr, rng: fit.rng } : null };
  }
  // one brightness curve: source luma quantiles -> reference luma, 70% of the way, never more than 0.25 off
  function refCurve(cdf, ref) {
    var T = new Float32Array(256), v;
    for (v = 0; v < 256; v++) { var q = ref.inv[clamp(Math.round(cdf[v] * 255), 0, 255)], x = v / 255; T[v] = clamp(x + clamp(0.7 * (q - x), -0.25, 0.25), 0, 1); }
    for (v = 1; v < 256; v++) if (T[v] < T[v - 1]) T[v] = T[v - 1];
    return T;
  }

  function fitSkin(Y, CB, CR, n) {
    var ys = [], cbs = [], crs = [], p;
    for (p = 0; p < n; p++) {
      var s = Math.sqrt(sq(CB[p]) + sq(CR[p])); if (s <= 0.02 || Y[p] <= 0.08 || Y[p] >= 0.82) continue;
      var a = (Math.atan2(CR[p], CB[p]) * 180 / Math.PI + 360) % 360;
      if (a > P.seedLo && a < P.seedHi) { ys.push(Y[p]); cbs.push(CB[p]); crs.push(CR[p]); }
    }
    if (ys.length < 60) return null;
    var srt = Float32Array.from(ys).sort(), lo = srt[Math.floor(srt.length * 0.02)], hi = srt[Math.floor(srt.length * 0.98)];
    if (hi - lo < 0.02) return null;
    var X = [], B = [], R = [], Wt = [], bins = 12;
    for (var i = 0; i < bins; i++) {
      var a0 = lo + (hi - lo) * i / bins, a1 = lo + (hi - lo) * (i + 1) / bins, bx = [], bb = [], br = [];
      for (p = 0; p < ys.length; p++) if (ys[p] >= a0 && (ys[p] < a1 || (i === bins - 1 && ys[p] <= a1))) { bx.push(ys[p]); bb.push(cbs[p]); br.push(crs[p]); }
      if (bx.length >= 8) { X.push(bx.reduce(function (s, v) { return s + v; }, 0) / bx.length); B.push(median(bb)); R.push(median(br)); Wt.push(Math.sqrt(bx.length)); }
    }
    if (X.length < 3) return null;
    var deg = X.length >= 6 ? 2 : 1, cb = polyfit(X, B, Wt, deg), cr = polyfit(X, R, Wt, deg);
    if (!cb || !cr) return null;
    return { cb: cb, cr: cr, rng: [lo, hi] };
  }

  /* ---------- per-frame measurement (pure) ---------- */
  // rgba: probe pixels (w x h). lut: Float32Array from lutFromAtlas (null = identity). prev: last state or null.
  // ref: measureRef() result or null. Returns the new state, including the low-res map for the shader.
  function measure(rgba, w, h, lut, prev, ref) {
    var n = w * h, p, o = [0, 0, 0];
    var Y = new Float32Array(n), CB = new Float32Array(n), CR = new Float32Array(n);
    // base look (the v3 LUT) on the probe, exactly as pass 1 of the shader does it
    var OR = new Float32Array(n), OG = new Float32Array(n), OB = new Float32Array(n);
    for (p = 0; p < n; p++) {
      var r = rgba[p * 4] / 255, g = rgba[p * 4 + 1] / 255, b = rgba[p * 4 + 2] / 255;
      if (lut) lutApply(lut, r, g, b, o); else { o[0] = r; o[1] = g; o[2] = b; }
      OR[p] = o[0]; OG[p] = o[1]; OB[p] = o[2]; Y[p] = K[0] * o[0] + K[1] * o[1] + K[2] * o[2];
    }
    // matching a reference: one brightness curve after the base look (source stats smoothed, reset at a cut)
    var curve = null, stash = null;
    if (ref && ref.v === 4) {
      var cdf = lumaCdf(Y, n);
      if (prev && prev.src && !prev._shot) cdf = cdf.map(function (x, k) { return prev.src[k] + (x - prev.src[k]) * 0.1; });
      stash = cdf; curve = refCurve(cdf, ref);
    } else ref = null;                                     // an old or broken reference: plain Summit look
    for (p = 0; p < n; p++) {
      if (curve) { OR[p] = curveAt(curve, OR[p]); OG[p] = curveAt(curve, OG[p]); OB[p] = curveAt(curve, OB[p]); }
      var y = K[0] * OR[p] + K[1] * OG[p] + K[2] * OB[p];
      Y[p] = y; CB[p] = (OB[p] - y) / 1.8556; CR[p] = (OR[p] - y) / 1.5748;
    }
    // shot change: luma histogram jump
    var hist = new Float32Array(32); for (p = 0; p < n; p++) hist[Math.min(31, (Y[p] * 32) | 0)] += 1 / n;
    var shot = !prev; if (prev && prev.hist) { var dsum = 0; for (var i = 0; i < 32; i++) dsum += Math.abs(hist[i] - prev.hist[i]); if (dsum > 0.6) shot = true; }
    var st = { w: w, h: h, hist: hist, cb: null, cr: null, rng: null, lift: prev && !shot ? prev.lift : 0, curve: curve, src: stash, _shot: shot };
    var fit = fitSkin(Y, CB, CR, n);
    if (fit) {
      if (shot || !prev || !prev.cb) { st.cb = fit.cb; st.cr = fit.cr; st.rng = fit.rng; }
      else {
        var e = P.ema, mix = function (a, b2) { return a.map(function (v, k) { return v * (1 - e) + b2[k] * e; }); };
        st.cb = mix(prev.cb, fit.cb); st.cr = mix(prev.cr, fit.cr); st.rng = mix(prev.rng, fit.rng);
      }
    } else if (prev && prev.cb && !shot) { st.cb = prev.cb; st.cr = prev.cr; st.rng = prev.rng; }
    // target curve: the reference's skin when matching, else this footage's own
    st.tcb = st.cb; st.tcr = st.cr;
    if (ref && ref.skin && st.cb) { st.tcb = ref.skin.cb; st.tcr = ref.skin.cr; }
    // low-res maps: skin region (reg) and broad residual (lb) -> RGBA bytes for the shader
    st.map = new Uint8Array(n * 4); st.skinY = null;
    if (st.cb) {
      var m = new Float32Array(n), rb = new Float32Array(n), rr = new Float32Array(n), ms = 0, ys = 0;
      for (p = 0; p < n; p++) {
        var yc = clamp(Y[p], st.rng[0], st.rng[1]), fcb = pv(st.cb, yc), fcr = pv(st.cr, yc);
        var d = Math.sqrt(sq(CB[p] - fcb) + sq(CR[p] - fcr)), sat = Math.sqrt(sq(CB[p]) + sq(CR[p]));
        var gate = clamp((Y[p] - 0.05) / 0.05, 0, 1) * clamp((0.92 - Y[p]) / 0.06, 0, 1) * (sat > 0.01 ? 1 : 0);
        m[p] = Math.exp(-(d / P.tol) * (d / P.tol)) * gate;
        rb[p] = (CB[p] - fcb) * m[p]; rr[p] = (CR[p] - fcr) * m[p];
        ms += m[p]; ys += m[p] * Y[p];
      }
      var rad = Math.max(1, Math.round(w * 0.012)), bm = blur(m, w, h, rad), bb = blur(rb, w, h, rad), br2 = blur(rr, w, h, rad);
      for (p = 0; p < n; p++) {
        var reg = clamp((bm[p] - 0.12) / 0.25, 0, 1), den = bm[p] + 1e-4;
        st.map[p * 4] = Math.round(reg * 255);
        st.map[p * 4 + 1] = Math.round(clamp(bb[p] / den * 2 + 0.5, 0, 1) * 255);
        st.map[p * 4 + 2] = Math.round(clamp(br2[p] / den * 2 + 0.5, 0, 1) * 255);
        st.map[p * 4 + 3] = 255;
      }
      if (ms > n * 0.004) {
        st.skinY = ys / ms;
        var lift = clamp((P.targetSkinY - st.skinY) * P.liftGain, 0, P.liftMax);
        st.lift = shot || !prev ? lift : prev.lift * 0.95 + lift * 0.05;
      }
      // scorecard numbers for this frame: skin hue and spread AFTER the correction (same maths as the shader)
      var cs = 0, sn = 0, hs = [];
      // only the darker three quarters of the skin range: the top is where a gold laptop, a beige wall or a
      // specular highlight sits, and in a vertical crop those can outnumber the face
      var yTop = st.rng[0] + 0.75 * (st.rng[1] - st.rng[0]);
      for (p = 0; p < n; p++) {
        var wgt = m[p]; if (wgt < 0.5 || Y[p] > yTop) continue;
        var yc2 = clamp(Y[p], st.rng[0], st.rng[1]), tb = pv(st.tcb, yc2), tr = pv(st.tcr, yc2);
        var k = P.strength * wgt, nb = CB[p] + k * (tb - CB[p]), nr = CR[p] + k * (tr - CR[p]);
        hs.push(Math.atan2(nr, nb)); cs++;
      }
      if (cs > 30) {
        var sx = 0, sy = 0; hs.forEach(function (a) { sx += Math.cos(a); sy += Math.sin(a); });
        var mean = Math.atan2(sy, sx), sd = 0; hs.forEach(function (a) { var dd = Math.atan2(Math.sin(a - mean), Math.cos(a - mean)); sd += dd * dd; });
        st.score = { hue: (mean * 180 / Math.PI + 360) % 360, spread: Math.sqrt(sd / hs.length) * 180 / Math.PI, skinY: st.skinY, px: cs };
      }
    }
    return st;
  }

  /* ---------- scorecard (pure) ---------- */
  function report(samples) {
    var s = samples.filter(function (x) { return x && x.score; });
    if (s.length < 3) return { frames: s.length, verdict: 'n/a', flags: ['Not enough skin in frame to judge the grade.'] };
    var mean = function (f) { return s.reduce(function (a, x) { return a + f(x); }, 0) / s.length; };
    var spread = mean(function (x) { return x.score.spread; });
    // natural skin across skin tones sits in a band, not on one angle (Gemini's reference 126°, this stage 141°)
    var hueOff = mean(function (x) { var hh = x.score.hue; return hh < SKIN_BAND[0] ? SKIN_BAND[0] - hh : hh > SKIN_BAND[1] ? hh - SKIN_BAND[1] : 0; });
    var ys = s.map(function (x) { return x.score.skinY || 0; }), dif = [];
    for (var i = 1; i < ys.length; i++) dif.push(ys[i] - ys[i - 1]);
    var dm = dif.reduce(function (a, b) { return a + b; }, 0) / Math.max(1, dif.length);
    var flick = Math.sqrt(dif.reduce(function (a, b) { return a + (b - dm) * (b - dm); }, 0) / Math.max(1, dif.length)) * 1000;
    var flags = [];
    if (spread >= 10) flags.push('Skin colour still wanders across the face (' + spread.toFixed(1) + '°, aim under 10°).');
    if (hueOff > 3) flags.push('Skin tone sits ' + hueOff.toFixed(1) + '° outside natural skin.');
    if (flick > 12) flags.push('Skin brightness flickers between frames.');
    return { frames: s.length, spread: spread, hueOff: hueOff, flicker: flick, verdict: flags.length ? 'check' : 'natural', flags: flags };
  }

  /* ---------- renderer ---------- */
  var VS = 'attribute vec2 p; varying vec2 v; void main(){ v = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }';
  // pass 1: base look (3D LUT atlas), then the reference's brightness curve when matching a frame
  var FS1 = [
    'precision highp float;',
    'uniform sampler2D uSrc, uLut, uCurve; uniform float uMode; varying vec2 v;',
    'const float N = 33.0;',
    'vec3 lut(vec3 c){',
    '  float b = clamp(c.b, 0.0, 1.0) * (N - 1.0); float b0 = floor(b); float b1 = min(b0 + 1.0, N - 1.0); float f = b - b0;',
    '  vec2 rg = clamp(c.rg, 0.0, 1.0) * (N - 1.0) + 0.5;',
    '  vec3 s0 = texture2D(uLut, vec2((b0 * N + rg.x) / (N * N), rg.y / N)).rgb;',
    '  vec3 s1 = texture2D(uLut, vec2((b1 * N + rg.x) / (N * N), rg.y / N)).rgb;',
    '  return mix(s0, s1, f);',
    '}',
    'void main(){',
    '  vec3 c = texture2D(uSrc, v).rgb;',
    '  vec3 o = lut(c);',
    '  if (uMode > 0.5) o = vec3(texture2D(uCurve, vec2(o.r * 255.0 / 256.0 + 0.5 / 256.0, 0.5)).r,',
    '                            texture2D(uCurve, vec2(o.g * 255.0 / 256.0 + 0.5 / 256.0, 0.5)).r,',
    '                            texture2D(uCurve, vec2(o.b * 255.0 / 256.0 + 0.5 / 256.0, 0.5)).r);',
    '  gl_FragColor = vec4(o, 1.0);',
    '}'
  ].join('\n');
  // pass 2: skin from luma, edge cleanup, relight, luma sharpening
  var FS2 = [
    'precision highp float;',
    'uniform sampler2D uA, uMap; uniform vec2 uPx; uniform vec3 uCb, uCr, uTcb, uTcr; uniform vec2 uRng;',
    'uniform float uOn, uAmt, uLift, uKeep, uTol, uRegTol, uEdge, uStrength; varying vec2 v;',
    'const vec3 K = vec3(0.2126, 0.7152, 0.0722);',
    'float poly(vec3 c, float x){ return (c.x * x + c.y) * x + c.z; }',
    'vec3 ycc(vec3 c){ float y = dot(c, K); return vec3(y, (c.b - y) / 1.8556, (c.r - y) / 1.5748); }',
    'void main(){',
    '  vec3 q = ycc(texture2D(uA, v).rgb); float y = q.x; vec2 ch = q.yz;',
    '  float sw = 0.0; vec2 acc = vec2(0.0); float bl = 0.0; float gx = 0.0; float gy = 0.0;',
    '  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {',
    '    vec3 n = ycc(texture2D(uA, v + vec2(float(i), float(j)) * uPx * 2.0).rgb);',
    '    float w = exp(-pow((n.x - y) / 0.04, 2.0)); acc += w * n.yz; sw += w; bl += n.x;',
    '    gx += float(i) * (j == 0 ? 2.0 : 1.0) * n.x; gy += float(j) * (i == 0 ? 2.0 : 1.0) * n.x;',
    '  }',
    '  bl /= 9.0;',
    '  ch = mix(ch, acc / sw, 0.8 * uAmt);',                                         // colour follows luma edges
    '  vec2 cOut = ch; float yOut = y;',
    '  if (uOn > 0.5) {',
    '    float yc = clamp(y, uRng.x, uRng.y);',
    '    vec2 f = vec2(poly(uCb, yc), poly(uCr, yc)); vec2 tf = vec2(poly(uTcb, yc), poly(uTcr, yc));',
    '    float d = distance(ch, f); float sat = length(ch);',
    '    float gate = clamp((y - 0.05) / 0.05, 0.0, 1.0) * clamp((0.92 - y) / 0.06, 0.0, 1.0) * step(0.01, sat);',
    '    float m = exp(-pow(d / uTol, 2.0)) * gate;',
    '    vec4 mp = texture2D(uMap, v); float reg = mp.r; vec2 lb = (mp.gb - 0.5) / 2.0;',
    '    float smoothG = exp(-pow(length(vec2(gx, gy)) / uEdge, 2.0));',
    '    float ygate = clamp((uRng.y + 0.06 - y) / 0.05, 0.0, 1.0) * clamp((y - uRng.x + 0.09) / 0.04, 0.0, 1.0);',
    '    float regm = reg * smoothG;',
    '    m = max(m, regm * exp(-pow(d / uRegTol, 2.0)) * ygate);',
    '    float island = clamp(1.0 - sat / (0.6 * (length(f) + 1e-4)), 0.0, 1.0) * regm * ygate;',
    '    float k = max(uStrength * m, island) * uAmt;',
    '    cOut = ch + k * (tf + uKeep * lb - ch);',
    '    yOut = y + m * uAmt * uLift * 4.0 * y * (1.0 - y);',                        // skin-aware mid-tone lift
    '  }',
    '  float b1 = 0.25 * (dot(texture2D(uA, v + vec2(uPx.x, 0.0)).rgb, K) + dot(texture2D(uA, v - vec2(uPx.x, 0.0)).rgb, K)',
    '                  + dot(texture2D(uA, v + vec2(0.0, uPx.y)).rgb, K) + dot(texture2D(uA, v - vec2(0.0, uPx.y)).rgb, K));',
    // luma-only sharpening at two scales: the 1 px term matches the offline grade's cas pass (the first in-app
    // version kept ~15-20% less skin detail than grade_v3.py on Litha clips 02 and 05, 17 Dec 2026)
    '  yOut += uAmt * (0.35 * (y - bl) + 0.6 * (y - b1));',
    '  float r = yOut + 1.5748 * cOut.y; float b = yOut + 1.8556 * cOut.x; float g = (yOut - 0.2126 * r - 0.0722 * b) / 0.7152;',
    '  gl_FragColor = vec4(clamp(vec3(r, g, b), 0.0, 1.0), 1.0);',
    '}'
  ].join('\n');

  function Renderer() {
    if (typeof document === 'undefined') return null;
    var cv = document.createElement('canvas');
    var gl = cv.getContext('webgl', { premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false });
    if (!gl) return null;
    function sh(t, src) { var s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; }
    function prog(fs) { var pr = gl.createProgram(); gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(pr); if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr)); return pr; }
    var p1 = prog(FS1), p2 = prog(FS2);
    var buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    function attr(pr) { var loc = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0); }
    function tex(filter) {
      var t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    }
    var tSrc = tex(gl.LINEAR), tLut = tex(gl.LINEAR), tCurve = tex(gl.LINEAR), tA = tex(gl.NEAREST), tMap = tex(gl.LINEAR);
    var fb = gl.createFramebuffer(), fbW = 0, fbH = 0, lutReady = false;
    this.setLut = function (img) {
      gl.bindTexture(gl.TEXTURE_2D, tLut); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img); lutReady = true;
    };
    this.ready = function () { return lutReady; };
    var curveBytes = new Uint8Array(256 * 4);
    // src: canvas to grade. st: from measure(). amt 0..1.
    this.render = function (src, st, amt) {
      var w = src.width, h = src.height;
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
      if (fbW !== w || fbH !== h) {
        gl.bindTexture(gl.TEXTURE_2D, tA); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tA, 0);
        fbW = w; fbH = h;
      }
      // pass 1 -> tA
      gl.useProgram(p1); attr(p1); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.viewport(0, 0, w, h);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tSrc); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, src);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tLut);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, tCurve);
      if (st.curve) {
        for (var i = 0; i < 256; i++) curveBytes[i * 4] = curveBytes[i * 4 + 1] = curveBytes[i * 4 + 2] = Math.round(clamp(st.curve[i], 0, 1) * 255);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, curveBytes);
      }
      gl.uniform1i(gl.getUniformLocation(p1, 'uSrc'), 0); gl.uniform1i(gl.getUniformLocation(p1, 'uLut'), 1); gl.uniform1i(gl.getUniformLocation(p1, 'uCurve'), 2);
      gl.uniform1f(gl.getUniformLocation(p1, 'uMode'), st.curve ? 1 : 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      // pass 2 -> canvas
      gl.useProgram(p2); attr(p2); gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, w, h);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tA);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tMap);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);          // probe rows run top-down, like the source
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, st.w, st.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, st.map);
      var U = function (n) { return gl.getUniformLocation(p2, n); };
      gl.uniform1i(U('uA'), 0); gl.uniform1i(U('uMap'), 1);
      gl.uniform2f(U('uPx'), 1 / w, 1 / h);
      var on = st.cb ? 1 : 0, z = [0, 0, 0];
      gl.uniform3fv(U('uCb'), st.cb || z); gl.uniform3fv(U('uCr'), st.cr || z);
      gl.uniform3fv(U('uTcb'), st.tcb || z); gl.uniform3fv(U('uTcr'), st.tcr || z);
      gl.uniform2fv(U('uRng'), st.rng || [0, 1]);
      gl.uniform1f(U('uOn'), on); gl.uniform1f(U('uAmt'), clamp(amt, 0, 1)); gl.uniform1f(U('uLift'), st.lift || 0);
      gl.uniform1f(U('uKeep'), P.keepBroad); gl.uniform1f(U('uTol'), P.tol); gl.uniform1f(U('uRegTol'), P.regionTol);
      gl.uniform1f(U('uEdge'), P.edgeG); gl.uniform1f(U('uStrength'), P.strength);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return cv;
    };
  }

  // Browser convenience, like FootageFix.Fixer: grade a 2D context in place.
  //   apply(ctx, { amount, ref }, t)   t = media time (resets smoothing across seeks)
  //   startRecording() / stopRecording() -> report()   the export scorecard
  function Grader() {
    var r = null, failed = false, probe = null, pctx = null, last = null, lastT = -1, lut = null, loading = false, rec = null, skip = false;
    function loadLut() {
      if (loading || lut) return; loading = true;
      var img = new Image();
      img.onload = function () {
        try {
          r.setLut(img);
          var c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
          var x = c.getContext('2d'); x.drawImage(img, 0, 0); lut = lutFromAtlas(x.getImageData(0, 0, img.width, img.height).data);
        } catch (e) { failed = true; console.warn('[StageGrade] LUT failed', e); }
      };
      img.onerror = function () { failed = true; };
      img.src = LUT_URL;
    }
    this.apply = function (ctx, opts, t) {
      if (failed) return false;
      try { if (!r) { r = new Renderer(); if (!r.render) { failed = true; return false; } } }
      catch (e) { failed = true; console.warn('[StageGrade] WebGL unavailable:', e && e.message); return false; }
      loadLut();
      var ref = opts && opts.ref || null;
      if (!lut) return true;                             // LUT still decoding: leave this frame untouched
      // a fixed pixel budget (~14k), so a vertical short costs the same as a wide clip
      var c = ctx.canvas, sc = Math.sqrt(PW * 90 / (c.width * c.height)), pw = Math.max(16, Math.round(c.width * sc)), ph = Math.max(16, Math.round(c.height * sc));
      if (!probe) { probe = document.createElement('canvas'); pctx = probe.getContext('2d', { willReadFrequently: true }); }
      if (probe.width !== pw || probe.height !== ph) { probe.width = pw; probe.height = ph; last = null; }
      var jump = lastT < 0 || t == null || Math.abs(t - lastT) > 0.6, st;
      // Measure every other frame while playing (the state is smoothed over ~12 frames anyway); an export
      // (recording) measures every frame so the scorecard sees all of them.
      if (!jump && last && !rec && last.ref === ref && (skip = !skip)) st = last;
      else {
        pctx.drawImage(c, 0, 0, pw, ph);
        st = measure(pctx.getImageData(0, 0, pw, ph).data, pw, ph, lut, jump ? null : last, ref);
        st.ref = ref;
        if (rec && st.score) rec.push({ t: t, score: st.score });
      }
      last = st; lastT = t == null ? -1 : t;
      ctx.drawImage(r.render(c, st, opts && opts.amount != null ? opts.amount : 1), 0, 0);
      return true;
    };
    // Grade the FOOTAGE, not the composed frame: draw the source (video frame or ImageBitmap) into a canvas of its
    // own, grade that, and hand it back to be cropped / filled / captioned like the original. Grading the composed
    // frame let a blurred-fill background pass for skin. Long edge capped at 3840 (4K export); callers treat the
    // size as relative, so a scaled copy crops identically. Returns null when grading is unavailable.
    var mc = null, mx = null;
    this.gradeMedia = function (media, mw, mh, opts, t) {
      if (failed || !mw || !mh || typeof document === 'undefined') return null;
      var k = Math.min(1, 3840 / Math.max(mw, mh)), w = Math.round(mw * k), h = Math.round(mh * k);
      if (!mc) { mc = document.createElement('canvas'); mx = mc.getContext('2d'); }
      if (mc.width !== w || mc.height !== h) { mc.width = w; mc.height = h; }
      try { mx.drawImage(media, 0, 0, w, h); } catch (e) { return null; }
      return this.apply(mx, opts, t) ? mc : null;
    };
    this.reset = function () { last = null; lastT = -1; };
    this.available = function () { return !failed; };
    this.startRecording = function () { rec = []; };
    this.stopRecording = function () { var out = report(rec || []); rec = null; return out; };
  }

  // A reference image (an <img>, canvas or ImageBitmap) -> measureRef() data, JSON-safe for saved looks.
  function referenceFrom(img) {
    var w = 240, h = Math.max(16, Math.round(240 * (img.height || img.naturalHeight) / (img.width || img.naturalWidth)));
    var c = document.createElement('canvas'); c.width = w; c.height = h;
    var x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0, w, h);
    return measureRef(x.getImageData(0, 0, w, h).data, w, h);
  }

  return { P: P, measure: measure, measureRef: measureRef, report: report, fitSkin: fitSkin, lutFromAtlas: lutFromAtlas,
           Renderer: Renderer, Grader: Grader, referenceFrom: referenceFrom, FS1: FS1, FS2: FS2, LUT_URL: LUT_URL };
}));
