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
        const titleTop = innerY + headerH + 24;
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
                const blob = await r.toBlob('image/png', 1.0);
                const buf = await blob.arrayBuffer();
                zip.file('SME_Premium_Carousel_' + String(i + 1).padStart(2, '0') + '.png', buf);
            }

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
