// Real-browser checks of the sign-in behaviour and the email-preview sandbox. Run by CI AFTER Playwright
// is installed (ci.yml); skipped with a notice if Playwright isn't available locally.
//
// The REAL volt-auth.js and pages run; only Supabase's JS client and the /api are stubbed.
//   node tests/browser.test.cjs
'use strict';
const path = require('path'), http = require('http'), fs = require('fs');
const WEB = path.resolve(__dirname, '..');
let chromium;
try { ({ chromium } = require('playwright')); } catch (e) { console.log('· browser tests SKIPPED: playwright not installed'); process.exit(0); }

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json' };
const srv = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
  const file = path.resolve(WEB, rel);
  if (!file.startsWith(WEB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('nf'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }); fs.createReadStream(file).pipe(res);
});
const stub = (email) => `window.supabase={createClient:function(){var u={id:'u1',email:'${email}'},s={user:u,access_token:'x',expires_at:9999999999},cbs=[],out=false;
return {auth:{getSession:function(){return Promise.resolve({data:{session:out?null:s}})},onAuthStateChange:function(cb){cbs.push(cb);return {data:{subscription:{unsubscribe(){}}}}},
signOut:function(){out=true;window.__signedOut=true;cbs.forEach(function(cb){cb('SIGNED_OUT',null)});return Promise.resolve()}}}}};`;

let pass = 0, fail = 0;
const expect = (name, cond, detail) => { if (cond) { pass++; console.log('  ok   ' + name); } else { fail++; console.log('  FAIL ' + name + '  → ' + JSON.stringify(detail)); } };

(async () => {
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const browser = await chromium.launch();
  const open = async (email, apiHandler, extra) => {
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', e => errors.push(String(e)));
    // volt-auth.js pins the real Supabase library with a Subresource Integrity hash, so the browser
    // (rightly) refuses our stub. For THESE tests only, drop the integrity line before the page sees
    // it; a separate smoke.cjs check guarantees the shipping file still carries it.
    await page.route('**/volt-auth.js*', async (r) => {
      const resp = await r.fetch(); const t = (await resp.text()).replace(/s\.integrity\s*=\s*"sha384-[^"]*";/, '');
      r.fulfill({ response: resp, body: t });
    });
    await page.route('**/*supabase*', r => r.fulfill({ contentType: 'text/javascript', body: stub(email) }));
    await page.route('**/api/**', apiHandler);
    if (extra) await extra(page);
    return { ctx, page, errors };
  };
  const json = (status, body) => (r) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

  console.log('Sign-in behaviour (browser):');
  {
    const { ctx, page } = await open('someone@gmail.com', json(401, { error: 'Please sign in to continue.', code: 'NOT_AUTHORIZED' }));
    await page.goto(base + '/home.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#va-gate', { timeout: 20000 });
    const msg = await page.evaluate(() => (document.getElementById('va-err') || {}).textContent || '');
    expect('an account the server refuses lands on the sign-in screen with an invite-only message, not a broken app', /invite-only/i.test(msg), msg);
    expect('…and is signed out', await page.evaluate(() => !!window.__signedOut));
    await ctx.close();
  }
  {
    const { ctx, page } = await open('a@smesouthafrica.co.za', json(401, { code: 'EMAIL_UNCONFIRMED' }));
    await page.goto(base + '/home.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#va-gate', { timeout: 20000 });
    expect('an unconfirmed email is told to confirm it', /confirm your email/i.test(await page.evaluate(() => (document.getElementById('va-err') || {}).textContent || '')));
    await ctx.close();
  }
  for (const [label, handler] of [['a normal session is untouched', json(200, {})], ['an unrelated 401 (NO_SESSION) does NOT sign anyone out', json(401, { code: 'NO_SESSION' })]]) {
    const { ctx, page } = await open('a@smesouthafrica.co.za', handler);
    await page.goto(base + '/home.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#va-rail', { state: 'attached', timeout: 20000 });
    await page.waitForTimeout(3500);
    expect(label, !(await page.evaluate(() => !!document.getElementById('va-gate'))));
    if (label === 'a normal session is untouched') expect("Volt's rail does not link to Vantly's Brand Kit page", await page.evaluate(() => !document.querySelector('#va-rail a[href="brand-kit.html"]')));
    await ctx.close();
  }
  for (const [label, dl] of [['a tampered update link (other host) is replaced with the real releases page', 'https://evil.example/Volt-Setup.exe'], ['a javascript: update link is neutralised', 'javascript:alert(1)']]) {
    const { ctx, page } = await open('a@smesouthafrica.co.za', json(200, {}), async (p) => {
      await p.route('**/version.json*', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ desktopVersion: '9.9.9', download: dl, notes: 't' }) }));
      await p.addInitScript(() => { window.voltNative = { getVersion: () => '1.0.0' }; });
    });
    await page.goto(base + '/home.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.va-ub-btn:not(#va-fb-go)', { timeout: 20000 });
    { const href = await page.evaluate(() => document.querySelector('.va-ub-btn:not(#va-fb-go)').href); expect(label, href === 'https://github.com/SMEZATech/tshephos-lab/releases/latest', href); }
    await ctx.close();
  }

  console.log('Scheduler health banner (browser):');
  for (const [label, summary, want] of [
    ['a late post shows a warning banner on Schedule', { healthy: false, overdue: 2, oldestOverdueMinutes: 190, stuck: 0, errors24h: 0, unreachable: false }, /2 scheduled posts are running late.*190 min/s],
    ['an interrupted post is flagged so nobody re-posts blindly', { healthy: false, overdue: 0, oldestOverdueMinutes: 0, stuck: 1, errors24h: 0, unreachable: false }, /interrupted while publishing/i],
    ['an unreachable database is flagged', { healthy: false, overdue: 0, oldestOverdueMinutes: 0, stuck: 0, errors24h: 0, unreachable: true }, /can.t be read/i],
    ['a healthy scheduler shows NOTHING', { healthy: true, overdue: 0, oldestOverdueMinutes: 0, stuck: 0, errors24h: 0, unreachable: false }, null],
  ]) {
    const { ctx, page, errors } = await open('a@smesouthafrica.co.za', json(200, {}), async (p) => {
      await p.route('**/api/queuehealth*', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, summary }) }));
    });
    await page.goto(base + '/schedule.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#va-rail', { state: 'attached', timeout: 20000 });
    await page.waitForTimeout(2500);
    const b = await page.evaluate(() => { const el = document.getElementById('qhBanner'); return el ? { shown: getComputedStyle(el).display !== 'none', text: el.textContent } : null; });
    expect(label, b && (want ? (b.shown && want.test(b.text)) : !b.shown) && errors.length === 0, { b, errors });
    await ctx.close();
  }

  console.log('Studio render worker (browser):');
  {
    // Both of these FAILED on the old engine (verified against it): a Creative post rendered differently
    // after a premium Story export, and an overlapping Creative request came back with the Story's image.
    const ctx = await browser.newContext(); const page = await ctx.newPage();
    await page.goto(base + '/welcome.html', { waitUntil: 'domcontentloaded' });
    const r = await page.evaluate(async () => {
      const w = new Worker('/studio-engine.js'); let seq = 0;
      const post = (payload) => new Promise((resolve, reject) => {
        const id = ++seq, p = Object.assign({}, payload, { id });
        const on = (ev) => { const m = ev.data; if (m.id !== undefined && m.id !== id) return; if (m.type === 'done') { w.removeEventListener('message', on); resolve(m); } else if (m.type === 'error') { w.removeEventListener('message', on); reject(new Error(m.message)); } };
        w.addEventListener('message', on); w.postMessage(p);
      });
      const brand = { primary: '#9c1c1f', secondary: '#0a2c3d', cta: 'Read Insight', url: 'smesouthafrica.co.za' };
      const creative = () => ({ type: 'render-single', state: { campaign: 'standard', format: 'square', theme: 'editorial', showFooter: true, currentSlide: 0, slides: ['x'], title: 'Hello world headline', tag: 'TAG', stat: '1', author: 'a', pollOpts: ['a', 'b', 'c'], focalX: .5, focalY: .5, userScale: 1 }, brand, slideIdx: 0, featuredBlob: null, logoBlob: null, fontBuffers: {}, scale: 0.3, filename: 't.png' });
      const story = () => ({ type: 'render-premium', brand, fontBuffers: {}, logoWhiteBlob: null, logoColorBlob: null, premType: 'funding', dir: 'a', vals: {}, w: 1080, h: 1920, scale: 0.3, filename: 's.png' });
      const hash = async (blob) => { const b = new Uint8Array(await blob.arrayBuffer()); let h = 0; for (let i = 0; i < b.length; i++) h = (h * 31 + b[i]) >>> 0; return h; };
      const dims = async (blob) => { const bmp = await createImageBitmap(blob); const d = bmp.width + 'x' + bmp.height; bmp.close(); return d; };
      const a = await post(creative()); await post(story()); const b = await post(creative());
      const [s, c] = await Promise.all([post(story()), post(creative())]);
      const out = { same: (await hash(a.blob)) === (await hash(b.blob)), story: await dims(s.blob), creative: await dims(c.blob) };
      w.terminate(); return out;
    });
    expect('a Creative post renders identically before and after a premium Story export (no leaked safe-zone)', r.same === true, r);
    expect('overlapping renders each get their own result (the worker tags replies with the request id)', r.story === '324x576' && r.creative === '324x324', r);
    await ctx.close();
  }

  console.log('Designs curated per brand (browser):');
  {
    const { ctx, page, errors } = await open('a@smesouthafrica.co.za', json(200, {}));
    await page.goto(base + '/studio.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#ct-funding', { state: 'attached', timeout: 20000 });
    const w = await page.$('#va-welcome-go'); if (w) await w.click();
    await page.waitForTimeout(800);
    const state = () => page.evaluate(() => {
      const vis = (id) => { const e = document.getElementById(id); return !!e && getComputedStyle(e).display !== 'none'; };
      const b = document.getElementById('ct-outside');
      return { funding: vis('ct-funding'), podcast: vis('ct-podcast'), providers: vis('ct-providers'), findpros: vis('ct-findpros'), toggle: b ? b.textContent : '', toggleShown: !!b && !b.classList.contains('hidden') };
    });
    let r = await state();
    expect('SME South Africa shows its own designs (Funding, Podcast…)', r.funding && r.podcast, r);
    expect('…and hides the Serv marketplace designs', !r.providers && !r.findpros, r);
    expect('…with a "Show designs outside" option that says how many', r.toggleShown && /Show designs outside SME South Africa \(2\)/.test(r.toggle), r);
    await page.click('#ct-outside');
    r = await state();
    expect('"Show designs outside" reveals them, marked as made for another brand', r.providers && r.findpros && /Hide designs outside/.test(r.toggle), r);
    await page.click('#ct-outside');
    await page.evaluate(() => {
      localStorage.setItem('volt_brands_v1', JSON.stringify([{ id: 'sme', name: 'SME South Africa', primary: '#9c1c1f', secondary: '#0a2c3d', tag: 't', cta: 'c', url: 'u' }, { id: 'serv1', name: 'Serv', primary: '#3d1152', secondary: '#e9e9ec', tag: 't', cta: 'c', url: 'serv.co.za' }]));
      localStorage.setItem('volt_active_brand', 'serv1'); applyBrand();
    });
    r = await state();
    expect('a brand named Serv shows only the marketplace designs', r.providers && r.findpros && !r.funding && !r.podcast, r);
    await page.evaluate(() => { const b = loadBrands(); b[1].designs = ['funding']; localStorage.setItem('volt_brands_v1', JSON.stringify(b)); applyBrand(); });
    r = await state();
    expect('a curated list on the brand overrides the defaults', r.funding && !r.providers && !r.podcast, r);
    // Serv 2026: the weak marketplace designs are hidden (kept in the registry), and the Serv kit
    // moves to Serv's 2026 colours exactly once, keeping what it held and leaving every other brand alone.
    const mp = await page.evaluate(() => {
      setContentType('findpros'); const fp = premDirKeys().join(), fpPick = state.premiumDir;
      setContentType('providers'); const pv = premDirKeys().join();
      const b = [{ name: 'Serv', primary: '#3d1152', secondary: '#e9e9ec', url: 'x' }, { name: 'SME South Africa', primary: '#9c1c1f', secondary: '#0a2c3d' }];
      const moved = migrateServ2026(b), again = migrateServ2026(b);
      return { fp, fpPick, pv, moved, again, serv: b[0], sme: b[1], hiddenKept: !!(PREMIUM.findpros.dirs.a && PREMIUM.findpros.dirs.a.hidden), retiredKept: !!(PREMIUM.findpros.dirs.c && PREMIUM.providers.dirs.d) };
    });
    // December 2026: every older direction is RETIRED (volt-auth.js RETIRED_BY_DEFAULT.dirs), so the menu
    // shows only the two fresh ones per family; hidden and retired designs both stay in the registry.
    expect('hidden and retired marketplace designs stay out of the menu but stay in the registry', mp.fp === 'e,f' && mp.pv === 'e,f' && mp.fpPick === 'e' && mp.hiddenKept && mp.retiredKept, mp);
    expect('the Serv kit moves to its 2026 colours once, keeping what it held', mp.moved && !mp.again && mp.serv.secondary === '#331354' && mp.serv.primary === '#752561' && mp.serv.highlight === '#f6ad55' && mp.serv.servPrev2026.secondary === '#e9e9ec' && mp.sme.primary === '#9c1c1f' && !mp.sme.highlight && !mp.sme.servPrev2026, mp);
    const boxes = await page.evaluate(() => { openBrandKit(); const c = [...document.querySelectorAll('#bk-designs input')]; return { n: c.length, checked: c.filter(i => i.checked).map(i => i.value) }; });
    expect('the Brand Kit editor lists every design, ticking only the ones curated for this brand', boxes.n === 16 && boxes.checked.join() === 'funding', boxes);
    expect('no page errors', errors.length === 0, errors);
    await ctx.close();
  }

  console.log('Video editor: cut clips ("pieces") (browser):');
  {
    const { ctx, page, errors } = await open('a@smesouthafrica.co.za', json(200, {}));
    const boot = async () => {
      await page.goto(base + '/video.html', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#capBtn', { state: 'attached', timeout: 20000 });
      const w = await page.$('#va-welcome-go'); if (w) await w.click();
      await page.waitForTimeout(2500);
    };
    await boot();
    const re = await page.evaluate(() => {
      // base 100 (the trimmed span starts at 100s); pieces play 105-107 first (a cold open), then 100-103
      const words = [{ word: 'a', start: 0.5, end: 1 }, { word: 'b', start: 5.2, end: 5.8 }, { word: 'c', start: 10, end: 11 }];
      return retimeToPieces(words, [{ start: 105, end: 107 }, { start: 100, end: 103 }], 100);
    });
    expect('captions generated for a cut clip are re-timed onto the cut: the cold-open line first, cut parts dropped',
      re.length === 2 && re[0].word === 'b' && Math.abs(re[0].start - 0.2) < 1e-6 && re[1].word === 'a' && Math.abs(re[1].start - 2.5) < 1e-6, re);
    await page.evaluate(() => {
      state.loaded = true; state.duration = 120; mainClipName = 'talk.mp4';
      state.pieces = [{ start: 50, end: 55 }, { start: 10, end: 20 }]; state.trimStart = 10; state.trimEnd = 55;
      state.words = [{ word: 'hi', start: 0, end: 1 }]; state.lines = [{ start: 0, end: 1, words: state.words }];
      window.dispatchEvent(new Event('pagehide'));
    });
    const saved = await page.evaluate(() => { const r = JSON.parse(localStorage.getItem('volt_autosave_video.html') || 'null'); return r && r.mods && r.mods.video && r.mods.video.clip; });
    expect('autosave stores the cut and which clip it belongs to', !!saved && saved.name === 'talk.mp4' && saved.pieces.length === 2, saved);
    await boot();
    const right = await page.evaluate(() => {
      state.loaded = true; state.duration = 120; mainClipName = 'talk.mp4';
      const ok = applyResume();
      return { ok, pieces: state.pieces, ts: state.trimStart, te: state.trimEnd, lines: state.lines.length };
    });
    expect('re-opening the SAME clip brings the cut, trim and captions back', right.ok === true && right.pieces && right.pieces.length === 2 && right.ts === 10 && right.te === 55 && right.lines === 1, right);
    await page.evaluate(() => {
      state.loaded = true; state.duration = 120; mainClipName = 'talk.mp4';
      state.pieces = [{ start: 50, end: 55 }, { start: 10, end: 20 }]; state.trimStart = 10; state.trimEnd = 55;
      state.words = [{ word: 'hi', start: 0, end: 1 }]; state.lines = [{ start: 0, end: 1, words: state.words }];
      window.dispatchEvent(new Event('pagehide'));
    });
    await boot();
    const wrong = await page.evaluate(() => { state.loaded = true; state.duration = 120; mainClipName = 'other.mp4'; const ok = applyResume(); return { ok, pieces: state.pieces }; });
    expect('a DIFFERENT clip does not pick up the saved cut', wrong.ok === false && wrong.pieces === null, wrong);
    expect('no page errors', errors.length === 0, errors);
    await ctx.close();
  }

  console.log('Studio-only member (browser):');
  {
    // /api/access says studioOnly for her; the page must show Studio and nothing else, and walk her
    // out of any other tool. The same page for a normal teammate must not change at all.
    const tiles = () => [...document.querySelectorAll('#va-rail a.r-tile')].filter(a => getComputedStyle(a).display !== 'none').map(a => a.getAttribute('href'));
    const handlerFor = (only) => (r) => r.request().url().indexOf('/api/access') >= 0 ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ studioOnly: only }) }) : r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    {
      const { ctx, page, errors } = await open('omega@smesouthafrica.co.za', handlerFor(true));
      await page.goto(base + '/home.html', { waitUntil: 'domcontentloaded' });
      await page.waitForURL(/studio/, { timeout: 25000 }).catch(() => {});
      expect('a Studio-only member who opens another tool is sent to Studio', /studio/.test(page.url()), page.url());
      await page.waitForSelector('#va-rail', { timeout: 20000 });
      const w = await page.$('#va-welcome-go'); if (w) await w.click();
      await page.waitForTimeout(800);
      const t = await page.evaluate(tiles);
      expect('her menu is Studio only', t.length === 1 && /studio/.test(t[0]), t);
      const groups = await page.evaluate(() => [...document.querySelectorAll('#va-rail .r-grp')].filter(g => getComputedStyle(g).display !== 'none').map(g => g.textContent));
      expect('…with no empty section headings left over', groups.length === 1 && /Design/.test(groups[0]), groups);
      const cmds = await page.evaluate(() => { window.voltOpenCommand && window.voltOpenCommand(); return [...document.querySelectorAll('#vk-list .vk-t')].map(e => e.textContent); });
      expect('…and the command menu offers no other tool', !cmds.some(c => /Copy Lab|Campaign|Email|Video|Stats/.test(c)), cmds);
      expect('no page errors', errors.length === 0, errors);
      await ctx.close();
    }
    {
      const { ctx, page } = await open('thabo@smesouthafrica.co.za', handlerFor(false));
      await page.goto(base + '/home.html', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#va-rail', { timeout: 25000 });
      const w = await page.$('#va-welcome-go'); if (w) await w.click();
      await page.waitForTimeout(1200);
      const t = await page.evaluate(tiles);
      expect('a normal teammate keeps the full menu and stays where they are', t.length >= 8 && /home/.test(page.url()), { t, url: page.url() });
      await ctx.close();
    }
    {
      // limit lifted: the cached "studio only" answer must not outlive the owner's change
      const { ctx, page } = await open('omega@smesouthafrica.co.za', handlerFor(false), async (pg) => { await pg.addInitScript(() => { try { if (!localStorage.getItem('volt_access')) localStorage.setItem('volt_access', JSON.stringify({ t: Date.now(), studioOnly: true })); } catch (e) {} }); });
      await page.goto(base + '/studio.html', { waitUntil: 'domcontentloaded' });
      // the page reloads itself once to bring the full menu back, so wait on the stored answer, not on the rail
      let flag; for (let k = 0; k < 25 && flag !== false; k++) { try { flag = await page.evaluate(() => JSON.parse(localStorage.getItem('volt_access') || '{}').studioOnly); } catch (e) { /* mid-reload */ } if (flag !== false) await page.waitForTimeout(1000); }
      expect('when the limit is lifted the page stops treating her as Studio-only', flag === false, flag);
      await ctx.close();
    }
  }

  console.log('Retired Creative looks (browser):');
  {
    // The monthly refresh retires the older looks IN CODE (volt-auth.js RETIRED_BY_DEFAULT), so it ships with the
    // release. With no saved settings at all (a brand-new org) only Navy, Spotlight and Arch are offered; the owner
    // switching a resting look on in Admin beats the list; nothing is deleted (the buttons are just hidden).
    const visible = () => [...document.querySelectorAll('.theme-btn')].filter(b => getComputedStyle(b).display !== 'none').map(b => b.id.replace('theme-', '')).sort();
    const present = () => [...document.querySelectorAll('.theme-btn')].map(b => b.id.replace('theme-', '')).sort();
    const settingsRow = (themes) => (r) => {
      const u = r.request().url();
      if (u.indexOf('type=orgsettings') >= 0) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [{ id: 'os1', type: 'orgsettings' }] }) });
      if (u.indexOf('/api/projects?id=os1') >= 0) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ project: { id: 'os1', type: 'orgsettings', data: { themes } } }) });
      return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    };
    // Pinned to February: the Festive look (Christmas 2026) is seasonal, and these checks are about the monthly
    // refresh, so they must read the same whatever day CI runs them. The season has its own tests below.
    const run = async (handler) => {
      const { ctx, page, errors } = await open('thabo@smesouthafrica.co.za', handler, async (pg) => { await pg.clock.setFixedTime(new Date('2027-02-01T10:00:00+02:00')); });
      await page.goto(base + '/studio.html', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#theme-navy', { state: 'attached', timeout: 25000 });
      const w = await page.$('#va-welcome-go'); if (w) await w.click();
      await page.waitForTimeout(2500);
      const out = { visible: await page.evaluate(visible), present: await page.evaluate(present), notice: await page.evaluate(() => (document.getElementById('va-retire') || {}).textContent || '') };
      await ctx.close(); return Object.assign(out, { errors });
    };
    let o = await run(json(200, {}));
    expect('with no saved settings only Navy, Spotlight and Arch are offered', o.visible.join() === 'arch,navy,spotlight', o.visible);
    expect('…the resting looks are hidden, not removed (all nine buttons still exist, the seasonal Festive look included)', o.present.length === 9 && o.present.indexOf('festive') >= 0, o.present);
    expect('…and the team is told once, in one notice', /New month, new looks/.test(o.notice) && /Classic/.test(o.notice) && /Arch/.test(o.notice), o.notice);
    expect('no page errors', o.errors.length === 0, o.errors);
    o = await run(settingsRow({ classic: true, editorial: false }));
    expect('an owner switching a resting look on in Admin brings it back; a look they retired stays retired', o.visible.indexOf('classic') >= 0 && o.visible.indexOf('editorial') < 0 && o.visible.indexOf('modern') < 0 && o.visible.indexOf('navy') >= 0, o.visible);
    o = await run(settingsRow({ navy: false }));
    expect('an owner can still retire a live look too', o.visible.indexOf('navy') < 0 && o.visible.indexOf('spotlight') >= 0 && o.visible.indexOf('arch') >= 0, o.visible);
  }

  console.log('Christmas 2026 (browser):');
  {
    // One seasonal layer (volt-auth.js FESTIVE_SEASON + studio-engine.js festiveApply). Every case pins the
    // clock, so the suite reads the same on 10 December, 7 January and in July.
    const xmSettings = (data) => (r) => {
      const u = r.request().url();
      if (u.indexOf('type=orgsettings') >= 0) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [{ id: 'os1', type: 'orgsettings' }] }) });
      if (u.indexOf('/api/projects?id=os1') >= 0) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ project: { id: 'os1', type: 'orgsettings', data } }) });
      return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    };
    const studioAt = async (when, handler, init) => {
      const { ctx, page, errors } = await open('thabo@smesouthafrica.co.za', handler, async (pg) => {
        await pg.clock.setFixedTime(new Date(when));
        if (init) await pg.addInitScript(init);
      });
      await page.goto(base + '/studio.html', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#festive-controls', { state: 'attached', timeout: 25000 });
      const w = await page.$('#va-welcome-go'); if (w) await w.click();
      await page.waitForTimeout(2500);
      return { ctx, page, errors };
    };
    const ui = () => ({
      controls: !document.getElementById('festive-controls').classList.contains('hidden'),
      look: getComputedStyle(document.getElementById('theme-festive')).display !== 'none',
      picked: (document.querySelector('.xm-btn.on') || {}).id || '',
      payload: festivePayload(),
      looks: [...document.querySelectorAll('.theme-btn')].filter(b => getComputedStyle(b).display !== 'none').map(b => b.id.replace('theme-', '')).sort().join(),
      notice: (document.getElementById('va-retire') || {}).textContent || ''
    });
    {
      const { ctx, page, errors } = await studioAt('2026-12-10T10:00:00+02:00', json(200, {}));
      const u = await page.evaluate(ui);
      expect('in season: the Christmas trim control and the Festive look are offered', u.controls && u.look && u.looks === 'arch,festive,navy,spotlight', u);
      expect('…starting on "Season’s Greetings", which is what every render is sent', u.picked === 'xm-sg' && u.payload && u.payload.tag === 'Season\u2019s Greetings', u);
      const r = await page.evaluate(async () => {
        const base = { type: 'render-premium', brand: brandPayload(), fontBuffers: {}, logoWhiteBlob: null, logoColorBlob: null, premType: 'funding', dir: 'a',
          vals: { pill: 'Working Capital', head: 'Fuel your growth.', sub: 'Flexible business funding.', b1: 'One', b2: 'Two', b3: 'Three', cta: 'Check Eligibility →' }, w: 1080, h: 1080, scale: 0.4, trace: true, filename: 't.png' };
        const hash = async (blob) => { const b = new Uint8Array(await blob.arrayBuffer()); let h = 0; for (let i = 0; i < b.length; i++) h = (h * 31 + b[i]) >>> 0; return h; };
        const on = await postAndWait(getWorker(), base, true);                                   // postAndWait adds the trim
        const off = await postAndWait(getWorker(), Object.assign({}, base, { festive: null }), true);
        // the Freeform / Motion plate (textless): the trim is baked in as background art, and the editable
        // type still comes only from the design (the gift tag must never become a text object)
        const pOn = await postAndWait(getWorker(), Object.assign({}, base, { textless: true }), true);
        const pOff = await postAndWait(getWorker(), Object.assign({}, base, { textless: true, festive: null }), true);
        const plate = { differ: (await hash(pOn.blob)) !== (await hash(pOff.blob)), sameType: JSON.stringify(pOn.trace) === JSON.stringify(pOff.trace),
                        tagAsText: (pOn.trace || []).some(t => t.kind === 'text' && /GREETINGS|CHRISTMAS/i.test(String(t.text || ''))) };
        setFestiveTag(''); const optedOut = festivePayload(); setFestiveTag('Merry Christmas'); const mc = festivePayload();
        return { differ: (await hash(on.blob)) !== (await hash(off.blob)), rep: on.festive, offRep: off.festive, traceSame: JSON.stringify(on.trace) === JSON.stringify(off.trace), optedOut, mc, plate };
      });
      expect('the Freeform / Motion plate carries the trim as background art, and the gift tag never becomes editable text', r.plate.differ && r.plate.sameType && !r.plate.tagAsText, r.plate);
      expect('a render with the trim differs from the same render without it, and the trim was drawn (flags + gift tag)', r.differ && r.rep && r.rep.flags > 3 && r.rep.tag && /SEASON/.test(r.rep.tag.text) && !r.offRep, r.rep);
      expect('…while the design itself is untouched: its draw trace is identical with or without the trim', r.traceSame, r.traceSame);
      expect('"Off" sends no trim for this post; "Merry Christmas" sends that wording', r.optedOut === null && r.mc && r.mc.tag === 'Merry Christmas', { optedOut: r.optedOut, mc: r.mc });
      expect('no page errors', errors.length === 0, errors);
      await ctx.close();
    }
    {
      const { ctx, page, errors } = await studioAt('2026-12-10T10:00:00+02:00', xmSettings({ modules: {}, themes: {}, premium: {}, seasonal: { 'xmas-2026': false } }));
      const u = await page.evaluate(ui);
      expect('the owner switching Christmas off in Admin hides the control and the Festive look, and stops the trim', !u.controls && !u.look && u.payload === null, u);
      expect('no page errors', errors.length === 0, errors);
      await ctx.close();
    }
    {
      // 7 January: a browser that HAD the season (the seen flag is set) is told once that it's packed away
      const { ctx, page, errors } = await studioAt('2027-01-07T10:00:00+02:00', json(200, {}), () => { try { localStorage.setItem('volt_festive_seen_xmas-2026', '1'); localStorage.setItem('volt_retire_seen_v1', JSON.stringify({ classic: 1, cinematic: 1, modern: 1, editorial: 1, bold: 1 })); } catch (e) {} });
      const u = await page.evaluate(ui);
      expect('after 6 January the trim and the Festive look are gone by themselves', !u.controls && !u.look && u.payload === null && u.looks === 'arch,navy,spotlight', u);
      expect('…and someone who had it is told once that Christmas is packed away', /Christmas is packed away/.test(u.notice), u.notice);
      const back = await page.evaluate(() => { applyStudioSnapshot({ contentType: 'creative', campaign: 'standard', theme: 'festive', format: 'square', festiveTag: 'Merry Christmas' }); return { theme: state.theme, payload: festivePayload() }; });
      expect('…a session saved on the Festive look reopens on a live look, and sends no trim', back.theme !== 'festive' && back.payload === null, back);
      expect('no page errors', errors.length === 0, errors);
      await ctx.close();
    }
  }

  console.log('SmartClip page (browser):');
  {
    const { ctx, page, errors } = await open('a@smesouthafrica.co.za', json(200, {}));
    await page.route('**/video.html*', r => r.abort());   // capture the hand-off instead of navigating away
    await page.goto(base + '/smartclip.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#scan', { state: 'attached', timeout: 20000 });
    const w = await page.$('#va-welcome-go'); if (w) await w.click();
    await page.waitForTimeout(1500);
    const init = await page.evaluate(() => ({
      scanDisabled: document.getElementById('scan').disabled,
      linkHidden: getComputedStyle(document.getElementById('linkRow')).display === 'none',
      count: [...document.querySelectorAll('#count option')].filter(o => o.selected).map(o => o.value).join(),
      len: [...document.querySelectorAll('#len option')].filter(o => o.selected).map(o => o.value).join(),
      engine: typeof window.SmartClip,
    }));
    expect('the page loads with the engine ready and "Find the moments" disabled until a file is chosen', init.engine === 'object' && init.scanDisabled === true, init);
    expect('link import is a desktop-only feature: hidden on the web', init.linkHidden === true, init);
    expect('defaults are Auto count and mixed length', init.count === '0' && init.len === '15,120', init);

    const card = await page.evaluate(() => {
      clips = [{ i: 0, start: 100, end: 160, dur: 54, score: 50, title: 'MFA basics', hook: 'If there is one control', reason: 'strong claim', coldOpen: 'If there is one control',
                 pieces: [{ start: 150, end: 154 }, { start: 100, end: 130 }, { start: 140, end: 160 }], why: [] }];
      selected = new Set(); render();
      return { text: (document.querySelector('.clip') || {}).innerText || '', sendDisabled: document.getElementById('sendSel').disabled };
    });
    expect('a v2 clip card says it opens on its best line and has 3 pieces', /Opens on its best line/.test(card.text) && /3 pieces/.test(card.text), card.text);
    expect('"Send selected" stays disabled until a moment is ticked', card.sendDisabled === true, card);

    const sent = await page.evaluate(async () => {
      window.stash = async () => {};
      file = new File([new Uint8Array(8)], 'talk.mp4');
      words = [{ word: 'x', start: 151, end: 151.4 }, { word: 'y', start: 120, end: 120.4 }, { word: 'cut', start: 135, end: 135.4 }];
      await sendToEditor(clips);
      const h = JSON.parse(sessionStorage.getItem('volt_smartclip_handoff') || 'null');
      return h && { name: h.name, n: h.clips.length, pieces: h.clips[0].pieces, words: h.clips[0].words.map(x => x.word + '@' + x.start.toFixed(1)) };
    });
    expect('sending to the editor carries the pieces', !!sent && sent.name === 'talk.mp4' && sent.pieces && sent.pieces.length === 3, sent);
    expect('…and ONLY the words the viewer hears, on the edited clip\'s clock (the cold-open line first and again in place; the cut tangent dropped)', !!sent && sent.words.join() === 'x@1.0,y@24.0,x@45.0', sent);
    expect('no page errors', errors.length === 0, errors);
    await ctx.close();
  }

  console.log('Email preview sandbox (browser):');
  {
    const { ctx, page, errors } = await open('a@smesouthafrica.co.za', json(200, {}));
    await page.goto(base + '/email.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#frame', { state: 'attached', timeout: 20000 });
    const w = await page.$('#va-welcome-go'); if (w) await w.click();
    await page.waitForTimeout(800);
    const r = await page.evaluate(async () => {
      const frame = document.getElementById('frame'); window.__pwned = null;
      frame.srcdoc = previewDoc('<div class="volt-editable"><p>Hello</p><img src="x" onerror="window.top.__pwned=\'onerror\'"><script>window.top.__pwned=\'script\'</script></div>');
      await new Promise(res => setTimeout(res, 1200));
      const out = { sandbox: frame.getAttribute('sandbox'), pwned: window.__pwned };
      try {
        const doc = frame.contentDocument; wireEditableFrame(frame);
        const ed = doc.querySelector('.volt-editable'); out.editable = ed.getAttribute('contenteditable');
        ed.innerHTML = '<p>edited</p>'; ed.dispatchEvent(new Event('input', { bubbles: true })); out.synced = state.editedContent;
      } catch (e) { out.err = e.message; }
      return out;
    });
    expect('the preview frame is sandboxed', r.sandbox === 'allow-same-origin', r);
    expect('HTML injected into the preview (onerror / <script>) does NOT execute', r.pwned === null, r);
    expect('inline editing still works inside the sandboxed preview', r.editable === 'true' && r.synced === '<p>edited</p>', r);
    const pf = await page.evaluate(() => {
      lastFragment = assemble('<p>Hello</p>', false);
      const has = () => preflightRun().some(x => x.level === 'fail' && x.area === 'Footer');
      const normal = has();
      const orig = window.previewDoc;
      window.previewDoc = (f) => orig(f).replace(/unsubscribe/gi, 'x');
      const stripped = has();
      window.previewDoc = orig;
      return { normal, stripped };
    });
    expect('pre-flight does not flag the normal footer', pf.normal === false, pf);
    expect('pre-flight BLOCKS an email whose footer has lost its unsubscribe link', pf.stripped === true, pf);
    expect('no page errors', errors.length === 0, errors);
    await ctx.close();
  }

  // ---- SMESA 2026 rebrand gate, in the real pages. /api/rebrand is answered from api/_rebrand/ on
  // disk for the previewer and 403 for everyone else — exactly the two answers the server gives.
  console.log('Rebrand 2026 gate (browser):');
  {
    const R26 = JSON.stringify((await import(require('url').pathToFileURL(path.join(WEB, 'api', '_rebrand', 'index.js')).href)).definitions());
    const api = (allowed, released) => (r) => {
      const u = r.request().url();
      if (/\/api\/rebrand/.test(u)) return allowed ? r.fulfill({ status: 200, contentType: 'application/json', body: released ? R26.replace('{"version"', '{"released":true,"version"') : R26 }) : r.fulfill({ status: 403, contentType: 'application/json', body: '{"code":"REBRAND_PREVIEW_ONLY"}' });
      return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    };
    // brand26/ assets are fetched by absolute URL; serve them from this checkout.
    const assets = async (p) => p.route('https://tshephos-lab.vercel.app/brand26/**', r => r.fulfill({ path: path.join(WEB, 'brand26', r.request().url().split('/brand26/')[1]) }));
    // 17 Dec 2026: once released ALL legacy SME designs rest (volt-auth.js voltLegacyRetired) unless the owner switches
    // Admin's "Legacy designs" back to Live (org settings legacy.live === true), which the fourth run seeds.
    const liveLegacy = async (p) => { await assets(p); await p.addInitScript(() => { try { localStorage.setItem('volt_orgsettings', JSON.stringify({ t: Date.now(), v: { legacy: { live: true } } })); } catch (e) {} }); };
    for (const [who, email, allowed, released, live] of [['Joel', 'joel@smesouthafrica.co.za', true, false, false], ['a teammate', 'thabo@smesouthafrica.co.za', false, false, false], ['a teammate after release', 'thabo@smesouthafrica.co.za', true, true, false], ['a teammate after release, legacy switched back on', 'thabo@smesouthafrica.co.za', true, true, true]]) {
      const s = await open(email, api(allowed, released), live ? liveLegacy : assets);
      await s.page.goto(base + '/studio.html', { waitUntil: 'domcontentloaded' });
      await s.page.waitForSelector('#va-rail', { state: 'attached', timeout: 20000 });
      await s.page.waitForTimeout(allowed ? 9000 : 5000);
      const st = await s.page.evaluate(() => ({
        fam: !!document.getElementById('ct-r26funding'), pill: !!document.querySelector('#ct-r26funding .r26-pill'),
        n: document.querySelectorAll('.r26-fam').length,
        kit: (typeof loadBrands === 'function') ? loadBrands().some(b => b.id === 'sme26') : null,
        stored: (() => { try { return (localStorage.getItem('volt_brands_v1') || '').indexOf('sme26') >= 0; } catch (e) { return false; } })(),
        legacyGone: ['funding', 'feature', 'webinar', 'podcast'].map(k => document.getElementById('ct-' + k)).every(el => el && el.style.display === 'none'),
        keptLegacy: ['solutions', 'stagenotes'].every(k => { const el = document.getElementById('ct-' + k); return el && el.style.display !== 'none' && !el.classList.contains('legacy-off'); }),
        allLegacyOff: ['creative', 'solutions', 'stagenotes', 'hub', 'glossary', 'roundup', 'merch'].every(k => { const el = document.getElementById('ct-' + k); return el && getComputedStyle(el).display === 'none'; }),
        outsideBtn: (() => { const b = document.getElementById('ct-outside'); return !!b && !b.classList.contains('hidden'); })(),
        onType: state.contentType, adminTab: !!document.querySelector('#va-rail a.r-tile[href="admin.html"]'),
        active: (typeof getActiveBrandId === 'function') ? getActiveBrandId() : null }));
      // 18 Dec 2026 "full force": once released the 2026 kit is the default and legacy families with a 2026 version are retired.
      expect('Rail, ' + who + ': the Admin tab shows on the owner\'s account only', st.adminTab === (email === 'joel@smesouthafrica.co.za'), st);
      if (released && live) expect('Studio, ' + who + ': with legacy switched back on, only the legacy families with a 2026 version stay retired (others come back)', st.active === 'sme26' && st.legacyGone && st.keptLegacy, st);
      else if (released) expect('Studio, ' + who + ': once released, every legacy design is retired for SME: twins, Creative and the families with no 2026 version, with no "outside" button', st.active === 'sme26' && st.legacyGone && st.allLegacyOff && !st.outsideBtn && /^r26/.test(st.onType), st);
      else if (allowed) expect('Studio, ' + who + ': before release, the SME kit stays default and no legacy family is retired', st.active !== 'sme26' && !st.legacyGone, st);
      if (allowed) {
        expect('Studio, ' + who + ': fifteen 2026 families appear, each with the 2026 · Preview pill', st.n === 15 && st.pill, st);
        expect('Studio, ' + who + ': the "SME South Africa 2026" kit is offered', st.kit === true, st);
        expect('Studio, ' + who + ': …and is never written into the shared Brand Kit', st.stored === false, st);
        const ok = await s.page.evaluate(async () => { setActiveBrandId('sme26'); applyBrand(); setContentType('r26funding');
          const d = await premPost({ type: 'render-premium', brand: brandPayload(), fontBuffers: fontBuffers, premType: 'r26funding', dir: 'a', vals: premVals, w: 1080, h: 1350, scale: 1, trace: true });
          const rc = VoltRenderChecks.assertDesign(d.trace, 1080, 1350);
          return { type: state.contentType, bytes: d.blob && d.blob.size, head: (d.trace || []).some(t => t.role === 'headline' && /R5 million/.test(t.text)), err: rc.error || null,
                   stored: (localStorage.getItem('volt_brands_v1') || '').indexOf('sme26') >= 0 }; });
        expect('Studio, ' + who + ': a 2026 family renders through the page worker and passes render-checks', ok.type === 'r26funding' && ok.bytes > 10000 && ok.head && !ok.err, ok);
        expect('Studio, ' + who + ': choosing the 2026 kit still writes nothing to the shared Brand Kit', ok.stored === false, ok);
        const lb = await s.page.evaluate(() => { setContentType('r26funding'); const vis = (el) => !!el && getComputedStyle(el).display !== 'none';
          const sel = (typeof loadBrands === 'function') ? '' : '';
          return { released: !!window.voltRebrandReleased, pill: vis(document.querySelector('#ct-r26funding .r26-pill')), hint: (document.getElementById('ct-hint') || {}).innerText || '' }; });
        if (released) expect('Studio, ' + who + ': once released, no Preview pill and no "only the preview team" note', lb.released && !lb.pill && !/only (you|the preview team)/i.test(lb.hint), lb);
        else expect('Studio, ' + who + ': before release, the Preview pill and the "preview team" note show', !lb.released && lb.pill && /only the preview team/i.test(lb.hint), lb);
        const wb = await s.page.evaluate(async () => {
          setContentType('r26webinar'); setFormat('landscape');
          const out = { dims: premDims(), label: (document.querySelector('#btn-landscape .sub') || {}).textContent, canvas: document.getElementById('export-canvas').style.width,
                        modes: document.querySelectorAll('#fam-modes [data-fm]').length };
          const fields = () => [].map.call(document.querySelectorAll('#premium-fields .prem-inp'), i => i.dataset.pk);
          out.liveFields = fields();
          document.querySelector('#fam-modes [data-fm="replay"]').click();
          out.stage = premVals.stage; out.replayFields = fields();
          setPremiumDir('c'); out.stageAfterDir = premVals.stage;
          const d = await premPost({ type: 'render-premium', brand: brandPayload(), fontBuffers: fontBuffers, premType: 'r26webinar', dir: 'c', vals: premVals, w: 1280, h: 720, scale: 1, trace: true });
          out.watch = (d.trace || []).some(t => /Watch now/.test(t.text || '')); out.noDate = !(d.trace || []).some(t => /29 Oct/.test(t.text || ''));
          out.err = VoltRenderChecks.assertDesign(d.trace, 1280, 720).error || null;
          setContentType('funding'); out.backTo = premDims(); out.backLabel = (document.querySelector('#btn-landscape .sub') || {}).textContent;
          return out; });
        expect('Studio, ' + who + ': the webinar thumbnail renders at YouTube 1280×720 and says so', wb.dims.w === 1280 && wb.dims.h === 720 && /YouTube/.test(wb.label) && wb.canvas === '1280px', wb);
        expect('Studio, ' + who + ': Upcoming shows date + register, hides the replay button field', wb.modes === 2 && wb.liveFields.indexOf('date') >= 0 && wb.liveFields.indexOf('replayCta') < 0 && wb.liveFields.indexOf('stage') < 0, wb);
        expect('Studio, ' + who + ': After the event hides the date and register fields, and stays on when the direction changes', wb.stage === 'replay' && wb.replayFields.indexOf('date') < 0 && wb.replayFields.indexOf('cta') < 0 && wb.replayFields.indexOf('replayCta') >= 0 && wb.stageAfterDir === 'replay', wb);
        expect('Studio, ' + who + ': the replay render says Watch now, shows no date, passes render-checks', wb.watch && wb.noDate && !wb.err, wb);
        expect('Studio, ' + who + ': other families keep LinkedIn 1200×628', wb.backTo.w === 1200 && wb.backTo.h === 628 && /1200/.test(wb.backLabel), wb);
        const pd = await s.page.evaluate(async () => {
          setContentType('r26podcast'); setFormat('landscape');
          const out = { dims: premDims(), modes: document.querySelectorAll('#fam-modes [data-fm]').length };
          const fields = () => [].map.call(document.querySelectorAll('#premium-fields .prem-inp'), i => i.dataset.pk);
          out.outFields = fields();
          document.querySelector('#fam-modes [data-fm="soon"]').click();
          out.soonFields = fields();
          const d = await premPost({ type: 'render-premium', brand: brandPayload(), fontBuffers: fontBuffers, premType: 'r26podcast', dir: 'd', vals: premVals, w: 1280, h: 720, scale: 1, trace: true });
          out.remind = (d.trace || []).some(t => /Set a reminder/.test(t.text || '')); out.date = (d.trace || []).some(t => /6 Nov/.test(t.text || ''));
          out.ep = (d.trace || []).some(t => t.text === '10');
          out.err = VoltRenderChecks.assertDesign(d.trace, 1280, 720).error || null;
          return out; });
        expect('Studio, ' + who + ': the podcast thumbnail is YouTube 1280×720 with a New episode / Coming soon switch', pd.dims.w === 1280 && pd.dims.h === 720 && pd.modes === 2 && pd.outFields.indexOf('date') < 0 && pd.outFields.indexOf('cta') >= 0 && pd.soonFields.indexOf('date') >= 0 && pd.soonFields.indexOf('cta') < 0, pd);
        expect('Studio, ' + who + ': Coming soon shows the date and Set a reminder, the episode number is drawn, render-checks pass', pd.remind && pd.date && pd.ep && !pd.err, pd);
        const rs = await s.page.evaluate(async () => {
          const out = {};
          setContentType('r26rescover');
          const lab = (f) => (document.querySelector('#btn-' + f + ' .sub') || {}).textContent;
          setFormat('portrait'); out.a4 = premDims(); out.a4Label = lab('portrait'); out.storyLabel = lab('story');
          const d = await premPost({ type: 'render-premium', brand: brandPayload(), fontBuffers: fontBuffers, premType: 'r26rescover', dir: 'a', vals: premVals, w: 1240, h: 1754, scale: 1, trace: true });
          out.coverErr = VoltRenderChecks.assertDesign(d.trace, 1240, 1754).error || null; out.coverHead = (d.trace || []).some(t => t.role === 'headline' && /Onboarding/.test(t.text || ''));
          // each of the four types has its OWN design, not one layout in four colours
          const sig = { a: /Employment contract signed/, b: /Spot the/, c: /32 pages/, d: /1,200/ }; out.types = {};
          for (const dk of ['a', 'b', 'c', 'd']) {
            setPremiumDir(dk);
            const rt = await premPost({ type: 'render-premium', brand: brandPayload(), fontBuffers: fontBuffers, premType: 'r26rescover', dir: dk, vals: premVals, w: 1240, h: 1754, scale: 1, trace: true });
            const txt = (rt.trace || []).filter(t => t.kind === 'text').map(t => t.text || '');
            out.types[dk] = { own: txt.some(t => sig[dk].test(t)), foreign: ['a', 'b', 'c', 'd'].filter(o => o !== dk && o !== 'c' && txt.some(t => sig[o].test(t))).length, err: VoltRenderChecks.assertDesign(rt.trace, 1240, 1754).error || null };
          }
          setPremiumDir('a');
          { const box = document.getElementById('premium-image'); out.coverPhotoSlot = !!box && !box.classList.contains('hidden'); out.coverPhotoLabel = PREM_PHOTO['r26rescover'] || ''; }
          // default (no picture) vs a picture: both must render clean and differ
          const oc = new OffscreenCanvas(900, 600); { const x = oc.getContext('2d'); const g = x.createLinearGradient(0, 0, 900, 600); g.addColorStop(0, '#f4b183'); g.addColorStop(1, '#3b4a6b'); x.fillStyle = g; x.fillRect(0, 0, 900, 600); x.fillStyle = '#1b1f33'; x.fillRect(100, 300, 160, 300); x.fillRect(320, 220, 200, 380); }
          const pic = await oc.convertToBlob({ type: 'image/png' });
          const base = { type: 'render-premium', brand: brandPayload(), fontBuffers: fontBuffers, premType: 'r26rescover', dir: 'a', vals: premVals, w: 1240, h: 1754, scale: 1, trace: true };
          const withPic = await premPost(Object.assign({}, base, { featuredBlob: pic }));
          out.picErr = VoltRenderChecks.assertDesign(withPic.trace, 1240, 1754).error || null; out.picDiffers = withPic.blob.size !== d.blob.size;
          setContentType('r26resfeature'); { const box = document.getElementById('premium-image'); out.featPhotoSlot = !!box && !box.classList.contains('hidden'); }
          setFormat('landscape'); out.card = premDims(); out.cardLabel = lab('landscape');
          const f = await premPost({ type: 'render-premium', brand: brandPayload(), fontBuffers: fontBuffers, premType: 'r26resfeature', dir: 'b', vals: premVals, w: 1500, h: 1000, scale: 1, trace: true });
          out.featErr = VoltRenderChecks.assertDesign(f.trace, 1500, 1000).error || null; out.featBytes = f.blob && f.blob.size;
          setContentType('funding'); out.back = lab('portrait'); out.backDims = premDims();
          return out; });
        expect('Studio, ' + who + ': Resource cover offers A4 (1240×1754) and a 2:3 e-book size, and renders clean', rs.a4.w === 1240 && rs.a4.h === 1754 && /A4/.test(rs.a4Label) && /2:3/.test(rs.storyLabel) && !rs.coverErr && rs.coverHead, rs);
        expect('Studio, ' + who + ': Template, Guide, E-book and Report/Survey each have their own design (checklist / steps / cube / stats) and render clean', ['a', 'b', 'c', 'd'].every(k => rs.types[k] && rs.types[k].own && rs.types[k].foreign === 0 && !rs.types[k].err), rs.types);
        expect('Studio, ' + who + ': resources take an OPTIONAL picture, labelled "never people", and fall back to the brand artwork without one', rs.coverPhotoSlot === true && rs.featPhotoSlot === true && /never people/i.test(rs.coverPhotoLabel) && !rs.picErr && rs.picDiffers, rs);
        expect('Studio, ' + who + ': Resource feature image is the 3:2 card (1500×1000) and renders clean', rs.card.w === 1500 && rs.card.h === 1000 && /3:2/.test(rs.cardLabel) && !rs.featErr && rs.featBytes > 20000, rs);
        expect('Studio, ' + who + ': other families get their normal size labels back', /1080×1350/.test(rs.back) && rs.backDims.w === 1200, rs);
      } else {
        expect('Studio, ' + who + ': no 2026 family, no 2026 kit', !st.fam && st.n === 0 && st.kit === false, st);
        const nb = await s.page.evaluate(() => ({ web: !!document.getElementById('ct-r26webinar'), label: (document.querySelector('#btn-landscape .sub') || {}).textContent, modes: !document.getElementById('fam-modes') || document.getElementById('fam-modes').classList.contains('hidden') }));
        expect('Studio, ' + who + ': no webinar thumbnail, Landscape still 1200×628, no state switch', !nb.web && /1200/.test(nb.label) && nb.modes, nb);
      }
      await s.page.goto(base + '/email.html', { waitUntil: 'domcontentloaded' });
      await s.page.waitForSelector('#va-rail', { state: 'attached', timeout: 20000 });
      await s.page.waitForTimeout(5000);
      const em = await s.page.evaluate(() => ({ opts: [].map.call(document.querySelectorAll('#shellVariant option'), o => o.value).filter(v => /^t26/.test(v)),
        value: document.getElementById('shellVariant').value, fullHidden: !!(document.querySelector('#shellVariant option[value="full"]') || {}).hidden,
        lightShown: !(document.querySelector('#shellVariant option[value="light"]') || {}).hidden,
        noLegacyLeft: [].every.call(document.querySelectorAll('#shellVariant option'), o => /^t26/.test(o.value) || o.hidden),
        firstGroup: !!(document.getElementById('shellVariant').firstElementChild || {}).getAttribute && document.getElementById('shellVariant').firstElementChild.hasAttribute('data-r26'),
        tpl: typeof TEMPLATES === 'object' ? Object.keys(TEMPLATES).filter(k => /^t26/.test(k)).length : -1 }));
      if (released && live) expect('Email, ' + who + ': with legacy switched back on, the 2026 group is on top, Tuesday Brief opens in 2026, only the twins are retired (light stays)', em.value === 't26tuesday' && em.fullHidden && em.lightShown && em.firstGroup, em);
      else if (released) expect('Email, ' + who + ': once released, only 2026 templates are offered (light, sequence, sponsored and HUB retired too)', /^t26/.test(em.value) && em.fullHidden && !em.lightShown && em.noLegacyLeft && em.firstGroup, em);
      else if (allowed) expect('Email, ' + who + ': before release, the legacy Tuesday Brief stays the default', em.value === 'full' && !em.fullHidden, em);
      if (allowed) {
        expect('Email, ' + who + ': five 2026 templates in the picker', em.opts.length === 5 && em.tpl === 5, em);
        const out = await s.page.evaluate(() => { const sv = document.getElementById('shellVariant'); sv.value = 't26funding'; sv.dispatchEvent(new Event('change'));
          loadStarter(); r26RenderPanel(); const f = assemble(state.body || '', false);
          return { jak: /Plus Jakarta Sans/.test(f), oswald: /Oswald|Roboto/.test(f), unsub: /\{\{ unsubscribe_url \}\}/.test(f), sections: (f.match(/data-s26=/g) || []).length,
                   panel: document.getElementById('r26Panel').style.display, rows: document.querySelectorAll('#r26Sections [data-r26="up"]').length }; });
        expect('Email, ' + who + ': the Funding Weekly starter assembles in 2026 type, no Oswald/Roboto, merge tags intact', out.jak && !out.oswald && out.unsub && out.sections >= 6, out);
        expect('Email, ' + who + ': the 2026 panel lists its sections for reordering', out.panel === 'block' && out.rows === out.sections, out);
        const mv = await s.page.evaluate(() => { const before = [].map.call(document.querySelectorAll('#r26Sections span'), x => x.textContent);
          document.querySelector('#r26Sections [data-r26="down"][data-i="0"]').click();
          const after = [].map.call(document.querySelectorAll('#r26Sections span'), x => x.textContent); return { before: before.slice(0, 2), after: after.slice(0, 2) }; });
        expect('Email, ' + who + ': ▼ moves a section down', mv.before[0] === mv.after[1] && mv.before[1] === mv.after[0], mv);
      } else {
        expect('Email, ' + who + ': no 2026 template anywhere', em.opts.length === 0 && em.tpl === 0, em);
      }
      await s.page.goto(base + '/video.html', { waitUntil: 'domcontentloaded' });
      await s.page.waitForSelector('#va-rail', { state: 'attached', timeout: 20000 });
      await s.page.waitForTimeout(5000);
      const vd = await s.page.evaluate(() => ({ btn: !!document.querySelector('#tmplSeg [data-tp="smesa26"] .r26-pill'), tpl: !!VIDEO_TEMPLATES.smesa26, hooks: !!window.R26V, note: (VIDEO_TEMPLATES.smesa26 || {}).note || '',
        template: state.template, legacyGone: ['webinar', 'podcast', 'summit'].every(k => { const b = document.querySelector('#tmplSeg [data-tp="' + k + '"]'); return b && b.style.display === 'none'; }),
        qaShown: (document.querySelector('#tmplSeg [data-tp="qa"]') || { style: {} }).style.display !== 'none',
        freeShown: (document.querySelector('#tmplSeg [data-tp="free"]') || { style: {} }).style.display !== 'none' }));
      if (released && live) expect('Video, ' + who + ': with legacy switched back on, the 2026 package is the default and only Webinar/Podcast/Summit stay retired (Q&A back)', vd.template === 'smesa26' && vd.legacyGone && vd.qaShown && vd.freeShown, vd);
      else if (released) expect('Video, ' + who + ': once released, only the 2026 looks are offered (Q&A and Freeform retired too)', vd.template === 'smesa26' && vd.legacyGone && !vd.qaShown && !vd.freeShown, vd);
      else if (allowed) expect('Video, ' + who + ': before release, the legacy Webinar look stays the default', vd.template === 'webinar' && !vd.legacyGone, vd);
        if (released) expect('Video, ' + who + ': once released, the template note drops the preview-only line', !/only (you|the preview team)/i.test(vd.note), vd);
      if (allowed) {
        expect('Video, ' + who + ': the SME SA 2026 template appears with its pill', vd.btn && vd.tpl && vd.hooks, vd);
        const fr = await s.page.evaluate(() => { applyTemplate('smesa26', { quiet: true }); drawIntroCard(0.5); drawOutroCard(0.5);
          const d = ctx.getImageData(W / 2, H / 2, 1, 1).data; return { tpl: state.template, cap: state.capColor, intro: introDur(), px: [d[0], d[1], d[2]] }; });
        expect('Video, ' + who + ': applying it sets the 2026 look and draws its cards', fr.tpl === 'smesa26' && fr.cap === '#DC183C' && fr.intro > 2, fr);
        const ph = await s.page.evaluate(async () => {
          $('#nameName').value = 'Prudence Gcabashe';
          const px = () => { drawIntroCard(0.6); const d = ctx.getImageData(Math.round(W * 0.095), Math.round(H * 0.575), 1, 1).data; return d[0] + ',' + d[1] + ',' + d[2]; };
          const probe = () => { ctx.clearRect(0, 0, W, H); drawIntroCard(0.6); return ctx.getImageData(0, 0, W, H); };
          const before = probe();
          const c = document.createElement('canvas'); c.width = c.height = 200; const x = c.getContext('2d'); x.fillStyle = '#29A37A'; x.fillRect(0, 0, 200, 200);
          const blob = await new Promise(r => c.toBlob(r)); const dt = new DataTransfer(); dt.items.add(new File([blob], 'speaker.png', { type: 'image/png' }));
          const inp = $('#r26Photo'); inp.files = dt.files; inp.dispatchEvent(new Event('change'));
          await new Promise(r => setTimeout(r, 600));
          const after = probe(); let green = 0, base = 0;
          for (let i = 0; i < after.data.length; i += 4) { if (Math.abs(after.data[i] - 41) < 6 && Math.abs(after.data[i + 1] - 163) < 6 && Math.abs(after.data[i + 2] - 122) < 6) green++; if (Math.abs(before.data[i] - 41) < 6 && Math.abs(before.data[i + 1] - 163) < 6 && Math.abs(before.data[i + 2] - 122) < 6) base++; }
          let tainted = false; try { cv.toDataURL(); } catch (e) { tainted = true; }
          return { has: window.R26V.hasPhoto(), green, base, tainted };
        });
        expect('Video, ' + who + ': a chosen speaker photo fills the intro ring (and the canvas stays exportable)', ph.has && ph.green > 5000 && ph.base < 100 && !ph.tainted, ph);
      } else {
        expect('Video, ' + who + ': no 2026 template', !vd.btn && !vd.tpl && !vd.hooks, vd);
      }
      // Fix footage: a near-white screen behind a dark, blue-lit speaker — the Summit stage problem.
      {
        const fx = await s.page.evaluate(async () => {
          const c = document.createElement('canvas'); c.width = 1080; c.height = 1920; const x = c.getContext('2d');
          x.fillStyle = 'rgb(170,230,250)'; x.fillRect(0, 0, 1080, 1920);                  // projector screen
          x.fillStyle = 'rgb(60,95,160)'; x.fillRect(340, 700, 400, 1220);                   // speaker
          x.fillStyle = 'rgb(18,26,52)'; x.fillRect(300, 1700, 480, 220);                   // dark jacket / floor: stages are never black-free
          const bmp = await createImageBitmap(c), seg = { segStart: 0, segDur: 10, idx: 0 };
          const paint = () => { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); paintTimeline(1, seg, bmp, 1080, 1920);
            const at = (px, py) => Array.from(ctx.getImageData(Math.round(W * px), Math.round(H * py), 1, 1).data.slice(0, 3)); return { screen: at(0.1, 0.15), person: at(0.5, 0.75) }; };
          const look = state.look, fill = state.fill; state.look = 'natural'; state.fill = 'crop';
          const off = paint();
          document.getElementById('tog-fix').click();
          for (let i = 0; i < 5; i++) paint();
          const on = paint(); state.fixCompare = true; const cmp = paint(); state.fixCompare = false;
          let tainted = false; try { cv.toDataURL(); } catch (e) { tainted = true; }
          const saved = serializeLook();
          document.getElementById('tog-fix').click(); state.look = look; state.fill = fill;
          return { ui: document.querySelectorAll('#f-fix .fix-amt').length, off, on, cmp, tainted, savedFix: !!(saved.toggles.fix && saved.fix && saved.fix.screen) };
        });
        const sum = a => a[0] + a[1] + a[2];
        expect('Video, ' + who + ': Fix footage has its four controls', fx.ui === 4, fx);
        expect('Video, ' + who + ': Fix footage tames the bright screen and keeps the speaker from going darker', sum(fx.on.screen) < sum(fx.off.screen) - 60 && sum(fx.on.person) >= sum(fx.off.person) - 10, fx);
        expect('Video, ' + who + ': Fix footage warms a blue-lit speaker', (fx.on.person[2] - fx.on.person[0]) < (fx.off.person[2] - fx.off.person[0]) - 15, fx);
        expect('Video, ' + who + ': "Hold to compare" shows the original, and the canvas stays exportable', sum(fx.cmp.screen) === sum(fx.off.screen) && !fx.tainted, fx);
        expect('Video, ' + who + ': a saved look keeps the Fix footage settings', fx.savedFix, fx);
      }
      // Stage colour fix (stage-grade.js, grade v3): a blue-lit face whose colour is compression noise.
      {
        const sg = await s.page.evaluate(async () => {
          let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
          const c = document.createElement('canvas'); c.width = 1280; c.height = 720; const x = c.getContext('2d');
          const im = x.createImageData(1280, 720);
          for (let y = 0; y < 720; y++) for (let i = 0; i < 1280; i++) {
            let r = 40, g = 70, b = 140;                                                     // blue stage light
            if (i > 800) { r = 200; g = 230; b = 245; }                                       // the screen
            const dx = (i - 520) / 110, dy = (y - 300) / 140;
            if (dx * dx + dy * dy < 1) { const Y = 0.28 + 0.12 * (1 - dy) / 2, cb = 0.02 + (rnd() - 0.5) * 0.08, cr = 0.02 + (rnd() - 0.5) * 0.08;
              r = (Y + 1.5748 * cr) * 255; b = (Y + 1.8556 * cb) * 255; g = (Y - 0.2126 * r / 255 - 0.0722 * b / 255) / 0.7152 * 255; }
            const k = (y * 1280 + i) * 4; im.data[k] = r; im.data[k + 1] = g; im.data[k + 2] = b; im.data[k + 3] = 255;
          }
          x.putImageData(im, 0, 0);
          const bmp = await createImageBitmap(c), seg = { segStart: 0, segDur: 10, idx: 0 };
          const keep = { look: state.look, fill: state.fill, fmt: state.format };
          state.look = 'natural'; state.fill = 'crop';
          const face = () => { const d = ctx.getImageData(0, 0, W, H).data; let bl = 0, n = 0, sx = 0, sy = 0; const hs = [];
            // the face is the only mid-bright, non-screen blob: measure its blueness and how much its hue wanders
            for (let k = 0; k < d.length; k += 16) { const r = d[k] / 255, g = d[k + 1] / 255, b = d[k + 2] / 255, Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
              if (Y < 0.2 || Y > 0.6) continue; const cb = (b - Y) / 1.8556, cr = (r - Y) / 1.5748; bl += b - r; n++; const a = Math.atan2(cr, cb); hs.push(a); sx += Math.cos(a); sy += Math.sin(a); }
            const m = Math.atan2(sy, sx); let sd = 0; hs.forEach(a => { const dd = Math.atan2(Math.sin(a - m), Math.cos(a - m)); sd += dd * dd; });
            return { n, blue: n ? bl / n : 0, spread: hs.length ? Math.sqrt(sd / hs.length) * 180 / Math.PI : 0 }; };
          const paint = (t) => { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); paintTimeline(t || 1, seg, bmp, 1280, 720); };
          paint(); const off = face();
          document.getElementById('tog-stage').click(); paint(1); await new Promise(r => setTimeout(r, 900));
          stageGrader.reset(); stageGrader.startRecording();
          for (let i = 0; i < 8; i++) paint(1 + i / 30);
          const rep = stageGrader.stopRecording(); stageScoreShow(rep);
          const on = face();
          state.stageCompare = true; paint(1.3); const cmp = face(); state.stageCompare = false;
          let tainted = false; try { cv.toDataURL(); } catch (e) { tainted = true; }
          state.stage.ref = window.StageGrade.referenceFrom(c); paint(1.4); const withRef = face();
          const saved = serializeLook(); state.stage.ref = null;
          document.getElementById('tog-stage').click(); Object.assign(state, { look: keep.look, fill: keep.fill });
          return { ui: !!document.getElementById('stageAmt') && !!document.getElementById('stageRefBtn'), off, on, cmp, withRef, tainted, rep,
                   line: (document.getElementById('stageScore') || {}).textContent || '', savedStage: !!(saved.toggles.stage && saved.stage && saved.stage.ref && saved.stage.ref.v) };
        });
        expect('Video, ' + who + ': Stage colour fix has its controls (strength, compare, match a frame)', sg.ui, sg);
        expect('Video, ' + who + ': Stage colour fix takes the blue stage cast off the speaker', sg.on.blue < sg.off.blue - 0.08, sg);
        expect('Video, ' + who + ': Stage colour fix evens out patchy skin colour', sg.on.spread < sg.off.spread * 0.6, sg);
        expect('Video, ' + who + ': "Hold to compare" shows the ungraded clip, and the canvas stays exportable', Math.abs(sg.cmp.blue - sg.off.blue) < 0.01 && !sg.tainted, sg);
        expect('Video, ' + who + ': an export gets a colour check line', sg.rep && sg.rep.frames >= 3 && /Colour check/.test(sg.line), sg);
        expect('Video, ' + who + ': matching a reference frame still grades, and a saved look keeps the reference', sg.withRef.n > 0 && sg.withRef.blue < sg.off.blue && sg.savedStage, sg);
      }
      // Slides layout + Punch captions (studied from OpusClip, Nov 2026).
      {
        const sl = await s.page.evaluate(async () => {
          const mk = (fn) => { const c = document.createElement('canvas'); c.width = 96; c.height = 54; const x = c.getContext('2d'); fn(x); return x.getImageData(0, 0, 96, 54); };
          const slide = mk(x => { x.fillStyle = '#fff'; x.fillRect(0, 0, 96, 54); x.fillStyle = '#123'; for (let y = 8; y < 50; y += 5) x.fillRect(8, y, 60 + (y % 3) * 6, 2); });
          const cam = (k) => mk(x => { for (let y = 0; y < 54; y++) for (let i = 0; i < 96; i++) { x.fillStyle = 'rgb(' + ((i * 7 + k * 40 + y * 3) % 200 + 30) + ',' + ((y * 5 + k * 25) % 180 + 40) + ',' + ((i + y + k * 60) % 150 + 60) + ')'; x.fillRect(i, y, 1, 1); } });
          const slideScoreS = slideScore([slide, slide, slide]), camScore = slideScore([cam(0), cam(1), cam(2)]);
          // paint a 16:9 slide through the real painter in Slides mode with Punch captions
          const c = document.createElement('canvas'); c.width = 1280; c.height = 720; const x = c.getContext('2d');
          x.fillStyle = '#fff'; x.fillRect(0, 0, 1280, 720); x.fillStyle = '#0C1F31'; x.fillRect(80, 80, 1120, 90);
          const bmp = await createImageBitmap(c), seg = { segStart: 0, segDur: 10, idx: 0 };
          const keep = { fill: state.fill, look: state.look, lines: state.lines, cOn: state.captionsOn, bg: state.capBg, col: state.capColor, hook: state.hookOn };
          const ws = 'attackers only need one account'.split(' ').map((w, i) => ({ word: w, start: i * 0.4, end: i * 0.4 + 0.3 }));
          state.fill = 'slides'; state.look = 'natural'; state.lines = groupLines(ws); state.captionsOn = true; state.capBg = 'punch'; state.capColor = '#DC183C'; state.hookOn = false;
          ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); paintTimeline(0.1, seg, bmp, 1280, 720);
          const box = state._slidesBox, capY = slidesCaptionY();
          // the keyword ATTACKERS sits on a red box in the lower band; the slide itself stays white
          let red = 0, redTop = H, redBot = 0;
          const img = ctx.getImageData(0, 0, W, H).data;
          for (let y = 0; y < H; y += 2) for (let i = 0; i < W; i += 2) { const k = (y * W + i) * 4; if (img[k] > 190 && img[k + 1] < 60 && img[k + 2] < 90) { red++; redTop = Math.min(redTop, y); redBot = Math.max(redBot, y); } }
          const slidePx = ctx.getImageData(Math.round(W * 0.5), Math.round(box.top + box.h * 0.75), 1, 1).data;
          const keys = punchChunks(state.lines[0]).map(b => b.words[b.key] && b.words[b.key].word);
          Object.assign(state, { fill: keep.fill, look: keep.look, lines: keep.lines, captionsOn: keep.cOn, capBg: keep.bg, capColor: keep.col, hookOn: keep.hook });
          return { slideScoreS, camScore, box: { top: Math.round(box.top), bottom: Math.round(box.bottom), w: Math.round(box.w) }, W, H, capY: Math.round(capY), red, redTop, redBot, slidePx: Array.from(slidePx.slice(0, 3)), keys,
                   btn: !!document.querySelector('#fillSeg [data-fill="slides"]') && !!document.querySelector('#capBgSeg [data-bg="punch"]') };
        });
        expect('Video, ' + who + ': slide detection scores a deck high and a camera shot low', sl.slideScoreS >= 0.72 && sl.camScore < 0.72, sl);
        expect('Video, ' + who + ': the Slides layout runs the slide full width and leaves bands above and below', sl.btn && sl.box.w === sl.W && sl.box.top > sl.H * 0.2 && sl.box.bottom < sl.H * 0.75, sl);
        expect('Video, ' + who + ': Punch captions sit in the band BELOW the slide, never on it', sl.capY > sl.box.bottom && sl.red > 200 && sl.redTop > sl.box.bottom, sl);
        expect('Video, ' + who + ': the slide itself is drawn untouched (white stays white)', sl.slidePx.every(v => v > 240), sl);
        expect('Video, ' + who + ': Punch picks the meaning-carrying word per beat, not filler', sl.keys[0] === 'attackers' && sl.keys.indexOf('only') < 0, sl);
      }
      // SmartClip v2 hand-off: a clip made of pieces in PLAY order (cold open first, then the setup).
      {
        const pc = await s.page.evaluate(() => {
          const keep = { q: scQueue, ts: state.trimStart, te: state.trimEnd, dur: state.duration, pieces: state.pieces, lines: state.lines, words: state.words };
          state.duration = 300;
          scQueue = [{ start: 100, end: 160, title: 'MFA', hook: 'If there is one control, let it be MFA', score: 50,
                       pieces: [{ start: 150, end: 154 }, { start: 100, end: 130 }, { start: 140, end: 160 }],
                       words: [{ word: 'If', start: 0, end: 0.3 }, { word: 'there', start: 0.3, end: 0.6 }] }];
          applyQueued(0);
          const seg = { idx: -1, local: 0, segStart: 0, segDur: clipDur() };
          const out = { dur: clipDur(), trim: [state.trimStart, state.trimEnd], at1: clipSrcTime(seg, 1), at5: clipSrcTime(seg, 5), at36: clipSrcTime(seg, 36),
                        tighten: (tightenPauses(), document.getElementById('capStatus') ? document.getElementById('capStatus').textContent : '') };
          document.getElementById('trimEnd').value = '150'; document.getElementById('trimEnd').dispatchEvent(new Event('input'));
          out.afterTrim = state.pieces;
          Object.assign(state, { trimStart: keep.ts, trimEnd: keep.te, duration: keep.dur, pieces: keep.pieces, lines: keep.lines, words: keep.words }); scQueue = keep.q;
          return out;
        });
        expect('Video, ' + who + ': a SmartClip v2 clip plays its pieces in order — cold open first, then the setup', pc.dur === 54 && pc.at1 === 151 && pc.at5 === 101 && pc.at36 === 142, pc);
        expect('Video, ' + who + ': the edited clip spans its pieces, and a manual trim turns it back into one stretch', pc.trim[0] === 100 && pc.trim[1] === 160 && pc.afterTrim === null, pc);
        expect('Video, ' + who + ': Tighten pauses leaves an already-edited clip alone', /already edited/.test(pc.tighten), pc);
      }
      // Old desktop shell (1.0.0): toMp4 without the CFR fix. MP4 must be off and the update note shown.
      {
        const sh = await s.page.evaluate(() => {
          const had = window.voltNative; window.voltNative = { toMp4: () => ({ ok: true }) };
          const old = { mp4: canMp4(), label: exportLabel(), oldShell: oldDesktopShell() }; showShellUpdateNote();
          const note = document.getElementById('shellUpdateNote'); const text = note ? note.textContent : '';
          if (note) note.remove();
          window.voltNative = { toMp4: () => ({ ok: true }), fx: { begin: () => ({}) } };
          const fresh = { mp4: canMp4(), label: exportLabel(), oldShell: oldDesktopShell() };
          window.voltNative = had; return { old, fresh, text };
        });
        expect('Video, ' + who + ': an out-of-date desktop app saves WebM instead of the endless MP4 conversion, and says to update', !sh.old.mp4 && /\.webm/.test(sh.old.label) && sh.old.oldShell && /out of date/.test(sh.text), sh);
        expect('Video, ' + who + ': a current desktop app still exports MP4', sh.fresh.mp4 && /\.mp4/.test(sh.fresh.label) && !sh.fresh.oldShell, sh);
      }
      // Reopen: a session left on a 2026 design must come back on it, not on Creative. The 2026
      // families load AFTER the autosave restore runs, so the snapshot has to survive that gap.
      {
        const SNAP = { contentType: 'r26webinar', premiumDir: 'c', campaign: 'standard', theme: 'navy', format: 'landscape', showFooter: true, currentSlide: 0,
          slides: ['x'], premVals: { stage: 'replay', series: 'SME Webinars', head: 'Reopen *test* title', date: 'Thu 29 Oct', name: 'N', role: 'R', cta: 'Register free', replayCta: 'Watch now', url: 'x' } };
        await s.page.goto(base + '/studio.html', { waitUntil: 'domcontentloaded' });
        await s.page.waitForSelector('#va-rail', { state: 'attached', timeout: 20000 });
        if (allowed) {
          // the real flow: open the design, edit it, and let Studio save it on the way out
          await s.page.waitForTimeout(8000);
          await s.page.evaluate(() => { setContentType('r26webinar'); setPremiumDir('c'); document.querySelector('#fam-modes [data-fm="replay"]').click();
            premVals.head = 'Reopen *test* title'; renderPremFields(); if (window.voltAutosaveNow) window.voltAutosaveNow(); });
        } else {
          // someone without access, holding the same saved session: seeded at document start, after
          // the previous page's own save-on-exit, so nothing overwrites it before Studio reads it
          await s.page.addInitScript((snap) => { try { const k = 'volt_autosave_' + (location.pathname.split('/').pop() || 'index').toLowerCase();
            localStorage.setItem(k, JSON.stringify({ t: Date.now(), m: {}, c: {}, e: {}, mods: { studio: snap } }));
            localStorage.setItem('volt_state_studio', JSON.stringify({ t: Date.now(), v: snap })); } catch (e) {} }, SNAP);
        }
        await s.page.reload({ waitUntil: 'domcontentloaded' });
        await s.page.waitForSelector('#va-rail', { state: 'attached', timeout: 20000 });
        await s.page.waitForTimeout(allowed ? 10000 : 6000);
        const ro = await s.page.evaluate(() => ({ type: state.contentType, dir: state.premiumDir, stage: premVals.stage, head: premVals.head, dims: premDims(),
          modeOn: !!document.querySelector('#fam-modes [data-fm="replay"].on'), fam: !!document.getElementById('ct-r26webinar'), saved: (window.voltState.load('studio') || {}).contentType }));
        if (allowed) {
          expect('Studio, ' + who + ': a session left on a 2026 design reopens on it (family, direction, state, copy, size)',
            ro.type === 'r26webinar' && ro.dir === 'c' && ro.stage === 'replay' && ro.head === 'Reopen *test* title' && ro.dims.w === 1280 && ro.modeOn, ro);
        } else {
          expect('Studio, ' + who + ': the same saved session opens on Creative, nothing 2026 appears', ro.type === 'creative' && !ro.fam, ro);
        }
      }
      expect('no page errors (' + who + ')', s.errors.length === 0, s.errors);
      await s.ctx.close();
    }
  }

  // The 2026 definitions are ~160 KB: only the pages that use them may fetch them. After release every
  // teammate would otherwise download them on every page (Copy, Stats, Schedule, ...).
  console.log('Rebrand 2026 loading (browser):');
  for (const [pageName, expected] of [['home.html', 0], ['schedule.html', 0], ['studio.html', 1], ['email.html', 1], ['video.html', 1]]) {
    let n = 0;
    const s = await open('joel@smesouthafrica.co.za', (r) => { if (/\/api\/rebrand/.test(r.request().url())) { n++; return r.fulfill({ status: 403, contentType: 'application/json', body: '{}' }); } return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
    await s.page.goto(base + '/' + pageName, { waitUntil: 'domcontentloaded' });
    await s.page.waitForSelector('#va-rail', { state: 'attached', timeout: 20000 });
    await s.page.waitForTimeout(3500);
    expect(pageName + ': ' + (expected ? 'asks for the 2026 definitions (once)' : 'never asks for the 2026 definitions'), expected ? n === 1 : n === 0, n);
    await s.ctx.close();
  }

  await browser.close(); srv.close();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('browser tests errored: ' + e.message); srv.close(); process.exit(1); });
