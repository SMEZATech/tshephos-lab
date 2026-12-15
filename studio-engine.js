// Volt — Studio canvas engine (Web Worker). © 2026 Tshepho Joel.
//
// This is the ONE place any Studio design is drawn: `renderSlide` for the Creative themes and
// `drawPremium`/`drawLandscape` for the premium content types. It produces BOTH the on-screen
// preview (scale 1) and the exported PNG (scale 2+), so preview drift is structurally impossible.
//
// It used to live inline in studio.html as <script id="worker-src">, turned into a Blob at runtime.
// It is now a real file, which means:
//   - studio.html drops ~2,000 lines and the engine can be read and diffed on its own
//   - the render tests load it DIRECTLY instead of regexing it back out of a 2,500-line HTML file,
//     which was brittle and broke for reasons that had nothing to do with the designs
// Moving it required the desktop's offline fallback to be served over http://127.0.0.1 instead of
// file:// — a worker created from a file:// URL is blocked, which is why this waited for that change
// (see startOfflineServer in main.js).
//
// INVARIANTS worth not re-breaking (details at each helper):
//   - never assume PC.navy is dark or PC.paper is light; both come from the active Brand Kit.
//     Use pInk/pSubInk/pSolid/pAccentText, never a hardcoded pair.
//   - premium designs are authored at 1080x1080; all vertical metrics go through pGeom/pV/pT.
//   - a design with a bottom-pinned pButton must use pFootAt(), not pFoot().
//   - `r.trace` is an opt-in draw log used by the render tests. Keep primitives recording into it.

'use strict';

// ============ A. DEPENDENCIES ============
importScripts('https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js');

let BRAND = {
    red:   '#9c1c1f',
    navy:  '#0a2c3d',
    black: '#000000',
    white: '#ffffff',
    gray:  '#f8fafc',
    cta:   'Read Insight',
    url:   'smesouthafrica.co.za'
};
// Darken/lighten a #rrggbb by a ratio (-1..1). Used to derive the premium deep-shade from the brand.
function shadeHex(hex, ratio) {
    const h = String(hex || '').replace('#', '');
    if (h.length !== 6) return hex;
    const n = parseInt(h, 16);
    let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    const f = (v) => Math.max(0, Math.min(255, Math.round(ratio < 0 ? v * (1 + ratio) : v + (255 - v) * ratio)));
    return '#' + [f(r), f(g), f(b)].map(v => v.toString(16).padStart(2, '0')).join('');
}
// Apply per-render brand overrides (colours + cta + url); white/black/gray stay structural.
function applyBrandToWorker(b) {
    if (!b) return;
    if (b.primary)   BRAND.red  = b.primary;
    if (b.secondary) BRAND.navy = b.secondary;
    // Premium designs paint from PC, NOT from BRAND — without this every premium design stays
    // locked to SME's colours no matter which Brand Kit is active.
    if (b.primary)   PC.red  = b.primary;
    if (b.secondary) { PC.navy = b.secondary; PC.navy2 = shadeHex(b.secondary, -0.38); }
    // Reset on EVERY render, not only when set: the worker outlives renders, and a highlight left
    // over from a Serv render must never leak into the next brand's design.
    PC.gold = /^#[0-9a-fA-F]{6}$/.test(String(b.highlight || '')) ? b.highlight : null;
    if (b.cta)       BRAND.cta  = b.cta;
    if (b.url)       BRAND.url  = b.url;
}

// 24x24 SVG path data (Heroicons-style)
const ICON = {
    chevronDouble: 'M13 5l7 7-7 7M5 5l7 7-7 7',
    arrowRight:    'M14 5l7 7m0 0l-7 7m7-7H3',
    book:          'M12 6.5C10 5 7 4.5 4 5v13c3-.5 6 0 8 1.5 2-1.5 5-2 8-1.5V5c-3-.5-6 0-8 1.5zM12 6.5V19.5',
    globe:         'M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9'
};

// ============ B. FONT LOADING (idempotent — load once per worker lifetime) ============
let _fontsLoaded = false;
async function loadFonts(fontBuffers) {
    if (_fontsLoaded || !fontBuffers || Object.keys(fontBuffers).length === 0) return;
    const promises = [];
    for (const key of Object.keys(fontBuffers)) {
        const { family, weight, buffer } = fontBuffers[key];
        const face = new FontFace(family, buffer, { weight: String(weight) });
        promises.push(face.load().then(f => self.fonts.add(f)).catch(() => {}));
    }
    await Promise.all(promises);
    _fontsLoaded = true;
}

// ============ C. IMAGE DECODING ============
async function blobToBitmap(blob) {
    if (!blob) return null;
    try { return await createImageBitmap(blob); }
    catch (err) { return null; }
}

// A minimal PDF writer: one JPEG per page, embedded untouched (DCTDecode), so a carousel ships as a
// LinkedIn document post with no PDF library (free, nothing extra to load in the worker). pages:
// [{ jpg: Uint8Array, w, h }] in pixels; the page is the slide's logical size in points (1080 px → 1080 pt
// reads as 15 in, which LinkedIn and every viewer simply fit to the screen).
function jpegPagesToPdf(pages, ptW, ptH) {
    const enc = (s) => { const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 255; return a; };
    const parts = [], offs = [];
    let len = 0;
    const push = (u) => { parts.push(u); len += u.length; };
    const obj = (n, head, stream) => {
        offs[n] = len;
        push(enc(n + ' 0 obj\n' + head + (stream ? '\nstream\n' : '\nendobj\n')));
        if (stream) { push(stream); push(enc('\nendstream\nendobj\n')); }
    };
    push(enc('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'));
    const n = pages.length, kids = [];
    for (let i = 0; i < n; i++) kids.push((3 + i * 3) + ' 0 R');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, '<< /Type /Pages /Count ' + n + ' /Kids [' + kids.join(' ') + '] >>');
    pages.forEach((p, i) => {
        const pg = 3 + i * 3, ct = pg + 1, im = pg + 2;
        obj(pg, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + ptW + ' ' + ptH + '] /Resources << /XObject << /Im' + i + ' ' + im + ' 0 R >> >> /Contents ' + ct + ' 0 R >>');
        const draw = enc('q ' + ptW + ' 0 0 ' + ptH + ' 0 0 cm /Im' + i + ' Do Q');
        obj(ct, '<< /Length ' + draw.length + ' >>', draw);
        obj(im, '<< /Type /XObject /Subtype /Image /Width ' + p.w + ' /Height ' + p.h + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + p.jpg.length + ' >>', p.jpg);
    });
    const total = 3 + n * 3, xref = len;
    let x = 'xref\n0 ' + total + '\n0000000000 65535 f \n';
    for (let k = 1; k < total; k++) x += String(offs[k]).padStart(10, '0') + ' 00000 n \n';
    push(enc(x + 'trailer\n<< /Size ' + total + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n'));
    const out = new Uint8Array(len); let o = 0;   // bytes, not a Blob: JSZip takes these directly in the worker
    parts.forEach(u => { out.set(u, o); o += u.length; });
    return out;
}

// ============ D. CANVAS RENDERER ENGINE ============
class CanvasRenderer {
    constructor(logicalW, logicalH, scale) {
        this.scale = scale;
        this.w = logicalW;
        this.h = logicalH;
        // HIGH-DPI: backing store is logical * scale (e.g., 1200*3 = 3600px wide)
        this.canvas = new OffscreenCanvas(logicalW * scale, logicalH * scale);
        this.ctx = this.canvas.getContext('2d');
        // All subsequent draws happen in logical coordinates
        this.ctx.scale(scale, scale);
        this.ctx.textBaseline = 'top';
        this.ctx.imageSmoothingEnabled = true;
        this.ctx.imageSmoothingQuality = 'high';
        // DRAW TRACE (opt-in, off by default = zero cost). When enabled, the primitives below
        // record what they drew and where. That turns "the canvas has ink on it" — which passed
        // every one of the invisible-button / buried-footer / dead-space bugs — into exact
        // assertions the render tests can make. See smoke.html.
        this.trace = null;
        // SEMANTIC ROLE of whatever is being drawn right now ('headline', 'cta', …), stamped onto
        // every trace record while set. Size alone cannot tell a headline from a button label —
        // glossary/a and /b shipped as an eyebrow over empty space and the render suite passed them,
        // because the 32px CTA label cleared the "largest text >= 28px" bar. A role is a fact the
        // draw code knows for certain; a size is a guess made after the fact.
        this.role = null;
        // See drawLines: withhold ink, keep layout + trace. Used to build the editable-handoff plate.
        this.suppressText = false;
    }
    // Records go in LOGICAL canvas coordinates, which means the current ctx transform has to be
    // applied first. Without this, anything drawn inside a translate/rotate — the resources/A guide
    // mockup draws its cover text around the origin, so y is NEGATIVE — logged coordinates that
    // exist nowhere on the canvas, and every assertion silently mis-read that design. The base
    // high-DPI scale is divided back out so records stay in 1080-space, not 3240-space.
    _tr(kind, rec) {
        if (!this.trace) return;
        let m = null;
        try { m = this.ctx.getTransform(); } catch (e) { }
        if (m && rec && typeof rec.x === 'number') {
            const s = this.scale || 1;
            const px = (x, y) => ({ x: (m.a * x + m.c * y + m.e) / s, y: (m.b * x + m.d * y + m.f) / s });
            const w = rec.w || 0, h = rec.h || 0;
            const c = [px(rec.x, rec.y), px(rec.x + w, rec.y), px(rec.x, rec.y + h), px(rec.x + w, rec.y + h)];
            const xs = c.map(p => p.x), ys = c.map(p => p.y);
            rec = Object.assign({}, rec, {
                x: Math.min.apply(null, xs), y: Math.min.apply(null, ys),
                w: Math.max.apply(null, xs) - Math.min.apply(null, xs),
                h: Math.max.apply(null, ys) - Math.min.apply(null, ys)
            });
        }
        if (this.role) rec = Object.assign({}, rec, { role: this.role });
        this.trace.push(Object.assign({ kind }, rec));
    }
    // Run fn with everything it draws tagged as `role`. Restores the previous role afterwards, so
    // nesting is safe and a throw can't leave the tag stuck on for the rest of the render.
    as(role, fn) {
        const prev = this.role;
        this.role = role;
        try { return fn(); } finally { this.role = prev; }
    }

    // --- Primitives ---
    fillBg(color) { this.ctx.fillStyle = color; this.ctx.fillRect(0, 0, this.w, this.h); this._tr('fill', { x: 0, y: 0, w: this.w, h: this.h, color, bg: true }); }
    rect(x, y, w, h, color) { this.ctx.fillStyle = color; this.ctx.fillRect(x, y, w, h); this._tr('fill', { x, y, w, h, color }); }

    roundRectPath(x, y, w, h, radii) {
        const ctx = this.ctx;
        let tl, tr, br, bl;
        if (typeof radii === 'number') { tl = tr = br = bl = radii; }
        else { tl = radii.tl || 0; tr = radii.tr || 0; br = radii.br || 0; bl = radii.bl || 0; }
        ctx.beginPath();
        ctx.moveTo(x + tl, y);
        ctx.lineTo(x + w - tr, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + tr);
        ctx.lineTo(x + w, y + h - br);
        ctx.quadraticCurveTo(x + w, y + h, x + w - br, y + h);
        ctx.lineTo(x + bl, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - bl);
        ctx.lineTo(x, y + tl);
        ctx.quadraticCurveTo(x, y, x + tl, y);
        ctx.closePath();
    }

    fillRoundRect(x, y, w, h, radii, color) {
        this.ctx.save();
        this.roundRectPath(x, y, w, h, radii);
        this.ctx.fillStyle = color;
        this.ctx.fill();
        this.ctx.restore();
        this._tr('fill', { x, y, w, h, color });
    }

    strokeLine(x1, y1, x2, y2, color, width, cap) {
        const ctx = this.ctx;
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        if (cap) ctx.lineCap = cap;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.restore();
    }

    // Draw image with CSS "cover" sizing + focal point (matches background-size:cover)
    drawCover(img, dx, dy, dW, dH, focalX, focalY, clipRadii, opacity) {
        if (!img) return;
        const fx = focalX === undefined ? 0.5 : focalX;
        const fy = focalY === undefined ? 0.5 : focalY;
        const op = opacity === undefined ? 1 : opacity;
        const ctx = this.ctx;
        const iW = img.width, iH = img.height;
        const sc = Math.max(dW / iW, dH / iH);
        const sW = dW / sc;
        const sH = dH / sc;
        const sX = (iW - sW) * fx;
        const sY = (iH - sH) * fy;
        ctx.save();
        if (op < 1) ctx.globalAlpha = op;
        if (clipRadii) {
            this.roundRectPath(dx, dy, dW, dH, clipRadii);
            ctx.clip();
        }
        ctx.drawImage(img, sX, sY, sW, sH, dx, dy, dW, dH);
        ctx.restore();
        this._tr('image', { x: dx, y: dy, w: dW, h: dH });
    }

    // "contain" — centered, aspect preserved
    drawContain(img, dx, dy, dW, dH, opts) {
        if (!img) return null;
        this._tr('image', { x: dx, y: dy, w: dW, h: dH });
        opts = opts || {};
        const ctx = this.ctx;
        const iW = img.width, iH = img.height;
        const sc = Math.min(dW / iW, dH / iH);
        const sW = iW * sc;
        const sH = iH * sc;
        const sX = dx + (dW - sW) / 2;
        const sY = dy + (dH - sH) / 2;
        ctx.save();
        if (opts.filter) ctx.filter = opts.filter;
        if (opts.alpha !== undefined) ctx.globalAlpha = opts.alpha;
        ctx.drawImage(img, sX, sY, sW, sH);
        ctx.restore();
        return { x: sX, y: sY, w: sW, h: sH };
    }

    // Composite tint (e.g., navy multiply over image)
    tintRect(x, y, w, h, color, alpha, blend) {
        const ctx = this.ctx;
        ctx.save();
        ctx.globalCompositeOperation = blend || 'multiply';
        ctx.globalAlpha = alpha;
        ctx.fillStyle = color;
        ctx.fillRect(x, y, w, h);
        ctx.restore();
    }

    // Linear gradient fill (direction = 'top'|'bottom'|'left'|'right'|'br'|'tr')
    linearGradient(x, y, w, h, stops, direction) {
        const ctx = this.ctx;
        let x1, y1, x2, y2;
        switch (direction) {
            case 'top':    x1=x;   y1=y+h; x2=x;   y2=y;   break;
            case 'bottom': x1=x;   y1=y;   x2=x;   y2=y+h; break;
            case 'right':  x1=x;   y1=y;   x2=x+w; y2=y;   break;
            case 'left':   x1=x+w; y1=y;   x2=x;   y2=y;   break;
            case 'br':     x1=x;   y1=y;   x2=x+w; y2=y+h; break;
            case 'tr':     x1=x;   y1=y+h; x2=x+w; y2=y;   break;
            default:       x1=x;   y1=y+h; x2=x;   y2=y;
        }
        const grad = ctx.createLinearGradient(x1, y1, x2, y2);
        stops.forEach(s => grad.addColorStop(s[0], s[1]));
        ctx.save();
        ctx.fillStyle = grad;
        ctx.fillRect(x, y, w, h);
        ctx.restore();
        // Traced as a fill with NO single colour: a gradient backdrop is a real surface (so it must
        // hide the fill beneath it from the contrast check) but its colour varies across the box,
        // so contrast against it can't be decided from the log. Untraced, the check kept reading
        // straight through to the page background and inventing white-on-white failures.
        this._tr('fill', { x, y, w, h, color: null, gradient: true, stops: stops.map(s => s[1]) });
    }

    // Radial "blur glow" (Modern theme + carousel cover)
    radialGlow(cx, cy, radius, colorRgba, transparentRgba) {
        const ctx = this.ctx;
        const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
        grad.addColorStop(0, colorRgba);
        grad.addColorStop(1, transparentRgba);
        ctx.save();
        ctx.fillStyle = grad;
        ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
        ctx.restore();
    }

    // --- Icons via Path2D + SVG path data ---
    drawIconPath(pathData, x, y, sizePx, color, strokeWidth, lineCap) {
        const ctx = this.ctx;
        const path = new Path2D(pathData);
        const sc = sizePx / 24;
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(sc, sc);
        ctx.strokeStyle = color;
        ctx.lineWidth = strokeWidth || 2;
        ctx.lineCap = lineCap || 'round';
        ctx.lineJoin = 'round';
        ctx.stroke(path);
        ctx.restore();
    }

    // --- TEXT ENGINE ---
    setFont(font) {
        const { family, weight, size, style } = font;
        this.ctx.font = (style || 'normal') + ' ' + weight + ' ' + size + 'px "' + family + '", sans-serif';
    }

    // Greedy word-wrap with char-level fallback for overlong tokens
    wrap(text, font, maxWidth) {
        this.setFont(font);
        const ctx = this.ctx;
        const paragraphs = String(text || '').split(/\n/);
        const out = [];
        for (const para of paragraphs) {
            const words = para.split(/\s+/).filter(Boolean);
            if (words.length === 0) continue;
            let cur = '';
            for (const w of words) {
                const cand = cur ? cur + ' ' + w : w;
                if (ctx.measureText(cand).width <= maxWidth) {
                    cur = cand;
                } else {
                    if (cur) { out.push(cur); cur = ''; }
                    if (ctx.measureText(w).width > maxWidth) {
                        // Char-level overflow handling
                        let part = '';
                        for (const ch of w) {
                            const t = part + ch;
                            if (ctx.measureText(t).width > maxWidth) {
                                if (part) out.push(part);
                                part = ch;
                            } else {
                                part = t;
                            }
                        }
                        cur = part;
                    } else {
                        cur = w;
                    }
                }
            }
            if (cur) out.push(cur);
        }
        return out;
    }

    computeBlockHeight(numLines, size, lineHeightMul) {
        return numLines * size * (lineHeightMul || 1.1);
    }

    // Binary-search the largest font size where wrapped text fits W×H
    fitFontSize(text, fontBase, maxW, maxH, lineHeightMul, opts) {
        opts = opts || {};
        // The caller's `min` is a PREFERENCE, not a hard floor — text must never overflow/clip.
        // Always allow shrinking down to a low hard floor so a long title fits the box instead of being cut.
        const minS = Math.min(opts.min !== undefined ? opts.min : 8, opts.floor !== undefined ? opts.floor : 12);
        const maxS = opts.max !== undefined ? opts.max : 500;
        if (!text || !String(text).trim()) return { size: minS, lines: [], totalH: 0 };

        // Wrap to a hair inside the box so a font-metric quirk (e.g. faux-bold when a weight
        // isn't fully loaded in the export worker) can't push a line past the edge.
        const wrapW = maxW * 0.97;
        const tryFit = (sz) => {
            const lines = this.wrap(text, { ...fontBase, size: sz }, wrapW);
            const totalH = this.computeBlockHeight(lines.length, sz, lineHeightMul);
            return { fits: totalH <= maxH, lines, totalH };
        };

        let res;
        const top = tryFit(maxS);
        if (top.fits) { res = { size: maxS, lines: top.lines, totalH: top.totalH }; }
        else {
            const bot = tryFit(minS);
            if (!bot.fits) { res = { size: minS, lines: bot.lines, totalH: bot.totalH }; }
            else {
                let lo = minS, hi = maxS, bestSize = minS, bestLines = bot.lines, bestH = bot.totalH;
                while (hi - lo > 1) {
                    const mid = (lo + hi) >> 1;
                    const r = tryFit(mid);
                    if (r.fits) { lo = mid; bestSize = mid; bestLines = r.lines; bestH = r.totalH; }
                    else { hi = mid; }
                }
                res = { size: bestSize, lines: bestLines, totalH: bestH };
            }
        }

        // Final width guard: re-measure the widest line at the chosen size; if it STILL exceeds
        // the box (the cause of the export overflow), scale the whole title down so it fits.
        this.setFont({ ...fontBase, size: res.size });
        let widest = 0;
        for (const l of res.lines) { const w = this.ctx.measureText(l).width; if (w > widest) widest = w; }
        if (widest > maxW && res.size > 8) {
            const ns = Math.max(8, Math.floor(res.size * (maxW / widest)));
            const lines = this.wrap(text, { ...fontBase, size: ns }, wrapW);
            res = { size: ns, lines, totalH: this.computeBlockHeight(lines.length, ns, lineHeightMul) };
        }
        return res;
    }

    drawLines(lines, font, x, y, boxW, opts) {
        opts = opts || {};
        const ctx = this.ctx;
        this.setFont(font);
        // BREAK ANYTHING THAT DOES NOT FIT.
        //
        // drawLines was documented as taking lines that are ALREADY broken, and its width argument
        // only aligned them. Every call site that handed it a raw string — a headline, a subline, a
        // bullet label — therefore ran off the canvas the moment the copy was longer than the
        // fixture's. The render suite could not see it because it had no overflow check; adding one
        // surfaced 42 designs across nine families doing exactly this.
        //
        // Wrapping here rather than at 42 call sites means the failure cannot come back through a
        // new design that forgets. A caller that pre-wrapped is unaffected: its lines already fit,
        // so this is a no-op for them. A line that grows is caught by the occlusion check, which is
        // strictly better than text leaving the frame.
        if (boxW > 0) {
            const fitted = [];
            for (const ln of lines) {
                const str = String(ln == null ? '' : ln);
                if (!str || ctx.measureText(str).width <= boxW) { fitted.push(str); continue; }
                const parts = this.wrap(str, font, boxW);
                this.setFont(font);                       // wrap() re-sets the font; put ours back
                for (const p of parts) fitted.push(p);
            }
            lines = fitted;
        }
        const align = opts.align || 'left';
        const lineH = font.size * (opts.lineHeight || 1.1);
        ctx.save();
        ctx.fillStyle = opts.color || '#000000';
        if (opts.shadow) {
            ctx.shadowColor = opts.shadow.color;
            ctx.shadowBlur = opts.shadow.blur || 0;
            ctx.shadowOffsetX = opts.shadow.x || 0;
            ctx.shadowOffsetY = opts.shadow.y || 0;
        }
        if (opts.stroke) { ctx.strokeStyle = opts.stroke; ctx.lineWidth = opts.strokeWidth || 6; ctx.lineJoin = 'round'; ctx.miterLimit = 2; }
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const w = ctx.measureText(line).width;
            let lx = x;
            if (align === 'center') lx = x + (boxW - w) / 2;
            else if (align === 'right') lx = x + boxW - w;
            // TEXTLESS PLATE MODE. Everything is measured, positioned and traced exactly as normal —
            // only the ink is withheld. That yields a render carrying all the art (gradients, glows,
            // photos, the logo) with no type baked into it, which is what "Edit in Freeform" lays
            // real editable text on top of. Measuring and tracing must still happen or the text
            // objects would be placed from a layout that was never computed.
            if (!this.suppressText) {
                if (opts.stroke) ctx.strokeText(line, lx, y + i * lineH); // outline first, fill on top (meme style)
                ctx.fillText(line, lx, y + i * lineH);
            }
            // Per-LINE box (not the nominal box): a right-aligned or centred line occupies only its
            // own width, and that is what has to be contrast- and overlap-checked.
            if (this.trace && String(line).trim()) {
                // family/weight/align/lineHeight are recorded so the trace is not just a set of
                // boxes to assert on but a LAYOUT MAP faithful enough to rebuild the design from —
                // which is what "Edit in Freeform" hydrates. Without the font, a rebuilt design
                // would come back in the wrong typeface and stop being the design you approved.
                // Text is no longer truncated at 60 chars for the same reason: an editable object
                // whose copy has been silently clipped is worse than useless.
                this._tr('text', { x: lx, y: y + i * lineH, w, h: font.size, size: font.size,
                                   color: opts.color || '#000000', text: String(line),
                                   family: font.family, weight: font.weight,
                                   align: align, lineHeight: (opts.lineHeight || 1.1),
                                   stroke: !!opts.stroke });
            }
        }
        ctx.restore();
    }

    textWidth(text, font) {
        this.setFont(font);
        return this.ctx.measureText(String(text)).width;
    }

    drawTag(text, font, padX, padY, x, y, opts) {
        opts = opts || {};
        const ctx = this.ctx;
        this.setFont(font);
        const m = ctx.measureText(String(text));
        const tagW = m.width + padX * 2;
        const tagH = font.size + padY * 2;
        const radii = opts.radii !== undefined ? opts.radii : 0;
        this.fillRoundRect(x, y, tagW, tagH, radii, opts.bg || '#ffffff');
        if (opts.borderColor) {
            ctx.save();
            this.roundRectPath(x, y, tagW, tagH, radii);
            ctx.strokeStyle = opts.borderColor;
            ctx.lineWidth = opts.borderWidth || 1;
            ctx.stroke();
            ctx.restore();
        }
        ctx.save();
        ctx.fillStyle = opts.fg || '#000000';
        ctx.textBaseline = 'top';
        if (!this.suppressText) ctx.fillText(String(text), x + padX, y + padY);
        ctx.restore();
        return { width: tagW, height: tagH };
    }

    setShadow(color, blur, offsetX, offsetY) {
        this.ctx.shadowColor = color;
        this.ctx.shadowBlur = blur;
        this.ctx.shadowOffsetX = offsetX;
        this.ctx.shadowOffsetY = offsetY;
    }

    async toBlob(type, quality) {
        return await this.canvas.convertToBlob({ type: type || 'image/png', quality: quality === undefined ? 0.95 : quality });
    }
}

// ============ E. LAYOUT RENDERERS ============
const Layouts = {

    // ----- STANDARD: CLASSIC -----
    // Navy — the calmer counterpart to Classic. Identical layout, brand colours swapped, so the
    // panel reads SME navy with red as the accent. Exists because leaning on one red look for
    // every post makes the brand feel repetitive; this gives the same structure a second identity.
    navy(r, s, assets) {
        const red = BRAND.red, navy = BRAND.navy;
        BRAND.red = navy; BRAND.navy = red;
        try { return Layouts.classic(r, s, assets); }
        finally { BRAND.red = red; BRAND.navy = navy; }
    },
    // ----- STANDARD: FESTIVE (Christmas 2026, seasonal) -----
    // Navy, wrapped like a present: a gold ribbon round the PHOTO with a bow where the bands cross (the look
    // Joel approved, mockups 08/09). The box is the photo rectangle classic() actually drew, radii and all, so
    // the ribbon follows every format instead of the mockup's hard-coded top 55%. volt-auth.js hides it from
    // the picker outside the season; the engine always knows how to draw it, so a December post reopened in
    // January still renders exactly as it was made.
    festive(r, s, assets) {
        const box = Layouts.navy(r, s, assets);
        if (box) xmRibbon(r, box, s.format === 'landscape' ? 0.8 : 1);
    },
    classic(r, s, assets) {
        const W = r.w, H = r.h;
        const isLand = s.format === 'landscape';
        r.fillBg(BRAND.red);

        let imgX, imgY, imgW, imgH, radii;
        if (isLand) {
            imgX = 0; imgY = 0; imgW = W * 0.45; imgH = H;
            radii = { tl: 0, tr: 60, br: 60, bl: 0 };
        } else {
            imgX = 0; imgY = 0; imgW = W; imgH = H * 0.55;
            radii = { tl: 0, tr: 0, br: 60, bl: 60 };
        }
        r.fillRoundRect(imgX, imgY, imgW, imgH, radii, '#1e293b');
        if (assets.featured) {
            r.drawCover(assets.featured, imgX, imgY, imgW, imgH, s.focalX, s.focalY, radii);
            r.ctx.save();
            r.roundRectPath(imgX, imgY, imgW, imgH, radii);
            r.ctx.clip();
            r.tintRect(imgX, imgY, imgW, imgH, BRAND.navy, 0.2, 'multiply');
            r.ctx.restore();
        }

        const contentX = isLand ? imgW : 0;
        const contentY = isLand ? 0 : imgH;
        const contentW = isLand ? W - imgW : W;
        const contentH = isLand ? H : H - imgH;
        const pad = 64;
        const innerX = contentX + pad;
        const innerY = contentY + pad;
        const innerW = contentW - pad * 2;

        const headerH = 48;
        if (assets.logo) r.drawContain(assets.logo, innerX, innerY, 160, headerH);
        const tagFont = { family: 'Roboto', weight: '700', size: 18 };
        const tagText = String(s.tag || '').toUpperCase();
        const tagPad = 24;
        const tagW = r.textWidth(tagText, tagFont) + tagPad * 2;
        const tagH = tagFont.size + 24;
        r.drawTag(tagText, tagFont, tagPad, 12, innerX + innerW - tagW, innerY + (headerH - tagH) / 2,
            { radii: 4, bg: BRAND.white, fg: pAccentText(BRAND.white, BRAND.red) });

        const footerH = s.showFooter ? 80 : 0;
        const footerY = contentY + contentH - pad - pSafeB() - footerH;
        // 44, not 24: with the real Oswald the vertically-centred headline landed 25px under the logo on landscape (the
        // render check wants 34). Found when the render suite started loading Studio's real fonts (Dec 2026 audit).
        const titleTop = innerY + headerH + 44;
        const titleBoxH = footerY - titleTop - 24;

        const ceilingBase = isLand ? 65 : (s.format === 'portrait' ? 95 : 80);
        const ceiling = ceilingBase * s.userScale * 1.4;
        const fit = r.fitFontSize(String(s.title || '').toUpperCase(),
            { family: 'Oswald', weight: '700' }, innerW, titleBoxH, 1.1,
            { max: ceiling, min: 22 });
        const titleY = titleTop + (titleBoxH - fit.totalH) / 2;
        r.drawLines(fit.lines.map(l => l.toUpperCase()),
            { family: 'Oswald', weight: '700', size: fit.size }, innerX, titleY, innerW,
            { align: 'left', color: pInk(BRAND.red), lineHeight: 1.1 });

        if (s.showFooter) {
            r.strokeLine(innerX, footerY, innerX + innerW, footerY, 'pRgba(pInk(BRAND.red), 0.25)', 1);
            r.drawIconPath(ICON.book, innerX, footerY + 24, 26, pInk(BRAND.red), 2.2);
            r.drawLines([BRAND.cta.toUpperCase()], { family: 'Oswald', weight: '700', size: 22 }, innerX + 40, footerY + 22, 240, { color: pInk(BRAND.red) });
            const urlText = BRAND.url;
            const urlFont = { family: 'Roboto', weight: '700', size: 18 };
            const urlW = r.textWidth(urlText, urlFont);
            r.drawIconPath(ICON.globe, innerX + innerW - urlW - 36, footerY + 24, 26, pInk(BRAND.red), 2.5);
            r.drawLines([urlText], urlFont, innerX + innerW - urlW, footerY + 26, urlW, { color: pInk(BRAND.red) });
        }
        return { x: imgX, y: imgY, w: imgW, h: imgH, radii };   // the photo box (the Festive look wraps it)
    },

    // ----- STANDARD: CINEMATIC -----
    cinematic(r, s, assets) {
        const W = r.w, H = r.h;
        r.fillBg(BRAND.black);
        if (assets.featured) r.drawCover(assets.featured, 0, 0, W, H, s.focalX, s.focalY, 0, 0.9);
        r.linearGradient(0, 0, W, H, [
            [0, 'rgba(10,44,61,0.2)'],
            [0.5, 'rgba(10,44,61,0.8)'],
            [1, 'rgba(10,44,61,1)']
        ], 'bottom');

        const pad = 64;
        const tagFont = { family: 'Roboto', weight: '700', size: 18 };
        r.drawTag(String(s.tag || '').toUpperCase(), tagFont, 24, 12, pad, pad,
            { radii: 4, bg: BRAND.red, fg: pInk(BRAND.red), borderColor: 'rgba(255,255,255,0.2)', borderWidth: 1 });
        if (assets.logo) r.drawContain(assets.logo, W - pad - 200, pad, 200, 48);

        const footerH = s.showFooter ? 80 : 0;
        const titleBoxY = pad + 96;
        const titleBoxH = H - titleBoxY - footerH - pad - 24;
        const ceiling = (s.format === 'portrait' ? 95 : (s.format === 'square' ? 80 : 65)) * s.userScale * 1.4;
        const fit = r.fitFontSize(String(s.title || '').toUpperCase(),
            { family: 'Oswald', weight: '700' }, W - pad * 2, titleBoxH, 1.05,
            { max: ceiling, min: 24 });
        const titleY = titleBoxY + titleBoxH - fit.totalH;
        r.drawLines(fit.lines.map(l => l.toUpperCase()),
            { family: 'Oswald', weight: '700', size: fit.size }, pad, titleY, W - pad * 2,
            { align: 'left', color: BRAND.white, lineHeight: 1.05,
              shadow: { color: 'rgba(0,0,0,0.6)', blur: 20, x: 0, y: 4 } });

        if (s.showFooter) {
            const footerY = H - pad - pSafeB() - footerH + 24;
            r.strokeLine(pad, footerY, W - pad, footerY, 'rgba(255,255,255,0.25)', 1);
            r.drawIconPath(ICON.book, pad, footerY + 24, 26, BRAND.white, 2.2);
            r.drawLines([BRAND.cta.toUpperCase()], { family: 'Oswald', weight: '700', size: 22 }, pad + 40, footerY + 22, 240, { color: BRAND.white });
            const urlText = BRAND.url;
            const urlFont = { family: 'Roboto', weight: '700', size: 18 };
            const urlW = r.textWidth(urlText, urlFont);
            r.drawIconPath(ICON.globe, W - pad - urlW - 36, footerY + 24, 26, BRAND.white, 2.5);
            r.drawLines([urlText], urlFont, W - pad - urlW, footerY + 26, urlW, { color: BRAND.white });
        }
    },

    // ----- STANDARD: MODERN -----
    modern(r, s, assets) {
        const W = r.w, H = r.h;
        const isLand = s.format === 'landscape';
        r.fillBg(BRAND.navy);
        r.radialGlow(W * 1.05, H * 0.05, 800, 'rgba(156,28,31,0.40)', 'rgba(156,28,31,0)');

        const pad = 48;
        const gap = 32;
        let imgX, imgY, imgW, imgH, txtX, txtY, txtW, txtH;
        if (isLand) {
            imgX = pad; imgY = pad; imgW = W * 0.4 - gap; imgH = H - pad * 2;
            txtX = imgX + imgW + gap; txtY = pad; txtW = W - txtX - pad; txtH = H - pad * 2;
        } else {
            imgX = pad; imgY = pad; imgW = W - pad * 2; imgH = H * 0.45;
            txtX = pad; txtY = imgY + imgH + gap; txtW = W - pad * 2; txtH = H - txtY - pad;
        }
        r.fillRoundRect(imgX, imgY, imgW, imgH, 16, '#1e293b');
        if (assets.featured) r.drawCover(assets.featured, imgX, imgY, imgW, imgH, s.focalX, s.focalY, 16);

        r.fillRoundRect(txtX, txtY, txtW, txtH, 16, BRAND.white);
        const ipad = 48;
        const innerX = txtX + ipad;
        const innerY = txtY + ipad;
        const innerW = txtW - ipad * 2;
        const innerH = txtH - ipad * 2;

        const headerH = 40;
        if (assets.logo) r.drawContain(assets.logo, innerX, innerY, 140, headerH,
            { filter: 'grayscale(1) brightness(0)', alpha: 0.8 });
        const tagFont = { family: 'Roboto', weight: '700', size: 16 };
        const tagText = String(s.tag || '').toUpperCase();
        const tagPad = 24;
        const tagW = r.textWidth(tagText, tagFont) + tagPad * 2;
        const tagH = tagFont.size + 24;
        r.drawTag(tagText, tagFont, tagPad, 12, innerX + innerW - tagW, innerY + (headerH - tagH) / 2,
            { radii: 4, bg: BRAND.red, fg: pInk(BRAND.red) });

        const footerH = s.showFooter ? 70 : 0;
        // 44, not 24: the headline was landing ~29px under the mark, which reads as touching it.
        const headGap = 44;
        const titleTop = innerY + headerH + headGap;
        const titleBoxH = innerH - headerH - headGap - footerH - 24;
        const ceilingBase = isLand ? 65 : (s.format === 'portrait' ? 95 : 80);
        const ceiling = ceilingBase * s.userScale * 1.4;
        const fit = r.fitFontSize(String(s.title || '').toUpperCase(),
            { family: 'Oswald', weight: '700' }, innerW, titleBoxH, 1.1,
            { max: ceiling, min: 22 });
        const titleY = titleTop + (titleBoxH - fit.totalH) / 2;
        r.drawLines(fit.lines.map(l => l.toUpperCase()),
            { family: 'Oswald', weight: '700', size: fit.size }, innerX, titleY, innerW,
            { align: 'left', color: BRAND.navy, lineHeight: 1.1 });

        if (s.showFooter) {
            const footerY = innerY + innerH - footerH + 16;
            r.strokeLine(innerX, footerY, innerX + innerW, footerY, '#e2e8f0', 1);
            r.drawIconPath(ICON.book, innerX, footerY + 22, 24, BRAND.navy, 2.2);
            r.drawLines([BRAND.cta.toUpperCase()], { family: 'Oswald', weight: '700', size: 20 }, innerX + 36, footerY + 20, 240, { color: BRAND.navy });
            const urlText = BRAND.url;
            const urlFont = { family: 'Roboto', weight: '700', size: 16 };
            const urlW = r.textWidth(urlText, urlFont);
            r.drawIconPath(ICON.globe, innerX + innerW - urlW - 34, footerY + 22, 24, BRAND.navy, 2.5);
            r.drawLines([urlText], urlFont, innerX + innerW - urlW, footerY + 22, urlW, { color: BRAND.navy });
        }
    },

    // ----- CAROUSEL: COVER (slide 0) -----
    // ----- STANDARD: EDITORIAL (clean magazine, off-white) -----
    editorial(r, s, assets) {
        const W = r.w, H = r.h;
        const isLand = s.format === 'landscape';
        r.fillBg('#fcf7f8');
        const pad = Math.round(W * 0.075);
        const innerX = pad, innerW = W - pad * 2;
        const tagFont = { family: 'Roboto', weight: '700', size: Math.round(W * 0.0175) };
        const tag = r.drawTag(String(s.tag || '').toUpperCase(), tagFont, 22, 12, innerX, pad, { radii: 4, bg: BRAND.red, fg: pInk(BRAND.red) });
        if (assets.logo) r.drawContain(assets.logo, innerX + innerW - 150, pad + 2, 150, 42, { filter: 'grayscale(1) brightness(0)', alpha: 0.82 });
        const imgY = pad + Math.max(tag.height, 48) + 28;
        const footerH = s.showFooter ? 64 : 0;
        // Reserve room for the HEADLINE before sizing the image. A fixed 50% image band is fine on
        // a 1080-tall canvas but on landscape (628) it left a NEGATIVE title box, so fitFontSize
        // collapsed the headline to its 22px floor and ran it into the footer. The image now yields
        // whatever the headline needs, down to a 22%-of-canvas floor of its own.
        const minTitle = Math.round(H * (isLand ? 0.30 : 0.24));
        const roomForImg = H - imgY - 44 - minTitle - pad - footerH - 12;
        const imgH = Math.max(Math.round(H * 0.22), Math.min(Math.round(H * (isLand ? 0.5 : 0.40)), roomForImg));
        r.fillRoundRect(innerX, imgY, innerW, imgH, 20, '#1e293b');
        if (assets.featured) r.drawCover(assets.featured, innerX, imgY, innerW, imgH, s.focalX, s.focalY, 20);
        r.rect(innerX, imgY + imgH + 22, Math.round(innerW * 0.16), 6, BRAND.red);
        const titleTop = imgY + imgH + 44;
        const titleBoxH = Math.max(40, H - titleTop - pad - footerH - 12);
        const ceiling = (s.format === 'portrait' ? 86 : (s.format === 'square' ? 74 : 60)) * s.userScale * 1.4;
        const fit = r.fitFontSize(String(s.title || '').toUpperCase(), { family: 'Oswald', weight: '700' }, innerW, titleBoxH, 1.08, { max: ceiling, min: 22 });
        r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, innerX, titleTop, innerW, { align: 'left', color: BRAND.navy, lineHeight: 1.08 });
        if (s.showFooter) {
            const fy = H - pad - pSafeB() - footerH + 26;
            r.strokeLine(innerX, fy, innerX + innerW, fy, 'rgba(10,44,61,0.15)', 1);
            const urlFont = { family: 'Roboto', weight: '700', size: Math.round(W * 0.0175) };
            const urlW = r.textWidth(BRAND.url, urlFont);
            r.drawIconPath(ICON.globe, innerX + innerW - urlW - 34, fy + 26, 22, BRAND.red, 2.5);
            r.drawLines([BRAND.url], urlFont, innerX + innerW - urlW, fy + 28, urlW, { color: BRAND.navy });
            r.drawIconPath(ICON.book, innerX, fy + 24, 22, BRAND.red, 2.2);
            r.drawLines([BRAND.cta.toUpperCase()], { family: 'Oswald', weight: '700', size: Math.round(W * 0.02) }, innerX + 34, fy + 24, innerW - 34, { align: 'left', color: BRAND.red });
        }
    },

    // ----- STANDARD: SPOTLIGHT (headline first, photo bleeds off the corner) -----
    // Exists because the white Editorial post — photo in a frame on top, headline underneath —
    // had become most of the feed, and a feed of one silhouette reads as repetitive however good
    // each post is. This one flips the order: headline leads on warm paper, the photo anchors the
    // bottom and bleeds off the right and bottom edges, and a round arrow button sits on the photo's
    // edge as the "read it" affordance. Side by side with Editorial the grid visibly changes shape.
    // Landscape turns it 90 degrees: text left, photo bleeding off the right.
    spotlight(r, s, assets) {
        const W = r.w, H = r.h;
        const isLand = s.format === 'landscape';
        const paper = '#f4eee3';
        // Never assume the brand's navy is dark: ink comes from real luminance (see pIsLight).
        const ink = pIsLight(BRAND.navy) ? '#14171f' : BRAND.navy;
        const onRed = pIsLight(BRAND.red) ? ink : '#ffffff';
        r.fillBg(paper);
        const pad = Math.round(W * (isLand ? 0.05 : 0.075));
        const top = pad + (s.format === 'story' ? 110 : 0);   // clear of Instagram's story chrome
        const base = Math.min(W, 1080);
        const tagSize = Math.round(base * 0.0175);
        const tagFont = { family: 'Roboto', weight: '700', size: tagSize };
        const tagText = String(s.tag || '').toUpperCase();
        const tagW = r.textWidth(tagText, tagFont) + 44;
        const tagH = tagSize + 24;
        const d = Math.round(base * (isLand ? 0.115 : 0.125));   // arrow button diameter
        const footerH = s.showFooter ? 64 : 0;
        const urlFont = { family: 'Roboto', weight: '700', size: Math.round(base * 0.0175) };
        const ctaFont = { family: 'Oswald', weight: '700', size: Math.round(base * 0.02) };
        const bottomY = H - pad - pSafeB();
        // A headline size the longest WORD fits at. fitFontSize will happily pick a size that only
        // fits the box by breaking a word mid-letter (RETRENCHMEN / T) when the canvas is tall, as a
        // story is — so the ceiling is capped by the widest word before it ever sees the box.
        const wordCap = (text, w, ceil) => {
            let widest = 1;
            String(text).split(/\s+/).forEach(wd => { widest = Math.max(widest, r.textWidth(wd, { family: 'Oswald', weight: '700', size: 100 })); });
            return Math.max(24, Math.min(ceil, Math.floor(100 * w * 0.95 / widest)));   // fitFontSize wraps at 97% of the box, so stay inside that
        };

        // The photo (or a navy block standing in for it).
        const photo = (x, y, w, h, radii) => {
            r.fillRoundRect(x, y, w, h, radii, BRAND.navy);
            if (assets.featured) r.drawCover(assets.featured, x, y, w, h, s.focalX, s.focalY, radii);
        };
        const arrow = (cx, cy) => {
            r.fillRoundRect(cx - d / 2 - 9, cy - d / 2 - 9, d + 18, d + 18, (d + 18) / 2, paper);   // ring separates it from the photo
            r.fillRoundRect(cx - d / 2, cy - d / 2, d, d, d / 2, BRAND.red);
            r.drawIconPath(ICON.arrowRight, cx - d * 0.26, cy - d * 0.26, d * 0.52, onRed, 2.6);
        };

        if (!isLand) {
            // ---- vertical: header, headline, then the photo takes the rest of the canvas ----
            const innerX = pad, innerW = W - pad * 2;
            if (assets.logo) r.drawContain(assets.logo, innerX, top, 170, 46, { filter: 'grayscale(1) brightness(0)', alpha: 0.85 });
            r.drawTag(tagText, tagFont, 22, 12, innerX + innerW - tagW, top + (46 - tagH) / 2, { radii: 4, bg: BRAND.red, fg: onRed });
            const titleTop = top + 46 + Math.round(H * 0.035);
            const minPhotoH = Math.round(H * (s.format === 'story' ? 0.40 : 0.36));
            const gap = 28;
            const boxH = Math.max(80, (H - minPhotoH) - titleTop - d / 2 - gap);
            const ceiling = (s.format === 'portrait' ? 96 : (s.format === 'square' ? 84 : 100)) * s.userScale * 1.4;
            const fit = r.fitFontSize(String(s.title || '').toUpperCase(), { family: 'Oswald', weight: '700' }, innerW, boxH, 1.04, { max: wordCap(String(s.title || '').toUpperCase(), innerW, ceiling), min: 24 });
            // The photo starts under the headline, so a short headline earns a taller photo; it
            // never climbs above 38% of the canvas or the headline floats in dead paper.
            const photoTop = Math.max(Math.round(H * 0.38), Math.round(titleTop + fit.totalH + gap + d / 2));
            const slack = photoTop - d / 2 - gap - (titleTop + fit.totalH);
            r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, innerX, titleTop + Math.max(0, slack / 2), innerW, { align: 'left', color: ink, lineHeight: 1.04 });
            photo(pad, photoTop, W - pad, H - photoTop, { tl: 48, tr: 0, br: 0, bl: 0 });
            if (s.showFooter) {
                const scrimH = Math.min(Math.round((H - photoTop) * 0.5), 300);
                r.linearGradient(pad, H - scrimH, W - pad, scrimH, [[0, 'rgba(8,20,30,0)'], [1, 'rgba(8,20,30,0.78)']], 'bottom');
                const fy = bottomY - 30;
                r.drawIconPath(ICON.book, innerX + 24, fy - 2, 26, '#ffffff', 2.2);
                r.drawLines([BRAND.cta.toUpperCase()], ctaFont, innerX + 24 + 38, fy - 2, innerW, { align: 'left', color: '#ffffff' });
                const urlW = r.textWidth(BRAND.url, urlFont);
                r.drawIconPath(ICON.globe, innerX + innerW - urlW - 34, fy - 1, 24, '#ffffff', 2.5);
                r.drawLines([BRAND.url], urlFont, innerX + innerW - urlW, fy + 1, urlW, { color: '#ffffff' });
            }
            arrow(W - pad - d / 2, photoTop);
        } else {
            // ---- landscape: text column left, photo bleeding off the right ----
            const photoX = Math.round(W * 0.52);
            photo(photoX, 0, W - photoX, H, { tl: 56, tr: 0, br: 0, bl: 56 });
            const innerX = pad, innerW = photoX - pad * 2 + 10;
            if (assets.logo) r.drawContain(assets.logo, innerX, pad - 4, 150, 40, { filter: 'grayscale(1) brightness(0)', alpha: 0.85 });
            r.drawTag(tagText, tagFont, 22, 12, innerX, pad + 46, { radii: 4, bg: BRAND.red, fg: onRed });
            const titleTop = pad + 46 + tagH + 22;
            const footBlock = s.showFooter ? 84 : 0;
            const boxH = Math.max(60, bottomY - footBlock - titleTop - 14);
            const fit = r.fitFontSize(String(s.title || '').toUpperCase(), { family: 'Oswald', weight: '700' }, innerW, boxH, 1.04, { max: wordCap(String(s.title || '').toUpperCase(), innerW, 70 * s.userScale * 1.4), min: 22 });
            r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, innerX, titleTop + Math.max(0, (boxH - fit.totalH) / 2), innerW, { align: 'left', color: ink, lineHeight: 1.04 });
            if (s.showFooter) {
                const fy = bottomY - 56;
                r.drawIconPath(ICON.book, innerX, fy, 24, BRAND.red, 2.2);
                r.drawLines([BRAND.cta.toUpperCase()], ctaFont, innerX + 34, fy + 1, innerW, { align: 'left', color: BRAND.red });
                r.drawLines([BRAND.url], urlFont, innerX, fy + 34, innerW, { align: 'left', color: ink });
            }
            arrow(photoX, H - pad - d / 2);
        }
    },

    // ----- STANDARD: ARCH (centred, shaped) -----
    // Exists because every other Creative look is left-aligned with a rectangular photo, so even
    // with seven themes the grid reads as one family of straight lines. This one is the odd shape out:
    // everything sits on the centre axis, and the photo is an arch window (semicircle top, flat base)
    // with a thin arch outline standing off it like a doorway. The tag straddles the base of the arch
    // and the headline is centred underneath. Ground is a cool tint of the brand's own navy, so the
    // feed also gets a colour that is neither warm paper (Spotlight) nor pink-white (Editorial) nor
    // a dark navy (the rest). Landscape gives up the symmetry (it is wider than it is tall): text
    // column left, the arch rising on the right and bleeding off the bottom edge.
    // No photo uploaded falls back to a solid navy arch rather than a hole.
    arch(r, s, assets) {
        const W = r.w, H = r.h, ctx = r.ctx;
        const isLand = s.format === 'landscape';
        // Never assume the brand's colours are dark/saturated: everything that has to be read comes from
        // real luminance (see pIsLight), so a light secondary (Serv) or a yellow primary still works.
        const ink = pIsLight(BRAND.navy) ? '#14171f' : BRAND.navy;
        const onRed = pIsLight(BRAND.red) ? ink : '#ffffff';
        const accent = pIsLight(BRAND.red) ? ink : BRAND.red;      // the outline and small rules
        const ground = shadeHex(BRAND.navy, 0.9);
        r.fillBg(ground);
        const base = Math.min(W, 1080);
        const pad = Math.round(W * (isLand ? 0.05 : 0.075));
        const top = pad + (s.format === 'story' ? 110 : 0);   // clear of Instagram's story chrome
        const tagSize = Math.round(base * 0.0175);
        const tagFont = { family: 'Roboto', weight: '700', size: tagSize };
        const tagText = String(s.tag || '').toUpperCase();
        const tagW = r.textWidth(tagText, tagFont) + 44;
        const tagH = tagSize + 24;
        const footerH = s.showFooter ? 64 : 0;
        const urlSize = Math.round(base * 0.0175), ctaSize = Math.round(base * 0.02);
        const bottomY = H - pad - pSafeB();
        const GAP = 22;                                        // how far the outline stands off the photo
        // Capped by the widest WORD so a tall canvas can't chop a long word mid-letter (see Spotlight).
        const wordCap = (text, w, ceil) => {
            let widest = 1;
            String(text).split(/\s+/).forEach(wd => { widest = Math.max(widest, r.textWidth(wd, { family: 'Oswald', weight: '700', size: 100 })); });
            return Math.max(24, Math.min(ceil, Math.floor(100 * w * 0.95 / widest)));   // fitFontSize wraps at 97% of the box
        };
        const archPath = (x, y, w, h) => {
            ctx.beginPath(); ctx.moveTo(x, y + h); ctx.lineTo(x, y + w / 2);
            ctx.arc(x + w / 2, y + w / 2, w / 2, Math.PI, 0);
            ctx.lineTo(x + w, y + h); ctx.closePath();
        };
        const niche = (x, y, w, h) => {                       // a deeper tint of the ground, set into it like a recess (drawn first)
            ctx.save(); archPath(x - GAP, y - GAP, w + GAP * 2, h + GAP); ctx.fillStyle = shadeHex(BRAND.navy, 0.84); ctx.fill(); ctx.restore();
            r._tr('fill', { x: x - GAP, y: y - GAP, w: w + GAP * 2, h: h + GAP, color: shadeHex(BRAND.navy, 0.84) });
        };
        const photoArch = (x, y, w, h) => {
            ctx.save(); ctx.shadowColor = 'rgba(10,30,45,0.32)'; ctx.shadowBlur = 38; ctx.shadowOffsetY = 16;
            archPath(x, y, w, h); ctx.fillStyle = BRAND.navy; ctx.fill(); ctx.restore();
            ctx.save(); archPath(x, y, w, h); ctx.clip();
            if (assets.featured) r.drawCover(assets.featured, x, y, w, h, s.focalX, s.focalY, 0);
            ctx.restore();
            r._tr('fill', { x, y, w, h, color: BRAND.navy });
        };
        const ring = (x, y, w, h) => {                         // an arch outline standing GAP off the photo, open at the base
            ctx.save(); ctx.strokeStyle = accent; ctx.lineWidth = Math.max(4, Math.round(base * 0.0045));
            ctx.beginPath(); ctx.moveTo(x - GAP, y + h); ctx.lineTo(x - GAP, y + w / 2);
            ctx.arc(x + w / 2, y + w / 2, w / 2 + GAP, Math.PI, 0); ctx.lineTo(x + w + GAP, y + h); ctx.stroke(); ctx.restore();
        };
        const urlFont = { family: 'Roboto', weight: '700', size: urlSize };
        const ctaFont = { family: 'Oswald', weight: '700', size: ctaSize };

        if (!isLand) {
            // ---- vertical: logo, arch, tag on its base, headline, one footer line, all centred ----
            const cx = W / 2, innerW = W - pad * 2;
            if (assets.logo) r.drawContain(assets.logo, cx - 90, top, 180, 46, { filter: 'grayscale(1) brightness(0)', alpha: 0.85 });
            const archTop = top + 46 + Math.round(H * 0.04) + GAP;
            const minTitle = Math.round(H * 0.2);
            const room = bottomY - footerH - archTop - tagH / 2 - 44 - minTitle - 14;
            const archH = Math.max(Math.round(H * 0.24), Math.min(Math.round(H * 0.46), room));
            const aw = Math.min(Math.round(W * 0.62), Math.round(archH * 0.82));
            const ax = Math.round((W - aw) / 2);
            niche(ax, archTop, aw, archH);
            ring(ax, archTop, aw, archH);
            photoArch(ax, archTop, aw, archH);
            r.drawTag(tagText, tagFont, 22, 12, cx - tagW / 2, archTop + archH - tagH / 2, { radii: 4, bg: BRAND.red, fg: onRed });
            const titleTop = archTop + archH + Math.round(tagH / 2) + 40;
            const boxH = Math.max(80, bottomY - footerH - 24 - titleTop);
            const ceiling = (s.format === 'portrait' ? 88 : (s.format === 'square' ? 76 : 100)) * s.userScale * 1.4;
            const titleUp = String(s.title || '').toUpperCase();
            const fit = r.fitFontSize(titleUp, { family: 'Oswald', weight: '700' }, innerW, boxH, 1.04, { max: wordCap(titleUp, innerW, ceiling), min: 24 });
            r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, pad, titleTop + Math.max(0, (boxH - fit.totalH) / 2), innerW, { align: 'center', color: ink, lineHeight: 1.04 });
            if (s.showFooter) {
                // one centred line: [book] CTA   [globe] url, shrunk together if the pair is too wide
                const ctaT = BRAND.cta.toUpperCase();
                let k = 1;
                const widthAt = (kk) => r.textWidth(ctaT, { family: 'Oswald', weight: '700', size: Math.round(ctaSize * kk) }) + r.textWidth(BRAND.url, { family: 'Roboto', weight: '700', size: Math.round(urlSize * kk) }) + (34 + 34 + 48) * kk;
                while (k > 0.5 && widthAt(k) > innerW) k -= 0.05;
                const cF = { family: 'Oswald', weight: '700', size: Math.round(ctaSize * k) }, uF = { family: 'Roboto', weight: '700', size: Math.round(urlSize * k) };
                const cW = r.textWidth(ctaT, cF), uW = r.textWidth(BRAND.url, uF), ic = Math.round(26 * k), ig = Math.round(34 * k), gp = Math.round(48 * k);
                const x0 = Math.round((W - (cW + ig + gp + uW + ig)) / 2), fy = bottomY - 30;
                r.rect(cx - 24, fy - 30, 48, 4, accent);
                r.drawIconPath(ICON.book, x0, fy - 2, ic, accent, 2.2);
                r.drawLines([ctaT], cF, x0 + ig, fy - 2, cW + 4, { align: 'left', color: accent });
                const ux = x0 + ig + cW + gp;
                r.drawIconPath(ICON.globe, ux, fy - 1, ic - 2, ink, 2.5);
                r.drawLines([BRAND.url], uF, ux + ig, fy + 1, uW + 4, { align: 'left', color: ink });
            }
        } else {
            // ---- landscape: text column left, the arch rising on the right and bleeding off the bottom ----
            const aw = Math.round(W * 0.29), ax = W - pad - GAP - aw, archTop = pad + GAP;
            niche(ax, archTop, aw, H - archTop + 4);
            ring(ax, archTop, aw, H - archTop + 4);
            photoArch(ax, archTop, aw, H - archTop + 4);
            const innerX = pad, innerW = ax - GAP - pad * 1.4 - innerX;
            if (assets.logo) r.drawContain(assets.logo, innerX, pad - 4, 150, 40, { filter: 'grayscale(1) brightness(0)', alpha: 0.85 });
            r.drawTag(tagText, tagFont, 22, 12, innerX, pad + 46, { radii: 4, bg: BRAND.red, fg: onRed });
            const titleTop = pad + 46 + tagH + 22;
            const footBlock = s.showFooter ? 84 : 0;
            const boxH = Math.max(60, bottomY - footBlock - titleTop - 14);
            const titleUp = String(s.title || '').toUpperCase();
            const fit = r.fitFontSize(titleUp, { family: 'Oswald', weight: '700' }, innerW, boxH, 1.04, { max: wordCap(titleUp, innerW, 70 * s.userScale * 1.4), min: 22 });
            r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, innerX, titleTop + Math.max(0, (boxH - fit.totalH) / 2), innerW, { align: 'left', color: ink, lineHeight: 1.04 });
            if (s.showFooter) {
                const fy = bottomY - 56;
                r.drawIconPath(ICON.book, innerX, fy, 24, accent, 2.2);
                r.drawLines([BRAND.cta.toUpperCase()], ctaFont, innerX + 34, fy + 1, innerW, { align: 'left', color: accent });
                r.drawLines([BRAND.url], urlFont, innerX, fy + 34, innerW, { align: 'left', color: ink });
            }
        }
    },

    // ----- STANDARD: BOLD (typographic statement, brand red) -----
    bold(r, s, assets) {
        const W = r.w, H = r.h;
        r.fillBg(BRAND.red);
        r.radialGlow(W * -0.05, H * 1.05, 820, 'rgba(10,44,61,0.55)', 'rgba(10,44,61,0)');
        const pad = Math.round(W * 0.08);
        const innerX = pad, innerW = W - pad * 2;
        if (assets.logo) r.drawContain(assets.logo, innerX, pad, 160, 46);
        const tagFont = { family: 'Roboto', weight: '700', size: Math.round(W * 0.0175) };
        const tagText = String(s.tag || '').toUpperCase();
        const tagW = r.textWidth(tagText, tagFont) + 44;
        r.drawTag(tagText, tagFont, 22, 12, innerX + innerW - tagW, pad + 2, { radii: 4, bg: BRAND.white, fg: pAccentText(BRAND.white, BRAND.red) });
        const hasImg = !!assets.featured;
        const footerH = s.showFooter ? 58 : 0;
        const stripH = hasImg ? Math.round(H * 0.22) : 0;
        const stripY = H - pad - pSafeB() - footerH - stripH;
        if (hasImg) {
            r.fillRoundRect(innerX, stripY, innerW, stripH, 16, '#1e293b');
            r.drawCover(assets.featured, innerX, stripY, innerW, stripH, s.focalX, s.focalY, 16);
        }
        const titleTop = pad + 116;
        const titleBoxH = (hasImg ? stripY - 28 : (H - pad - pSafeB() - footerH)) - titleTop;
        const ceiling = (s.format === 'portrait' ? 128 : (s.format === 'square' ? 104 : 84)) * s.userScale * 1.4;
        const fit = r.fitFontSize(String(s.title || '').toUpperCase(), { family: 'Oswald', weight: '700' }, innerW, titleBoxH, 1.02, { max: ceiling, min: 28 });
        const titleY = titleTop + Math.max(0, (titleBoxH - fit.totalH) / 2);
        r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, innerX, titleY, innerW, { align: 'left', color: pInk(BRAND.red), lineHeight: 1.02 });
        if (s.showFooter) {
            const fy = H - pad - pSafeB() - footerH + 22;
            r.drawIconPath(ICON.globe, innerX, fy + 24, 22, pInk(BRAND.red), 2.5);
            r.drawLines([BRAND.url], { family: 'Roboto', weight: '700', size: Math.round(W * 0.0175) }, innerX + 34, fy + 26, 600, { color: pInk(BRAND.red) });
        }
    },

    carouselCover(r, s, assets) {
        const W = r.w, H = r.h;
        r.fillBg(BRAND.navy);
        r.radialGlow(W + 100, -100, 900, 'rgba(156,28,31,0.40)', 'rgba(156,28,31,0)');

        const pad = 80;
        const innerW = W - pad * 2;
        const headerH = 64;
        if (assets.logo) r.drawContain(assets.logo, pad, pad, 220, headerH);
        const tagFont = { family: 'Roboto', weight: '700', size: 22 };
        const tagText = String(s.tag || '').toUpperCase();
        const tagPad = 26;
        const tagW = r.textWidth(tagText, tagFont) + tagPad * 2;
        const tagH = tagFont.size + 26;
        r.drawTag(tagText, tagFont, tagPad, 13, W - pad - tagW, pad + (headerH - tagH) / 2,
            { radii: 4, bg: BRAND.red, fg: pInk(BRAND.red), borderColor: 'rgba(255,255,255,0.15)', borderWidth: 1 });

        const footerH = s.showFooter ? 90 : 0;
        const footerY = H - pad - pSafeB() - footerH;
        const titleTop = pad + headerH + 50;
        const titleBoxH = footerY - titleTop - 50;

        const ceiling = 110 * s.userScale * 1.4;
        const fit = r.fitFontSize(String(s.title || '').toUpperCase(),
            { family: 'Oswald', weight: '700' }, innerW, titleBoxH, 1.05,
            { max: ceiling, min: 28 });
        const titleY = titleTop + (titleBoxH - fit.totalH) / 2;
        r.drawLines(fit.lines.map(l => l.toUpperCase()),
            { family: 'Oswald', weight: '700', size: fit.size }, pad, titleY, innerW,
            { align: 'left', color: BRAND.white, lineHeight: 1.05,
              shadow: { color: 'rgba(0,0,0,0.4)', blur: 14, x: 0, y: 4 } });

        if (s.showFooter) {
            r.rect(pad, footerY, innerW, 4, BRAND.red);
            const circleR = 28;
            const cx = pad + circleR;
            const cy = footerY + 28 + circleR;
            r.fillRoundRect(cx - circleR, cy - circleR, circleR * 2, circleR * 2, circleR, BRAND.white);
            r.drawIconPath(ICON.arrowRight, cx - 18, cy - 18, 36, BRAND.red, 3);
            r.drawLines(['SWIPE TO READ'], { family: 'Oswald', weight: '700', size: 26 }, pad + circleR * 2 + 24, cy - 18, 400, { color: BRAND.white });
        }
    },

    // ----- CAROUSEL: BODY (slides 1-4) -----
    carouselBody(r, s, assets, slideIdx) {
        const W = r.w, H = r.h;
        r.fillBg(BRAND.white);
        r.rect(0, 0, 16, H, BRAND.red);

        const pad = 80;
        const innerX = 16 + pad;
        const innerW = W - innerX - pad;

        // Slide counter at 50% opacity
        const counterText = '0' + slideIdx + ' / 05';
        const counterFont = { family: 'Oswald', weight: '700', size: 44 };
        r.ctx.save();
        r.ctx.globalAlpha = 0.5;
        r.drawLines([counterText], counterFont, innerX, pad, 400, { color: BRAND.red });
        r.ctx.restore();

        const footerH = s.showFooter ? 60 : 0;
        const footerY = H - pad - pSafeB() - footerH;
        const titleTop = pad + counterFont.size * 1.2 + 40;
        const titleBoxH = footerY - titleTop - 40;

        const ceiling = 80 * s.userScale * 1.4;
        const fit = r.fitFontSize(String(s.title || '').toUpperCase(),
            { family: 'Oswald', weight: '700' }, innerW, titleBoxH, 1.1,
            { max: ceiling, min: 22 });
        const titleY = titleTop + (titleBoxH - fit.totalH) / 2;
        r.drawLines(fit.lines.map(l => l.toUpperCase()),
            { family: 'Oswald', weight: '700', size: fit.size }, innerX, titleY, innerW,
            { align: 'left', color: BRAND.navy, lineHeight: 1.1 });

        if (s.showFooter) {
            r.strokeLine(innerX, footerY, W - pad, footerY, '#e2e8f0', 2);
            if (assets.logo) r.drawContain(assets.logo, innerX, footerY + 16, 140, 40,
                { filter: 'grayscale(1) brightness(0)', alpha: 0.5 });
            const swipeText = 'SWIPE →';
            const swipeFont = { family: 'Roboto', weight: '700', size: 20 };
            const swipeW = r.textWidth(swipeText, swipeFont);
            r.drawLines([swipeText], swipeFont, W - pad - swipeW, footerY + 24, swipeW, { color: '#94a3b8' });
        }
    },

    // ----- CAROUSEL: CTA (slide 5) -----
    carouselCta(r, s, assets) {
        const W = r.w, H = r.h;
        r.fillBg(BRAND.red);

        const pad = 80;
        const logoH = 96;
        const ctaH = s.showFooter ? 100 : 0;
        const titleSpace = H - pad * 2 - logoH - 48 - ctaH - 48;
        const stackTotal = logoH + 48 + titleSpace + 48 + ctaH;
        let cursorY = (H - stackTotal) / 2;

        if (assets.logo) r.drawContain(assets.logo, (W - 280) / 2, cursorY, 280, logoH);
        cursorY += logoH + 48;

        const ceiling = 90 * s.userScale * 1.4;
        const fit = r.fitFontSize(String(s.title || '').toUpperCase(),
            { family: 'Oswald', weight: '700' }, W - pad * 2, titleSpace, 1.05,
            { max: ceiling, min: 26 });
        const titleY = cursorY + (titleSpace - fit.totalH) / 2;
        r.drawLines(fit.lines.map(l => l.toUpperCase()),
            { family: 'Oswald', weight: '700', size: fit.size }, pad, titleY, W - pad * 2,
            { align: 'center', color: pInk(BRAND.red), lineHeight: 1.05,
              shadow: { color: 'rgba(0,0,0,0.3)', blur: 16, x: 0, y: 4 } });
        cursorY += titleSpace + 48;

        if (s.showFooter) {
            const ctaText = BRAND.cta.toUpperCase();
            const ctaFont = { family: 'Oswald', weight: '700', size: 40 };
            const ctaPad = 60;
            const ctaW = r.textWidth(ctaText, ctaFont) + ctaPad * 2;
            const ctaCardX = (W - ctaW) / 2;
            r.ctx.save();
            r.setShadow('rgba(0,0,0,0.3)', 24, 0, 12);
            r.fillRoundRect(ctaCardX, cursorY, ctaW, ctaH, 12, BRAND.white);
            r.ctx.restore();
            const textY = cursorY + (ctaH - ctaFont.size) / 2 + 2;
            r.drawLines([ctaText], ctaFont, ctaCardX, textY, ctaW, { align: 'center', color: BRAND.navy });
        }
    },

    // ----- POLL -----
    poll(r, s, assets) {
        const W = r.w, H = r.h;
        r.linearGradient(0, 0, W, H, [[0, BRAND.navy], [1, '#111827']], 'br');

        const pad = 64;
        const cardX = pad, cardY = pad;
        const cardW = W - pad * 2, cardH = H - pad * 2;
        r.ctx.save();
        r.setShadow('rgba(0,0,0,0.4)', 30, 0, 12);
        r.fillRoundRect(cardX, cardY, cardW, cardH, 40, '#1e293b');
        r.ctx.restore();
        r.ctx.save();
        r.roundRectPath(cardX, cardY, cardW, cardH, 40);
        r.ctx.strokeStyle = '#475569';
        r.ctx.lineWidth = 1;
        r.ctx.stroke();
        r.ctx.restore();

        const ipad = 64;
        const innerX = cardX + ipad;
        const innerW = cardW - ipad * 2;
        let cursorY = cardY + ipad;

        const tagFont = { family: 'Roboto', weight: '700', size: 18 };
        const tagText = String(s.tag || '').toUpperCase();
        const tagPad = 28;
        const tagW = r.textWidth(tagText, tagFont) + tagPad * 2;
        const tagH = tagFont.size + 28;
        r.drawTag(tagText, tagFont, tagPad, 14, cardX + (cardW - tagW) / 2, cursorY,
            { radii: tagH / 2, bg: BRAND.red, fg: pInk(BRAND.red), borderColor: 'rgba(255,255,255,0.2)', borderWidth: 1 });
        cursorY += tagH + 36;

        const titleBoxH = 280;
        const ceiling = 64 * s.userScale * 1.4;
        const fit = r.fitFontSize(String(s.title || '').toUpperCase(),
            { family: 'Oswald', weight: '700' }, innerW, titleBoxH, 1.15,
            { max: ceiling, min: 24 });
        r.drawLines(fit.lines.map(l => l.toUpperCase()),
            { family: 'Oswald', weight: '700', size: fit.size }, innerX, cursorY, innerW,
            { align: 'center', color: BRAND.white, lineHeight: 1.15,
              shadow: { color: 'rgba(0,0,0,0.5)', blur: 10, x: 0, y: 4 } });
        cursorY += fit.totalH + 48;

        const opts = (s.pollOpts || []).filter(x => x && String(x).trim());
        const optH = 80, optGap = 20;
        for (let i = 0; i < opts.length; i++) {
            const oy = cursorY + i * (optH + optGap);
            r.ctx.save();
            r.setShadow('rgba(0,0,0,0.15)', 8, 0, 4);
            r.fillRoundRect(innerX, oy, innerW, optH, 14, BRAND.white);
            r.ctx.restore();
            const optFont = { family: 'Roboto', weight: '700', size: 28 };
            r.drawLines([opts[i]], optFont, innerX + 32, oy + (optH - optFont.size) / 2, innerW - 96, { color: BRAND.navy });
            const circleR = 16;
            const cxC = innerX + innerW - 32 - circleR;
            const cyC = oy + optH / 2;
            r.ctx.save();
            r.ctx.strokeStyle = '#cbd5e1';
            r.ctx.lineWidth = 3;
            r.ctx.beginPath();
            r.ctx.arc(cxC, cyC, circleR, 0, Math.PI * 2);
            r.ctx.stroke();
            r.ctx.restore();
        }
    },

    // ----- WHATSAPP -----
    whatsapp(r, s, assets) {
        const W = r.w, H = r.h;
        r.fillBg(BRAND.navy);
        if (assets.featured) r.drawCover(assets.featured, 0, 0, W, H, s.focalX, s.focalY, 0, 0.35);
        r.linearGradient(0, 0, W, H, [
            [0, 'rgba(10,44,61,0.4)'],
            [1, 'rgba(10,44,61,0.95)']
        ], 'bottom');

        const pad = 64;
        const tagFont = { family: 'Roboto', weight: '700', size: 26 };
        const tagText = String(s.tag || '').toUpperCase();
        const tagPad = 30;
        const tagW = r.textWidth(tagText, tagFont) + tagPad * 2;
        const tagH = tagFont.size + 32;
        r.drawTag(tagText, tagFont, tagPad, 16, (W - tagW) / 2, pad + 40,
            { radii: tagH / 2, bg: BRAND.red, fg: pInk(BRAND.red), borderColor: 'rgba(255,255,255,0.2)', borderWidth: 1 });

        const titleBoxH = 700;
        const titleBoxY = (H - titleBoxH) / 2;
        const ceiling = 100 * s.userScale * 1.4;
        const fit = r.fitFontSize(String(s.title || '').toUpperCase(),
            { family: 'Oswald', weight: '700' }, W - pad * 2, titleBoxH, 1.1,
            { max: ceiling, min: 28 });
        const titleY = titleBoxY + (titleBoxH - fit.totalH) / 2;
        r.drawLines(fit.lines.map(l => l.toUpperCase()),
            { family: 'Oswald', weight: '700', size: fit.size }, pad, titleY, W - pad * 2,
            { align: 'center', color: BRAND.white, lineHeight: 1.1,
              shadow: { color: 'rgba(0,0,0,0.85)', blur: 16, x: 2, y: 4 } });

        if (s.showFooter && assets.logo) {
            r.ctx.save();
            r.ctx.globalAlpha = 0.9;
            r.drawContain(assets.logo, (W - 320) / 2, H - pad - pSafeB() - 110, 320, 70);
            r.ctx.restore();
        }
    },

    // ----- STAT SPOTLIGHT -----
    statSpotlight(r, s, assets) {
        const W = r.w, H = r.h;
        r.fillBg(BRAND.navy);
        r.radialGlow(W * 0.95, H * 0.08, Math.max(W, H) * 0.85, 'rgba(156,28,31,0.40)', 'rgba(156,28,31,0)');

        const pad = Math.round(W * 0.07);
        const innerW = W - pad * 2;

        const headerH = 56;
        if (assets.logo) r.drawContain(assets.logo, pad, pad, 180, headerH);
        const tagFont = { family: 'Roboto', weight: '700', size: Math.max(16, Math.round(W * 0.018)) };
        const tagText = String(s.tag || '').toUpperCase();
        if (tagText) {
            const tagPad = 24;
            const tagW = r.textWidth(tagText, tagFont) + tagPad * 2;
            const tagH = tagFont.size + 24;
            r.drawTag(tagText, tagFont, tagPad, 12, W - pad - tagW, pad + (headerH - tagH) / 2,
                { radii: 4, bg: BRAND.red, fg: pInk(BRAND.red), borderColor: 'rgba(255,255,255,0.15)', borderWidth: 1 });
        }

        const footerH = s.showFooter ? 80 : 0;
        const footerY = H - pad - pSafeB() - footerH;
        const blockTop = pad + headerH + 30;
        const blockBottom = footerY - 30;
        const blockH = blockBottom - blockTop;

        const statText = String(s.stat || '').trim() || '—';
        const ctxText = String(s.title || '').trim();

        const statBoxH = blockH * (ctxText ? 0.62 : 0.88);
        const statCeil = Math.min(W, H) * 0.42 * (s.userScale || 1) * 1.4;
        const statFit = r.fitFontSize(statText, { family: 'Oswald', weight: '700' }, innerW, statBoxH, 1.0, { max: statCeil, min: 40 });

        let ctxFit = { size: 0, lines: [], totalH: 0 };
        if (ctxText) {
            const ctxBoxH = blockH * 0.34;
            const ctxCeil = Math.min(W, H) * 0.055 * (s.userScale || 1) * 1.4;
            ctxFit = r.fitFontSize(ctxText, { family: 'Roboto', weight: '700' }, innerW, ctxBoxH, 1.2, { max: ctxCeil, min: 18 });
        }

        const gap = ctxText ? 28 : 0;
        const stackH = statFit.totalH + gap + ctxFit.totalH;
        let cy = blockTop + (blockH - stackH) / 2;

        r.drawLines(statFit.lines, { family: 'Oswald', weight: '700', size: statFit.size }, pad, cy, innerW,
            { align: 'center', color: BRAND.white, lineHeight: 1.0, shadow: { color: 'rgba(0,0,0,0.35)', blur: 18, x: 0, y: 6 } });
        cy += statFit.totalH + gap;
        if (ctxText) {
            r.drawLines(ctxFit.lines, { family: 'Roboto', weight: '700', size: ctxFit.size }, pad, cy, innerW,
                { align: 'center', color: 'rgba(255,255,255,0.92)', lineHeight: 1.2 });
        }

        if (s.showFooter) {
            r.rect(pad, footerY, innerW, 4, BRAND.red);
            r.drawIconPath(ICON.book, pad, footerY + 24, 26, BRAND.white, 2.2);
            r.drawLines([BRAND.cta.toUpperCase()], { family: 'Oswald', weight: '700', size: 22 }, pad + 40, footerY + 22, 260, { color: BRAND.white });
            const urlText = BRAND.url;
            const urlFont = { family: 'Roboto', weight: '700', size: 18 };
            const urlW = r.textWidth(urlText, urlFont);
            r.drawIconPath(ICON.globe, W - pad - urlW - 36, footerY + 24, 26, BRAND.white, 2.5);
            r.drawLines([urlText], urlFont, W - pad - urlW, footerY + 26, urlW, { color: BRAND.white });
        }
    },

    // ----- QUOTE / TESTIMONIAL -----
    quote(r, s, assets) {
        const W = r.w, H = r.h;
        r.fillBg(BRAND.navy);
        r.radialGlow(W * 0.05, H * 0.95, Math.max(W, H) * 0.75, 'rgba(156,28,31,0.35)', 'rgba(156,28,31,0)');

        const pad = Math.round(W * 0.08);
        const innerW = W - pad * 2;

        const headerH = 52;
        const tagFont = { family: 'Roboto', weight: '700', size: Math.max(16, Math.round(W * 0.018)) };
        const tagText = String(s.tag || '').toUpperCase();
        if (tagText) {
            const tagPad = 24;
            r.drawTag(tagText, tagFont, tagPad, 12, pad, pad, { radii: 4, bg: BRAND.red, fg: pInk(BRAND.red) });
        }
        if (assets.logo) r.drawContain(assets.logo, W - pad - 170, pad, 170, headerH);

        const qmFont = { family: 'Oswald', weight: '700', size: Math.round(W * 0.18) };
        r.drawLines(['\u201C'], qmFont, pad - Math.round(W * 0.012), pad + headerH, innerW,
            { align: 'left', color: BRAND.red, lineHeight: 1 });

        const footerH = s.showFooter ? 70 : 0;
        const footerY = H - pad - pSafeB() - footerH;

        const authorText = String(s.author || '').trim();
        const authorFont = { family: 'Roboto', weight: '700', size: Math.max(16, Math.round(W * 0.024)) };
        const authorBlockH = authorText ? authorFont.size + 28 : 0;

        const quoteTop = pad + headerH + Math.round(W * 0.15);
        const quoteBottom = footerY - authorBlockH - 16;
        const quoteBoxH = Math.max(60, quoteBottom - quoteTop);
        const quoteText = String(s.title || '').trim();
        const qCeil = Math.min(W, H) * 0.085 * (s.userScale || 1) * 1.4;
        const qFit = r.fitFontSize(quoteText, { family: 'Oswald', weight: '700' }, innerW, quoteBoxH, 1.18, { max: qCeil, min: 22 });
        const qy = quoteTop + (quoteBoxH - qFit.totalH) / 2;
        r.drawLines(qFit.lines, { family: 'Oswald', weight: '700', size: qFit.size }, pad, qy, innerW,
            { align: 'left', color: BRAND.white, lineHeight: 1.18 });

        if (authorText) {
            const ay = qy + qFit.totalH + 26;
            r.strokeLine(pad, ay + authorFont.size / 2, pad + 36, ay + authorFont.size / 2, BRAND.red, 3, 'round');
            r.drawLines([authorText], authorFont, pad + 50, ay, innerW - 50, { align: 'left', color: 'rgba(255,255,255,0.9)' });
        }

        if (s.showFooter) {
            r.strokeLine(pad, footerY, W - pad, footerY, 'rgba(255,255,255,0.2)', 1);
            const urlText = BRAND.url;
            const urlFont = { family: 'Roboto', weight: '700', size: 18 };
            const urlW = r.textWidth(urlText, urlFont);
            r.drawIconPath(ICON.globe, pad, footerY + 22, 24, BRAND.white, 2.5);
            r.drawLines([urlText], urlFont, pad + 34, footerY + 24, urlW, { color: BRAND.white });
        }
    },

    // ----- MEME (full-frame photo + classic white/black-outline top & bottom text) -----
    meme(r, s, assets) {
        const W = r.w, H = r.h;
        if (assets.featured) r.drawCover(assets.featured, 0, 0, W, H, s.focalX, s.focalY, 0, 1);
        else r.fillBg('#111111');
        const pad = Math.round(W * 0.05);
        const boxW = W - pad * 2;
        // Typography scale applies here too — meme was the ONE layout ignoring userScale, so the
        // slider appeared dead. The band grows with the text (capped at 38% per band so the top
        // and bottom can never collide) and the type ceiling scales with it.
        const us = Math.max(0.6, Math.min(1.4, s.userScale || 1));
        const boxH = Math.round(H * Math.max(0.14, Math.min(0.38, 0.26 * us)));
        const maxSize = Math.round(H * 0.13 * us);
        const fontBase = { family: 'Oswald', weight: '900' };
        const drawBand = (text, atBottom) => {
            if (!text || !text.trim()) return;
            const fit = r.fitFontSize(String(text).toUpperCase(), fontBase, boxW, boxH, 1.05, { max: maxSize, min: 24 });
            if (!fit.lines.length) return;
            // The renderer runs with textBaseline='top', so y is the TOP of the first line.
            // The old '+ size * 0.82' compensated for a baseline that isn't in play and pushed
            // the bottom band clean off the canvas — hence the cut-off last line.
            const y0 = atBottom ? (H - pad - pSafeB() - fit.totalH) : (pad + pSafeT());
            r.drawLines(fit.lines, { ...fontBase, size: fit.size }, pad, y0, boxW, {
                align: 'center', color: '#ffffff',
                stroke: '#000000', strokeWidth: Math.max(6, Math.round(fit.size * 0.14)),
                shadow: { color: 'rgba(0,0,0,0.5)', blur: 12, x: 0, y: 4 }, lineHeight: 1.05
            });
        };
        drawBand(s.memeTop, false);
        drawBand(s.memeBottom, true);
    }
};

// ============ F. SLIDE DISPATCHER ============
function renderSlide(state, slideIdx, assets, scale, trace) {
    let w, h;
    if (state.campaign === 'poll') { w = 1080; h = 1080; }
    else if (state.campaign === 'whatsapp') { w = 1080; h = 1350; }
    else {
        if (state.format === 'landscape') { w = 1200; h = 628; }
        else if (state.format === 'square') { w = 1080; h = 1080; }
        else if (state.format === 'story') { w = 1080; h = 1920; }   // IG/FB story, 9:16
        else { w = 1080; h = 1350; }
    }

    // Creative layouts read the Story safe-zone via pSafeB()/pSafeT(), which come from the module-level
    // PG — set only by premium renders. So after any premium Story render the stale 260 px bottom inset
    // stayed behind in this long-lived worker and pushed every later Creative footer up at ANY size,
    // while in a fresh worker (PG null) a Creative Story got none at all: the same post rendered
    // differently depending on what was exported before it. Setting the geometry here makes it a pure
    // function of the canvas: 0 at every size except 9:16, exactly as every premium design already does.
    pGeom(w, h);
    const r = new CanvasRenderer(w, h, scale);
    if (trace) r.trace = [];

    if (state.campaign === 'standard') {
        if (state.theme === 'cinematic')      Layouts.cinematic(r, state, assets);
        else if (state.theme === 'modern')    Layouts.modern(r, state, assets);
        else if (state.theme === 'editorial') Layouts.editorial(r, state, assets);
        else if (state.theme === 'bold')      Layouts.bold(r, state, assets);
        else if (state.theme === 'navy')      Layouts.navy(r, state, assets);
        else if (state.theme === 'spotlight') Layouts.spotlight(r, state, assets);
        else if (state.theme === 'arch')      Layouts.arch(r, state, assets);
        else if (state.theme === 'festive')   Layouts.festive(r, state, assets);
        else                                  Layouts.classic(r, state, assets);
    } else if (state.campaign === 'carousel') {
        const slideText = state.slides[slideIdx] || '';
        const slideState = { ...state, title: slideText };
        if (slideIdx === 0)      Layouts.carouselCover(r, slideState, assets);
        else if (slideIdx === 5) Layouts.carouselCta(r, slideState, assets);
        else                     Layouts.carouselBody(r, slideState, assets, slideIdx);
    } else if (state.campaign === 'poll') {
        Layouts.poll(r, state, assets);
    } else if (state.campaign === 'whatsapp') {
        Layouts.whatsapp(r, state, assets);
    } else if (state.campaign === 'stat') {
        Layouts.statSpotlight(r, state, assets);
    } else if (state.campaign === 'quote') {
        Layouts.quote(r, state, assets);
    } else if (state.campaign === 'meme') {
        Layouts.meme(r, state, assets);
    }

    return r;
}

// ============ F2. THE FESTIVE SEASON: one layer on top of every design ============
// Christmas 2026 (mockups Joel approved: review/christmas-2026/). Studio sends `festive: { tag }` on every
// render while the season is on (volt-auth.js voltFestive: the dates and the owner's Admin switch live
// there, in ONE place), and each of the four render paths makes ONE call to festiveApply() after the
// design is finished. So the whole season is one switch and nothing inside any design changes. Heritage
// Month was 18 hard-coded call sites that had to be removed by hand in October (6c2e2fd); not again.
//
// SA summer Christmas: red/gold/green/cream bunting with gold stars at the hooks, a hanging gift tag, a
// few gold sun sparkles in the side margins. No snow.
//
// IT READS THE DESIGN'S OWN DRAW TRACE TO STAY OFF THE COPY. A flag, the gift tag or a sparkle that would
// touch any text, a logo, or the chip/button a text sits on is moved or left out; if the bunting STRING
// would cross something, the swag flattens until it doesn't. That is what makes it safe on every family,
// every size and every line of copy someone types tomorrow, without anyone hand-checking 2,700 renders.
//
// NOTHING HERE IS TRACED. The render guardrails (render-checks.js) keep judging the design and only the
// design, and the textless Freeform plate keeps the trim as background art instead of turning the gift
// tag into an editable "headline". The tag text is drawn with ctx directly for that reason.
const XM = { red: '#C8102E', green: '#0B6E3F', gold: '#E9B949', cream: '#FFF6DF', navy: '#0a2c3d' };

function xmStar(ctx, x, y, R, color, alpha) {
    ctx.save(); ctx.globalAlpha = alpha == null ? 1 : alpha; ctx.beginPath();
    for (let i = 0; i < 10; i++) {
        const rr = i % 2 ? R * 0.44 : R, a = -Math.PI / 2 + i * Math.PI / 5;
        ctx.lineTo(x + rr * Math.cos(a), y + rr * Math.sin(a));
    }
    ctx.closePath(); ctx.fillStyle = color; ctx.fill(); ctx.restore();
}
function xmSparkle(ctx, x, y, R, color, alpha) {
    ctx.save(); ctx.globalAlpha = alpha == null ? 1 : alpha; ctx.beginPath();
    ctx.moveTo(x, y - R); ctx.quadraticCurveTo(x, y, x + R, y); ctx.quadraticCurveTo(x, y, x, y + R);
    ctx.quadraticCurveTo(x, y, x - R, y); ctx.quadraticCurveTo(x, y, x, y - R);
    ctx.fillStyle = color; ctx.fill(); ctx.restore();
}
const xmHit = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const xmPad = (t, p) => ({ x: t.x - p, y: t.y - p, w: t.w + p * 2, h: t.h + p * 2 });
// What the trim must never touch, read from the finished design's trace: every line of text, every small
// image (a logo or an icon; a photo is fair game, the mockups hang bunting over photos), and every small
// fill that has text inside it (a pill, a chip, a button). Big panels and backgrounds are not obstacles.
function xmObstacles(r) {
    const A = r.w * r.h, tr = r.trace || [], out = [];
    const texts = tr.filter(t => t.kind === 'text' && String(t.text || '').trim());
    const holds = (f, t) => t.x >= f.x - 2 && t.y >= f.y - 2 && t.x + t.w <= f.x + f.w + 2 && t.y + t.h <= f.y + f.h + 2;
    for (const t of tr) {
        if (!(t.w > 0 && t.h > 0)) continue;
        if (t.kind === 'text' && String(t.text || '').trim()) out.push(xmPad(t, 6));
        else if (t.kind === 'image' && t.w * t.h < A * 0.08) out.push(xmPad(t, 2));
        else if (t.kind === 'fill' && !t.bg && t.w * t.h < A * 0.06 && texts.some(x => holds(t, x))) out.push(xmPad(t, 2));
    }
    return out;
}
// A pennant is a triangle, so test it as one: its width at the obstacle's top edge, not its bounding box
// (the narrow tip may hang a few pixels beside a logo without touching it).
function xmFlagHits(cx, y, half, flagH, b) {
    if (b.y >= y + flagH || b.y + b.h <= y) return false;
    const hw = half * (1 - Math.max(0, b.y - y) / flagH);
    return b.x < cx + hw && b.x + b.w > cx - hw;
}
// Plan the bunting at a given top: the deepest swag whose STRING clears every obstacle, then the flags and
// stars that fit. Returns null when even a taut string would cross something at this height.
function xmBuntingPlan(r, y0, s, obs, skip) {
    const W = r.w, flagH = 40 * s, half = 15 * s, step = 54 * s;
    const swags = W > 1100 ? 3 : 2, segW = W / swags;
    const near = obs.filter(b => b.y < y0 + 6 * s + 34 * s + flagH + 4 && b.y + b.h > y0 - 4);
    let sag = null, yAt = null;
    for (const sg of [34, 24, 14, 6]) {
        const g = sg * s;
        const f = (x) => { const k = (Math.min(x, W - 0.01) % segW) / segW; return y0 + 6 * s + g * 4 * k * (1 - k); };
        let clear = true;
        for (const b of near) {
            for (let x = Math.max(0, b.x); x <= Math.min(W, b.x + b.w) && clear; x += 3) {
                const y = f(x); if (y >= b.y - 2 && y <= b.y + b.h + 2) clear = false;
            }
            if (!clear) break;
        }
        if (clear) { sag = g; yAt = f; break; }
    }
    if (sag == null) return null;
    const flags = [], stars = [];
    for (let x = step * 0.6; x < W - step * 0.3; x += step) {
        const k = (x % segW) / segW; if (k < 0.06 || k > 0.94) continue;   // keep the hook points clean
        if (skip && x > skip[0] && x < skip[1]) continue;                    // room for the gift tag
        const y = yAt(x);
        if (near.some(b => xmFlagHits(x, y, half, flagH, b))) continue;
        flags.push({ x, y });
    }
    for (let i = 0; i <= swags; i++) {
        const x = Math.min(W - 10 * s, Math.max(10 * s, i * segW)), y = y0 + 8 * s, R = 11 * s;
        if (near.some(b => xmHit({ x: x - R, y: y - R, w: R * 2, h: R * 2 }, b))) continue;
        stars.push({ x, y, R });
    }
    return { y0, s, sag, swags, segW, yAt, flags, stars, half, flagH, bottom: y0 + 6 * s + sag + flagH };
}
function xmDrawBunting(r, p) {
    const ctx = r.ctx, W = r.w, s = p.s;
    // The string must show on paper AND on navy: read the actual pixels under it (a few, not one).
    let R = 0, G = 0, B = 0, n = 0;
    for (let i = 1; i < 8; i++) {
        try {
            const px = ctx.getImageData(Math.round(W * i / 8 * r.scale), Math.round((p.y0 + 4) * r.scale), 1, 1).data;
            R += px[0]; G += px[1]; B += px[2]; n++;
        } catch (e) { }
    }
    if (n) { R /= n; G /= n; B /= n; }
    const light = n ? (0.2126 * R + 0.7152 * G + 0.0722 * B) > 150 : false;
    // On a RED design (Newsletter's red hero, the Bold look) red pennants vanish into the ground, so the
    // red flag becomes white there; gold, cream and green still read on red.
    const reddish = !light && R > 110 && R > G * 1.7 && R > B * 1.5;
    ctx.save();
    ctx.strokeStyle = light ? 'rgba(15,23,42,0.55)' : 'rgba(255,255,255,0.85)'; ctx.lineWidth = 2.2 * s; ctx.beginPath();
    for (let x = 0; x <= W; x += 4) { const y = p.yAt(x); x ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
    ctx.stroke();
    const cols = [reddish ? '#ffffff' : XM.red, XM.gold, XM.green, light ? XM.navy : XM.cream];
    p.flags.forEach((f, i) => {
        ctx.beginPath(); ctx.moveTo(f.x - p.half, f.y); ctx.lineTo(f.x + p.half, f.y); ctx.lineTo(f.x, f.y + p.flagH); ctx.closePath();
        ctx.fillStyle = cols[i % cols.length]; ctx.fill();
        ctx.lineWidth = 1.2 * s; ctx.strokeStyle = 'rgba(0,0,0,0.18)'; ctx.stroke();
    });
    p.stars.forEach(st => xmStar(ctx, st.x, st.y, st.R, XM.gold));
    ctx.restore();
}
// The gift tag: try the right (the mockups), then the middle, then the left, then a size smaller; if a
// design has copy in all three spots, it goes without a tag rather than sit on the copy.
function xmTagPlan(r, text, obs, top, s, land) {
    const W = r.w, t = String(text || '').toUpperCase();
    if (!t) return null;
    for (const ss of [s, s * 0.85]) {
        const font = { family: 'Oswald', weight: '700', size: Math.round(20 * ss) };
        const w = r.textWidth(t, font) + 46 * ss, h = 40 * ss, yTop = top + 22 * ss;
        for (const fx of (land ? [0.84, 0.5, 0.16] : [0.79, 0.5, 0.21])) {
            const cx = Math.max(w / 2 + 8, Math.min(W - w / 2 - 8, W * fx));
            const box = { x: cx - w / 2, y: yTop, w, h: 14 * ss + h };
            if (obs.some(b => xmHit(box, b))) continue;
            return { t, font, ss, cx, yTop, w, h, x: cx - w / 2, y: yTop + 14 * ss, box };
        }
    }
    return null;
}
function xmDrawTag(r, p) {
    const ctx = r.ctx, s = p.ss, x = p.x, y = p.y, w = p.w, h = p.h;
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.lineWidth = 1.6 * s;
    ctx.beginPath(); ctx.moveTo(x + 16 * s, p.yTop); ctx.lineTo(x + 16 * s, y + h / 2); ctx.stroke();
    ctx.shadowColor = 'rgba(0,0,0,0.28)'; ctx.shadowBlur = 10 * s; ctx.shadowOffsetY = 3 * s;
    ctx.beginPath();                                   // a tag with a clipped left point
    ctx.moveTo(x + 14 * s, y); ctx.lineTo(x + w - 8 * s, y); ctx.quadraticCurveTo(x + w, y, x + w, y + 8 * s);
    ctx.lineTo(x + w, y + h - 8 * s); ctx.quadraticCurveTo(x + w, y + h, x + w - 8 * s, y + h);
    ctx.lineTo(x + 14 * s, y + h); ctx.lineTo(x, y + h / 2); ctx.closePath();
    ctx.fillStyle = XM.cream; ctx.fill(); ctx.shadowColor = 'transparent';
    ctx.beginPath(); ctx.arc(x + 16 * s, y + h / 2, 4 * s, 0, 7); ctx.fillStyle = XM.red; ctx.fill();
    // ctx directly, NOT r.drawLines: drawLines writes the trace, and this is decoration, not design copy
    r.setFont(p.font); ctx.textBaseline = 'top'; ctx.fillStyle = XM.red;
    ctx.fillText(p.t, x + 28 * s, y + (h - p.font.size * 1.15) / 2);
    ctx.restore();
}
// The Festive Creative look: a gold ribbon wrapped round the photo with a bow where the bands cross.
// `box` is the layout's REAL photo rectangle (radii included), so it fits every size and format.
function xmRibbon(r, box, scale) {
    const ctx = r.ctx, s = scale || 1, bw = 30 * s;
    const vx = box.x + box.w * 0.78, hy = box.y + box.h * 0.36;
    ctx.save();
    if (box.radii) r.roundRectPath(box.x, box.y, box.w, box.h, box.radii); else { ctx.beginPath(); ctx.rect(box.x, box.y, box.w, box.h); }
    ctx.clip();
    const band = (x, y, w, h, vertical) => {
        const g = vertical ? ctx.createLinearGradient(x, 0, x + w, 0) : ctx.createLinearGradient(0, y, 0, y + h);
        g.addColorStop(0, '#B8862B'); g.addColorStop(0.5, '#F6D67A'); g.addColorStop(1, '#B8862B');
        ctx.fillStyle = g; ctx.fillRect(x, y, w, h);
        ctx.fillStyle = 'rgba(255,255,255,0.35)';
        vertical ? ctx.fillRect(x + w * 0.2, y, 2 * s, h) : ctx.fillRect(x, y + h * 0.2, w, 2 * s);
    };
    ctx.shadowColor = 'rgba(0,0,0,0.25)'; ctx.shadowBlur = 8 * s;
    band(box.x, hy - bw / 2, box.w, bw, false);
    band(vx - bw / 2, box.y, bw, box.h, true);
    ctx.restore();
    ctx.save(); ctx.translate(vx, hy); ctx.shadowColor = 'rgba(0,0,0,0.3)'; ctx.shadowBlur = 10 * s;
    const loop = (rot) => {
        ctx.save(); ctx.rotate(rot); ctx.beginPath();
        ctx.moveTo(0, 0); ctx.bezierCurveTo(30 * s, -46 * s, 86 * s, -34 * s, 74 * s, 6 * s); ctx.bezierCurveTo(62 * s, 30 * s, 22 * s, 18 * s, 0, 0);
        const g = ctx.createLinearGradient(0, -40 * s, 0, 30 * s); g.addColorStop(0, '#F6D67A'); g.addColorStop(1, '#B8862B');
        ctx.fillStyle = g; ctx.fill(); ctx.restore();
    };
    loop(-0.25); loop(Math.PI + 0.25);
    ctx.beginPath(); ctx.moveTo(-6 * s, 6 * s); ctx.lineTo(-30 * s, 70 * s); ctx.lineTo(-14 * s, 62 * s); ctx.lineTo(-4 * s, 76 * s); ctx.lineTo(4 * s, 8 * s); ctx.fillStyle = '#C99A3A'; ctx.fill();
    ctx.beginPath(); ctx.moveTo(6 * s, 6 * s); ctx.lineTo(32 * s, 66 * s); ctx.lineTo(16 * s, 60 * s); ctx.lineTo(8 * s, 74 * s); ctx.lineTo(-2 * s, 8 * s); ctx.fill();
    ctx.beginPath(); ctx.arc(0, 0, 14 * s, 0, 7); ctx.fillStyle = '#E2B550'; ctx.fill();
    ctx.restore();
}
// The whole trim. Returns a report of what was drawn and where (the render tests check every box in it
// against the design's text), and what was left out and why.
function festiveOverlay(r, f) {
    const W = r.w, H = r.h, ctx = r.ctx;
    const story = H / W >= 1.7, land = W > H * 1.2, s = land ? 0.8 : 1;
    const obs = xmObstacles(r);
    const band = 6 * s + 34 * s + 40 * s;
    // Where the bunting hangs. A Story keeps it under Instagram's profile row (the same 9.9% safe line
    // every premium design respects); if a design already starts on that line, it may hang in the top
    // margin above it instead, which only the profile row overlaps.
    const tops = story ? [Math.round(H * 0.099), Math.max(0, Math.round(H * 0.099 - band - 6))] : [0];
    const report = { boxes: [], left: [] };
    let plan = null, top = tops[0], tag = null;
    for (const t0 of tops) {
        const tg = xmTagPlan(r, f && f.tag, obs, t0, s, land);
        const skip = tg ? [tg.x - 10 * s, tg.x + tg.w + 10 * s] : null;
        const p = xmBuntingPlan(r, t0, s, obs, skip);
        if (p) { plan = p; top = t0; tag = tg; break; }
    }
    if (!plan) { report.left.push('bunting'); tag = xmTagPlan(r, f && f.tag, obs, top, s, land); }
    if (plan) {
        xmDrawBunting(r, plan);
        for (let x = 0; x <= W; x += 6) report.boxes.push({ kind: 'string', x, y: plan.yAt(x) - 1.2 * s, w: 1, h: 2.4 * s });
        plan.flags.forEach(fl => report.boxes.push({ kind: 'flag', x: fl.x - plan.half, y: fl.y, w: plan.half * 2, h: plan.flagH }));
        plan.stars.forEach(st => report.boxes.push({ kind: 'star', x: st.x - st.R, y: st.y - st.R, w: st.R * 2, h: st.R * 2 }));
        report.flags = plan.flags.length;
    }
    if (tag) { xmDrawTag(r, tag); report.boxes.push(Object.assign({ kind: 'tag' }, tag.box)); report.tag = { x: tag.cx / W, text: tag.t }; }
    else if (f && f.tag) report.left.push('tag');
    // sun sparkles, outer margins only
    [[0.035, 0.55, 9], [0.965, 0.48, 12], [0.03, 0.7, 6], [0.97, 0.64, 7]].forEach(([x, y, R]) => {
        const b = { x: W * x - R * s, y: H * y - R * s, w: R * s * 2, h: R * s * 2 };
        if (obs.some(o => xmHit(b, o))) return;
        xmSparkle(ctx, W * x, H * y, R * s, XM.gold, 0.9);
        report.boxes.push(Object.assign({ kind: 'sparkle' }, b));
    });
    report.top = top;
    return report;
}
// The ONE line each render path calls, after the design and before the PNG. The trace was switched on for
// the trim's sake (see the paths); production never asked for it, so it is dropped again here.
function festiveApply(r, msg) {
    if (msg && msg.festive && typeof msg.festive === 'object') {
        try { r.festiveReport = festiveOverlay(r, { tag: String(msg.festive.tag || '').slice(0, 40) }); }
        catch (e) { r.festiveReport = { error: String(e && e.message || e) }; }   // a trim bug must never cost the design
    }
    if (!(msg && msg.trace)) r.trace = null;
}

// ============ F3. FRESH DESIGNS — December 2026 ============
// Two new directions per premium family (30 in all), approved by Joel on 2026-12-08 from rendered mockups
// (volt-desktop/review/fresh-2026-12/, outside both repos). They replace every direction older than a month,
// which studio.html now hides through volt-auth.js RETIRED_BY_DEFAULT.dirs (hidden, never deleted: their
// code below and above is untouched, and the owner can bring one back in Admin).
//
// HOW THEY ARE WIRED: each design registers FRESH['<family>.<dir>'] = function (r, v, a). drawPremium()
// (square, portrait, story) and drawLandscape() (1200x628) both call it FIRST, after pGeom() has set the
// geometry, so one function lays out every size; a design with a separate wide layout branches on
// r.w > r.h * 1.2. They are built on the mp* toolkit (section above) and take every colour from the Brand
// Kit (mpPal / PC / pSolid / mpReadable), so another brand renders legibly. Helpers carry a per-family prefix
// (fzFund_, fzNews_, ...) because they share this worker scope. Season-neutral by design: Christmas comes
// from the festive layer (F2) on top, so in January they are still fresh.
var FRESH = {};

// ---- funding ---------------------------------------------------------------------------------------------
// ===================== FUNDING — fresh directions, December 2026 =====================
//   funding.f  The Approval Card  — the offer drawn as an approval notification on the dark hero:
//                                   sender row, status chip with a tick, the amount as the hero
//                                   line, a short terms table; a second card peeks out behind it.
//   funding.g  The Question       — type-led: one huge serif question on a flat brand surface with
//                                   an oversized brand-colour question mark bleeding off the edge,
//                                   a rule, a one-line answer, one button.
// Every colour comes from mpPal()/PC so another Brand Kit still renders legibly.

// "Label|Value" terms rows (b1..b3), blanks dropped.
function fzFund_rows(v, n) {
    return [v.b1, v.b2, v.b3].filter(s => String(s || '').trim()).slice(0, n).map(s => {
        const p = String(s).split('|');
        return { k: p[0].trim(), v: (p[1] || '').trim() };
    });
}

// The approval card. Measures (draw === false) or draws; returns its height (ghost card excluded).
function fzFund_card(r, v, P, x, y, w, s, o, draw) {
    const white = '#ffffff', ip = Math.round(48 * s), iw = w - ip * 2;
    const ink = mpReadable(P.ink, white, 7), muted = mpReadable(P.muted, white, 4.5);
    const tint = mpMix(white, P.plum, 0.08), chipInk = mpReadable(P.plum, tint, 4.5);
    const rule = mpMix(white, P.deep, 0.12);
    const rows = fzFund_rows(v, o.rows);
    const ic = Math.round(60 * s);
    const sendZ = Math.round(27 * s), kZ = Math.round(23 * s);
    const chipZ = Math.round(23 * s), chipH = Math.round(chipZ * 2.3);
    const ebZ = Math.round(25 * s), hasEb = !!String(v.eyebrow || '').trim();
    const bigMax = Math.round(136 * s);
    const bf = mpHeadMeasure(r, v.big, iw, Math.round(bigMax * 1.02), bigMax, 40, 1.0);
    const subZ = Math.round(28 * s);
    const subH = o.sub ? mpBody(r, v.sub, 0, 0, iw, subZ, muted, 3, '400', false) : 0;
    const rowZ = Math.round(27 * s), rowH = Math.round(rowZ * 2.5);
    const gA = Math.round(32 * s), gB = Math.round(30 * s), gE = Math.round(12 * s), gS = Math.round(18 * s), gR = Math.round(30 * s);
    const h = ip + ic + gA + chipH + gB + (hasEb ? ebZ + gE : 0) + bf.totalH + (subH ? gS + subH : 0) + (rows.length ? gR + rows.length * rowH : 0) + Math.round(ip * 0.75);
    if (draw === false) return h;

    // the card itself, lifted off the hero
    const c = r.ctx, rad = Math.round(40 * s);
    c.save(); c.shadowColor = 'rgba(0,0,0,0.34)'; c.shadowBlur = Math.round(60 * s); c.shadowOffsetY = Math.round(24 * s);
    r.fillRoundRect(x, y, w, h, rad, white); c.restore();
    let yy = y + ip;
    const xx = x + ip;
    // sender row: app icon, sender + kicker, "now"
    r.fillRoundRect(xx, yy, ic, ic, Math.round(ic * 0.26), P.deep);
    r.drawIconPath('M3 10l9-6 9 6M5 10v8M9.7 10v8M14.3 10v8M19 10v8M3 20.5h18', xx + ic * 0.2, yy + ic * 0.18, ic * 0.6, '#ffffff', 2.2);
    const tx = xx + ic + Math.round(20 * s), tw = iw - ic - Math.round(20 * s);
    const nowZ = kZ, nowW = r.textWidth('now', { family: 'Roboto', weight: '400', size: nowZ });
    const twoLine = String(v.cardk || '').trim();
    const sy = yy + (ic - (sendZ + (twoLine ? kZ * 1.25 + 4 : 0))) / 2;
    r.drawLines([String(v.from || '').trim()].filter(Boolean), { family: 'Roboto', weight: '700', size: sendZ }, tx, sy, tw - nowW - 16, { color: ink });
    if (twoLine) r.drawLines([twoLine], { family: 'Roboto', weight: '400', size: kZ }, tx, sy + sendZ + 4, tw - nowW - 16, { color: muted });
    r.drawLines(['now'], { family: 'Roboto', weight: '400', size: nowZ }, tx, sy + 2, tw, { color: muted, align: 'right' });
    yy += ic + gA;
    // status chip with a tick
    const st = String(v.pill || '').trim();
    if (st) {
        let z = chipZ, f = { family: 'Roboto', weight: '700', size: z };
        const d = Math.round(chipH * 0.64), padL = Math.round((chipH - d) / 2), gap = Math.round(14 * s), padR = Math.round(24 * s);
        let tw2 = r.textWidth(st, f);
        if (padL + d + gap + tw2 + padR > iw) { z = Math.max(14, Math.floor(z * (iw - padL - d - gap - padR) / tw2)); f = { family: 'Roboto', weight: '700', size: z }; tw2 = r.textWidth(st, f); }
        r.fillRoundRect(xx, yy, padL + d + gap + tw2 + padR, chipH, chipH / 2, tint);
        r.fillRoundRect(xx + padL, yy + padL, d, d, d / 2, P.plum);
        r.drawIconPath('M5 12.5l4.5 4.5L19 7.5', xx + padL + d * 0.2, yy + padL + d * 0.2, d * 0.6, '#ffffff', 3);
        r.drawLines([st], f, xx + padL + d + gap, yy + (chipH - z) / 2 + 1, iw, { color: chipInk });
    }
    yy += chipH + gB;
    if (hasEb) { mpEyebrow(r, v.eyebrow, xx, yy, iw, muted, ebZ); yy += ebZ + gE; }
    mpHead(r, v.big, xx, yy, iw, bf.totalH + 2, ink, bf.size, bf.size, 1.0); yy += bf.totalH;
    if (subH) { yy += gS; mpBody(r, v.sub, xx, yy, iw, subZ, muted, 3); yy += subH; }
    if (rows.length) {
        yy += gR;
        rows.forEach((row) => {
            r.strokeLine(xx, yy, xx + iw, yy, rule, 2);
            const ty = yy + (rowH - rowZ) / 2 + 1;
            const vf = { family: 'Roboto', weight: '700', size: rowZ }, kf = { family: 'Roboto', weight: '400', size: rowZ };
            const vw = Math.min(iw * 0.5, r.textWidth(row.v, vf));
            r.drawLines([row.k], kf, xx, ty, iw - vw - 24, { color: muted });
            if (row.v) r.drawLines([row.v], vf, xx + iw - vw, ty, vw, { color: ink, align: 'right' });
            yy += rowH;
        });
    }
    return h;
}

// The card plus the ghost card peeking out beneath it (the "stack" of notifications).
function fzFund_stack(r, v, P, x, y, w, s, o) {
    const h = fzFund_card(r, v, P, x, y, w, s, o, false), gh = Math.round(24 * s), inset = Math.round(38 * s);
    r.fillRoundRect(x + inset, y + gh, w - inset * 2, h, Math.round(40 * s), 'rgba(255,255,255,0.26)');
    fzFund_card(r, v, P, x, y, w, s, o, true);
    return h + gh;
}

// Pick the largest card scale (and the most rows) that fits `room`.
function fzFund_fit(r, v, P, w, room, sMax, sMin, extra) {
    const opts = [{ rows: 3, sub: true }, { rows: 2, sub: true }, { rows: 3, sub: false }, { rows: 2, sub: false }, { rows: 1, sub: false }, { rows: 0, sub: false }];
    for (const floor of [Math.min(0.9, sMax), sMin]) {
        for (const o of opts) {
            for (let s = sMax; s >= floor - 1e-6; s -= 0.03) {
                const h = fzFund_card(r, v, P, 0, 0, w, s, o, false) + Math.round(24 * s);
                if (h + extra <= room) return { s, o, h };
            }
        }
    }
    return { s: sMin, o: { rows: 0, sub: false }, h: fzFund_card(r, v, P, 0, 0, w, sMin, { rows: 0, sub: false }, false) + Math.round(24 * sMin) };
}

FRESH['funding.f'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzFund_fWide(r, v, a, P);
    mpHero(r, P, { x: 0, y: H });
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, false, pad, top - 6, 56);
    const y0 = top + 56 + pV(56), room = fy - pV(52) - y0, G = mpGrow();
    const hasHead = !!String(v.head || '').trim();
    const hMax = Math.round(pT(84) * G);
    const hf = hasHead ? mpHeadMeasure(r, v.head, iW, Math.round(hMax * 2.1), hMax, 44) : { totalH: 0, size: 0 };
    const headH = hasHead ? hf.totalH + pV(40) : 0;
    const fit = fzFund_fit(r, v, P, iW, room, 1.22 * G, 0.8, headH);
    let y = y0 + Math.max(0, (room - headH - fit.h) * 0.5);
    if (hasHead) { mpHead(r, v.head, pad, y, iW, hf.totalH + 2, P.onDark, hf.size, hf.size); y += headH; }
    fzFund_stack(r, v, P, pad, y, iW, fit.s, fit.o);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Check Eligibility');
};
function fzFund_fWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 64, colW = Math.round(W * 0.38);
    mpHero(r, P, { x: 0, y: H });
    mpLogo(r, a, false, pad, pad - 8, 46);
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 40;
    const subH = mpBody(r, v.sub, 0, 0, colW, 22, P.onDarkSub, 4, '400', false);
    const hf = mpHeadMeasure(r, v.head, colW, Math.max(70, fy - 34 - y - subH - 20), 64, 30);
    const block = hf.totalH + 20 + subH;
    y += Math.max(0, (fy - 34 - y - block) * 0.5);
    mpHead(r, v.head, pad, y, colW, hf.totalH + 2, P.onDark, hf.size, hf.size); y += hf.totalH + 20;
    mpBody(r, v.sub, pad, y, colW, 22, P.onDarkSub, 4);
    mpFooter(r, Object.assign({}, v, { url: '' }), pad, fy, colW, btnSize, P.ctaDark, P.onDarkSub, 'Check Eligibility');
    // the card on the right, the site under it
    const cx = pad + colW + 56, cw = W - pad - cx, cTop = 104, room = H - cTop - 44 - 30;
    const fit = fzFund_fit(r, { ...v, sub: '' }, P, cw, room, 0.8, 0.6, 0);
    const cy = cTop + Math.max(0, (room - fit.h) * 0.5);
    fzFund_stack(r, { ...v, sub: '' }, P, cx, cy, cw, fit.s, { rows: fit.o.rows, sub: false });
    if (String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 19 }, cx, H - 44 - 19, cw, { color: P.onDarkSub, align: 'right' });
}

// ---- funding.g — THE QUESTION ----------------------------------------------------------------
// Newsreader for the question: a serif, sentence case, reads as a voice rather than a banner —
// the opposite register to the Oswald pain-point hook (funding.b).
function fzFund_serif(r, text, w, maxH, max, min, lh) {
    const f = { family: 'Newsreader', weight: '600' };
    const words = String(text || '').split(/\s+/).filter(Boolean);
    const widest = Math.max(1, ...words.map(t => r.textWidth(t, { ...f, size: 100 })));
    const cap = Math.max(24, Math.min(max, Math.floor(100 * w * 0.95 / widest)));
    return r.fitFontSize(String(text || ''), f, w, maxH, lh, { max: cap, min: Math.min(min, cap) });
}
// The oversized question mark: art, not copy — drawn straight onto the canvas (it stays in the
// Freeform plate). inkH = the height of the glyph's ink; it is placed by its ink box.
function fzFund_glyph(r, P, inkH, inkRight, inkCy) {
    const c = r.ctx, col = pContrast(P.plum, P.deep) >= 1.25 ? P.plum : mpMix(P.deep, '#ffffff', 0.14);
    c.save();
    c.font = '700 100px "Newsreader", serif'; c.textBaseline = 'alphabetic';
    const m = c.measureText('?');
    const k = inkH / Math.max(1, m.actualBoundingBoxAscent + m.actualBoundingBoxDescent);
    c.font = '700 ' + Math.round(100 * k) + 'px "Newsreader", serif';
    const m2 = c.measureText('?');
    const inkW = m2.actualBoundingBoxLeft + m2.actualBoundingBoxRight;
    const x = inkRight - inkW + m2.actualBoundingBoxLeft;
    const by = inkCy - (m2.actualBoundingBoxAscent + m2.actualBoundingBoxDescent) / 2 + m2.actualBoundingBoxAscent;
    c.fillStyle = col; c.fillText('?', x, by);
    c.restore();
    return inkW;
}

FRESH['funding.g'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzFund_gWide(r, v, a, P);
    r.fillBg(P.deep);
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    const inkH = Math.round((H - pSafeT() - pSafeB()) * 0.78);
    fzFund_glyph(r, P, inkH, W + Math.round(inkH * 0.14), pSafeT() + (H - pSafeT() - pSafeB()) * 0.44);
    mpLogo(r, a, false, pad, top - 6, 56);
    const y0 = top + 56 + pV(64), room = fy - pV(64) - y0, G = mpGrow();
    const eb = pT(26), sz = Math.round(pT(36) * G);
    const subW = Math.round(iW * 0.66), sub = mpBody(r, v.sub, 0, 0, subW, sz, P.onDarkSub, 5, '400', false);
    const fixed = eb + pV(34) + pV(44) + pV(8) + pV(40) + sub;
    const hf = fzFund_serif(r, v.head, iW, Math.max(pV(160), room - fixed), Math.round(pT(150) * G), 56, 1.04);
    const stack = fixed + hf.totalH;
    let y = y0 + Math.max(0, (room - stack) * 0.5);
    mpEyebrow(r, v.pill, pad, y, iW, P.onDarkSub, eb); y += eb + pV(34);
    r.as('headline', () => r.drawLines(hf.lines, { family: 'Newsreader', weight: '600', size: hf.size }, pad, y, iW, { color: P.onDark, lineHeight: 1.04 }));
    y += hf.totalH + pV(44);
    r.rect(pad, y, pV(120), pV(8), mpReadable(P.plum, P.deep, 1.35) === P.plum ? P.plum : P.onDarkSub);
    y += pV(8) + pV(40);
    mpBody(r, v.sub, pad, y, subW, sz, P.onDarkSub, 5);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Get Matched Today');
};
function fzFund_gWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 64, colW = Math.round(W * 0.62);
    r.fillBg(P.deep);
    fzFund_glyph(r, P, Math.round(H * 0.84), W - 56, H * 0.47);
    mpLogo(r, a, false, pad, pad - 8, 46);
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 34;
    const eb = 19, sub = mpBody(r, v.sub, 0, 0, colW, 22, P.onDarkSub, 2, '400', false);
    const room = fy - 34 - y;
    const fixed = eb + 18 + 22 + 6 + 20 + sub;
    const hf = fzFund_serif(r, v.head, colW, Math.max(70, room - fixed), 76, 34, 1.04);
    y += Math.max(0, (room - fixed - hf.totalH) * 0.5);
    mpEyebrow(r, v.pill, pad, y, colW, P.onDarkSub, eb); y += eb + 18;
    r.as('headline', () => r.drawLines(hf.lines, { family: 'Newsreader', weight: '600', size: hf.size }, pad, y, colW, { color: P.onDark, lineHeight: 1.04 }));
    y += hf.totalH + 22;
    r.rect(pad, y, 90, 6, P.plum); y += 6 + 20;
    mpBody(r, v.sub, pad, y, colW, 22, P.onDarkSub, 2);
    mpFooter(r, v, pad, fy, colW, btnSize, P.ctaDark, P.onDarkSub, 'Get Matched Today');
}

// ---- newsletter ------------------------------------------------------------------------------------------
// ===================== NEWSLETTER — fresh directions, December 2026 =====================
//   newsletter.d  The Inbox     — on the dark hero, an inbox window of quiet placeholder rows with
//                                 the newsletter as the one lifted, unread message (sender, subject,
//                                 preview, unread dot); headline above, subscribe button below.
//   newsletter.e  The Masthead  — a newspaper front page on paper: thick rule, serif nameplate,
//                                 dateline between rules, two teaser columns split by a hairline
//                                 (three on Story), and a brand-dark subscription strip at the foot.
// Every colour comes from mpPal()/PC so another Brand Kit still renders legibly.

function fzNews_fit(r, text, font, w, maxH, max, min, lh) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    const widest = Math.max(1, ...words.map(t => r.textWidth(t, { ...font, size: 100 })));
    const cap = Math.max(14, Math.min(max, Math.floor(100 * w * 0.95 / widest)));
    return r.fitFontSize(String(text || ''), font, w, maxH, lh, { max: cap, min: Math.min(min, cap) });
}

// ---- newsletter.d — THE INBOX ------------------------------------------------------------------
// A placeholder message row: avatar + two bars + a time stub. Shapes only, so the one real message
// is the only thing to read.
function fzNews_skel(r, P, x, y, w, h, s) {
    const white = '#ffffff', a = mpMix(white, P.deep, 0.08), b = mpMix(white, P.deep, 0.055);
    const ip = Math.round(30 * s), d = Math.round(50 * s), tx = x + ip + d + Math.round(22 * s);
    const c = r.ctx; c.save(); c.fillStyle = a; c.beginPath(); c.arc(x + ip + d / 2, y + h / 2, d / 2, 0, Math.PI * 2); c.fill(); c.restore();
    const bh = Math.round(13 * s), tw = x + w - ip - tx;
    r.fillRoundRect(tx, y + h / 2 - bh - Math.round(7 * s), tw * 0.36, bh, bh / 2, a);
    r.fillRoundRect(tx, y + h / 2 + Math.round(7 * s), tw * 0.78, bh, bh / 2, b);
    r.fillRoundRect(x + w - ip - tw * 0.09, y + h / 2 - bh - Math.round(7 * s), tw * 0.09, bh, bh / 2, b);
}
// The inbox window. Returns its height; draws when draw !== false.
function fzNews_inbox(r, v, P, x, y, w, s, nAfter, draw) {
    const white = '#ffffff', ink = mpReadable(P.ink, white, 7), muted = mpReadable(P.muted, white, 4.5);
    const accent = mpReadable(P.plum, white, 4.5), rule = mpMix(white, P.deep, 0.1);
    const hh = Math.round(92 * s), sk = Math.round(104 * s), ov = Math.round(Math.min(26 * s, w * 0.03));
    // the highlighted message, measured
    const hp = Math.round(30 * s), d = Math.round(66 * s), hx = x - ov, hw = w + ov * 2;
    const tx = hx + hp + d + Math.round(24 * s), tw = hx + hw - hp - tx;
    const sZ = Math.round(26 * s), tZ = Math.round(22 * s), jZ = Math.round(30 * s), pZ = Math.round(24 * s);
    const subj = r.wrap(String(v.subject || ''), { family: 'Roboto', weight: '700', size: jZ }, tw).slice(0, 2);
    const prev = r.wrap(String(v.preview || ''), { family: 'Roboto', weight: '400', size: pZ }, tw).slice(0, 2);
    const g1 = Math.round(10 * s), g2 = Math.round(8 * s);
    const textH = sZ * 1.2 + g1 + subj.length * jZ * 1.25 + (prev.length ? g2 + prev.length * pZ * 1.4 : 0);
    const mh = Math.round(Math.max(d, textH) + hp * 2);
    const h = hh + sk + mh + nAfter * sk + Math.round((nAfter ? 10 : 36) * s);
    if (draw === false) return h;
    const c = r.ctx, rad = Math.round(34 * s);
    c.save(); c.shadowColor = 'rgba(0,0,0,0.30)'; c.shadowBlur = Math.round(50 * s); c.shadowOffsetY = Math.round(20 * s);
    r.fillRoundRect(x, y, w, h, rad, white); c.restore();
    // header: "Inbox", a count chip, three window dots on the right
    const ip = Math.round(32 * s), iz = Math.round(30 * s);
    r.drawLines(['Inbox'], { family: 'Roboto', weight: '700', size: iz }, x + ip, y + (hh - iz) / 2, w, { color: ink });
    const cz = Math.round(19 * s), cf = { family: 'Roboto', weight: '700', size: cz }, ct = '1 new';
    const cw = r.textWidth(ct, cf) + Math.round(26 * s), ch = Math.round(cz * 1.9), cx0 = x + ip + r.textWidth('Inbox', { family: 'Roboto', weight: '700', size: iz }) + Math.round(16 * s);
    const tint = mpMix(white, P.plum, 0.09);
    r.fillRoundRect(cx0, y + (hh - ch) / 2, cw, ch, ch / 2, tint);
    r.drawLines([ct], cf, cx0, y + (hh - cz) / 2 + 1, cw, { color: mpReadable(P.plum, tint, 4.5), align: 'center' });
    const dot = Math.round(12 * s);
    for (let i = 0; i < 3; i++) r.fillRoundRect(x + w - ip - dot - i * dot * 1.9, y + (hh - dot) / 2, dot, dot, dot / 2, rule);
    r.strokeLine(x, y + hh, x + w, y + hh, rule, 2);
    let yy = y + hh;
    fzNews_skel(r, P, x, yy, w, sk, s); yy += sk;
    // the message, lifted out of the list
    const my = yy;
    c.save(); c.shadowColor = 'rgba(0,0,0,0.22)'; c.shadowBlur = Math.round(36 * s); c.shadowOffsetY = Math.round(12 * s);
    r.fillRoundRect(hx, my, hw, mh, Math.round(22 * s), white); c.restore();
    r.fillRoundRect(hx, my, Math.round(9 * s), mh, { tl: Math.round(22 * s), bl: Math.round(22 * s), tr: 0, br: 0 }, P.plum);
    const ay = my + (mh - d) / 2;
    r.fillRoundRect(hx + hp, ay, d, d, d / 2, P.deep);
    const L = (String(v.sender || 'S').match(/[A-Za-z0-9]/) || ['S'])[0].toUpperCase();
    r.drawLines([L], { family: 'Oswald', weight: '700', size: Math.round(d * 0.5) }, hx + hp, ay + d * 0.24, d, { color: pInk(P.deep), align: 'center' });
    let ty = my + (mh - textH) / 2;
    const tf = { family: 'Roboto', weight: '700', size: tZ }, tm = String(v.time || '').trim();
    const tmW = tm ? r.textWidth(tm, tf) : 0, ud = Math.round(13 * s);
    if (tm) r.drawLines([tm], tf, tx, ty + (sZ * 1.2 - tZ) / 2, tw, { color: accent, align: 'right' });
    r.fillRoundRect(tx + tw - tmW - (tm ? Math.round(12 * s) : 0) - ud, ty + (sZ * 1.2 - ud) / 2, ud, ud, ud / 2, P.plum);
    r.drawLines([String(v.sender || '')], { family: 'Roboto', weight: '700', size: sZ }, tx, ty, tw - tmW - ud - Math.round(30 * s), { color: ink });
    ty += sZ * 1.2 + g1;
    r.drawLines(subj, { family: 'Roboto', weight: '700', size: jZ }, tx, ty, tw, { color: ink, lineHeight: 1.25 }); ty += subj.length * jZ * 1.25;
    if (prev.length) { ty += g2; r.drawLines(prev, { family: 'Roboto', weight: '400', size: pZ }, tx, ty, tw, { color: muted, lineHeight: 1.4 }); }
    yy = my + mh;
    for (let i = 0; i < nAfter; i++) { if (i) r.strokeLine(x + ip, yy, x + w - ip, yy, rule, 2); fzNews_skel(r, P, x, yy, w, sk, s); yy += sk; }
    return h;
}
function fzNews_inboxFit(r, v, P, w, room, sMax, sMin, maxAfter) {
    for (const floor of [Math.min(0.9, sMax), sMin]) {
        for (let n = maxAfter; n >= 0; n--) {
            for (let s = sMax; s >= floor - 1e-6; s -= 0.03) {
                const h = fzNews_inbox(r, v, P, 0, 0, w, s, n, false);
                if (h <= room) return { s, n, h };
            }
        }
    }
    return { s: sMin, n: 0, h: fzNews_inbox(r, v, P, 0, 0, w, sMin, 0, false) };
}

FRESH['newsletter.d'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzNews_dWide(r, v, a, P);
    mpHero(r, P, { x: W, y: H });
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, false, pad, top - 6, 56);
    const y0 = top + 56 + pV(56), room = fy - pV(56) - y0, G = mpGrow();
    const eb = pT(24), hMax = Math.round(pT(92) * G);
    const hf = mpHeadMeasure(r, v.head, iW, Math.round(hMax * 2.1), hMax, 44);
    const textH = eb + pV(22) + hf.totalH + pV(48);
    const fit = fzNews_inboxFit(r, v, P, iW, room - textH, 1.25 * G, 0.75, 3);
    let y = y0 + Math.max(0, (room - textH - fit.h) * 0.5);
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.onDarkSub, eb); y += eb + pV(22);
    mpHead(r, v.head, pad, y, iW, hf.totalH + 2, P.onDark, hf.size, hf.size); y += hf.totalH + pV(48);
    fzNews_inbox(r, v, P, pad, y, iW, fit.s, fit.n);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Subscribe Free');
};
function fzNews_dWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 64, colW = Math.round(W * 0.38);
    mpHero(r, P, { x: W, y: H });
    mpLogo(r, a, false, pad, pad - 8, 46);
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 40;
    const eb = 17, room = fy - 34 - y;
    const ebL = r.wrap(String(v.eyebrow || '').toUpperCase(), { family: 'Oswald', weight: '500', size: eb }, colW).length;
    const hf = mpHeadMeasure(r, v.head, colW, Math.max(70, room - eb * ebL * 1.3 - 18), 64, 30);
    y += Math.max(0, (room - eb * ebL * 1.3 - 18 - hf.totalH) * 0.5);
    mpTrack(r, Math.round(eb * 0.14), () => r.drawLines(r.wrap(String(v.eyebrow || '').toUpperCase(), { family: 'Oswald', weight: '500', size: eb }, colW), { family: 'Oswald', weight: '500', size: eb }, pad, y, colW, { color: P.onDarkSub, lineHeight: 1.3 }));
    y += eb * ebL * 1.3 + 18;
    mpHead(r, v.head, pad, y, colW, hf.totalH + 2, P.onDark, hf.size, hf.size);
    mpFooter(r, Object.assign({}, v, { url: '' }), pad, fy, colW, btnSize, P.ctaDark, P.onDarkSub, 'Subscribe Free');
    const ix = pad + colW + 70, iw = W - pad - ix - 14, iTop = 100, room2 = H - iTop - 40 - 26;
    const fit = fzNews_inboxFit(r, v, P, iw, room2, 0.8, 0.55, 2);
    fzNews_inbox(r, v, P, ix, iTop + Math.max(0, (room2 - fit.h) * 0.5), iw, fit.s, fit.n);
    if (String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 19 }, ix, H - 40 - 19, iw, { color: P.onDarkSub, align: 'right' });
}

// ---- newsletter.e — THE MASTHEAD ---------------------------------------------------------------
const fzNews_SERIF = { family: 'Newsreader', weight: '600' };
// The nameplate is ONE line, sized to the width (a masthead never wraps); only a name too long to
// sit on one line at 40px is allowed to break.
function fzNews_plate(r, text, w, max) {
    const t = String(text || '').trim(), f = { family: 'Newsreader', weight: '700' };
    const z = Math.min(max, Math.floor(100 * w * 0.97 / Math.max(1, r.textWidth(t, { ...f, size: 100 }))));
    if (z >= 40) return { size: z, lines: [t], totalH: z };
    return fzNews_fit(r, t, f, w, max * 2.1, max, 30, 1.0);
}
function fzNews_teasers(v, n) {
    return [v.i1, v.i2, v.i3].filter(s => String(s || '').trim()).slice(0, n).map(s => {
        const p = String(s).split('|');
        return { k: p[0].trim(), h: (p[1] || '').trim() };
    });
}
// One teaser: kicker over a serif headline. Returns its height.
function fzNews_teaser(r, P, t, x, y, w, kz, tz, draw) {
    const lines = r.wrap(t.h, { ...fzNews_SERIF, size: tz }, w).slice(0, 4);
    const h = kz + Math.round(kz * 0.7) + lines.length * tz * 1.14;
    if (draw === false) return h;
    if (t.k) mpEyebrow(r, t.k, x, y, w, P.accLight, kz);
    r.drawLines(lines, { ...fzNews_SERIF, size: tz }, x, y + kz + Math.round(kz * 0.7), w, { color: P.ink, lineHeight: 1.14 });
    return h;
}
// Dateline: thin rule, issue left · date right, then a double rule.
function fzNews_dateline(r, P, v, x, y, w, z, draw) {
    const g = Math.round(z * 0.7), h = 2 + g + z + g + 2 + 5 + 6;
    if (draw === false) return h;
    r.rect(x, y, w, 2, P.ink);
    const f = { family: 'Roboto', weight: '500', size: z };
    const L = String(v.issue || '').toUpperCase(), R = String(v.date || '').toUpperCase();
    mpTrack(r, Math.round(z * 0.12), () => {
        if (L) r.drawLines([L], f, x, y + 2 + g, w * 0.48, { color: P.muted });
        if (R) r.drawLines([R], f, x + w * 0.5, y + 2 + g, w * 0.5, { color: P.muted, align: 'right' });
    });
    r.rect(x, y + 2 + g + z + g, w, 2, P.ink);
    r.rect(x, y + 2 + g + z + g + 2 + 5, w, 6, P.ink);
    return h;
}

FRESH['newsletter.e'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzNews_eWide(r, v, a, P);
    r.fillBg(P.paper);
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    // the subscription strip: button + reader line on one row, or the line above the button when
    // the two do not fit side by side (Story's larger button)
    const meta = String(v.meta || '').trim(), mz = Math.round(btnSize * 0.82), mf = { family: 'Roboto', weight: '500', size: mz };
    const bt = String(v.cta || 'Subscribe Free').replace(/\s*[→>]+\s*$/, '').toUpperCase();
    const bw = Math.min(iW * 0.68, mpTrack(r, 1.5, () => r.textWidth(bt, { family: 'Oswald', weight: '700', size: btnSize })) + Math.round(btnSize * 1.15) * 2 + Math.round(btnSize * 0.9) + Math.round(btnSize * 0.45));
    const metaAbove = meta && r.textWidth(meta, mf) > iW - bw - 30;
    const bandTop = fy - pV(44) - (metaAbove ? Math.round(mz * 1.3) + pV(22) : 0);
    r.rect(0, bandTop, W, H - bandTop, P.deep);
    if (metaAbove) r.drawLines(r.wrap(meta, mf, iW).slice(0, 1), mf, pad, bandTop + pV(40), iW, { color: P.onDarkSub });
    mpLogo(r, a, true, pad, top - 6, 56);
    const y0 = top + 56 + pV(44), room = bandTop - pV(44) - y0;
    // masthead block
    const nf = fzNews_plate(r, v.name, iW, Math.round(pT(170) * G));
    const eb = pT(22), dz = pT(21);
    const mastH = 6 + pV(22) + nf.totalH + pV(16) + eb + pV(28) + fzNews_dateline(r, P, v, 0, 0, iW, dz, false);
    // teasers: two columns, a third full-width one on Story when it fits
    const gut = Math.round(iW * 0.07), colW = Math.round((iW - gut) / 2);
    const items = fzNews_teasers(v, 3), two = items.slice(0, 2), kz = pT(22);
    let tz = Math.round(pT(56) * G), third = items[2] || null;
    const tH = () => Math.max(...two.map(t => fzNews_teaser(r, P, t, 0, 0, colW, kz, tz, false)), 0) + (third ? pV(40) + 2 + pV(36) + fzNews_teaser(r, P, items[2], 0, 0, iW, kz, Math.round(tz * 1.15), false) : 0);
    // the third story runs full width under the columns only where it fits at a proper size
    const tMin = Math.round(pT(40) * G);
    while (tz > (third ? tMin : 28) && mastH + pV(48) + tH() > room) tz -= 2;
    if (third && mastH + pV(48) + tH() > room) { third = null; tz = Math.round(pT(56) * G); while (tz > 28 && mastH + pV(48) + tH() > room) tz -= 2; }
    const stack = mastH + pV(48) + tH();
    let y = y0 + Math.max(0, (room - stack) * 0.5);
    r.rect(pad, y, iW, 6, P.ink); y += 6 + pV(22);
    r.as('headline', () => r.drawLines(nf.lines, { family: 'Newsreader', weight: '700', size: nf.size }, pad, y, iW, { color: P.ink, align: 'center', lineHeight: 1.0 }));
    y += nf.totalH + pV(16);
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.muted, eb, 'center'); y += eb + pV(28);
    y += fzNews_dateline(r, P, v, pad, y, iW, dz) + pV(48);
    const colH = Math.max(...two.map(t => fzNews_teaser(r, P, t, 0, 0, colW, kz, tz, false)), 0);
    two.forEach((t, i) => fzNews_teaser(r, P, t, pad + i * (colW + gut), y, colW, kz, tz));
    if (two.length > 1) r.strokeLine(pad + colW + gut / 2, y, pad + colW + gut / 2, y + colH, P.line, 2);
    y += colH;
    if (third) {
        y += pV(40); r.rect(pad, y, iW, 2, P.line); y += 2 + pV(36);
        fzNews_teaser(r, P, items[2], pad, y, iW, kz, Math.round(tz * 1.15));
    }
    mpFooter(r, Object.assign({}, v, { url: metaAbove ? '' : (meta || v.url) }), pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Subscribe Free');
};
function fzNews_eWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 56, iW = W - pad * 2;
    r.fillBg(P.paper);
    mpLogo(r, a, true, pad, 40, 40);
    let y = 96;
    r.rect(pad, y, iW, 5, P.ink); y += 5 + 14;
    const nf = fzNews_plate(r, v.name, iW * 0.8, 84);
    r.as('headline', () => r.drawLines(nf.lines, { family: 'Newsreader', weight: '700', size: nf.size }, pad, y, iW, { color: P.ink, align: 'center', lineHeight: 1.0 }));
    y += nf.totalH + 10;
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.muted, 16, 'center'); y += 16 + 16;
    y += fzNews_dateline(r, P, v, pad, y, iW, 16) + 26;
    // three columns: two teasers and the subscription box
    const gut = 40, boxW = Math.round(iW * 0.3), colW = Math.round((iW - boxW - gut * 2) / 2), bottom = H - 48;
    const two = fzNews_teasers(v, 2), kz = 16;
    let tz = 32;
    while (tz > 20 && y + Math.max(...two.map(t => fzNews_teaser(r, P, t, 0, 0, colW, kz, tz, false)), 0) > bottom) tz -= 1;
    const colH = Math.max(...two.map(t => fzNews_teaser(r, P, t, 0, 0, colW, kz, tz, false)), 0);
    two.forEach((t, i) => fzNews_teaser(r, P, t, pad + i * (colW + gut), y, colW, kz, tz));
    if (two.length > 1) r.strokeLine(pad + colW + gut / 2, y, pad + colW + gut / 2, y + colH, P.line, 2);
    const bx = pad + iW - boxW, by = y, bh = bottom - y;
    r.fillRoundRect(bx, by, boxW, bh, 16, P.deep);
    const bp = 24, mz = 18;
    const ml = r.wrap(String(v.meta || ''), { family: 'Roboto', weight: '500', size: mz }, boxW - bp * 2).slice(0, 3);
    const btnSize = 20, btnH = Math.round(btnSize * 2.35);
    const inner = ml.length * mz * 1.35 + (ml.length ? 16 : 0) + btnH;
    let iy = by + Math.max(bp, (bh - inner) / 2);
    if (ml.length) { r.drawLines(ml, { family: 'Roboto', weight: '500', size: mz }, bx + bp, iy, boxW - bp * 2, { color: P.onDarkSub, lineHeight: 1.35 }); iy += ml.length * mz * 1.35 + 16; }
    mpButton(r, v.cta || 'Subscribe Free', bx + bp, iy, btnSize, P.ctaDark, { maxW: boxW - bp * 2 });
}

// ---- providers -------------------------------------------------------------------------------------------
// ===================== PROVIDERS (Marketplace · Get providers) — fresh, December 2026 =====================
//   providers.e  The Lead Alert  dark  — a lock-screen stack of incoming request notifications, one per
//                                        service category, under the headline; the button underneath.
//   providers.f  The Pin         light — a drawn street map with one big location pin (yours), radar
//                                        rings around it, then a type-led headline and three proof lines.
// Built on the mp* toolkit (mpPal / mpHead / mpPill / mpFooter …) so the Serv kit (highlight = gold)
// and the SME kit (no highlight) both render legibly. All text colours are solid hex.

// ---- shared bits ------------------------------------------------------------------------------------
function fzProv_cta(P) {
    // On the dark surface: the highlight when the kit has one, else the primary as a solid block
    // (SME red on navy) with its own readable label — never a white slab.
    return P.gold ? P.ctaDark : pSolid(P.deep, P.plum, '#ffffff');
}
function fzProv_shadow(r, color, blur, oy, fn) {
    const c = r.ctx; c.save(); c.shadowColor = color; c.shadowBlur = blur; c.shadowOffsetY = oy;
    try { fn(); } finally { c.restore(); }
}
function fzProv_bgDark(r, P, glow) {
    const W = r.w, H = r.h;
    r.linearGradient(0, 0, W, H, [[0, P.deep2], [1, P.deep]], 'bottom');
    const g = glow || { x: W * 0.85, y: H * 0.55 };
    r.radialGlow(g.x, g.y, Math.max(W, H) * 0.6, pRgba(P.plum, 0.38), pRgba(P.plum, 0));
    if (P.gold) r.radialGlow(W, 0, Math.max(W, H) * 0.45, pRgba(P.gold, 0.14), pRgba(P.gold, 0));
}
// One line of text, shrunk (down to `min`) until it fits `w`; a last resort ellipsis after that.
function fzProv_line(r, text, font, w, min) {
    let t = String(text || '').trim(), size = font.size;
    if (!t) return { text: '', font };
    while (size > min && r.textWidth(t, Object.assign({}, font, { size })) > w) size--;
    const f = Object.assign({}, font, { size });
    if (r.textWidth(t, f) > w) { while (t.length > 1 && r.textWidth(t + '…', f) > w) t = t.slice(0, -1).trimEnd(); t += '…'; }
    return { text: t, font: f };
}

// Balance a wrapped headline: the narrowest width that keeps the same size and line count, so a
// lone last word ("FIND.") gets company instead of sitting on its own line.
function fzProv_balance(r, text, w, hf) {
    if (!hf || hf.lines.length < 2) return w;
    let lo = w * 0.55, hi = w;
    for (let i = 0; i < 12; i++) {
        const mid = (lo + hi) / 2, t = mpHeadMeasure(r, text, mid, 99999, hf.size, hf.size);
        if (t.size === hf.size && t.lines.length === hf.lines.length) hi = mid; else lo = mid;
    }
    return Math.ceil(hi) + 2;
}

// The same for a body line: narrowest width that keeps the line count, so no one-word last line.
function fzProv_bodyW(r, text, w, size, weight) {
    const f = { family: 'Roboto', weight: weight || '400', size }, n = r.wrap(String(text || ''), f, w).length;
    if (n < 2) return w;
    let lo = w * 0.5, hi = w;
    for (let i = 0; i < 12; i++) { const mid = (lo + hi) / 2; if (r.wrap(String(text), f, mid).length === n) hi = mid; else lo = mid; }
    return Math.ceil(hi) + 2;
}

// ---- providers.e — THE LEAD ALERT -------------------------------------------------------------------
const FZPROV_ICONS = [
    'M6 3h12v18H6zM9 7h6M9 11h1.5M13.5 11H15M9 15h1.5M13.5 15H15',          // ledger / books
    'M3 5h18v11H3zM8 20h8M12 16v4',                                       // screen / web
    'M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6', // sparkle / clean
];
function fzProv_alerts(v) {
    return [[v.c1, v.d1], [v.c2, v.d2], [v.c3, v.d3]].map((p, i) => ({ cat: String(p[0] || '').trim(), desc: String(p[1] || '').trim(), icon: FZPROV_ICONS[i] })).filter(x => x.cat);
}
// One notification card. Returns nothing; everything inside scales off the card height.
function fzProv_alert(r, it, x, y, w, h, P, label) {
    const rad = Math.round(h * 0.2);
    fzProv_shadow(r, 'rgba(0,0,0,0.32)', Math.round(h * 0.32), Math.round(h * 0.1), () => r.fillRoundRect(x, y, w, h, rad, '#ffffff'));
    const px = Math.round(h * 0.17), s = Math.round(h * 0.5), iy = y + (h - s) / 2;
    const tile = P.gold ? P.deep : P.plum;
    r.fillRoundRect(x + px, iy, s, s, Math.round(s * 0.28), tile);
    r.drawIconPath(it.icon, x + px + s * 0.2, iy + s * 0.2, s * 0.6, '#ffffff', 2);
    const tx = x + px + s + Math.round(px * 0.85), tw = x + w - px - tx;
    const ink = mpReadable(mpMix(P.deep, '#000000', 0.3), '#ffffff', 7), muted = mpReadable(mpMix(P.deep, '#8a8f98', 0.6), '#ffffff', 4.6);
    const accent = mpReadable(P.gold ? P.deep : P.plum, '#ffffff', 4.5);
    const ls = Math.max(13, Math.round(h * 0.135)), ts = Math.round(h * 0.235), ds = Math.round(h * 0.17);
    // the stack, centred on the card: label, category, request
    const gap1 = Math.round(h * 0.06), gap2 = Math.round(h * 0.05);
    const tot = ls + gap1 + ts + (it.desc ? gap2 + ds : 0);
    let ty = y + (h - tot) / 2;
    const dot = Math.round(ls * 0.62);
    mpTrack(r, Math.round(ls * 0.12), () => r.drawLines([String(label || 'New request').toUpperCase()], { family: 'Roboto', weight: '700', size: ls }, tx, ty, tw - dot * 2, { color: accent }));
    r.fillRoundRect(x + w - px - dot, ty + (ls - dot) / 2, dot, dot, dot / 2, P.gold || P.plum);
    ty += ls + gap1;
    const t = fzProv_line(r, it.cat, { family: 'Roboto', weight: '700', size: ts }, tw, Math.round(ts * 0.75));
    r.drawLines([t.text], t.font, tx, ty, tw, { color: ink });
    ty += ts + gap2;
    if (it.desc) { const d = fzProv_line(r, it.desc, { family: 'Roboto', weight: '400', size: ds }, tw, Math.round(ds * 0.82)); r.drawLines([d.text], d.font, tx, ty, tw, { color: muted }); }
}
function fzProv_alertStack(r, items, x, y, w, ch, gap, P, label, draw) {
    const n = items.length, peek = Math.round(ch * 0.15);
    const h = n * ch + (n - 1) * gap + peek;
    if (draw === false) return h;
    // the older notifications tucked behind the last one: two slivers, narrower each time
    const ly = y + (n - 1) * (ch + gap);
    r.fillRoundRect(x + w * 0.08, ly + peek, w * 0.84, ch, Math.round(ch * 0.2), mpMix(P.deep, '#ffffff', 0.16));
    r.fillRoundRect(x + w * 0.04, ly + peek * 0.5, w * 0.92, ch, Math.round(ch * 0.2), mpMix(P.deep, '#ffffff', 0.34));
    items.forEach((it, i) => fzProv_alert(r, it, x, y + i * (ch + gap), w, ch, P, label));
    return h;
}
FRESH['providers.e'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h, cta = fzProv_cta(P);
    if (W > H * 1.2) return fzProv_alertWide(r, v, a, P, cta);
    fzProv_bgDark(r, P);
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, false, pad, top - 6, 56);
    let y = top + 56 + pV(56);
    const room = fy - pV(52) - y;
    const G = mpGrow(), pillH = Math.round(pT(24) * 2.1), sz = Math.round(pT(32) * Math.min(G, 1.06));
    let items = fzProv_alerts(v);
    const chMax = Math.round(pV(118) * (PG && PG.story ? 1.12 : 1)), chMin = Math.round(pV(104));
    let ch = chMax, cg = pV(16);
    let showSub = true;
    const subH = () => showSub ? mpBody(r, v.sub, 0, 0, iW, sz, P.onDarkSub, 2, '400', false) : 0;
    const fit = () => {
        const cards = fzProv_alertStack(r, items, 0, 0, iW, ch, cg, P, v.label, false);
        const s = subH();
        const hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(100), room - pillH - pV(30) - pV(48) - cards - (s ? pV(40) + s : 0)), Math.round(pT(96) * G), 40);
        return { cards, s, hf };
    };
    // keep the supporting line if the cards can give up a little height for it; drop it only after that
    let m = fit();
    while (m.hf.size < pT(60) && ch > chMin) { ch = Math.max(chMin, ch - 4); m = fit(); }
    if (m.hf.size < pT(60)) { showSub = false; ch = chMax; m = fit(); }
    if (m.hf.size < pT(56) && items.length > 2) { items = items.slice(0, 2); m = fit(); }
    const stack = pillH + pV(30) + m.hf.totalH + pV(48) + m.cards + (m.s ? pV(40) + m.s : 0);
    y += Math.max(0, (room - stack) * 0.5);
    mpPill(r, v.pill, pad, y, pT(24), P.plum === P.deep ? mpMix(P.deep, '#ffffff', 0.2) : P.plum, '#ffffff'); y += pillH + pV(30);
    mpHead(r, v.head, pad, y, iW, m.hf.totalH + 2, P.onDark, m.hf.size, m.hf.size); y += m.hf.totalH + pV(48);
    fzProv_alertStack(r, items, pad, y, iW, ch, cg, P, v.label); y += m.cards;
    if (m.s) { y += pV(40); mpBody(r, v.sub, pad, y, fzProv_bodyW(r, v.sub, iW, sz), sz, P.onDarkSub, 2); }
    mpFooter(r, v, pad, fy, iW, btnSize, cta, P.onDarkSub, 'List your business');
};
function fzProv_alertWide(r, v, a, P, cta) {
    const W = r.w, H = r.h, pad = 60, colW = Math.round(W * 0.44);
    fzProv_bgDark(r, P, { x: W * 0.78, y: H * 0.5 });
    mpLogo(r, a, false, pad, pad - 8, 46);
    const btnSize = 24, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 32;
    const p = mpPill(r, v.pill, pad, y, 17, P.plum === P.deep ? mpMix(P.deep, '#ffffff', 0.2) : P.plum, '#ffffff'); y += p.h + 22;
    let subH = mpBody(r, v.sub, 0, 0, colW, 22, P.onDarkSub, 2, '400', false);
    const avail = fy - 30 - y;
    let hf = mpHeadMeasure(r, v.head, colW, Math.max(80, avail - subH - 18), 60, 30);
    if (hf.size < 40) { subH = 0; hf = mpHeadMeasure(r, v.head, colW, avail, 60, 30); }
    mpHead(r, v.head, pad, y, colW, hf.totalH + 2, P.onDark, hf.size, hf.size); y += hf.totalH + 18;
    if (subH) mpBody(r, v.sub, pad, y, colW, 22, P.onDarkSub, 2);
    mpFooter(r, Object.assign({}, v, { url: '' }), pad, fy, colW, btnSize, cta, P.onDarkSub, 'List your business');
    // the notifications on the right
    const items = fzProv_alerts(v), cx = pad + colW + 56, cw = W - pad - cx;
    const ch = 112, cg = 14, sh = fzProv_alertStack(r, items, 0, 0, cw, ch, cg, P, v.label, false);
    const urlH = String(v.url || '').trim() ? 40 : 0;
    const cy = Math.max(pad + 30, (H - sh - urlH) / 2);
    fzProv_alertStack(r, items, cx, cy, cw, ch, cg, P, v.label);
    if (urlH) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 20 }, cx, cy + sh + 20, cw, { color: P.onDarkSub, align: 'right' });
}

// ---- providers.f — THE PIN ---------------------------------------------------------------------------
// A teardrop pin: head circle at (cx, cy) radius R, tip straight below at cy + R * tipK.
function fzProv_pinPath(c, cx, cy, R, tipK) {
    const d = R * (tipK || 2.25), b = Math.acos(R / d);
    c.beginPath(); c.moveTo(cx, cy + d);
    c.arc(cx, cy, R, Math.PI / 2 + b, Math.PI / 2 - b + Math.PI * 2, false);
    c.closePath();
}
function fzProv_pin(r, cx, cy, R, fill, inner, icon, shadow) {
    const c = r.ctx;
    c.save();
    if (shadow) { c.shadowColor = 'rgba(0,0,0,0.28)'; c.shadowBlur = R * 0.45; c.shadowOffsetY = R * 0.16; }
    fzProv_pinPath(c, cx, cy, R); c.fillStyle = fill; c.fill();
    c.restore();
    c.save(); c.beginPath(); c.arc(cx, cy, R * 0.5, 0, Math.PI * 2); c.fillStyle = inner; c.fill(); c.restore();
    if (icon) r.drawIconPath(icon, cx - R * 0.3, cy - R * 0.3, R * 0.6, fill, 2.4);
}
// The street map: a tint, white roads (two avenues, a grid, one diagonal), a few park blocks and quiet
// dots for the other businesses around. Positions are fractions, so it composes at any size.
function fzProv_map(r, x, y, w, h, P) {
    const c = r.ctx;
    c.save(); c.beginPath(); c.rect(x, y, w, h); c.clip();
    r.rect(x, y, w, h, mpMix('#ffffff', P.deep, 0.075));
    const park = mpMix('#ffffff', P.deep, 0.13), u = Math.min(w, h);
    [[0.46, 0.06, 0.17, 0.30], [0.84, 0.62, 0.2, 0.3], [0.18, 0.68, 0.17, 0.26]].forEach(b =>
        r.fillRoundRect(x + w * b[0], y + h * b[1], w * b[2], h * b[3], u * 0.025, park));
    const road = '#ffffff', minor = Math.max(4, u * 0.016), major = Math.max(8, u * 0.034);
    [0.24, 0.60, 0.95].forEach(f => r.strokeLine(x, y + h * f, x + w, y + h * f, road, minor));
    [0.13, 0.40, 0.79].forEach(f => r.strokeLine(x + w * f, y, x + w * f, y + h, road, minor));
    r.strokeLine(x, y + h * 0.46, x + w, y + h * 0.40, road, major);            // the avenue
    r.strokeLine(x + w * 0.02, y + h * 1.05, x + w * 0.66, y - h * 0.05, road, major * 0.8);   // the diagonal
    const dot = mpMix('#ffffff', P.deep, 0.32), ds = Math.max(8, u * 0.028);
    [[0.27, 0.15], [0.09, 0.86], [0.55, 0.78], [0.90, 0.16], [0.33, 0.50], [0.94, 0.53]].forEach(p =>
        r.fillRoundRect(x + w * p[0] - ds / 2, y + h * p[1] - ds / 2, ds, ds, ds / 2, dot));
    c.restore();
}
function fzProv_rings(r, cx, cy, R, P) {
    const c = r.ctx, col = P.gold || P.plum;
    [[1, 0.42], [1.7, 0.26], [2.5, 0.14]].forEach(([k, al]) => {
        c.save(); c.beginPath(); c.ellipse(cx, cy, R * k, R * k * 0.36, 0, 0, Math.PI * 2);
        c.strokeStyle = pRgba(col, al); c.lineWidth = Math.max(2, R * 0.05); c.stroke(); c.restore();
    });
    c.save(); c.beginPath(); c.ellipse(cx, cy, R * 0.55, R * 0.2, 0, 0, Math.PI * 2); c.fillStyle = pRgba(P.deep, 0.22); c.fill(); c.restore();
}
// The logo sits on the map: clear a patch of plain map tint under it so no road runs through the mark.
function fzProv_logoClear(r, a, x, y, h, P) {
    const lg = a.logoC || a.logoW; if (!lg) return;
    const w = Math.min(h * (lg.width / lg.height), 240), m = Math.round(h * 0.45);
    r.fillRoundRect(x - m, y - m, w + m * 2, h + m * 2, Math.round(m * 0.9), mpMix('#ffffff', P.deep, 0.075));
    mpLogo(r, a, true, x, y, h);
}
const FZPROV_STORE = 'M4 10h16M5 10l1.2-5h11.6l1.2 5M6 10v9h12v-9M10 19v-5h4v5';
// The chip that names the pin ("Your business"), on the deep colour with a small pointer.
function fzProv_chip(r, text, x, y, size, P, side) {
    const t = String(text || '').toUpperCase(); if (!t.trim()) return;
    const f = { family: 'Oswald', weight: '500', size }, padX = Math.round(size * 0.8), h = Math.round(size * 2.05);
    const w = mpTrack(r, Math.round(size * 0.12), () => r.textWidth(t, f)) + padX * 2;
    const bx = side === 'left' ? x - w : x, c = r.ctx;
    c.save(); c.beginPath();
    if (side === 'left') { c.moveTo(bx + w - 2, y + h / 2 - h * 0.2); c.lineTo(bx + w + h * 0.3, y + h / 2); c.lineTo(bx + w - 2, y + h / 2 + h * 0.2); }
    else { c.moveTo(bx + 2, y + h / 2 - h * 0.2); c.lineTo(bx - h * 0.3, y + h / 2); c.lineTo(bx + 2, y + h / 2 + h * 0.2); }
    c.fillStyle = P.deep; c.fill(); c.restore();
    r.fillRoundRect(bx, y, w, h, Math.round(h * 0.28), P.deep);
    mpTrack(r, Math.round(size * 0.12), () => r.drawLines([t], f, bx + padX, y + (h - size) / 2 + 1, w, { color: '#ffffff' }));
}
// Proof lines, each led by a small pin.
function fzProv_pinList(r, items, x, y, w, size, P, draw) {
    items = items.filter(t => String(t || '').trim());
    const f = { family: 'Roboto', weight: '500', size }, mk = Math.round(size * 0.46), ind = Math.round(size * 1.45), gap = Math.round(size * 0.62);
    let yy = y;
    items.forEach((t, i) => {
        const lines = r.wrap(String(t), f, w - ind).slice(0, 2), h = lines.length * size * 1.3;
        if (draw !== false) {
            fzProv_pin(r, x + mk, yy + size * 0.5, mk, P.accLight, '#ffffff', null, false);
            r.drawLines(lines, f, x + ind, yy, w - ind, { color: P.ink, lineHeight: 1.3 });
            if (i < items.length - 1) r.strokeLine(x + ind, yy + h + gap, x + w, yy + h + gap, P.line, 2);
        }
        yy += h + (i < items.length - 1 ? gap * 2 : 0);
    });
    return yy - y;
}
FRESH['providers.f'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzProv_pinWide(r, v, a, P);
    r.fillBg(P.paper);
    const pad = pPad(), iW = W - pad * 2;
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    const G = mpGrow(), eb = pT(26), sz = Math.round(pT(32) * Math.min(G, 1.06)), lz = Math.round(pT(30) * G);
    const items = [v.i1, v.i2, v.i3];
    // MEASURE the copy against a map of the minimum height, then hand every spare pixel to the map.
    const story = PG && PG.story;
    const mapMin = Math.round(story ? pSafeT() + H * 0.24 : H * 0.34);
    const textTop0 = mapMin + pV(56), room0 = fy - pV(52) - textTop0;
    const subH = mpBody(r, v.sub, 0, 0, iW, sz, P.muted, 3, '400', false);
    let listH = fzProv_pinList(r, items, 0, 0, iW, lz, P, false);
    const headRoom = (l) => room0 - eb - pV(22) - pV(28) - subH - (l ? pV(40) + l : 0);
    let hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(110), headRoom(listH)), Math.round(pT(118) * G), 48);
    if (hf.size < pT(66)) { listH = 0; hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(110), headRoom(0)), Math.round(pT(118) * G), 48); }
    const stack = eb + pV(22) + hf.totalH + pV(28) + subH + (listH ? pV(40) + listH : 0);
    const slack = Math.max(0, room0 - stack);
    const mapH = Math.min(Math.round(H * (story ? 0.5 : 0.48)), mapMin + Math.round(slack * 0.75));
    let y = mapH + pV(56) + Math.max(0, (fy - pV(52) - (mapH + pV(56)) - stack) * 0.5);
    // the map, the pin, the rings
    fzProv_map(r, 0, 0, W, mapH, P);
    r.rect(0, mapH - Math.round(pV(8)), W, Math.round(pV(8)), P.gold || P.plum);
    const mapTop = story ? pSafeT() : 0, mh = mapH - mapTop;
    const R = Math.round(Math.min(mh * 0.17, W * 0.11)), tipY = mapTop + mh * 0.8, cx = Math.round(W * 0.6), cy = tipY - R * 2.25;
    fzProv_rings(r, cx, tipY, R, P);
    fzProv_pin(r, cx, cy, R, P.gold ? P.deep : P.plum, '#ffffff', FZPROV_STORE, true);
    fzProv_chip(r, v.tag, cx - R - Math.round(R * 0.45), cy - Math.round(pT(20) * 1.02), pT(20), P, 'left');
    fzProv_logoClear(r, a, pad, pTop() - 6, 56, P);
    // the copy
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.accLight, eb); y += eb + pV(22);
    mpHead(r, v.head, pad, y, fzProv_balance(r, v.head, iW, hf), hf.totalH + 2, P.ink, hf.size, hf.size); y += hf.totalH + pV(28);
    mpBody(r, v.sub, pad, y, fzProv_bodyW(r, v.sub, iW, sz), sz, P.muted, 3); y += subH;
    if (listH) { y += pV(40); fzProv_pinList(r, items, pad, y, iW, lz, P); }
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaLight, P.muted, 'List your business');
};
function fzProv_pinWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 60, mapX = Math.round(W * 0.56), colW = mapX - pad - 52;
    r.fillBg(P.paper);
    fzProv_map(r, mapX, 0, W - mapX, H, P);
    r.rect(mapX, 0, 8, H, P.gold || P.plum);
    const mw = W - mapX, R = Math.round(H * 0.13), tipY = H * 0.74, cx = Math.round(mapX + mw * 0.55), cy = tipY - R * 2.25;
    fzProv_rings(r, cx, tipY, R, P);
    fzProv_pin(r, cx, cy, R, P.gold ? P.deep : P.plum, '#ffffff', FZPROV_STORE, true);
    fzProv_chip(r, v.tag, cx - R - Math.round(R * 0.4), cy - 18, 17, P, 'left');
    mpLogo(r, a, true, pad, pad - 8, 46);
    const btnSize = 24, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 30;
    const items = [v.i1, v.i2, v.i3];
    let subH = mpBody(r, v.sub, 0, 0, colW, 21, P.muted, 2, '400', false);
    let listH = fzProv_pinList(r, items, 0, 0, colW, 20, P, false);
    const avail = fy - 28 - y - 19 - 12;
    let hf = mpHeadMeasure(r, v.head, colW, Math.max(70, avail - subH - 14 - listH - 22), 60, 30);
    if (hf.size < 44) { listH = 0; hf = mpHeadMeasure(r, v.head, colW, Math.max(70, avail - subH - 14), 60, 30); }
    if (hf.size < 40) { subH = 0; hf = mpHeadMeasure(r, v.head, colW, avail, 60, 30); }
    const stack = 19 + 12 + hf.totalH + (subH ? 14 + subH : 0) + (listH ? 22 + listH : 0);
    y += Math.max(0, (fy - 28 - y - stack) * 0.5);
    mpEyebrow(r, v.eyebrow, pad, y, colW, P.accLight, 19); y += 19 + 12;
    mpHead(r, v.head, pad, y, fzProv_balance(r, v.head, colW, hf), hf.totalH + 2, P.ink, hf.size, hf.size); y += hf.totalH + 14;
    if (subH) { mpBody(r, v.sub, pad, y, colW, 21, P.muted, 2); y += subH; }
    if (listH) fzProv_pinList(r, items, pad, y + 22, colW, 20, P);
    mpFooter(r, v, pad, fy, colW, btnSize, P.ctaLight, P.muted, 'List your business');
}

// ---- findpros --------------------------------------------------------------------------------------------
// ===================== FINDPROS (Marketplace · Find providers) — fresh, December 2026 =====================
//   findpros.e  The Quote Stack  light → deep — three quote cards fanned on a deep table: a provider's
//                                               initials, the service, a tick. No prices: the point is
//                                               "up to three come back, you compare".
//   findpros.f  The Search Bar   dark         — one big search field ("I need a… bookkeeper") with
//                                               service chips beneath: the post IS the first step.
// Built on the mp* toolkit so the Serv kit (highlight = gold) and the SME kit both render legibly.
// All text colours are solid hex.

// ---- shared bits ------------------------------------------------------------------------------------
function fzFind_cta(P) { return P.gold ? P.ctaDark : pSolid(P.deep, P.plum, '#ffffff'); }
function fzFind_shadow(r, color, blur, oy, fn) {
    const c = r.ctx; c.save(); c.shadowColor = color; c.shadowBlur = blur; c.shadowOffsetY = oy;
    try { fn(); } finally { c.restore(); }
}
function fzFind_bgDark(r, P, glow) {
    const W = r.w, H = r.h;
    r.linearGradient(0, 0, W, H, [[0, P.deep2], [1, P.deep]], 'bottom');
    const g = glow || { x: W * 0.5, y: H * 0.5 };
    r.radialGlow(g.x, g.y, Math.max(W, H) * 0.55, pRgba(P.plum, 0.36), pRgba(P.plum, 0));
    if (P.gold) r.radialGlow(W, 0, Math.max(W, H) * 0.45, pRgba(P.gold, 0.14), pRgba(P.gold, 0));
}
function fzFind_balance(r, text, w, hf) {
    if (!hf || hf.lines.length < 2) return w;
    let lo = w * 0.55, hi = w;
    for (let i = 0; i < 12; i++) {
        const mid = (lo + hi) / 2, t = mpHeadMeasure(r, text, mid, 99999, hf.size, hf.size);
        if (t.size === hf.size && t.lines.length === hf.lines.length) hi = mid; else lo = mid;
    }
    return Math.ceil(hi) + 2;
}
function fzFind_bodyW(r, text, w, size, weight) {
    const f = { family: 'Roboto', weight: weight || '400', size }, n = r.wrap(String(text || ''), f, w).length;
    if (n < 2) return w;
    let lo = w * 0.5, hi = w;
    for (let i = 0; i < 12; i++) { const mid = (lo + hi) / 2; if (r.wrap(String(text), f, mid).length === n) hi = mid; else lo = mid; }
    return Math.ceil(hi) + 2;
}
// A true circle (fillRoundRect's quadratic corners make a squircle), traced like any other fill.
function fzFind_disc(r, x, y, d, color) {
    const c = r.ctx; c.save(); c.beginPath(); c.arc(x + d / 2, y + d / 2, d / 2, 0, Math.PI * 2); c.fillStyle = color; c.fill(); c.restore();
    r._tr('fill', { x, y, w: d, h: d, color });
}
// Two short sentences read better on two lines of their own than wrapped mid-phrase.
function fzFind_sentences(r, text, w, size) {
    const t = String(text || '').trim(), parts = t.split(/(?<=[.!?])\s+/);
    if (parts.length !== 2) return t;
    const f = { family: 'Roboto', weight: '400', size };
    if (r.textWidth(t, f) <= w * 0.97) return t;
    return parts.every(p => r.textWidth(p, f) <= w * 0.97) ? parts.join('\n') : t;
}
function fzFind_fitLine(r, text, font, w, min) {
    let size = font.size; const t = String(text || '');
    while (size > min && r.textWidth(t, Object.assign({}, font, { size })) > w) size--;
    return Object.assign({}, font, { size });
}

// ---- findpros.e — THE QUOTE STACK -------------------------------------------------------------------
// One quote card, drawn around its centre (cx, cy) at angle `ang` (radians).
function fzFind_quote(r, q, cx, cy, w, h, ang, P, front) {
    const c = r.ctx, rad = Math.round(w * 0.07);
    c.save(); c.translate(cx, cy); c.rotate(ang);
    const x = -w / 2, y = -h / 2;
    fzFind_shadow(r, 'rgba(0,0,0,' + (front ? 0.38 : 0.26) + ')', Math.round(w * 0.12), Math.round(w * 0.04), () => r.fillRoundRect(x, y, w, h, rad, '#ffffff'));
    if (front) { c.save(); r.roundRectPath(x + 1.5, y + 1.5, w - 3, h - 3, rad); c.strokeStyle = P.gold || P.plum; c.lineWidth = Math.max(3, w * 0.012); c.stroke(); c.restore(); }
    const ink = mpReadable(mpMix(P.deep, '#000000', 0.3), '#ffffff', 7), muted = mpReadable(mpMix(P.deep, '#8a8f98', 0.6), '#ffffff', 4.6);
    // the tick, top-right: this quote is in
    const td = Math.round(w * 0.15), tx = x + w - td - w * 0.07, ty = y + w * 0.07;
    fzFind_disc(r, tx, ty, td, P.gold || P.plum);
    r.drawIconPath('M5 12l5 5L20 7', tx + td * 0.2, ty + td * 0.2, td * 0.6, P.gold ? mpReadable(P.deep, P.gold, 4.5) : '#ffffff', 3);
    // the content, centred: avatar, label, service, two quiet bars where the detail would be
    const ad = Math.round(w * 0.3), ls = Math.max(13, Math.round(w * 0.055)), ss = Math.round(w * 0.088), bh = Math.max(6, Math.round(w * 0.04));
    const tot = ad + w * 0.07 + ls + w * 0.035 + ss + w * 0.08 + bh * 2 + bh * 1.4;
    let yy = y + Math.max(w * 0.2, (h - tot) / 2 + w * 0.03);
    const avCol = [P.deep, P.plum, mpMix(P.deep, P.plum, 0.5)][q.i % 3];
    fzFind_disc(r, -ad / 2, yy, ad, avCol);
    const af = { family: 'Oswald', weight: '700', size: Math.round(ad * 0.38) };
    r.drawLines([String(q.ini || '').toUpperCase().slice(0, 3)], af, -ad / 2, yy + (ad - af.size) / 2 - af.size * 0.06, ad, { color: '#ffffff', align: 'center' });
    yy += ad + w * 0.07;
    mpTrack(r, Math.round(ls * 0.16), () => r.drawLines([String(q.label || '').toUpperCase()], { family: 'Oswald', weight: '500', size: ls }, x + w * 0.08, yy, w * 0.84, { color: muted, align: 'center' }));
    yy += ls + w * 0.035;
    const sf = fzFind_fitLine(r, q.service, { family: 'Roboto', weight: '700', size: ss }, w * 0.84, Math.round(ss * 0.7));
    r.drawLines([String(q.service || '')], sf, x + w * 0.08, yy, w * 0.84, { color: ink, align: 'center' });
    yy += ss + w * 0.08;
    r.fillRoundRect(-w * 0.3, yy, w * 0.6, bh, bh / 2, P.line);
    r.fillRoundRect(-w * 0.19, yy + bh * 2.4, w * 0.38, bh, bh / 2, P.line);
    c.restore();
}
// Three cards fanned across a stage centred on cx, with their top at y. Returns the stage height.
function fzFind_fan(r, v, cx, y, stageW, P, draw) {
    const ini = [v.a1, v.a2, v.a3].map(t => String(t || '').trim()).filter(Boolean);
    const n = Math.max(1, ini.length), cw = Math.round(stageW * (n === 3 ? 0.355 : 0.42)), ch = Math.round(cw * 1.12);
    const ang = 0.12, drop = Math.round(ch * 0.07);
    const H = ch + drop + Math.round(cw * 0.12);
    if (draw === false) return { h: H, cw, ch };
    const qs = ini.map((t, i) => ({ ini: t, i, label: (v.qlabel || 'Quote') + ' ' + (i + 1), service: v.service }));
    const spread = stageW * 0.32, mid = y + ch / 2 + Math.round(cw * 0.04);
    if (n === 3) {
        fzFind_quote(r, qs[0], cx - spread, mid + drop, cw, ch, -ang, P, false);
        fzFind_quote(r, qs[2], cx + spread, mid + drop, cw, ch, ang, P, false);
        fzFind_quote(r, qs[1], cx, mid - drop * 0.3, Math.round(cw * 1.06), Math.round(ch * 1.06), 0, P, true);
    } else if (n === 2) {
        fzFind_quote(r, qs[0], cx - stageW * 0.2, mid + drop, cw, ch, -ang * 0.7, P, false);
        fzFind_quote(r, qs[1], cx + stageW * 0.2, mid, cw, ch, ang * 0.5, P, true);
    } else fzFind_quote(r, qs[0], cx, mid, cw, ch, 0, P, true);
    return { h: H, cw, ch };
}
FRESH['findpros.e'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h, cta = fzFind_cta(P);
    if (W > H * 1.2) return fzFind_quotesWide(r, v, a, P, cta);
    r.fillBg(P.paper);
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, true, pad, top - 6, 56);
    let y = top + 56 + pV(56);
    const G = mpGrow(), eb = pT(26), sz = Math.round(pT(32) * Math.min(G, 1.06));
    // stage: the fan, scaled so the cards keep a sensible share of the canvas
    let stageW = iW * (PG && PG.story ? 1.04 : 0.98);
    let fan = fzFind_fan(r, v, W / 2, 0, stageW, P, false);
    const gapF = pV(84);                                  // fan to footer
    const room = fy - gapF - y;
    const subT = fzFind_sentences(r, v.sub, iW, sz);
    let subH = mpBody(r, subT, 0, 0, iW, sz, P.muted, 2, '400', false);
    const headRoom = () => room - eb - pV(22) - pV(26) - subH - pV(50) - fan.h;
    let hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(100), headRoom()), Math.round(pT(100) * G), 44);
    while (hf.size < pT(64) && stageW > iW * 0.8) { stageW -= iW * 0.04; fan = fzFind_fan(r, v, W / 2, 0, stageW, P, false); hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(100), headRoom()), Math.round(pT(100) * G), 44); }
    if (hf.size < pT(60)) { subH = 0; hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(100), headRoom()), Math.round(pT(100) * G), 44); }
    const stack = eb + pV(22) + hf.totalH + (subH ? pV(26) + subH : 0) + pV(50) + fan.h;
    y += Math.max(0, (room - stack) * 0.45);
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.accLight, eb); y += eb + pV(22);
    mpHead(r, v.head, pad, y, fzFind_balance(r, v.head, iW, hf), hf.totalH + 2, P.ink, hf.size, hf.size); y += hf.totalH;
    if (subH) { y += pV(26); mpBody(r, subT, pad, y, subT.includes('\n') ? iW : fzFind_bodyW(r, subT, iW, sz), sz, P.muted, 2); y += subH; }
    y += pV(50);
    // the deep table the quotes land on: it starts a third of the way down the cards and runs off the bottom
    const tableY = Math.round(y + fan.ch * 0.42);
    r.rect(0, tableY, W, H - tableY, P.deep);
    r.ctx.save(); r.ctx.beginPath(); r.ctx.rect(0, tableY, W, H - tableY); r.ctx.clip();
    if (P.gold) r.radialGlow(W * 0.5, H, W * 0.7, pRgba(P.gold, 0.16), pRgba(P.gold, 0));
    else r.radialGlow(W * 0.5, H, W * 0.8, pRgba(P.plum, 0.4), pRgba(P.plum, 0));
    r.ctx.restore();
    fzFind_fan(r, v, W / 2, y, stageW, P);
    mpFooter(r, v, pad, fy, iW, btnSize, cta, P.onDarkSub, 'Request a Quote');
};
function fzFind_quotesWide(r, v, a, P, cta) {
    const W = r.w, H = r.h, pad = 60, tableX = Math.round(W * 0.53), colW = tableX - pad - 50;
    r.fillBg(P.paper);
    r.rect(tableX, 0, W - tableX, H, P.deep);
    r.ctx.save(); r.ctx.beginPath(); r.ctx.rect(tableX, 0, W - tableX, H); r.ctx.clip();
    r.radialGlow(tableX + (W - tableX) / 2, H, H * 0.9, pRgba(P.gold || P.plum, P.gold ? 0.16 : 0.4), pRgba(P.gold || P.plum, 0));
    r.ctx.restore();
    mpLogo(r, a, true, pad, pad - 8, 46);
    const btnSize = 24, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 30;
    let subH = mpBody(r, v.sub, 0, 0, colW, 21, P.muted, 2, '400', false);
    const avail = fy - 28 - y - 19 - 12;
    let hf = mpHeadMeasure(r, v.head, colW, Math.max(70, avail - subH - 14), 62, 30);
    if (hf.size < 40) { subH = 0; hf = mpHeadMeasure(r, v.head, colW, avail, 62, 30); }
    const stack = 19 + 12 + hf.totalH + (subH ? 14 + subH : 0);
    y += Math.max(0, (fy - 28 - y - stack) * 0.5);
    mpEyebrow(r, v.eyebrow, pad, y, colW, P.accLight, 19); y += 19 + 12;
    mpHead(r, v.head, pad, y, fzFind_balance(r, v.head, colW, hf), hf.totalH + 2, P.ink, hf.size, hf.size); y += hf.totalH + 14;
    if (subH) mpBody(r, v.sub, pad, y, fzFind_bodyW(r, v.sub, colW, 21), 21, P.muted, 2);
    mpFooter(r, v, pad, fy, colW, btnSize, P.ctaLight, P.muted, 'Request a Quote');
    const stageW = (W - tableX) * 0.84, fan = fzFind_fan(r, v, 0, 0, stageW, P, false);
    fzFind_fan(r, v, tableX + (W - tableX) / 2, (H - fan.h) / 2 + 6, stageW, P);
}

// ---- findpros.f — THE SEARCH BAR --------------------------------------------------------------------
// The field: a white pill with a magnifier, the prompt, the service in bold, a caret, and a round go
// button. Type shrinks to fit; nothing inside it is a second call to action (the arrow has no label).
function fzFind_field(r, v, x, y, w, h, P) {
    const c = r.ctx, rad = h / 2;
    c.save(); r.roundRectPath(x - h * 0.09, y - h * 0.09, w + h * 0.18, h * 1.18, rad * 1.18); c.fillStyle = 'rgba(255,255,255,0.10)'; c.fill(); c.restore();
    fzFind_shadow(r, 'rgba(0,0,0,0.4)', Math.round(h * 0.5), Math.round(h * 0.14), () => r.fillRoundRect(x, y, w, h, rad, '#ffffff'));
    const ink = mpReadable(mpMix(P.deep, '#000000', 0.3), '#ffffff', 7), muted = mpReadable(mpMix(P.deep, '#8a8f98', 0.6), '#ffffff', 4.6);
    const ic = Math.round(h * 0.36), ix = x + h * 0.36;
    r.drawIconPath('M10.5 4a6.5 6.5 0 1 1 0 13a6.5 6.5 0 0 1 0-13zM15.5 15.5L20 20', ix, y + (h - ic) / 2, ic, muted, 2.4);
    const go = Math.round(h * 0.72), gx = x + w - go - (h - go) / 2, gy = y + (h - go) / 2;
    fzFind_disc(r, gx, gy, go, P.gold || P.plum);
    r.drawIconPath('M5 12h14M13 6l6 6-6 6', gx + go * 0.25, gy + go * 0.25, go * 0.5, P.gold ? mpReadable(P.deep, P.gold, 4.5) : '#ffffff', 2.6);
    const tx = ix + ic + h * 0.24, tw = gx - h * 0.24 - tx;
    const ask = String(v.ask || '').trim(), svc = String(v.service || '').trim();
    let size = Math.round(h * 0.34);
    const fa = () => ({ family: 'Roboto', weight: '400', size }), fs = () => ({ family: 'Roboto', weight: '700', size });
    const width = () => (ask ? r.textWidth(ask + ' ', fa()) : 0) + r.textWidth(svc, fs()) + size * 0.3;
    while (size > 14 && width() > tw) size--;
    const ty = y + (h - size) / 2 - size * 0.04;
    let cx = tx;
    if (ask) { r.drawLines([ask], fa(), cx, ty, tw, { color: muted }); cx += r.textWidth(ask + ' ', fa()); }
    if (svc) { r.drawLines([svc], fs(), cx, ty, tw - (cx - tx), { color: ink }); cx += r.textWidth(svc, fs()); }
    r.rect(cx + size * 0.12, ty - size * 0.08, Math.max(3, size * 0.08), size * 1.16, P.gold || P.plum);   // the caret
}
// Chips in rows; returns the height used (at most `maxRows` rows).
function fzFind_chips(r, v, x, y, w, size, P, maxRows, draw) {
    const items = [v.k1, v.k2, v.k3, v.k4, v.k5, v.k6].map(t => String(t || '').trim()).filter(Boolean);
    const f = { family: 'Roboto', weight: '500', size }, padX = Math.round(size * 0.95), h = Math.round(size * 2.2), gap = Math.round(size * 0.55);
    const fill = mpMix(P.deep, '#ffffff', 0.12), edge = mpMix(P.deep, '#ffffff', 0.26), on = mpReadable('#ffffff', fill, 7);
    let cx = x, row = 0, used = 0;
    for (const t of items) {
        const cw = r.textWidth(t, f) + padX * 2;
        if (cx > x && cx + cw > x + w) { row++; cx = x; }
        if (row >= maxRows || cw > w) break;
        const cy = y + row * (h + gap);
        if (draw !== false) {
            r.fillRoundRect(cx, cy, cw, h, h / 2, fill);
            const c = r.ctx; c.save(); r.roundRectPath(cx + 1, cy + 1, cw - 2, h - 2, h / 2); c.strokeStyle = edge; c.lineWidth = 2; c.stroke(); c.restore();
            r.drawLines([t], f, cx + padX, cy + (h - size) / 2, cw - padX * 2 + 2, { color: on });
        }
        used = (row + 1) * h + row * gap;
        cx += cw + gap;
    }
    return used;
}
FRESH['findpros.f'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h, cta = fzFind_cta(P);
    if (W > H * 1.2) return fzFind_searchWide(r, v, a, P, cta);
    fzFind_bgDark(r, P, { x: W * 0.5, y: H * 0.52 });
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, false, pad, top - 6, 56);
    let y = top + 56 + pV(56);
    const room = fy - pV(56) - y;
    const G = mpGrow(), eb = pT(26), sz = Math.round(pT(32) * Math.min(G, 1.06)), cz = Math.round(pT(26) * Math.min(G, 1.08));
    const fh = Math.round(pV(124) * (PG && PG.story ? 0.96 : 1));
    const lbz = pT(22);
    let rows = 2, chipsH = fzFind_chips(r, v, 0, 0, iW, cz, P, rows, false);
    const subT = fzFind_sentences(r, v.sub, iW, sz);
    let subH = mpBody(r, subT, 0, 0, iW, sz, P.onDarkSub, 2, '400', false);
    const block = () => fh + pV(48) + (chipsH ? lbz + pV(20) + chipsH : 0) + (subH ? pV(48) + subH : 0);
    const measure = () => mpHeadMeasure(r, v.head, iW, Math.max(pV(100), room - eb - pV(22) - pV(54) - block()), Math.round(pT(110) * G), 44);
    let hf = measure();
    if (hf.size < pT(64) && rows > 1) { rows = 1; chipsH = fzFind_chips(r, v, 0, 0, iW, cz, P, rows, false); hf = measure(); }
    if (hf.size < pT(60)) { subH = 0; hf = measure(); }
    const stack = eb + pV(22) + hf.totalH + pV(54) + block();
    y += Math.max(0, (room - stack) * 0.5);
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.accDark, eb); y += eb + pV(22);
    mpHead(r, v.head, pad, y, fzFind_balance(r, v.head, iW, hf), hf.totalH + 2, P.onDark, hf.size, hf.size); y += hf.totalH + pV(54);
    fzFind_field(r, v, pad, y, iW, fh, P); y += fh + pV(48);
    if (chipsH) {
        mpTrack(r, Math.round(lbz * 0.14), () => r.drawLines([String(v.chipsLabel || '').toUpperCase()], { family: 'Oswald', weight: '500', size: lbz }, pad, y, iW, { color: P.onDarkSub }));
        y += lbz + pV(20);
        fzFind_chips(r, v, pad, y, iW, cz, P, rows); y += chipsH;
    }
    if (subH) { y += pV(48); mpBody(r, subT, pad, y, subT.includes('\n') ? iW : fzFind_bodyW(r, subT, iW, sz), sz, P.onDarkSub, 2); }
    mpFooter(r, v, pad, fy, iW, btnSize, cta, P.onDarkSub, 'Request a Quote');
};
function fzFind_searchWide(r, v, a, P, cta) {
    const W = r.w, H = r.h, pad = 60, iW = W - pad * 2;
    fzFind_bgDark(r, P, { x: W * 0.55, y: H * 0.6 });
    mpLogo(r, a, false, pad, pad - 8, 46);
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad + 6 - btnH;
    let y = pad + 46 + 28;
    const fh = 92, chipsH = fzFind_chips(r, v, 0, 0, iW * 0.62, 18, P, 1, false);
    const hf = mpHeadMeasure(r, v.head, iW * 0.8, Math.max(56, fy - 28 - y - 18 - 12 - fh - 26), 74, 30);
    mpEyebrow(r, v.eyebrow, pad, y, iW * 0.6, P.accDark, 18); y += 18 + 12;
    mpHead(r, v.head, pad, y, fzFind_balance(r, v.head, iW * 0.8, hf), hf.totalH + 2, P.onDark, hf.size, hf.size); y += hf.totalH;
    const fyField = y + Math.max(22, (fy - 26 - y - fh) / 2);
    fzFind_field(r, v, pad, fyField, iW, fh, P);
    // the chips beside the button on the last row; the button keeps the right-hand end
    const b = mpButton(r, v.cta || 'Request a Quote', pad + iW, fy, btnSize, cta, { align: 'right', maxW: iW * 0.4 });
    if (chipsH) fzFind_chips(r, v, pad, fy + (b.h - chipsH) / 2, iW - b.w - 30, 18, P, 1);
}

// ---- hub -------------------------------------------------------------------------------------------------
// ===================== HUB (SME Hub · Community) — fresh, December 2026 =====================
//   hub.d  The Chat Thread  light — a short drawn conversation in a Hub forum (initials avatars, no
//                                   photos): a question at 23:04, an answer by 07:12. The headline says it.
//   hub.e  The Invite Pass  dark  — a membership pass, drawn: lanyard slot, perforation with side
//                                   notches, a holder line waiting for your name, a stub with what's inside.
// Built on the mp* toolkit (mpPal / mpHead / mpButton …) so any Brand Kit renders legibly.
// All text colours are solid hex.

// ---- shared bits ------------------------------------------------------------------------------------
function fzHub_cta(P) { return P.gold ? P.ctaDark : pSolid(P.deep, P.plum, '#ffffff'); }
function fzHub_shadow(r, color, blur, oy, fn) {
    const c = r.ctx; c.save(); c.shadowColor = color; c.shadowBlur = blur; c.shadowOffsetY = oy;
    try { fn(); } finally { c.restore(); }
}
function fzHub_disc(r, x, y, d, color) {
    const c = r.ctx; c.save(); c.beginPath(); c.arc(x + d / 2, y + d / 2, d / 2, 0, Math.PI * 2); c.fillStyle = color; c.fill(); c.restore();
    r._tr('fill', { x, y, w: d, h: d, color });
}
function fzHub_balance(r, text, w, hf) {
    if (!hf || hf.lines.length < 2) return w;
    let lo = w * 0.55, hi = w;
    for (let i = 0; i < 12; i++) {
        const mid = (lo + hi) / 2, t = mpHeadMeasure(r, text, mid, 99999, hf.size, hf.size);
        if (t.size === hf.size && t.lines.length === hf.lines.length) hi = mid; else lo = mid;
    }
    return Math.ceil(hi) + 2;
}
function fzHub_bodyW(r, text, w, size, weight) {
    const f = { family: 'Roboto', weight: weight || '400', size }, n = r.wrap(String(text || ''), f, w).length;
    if (n < 2) return w;
    let lo = w * 0.5, hi = w;
    for (let i = 0; i < 12; i++) { const mid = (lo + hi) / 2; if (r.wrap(String(text), f, mid).length === n) hi = mid; else lo = mid; }
    return Math.ceil(hi) + 2;
}
// A two-sentence headline breaks between its sentences when that costs (almost) no size.
function fzHub_headText(r, text, w, maxH, max, min) {
    const t = String(text || '').trim(), parts = t.split(/(?<=[.!?])\s+/);
    const base = mpHeadMeasure(r, t, w, maxH, max, min);
    if (parts.length !== 2) return { text: t, hf: base };
    const sp = parts.join('\n'), hs = mpHeadMeasure(r, sp, w, maxH, max, min);
    return hs.size >= base.size * 0.9 ? { text: sp, hf: hs } : { text: t, hf: base };
}
function fzHub_ini(name) {
    const p = String(name || '').replace(/[^A-Za-zÀ-ɏ\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
    return ((p[0] || '')[0] || '').toUpperCase() + ((p[1] || '')[0] || '').toUpperCase();
}

// ---- hub.d — THE CHAT THREAD ------------------------------------------------------------------------
function fzHub_msgs(v) {
    return [1, 2, 3].map(i => ({ name: String(v['n' + i] || '').trim(), time: String(v['t' + i] || '').trim(), text: String(v['m' + i] || '').trim(), i }))
        .filter(m => m.text).map((m, k, all) => Object.assign(m, { mine: k === all.length - 1 && all.length > 1 && /^you$/i.test(m.name) }));
}
// The thread inside a white panel: header (forum name + member dots), messages, a typing indicator.
// size = bubble type size; everything scales from it. Returns the panel height.
function fzHub_thread(r, v, msgs, x, y, w, size, P, draw, noTyping) {
    const ip = Math.round(size * 1.05), ad = Math.round(size * 1.9), gap = Math.round(size * 0.95);
    const bf = { family: 'Roboto', weight: '400', size }, mf = { family: 'Roboto', weight: '500', size: Math.max(13, Math.round(size * 0.6)) };
    const bubMax = Math.round((w - ip * 2 - ad - size * 0.6) * 0.86), bpx = Math.round(size * 0.75), bpy = Math.round(size * 0.55);
    const hz = Math.max(14, Math.round(size * 0.68)), headH = Math.round(hz * 3.1);
    const ink = mpReadable(mpMix(P.deep, '#000000', 0.3), '#ffffff', 7), muted = mpReadable(mpMix(P.deep, '#8a8f98', 0.6), '#ffffff', 4.6);
    const inFill = mpMix('#ffffff', P.deep, 0.075), inInk = mpReadable(ink, inFill, 7);
    const rows = msgs.map(m => {
        const lines = r.wrap(m.text, bf, fzHub_bodyW(r, m.text, bubMax - bpx * 2, size)).slice(0, 4);
        const bw = Math.min(bubMax, Math.max.apply(null, lines.map(l => r.textWidth(l, bf))) + bpx * 2);
        const bh = Math.round(lines.length * size * 1.32 + bpy * 2 - size * 0.32);
        return { m, lines, bw, bh, h: mf.size + Math.round(size * 0.35) + bh };
    });
    const typH = noTyping ? -gap : Math.round(size * 1.7);
    const bodyH = rows.reduce((s, rw) => s + rw.h + gap, 0) + typH;
    const H = headH + ip + bodyH + ip;
    if (draw === false) return H;
    fzHub_shadow(r, 'rgba(0,0,0,0.14)', Math.round(size * 1.6), Math.round(size * 0.45), () => r.fillRoundRect(x, y, w, H, Math.round(size * 0.9), '#ffffff'));
    // header: # forum name, and three overlapping member dots on the right
    const hy = y + (headH - hz) / 2;
    r.drawLines(['#'], { family: 'Roboto', weight: '700', size: hz }, x + ip, hy, hz, { color: P.gold ? P.deep : P.plum });
    r.drawLines([String(v.group || '')], { family: 'Roboto', weight: '700', size: hz }, x + ip + hz * 0.9, hy, w - ip * 2 - hz * 5, { color: ink });
    const dd = Math.round(hz * 1.6), cols = [P.deep, P.plum, mpMix(P.deep, P.plum, 0.5)];
    for (let i = 2; i >= 0; i--) { const dx = x + w - ip - dd - i * dd * 0.62; fzHub_disc(r, dx - 2, y + (headH - dd) / 2 - 2, dd + 4, '#ffffff'); fzHub_disc(r, dx, y + (headH - dd) / 2, dd, cols[i]); }
    r.strokeLine(x, y + headH, x + w, y + headH, P.line, 2);
    let yy = y + headH + ip;
    const avCols = [P.deep, P.plum, mpMix(P.deep, P.plum, 0.5)];
    rows.forEach((rw, k) => {
        const m = rw.m, mine = m.mine;
        const meta = [m.name, m.time].filter(Boolean).join('  ·  ');
        const ax = mine ? x + w - ip - ad : x + ip, bx = mine ? ax - Math.round(size * 0.6) - rw.bw : ax + ad + Math.round(size * 0.6);
        r.drawLines([meta], mf, mine ? bx : bx, yy, rw.bw, { color: muted, align: mine ? 'right' : 'left' });
        const by = yy + mf.size + Math.round(size * 0.35);
        const fill = mine ? (P.gold ? P.deep : P.deep) : inFill, on = mine ? '#ffffff' : inInk;
        const br = Math.round(size * 0.75);
        r.fillRoundRect(bx, by, rw.bw, rw.bh, mine ? { tl: br, tr: Math.round(br * 0.25), br, bl: br } : { tl: Math.round(br * 0.25), tr: br, br, bl: br }, fill);
        r.drawLines(rw.lines, bf, bx + bpx, by + bpy, rw.bw - bpx * 2 + 2, { color: on, lineHeight: 1.32 });
        // the avatar sits level with the bottom of its bubble
        const avY = by + rw.bh - ad, ac = avCols[(m.i - 1) % 3];
        fzHub_disc(r, ax, avY, ad, mine ? (P.gold || P.plum) : ac);
        const ini = mine ? fzHub_ini(v.youIni || 'You') : fzHub_ini(m.name);
        const af = { family: 'Oswald', weight: '700', size: Math.round(ad * 0.4) };
        r.drawLines([ini || '•'], af, ax, avY + (ad - af.size) / 2 - af.size * 0.05, ad, { color: mine && P.gold ? mpReadable(P.deep, P.gold, 4.5) : '#ffffff', align: 'center' });
        yy += rw.h + gap; void k;
    });
    // somebody else is typing
    if (noTyping) return H;
    const tw = Math.round(size * 2.9);
    r.fillRoundRect(x + ip + ad + Math.round(size * 0.6), yy, tw, typH, typH / 2, inFill);
    const dot = Math.round(size * 0.3);
    for (let i = 0; i < 3; i++) fzHub_disc(r, x + ip + ad + Math.round(size * 0.6) + tw / 2 - dot * 1.9 + i * dot * 1.4, yy + (typH - dot) / 2, dot, mpMix(muted, inFill, i * 0.25));
    return H;
}
FRESH['hub.d'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzHub_chatWide(r, v, a, P);
    r.fillBg(P.paper);
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, true, pad, top - 6, 56);
    let y = top + 56 + pV(56);
    const room = fy - pV(56) - y;
    const G = mpGrow(), eb = pT(26), sz = Math.round(pT(32) * Math.min(G, 1.06));
    const all = fzHub_msgs(v), bzMax = Math.round(pT(28) * (PG && PG.story ? 1.16 : 1));
    const subFull = mpBody(r, v.sub, 0, 0, iW, sz, P.muted, 2, '400', false);
    let msgs = all, bz = bzMax, subH = subFull, noTyp = false;
    const measure = () => {
        const th = fzHub_thread(r, v, msgs, 0, 0, iW, bz, P, false, noTyp);
        const hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(100), room - eb - pV(22) - (subH ? pV(24) + subH : 0) - pV(48) - th), Math.round(pT(96) * G), 44);
        return { th, hf };
    };
    // degrade gracefully: smaller bubbles first, then the supporting line, the typing dots, a message
    const plans = [[1, 0, 3, 0.8], [1, 1, 3, 0.8], [0, 0, 3, 0.86], [0, 1, 3, 0.82], [0, 1, 2, 0.82]];
    let m = null;
    for (const [keepSub, dropTyp, n, minK] of plans) {
        subH = keepSub ? subFull : 0; noTyp = !!dropTyp; msgs = all.slice(0, n);
        for (bz = bzMax; bz >= Math.round(bzMax * minK); bz--) { m = measure(); if (m.hf.size >= pT(60)) break; }
        if (m.hf.size >= pT(60)) break;
    }
    const stack = eb + pV(22) + m.hf.totalH + (subH ? pV(24) + subH : 0) + pV(48) + m.th;
    y += Math.max(0, (room - stack) * 0.5);
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.accLight, eb); y += eb + pV(22);
    const ht = fzHub_headText(r, v.head, iW, m.hf.totalH + 1, m.hf.size, m.hf.size);
    mpHead(r, ht.text, pad, y, ht.text.includes('\n') ? iW : fzHub_balance(r, v.head, iW, m.hf), m.hf.totalH + 2, P.ink, m.hf.size, m.hf.size); y += m.hf.totalH;
    if (subH) { y += pV(24); mpBody(r, v.sub, pad, y, fzHub_bodyW(r, v.sub, iW, sz), sz, P.muted, 2); y += subH; }
    y += pV(48);
    // a deep band behind the lower half of the thread anchors it and carries the button
    const bandY = Math.round(y + m.th * 0.55);
    r.rect(0, bandY, W, H - bandY, P.deep);
    r.ctx.save(); r.ctx.beginPath(); r.ctx.rect(0, bandY, W, H - bandY); r.ctx.clip();
    r.radialGlow(W * 0.85, H, W * 0.8, pRgba(P.gold || P.plum, P.gold ? 0.16 : 0.4), pRgba(P.gold || P.plum, 0));
    r.ctx.restore();
    fzHub_thread(r, v, msgs, pad, y, iW, bz, P, true, noTyp);
    mpFooter(r, v, pad, fy, iW, btnSize, fzHub_cta(P), P.onDarkSub, 'Join the community');
};
function fzHub_chatWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 60, bandX = Math.round(W * 0.5), colW = bandX - pad - 40;
    r.fillBg(P.paper);
    r.rect(bandX + 120, 0, W - bandX - 120, H, P.deep);
    mpLogo(r, a, true, pad, pad - 8, 46);
    const btnSize = 24, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 30;
    let subH = mpBody(r, v.sub, 0, 0, colW, 21, P.muted, 2, '400', false);
    const avail = fy - 28 - y - 19 - 12;
    let hf = mpHeadMeasure(r, v.head, colW, Math.max(70, avail - subH - 14), 60, 30);
    if (hf.size < 40) { subH = 0; hf = mpHeadMeasure(r, v.head, colW, avail, 60, 30); }
    const stack = 19 + 12 + hf.totalH + (subH ? 14 + subH : 0);
    y += Math.max(0, (fy - 28 - y - stack) * 0.5);
    mpEyebrow(r, v.eyebrow, pad, y, colW, P.accLight, 19); y += 19 + 12;
    const ht = fzHub_headText(r, v.head, colW, hf.totalH + 1, hf.size, hf.size);
    mpHead(r, ht.text, pad, y, ht.text.includes('\n') ? colW : fzHub_balance(r, v.head, colW, hf), hf.totalH + 2, P.ink, hf.size, hf.size); y += hf.totalH + 14;
    if (subH) mpBody(r, v.sub, pad, y, fzHub_bodyW(r, v.sub, colW, 21), 21, P.muted, 2);
    mpFooter(r, v, pad, fy, colW, btnSize, P.ctaLight, P.muted, 'Join the community');
    // the thread, straddling the edge of the deep band
    const tx = bandX, tw = W - pad - tx;
    let msgs = fzHub_msgs(v), bz = 20, th = fzHub_thread(r, v, msgs, 0, 0, tw, bz, P, false);
    while (th > H - 70 && bz > 15) { bz--; th = fzHub_thread(r, v, msgs, 0, 0, tw, bz, P, false); }
    if (th > H - 70 && msgs.length > 2) { msgs = msgs.slice(0, 2); th = fzHub_thread(r, v, msgs, 0, 0, tw, bz, P, false); }
    fzHub_thread(r, v, msgs, tx, Math.max(36, (H - th) / 2 + 8), tw, bz, P);
}

// ---- hub.e — THE INVITE PASS ------------------------------------------------------------------------
// The pass outline: rounded card, two half-round notches on the perforation, and a lanyard slot.
// `vert` = notches on the left/right edges at `n`; otherwise on the top/bottom edges at `n`.
function fzHub_passPath(c, x, y, w, h, rad, vert, n, nr, slot) {
    c.beginPath();
    c.moveTo(x + rad, y);
    if (!vert) { c.lineTo(n - nr, y); c.arc(n, y, nr, Math.PI, 0, true); }
    c.lineTo(x + w - rad, y); c.arcTo(x + w, y, x + w, y + rad, rad);
    if (vert) { c.lineTo(x + w, n - nr); c.arc(x + w, n, nr, -Math.PI / 2, Math.PI / 2, true); }
    c.lineTo(x + w, y + h - rad); c.arcTo(x + w, y + h, x + w - rad, y + h, rad);
    if (!vert) { c.lineTo(n + nr, y + h); c.arc(n, y + h, nr, 0, Math.PI, true); }
    c.lineTo(x + rad, y + h); c.arcTo(x, y + h, x, y + h - rad, rad);
    if (vert) { c.lineTo(x, n + nr); c.arc(x, n, nr, Math.PI / 2, -Math.PI / 2, true); }
    c.lineTo(x, y + rad); c.arcTo(x, y, x + rad, y, rad);
    c.closePath();
    if (slot) {
        const s = slot, sr = Math.min(s.w, s.h) / 2;
        if (s.w >= s.h) { c.moveTo(s.x + sr, s.y); c.lineTo(s.x + s.w - sr, s.y); c.arc(s.x + s.w - sr, s.y + sr, sr, -Math.PI / 2, Math.PI / 2); c.lineTo(s.x + sr, s.y + s.h); c.arc(s.x + sr, s.y + sr, sr, Math.PI / 2, Math.PI * 1.5); }
        else { c.moveTo(s.x + s.w, s.y + sr); c.lineTo(s.x + s.w, s.y + s.h - sr); c.arc(s.x + sr, s.y + s.h - sr, sr, 0, Math.PI); c.lineTo(s.x, s.y + sr); c.arc(s.x + sr, s.y + sr, sr, Math.PI, Math.PI * 2); }
        c.closePath();
    }
}
// Draw the pass body (+ stub tint). Returns nothing; the caller writes on it afterwards.
function fzHub_passBody(r, x, y, w, h, P, vert, n, slot, stubFill) {
    const c = r.ctx, rad = Math.round(Math.min(w, h) * 0.045), nr = Math.round(Math.min(w, h) * 0.04);
    const paper = '#ffffff';
    c.save(); c.shadowColor = 'rgba(0,0,0,0.38)'; c.shadowBlur = Math.round(w * 0.06); c.shadowOffsetY = Math.round(w * 0.022);
    fzHub_passPath(c, x, y, w, h, rad, vert, n, nr, slot); c.fillStyle = paper; c.fill('evenodd'); c.restore();
    r._tr('fill', { x, y, w, h, color: paper });
    // the stub: tinted, clipped to the pass outline
    c.save(); fzHub_passPath(c, x, y, w, h, rad, vert, n, nr, slot); c.clip('evenodd');
    if (vert) r.rect(x, n, w, y + h - n, stubFill); else r.rect(n, y, x + w - n, h, stubFill);
    c.restore();
    // the perforation
    c.save(); c.setLineDash([Math.max(6, nr * 0.35), Math.max(6, nr * 0.35)]); c.strokeStyle = mpMix(stubFill, P.deep, 0.28); c.lineWidth = Math.max(2, nr * 0.09);
    c.beginPath(); if (vert) { c.moveTo(x + nr * 1.5, n); c.lineTo(x + w - nr * 1.5, n); } else { c.moveTo(n, y + nr * 1.5); c.lineTo(n, y + h - nr * 1.5); }
    c.stroke(); c.restore();
}
// A barcode, deterministic, in deep ink.
function fzHub_barcode(r, x, y, w, h, color) {
    const pat = [2, 1, 1, 3, 1, 2, 1, 1, 2, 3, 1, 1, 2, 1, 3, 1, 1, 2, 1, 2, 3, 1, 1, 2, 1, 1, 3, 2, 1, 1, 2, 1];
    const total = pat.reduce((s, n, i) => s + n + (i % 2 ? 0 : 0), 0) + pat.length * 1.2;
    const u = w / total; let xx = x;
    const c = r.ctx; c.save(); c.fillStyle = color;
    pat.forEach((n, i) => { if (i % 2 === 0) c.fillRect(xx, y, n * u, h); xx += n * u + u * 1.2; });
    c.restore();
}
// Ticks list for the stub.
function fzHub_ticks(r, items, x, y, w, size, P, draw) {
    items = items.filter(t => String(t || '').trim());
    const f = { family: 'Roboto', weight: '500', size }, d = Math.round(size * 1.15), gap = Math.round(size * 0.55);
    const ink = mpReadable(mpMix(P.deep, '#000000', 0.3), '#ffffff', 7);
    let yy = y;
    items.forEach((t, i) => {
        const lines = r.wrap(String(t), f, w - d - size * 0.6).slice(0, 2), h = Math.max(d, lines.length * size * 1.28);
        if (draw !== false) {
            fzHub_disc(r, x, yy + (Math.min(h, size * 1.28) - d) / 2, d, P.gold || P.plum);
            r.drawIconPath('M5 12l5 5L20 7', x + d * 0.2, yy + (Math.min(h, size * 1.28) - d) / 2 + d * 0.2, d * 0.6, P.gold ? mpReadable(P.deep, P.gold, 4.5) : '#ffffff', 3);
            r.drawLines(lines, f, x + d + size * 0.6, yy, w - d - size * 0.6, { color: ink, lineHeight: 1.28 });
        }
        yy += h + (i < items.length - 1 ? gap : 0);
    });
    return yy - y;
}
function fzHub_label(r, text, x, y, w, size, color, align) {
    mpTrack(r, Math.round(size * 0.16), () => r.drawLines([String(text || '').toUpperCase()], { family: 'Oswald', weight: '500', size }, x, y, w, { color, align: align || 'left' }));
}
FRESH['hub.e'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h, cta = fzHub_cta(P);
    if (W > H * 1.2) return fzHub_passWide(r, v, a, P, cta);
    r.linearGradient(0, 0, W, H, [[0, P.deep2], [1, P.deep]], 'bottom');
    r.radialGlow(W * 0.5, H * 0.45, Math.max(W, H) * 0.6, pRgba(P.plum, 0.4), pRgba(P.plum, 0));
    if (P.gold) r.radialGlow(W, 0, Math.max(W, H) * 0.45, pRgba(P.gold, 0.14), pRgba(P.gold, 0));
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, false, pad, top - 6, 56);
    let y = top + 56 + pV(48);
    const G = mpGrow(), kz = Math.round(pT(44) * Math.min(G, 1.1));
    const kicker = String(v.kicker || '').trim();
    const kH = kicker ? Math.round(kz * 1.1) + pV(26) : 0;
    const passY = y + kH, passBottom = fy - pV(52), passH = passBottom - passY;
    // inside the pass
    const ip = Math.round(iW * 0.07), pw = iW - ip * 2;
    const slotH = Math.round(iW * 0.035), slotTop = Math.round(ip * 0.55), lz = Math.round(pT(20) * Math.min(G, 1.08));
    const hz = Math.round(pT(19) * Math.min(G, 1.08)), hv = Math.round(pT(30) * Math.min(G, 1.08)), tz = Math.round(pT(26) * Math.min(G, 1.08));
    const items = [v.i1, v.i2, v.i3];
    let tickItems = items, ticksH = fzHub_ticks(r, items, 0, 0, pw * 0.62, tz, P, false);
    const holderH = hz + Math.round(hv * 0.5) + hv + Math.round(hv * 0.3);
    const fixed = () => slotTop + slotH + Math.round(ip * 0.7) + lz + pV(24) + pV(36) + holderH + ip * 0.8 + (ticksH ? ip * 0.8 + ticksH : Math.round(ip * 2.2)) + ip;
    let hf = mpHeadMeasure(r, v.head, pw, Math.max(pV(110), passH - fixed()), Math.round(pT(92) * G), 40);
    if (hf.size < pT(50) && ticksH) { tickItems = items.slice(0, 2); ticksH = fzHub_ticks(r, tickItems, 0, 0, pw * 0.62, tz, P, false); hf = mpHeadMeasure(r, v.head, pw, Math.max(pV(110), passH - fixed()), Math.round(pT(92) * G), 40); }
    // spare height goes into the pass's breathing room, split above and below the headline
    const spare = Math.max(0, passH - fixed() - hf.totalH);
    if (kicker) r.drawLines([kicker], { family: 'Newsreader', weight: '600', size: kz }, pad, y, iW, { color: P.onDark });
    const px = pad, pwid = iW;
    let yy = passY + slotTop + slotH + Math.round(ip * 0.7) + spare * 0.25;
    const headY = yy + lz + pV(24);
    const holderY = headY + hf.totalH + pV(36) + spare * 0.35;
    const perfY = Math.round(holderY + holderH + ip * 0.8 + spare * 0.2);
    const stubFill = mpMix('#ffffff', P.deep, 0.06);
    fzHub_passBody(r, px, passY, pwid, passH, P, true, perfY, { x: px + pwid / 2 - pwid * 0.08, y: passY + slotTop, w: pwid * 0.16, h: slotH }, stubFill);
    const ink = mpReadable(mpMix(P.deep, '#000000', 0.3), '#ffffff', 7), muted = mpReadable(mpMix(P.deep, '#8a8f98', 0.6), '#ffffff', 4.6);
    const acc = mpReadable(P.gold ? P.deep : P.plum, '#ffffff', 4.5);
    // eyebrow row
    fzHub_label(r, v.pill, px + ip, yy, pw * 0.62, lz, acc);
    fzHub_label(r, v.brand, px + ip, yy, pw, lz, muted, 'right');
    // the headline
    mpHead(r, v.head, px + ip, headY, fzHub_balance(r, v.head, pw, hf), hf.totalH + 2, ink, hf.size, hf.size);
    // holder | price
    const colA = Math.round(pw * 0.6);
    fzHub_label(r, v.holderLabel, px + ip, holderY, colA, hz, muted);
    fzHub_label(r, v.priceLabel, px + ip + colA + pw * 0.06, holderY, pw - colA - pw * 0.06, hz, muted);
    const vy = holderY + hz + Math.round(hv * 0.5);
    r.drawLines([String(v.holder || '')], { family: 'Newsreader', weight: '500', size: hv }, px + ip, vy, colA - ip * 0.5, { color: muted });
    r.strokeLine(px + ip, vy + hv * 1.22, px + ip + colA - ip * 0.4, vy + hv * 1.22, mpMix('#ffffff', P.deep, 0.35), 2);
    r.drawLines([String(v.price || '')], { family: 'Roboto', weight: '700', size: hv }, px + ip + colA + pw * 0.06, vy, pw - colA - pw * 0.06, { color: ink });
    // the stub
    const stubTop = perfY + Math.round(ip * 0.8), stubH = passY + passH - stubTop - ip;
    if (ticksH) fzHub_ticks(r, tickItems, px + ip, stubTop + Math.max(0, (stubH - ticksH) / 2), pw * 0.62, tz, P);
    const bcW = pw * 0.3, bcH = Math.min(stubH, Math.round(pw * 0.16));
    fzHub_barcode(r, px + ip + pw - bcW, stubTop + (stubH - bcH) / 2, bcW, bcH, P.deep);
    mpFooter(r, v, pad, fy, iW, btnSize, cta, P.onDarkSub, 'Join the community');
};
function fzHub_passWide(r, v, a, P, cta) {
    const W = r.w, H = r.h, pad = 60, colW = Math.round(W * 0.38);
    r.linearGradient(0, 0, W, H, [[0, P.deep2], [1, P.deep]], 'bottom');
    r.radialGlow(W * 0.72, H * 0.5, W * 0.5, pRgba(P.plum, 0.4), pRgba(P.plum, 0));
    mpLogo(r, a, false, pad, pad - 8, 46);
    const btnSize = 24, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 34;
    const kicker = String(v.kicker || '').trim(), kz = 34;
    const hf = mpHeadMeasure(r, v.head, colW, Math.max(80, fy - 30 - y - (kicker ? kz + 16 : 0)), 50, 26);
    const stack = (kicker ? kz * 1.1 + 16 : 0) + hf.totalH;
    y += Math.max(0, (fy - 30 - y - stack) * 0.5);
    if (kicker) { r.drawLines([kicker], { family: 'Newsreader', weight: '600', size: kz }, pad, y, colW, { color: P.onDark }); y += kz * 1.1 + 16; }
    mpHead(r, v.head, pad, y, fzHub_balance(r, v.head, colW, hf), hf.totalH + 2, P.onDark, hf.size, hf.size);
    mpFooter(r, v, pad, fy, colW, btnSize, cta, P.onDarkSub, 'Join the community');
    // the pass, landscape: main part left, stub right, perforation between
    const px = pad + colW + 50, pw = W - pad - px, ph = Math.min(H - 150, Math.round(pw * 0.62)), py = Math.round((H - ph) / 2 + 14);
    const perfX = Math.round(px + pw * 0.68), ip = Math.round(ph * 0.1);
    const stubFill = mpMix('#ffffff', P.deep, 0.06);
    fzHub_passBody(r, px, py, pw, ph, P, false, perfX, { x: px + ip * 0.45, y: py + ph / 2 - ph * 0.09, w: Math.round(ph * 0.035) * 2, h: ph * 0.18 }, stubFill);
    const ink = mpReadable(mpMix(P.deep, '#000000', 0.3), '#ffffff', 7), muted = mpReadable(mpMix(P.deep, '#8a8f98', 0.6), '#ffffff', 4.6);
    const acc = mpReadable(P.gold ? P.deep : P.plum, '#ffffff', 4.5);
    const mx = px + ip * 2.0, mw = perfX - mx - ip * 0.8;
    let yy = py + ip;
    fzHub_label(r, v.pill, mx, yy, mw, 15, acc); yy += 15 + 14;
    const tf = mpHeadMeasure(r, v.brand, mw, ph * 0.3, 44, 24);
    mpTrack(r, 1, () => r.drawLines(tf.lines, { family: 'Oswald', weight: '700', size: tf.size }, mx, yy, mw, { color: ink, lineHeight: 1.04 }));
    yy += tf.totalH + 16;
    // holder line at the bottom of the main part; what's inside, between
    const hy = py + ph - ip - 15 - 10 - 24 - 8;
    const wItems = [v.i1, v.i2, v.i3];
    let tz = 18, th = fzHub_ticks(r, wItems, 0, 0, mw, tz, P, false);
    while (th > hy - yy - 20 && tz > 14) { tz--; th = fzHub_ticks(r, wItems, 0, 0, mw, tz, P, false); }
    if (th <= hy - yy - 16) fzHub_ticks(r, wItems, mx, yy + (hy - yy - th) / 2 - 4, mw, tz, P);
    fzHub_label(r, v.holderLabel, mx, hy, mw, 14, muted);
    r.drawLines([String(v.holder || '')], { family: 'Newsreader', weight: '500', size: 22 }, mx, hy + 14 + 10, mw, { color: muted });
    r.strokeLine(mx, hy + 14 + 10 + 29, mx + mw, hy + 14 + 10 + 29, mpMix('#ffffff', P.deep, 0.35), 2);
    // stub: price + barcode
    const sx = perfX + ip * 0.6, sw = px + pw - sx - ip * 0.6;
    fzHub_label(r, v.priceLabel, sx, py + ip, sw, 14, muted);
    const pf = mpHeadMeasure(r, v.price, sw, ph * 0.32, 30, 16);
    mpTrack(r, 1, () => r.drawLines(pf.lines, { family: 'Oswald', weight: '700', size: pf.size }, sx, py + ip + 14 + 10, sw, { color: ink, lineHeight: 1.04 }));
    fzHub_barcode(r, sx, py + ph - ip - ph * 0.2, sw, ph * 0.2, P.deep);
}

// ---- resources -------------------------------------------------------------------------------------------
// ===================== RESOURCES — fresh directions, December 2026 =====================
//   resources.d  The Folder         light — a drawn file folder: a tab naming the resource type, the
//                                           pages peeking out of it, and a label on the front carrying
//                                           the resource title like a labelled document.
//   resources.e  The Download Card  dark  — a download UI card: a file icon, the resource title as the
//                                           file name, a finished progress bar, a FREE pill, what is
//                                           inside listed as files, and a download button.
// No people, ever (the Resources rule): every piece of artwork is drawn with canvas shapes.
// Every colour comes from mpPal()/pSolid so another Brand Kit still renders legibly.

function fzRs_shadow(r, a, blur, dy) { const c = r.ctx; c.shadowColor = 'rgba(0,0,0,' + a + ')'; c.shadowBlur = blur; c.shadowOffsetY = dy; }
function fzRs_noShadow(r) { const c = r.ctx; c.shadowColor = 'transparent'; c.shadowBlur = 0; c.shadowOffsetY = 0; }
function fzRs_accent(P, bg) { return pSolid(bg, P.plum, P.deep); }

// ---- resources.d — THE FOLDER -----------------------------------------------------------------
// Draw the folder into the box (x, y, w, h). All fills first; the label's copy last, so nothing is
// ever painted over text. Returns nothing.
function fzRs_folder(r, v, P, x, y, w, h, opt) {
    const c = r.ctx, k = opt.k || 1;
    const back = mpMix(P.deep, '#ffffff', 0.2), front = P.deep, acc = fzRs_accent(P, '#ffffff');
    const tabH = Math.round(62 * k), rad = Math.round(22 * k);
    const tabF = { family: 'Oswald', weight: '500', size: Math.round(25 * k) };
    const tabT = String(v.tab || '').toUpperCase();
    const tabW = Math.min(w * 0.6, mpTrack(r, Math.round(tabF.size * 0.14), () => r.textWidth(tabT, tabF)) + Math.round(76 * k));
    const bodyY = y + tabH;
    // back panel + its tab
    fzRs_shadow(r, 0.22, Math.round(40 * k), Math.round(18 * k));
    r.fillRoundRect(x, bodyY, w, h - tabH, rad, back);
    fzRs_noShadow(r);
    r.fillRoundRect(x + Math.round(w * 0.05), y, tabW, tabH + rad, { tl: Math.round(16 * k), tr: Math.round(16 * k), br: 0, bl: 0 }, back);
    // the pages peeking out: one behind (tinted, tilted), one in front with lines and ticks
    // the label decides how tall the front panel must be; the pages get whatever is left above it
    const lp = Math.round(30 * k), lx = x + Math.round(w * 0.08), lw = Math.round(w * 0.84), lm = Math.round(30 * k);
    const ltw = lw - lp * 2 - Math.round(12 * k);
    let tz = opt.tz, sz = opt.sz, tf, subL, lh;
    for (;;) {
        tf = mpHeadMeasure(r, v.coverTitle, ltw, tz * 2.3, tz, Math.round(tz * 0.6), 1.04);
        subL = String(v.coverSub || '').trim() ? r.wrap(String(v.coverSub), { family: 'Roboto', weight: '400', size: sz }, ltw).slice(0, 2) : [];
        lh = lp + tf.totalH + (subL.length ? Math.round(sz * 0.7) + subL.length * sz * 1.35 : 0) + lp;
        if (lh + lm * 2 <= (h - tabH) * 0.66 || tz <= 20) break;
        tz -= 2; sz = Math.max(14, sz - 1);
    }
    const frontTop = Math.min(bodyY + Math.round((h - tabH) * opt.reveal), Math.round(y + h - lh - lm * 2));
    const docX = x + Math.round(w * 0.09), docW = Math.round(w * 0.82), docY = bodyY + Math.round(26 * k);
    c.save(); c.translate(docX + docW / 2, frontTop); c.rotate(3.2 * Math.PI / 180);
    r.fillRoundRect(-docW / 2 + Math.round(18 * k), -(frontTop - docY) - Math.round(6 * k), docW - Math.round(30 * k), frontTop - docY + Math.round(40 * k), Math.round(10 * k), mpMix('#ffffff', P.deep, 0.12));
    c.restore();
    fzRs_shadow(r, 0.18, Math.round(16 * k), Math.round(4 * k));
    r.fillRoundRect(docX, docY, docW, frontTop - docY + Math.round(40 * k), Math.round(10 * k), '#ffffff');
    fzRs_noShadow(r);
    // ruled rows with tick boxes on the visible part of the page
    const rowH = Math.round(44 * k), box = Math.round(20 * k);
    for (let ry = docY + Math.round(30 * k), i = 0; ry + box < frontTop - Math.round(10 * k); ry += rowH, i++) {
        const bx = docX + Math.round(30 * k);
        r.fillRoundRect(bx, ry, box, box, Math.round(5 * k), i < 3 ? acc.fill : mpMix('#ffffff', P.deep, 0.16));
        if (i < 3) r.drawIconPath('M5 12l5 5L20 7', bx + box * 0.12, ry + box * 0.12, box * 0.76, '#ffffff', 3.4);
        const lw = docW - Math.round(100 * k) - ((i * 37) % 4) * Math.round(36 * k);
        r.fillRoundRect(bx + box + Math.round(18 * k), ry + box * 0.3, lw, Math.round(box * 0.4), Math.round(box * 0.2), mpMix('#ffffff', P.deep, 0.14));
    }
    // front panel
    fzRs_shadow(r, 0.28, Math.round(30 * k), Math.round(-4 * k));
    r.fillRoundRect(x, frontTop, w, y + h - frontTop, rad, front);
    fzRs_noShadow(r);
    r.fillRoundRect(x + rad, frontTop + Math.round(10 * k), w - rad * 2, 2, 1, mpMix(front, '#ffffff', 0.14));
    // the label: white, a brand strip down its left edge
    const panelH = y + h - frontTop;
    const ly = frontTop + Math.max(lm, (panelH - lh) / 2);
    r.fillRoundRect(lx, ly, lw, lh, Math.round(12 * k), '#ffffff');
    r.fillRoundRect(lx, ly, Math.round(12 * k), lh, { tl: Math.round(12 * k), bl: Math.round(12 * k), tr: 0, br: 0 }, acc.fill);
    // copy last
    if (tabT) mpEyebrow(r, tabT, x + Math.round(w * 0.05), y + (tabH - tabF.size) / 2 + 2, tabW, '#ffffff', tabF.size, 'center');
    const ink = mpReadable(P.ink, '#ffffff', 7), muted = mpReadable(P.muted, '#ffffff', 4.5);
    mpTrack(r, 1, () => r.drawLines(tf.lines, { family: 'Oswald', weight: '700', size: tf.size }, lx + lp + Math.round(12 * k), ly + lp, lw - lp * 2 - Math.round(12 * k), { color: ink, lineHeight: 1.04 }));
    if (subL.length) r.drawLines(subL, { family: 'Roboto', weight: '400', size: sz }, lx + lp + Math.round(12 * k), ly + lp + tf.totalH + Math.round(sz * 0.7), lw - lp * 2 - Math.round(12 * k), { color: muted, lineHeight: 1.35 });
    return { labelBottom: ly + lh, panelBottom: y + h };
}
FRESH['resources.d'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzRs_folderWide(r, v, a, P);
    r.fillBg(P.paper);
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, true, pad, top - 6, 56);
    let y = top + 56 + pV(56);
    const pz = pT(22), pillH = Math.round(pz * 2.1);
    const room = fy - pV(60) - y;
    const folderMin = Math.round(room * 0.7);
    const hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(90), room - folderMin - pillH - pV(26) - pV(52)), Math.round(pT(90) * G), 44, 1.02);
    const acc = fzRs_accent(P, P.paper);
    mpPill(r, v.pill, pad, y, pz, acc.fill, acc.on); y += pillH + pV(26);
    mpHead(r, v.head, pad, y, iW, hf.totalH + 2, P.ink, hf.size, hf.size, 1.02); y += hf.totalH + pV(52);
    const fh = Math.min(fy - pV(60) - y, Math.round(iW * 1.05));
    const fyy = y + Math.max(0, (fy - pV(60) - y - fh) / 2);
    const k = Math.max(0.9, Math.min(1.35, fh / 560));
    fzRs_folder(r, v, P, pad, fyy, iW, fh, { k, reveal: 0.44, tz: Math.round(pT(46) * G), sz: Math.round(pT(27) * G) });
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaLight, P.muted, 'Download free');
};
function fzRs_folderWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 60, colW = Math.round(W * 0.42);
    r.fillBg(P.paper);
    mpLogo(r, a, true, pad, 40, 42);
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - 44 - btnH;
    let y = 40 + 42 + 40;
    const acc = fzRs_accent(P, P.paper);
    const p = mpPill(r, v.pill, pad, y, 17, acc.fill, acc.on); y += p.h + 22;
    const hf = mpHead(r, v.head, pad, y, colW, Math.max(80, fy - 34 - y), P.ink, 76, 34, 1.02);
    void hf;
    mpButton(r, v.cta || 'Download free', pad, fy, btnSize, P.ctaLight, { maxW: colW });
    const fx = pad + colW + 50, fw = W - pad - fx, fh = H - 44 - 64;
    fzRs_folder(r, v, P, fx, 64, fw, fh, { k: 0.82, reveal: 0.36, tz: 34, sz: 19 });
    if (String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 18 }, pad, fy + (btnH - 18) / 2 + 1, colW, { color: P.muted, align: 'right' });
}

// ---- resources.e — THE DOWNLOAD CARD ------------------------------------------------------------
// A file icon: a page with a folded corner and grid rows, and a round download badge on its corner.
function fzRs_fileIcon(r, P, x, y, w, h) {
    const c = r.ctx, fold = Math.round(w * 0.3), fill = fzRs_accent(P, '#ffffff').fill;
    c.save(); c.beginPath();
    c.moveTo(x + 8, y); c.lineTo(x + w - fold, y); c.lineTo(x + w, y + fold); c.lineTo(x + w, y + h - 8);
    c.quadraticCurveTo(x + w, y + h, x + w - 8, y + h); c.lineTo(x + 8, y + h); c.quadraticCurveTo(x, y + h, x, y + h - 8);
    c.lineTo(x, y + 8); c.quadraticCurveTo(x, y, x + 8, y); c.closePath();
    c.fillStyle = fill; c.fill();
    c.beginPath(); c.moveTo(x + w - fold, y); c.lineTo(x + w - fold, y + fold - 6); c.quadraticCurveTo(x + w - fold, y + fold, x + w - fold + 6, y + fold); c.lineTo(x + w, y + fold); c.closePath();
    c.fillStyle = mpMix(fill, '#ffffff', 0.4); c.fill();
    c.restore();
    r._tr('fill', { x, y, w, h, color: fill });
    // grid rows (a spreadsheet, a template)
    const gx = x + w * 0.18, gw = w * 0.64, rowH = h * 0.1;
    for (let i = 0; i < 4; i++) {
        const gy = y + h * 0.42 + i * rowH * 1.35;
        c.save(); c.fillStyle = mpMix(fill, '#ffffff', 0.55); c.fillRect(gx, gy, gw * (i === 0 ? 1 : 0.32), rowH * 0.6);
        if (i) c.fillRect(gx + gw * 0.4, gy, gw * 0.6, rowH * 0.6);
        c.restore();
    }
    // the download badge
    const d = Math.round(w * 0.62), bx = x + w - d * 0.62, by = y + h - d * 0.62;
    c.save(); c.fillStyle = '#ffffff'; c.beginPath(); c.arc(bx + d / 2, by + d / 2, d / 2 + 5, 0, Math.PI * 2); c.fill();
    c.fillStyle = P.deep; c.beginPath(); c.arc(bx + d / 2, by + d / 2, d / 2, 0, Math.PI * 2); c.fill(); c.restore();
    r.drawIconPath('M12 5v10M7 11l5 5 5-5M6 19h12', bx + d * 0.2, by + d * 0.18, d * 0.6, '#ffffff', 2.6);
}
// The progress row: a finished bar, a tick + status on the left, the FREE pill on the right.
function fzRs_progress(r, v, P, x, y, w, sz, draw) {
    const pz = Math.round(sz * 0.72), pillH = Math.round(pz * 2.1), rowH = Math.max(pillH, sz * 1.2);
    const barH = Math.max(8, Math.round(sz * 0.32)), h = rowH + Math.round(sz * 0.6) + barH;
    if (draw === false) return h;
    const acc = fzRs_accent(P, '#ffffff');
    const st = String(v.status || '').trim();
    if (st) {
        const ic = Math.round(sz * 1.05);
        r.fillRoundRect(x, y + (rowH - ic) / 2, ic, ic, ic / 2, mpMix('#ffffff', acc.fill, 0.14));
        r.drawIconPath('M5 12l5 5L20 7', x + ic * 0.2, y + (rowH - ic) / 2 + ic * 0.2, ic * 0.6, mpReadable(acc.fill, '#ffffff', 3), 3);
        r.drawLines([st], { family: 'Roboto', weight: '500', size: sz }, x + ic + Math.round(sz * 0.45), y + (rowH - sz) / 2, w * 0.66, { color: mpReadable(P.ink, '#ffffff', 7) });
    }
    if (String(v.pill || '').trim()) {
        const t = String(v.pill).toUpperCase(), f = { family: 'Oswald', weight: '500', size: pz };
        const pw = mpTrack(r, Math.round(pz * 0.1), () => r.textWidth(t, f)) + Math.round(pz * 0.85) * 2;
        mpPill(r, v.pill, x + w - pw, y + (rowH - pillH) / 2, pz, acc.fill, acc.on);
    }
    const by = y + rowH + Math.round(sz * 0.6);
    r.fillRoundRect(x, by, w, barH, barH / 2, mpMix('#ffffff', P.deep, 0.1));
    r.fillRoundRect(x, by, w, barH, barH / 2, acc.fill);
    return h;
}
// What is inside, as a file list: a small page glyph, the name, a hairline between rows.
function fzRs_files(r, items, P, x, y, w, sz, draw) {
    items = items.filter(t => String(t || '').trim());
    const f = { family: 'Roboto', weight: '500', size: sz }, ic = Math.round(sz * 1.1), gap = Math.round(sz * 0.62);
    const ink = mpReadable(P.ink, '#ffffff', 7), glyph = mpReadable(P.muted, '#ffffff', 3);
    let yy = y;
    items.forEach((t, i) => {
        const lines = r.wrap(String(t), f, w - ic - Math.round(sz * 0.7)).slice(0, 2);
        const h = Math.max(ic, lines.length * sz * 1.3);
        if (draw !== false) {
            r.drawIconPath('M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5', x, yy + (h - ic) / 2, ic, glyph, 2);
            r.drawLines(lines, f, x + ic + Math.round(sz * 0.7), yy + (h - lines.length * sz * 1.3) / 2, w - ic - Math.round(sz * 0.7), { color: ink, lineHeight: 1.3 });
            if (i < items.length - 1) r.strokeLine(x, yy + h + gap, x + w, yy + h + gap, mpMix('#ffffff', P.deep, 0.1), 2);
        }
        yy += h + (i < items.length - 1 ? gap * 2 : 0);
    });
    return yy - y;
}
// The card's own button: the label with a download arrow, full width.
function fzRs_dlButton(r, text, x, y, w, size, fill, on) {
    const t = String(text || '').replace(/\s*[→>]+\s*$/, '').toUpperCase();
    const h = Math.round(size * 2.35), f = { family: 'Oswald', weight: '700', size }, ic = Math.round(size * 1.05);
    r.fillRoundRect(x, y, w, h, Math.round(h * 0.22), fill);
    const tw = Math.min(mpTrack(r, 1.5, () => r.textWidth(t, f)), w - ic - size * 2);
    const x0 = x + (w - tw - ic - Math.round(size * 0.5)) / 2;
    r.drawIconPath('M12 4v11M7 10l5 5 5-5M5 20h14', x0, y + (h - ic) / 2, ic, on, 2.6);
    r.as('cta', () => mpTrack(r, 1.5, () => r.drawLines([t], f, x0 + ic + Math.round(size * 0.5), y + (h - size) / 2 + 1, tw + 6, { color: on })));
    return h;
}
FRESH['resources.e'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzRs_cardWide(r, v, a, P);
    mpHero(r, P, { x: 0, y: 0 });
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow();
    mpLogo(r, a, false, pad, top - 6, 56);
    let y = top + 56 + pV(48);
    const eb = pT(24);
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.accDark, eb);
    y += eb + pV(40);
    const urlOn = String(v.url || '').trim(), uz = pT(24);
    const bottom = H - pad - pSafeB() - (urlOn ? uz + pV(28) : 0);
    // the card and its contents, measured first
    const avail = bottom - y, cW = iW;
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35);
    // measure at full size; step everything down together until the file list fits, and only drop
    // the list (one message, one button) when even the smallest step cannot hold it
    let L = null;
    for (const sc of [1, 0.92, 0.85, 0.78, 0]) {
        const k = sc || 0.78, showFiles = sc > 0;
        const cp = Math.round(pT(48) * k), inW = cW - cp * 2;
        const icW = Math.round(pT(104) * G * k), icH = Math.round(icW * 1.25);
        const sz = Math.round(pT(28) * G * k), fz = Math.round(pT(28) * G * k), pz = Math.round(pT(26) * G * k);
        const textW = inW - icW - Math.round(cp * 0.7);
        const sub = mpBody(r, v.sub, 0, 0, textW, sz, P.muted, 3, '400', false);
        const prog = fzRs_progress(r, v, P, 0, 0, inW, pz, false);
        const files = showFiles ? fzRs_files(r, [v.i1, v.i2, v.i3], P, 0, 0, inW, fz, false) : 0;
        const gap = Math.round(pV(36) * k);
        const hf = mpHeadMeasure(r, v.head, textW, Math.max(icH - sub - pV(14), pV(110)), Math.round(pT(64) * G), 34, 1.02);
        const topH = Math.max(icH, hf.totalH + pV(14) + sub);
        const cardH = cp + topH + gap + prog + gap + (showFiles ? files + gap : 0) + btnH + cp;
        L = { cp, inW, icW, icH, sz, fz, pz, textW, sub, prog, files, gap, hf, topH, cardH, showFiles };
        if (cardH <= avail) break;
    }
    const { cp, inW, icW, icH, sz, fz, pz, textW, sub, prog, files, gap, hf, topH, showFiles } = L;
    const cardH = Math.min(avail, L.cardH);
    const cy = y + Math.max(0, (avail - cardH) / 2);
    fzRs_shadow(r, 0.4, 60, 26);
    r.fillRoundRect(pad, cy, cW, cardH, 30, '#ffffff');
    fzRs_noShadow(r);
    let yy = cy + cp;
    const cx = pad + cp;
    fzRs_fileIcon(r, P, cx, yy + (topH - icH) / 2, icW, icH);
    const tx = cx + icW + Math.round(cp * 0.7);
    let ty = yy + (topH - hf.totalH - pV(14) - sub) / 2;
    mpHead(r, v.head, tx, ty, textW, hf.totalH + 2, mpReadable(P.ink, '#ffffff', 7), hf.size, hf.size, 1.02);
    ty += hf.totalH + pV(14);
    mpBody(r, v.sub, tx, ty, textW, sz, mpReadable(P.muted, '#ffffff', 4.5), 3);
    yy += topH + gap;
    fzRs_progress(r, v, P, cx, yy, inW, pz); yy += prog + gap;
    if (showFiles) { fzRs_files(r, [v.i1, v.i2, v.i3], P, cx, yy, inW, fz); yy += files + gap; }
    const acc = fzRs_accent(P, '#ffffff');
    fzRs_dlButton(r, v.cta || 'Download free', cx, cy + cardH - cp - btnH, inW, btnSize, acc.fill, acc.on);
    if (urlOn) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: uz }, pad, cy + cardH + pV(28), iW, { color: P.onDarkSub, align: 'center' });
};
function fzRs_cardWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 60, colW = Math.round(W * 0.36);
    mpHero(r, P, { x: 0, y: 0 });
    mpLogo(r, a, false, pad, 40, 42);
    const btnSize = 22, btnH = Math.round(btnSize * 2.35);
    // the line beside the card: the sub, large, since the title lives on the card; the group centred
    const sf = r.fitFontSize(String(v.sub || ''), { family: 'Roboto', weight: '500' }, colW, 150, 1.3, { max: 34, min: 22 });
    const grp = 18 + 22 + sf.totalH + 34 + btnH;
    let y = Math.max(40 + 42 + 36, (H - grp) / 2 + 20);
    mpEyebrow(r, v.eyebrow, pad, y, colW, P.accDark, 18); y += 18 + 22;
    r.drawLines(sf.lines, { family: 'Roboto', weight: '500', size: sf.size }, pad, y, colW, { color: P.onDark, lineHeight: 1.3 }); y += sf.totalH + 34;
    mpButton(r, v.cta || 'Download free', pad, y, btnSize, P.ctaDark, { maxW: colW });
    // the card
    const cx0 = pad + colW + 48, cW = W - pad - cx0, cp = 30, inW = cW - cp * 2;
    const icW = 78, icH = 98, textW = inW - icW - 24;
    const hf = mpHeadMeasure(r, v.head, textW, icH, 46, 26, 1.02);
    const prog = fzRs_progress(r, v, P, 0, 0, inW, 19, false);
    const files = fzRs_files(r, [v.i1, v.i2, v.i3], P, 0, 0, inW, 19, false);
    const topH = Math.max(icH, hf.totalH);
    let showFiles = true, cardH = cp + topH + 24 + prog + 26 + files + cp;
    if (cardH > H - 72) { showFiles = false; cardH = cp + topH + 24 + prog + cp; }
    const cy = (H - cardH) / 2 + 8;
    fzRs_shadow(r, 0.4, 50, 22);
    r.fillRoundRect(cx0, cy, cW, cardH, 24, '#ffffff');
    fzRs_noShadow(r);
    let yy = cy + cp; const cx = cx0 + cp;
    fzRs_fileIcon(r, P, cx, yy + (topH - icH) / 2, icW, icH);
    mpHead(r, v.head, cx + icW + 24, yy + (topH - hf.totalH) / 2, textW, hf.totalH + 2, mpReadable(P.ink, '#ffffff', 7), hf.size, hf.size, 1.02);
    yy += topH + 24;
    fzRs_progress(r, v, P, cx, yy, inW, 19); yy += prog + 26;
    if (showFiles) fzRs_files(r, [v.i1, v.i2, v.i3], P, cx, yy, inW, 19);
    if (String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 18 }, cx0, cy + cardH + 16, cW, { color: P.onDarkSub, align: 'right' });
}

// ---- solutions -------------------------------------------------------------------------------------------
// ===================== SOLUTIONS — fresh directions, December 2026 =====================
//   solutions.d  The Toolkit Grid  — a curated stack drawn as app tiles (monogram, index, one-word
//                                    category, tool name) under a headline; 2x2, 2x3 on Story.
//   solutions.e  Problem → Tool     — two-tone split: the pain in a serif voice on paper, an arrow
//                                    disc on the seam, the tool that fixes it big on the brand dark.
// Every colour comes from mpPal()/PC so another Brand Kit still renders legibly.

// Largest size (<= max) at which `text` fits w x maxH in `font`, never breaking a word.
function fzSol_fit(r, text, font, w, maxH, max, min, lh) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    const widest = Math.max(1, ...words.map(t => r.textWidth(t, { ...font, size: 100 })));
    const cap = Math.max(14, Math.min(max, Math.floor(100 * w * 0.95 / widest)));
    return r.fitFontSize(String(text || ''), font, w, maxH, lh, { max: cap, min: Math.min(min, cap) });
}
function fzSol_items(v, n) {
    return [v.i1, v.i2, v.i3, v.i4, v.i5, v.i6].filter(s => String(s || '').trim()).slice(0, n).map(s => {
        const p = String(s).split('|');
        return { name: p[0].trim(), cat: (p[1] || '').trim() };
    });
}

// One tool tile: monogram disc + index on top, category over the tool name at the bottom.
function fzSol_tile(r, P, t, i, x, y, w, h, dark) {
    const c = r.ctx, rad = Math.round(Math.min(w, h) * 0.1), m = Math.min(w, h);
    const fill = dark ? P.deep : '#ffffff';
    r.fillRoundRect(x, y, w, h, rad, fill);
    if (!dark) { c.save(); r.roundRectPath(x + 1, y + 1, w - 2, h - 2, rad); c.strokeStyle = P.line; c.lineWidth = 2; c.stroke(); c.restore(); }
    const tp = Math.round(m * 0.11), iw = w - tp * 2;
    const d = Math.round(m * 0.25), disc = dark ? P.plum : P.deep;
    r.fillRoundRect(x + tp, y + tp, d, d, d / 2, disc);
    const L = (t.name.match(/[A-Za-z0-9]/) || ['•'])[0].toUpperCase();
    r.drawLines([L], { family: 'Oswald', weight: '700', size: Math.round(d * 0.52) }, x + tp, y + tp + d * 0.235, d, { color: pInk(disc), align: 'center' });
    const nz = Math.max(16, Math.round(m * 0.075));
    const sub = dark ? P.onDarkSub : P.muted;
    r.drawLines([String(i + 1).padStart(2, '0')], { family: 'Roboto', weight: '500', size: nz }, x + tp, y + tp + (d - nz) / 2, iw, { color: sub, align: 'right' });
    // bottom: category, then the name
    const ink = dark ? '#ffffff' : P.ink, cz = Math.max(15, Math.round(m * 0.068));
    const nameRoom = h - tp * 2 - d - Math.round(m * 0.08) - cz - Math.round(m * 0.05);
    const nf = fzSol_fit(r, t.name, { family: 'Plus Jakarta Sans', weight: '800' }, iw, Math.max(20, nameRoom), Math.round(m * 0.2), 18, 1.08);
    const ny = y + h - tp - nf.totalH;
    if (t.cat) mpEyebrow(r, t.cat, x + tp, ny - Math.round(m * 0.05) - cz, iw, dark ? P.onDarkSub : P.accLight, cz);
    r.drawLines(nf.lines, { family: 'Plus Jakarta Sans', weight: '800', size: nf.size }, x + tp, ny, iw, { color: ink, lineHeight: 1.08 });
}
function fzSol_grid(r, P, items, x, y, w, cols, tw, th, g) {
    items.forEach((t, i) => fzSol_tile(r, P, t, i, x + (i % cols) * (tw + g), y + Math.floor(i / cols) * (th + g), tw, th, i === 0));
}

FRESH['solutions.d'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzSol_dWide(r, v, a, P);
    r.fillBg(P.paper);
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, true, pad, top - 6, 56);
    const y0 = top + 56 + pV(56), room = fy - pV(52) - y0, G = mpGrow();
    let items = fzSol_items(v, PG && PG.story ? 6 : 4);
    if (items.length % 2 && items.length > 2) items = items.slice(0, items.length - 1);
    const cols = 2, rows = Math.max(1, Math.ceil(items.length / cols)), g = Math.round(iW * 0.03);
    const tw = Math.round((iW - g) / 2);
    const eb = pT(26);
    const hMax = Math.round(pT(84) * G);
    // the headline gets up to two full lines; the tiles take what is left (between 0.42 and 0.85
    // of their width); if they would get squashed, the headline gives way first
    let hf = mpHeadMeasure(r, v.head, iW, Math.round(hMax * 2.1), hMax, 44);
    const tilesFor = (hh) => Math.floor((room - eb - pV(24) - hh - pV(48) - g * (rows - 1)) / rows);
    let th = tilesFor(hf.totalH);
    if (th < tw * 0.42) { hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(60), room - eb - pV(24) - pV(48) - g * (rows - 1) - Math.round(tw * 0.42) * rows), hMax, 30); th = tilesFor(hf.totalH); }
    th = Math.max(Math.round(tw * 0.36), Math.min(Math.round(tw * 0.85), th));
    const gridH = () => rows * th + (rows - 1) * g;
    const stack = eb + pV(24) + hf.totalH + pV(48) + gridH();
    let y = y0 + Math.max(0, (room - stack) * 0.5);
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.accLight, eb); y += eb + pV(24);
    mpHead(r, v.head, pad, y, iW, hf.totalH + 2, P.ink, hf.size, hf.size); y += hf.totalH + pV(48);
    fzSol_grid(r, P, items, pad, y, iW, cols, tw, th, g);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaLight, P.muted, 'See the toolkit');
};
function fzSol_dWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 64, colW = Math.round(W * 0.38);
    r.fillBg(P.paper);
    mpLogo(r, a, true, pad, pad - 8, 46);
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 40;
    const eb = 19, room = fy - 34 - y;
    const hf = mpHeadMeasure(r, v.head, colW, Math.max(70, room - eb - 16), 60, 30);
    y += Math.max(0, (room - eb - 16 - hf.totalH) * 0.5);
    mpEyebrow(r, v.eyebrow, pad, y, colW, P.accLight, eb); y += eb + 16;
    mpHead(r, v.head, pad, y, colW, hf.totalH + 2, P.ink, hf.size, hf.size);
    mpFooter(r, Object.assign({}, v, { url: '' }), pad, fy, colW, btnSize, P.ctaLight, P.muted, 'See the toolkit');
    const gx = pad + colW + 52, gw = W - pad - gx, g = 18, gTop = 100, gBot = H - 56 - 26;
    const items = fzSol_items(v, 4), rows = Math.ceil(items.length / 2) || 1;
    const tw = Math.round((gw - g) / 2), th = Math.round((gBot - gTop - g * (rows - 1)) / rows);
    fzSol_grid(r, P, items, gx, gTop, gw, 2, tw, th, g);
    if (String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 19 }, gx, H - 44 - 19, gw, { color: P.muted, align: 'right' });
}

// ---- solutions.e — PROBLEM → TOOL ------------------------------------------------------------
// The arrow disc on the seam, ringed in paper so it reads against both halves.
function fzSol_arrow(r, P, cx, cy, d, dir) {
    const ring = Math.round(d * 0.08), c = r.ctx;
    c.save();
    c.fillStyle = P.paper; c.beginPath(); c.arc(cx, cy, d / 2 + ring, 0, Math.PI * 2); c.fill();
    c.fillStyle = P.plum; c.beginPath(); c.arc(cx, cy, d / 2, 0, Math.PI * 2); c.fill();
    c.restore();
    const s = d * 0.5, path = dir === 'right' ? 'M5 12h14M13 6l6 6-6 6' : 'M12 5v14M6 13l6 6 6-6';
    r.drawIconPath(path, cx - s / 2, cy - s / 2, s, pInk(P.plum), 2.6);
}
// The supporting line is never cut mid-sentence: it shrinks (to ~78%) to fit its budget instead.
function fzSol_subFit(r, text, w, size, budget) {
    let z = size, h = mpBody(r, text, 0, 0, w, z, '#000000', 8, '400', false);
    while (h > budget && z > Math.round(size * 0.78)) { z--; h = mpBody(r, text, 0, 0, w, z, '#000000', 8, '400', false); }
    return { size: z, h };
}
const fzSol_SERIF = { family: 'Newsreader', weight: '600' };

FRESH['solutions.e'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzSol_eWide(r, v, a, P);
    r.fillBg(P.paper);
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    const stageH = H - pSafeT() - pSafeB();
    const split = Math.round(pSafeT() + stageH * (PG && PG.story ? 0.47 : (PG && PG.k > 1.1 ? 0.5 : 0.46)));
    const d = pT(112);
    r.rect(0, split, W, H - split, P.deep);
    fzSol_arrow(r, P, pad + d / 2, split, d, 'down');
    mpLogo(r, a, true, pad, top - 6, 56);
    // top half: the problem
    const eb = pT(26);
    const tA = top + 56 + pV(44), tB = split - d / 2 - pV(40), tRoom = tB - tA;
    const hf = fzSol_fit(r, v.head, fzSol_SERIF, iW, Math.max(pV(90), tRoom - eb - pV(22)), Math.round(pT(84) * G), 34, 1.08);
    let y = tA + Math.max(0, (tRoom - eb - pV(22) - hf.totalH) * 0.5);
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.accLight, eb); y += eb + pV(22);
    r.as('headline', () => r.drawLines(hf.lines, { ...fzSol_SERIF, size: hf.size }, pad, y, iW, { color: P.ink, lineHeight: 1.08 }));
    // bottom half: the tool
    const bA = split + d / 2 + pV(40), bB = fy - pV(48), bRoom = bB - bA;
    const sf = fzSol_subFit(r, v.sub, iW, Math.round(pT(32) * G), Math.round(bRoom * 0.42)), sz = sf.size, sub = sf.h, subLines = 8;
    const nf = mpHeadMeasure(r, v.name, iW, Math.max(pV(70), bRoom - eb - pV(20) - pV(26) - sub), Math.round(pT(140) * G), 48, 1.0);
    y = bA + Math.max(0, (bRoom - eb - pV(20) - nf.totalH - pV(26) - sub) * 0.5);
    mpEyebrow(r, v.pill, pad, y, iW, P.onDarkSub, eb); y += eb + pV(20);
    mpHead(r, v.name, pad, y, iW, nf.totalH + 2, P.onDark, nf.size, nf.size, 1.0); y += nf.totalH + pV(26);
    mpBody(r, v.sub, pad, y, iW, sz, P.onDarkSub, subLines);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Read the review');
};
function fzSol_eWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 64, split = Math.round(W * 0.5), d = 84;
    r.fillBg(P.paper);
    r.rect(split, 0, W - split, H, P.deep);
    fzSol_arrow(r, P, split, H * 0.5, d, 'right');
    mpLogo(r, a, true, pad, pad - 8, 46);
    // left: the problem
    const lx = pad, lw = split - d / 2 - 34 - pad, eb = 19;
    const lA = pad + 46 + 36, lRoom = H - pad - lA;
    const hf = fzSol_fit(r, v.head, fzSol_SERIF, lw, Math.max(70, lRoom - eb - 16), 54, 26, 1.08);
    let y = lA + Math.max(0, (lRoom - eb - 16 - hf.totalH) * 0.5);
    mpEyebrow(r, v.eyebrow, lx, y, lw, P.accLight, eb); y += eb + 16;
    r.as('headline', () => r.drawLines(hf.lines, { ...fzSol_SERIF, size: hf.size }, lx, y, lw, { color: P.ink, lineHeight: 1.08 }));
    // right: the tool
    const rx = split + d / 2 + 34, rw = W - pad - rx;
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    const rA = 104, rRoom = fy - 30 - rA;
    const sf = fzSol_subFit(r, v.sub, rw, 21, Math.round(rRoom * 0.45)), sub = sf.h, subLines = 8;
    const nf = mpHeadMeasure(r, v.name, rw, Math.max(50, rRoom - eb - 14 - 16 - sub), 96, 34, 1.0);
    y = rA + Math.max(0, (rRoom - eb - 14 - nf.totalH - 16 - sub) * 0.5);
    mpEyebrow(r, v.pill, rx, y, rw, P.onDarkSub, eb); y += eb + 14;
    mpHead(r, v.name, rx, y, rw, nf.totalH + 2, P.onDark, nf.size, nf.size, 1.0); y += nf.totalH + 16;
    mpBody(r, v.sub, rx, y, rw, sf.size, P.onDarkSub, subLines);
    mpFooter(r, v, rx, fy, rw, btnSize, P.ctaDark, P.onDarkSub, 'Read the review');
}

// ---- feature ---------------------------------------------------------------------------------------------
// ===================== LATEST INSIGHT (feature) — fresh directions, December 2026 =====================
//   feature.e  THE HEADLINE POSTER — the article photo full-bleed under a brand duotone + scrim, a giant
//              headline, a thick accent rule beside the category, one button.
//   feature.f  THE ARTICLE CARD   — a news-app article card floating on the brand surface: photo,
//              category tag, title, standfirst, byline and a "read" button, with the feed peeking below.
// Both take the article photo (a.featured) and draw a composed brand stand-in without one.

// Fit text to a box at the largest size whose LONGEST word still fits the width (a long word must
// shrink the line, never be broken mid-word).
function fzFeat_fit(r, text, font, w, maxH, max, min, lh) {
    const t = String(text || '');
    const words = t.split(/\s+/).filter(Boolean);
    const f100 = Object.assign({}, font, { size: 100 });
    const widest = words.length ? Math.max.apply(null, words.map(x => r.textWidth(x, f100))) : 1;
    const cap = Math.max(20, Math.min(max, Math.floor(100 * w * 0.95 / widest)));
    return r.fitFontSize(t, font, w, maxH, lh, { max: cap, min: Math.min(min, cap) });
}
// Lines clamped to n, the last one ellipsised if the copy ran on.
function fzFeat_clamp(r, text, font, w, n) {
    const lines = String(text || '').trim() ? r.wrap(String(text), font, w) : [];
    if (lines.length <= n) return lines;
    const out = lines.slice(0, n);
    let last = out[n - 1];
    while (last.length > 1 && r.textWidth(last + '…', font) > w) last = last.replace(/\s*\S+$/, '');
    out[n - 1] = last.replace(/[,.;:\s]+$/, '') + '…';
    return out;
}
// A brand stand-in for the article photo: the brand gradient with quiet drawn artwork (rings and a
// rising bar chart), so a design with no photo still looks finished — never an empty frame.
function fzFeat_art(r, P, x, y, w, h, radii) {
    const c = r.ctx;
    c.save();
    if (radii) { r.roundRectPath(x, y, w, h, radii); c.clip(); }
    r.linearGradient(x, y, w, h, [[0, P.deep2], [0.55, P.deep], [1, P.plum]], 'br');
    c.beginPath(); c.rect(x, y, w, h); c.clip();
    const cx = x + w * 0.86, cy = y + h * 0.18, step = Math.max(w, h) * 0.075;
    c.lineWidth = Math.max(2, step * 0.05);
    for (let i = 1; i <= 12; i++) { c.strokeStyle = 'rgba(255,255,255,' + (0.09 - i * 0.005).toFixed(3) + ')'; c.beginPath(); c.arc(cx, cy, step * i, 0, Math.PI * 2); c.stroke(); }
    const n = 7, bw = w * 0.055, gap = w * 0.028, bx0 = x + w * 0.08, base = y + h * 0.92;
    for (let i = 0; i < n; i++) {
        const bh = h * (0.12 + 0.07 * i + (i % 2 ? 0.03 : 0));
        c.fillStyle = 'rgba(255,255,255,' + (0.05 + i * 0.012).toFixed(3) + ')';
        c.fillRect(bx0 + i * (bw + gap), base - bh, bw, bh);
    }
    c.restore();
}
// The photo in brand duotone: greyscale, shadows lifted to the deep brand colour, highlights tinted
// towards the accent. Keeps any photo on-brand and gives white type a calm surface to sit on.
function fzFeat_duotone(r, P, img, x, y, w, h, fy) {
    const c = r.ctx;
    c.save(); c.filter = 'grayscale(1) contrast(1.12) brightness(0.96)'; r.drawCover(img, x, y, w, h, 0.5, fy, 0, 1); c.restore();
    c.save(); c.beginPath(); c.rect(x, y, w, h); c.clip();
    c.globalCompositeOperation = 'screen'; c.fillStyle = P.deep; c.fillRect(x, y, w, h);
    c.globalCompositeOperation = 'multiply'; c.fillStyle = mpMix('#ffffff', P.deep, 0.22); c.fillRect(x, y, w, h);
    c.restore();
}
// Raw (untraced) vertical scrim in the deep colour: alpha stops over [y0, y1].
function fzFeat_scrim(r, P, x, y0, w, y1, stops, horizontal) {
    const c = r.ctx, g = horizontal ? c.createLinearGradient(x, 0, x + w, 0) : c.createLinearGradient(0, y0, 0, y1);
    stops.forEach(s => g.addColorStop(s[0], pRgba(P.deep2, s[1])));
    c.save(); c.fillStyle = g; c.fillRect(x, y0, w, y1 - y0); c.restore();
}
// Thick accent rule + tracked category label on one line. Returns the row height.
function fzFeat_category(r, P, text, x, y, w, size, ruleW, color, ruleCol) {
    const t = String(text || '').toUpperCase().trim();
    const th = Math.max(8, Math.round(size * 0.5));
    r.rect(x, y + (size - th) / 2 + 1, ruleW, th, ruleCol);
    if (t) mpTrack(r, Math.round(size * 0.16), () => r.drawLines([t], { family: 'Oswald', weight: '500', size: size }, x + ruleW + Math.round(size * 0.75), y, w - ruleW - size, { color: color }));
    return size;
}

// ---- feature.e — THE HEADLINE POSTER ------------------------------------------------------------
FRESH['feature.e'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h, img = a.featured || null;
    if (W > H * 1.2) return fzFeat_posterWide(r, v, a, P, img);
    if (img) fzFeat_duotone(r, P, img, 0, 0, W, H, 0.4); else fzFeat_art(r, P, 0, 0, W, H, 0);
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    // a light veil at the top for the logo, a heavy scrim from mid-frame down for the type
    fzFeat_scrim(r, P, 0, 0, W, Math.round(H * 0.3), [[0, 0.62], [1, 0]]);
    const scrimTop = Math.round(H * 0.26);
    r.linearGradient(0, scrimTop, W, H - scrimTop, [[0, pRgba(P.deep2, 0)], [0.34, pRgba(P.deep2, 0.78)], [0.62, pRgba(P.deep2, 0.95)], [1, P.deep2]], 'bottom');
    mpLogo(r, a, false, pad, top - 6, 56);

    const lab = pT(28), accent = pSolid(P.deep2, PC.red, P.onDarkSub).fill;
    const subF = { family: 'Roboto', weight: '400', size: Math.round(pT(32) * G) };
    const head = String(v.head || '').toUpperCase();
    const floor = scrimTop + (H - scrimTop) * 0.3;               // the type never climbs above the solid part of the scrim
    const room = fy - pV(60) - floor;
    let sub = fzFeat_clamp(r, v.sub, subF, iW, 2);
    const subH = () => sub.length ? pV(30) + sub.length * subF.size * 1.42 : 0;
    // the headline is the poster: the standfirst only stays if it costs the headline almost nothing
    const HF = { family: 'Oswald', weight: '700' }, hMax = Math.round(pT(124) * G);
    const alone = fzFeat_fit(r, head, HF, iW, room - lab - pV(40), hMax, 52, 0.98);
    let hf = sub.length ? fzFeat_fit(r, head, HF, iW, room - lab - pV(40) - subH(), hMax, 52, 0.98) : alone;
    if (sub.length && hf.size < alone.size * 0.9) { sub = []; hf = alone; }
    let y = fy - pV(60) - (lab + pV(40) + hf.totalH + subH());
    fzFeat_category(r, P, v.eyebrow, pad, y, iW, lab, pV(120), P.onDark, accent); y += lab + pV(40);
    r.as('headline', () => r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, y, iW, { color: P.onDark, lineHeight: 0.98 }));
    y += hf.totalH;
    if (sub.length) { y += pV(30); r.drawLines(sub, subF, pad, y, iW, { color: P.onDarkSub, lineHeight: 1.42 }); }
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Read the story');
};
function fzFeat_posterWide(r, v, a, P, img) {
    const W = r.w, H = r.h, pad = 64, colW = Math.round(W * 0.56);
    if (img) fzFeat_duotone(r, P, img, 0, 0, W, H, 0.4); else fzFeat_art(r, P, 0, 0, W, H, 0);
    r.linearGradient(0, 0, W, H, [[0, P.deep2], [0.4, pRgba(P.deep2, 0.93)], [0.66, pRgba(P.deep2, 0.45)], [1, pRgba(P.deep2, 0)]], 'right');
    mpLogo(r, a, false, pad, pad - 12, 46);
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad + 8 - btnH;
    const accent = pSolid(P.deep2, PC.red, P.onDarkSub).fill;
    const lab = 20, top = pad + 46 + 40;
    const room = fy - 34 - top;
    const hf = fzFeat_fit(r, String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, colW, room - lab - 26, 78, 34, 0.98);
    let y = top + Math.max(0, (room - (lab + 26 + hf.totalH)) / 2);
    fzFeat_category(r, P, v.eyebrow, pad, y, colW, lab, 84, P.onDark, accent); y += lab + 26;
    r.as('headline', () => r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, y, colW, { color: P.onDark, lineHeight: 0.98 }));
    mpFooter(r, v, pad, fy, colW, btnSize, P.ctaDark, P.onDarkSub, 'Read the story');
}

// ---- feature.f — THE ARTICLE CARD ---------------------------------------------------------------
// The card's inner layout, measured first (draw=false) so the photo can take whatever is left.
function fzFeat_cardBody(r, v, P, x, y, w, sz, titleMaxH, draw) {
    const tf = { family: 'Plus Jakarta Sans', weight: '800' };
    const sf = { family: 'Inter', weight: '400', size: sz.stand };
    const bf = { family: 'Inter', weight: '600', size: sz.by };
    const hf = fzFeat_fit(r, String(v.head || ''), tf, w, titleMaxH, sz.titleMax, 30, 1.14);
    const stand = fzFeat_clamp(r, v.sub, sf, w, sz.standLines);
    const by = String(v.byline || '').trim();
    const btnH = Math.round(sz.btn * 2.35);
    const standH = stand.length ? sz.gap * 0.7 + stand.length * sf.size * 1.45 : 0;
    const byH = by ? sz.gap * 0.8 + bf.size * 1.2 : 0;
    const h = hf.totalH + standH + byH + sz.gap + btnH;
    if (draw === false) return { h, hf };
    let yy = y;
    r.as('headline', () => r.drawLines(hf.lines, { family: tf.family, weight: tf.weight, size: hf.size }, x, yy, w, { color: P.ink, lineHeight: 1.14 }));
    yy += hf.totalH;
    if (stand.length) { yy += sz.gap * 0.7; r.drawLines(stand, sf, x, yy, w, { color: P.muted, lineHeight: 1.45 }); yy += stand.length * sf.size * 1.45; }
    if (by) { yy += sz.gap * 0.8; r.drawLines([by], bf, x, yy, w, { color: P.muted }); yy += bf.size * 1.2; }
    yy += sz.gap * 0.5;
    r.strokeLine(x, yy, x + w, yy, P.line, 2);
    yy += sz.gap * 0.5;
    mpButton(r, v.cta || 'Read the article', x, yy, sz.btn, P.ctaLight, { maxW: w * 0.74 });
    // the quiet app affordances on the right: save + share
    const ic = Math.round(btnH * 0.5), iy = yy + (btnH - ic) / 2;
    r.drawIconPath('M6 3h12v18l-6-4.5L6 21z', x + w - ic, iy, ic, P.muted, 2);
    r.drawIconPath('M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7M12 3v12M7 8l5-5 5 5', x + w - ic * 2.6, iy, ic, P.muted, 2);
    return { h, hf };
}
function fzFeat_cardPhoto(r, P, img, x, y, w, h, radii) {
    if (img) r.drawCover(img, x, y, w, h, 0.5, 0.5, radii, 1);
    else fzFeat_art(r, P, x, y, w, h, radii);
}
FRESH['feature.f'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h, img = a.featured || null;
    if (W > H * 1.2) return fzFeat_cardWide(r, v, a, P, img);
    mpHero(r, P, { x: 0, y: H });
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow();
    mpLogo(r, a, false, pad, top - 6, 56);
    const urlF = { family: 'Roboto', weight: '500', size: pT(24) };
    const url = String(v.url || '').trim();
    const cardY = top + 56 + pV(46);
    const cardB = H - pad - pSafeB() - (url ? urlF.size + pV(44) : pV(20));
    const cw = iW, ch = cardB - cardY, rad = Math.round(pV(30)), cp = Math.round(pV(46) * (PG && PG.story ? 1.05 : 1));
    // the feed: two cards peeking out below this one
    r.fillRoundRect(pad + pV(70), cardB - rad, cw - pV(140), rad + pV(26), { tl: 0, tr: 0, br: rad, bl: rad }, mpMix(P.deep, '#ffffff', 0.08));
    r.fillRoundRect(pad + pV(34), cardB - rad, cw - pV(68), rad + pV(13), { tl: 0, tr: 0, br: rad, bl: rad }, mpMix(P.deep, '#ffffff', 0.17));
    const c = r.ctx;
    c.save(); c.shadowColor = 'rgba(0,0,0,0.38)'; c.shadowBlur = 60; c.shadowOffsetY = 24;
    r.fillRoundRect(pad, cardY, cw, ch, rad, '#ffffff'); c.restore();
    const tw = cw - cp * 2;
    const sz = { stand: pT(27), by: pT(22), btn: pT(25), gap: Math.round(pV(30)), titleMax: Math.round(pT(62) * G), standLines: PG && PG.story ? 3 : 2 };
    const photoMin = Math.round(ch * (PG && PG.story ? 0.3 : 0.34));
    const fixed = fzFeat_cardBody(r, v, P, 0, 0, tw, sz, 1e4, false);
    // the title first: as big as its ceiling allows, as long as the photo keeps its minimum
    const titleMaxH = Math.max(80, Math.min(sz.titleMax * 1.14 * 3, ch - photoMin - cp * 2 - (fixed.h - fixed.hf.totalH)));
    const body = fzFeat_cardBody(r, v, P, 0, 0, tw, sz, titleMaxH, false);
    const photoH = Math.round(ch - body.h - cp * 2);
    fzFeat_cardPhoto(r, P, img, pad, cardY, cw, photoH, { tl: rad, tr: rad, br: 0, bl: 0 });
    // category tag, sitting on the photo's lower-left like a news-app card
    const tz = Math.round(pT(20) * G), tagH = Math.round(tz * 2.1);
    mpPill(r, v.eyebrow, pad + cp, cardY + photoH - tagH - Math.round(cp * 0.55), tz, '#ffffff', P.accLight);
    fzFeat_cardBody(r, v, P, pad + cp, cardY + photoH + cp, tw, sz, titleMaxH, true);
    if (url) r.drawLines([url], urlF, pad, cardB + pV(44) - Math.round(urlF.size * 0.2), iW, { color: P.onDarkSub, align: 'center' });
};
function fzFeat_cardWide(r, v, a, P, img) {
    const W = r.w, H = r.h, pad = 56;
    mpHero(r, P, { x: 0, y: H });
    mpLogo(r, a, false, pad, 40, 44);
    const url = String(v.url || '').trim();
    const cardY = 116, cardB = H - pad + 8, cw = W - pad * 2, ch = cardB - cardY, rad = 26;
    const c = r.ctx;
    c.save(); c.shadowColor = 'rgba(0,0,0,0.38)'; c.shadowBlur = 50; c.shadowOffsetY = 20;
    r.fillRoundRect(pad, cardY, cw, ch, rad, '#ffffff'); c.restore();
    const pw = Math.round(cw * 0.42);
    fzFeat_cardPhoto(r, P, img, pad, cardY, pw, ch, { tl: rad, tr: 0, br: 0, bl: rad });
    mpPill(r, v.eyebrow, pad + 26, cardY + ch - 26 - Math.round(17 * 2.1), 17, '#ffffff', P.accLight);
    const cp = 40, tx = pad + pw + cp, tw = cw - pw - cp * 2;
    const sz = { stand: 21, by: 17, btn: 19, gap: 20, titleMax: 44, standLines: 2 };
    const fixed = fzFeat_cardBody(r, v, P, 0, 0, tw, sz, 1e4, false);
    const titleMaxH = Math.max(60, ch - cp * 2 - (fixed.h - fixed.hf.totalH));
    const body = fzFeat_cardBody(r, v, P, 0, 0, tw, sz, titleMaxH, false);
    fzFeat_cardBody(r, v, P, tx, cardY + Math.max(cp, (ch - body.h) / 2), tw, sz, titleMaxH, true);
    if (url) {
        // the site rides the logo's line, after a hairline — the top-right corner stays free
        const lg = a.logoW || a.logoC, lw = lg ? Math.min(44 * lg.width / lg.height, 240) : -28;
        if (lg) r.strokeLine(pad + lw + 26, 46, pad + lw + 26, 78, mpMix(P.deep, '#ffffff', 0.3), 2);
        r.drawLines([url], { family: 'Roboto', weight: '500', size: 20 }, pad + lw + 50, 51, 520, { color: P.onDarkSub, align: 'left' });
    }
}

// ---- founder ---------------------------------------------------------------------------------------------
// ===================== FOUNDER FOCUS (founder) — fresh directions, December 2026 =====================
//   founder.d  THE NAME BANNER — type-led: the founder's surname set as big as the frame allows, the
//              first name and business beside a small round portrait, the story hook on a deep band.
//   founder.e  THE POLAROID    — the portrait as a slightly tilted instant photo, name and business
//              written in the frame's margin, the hook headline underneath (beside it on landscape).
// The photo slot is the founder's portrait (a.featured); without one both draw the initials.

function fzFndr_split(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) return { first: '', last: parts[0] || '' };
    return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] };
}
function fzFndr_initials(name) {
    return String(name || '').trim().split(/\s+/).map(w => Array.from(w)[0]).filter(ch => ch && /[A-Za-z0-9À-ɏ]/.test(ch)).slice(0, 2).join('').toUpperCase();
}
// Round portrait with an accent ring. Initials on the brand when there is no photo.
function fzFndr_round(r, P, img, name, x, y, d, ring) {
    const c = r.ctx, rw = Math.max(4, Math.round(d * 0.035)), gap = Math.round(rw * 1.6);
    c.save(); c.lineWidth = rw; c.strokeStyle = ring; c.beginPath(); c.arc(x + d / 2, y + d / 2, d / 2 + gap, 0, Math.PI * 2); c.stroke(); c.restore();
    if (img) {
        c.save(); c.beginPath(); c.arc(x + d / 2, y + d / 2, d / 2, 0, Math.PI * 2); c.clip();
        r.drawCover(img, x, y, d, d, 0.5, 0.28, 0, 1); c.restore();
    } else {
        c.save(); c.fillStyle = P.deep; c.beginPath(); c.arc(x + d / 2, y + d / 2, d / 2, 0, Math.PI * 2); c.fill(); c.restore();
        r._tr('fill', { x: x + d * 0.15, y: y + d * 0.15, w: d * 0.7, h: d * 0.7, color: P.deep });   // the disc, for the contrast check
        const ini = fzFndr_initials(name);
        if (ini) r.drawLines([ini], { family: 'Oswald', weight: '700', size: Math.round(d * 0.36) }, x, y + d * 0.3, d, { color: '#ffffff', align: 'center' });
    }
}
// The largest single-line size for `text` in w, capped.
function fzFndr_lineSize(r, text, font, w, max) {
    const tw = r.textWidth(text, Object.assign({}, font, { size: 100 }));
    return Math.max(24, Math.min(max, Math.floor(100 * w * 0.97 / Math.max(1, tw))));
}

// ---- founder.d — THE NAME BANNER ---------------------------------------------------------------
// Measures (draw=false) or draws the name block: portrait + first name + role on one row, surname below.
function fzFndr_nameBlock(r, v, a, P, x, y, w, sz, draw) {
    const nm = fzFndr_split(v.name);
    const firstF = { family: 'Oswald', weight: '500', size: sz.first };
    const roleF = { family: 'Roboto', weight: '500', size: sz.role };
    const d = sz.portrait, tx = x + d + Math.round(d * 0.22), tw = w - (tx - x);
    const role = String(v.authorRole || '').trim();
    const roleLines = role ? r.wrap(role, roleF, tw).slice(0, 2) : [];
    const firstT = nm.first.toUpperCase();
    // the first name(s): at most two lines, shrunk to fit (with room for the tracking), so a long name
    // can never run down the canvas into the band
    const ff = firstT ? r.fitFontSize(firstT, firstF, tw * 0.86, Math.round(sz.first * 1.12 * 2), 1.12, { max: sz.first, min: 20 }) : null;
    if (ff) { ff.lines = ff.lines.slice(0, 2); firstF.size = ff.size; }
    const firstH = ff ? Math.round(ff.size * 1.12 * ff.lines.length) : 0;
    const textH = firstH + (roleLines.length ? Math.round(sz.first * 0.18) + roleLines.length * sz.role * 1.3 : 0);
    const rowH = Math.max(d, textH);
    const lastT = nm.last.toUpperCase();
    const lastF = { family: 'Oswald', weight: '700' };
    const lastS = Math.min(sz.lastMax, fzFndr_lineSize(r, lastT, lastF, w, sz.lastMax));
    const lastH = lastT ? Math.round(lastS * 0.86) : 0;           // Oswald caps sit well inside the em box
    const gap = Math.round(sz.first * 0.55);
    const h = rowH + gap + lastH;
    if (draw === false) return { h, lastS };
    fzFndr_round(r, P, a.featured || null, v.name, x + Math.round(d * 0.06), y + (rowH - d) / 2, d - Math.round(d * 0.12), P.accLight);
    let ty = y + (rowH - textH) / 2;
    if (ff) { mpTrack(r, Math.round(ff.size * 0.12), () => r.drawLines(ff.lines, firstF, tx, ty, tw, { color: P.accLight, lineHeight: 1.12 })); ty += firstH + Math.round(sz.first * 0.18); }
    if (roleLines.length) r.drawLines(roleLines, roleF, tx, ty, tw, { color: P.muted, lineHeight: 1.3 });
    // the surname: the loudest thing on the canvas (top trimmed to the cap height)
    if (lastT) r.as('headline', () => r.drawLines([lastT], { family: 'Oswald', weight: '700', size: lastS }, x - Math.round(lastS * 0.03), y + rowH + gap - Math.round(lastS * 0.12), w + Math.round(lastS * 0.06), { color: P.ink, lineHeight: 1 }));
    return { h, lastS };
}
FRESH['founder.d'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzFndr_bannerWide(r, v, a, P);
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow();
    r.fillBg(P.paper);
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    // the deep band: the hook and the call to action, sized to its copy
    const hookF = { family: 'Newsreader', weight: '600' };
    const hMax = PG && PG.story ? Math.round(pT(50) * G) : pT(44);
    const hf = r.fitFontSize(String(v.head || ''), hookF, iW, Math.round(hMax * 1.22 * 3), 1.22, { max: hMax, min: 30 });
    const bandTop = Math.round(fy - pV(52) - hf.totalH - pV(60));
    r.rect(0, bandTop, W, H - bandTop, P.deep);
    r.rect(pad, bandTop, pV(120), pV(12), pSolid(P.deep, PC.red, P.onDarkSub).fill);
    r.drawLines(hf.lines, { family: hookF.family, weight: hookF.weight, size: hf.size }, pad, bandTop + pV(60), iW, { color: P.onDark, lineHeight: 1.22 });
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Read the story');
    // the paper: logo, eyebrow, then the name block centred in what is left
    mpLogo(r, a, true, pad, top - 6, 56);
    const eb = pT(26), ebY = top + 56 + pV(44);
    mpEyebrow(r, v.eyebrow, pad, ebY, iW, P.muted, eb);
    const zoneT = ebY + eb + pV(40), zoneB = bandTop - pV(56);
    const sz = { portrait: Math.round(pV(150) * G), first: Math.round(pT(52) * G), role: Math.round(pT(28) * G), lastMax: 420 };
    let m = fzFndr_nameBlock(r, v, a, P, pad, 0, iW, sz, false);
    if (m.h > zoneB - zoneT) {          // a long surname on a short canvas: cap it to the zone
        sz.lastMax = Math.max(60, Math.floor(m.lastS * (zoneB - zoneT - (m.h - m.lastS * 0.86)) / (m.lastS * 0.86)));
        m = fzFndr_nameBlock(r, v, a, P, pad, 0, iW, sz, false);
    }
    fzFndr_nameBlock(r, v, a, P, pad, zoneT + Math.max(0, (zoneB - zoneT - m.h) * 0.55), iW, sz, true);
};
function fzFndr_bannerWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 60, panelW = Math.round(W * 0.38), panelX = W - panelW;
    r.fillBg(P.paper);
    r.rect(panelX, 0, panelW, H, P.deep);
    const colW = panelX - pad * 2;
    mpLogo(r, a, true, pad, pad - 12, 46);
    mpEyebrow(r, v.eyebrow, pad, pad + 46 + 30, colW, P.muted, 20);
    const zoneT = pad + 46 + 30 + 20 + 30, zoneB = H - pad;
    const sz = { portrait: 112, first: 38, role: 21, lastMax: 230 };
    let m = fzFndr_nameBlock(r, v, a, P, pad, 0, colW, sz, false);
    if (m.h > zoneB - zoneT) { sz.lastMax = Math.max(48, Math.floor(m.lastS * (zoneB - zoneT - (m.h - m.lastS * 0.86)) / (m.lastS * 0.86))); m = fzFndr_nameBlock(r, v, a, P, pad, 0, colW, sz, false); }
    fzFndr_nameBlock(r, v, a, P, pad, zoneT + Math.max(0, (zoneB - zoneT - m.h) * 0.5), colW, sz, true);
    // the panel: accent rule, hook, button
    const px = panelX + 48, pw = panelW - 96, btnSize = 21, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    const hookF = { family: 'Newsreader', weight: '600' };
    const ptop = 150;
    const hf = r.fitFontSize(String(v.head || ''), hookF, pw, fy - 40 - ptop - 34, 1.22, { max: 38, min: 22 });
    let y = ptop + Math.max(0, (fy - 40 - ptop - 34 - hf.totalH) / 2);
    r.rect(px, y, 80, 9, pSolid(P.deep, PC.red, P.onDarkSub).fill); y += 9 + 25;
    r.drawLines(hf.lines, { family: hookF.family, weight: hookF.weight, size: hf.size }, px, y, pw, { color: P.onDark, lineHeight: 1.22 });
    mpButton(r, v.cta || 'Read the story', px, fy, btnSize, P.ctaDark, { maxW: pw });
}

// ---- founder.e — THE POLAROID ------------------------------------------------------------------
// Draws the instant photo centred on (cx, cy), fw wide, turned by `deg`.
function fzFndr_polaroid(r, v, a, P, cx, cy, fw, deg) {
    const c = r.ctx, img = a.featured || null;
    const fh = Math.round(fw * 1.2), m = Math.round(fw * 0.055), ph = fw - m * 2;
    const frame = mpMix('#ffffff', P.deep, 0.025);
    c.save();
    c.translate(cx, cy); c.rotate(deg * Math.PI / 180);
    const x = -fw / 2, y = -fh / 2;
    c.save(); c.shadowColor = 'rgba(0,0,0,0.42)'; c.shadowBlur = Math.round(fw * 0.08); c.shadowOffsetY = Math.round(fw * 0.035);
    r.fillRoundRect(x, y, fw, fh, Math.round(fw * 0.012), frame); c.restore();
    if (img) {
        c.save(); c.filter = 'saturate(0.88) contrast(1.04)'; r.drawCover(img, x + m, y + m, ph, ph, 0.5, 0.25, 0, 1); c.restore();
    } else {
        r.linearGradient(x + m, y + m, ph, ph, [[0, P.deep2], [0.6, P.deep], [1, P.plum]], 'br');
        const ini = fzFndr_initials(v.name);
        if (ini) r.drawLines([ini], { family: 'Newsreader', weight: '600', size: Math.round(ph * 0.34) }, x + m, y + m + ph * 0.3, ph, { color: mpMix(P.deep, '#ffffff', 0.78), align: 'center' });
    }
    // the caption, written in the frame's deep bottom margin
    const capY = y + m + ph, capH = fh - m - ph;
    const nm = String(v.name || '').trim(), role = String(v.authorRole || '').trim();
    // one line each: shrink to the margin's width (never wrap into the photo or off the frame)
    const nf = { family: 'Newsreader', weight: '600', size: Math.round(fw * 0.072) };
    if (nm) nf.size = Math.max(Math.round(fw * 0.04), Math.min(nf.size, fzFndr_lineSize(r, nm, nf, ph, nf.size)));
    const rf = { family: 'Inter', weight: '500', size: Math.round(fw * 0.04) };
    let roleT = role;
    if (role) {
        rf.size = Math.max(Math.round(fw * 0.03), Math.min(rf.size, fzFndr_lineSize(r, role, rf, ph, rf.size)));
        while (roleT.length > 1 && r.textWidth(roleT, rf) > ph * 0.97) roleT = roleT.replace(/\s*\S+$/, '') + '…';
    }
    const blockH = (nm ? nf.size * 1.1 : 0) + (role ? Math.round(fw * 0.02) + rf.size * 1.2 : 0);
    let ty = capY + (capH - blockH) / 2 - Math.round(fw * 0.008);
    if (nm) { r.drawLines([nm], nf, x + m, ty, ph, { color: P.ink, align: 'center' }); ty += nf.size * 1.1 + Math.round(fw * 0.02); }
    if (role) r.drawLines([roleT], rf, x + m, ty, ph, { color: P.muted, align: 'center' });
    c.restore();
    // a strip of tape across the top edge (drawn untraced: it is decoration, not a surface)
    c.save(); c.translate(cx, cy); c.rotate((deg + 4) * Math.PI / 180);
    c.fillStyle = pRgba(mpMix('#ffffff', P.plum, 0.18), 0.82);
    c.fillRect(-fw * 0.15, -fh / 2 - fw * 0.035, fw * 0.3, fw * 0.075);
    c.restore();
    return { w: fw, h: fh };
}
// Axis-aligned extent of a w x h box turned by deg.
function fzFndr_rotBox(w, h, deg) { const t = Math.abs(deg) * Math.PI / 180; return { w: w * Math.cos(t) + h * Math.sin(t), h: w * Math.sin(t) + h * Math.cos(t) }; }
FRESH['founder.e'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzFndr_polaroidWide(r, v, a, P);
    mpHero(r, P, { x: W, y: 0 });
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow();
    mpLogo(r, a, false, pad, top - 6, 56);
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    const eb = pT(26);
    const hf = mpHeadMeasure(r, v.head, iW, Math.round(pT(58) * G * 1.06 * 3), Math.round(pT(58) * G), 40, 1.06);
    const textH = eb + pV(24) + hf.totalH;
    const textY = fy - pV(56) - textH;
    // the photo takes everything above the copy
    const zoneT = top + pV(8), zoneB = textY - pV(56), deg = -3.5;
    const k = fzFndr_rotBox(1, 1.2, deg);
    const fw = Math.round(Math.min(iW * 0.66, (zoneB - zoneT) / k.h));
    fzFndr_polaroid(r, v, a, P, W / 2 + iW * 0.06, (zoneT + zoneB) / 2, fw, deg);
    mpEyebrow(r, v.eyebrow, pad, textY, iW, P.accDark, eb);
    mpHead(r, v.head, pad, textY + eb + pV(24), iW, hf.totalH + 2, P.onDark, hf.size, hf.size, 1.06);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Read the interview');
};
function fzFndr_polaroidWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 64, colW = Math.round(W * 0.5);
    mpHero(r, P, { x: W, y: H });
    mpLogo(r, a, false, pad, pad - 12, 46);
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad + 6 - btnH;
    const top = pad + 46 + 40, room = fy - 36 - top;
    const hf = mpHeadMeasure(r, v.head, colW, room - 20 - 18, 56, 28, 1.06);
    let y = top + Math.max(0, (room - (20 + 18 + hf.totalH)) / 2);
    mpEyebrow(r, v.eyebrow, pad, y, colW, P.accDark, 20); y += 20 + 18;
    mpHead(r, v.head, pad, y, colW, hf.totalH + 2, P.onDark, hf.size, hf.size, 1.06);
    mpFooter(r, v, pad, fy, colW, btnSize, P.ctaDark, P.onDarkSub, 'Read the interview');
    const deg = 4, k = fzFndr_rotBox(1, 1.2, deg);
    const zx = pad + colW + 40, zw = W - zx - 40;
    const fw = Math.round(Math.min(zw / k.w, (H - 70) / k.h));
    fzFndr_polaroid(r, v, a, P, zx + zw / 2, H / 2 + 10, fw, deg);
}

// ---- contributor -----------------------------------------------------------------------------------------
// ===================== CONTRIBUTOR · WRITTEN BY — fresh directions, December 2026 =====================
//   contributor.c  THE BYLINE STRIP — dark; the headline owns the frame, and a light columnist strip is
//                  anchored along the bottom edge: round portrait breaking out of it, "written by",
//                  name, role, and the one call to action at its right end.
//   contributor.d  THE OP-ED        — a newspaper opinion page: masthead rules, an "Opinion" label, a
//                  serif (Newsreader) headline, the standfirst opened with a drop cap, an author line.
// The photo slot is the contributor's portrait (a.featured); without one both draw the initials.

function fzCtb_initials(name) {
    return String(name || '').trim().split(/\s+/).map(w => w[0]).filter(Boolean).slice(0, 2).join('').toUpperCase();
}
// Round portrait; `ring` (optional) is a solid halo that separates it from whatever is behind.
function fzCtb_portrait(r, P, a, v, x, y, d, ring, ringW) {
    const c = r.ctx;
    if (ring) { c.save(); c.fillStyle = ring; c.beginPath(); c.arc(x + d / 2, y + d / 2, d / 2 + ringW, 0, Math.PI * 2); c.fill(); c.restore(); }
    if (a.featured) {
        c.save(); c.beginPath(); c.arc(x + d / 2, y + d / 2, d / 2, 0, Math.PI * 2); c.clip();
        r.drawCover(a.featured, x, y, d, d, 0.5, 0.28, 0, 1); c.restore();
    } else {
        c.save(); c.fillStyle = P.deep; c.beginPath(); c.arc(x + d / 2, y + d / 2, d / 2, 0, Math.PI * 2); c.fill(); c.restore();
        r._tr('fill', { x: x + d * 0.15, y: y + d * 0.15, w: d * 0.7, h: d * 0.7, color: P.deep });   // the disc, for the contrast check
        const ini = fzCtb_initials(v.name);
        if (ini) r.drawLines([ini], { family: 'Oswald', weight: '700', size: Math.round(d * 0.36) }, x, y + d * 0.3, d, { color: '#ffffff', align: 'center' });
    }
}

// ---- contributor.c — THE BYLINE STRIP ----------------------------------------------------------
// The byline text block (label, name, role). Measures with draw=false.
function fzCtb_byline(r, v, P, x, y, w, s, draw) {
    const labF = { family: 'Oswald', weight: '500', size: s.lab };
    const nameF = { family: 'Oswald', weight: '700', size: s.name };
    const roleF = { family: 'Roboto', weight: '400', size: s.role };
    const lab = String(v.writtenBy == null ? 'Written by' : v.writtenBy).toUpperCase().trim();
    const name = String(v.name || '').toUpperCase().trim();
    const nameLines = name ? r.wrap(name, nameF, w).slice(0, 2) : [];
    const roleLines = String(v.designation || '').trim() ? r.wrap(String(v.designation), roleF, w).slice(0, 2) : [];
    const h = (lab ? s.lab * 1.5 : 0) + nameLines.length * s.name * 1.1 + (roleLines.length ? Math.round(s.role * 0.3) + roleLines.length * s.role * 1.3 : 0);
    if (draw === false) return h;
    let yy = y;
    if (lab) { mpTrack(r, Math.round(s.lab * 0.16), () => r.drawLines([lab], labF, x, yy, w, { color: P.accLight })); yy += s.lab * 1.5; }
    if (nameLines.length) { r.drawLines(nameLines, nameF, x, yy, w, { color: P.ink, lineHeight: 1.1 }); yy += nameLines.length * s.name * 1.1 + Math.round(s.role * 0.3); }
    if (roleLines.length) r.drawLines(roleLines, roleF, x, yy, w, { color: P.muted, lineHeight: 1.3 });
    return h;
}
// The strip itself, full-bleed from `top` to the bottom edge. With `withBtn` the call to action sits
// at its right end (landscape); otherwise the byline gets the whole width.
function fzCtb_strip(r, v, a, P, top, pad, innerB, s, withBtn) {
    const W = r.w, H = r.h, iW = W - pad * 2;
    r.rect(0, top, W, H - top, P.paper);
    const d = s.portrait, ringW = Math.max(6, Math.round(d * 0.05));
    let bw = 0;
    if (withBtn) {
        const t = String(v.cta || 'Read the article').replace(/\s*[→>]+\s*$/, '').toUpperCase();
        bw = mpTrack(r, 1.5, () => r.textWidth(t, { family: 'Oswald', weight: '700', size: s.btn })) + Math.round(s.btn * 1.15) * 2 + Math.round(s.btn * 0.9) + Math.round(s.btn * 0.45) + Math.round(pad * 0.4);
    }
    const tx = pad + d + Math.round(d * 0.22), tw = iW - (tx - pad) - bw;
    const bh = fzCtb_byline(r, v, P, 0, 0, tw, s, false);
    const midY = top + (innerB - top) / 2;
    // the portrait breaks out of the strip's top edge, ringed in the strip colour
    const py = Math.min(top - Math.round(d * 0.32), midY - d / 2);
    fzCtb_portrait(r, P, a, v, pad, py, d, P.paper, ringW);
    fzCtb_byline(r, v, P, tx, midY - bh / 2, tw, s, true);
    if (withBtn) mpButton(r, v.cta || 'Read the article', pad + iW, midY - Math.round(s.btn * 2.35) / 2, s.btn, P.ctaLight, { align: 'right' });
}
FRESH['contributor.c'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzCtb_stripWide(r, v, a, P);
    mpHero(r, P, { x: W, y: 0 });
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow();
    const s = { lab: pT(22), name: Math.round(pT(40) * G), role: Math.round(pT(26) * G), portrait: Math.round(pV(150) * G) };
    // the strip: from just above the story chrome (or the frame's foot) down through the bottom edge
    const innerB = H - pSafeB() - Math.round(pV(40));
    const bh = fzCtb_byline(r, v, P, 0, 0, iW - s.portrait * 1.22, s, false);
    const stripH = Math.round(Math.max(s.portrait * 0.7, bh) + pV(70));
    const stripTop = innerB - stripH + Math.round(pV(20));
    fzCtb_strip(r, v, a, P, stripTop, pad, innerB, s, false);
    // the hero: logo, eyebrow, the headline as large as the stage allows, standfirst, the button
    mpLogo(r, a, false, pad, top - 6, 56);
    const btnSize = pT(28), btnH = Math.round(btnSize * 2.35);
    const fy = stripTop - Math.round(s.portrait * 0.32) - pV(44) - btnH;
    const eb = pT(26), y0 = top + 56 + pV(52), yB = fy - pV(52);
    const subF = { family: 'Roboto', weight: '400', size: Math.round(pT(32) * G) };
    const sub = String(v.sub || '').trim() ? r.wrap(String(v.sub), subF, iW).slice(0, 3) : [];
    const subH = sub.length ? pV(30) + sub.length * subF.size * 1.42 : 0;
    const room = yB - y0 - eb - pV(30);
    const hMax = Math.round(pT(118) * G);
    const alone = mpHeadMeasure(r, v.head, iW, room, hMax, 44, 1.0);
    let hf = sub.length ? mpHeadMeasure(r, v.head, iW, room - subH, hMax, 44, 1.0) : alone;
    const showSub = sub.length > 0 && hf.size >= alone.size * 0.85;
    if (!showSub) hf = alone;
    const stack = eb + pV(30) + hf.totalH + (showSub ? subH : 0);
    let y = y0 + Math.max(0, (yB - y0 - stack) * 0.5);
    r.rect(pad, y + Math.round(eb * 0.35), pV(56), Math.max(6, Math.round(eb * 0.3)), pSolid(P.deep, PC.red, P.onDarkSub).fill);
    mpEyebrow(r, v.eyebrow, pad + pV(56) + Math.round(eb * 0.6), y, iW, P.onDarkSub, eb); y += eb + pV(30);
    mpHead(r, v.head, pad, y, iW, hf.totalH + 2, P.onDark, hf.size, hf.size, 1.0); y += hf.totalH;
    if (showSub) r.drawLines(sub, subF, pad, y + pV(30), iW, { color: P.onDarkSub, lineHeight: 1.42 });
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Read the column');
};
function fzCtb_stripWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 60, iW = W - pad * 2;
    mpHero(r, P, { x: W, y: 0 });
    const s = { lab: 15, name: 27, role: 18, btn: 20, portrait: 104 };
    const stripTop = H - 150;
    fzCtb_strip(r, v, a, P, stripTop, pad, H - 4, s, true);
    mpLogo(r, a, false, pad, 40, 44);
    const eb = 19, y0 = 40 + 44 + 38, yB = stripTop - Math.round(s.portrait * 0.32) - 24;
    const hf = mpHeadMeasure(r, v.head, iW * 0.86, yB - y0 - eb - 20, 76, 30, 1.0);
    let y = y0 + Math.max(0, (yB - y0 - (eb + 20 + hf.totalH)) * 0.5);
    r.rect(pad, y + 7, 44, 6, pSolid(P.deep, PC.red, P.onDarkSub).fill);
    mpEyebrow(r, v.eyebrow, pad + 44 + 12, y, iW, P.onDarkSub, eb); y += eb + 20;
    mpHead(r, v.head, pad, y, iW * 0.86, hf.totalH + 2, P.onDark, hf.size, hf.size, 1.0);
}

// ---- contributor.d — THE OP-ED -----------------------------------------------------------------
// Wrap `text` with the first `n` lines narrowed by `indent` (the drop cap's column).
function fzCtb_dropWrap(r, text, font, w, indent, n) {
    r.setFont(font);
    const words = String(text || '').split(/\s+/).filter(Boolean), lines = [];
    let cur = '';
    for (const wd of words) {
        const lw = lines.length < n ? w - indent : w;
        const cand = cur ? cur + ' ' + wd : wd;
        if (r.ctx.measureText(cand).width <= lw || !cur) cur = cand;
        else { lines.push(cur); cur = wd; }
    }
    if (cur) lines.push(cur);
    return lines;
}
// The standfirst with a drop cap. Returns its height; draw=false only measures.
function fzCtb_standfirst(r, v, P, x, y, w, size, maxLines, draw) {
    const txt = String(v.sub || '').trim(); if (!txt) return 0;
    const lh = 1.42, f = { family: 'Newsreader', weight: '500', size: size };
    const m = txt.match(/^([“"'‘(]*)(\S)/);
    const capCh = m ? (m[1] + m[2]) : txt[0], rest = txt.slice(capCh.length);
    const n = 3, capF0 = { family: 'Newsreader', weight: '700', size: 100 };
    // size the cap from real glyph metrics: its top on line 1's cap height, its foot on line n's baseline
    r.setFont(f); const bm = r.ctx.measureText('E');
    const capTop = -bm.actualBoundingBoxAscent, baseN = (n - 1) * size * lh + bm.actualBoundingBoxDescent;
    r.setFont(capF0); const cm = r.ctx.measureText(capCh);
    const capSize = Math.round(100 * (baseN - capTop) / (cm.actualBoundingBoxAscent + cm.actualBoundingBoxDescent));
    const capF = { family: 'Newsreader', weight: '700', size: capSize };
    const capDy = capTop + cm.actualBoundingBoxAscent * capSize / 100;
    const capW = r.textWidth(capCh, capF) + Math.round(size * 0.28);
    // the first word's remainder starts the first line, flush to the cap
    let lines = fzCtb_dropWrap(r, rest, f, w, capW, n);
    if (lines.length > maxLines) {
        lines = lines.slice(0, maxLines);
        let last = lines[maxLines - 1];
        while (last.length > 1 && r.textWidth(last + '…', f) > (maxLines <= n ? w - capW : w)) last = last.replace(/\s*\S+$/, '');
        lines[maxLines - 1] = last.replace(/[,.;:\s]+$/, '') + '…';
    }
    const h = Math.max(lines.length, Math.min(n, lines.length + 1)) * size * lh;
    if (draw === false) return h;
    // the cap's top sits on the first line's cap height, its foot on the n-th line's baseline
    r.drawLines([capCh], capF, x - Math.round(capSize * 0.02), y + capDy, capW + capSize, { color: P.accLight, lineHeight: 1 });
    lines.forEach((ln, i) => r.drawLines([ln], f, x + (i < n ? capW : 0), y + i * size * lh, w - (i < n ? capW : 0), { color: P.ink, lineHeight: lh }));
    return h;
}
function fzCtb_author(r, v, a, P, x, y, w, s, draw) {
    const d = s.portrait, tx = x + d + Math.round(d * 0.28), tw = w - (tx - x);
    const nf = { family: 'Newsreader', weight: '600', size: s.name }, rf = { family: 'Inter', weight: '500', size: s.role };
    const by = String(v.writtenBy == null ? 'By' : v.writtenBy).trim();
    const nm = (by ? by + ' ' : '') + String(v.name || '').trim();
    const nameLines = r.wrap(nm, nf, tw).slice(0, 2);
    const roleLines = String(v.designation || '').trim() ? r.wrap(String(v.designation), rf, tw).slice(0, 2) : [];
    const th = nameLines.length * s.name * 1.2 + (roleLines.length ? Math.round(s.role * 0.35) + roleLines.length * s.role * 1.3 : 0);
    const h = Math.max(d, th);
    if (draw === false) return h;
    fzCtb_portrait(r, P, a, v, x, y + (h - d) / 2, d, null, 0);
    let ty = y + (h - th) / 2;
    r.drawLines(nameLines, nf, tx, ty, tw, { color: P.ink, lineHeight: 1.2 }); ty += nameLines.length * s.name * 1.2 + Math.round(s.role * 0.35);
    if (roleLines.length) r.drawLines(roleLines, rf, tx, ty, tw, { color: P.muted, lineHeight: 1.3 });
    return h;
}
// The call to action as an editorial text link with a drawn arrow and an underline.
function fzCtb_link(r, P, text, x, y, size) {
    const t = String(text || 'Read the column').replace(/\s*[→>]+\s*$/, '').toUpperCase();
    const f = { family: 'Oswald', weight: '700', size: size };
    const tw = mpTrack(r, 1.5, () => r.textWidth(t, f));
    r.as('cta', () => mpTrack(r, 1.5, () => r.drawLines([t], f, x, y, tw + 10, { color: P.accLight })));
    const ar = Math.round(size * 0.9);
    r.drawIconPath('M5 12h14M13 6l6 6-6 6', x + tw + Math.round(size * 0.4), y + (size - ar) / 2 + 1, ar, P.accLight, 2.6);
    r.rect(x, y + Math.round(size * 1.3), tw + Math.round(size * 0.4) + ar, Math.max(3, Math.round(size * 0.09)), P.accLight);
    return size * 1.4;
}
// Masthead: thick rule, the Opinion label + site on one line, thin rule. Returns its height.
function fzCtb_masthead(r, v, P, x, y, w, lab, showUrl) {
    r.rect(x, y, w, Math.max(5, Math.round(lab * 0.2)), P.ink);
    const ly = y + Math.round(lab * 0.75);
    mpTrack(r, Math.round(lab * 0.2), () => r.drawLines([String(v.eyebrow || 'Opinion').toUpperCase()], { family: 'Oswald', weight: '700', size: lab }, x, ly, w * 0.6, { color: P.accLight }));
    if (showUrl && String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Newsreader', weight: '500', size: Math.round(lab * 0.85) }, x, ly + Math.round(lab * 0.12), w, { color: P.muted, align: 'right' });
    const ry = ly + Math.round(lab * 1.75);
    r.rect(x, ry, w, 2, P.ink);
    return ry + 2 - y;
}
FRESH['contributor.d'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzCtb_opedWide(r, v, a, P);
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow();
    r.fillBg(P.paper);
    mpLogo(r, a, true, pad, top - 6, 56);
    let y = top + 56 + pV(40);
    y += fzCtb_masthead(r, v, P, pad, y, iW, pT(30), true) + pV(44);
    // bottom: author line, rule, the link
    const linkS = pT(30), fy = H - pad - pSafeB() - Math.round(linkS * 1.45);
    const as = { portrait: Math.round(pV(96) * G), name: Math.round(pT(32) * G), role: Math.round(pT(23) * G) };
    const authH = fzCtb_author(r, v, a, P, pad, 0, iW, as, false);
    const authY = fy - pV(40) - authH;
    // middle: headline and standfirst share what is left; the headline takes the slack
    const sz = Math.round(pT(31) * G), maxLines = PG && PG.story ? 6 : 4;
    const standH = fzCtb_standfirst(r, v, P, 0, 0, iW, sz, maxLines, false);
    const room = authY - pV(48) - y;
    const HF = { family: 'Newsreader', weight: '700' };
    const hf = r.fitFontSize(String(v.head || ''), HF, iW, room - standH - pV(40), 1.08, { max: Math.round(pT(86) * G), min: 36 });
    const slack = Math.max(0, room - hf.totalH - pV(40) - standH);
    y += slack * 0.3;
    r.as('headline', () => r.drawLines(hf.lines, { family: HF.family, weight: HF.weight, size: hf.size }, pad, y, iW, { color: P.ink, lineHeight: 1.08 }));
    y += hf.totalH + pV(40) + slack * 0.25;
    fzCtb_standfirst(r, v, P, pad, y, iW, sz, maxLines, true);
    r.rect(pad, authY - pV(30), pV(90), 3, P.ink);
    fzCtb_author(r, v, a, P, pad, authY, iW, as, true);
    r.rect(pad, fy - pV(22), iW, 2, P.line);
    fzCtb_link(r, P, v.cta, pad, fy, linkS);
};
function fzCtb_opedWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 60, iW = W - pad * 2;
    r.fillBg(P.paper);
    mpLogo(r, a, true, pad, 40, 44);
    let y = 40 + 44 + 26;
    y += fzCtb_masthead(r, v, P, pad, y, iW, 22, false) + 30;
    const lw = Math.round(iW * 0.56), gx = pad + lw + 36, rx = gx + 36, rw = pad + iW - rx;
    r.rect(gx, y, 2, H - pad - y, P.line);
    // left column: the headline, the link under it
    const linkS = 22, ly = H - pad - Math.round(linkS * 1.45);
    const HF = { family: 'Newsreader', weight: '700' };
    const hf = r.fitFontSize(String(v.head || ''), HF, lw, ly - 30 - y, 1.08, { max: 64, min: 30 });
    r.as('headline', () => r.drawLines(hf.lines, { family: HF.family, weight: HF.weight, size: hf.size }, pad, y + Math.max(0, (ly - 30 - y - hf.totalH) * 0.3), lw, { color: P.ink, lineHeight: 1.08 }));
    fzCtb_link(r, P, v.cta, pad, ly, linkS);
    // right column: standfirst with the drop cap, then the author
    const as = { portrait: 72, name: 22, role: 16 };
    const authH = fzCtb_author(r, v, a, P, rx, 0, rw, as, false);
    const authY = H - pad - authH;
    let sz = 27, standH = fzCtb_standfirst(r, v, P, 0, 0, rw, sz, 7, false);
    while (sz > 16 && standH > authY - 28 - y) { sz--; standH = fzCtb_standfirst(r, v, P, 0, 0, rw, sz, 7, false); }
    fzCtb_standfirst(r, v, P, rx, y, rw, sz, 7, true);
    fzCtb_author(r, v, a, P, rx, authY, rw, as, true);
}

// ---- roundup ---------------------------------------------------------------------------------------------
// ===================== ROUNDUP — fresh directions, December 2026 =====================
//   roundup.d  The Ticker            dark  — the week's stories as stacked news-strip bars, each with a tag block
//   roundup.e  Table of Contents     light — an "In this edition" contents page, serif titles, dotted leaders to 01/02/03
// Built on the mp* toolkit (mpPal / mpHero / mpHead / mpFooter); all colour is brand-derived.

function fzRnd_items(v) {
    const tags = [v.t1, v.t2, v.t3];
    return [v.i1, v.i2, v.i3].map((x, i) => {
        const p = String(x || '').split('|');
        return { h: (p[0] || '').trim(), s: (p[1] || '').trim(), tag: String(tags[i] || '').trim() };
    }).filter(it => it.h);
}
function fzRnd_btn(size) { return Math.round(size * 2.35); }

// ---- roundup.d — THE TICKER --------------------------------------------------------------------
// One bar: a tag block that bleeds off the left edge, a paper strip that bleeds off the right, the
// story headline (and its hook, when there is room) in the strip, a drawn arrow at the end.
function fzRnd_bars(r, items, x0, x1, tagX, size, hookSize, showHook, P, draw, gap) {
    const tf = { family: 'Oswald', weight: '500', size: Math.round(size * 0.56) };
    const hf = { family: 'Oswald', weight: '700', size: size };
    const sf = { family: 'Roboto', weight: '400', size: hookSize };
    const tagTrack = Math.round(tf.size * 0.16);
    const tagW = Math.max.apply(null, items.map(it => mpTrack(r, tagTrack, () => r.textWidth((it.tag || '—').toUpperCase(), tf))).concat([size * 1.6]));
    const blockR = tagX + tagW + Math.round(size * 0.7);              // right edge of the tag blocks
    const inX = blockR + Math.round(size * 0.62), arrow = Math.round(size * 0.78);
    const textW = x1 - inX - arrow - Math.round(size * 0.9) - (x1 >= r.w ? Math.round(size * 0.9) : 0);
    const padV = Math.round(size * 0.5);
    const tagFill = P.gold || P.plum, tagOn = mpReadable('#ffffff', tagFill, 4.5);
    const strip = P.paper, ink = P.ink, sub = P.muted;
    let y = 0, over = false; const rows = [];
    items.forEach(it => {
        const hAll = r.wrap(it.h.toUpperCase(), hf, textW), hl = hAll.slice(0, 2);
        if (hAll.length > 2) over = true;
        const sl = showHook && it.s ? r.wrap(it.s, sf, textW).slice(0, 2) : [];
        const h = padV * 2 + hl.length * size * 1.06 + (sl.length ? Math.round(size * 0.3) + sl.length * hookSize * 1.36 : 0);
        rows.push({ it, hl, sl, h, y }); y += h + gap;
    });
    const total = rows.length ? y - gap : 0;
    if (!draw) return { h: total, rows, over };
    rows.forEach(row => {
        const by = draw.y + row.y;
        r.fillRoundRect(x0, by, blockR - x0, row.h, { tl: 0, bl: 0, tr: 0, br: 0 }, tagFill);
        r.fillRoundRect(blockR, by, x1 - blockR, row.h, 0, strip);
        mpTrack(r, tagTrack, () => r.drawLines([(row.it.tag || '—').toUpperCase()], tf, tagX, by + (row.h - tf.size) / 2 + 1, blockR - tagX, { color: tagOn }));
        const textH = row.hl.length * size * 1.06 + (row.sl.length ? Math.round(size * 0.3) + row.sl.length * hookSize * 1.36 : 0);
        let ty = by + (row.h - textH) / 2;
        r.drawLines(row.hl, hf, inX, ty, textW, { color: ink, lineHeight: 1.06 }); ty += row.hl.length * size * 1.06;
        if (row.sl.length) r.drawLines(row.sl, sf, inX, ty + Math.round(size * 0.3), textW, { color: sub, lineHeight: 1.36 });
        r.drawIconPath('M5 12h14M13 6l6 6-6 6', inX + textW + Math.round(size * 0.55), by + (row.h - arrow) / 2, arrow, P.accLight, 2.6);
    });
    return { h: total, rows };
}
FRESH['roundup.d'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    const items = fzRnd_items(v);
    if (W > H * 1.2) return fzRnd_tickerWide(r, v, a, P, items);
    mpHero(r, P, { x: 0, y: H });
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), fy = H - pad - pSafeB() - fzRnd_btn(btnSize);
    mpLogo(r, a, false, pad, top - 6, 56);
    let y = top + 56 + pV(60);
    const room = fy - pV(52) - y, G = mpGrow();
    const eb = pT(26), gap = pV(16);
    const size0 = PG.story ? 44 : 40;
    let size = size0, showHook = true, bars;
    const hook = PG.story ? 28 : 26;
    const fit = () => { bars = fzRnd_bars(r, items, 0, W, pad, size, hook, showHook, P, false, gap); while (bars.over && size > 24) { size -= 2; bars = fzRnd_bars(r, items, 0, W, pad, size, hook, showHook, P, false, gap); } };
    fit();
    const headRoom = () => room - eb - pV(22) - pV(48) - bars.h;
    const headMax = Math.round(pT(92) * G);
    let hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(100), headRoom()), headMax, 40);
    if (hf.size < pT(58) || headRoom() < hf.totalH) { showHook = false; size = size0; fit(); }
    while (headRoom() < pV(105) && size > 26) { size -= 2; bars = fzRnd_bars(r, items, 0, W, pad, size, hook, showHook, P, false, gap); }
    hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(100), headRoom()), headMax, 40);
    const stack = eb + pV(22) + hf.totalH + pV(48) + bars.h;
    y += Math.max(0, (room - stack) * 0.45);
    // eyebrow with a "live" dot
    const dot = Math.round(eb * 0.5);
    r.fillRoundRect(pad, y + (eb - dot) / 2, dot, dot, dot / 2, P.gold || mpMix(P.plum, '#ffffff', 0.25));
    mpEyebrow(r, v.eyebrow, pad + dot + Math.round(eb * 0.55), y, iW - dot - 20, P.onDarkSub, eb); y += eb + pV(22);
    mpHead(r, v.head, pad, y, iW, hf.totalH + 2, P.onDark, hf.size, hf.size); y += hf.totalH + pV(48);
    fzRnd_bars(r, items, 0, W, pad, size, hook, showHook, P, { y }, gap);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Read them all');
};
function fzRnd_tickerWide(r, v, a, P, items) {
    const W = r.w, H = r.h, pad = 64, colW = Math.round(W * 0.36);
    mpHero(r, P, { x: 0, y: H });
    mpLogo(r, a, false, pad, pad - 8, 46);
    const btnSize = 22, fy = H - pad - fzRnd_btn(btnSize);
    let y = pad + 46 + 40;
    const eb = 19, dot = 10;
    r.fillRoundRect(pad, y + (eb - dot) / 2, dot, dot, dot / 2, P.gold || mpMix(P.plum, '#ffffff', 0.25));
    mpEyebrow(r, v.eyebrow, pad + dot + 11, y, colW - 30, P.onDarkSub, eb); y += eb + 16;
    mpHead(r, v.head, pad, y, colW, Math.max(80, fy - 34 - y), P.onDark, 60, 28);
    mpFooter(r, Object.assign({}, v, { url: '' }), pad, fy, colW, btnSize, P.ctaDark, P.onDarkSub, 'Read them all');
    // the bars: from the column gutter to the right edge
    const x0 = pad + colW + 44, gap = 12;
    let size = 28, bars;
    const avail = H - 2 * 56;
    let showHook = true;
    bars = fzRnd_bars(r, items, x0, W, x0 + 22, size, 18, showHook, P, false, gap);
    if (bars.h > avail) { showHook = false; bars = fzRnd_bars(r, items, x0, W, x0 + 22, size, 18, false, P, false, gap); }
    while ((bars.h > avail || bars.over) && size > 18) { size -= 2; bars = fzRnd_bars(r, items, x0, W, x0 + 22, size, 18, showHook, P, false, gap); }
    const by = Math.round((H - bars.h) / 2);
    fzRnd_bars(r, items, x0, W, x0 + 22, size, 18, showHook, P, { y: by }, gap);
    if (String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 18 }, x0, by + bars.h + 14, W - pad - x0, { color: P.onDarkSub, align: 'right' });
}

// ---- roundup.e — TABLE OF CONTENTS -------------------------------------------------------------
function fzRnd_serifHead(r, text, x, y, w, maxH, color, max, min, draw) {
    const f = r.fitFontSize(String(text || ''), { family: 'Newsreader', weight: '600' }, w, maxH, 1.08, { max: max, min: Math.min(min, max) });
    if (draw !== false) r.as('headline', () => r.drawLines(f.lines, { family: 'Newsreader', weight: '600', size: f.size }, x, y, w, { color: color, lineHeight: 1.08 }));
    return f;
}
// The contents rows: serif title, dotted leader to an index number, a quiet hook beneath.
function fzRnd_toc(r, items, x, y, w, size, hookSize, showHook, P, draw, gap) {
    const tf = { family: 'Newsreader', weight: '600', size: size };
    const nf = { family: 'Oswald', weight: '700', size: Math.round(size * 0.92) };
    const sf = { family: 'Roboto', weight: '400', size: hookSize };
    const numW = r.textWidth('00', nf) + 4, lead = Math.round(size * 1.2);
    const titleW = w - numW - lead;
    let yy = y, over = false; const rows = [];
    items.forEach((it, i) => {
        const tAll = r.wrap(it.h, tf, titleW);
        if (tAll.length === 2) {   // balance a two-line title so it never ends on a one-word widow
            let bw = titleW;
            while (bw > titleW * 0.5 && r.wrap(it.h, tf, bw - 10).length === 2) bw -= 10;
            const bal = r.wrap(it.h, tf, bw); tAll.length = 0; bal.forEach(l => tAll.push(l));
        }
        const tl = tAll.slice(0, 2);
        if (tAll.length > 2) over = true;
        const sl = showHook && it.s ? r.wrap(it.s, sf, titleW).slice(0, 2) : [];
        const h = tl.length * size * 1.16 + (sl.length ? Math.round(size * 0.28) + sl.length * hookSize * 1.4 : 0);
        rows.push({ it, tl, sl, h, y: yy, n: String(i + 1).padStart(2, '0') });
        yy += h + (i < items.length - 1 ? gap : 0);
    });
    const total = yy - y;
    if (draw === false) return over ? total + 100000 : total;
    const c = r.ctx;
    rows.forEach((row, i) => {
        r.drawLines(row.tl, tf, x, row.y, titleW, { color: P.ink, lineHeight: 1.16 });
        // leader from the end of the last title line to the number
        const lastW = r.textWidth(row.tl[row.tl.length - 1], tf);
        const ly = row.y + (row.tl.length - 1) * size * 1.16 + size * 0.86;
        const lx0 = x + lastW + Math.round(size * 0.35), lx1 = x + w - numW - Math.round(size * 0.3);
        const step = Math.max(9, Math.round(size * 0.3)), dr = Math.max(1.6, size * 0.045);
        c.save(); c.fillStyle = P.muted;
        for (let dx = lx1; dx >= lx0; dx -= step) { c.beginPath(); c.arc(dx, ly, dr, 0, Math.PI * 2); c.fill(); }
        c.restore();
        const ny = row.y + (row.tl.length - 1) * size * 1.16 + (size * 0.98 - nf.size * 0.98);
        r.drawLines([row.n], nf, x + w - numW, ny, numW, { color: P.accLight, align: 'right' });
        if (row.sl.length) r.drawLines(row.sl, sf, x, row.y + row.tl.length * size * 1.16 + Math.round(size * 0.28), titleW, { color: P.muted, lineHeight: 1.4 });
        if (i < rows.length - 1) r.strokeLine(x, row.y + row.h + gap / 2, x + w, row.y + row.h + gap / 2, P.line, 1.5);
    });
    return total;
}
FRESH['roundup.e'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    const items = fzRnd_items(v);
    if (W > H * 1.2) return fzRnd_tocWide(r, v, a, P, items);
    r.fillBg(P.paper);
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), fy = H - pad - pSafeB() - fzRnd_btn(btnSize);
    mpLogo(r, a, true, pad, top - 6, 56);
    let y = top + 56 + pV(44);
    // the masthead rule: heavy over hairline
    r.rect(pad, y, iW, Math.max(4, pV(5)), P.ink); r.rect(pad, y + pV(5) + pV(6), iW, 2, P.ink);
    y += pV(5) + pV(6) + 2 + pV(36);
    const room = fy - pV(52) - y, G = mpGrow();
    const eb = pT(24);
    let size = PG.story ? 44 : 40, gap = pV(56), showHook = true, list;
    const hook = PG.story ? 28 : 25, headMax = Math.round(pT(96) * G);
    const meas = () => { list = fzRnd_toc(r, items, 0, 0, iW, size, hook, showHook, P, false, gap); while (list > 50000 && size > 24) { size -= 2; list = fzRnd_toc(r, items, 0, 0, iW, size, hook, showHook, P, false, gap); } };
    meas();
    const headRoom = () => room - eb - pV(20) - pV(56) - list;
    const ok = () => fzRnd_serifHead(r, v.head, 0, 0, iW, Math.max(pV(100), headRoom()), P.ink, headMax, 44, false).size >= pT(54) && headRoom() >= pV(100);
    if (!ok()) { gap = pV(42); meas(); }
    if (!ok()) { showHook = false; gap = pV(52); meas(); }
    while (headRoom() < pV(90) && size > 26) { size -= 2; meas(); }
    const hf = fzRnd_serifHead(r, v.head, 0, 0, iW, Math.max(pV(100), headRoom()), P.ink, headMax, 44, false);
    // spread: headline at the top of the stage, the list centred in what is left
    mpEyebrow(r, v.eyebrow, pad, y, iW * 0.7, P.accLight, eb); y += eb + pV(20);
    fzRnd_serifHead(r, v.head, pad, y, iW, hf.totalH + 2, P.ink, hf.size, hf.size); y += hf.totalH;
    const left = fy - pV(52) - y - list;
    y += Math.max(pV(56), Math.min(left * 0.5, pV(140)));
    r.rect(pad, y - pV(34), Math.round(iW * 0.12), Math.max(3, pV(4)), P.gold || P.plum);
    fzRnd_toc(r, items, pad, y, iW, size, hook, showHook, P, true, gap);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaLight, P.muted, 'Read them all');
};
function fzRnd_tocWide(r, v, a, P, items) {
    const W = r.w, H = r.h, pad = 64, colW = Math.round(W * 0.36);
    r.fillBg(P.paper);
    mpLogo(r, a, true, pad, pad - 8, 46);
    const btnSize = 22, fy = H - pad - fzRnd_btn(btnSize);
    let y = pad + 46 + 34;
    r.rect(pad, y, colW, 4, P.ink); r.rect(pad, y + 9, colW, 2, P.ink); y += 11 + 26;
    mpEyebrow(r, v.eyebrow, pad, y, colW, P.accLight, 18); y += 18 + 14;
    fzRnd_serifHead(r, v.head, pad, y, colW, Math.max(80, fy - 30 - y), P.ink, 58, 28);
    mpFooter(r, Object.assign({}, v, { url: '' }), pad, fy, colW, btnSize, P.ctaLight, P.muted, 'Read them all');
    const x0 = pad + colW + 56, w = W - pad - x0;
    r.rect(x0 - 28, pad, 2, H - pad * 2, P.line);
    let size = 30, gap = 34, showHook = true;
    const avail = H - pad * 2 - 30;
    let lh = fzRnd_toc(r, items, 0, 0, w, size, 19, true, P, false, gap);
    if (lh > avail) { gap = 24; lh = fzRnd_toc(r, items, 0, 0, w, size, 19, true, P, false, gap); }
    if (lh > avail) { showHook = false; lh = fzRnd_toc(r, items, 0, 0, w, size, 19, false, P, false, gap); }
    while (lh > avail && size > 20) { size -= 2; lh = fzRnd_toc(r, items, 0, 0, w, size, 19, showHook, P, false, gap); }
    const ly = Math.round((H - lh) / 2) - 10;
    fzRnd_toc(r, items, x0, ly, w, size, 19, showHook, P, true, gap);
    if (String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 18 }, x0, H - pad - 4, w, { color: P.muted, align: 'right' });
}

// ---- podcast ---------------------------------------------------------------------------------------------
// ===================== PODCAST — fresh directions, December 2026 =====================
//   podcast.d  The Sound Ring   dark — a radial equaliser ring is the hero, the guest small at its centre
//   podcast.e  Cover Art        dark — the show's square cover tile, presented like a podcast app's
//                                      now-playing screen (title, scrubber, transport) on a brand surface
// Built on the mp* toolkit; every colour derives from the Brand Kit. Guest photo optional: without one
// the ring holds the guest's initials and the cover tile carries the show mark alone.

function fzPod_initials(name) {
    const p = String(name || '').trim().split(/\s+/).filter(Boolean);
    return ((p[0] || 'G').charAt(0) + (p.length > 1 ? p[p.length - 1].charAt(0) : '')).toUpperCase();
}
// A guest disc: photo clipped to a circle, or brand initials when there is no photo.
function fzPod_circle(r, cx, cy, d, color) {
    const c = r.ctx; c.save(); c.fillStyle = color; c.beginPath(); c.arc(cx, cy, d / 2, 0, Math.PI * 2); c.fill(); c.restore();
    r._tr('fill', { x: cx - d / 2, y: cy - d / 2, w: d, h: d, color: color });
}
function fzPod_disc(r, img, cx, cy, d, P, name) {
    if (img) {
        const c = r.ctx; c.save(); c.beginPath(); c.arc(cx, cy, d / 2, 0, Math.PI * 2); c.clip();
        r.drawCover(img, cx - d / 2, cy - d / 2, d, d, 0.5, 0.3, 0, 1); c.restore();
    } else {
        fzPod_circle(r, cx, cy, d, P.plum);
        const fs = Math.round(d * 0.36);
        r.drawLines([fzPod_initials(name)], { family: 'Oswald', weight: '700', size: fs }, cx - d / 2, cy - fs * 0.62, d, { color: mpReadable('#ffffff', P.plum, 4.5), align: 'center' });
    }
}
function fzPod_amp(i, n) {
    // deterministic and mirrored left/right, so the ring reads as one designed mark
    i = Math.min(i, n - i);
    const t = i / n;
    const v = Math.abs(Math.sin(i * 1.93) * 0.5 + Math.sin(i * 0.61 + 1.2) * 0.32 + Math.sin(i * 3.7) * 0.18);
    return 0.3 + 0.7 * Math.min(1, v * 1.15) * (0.75 + 0.25 * Math.cos(t * Math.PI * 4));
}
// The ring: N bars radiating out from just beyond the guest disc.
function fzPod_ring(r, cx, cy, R, img, P, name) {
    const c = r.ctx, inner = R * 0.36, n = 72, span = R - inner - R * 0.07;
    const base = mpMix(P.deep, '#ffffff', 0.34), hot = P.gold || mpMix(P.plum, '#ffffff', 0.32);
    c.save(); c.lineCap = 'round';
    for (let i = 0; i < n; i++) {
        const ang = -Math.PI / 2 + (i / n) * Math.PI * 2;
        const len = Math.max(R * 0.04, span * fzPod_amp(i, n));
        const r0 = inner + R * 0.06;
        c.strokeStyle = (i % 7 === 0 || i % 7 === 3) ? hot : base;
        c.lineWidth = Math.max(4, R * 0.032);
        c.beginPath(); c.moveTo(cx + Math.cos(ang) * r0, cy + Math.sin(ang) * r0);
        c.lineTo(cx + Math.cos(ang) * (r0 + len), cy + Math.sin(ang) * (r0 + len)); c.stroke();
    }
    // a thin halo and the guest
    c.strokeStyle = hot; c.lineWidth = Math.max(2, R * 0.012);
    c.beginPath(); c.arc(cx, cy, inner + R * 0.025, 0, Math.PI * 2); c.stroke();
    c.restore();
    fzPod_disc(r, img, cx, cy, inner * 2 - R * 0.02, P, name);
}

FRESH['podcast.d'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h, img = a.featured || null;
    if (W > H * 1.2) return fzPod_ringWide(r, v, a, P, img);
    mpHero(r, P, { x: 0, y: H });
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, false, pad, top - 6, 56);
    const eyebrow = [v.show, v.ep].filter(t => String(t || '').trim()).join('  ·  ');
    let y = top + 56 + pV(44);
    const G = mpGrow(), eb = pT(26), gz = Math.round(pT(32) * G), rz = Math.round(pT(27) * G);
    const room = fy - pV(48) - y;
    // text block first (eyebrow, headline, guest line), the ring gets what is left
    const sq = !PG.story && H < W * 1.1, showRole = !!v.role && !sq;
    const guestH = gz * 1.2 + (showRole ? pV(8) + rz * 1.3 : 0);
    const ringMin = Math.min(iW * 0.94, room * (PG.story ? 0.6 : (sq ? 0.56 : 0.58)));
    const hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(100), room - ringMin - pV(40) - eb - pV(20) - pV(28) - guestH), Math.round(pT(70) * G), 36);
    const textH = eb + pV(20) + hf.totalH + pV(28) + guestH;
    const ringD = Math.min(iW * 0.94, room - textH - pV(40));
    const slack = room - textH - pV(40) - ringD;
    const cy = y + slack * 0.35 + ringD / 2;
    fzPod_ring(r, W / 2, cy, ringD / 2, img, P, v.guest);
    y = cy + ringD / 2 + pV(40) + slack * 0.3;
    mpEyebrow(r, eyebrow, pad, y, iW, P.onDarkSub, eb); y += eb + pV(20);
    mpHead(r, v.head, pad, y, iW, hf.totalH + 2, P.onDark, hf.size, hf.size); y += hf.totalH + pV(28);
    if (v.guest) r.drawLines(['WITH ' + String(v.guest).toUpperCase()], { family: 'Oswald', weight: '500', size: gz }, pad, y, iW, { color: P.onDark });
    if (showRole) r.drawLines([String(v.role)], { family: 'Roboto', weight: '400', size: rz }, pad, y + gz * 1.2 + pV(8), iW, { color: P.onDarkSub });
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Listen now');
};
function fzPod_ringWide(r, v, a, P, img) {
    const W = r.w, H = r.h, pad = 64, colW = Math.round(W * 0.5);
    mpHero(r, P, { x: 0, y: H });
    mpLogo(r, a, false, pad, pad - 8, 46);
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    const eyebrow = [v.show, v.ep].filter(t => String(t || '').trim()).join('  ·  ');
    let y = pad + 46 + 38;
    mpEyebrow(r, eyebrow, pad, y, colW, P.onDarkSub, 19); y += 19 + 14;
    const guestH = v.guest ? 26 * 1.2 + (v.role ? 6 + 21 * 1.3 : 0) : 0;
    const hf = mpHead(r, v.head, pad, y, colW, Math.max(70, fy - 30 - y - 20 - guestH), P.onDark, 56, 28); y += hf.totalH + 18;
    if (v.guest) r.drawLines(['WITH ' + String(v.guest).toUpperCase()], { family: 'Oswald', weight: '500', size: 26 }, pad, y, colW, { color: P.onDark });
    if (v.role) r.drawLines([String(v.role)], { family: 'Roboto', weight: '400', size: 21 }, pad, y + 26 * 1.2 + 6, colW, { color: P.onDarkSub });
    mpFooter(r, Object.assign({}, v, { url: '' }), pad, fy, colW, btnSize, P.ctaDark, P.onDarkSub, 'Listen now');
    const R = Math.min((H - 70) / 2, (W - pad - (pad + colW + 40)) / 2);
    const cx = W - pad - R + 10, cy = H / 2 + 14;
    fzPod_ring(r, cx, cy, R, img, P, v.guest);
}

// ---- podcast.e — COVER ART ---------------------------------------------------------------------
// The square cover: plum, the show name set huge, the episode number, sound arcs, the guest disc.
function fzPod_tile(r, x, y, S, v, img, P) {
    const c = r.ctx, rad = Math.round(S * 0.045);
    c.save(); c.shadowColor = 'rgba(0,0,0,0.45)'; c.shadowBlur = S * 0.09; c.shadowOffsetY = S * 0.04;
    r.fillRoundRect(x, y, S, S, rad, P.plum); c.restore();
    c.save(); r.roundRectPath(x, y, S, S, rad); c.clip();
    r.linearGradient(x, y, S, S, [[0, mpMix(P.plum, '#ffffff', 0.08)], [1, mpMix(P.plum, '#000000', 0.32)]], 'br');
    // sound arcs from the lower-right corner
    c.strokeStyle = mpMix(P.plum, '#ffffff', 0.16); c.lineWidth = Math.max(2, S * 0.012);
    for (let k = 1; k <= 7; k++) { c.beginPath(); c.arc(x + S, y + S, S * 0.13 * k, Math.PI, Math.PI * 1.5); c.stroke(); }
    c.restore();
    const ip = Math.round(S * 0.075), on = '#ffffff';
    // episode number, top-left
    const ep = String(v.ep || '').toUpperCase();
    if (ep) mpTrack(r, Math.round(S * 0.006), () => r.drawLines([ep], { family: 'Oswald', weight: '500', size: Math.round(S * 0.05) }, x + ip, y + ip, S * 0.5, { color: on }));
    // guest disc, top-right, ringed
    const d = Math.round(S * 0.3), gx = x + S - ip - d / 2, gy = y + ip + d / 2;
    fzPod_circle(r, gx, gy, d + S * 0.024, P.gold || '#ffffff');
    fzPod_disc(r, img, gx, gy, d, Object.assign({}, P, { plum: P.deep }), v.guest);
    // show name, huge, bottom-left
    const show = String(v.show || 'Podcast').toUpperCase();
    const words = show.split(/\s+/);
    const lines = words.length > 1 ? [words.slice(0, -1).join(' '), words[words.length - 1]] : [show];
    const f = { family: 'Oswald', weight: '700', size: 100 };
    const widest = Math.max.apply(null, lines.map(l => r.textWidth(l, f)));
    const sz = Math.floor(Math.min(S * 0.26, 100 * (S - ip * 2) * 0.96 / widest));
    const gl = v.guest ? Math.round(S * 0.042) : 0;
    const by = y + S - ip - (gl ? gl * 1.3 + S * 0.03 : 0) - lines.length * sz * 0.95;
    r.drawLines(lines, { family: 'Oswald', weight: '700', size: sz }, x + ip - sz * 0.02, by, S - ip * 2, { color: on, lineHeight: 0.95 });
    if (gl) mpTrack(r, Math.round(gl * 0.12), () => r.drawLines(['WITH ' + String(v.guest).toUpperCase()], { family: 'Oswald', weight: '500', size: gl }, x + ip, y + S - ip - gl * 1.15, S - ip * 2, { color: on }));
}
// Now-playing chrome: scrubber with times, then transport (back 15 · play · forward 30).
// Now-playing chrome: a scrubber, partly played, with elapsed and remaining time.
function fzPod_player(r, x, y, w, s, P, draw) {
    const trackY = y + s * 0.5, knob = Math.round(s * 0.62);
    const tf = { family: 'Roboto', weight: '500', size: Math.round(s * 0.62) };
    const total = s + Math.round(s * 0.4) + tf.size * 1.2;
    if (draw === false) return total;
    const done = 0.34;
    r.fillRoundRect(x, trackY - s * 0.1, w, s * 0.2, s * 0.1, mpMix(P.deep, '#ffffff', 0.22));
    r.fillRoundRect(x, trackY - s * 0.1, w * done, s * 0.2, s * 0.1, P.onDark);
    r.fillRoundRect(x + w * done - knob / 2, trackY - knob / 2, knob, knob, knob / 2, P.onDark);
    const ty = y + s + Math.round(s * 0.4);
    r.drawLines(['14:52'], tf, x, ty, w, { color: P.onDarkSub });
    r.drawLines(['-29:08'], tf, x, ty, w, { color: P.onDarkSub, align: 'right' });
    return total;
}
function fzPod_title(r, text, x, y, w, maxH, color, max, min, draw) {
    const f = r.fitFontSize(String(text || ''), { family: 'Plus Jakarta Sans', weight: '800' }, w, maxH, 1.14, { max: max, min: Math.min(min, max) });
    if (draw !== false) r.as('headline', () => r.drawLines(f.lines, { family: 'Plus Jakarta Sans', weight: '800', size: f.size }, x, y, w, { color: color, lineHeight: 1.14 }));
    return f;
}
FRESH['podcast.e'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h, img = a.featured || null;
    if (W > H * 1.2) return fzPod_coverWide(r, v, a, P, img);
    r.linearGradient(0, 0, W, H, [[0, P.deep2], [1, mpMix(P.deep, P.plum, 0.35)]], 'bottom');
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, false, pad, top - 6, 56);
    let y = top + 56 + pV(48);
    const room = fy - pV(48) - y, G = mpGrow();
    const mz = Math.round(pT(28) * G), ps = Math.round(pT(32) * G);
    const meta = [v.guest, v.role].filter(Boolean).join(' · ');
    const square = !PG.story && H < W * 1.1;
    if (square) {
        // side by side: the cover on the left, the episode on the right
        const S = Math.min(Math.round(iW * 0.5), room - 10), cx = pad + S + 52, cw = W - pad - cx;
        const ty = y + (room - S) / 2;
        fzPod_tile(r, pad, ty, S, v, img, P);
        const pl = fzPod_player(r, 0, 0, cw, ps, P, false);
        const metaL = meta ? r.wrap(meta, { family: 'Roboto', weight: '400', size: mz }, cw).slice(0, 2) : [];
        const hf = fzPod_title(r, v.head, 0, 0, cw, S - pl - metaL.length * mz * 1.35 - 70, P.onDark, 50, 28, false);
        let yy = ty + (S - (hf.totalH + 18 + metaL.length * mz * 1.35 + 52 + pl)) / 2;
        fzPod_title(r, v.head, cx, yy, cw, hf.totalH + 2, P.onDark, hf.size, hf.size); yy += hf.totalH + 18;
        if (metaL.length) r.drawLines(metaL, { family: 'Roboto', weight: '400', size: mz }, cx, yy, cw, { color: P.onDarkSub, lineHeight: 1.35 });
        yy += metaL.length * mz * 1.35 + 52;
        fzPod_player(r, cx, yy, cw, ps, P);
    } else {
        const pl = fzPod_player(r, 0, 0, iW, ps, P, false);
        const metaH = meta ? mz * 1.35 : 0;
        const hf0 = fzPod_title(r, v.head, 0, 0, iW, pV(140), P.onDark, Math.round(pT(48) * G), 30, false);
        const below = pV(40) + hf0.totalH + pV(14) + metaH + pV(36) + pl;
        const S = Math.round(Math.min(iW * (PG.story ? 0.92 : 0.8), room - below));
        let yy = y + Math.max(0, (room - below - S) * 0.4);
        fzPod_tile(r, pad + (iW - S) / 2, yy, S, v, img, P); yy += S + pV(40);
        fzPod_title(r, v.head, pad, yy, iW, hf0.totalH + 2, P.onDark, hf0.size, hf0.size); yy += hf0.totalH + pV(14);
        if (meta) r.drawLines([meta], { family: 'Roboto', weight: '400', size: mz }, pad, yy, iW, { color: P.onDarkSub });
        yy += metaH + pV(36);
        fzPod_player(r, pad, yy + Math.max(0, (fy - pV(48) - yy - pl) * 0.5), iW, ps, P);
    }
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Play the episode');
};
function fzPod_coverWide(r, v, a, P, img) {
    const W = r.w, H = r.h, pad = 56;
    r.linearGradient(0, 0, W, H, [[0, P.deep2], [1, mpMix(P.deep, P.plum, 0.35)]], 'right');
    const S = H - pad * 2;
    fzPod_tile(r, pad, pad, S, v, img, P);
    const cx = pad + S + 56, cw = W - pad - cx;
    mpLogo(r, a, false, cx, pad - 4, 44);
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 44 + 32;
    const meta = [v.guest, v.role].filter(Boolean).join(' · ');
    const pl = fzPod_player(r, 0, 0, cw, 32, P, false);
    const metaH = meta ? 21 * 1.35 : 0;
    const hf = fzPod_title(r, v.head, cx, y, cw, Math.max(60, fy - 28 - y - 12 - metaH - 24 - pl), P.onDark, 40, 24); y += hf.totalH + 12;
    if (meta) r.drawLines([meta], { family: 'Roboto', weight: '400', size: 21 }, cx, y, cw, { color: P.onDarkSub });
    y += metaH + 24;
    fzPod_player(r, cx, y + Math.max(0, (fy - 28 - y - pl) / 2), cw, 32, P);
    mpFooter(r, v, cx, fy, cw, btnSize, P.ctaDark, P.onDarkSub, 'Play the episode');
}

// ---- merch -----------------------------------------------------------------------------------------------
// ===================== MERCH — fresh directions, December 2026 =====================
//   merch.d  The Lookbook    — the product photo near full-bleed inside a thin page frame, editorial serif
//                              type over a deep scrim; a small round price sticker only when a price is set
//   merch.e  The Swing Tag   — a drawn hanging swing tag (string, grommet, notched shape, barcode) carries the
//                              product name and price, hanging off the edge of the product photo
// Built on the mp* toolkit; all colour is brand-derived. Without a photo both draw a lit "studio backdrop"
// (and the Lookbook a drawn garment), so neither ever shows an empty frame.

function fzMer_rgba(hex, al) { const n = mpHex(hex) || 0; return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + al + ')'; }
// The stand-in: a deep studio sweep with a soft light and a floor shadow.
function fzMer_backdrop(r, x, y, w, h, P, floorY) {
    const c = r.ctx;
    c.save(); c.beginPath(); c.rect(x, y, w, h); c.clip();
    r.linearGradient(x, y, w, h, [[0, mpMix(P.deep, '#ffffff', 0.1)], [0.62, P.deep], [1, P.deep2]], 'bottom');
    r.radialGlow(x + w * 0.5, y + h * 0.38, Math.max(w, h) * 0.55, fzMer_rgba(mpMix(P.deep, '#ffffff', 0.35), 0.45), fzMer_rgba(P.deep, 0));
    c.fillStyle = 'rgba(0,0,0,0.28)'; if (floorY !== null) { c.beginPath(); c.ellipse(x + w / 2, floorY || y + h * 0.84, w * 0.26, h * 0.03, 0, 0, Math.PI * 2); c.fill(); }
    c.restore();
}
// A drawn tee, centred at (cx, cy), `s` wide — the Lookbook's stand-in garment.
// The Swing Tag's stand-in: the backdrop with the brand mark set large and faint, clear of the tag.
function fzMer_watermark(r, a, x, y, w, h) {
    const lg = a.logoW || a.logoC; if (!lg) return;
    const lw = Math.min(w, h * 0.5 * lg.width / lg.height), lh = lw * lg.height / lg.width;
    r.drawContain(lg, x + (w - lw) / 2, y + (h - lh) / 2, lw, lh, { alpha: 0.09 });
}
function fzMer_tee(r, cx, cy, s, P) {
    const c = r.ctx, u = s / 100;
    c.save(); c.translate(cx - 50 * u, cy - 52 * u);
    c.beginPath();
    c.moveTo(36 * u, 2 * u); c.quadraticCurveTo(50 * u, 14 * u, 64 * u, 2 * u);
    c.lineTo(86 * u, 10 * u); c.lineTo(100 * u, 34 * u); c.lineTo(84 * u, 42 * u); c.lineTo(78 * u, 32 * u);
    c.lineTo(78 * u, 104 * u); c.lineTo(22 * u, 104 * u); c.lineTo(22 * u, 32 * u); c.lineTo(16 * u, 42 * u);
    c.lineTo(0, 34 * u); c.lineTo(14 * u, 10 * u); c.closePath();
    c.shadowColor = 'rgba(0,0,0,0.35)'; c.shadowBlur = 30 * u; c.shadowOffsetY = 10 * u;
    c.fillStyle = mpMix('#ffffff', P.deep, 0.06); c.fill();
    c.shadowColor = 'transparent';
    c.strokeStyle = mpMix('#ffffff', P.deep, 0.18); c.lineWidth = Math.max(1.5, 0.8 * u);
    c.beginPath(); c.moveTo(36 * u, 2 * u); c.quadraticCurveTo(50 * u, 20 * u, 64 * u, 2 * u); c.stroke();
    c.beginPath(); c.moveTo(22 * u, 32 * u); c.lineTo(22 * u, 40 * u); c.moveTo(78 * u, 32 * u); c.lineTo(78 * u, 40 * u); c.stroke();
    // a small chest mark in the brand colour
    c.fillStyle = P.plum; c.fillRect(60 * u, 30 * u, 9 * u, 9 * u);
    c.restore();
}
function fzMer_serif(r, text, x, y, w, maxH, color, max, min, draw) {
    const f = r.fitFontSize(String(text || ''), { family: 'Newsreader', weight: '600' }, w, maxH, 1.06, { max: max, min: Math.min(min, max) });
    if (draw !== false) r.as('headline', () => r.drawLines(f.lines, { family: 'Newsreader', weight: '600', size: f.size }, x, y, w, { color: color, lineHeight: 1.06 }));
    return f;
}
function fzMer_logoOnPhoto(r, a, x, y, h) {
    const lg = a.logoW || a.logoC; if (!lg) return;
    r.ctx.save(); r.ctx.shadowColor = 'rgba(0,0,0,0.5)'; r.ctx.shadowBlur = 16;
    r.drawContain(lg, x, y, Math.min(h * lg.width / lg.height, 240), h, {}); r.ctx.restore();
}
// A round price sticker (only drawn when a price is set).
function fzMer_sticker(r, cx, cy, d, price, P) {
    const fill = P.gold || P.plum, on = mpReadable('#ffffff', fill, 4.5), c = r.ctx;
    c.save(); c.fillStyle = fill; c.beginPath(); c.arc(cx, cy, d / 2, 0, Math.PI * 2); c.fill();
    c.strokeStyle = on; c.lineWidth = 2; c.setLineDash([4, 5]); c.beginPath(); c.arc(cx, cy, d / 2 - d * 0.07, 0, Math.PI * 2); c.stroke(); c.restore();
    r._tr('fill', { x: cx - d / 2, y: cy - d / 2, w: d, h: d, color: fill });
    const f = r.fitFontSize(String(price), { family: 'Oswald', weight: '700' }, d * 0.72, d * 0.42, 1, { max: Math.round(d * 0.34), min: 14 });
    r.drawLines(f.lines, { family: 'Oswald', weight: '700', size: f.size }, cx - d / 2, cy - f.size * 0.56, d, { color: on, align: 'center' });
}

// ---- merch.d — THE LOOKBOOK --------------------------------------------------------------------
FRESH['merch.d'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h, img = a.featured || null;
    if (W > H * 1.2) return fzMer_lookWide(r, v, a, P, img);
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    // the photo, full-bleed
    if (img) r.drawCover(img, 0, 0, W, H, 0.5, 0.4, 0, 1);
    else { const ts = Math.min(W * 0.44, H * 0.27), tcy = top + 56 + ts * 0.62; fzMer_backdrop(r, 0, 0, W, H, P, tcy + ts * 0.62); fzMer_tee(r, W / 2, tcy, ts, P); }
    // scrims: a light one under the logo, a deep one under the type
    r.linearGradient(0, 0, W, H * 0.22, [[0, fzMer_rgba(P.deep2, 0.55)], [1, fzMer_rgba(P.deep2, 0)]], 'bottom');
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    const G = mpGrow(), eb = pT(24), sz = Math.round(pT(32) * G);
    const subH = mpBody(r, v.sub, 0, 0, iW, sz, '#ffffff', 2, '400', false);
    const price = String(v.price || '').trim();
    const nameW = price ? iW - pT(170) - 24 : iW;
    const nf = fzMer_serif(r, v.name, 0, 0, nameW, pV(250), '#ffffff', Math.round(pT(92) * G), 44, false);
    const blockH = eb + pV(22) + nf.totalH + pV(22) + subH;
    const by = fy - pV(52) - blockH;
    const scrTop = Math.max(H * 0.22, by - pV(360));
    if (img) r.linearGradient(0, scrTop, W, H - scrTop, [[0, fzMer_rgba(P.deep2, 0)], [0.4, fzMer_rgba(P.deep2, 0.8)], [1, fzMer_rgba(P.deep2, 0.95)]], 'bottom');
    // the page frame
    const m = Math.round(W * 0.028), c = r.ctx;
    c.save(); c.strokeStyle = 'rgba(255,255,255,0.55)'; c.lineWidth = 2; c.strokeRect(m, m, W - m * 2, H - m * 2); c.restore();
    fzMer_logoOnPhoto(r, a, pad, top - 6, 56);
    let y = by;
    const look = [v.look, v.kicker].filter(t => String(t || '').trim()).join('  —  ');
    mpEyebrow(r, look, pad, y, iW, '#ffffff', eb); y += eb + pV(22);
    fzMer_serif(r, v.name, pad, y, nameW, nf.totalH + 2, '#ffffff', nf.size, nf.size);
    if (price) { const d = pT(170); fzMer_sticker(r, W - pad - d / 2, y + Math.min(nf.totalH, d) / 2, d, price, P); }
    y += nf.totalH + pV(22);
    mpBody(r, v.sub, pad, y, iW, sz, mpMix('#ffffff', P.deep, 0.12), 2);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, mpMix('#ffffff', P.deep, 0.12), 'Shop the look');
};
function fzMer_lookWide(r, v, a, P, img) {
    const W = r.w, H = r.h, pad = 64, split = Math.round(W * 0.44);
    r.fillBg(P.paper);
    if (img) r.drawCover(img, split, 0, W - split, H, 0.5, 0.45, 0, 1);
    else { fzMer_backdrop(r, split, 0, W - split, H, P, H * 0.47 + H * 0.33); fzMer_tee(r, split + (W - split) / 2, H * 0.45, H * 0.52, P); }
    const m = 18, c = r.ctx;
    c.save(); c.strokeStyle = 'rgba(255,255,255,0.6)'; c.lineWidth = 2; c.strokeRect(split + m, m, W - split - m * 2, H - m * 2); c.restore();
    const colW = split - pad - 44;
    mpLogo(r, a, true, pad, pad - 8, 46);
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 40;
    const look = [v.look, v.kicker].filter(t => String(t || '').trim()).join('  —  ');
    mpEyebrow(r, look, pad, y, colW, P.accLight, 18); y += 18 + 14;
    const subH = mpBody(r, v.sub, 0, 0, colW, 21, P.ink, 2, '400', false);
    const nf = fzMer_serif(r, v.name, pad, y, colW, Math.max(70, fy - 30 - y - 14 - subH), P.ink, 58, 28); y += nf.totalH + 14;
    mpBody(r, v.sub, pad, y, colW, 21, P.muted, 2);
    mpFooter(r, Object.assign({}, v, { url: '' }), pad, fy, colW, btnSize, P.ctaLight, P.muted, 'Shop the look');
    const price = String(v.price || '').trim();
    if (price) fzMer_sticker(r, W - 40 - 66, H - 40 - 66, 132, price, P);
}

// ---- merch.e — THE SWING TAG -------------------------------------------------------------------
// The tag: notched top corners, a grommet, kicker / name / price / barcode. Drawn rotated by `rot`
// around its hole, so it hangs. Returns nothing; everything is traced.
function fzMer_tagMeasure(r, v, tw) {
    const ip = Math.round(tw * 0.1), w = tw - ip * 2;
    const nf = mpHeadMeasure(r, v.name, w, tw * 0.62, Math.round(tw * 0.15), 22, 1.02);
    const price = String(v.price || '').trim();
    const pz = Math.round(tw * 0.2);
    const top = tw * 0.3;                                   // hole + kicker area
    const h = top + tw * 0.06 + nf.totalH + tw * 0.07 + (price ? pz * 1.05 + tw * 0.06 : 0) + tw * 0.13 + ip;
    return { nf, h: Math.round(h), ip, w, pz, price };
}
function fzMer_tag(r, v, hx, hy, tw, rot, P) {
    const M = fzMer_tagMeasure(r, v, tw), th = M.h, c = r.ctx;
    const fill = P.plum, on = mpReadable('#ffffff', fill, 4.5), sub = mpReadable(mpMix('#ffffff', fill, 0.25), fill, 4.5);
    const x = -tw / 2, y = -tw * 0.13, cut = tw * 0.2;   // local coordinates: the hole is at the origin
    c.save(); c.translate(hx, hy); c.rotate(rot);
    // body
    c.save(); c.shadowColor = 'rgba(0,0,0,0.35)'; c.shadowBlur = tw * 0.08; c.shadowOffsetX = tw * 0.02; c.shadowOffsetY = tw * 0.04;
    c.beginPath(); c.moveTo(x + cut, y); c.lineTo(x + tw - cut, y); c.lineTo(x + tw, y + cut); c.lineTo(x + tw, y + th);
    c.lineTo(x, y + th); c.lineTo(x, y + cut); c.closePath(); c.fillStyle = fill; c.fill(); c.restore();
    r._tr('fill', { x: x, y: y, w: tw, h: th, color: fill });
    // stitched edge
    c.save(); c.strokeStyle = mpMix(fill, '#ffffff', 0.35); c.lineWidth = Math.max(1.5, tw * 0.005); c.setLineDash([tw * 0.02, tw * 0.016]);
    const e = tw * 0.04;
    c.beginPath(); c.moveTo(x + cut + e * 0.4, y + e); c.lineTo(x + tw - cut - e * 0.4, y + e); c.lineTo(x + tw - e, y + cut + e * 0.4); c.lineTo(x + tw - e, y + th - e);
    c.lineTo(x + e, y + th - e); c.lineTo(x + e, y + cut + e * 0.4); c.closePath(); c.stroke(); c.restore();
    // grommet
    const gr = tw * 0.055;
    c.save(); c.fillStyle = mpMix('#ffffff', P.deep, 0.15); c.beginPath(); c.arc(0, 0, gr * 1.55, 0, Math.PI * 2); c.fill();
    c.fillStyle = P.paper; c.beginPath(); c.arc(0, 0, gr, 0, Math.PI * 2); c.fill(); c.restore();
    // copy
    let ty = tw * 0.1;
    const kz = Math.round(tw * 0.05);
    if (String(v.kicker || '').trim()) mpTrack(r, Math.round(kz * 0.18), () => r.drawLines([String(v.kicker).toUpperCase()], { family: 'Oswald', weight: '500', size: kz }, x + M.ip, ty, M.w, { color: sub, align: 'center' }));
    ty = tw * 0.17 + tw * 0.06;
    r.strokeLine(x + M.ip, ty - tw * 0.03, x + tw - M.ip, ty - tw * 0.03, mpMix(fill, '#ffffff', 0.4), Math.max(1.5, tw * 0.005));
    const lines = M.nf.lines;
    mpTrack(r, 1, () => r.as('headline', () => r.drawLines(lines, { family: 'Oswald', weight: '700', size: M.nf.size }, x + M.ip, ty, M.w, { color: on, align: 'center', lineHeight: 1.02 })));
    ty += M.nf.totalH + tw * 0.07;
    if (M.price) {
        r.drawLines([M.price], { family: 'Oswald', weight: '700', size: M.pz }, x + M.ip, ty, M.w, { color: on, align: 'center' });
        ty += M.pz * 1.05 + tw * 0.06;
    }
    // barcode
    const bw = tw * 0.5, bx = -bw / 2, bh = tw * 0.08;
    c.save(); c.fillStyle = on;
    let px = bx; let k = 0;
    while (px < bx + bw) { const wv = [2, 1, 3, 1, 1, 2, 1, 3][k % 8] * tw * 0.0045; c.fillRect(px, ty, wv, bh); px += wv + [1, 2, 1, 1, 2, 1, 3, 1][k % 8] * tw * 0.0045; k++; }
    c.restore();
    c.restore();
    return th;
}
// The string: from above the canvas (or a fixing point) down to the grommet, with a slight sag.
function fzMer_string(r, x0, y0, hx, hy, P) {
    const c = r.ctx, cx = (x0 + hx) / 2 + 16, cy = (y0 + hy) / 2;
    c.save(); c.lineCap = 'round';
    c.shadowColor = 'rgba(0,0,0,0.3)'; c.shadowBlur = 6; c.shadowOffsetY = 2;
    c.strokeStyle = P.deep2; c.lineWidth = 5;
    c.beginPath(); c.moveTo(x0, y0); c.quadraticCurveTo(cx, cy, hx, hy); c.stroke();
    c.shadowColor = 'transparent'; c.strokeStyle = mpMix('#ffffff', P.deep, 0.2); c.lineWidth = 2;
    c.beginPath(); c.moveTo(x0, y0); c.quadraticCurveTo(cx, cy, hx, hy); c.stroke();
    c.restore();
}
FRESH['merch.e'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h, img = a.featured || null;
    if (W > H * 1.2) return fzMer_tagWide(r, v, a, P, img);
    r.fillBg(P.paper);
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    const G = mpGrow(), sz = Math.round(pT(29) * G), tz = Math.round(pT(23) * G);
    const tw = Math.round(iW * (PG.story ? 0.52 : 0.46));
    const M = fzMer_tagMeasure(r, v, tw);
    // photo: full-bleed, down to where the copy column needs to start
    // Story: the copy runs full width under the tag; other sizes: in a column beside it
    const stack = !!PG.story;
    const colX = stack ? pad : pad + tw + pV(40) + 10, colW = W - pad - colX;
    const subH = mpBody(r, v.sub, 0, 0, colW, sz, P.ink, 7, '400', false);
    const trustH = v.trust ? r.wrap(String(v.trust), { family: 'Roboto', weight: '500', size: tz }, colW).length * tz * 1.4 + pV(18) : 0;
    const below = stack ? M.h * 0.5 + pV(48) + subH + trustH : Math.max(M.h * 0.5 + pV(30), subH + trustH + pV(40));
    const photoH = Math.round(Math.min(H * 0.62, fy - pV(44) - below));
    if (img) r.drawCover(img, 0, 0, W, photoH, 0.5, 0.45, 0, 1);
    else { fzMer_backdrop(r, 0, 0, W, photoH, P, null); const wy = top + 56 + pV(50); fzMer_watermark(r, a, pad + tw + 40, wy, W - pad - (pad + tw + 40), photoH - pV(40) - wy); }
    r.linearGradient(0, 0, W, Math.min(photoH, H * 0.2), [[0, fzMer_rgba(P.deep2, 0.5)], [1, fzMer_rgba(P.deep2, 0)]], 'bottom');
    fzMer_logoOnPhoto(r, a, pad, top - 6, 56);
    // the tag hangs across the photo's bottom edge
    const hx = pad + tw / 2, tagTop = photoH - M.h * 0.5, hy = tagTop + tw * 0.13;
    fzMer_string(r, hx + tw * 0.12, -6, hx, hy, P);
    fzMer_tag(r, v, hx, hy, tw, -0.05, P);
    // copy column, right of the tag, under the photo
    let y = stack ? photoH + M.h * 0.5 + pV(48) : photoH + pV(40);
    mpBody(r, v.sub, colX, y, colW, sz, P.ink, 7); y += subH + pV(18);
    if (v.trust) r.drawLines(r.wrap(String(v.trust), { family: 'Roboto', weight: '500', size: tz }, colW), { family: 'Roboto', weight: '500', size: tz }, colX, y, colW, { color: P.muted, lineHeight: 1.4 });
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaLight, P.muted, 'Get yours');
};
function fzMer_tagWide(r, v, a, P, img) {
    const W = r.w, H = r.h, pad = 64, split = Math.round(W * 0.5);
    r.fillBg(P.paper);
    if (img) r.drawCover(img, 0, 0, split, H, 0.5, 0.45, 0, 1);
    else { fzMer_backdrop(r, 0, 0, split, H, P, null); fzMer_watermark(r, a, 64, 130, split - 64 - 150, H - 200); }
    r.linearGradient(0, 0, split, H * 0.3, [[0, fzMer_rgba(P.deep2, 0.5)], [1, fzMer_rgba(P.deep2, 0)]], 'bottom');
    fzMer_logoOnPhoto(r, a, pad, pad - 8, 46);
    const tw = 250, M = fzMer_tagMeasure(r, v, tw);
    const hx = split, hy = Math.max(pad + 70, (H - M.h) / 2 + tw * 0.13 - 6);
    fzMer_string(r, split - 70, -4, hx, hy, P);
    fzMer_tag(r, v, hx, hy, tw, 0.06, P);
    const cx = split + tw / 2 + 56, cw = W - pad - cx;
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    const subH = mpBody(r, v.sub, 0, 0, cw, 23, P.ink, 5, '400', false);
    const trL = v.trust ? r.wrap(String(v.trust), { family: 'Roboto', weight: '500', size: 19 }, cw) : [];
    const blockH = subH + (trL.length ? 16 + trL.length * 19 * 1.4 : 0);
    let y = Math.max(pad + 20, (fy - 30 - blockH) / 2 + 10);
    mpBody(r, v.sub, cx, y, cw, 23, P.ink, 5); y += subH + 16;
    if (trL.length) r.drawLines(trL, { family: 'Roboto', weight: '500', size: 19 }, cx, y, cw, { color: P.muted, lineHeight: 1.4 });
    mpFooter(r, Object.assign({}, v, { url: '' }), cx, fy, cw, btnSize, P.ctaLight, P.muted, 'Get yours');
}

// ---- glossary --------------------------------------------------------------------------------------------
// ===================== GLOSSARY — fresh directions, December 2026 =====================
//   glossary.d  Dictionary Entry  light — a real dictionary entry: serif headword, how to say it, part
//                                         of speech, numbered senses, a "use it in a sentence" line, and
//                                         the page furniture (running head, thumb-index tab).
//   glossary.e  The Flashcard     dark  — a study flashcard: the term on the front card, the meaning on
//                                         a second card peeking out from behind it, slightly rotated.
// Every colour comes from mpPal()/pSolid so another Brand Kit still renders legibly.

// ---- shared ----------------------------------------------------------------------------------
function fzGl_wrap(r, text, font, w) { return String(text || '').trim() ? r.wrap(String(text), font, w) : []; }
// Run fn inside a card's own (rotated) frame: local origin = the card's top-left corner.
function fzGl_inCard(r, c, fn) {
    const ctx = r.ctx; ctx.save();
    ctx.translate(c.cx, c.cy); ctx.rotate(c.deg * Math.PI / 180); ctx.translate(-c.w / 2, -c.h / 2);
    try { fn(); } finally { ctx.restore(); }
}
function fzGl_cardFill(r, c, fill, shadow) {
    fzGl_inCard(r, c, () => {
        const ctx = r.ctx;
        if (shadow) { ctx.shadowColor = 'rgba(0,0,0,' + shadow + ')'; ctx.shadowBlur = Math.round(c.w * 0.06); ctx.shadowOffsetY = Math.round(c.w * 0.025); }
        r.fillRoundRect(0, 0, c.w, c.h, c.rad, fill);
        ctx.shadowColor = 'transparent';
    });
}
// The thumb-index tab: a solid tab sticking in from the right edge carrying the entry's letter.
function fzGl_thumb(r, P, y, h, wTab) {
    const W = r.w, s = pSolid(P.paper, P.plum, P.deep);
    r.fillRoundRect(W - wTab, y, wTab, h, { tl: Math.round(wTab * 0.3), bl: Math.round(wTab * 0.3), tr: 0, br: 0 }, s.fill);
    return s;
}
function fzGl_bg(r, P, rev) {
    const W = r.w, H = r.h;
    r.linearGradient(0, 0, W, H, [[0, P.deep2], [0.62, P.deep], [1, mpMix(P.deep, P.plum, 0.28)]], rev ? 'tr' : 'br');
}
function fzGl_letter(v) { const m = String(v.term || '').match(/[A-Za-z0-9]/); return m ? m[0].toUpperCase() : ''; }

// ---- glossary.d — DICTIONARY ENTRY -------------------------------------------------------------
// Measures the entry at scale s (1 = full size); returns every block's size plus the total height.
function fzGl_dictMeasure(r, v, w, s, G, opt) {
    const hz = Math.round(pT(40) * s * G);            // pronunciation line
    const sz = Math.round(pT(37) * s * G);            // sense text
    const ez = Math.round(pT(36) * s * G);            // example sentence
    const lz = Math.round(pT(22) * Math.max(0.85, s)); // small label
    const numW = Math.round(sz * 1.25);
    const senses = [v.d1, v.d2].filter(t => String(t || '').trim()).slice(0, opt.senses);
    const sf = { family: 'Newsreader', weight: '500', size: sz };
    const sl = senses.map(t => fzGl_wrap(r, t, sf, w - numW).slice(0, 4));
    const sensesH = sl.reduce((h, l, i) => h + l.length * sz * 1.36 + (i ? pV(24) : 0), 0);
    const ef = { family: 'Newsreader', weight: '500', size: ez };
    const barW = Math.max(5, Math.round(ez * 0.16)), exIn = barW + Math.round(ez * 0.8);
    const ex = opt.example ? fzGl_wrap(r, '“' + String(v.example || '').trim() + '”', ef, w - exIn).slice(0, 4) : [];
    const exH = ex.length ? lz + pV(18) + ex.length * ez * 1.38 : 0;
    const gap = pV(30);
    return { hz, sz, ez, lz, numW, sl, sensesH, ex, exH, barW, exIn, gap,
        bodyH: hz * 1.2 + gap + sensesH + (ex.length ? gap * 2 + exH : 0) };
}
function fzGl_dictBody(r, v, P, x, y, w, m, ruleAfterPron) {
    // pronunciation + part of speech on one line: "kash-floh   noun"
    const pf = { family: 'Newsreader', weight: '500', size: m.hz };
    const say = String(v.say || '').trim(), pos = String(v.pos || '').trim();
    let px = x;
    if (say) {
        const t = '/ ' + say + ' /';
        r.drawLines([t], pf, x, y, w, { color: P.muted });
        px += r.textWidth(t, pf) + Math.round(m.hz * 0.9);
    }
    if (pos && px < x + w - 40) r.drawLines([pos], { family: 'Newsreader', weight: '700', size: m.hz }, px, y, x + w - px, { color: P.accLight });
    y += m.hz * 1.2 + m.gap;
    if (ruleAfterPron) { r.strokeLine(x, y - m.gap / 2, x + w, y - m.gap / 2, P.line, 2); }
    // numbered senses, hanging indent
    m.sl.forEach((lines, i) => {
        if (i) y += pV(24);
        r.drawLines([String(i + 1)], { family: 'Oswald', weight: '700', size: Math.round(m.sz * 0.92) }, x, y + m.sz * 0.08, m.numW, { color: P.accLight });
        r.drawLines(lines, { family: 'Newsreader', weight: '500', size: m.sz }, x + m.numW, y, w - m.numW, { color: P.ink, lineHeight: 1.36 });
        y += lines.length * m.sz * 1.36;
    });
    if (m.ex.length) {
        y += m.gap;
        r.strokeLine(x, y, x + w, y, P.line, 2);
        y += m.gap;
        mpEyebrow(r, v.exampleLabel || 'Use it in a sentence', x, y, w, P.muted, m.lz);
        y += m.lz + pV(18);
        const exH = m.ex.length * m.ez * 1.38;
        r.fillRoundRect(x, y + m.ez * 0.12, m.barW, exH - m.ez * 0.3, m.barW / 2, pSolid(P.paper, P.plum, P.deep).fill);
        r.drawLines(m.ex, { family: 'Newsreader', weight: '500', size: m.ez }, x + m.exIn, y, w - m.exIn, { color: P.ink, lineHeight: 1.38 });
        y += exH;
    }
    return y;
}
function fzGl_dictFit(r, v, w, room, headH, G) {
    const tries = [{ senses: 2, example: true }, { senses: 1, example: true }, { senses: 1, example: false }];
    for (const opt of tries) {
        for (let s = 1; s >= 0.66; s -= 0.04) {
            const m = fzGl_dictMeasure(r, v, w, s, G, opt);
            if (headH + m.bodyH <= room) return m;
        }
    }
    return fzGl_dictMeasure(r, v, w, 0.74, G, { senses: 1, example: false });
}
FRESH['glossary.d'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzGl_dictWide(r, v, a, P);
    r.fillBg(P.paper);
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, true, pad, top - 6, 56);
    // the running head: what the page is, a double rule, like the top of a dictionary page
    let y = top + 56 + pV(46);
    const eb = pT(23);
    mpEyebrow(r, v.eyebrow, pad, y, iW * 0.62, P.muted, eb);
    if (String(v.pill || '').trim()) mpEyebrow(r, v.pill, pad + iW * 0.4, y, iW * 0.6, P.accLight, eb, 'right');
    y += eb + pV(16);
    r.rect(pad, y, iW, 3, P.ink); r.rect(pad, y + 8, iW, 1.5, P.ink);
    y += 10;
    const top0 = y + pV(56), room = fy - pV(64) - top0;
    // headword: serif, as written (dictionaries do not shout)
    const hFont = { family: 'Newsreader', weight: '700' };
    // the headword stays on ONE line when it can (a dictionary never breaks its headword); the body
    // is fitted first at each headword size, and the headword only gives way if the body cannot fit
    const oneLine = Math.floor(100 * iW * 0.95 / Math.max(1, r.textWidth(String(v.term || ''), Object.assign({ size: 100 }, hFont))));
    const hMax = oneLine >= 72 ? Math.min(Math.round(pT(150) * G), oneLine) : Math.round(pT(110) * G);
    // fit order: keep every sense and the example at a readable size; the headword gives way first
    const nS = Math.max(1, [v.d1, v.d2].filter(t => String(t || '').trim()).length), hasEx = !!String(v.example || '').trim();
    const opts = [{ senses: 2, example: true }, { senses: 1, example: true }, { senses: 2, example: false }, { senses: 1, example: false }];
    let hf, headH, m, done = false;
    // pass 1 keeps the headword the hero (>= 76% of its one-line size); pass 2 lets it shrink further
    for (const hsl of [[1, 0.88, 0.76], [0.66, 0.58]]) for (const opt of opts) {
        if (done) break;
        for (let s = 1; s >= 0.78 && !done; s -= 0.04) {
            for (const hs of hsl) {
                hf = r.fitFontSize(String(v.term || ''), hFont, iW, pV(260), 1.0, { max: Math.max(48, Math.round(hMax * hs)), min: 48 });
                headH = hf.totalH + pV(12);
                m = fzGl_dictMeasure(r, v, iW, s, 1, opt);
                if (headH + m.bodyH <= room) { done = true; break; }
            }
        }
    }
    void nS; void hasEx;
    const stack = headH + m.bodyH;
    y = top0 + Math.max(0, (room - stack) * 0.42);
    // thumb-index tab at the right edge, level with the headword
    const tabW = Math.round(pad * 0.6), tabH = Math.round(Math.max(hf.size * 1.05, pV(120)));
    const ts = fzGl_thumb(r, P, y + (hf.size - tabH) / 2 + hf.size * 0.08, tabH, tabW);
    r.as('headline', () => r.drawLines(hf.lines, Object.assign({ size: hf.size }, hFont), pad, y, iW, { color: P.ink, lineHeight: 1.0 }));
    const lt = fzGl_letter(v), lz = Math.min(Math.round(tabW * 0.62), pT(40));
    if (lt) r.drawLines([lt], { family: 'Oswald', weight: '700', size: lz }, W - tabW, y + hf.size * 0.08 + (hf.size - lz) / 2, tabW, { color: ts.on, align: 'center' });
    y += headH;
    fzGl_dictBody(r, v, P, pad, y, iW, m, true);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaLight, P.muted, 'More terms, plain English');
};
function fzGl_dictWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 60, tabW = 40, iW = W - pad * 2;
    r.fillBg(P.paper);
    mpLogo(r, a, true, pad, 36, 42);
    let y = 36 + 42 + 36;
    mpEyebrow(r, v.eyebrow, pad, y, iW * 0.6, P.muted, 17);
    if (String(v.pill || '').trim()) mpEyebrow(r, v.pill, pad + iW * 0.4, y, iW * 0.6, P.accLight, 17, 'right');
    y += 17 + 12;
    r.rect(pad, y, iW, 3, P.ink); r.rect(pad, y + 7, iW, 1.5, P.ink);
    const bodyTop = y + 9 + 34;
    const colW = Math.round(iW * 0.4), rx = pad + colW + 56, rw = W - pad - rx;
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - 40 - btnH;
    // left: the headword, how to say it, the button
    const hFont = { family: 'Newsreader', weight: '700' };
    const hf = r.fitFontSize(String(v.term || ''), hFont, colW, fy - 36 - bodyTop - 56, 1.0, { max: 104, min: 44 });
    const leftH = hf.totalH + 14 + 30;
    let ly = bodyTop + Math.max(0, (fy - 30 - bodyTop - leftH) * 0.4);
    const ts = fzGl_thumb(r, P, ly + (hf.size - Math.max(hf.size, 96)) / 2 + hf.size * 0.08, Math.max(hf.size, 96), tabW);
    r.as('headline', () => r.drawLines(hf.lines, Object.assign({ size: hf.size }, hFont), pad, ly, colW, { color: P.ink, lineHeight: 1.0 }));
    const lt = fzGl_letter(v);
    if (lt) r.drawLines([lt], { family: 'Oswald', weight: '700', size: 26 }, W - tabW, ly + hf.size * 0.08 + (hf.size - 26) / 2, tabW, { color: ts.on, align: 'center' });
    ly += hf.totalH + 14;
    const pf = { family: 'Newsreader', weight: '500', size: 26 }, say = String(v.say || '').trim(), pos = String(v.pos || '').trim();
    let px = pad;
    if (say) { const t = '/ ' + say + ' /'; r.drawLines([t], pf, pad, ly, colW, { color: P.muted }); px += r.textWidth(t, pf) + 22; }
    if (pos && px < pad + colW - 40) r.drawLines([pos], { family: 'Newsreader', weight: '700', size: 26 }, px, ly, pad + colW - px, { color: P.accLight });
    mpButton(r, v.cta || 'More terms, plain English', pad, fy, btnSize, P.ctaLight, { maxW: colW });
    // right: a hairline, then the senses and the example
    r.strokeLine(pad + colW + 28, bodyTop, pad + colW + 28, H - 40, P.line, 2);
    const PGsave = PG; PG = null;   // the wide body is laid out at fixed px, not story rhythm
    try {
    let m = null;
    const tries = [{ senses: 2, example: true }, { senses: 1, example: true }, { senses: 1, example: false }];
    const roomR = H - 40 - 30 - bodyTop;
    outer: for (const opt of tries) for (let s = 0.66; s >= 0.5; s -= 0.02) { m = fzGl_dictMeasure(r, v, rw, s, 1, opt); if (m.bodyH - m.hz * 1.2 - m.gap <= roomR) break outer; }
    let ry = bodyTop + Math.max(0, (roomR - (m.bodyH - m.hz * 1.2 - m.gap)) * 0.35);
    // body without the pronunciation line (it lives in the left column here)
    fzGl_dictBody(r, Object.assign({}, v, { say: '', pos: '' }), P, rx, ry - m.hz * 1.2 - m.gap, rw, m, false);
    } finally { PG = PGsave; }
    if (String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 18 }, rx, H - 40 - 18, rw, { color: P.muted, align: 'right' });
}

// ---- glossary.e — THE FLASHCARD ---------------------------------------------------------------
function fzGl_backMeasure(r, v, w, dz, lz, cp) {
    const lines = fzGl_wrap(r, v.definition, { family: 'Roboto', weight: '500', size: dz }, w - cp * 2).slice(0, 6);
    return { lines, h: cp + lz + Math.round(dz * 0.7) + lines.length * dz * 1.4 + cp };
}
function fzGl_frontText(r, v, P, c, hf, cp, lz, hz, hintOn) {
    fzGl_inCard(r, c, () => {
        mpEyebrow(r, v.frontLabel || 'Term', cp, cp, c.w - cp * 2, P.muted, lz);
        // a small card number top-right of the card, like a study deck
        if (String(v.cardNo || '').trim()) mpEyebrow(r, v.cardNo, cp, cp, c.w - cp * 2, P.muted, lz, 'right');
        const ty = cp + lz + (c.h - cp * 2 - lz - hz * 1.6 - hf.totalH) / 2;
        mpTrack(r, 1, () => r.as('headline', () => r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, cp, ty, c.w - cp * 2, { color: P.ink, lineHeight: 1.02, align: 'center' })));
        // the hint: a turn-over arrow + "Turn over for the meaning"
        if (hintOn) {
            const t = String(v.hint || 'Turn over for the meaning'), f = { family: 'Roboto', weight: '500', size: hz };
            const tw = Math.min(r.textWidth(t, f), c.w - cp * 2 - hz * 1.6), ic = Math.round(hz * 1.2);
            const x0 = (c.w - tw - ic - hz * 0.5) / 2, yy = c.h - cp - hz * 1.15;
            r.drawIconPath('M3 12a9 9 0 0 1 15.5-6.2M21 4v5h-5M21 12a9 9 0 0 1-15.5 6.2M3 20v-5h5', x0, yy - hz * 0.1, ic, P.accLight, 2.2);
            r.drawLines([t], f, x0 + ic + hz * 0.5, yy, tw + 4, { color: P.accLight });
        }
    });
}
function fzGl_backText(r, v, P, c, back, cp, lz, dz, on, onSub, offY) {
    fzGl_inCard(r, c, () => {
        let y = offY + cp;
        mpEyebrow(r, v.backLabel || 'Meaning', cp, y, c.w - cp * 2, onSub, lz);
        y += lz + Math.round(dz * 0.7);
        r.drawLines(back.lines, { family: 'Roboto', weight: '500', size: dz }, cp, y, c.w - cp * 2, { color: on, lineHeight: 1.4 });
    });
}
FRESH['glossary.e'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzGl_flashWide(r, v, a, P);
    fzGl_bg(r, P);
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, false, pad, top - 6, 56);
    let y = top + 56 + pV(48);
    const eb = pT(24);
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.accDark, eb);
    y += eb + pV(58);
    const area = fy - pV(70) - y;
    // the two cards: the back one (meaning) sits lower and to the right, the front (term) over its top
    const cw = Math.round(iW * 0.9), cp = Math.round(pT(50)), lz = pT(22), hz = Math.round(pT(28) * G);
    const backFill = pSolid(P.deep, P.plum, P.paper).fill;
    const on = pInk(backFill) === PC.white ? '#ffffff' : P.ink;
    const onSub = mpReadable(mpMix(on, backFill, 0.25), backFill, 4.5);
    let dz = Math.round(pT(36) * G), back;
    const hide = pV(96);                                   // how much of the back card the front one covers
    for (;;) {
        back = fzGl_backMeasure(r, v, cw, dz, lz, cp);
        if (back.h + hide <= area * 0.56 || dz <= 24) break;
        dz -= 2;
    }
    const backH = back.h + hide + pV(16);
    let frontH = Math.min(area - backH + hide, Math.round(cw * 0.78));
    const group = frontH + backH - hide;
    const gy = y + Math.max(0, (area - group) / 2);
    const front = { cx: pad + cw / 2, cy: gy + frontH / 2, w: cw, h: frontH, deg: -2.5, rad: 26 };
    const backC = { cx: pad + iW - cw / 2, cy: gy + frontH - hide + backH / 2, w: cw, h: backH, deg: 2.2, rad: 26 };
    const ghost = { cx: front.cx + 6, cy: front.cy + 14, w: cw, h: frontH, deg: -6, rad: 26 };
    fzGl_cardFill(r, ghost, mpMix(P.deep, '#ffffff', 0.14), 0.25);
    fzGl_cardFill(r, backC, backFill, 0.3);
    fzGl_cardFill(r, front, '#ffffff', 0.35);
    // the term, as large as the front card allows
    const tw = cw - cp * 2;
    const hf = mpHeadMeasure(r, v.term, tw, frontH - cp * 2 - lz - hz * 1.6 - pV(40), Math.round(pT(130) * G), 44, 1.02);
    fzGl_frontText(r, v, Object.assign({}, P, { muted: mpReadable(P.muted, '#ffffff', 4.5), accLight: mpReadable(P.accLight, '#ffffff', 4.5) }), front, hf, cp, lz, hz, true);
    fzGl_backText(r, v, P, backC, back, cp, lz, dz, on, onSub, hide + pV(16));
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'See the full glossary');
};
function fzGl_flashWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 60;
    fzGl_bg(r, P);
    mpLogo(r, a, false, pad, 36, 42);
    mpEyebrow(r, v.eyebrow, pad + 230, 36 + 12, W - pad * 2 - 230, P.accDark, 18, 'left');
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - 36 - btnH;
    const top = 36 + 42 + 44, bot = fy - 48, ch = bot - top;
    const fw = 470, bw = 600, overlap = 70;
    const fx = pad + 6, bx = W - pad - bw - 6;
    const front = { cx: fx + fw / 2, cy: top + ch / 2, w: fw, h: ch, deg: -2.5, rad: 22 };
    const backC = { cx: bx + bw / 2, cy: top + ch / 2 + 6, w: bw, h: ch - 20, deg: 2, rad: 22 };
    const ghost = { cx: front.cx + 4, cy: front.cy + 10, w: fw, h: ch, deg: -6, rad: 22 };
    const backFill = pSolid(P.deep, P.plum, P.paper).fill;
    const on = pInk(backFill) === PC.white ? '#ffffff' : P.ink;
    const onSub = mpReadable(mpMix(on, backFill, 0.25), backFill, 4.5);
    fzGl_cardFill(r, ghost, mpMix(P.deep, '#ffffff', 0.14), 0.25);
    fzGl_cardFill(r, backC, backFill, 0.3);
    fzGl_cardFill(r, front, '#ffffff', 0.35);
    const cp = 34, lz = 16, hz = 19;
    const hf = mpHeadMeasure(r, v.term, fw - cp * 2, ch - cp * 2 - lz - hz * 1.6 - 30, 84, 34, 1.02);
    fzGl_frontText(r, v, Object.assign({}, P, { muted: mpReadable(P.muted, '#ffffff', 4.5), accLight: mpReadable(P.accLight, '#ffffff', 4.5) }), front, hf, cp, lz, hz, true);
    // the back card's text starts to the right of where the front card covers it
    const hideX = fx + fw - bx + 34;
    const inner = bw - hideX - cp;
    let dz = 26, lines;
    for (;;) { lines = fzGl_wrap(r, v.definition, { family: 'Roboto', weight: '500', size: dz }, inner); if (lz + dz * 0.7 + lines.length * dz * 1.4 <= backC.h - cp * 2 || dz <= 16) break; dz -= 1; }
    fzGl_inCard(r, backC, () => {
        const bh = lz + Math.round(dz * 0.7) + lines.length * dz * 1.4;
        let y = (backC.h - bh) / 2;
        mpEyebrow(r, v.backLabel || 'Meaning', hideX, y, inner, onSub, lz); y += lz + Math.round(dz * 0.7);
        r.drawLines(lines, { family: 'Roboto', weight: '500', size: dz }, hideX, y, inner, { color: on, lineHeight: 1.4 });
    });
    mpFooter(r, v, pad, fy, W - pad * 2, btnSize, P.ctaDark, P.onDarkSub, 'More terms, plain English');
}

// ---- webinar ---------------------------------------------------------------------------------------------
// ===================== WEBINARS & EVENTS — fresh directions, December 2026 =====================
//   webinar.g  The Ticket       dark  — an event ticket: the session on the main part, a perforated
//                                       tear-off stub carrying the date, time and place, a barcode.
//   webinar.h  The Live Poster  light — a bold poster: a big LIVE badge, the session title huge, and a
//                                       solid band underneath with who and when, and the one button.
// Every colour comes from mpPal()/pSolid so another Brand Kit still renders legibly.

function fzWb_hash(s) { let h = 2166136261; for (const ch of String(s || 'x')) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
// The ticket outline: a rounded rectangle with two half-circle notches where the stub tears off.
// vertical = false: the tear line runs across (notches on the left/right edges at y = perf).
// vertical = true:  the tear line runs down (notches on the top/bottom edges at x = perf).
function fzWb_ticketPath(ctx, x, y, w, h, rad, perf, nr, vertical) {
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    if (vertical) { ctx.lineTo(perf - nr, y); ctx.arc(perf, y, nr, Math.PI, 0, true); }
    ctx.lineTo(x + w - rad, y); ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    if (!vertical) { ctx.lineTo(x + w, perf - nr); ctx.arc(x + w, perf, nr, -Math.PI / 2, Math.PI / 2, true); }
    ctx.lineTo(x + w, y + h - rad); ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    if (vertical) { ctx.lineTo(perf + nr, y + h); ctx.arc(perf, y + h, nr, 0, Math.PI, true); }
    ctx.lineTo(x + rad, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    if (!vertical) { ctx.lineTo(x, perf + nr); ctx.arc(x, perf, nr, Math.PI / 2, -Math.PI / 2, true); }
    ctx.lineTo(x, y + rad); ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
}
// Draw the ticket: body, tinted stub, dashed tear line. Returns nothing; traced as one fill + the stub.
function fzWb_ticket(r, T, P) {
    const ctx = r.ctx;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.38)'; ctx.shadowBlur = 48; ctx.shadowOffsetY = 22;
    fzWb_ticketPath(ctx, T.x, T.y, T.w, T.h, T.rad, T.perf, T.nr, T.vertical);
    ctx.fillStyle = T.paper; ctx.fill();
    ctx.restore();
    r._tr('fill', { x: T.x, y: T.y, w: T.w, h: T.h, color: T.paper });
    // the stub: a slightly deeper paper, clipped to the ticket outline
    ctx.save();
    fzWb_ticketPath(ctx, T.x, T.y, T.w, T.h, T.rad, T.perf, T.nr, T.vertical); ctx.clip();
    if (T.vertical) r.rect(T.perf, T.y, T.x + T.w - T.perf, T.h, T.stub);
    else r.rect(T.x, T.perf, T.w, T.y + T.h - T.perf, T.stub);
    ctx.restore();
    // the tear line
    ctx.save();
    ctx.strokeStyle = T.dash; ctx.lineWidth = 3; ctx.setLineDash([12, 10]); ctx.lineCap = 'round';
    ctx.beginPath();
    if (T.vertical) { ctx.moveTo(T.perf, T.y + T.nr + 10); ctx.lineTo(T.perf, T.y + T.h - T.nr - 10); }
    else { ctx.moveTo(T.x + T.nr + 10, T.perf); ctx.lineTo(T.x + T.w - T.nr - 10, T.perf); }
    ctx.stroke(); ctx.restore();
    void P;
}
// A barcode: deterministic bars from the session title, so the same session always prints the same code.
function fzWb_barcode(r, x, y, w, h, color, seed) {
    const ctx = r.ctx; let s = fzWb_hash(seed), xx = x;
    ctx.save(); ctx.fillStyle = color;
    while (xx < x + w) {
        s = (Math.imul(s, 1103515245) + 12345) >>> 0;
        const bw = 2 + ((s >>> 8) % 4) * 2, gap = 3 + ((s >>> 16) % 3) * 2;
        if (xx + bw > x + w) break;
        ctx.fillRect(xx, y, bw, h);
        xx += bw + gap;
    }
    ctx.restore();
}
// A label over a value (the stub's DATE / TIME / WHERE cells).
function fzWb_cell(r, label, value, x, y, w, lz, vz, P, draw) {
    const vf = { family: 'Oswald', weight: '700', size: vz };
    const lines = String(value || '').trim() ? r.wrap(String(value).toUpperCase(), vf, w).slice(0, 2) : [];
    if (draw !== false && lines.length) {
        mpEyebrow(r, label, x, y, w, P.muted, lz);
        r.drawLines(lines, vf, x, y + lz + Math.round(vz * 0.35), w, { color: P.ink, lineHeight: 1.08 });
    }
    return lines.length ? lz + Math.round(vz * 0.35) + lines.length * vz * 1.08 : 0;
}
function fzWb_tpal(P) {
    const paper = '#ffffff';
    const stub = mpMix(paper, P.deep, 0.06);
    return Object.assign({}, P, {
        paper, stub,
        ink: mpReadable(P.ink, stub, 7),
        muted: mpReadable(P.muted, stub, 4.5),
        accLight: mpReadable(P.accLight, stub, 4.5),
        dash: mpMix(paper, P.deep, 0.28)
    });
}

// ---- webinar.g — THE TICKET -------------------------------------------------------------------
FRESH['webinar.g'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzWb_ticketWide(r, v, a, P);
    mpHero(r, P, { x: W, y: H });
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow(), TP = fzWb_tpal(P);
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, false, pad, top - 6, 56);
    const ty = top + 56 + pV(50), tb = fy - pV(52);
    const ip = Math.round(pT(50)), inW = iW - ip * 2;
    // stub: three cells across, then the barcode
    const lz = pT(20), vz0 = Math.round(pT(38) * G);
    // the cells sit on one line, each as wide as its value, the spare width shared out as gaps
    const cells = [[v.dateLabel || 'Date', v.date], [v.timeLabel || 'Time', v.time], [v.formatLabel || 'Where', v.format]].filter(c => String(c[1] || '').trim());
    const minGap = Math.round(pT(40));
    let vz = vz0, widths = [];
    for (;;) {
        widths = cells.map(c => Math.ceil(Math.max(r.textWidth(String(c[1]).toUpperCase(), { family: 'Oswald', weight: '700', size: vz }), mpTrack(r, Math.round(lz * 0.14), () => r.textWidth(String(c[0]).toUpperCase(), { family: 'Oswald', weight: '500', size: lz })))) + 2);
        if (widths.reduce((s2, w2) => s2 + w2, 0) + minGap * (cells.length - 1) <= inW || vz <= 22) break;
        vz -= 2;
    }
    const cgap = cells.length > 1 ? Math.max(minGap, (inW - widths.reduce((s2, w2) => s2 + w2, 0)) / (cells.length - 1)) : 0;
    const cellH = Math.max(0, ...cells.map((c, i) => fzWb_cell(r, c[0], c[1], 0, 0, widths[i] + 4, lz, vz, TP, false)));
    const barH = pV(44), sp = Math.round(ip * 0.8);
    const stubH = sp + cellH + pV(26) + barH + sp;
    const perf = tb - stubH;
    // main part: pill + ADMIT ONE, the title, the speaker
    const pz = pT(22), pillH = Math.round(pz * 2.1);
    const nz = Math.round(pT(34) * G), rz = Math.round(pT(28) * G);
    const spk = String(v.speaker || '').trim(), role = String(v.role || '').trim();
    const spkH = spk ? lz + pV(12) + nz * 1.2 + (role ? rz * 1.35 : 0) : 0;
    const mainTop = ty + ip, mainBot = perf - Math.round(ip * 0.85);
    const headRoom = mainBot - mainTop - pillH - pV(34) - (spkH ? spkH + pV(56) : 0);
    const hf = mpHeadMeasure(r, v.head, inW, Math.max(pV(120), headRoom), Math.round(pT(96) * G), 40, 1.0);
    const T = { x: pad, y: ty, w: iW, h: tb - ty, rad: 26, perf, nr: Math.round(pT(26)), vertical: false, paper: TP.paper, stub: TP.stub, dash: TP.dash };
    fzWb_ticket(r, T, P);
    let y = mainTop;
    mpPill(r, v.pill, pad + ip, y, pz, pSolid(TP.paper, P.plum, P.deep).fill, pInk(pSolid(TP.paper, P.plum, P.deep).fill));
    mpEyebrow(r, v.admit, pad + ip, y + (pillH - pz) / 2, inW, TP.muted, pz, 'right');
    // the title sits in the middle of what the pill and speaker leave
    const midTop = y + pillH + pV(34), midBot = mainBot - (spkH ? spkH + pV(56) : 0);
    y = midTop + Math.max(0, (midBot - midTop - hf.totalH) * 0.45);
    mpHead(r, v.head, pad + ip, y, inW, hf.totalH + 2, TP.ink, hf.size, hf.size, 1.0);
    if (spkH) {
        let sy = mainBot - spkH;
        r.strokeLine(pad + ip, sy - pV(26), pad + ip + inW, sy - pV(26), mpMix(TP.paper, P.deep, 0.12), 2);
        mpEyebrow(r, v.withLabel || 'With', pad + ip, sy, inW, TP.accLight, lz); sy += lz + pV(12);
        r.drawLines([spk], { family: 'Roboto', weight: '700', size: nz }, pad + ip, sy, inW, { color: TP.ink }); sy += nz * 1.2;
        if (role) r.drawLines([role], { family: 'Roboto', weight: '400', size: rz }, pad + ip, sy, inW, { color: TP.muted });
    }
    // the stub
    let cx = pad + ip;
    const cy = perf + sp;
    cells.forEach((c, i) => { fzWb_cell(r, c[0], c[1], cx, cy, widths[i] + 4, lz, vz, TP); cx += widths[i] + cgap; });
    fzWb_barcode(r, pad + ip, cy + cellH + pV(26), inW, barH, TP.ink, v.head);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Register free');
};
function fzWb_ticketWide(r, v, a, P) {
    const W = r.w, H = r.h, TP = fzWb_tpal(P);
    mpHero(r, P, { x: W, y: H });
    const m = 34, stubW = 340, ip = 40;
    const T = { x: m, y: m + 10, w: W - m * 2, h: H - m * 2 - 10, rad: 22, perf: W - m - stubW, nr: 22, vertical: true, paper: TP.paper, stub: TP.stub, dash: TP.dash };
    fzWb_ticket(r, T, P);
    // main part
    const mx = T.x + ip, mw = T.perf - ip - mx, top = T.y + ip, bot = T.y + T.h - ip;
    mpLogo(r, a, true, mx, top, 40);
    let y = top + 40 + 30;
    const pf = pSolid(TP.paper, P.plum, P.deep).fill;
    const p = mpPill(r, v.pill, mx, y, 17, pf, pInk(pf));
    mpEyebrow(r, v.admit, mx + p.w + 18, y + (p.h - 17) / 2, mw - p.w - 18, TP.muted, 17);
    y += p.h + 22;
    const spk = String(v.speaker || '').trim(), role = String(v.role || '').trim();
    const spkH = spk ? 16 + 8 + 26 * 1.2 + (role ? 21 * 1.35 : 0) : 0;
    const hf = mpHead(r, v.head, mx, y, mw, Math.max(80, bot - y - spkH - 28), TP.ink, 64, 30, 1.04);
    void hf;
    if (spk) {
        let sy = bot - spkH;
        mpEyebrow(r, v.withLabel || 'With', mx, sy, mw, TP.accLight, 16); sy += 16 + 8;
        r.drawLines([spk], { family: 'Roboto', weight: '700', size: 26 }, mx, sy, mw, { color: TP.ink }); sy += 26 * 1.2;
        if (role) r.drawLines([role], { family: 'Roboto', weight: '400', size: 21 }, mx, sy, mw * 0.62, { color: TP.muted });
    }
    if (String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 18 }, mx, bot - 18, mw, { color: TP.muted, align: 'right' });
    // the stub: date, time, where stacked; the button at the foot
    const sx = T.perf + 34, sw = T.x + T.w - 34 - sx;
    const btnSize = 20, btnH = Math.round(btnSize * 2.35);
    let sy = top + 16;
    [[v.dateLabel || 'Date', v.date], [v.timeLabel || 'Time', v.time], [v.formatLabel || 'Where', v.format]].forEach(c => {
        if (!String(c[1] || '').trim()) return;
        sy += fzWb_cell(r, c[0], c[1], sx, sy, sw, 15, 30, TP) + 20;
    });
    const by = bot - btnH;
    fzWb_barcode(r, sx, Math.max(sy + 4, by - 22 - 34), sw, 34, TP.ink, v.head);
    mpButton(r, v.cta || 'Register free', sx, by, btnSize, P.ctaLight, { maxW: sw });
}

// ---- webinar.h — THE LIVE POSTER --------------------------------------------------------------
// The LIVE badge: a solid pill with a white dot inside a soft ring, then the word.
function fzWb_live(r, text, x, y, h, fill) {
    const t = String(text || 'Live').toUpperCase(), on = pInk(fill) === PC.white ? '#ffffff' : PC.ink;
    const fz = Math.round(h * 0.5), f = { family: 'Oswald', weight: '700', size: fz };
    const dot = Math.round(h * 0.2), padX = Math.round(h * 0.42);
    const tw = mpTrack(r, Math.round(fz * 0.12), () => r.textWidth(t, f));
    const w = padX + dot * 2 + Math.round(h * 0.3) + tw + padX;
    r.fillRoundRect(x, y, w, h, h / 2, fill);
    const ctx = r.ctx, cx = x + padX + dot, cy = y + h / 2;
    ctx.save();
    ctx.strokeStyle = pRgba(on, 0.38); ctx.lineWidth = Math.max(2, h * 0.05);
    ctx.beginPath(); ctx.arc(cx, cy, dot * 1.6, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = on; ctx.beginPath(); ctx.arc(cx, cy, dot * 0.85, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    mpTrack(r, Math.round(fz * 0.12), () => r.drawLines([t], f, cx + dot * 1.6 + Math.round(h * 0.22), y + (h - fz) / 2 + 1, tw + 4, { color: on }));
    return { w, h };
}
// WITH / WHEN columns on the band. Returns the height used.
function fzWb_info(r, v, x, y, w, lz, nz, sz, cols, colors, draw) {
    const spk = String(v.speaker || '').trim(), role = String(v.role || '').trim();
    const when = String(v.date || '').trim(), tf = [v.time, v.format].filter(t => String(t || '').trim()).join('  ·  ');
    const blocks = [];
    if (spk) blocks.push([v.withLabel || 'With', spk, role]);
    if (when || tf) blocks.push([v.whenLabel || 'When', when || tf, when ? tf : '']);
    const gap = Math.round(w * 0.06), cw = cols ? (w - gap * (blocks.length - 1)) / Math.max(1, blocks.length) : w;
    let maxH = 0, yy = y;
    blocks.forEach((b, i) => {
        const bx = cols ? x + i * (cw + gap) : x, by = cols ? y : yy;
        const nl = r.wrap(String(b[1]), { family: 'Roboto', weight: '700', size: nz }, cw).slice(0, 2);
        const sl = b[2] ? r.wrap(String(b[2]), { family: 'Roboto', weight: '400', size: sz }, cw).slice(0, 2) : [];
        const h = lz + Math.round(nz * 0.45) + nl.length * nz * 1.22 + (sl.length ? Math.round(sz * 0.2) + sl.length * sz * 1.35 : 0);
        if (draw !== false) {
            mpEyebrow(r, b[0], bx, by, cw, colors.label, lz);
            let ty = by + lz + Math.round(nz * 0.45);
            r.drawLines(nl, { family: 'Roboto', weight: '700', size: nz }, bx, ty, cw, { color: colors.name, lineHeight: 1.22 }); ty += nl.length * nz * 1.22 + Math.round(sz * 0.2);
            if (sl.length) r.drawLines(sl, { family: 'Roboto', weight: '400', size: sz }, bx, ty, cw, { color: colors.sub, lineHeight: 1.35 });
        }
        maxH = cols ? Math.max(maxH, h) : (yy - y) + h;
        yy += h + Math.round(nz * 1.1);
    });
    return maxH;
}
function fzWb_band(P) {
    const band = P.deep;
    return {
        band,
        label: mpReadable(mpMix('#ffffff', P.plum, 0.35), band, 4.5),
        name: '#ffffff',
        sub: mpReadable(mpMix('#ffffff', band, 0.3), band, 4.5),
        cta: pSolid(band, P.plum, P.paper),
        url: mpReadable(mpMix('#ffffff', band, 0.35), band, 4.5)
    };
}
FRESH['webinar.h'] = function (r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return fzWb_posterWide(r, v, a, P);
    r.fillBg(P.paper);
    const pad = pPad(), iW = W - pad * 2, top = pTop(), G = mpGrow(), B = fzWb_band(P);
    // the band at the foot: who and when, then the button
    const lz = pT(22), nz = Math.round(pT(36) * G), sz = Math.round(pT(28) * G);
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35);
    const infoH = fzWb_info(r, v, pad, 0, iW, lz, nz, sz, true, B, false);
    const bp = pV(58);
    const bandH = bp + infoH + pV(48) + btnH + bp + pSafeB();
    const bandY = H - bandH;
    mpLogo(r, a, true, pad, top - 6, 56);
    let y = top + 56 + pV(60);
    const liveFill = pSolid(P.paper, P.plum, P.deep).fill;
    const bh = pT(74);
    const room = bandY - pV(64) - y;
    const hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(160), room - bh - pV(48) - pV(14) - pV(44)), Math.round(pT(150) * G), 56, 1.0);
    const stack = bh + pV(48) + hf.totalH + pV(44) + pV(14);
    y += Math.max(0, (room - stack) * 0.5);
    const lb = fzWb_live(r, v.live, pad, y, bh, liveFill);
    if (String(v.pill || '').trim()) mpEyebrow(r, v.pill, pad + lb.w + pT(26), y + (bh - pT(26)) / 2, iW - lb.w - pT(26), P.muted, pT(26));
    y += bh + pV(48);
    mpHead(r, v.head, pad, y, iW, hf.totalH + 2, P.ink, hf.size, hf.size, 1.0);
    y += hf.totalH + pV(44);
    r.rect(pad, y, pV(140), pV(14), liveFill);
    // band
    r.rect(0, bandY, W, bandH, B.band);
    let by = bandY + bp;
    fzWb_info(r, v, pad, by, iW, lz, nz, sz, true, B);
    by += infoH + pV(48);
    mpFooter(r, v, pad, by, iW, btnSize, B.cta.fill === P.paper ? { fill: P.paper, on: P.ink } : { fill: B.cta.fill, on: B.cta.on }, B.url, 'Save your seat');
};
function fzWb_posterWide(r, v, a, P) {
    const W = r.w, H = r.h, B = fzWb_band(P), pad = 56;
    r.fillBg(P.paper);
    const panelW = 420, px = W - panelW;
    r.rect(px, 0, panelW, H, B.band);
    const colW = px - pad * 2;
    mpLogo(r, a, true, pad, 40, 42);
    let y = 40 + 42 + 40;
    const liveFill = pSolid(P.paper, P.plum, P.deep).fill;
    const lb = fzWb_live(r, v.live, pad, y, 54, liveFill);
    if (String(v.pill || '').trim()) mpEyebrow(r, v.pill, pad + lb.w + 20, y + (54 - 19) / 2, colW - lb.w - 20, P.muted, 19);
    y += 54 + 30;
    const hf = mpHead(r, v.head, pad, y, colW, H - 44 - 12 - 24 - y, P.ink, 80, 32, 1.0);
    y += hf.totalH + 24;
    r.rect(pad, y, 100, 12, liveFill);
    // the panel: who, when, the button
    const ix = px + 44, iw = panelW - 88, btnSize = 22, btnH = Math.round(btnSize * 2.35);
    const infoH = fzWb_info(r, v, ix, 0, iw, 15, 26, 20, false, B, false);
    const urlOn = String(v.url || '').trim();
    const total = infoH + 34 + btnH + (urlOn ? 22 + 18 : 0);
    let iy = Math.max(70, (H - total) / 2 + 8);
    fzWb_info(r, v, ix, iy, iw, 15, 26, 20, false, B);
    iy += infoH + 34;
    mpButton(r, v.cta || 'Save your seat', ix, iy, btnSize, B.cta.fill === P.paper ? { fill: P.paper, on: P.ink } : { fill: B.cta.fill, on: B.cta.on }, { maxW: iw });
    if (urlOn) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 18 }, ix, iy + btnH + 22, iw, { color: B.url });
}

// ============ F4. STAGE NOTES — one talk, turned into a carousel (December 2026) ============
// A content family for conference talks whose footage is mostly a projector screen (Funding Summit 2026),
// so Shorts don't work but the talk's best points do. Approved design: volt-desktop/summit-carousel-darlene/
// (carousel.html is the reference, png/ the pixel target). Each slide TYPE is a direction of the
// `stagenotes` family, registered on FRESH like the December designs, so preview, export, the render
// rulebook and the smoke suite all treat a Stage Notes slide exactly like any other premium design.
// studio.html strings the slides into one deck and passes the deck facts in with the values:
//   v._no / v._total   this slide's position ("02 / 13"; omitted = no page number)
//   v._seg             the series name from the cover (default "Stage Notes"), shown in every footer
// Copy marks: [phrase] = the marker block in a headline or quote, **phrase** = bold in body text.
// Colours come from the Brand Kit (mpPal / pSolid): SME South Africa gives the approved navy ramp and
// red marker; another brand still renders legibly.
function snPal() {
    const P = mpPal(), deep = P.deep;
    const hl = pSolid(deep, PC.red, P.plum);                       // the marker block + accent squares
    const glow = !pIsLight(hl.fill) ? hl.fill : P.plum;
    return {
        P, deep, hl, glow,
        top: mpMix(deep, '#1e6f96', 0.17),                           // SME: #0d374c (reference #0d3a50)
        bot: mpMix(deep, '#000000', 0.36),                           // SME: #061c27 (reference #061c29)
        ink: '#ffffff',
        sub: mpReadable(mpMix('#ffffff', deep, 0.15), [deep], 7),
        muted: mpReadable(mpMix('#ffffff', deep, 0.42), [deep], 4.5),
        card: mpMix(deep, '#ffffff', 0.07),                          // rows, charts, nodes (solid, so checkable)
        card2: mpMix(deep, '#ffffff', 0.13),                         // icon tiles
        good: '#2fa77f', bad: hl.fill,
        goodText: mpReadable('#5fe0b3', [mpMix(deep, '#ffffff', 0.07)], 4.5),
        badText: mpReadable('#ff8f8f', [mpMix(deep, '#ffffff', 0.07)], 4.5)
    };
}
function snRgba(hex, a) { const n = mpHex(hex) || 0; return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')'; }
// Units: every size in the reference is for a 1080-wide canvas. Landscape (1200x628) is height-bound.
function snU(r) { return r.w > r.h * 1.2 ? r.h / 1080 : r.w / 1080; }
function snMargin(r, U) { return r.w > r.h * 1.2 ? Math.round(64 * (r.h / 628)) : Math.round(84 * U); }
const SN_GOOD = /^(ready|yes|done|ok|visible|good|steady|✓|✔)$/i;

// ---- rich text ------------------------------------------------------------------------------------
// Words with a flag (inside [..] for 'hl', inside **..** for 'b') and whether a space came before them,
// so "[discipline]," keeps its comma glued on. Each run is drawn with drawLines, so it is traced.
function snParse(text, mode) {
    const s = String(text || '').replace(mode === 'hl' ? /\*\*/g : /[\[\]]/g, '').replace(/\s+/g, ' ').trim(), out = [];
    let on = false, cur = '', curOn = false, sp = false, nextSp = false;
    const push = () => { if (cur) out.push({ w: cur, on: curOn, sp: sp }); cur = ''; };
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        const mark = mode === 'hl' ? (c === '[' || c === ']') : (c === '*' && s[i + 1] === '*');
        if (mark) { push(); if (mode === 'hl') on = c === '['; else { on = !on; i++; } continue; }
        if (c === ' ') { push(); nextSp = true; continue; }
        if (!cur) { curOn = on; sp = out.length ? nextSp : false; nextSp = false; }
        cur += c;
    }
    push();
    return out;
}
function snLayout(r, toks, mode, font, bold, size, w) {
    const F = Object.assign({}, font, { size }), B = Object.assign({}, bold || font, { size });
    const pad = mode === 'hl' ? Math.round(size * 0.13) : 0;
    const spW = r.textWidth(' ', F);
    const lines = []; let line = [], x = 0;
    toks.forEach(t => {
        const f = (mode === 'b' && t.on) ? B : F;
        const ww = r.textWidth(t.w, f);
        const prev = line[line.length - 1];
        const runEdge = mode === 'hl' && prev && prev.on !== t.on ? pad : 0;      // a block boundary
        let nx = line.length ? x + (t.sp ? spW : 0) + runEdge : (mode === 'hl' && t.on ? pad : 0);
        if (line.length && t.sp && nx + ww + (mode === 'hl' && t.on ? pad : 0) > w) {
            lines.push(line); line = []; nx = mode === 'hl' && t.on ? pad : 0;
        }
        line.push({ w: t.w, on: t.on, sp: t.sp, x: nx, ww, f });
        x = nx + ww;
    });
    if (line.length) lines.push(line);
    let widest = 0;
    lines.forEach(l => { const e = l[l.length - 1]; widest = Math.max(widest, e.x + e.ww + (mode === 'hl' && e.on ? pad : 0)); });
    return { lines, pad, size, widest };
}
// Draw a laid-out block at (x, y). Highlight blocks go down FIRST (text on a block is never "occluded").
function snDrawRich(r, L, x, y, lh, color, boldColor, hlFill, hlOn, role) {
    const S = L.size, step = S * lh;
    L.lines.forEach((line, li) => {
        const ly = y + li * step;
        // group into runs of the same flag (and font)
        const runs = [];
        line.forEach(t => {
            const last = runs[runs.length - 1];
            if (last && last.on === t.on && last.f === t.f) { last.text += (t.sp ? ' ' : '') + t.w; last.end = t.x + t.ww; }
            else runs.push({ on: t.on, f: t.f, text: t.w, x: t.x, end: t.x + t.ww });
        });
        runs.forEach(rn => {
            if (hlFill && rn.on) r.rect(x + rn.x - L.pad, ly + S * 0.02, rn.end - rn.x + L.pad * 2, S * 1.1, hlFill);
        });
        const draw = () => runs.forEach(rn => r.drawLines([rn.text], rn.f, x + rn.x, ly + (hlFill ? S * 0.07 : 0), 0, { color: rn.on ? (hlFill ? hlOn : boldColor) : color }));
        if (role) r.as(role, draw); else draw();
    });
    return L.lines.length * step;
}
// The largest size (<= max) at which the text fits w (and maxLines, when given).
function snFit(r, text, mode, font, bold, max, min, w, maxLines) {
    const toks = snParse(text, mode);
    let s = Math.max(min, Math.round(max)), L = snLayout(r, toks, mode, font, bold, s, w);
    while (s > min && (L.widest > w || (maxLines && L.lines.length > maxLines))) { s = Math.max(min, s - Math.max(1, Math.round(s * 0.05))); L = snLayout(r, toks, mode, font, bold, s, w); }
    return L;
}
const SN_HEAD = { family: 'Oswald', weight: '700' };
const SN_BODY = { family: 'Roboto', weight: '400' }, SN_BOLD = { family: 'Roboto', weight: '700' };

// ---- the frame: background, top bar, footer --------------------------------------------------------
function snBackground(r, C, glowAt, glowA, dots) {
    const W = r.w, H = r.h;
    r.linearGradient(0, 0, W, H, [[0, C.top], [0.45, C.deep], [1, C.bot]], 'bottom');
    const g = glowAt || { x: W * 1.05, y: H * 1.08 };
    const R = Math.max(W, H) * 0.62;
    r.radialGlow(g.x, g.y, R, snRgba(C.glow, glowA || 0.75), snRgba(C.glow, 0));
    if (dots !== false) {                       // a faint dot grid fading out by 65% of the height (not traced: texture)
        const c = r.ctx, step = 44 * snU(r), lim = H * 0.65;
        c.save();
        for (let y = step / 2; y < lim; y += step) {
            c.fillStyle = 'rgba(255,255,255,' + (0.07 * (1 - y / lim)).toFixed(3) + ')';
            for (let x = step / 2; x < W; x += step) { c.beginPath(); c.arc(x, y, 2.2 * snU(r), 0, Math.PI * 2); c.fill(); }
        }
        c.restore();
    }
}
// The outlined tip number in the bottom-right corner (texture, not copy: drawn untraced).
function snGhost(r, digits) {
    const d = String(digits || '').match(/\d+/); if (!d) return;
    const c = r.ctx, U = snU(r), size = Math.round(700 * U);
    c.save();
    c.font = 'normal 700 ' + size + 'px "Oswald", sans-serif';
    c.textBaseline = 'top';
    c.strokeStyle = 'rgba(255,255,255,0.07)'; c.lineWidth = 3 * U;
    const t = String(parseInt(d[0], 10)), tw = c.measureText(t).width;
    c.strokeText(t, r.w + 30 * U - tw, r.h - size + 190 * U - size * 0.1);
    c.restore();
}
function snTop(r, v, a, C, U, cover) {
    const M = snMargin(r, U), y = pSafeT() + Math.round(70 * U), lh = Math.round(90 * U);
    const lg = a.logoW || a.logoC;
    let logoW = 0;
    if (lg) { logoW = Math.min(lh * (lg.width / lg.height), r.w * 0.42); r.drawContain(lg, M, y, logoW, lh, {}); }
    const fs = Math.round(28 * U), right = r.w - M;
    if (cover) {
        const seg = String(v.seg || v._seg || '').toUpperCase().trim();
        if (seg) {
            const f = { family: 'Oswald', weight: '700', size: fs }, tr = Math.round(fs * 0.18);
            const tw = mpTrack(r, tr, () => r.textWidth(seg, f)), px = Math.round(14 * U), py = Math.round(7 * U);
            const bw = Math.min(tw + px * 2, r.w - M * 2 - logoW - 30 * U), by = y + (lh - fs - py * 2) / 2;
            r.rect(right - bw, by, bw, fs + py * 2, C.hl.fill);
            mpTrack(r, tr, () => r.drawLines([seg], f, right - bw + px, by + py, bw - px * 2, { color: C.hl.on }));
        }
    } else if (v._no) {
        const f1 = { family: 'Oswald', weight: '700', size: fs }, f2 = { family: 'Oswald', weight: '500', size: fs };
        const a1 = String(v._no).padStart(2, '0'), a2 = v._total ? '  /  ' + v._total : '';
        const w2 = a2 ? mpTrack(r, 3, () => r.textWidth(a2, f2)) : 0, w1 = mpTrack(r, 3, () => r.textWidth(a1, f1));
        const ty = y + (lh - fs) / 2;
        mpTrack(r, 3, () => r.drawLines([a1], f1, right - w2 - w1, ty, 0, { color: C.ink }));
        if (a2) mpTrack(r, 3, () => r.drawLines([a2], f2, right - w2, ty, 0, { color: C.muted }));
    }
    return y + lh;
}
// Footer: a label on the left; the red arrow square (optionally with SWIPE) or a second label on the right.
function snFoot(r, C, U, left, opts) {
    opts = opts || {};
    const M = snMargin(r, U), sq = Math.round(74 * U), y = r.h - pSafeB() - Math.round(70 * U) - sq;
    const f = { family: 'Oswald', weight: '500', size: Math.round(26 * U) }, tr = Math.round(3 * U);
    const ty = y + (sq - f.size) / 2;
    const L = String(left || '').toUpperCase();
    let rightW = 0;
    if (opts.rightText) {
        const R = String(opts.rightText).toUpperCase();
        rightW = mpTrack(r, tr, () => r.textWidth(R, f));
        mpTrack(r, tr, () => r.drawLines([R], f, r.w - M - rightW, ty, 0, { color: C.muted }));
    } else if (opts.arrow !== false) {
        r.rect(r.w - M - sq, y, sq, sq, C.hl.fill);
        const ic = Math.round(sq * 0.5);
        r.drawIconPath('M5 12h14M13 6l6 6-6 6', r.w - M - sq + (sq - ic) / 2, y + (sq - ic) / 2, ic, C.hl.on, 2.4);
        rightW = sq;
        if (opts.swipe) {
            const sf = { family: 'Oswald', weight: '700', size: Math.round(26 * U) }, S = String(opts.swipe).toUpperCase();
            const sw = mpTrack(r, tr, () => r.textWidth(S, sf));
            mpTrack(r, tr, () => r.drawLines([S], sf, r.w - M - sq - 18 * U - sw, ty, 0, { color: C.ink }));
            rightW += 18 * U + sw;
        }
    }
    if (L.trim()) mpTrack(r, tr, () => r.drawLines([L], f, M, ty, Math.max(40, r.w - M * 2 - rightW - 30 * U), { color: C.muted }));
    return y;                                                     // the footer's top edge
}

// ---- body blocks: each is fn(x, y, w, k, draw) -> height ------------------------------------------
function snKicker(r, C, U, text) {
    return (x, y, w, k, draw) => {
        const t = String(text || '').toUpperCase().trim(); if (!t) return 0;
        const fs = Math.round(32 * U * k), bw = Math.round(70 * U * k), bh = Math.max(4, Math.round(8 * U * k)), g = Math.round(20 * U * k);
        if (draw) {
            r.rect(x, y + (fs - bh) / 2 + 1, bw, bh, C.hl.fill);
            mpTrack(r, Math.round(fs * 0.22), () => r.drawLines([t], { family: 'Oswald', weight: '500', size: fs }, x + bw + g, y, w - bw - g, { color: C.ink }));
        }
        return fs;
    };
}
function snHeadBlock(r, C, U, text, base, lh) {
    return (x, y, w, k, draw) => {
        const t = String(text || '').toUpperCase(); if (!t.trim()) return 0;
        // measured with the same 0.5px tracking it is drawn with, or a long word slips past the edge
        const L = mpTrack(r, 0.5, () => snFit(r, t, 'hl', SN_HEAD, null, base * U * k, Math.round(18 * U), w));
        if (draw) return mpTrack(r, 0.5, () => snDrawRich(r, L, x, y, lh || 1.3, C.ink, C.ink, C.hl.fill, C.hl.on, 'headline'));
        return L.lines.length * L.size * (lh || 1.3);
    };
}
function snSub(r, C, U, text, size, maxLines) {
    return (x, y, w, k, draw) => {
        if (!String(text || '').trim()) return 0;
        const s0 = Math.round((size || 42) * U * k), toks = snParse(text, 'b');
        let s = s0, L = snLayout(r, toks, 'b', SN_BODY, SN_BOLD, s, w);
        while (L.widest > w && s > s0 * 0.5) { s = Math.round(s * 0.94); L = snLayout(r, toks, 'b', SN_BODY, SN_BOLD, s, w); }   // one unbreakable word
        if (maxLines && L.lines.length > maxLines) L.lines = L.lines.slice(0, maxLines);
        if (draw) snDrawRich(r, L, x, y, 1.42, C.sub, C.ink, null, null, null);
        return L.lines.length * s * 1.42;
    };
}
// Comparison / stat rows: icon tile, label, coloured tag.
function snRows(r, C, U, rows, fsBase) {
    rows = rows.filter(rw => String(rw.label || '').trim());
    return (x, y, w, k, draw) => {
        if (!rows.length) return 0;
        const fs = Math.round((fsBase || 38) * U * k), ic = Math.round(62 * U * k), px = Math.round(34 * U * k), py = Math.round(28 * U * k);
        const tf = { family: 'Oswald', weight: '700', size: Math.round(28 * U * k) }, tpx = Math.round(22 * U * k), tpy = Math.round(8 * U * k);
        const lf = { family: 'Roboto', weight: '500', size: fs }, bord = Math.max(4, Math.round(8 * U * k)), gap = Math.round(20 * U * k);
        let yy = y;
        rows.forEach((rw, i) => {
            const tag = String(rw.tag || '').toUpperCase().trim();
            const tw = tag ? mpTrack(r, 3, () => r.textWidth(tag, tf)) + tpx * 2 : 0;
            const lw = w - bord - px * 2 - ic - Math.round(26 * U * k) * 2 - tw;
            const lines = r.wrap(String(rw.label), lf, Math.max(60, lw)).slice(0, 2);
            const h = Math.max(ic, lines.length * fs * 1.25) + py * 2;
            if (draw) {
                r.rect(x, yy, w, h, C.card);
                r.rect(x, yy, bord, h, C.hl.fill);
                const ix = x + bord + px, iy = yy + (h - ic) / 2;
                r.rect(ix, iy, ic, ic, C.card2);
                const good = rw.good != null ? rw.good : SN_GOOD.test(tag);
                const path = good ? 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M8 12.5l2.6 2.6L16 9.5' : (rw.icon === 'doc' ? 'M7 3h7l4 4v14H7zM14 3v4h4M10 12h5M10 16h5' : 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M9 9l6 6M15 9l-6 6');
                const s2 = Math.round(ic * 0.56);
                r.drawIconPath(path, ix + (ic - s2) / 2, iy + (ic - s2) / 2, s2, good ? C.goodText : C.ink, 2.2);
                const lx = ix + ic + Math.round(26 * U * k);
                r.drawLines(lines, lf, lx, yy + (h - lines.length * fs * 1.25) / 2 + fs * 0.1, lw, { color: C.ink, lineHeight: 1.25 });
                if (tag) {
                    const th = tf.size + tpy * 2, tx = x + w - px - tw, ty2 = yy + (h - th) / 2;
                    const fill = good ? C.good : C.bad;
                    r.rect(tx, ty2, tw, th, fill);
                    mpTrack(r, 3, () => r.drawLines([tag], tf, tx + tpx, ty2 + tpy + 1, tw - tpx, { color: pInk(fill) }));
                }
            }
            yy += h + (i < rows.length - 1 ? gap : 0);
        });
        return yy - y;
    };
}
function snChips(r, C, U, items) {
    items = items.map(t => String(t || '').trim()).filter(Boolean);
    return (x, y, w, k, draw) => {
        if (!items.length) return 0;
        const fs = Math.round(32 * U * k), px = Math.round(26 * U * k), py = Math.round(16 * U * k), bord = Math.max(4, Math.round(8 * U * k));
        const gap = Math.round(16 * U * k), ic = Math.round(fs * 0.8), f = { family: 'Roboto', weight: '500', size: fs };
        const h = fs + py * 2;
        let cx = x, cy = y;
        items.forEach(t => {
            const maxText = w - bord - px * 2 - ic - Math.round(12 * U * k);
            let txt = t; let tw = r.textWidth(txt, f);
            if (tw > maxText) { while (txt.length > 4 && r.textWidth(txt + '…', f) > maxText) txt = txt.slice(0, -1); txt += '…'; tw = r.textWidth(txt, f); }
            const cw = bord + px * 2 + ic + Math.round(12 * U * k) + tw;
            if (cx > x && cx + cw > x + w) { cx = x; cy += h + gap; }
            if (draw) {
                r.rect(cx, cy, cw, h, C.card);
                r.rect(cx, cy, bord, h, C.hl.fill);
                r.drawIconPath('M4 12.5l5 5L20 6.5', cx + bord + px, cy + (h - ic) / 2, ic, C.goodText, 3);
                r.drawLines([txt], f, cx + bord + px + ic + Math.round(12 * U * k), cy + py + fs * 0.04, 0, { color: C.ink });
            }
            cx += cw + gap;
        });
        return cy + h - y;
    };
}
function snBars(r, C, U, v) {
    return (x, y, w, k, draw) => {
        const gap = Math.round(30 * U * k), cw = (w - gap) / 2, bord = Math.max(4, Math.round(8 * U * k));
        const pt = Math.round(28 * U * k), px = Math.round(30 * U * k), lf = { family: 'Oswald', weight: '700', size: Math.round(28 * U * k) };
        const plotH = Math.round(230 * U * k), cf = { family: 'Roboto', weight: '500', size: Math.round(28 * U * k) };
        const charts = [
            { label: v.good || 'Steady', cap: v.goodCap, bars: [0.6, 0.6, 0.6, 0.6, 0.6, 0.6], color: C.good, text: C.goodText, mark: 'M4 12.5l5 5L20 6.5' },
            { label: v.bad || 'Erratic', cap: v.badCap, bars: [0.03, 0.03, 0.03, 0.03, 0.03, 1], color: '#d23a3f', text: C.badText, mark: 'M6 6l12 12M18 6L6 18' }
        ];
        const capLines = charts.map(c => r.wrap(String(c.cap || ''), cf, cw - px * 2).slice(0, 2));
        const capH = Math.max(1, ...capLines.map(l => l.length)) * cf.size * 1.3;
        const h = bord + pt + lf.size + Math.round(22 * U * k) + plotH + Math.round(18 * U * k) + capH + Math.round(26 * U * k);
        if (draw) charts.forEach((c, i) => {
            const cx = x + i * (cw + gap);
            r.rect(cx, y, cw, h, C.card);
            r.rect(cx, y, cw, bord, C.hl.fill);
            const ly = y + bord + pt, lab = String(c.label).toUpperCase();
            const lw = mpTrack(r, 4, () => r.textWidth(lab, lf));
            mpTrack(r, 4, () => r.drawLines([lab], lf, cx + px, ly, cw - px * 2 - lf.size, { color: c.text }));
            r.drawIconPath(c.mark, cx + px + Math.min(lw, cw - px * 2 - lf.size * 1.6) + lf.size * 0.4, ly + lf.size * 0.12, Math.round(lf.size * 0.8), c.text, 2.6);
            const py0 = ly + lf.size + Math.round(22 * U * k), bg = Math.round(12 * U * k), n = c.bars.length;
            const bw = (cw - px * 2 - bg * (n - 1)) / n;
            c.bars.forEach((b, j) => { const bh = Math.max(3, plotH * b); r.rect(cx + px + j * (bw + bg), py0 + plotH - bh, bw, bh, c.color); });
            if (capLines[i].length) r.drawLines(capLines[i], cf, cx + px, py0 + plotH + Math.round(18 * U * k), cw - px * 2, { color: C.ink, lineHeight: 1.3 });
        });
        return h;
    };
}
function snFlow(r, C, U, nodes) {
    nodes = nodes.map(n => String(n || '').split('|').map(s => s.trim())).filter(n => n[0]);
    return (x, y, w, k, draw) => {
        if (!nodes.length) return 0;
        const aw = Math.round(46 * U * k), gap = Math.round(18 * U * k), n = nodes.length;
        const nw = (w - (n - 1) * (aw + gap * 2)) / n, bord = Math.max(4, Math.round(8 * U * k)), py = Math.round(30 * U * k), px = Math.round(12 * U * k);
        const tf = { family: 'Oswald', weight: '700', size: Math.round(36 * U * k) }, sf = { family: 'Roboto', weight: '400', size: Math.round(25 * U * k) };
        const lay = nodes.map(nd => {
            const fs = mpWordCapSized(r, nd[0].toUpperCase(), tf, nw - px * 2);
            const f = Object.assign({}, tf, { size: fs });
            // wrap WITH the 1px tracking the title is drawn with, or drawLines re-wraps into an extra line
            return { f, t: mpTrack(r, 1, () => r.wrap(nd[0].toUpperCase(), f, nw - px * 2)).slice(0, 3), s: nd[1] ? r.wrap(nd[1], sf, nw - px * 2).slice(0, 2) : [] };
        });
        const inner = Math.max(...lay.map(l => l.t.length * l.f.size * 1.2 + (l.s.length ? Math.round(8 * U * k) + l.s.length * sf.size * 1.3 : 0)));
        const h = bord + py * 2 + inner;
        if (draw) lay.forEach((l, i) => {
            const nx = x + i * (nw + aw + gap * 2);
            r.rect(nx, y, nw, h, C.card);
            r.rect(nx, y, nw, bord, C.hl.fill);
            const ih = l.t.length * l.f.size * 1.2 + (l.s.length ? Math.round(8 * U * k) + l.s.length * sf.size * 1.3 : 0);
            let ty = y + bord + py + (inner - ih) / 2;
            mpTrack(r, 1, () => r.drawLines(l.t, l.f, nx + px, ty, nw - px * 2, { color: C.ink, align: 'center', lineHeight: 1.2 }));
            ty += l.t.length * l.f.size * 1.2 + Math.round(8 * U * k);
            if (l.s.length) r.drawLines(l.s, sf, nx + px, ty, nw - px * 2, { color: C.sub, align: 'center', lineHeight: 1.3 });
            if (i < n - 1) r.drawIconPath('M4 12h16M14 6l6 6-6 6', nx + nw + gap, y + h / 2 - aw / 2, aw, C.ink, 2);
        });
        return h;
    };
}
// The largest size (<= font.size) at which the longest word fits w.
function mpWordCapSized(r, text, font, w) {
    const words = String(text || '').split(/\s+/).filter(Boolean); if (!words.length) return font.size;
    const widest = Math.max(...words.map(t => mpTrack(r, 1, () => r.textWidth(t, Object.assign({}, font, { size: 100 })))));
    return Math.max(12, Math.min(font.size, Math.floor(100 * w * 0.96 / widest)));
}
function snBig(r, C, U, big, note) {
    return (x, y, w, k, draw) => {
        const t = String(big || '').trim(); if (!t) return 0;
        const pxB = Math.round(24 * U * k), nf = { family: 'Roboto', weight: '500', size: Math.round(34 * U * k) };
        let bs = Math.round(230 * U * k);
        const maxBW = w * 0.62;
        const bf = s => ({ family: 'Oswald', weight: '700', size: s });
        while (bs > 40 && r.textWidth(t, bf(bs)) + pxB * 2 > maxBW) bs -= 4;
        const bw = r.textWidth(t, bf(bs)) + pxB * 2, bh = Math.round(bs * 1.04), gap = Math.round(30 * U * k);
        // The note sits beside the block when there is room for it, else under it: a long figure
        // ("R1.2 billion") must never push the note off the canvas.
        const beside = w - bw - gap >= Math.round(260 * U * k);
        const nw = beside ? w - bw - gap : w;
        const nl = String(note || '').split('|').map(s => s.trim()).filter(Boolean).reduce((a, s) => a.concat(r.wrap(s, nf, nw)), []).slice(0, 4);
        const nh = nl.length * nf.size * 1.3;
        if (draw) {
            r.rect(x, y, bw, bh, C.hl.fill);
            r.as('headline', () => r.drawLines([t], bf(bs), x + pxB, y + bs * 0.02, 0, { color: C.hl.on, lineHeight: 1 }));
            if (nl.length) {
                if (beside) r.drawLines(nl, nf, x + bw + gap, y + bh - nh - Math.round(18 * U * k), nw, { color: C.sub, lineHeight: 1.3 });
                else r.drawLines(nl, nf, x, y + bh + Math.round(20 * U * k), nw, { color: C.sub, lineHeight: 1.3 });
            }
        }
        return beside || !nl.length ? bh : bh + Math.round(20 * U * k) + nh;
    };
}
function snWho(r, C, U, name, role, base) {
    return (x, y, w, k, draw) => {
        const n = String(name || '').toUpperCase().trim(), ro = String(role || '').trim();
        if (!n && !ro) return 0;
        const bord = Math.max(4, Math.round(9 * U * k)), pl = Math.round(24 * U * k), iw = w - bord - pl;
        const nf0 = { family: 'Oswald', weight: '700', size: Math.round((base || 52) * U * k) };
        const nf = Object.assign({}, nf0, { size: mpWordCapSized(r, n, nf0, iw) });
        const nl = n ? r.wrap(n, nf, iw).slice(0, 2) : [];
        const rf = { family: 'Roboto', weight: '400', size: Math.round(30 * U * k) };
        const rl = ro ? r.wrap(ro, rf, iw).slice(0, 2) : [];
        const h = nl.length * nf.size * 1.15 + (rl.length ? Math.round(6 * U * k) + rl.length * rf.size * 1.3 : 0);
        if (draw) {
            r.rect(x, y, bord, h, C.hl.fill);
            if (nl.length) mpTrack(r, 1, () => r.drawLines(nl, nf, x + bord + pl, y, iw, { color: C.ink, lineHeight: 1.15 }));
            if (rl.length) r.drawLines(rl, rf, x + bord + pl, y + nl.length * nf.size * 1.15 + Math.round(6 * U * k), iw, { color: C.sub, lineHeight: 1.3 });
        }
        return h;
    };
}
// Lay out a stack of blocks in [top, bottom], vertically centred, at the largest scale that fits.
function snStack(r, blocks, x, top, bottom, w) {
    const kMax = PG && PG.story ? 1.14 : 1, avail = bottom - top;
    let k = kMax, hs = null, tot = 0;
    for (; k >= 0.42; k -= 0.03) {
        hs = blocks.map(b => b.fn(x, 0, w, k, false));
        tot = hs.reduce((s, h, i) => s + h + (h && i < blocks.length - 1 ? b2gap(blocks, i, hs, k) : 0), 0);
        if (tot <= avail) break;
    }
    if (k < 0.42) k = 0.42;
    let y = top + Math.max(0, (avail - tot) / 2);
    blocks.forEach((b, i) => {
        const h = b.fn(x, y, w, k, true);
        y += h + (h && i < blocks.length - 1 ? b2gap(blocks, i, hs, k) : 0);
    });
    function b2gap(bl, i, hs2, kk) { return Math.round((bl[i + 1] && bl[i + 1].gap != null ? bl[i + 1].gap : 40) * snU(r) * kk); }
}
// One shared body frame for every tip-style slide.
function snTipFrame(r, v, a, blocks, opts) {
    opts = opts || {};
    const C = snPal(), U = snU(r), M = snMargin(r, U);
    snBackground(r, C, opts.glowAt, opts.glowA, true);
    snGhost(r, opts.ghost);
    const topB = snTop(r, v, a, C, U, false);
    const footY = snFoot(r, C, U, opts.footLeft != null ? opts.footLeft : (v._seg || 'Stage Notes'), opts.foot || {});
    snStack(r, blocks, M, topB + Math.round(90 * U), footY - Math.round(46 * U), r.w - M * 2);
}

// ---- the slide types --------------------------------------------------------------------------------
FRESH['stagenotes.b'] = /* tip */ function (r, v, a) {
    const C = snPal(), U = snU(r);
    snTipFrame(r, v, a, [
        { fn: snKicker(r, C, U, v.kicker) },
        { fn: snHeadBlock(r, C, U, v.head, 104), gap: 34 },
        { fn: snSub(r, C, U, v.sub, 42, 6), gap: 44 }
    ], { ghost: v.kicker });
};
FRESH['stagenotes.c'] = /* compare */ function (r, v, a) {
    const C = snPal(), U = snU(r);
    snTipFrame(r, v, a, [
        { fn: snKicker(r, C, U, v.kicker) },
        { fn: snHeadBlock(r, C, U, v.head, 104), gap: 34 },
        { fn: snRows(r, C, U, [{ label: v.r1, tag: v.t1, good: false }, { label: v.r2, tag: v.t2, good: true }]), gap: 56 },
        { fn: snSub(r, C, U, v.sub, 42, 3), gap: 34 }
    ], { ghost: v.kicker });
};
FRESH['stagenotes.d'] = /* chips */ function (r, v, a) {
    const C = snPal(), U = snU(r);
    snTipFrame(r, v, a, [
        { fn: snKicker(r, C, U, v.kicker) },
        { fn: snHeadBlock(r, C, U, v.head, 104), gap: 34 },
        { fn: snSub(r, C, U, v.sub, 42, 3), gap: 44 },
        { fn: snChips(r, C, U, String(v.chips || '').split('|')), gap: 36 }
    ], { ghost: v.kicker });
};
FRESH['stagenotes.e'] = /* bars */ function (r, v, a) {
    const C = snPal(), U = snU(r);
    snTipFrame(r, v, a, [
        { fn: snKicker(r, C, U, v.kicker) },
        { fn: snHeadBlock(r, C, U, v.head, 104), gap: 34 },
        { fn: snBars(r, C, U, v), gap: 56 },
        { fn: snSub(r, C, U, v.sub, 42, 3), gap: 34 }
    ], { ghost: v.kicker });
};
FRESH['stagenotes.f'] = /* flow */ function (r, v, a) {
    const C = snPal(), U = snU(r);
    snTipFrame(r, v, a, [
        { fn: snKicker(r, C, U, v.kicker) },
        { fn: snHeadBlock(r, C, U, v.head, 104), gap: 34 },
        { fn: snFlow(r, C, U, [v.n1, v.n2, v.n3]), gap: 56 },
        { fn: snSub(r, C, U, v.sub, 42, 3), gap: 40 }
    ], { ghost: v.kicker });
};
FRESH['stagenotes.g'] = /* bigstat */ function (r, v, a) {
    const C = snPal(), U = snU(r);
    snTipFrame(r, v, a, [
        { fn: snKicker(r, C, U, v.kicker) },
        { fn: snHeadBlock(r, C, U, v.head, 104), gap: 34 },
        { fn: snSub(r, C, U, v.sub, 42, 3), gap: 44 },
        { fn: snBig(r, C, U, v.big, v.note), gap: 40 }
    ], { ghost: v.kicker });
};
FRESH['stagenotes.h'] = /* statrow */ function (r, v, a) {
    const C = snPal(), U = snU(r);
    snTipFrame(r, v, a, [
        { fn: snKicker(r, C, U, v.kicker) },
        { fn: snHeadBlock(r, C, U, v.head, 104), gap: 34 },
        { fn: snSub(r, C, U, v.sub, 42, 4), gap: 44 },
        { fn: snRows(r, C, U, [{ label: v.stat, tag: v.flag, icon: 'doc' }], 34), gap: 50 }
    ], { ghost: v.kicker });
};
FRESH['stagenotes.i'] = /* quote */ function (r, v, a) {
    const C = snPal(), U = snU(r);
    const qm = (x, y, w, k, draw) => {
        const s = Math.round(320 * U * k), h = Math.round(150 * U * k);
        if (draw) r.drawLines(['“'], { family: 'Oswald', weight: '700', size: s }, x - s * 0.04, y - s * 0.06, 0, { color: C.hl.text, lineHeight: 0.8 });
        return h;
    };
    snTipFrame(r, v, a, [
        { fn: qm },
        { fn: snHeadBlock(r, C, U, v.quote, 94, 1.15), gap: 10 },
        { fn: snWho(r, C, U, v.name, v.role, 46), gap: 56 }
    ], { footLeft: v.foot || 'SME South Africa', glowAt: { x: r.w, y: r.h }, glowA: 0.85 });
};
FRESH['stagenotes.j'] = /* closer */ function (r, v, a) {
    const C = snPal(), U = snU(r);
    snTipFrame(r, v, a, [
        { fn: snKicker(r, C, U, v.kicker) },
        { fn: snHeadBlock(r, C, U, v.head, 112), gap: 34 },
        { fn: snSub(r, C, U, v.sub, 40, 3), gap: 44 }
    ], { footLeft: v.tag || '', foot: { rightText: v.url || '' }, glowAt: { x: -r.w * 0.05, y: r.h * 1.08 }, glowA: 0.8 });
};
// The cover: the speaker's photo graded into the brand (grayscale, contrast, navy/red tint, fade), the
// name label, the headline, SWIPE. With no photo it becomes a type-only cover with a bigger headline.
FRESH['stagenotes.a'] = /* cover */ function (r, v, a) {
    const C = snPal(), U = snU(r), M = snMargin(r, U), W = r.w, H = r.h, wide = W > H * 1.2;
    const img = a.featured || null;
    snBackground(r, C, null, 0.75, !img);
    // photo first (under the top bar), its region decided by the copy below it
    const colX = M, colW = wide ? Math.round(W * 0.56) - M : W - M * 2;
    const footY0 = H - pSafeB() - Math.round(70 * U) - Math.round(74 * U);
    const head = String(v.head || '').toUpperCase();
    const whoFn = snWho(r, C, U, v.name, v.role, 46);
    const topLimit = pSafeT() + Math.round(70 * U) + Math.round(90 * U) + Math.round(50 * U);
    const pickHead = (k) => snFit(r, head, 'hl', SN_HEAD, null, (img || wide ? 110 : 136) * U * k, Math.round(28 * U), colW - Math.round(8 * U));
    let k = PG && PG.story ? 1.12 : 1, L, whoH, headH, headY, whoY;
    const boxPadY = Math.round(14 * U), boxPadX = Math.round(24 * U);
    for (; k >= 0.42; k -= 0.03) {
        L = pickHead(k);
        headH = L.lines.length * L.size * 1.12;
        whoH = whoFn(0, 0, colW - boxPadX * 2, Math.min(1, k), false);
        headY = footY0 - Math.round(100 * U * Math.min(1, k)) - headH;
        whoY = headY - Math.round(40 * U * Math.min(1, k)) - whoH - boxPadY * 2;
        if (whoY >= topLimit) break;
    }
    if (img) {
        const PH = wide ? H : Math.min(H * 0.74, whoY + whoH + boxPadY * 2 + Math.round(120 * U));
        const PX = wide ? Math.round(W * 0.46) : 0, PW = W - PX;
        const c = r.ctx, z = 1.22;                // a slight zoom, like the approved crop: less stage, more speaker
        c.save(); c.beginPath(); c.rect(PX, 0, PW, PH); c.clip();
        c.filter = 'grayscale(1) contrast(1.12) brightness(1.3)';
        r.drawCover(img, PX - PW * (z - 1) / 2, -PH * (z - 1) * 0.3, PW * z, PH * z, 0.5, 0.25);
        c.restore();
        // the background colour at a given height (the ramp snBackground paints), so fades end seamlessly
        const rampAt = (y) => { const t = Math.max(0, Math.min(1, y / H)); return t < 0.45 ? mpMix(C.top, C.deep, t / 0.45) : mpMix(C.deep, C.bot, (t - 0.45) / 0.55); };
        r.linearGradient(PX, 0, PW, PH, [[0, snRgba(C.deep, 0.45)], [0.45, snRgba(C.deep, 0.25)], [1, snRgba(C.glow, 0.35)]], 'bottom');
        r.linearGradient(PX, 0, PW, Math.round(PH * 0.24), [[0, snRgba(rampAt(0), 0.92)], [1, snRgba(rampAt(0), 0)]], 'bottom');   // tame a bright stage top
        if (wide) r.linearGradient(PX, 0, Math.round(PW * 0.55), H, [[0, snRgba(C.deep, 1)], [1, snRgba(C.deep, 0)]], 'right');
        else r.linearGradient(0, PH * 0.47, W, PH * 0.53 + 2, [[0, snRgba(rampAt(PH), 0)], [0.7, snRgba(rampAt(PH), 0.9)], [1, rampAt(PH)]], 'bottom');
    }
    snTop(r, v, a, C, U, true);
    snFoot(r, C, U, v.foot || 'SME South Africa', { swipe: v.swipe || 'Swipe' });
    // the name label: a dark plate so it reads on any photo
    if (whoH) {
        // hug the text: the plate is as wide as the longer of name and role (+ padding), never the column
        const kk = Math.min(1, k), nf = { family: 'Oswald', weight: '700', size: Math.round(46 * U * kk) }, rf = { family: 'Roboto', weight: '400', size: Math.round(30 * U * kk) };
        const bord = Math.max(4, Math.round(9 * U * kk)), pl = Math.round(24 * U * kk);
        const tw = Math.max(mpTrack(r, 1, () => r.textWidth(String(v.name || '').toUpperCase(), nf)), r.textWidth(String(v.role || ''), rf));
        const pw = Math.min(colW, tw + bord + pl + boxPadX + 4);
        r.rect(colX, whoY, pw, whoH + boxPadY * 2, mpMix(C.bot, '#000000', 0.1));
        whoFn(colX, whoY + boxPadY, pw - boxPadX + 4, kk, true);
    }
    mpTrack(r, 0, () => snDrawRich(r, L, colX, headY, 1.12, C.ink, C.ink, C.hl.fill, C.hl.on, 'headline'));
};

// ============ G. MESSAGE HANDLER ============
// ============ PREMIUM CONTENT-TYPE RENDERER (canvas engine; 1080x1080) ============
// Renders the same designs shown in the preview, natively on canvas → clean PNG export (no taint).
// gold: the Brand Kit's optional HIGHLIGHT (Serv's #f6ad55). null for every brand without one, and
// only the marketplace designs read it, so SME and every other brand render exactly as before.
const PC = { navy:'#0a2c3d', navy2:'#061f2b', red:'#9c1c1f', off:'#fcf7f8', ink:'#0f172a', slate:'#475569', line:'#e2e8f0', paper:'#ffffff', cbd:'#cbd5e1', f8:'#f8fafc', white:'#ffffff', gold:null };
// ---- Brand-safe contrast ----------------------------------------------------------------
// PC's colours come from the ACTIVE Brand Kit, so "navy" may not be dark and "paper" may not be
// light. Never assume: derive readable text from the real background luminance (WCAG relative
// luminance + contrast ratio). One brand with a light secondary was enough to prove the point —
// it rendered white text on a near-white panel.
function pLum(hex) {
    const h = String(hex || '').replace('#', '').trim();
    if (h.length !== 6) return 0;
    const n = parseInt(h, 16);
    if (!isFinite(n)) return 0;
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
function pContrast(a, b) {
    const la = pLum(a), lb = pLum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
function pIsLight(hex) { return pLum(hex) > 0.42; }
function pRgba(hex, alpha) {
    const h = String(hex || '').replace('#', '').trim();
    if (h.length !== 6) return 'rgba(0,0,0,' + alpha + ')';
    const n = parseInt(h, 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
}
function pInk(bg) { return pIsLight(bg) ? PC.ink : PC.white; }           // body/heading on bg
function pSubInk(bg) { return pIsLight(bg) ? PC.slate : PC.cbd; }        // secondary text on bg
function pOn(bg, whenDark, whenLight) { return pIsLight(bg) ? whenLight : whenDark; }
function pShade(hex, ratio) {
    const h = String(hex || '').replace('#', '');
    if (h.length !== 6) return hex;
    const n = parseInt(h, 16);
    let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    const f = v => Math.max(0, Math.min(255, Math.round(ratio < 0 ? v * (1 + ratio) : v + (255 - v) * ratio)));
    return '#' + [f(r), f(g), f(b)].map(v => v.toString(16).padStart(2, '0')).join('');
}

// ---- Premium geometry (dimension-awareness) ---------------------------------------------
// Every premium design is AUTHORED at 1080x1080. When the canvas is taller (portrait 1080x1350)
// the old code rendered the square and letterboxed it with stretched edge rows — which read as a
// floating box with flat dead bands, and still carried the square's own slack between the copy
// and the bottom-pinned CTA. Instead we now render NATIVELY at W x H and scale the VERTICAL
// rhythm (pads, gaps, block heights, type ceilings) by k = H/W. Horizontal metrics and text
// wrapping are untouched, so nothing re-wraps unexpectedly — the design just breathes into the
// extra height. At square (k = 1) every value is identical to before, so square is a no-op.
let PG = null;
function pGeom(W, H) {
    // STORY SAFE ZONES. A 9:16 canvas is not a blank canvas — Instagram and Facebook paint their
    // own UI over the top and bottom of it. The profile row and progress bars own roughly the top
    // 190px of 1920, and the reply bar plus "Send message" field own the bottom 260px, opaquely.
    // Everything Volt draws is deliberate, so nothing it draws should land under that chrome: the
    // first funding story rendered its CTA button at y=1820, entirely behind the reply bar.
    // These insets are reserved at the top and bottom of every 9:16 design and at no other size.
    const story = (H / W) >= 1.7;
    const safeTop = story ? Math.round(H * 0.099) : 0;   // ~190px of 1920
    const safeBot = story ? Math.round(H * 0.135) : 0;   // ~260px of 1920
    // The rhythm is measured against the space a design may actually USE, not the raw canvas.
    // 1.32 was the ceiling when portrait (1.25) was the tallest canvas; deriving k from H alone
    // then gave every story a top-down flow budgeted for 1920px of room while its CTA was pinned
    // 260px higher, and the two met in the middle — the bullets ended up under the button. Story
    // lays out on a 1080x1470 stage, so k lands at 1.36, close to portrait.
    const k = Math.max(0.9, Math.min(1.85, (H - safeTop - safeBot) / W));
    PG = {
        k: k,
        safeTop: safeTop,
        safeBot: safeBot,
        story: story,
        pad:  Math.round(82  * Math.min(1.20, k)),   // frame padding
        btn:  Math.round(112 * Math.min(1.14, k)),   // pButton height
        pill: Math.round(64  * Math.min(1.10, k)),   // pPill height
        bul:  Math.round(58  * Math.min(1.10, k)),   // pBullet box
        v: n => Math.round(n * k),                       // vertical gap / block height
        t: n => Math.round(n * (1 + (k - 1) * 0.55))     // type ceiling — grows, but gently
    };
    return PG;
}
function pV(n) { return PG ? PG.v(n) : Math.round(n); }
function pT(n) { return PG ? PG.t(n) : Math.round(n); }
function pPad()  { return PG ? PG.pad  : 82; }
// Reserved chrome. Both are 0 at every size except 9:16, so adding them to an anchor is a no-op
// for landscape/square/portrait and the only correct answer for a story.
function pSafeT() { return PG ? PG.safeTop : 0; }
function pSafeB() { return PG ? PG.safeBot : 0; }
// The y a design's first element may occupy. pLogo already uses it; anything else pinned to the
// top of the frame (the podcast masthead) has to use it too or it renders under the profile row.
function pTop()   { return pPad() + pSafeT(); }
function pBtnH() { return PG ? PG.btn  : 112; }

function pPill(r, x, y, text, bg, fg) {
    const h = PG ? PG.pill : 64;
    const fs = Math.round(30 * (h / 64));
    const f = { family: 'Oswald', weight: '700', size: fs };
    const t = String(text || '').toUpperCase(), padX = 34;
    const w = r.textWidth(t, f) + padX * 2;
    r.fillRoundRect(x, y, w, h, h / 2, bg);
    r.drawLines([t], f, x + padX, y + (h - fs) / 2, w, { color: fg });
    return h;
}
function pButton(r, x, y, w, text, bg, fg) {
    const h = pBtnH(), fs = Math.round(40 * Math.min(1.1, h / 112));
    const f = { family: 'Oswald', weight: '700', size: fs };
    r.fillRoundRect(x, y, w, h, 22, bg);
    r.drawLines([String(text || '').toUpperCase()], f, x, y + (h - fs) / 2, w, { color: fg, align: 'center' });
    return h;
}
// A LIST THAT KNOWS WHEN TO STOP. Items are drawn only while they fit above `limitY`; the rest
// are dropped rather than stacked under the CTA. Long copy at a square dimension is where this
// bites — the same three bullets that fit a portrait card run into the button on a 1080x1080.
function pBullets(r, x, y, items, boxColor, txtColor, limitY, gap) {
    const s = PG ? PG.bul : 58;
    let drawn = 0;
    for (const it of items) {
        if (!it) continue;
        if (limitY && y + s > limitY) break;      // no room left: stop, do not overlap the button
        y += pBullet(r, x, y, String(it), boxColor, txtColor) + (gap == null ? pV(18) : gap);
        drawn++;
    }
    return { y, drawn };
}
// pBullet's height WITHOUT drawing it — so a layout can measure its whole stack before committing.
function pBulletH(r, x, text) {
    const s = PG ? PG.bul : 58, fs = Math.round(40 * Math.min(1.08, s / 58));
    const lines = r.wrap(String(text || ''), { family: 'Roboto', weight: '400', size: fs }, r.w - x - s - 28 - pPad());
    return Math.max(s, lines.length * fs * 1.3);
}
function pBullet(r, x, y, text, boxColor, txtColor) {
    const s = PG ? PG.bul : 58, fs = Math.round(40 * Math.min(1.08, s / 58));
    r.fillRoundRect(x, y, s, s, 16, boxColor);
    r.drawLines(['✓'], { family: 'Oswald', weight: '900', size: Math.round(s * 0.586) }, x, y + s * 0.2, s, { color: '#fff', align: 'center' });
    // WRAP. drawLines takes lines that are ALREADY broken — its width argument only aligns them —
    // so handing it one long string ran the label off the right edge of the canvas. Short test
    // copy ("First supporting point") never reached the edge, which is why every family shipped
    // with this and nothing flagged it until a real webinar takeaway was long enough to fall off.
    const font = { family: 'Roboto', weight: '400', size: fs };
    const boxW = r.w - x - s - 28 - pPad();
    const lines = r.wrap(String(text || ''), font, boxW);
    const th = lines.length * fs * 1.3;
    r.drawLines(lines, font, x + s + 28, y + Math.max(0, (s - th) / 2), boxW, { color: txtColor, lineHeight: 1.3 });
    return Math.max(s, th);
}
function drawPremium(r, type, dir, v, assets) {
    r.ctx.textBaseline = 'top';
    v = v || {}; assets = assets || {};
    pGeom(r.w, r.h);                                  // set the vertical rhythm for this canvas
    if (FRESH[type + '.' + dir]) return FRESH[type + '.' + dir](r, v, assets);   // the December 2026 designs (section F3)
    if (self.R26_DRAW && self.R26_DRAW(r, type, dir, v, assets)) return;   // gated 2026 families (installR26)
    if (type === 'funding')   return drawFunding(r, dir, v, assets);
    if (type === 'solutions') return drawSolutions(r, dir, v, assets);
    if (type === 'newsletter') return drawNewsletter(r, dir, v, assets);
    if (type === 'resources') return drawResources(r, dir, v, assets);
    if (type === 'providers') return drawProviders(r, dir, v, assets);
    if (type === 'findpros')  return drawFindPros(r, dir, v, assets);
    if (type === 'podcast')   return drawPodcast(r, dir, v, assets);
    if (type === 'merch')     return drawMerch(r, dir, v, assets);
    if (type === 'feature')   return drawFeature(r, dir, v, assets);
    if (type === 'roundup')   return drawRoundup(r, dir, v, assets);
    if (type === 'founder')   return drawFounder(r, dir, v, assets);
    if (type === 'contributor') return drawContributor(r, dir, v, assets);
    if (type === 'hub')       return drawHub(r, dir, v, assets);
    if (type === 'glossary')  return drawGlossary(r, dir, v, assets);
    if (type === 'webinar')   return drawWebinar(r, dir, v, assets);
    r.fillBg(PC.navy); // safety fallback
}

// ===================== PREMIUM CAROUSEL BOOKENDS =====================
// A carousel is a family's own existing directions, rendered in sequence through drawPremium
// unchanged, wrapped in two slides that don't exist anywhere else: a hook (stop the scroll, say
// what section this is) and a CTA (one clear ask, once, at the end). Deliberately NOT per-family
// authored copy — the entire point of this feature is reusing content already written and
// render-checked. Only the wrapper is new.
function drawCarouselHook(r, label, v, assets, premType) {
    v = v || {}; assets = assets || {};
    pGeom(r.w, r.h);
    const W = r.w, H = r.h, pad = pPad();
    r.fillBg(PC.navy);
    pLogoC(r, assets, PC.navy);
    // A pill, not plain coloured text: brand red on navy is well under the 3:1 minimum for text,
    // but comfortably clears it as a solid block behind white — the same trick the funding pill uses.
    const s = pSolid(PC.navy, PC.red);
    pPill(r, pad, pTop(), label || '', s.fill, pInk(s.fill));
    const headSize = pT(84);
    const headFont = { family: 'Oswald', weight: '900', size: headSize };
    const lines = r.wrap(String(v.head || label || 'SWIPE THROUGH').toUpperCase(), headFont, W - pad * 2);
    const totalH = lines.length * headSize * 1.06;
    r.drawLines(lines, headFont, pad, Math.round((H - totalH) / 2), W - pad * 2, { color: '#fff', lineHeight: 1.06 });
    r.drawLines(['SWIPE →'], { family: 'Oswald', weight: '700', size: pT(28) }, pad, H - pSafeB() - pT(70), W - pad * 2, { color: PC.f8 });
}
function drawCarouselCTA(r, label, v, assets, premType) {
    v = v || {}; assets = assets || {};
    pGeom(r.w, r.h);
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2;
    r.fillBg(PC.navy);
    pLogoC(r, assets, PC.navy);
    const y0 = Math.round(H * 0.24);
    const s = pSolid(PC.navy, PC.red);
    { const t = String(label || '').toUpperCase(), f = { family: 'Oswald', weight: '700', size: pT(28) }, w = r.textWidth(t, f) + 68, h = pT(60);
      r.fillRoundRect((W - w) / 2, y0, w, h, h / 2, s.fill); r.drawLines([t], f, (W - w) / 2, y0 + (h - f.size) / 2, w, { color: pInk(s.fill), align: 'center' }); }
    const headFont = { family: 'Oswald', weight: '900', size: pT(60) };
    const lines = r.wrap(String(v.head || 'WANT MORE?').toUpperCase(), headFont, iW);
    r.drawLines(lines, headFont, pad, y0 + pT(96), iW, { color: '#fff', align: 'center', lineHeight: 1.1 });
    const btnY = H - pSafeB() - pBtnH();
    r.drawLines([String(v.url || 'smesouthafrica.co.za')], { family: 'Roboto', weight: '400', size: pT(26) }, pad, btnY - pT(44), iW, { color: PC.f8, align: 'center' });
    pButton(r, pad, btnY, iW, v.cta || 'Learn more', PC.red, pInk(PC.red));
}

// ===================== SME HUB · GLOSSARY · WEBINARS =====================
// Three sections of the site that had no way to be posted about. Each family is built around what
// that section actually DOES, not around a generic "promote a page" layout:
//
//   hub       the Hub sells MEMBERSHIP, and its own gating is the argument — the site literally
//             shows guests a locked panel. That tension is the post.
//   glossary  a definition is the most shareable unit SME South Africa publishes: one term, plain
//             English, saveable. It wants to look like a dictionary card, not an advert.
//   webinar   a session sells on WHEN and WHO. A date with no time is not a registration prompt,
//             so every direction carries the full when, the format, and one clear action.

// ---- SME HUB -----------------------------------------------------------------------------------
function drawHub(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();

    if (dir === 'b') {
        // THE LOCK. The Hub's own paywall, drawn honestly: the thing you cannot see is the offer.
        // Blurring a headline is a cliché; naming what sits behind it is an argument.
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'b');
        r.radialGlow(W, 0, 520, 'rgba(156,28,31,0.26)', 'rgba(156,28,31,0)');
        const acc = pSolid(PC.navy, PC.red, PC.paper);
        let y = pLogo(r, a, PC.navy);
        y += pPill(r, pad, y, v.pill || 'Members only', acc.fill, acc.on) + pV(30);
        const fit = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(240), 1.06, { max: pT(80), min: 40 });
        r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, pad, y, iW, { color: pInk(PC.navy), lineHeight: 1.06 });
        y += fit.totalH + pV(26);
        // The locked list. Ticks would say "you have these"; locks say "you do not, yet".
        [v.i1, v.i2, v.i3, v.i4].forEach(function (it) {
            if (!it) return;
            const s = PG ? PG.bul : 58;
            r.fillRoundRect(pad, y, s, s, 16, 'rgba(255,255,255,0.10)');
            r.drawLines(['🔒'], { family: 'Roboto', weight: '700', size: Math.round(s * 0.46) }, pad, y + s * 0.24, s, { color: acc.text, align: 'center' });
            r.drawLines([String(it)], { family: 'Roboto', weight: '500', size: 36 }, pad + s + 28, y + (s - 36) / 2, iW - s - 28, { color: PC.cbd });
            y += s + pV(20);
        });
        pFootAt(r, btnY - pV(34), v.url || '', v.count || '', false, acc.text);
        pButton(r, pad, btnY, iW, v.cta || 'Join the community →', acc.fill, acc.on);
        return;
    }

    if (dir === 'c') {
        // SOCIAL PROOF. One number, and the sentence that makes it mean something.
        r.fillBg(PC.paper);
        const acc = pSolid(PC.paper, PC.red, PC.navy);
        r.rect(0, 0, W, 22, acc.fill);
        let y = pLogo(r, a, PC.paper) + pV(14);
        r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 32 }, pad, y, iW, { color: acc.text });
        y += pV(50);
        const bigFit = r.fitFontSize(String(v.big || ''), { family: 'Oswald', weight: '900' }, iW, pV(200), 1, { max: pT(170), min: 60 });
        r.drawLines(bigFit.lines, { family: 'Oswald', weight: '900', size: bigFit.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1 });
        y += bigFit.totalH + pV(12);
        r.drawLines([String(v.bigLabel || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 34 }, pad, y, iW, { color: acc.text });
        y += pV(56);
        const sub = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 38 }, iW);
        r.drawLines(sub, { family: 'Roboto', weight: '400', size: 38 }, pad, y, iW, { color: PC.slate, lineHeight: 1.4 });
        y += sub.length * 38 * 1.4 + pV(26);
        pBullets(r, pad, y, [v.i1, v.i2, v.i3], acc.fill, pInk(PC.paper), btnY - pV(40));
        { const c2 = pSolid(PC.paper, PC.navy, PC.red); pButton(r, pad, btnY, iW, v.cta || 'Join free →', c2.fill, c2.on); }
        pFootAt(r, btnY - pV(30), v.url || '', '', true, acc.text);
        return;
    }

    // A: THE MEMBERSHIP CARD. What you get, in the order a founder cares about.
    r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
    r.radialGlow(0, H, 560, 'rgba(156,28,31,0.30)', 'rgba(156,28,31,0)');
    const acc = pSolid(PC.navy, PC.red, PC.paper);
    let y = pLogo(r, a, PC.navy);
    r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 32 }, pad, y, iW, { color: acc.text });
    y += pV(52);
    const fitA = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(250), 1.05, { max: pT(84), min: 40 });
    r.drawLines(fitA.lines, { family: 'Oswald', weight: '700', size: fitA.size }, pad, y, iW, { color: pInk(PC.navy), lineHeight: 1.05 });
    y += fitA.totalH + pV(20);
    const subA = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 38 }, iW);
    r.drawLines(subA, { family: 'Roboto', weight: '400', size: 38 }, pad, y, iW, { color: PC.cbd, lineHeight: 1.4 });
    y += subA.length * 38 * 1.4 + pV(30);
    pBullets(r, pad, y, [v.i1, v.i2, v.i3, v.i4], acc.fill, '#ffffff', btnY - pV(40));
    pFootAt(r, btnY - pV(34), v.url || '', v.price || '', false, acc.text);
    pButton(r, pad, btnY, iW, v.cta || 'Join the community →', acc.fill, acc.on);
}

// ---- GLOSSARY ----------------------------------------------------------------------------------
function drawGlossary(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();

    if (dir === 'b') {
        // THE CORRECTION. Most glossary terms are words people already use wrongly, and "you think
        // it means X" earns a stop in a way "here is a definition" never does.
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'b');
        const acc = pSolid(PC.navy, PC.red, PC.paper);
        let y = pLogo(r, a, PC.navy);
        y += pPill(r, pad, y, v.pill || 'Plain English', acc.fill, acc.on) + pV(28);
        const tFit = r.fitFontSize(String(v.term || '').toUpperCase(), { family: 'Oswald', weight: '900' }, iW, pV(150), 1.02, { max: pT(96), min: 44 });
        r.drawLines(tFit.lines, { family: 'Oswald', weight: '900', size: tFit.size }, pad, y, iW, { color: pInk(PC.navy), lineHeight: 1.02 });
        y += tFit.totalH + pV(34);
        // Two panels: the assumption, then the fact. The second is the brand colour so the eye
        // lands on the answer rather than the misconception.
        const panelW = iW, ph = pV(150);
        r.fillRoundRect(pad, y, panelW, ph, 20, 'rgba(255,255,255,0.06)');
        r.drawLines([String(v.mythLabel || 'What people think').toUpperCase()], { family: 'Oswald', weight: '700', size: 26 }, pad + 26, y + 22, panelW - 52, { color: PC.cbd });
        { const w1 = r.wrap(String(v.myth || ''), { family: 'Roboto', weight: '500', size: 34 }, panelW - 52);
          r.drawLines(w1.slice(0, 3), { family: 'Roboto', weight: '500', size: 34 }, pad + 26, y + 62, panelW - 52, { color: pInk(PC.navy), lineHeight: 1.32 }); }
        y += ph + pV(18);
        r.fillRoundRect(pad, y, panelW, ph, 20, pRgba(acc.fill, 0.92));
        r.drawLines([String(v.truthLabel || 'What it actually means').toUpperCase()], { family: 'Oswald', weight: '700', size: 26 }, pad + 26, y + 22, panelW - 52, { color: pRgba(acc.on, 0.8) });
        { const w2 = r.wrap(String(v.truth || ''), { family: 'Roboto', weight: '700', size: 34 }, panelW - 52);
          r.drawLines(w2.slice(0, 3), { family: 'Roboto', weight: '700', size: 34 }, pad + 26, y + 62, panelW - 52, { color: acc.on, lineHeight: 1.32 }); }
        pFootAt(r, btnY - pV(30), v.url || '', '', false, acc.text);
        pButton(r, pad, btnY, iW, v.cta || 'Read the full definition →', acc.fill, acc.on);
        return;
    }

    if (dir === 'c') {
        // THREE AT A TIME. A saveable mini-reference; the format people screenshot.
        r.fillBg(PC.paper);
        const acc = pSolid(PC.paper, PC.navy, PC.red);
        r.rect(0, 0, W, 22, pSolid(PC.paper, PC.red, PC.navy).fill);
        let y = pLogo(r, a, PC.paper) + pV(10);
        r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 32 }, pad, y, iW, { color: pAccentText(PC.paper, PC.red) });
        y += pV(50);
        const hFit = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(170), 1.05, { max: pT(70), min: 36 });
        r.drawLines(hFit.lines, { family: 'Oswald', weight: '700', size: hFit.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1.05 });
        y += hFit.totalH + pV(30);
        // Each entry is "term — definition" on a ruled row: the shape of a reference, not a list.
        [[v.t1, v.d1], [v.t2, v.d2], [v.t3, v.d3]].forEach(function (pair) {
            if (!pair[0]) return;
            r.rect(pad, y, 10, pV(76), acc.fill);
            r.drawLines([String(pair[0]).toUpperCase()], { family: 'Oswald', weight: '700', size: 38 }, pad + 30, y, iW - 30, { color: pInk(PC.paper) });
            const dw = r.wrap(String(pair[1] || ''), { family: 'Roboto', weight: '400', size: 32 }, iW - 30);
            r.drawLines(dw.slice(0, 2), { family: 'Roboto', weight: '400', size: 32 }, pad + 30, y + 46, iW - 30, { color: PC.slate, lineHeight: 1.3 });
            y += pV(76) + Math.max(0, (dw.length - 1)) * 20 + pV(28);
        });
        { const c2 = pSolid(PC.paper, PC.red, PC.navy); pButton(r, pad, btnY, iW, v.cta || 'Browse the glossary →', c2.fill, c2.on); }
        pFootAt(r, btnY - pV(30), v.url || '', '', true, acc.fill);
        return;
    }

    // A: THE DEFINITION CARD. One term, one plain-English definition, and why it matters. This is
    // the whole product of the glossary in a single frame — no scroll, no click, nothing withheld.
    r.fillBg(PC.paper);
    const acc = pSolid(PC.paper, PC.navy, PC.red);
    const accT = pAccentText(PC.paper, PC.red);
    let y = pLogo(r, a, PC.paper) + pV(12);
    r.drawLines([String(v.eyebrow || 'Business glossary').toUpperCase()], { family: 'Oswald', weight: '700', size: 30 }, pad, y, iW, { color: accT });
    y += pV(46);
    const tf = r.fitFontSize(String(v.term || '').toUpperCase(), { family: 'Oswald', weight: '900' }, iW, pV(170), 1.02, { max: pT(104), min: 46 });
    r.drawLines(tf.lines, { family: 'Oswald', weight: '900', size: tf.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1.02 });
    y += tf.totalH + pV(10);
    r.strokeLine(pad, y, pad + Math.min(iW, W * 0.28), y, acc.fill, 8);
    y += pV(30);
    { const df = r.fitFontSize(String(v.definition || ''), { family: 'Roboto', weight: '400' }, iW, pV(300), 1.38, { max: 42, min: 26 });
      r.drawLines(df.lines, { family: 'Roboto', weight: '400', size: df.size }, pad, y, iW, { color: PC.ink, lineHeight: 1.38 });
      y += df.totalH + pV(30); }
    if (v.why) {
        // A definition tells you what a word means; this line tells you why to care. Panelled so it
        // reads as commentary rather than more of the definition.
        const ww = r.wrap(String(v.why), { family: 'Roboto', weight: '500', size: 34 }, iW - 52);
        const bh = 44 + ww.length * 34 * 1.32 + 22;
        r.fillRoundRect(pad, y, iW, bh, 20, pRgba(acc.fill, 0.07));
        r.rect(pad, y, 10, bh, acc.fill);
        r.drawLines([String(v.whyLabel || 'Why it matters').toUpperCase()], { family: 'Oswald', weight: '700', size: 26 }, pad + 30, y + 20, iW - 52, { color: accT });
        r.drawLines(ww, { family: 'Roboto', weight: '500', size: 34 }, pad + 30, y + 56, iW - 52, { color: PC.ink, lineHeight: 1.32 });
    }
    { const c2 = pSolid(PC.paper, PC.red, PC.navy); pButton(r, pad, btnY, iW, v.cta || 'More terms, plain English →', c2.fill, c2.on); }
    pFootAt(r, btnY - pV(30), v.url || '', '', true, accT);
}

// ---- WEBINARS / EVENTS -------------------------------------------------------------------------
function drawWebinar(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();

    if (dir === 'b') {
        // THE SPEAKER. People register for a person before they register for a topic.
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
        r.radialGlow(W, H, 520, 'rgba(156,28,31,0.24)', 'rgba(156,28,31,0)');
        const acc = pSolid(PC.navy, PC.red, PC.paper);
        let y = pLogo(r, a, PC.navy);
        y += pPill(r, pad, y, v.pill || 'Free webinar', acc.fill, acc.on) + pV(26);
        // Speaker photo if there is one; a lettered disc if not, so the layout never has a hole.
        const ps = pV(220);
        if (a.featured) {
            r.ctx.save(); r.roundRectPath(pad, y, ps, ps, ps / 2); r.ctx.clip();
            r.drawCover(a.featured, pad, y, ps, ps, 0.5, 0.35, 0, 1); r.ctx.restore();
        } else {
            r.fillRoundRect(pad, y, ps, ps, ps / 2, pRgba(acc.fill, 0.9));
            r.drawLines([String(v.speaker || 'S').trim().charAt(0).toUpperCase()], { family: 'Oswald', weight: '700', size: Math.round(ps * 0.42) }, pad, y + ps * 0.26, ps, { color: acc.on, align: 'center' });
        }
        y += ps + pV(26);
        r.drawLines([String(v.speaker || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 46 }, pad, y, iW, { color: pInk(PC.navy) });
        y += pV(56);
        if (v.role) { r.drawLines([String(v.role)], { family: 'Roboto', weight: '400', size: 34 }, pad, y, iW, { color: PC.cbd }); y += pV(50); }
        const hf = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(200), 1.06, { max: pT(66), min: 34 });
        r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, y, iW, { color: acc.text, lineHeight: 1.06 });
        pFootAt(r, btnY - pV(34), (v.date || '') + (v.time ? '  ·  ' + v.time : ''), v.format || '', false, acc.text);
        pButton(r, pad, btnY, iW, v.cta || 'Save your seat →', acc.fill, acc.on);
        return;
    }

    if (dir === 'c') {
        // WHAT YOU WILL LEARN. The objection to a free webinar is never price, it is time.
        r.fillBg(PC.paper);
        const acc = pSolid(PC.paper, PC.navy, PC.red);
        const accT = pAccentText(PC.paper, PC.red);
        r.rect(0, 0, W, 24, pSolid(PC.paper, PC.red, PC.navy).fill);
        let y = pLogo(r, a, PC.paper) + pV(12);
        r.drawLines([String(v.eyebrow || 'In this session').toUpperCase()], { family: 'Oswald', weight: '700', size: 30 }, pad, y, iW, { color: accT });
        y += pV(48);
        const hf = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(220), 1.05, { max: pT(74), min: 38 });
        r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1.05 });
        y += hf.totalH + pV(30);
        y = pBullets(r, pad, y, [v.i1, v.i2, v.i3], acc.fill, pInk(PC.paper), btnY - pV(150), pV(20)).y + pV(10);
        // The when, given its own weight — a session with no time is not a registration prompt.
        if (v.date) {
            const bh = pV(110);
            r.fillRoundRect(pad, Math.min(y, btnY - pV(46) - bh), iW, bh, 18, pRgba(acc.fill, 0.08));
            const by = Math.min(y, btnY - pV(46) - bh);
            r.drawLines([String(v.date).toUpperCase()], { family: 'Oswald', weight: '700', size: 40 }, pad + 28, by + 20, iW - 56, { color: pInk(PC.paper) });
            r.drawLines([[v.time, v.format].filter(Boolean).join('  ·  ')], { family: 'Roboto', weight: '400', size: 30 }, pad + 28, by + 68, iW - 56, { color: PC.slate });
        }
        { const c2 = pSolid(PC.paper, PC.red, PC.navy); pButton(r, pad, btnY, iW, v.cta || 'Register free →', c2.fill, c2.on); }
        pFootAt(r, btnY - pV(30), v.url || '', '', true, accT);
        return;
    }

    // ---- ON DEMAND (D/E/F) ---------------------------------------------------------------------
    // A past session sells on something completely different from an upcoming one. Upcoming trades
    // on WHEN and scarcity: a date, a seat, a deadline. Once it has happened, the date is the one
    // thing working AGAINST you — "18 June 2026" on a card in August reads as expired, not as
    // archive. So on-demand leads with the CONTENT and demotes the date to a credential.
    //
    // The library is also the bigger asset: dozens of past sessions against one upcoming, and every
    // one of them is a permanent, re-postable thing that never goes out of date.
    if (dir === 'd') {
        // WATCH THE REPLAY. Runtime replaces the date, because the only question left is "how long
        // is this going to take me".
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'b');
        r.radialGlow(W, 0, 500, 'rgba(156,28,31,0.22)', 'rgba(156,28,31,0)');
        const accD = pSolid(PC.navy, PC.red, PC.paper);
        let yD = pLogo(r, a, PC.navy);
        yD += pPill(r, pad, yD, v.pill || 'On demand', accD.fill, accD.on) + pV(28);
        // A play mark: the one piece of furniture that says "this is a recording" without a word.
        { const s2 = pV(96);
          r.fillRoundRect(pad, yD, s2, s2, s2 / 2, pRgba('#ffffff', 0.10));
          r.ctx.save(); r.ctx.fillStyle = accD.text; r.ctx.beginPath();
          r.ctx.moveTo(pad + s2 * 0.40, yD + s2 * 0.29); r.ctx.lineTo(pad + s2 * 0.72, yD + s2 * 0.5);
          r.ctx.lineTo(pad + s2 * 0.40, yD + s2 * 0.71); r.ctx.closePath(); r.ctx.fill(); r.ctx.restore();
          yD += s2 + pV(26); }
        const fD = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(260), 1.05, { max: pT(80), min: 38 });
        r.drawLines(fD.lines, { family: 'Oswald', weight: '700', size: fD.size }, pad, yD, iW, { color: pInk(PC.navy), lineHeight: 1.05 });
        yD += fD.totalH + pV(22);
        if (v.speaker) {
            r.drawLines([('With ' + v.speaker).toUpperCase()], { family: 'Oswald', weight: '700', size: 36 }, pad, yD, iW, { color: PC.cbd });
            yD += pV(46);
            if (v.role) r.drawLines([String(v.role)], { family: 'Roboto', weight: '400', size: 30 }, pad, yD, iW, { color: pSubInk(PC.navy) });
        }
        // Runtime left, recorded-date right and quiet: a credential, not a deadline.
        pFootAt(r, btnY - pV(34), v.runtime || '', v.recorded ? ('Recorded ' + v.recorded) : '', false, accD.text);
        pButton(r, pad, btnY, iW, v.cta || 'Watch the replay →', accD.fill, accD.on);
        return;
    }

    if (dir === 'e') {
        // THE TAKEAWAY. A past session's best asset is the sentence somebody actually said in it.
        // This is the same reason the podcast family has a pull-quote: quotes travel, adverts do not.
        r.fillBg(PC.paper);
        const accE = pSolid(PC.paper, PC.red, PC.navy);
        r.rect(0, 0, W, 22, accE.fill);
        let yE = pLogo(r, a, PC.paper) + pV(10);
        r.drawLines([String(v.eyebrow || 'From the session').toUpperCase()], { family: 'Oswald', weight: '700', size: 30 }, pad, yE, iW, { color: accE.text });
        yE += pV(52);
        r.drawLines(['“'], { family: 'Oswald', weight: '900', size: pT(150) }, pad - 10, yE, iW, { color: accE.text, lineHeight: 1 });
        yE += pV(92);
        const qE = r.fitFontSize(String(v.quote || ''), { family: 'Oswald', weight: '700' }, iW, Math.max(pV(200), btnY - pV(210) - yE), 1.14, { max: pT(72), min: 32 });
        r.drawLines(qE.lines, { family: 'Oswald', weight: '700', size: qE.size }, pad, yE, iW, { color: pInk(PC.paper), lineHeight: 1.14 });
        yE += qE.totalH + pV(30);
        if (v.speaker) {
            r.drawLines([String(v.speaker).toUpperCase()], { family: 'Oswald', weight: '700', size: 40 }, pad, yE, iW, { color: pInk(PC.paper) });
            yE += pV(48);
            if (v.role) r.drawLines([String(v.role)], { family: 'Roboto', weight: '400', size: 30 }, pad, yE, iW, { color: PC.slate });
        }
        pFootAt(r, btnY - pV(30), v.url || '', v.runtime || '', true, accE.text);
        { const c2 = pSolid(PC.paper, PC.navy, PC.red); pButton(r, pad, btnY, iW, v.cta || 'Watch the full session →', c2.fill, c2.on); }
        return;
    }

    if (dir === 'f') {
        // MISSED IT. The honest recovery post, and the one that works on a library: the session is
        // over, nothing is lost, here is the whole thing. It leads on what was covered because that
        // is the only thing a reader who was not there can evaluate.
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
        const accF = pSolid(PC.navy, PC.red, PC.paper);
        let yF = pLogo(r, a, PC.navy);
        yF += pPill(r, pad, yF, v.pill || 'Missed it?', accF.fill, accF.on) + pV(28);
        const fF = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(230), 1.05, { max: pT(74), min: 36 });
        r.drawLines(fF.lines, { family: 'Oswald', weight: '700', size: fF.size }, pad, yF, iW, { color: pInk(PC.navy), lineHeight: 1.05 });
        yF += fF.totalH + pV(18);
        { const sw = r.wrap(String(v.sub || 'The full session is up. Nothing gated, nothing expired.'), { family: 'Roboto', weight: '400', size: 34 }, iW);
          r.drawLines(sw, { family: 'Roboto', weight: '400', size: 34 }, pad, yF, iW, { color: PC.cbd, lineHeight: 1.4 });
          yF += sw.length * 34 * 1.4 + pV(30); }
        r.drawLines([String(v.coveredLabel || 'What it covered').toUpperCase()], { family: 'Oswald', weight: '700', size: 28 }, pad, yF, iW, { color: accF.text });
        yF += pV(44);
        // Three takeaways is the point of this direction, so the spacing is tightened to make room
        // for three WRAPPED labels rather than letting the fit-guard quietly drop the last one.
        pBullets(r, pad, yF, [v.i1, v.i2, v.i3], accF.fill, '#ffffff', btnY - pV(38), pV(12));
        pFootAt(r, btnY - pV(34), v.runtime || '', v.recorded ? ('Recorded ' + v.recorded) : '', false, accF.text);
        pButton(r, pad, btnY, iW, v.cta || 'Watch it now →', accF.fill, accF.on);
        return;
    }
    // A: THE SESSION CARD. Date first, because that is the decision — everything else is detail.
    r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'b');
    r.radialGlow(0, 0, 540, 'rgba(156,28,31,0.24)', 'rgba(156,28,31,0)');
    const acc = pSolid(PC.navy, PC.red, PC.paper);
    let y = pLogo(r, a, PC.navy);
    { const t = String(v.format || 'Online').toUpperCase();
      const f = { family: 'JetBrains Mono', weight: '700', size: 26 };
      const tw = r.textWidth(t, f), bh = pV(50);
      r.fillRoundRect(W - pad - tw - 40, pTop() - 10, tw + 40, bh, bh / 2, pRgba('#ffffff', 0.12));
      r.drawLines([t], f, W - pad - tw - 40, pTop() - 10 + (bh - 26) / 2, tw + 40, { color: PC.cbd, align: 'center' }); }
    y += pPill(r, pad, y, v.pill || 'Free webinar', acc.fill, acc.on) + pV(30);
    // The date block: big, unmissable, and the reason the card exists.
    const df = r.fitFontSize(String(v.date || '').toUpperCase(), { family: 'Oswald', weight: '900' }, iW, pV(130), 1, { max: pT(86), min: 40 });
    r.drawLines(df.lines, { family: 'Oswald', weight: '900', size: df.size }, pad, y, iW, { color: acc.text, lineHeight: 1 });
    y += df.totalH + pV(8);
    if (v.time) { r.drawLines([String(v.time).toUpperCase()], { family: 'Oswald', weight: '700', size: 40 }, pad, y, iW, { color: PC.cbd }); y += pV(52); }
    r.strokeLine(pad, y, pad + Math.min(iW, W * 0.24), y, acc.fill, 8);
    y += pV(30);
    const hf = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(260), 1.05, { max: pT(78), min: 38 });
    r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, y, iW, { color: pInk(PC.navy), lineHeight: 1.05 });
    y += hf.totalH + pV(22);
    if (v.speaker) {
        r.drawLines([('With ' + v.speaker).toUpperCase()], { family: 'Oswald', weight: '700', size: 36 }, pad, y, iW, { color: PC.cbd });
        y += pV(46);
        if (v.role) r.drawLines([String(v.role)], { family: 'Roboto', weight: '400', size: 30 }, pad, y, iW, { color: pSubInk(PC.navy) });
    }
    pFootAt(r, btnY - pV(34), v.url || '', v.seats || '', false, acc.text);
    pButton(r, pad, btnY, iW, v.cta || 'Register free →', acc.fill, acc.on);
}

// ===================== B2B MARKETPLACE FAMILIES =====================
// A marketplace has two audiences and they need opposite arguments, so they get their own
// families rather than being bent out of the publisher designs:
//   providers → supply side: "list your company", leads, no commission
//   findpros  → demand side: "get quotes", vetted experts, speed
// Deliberately brand-agnostic: every colour comes from PC (which derives from the ACTIVE Brand
// Kit), so Serv renders in Serv's colours and any future marketplace brand works unchanged.

// ---- Brand-safe fills -------------------------------------------------------------------
// PC.navy / PC.paper come from the ACTIVE Brand Kit, so "navy on paper" is NOT guaranteed to be
// dark-on-light. Serv's brand (light secondary) rendered a white CTA with near-white text and an
// invisible verification badge. pSolid() picks whichever brand colour actually reads against the
// background, and always returns a legible label colour with it.
function pSolid(bgRef, prefer, alt) {
    // 1.35 is the bar for a SOLID BLOCK, not for text: a filled shape only has to be
    // distinguishable from its background, and its label gets its own colour from pInk(). Holding
    // fills to a text-grade ratio threw away SME's own red-on-navy (1.42) — which is the brand.
    const MIN = 1.35, a = prefer, b = alt || PC.red;
    const fill = pContrast(a, bgRef) >= MIN ? a : (pContrast(b, bgRef) >= MIN ? b : pInk(bgRef));
    // .fill = block colour, .on = label on that block, .text = the same accent used as TYPE
    return { fill: fill, on: pInk(fill), text: pAccentText(bgRef, fill) };
}
// TEXT in the accent colour needs a real contrast ratio, which a solid fill does not. SME red on
// SME navy is 1.42 — fine as a block, unreadable as a headline. Lighten (or darken) the accent
// until it clears 3.0 against the background; give up and use plain ink if it never does.
function pAccentText(bgRef, accent) {
    let c = accent || PC.red;
    if (pContrast(c, bgRef) >= 3) return c;
    const dir = pIsLight(bgRef) ? -1 : 1;                 // dark bg -> lighten, light bg -> darken
    for (let i = 1; i <= 8; i++) {
        const t = pShade(c, dir * i * 0.1);
        if (pContrast(t, bgRef) >= 3) return t;
    }
    return pInk(bgRef);
}

// ===================== MARKETPLACE (Serv) — the 2026 design system =====================
// Four designs, two per audience, drawn for Serv's own 2026 look (the Serv Hub design system on
// serv.co.za): a deep-purple hero (Brand Kit secondary) running into plum (primary) with a soft
// highlight glow in one corner, a light lilac card layout with a plum edge, and the call to action
// on the Brand Kit's HIGHLIGHT colour (Serv's gold) with deep-purple text, which is what Serv's site
// and dashboard use for the main action. Oswald for headings and buttons (uppercase, slight
// tracking), Roboto for body.
//   providers.a  The Pitch          dark  — headline, one line, three quiet proof points
//   providers.d  The Hub            dark  — a real Serv Provider Hub screen in a device frame
//   findpros.c   Category           light — the category set big, three plain buyer benefits
//   findpros.d   How it works       dark  — the three-step path: tell us, a person checks, up to 3 quote
// providers.b/.c and findpros.a/.b are kept below unchanged but hidden from the menu (studio.html).
//
// Everything is derived from the Brand Kit, never hard-coded to Serv, so another marketplace brand
// still renders legibly: text colours are pushed until they clear 4.5:1 (body) against the actual
// surface — for a gradient, against its LIGHTEST stop — and a missing highlight falls back to the
// brand-safe solid. Text colours are always solid hex, never rgba(), so every line stays checkable.
function mpHex(c) { const h = String(c || '').replace('#', '').trim(); return h.length === 6 ? parseInt(h, 16) : null; }
function mpMix(a, b, t) {
    const x = mpHex(a), y = mpHex(b); if (x == null || y == null) return a;
    const ch = (n, s) => (n >> s) & 255;
    return '#' + [16, 8, 0].map(s => Math.round(ch(x, s) + (ch(y, s) - ch(x, s)) * t).toString(16).padStart(2, '0')).join('');
}
// Move `c` towards black (on a light bg) or white (on a dark bg) until it clears `min` against every bg.
function mpReadable(c, bgs, min) {
    bgs = [].concat(bgs);
    const ok = (col) => bgs.every(b => pContrast(col, b) >= min);
    if (ok(c)) return c;
    const target = pIsLight(bgs[0]) ? '#000000' : '#ffffff';
    for (let i = 1; i <= 20; i++) { const t = mpMix(c, target, i * 0.05); if (ok(t)) return t; }
    return target;
}
function mpPal() {
    // The dark surface: the Brand Kit secondary when it is dark (Serv: deep purple), else the primary,
    // else a fixed near-black — a light-secondary brand must still get a dark hero, not white-on-lilac.
    const deep = !pIsLight(PC.navy) ? PC.navy : (!pIsLight(PC.red) ? PC.red : '#1f1830');
    const plumRaw = PC.red;
    const plum = (!pIsLight(plumRaw) && plumRaw !== deep) ? plumRaw : mpMix(deep, '#000000', 0.25);
    const deep2 = mpMix(deep, '#000000', 0.18);
    const heroStops = [deep2, deep, plum];                       // what text on the hero is checked against
    const paper = mpMix('#ffffff', deep, 0.03);                   // Serv: soft lilac
    const line = mpMix('#ffffff', deep, 0.11);
    const ink = mpReadable(mpMix(deep, '#000000', 0.35), paper, 7);
    const muted = mpReadable(mpMix(deep, '#9a94a6', 0.7), paper, 4.5);
    const onDark = '#ffffff';
    const onDarkSub = mpReadable(mpMix('#ffffff', plum, 0.22), heroStops, 4.5);
    const gold = PC.gold || null;
    // The one call to action: highlight with deep text when the kit has one, else the brand-safe solid.
    const ctaDark = gold ? { fill: gold, on: mpReadable(deep, gold, 4.5) } : pSolid(plum, PC.red, PC.paper);
    const ctaLight = gold ? { fill: gold, on: mpReadable(deep, gold, 4.5) } : pSolid(paper, plum, deep);
    // Accent TEXT on the dark hero (eyebrows, step numbers): the highlight if it reads, else lilac.
    const accDark = gold && heroStops.every(b => pContrast(gold, b) >= 4.5) ? gold : onDarkSub;
    const accLight = mpReadable(plumRaw && !pIsLight(plumRaw) ? plumRaw : deep, paper, 4.5);
    return { deep, deep2, plum, heroStops, paper, line, ink, muted, onDark, onDarkSub, gold, ctaDark, ctaLight, accDark, accLight };
}
// Tracking. The renderer has no letter-spacing of its own; the canvas does, and save()/restore()
// inside drawLines carries it, so set it around the call and always put it back.
function mpTrack(r, px, fn) { const c = r.ctx, prev = c.letterSpacing; try { c.letterSpacing = px + 'px'; return fn(); } finally { c.letterSpacing = prev || '0px'; } }
function mpHero(r, P, glowAt) {
    const W = r.w, H = r.h;
    r.linearGradient(0, 0, W, H, [[0, P.deep2], [0.45, P.deep], [1, P.plum]], 'br');
    if (P.gold) {
        const rgb = mpHex(P.gold), rr = (rgb >> 16) & 255, gg = (rgb >> 8) & 255, bb = rgb & 255;
        const g = glowAt || { x: W, y: 0 };
        r.radialGlow(g.x, g.y, Math.max(W, H) * 0.55, 'rgba(' + rr + ',' + gg + ',' + bb + ',0.20)', 'rgba(' + rr + ',' + gg + ',' + bb + ',0)');
    }
}
function mpLogo(r, a, onLight, x, y, h) {
    const lg = onLight ? (a.logoC || a.logoW) : (a.logoW || a.logoC);
    if (!lg) return 0;
    const w = Math.min(h * (lg.width / lg.height), 240);
    r.drawContain(lg, x, y, w, h, {});
    return h;
}
// Oswald, uppercase, slight tracking — the Serv heading.
function mpHead(r, text, x, y, w, maxH, color, max, min, lh) {
    const t = String(text || '').toUpperCase();
    return mpTrack(r, 1, () => {
        const cap = mpWordCap(r, t, w, max);
        const f = r.fitFontSize(t, { family: 'Oswald', weight: '700' }, w, maxH, lh || 1.04, { max: cap, min: Math.min(min, cap) });
        r.as('headline', () => r.drawLines(f.lines, { family: 'Oswald', weight: '700', size: f.size }, x, y, w, { color: color, lineHeight: lh || 1.04 }));
        return f;
    });
}
// Story canvases have far more height than copy: grow the supporting type there instead of leaving
// a dead band above the button.
function mpGrow() { return (typeof PG !== 'undefined' && PG && PG.story) ? 1.18 : 1; }
// The largest heading size at which the LONGEST single word still fits the width. fitFontSize breaks
// a word that cannot fit; a category name like BOOKKEEPING must shrink instead.
function mpWordCap(r, text, w, max) {
    const words = String(text || '').toUpperCase().split(/\s+/).filter(Boolean); if (!words.length) return max;
    const f = { family: 'Oswald', weight: '700', size: 100 };
    const widest = Math.max.apply(null, words.map(t => mpTrack(r, 1, () => r.textWidth(t, f))));
    return Math.max(24, Math.min(max, Math.floor(100 * w * 0.95 / widest)));   // fitFontSize wraps at 97% of w
}
function mpHeadMeasure(r, text, w, maxH, max, min, lh) {
    const cap = mpWordCap(r, text, w, max);
    return mpTrack(r, 1, () => r.fitFontSize(String(text || '').toUpperCase(), { family: 'Oswald', weight: '700' }, w, maxH, lh || 1.04, { max: cap, min: Math.min(min, cap) }));
}
function mpEyebrow(r, text, x, y, w, color, size, align) {
    const t = String(text || '').toUpperCase(); if (!t.trim()) return 0;
    mpTrack(r, Math.round(size * 0.14), () => r.drawLines([t], { family: 'Oswald', weight: '500', size: size }, x, y, w, { color: color, align: align || 'left' }));
    return size;
}
// A rounded label: plum fill, white Oswald — Serv's pill.
function mpPill(r, text, x, y, size, fill, on) {
    const t = String(text || '').toUpperCase(); if (!t.trim()) return { w: 0, h: 0 };
    const f = { family: 'Oswald', weight: '500', size: size }, padX = Math.round(size * 0.85), h = Math.round(size * 2.1);
    const w = mpTrack(r, Math.round(size * 0.1), () => r.textWidth(t, f)) + padX * 2;
    r.fillRoundRect(x, y, w, h, h / 2, fill);
    mpTrack(r, Math.round(size * 0.1), () => r.drawLines([t], f, x + padX, y + (h - size) / 2 + 1, w, { color: on }));
    return { w, h };
}
// The call to action: a solid button sized to its label, with a drawn arrow. Returns its box.
function mpButton(r, text, x, y, size, cta, opts) {
    opts = opts || {};
    const t = String(text || '').replace(/\s*[→>]+\s*$/, '').toUpperCase();
    const f = { family: 'Oswald', weight: '700', size: size };
    const padX = Math.round(size * 1.15), h = Math.round(size * 2.35), arrow = Math.round(size * 0.9);
    let w = mpTrack(r, 1.5, () => r.textWidth(t, f)) + padX * 2 + arrow + Math.round(size * 0.45);
    if (opts.maxW && w > opts.maxW) return mpButton(r, text, x, y, Math.max(16, Math.floor(size * opts.maxW / w)), cta, { maxW: 0, align: opts.align });
    const bx = opts.align === 'right' ? x - w : x;
    r.fillRoundRect(bx, y, w, h, Math.round(h * 0.22), cta.fill);
    r.as('cta', () => mpTrack(r, 1.5, () => r.drawLines([t], f, bx + padX, y + (h - size) / 2 + 1, w, { color: cta.on })));
    r.drawIconPath('M5 12h14M13 6l6 6-6 6', bx + w - padX - arrow + Math.round(size * 0.1), y + (h - arrow) / 2, arrow, cta.on, 2.6);
    return { x: bx, y, w, h };
}
// Footer: the button left, the site right, on one line.
function mpFooter(r, v, x, y, w, size, cta, urlColor, fallbackCta) {
    const b = mpButton(r, v.cta || fallbackCta, x, y, size, cta, { maxW: w * 0.68 });
    const url = String(v.url || '').trim();
    if (url) {
        const uf = { family: 'Roboto', weight: '500', size: Math.round(size * 0.82) };
        if (r.textWidth(url, uf) <= w - b.w - 30) r.drawLines([url], uf, x, y + (b.h - uf.size) / 2 + 1, w, { color: urlColor, align: 'right' });
    }
    return b;
}
// A body line, wrapped and clamped to `maxLines`.
function mpBody(r, text, x, y, w, size, color, maxLines, weight, draw) {
    const f = { family: 'Roboto', weight: weight || '400', size: size };
    const lines = String(text || '').trim() ? r.wrap(String(text), f, w).slice(0, maxLines || 3) : [];
    if (draw !== false && lines.length) r.drawLines(lines, f, x, y, w, { color: color, lineHeight: 1.42 });
    return lines.length * size * 1.42;
}
// A proof list: small marker, text, hairline between rows. Returns the height it used.
function mpList(r, items, x, y, w, size, color, marker, rule, draw) {
    items = items.filter(t => String(t || '').trim());
    const f = { family: 'Roboto', weight: '500', size: size }, gap = Math.round(size * 0.75), mk = Math.round(size * 0.62);
    let yy = y;
    items.forEach((t, i) => {
        const lines = r.wrap(String(t), f, w - mk - Math.round(size * 0.7)).slice(0, 2);
        const h = lines.length * size * 1.3;
        if (draw !== false) {
            r.fillRoundRect(x, yy + (size * 1.3 - mk) / 2, mk, mk, mk / 2, marker);
            r.drawLines(lines, f, x + mk + Math.round(size * 0.7), yy, w - mk - Math.round(size * 0.7), { color: color, lineHeight: 1.3 });
            if (i < items.length - 1 && rule) r.strokeLine(x, yy + h + gap, x + w, yy + h + gap, rule, 1.5);
        }
        yy += h + (i < items.length - 1 ? gap * 2 : 0);
    });
    return yy - y;
}
// A check-mark list on the light card (Category): highlight disc with a deep tick.
function mpChecks(r, items, x, y, w, size, P, draw) {
    items = items.filter(t => String(t || '').trim());
    const f = { family: 'Roboto', weight: '500', size: size }, d = Math.round(size * 1.35), gap = Math.round(size * 0.7);
    const disc = P.gold || P.plum, tick = P.gold ? P.deep : '#ffffff';
    let yy = y;
    items.forEach((t, i) => {
        const lines = r.wrap(String(t), f, w - d - Math.round(size * 0.65)).slice(0, 2);
        const h = Math.max(d, lines.length * size * 1.3);
        if (draw !== false) {
            r.fillRoundRect(x, yy + (h - d) / 2, d, d, d / 2, disc);
            r.drawIconPath('M5 12l5 5L20 7', x + d * 0.2, yy + (h - d) / 2 + d * 0.2, d * 0.6, tick, 3);
            r.drawLines(lines, f, x + d + Math.round(size * 0.65), yy + (h - lines.length * size * 1.3) / 2, w - d - Math.round(size * 0.65), { color: P.ink, lineHeight: 1.3 });
            if (i < items.length - 1) r.strokeLine(x, yy + h + gap, x + w, yy + h + gap, P.line, 2);
        }
        yy += h + (i < items.length - 1 ? gap * 2 : 0);
    });
    return yy - y;
}
// A device frame holding a Serv Provider Hub screen. Landscape pictures get a browser window, tall
// ones a phone. With no picture it draws a quiet built-in stand-in (score ring, inbox rows) so an
// offline render or the render suite still shows a composed design, never an empty frame.
function mpDevice(r, img, x, y, w, h, P) {
    const c = r.ctx, tall = img ? img.height > img.width * 1.05 : false;
    if (tall) {                                                      // phone
        const ph = h, pw = Math.min(w, ph * 0.56), px = x + (w - pw) / 2, rad = pw * 0.14, bez = pw * 0.035;
        c.save(); c.shadowColor = 'rgba(0,0,0,0.35)'; c.shadowBlur = 40; c.shadowOffsetY = 18;
        r.fillRoundRect(px, y, pw, ph, rad, '#120a1f'); c.restore();
        r.drawCover(img, px + bez, y + bez, pw - bez * 2, ph - bez * 2, 0.5, 0, rad - bez, 1);
        r.fillRoundRect(px + pw * 0.38, y + bez + pw * 0.025, pw * 0.24, pw * 0.05, pw * 0.025, '#120a1f');
        return { x: px, y, w: pw, h: ph };
    }
    // browser window
    const bar = Math.max(18, Math.round(h * 0.065)), rad = Math.round(Math.min(w, h) * 0.035);
    c.save(); c.shadowColor = 'rgba(0,0,0,0.35)'; c.shadowBlur = 44; c.shadowOffsetY = 20;
    r.fillRoundRect(x, y, w, h, rad, '#ffffff'); c.restore();
    r.fillRoundRect(x, y, w, bar + rad, { tl: rad, tr: rad, br: 0, bl: 0 }, P.line);
    const dot = bar * 0.32;
    ['#ff5f57', '#febc2e', '#28c840'].forEach((col, i) => r.fillRoundRect(x + bar * 0.55 + i * dot * 1.6, y + (bar - dot) / 2 + rad * 0.3, dot, dot, dot / 2, col));
    const sy = y + bar + rad * 0.3, sh = h - bar - rad * 0.3;
    if (img) r.drawCover(img, x, sy, w, sh, 0.5, 0, { tl: 0, tr: 0, br: rad, bl: rad }, 1);
    else {
        // stand-in: a sidebar, a score ring, three inbox rows
        r.fillRoundRect(x, sy, w * 0.2, sh, { tl: 0, tr: 0, br: 0, bl: rad }, P.deep);
        const cx = x + w * 0.2 + w * 0.08, card = { x: x + w * 0.24, y: sy + sh * 0.08, w: w * 0.72, h: sh * 0.36 };
        r.fillRoundRect(card.x, card.y, card.w, card.h, rad * 0.6, P.deep);
        const ringR = card.h * 0.32, rcx = card.x + card.h * 0.5, rcy = card.y + card.h / 2;
        c.save(); c.lineWidth = ringR * 0.22; c.strokeStyle = mpMix(P.deep, '#ffffff', 0.18); c.beginPath(); c.arc(rcx, rcy, ringR, 0, Math.PI * 2); c.stroke();
        c.strokeStyle = P.gold || P.plum; c.beginPath(); c.arc(rcx, rcy, ringR, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * 0.77); c.stroke(); c.restore();
        for (let i = 0; i < 3; i++) {
            const ry = card.y + card.h + sh * 0.07 + i * sh * 0.16;
            r.fillRoundRect(card.x, ry, card.w, sh * 0.12, rad * 0.4, P.paper);
            r.fillRoundRect(card.x + card.w * 0.04, ry + sh * 0.04, card.w * 0.46, sh * 0.04, sh * 0.02, P.line);
        }
        void cx;
    }
    return { x, y, w, h };
}

// ---- providers.a — THE PITCH -------------------------------------------------------------------
function mpPitch(r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return mpPitchWide(r, v, a, P);
    mpHero(r, P);
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, false, pad, top - 6, 56);
    let y = top + 56 + pV(64);
    const room = fy - pV(56) - y;
    // measure, then fit the headline into what the pill, line and proof list leave
    const pillH = Math.round(pT(24) * 2.1);
    const G = mpGrow(), sz = Math.round(pT(36) * G), lz = Math.round(pT(31) * G);
    const sub = mpBody(r, v.sub, 0, 0, iW, sz, P.onDarkSub, 3, '400', false);
    const list = mpList(r, [v.i1, v.i2, v.i3], 0, 0, iW, lz, P.onDark, P.gold || P.onDarkSub, null, false);
    let showList = true, headMax = Math.round(pT(100) * G);
    let hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(120), room - pillH - pV(36) - sub - pV(30) - pV(56) - list), headMax, 46);
    if (hf.size < pT(60)) { showList = false; hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(120), room - pillH - pV(36) - sub - pV(30)), headMax, 46); }
    const stack = pillH + pV(36) + hf.totalH + pV(30) + sub + (showList ? pV(56) + list : 0);
    y += Math.max(0, (room - stack) * 0.5);
    mpPill(r, v.pill, pad, y, pT(24), P.plum, '#ffffff'); y += pillH + pV(36);
    mpHead(r, v.head, pad, y, iW, hf.totalH + 2, P.onDark, hf.size, hf.size); y += hf.totalH + pV(30);
    mpBody(r, v.sub, pad, y, iW, sz, P.onDarkSub, 3); y += sub;
    if (showList) {
        y += pV(56) - pV(28);
        r.strokeLine(pad, y, pad + iW, y, mpMix(P.deep, '#ffffff', 0.18), 1.5); y += pV(28);
        mpList(r, [v.i1, v.i2, v.i3], pad, y, iW, lz, P.onDark, P.gold || P.onDarkSub, mpMix(P.deep, '#ffffff', 0.14));
    }
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'List your business');
}
function mpPitchWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 64, colW = Math.round(W * 0.54);
    mpHero(r, P, { x: W, y: H });
    mpLogo(r, a, false, pad, pad - 8, 46);
    const btnSize = 24, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 30;
    const p = mpPill(r, v.pill, pad, y, 18, P.plum, '#ffffff'); y += p.h + 22;
    const subH = mpBody(r, v.sub, 0, 0, colW, 24, P.onDarkSub, 2, '400', false);
    const hf = mpHead(r, v.head, pad, y, colW, Math.max(80, fy - 28 - y - subH - 18), P.onDark, 62, 30); y += hf.totalH + 18;
    mpBody(r, v.sub, pad, y, colW, 24, P.onDarkSub, 2);
    mpFooter(r, Object.assign({}, v, { url: '' }), pad, fy, colW, btnSize, P.ctaDark, P.onDarkSub, 'List your business');
    // the proof card on the right
    const cx = pad + colW + 48, cw = W - pad - cx, items = [v.i1, v.i2, v.i3];
    const lh = mpList(r, items, 0, 0, cw - 64, 24, P.onDark, P.gold || P.onDarkSub, null, false);
    const ch = lh + 72, cy = Math.max(pad + 46 + 30, (H - ch) / 2 - 10);
    r.fillRoundRect(cx, cy, cw, ch, 20, mpMix(P.deep, '#ffffff', 0.07));
    mpList(r, items, cx + 32, cy + 36, cw - 64, 24, P.onDark, P.gold || P.onDarkSub, mpMix(P.deep, '#ffffff', 0.18));
    if (String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 20 }, cx, cy + ch + 18, cw, { color: P.onDarkSub, align: 'right' });
}

// ---- providers.d — THE HUB ---------------------------------------------------------------------
function mpHub(r, v, a) {
    const P = mpPal(), W = r.w, H = r.h, img = a.featured || null;
    if (W > H * 1.2) return mpHubWide(r, v, a, P, img);
    mpHero(r, P, { x: 0, y: H });
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, false, pad, top - 6, 56);
    let y = top + 56 + pV(52);
    const pillH = Math.round(pT(24) * 2.1);
    const G = mpGrow(), sz = Math.round(pT(32) * G);
    const sub = mpBody(r, v.sub, 0, 0, iW, sz, P.onDarkSub, 2, '400', false);
    const room = fy - pV(52) - y;
    const tall = img ? img.height > img.width * 1.05 : false;
    // the screen is the hero: it takes at least 45% of the stage (the full width when it fits), and
    // the headline is fitted to what that leaves
    const fullH = tall ? room * 0.62 : iW / 1.6;
    const devMin = Math.min(fullH, room * 0.45);
    const hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(100), room - devMin - pillH - pV(30) - pV(24) - sub - pV(48)), Math.round(pT(88) * G), 40);
    const textH = pillH + pV(30) + hf.totalH + pV(24) + sub;
    const devH = Math.min(fullH, Math.max(devMin, room - textH - pV(48)));
    const devW = tall ? Math.min(iW, devH * 0.56) : Math.min(iW, devH * 1.6);
    const dh = tall ? devH : Math.min(devH, devW / 1.6);
    mpPill(r, v.pill, pad, y, pT(24), P.plum, '#ffffff'); y += pillH + pV(30);
    mpHead(r, v.head, pad, y, iW, hf.totalH + 2, P.onDark, hf.size, hf.size); y += hf.totalH + pV(24);
    mpBody(r, v.sub, pad, y, iW, sz, P.onDarkSub, 2); y += sub + pV(48);
    mpDevice(r, img, pad + (iW - devW) / 2, y + Math.max(0, (fy - pV(52) - y - dh) / 2), devW, dh, P);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'List your business');
}
function mpHubWide(r, v, a, P, img) {
    const W = r.w, H = r.h, pad = 64, colW = Math.round(W * 0.42);
    mpHero(r, P, { x: 0, y: H });
    mpLogo(r, a, false, pad, pad - 8, 46);
    const btnSize = 24, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 30;
    const p = mpPill(r, v.pill, pad, y, 18, P.plum, '#ffffff'); y += p.h + 22;
    const subH = mpBody(r, v.sub, 0, 0, colW, 23, P.onDarkSub, 3, '400', false);
    const hf = mpHead(r, v.head, pad, y, colW, Math.max(80, fy - 28 - y - subH - 18), P.onDark, 56, 28); y += hf.totalH + 18;
    mpBody(r, v.sub, pad, y, colW, 23, P.onDarkSub, 3);
    mpFooter(r, v, pad, fy, colW, btnSize, P.ctaDark, P.onDarkSub, 'List your business');
    const tall = img ? img.height > img.width * 1.05 : false;
    const dx = pad + colW + 56, dw = W - pad - dx;
    const dh = tall ? H - pad * 2 : Math.min(H - pad * 2, dw / 1.6);
    mpDevice(r, img, dx, (H - dh) / 2, dw, dh, P);
}

// ---- findpros.c — CATEGORY ---------------------------------------------------------------------
function mpCategory(r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return mpCategoryWide(r, v, a, P);
    r.fillBg(P.paper);
    r.rect(0, 0, Math.round(W * 0.022), H, P.plum);                  // the plum edge
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, true, pad, top - 6, 56);
    let y = top + 56 + pV(64);
    const room = fy - pV(56) - y;
    const eb = pT(30);
    const G = mpGrow(), sz = Math.round(pT(34) * G), kz = Math.round(pT(32) * G);
    const sub = mpBody(r, v.sub, 0, 0, iW, sz, P.ink, 3, '400', false);
    const checks = mpChecks(r, [v.i1, v.i2, v.i3], 0, 0, iW, kz, P, false);
    const cf = mpHeadMeasure(r, v.category, iW, Math.max(pV(120), room - eb - pV(22) - pV(34) - pV(12) - sub - pV(52) - checks), pT(150), 56, 1.0);
    // copy too long for the stage: the check list goes first (one message, one line, one CTA)
    const showChecks = eb + pV(22) + cf.totalH + pV(34) + pV(12) + sub + pV(52) + checks <= room;
    const stack = eb + pV(22) + cf.totalH + pV(34) + pV(12) + sub + (showChecks ? pV(52) + checks : 0);
    y += Math.max(0, (room - stack) * 0.5);
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.muted, eb); y += eb + pV(22);
    mpHead(r, v.category, pad, y, iW, cf.totalH + 2, P.ink, cf.size, cf.size, 1.0); y += cf.totalH + pV(30);
    r.rect(pad, y, pV(110), pV(10), P.gold || P.plum); y += pV(10) + pV(30);
    mpBody(r, v.sub, pad, y, iW, sz, P.ink, 3); y += sub + pV(52);
    if (showChecks) mpChecks(r, [v.i1, v.i2, v.i3], pad, y, iW, kz, P);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaLight, P.muted, 'Request a Quote');
}
function mpCategoryWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 64, colW = Math.round(W * 0.48);
    r.fillBg(P.paper);
    r.rect(0, 0, 16, H, P.plum);
    mpLogo(r, a, true, pad, pad - 8, 46);
    const btnSize = 24, btnH = Math.round(btnSize * 2.35), fy = H - pad - btnH;
    let y = pad + 46 + 34;
    mpEyebrow(r, v.eyebrow, pad, y, colW, P.muted, 22); y += 22 + 14;
    const subH = mpBody(r, v.sub, 0, 0, colW, 23, P.ink, 2, '400', false);
    const cf = mpHead(r, v.category, pad, y, colW, Math.max(70, fy - 30 - y - 22 - subH), P.ink, 92, 36, 1.0); y += cf.totalH + 18;
    r.rect(pad, y, 84, 8, P.gold || P.plum); y += 8 + 18;
    mpBody(r, v.sub, pad, y, colW, 23, P.ink, 2);
    mpFooter(r, Object.assign({}, v, { url: '' }), pad, fy, colW, btnSize, P.ctaLight, P.muted, 'Request a Quote');
    const cx = pad + colW + 48, cw = W - pad - cx, items = [v.i1, v.i2, v.i3];
    const lh = mpChecks(r, items, 0, 0, cw - 64, 24, P, false), ch = lh + 72, cy = (H - ch) / 2 - 10;
    r.fillRoundRect(cx, cy, cw, ch, 20, '#ffffff');
    r.ctx.save(); r.roundRectPath(cx, cy, cw, ch, 20); r.ctx.strokeStyle = P.line; r.ctx.lineWidth = 2; r.ctx.stroke(); r.ctx.restore();
    mpChecks(r, items, cx + 32, cy + 36, cw - 64, 24, Object.assign({}, P, { paper: '#ffffff' }));
    if (String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 20 }, cx, cy + ch + 18, cw, { color: P.muted, align: 'right' });
}

// ---- findpros.d — HOW IT WORKS -----------------------------------------------------------------
function mpSteps(r, steps, x, y, w, size, P, draw) {
    // vertical: number disc, a connector to the next, the step to its right
    steps = steps.filter(t => String(t || '').trim());
    const d = Math.round(size * 2), gap = Math.round(size * 1.15), f = { family: 'Roboto', weight: '500', size: size };
    let yy = y; const rows = [];
    steps.forEach((t) => {
        const lines = r.wrap(String(t), f, w - d - Math.round(size * 0.9)).slice(0, 2);
        const h = Math.max(d, lines.length * size * 1.3); rows.push({ lines, h, y: yy }); yy += h + gap;
    });
    const total = rows.length ? yy - gap - y : 0;
    if (draw === false) return total;
    rows.forEach((row, i) => {
        const cy = row.y + (row.h - d) / 2;
        if (i < rows.length - 1) r.strokeLine(x + d / 2, cy + d, x + d / 2, rows[i + 1].y + (rows[i + 1].h - d) / 2, mpMix(P.deep, P.gold || '#ffffff', 0.45), 3);
        r.fillRoundRect(x, cy, d, d, d / 2, P.gold || P.plum);
        r.drawLines([String(i + 1)], { family: 'Oswald', weight: '700', size: Math.round(d * 0.5) }, x, cy + d * 0.22, d, { color: P.gold ? mpReadable(P.deep, P.gold, 4.5) : '#ffffff', align: 'center' });
        r.drawLines(row.lines, f, x + d + Math.round(size * 0.9), row.y + (row.h - row.lines.length * size * 1.3) / 2, w - d - Math.round(size * 0.9), { color: P.onDark, lineHeight: 1.3 });
    });
    return total;
}
function mpHow(r, v, a) {
    const P = mpPal(), W = r.w, H = r.h;
    if (W > H * 1.2) return mpHowWide(r, v, a, P);
    mpHero(r, P);
    const pad = pPad(), iW = W - pad * 2, top = pTop();
    const btnSize = pT(30), btnH = Math.round(btnSize * 2.35), fy = H - pad - pSafeB() - btnH;
    mpLogo(r, a, false, pad, top - 6, 56);
    let y = top + 56 + pV(64);
    const room = fy - pV(56) - y, eb = pT(28);
    const G = mpGrow(), tz = Math.round(pT(34) * G), sz = Math.round(pT(32) * G);
    const steps = mpSteps(r, [v.s1, v.s2, v.s3], 0, 0, iW, tz, P, false);
    const sub = mpBody(r, v.sub, 0, 0, iW, sz, P.onDarkSub, 2, '400', false);
    const hf = mpHeadMeasure(r, v.head, iW, Math.max(pV(110), room - eb - pV(24) - pV(52) - steps - pV(52) - sub), Math.round(pT(96) * G), 44);
    const stack = eb + pV(24) + hf.totalH + pV(52) + steps + pV(52) + sub;
    y += Math.max(0, (room - stack) * 0.5);
    mpEyebrow(r, v.eyebrow, pad, y, iW, P.accDark, eb); y += eb + pV(24);
    mpHead(r, v.head, pad, y, iW, hf.totalH + 2, P.onDark, hf.size, hf.size); y += hf.totalH + pV(52);
    mpSteps(r, [v.s1, v.s2, v.s3], pad, y, iW, tz, P); y += steps + pV(52);
    mpBody(r, v.sub, pad, y, iW, sz, P.onDarkSub, 2);
    mpFooter(r, v, pad, fy, iW, btnSize, P.ctaDark, P.onDarkSub, 'Request a Quote');
}
function mpHowWide(r, v, a, P) {
    const W = r.w, H = r.h, pad = 64, iW = W - pad * 2;
    mpHero(r, P);
    mpLogo(r, a, false, pad, pad - 12, 42);
    if (String(v.url || '').trim()) r.drawLines([String(v.url)], { family: 'Roboto', weight: '500', size: 20 }, pad, pad + 2, iW, { color: P.onDarkSub, align: 'right' });
    const btnSize = 22, btnH = Math.round(btnSize * 2.35), fy = H - pad + 8 - btnH;
    let y = pad + 42 + 22;
    mpEyebrow(r, v.eyebrow, pad, y, iW * 0.6, P.accDark, 20); y += 20 + 12;
    // the steps row needs ~150px above the footer; the headline gets what is left, on one or two lines
    const hf = mpHead(r, v.head, pad, y, iW * 0.8, Math.max(52, fy - 26 - 150 - y), P.onDark, 52, 28);
    y += hf.totalH + 30;
    // the three steps across, joined by a line
    const steps = [v.s1, v.s2, v.s3].filter(t => String(t || '').trim()), n = steps.length || 1, colW = iW / n, d = 46;
    const ly = y + d / 2;
    if (n > 1) r.strokeLine(pad + d / 2, ly, pad + colW * (n - 1) + d / 2, ly, mpMix(P.deep, P.gold || '#ffffff', 0.45), 3);
    steps.forEach((t, i) => {
        const x = pad + i * colW;
        r.fillRoundRect(x, y, d, d, d / 2, P.gold || P.plum);
        r.drawLines([String(i + 1)], { family: 'Oswald', weight: '700', size: 24 }, x, y + 10, d, { color: P.gold ? mpReadable(P.deep, P.gold, 4.5) : '#ffffff', align: 'center' });
        r.drawLines(r.wrap(String(t), { family: 'Roboto', weight: '500', size: 22 }, colW - 30).slice(0, 2), { family: 'Roboto', weight: '500', size: 22 }, x, y + d + 16, colW - 30, { color: P.onDark, lineHeight: 1.3 });
    });
    // the supporting line sits beside the button when it fits, otherwise it is dropped (one message)
    mpFooter(r, Object.assign({}, v, { url: '' }), pad, fy, iW * 0.4, btnSize, P.ctaDark, P.onDarkSub, 'Request a Quote');
    const subF = { family: 'Roboto', weight: '400', size: 20 }, subX = pad + iW * 0.42, subW = iW - iW * 0.42;
    const subL = String(v.sub || '').trim() ? r.wrap(String(v.sub), subF, subW) : [];
    if (subL.length && subL.length <= 2) r.drawLines(subL, subF, subX, fy + (btnH - subL.length * 20 * 1.35) / 2, subW, { color: P.onDarkSub, lineHeight: 1.35, align: 'right' });
}

// Supply side — recruit service providers onto the marketplace. a (The Pitch) and d (The Hub) are
// the 2026 designs above; b (Demand Counter) and c (Zero Commission) are kept here unchanged but
// hidden from the menu: b leads on a platform count and c on claims the owner has not confirmed.
function drawProviders(r, dir, v, a) {
    if (dir === 'a') return mpPitch(r, v, a);
    if (dir === 'd') return mpHub(r, v, a);
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();

    if (dir === 'b') { // Leads counter — the "what you get" proof
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
        r.radialGlow(W, 0, 560, 'rgba(255,255,255,0.10)', 'rgba(255,255,255,0)');
        const acc = pSolid(PC.navy, PC.red, PC.paper);
        let y = pLogo(r, a, PC.navy);
        y += pPill(r, pad, y, v.pill || 'For service providers', acc.fill, acc.on) + pV(34);
        const big = String(v.big || '150+');
        const bigF = { family: 'Oswald', weight: '900', size: pT(190) };
        r.drawLines([big], bigF, pad, y, iW, { color: pInk(PC.navy) }); y += pT(190) + pV(15);
        r.drawLines([String(v.bigLabel || 'categories of buyers looking right now').toUpperCase()],
            { family: 'Oswald', weight: '700', size: 34 }, pad, y, iW, { color: acc.text }); y += pV(70);
        const fit = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(200), 1.05, { max: pT(74), min: 40 });
        r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, pad, y, iW, { color: pInk(PC.navy), lineHeight: 1.05 });
        pButton(r, pad, btnY, iW, v.cta || 'List your company →', acc.fill, acc.on);
        return;
    }

    if (dir === 'c') { // Zero commission — the money argument, light and confident
        r.fillBg(PC.paper);
        const acc = pSolid(PC.paper, PC.red, PC.navy), cta = pSolid(PC.paper, PC.navy, PC.red);
        r.rect(0, 0, W, 22, acc.fill);
        let y = pLogo(r, a, PC.paper) + pV(10);
        r.drawLines([String(v.eyebrow || 'Zero commission').toUpperCase()],
            { family: 'Oswald', weight: '700', size: 32 }, pad, y, iW, { color: acc.text }); y += pV(62);
        const fit = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(300), 1.03, { max: pT(104), min: 48 });
        r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1.03 });
        y += fit.totalH + pV(28);
        const sub = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 40 }, iW);
        r.drawLines(sub, { family: 'Roboto', weight: '400', size: 40 }, pad, y, iW, { color: pSubInk(PC.paper), lineHeight: 1.42 });
        y += sub.length * 40 * 1.42 + pV(40);
        pBullets(r, pad, y, [v.i1, v.i2, v.i3], acc.fill, pInk(PC.paper), btnY - pV(40), pV(82) - (PG ? PG.bul : 58));
        pButton(r, pad, btnY, iW, v.cta || 'Claim your listing →', cta.fill, cta.on);
        return;
    }

    return mpPitch(r, v, a);   // any other key falls back to the current Pitch
}

// Demand side — businesses asking for quotes. c (Category) and d (How it works) are the 2026 designs
// above; a (One Request, Many Quotes) and b (Verified Badge) are kept unchanged but hidden from the
// menu: both lean on speed and hand-verification claims the owner has not approved.
function drawFindPros(r, dir, v, a) {
    if (dir === 'c') return mpCategory(r, v, a);
    if (dir === 'd') return mpHow(r, v, a);
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();

    if (dir === 'b') { // Verified badge — trust is the differentiator
        r.fillBg(PC.paper);
        // The badge and the CTA must both survive a light brand secondary — derive, never assume.
        const badge = pSolid(PC.paper, PC.navy, PC.red), acc = pSolid(PC.paper, PC.red, PC.navy);
        const top = pLogoC(r, a, PC.paper) + pV(12);
        // MEASURE the whole stack, then centre it between the logo and the CTA. Flowing straight
        // down from the logo is what left a slab of dead canvas above the button in portrait.
        const bs = pV(190);
        const fit = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(240), 1.04, { max: pT(84), min: 44 });
        const sub = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 38 }, iW);
        const stackH = bs + pV(34) + pV(60) + fit.totalH + pV(26) + sub.length * 38 * 1.4;
        let y = top + Math.max(0, (btnY - pV(48) - top - stackH) / 2);
        const bx = (W - bs) / 2;
        r.fillRoundRect(bx, y, bs, bs, bs / 2, badge.fill);
        r.drawLines(['✓'], { family: 'Oswald', weight: '900', size: Math.round(bs * 0.63) }, bx, y + bs * 0.16, bs, { color: badge.on, align: 'center' });
        y += bs + pV(34);
        r.drawLines([String(v.eyebrow || 'Manually verified').toUpperCase()],
            { family: 'Oswald', weight: '700', size: 32 }, 0, y, W, { color: acc.text, align: 'center' }); y += pV(60);
        r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, pad, y, iW, { color: pInk(PC.paper), align: 'center', lineHeight: 1.04 });
        y += fit.totalH + pV(26);
        r.drawLines(sub, { family: 'Roboto', weight: '400', size: 38 }, pad, y, iW, { color: pSubInk(PC.paper), align: 'center', lineHeight: 1.4 });
        pButton(r, pad, btnY, iW, v.cta || 'Get instant quotes →', acc.fill, acc.on);
        return;
    }

    // A: Ask once, compare many — the core marketplace promise
    r.fillBg(PC.paper);
    const accA = pSolid(PC.paper, PC.red, PC.navy), bulA = pSolid(PC.paper, PC.navy, PC.red);
    r.rect(0, 0, 26, H, accA.fill);
    let y = pLogo(r, a, PC.paper) + pV(8);
    r.drawLines([String(v.eyebrow || 'One request. Many quotes.').toUpperCase()],
        { family: 'Oswald', weight: '700', size: 32 }, pad, y, iW, { color: accA.text }); y += pV(62);
    // MEASURE, THEN DRAW. The checklist used to step down a fixed pV(82) per item with no floor,
    // so on Square the third item — with this direction's OWN default copy — sat under the CTA.
    // The render suite only caught it once it drew real copy instead of a short fixture. Now the
    // headline box shrinks until headline + sub + all three items clear the button; pBullets'
    // limit is the last line of defence, not the plan.
    const itemsA = [v.i1, v.i2, v.i3].filter(Boolean);
    const limitA = btnY - pV(36);
    const subA = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 40 }, iW);
    const listH = itemsA.reduce((h, t) => h + pBulletH(r, pad, t) + pV(24), 0);
    let fitA = null;
    for (const boxH of [pV(300), pV(240), pV(190), pV(150), pV(120)]) {
        fitA = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, boxH, 1.03, { max: pT(100), min: 46 });
        if (y + fitA.totalH + pV(26) + subA.length * 40 * 1.42 + pV(36) + listH <= limitA) break;
    }
    r.drawLines(fitA.lines, { family: 'Oswald', weight: '700', size: fitA.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1.03 });
    y += fitA.totalH + pV(26);
    r.drawLines(subA, { family: 'Roboto', weight: '400', size: 40 }, pad, y, iW, { color: pSubInk(PC.paper), lineHeight: 1.42 });
    y += subA.length * 40 * 1.42 + pV(36);
    pBullets(r, pad, y, itemsA, bulA.fill, pInk(PC.paper), limitA, pV(24));
    pButton(r, pad, btnY, iW, v.cta || 'Get instant quotes →', accA.fill, accA.on);
}

// ---- Listening-platform marks ------------------------------------------------------------
// Drawn as VECTOR PATHS, not fetched images: the export canvas must stay untainted (webSecurity
// is deliberately off in the desktop shell, and a cross-origin logo would break toBlob), and this
// also means the marks are crisp at any export scale and work offline.
// Each drawer fills a `s`-sized square at (x,y) and returns the width it consumed.
function pmSpotify(r, x, y, s) {
    const c = r.ctx, cx = x + s / 2, cy = y + s / 2;
    c.save();
    c.fillStyle = '#1DB954'; c.beginPath(); c.arc(cx, cy, s / 2, 0, Math.PI * 2); c.fill();
    // Three concentric sound waves, widest at the top. The radii must be spaced further apart than
    // the stroke widths or the three arcs merge into one blob — which is exactly what happened.
    c.strokeStyle = '#ffffff'; c.lineCap = 'round';
    const oy = cy + s * 0.26;
    [[0.40, 0.074, 0.80, 0.20], [0.29, 0.062, 0.76, 0.24], [0.19, 0.050, 0.72, 0.28]].forEach(function (w) {
        c.lineWidth = s * w[1];
        c.beginPath();
        c.arc(cx, oy, s * w[0], -Math.PI * w[2], -Math.PI * w[3]);
        c.stroke();
    });
    c.restore();
    return s;
}
function pmYouTube(r, x, y, s) {
    const c = r.ctx, w = s * 1.42, h = s * 0.99, ry = y + (s - h) / 2;
    c.save();
    c.fillStyle = '#FF0000'; r.roundRectPath(x, ry, w, h, h * 0.28); c.fill();
    c.fillStyle = '#ffffff'; c.beginPath();
    c.moveTo(x + w * 0.40, ry + h * 0.26);
    c.lineTo(x + w * 0.40, ry + h * 0.74);
    c.lineTo(x + w * 0.67, ry + h * 0.50);
    c.closePath(); c.fill();
    c.restore();
    return w;
}
function pmApple(r, x, y, s) {
    const c = r.ctx, cx = x + s / 2, cy = y + s / 2;
    c.save();
    // purple disc + a simple microphone glyph (capsule head, stand, base)
    c.fillStyle = '#9933CC'; c.beginPath(); c.arc(cx, cy, s / 2, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#ffffff';
    r.roundRectPath(cx - s * 0.10, cy - s * 0.30, s * 0.20, s * 0.34, s * 0.10); c.fill();
    c.strokeStyle = '#ffffff'; c.lineWidth = s * 0.062; c.lineCap = 'round';
    c.beginPath(); c.arc(cx, cy - s * 0.06, s * 0.19, 0, Math.PI); c.stroke();
    c.beginPath(); c.moveTo(cx, cy + s * 0.13); c.lineTo(cx, cy + s * 0.26); c.stroke();
    c.beginPath(); c.moveTo(cx - s * 0.13, cy + s * 0.29); c.lineTo(cx + s * 0.13, cy + s * 0.29); c.stroke();
    c.restore();
    return s;
}
// Renders the marks the user actually listed (matching on name) with an "ON" label, left-aligned
// at (x,y). Returns the total width drawn. Unknown names are skipped rather than guessed at.
const PLATFORM_MARKS = [
    { re: /spot/i,                 draw: pmSpotify },
    { re: /apple|itunes|podcasts?$/i, draw: pmApple },
    { re: /you\s*-?\s*tube|yt/i,   draw: pmYouTube }
];
function pPlatforms(r, x, y, s, list, labelColor) {
    const names = String(list == null ? 'Spotify · Apple Podcasts · YouTube' : list)
        .split(/[·,|/]+/).map(function (t) { return t.trim(); }).filter(Boolean);
    const drawers = [];
    names.forEach(function (n) {
        for (let i = 0; i < PLATFORM_MARKS.length; i++) {
            if (PLATFORM_MARKS[i].re.test(n) && drawers.indexOf(PLATFORM_MARKS[i].draw) === -1) {
                drawers.push(PLATFORM_MARKS[i].draw); return;
            }
        }
    });
    if (!drawers.length) return 0;
    const lf = { family: 'Roboto', weight: '700', size: Math.round(s * 0.46) };
    const lw = r.textWidth('LISTEN ON', lf);
    r.drawLines(['LISTEN ON'], lf, x, y + (s - lf.size) / 2, lw + 4, { color: labelColor });
    let cx = x + lw + s * 0.55;
    drawers.forEach(function (d) { cx += d(r, cx, y, s) + s * 0.32; });
    return cx - x;
}

// ===================== PODCAST =====================
// Built from smesouthafrica.co.za/podcast — show identity + episode + guest + where to listen.
// Guest photo is optional: when a Featured Image is loaded it's used, otherwise each direction
// falls back to a typographic composition so the design never looks broken.
function drawPodcast(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();

    if (dir === 'b') { // Guest pull-quote — the format that actually travels on social
        r.fillBg(PC.paper);
        const acc = pSolid(PC.paper, PC.red, PC.navy);
        r.rect(0, 0, W, 22, acc.fill);
        let y = pLogo(r, a, PC.paper) + pV(10);
        r.drawLines([String(v.eyebrow || 'On the podcast').toUpperCase()],
            { family: 'Oswald', weight: '700', size: 32 }, pad, y, iW, { color: acc.text }); y += pV(56);
        r.drawLines(['“'], { family: 'Oswald', weight: '900', size: pT(150) }, pad - 10, y, iW, { color: acc.text, lineHeight: 1 });
        y += pV(96);
        // The quote owns the space between the mark and the attribution block at the bottom.
        const attrH = pV(150);
        const qBox = Math.max(pV(200), btnY - pV(40) - attrH - y);
        const qFit = r.fitFontSize(String(v.quote || ''), { family: 'Oswald', weight: '700' }, iW, qBox, 1.14, { max: pT(76), min: 34 });
        r.drawLines(qFit.lines, { family: 'Oswald', weight: '700', size: qFit.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1.14 });
        // attribution — photo chip when we have one, initial disc otherwise
        const ay = btnY - pV(40) - attrH + pV(20), ds = pV(104);
        if (a.featured) { r.ctx.save(); r.roundRectPath(pad, ay, ds, ds, ds / 2); r.ctx.clip(); r.drawCover(a.featured, pad, ay, ds, ds, 0.5, 0.4, 0, 1); r.ctx.restore(); }
        else {
            const disc = pSolid(PC.paper, PC.navy, PC.red);
            r.fillRoundRect(pad, ay, ds, ds, ds / 2, disc.fill);
            r.drawLines([String(v.guest || 'G').trim().charAt(0).toUpperCase()], { family: 'Oswald', weight: '700', size: Math.round(ds * 0.44) }, pad, ay + ds * 0.26, ds, { color: disc.on, align: 'center' });
        }
        r.drawLines([String(v.guest || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 38 }, pad + ds + 30, ay + pV(12), iW - ds - 30, { color: pInk(PC.paper) });
        r.drawLines([String(v.role || '')], { family: 'Roboto', weight: '400', size: 32 }, pad + ds + 30, ay + pV(58), iW - ds - 30, { color: pSubInk(PC.paper) });
        pButton(r, pad, btnY, iW, v.cta || 'Hear the full episode →', acc.fill, acc.on);
        return;
    }

    if (dir === 'c') { // Now playing — audiogram poster, centred, with a waveform
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
        r.radialGlow(W / 2, 0, 620, 'rgba(156,28,31,0.30)', 'rgba(156,28,31,0)');
        const acc = pSolid(PC.navy, PC.red, PC.paper);
        let y = pLogoC(r, a, PC.navy) + pV(8);
        r.drawLines([String(v.eyebrow || 'Now playing').toUpperCase()],
            { family: 'Oswald', weight: '700', size: 32 }, 0, y, W, { color: acc.text, align: 'center' }); y += pV(58);
        r.drawLines([String(v.show || 'SME Podcast').toUpperCase()],
            { family: 'Oswald', weight: '700', size: 34 }, 0, y, W, { color: pSubInk(PC.navy), align: 'center' }); y += pV(74);
        const fit = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(300), 1.06, { max: pT(92), min: 42 });
        r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, 0, y, W, { color: pInk(PC.navy), align: 'center', lineHeight: 1.06 });
        y += fit.totalH + pV(30);
        if (v.guest) { r.drawLines(['WITH ' + String(v.guest).toUpperCase()], { family: 'Oswald', weight: '700', size: 36 }, 0, y, W, { color: acc.text, align: 'center' }); y += pV(70); }
        // Waveform — deterministic pseudo-random so the same episode always renders identically.
        const bars = 41, bw = Math.round(iW / (bars * 1.9)), gapW = (iW - bars * bw) / (bars - 1);
        const wh = pV(150), wy = Math.min(y + pV(30), btnY - pV(110) - wh);   // clears the platforms footer
        for (let i = 0; i < bars; i++) {
            const t = i / (bars - 1);
            const amp = 0.28 + 0.72 * Math.abs(Math.sin(i * 1.7) * 0.6 + Math.sin(i * 0.55) * 0.4) * (0.55 + 0.45 * Math.sin(Math.PI * t));
            const bh = Math.max(6, Math.round(wh * amp));
            r.fillRoundRect(pad + i * (bw + gapW), wy + (wh - bh) / 2, bw, bh, bw / 2, i % 3 === 0 ? acc.fill : pOn(PC.navy, 'rgba(255,255,255,0.34)', 'rgba(0,0,0,0.24)'));
        }
        pButton(r, pad, btnY, iW, v.cta || 'Listen now →', acc.fill, acc.on);
        // Platform LOGOS bottom-left, the site bottom-right — both clear of the pinned CTA.
        { const ms = pV(50); pPlatforms(r, pad, btnY - pV(26) - ms, ms, v.platforms, pSubInk(PC.navy)); }
        pFootAt(r, btnY - pV(50), '', String(v.url || ''), false, pSubInk(PC.navy));
        return;
    }

    // A: Episode card — show identity, episode number, title, guest, where to listen
    r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'b');
    r.radialGlow(0, H, 560, 'rgba(156,28,31,0.32)', 'rgba(156,28,31,0)');
    const acc = pSolid(PC.navy, PC.red, PC.paper);
    let y = pLogo(r, a, PC.navy);
    // Show name rides TOP-RIGHT on the logo line — a masthead, not a pill in the content column,
    // so the episode title starts higher and reads as the headline it is. (No emoji: Oswald has no
    // glyph for it and it rendered as tofu.)
    { const showT = String(v.show || 'SME Podcast').toUpperCase();
      const sf = { family: 'Oswald', weight: '700', size: 32 };
      const sw = r.textWidth(showT, sf), bh = pV(58);
      const my = pTop() - 12;
      r.fillRoundRect(W - pad - sw - 44, my, sw + 44, bh, bh / 2, acc.fill);
      r.drawLines([showT], sf, W - pad - sw - 44, my + (bh - 32) / 2, sw + 44, { color: acc.on, align: 'center' }); }
    if (v.tagline) { r.drawLines([String(v.tagline).toUpperCase()], { family: 'Oswald', weight: '700', size: 30 }, pad, y, iW, { color: pSubInk(PC.navy) }); y += pV(52); }
    if (v.ep) { r.drawLines([String(v.ep).toUpperCase()], { family: 'Roboto', weight: '700', size: 30 }, pad, y, iW, { color: acc.text }); y += pV(50); }
    r.rect(pad, y, 120, 10, acc.fill); y += pV(34);
    // Guest photo (optional) sits to the right of the title column so the layout works either way.
    const hasPic = !!a.featured, ps = pV(300);
    const colW = hasPic ? iW - ps - 40 : iW;
    const fitA = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, colW, pV(330), 1.05, { max: pT(hasPic ? 74 : 90), min: 38 });
    r.drawLines(fitA.lines, { family: 'Oswald', weight: '700', size: fitA.size }, pad, y, colW, { color: pInk(PC.navy), lineHeight: 1.05 });
    if (hasPic) {
        r.ctx.save(); r.roundRectPath(W - pad - ps, y, ps, ps, 28); r.ctx.clip();
        r.drawCover(a.featured, W - pad - ps, y, ps, ps, 0.5, 0.4, 0, 1); r.ctx.restore();
    }
    y += Math.max(fitA.totalH, hasPic ? ps : 0) + pV(28);
    if (v.guest) {
        r.drawLines([String(v.guest).toUpperCase()], { family: 'Oswald', weight: '700', size: 42 }, pad, y, iW, { color: pInk(PC.navy) }); y += pV(50);
        if (v.role) r.drawLines([String(v.role)], { family: 'Roboto', weight: '400', size: 32 }, pad, y, iW, { color: pSubInk(PC.navy) });
    }
    // Real platform marks instead of a text list — the logos are what people scan for.
    { const ms = pV(52); pPlatforms(r, pad, btnY - pV(30) - ms, ms, v.platforms, pSubInk(PC.navy)); }
    pButton(r, pad, btnY, iW, v.cta || 'Listen now →', acc.fill, acc.on);
}

// ===================== FEATURE STORY =====================
// Replaces hero-photo + gradient + headline, which is the auto-generated OG-image look and reads as
// "this is a link" rather than "this is worth reading". What editorial publishers actually push to
// social is type-first: pull-quotes, single numbers, short numbered stacks. Photography is DEMOTED
// to a deliberate element (direction D) rather than a backdrop that type sits on top of.
// The site sits on the LOGO line, top-right. Bottom-left crowded it against the attribution and
// the CTA in every feature direction; up here it can never collide with anything that grows.
function pUrlTop(r, url, bgRef) {
    const t = String(url || ''); if (!t) return;
    const pad = pPad();
    // pTop(), not pad: the story safe zone is part of "the top of the frame". Anchoring to the raw
    // pad put this line 80px under Instagram's profile row on every 9:16 feature story — four
    // directions' worth of a URL nobody could see. pLogo has always used pTop(); this rides the
    // logo's line, so it has to agree with it.
    r.drawLines([t], { family: 'Oswald', weight: '700', size: 28 }, pad, pTop() + 12, r.w - pad * 2, { color: pSubInk(bgRef), align: 'right' });
}

function drawFeature(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();

    if (dir === 'b') { // THE NUMBER — one stat, no decoration. The number IS the artwork.
        r.fillBg(PC.paper);
        const acc = pSolid(PC.paper, PC.red, PC.navy);
        r.rect(0, 0, W, 22, acc.fill);
        const top = pLogo(r, a, PC.paper) + pV(10);
        const label = r.wrap(String(v.bigLabel || '').toUpperCase(), { family: 'Oswald', weight: '700', size: pT(40) }, iW);
        const sub = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 36 }, iW);
        // The number is sized to the space actually left over, so it is always the loudest thing on
        // the canvas without ever pushing the claim off the bottom.
        const reserve = pV(52) + label.length * pT(40) * 1.12 + pV(30) + sub.length * 36 * 1.42;
        const numBox = Math.max(pV(200), btnY - pV(60) - top - reserve);
        const nf = r.fitFontSize(String(v.big || ''), { family: 'Oswald', weight: '900' }, iW, numBox, 0.9, { max: pT(400), min: 90 });
        let y = top + Math.max(0, (btnY - pV(52) - top - (nf.totalH + reserve)) / 2);
        r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 32 }, pad, y, iW, { color: acc.text }); y += pV(52);
        r.drawLines(nf.lines, { family: 'Oswald', weight: '900', size: nf.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 0.9 });
        y += nf.totalH + pV(6);
        r.drawLines(label, { family: 'Oswald', weight: '700', size: pT(40) }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1.12 });
        y += label.length * pT(40) * 1.12 + pV(30);
        r.drawLines(sub, { family: 'Roboto', weight: '400', size: 36 }, pad, y, iW, { color: pSubInk(PC.paper), lineHeight: 1.42 });
        pUrlTop(r, v.url, PC.paper);
        pButton(r, pad, btnY, iW, v.cta || 'Read the breakdown', acc.fill, acc.on);
        return;
    }

    if (dir === 'c') { // THE STACK — numbered takeaways. Reads as substance, not as a link.
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
        const acc = pSolid(PC.navy, PC.red, PC.paper);
        // +pV(26): the eyebrow was crowding the logo. A, B and D each add their own gap; C had none.
        let y = pLogo(r, a, PC.navy) + pV(26);
        r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 32 }, pad, y, iW, { color: acc.text }); y += pV(56);
        const hf = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(220), 1.03, { max: pT(88), min: 42 });
        r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, y, iW, { color: pInk(PC.navy), lineHeight: 1.03 });
        y += hf.totalH + pV(40);
        const items = [v.i1, v.i2, v.i3].filter(Boolean);
        // Rows share whatever space is left, so three long takeaways compress instead of running
        // into the CTA.
        const room = (btnY - pV(46)) - y;
        const rowH = items.length ? Math.min(pV(190), Math.floor(room / items.length)) : 0;
        const numF = { family: 'Oswald', weight: '900', size: pT(66) };
        items.forEach((t, i) => {
            const ry = y + i * rowH;
            r.drawLines([String(i + 1)], numF, pad, ry, pV(90), { color: acc.text });
            const tx = pad + pV(96), tw = iW - pV(96);
            const lines = r.wrap(String(t), { family: 'Roboto', weight: '500', size: 38 }, tw).slice(0, 3);
            r.drawLines(lines, { family: 'Roboto', weight: '500', size: 38 }, tx, ry + pV(6), tw, { color: pInk(PC.navy), lineHeight: 1.34 });
            if (i < items.length - 1) r.strokeLine(pad, ry + rowH - pV(20), W - pad, ry + rowH - pV(20), pOn(PC.navy, 'rgba(255,255,255,0.14)', 'rgba(0,0,0,0.12)'), 2);
        });
        pUrlTop(r, v.url, PC.navy);
        pButton(r, pad, btnY, iW, v.cta || 'Read the full story', acc.fill, acc.on);
        return;
    }

    if (dir === 'd') { // EDITORIAL SPLIT — type leads; the photo earns a panel instead of being a backdrop.
        r.fillBg(PC.paper);
        const acc = pSolid(PC.paper, PC.red, PC.navy);
        const wide = W > H * 1.2;
        // Portrait/square: the photo is a band at the BOTTOM. Landscape: a column on the RIGHT.
        // Either way the type owns ~60% and never sits on top of the image.
        const picW = wide ? Math.round(W * 0.40) : W;
        const picH = wide ? H : Math.round(H * 0.34);
        const picX = wide ? W - picW : 0, picY = wide ? 0 : H - picH;
        if (a.featured) r.drawCover(a.featured, picX, picY, picW, picH, 0.5, 0.45, 0, 1);
        else r.linearGradient(picX, picY, picW, picH, [[0, PC.navy], [1, PC.navy2]], 'br');
        const colW = (wide ? W - picW - pad * 2 - pV(24) : iW);
        const bottomLimit = wide ? (H - pad - pSafeB()) : picY - pV(34);
        let y = pLogo(r, a, PC.paper) + pV(6);
        r.rect(pad, y, 96, 10, acc.fill); y += pV(30);
        r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 30 }, pad, y, colW, { color: acc.text }); y += pV(50);
        const bylineH = v.byline ? pV(44) : 0;
        const subLines = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 36 }, colW);
        const ctaH = pV(56);
        const headBox = Math.max(pV(160), bottomLimit - y - subLines.length * 36 * 1.42 - bylineH - ctaH - pV(40));
        const hf = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, colW, headBox, 1.02, { max: pT(104), min: 40 });
        r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, y, colW, { color: pInk(PC.paper), lineHeight: 1.02 });
        y += hf.totalH + pV(24);
        r.drawLines(subLines, { family: 'Roboto', weight: '400', size: 36 }, pad, y, colW, { color: pSubInk(PC.paper), lineHeight: 1.42 });
        y += subLines.length * 36 * 1.42 + pV(18);
        if (v.byline) { r.drawLines([String(v.byline)], { family: 'Roboto', weight: '700', size: 28 }, pad, y, colW, { color: pSubInk(PC.paper) }); y += pV(44); }
        // A text CTA, not a button: a button on an editorial card reads like an ad.
        r.drawLines([String(v.cta || 'Read the story').toUpperCase()], { family: 'Oswald', weight: '700', size: pT(34) }, pad, Math.min(y, bottomLimit - pV(40)), colW, { color: acc.text });
        pUrlTop(r, v.url, PC.paper);
        return;
    }

    // A: THE PULL-QUOTE — the format that actually travels. One sentence, oversized, attributed.
    r.fillBg(PC.paper);
    const acc = pSolid(PC.paper, PC.red, PC.navy);
    r.rect(0, 0, 26, H, acc.fill);
    const top = pLogo(r, a, PC.paper) + pV(6);
    const attrH = pV(120);
    const quoteMarkS = pT(150);
    const qBox = Math.max(pV(220), btnY - pV(46) - attrH - (top + quoteMarkS * 0.62));
    // Set in sentence case, NOT caps: a full sentence in all-caps stops being readable, and a quote
    // is meant to read as speech.
    const qf = r.fitFontSize(String(v.quote || ''), { family: 'Oswald', weight: '700' }, iW, qBox, 1.16, { max: pT(84), min: 34 });
    let y = top;
    r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 30 }, pad, y, iW, { color: acc.text });
    y += pV(52);
    r.drawLines(['“'], { family: 'Oswald', weight: '900', size: quoteMarkS }, pad - pV(12), y, iW, { color: acc.fill, lineHeight: 1 });
    y += quoteMarkS * 0.62;
    r.drawLines(qf.lines, { family: 'Oswald', weight: '700', size: qf.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1.16 });
    // Attribution: a circular crop when there is a photo, otherwise a rule + name. Never an empty avatar.
    const ay = btnY - pV(46) - attrH + pV(26), ds = pV(96);
    if (a.featured) {
        r.ctx.save(); r.roundRectPath(pad, ay, ds, ds, ds / 2); r.ctx.clip();
        r.drawCover(a.featured, pad, ay, ds, ds, 0.5, 0.4, 0, 1); r.ctx.restore();
        r.drawLines([String(v.author || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 36 }, pad + ds + 28, ay + pV(14), iW - ds - 28, { color: pInk(PC.paper) });
        r.drawLines([String(v.authorRole || '')], { family: 'Roboto', weight: '400', size: 30 }, pad + ds + 28, ay + pV(58), iW - ds - 28, { color: pSubInk(PC.paper) });
    } else {
        r.rect(pad, ay + pV(10), pV(70), 8, acc.fill);
        r.drawLines([String(v.author || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 36 }, pad + pV(92), ay, iW - pV(92), { color: pInk(PC.paper) });
        r.drawLines([String(v.authorRole || '')], { family: 'Roboto', weight: '400', size: 30 }, pad + pV(92), ay + pV(44), iW - pV(92), { color: pSubInk(PC.paper) });
    }
    pUrlTop(r, v.url, PC.paper);
    pButton(r, pad, btnY, iW, v.cta || 'Read the full story', acc.fill, acc.on);
}

// ===================== ROUNDUP =====================
// Bundles 2-3 SEPARATE articles into one post instead of one post per article — the gap a social
// manager stepping in for the day tends to fall into (every new article gets its own post and the
// feed floods for what is really one week's worth of reading). All three directions read the SAME
// i1/i2/i3 "Headline|Hook" fields (see the PREMIUM registry) — only the visual treatment differs,
// so switching direction never discards filled-in copy.
function roundupItems(v) {
    return [v.i1, v.i2, v.i3]
        .map(x => String(x || '').split('|'))
        .map(p => ({ h: (p[0] || '').trim(), s: (p[1] || '').trim() }))
        .filter(it => it.h);
}
// One measured row: headline (bold, capped 2 lines) + hook (capped 2 lines) beside a number chip.
// Returns {h, draw(y)} so callers can sum real heights BEFORE committing to a layout — the exact
// discipline Founder Focus direction B learned the hard way (a fixed per-row height estimate is
// how a two-line headline ends up overlapping the next row or the CTA).
function roundupRow(r, num, it, w, numD, headSize, hookSize, numBg, numFg, headC, hookC) {
    const textW = w - numD - pV(20);
    const hLines = r.wrap(it.h.toUpperCase(), { family: 'Oswald', weight: '700', size: headSize }, textW).slice(0, 2);
    const sLines = it.s ? r.wrap(it.s, { family: 'Roboto', weight: '400', size: hookSize }, textW).slice(0, 2) : [];
    const headH = hLines.length * headSize * 1.16;
    const hookH = sLines.length * hookSize * 1.32;
    const rowH = Math.max(numD, headH + (sLines.length ? pV(6) + hookH : 0));
    return { h: rowH, draw(x, y) {
        r.fillRoundRect(x, y, numD, numD, numD / 2, numBg);
        r.drawLines([String(num)], { family: 'Oswald', weight: '900', size: Math.round(numD * 0.46) }, x, y + numD * 0.24, numD, { color: numFg, align: 'center' });
        const tx = x + numD + pV(20);
        r.drawLines(hLines, { family: 'Oswald', weight: '700', size: headSize }, tx, y, textW, { color: headC, lineHeight: 1.16 });
        if (sLines.length) r.drawLines(sLines, { family: 'Roboto', weight: '400', size: hookSize }, tx, y + headH + pV(6), textW, { color: hookC, lineHeight: 1.32 });
    } };
}
function drawRoundup(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();
    const items = roundupItems(v);

    if (dir === 'b') { // THREE UP — a bordered card per story, more visual separation than a plain list.
        r.fillBg(PC.paper);
        const acc = pSolid(PC.paper, PC.red, PC.navy);
        let y = pLogo(r, a, PC.paper) + pV(6);
        y += pPill(r, pad, y, v.eyebrow || 'This week’s reads', acc.fill, acc.on) + pV(30);
        if (v.head) {
            const hf = r.fitFontSize(String(v.head).toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(140), 1.04, { max: pT(56), min: 30 });
            r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1.04 });
            y += hf.totalH + pV(26);
        }
        // Cards are measured top to bottom, each sized to what its OWN copy needs — a short hook and
        // a two-line one don't have to pretend to be the same height.
        const cardPad = pV(24), numD = pV(52), gap = pV(16);
        const headSize = pT(32), hookSize = pT(26);
        const rows = items.map((it, i) => roundupRow(r, i + 1, it, iW - cardPad * 2, numD, headSize, hookSize, acc.fill, acc.on, pInk(PC.paper), pSubInk(PC.paper)));
        let totalH = rows.reduce((s, row) => s + row.h + cardPad * 2, 0) + Math.max(0, rows.length - 1) * gap;
        // If three real stories genuinely don't fit above the CTA (long headlines, small canvas),
        // shrink uniformly rather than let the last card run under the button — the one thing this
        // family must never do, since it exists specifically to replace three separate posts.
        const room = btnY - pV(30) - y;
        if (totalH > room && rows.length) {
            const scale = Math.max(0.72, room / totalH);
            const rows2 = items.map((it, i) => roundupRow(r, i + 1, it, iW - cardPad * 2, numD * scale, Math.round(headSize * scale), Math.round(hookSize * scale), acc.fill, acc.on, pInk(PC.paper), pSubInk(PC.paper)));
            rows.length = 0; rows.push(...rows2);
            totalH = rows.reduce((s, row) => s + row.h + cardPad * 2, 0) + Math.max(0, rows.length - 1) * gap;
        }
        rows.forEach(row => {
            const cardH = row.h + cardPad * 2;
            r.fillRoundRect(pad, y, iW, cardH, pV(16), pOn(PC.paper, 'rgba(255,255,255,0.05)', PC.f8));
            row.draw(pad + cardPad, y + cardPad);
            y += cardH + gap;
        });
        pButton(r, pad, btnY, iW, v.cta || 'Read them all', acc.fill, acc.on);
        pUrlTop(r, v.url, PC.paper);
        return;
    }

    if (dir === 'c') { // THE LEAD + TWO — the first story leads, the other two follow smaller.
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
        let y = pLogo(r, a, false);
        y += pPill(r, pad, y, v.eyebrow || 'This week’s reads', PC.red, pInk(PC.red)) + pV(32);
        const lead = items[0], rest = items.slice(1, 3);
        const restSize = pT(30), restHookSize = 26;
        // Measure the "also this week" rows BEFORE sizing the lead headline — drawLines has its own
        // overflow safety net (auto-wraps a too-long line rather than let it run off-canvas), but
        // that only stops OVERFLOW; it says nothing about how far to advance y afterward. Assuming
        // every hook was one line here undercounted a two-line hook's real height, so the next row
        // started drawing before the previous one had finished — this measures the real wrap first.
        const measureRest = (hs, ss) => rest.map(it => ({
            hLines: r.wrap(it.h, { family: 'Oswald', weight: '700', size: hs }, iW).slice(0, 2),
            sLines: it.s ? r.wrap(it.s, { family: 'Roboto', weight: '400', size: ss }, iW).slice(0, 2) : [],
        }));
        const sumRest = (rows, hs, ss) => rows.reduce((s, row) => s + row.hLines.length * hs * 1.2 + (row.sLines.length ? row.sLines.length * ss * 1.3 : 0), 0) + Math.max(0, rows.length - 1) * pV(18);
        let restRows = measureRest(restSize, restHookSize);
        let restH = sumRest(restRows, restSize, restHookSize);
        const dividerH = rest.length ? pV(66) : 0;
        if (lead) {
            // The lead gets fitFontSize (it's the one headline in this design that has to look like
            // a real headline); reserve room for the measured "also this week" block + CTA first.
            const headBox = Math.max(pV(140), btnY - pV(30) - y - restH - dividerH - pV(30));
            const hf = r.fitFontSize(lead.h.toUpperCase(), { family: 'Oswald', weight: '900' }, iW, headBox, 1.06, { max: pT(72), min: 34 });
            r.drawLines(hf.lines, { family: 'Oswald', weight: '900', size: hf.size }, pad, y, iW, { color: '#fff', lineHeight: 1.06 });
            y += hf.totalH + pV(16);
            if (lead.s) {
                const sl = r.wrap(lead.s, { family: 'Roboto', weight: '400', size: 32 }, iW).slice(0, 2);
                r.drawLines(sl, { family: 'Roboto', weight: '400', size: 32 }, pad, y, iW, { color: PC.cbd, lineHeight: 1.35 });
                y += sl.length * 32 * 1.35;
            }
            y += pV(30);
        }
        // fitFontSize has a floor (min:34) it won't shrink past, so a very long lead headline can
        // still push y further than the headBox reservation assumed. Re-check the real remaining
        // room now and shrink the rest rows uniformly if they'd still run under the CTA — same
        // safety net direction B already applies, just triggered by the lead's actual height instead
        // of the estimate.
        const room = btnY - pV(30) - y - dividerH;
        let finalHeadSize = restSize, finalHookSize = restHookSize;
        if (restRows.length && restH > room) {
            const scale = Math.max(0.62, room / restH);
            finalHeadSize = Math.round(restSize * scale);
            finalHookSize = Math.round(restHookSize * scale);
            restRows = measureRest(finalHeadSize, finalHookSize);
        }
        if (restRows.length) {
            r.strokeLine(pad, y, W - pad, y, 'rgba(255,255,255,0.14)', 2); y += pV(28);
            r.drawLines(['ALSO THIS WEEK'], { family: 'Oswald', weight: '700', size: 24 }, pad, y, iW, { color: PC.red }); y += pV(38);
            restRows.forEach(row => {
                r.drawLines(row.hLines, { family: 'Oswald', weight: '700', size: finalHeadSize }, pad, y, iW, { color: '#fff', lineHeight: 1.2 });
                y += row.hLines.length * finalHeadSize * 1.2;
                if (row.sLines.length) { r.drawLines(row.sLines, { family: 'Roboto', weight: '400', size: finalHookSize }, pad, y, iW, { color: PC.cbd, lineHeight: 1.3 }); y += row.sLines.length * finalHookSize * 1.3; }
                y += pV(18);
            });
        }
        pButton(r, pad, btnY, iW, v.cta || 'Read them all', PC.red, pInk(PC.red));
        // pUrlTop, not pFoot: pFoot's default y lands INSIDE a bottom-anchored CTA (see that
        // function's own comment) — this design's CTA is always pinned to btnY, so the url line
        // goes top-right instead, same fix Founder Focus direction A already uses.
        pUrlTop(r, v.url, PC.navy);
        return;
    }

    // A: THE DIGEST LIST — a clean numbered list. The safe, versatile default.
    r.fillBg(PC.paper);
    const acc = pSolid(PC.paper, PC.red, PC.navy);
    r.rect(0, 0, 26, H, acc.fill);
    let y = pLogo(r, a, PC.paper) + pV(6);
    y += pPill(r, pad, y, v.eyebrow || 'This week’s reads', acc.fill, acc.on) + pV(30);
    if (v.head) {
        const hf = r.fitFontSize(String(v.head).toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(140), 1.04, { max: pT(58), min: 30 });
        r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1.04 });
        y += hf.totalH + pV(26);
    }
    const numD = pV(58), rowGap = pV(30);
    const headSize = pT(34), hookSize = pT(28);
    let rows = items.map((it, i) => roundupRow(r, i + 1, it, iW, numD, headSize, hookSize, acc.fill, acc.on, pInk(PC.paper), pSubInk(PC.paper)));
    let totalH = rows.reduce((s, row) => s + row.h, 0) + Math.max(0, rows.length - 1) * rowGap;
    const room = btnY - pV(30) - y;
    if (totalH > room && rows.length) {
        const scale = Math.max(0.7, room / totalH);
        rows = items.map((it, i) => roundupRow(r, i + 1, it, iW, numD * scale, Math.round(headSize * scale), Math.round(hookSize * scale), acc.fill, acc.on, pInk(PC.paper), pSubInk(PC.paper)));
    }
    rows.forEach(row => { row.draw(pad, y); y += row.h + rowGap; });
    pButton(r, pad, btnY, iW, v.cta || 'Read them all', acc.fill, acc.on);
    pUrlTop(r, v.url, PC.paper);
}

// ===================== FOUNDER FOCUS =====================
// smesouthafrica.co.za's own "Founder Focus" interview vertical. Unlike drawFeature (which
// deliberately DEMOTES photography — a generic article has no natural face to lead with, so
// leading with one reads as a lazy auto-generated OG card), a profile piece's entire job is
// making a reader recognise a human being. Direction A leans all the way into that — a full-bleed
// portrait, Forbes/LinkedIn-profile style — while B and C stay closer to the house's restrained
// editorial treatment for when the photo is more supporting than headline.
function drawFounder(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();
    const hasPic = !!a.featured;
    const person = (name, role, x, y, w, nameC, roleC, nameSize, roleSize) => {
        const nf = { family: 'Oswald', weight: '700', size: nameSize };
        if (name) r.drawLines([String(name).toUpperCase()], nf, x, y, w, { color: nameC });
        const ry = y + (name ? nameSize * 1.25 : 0);
        if (role) r.drawLines([String(role)], { family: 'Roboto', weight: '500', size: roleSize }, x, ry, w, { color: roleC });
        return (name ? nameSize * 1.25 : 0) + (role ? roleSize * 1.3 : 0);
    };

    if (dir === 'a') { // THE COVER — the founder's face IS the post.
        if (hasPic) r.drawCover(a.featured, 0, 0, W, H, 0.5, 0.28, 0, 1);   // focal favours the face over the chest
        else r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
        // Bottom scrim so name/headline stay legible over any photo, without flattening the frame
        // the way a full dark overlay would. The fade starts well above where the text is allowed to
        // sit (see textTop below) so nothing ever prints on the barely-darkened part of the photo —
        // a long headline used to be able to grow tall enough to land across the founder's own face.
        const scrimH = Math.round(H * 0.62);
        const g = r.ctx.createLinearGradient(0, H - scrimH, 0, H);
        g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(0.42, 'rgba(0,0,0,0.62)'); g.addColorStop(1, 'rgba(0,0,0,0.92)');
        r.ctx.save(); r.ctx.fillStyle = g; r.ctx.fillRect(0, H - scrimH, W, scrimH); r.ctx.restore();
        // Logo shadowed so it survives sitting directly on a bright photo.
        { const lg = a.logoW; if (lg) { r.ctx.save(); r.ctx.shadowColor = 'rgba(0,0,0,0.6)'; r.ctx.shadowBlur = 16; r.drawContain(lg, pad, pTop() - 8, 176, 50, {}); r.ctx.restore(); } }
        const acc = pSolid('#0b0b0d', PC.red, PC.paper);   // the pill always sits on the dark scrim, brand-safe against it specifically
        pPill(r, pad, pTop() + pV(64), v.eyebrow || 'Founder Focus', acc.fill, acc.on);
        const nameY = btnY - pV(30);
        const roleSize = pT(34), nameSize = pT(50);
        const headBottom = nameY - roleSize * 1.3 - nameSize * 1.25 - pV(18);
        // Hard ceiling tied to the scrim, not to the pill: the old box let the headline claim almost
        // the whole frame (down from just below the eyebrow pill near the TOP), so long copy grew
        // tall enough to print straight over the photo's least-darkened area — i.e. the face, which
        // for a "face IS the post" design is the one place text must never touch. The headline's top
        // edge is now capped to stay inside the solidly-scrimmed lower part of the frame.
        const textTop = H - scrimH * 0.68;
        const headBox = Math.max(pV(90), headBottom - textTop);
        const hf = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '900' }, iW, headBox, 1.05, { max: pT(60), min: 30 });
        r.drawLines(hf.lines, { family: 'Oswald', weight: '900', size: hf.size }, pad, headBottom - hf.totalH, iW, { color: '#fff', lineHeight: 1.05 });
        person(v.name, v.authorRole, pad, nameY - roleSize * 1.3 - nameSize * 1.25, iW, '#fff', 'rgba(255,255,255,0.82)', nameSize, roleSize);
        pButton(r, pad, btnY, iW, v.cta || 'Read the full story', PC.red, '#fff');
        return;
    }

    if (dir === 'b') { // THE PROFILE SPLIT — a real photo panel (bigger than Feature's), type beside it.
        r.fillBg(PC.paper);
        const acc = pSolid(PC.paper, PC.red, PC.navy);
        const wide = W > H * 1.2;
        const picW = wide ? Math.round(W * 0.46) : W;
        // 36%, not the 46% the wide column uses: this direction carries headline + sub + name/role
        // + byline + CTA, five text elements, above the band — a first pass at 42% left too little
        // height for that much copy and the name ran straight into the photo. The wide layout has a
        // full column's height to work with, so it keeps the bigger, more "Forbes" proportion.
        const picH = wide ? H : Math.round(H * 0.36);
        const picX = wide ? W - picW : 0, picY = wide ? 0 : H - picH;
        if (hasPic) r.drawCover(a.featured, picX, picY, picW, picH, 0.5, 0.32, 0, 1);
        else {
            r.linearGradient(picX, picY, picW, picH, [[0, PC.navy], [1, PC.navy2]], 'br');
            const initials = String(v.name || '').trim().split(/\s+/).map(w => w[0]).filter(Boolean).slice(0, 2).join('').toUpperCase();
            if (initials) r.drawLines([initials], { family: 'Oswald', weight: '900', size: pT(120) }, picX, picY + picH / 2 - pT(70), picW, { color: 'rgba(255,255,255,0.5)', align: 'center' });
        }
        const colW = wide ? W - picW - pad * 2 - pV(24) : iW;
        const bottomLimit = wide ? H - pad - pSafeB() : picY - pV(34);
        // Only in the portrait layout: in "wide" the photo panel starts at y=0 on the right side
        // (picY=0, picH=H there), so a full-width top band would cross straight over the founder's
        // face — the same reason direction A (The Cover) is skipped entirely.
        let y = pLogo(r, a, PC.paper) + pV(6);
        r.rect(pad, y, 96, 10, acc.fill); y += pV(30);
        pPill(r, pad, y, v.eyebrow || 'Founder Focus', acc.fill, acc.on); y += (PG ? PG.pill : 64) + pV(34);
        // Measure EVERYTHING below the headline before fitting it — sub, name+role and CTA all have
        // to come out of the same budget, or (as shipped once) a two-line sub alone was enough to
        // push the name block straight into the photo panel with nothing left to stop it. Capped to
        // 2 lines: unlike Feature's equivalent direction this one also carries a name+role block, so
        // an uncapped sub has less room to spend before it starts fighting that block for space.
        const subSize = 34, subLines = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: subSize }, colW).slice(0, 2);
        const nameSize = pT(40), roleSize = pT(28);
        const nameH = (v.name ? nameSize * 1.25 : 0) + (v.authorRole ? roleSize * 1.3 : 0);
        const ctaH = pV(56);
        const headBox = Math.max(pV(90), bottomLimit - y - subLines.length * subSize * 1.4 - pV(20) - nameH - ctaH - pV(20));
        const hf = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, colW, headBox, 1.03, { max: pT(76), min: 30 });
        r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, y, colW, { color: pInk(PC.paper), lineHeight: 1.03 });
        y += hf.totalH + pV(22);
        r.drawLines(subLines, { family: 'Roboto', weight: '400', size: subSize }, pad, y, colW, { color: pSubInk(PC.paper), lineHeight: 1.4 });
        y += subLines.length * subSize * 1.4 + pV(20);
        y += person(v.name, v.authorRole, pad, y, colW, pInk(PC.paper), pSubInk(PC.paper), nameSize, roleSize);
        // Byline is the least essential line here (Feature's own version treats it the same way) —
        // draw it ONLY if it still fits above the CTA, rather than reserve fixed room for it up
        // front and risk it being what starves the headline on a long name+role+sub combination.
        if (v.byline && y + pV(10) + 30 <= bottomLimit - ctaH - pV(14)) {
            y += pV(10); r.drawLines([String(v.byline)], { family: 'Roboto', weight: '600', size: 26 }, pad, y, colW, { color: pSubInk(PC.paper) }); y += pV(40);
        }
        r.drawLines([String(v.cta || 'Read the interview').toUpperCase()], { family: 'Oswald', weight: '700', size: pT(32) }, pad, Math.min(y + pV(10), bottomLimit - pV(38)), colW, { color: acc.text });
        pUrlTop(r, v.url, PC.paper);
        return;
    }

    // C: THE INTERVIEW QUOTE — the founder's own words, attributed with a real portrait.
    r.fillBg(PC.paper);
    const acc = pSolid(PC.paper, PC.red, PC.navy);
    r.rect(0, 0, 26, H, acc.fill);
    const top = pLogo(r, a, PC.paper) + pV(6);
    const ds = pV(128);                                    // a bigger circle than Feature's — here the person IS the subject
    const attrH = ds + pV(30);
    const quoteMarkS = pT(150);
    const qBox = Math.max(pV(200), btnY - pV(46) - attrH - (top + quoteMarkS * 0.62 + pV(56)));
    const qf = r.fitFontSize(String(v.quote || ''), { family: 'Oswald', weight: '700' }, iW, qBox, 1.16, { max: pT(78), min: 32 });
    let y = top;
    pPill(r, pad, y, v.eyebrow || 'Founder Focus · Interview', acc.fill, acc.on); y += (PG ? PG.pill : 64) + pV(30);
    r.drawLines(['“'], { family: 'Oswald', weight: '900', size: quoteMarkS }, pad - pV(12), y, iW, { color: acc.fill, lineHeight: 1 });
    y += quoteMarkS * 0.62;
    r.drawLines(qf.lines, { family: 'Oswald', weight: '700', size: qf.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1.16 });
    const ay = btnY - pV(46) - attrH + pV(20);
    if (hasPic) {
        r.ctx.save(); r.roundRectPath(pad, ay, ds, ds, ds / 2); r.ctx.clip();
        r.drawCover(a.featured, pad, ay, ds, ds, 0.5, 0.3, 0, 1); r.ctx.restore();
    } else {
        r.ctx.save(); r.roundRectPath(pad, ay, ds, ds, ds / 2); r.ctx.fillStyle = pOn(PC.paper, PC.navy2, PC.f8 || '#f1f5f9'); r.ctx.fill(); r.ctx.restore();
        const initials = String(v.name || '').trim().split(/\s+/).map(w => w[0]).filter(Boolean).slice(0, 2).join('').toUpperCase();
        if (initials) r.drawLines([initials], { family: 'Oswald', weight: '900', size: Math.round(ds * 0.38) }, pad, ay + ds * 0.28, ds, { color: pInk(PC.paper), align: 'center' });
    }
    r.drawLines([String(v.name || '').toUpperCase()], { family: 'Oswald', weight: '700', size: pT(38) }, pad + ds + 30, ay + pV(18), iW - ds - 30, { color: pInk(PC.paper) });
    r.drawLines([String(v.authorRole || '')], { family: 'Roboto', weight: '400', size: 30 }, pad + ds + 30, ay + pV(62), iW - ds - 30, { color: pSubInk(PC.paper) });
    pUrlTop(r, v.url, PC.paper);
    pButton(r, pad, btnY, iW, v.cta || 'Read the full interview', acc.fill, acc.on);
}

// ===================== CONTRIBUTOR (guest-written article) =====================
// Contributors write for smesouthafrica.co.za every now and then, and a piece they wrote should say
// so: who wrote it, what they do, and what they look like. Every other article design (Latest
// Insight) shows only the article. This one adds the attribution as a first-class block — a
// "WRITTEN BY" label, the contributor's portrait, their name and their designation — instead of
// the one-line byline Editorial Split carries.
//
// The photo slot holds the CONTRIBUTOR's portrait (not an article image): same one-photo-per-design
// rule as Founder Focus, and the house style for articles keeps the type in charge. Without a
// photo the portrait slot draws the contributor's initials, never an empty avatar.
//   a  WRITTEN-BY CARD  — paper, type-led; the contributor strip sits above the call to action.
//   b  THE FEATURE      — navy, a larger portrait in its own panel, for when the writer is the draw.
function pContribPortrait(r, a, v, x, y, d, round, onBg) {
    // round: a circle; otherwise a rounded square. Initials fallback, never an empty shape.
    const rad = round ? d / 2 : Math.round(d * 0.16);
    r.ctx.save(); r.roundRectPath(x, y, d, d, rad); r.ctx.clip();
    if (a.featured) r.drawCover(a.featured, x, y, d, d, 0.5, 0.3, 0, 1);
    else {
        r.fillRoundRect(x, y, d, d, rad, pOn(onBg, 'rgba(255,255,255,0.16)', PC.line));
        const initials = String(v.name || '').trim().split(/\s+/).map(w => w[0]).filter(Boolean).slice(0, 2).join('').toUpperCase();
        if (initials) r.drawLines([initials], { family: 'Oswald', weight: '900', size: Math.round(d * 0.38) }, x, y + d * 0.28, d, { color: pInk(onBg), align: 'center' });
    }
    r.ctx.restore();
}
// The attribution block: portrait left, "WRITTEN BY" / name / designation right. Returns its height.
// With draw=false it only measures, so a layout can budget for it before it places anything.
function pContribBlock(r, a, v, x, y, w, ds, round, onBg, accText, draw) {
    const tx = x + ds + pV(30), tw = w - ds - pV(30);
    const labF = { family: 'Oswald', weight: '700', size: pT(26) };
    const nameSize = Math.min(pT(46), Math.round(ds * 0.34));
    const nameF = { family: 'Oswald', weight: '700', size: nameSize };
    const roleF = { family: 'Roboto', weight: '400', size: pT(30) };
    const label = String(v.writtenBy == null ? 'Written by' : v.writtenBy).toUpperCase();
    const nameT = String(v.name || '').toUpperCase();
    const nameLines = nameT ? r.wrap(nameT, nameF, tw).slice(0, 2) : [];
    const roleLines = v.designation ? r.wrap(String(v.designation), roleF, tw).slice(0, 2) : [];
    const labH = label ? labF.size * 1.5 : 0;
    const textH = labH + nameLines.length * nameSize * 1.12 + (roleLines.length ? pV(8) + roleLines.length * roleF.size * 1.3 : 0);
    const h = Math.max(ds, textH);
    if (!draw) return h;
    pContribPortrait(r, a, v, x, y + (h - ds) / 2, ds, round, onBg);
    let ty = y + (h - textH) / 2;
    if (label) { r.drawLines([label], labF, tx, ty, tw, { color: accText }); ty += labH; }
    if (nameLines.length) { r.drawLines(nameLines, nameF, tx, ty, tw, { color: pInk(onBg), lineHeight: 1.12 }); ty += nameLines.length * nameSize * 1.12; }
    if (roleLines.length) r.drawLines(roleLines, roleF, tx, ty + pV(8), tw, { color: pSubInk(onBg), lineHeight: 1.3 });
    return h;
}
function drawContributor(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, wide = W > H * 1.2;
    const dark = dir === 'b';
    const bg = dark ? PC.navy : PC.paper;
    const acc = pSolid(bg, PC.red, dark ? PC.paper : PC.navy);
    if (dark) { r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br'); r.radialGlow(W, 0, 460, 'rgba(156,28,31,0.28)', 'rgba(156,28,31,0)'); }
    else r.fillBg(PC.paper);
    const kicker = String(v.eyebrow || 'Guest contributor').toUpperCase();
    const head = String(v.head || '').toUpperCase();
    const sub = String(v.sub || '');

    if (wide) {
        // LANDSCAPE: the writer gets the right-hand panel, the article keeps the left column.
        const panelW = Math.round(W * 0.36), panelX = W - panelW, p2 = 44;
        const panelBg = dark ? PC.paper : PC.navy;
        if (dark) r.rect(panelX, 0, panelW, H, panelBg);
        else r.linearGradient(panelX, 0, panelW, H, [[0, PC.navy], [1, PC.navy2]], 'br');
        const colW = panelX - pad * 1 - 40, colX = pad;
        const lg = pLogoPick(a, bg); if (lg) r.drawContain(lg, colX, pad, 200, 50, {});
        let y = pad + 50 + 34;
        const kf = { family: 'Oswald', weight: '700', size: 26 }, kw = r.textWidth(kicker, kf) + 40, kh = 44;
        r.fillRoundRect(colX, y, kw, kh, kh / 2, acc.fill);
        r.drawLines([kicker], kf, colX, y + (kh - 26) / 2 + 2, kw, { color: acc.on, align: 'center' }); y += kh + 24;
        const ctaH = 46, urlT = String(v.url || '');
        const sf = { family: 'Roboto', weight: '400', size: 28 };
        const subLines = sub ? r.wrap(sub, sf, colW).slice(0, 3) : [];
        const subH = subLines.length * 28 * 1.35;
        const box = Math.max(100, H - pad - ctaH - 30 - y - subH - (subH ? 16 : 0));
        const hf = r.fitFontSize(head, { family: 'Oswald', weight: '700' }, colW, box, 1.03, { max: 70, min: 30 });
        r.as('headline', () => r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, colX, y, colW, { color: pInk(bg), lineHeight: 1.03 }));
        y += hf.totalH + 16;
        if (subLines.length) r.drawLines(subLines, sf, colX, y, colW, { color: pSubInk(bg), lineHeight: 1.35 });
        // the registry default already ends in an arrow; strip it so the one we add is the only one
        const ctaT = String(v.cta || 'Read the article').replace(/\s*[→>]+\s*$/, '').toUpperCase();
        r.as('cta', () => r.drawLines([ctaT + '  →'], { family: 'Oswald', weight: '700', size: 30 }, colX, H - pad - 36, colW, { color: acc.text }));
        // the writer: portrait on top, label, name, designation, centred in the panel
        const inner = panelW - p2 * 2, ds = Math.min(200, inner - 20), cx = panelX + p2;
        const labF = { family: 'Oswald', weight: '700', size: 24 }, nameF = { family: 'Oswald', weight: '700', size: 38 }, roleF = { family: 'Roboto', weight: '400', size: 26 };
        const label = String(v.writtenBy == null ? 'Written by' : v.writtenBy).toUpperCase();
        const nameLines = v.name ? r.wrap(String(v.name).toUpperCase(), nameF, inner).slice(0, 2) : [];
        const roleLines = v.designation ? r.wrap(String(v.designation), roleF, inner).slice(0, 3) : [];
        const totH = ds + 26 + (label ? 24 * 1.5 : 0) + nameLines.length * 38 * 1.12 + (roleLines.length ? 8 + roleLines.length * 26 * 1.3 : 0);
        let py = Math.max(pad, Math.round((H - totH) / 2));
        pContribPortrait(r, a, v, cx + (inner - ds) / 2, py, ds, true, panelBg); py += ds + 26;
        const panelAcc = pSolid(panelBg, PC.red, PC.navy).text;
        if (label) { r.drawLines([label], labF, cx, py, inner, { color: panelAcc, align: 'center' }); py += 24 * 1.5; }
        if (nameLines.length) { r.drawLines(nameLines, nameF, cx, py, inner, { color: pInk(panelBg), align: 'center', lineHeight: 1.12 }); py += nameLines.length * 38 * 1.12; }
        if (roleLines.length) r.drawLines(roleLines, roleF, cx, py + 8, inner, { color: pSubInk(panelBg), align: 'center', lineHeight: 1.3 });
        return;
    }

    // PORTRAIT / SQUARE / STORY — measure the foot (writer strip + CTA) first, then give the article
    // whatever height is left, so a long headline shrinks instead of running into the writer.
    const btnH = pBtnH(), btnY = H - pad - pSafeB() - btnH;
    const ds = dark ? pV(176) : pV(150), round = !dark;
    const stripH = pContribBlock(r, a, v, pad, 0, iW, ds, round, bg, acc.text, false);
    const stripY = btnY - pV(40) - stripH;
    let y = pLogo(r, a, bg) + pV(6);
    r.rect(pad, y, 96, 10, acc.fill); y += pV(30);
    pPill(r, pad, y, kicker, acc.fill, acc.on); y += (PG ? PG.pill : 64) + pV(30);
    const subSize = 34, subMax = (H > W * 1.2) ? 3 : 2;
    const room = stripY - pV(34) - y;
    let subLines = sub ? r.wrap(sub, { family: 'Roboto', weight: '400', size: subSize }, iW).slice(0, subMax) : [];
    let hf;
    for (;;) {                                                 // drop sub lines before crushing the headline
        const subH = subLines.length ? subLines.length * subSize * 1.4 + pV(20) : 0;
        hf = r.fitFontSize(head, { family: 'Oswald', weight: '700' }, iW, Math.max(pV(90), room - subH), 1.03, { max: pT(86), min: 32 });
        if (!subLines.length || hf.size >= pT(46) || room - subH >= pV(240)) break;
        subLines = subLines.slice(0, -1);
    }
    r.as('headline', () => r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, y, iW, { color: pInk(bg), lineHeight: 1.03 }));
    y += hf.totalH + pV(20);
    if (subLines.length) r.drawLines(subLines, { family: 'Roboto', weight: '400', size: subSize }, pad, y, iW, { color: pSubInk(bg), lineHeight: 1.4 });
    // the writer, set off by a hairline (A) or held in its own panel (B)
    if (dark) {
        const padIn = pV(30), ph = stripH + padIn * 2;
        r.fillRoundRect(pad, stripY - padIn, iW, ph, 28, 'rgba(255,255,255,0.08)');
        pContribBlock(r, a, v, pad + padIn, stripY, iW - padIn * 2, ds, round, bg, acc.text, true);
    } else {
        r.strokeLine(pad, stripY - pV(22), W - pad, stripY - pV(22), PC.line, 2);
        pContribBlock(r, a, v, pad, stripY, iW, ds, round, bg, acc.text, true);
    }
    pUrlTop(r, v.url, bg);
    const cta = dark ? pSolid(bg, PC.red, PC.paper) : pSolid(bg, PC.red, PC.navy);
    pButton(r, pad, btnY, iW, v.cta || 'Read the article', cta.fill, cta.on);
}

// ===================== MERCH / STORE =====================
// Built from smesouthafrica.co.za/shop — product, price, and the two things that close a sale
// online in SA: shipping reach and payment trust.
function drawMerch(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();

    if (dir === 'b') { // Price hero — bold typographic, no photo needed
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
        r.radialGlow(W, H, 540, 'rgba(156,28,31,0.28)', 'rgba(156,28,31,0)');
        const acc = pSolid(PC.navy, PC.red, PC.paper);
        let y = pLogo(r, a, PC.navy);
        r.drawLines([String(v.eyebrow || 'Built for founders').toUpperCase()],
            { family: 'Oswald', weight: '700', size: 32 }, pad, y, iW, { color: acc.text }); y += pV(60);
        const pf = r.fitFontSize(String(v.price || 'R120'), { family: 'Oswald', weight: '900' }, iW, pV(220), 1.0, { max: pT(210), min: 90 });
        r.drawLines(pf.lines, { family: 'Oswald', weight: '900', size: pf.size }, pad, y, iW, { color: pInk(PC.navy), lineHeight: 1.0 });
        y += pf.totalH + pV(16);
        const nf = r.fitFontSize(String(v.name || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(160), 1.04, { max: pT(70), min: 34 });
        r.drawLines(nf.lines, { family: 'Oswald', weight: '700', size: nf.size }, pad, y, iW, { color: acc.text, lineHeight: 1.04 });
        y += nf.totalH + pV(34);
        [v.i1, v.i2, v.i3].forEach(t => { if (t) { pBullet(r, pad, y, t, acc.fill, pInk(PC.navy)); y += pV(82); } });
        r.drawLines([String(v.trust || 'SA-wide shipping · Secure checkout')],
            { family: 'Roboto', weight: '700', size: 28 }, pad, btnY - pV(52), iW, { color: pSubInk(PC.navy) });
        pButton(r, pad, btnY, iW, v.cta || 'Shop the collection →', acc.fill, acc.on);
        return;
    }

    if (dir === 'c') { // The collection — three products with prices, catalogue-style
        r.fillBg(PC.paper);
        const acc = pSolid(PC.paper, PC.red, PC.navy), cta = pSolid(PC.paper, PC.navy, PC.red);
        let y = pLogo(r, a, PC.paper) + pV(10);
        r.drawLines([String(v.eyebrow || 'The store is open').toUpperCase()],
            { family: 'Oswald', weight: '700', size: 32 }, pad, y, iW, { color: acc.text }); y += pV(58);
        const hf = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(200), 1.03, { max: pT(96), min: 44 });
        r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, y, iW, { color: pInk(PC.paper), lineHeight: 1.03 });
        y += hf.totalH + pV(40);
        // "Name | Price" rows — name left, price right, hairline between. Reads like a real list.
        const rowH = pV(104);
        [v.p1, v.p2, v.p3].forEach(item => {
            if (!item) return;
            const parts = String(item).split('|');
            const nm = (parts[0] || '').trim(), pr = (parts[1] || '').trim();
            r.rect(pad, y, 10, rowH - pV(28), acc.fill);
            r.drawLines([nm.toUpperCase()], { family: 'Oswald', weight: '700', size: 40 }, pad + 32, y + pV(8), iW - 32 - pV(180), { color: pInk(PC.paper) });
            if (pr) r.drawLines([pr], { family: 'Oswald', weight: '700', size: 44 }, pad, y + pV(6), iW, { color: acc.text, align: 'right' });
            r.strokeLine(pad, y + rowH - pV(18), W - pad, y + rowH - pV(18), pOn(PC.paper, 'rgba(255,255,255,0.14)', 'rgba(0,0,0,0.10)'), 2);
            y += rowH;
        });
        r.drawLines([String(v.trust || 'SA-wide shipping · Secure checkout')],
            { family: 'Roboto', weight: '700', size: 28 }, pad, btnY - pV(52), iW, { color: pSubInk(PC.paper) });
        pButton(r, pad, btnY, iW, v.cta || 'Shop the collection →', cta.fill, cta.on);
        return;
    }

    // A: Product drop — photo on top, price + name card below. The classic commerce post.
    r.fillBg(PC.paper);
    const accA = pSolid(PC.paper, PC.red, PC.navy);
    // The PHOTO yields to the COPY, not the other way round. Measure the text block first and give
    // the image whatever is left (capped at ~52% of the frame). A fixed 560px band pushed the
    // description off portrait entirely.
    const hasPic = !!a.featured;
    const priceF = { family: 'Oswald', weight: '700', size: pT(52) };
    const priceT = String(v.price || '');
    const chipW = priceT ? r.textWidth(priceT, priceF) + 52 : 0;
    const nameW = iW - (chipW ? chipW + 30 : 0);
    const nfA = r.fitFontSize(String(v.name || '').toUpperCase(), { family: 'Oswald', weight: '700' }, nameW, pV(190), 1.03, { max: pT(78), min: 36 });
    const subAll = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 38 }, iW);
    // Without a photo the name lives INSIDE the panel, so the block below it is only the sub.
    const textH = pV(44) + (hasPic ? nfA.totalH + pV(22) : 0) + Math.min(3, subAll.length) * 38 * 1.4 + pV(28);
    const imgH = Math.max(pV(300), Math.min(Math.round(H * (hasPic ? 0.52 : 0.6)), btnY - pV(52) - textH));
    if (hasPic) r.drawCover(a.featured, 0, 0, W, imgH, 0.5, 0.5, 0, 1);
    else {
        // No product shot yet: the NAME becomes the visual and is not repeated below, so the
        // panel reads as a deliberate typographic drop rather than a placeholder with a caption.
        r.linearGradient(0, 0, W, imgH, [[0, PC.navy], [1, PC.navy2]], 'br');
        const hf = r.fitFontSize(String(v.name || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, imgH - pV(180), 1.04, { max: pT(92), min: 40 });
        r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, (imgH - hf.totalH) / 2, iW, { color: pInk(PC.navy), align: 'center', lineHeight: 1.04 });
    }
    // Brand mark over the photo, top-left — a product post with no logo is somebody else's product.
    { const lg = a.logoW; if (lg) { r.ctx.save(); r.ctx.shadowColor = 'rgba(0,0,0,0.55)'; r.ctx.shadowBlur = 18; r.drawContain(lg, pad, pad - 8, 176, 50, { }); r.ctx.restore(); } }
    // kicker pill floats over the image, bottom-left — anchors the drop without hiding the product
    pPill(r, pad, imgH - (PG ? PG.pill : 64) - pV(28), v.kicker || 'New drop', accA.fill, accA.on);
    let y = imgH + pV(44);
    if (hasPic) {
        r.drawLines(nfA.lines, { family: 'Oswald', weight: '700', size: nfA.size }, pad, y, nameW, { color: pInk(PC.paper), lineHeight: 1.03 });
        // price chip, right-aligned on the first line of the name — only when a price is given
        if (priceT) {
            const ch = pT(52) + 34;
            r.fillRoundRect(W - pad - chipW, y - pV(6), chipW, ch, 14, accA.fill);
            r.drawLines([priceT], priceF, W - pad - chipW, y - pV(6) + 17, chipW, { color: accA.on, align: 'center' });
        }
        y += nfA.totalH + pV(22);
    }
    // The trust line is pinned above the CTA, so the sub only gets the lines that actually fit —
    // otherwise a long description printed straight through it.
    const trustY = btnY - pV(52);
    const subFits = Math.max(0, Math.floor((trustY - pV(16) - y) / (38 * 1.4)));
    r.drawLines(subAll.slice(0, subFits), { family: 'Roboto', weight: '400', size: 38 }, pad, y, iW, { color: pSubInk(PC.paper), lineHeight: 1.4 });
    r.drawLines([String(v.trust || 'SA-wide shipping · Secure checkout')],
        { family: 'Roboto', weight: '700', size: 28 }, pad, trustY, iW, { color: pSubInk(PC.paper) });
    pButton(r, pad, btnY, iW, v.cta || 'Shop the collection →', accA.fill, accA.on);
}
// Dedicated LANDSCAPE (LinkedIn 1200x628) layout — a real horizontal banner, not a squeezed square.
// Generic across all content types: logo, kicker, headline, sub, CTA laid out wide, with the design's
// colour family. Flow + fitFontSize + a bottom-anchored button guarantee no overlap.
// ===================== LANDSCAPE: CONTENT-LED LAYOUTS =====================
// Three layouts that are chosen by what the copy IS, not by which family it belongs to. The
// registry already carries the raw material — `big`/`price` figures on 9 directions, `quote` on 3,
// `i1..i3` three-point lists on 13 — and every one of them was being poured into the same
// headline-and-a-button banner. A number worth putting on a poster was being set at 92px next to a
// sub-heading; a three-point list was being flattened into prose. These render the content as the
// kind of creative it actually is, which is where the variety comes from: the same family produces
// visibly different posts across its directions, instead of one look repeated until it goes stale.

// A big figure is the strongest device in business creative. Set it as the hero and let the
// headline support it, rather than the other way round.
function lsStat(r, c) {
    const { W, H, pad, txt, subC, sub2, btnBg, big, bigLabel } = c;
    const colW = Math.round(W * 0.44), rightX = pad + colW + 56, rightW = W - rightX - pad;
    r.rect(pad + colW + 22, pad + 24, 3, H - pad * 2 - 48, pRgba(txt, 0.16));   // hairline divider

    // The figure is centred in the space BELOW the logo, not in the raw canvas. Centring on H alone
    // pushed a 240px numeral up under the mark — caught by the logo-clearance rule, which is the
    // one that exists precisely because a heading touching the logo has shipped before.
    const nTop = pad + 50 + 34, nBot = H - pad;
    // ONE LINE, ALWAYS. fitFontSize() wraps, and a wrapped hero figure is not a hero figure —
    // "R2.4bn" came back as "R2.4b" over "n". Shrink to fit the column's WIDTH instead.
    const nStr = String(big);
    let nSize = Math.min(240, Math.round((nBot - nTop) * 0.62));
    while (nSize > 56 && r.textWidth(nStr, { family: 'Oswald', weight: '900', size: nSize }) > colW) nSize -= 4;
    const labelH = bigLabel ? 48 : 0, ruleH = 30;
    let ny = nTop + Math.max(0, Math.round((nBot - nTop - nSize - labelH - ruleH) / 2));
    // The accent goes on a rule, not on the numeral: brand red set on brand navy is a weak enough
    // pairing that a 200px figure in it reads washed out, even though it clears the contrast bar.
    r.rect(pad, ny, 96, 10, sub2.fill); ny += ruleH;
    r.drawLines([nStr], { family: 'Oswald', weight: '900', size: nSize }, pad, ny, colW, { color: txt, lineHeight: 0.92 });
    if (bigLabel) {
        const lf = { family: 'Oswald', weight: '700', size: 30 };
        r.drawLines([String(bigLabel).toUpperCase()], lf, pad, ny + nSize + 16, colW, { color: subC });
    }

    const hf = r.fitFontSize(c.title, { family: 'Oswald', weight: '700' }, rightW, Math.round(H * 0.34), 1.05, { max: 58, min: 30 });
    const sf = { family: 'Roboto', weight: '400', size: 27 };
    const sl = c.sub ? r.wrap(c.sub, sf, rightW).slice(0, 3) : [];
    const subH = sl.length ? sl.length * sf.size * 1.35 + 18 : 0;
    const ctaH = c.cta ? 92 : 0;
    let y = Math.round((H - (hf.totalH + subH + ctaH)) / 2);
    r.as('headline', () => r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, rightX, y, rightW, { color: txt, lineHeight: 1.05 }));
    y += hf.totalH + 18;
    if (sl.length) { r.drawLines(sl, sf, rightX, y, rightW, { color: subC, lineHeight: 1.35 }); y += subH; }
    if (c.cta) {
        const bf = { family: 'Oswald', weight: '700', size: 30 }, t = c.cta;
        const bw = r.textWidth(t, bf) + 68;
        r.fillRoundRect(rightX, y + 8, bw, 74, 12, btnBg);
        r.as('cta', () => r.drawLines([t], bf, rightX, y + 8 + 22, bw, { color: pInk(btnBg), align: 'center' }));
    }
    if (c.urlT) r.drawLines([c.urlT], { family: 'Oswald', weight: '700', size: 22 }, pad, H - pad - 4, W - pad * 2, { color: subC, align: 'right' });
}

// A pull quote wants air and a mark, not a headline slot.
function lsQuote(r, c) {
    const { W, H, pad, txt, subC, sub2 } = c;
    const colW = Math.round(W * 0.78);
    // The quotation mark as artwork, set large and low-contrast behind the opening line.
    r.drawLines(['“'], { family: 'Oswald', weight: '900', size: 210 }, pad - 8, pad + 4, 260, { color: pRgba(sub2.fill, 0.5) });

    const qf = r.fitFontSize(c.quote, { family: 'Oswald', weight: '700' }, colW, Math.round(H * 0.42), 1.12, { max: 62, min: 30 });
    const who = String(c.speaker || '').toUpperCase(), role = String(c.role || '');
    const attrH = who ? 76 : 0;
    let y = Math.round((H - qf.totalH - attrH) / 2) + 22;
    r.as('headline', () => r.drawLines(qf.lines, { family: 'Oswald', weight: '700', size: qf.size }, pad + 96, y, colW, { color: txt, lineHeight: 1.12 }));
    y += qf.totalH + 26;
    if (who) {
        r.rect(pad + 96, y + 12, 56, 6, sub2.fill);
        r.drawLines([who], { family: 'Oswald', weight: '700', size: 28 }, pad + 172, y, colW, { color: txt });
        if (role) r.drawLines([role], { family: 'Roboto', weight: '400', size: 24 }, pad + 172, y + 34, colW, { color: subC });
    }
    if (c.cta) {
        const bf = { family: 'Oswald', weight: '700', size: 28 };
        r.as('cta', () => r.drawLines([c.cta + '  →'], bf, pad + 96, H - pad - 30, Math.round(W * 0.5), { color: sub2.text || txt }));
    }
    if (c.urlT) r.drawLines([c.urlT], { family: 'Oswald', weight: '700', size: 22 }, pad, H - pad - 26, W - pad * 2, { color: subC, align: 'right' });
}

// Three points, drawn as three things. A numbered row reads as a carousel promise in one frame and
// is the format business audiences actually stop for.
function lsList(r, c) {
    const { W, H, pad, txt, subC, sub2, btnBg, items } = c;
    const cardH = 176, cardY = H - pad - cardH, gap = 22;
    const cardW = Math.round((W - pad * 2 - gap * 2) / 3);

    // Header: kicker, headline left; the ask parked at the right so the row below stays clean.
    let hy = pad + 78;
    if (c.kicker) {
        const kf = { family: 'Oswald', weight: '700', size: 26 };
        const kw = r.textWidth(c.kicker, kf) + 40, kh = 42;
        r.fillRoundRect(pad, hy, kw, kh, kh / 2, sub2.fill);
        r.drawLines([c.kicker], kf, pad, hy + (kh - kf.size) / 2 + 2, kw, { color: pInk(sub2.fill), align: 'center' });
        hy += kh + 18;
    }
    // MEASURE THE BUTTON FIRST. Giving the headline a flat 60% and sizing the button afterwards
    // meant a long CTA grew leftwards into the headline column and was painted over it — the button
    // is a fill drawn after the type, which is exactly what the occlusion rule flags.
    const bf = { family: 'Oswald', weight: '700', size: 28 }, bh = 70;
    const bw = c.cta ? Math.min(Math.round(W * 0.34), r.textWidth(c.cta, bf) + 60) : 0;
    const headW = c.cta ? (W - pad * 2 - bw - 36) : (W - pad * 2);
    const hf = r.fitFontSize(c.title, { family: 'Oswald', weight: '700' }, headW, cardY - hy - 34, 1.04, { max: 62, min: 30 });
    r.as('headline', () => r.drawLines(hf.lines, { family: 'Oswald', weight: '700', size: hf.size }, pad, hy, headW, { color: txt, lineHeight: 1.04 }));
    if (c.cta) {
        const bx = W - pad - bw, by = hy + Math.max(0, Math.round((hf.totalH - bh) / 2));
        r.fillRoundRect(bx, by, bw, bh, 12, btnBg);
        r.as('cta', () => r.drawLines([c.cta], bf, bx, by + 20, bw, { color: pInk(btnBg), align: 'center' }));
        if (c.urlT) r.drawLines([c.urlT], { family: 'Oswald', weight: '700', size: 20 }, bx - 240, by + bh + 14, bw + 240, { color: subC, align: 'right' });
    }

    // The row. Cards are painted first, every line of type after — nothing can land under a panel.
    for (let i = 0; i < 3; i++) {
        const x = pad + i * (cardW + gap);
        r.fillRoundRect(x, cardY, cardW, cardH, 14, pRgba(txt, 0.07));
        r.rect(x, cardY, cardW, 5, sub2.fill);
    }
    for (let i = 0; i < 3; i++) {
        const x = pad + i * (cardW + gap), inner = cardW - 44;
        r.drawLines(['0' + (i + 1)], { family: 'Oswald', weight: '900', size: 34 }, x + 22, cardY + 24, inner, { color: sub2.text || txt });
        const tf = { family: 'Roboto', weight: '500', size: 24 };
        const tl = r.wrap(String(items[i] || ''), tf, inner).slice(0, 3);
        r.drawLines(tl, tf, x + 22, cardY + 74, inner, { color: subC, lineHeight: 1.32 });
    }
}

function drawLandscape(r, type, dir, v, a) {
    const W = r.w, H = r.h, key = type + '.' + dir;
    // ESTABLISH OUR OWN GEOMETRY. PG is worker-global and the worker outlives every render, so
    // reading it without setting it means inheriting whatever the LAST canvas left behind. This
    // function calls pSafeB() — which is 260px on a 9:16 story and 0 everywhere else — so after a
    // single story preview, every landscape pinned its CTA 260px too high, straight through the
    // headline, for the rest of the session. drawPremium() has always called pGeom() as its first
    // act; this entry point silently did not. Any top-level draw entry MUST set its own geometry.
    // CI never caught it because the suite renders square -> portrait -> landscape -> story, and
    // the only order that breaks it is story -> landscape, which the fixture never produced.
    pGeom(W, H);
    if (FRESH[type + '.' + dir]) return FRESH[type + '.' + dir](r, v || {}, a || {});   // December 2026 designs lay out their own landscape (F3)
    if (self.R26_DRAW && self.R26_DRAW(r, type, dir, v || {}, a || {})) return;   // gated 2026 families (installR26)
    if (type === 'contributor') return drawContributor(r, dir, v || {}, a || {});   // lays out its own landscape (writer panel)
    if ((type === 'providers' && (dir === 'a' || dir === 'd')) || (type === 'findpros' && (dir === 'c' || dir === 'd')))
        return drawPremium(r, type, dir, v || {}, a || {});                          // the Serv 2026 designs draw their own wide layout
    const pad = 70;
    r.ctx.textBaseline = 'top';
    const light = ['solutions.c', 'newsletter.b', 'resources.b', 'providers.c', 'findpros.a', 'findpros.b', 'podcast.b', 'merch.a', 'merch.c', 'feature.a', 'feature.b', 'feature.d', 'founder.b', 'founder.c', 'roundup.a', 'roundup.b'].indexOf(key) !== -1;
    const red = ['funding.b', 'newsletter.c'].indexOf(key) !== -1;
    // The background colour comes from the BRAND (PC.navy === brand secondary), so it is not safe
    // to assume it's dark — a brand with a light secondary produced white-on-white. Text colour is
    // therefore derived from the actual background luminance, for every brand, forever.
    let bgRef, barC = PC.red, btnBg = PC.red;
    if (red) { r.linearGradient(0, 0, W, H, [[0, PC.red], [1, pShade(PC.red, -0.2)]], 'br'); r.radialGlow(0, H, 440, 'rgba(10,44,61,0.4)', 'rgba(10,44,61,0)'); bgRef = PC.red; barC = PC.navy; btnBg = PC.navy; }
    else if (light) { r.fillBg(PC.paper); bgRef = PC.paper; barC = PC.red; btnBg = PC.red; }
    else { r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br'); r.radialGlow(W, 0, 460, 'rgba(156,28,31,0.28)', 'rgba(156,28,31,0)'); bgRef = PC.navy; }
    const txt = pInk(bgRef), subC = pSubInk(bgRef), logo = pIsLight(bgRef) ? a.logoC : a.logoW;
    // The old free-floating `accent` colour for the kicker is gone: it is a filled pill now, whose
    // colour comes from pSolid() and whose label comes from pInk() of that fill — both brand-safe
    // by construction, instead of an accent that had to be contrast-corrected after the fact.
    if (pContrast(barC, bgRef) < 1.6) barC = pInk(bgRef);
    // NOTE: the logo is drawn further down, once, at the type column's x — see `colX`. It used to
    // be drawn here at `pad` as well, which put two marks on every landscape. On the panel and band
    // layouts colX === pad, so the two landed pixel-perfect on top of each other and nothing looked
    // wrong; only the spine layouts (merch, solutions, resources, glossary) inset the column by 24px
    // and showed the double. An invisible duplicate is still a duplicate.
    const kicker = String(v.eyebrow || v.pill || v.show || '').toUpperCase();
    // Some designs carry their headline under another key (findpros.c = category, merch = name,
    // podcast.b = quote). Missing them here rendered a banner with NO headline at all.
    // `term` is the Glossary families' headline (glossary/a and /b have no `head` at all). Leaving
    // it out rendered those two as an eyebrow and a CTA button over empty space — the same defect
    // this list already exists to prevent, recurring the moment a family was added without one of
    // the known keys. The live guardrails in Studio are what surfaced it.
    const title = String(v.head || v.quote || v.category || v.name || v.big || v.term || '').toUpperCase();
    // Secondary line: the design's own concrete proof, not just the generic sub.
    const sub = String(v.sub || v.count || v.price || v.guest || v.definition || v.truth || '');
    const cta = v.cta || '';
    // A product/guest shot earns a right-hand image panel — a wide banner with a photo out-performs
    // a wall of type, and the text column narrows so nothing collides.
    const hasPic = !!a.featured;
    const picW = hasPic ? Math.round(W * 0.34) : 0;
    if (hasPic) {
        r.drawCover(a.featured, W - picW, 0, picW, H, 0.5, 0.45, 0, 1);
        // Blend the photo's left edge INTO the background, painting only INSIDE the photo. Fading
        // the other way (a bg-coloured wash reaching leftwards) laid a flat colour over the page's
        // own gradient and produced a hard vertical step. The stop is the bg's own RGB at alpha 0 —
        // 'rgba(0,0,0,0)' would interpolate through black and grey the seam.
        const fadeW = 150;
        r.linearGradient(W - picW, 0, fadeW, H, [[0, pRgba(bgRef, 1)], [1, pRgba(bgRef, 0)]], 'right');
    }
    const urlT = String(v.url || BRAND.url || '');

    // ---- THREE LAYOUTS, NOT ONE ---------------------------------------------------------------
    // Every family used to render the identical left-aligned stack in landscape: kicker, rule,
    // headline, sub, button bottom-left — with the right third of a 1200x628 banner left empty.
    // Twelve families, one look, and the emptiest part of the canvas is the part LinkedIn shows
    // biggest. The layout is now chosen per FAMILY (not per direction), so a family keeps a
    // recognisable landscape identity while the set as a whole stops looking like one template:
    //
    //   spine  a full-height accent edge, type running the width. Quietest — for the families
    //          whose copy is long and wants the room.
    //   panel  type left, a solid accent block holding the CTA down the right third. Fills the
    //          dead space with the ask, which is the one thing that column should be doing.
    //   band   headline dominant up top, a full-width accent band across the foot carrying the
    //          CTA and the URL on one baseline. The most poster-like of the three.
    //
    // A photo always wins the right third, so a photo family falls back to `spine` — otherwise the
    // panel and the picture would be fighting over the same pixels.
    const LS_LAYOUT = {
        funding: 'panel', solutions: 'spine', newsletter: 'band', resources: 'spine',
        providers: 'panel', findpros: 'band', podcast: 'panel', merch: 'spine',
        feature: 'band', hub: 'panel', glossary: 'spine', webinar: 'band', founder: 'band', roundup: 'spine'
    };
    const sub2 = pSolid(bgRef, PC.red);          // a block colour that is legible against this bg

    // CONTENT LEADS. Before falling back to the family's house layout, look at what this direction
    // actually holds: a figure, a quotation, or a three-point list each deserve to be SET as that
    // thing. A photo still takes the right third, so a photo direction keeps the type-left form.
    const bigT = String(v.big || v.price || v.count || '').trim();
    const quoteT = String(v.quote || '').trim();
    // Some families (newsletter.b, roundup) store i1/i2/i3 as "Bold headline|Regular detail" —
    // their own draw functions split on '|' before rendering, but this generic landscape fallback
    // never did, so a pipe-convention family landing here (any direction with both a headline AND
    // all three items filled) printed the raw "headline|detail" string with the pipe on-canvas.
    // The list card is compact, so only the punchier half (before the pipe) belongs here.
    const items = [v.i1, v.i2, v.i3].map(function (x) { return String(x == null ? '' : x).trim().split('|')[0].trim(); });
    const hasList = items.filter(Boolean).length === 3;
    const ctx = {
        W: W, H: H, pad: pad, bgRef: bgRef, txt: txt, subC: subC, barC: barC, btnBg: btnBg, sub2: sub2,
        kicker: kicker, title: title, sub: sub, cta: String(cta || '').toUpperCase(), urlT: urlT,
        big: bigT, bigLabel: v.bigLabel || v.label || '', quote: quoteT,
        speaker: v.speaker || v.guest || v.name || '', role: v.role || '', items: items
    };
    // Decide FIRST, draw second. Drawing the logo before knowing whether a content layout applies
    // left it on the canvas when none did, and the family layout below then drew its own — the
    // exact double-logo this pass is fixing, reintroduced two lines from the fix. The duplicate-art
    // rule caught it on 38 designs; without that rule it would have shipped invisible again.
    const contentLayout = !hasPic && title
        ? (quoteT ? 'quote'                                        // a quote IS the design
          : (bigT && bigT.length <= 12) ? 'stat'                   // a figure short enough to be a hero
          : hasList ? 'list' : null)
        : null;
    if (contentLayout) {
        if (logo) r.drawContain(logo, pad, pad, 200, 50, {});
        if (contentLayout === 'quote') lsQuote(r, ctx);
        else if (contentLayout === 'stat') lsStat(r, ctx);
        else lsList(r, ctx);
        return;
    }
    const layout = hasPic ? 'spine' : (LS_LAYOUT[type] || 'spine');

    // Geometry per layout: the type column, and where the foot furniture sits.
    let colX = pad, colW, btnY, bandH = 0, panelX = 0, panelW = 0;
    if (layout === 'panel') {
        panelW = Math.round(W * 0.34); panelX = W - panelW;
        colW = panelX - pad - 40;
        btnY = H - pad - 92;                      // unused by this layout; kept for the sub's floor
    } else if (layout === 'band') {
        bandH = 116;
        colW = hasPic ? W - picW - pad * 2 - 30 : W - pad * 2;
        btnY = H - bandH;
    } else {
        colX = pad + 24;                          // clear the spine
        colW = (hasPic ? W - picW - colX - pad - 30 : W - colX - pad);
        btnY = H - pad - 92;
    }

    // Decoration is drawn BEFORE any type. A fill that lands on existing text is what the render
    // suite calls occlusion, and the only reliable way never to trip it is to paint first.
    if (layout === 'spine') r.rect(0, 0, 14, H, sub2.fill);
    if (layout === 'panel') {
        r.rect(panelX, 0, panelW, H, sub2.fill);
        // A hairline of the page colour keeps the block from looking pasted on.
        r.rect(panelX, 0, 3, H, pRgba(bgRef, 0.35));
    }
    if (layout === 'band') r.rect(0, H - bandH, W, bandH, sub2.fill);

    if (logo) r.drawContain(logo, colX, pad, 200, 50, { });

    // MEASURE, THEN PLACE. The old landscape started the type at a fixed y and let it end wherever
    // it ended, so short copy left a quarter of the canvas dead under the sub while long copy ran
    // at the floor. Everything is measured first and the block is centred in the space between the
    // logo and whatever furniture owns the foot, so a one-line headline and a three-line one are
    // both composed rather than merely fitted.
    const kf = { family: 'Oswald', weight: '700', size: 28 };
    const sf = { family: 'Roboto', weight: '400', size: 32 };
    const kickH = kicker ? 46 + 26 : 40;
    const topLimit = pad + 50 + 40;                                   // clear of the logo
    const botLimit = (layout === 'band') ? H - bandH - 30
                   : (layout === 'panel') ? H - pad
                   : btnY - 30;
    // Measure the sub BEFORE budgeting the headline. Reserving a flat ~100px for it was a guess,
    // and two lines of 32px actually need 104 — so on long copy the block ran past its floor and
    // the foot band was painted across the last line of the sub.
    const subLines = sub ? r.wrap(sub, sf, colW).slice(0, 2) : [];
    const subH = subLines.length ? Math.round(subLines.length * sf.size * 1.35) + 18 : 0;
    const availH = Math.max(120, (botLimit - topLimit) - kickH - subH);
    const fit = r.fitFontSize(title, { family: 'Oswald', weight: '700' }, colW, availH, 1.03, { max: 92, min: 34 });
    const blockH = kickH + fit.totalH + subH;
    let y = topLimit + Math.max(0, Math.round((botLimit - topLimit - blockH) / 2));

    if (kicker) {
        // A filled pill reads as a label; plain accent text at 30px read as a stray line, and on a
        // light background the accent had to be dimmed so far to stay legible it stopped being one.
        const kw = r.textWidth(kicker, kf) + 44, kh = 46;
        r.fillRoundRect(colX, y, kw, kh, kh / 2, sub2.fill);
        r.drawLines([kicker], kf, colX, y + (kh - kf.size) / 2 + 2, kw, { color: pInk(sub2.fill), align: 'center' });
        y += kh + 26;
    } else {
        r.rect(colX, y + 14, 110, 10, barC); y += 40;
    }
    r.as('headline', () => r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, colX, y, colW, { color: txt, lineHeight: 1.03 }));
    y += fit.totalH + 18;
    if (subLines.length) r.drawLines(subLines, sf, colX, y, colW, { color: subC, lineHeight: 1.35 });

    // ---- the ask ------------------------------------------------------------------------------
    const ctaF = { family: 'Oswald', weight: '700', size: 32 };
    const ctaT = String(cta || '').toUpperCase();
    if (layout === 'panel') {
        // Centred in the accent column: CTA on a contrasting chip, the URL beneath it.
        const inner = panelW - 56;
        const chipBg = pInk(sub2.fill);                  // white on red, ink on a light accent
        if (ctaT) {
            // Wrap to the chip's INNER width, not its full width, or the label sits flush against
            // its own rounded corners.
            const lines = r.wrap(ctaT, ctaF, inner - 36);
            const chipH = Math.max(80, lines.length * 40 + 40);
            const chipY = Math.round(H / 2 - chipH / 2);
            r.fillRoundRect(panelX + 28, chipY, inner, chipH, 12, chipBg);
            r.as('cta', () => r.drawLines(lines, ctaF, panelX + 28, chipY + (chipH - lines.length * 38) / 2, inner, { color: sub2.fill, align: 'center', lineHeight: 1.2 }));
            if (urlT) {
                let us = 24;
                while (us > 15 && r.textWidth(urlT, { family: 'Oswald', weight: '700', size: us }) > inner) us -= 1;
                r.drawLines([urlT], { family: 'Oswald', weight: '700', size: us }, panelX + 28, chipY + chipH + 22, inner, { color: pInk(sub2.fill), align: 'center' });
            }
        }
    } else if (layout === 'band') {
        // One baseline across the foot: the ask on the left, the address on the right.
        const bandInk = pInk(sub2.fill), midY = H - bandH + Math.round((bandH - 34) / 2);
        if (ctaT) r.as('cta', () => r.drawLines([ctaT + '  →'], ctaF, pad, midY, Math.round(W * 0.6), { color: bandInk }));
        if (urlT) {
            const uf = { family: 'Oswald', weight: '700', size: 26 };
            const railX = Math.round(W * 0.6), railW = W - pad - railX;
            if (r.textWidth(urlT, uf) <= railW) r.drawLines([urlT], uf, railX, midY + 4, railW, { color: pRgba(bandInk, 0.82), align: 'right' });
        }
    } else {
        // spine: a real button bottom-left, the address on the rail to its right.
        let btnW = 0;
        if (ctaT) {
            btnW = r.textWidth(ctaT, ctaF) + 76;
            r.fillRoundRect(colX, btnY, btnW, 80, 12, btnBg);
            r.as('cta', () => r.drawLines([ctaT], ctaF, colX, btnY + 24, btnW, { color: pInk(btnBg), align: 'center' }));
        }
        if (urlT) {
            const railX = colX + btnW + 24, railW = (colX + colW) - railX;
            let us = 26;
            while (us > 18 && r.textWidth(urlT, { family: 'Oswald', weight: '700', size: us }) > railW) us -= 2;
            if (r.textWidth(urlT, { family: 'Oswald', weight: '700', size: us }) <= railW)
                r.drawLines([urlT], { family: 'Oswald', weight: '700', size: us }, railX, btnY + 40 - us / 2, railW, { color: subC, align: 'right' });
        }
    }
}
// SME logo top-left (light=true → colour logo for light backgrounds; else white). Returns the y to
// start content below the logo, so every premium creative is branded like the default creative.
// `on` is the background the logo sits on: pass the actual colour (preferred — the colour logo is
// then chosen from real luminance, which matters because PC.navy comes from the Brand Kit and may
// be light) or a boolean for the legacy call style.
function pLogoPick(assets, on) {
    const light = (typeof on === 'string') ? pIsLight(on) : !!on;
    return light ? assets.logoC : assets.logoW;
}
// LOGO CLEARANCE. The mark sits at pad-8 with a 50px box, so it ends at pad+42. Returning
// pad+50+pV(20) left barely 28px of air and the first heading read as if it were touching the logo.
// The gap lives here, once, so every family gets it — the alternative is fixing one design per
// report forever. Enforced by the render tests (checkLogoClearance in smoke.html).
const LOGO_GAP = 46;
function pLogo(r, assets, on) {
    const pad = pTop(), lg = pLogoPick(assets, on);
    if (lg) r.drawContain(lg, pPad(), pad - 8, 176, 50, { });
    return pad + 50 + pV(LOGO_GAP);
}
function pLogoC(r, assets, on) {
    const W = r.w, pad = pTop(), lg = pLogoPick(assets, on);
    if (lg) r.drawContain(lg, (W - 200) / 2, pad - 8, 200, 54, { });
    return pad + 54 + pV(LOGO_GAP - 6);   // centred marks read slightly tighter, so a touch less
}
// shared premium helpers
function pBorderItem(r, x, y, w, bold, text, bar) {
    r.rect(x, y, 10, 76, bar);
    r.drawLines([String(bold || '')], { family: 'Roboto', weight: '700', size: 36 }, x + 30, y + 2, w - 30, { color: '#0a2c3d' });
    const wr = r.wrap(String(text || ''), { family: 'Roboto', weight: '400', size: 34 }, w - 30);
    r.drawLines(wr, { family: 'Roboto', weight: '400', size: 34 }, x + 30, y + 44, w - 30, { color: '#1e293b', lineHeight: 1.3 });
}
function pFoot(r, leftText, rightText, light, rightColor) { pFootAt(r, r.h - pPad() - pSafeB() - 30, leftText, rightText, light, rightColor); }
// Explicit-y variant. Designs whose CTA is pinned to the bottom (btnY) must put their footer ABOVE
// the button — pFoot's default y lands inside it, which is how "serv.co.za" ended up printed
// across the Compare Quotes button.
function pFootAt(r, y, leftText, rightText, light, rightColor) {
    const pad = pPad(), iW = r.w - pad * 2;
    r.drawLines([String(leftText || '')], { family: 'Oswald', weight: '700', size: 28 }, pad, y, iW - 200, { color: light ? PC.slate : 'rgba(255,255,255,0.7)' });
    if (rightText) r.drawLines([String(rightText)], { family: 'Oswald', weight: '700', size: 28 }, pad, y, iW, { color: rightColor || PC.red, align: 'right' });
}
function drawFunding(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();
    if (dir === 'b') {
        r.linearGradient(0, 0, W, H, [[0, PC.red], [1, '#7d1518']], 'br');
        r.radialGlow(0, H, 500, 'rgba(10,44,61,0.45)', 'rgba(10,44,61,0)');
        let y = pLogo(r, a, PC.red);   // this direction's background is the brand PRIMARY, not navy
        r.drawLines([String(v.pill || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 32 }, pad, y, iW, { color: PC.off }); y += pV(58);
        // The card is pinned above the CTA while headline + sub flow down from the logo — and
        // nothing stopped the two meeting. On Square the DEFAULT copy's last sub line was drawn
        // under the card. Measure first: shrink the headline box, then the sub size, until the
        // text clears the card; if even the tightest setting can't, drop sub lines rather than
        // bury them.
        const cardH = pV(200), cardY = btnY - pV(40) - cardH, textLimit = cardY - pV(28);
        let fit = null, sub = [], subSize = 40;
        search:
        for (const sz of [40, 36, 33]) {
            for (const boxH of [pV(260), pV(210), pV(170), pV(140)]) {
                fit = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, boxH, 1.04, { max: pT(86), min: 42 });
                sub = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: sz }, iW); subSize = sz;
                if (y + fit.totalH + pV(22) + sub.length * sz * 1.45 <= textLimit) break search;
            }
        }
        r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, pad, y, iW, { color: PC.white, lineHeight: 1.04 }); y += fit.totalH + pV(22);
        while (sub.length && y + sub.length * subSize * 1.45 > textLimit) sub = sub.slice(0, -1);
        r.drawLines(sub, { family: 'Roboto', weight: '400', size: subSize }, pad, y, iW, { color: PC.off, lineHeight: 1.45 });
        r.fillRoundRect(pad, cardY, iW, cardH, 30, PC.paper);
        r.drawLines([String(v.cardk || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 30 }, pad + 40, cardY + pV(38), iW - 80, { color: pAccentText(PC.paper, PC.red) });
        r.drawLines([String(v.cardh || '')], { family: 'Oswald', weight: '700', size: 50 }, pad + 40, cardY + pV(82), iW - 80, { color: pInk(PC.paper) });
        r.drawLines([String(v.cards || '')], { family: 'Roboto', weight: '400', size: 34 }, pad + 40, cardY + pV(146), iW - 80, { color: PC.slate });
        { const cta = pSolid(PC.paper, PC.navy, PC.red); pButton(r, pad, btnY, iW, v.cta || 'Get matched today →', cta.fill, cta.on); } return;
    }
    if (dir === 'c') {
        // Big Number — research-driven: concrete number + trust + speed + urgent CTA (out-converts a generic estimator).
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
        r.radialGlow(W / 2, H, 620, 'rgba(156,28,31,0.32)', 'rgba(156,28,31,0)');
        let y = pLogoC(r, a, PC.navy) + pV(4);
        r.drawLines(['BUSINESS FUNDING'], { family: 'Oswald', weight: '700', size: 30 }, 0, y, W, { color: PC.off, align: 'center' }); y += pV(66);
        // hero number
        r.drawLines(['UP TO'], { family: 'Oswald', weight: '700', size: 34 }, 0, y, W, { color: 'rgba(255,255,255,0.55)', align: 'center' }); y += pV(44);
        const bf = r.fitFontSize(String(v.big || 'R5 Million').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(200), 1.0, { max: pT(168), min: 80 });
        r.drawLines(bf.lines, { family: 'Oswald', weight: '700', size: bf.size }, 0, y, W, { color: '#fff', align: 'center', lineHeight: 1.0 }); y += bf.totalH + pV(18);
        r.drawLines(r.wrap(String(v.head || ''), { family: 'Oswald', weight: '700', size: 44 }, iW), { family: 'Oswald', weight: '700', size: 44 }, 0, y, W, { color: '#ffffff', align: 'center', lineHeight: 1.1 });
        // speed chip (pill, centered)
        y = btnY - pV(190);
        { const t = String(v.speed || '').toUpperCase(), f = { family: 'Oswald', weight: '700', size: 26 }, w = r.textWidth(t, f) + 60; r.fillRoundRect((W - w) / 2, y, w, 58, 29, 'rgba(255,255,255,0.08)'); r.ctx.save(); r.ctx.strokeStyle = 'rgba(0,224,143,0.7)'; r.ctx.lineWidth = 2; r.roundRectPath((W - w) / 2, y, w, 58, 29); r.ctx.stroke(); r.ctx.restore(); r.drawLines([t], f, (W - w) / 2, y + 16, w, { color: '#00e08f', align: 'center' }); }
        // trust line
        r.drawLines([String(v.trust || '')], { family: 'Roboto', weight: '700', size: 28 }, 0, btnY - pV(96), W, { color: 'rgba(255,255,255,0.7)', align: 'center' });
        pButton(r, pad + 40, btnY, iW - 80, v.cta || 'Apply now →', PC.red, pInk(PC.red)); return;
    }
    if (dir === 'e') {
        // The Editorial Brief — every other direction in this family is a navy gradient with a
        // pill and a rounded red button; this is the one deliberately different silhouette: paper
        // background, a serif headline (Newsreader — a second face only this direction uses, loaded
        // with the other fonts in studio.html), and a sharp-cornered button instead of the house pill+rounded-rect.
        r.fillBg(PC.paper);
        let y = pLogo(r, a, PC.paper);
        r.rect(pad, y, 64, 5, PC.red); y += pV(30);
        r.drawLines([String(v.pill || '').toUpperCase()], { family: 'Oswald', weight: '700', size: pT(26) }, pad, y, iW, { color: pAccentText(PC.paper, PC.red) }); y += pV(48);
        const fit = r.fitFontSize(String(v.head || ''), { family: 'Newsreader', weight: '600' }, iW, pV(260), 1.08, { max: pT(84), min: 44 });
        r.drawLines(fit.lines, { family: 'Newsreader', weight: '600', size: fit.size }, pad, y, iW, { color: PC.ink, lineHeight: 1.08 }); y += fit.totalH + pV(26);
        const sub = r.wrap(String(v.sub || ''), { family: 'Inter', weight: '400', size: 38 }, iW);
        r.drawLines(sub, { family: 'Inter', weight: '400', size: 38 }, pad, y, iW, { color: PC.slate, lineHeight: 1.45 }); y += sub.length * 38 * 1.45 + pV(34);
        // Bullets as thin rules + numerals instead of the house red-square marker — quieter, more
        // editorial, still scannable at a glance. Measure each item's REAL wrapped height before
        // deciding it fits, the way pBullets() already does elsewhere — a fixed per-item step here
        // guessed too conservatively and dropped a bullet that had visible room left below it.
        {
            const bf = { family: 'Inter', weight: '500', size: 32 };
            const limitY = btnY - pV(40);
            const items = [v.b1, v.b2, v.b3].filter(Boolean);
            for (let i = 0; i < items.length; i++) {
                const lines = r.wrap(String(items[i]), bf, iW - 64);
                const h = Math.max(40, lines.length * 32 * 1.3) + pV(26);
                if (y + h > limitY) break;
                r.drawLines([String(i + 1)], { family: 'Newsreader', weight: '600', size: pT(30) }, pad, y, 56, { color: pAccentText(PC.paper, PC.red) });
                r.drawLines(lines, bf, pad + 64, y + 4, iW - 64, { color: PC.ink, lineHeight: 1.3 });
                y += h;
            }
        }
        r.rect(pad, btnY, iW, pBtnH(), PC.navy);
        { const f = { family: 'Inter', weight: '700', size: 34 }; r.drawLines([String(v.cta || 'Read the brief →')], f, pad, btnY + (pBtnH() - f.size) / 2, iW, { color: pInk(PC.navy), align: 'center' }); }
        r.drawLines([String(v.url || '')], { family: 'Inter', weight: '500', size: 26 }, pad, btnY - pV(38), iW, { color: PC.slate });
        return;
    }
    // A: The Product Spec (navy)
    r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
    r.radialGlow(W, 0, 470, 'rgba(156,28,31,0.28)', 'rgba(156,28,31,0)');
    let y = pLogo(r, a, PC.navy);
    y += pPill(r, pad, y, v.pill, PC.red, pInk(PC.red)) + pV(34);
    const fit = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(240), 1.02, { max: pT(96), min: 46 });
    r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, pad, y, iW, { color: PC.white, lineHeight: 1.02 }); y += fit.totalH + pV(20);
    const sub = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 40 }, iW);
    r.drawLines(sub, { family: 'Roboto', weight: '400', size: 40 }, pad, y, iW, { color: PC.cbd, lineHeight: 1.4 }); y += sub.length * 40 * 1.4 + pV(30);
    // The bullet stack grows with the copy above it, so with a long sub it used to run underneath
    // the CTA. Tighten the step to whatever actually fits between here and the button, and stop
    // rather than draw a bullet that would be buried.
    {
        const items = [v.b1, v.b2, v.b3].filter(Boolean);
        if (items.length) {
            const room = (btnY - pV(52)) - pV(16) - y;
            const step = Math.max(PG ? PG.bul + 8 : 66, Math.min(pV(84), Math.floor(room / items.length)));
            items.forEach(b => { if (y + step <= btnY - pV(52)) { pBullet(r, pad, y, b, PC.red, PC.f8); y += step; } });
        }
    }
    pButton(r, pad, btnY - pV(52), iW, v.cta || 'Check eligibility →', PC.red, pInk(PC.red));
    r.strokeLine(pad, H - pad - pSafeB() - 44, W - pad, H - pad - pSafeB() - 44, 'rgba(255,255,255,0.1)', 2);
    r.drawLines([String(v.url || '')], { family: 'Oswald', weight: '700', size: 28 }, pad, H - pad - pSafeB() - 30, iW, { color: 'rgba(255,255,255,0.7)' });
}
function drawSolutions(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();
    if (dir === 'b') { // The Verdict — head-to-head comparison (unique split composition)
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
        let y = pLogo(r, a, PC.navy);
        r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 30 }, pad, y, iW, { color: '#ff6b4a' }); y += pV(54);
        r.drawLines(r.wrap(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700', size: 60 }, iW), { family: 'Oswald', weight: '700', size: 60 }, pad, y, iW, { color: PC.white, lineHeight: 1.06 }); y += pV(150);
        // split VS panel
        const panelY = y, panelH = pV(230), mid = W / 2, gap = 14;
        r.fillRoundRect(pad, panelY, mid - pad - gap, panelH, 22, 'rgba(255,255,255,0.06)');
        r.fillRoundRect(mid + gap, panelY, mid - pad - gap, panelH, 22, PC.red);
        r.drawLines([String(v.vsLeft || 'A')], { family: 'Oswald', weight: '700', size: 68 }, pad, panelY + (panelH - 68) / 2, mid - pad - gap, { color: PC.white, align: 'center' });
        r.drawLines([String(v.vsRight || 'B')], { family: 'Oswald', weight: '700', size: 68 }, mid + gap, panelY + (panelH - 68) / 2, mid - pad - gap, { color: pInk(PC.red), align: 'center' });
        r.fillRoundRect(mid - 46, panelY + panelH / 2 - 46, 92, 92, 46, '#fff');
        r.drawLines(['VS'], { family: 'Oswald', weight: '700', size: 40 }, mid - 46, panelY + panelH / 2 - 26, 92, { color: pInk('#ffffff'), align: 'center' });
        const sub = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 36 }, iW);
        r.drawLines(sub, { family: 'Roboto', weight: '400', size: 36 }, pad, panelY + panelH + pV(34), iW, { color: PC.cbd, lineHeight: 1.4, align: 'center' });
        pButton(r, pad + 40, btnY, iW - 80, v.cta, PC.red, pInk(PC.red)); return;
    }
    if (dir === 'c') { // Rated Pick — light review card with a star rating (unique)
        r.fillBg(PC.paper);
        let y = pLogo(r, a, PC.paper);
        r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 30 }, pad, y, iW, { color: pAccentText(PC.paper, PC.red) }); y += pV(56);
        const cardH = Math.min(pV(470), btnY - pV(40) - y); r.fillRoundRect(pad, y, iW, cardH, 30, '#ffffff');
        r.ctx.save(); r.ctx.strokeStyle = PC.line; r.ctx.lineWidth = 2; r.roundRectPath(pad, y, iW, cardH, 30); r.ctx.stroke(); r.ctx.restore();
        let cy = y + 40;
        // name + big rating badge
        r.drawLines([String(v.name || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 50 }, pad + 40, cy, iW - 260, { color: pInk('#ffffff'), lineHeight: 1.05 });
        r.fillRoundRect(W - pad - 40 - 150, cy - 4, 150, 96, 18, PC.navy);
        r.drawLines([String(v.rating || '4.8')], { family: 'Oswald', weight: '700', size: 52 }, W - pad - 40 - 150, cy + 8, 150, { color: '#fff', align: 'center' });
        r.drawLines(['★★★★★'], { family: 'Roboto', weight: '700', size: 22 }, W - pad - 40 - 150, cy + 64, 150, { color: '#FFC857', align: 'center' });
        cy += pV(108);
        const sub = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 34 }, iW - 80);
        r.drawLines(sub, { family: 'Roboto', weight: '400', size: 34 }, pad + 40, cy, iW - 80, { color: PC.slate, lineHeight: 1.4 }); cy += sub.length * 34 * 1.4 + pV(20);
        [[v.pro1, true], [v.pro2, true], [v.con1, false]].forEach(row => { if (!row[0]) return;
            r.fillRoundRect(pad + 40, cy, 48, 48, 12, row[1] ? PC.red : PC.slate);
            r.drawLines([row[1] ? '✓' : 'x'], { family: 'Oswald', weight: '900', size: 28 }, pad + 40, cy + 10, 48, { color: '#fff', align: 'center' });
            r.drawLines([String(row[0])], { family: 'Roboto', weight: '500', size: 34 }, pad + 40 + 68, cy + 6, iW - 200, { color: row[1] ? '#1e293b' : '#64748b' }); cy += pV(64); });
        pButton(r, pad, btnY, iW, v.cta, PC.red, pInk(PC.red)); return;
    }
    // A: Editorial Deep Dive (navy) — content/authority. Eyebrow given breathing room from the logo;
    // no author byline; a proper CTA button.
    r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, '#041219']], 'br');
    r.radialGlow(W, 0, 470, 'rgba(156,28,31,0.22)', 'rgba(156,28,31,0)');
    let y = pLogo(r, a, PC.navy) + pV(30);   // extra gap so the eyebrow isn't crowding the logo
    r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 32 }, pad, y, iW, { color: '#ff6b4a' }); y += pV(58);
    r.rect(pad, y, 120, 12, PC.red); y += pV(34);
    const fit = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(320), 1.08, { max: pT(88), min: 44 });
    r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, pad, y, iW, { color: PC.white, lineHeight: 1.08 }); y += fit.totalH + pV(22);
    const sub = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 40 }, iW);
    r.drawLines(sub, { family: 'Roboto', weight: '400', size: 40 }, pad, y, iW, { color: PC.cbd, lineHeight: 1.5 });
    pButton(r, pad, btnY, iW, v.cta, PC.red, pInk(PC.red));
    r.drawLines([String(v.url || '')], { family: 'Oswald', weight: '700', size: 26 }, pad, btnY - pV(52), iW, { color: 'rgba(255,255,255,0.6)' }); return;
}
function drawNewsletter(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();
    if (dir === 'b') { // This Week Inside (light)
        r.fillBg(PC.paper);
        let y = pLogo(r, a, PC.paper);
        pPill(r, pad, y, v.pill, PC.red, pInk(PC.red));
        r.drawLines([String(v.issue || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 30 }, pad, y + 16, iW, { color: PC.slate, align: 'right' }); y += pV(96);
        r.drawLines([String(v.head || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 54 }, pad, y, iW, { color: pInk(PC.paper) }); y += pV(86);
        [v.i1, v.i2, v.i3].forEach(it => { if (it) { const p = String(it).split('|'); pBorderItem(r, pad, y, iW, p[0] || '', p[1] || '', PC.red); y += pV(98); } });
        { const cta = pSolid(PC.paper, PC.navy, PC.red); pButton(r, pad, btnY, iW, v.cta, cta.fill, cta.on); } return;
    }
    if (dir === 'c') { // Social Proof (red, centered)
        r.linearGradient(0, 0, W, H, [[0, PC.red], [1, '#7d1518']], 'br');
        const top = pLogoC(r, a, PC.red) + pV(6);   // red background here, not navy
        // The capture field + fine print are BOTTOM-ANCHORED, and the proof stack above is CENTRED
        // in what's left. Flowing straight down from the logo left ~500px of dead red in portrait.
        const boxH = pV(96), metaH = pV(54);
        const boxY = H - pad - pSafeB() - metaH - boxH;
        const bf = r.fitFontSize(String(v.big || ''), { family: 'Oswald', weight: '700' }, iW, pV(190), 1.0, { max: pT(150), min: 70 });
        const stackH = pV(92) + bf.totalH + pV(22) + 46;
        let y = top + Math.max(0, (boxY - pV(40) - top - stackH) / 2);
        r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 34 }, 0, y, W, { color: PC.off, align: 'center' }); y += pV(92);
        r.drawLines(bf.lines, { family: 'Oswald', weight: '700', size: bf.size }, 0, y, W, { color: '#fff', align: 'center', lineHeight: 1.0 }); y += bf.totalH + pV(22);
        r.drawLines([String(v.sub || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 46 }, 0, y, W, { color: PC.off, align: 'center' });
        r.fillRoundRect(pad, boxY, iW, boxH, 16, '#fff');
        r.drawLines([String(v.placeholder || '')], { family: 'Roboto', weight: '400', size: 36 }, pad + 30, boxY + (boxH - 36) / 2, iW - 240, { color: '#94a3b8' });
        { const jb = pSolid('#ffffff', PC.navy, PC.red);
          r.fillRoundRect(pad + iW - 196, boxY + 14, 182, boxH - 28, 12, jb.fill);
          r.drawLines([String(v.btn || 'Join').toUpperCase()], { family: 'Oswald', weight: '700', size: 34 }, pad + iW - 196, boxY + (boxH - 34) / 2, 182, { color: jb.on, align: 'center' }); }
        r.drawLines([String(v.meta || '')], { family: 'Roboto', weight: '400', size: 30 }, 0, boxY + boxH + pV(20), W, { color: PC.off, align: 'center' }); return;
    }
    // A: #1 Hero (navy, centered)
    r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
    r.radialGlow(0, 0, 470, 'rgba(156,28,31,0.25)', 'rgba(156,28,31,0)');
    let y = pLogoC(r, a, PC.navy) + pV(10);
    r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 32 }, 0, y, W, { color: PC.off, align: 'center' }); y += pV(74);
    const fit = r.fitFontSize(String(v.head || '').toUpperCase(), { family: 'Oswald', weight: '700' }, iW, pV(300), 1.05, { max: pT(104), min: 50 });
    r.drawLines(fit.lines, { family: 'Oswald', weight: '700', size: fit.size }, 0, y, W, { color: PC.white, align: 'center', lineHeight: 1.05 }); y += fit.totalH + pV(22);
    const sub = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 40 }, iW);
    r.drawLines(sub, { family: 'Roboto', weight: '400', size: 40 }, 0, y, W, { color: PC.cbd, align: 'center', lineHeight: 1.4 });
    // CTA + meta bottom-anchored (same reason as dir c) so the hero never floats in dead space.
    const metaY = H - pad - pSafeB() - pV(34);
    pButton(r, pad + 40, metaY - pV(22) - pBtnH(), iW - 80, v.cta, PC.red, pInk(PC.red));
    r.drawLines([String(v.meta || '')], { family: 'Roboto', weight: '400', size: 30 }, 0, metaY, W, { color: '#94a3b8', align: 'center' }); return;
}
function drawResources(r, dir, v, a) {
    const W = r.w, H = r.h, pad = pPad(), iW = W - pad * 2, btnY = H - pad - pSafeB() - pBtnH();
    if (dir === 'b') { // Checklist (light)
        r.fillBg(PC.paper); r.rect(0, 0, W, 26, PC.red);
        let y = pLogo(r, a, PC.paper);
        r.drawLines([String(v.eyebrow || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 30 }, pad, y, iW, { color: pAccentText(PC.paper, PC.red) }); y += pV(52);
        r.drawLines([String(v.head || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 54 }, pad, y, iW, { color: pInk(PC.paper) }); y += pV(92);
        [[v.i1, true], [v.i2, true], [v.i3, true], [v.locked, false]].forEach(it => {
            if (!it[0]) return;
            if (it[1]) { r.fillRoundRect(pad, y, 58, 58, 16, PC.red); r.drawLines(['✓'], { family: 'Oswald', weight: '900', size: 34 }, pad, y + 12, 58, { color: '#fff', align: 'center' }); }
            else { r.ctx.save(); r.ctx.strokeStyle = '#cbd5e1'; r.ctx.lineWidth = 4; r.roundRectPath(pad, y, 58, 58, 16); r.ctx.stroke(); r.ctx.restore(); }
            r.drawLines([String(it[0])], { family: 'Roboto', weight: it[1] ? '500' : '400', size: 38 }, pad + 86, y + 10, iW - 100, { color: it[1] ? '#1e293b' : '#64748b' }); y += pV(84);
        });
        { const cta = pSolid(PC.paper, PC.navy, PC.red); pButton(r, pad, btnY, iW, v.cta, cta.fill, cta.on); } return;
    }
    if (dir === 'c') { // Bold FREE (navy)
        r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
        r.radialGlow(W, H, 480, 'rgba(156,28,31,0.25)', 'rgba(156,28,31,0)');
        let y = pLogo(r, a, PC.navy);
        const bigS = pT(180);
        r.ctx.save(); r.ctx.strokeStyle = 'rgba(255,255,255,0.22)'; r.ctx.lineWidth = 5; r.setFont({ family: 'Oswald', weight: '700', size: bigS }); r.ctx.textBaseline = 'top'; r.ctx.strokeText(String(v.big || 'FREE'), pad, y); r.ctx.restore(); y += bigS;
        r.drawLines([String(v.head || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 56 }, pad, y, iW, { color: '#fff' }); y += pV(78);
        const sub = r.wrap(String(v.sub || ''), { family: 'Roboto', weight: '400', size: 38 }, iW);
        r.drawLines(sub, { family: 'Roboto', weight: '400', size: 38 }, pad, y, iW, { color: PC.cbd, lineHeight: 1.4 }); y += sub.length * 38 * 1.4 + pV(26);
        [v.i1, v.i2, v.i3].forEach(it => { if (it) { r.drawLines(['→'], { family: 'Oswald', weight: '700', size: 40 }, pad, y, 50, { color: PC.red }); r.drawLines([String(it)], { family: 'Roboto', weight: '400', size: 38 }, pad + 56, y + 2, iW - 56, { color: PC.f8 }); y += pV(58); } });
        pButton(r, pad, btnY, iW, v.cta, PC.red, pInk(PC.red)); return;
    }
    // A: Guide Mockup (navy, rotated cover, centered) — cover text kept inside the card
    r.linearGradient(0, 0, W, H, [[0, PC.navy], [1, PC.navy2]], 'br');
    let y = pLogoC(r, a, PC.navy);
    { const t = String(v.pill || 'FREE DOWNLOAD').toUpperCase(), f = { family: 'Oswald', weight: '700', size: 30 }, w = r.textWidth(t, f) + 68; r.fillRoundRect((W - w) / 2, y, w, 62, 31, PC.red); r.drawLines([t], f, (W - w) / 2, y + 16, w, { color: '#fff', align: 'center' }); } y += pV(92);
    // The mockup card scales with the canvas so portrait doesn't leave a hole around it.
    const ck = PG ? PG.k : 1;
    r.ctx.save(); r.ctx.translate(W / 2, y + 165 * ck); r.ctx.rotate(-5 * Math.PI / 180);
    const cw = Math.round(360 * ck), chh = Math.round(300 * ck), ci = 34; r.ctx.shadowColor = 'rgba(0,0,0,0.55)'; r.ctx.shadowBlur = 55; r.ctx.shadowOffsetY = 26;
    r.fillRoundRect(-cw / 2, -chh / 2, cw, chh, 16, '#fff'); r.ctx.shadowColor = 'transparent';
    r.rect(-cw / 2 + ci, -chh / 2 + ci, 76, 12, PC.red);
    r.drawLines(r.wrap(String(v.coverTitle || '').toUpperCase(), { family: 'Oswald', weight: '700', size: 38 }, cw - ci * 2), { family: 'Oswald', weight: '700', size: 38 }, -cw / 2 + ci, -chh / 2 + ci + 30, cw - ci * 2, { color: pInk('#ffffff'), lineHeight: 1.1 });
    r.drawLines(r.wrap(String(v.coverSub || ''), { family: 'Roboto', weight: '400', size: 22 }, cw - ci * 2), { family: 'Roboto', weight: '400', size: 22 }, -cw / 2 + ci, chh / 2 - ci - 46, cw - ci * 2, { color: PC.slate, lineHeight: 1.3 });
    r.ctx.restore(); y += Math.round(350 * ck);
    r.drawLines([String(v.head || '').toUpperCase()], { family: 'Oswald', weight: '700', size: 54 }, 0, y, W, { color: '#fff', align: 'center' });
    pButton(r, pad, btnY, iW, v.cta, PC.red, pInk(PC.red)); return;
}

// Messages are processed strictly ONE AT A TIME, and every reply carries the id of the request it
// answers. Before, the handler was a bare async function: two overlapping renders interleaved at their
// awaits, sharing the module-level PC/BRAND/PG that each one rewrites at the top — so a preview in
// flight could repaint an export in a different brand or geometry, and the client resolved whichever
// 'done' arrived first (it had no way to tell whose it was). The client now sends an id and ignores
// replies that aren't its own; a client that sends none (an older cached page) gets the old behaviour.
// GATED EXTENSIONS. The SMESA 2026 families are not in this file — this file is public. Studio fetches
// them from /api/rebrand (previewers only) and posts the source here; it registers self.R26_DRAW,
// which drawPremium/drawLandscape consult first. Its lockups arrive as blobs in the same message so
// a 2026 design never depends on (or picks up) the active Brand Kit's logo. A page that never
// receives the defs never sends this message, and the engine behaves exactly as before.
async function installR26(msg) {
    const a = {};
    for (const k of ['rev', 'light', 'cube', 'summit']) a[k] = await blobToBitmap(msg.assets && msg.assets[k]);
    self.R26_ASSETS = a;
    // Jakarta/Inter are added here regardless of loadFonts' once-only flag: the first render may have
    // happened before the page had them, and a canvas never fetches a web font on its own.
    const fb = msg.r26Fonts || {};
    await Promise.all(Object.keys(fb).map(k => new FontFace(fb[k].family, fb[k].buffer, { weight: String(fb[k].weight) })
        .load().then(f => self.fonts.add(f)).catch(() => {})));
    (new Function(String(msg.src || '')))();
}

let _msgChain = Promise.resolve();
self.onmessage = (e) => { _msgChain = _msgChain.then(() => handleMessage(e)).catch(() => {}); };
async function handleMessage(e) {
    const msg = e.data;
    const post = (m) => self.postMessage(msg && msg.id !== undefined ? Object.assign({ id: msg.id }, m) : m);
    try {
        applyBrandToWorker(msg.brand);
        if (msg.type === 'install-r26') { await installR26(msg); post({ type: 'done', ok: !!self.R26_DRAW }); return; }
        if (msg.type === 'render-premium') {
            await loadFonts(msg.fontBuffers);
            const logoW = await blobToBitmap(msg.logoWhiteBlob);
            const logoC = await blobToBitmap(msg.logoColorBlob);
            const featured = await blobToBitmap(msg.featuredBlob);
            const W = msg.w || 1080, H = msg.h || 1080, scale = msg.scale || 2;
            const r = new CanvasRenderer(W, H, scale);
            // render tests ask for the draw log; the festive trim needs it to stay off the copy (festiveApply drops it again)
            if (msg.trace || msg.festive) r.trace = [];
            if (msg.textless) r.suppressText = true;   // plate for the editable handoff (see drawLines)
            if (W > H * 1.2) {
                drawLandscape(r, msg.premType, msg.dir, msg.vals, { logoW, logoC, featured });
            } else {
                // Square AND portrait both render NATIVELY at the real canvas size. Portrait used to
                // be a square render letterboxed with stretched edge rows — it read as a floating
                // card inside flat bands. drawPremium() now scales its own vertical rhythm to the
                // canvas (see pGeom), so the design is full-bleed at every dimension.
                drawPremium(r, msg.premType, msg.dir, msg.vals, { logoW, logoC, featured });
            }
            festiveApply(r, msg);
            const blob = await r.toBlob('image/png', 1.0);
            if (logoW) logoW.close(); if (logoC) logoC.close(); if (featured) featured.close();
            post({ type: 'done', blob, filename: msg.filename || 'SME_premium.png', trace: r.trace || null, festive: r.festiveReport || null });
            return;
        }
        if (msg.type === 'render-single') {
            post({ type: 'progress', percent: 5,  label: 'Loading fonts' });
            await loadFonts(msg.fontBuffers);

            post({ type: 'progress', percent: 20, label: 'Decoding images' });
            const featured = await blobToBitmap(msg.featuredBlob);
            const logo     = await blobToBitmap(msg.logoBlob);
            const assets   = { featured, logo };

            post({ type: 'progress', percent: 55, label: 'Rendering canvas' });
            const slideIdx = msg.slideIdx !== undefined ? msg.slideIdx : 0;
            const r = renderSlide(msg.state, slideIdx, assets, msg.scale || 3, msg.trace || !!msg.festive);
            festiveApply(r, msg);

            post({ type: 'progress', percent: 85, label: 'Encoding PNG' });
            const blob = await r.toBlob('image/png', 1.0);

            post({ type: 'progress', percent: 100, label: 'Done' });
            post({ type: 'done', blob, filename: msg.filename || 'SME_Graphic.png', trace: r.trace || null, festive: r.festiveReport || null });

            if (featured) featured.close();
            if (logo) logo.close();
            return;
        }

        if (msg.type === 'render-premium-carousel-zip') {
            post({ type: 'progress', percent: 3, label: 'Loading fonts' });
            await loadFonts(msg.fontBuffers);

            post({ type: 'progress', percent: 8, label: 'Decoding images' });
            const logoW = await blobToBitmap(msg.logoWhiteBlob);
            const logoC = await blobToBitmap(msg.logoColorBlob);
            const featured = await blobToBitmap(msg.featuredBlob);
            const assets = { logoW, logoC, featured };

            const W = msg.w || 1080, H = msg.h || 1350;
            const slides = msg.slides || [];
            const zip = new JSZip();
            let pdfPages = null;
            const traces = msg.trace ? [] : null;   // render tests ask for the per-slide draw log; production never does
            for (let i = 0; i < slides.length; i++) {
                const s = slides[i];
                const pct = 10 + Math.round((i / slides.length) * 80);
                post({ type: 'progress', percent: pct, label: 'Rendering slide ' + (i + 1) + '/' + slides.length });
                const r = new CanvasRenderer(W, H, msg.scale || 2);
                if (msg.trace || msg.festive) r.trace = [];
                if (s.kind === 'hook') drawCarouselHook(r, msg.label, s.vals, assets, msg.premType);
                else if (s.kind === 'cta') drawCarouselCTA(r, msg.label, s.vals, assets, msg.premType);
                else drawPremium(r, msg.premType, s.dir, s.vals, assets);
                festiveApply(r, msg);
                if (traces) traces.push({ kind: s.kind || s.dir, trace: r.trace });
                // A deck (Stage Notes) asks for JPEGs named after the deck, plus a PDF of the same pages:
                // Instagram takes the JPEGs, a LinkedIn document post takes the PDF.
                const jpg = msg.imageType === 'jpeg';
                const blob = await r.toBlob(jpg ? 'image/jpeg' : 'image/png', jpg ? 0.92 : 1.0);
                const buf = await blob.arrayBuffer();
                zip.file((msg.filePrefix || 'SME_Premium_Carousel_') + String(i + 1).padStart(2, '0') + (jpg ? '.jpg' : '.png'), buf);
                if (msg.pdf) {
                    // the PDF embeds JPEGs as-is (DCTDecode), so a PNG export still gets a JPEG page
                    const pj = jpg ? buf : await (await r.toBlob('image/jpeg', 0.92)).arrayBuffer();
                    (pdfPages = pdfPages || []).push({ jpg: new Uint8Array(pj), w: r.canvas.width, h: r.canvas.height });
                }
            }
            if (pdfPages) { zip.file(msg.pdfName || 'carousel.pdf', jpegPagesToPdf(pdfPages, W, H)); pdfPages = null; }
            if (msg.extraFiles) Object.keys(msg.extraFiles).forEach(n => zip.file(n, String(msg.extraFiles[n])));

            post({ type: 'progress', percent: 92, label: 'Compressing ZIP' });
            const zipBlob = await zip.generateAsync({
                type: 'blob',
                compression: 'DEFLATE',
                compressionOptions: { level: 6 }
            });

            post({ type: 'progress', percent: 100, label: 'Done' });
            post({ type: 'done', blob: zipBlob, filename: msg.filename || 'SME_Premium_Carousel.zip', traces: traces });

            if (logoW) logoW.close(); if (logoC) logoC.close(); if (featured) featured.close();
            return;
        }

        if (msg.type === 'render-carousel-zip') {
            post({ type: 'progress', percent: 3, label: 'Loading fonts' });
            await loadFonts(msg.fontBuffers);

            post({ type: 'progress', percent: 8, label: 'Decoding images' });
            const featured = await blobToBitmap(msg.featuredBlob);
            const logo     = await blobToBitmap(msg.logoBlob);
            const assets   = { featured, logo };

            const numSlides = 6;
            const zip = new JSZip();
            for (let i = 0; i < numSlides; i++) {
                const pct = 10 + Math.round((i / numSlides) * 78);
                post({ type: 'progress', percent: pct, label: 'Rendering slide ' + (i + 1) + '/' + numSlides });
                const r = renderSlide(msg.state, i, assets, msg.scale || 3, !!msg.festive);
                festiveApply(r, msg);
                const blob = await r.toBlob('image/png', 1.0);
                const buf  = await blob.arrayBuffer();
                zip.file('SME_Carousel_Slide_' + (i + 1) + '.png', buf);
            }

            post({ type: 'progress', percent: 92, label: 'Compressing ZIP' });
            const zipBlob = await zip.generateAsync({
                type: 'blob',
                compression: 'DEFLATE',
                compressionOptions: { level: 6 }
            });

            post({ type: 'progress', percent: 100, label: 'Done' });
            post({ type: 'done', blob: zipBlob, filename: msg.filename || 'SME_Carousel.zip' });

            if (featured) featured.close();
            if (logo) logo.close();
            return;
        }
    } catch (err) {
        post({
            type: 'error',
            message: err && err.message ? err.message : String(err),
            stack: err && err.stack ? err.stack : ''
        });
    }
}
