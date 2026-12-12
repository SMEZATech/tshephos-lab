// Run by smoke.cjs. What a SENT email keeps when a mail client throws away the <style> block
// (Outlook desktop and several webmail views do). email-blocks.js is a classic browser script, so it
// is loaded into a sandbox the same way the page loads it.
const fs = require("fs"), path = require("path"), vm = require("vm");
const ctx = {}; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "email-blocks.js"), "utf8") + "\n;this.__t = { inlineBaseTypography, TYPO_2026 };", ctx);
const { inlineBaseTypography, TYPO_2026 } = ctx.__t;

let pass = 0, fail = 0;
const expect = (name, cond, detail) => { if (cond) { pass++; console.log("  ok   " + name); } else { fail++; console.log("  FAIL " + name + "  → " + String(detail).slice(0, 300)); } };

// The exact shapes from the 8 Dec 2026 Tuesday.
const img = '<img src="https://x/Burnout.png" alt="" class="newsletter-image">';
const rel = '<a href="https://x/a" class="related-link">Managing Stress</a>';
const body = '<p>See <a href="https://x/b">this guide</a>.</p>' + img + rel;

let out = inlineBaseTypography(body);
const outImg = out.match(/<img[^>]*>/)[0];
expect("legacy article image gets an inline width cap", /max-width:530px/.test(outImg) && /width:100%/.test(outImg), outImg);
expect("…and an Outlook width attribute", /\bwidth="530"/.test(outImg), outImg);
const links = out.match(/<a\b[^>]*>/g);
expect("legacy body link gets the brand red inline", /color:#9c1c1f/.test(links[0]), links[0]);
expect("related-reading link keeps its navy look inline", /color:#0a2c3d/.test(links[1]), links[1]);

const styled = '<a href="#" style="color:#ffffff;padding:10px;">Button</a><img class="newsletter-image" style="width:200px" width="200" src="x" alt="a">';
out = inlineBaseTypography(styled);
expect("a link that already sets its colour is left alone", out.includes('style="color:#ffffff;padding:10px;"'), out);
expect("an image that already has a style and width is left alone", out.includes('style="width:200px" width="200"'), out);

const fontOnly = '<a href="#" class="related-link" style="font-family:\'Roboto\',Arial;">R</a>';
out = inlineBaseTypography(fontOnly);
expect("a link with only a font-family still gets its colour", /color:#0a2c3d/.test(out) && /font-family/.test(out), out);

out = inlineBaseTypography(body, TYPO_2026);
expect("2026: related-reading link keeps the 2026 red (unreleased look unchanged)", /color:#DC183C/.test(out.match(/<a\b[^>]*related-link[^>]*>/)[0]), out);
expect("2026: article image gets the 2026 width cap", /max-width:520px/.test(out) && /\bwidth="520"/.test(out), out);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
