// Static assertions on web/ (Node, no browser): the privacy and sub-path
// promises must be visible in the shipped files themselves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WEB = fileURLToPath(new URL("../web/", import.meta.url));
const read = (f) => readFileSync(path.join(WEB, f), "utf8");

function walk(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) { if (p !== path.join(WEB, "vendor")) walk(p, out); }
    else out.push(p);
  }
  return out;
}
// text sources we own (vendor/ excluded; models and photos are binary or data)
const SOURCES = walk(WEB).filter((p) => /\.(html|js|mjs|css)$/.test(p));

const parseCsp = (content) => Object.fromEntries(content.split(";").map((d) => d.trim()).filter(Boolean).map((d) => {
  const [name, ...vals] = d.split(/\s+/);
  return [name, vals];
}));
const csp = () => {
  const m = read("index.html").match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"\s*>/i);
  assert.ok(m, "index.html needs <meta http-equiv=\"Content-Security-Policy\" content=\"...\">");
  return parseCsp(m[1]);
};

test("index.html carries the CSP meta tag, and it is tight", () => {
  const p = csp();
  assert.deepEqual(p["connect-src"], ["'self'"]);
  assert.deepEqual(p["default-src"], ["'self'"]);
  assert.deepEqual(p["object-src"], ["'none'"]);
  assert.deepEqual(p["base-uri"], ["'none'"]);
  assert.deepEqual(p["form-action"], ["'none'"]);
  for (const [d, vals] of Object.entries(p)) {
    for (const v of vals) {
      assert.ok(!/^'unsafe-(inline|eval)'$/.test(v), `${d} must not allow ${v}`);
      assert.ok(v !== "*" && !/^https?:/.test(v) && !/^wss?:/.test(v), `${d} must not allow ${v}`);
    }
  }
  assert.ok(p["script-src"].includes("'self'"));
  // the meta must come before any script/style/link so that it governs them
  const html = read("index.html");
  const at = html.search(/http-equiv="Content-Security-Policy"/i);
  assert.ok(at > 0);
  for (const re of [/<script/i, /<link/i, /<style/i, /<img/i]) {
    const i = html.search(re);
    assert.ok(i === -1 || i > at, `${re} appears before the CSP meta`);
  }
});

test("index.html has no inline script, inline style or inline event handler", () => {
  const html = read("index.html");
  assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(html), "inline <script>");
  assert.ok(!/<style[\s>]/i.test(html), "inline <style>");
  assert.ok(!/\sstyle\s*=/i.test(html), "style= attribute");
  assert.ok(!/\son[a-z]+\s*=/i.test(html), "on* handler attribute");
});

// Third-party URLs: none in executable JS/HTML/CSS. Namespace strings are not
// requests; comments are stripped first. Listed explicitly so any addition is a
// conscious decision.
const ALLOWED_URL_STRINGS = new Set([
  // currently none
]);
function stripComments(src, file) {
  if (file.endsWith(".css")) return src.replace(/\/\*[\s\S]*?\*\//g, "");
  if (file.endsWith(".html")) return src.replace(/<!--[\s\S]*?-->/g, "");
  // JS: block comments and // comments (but not the // inside a "http://" string literal)
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

test("no http(s) URL to another host in any executable source under web/ (vendor/ excluded)", () => {
  assert.ok(SOURCES.length >= 10, `found ${SOURCES.length} sources`);
  for (const f of SOURCES) {
    const code = stripComments(readFileSync(f, "utf8"), f);
    for (const m of code.matchAll(/\b(?:https?|wss?|ftp):\/\/[^\s"'`)<>]+/gi)) {
      assert.ok(ALLOWED_URL_STRINGS.has(m[0]), `${path.relative(WEB, f)} contains ${m[0]}`);
    }
    assert.ok(!/@import/.test(code), `${path.relative(WEB, f)}: @import`);
  }
});

test("no root-absolute src=, href=, url(, fetch(), import or new URL() reference under web/", () => {
  for (const f of SOURCES) {
    const code = stripComments(readFileSync(f, "utf8"), f);
    const rel = path.relative(WEB, f);
    assert.ok(!/\b(?:src|href|action|poster|srcset)\s*=\s*["']\/(?!\/?["'])/i.test(code), `${rel}: root-absolute src/href`);
    assert.ok(!/url\(\s*["']?\//i.test(code), `${rel}: root-absolute url(`);
    assert.ok(!/\bfetch\(\s*["'`]\//.test(code), `${rel}: root-absolute fetch(`);
    assert.ok(!/\bnew URL\(\s*["'`]\/[^/]/.test(code), `${rel}: root-absolute new URL(`);
    assert.ok(!/\bimport\s*(?:\(|[^(]*?from)\s*["'`]\//.test(code), `${rel}: root-absolute import`);
    assert.ok(!/\bnew (?:Shared)?Worker\(\s*["'`]\//.test(code), `${rel}: root-absolute Worker`);
  }
});

test("the CSP parser sees a weakened policy (the checks above are not vacuous)", () => {
  const weak = parseCsp("default-src 'self'; connect-src *; script-src 'self' 'unsafe-inline'");
  assert.notDeepEqual(weak["connect-src"], ["'self'"]);
  assert.ok(weak["script-src"].includes("'unsafe-inline'"));
});

test("repo hygiene for publication: README licence line agrees with LICENSE presence, status line, no brand names or paths", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const files = readdirSync(root);
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  // The author's licence decision must never silently break `npm test` (it gates the
  // Pages deploy): adding a LICENSE file is allowed, but then the README must stop
  // saying the licence is "to be decided" (and while there is no file it must say so).
  const hasLicence = files.some((f) => /^(licen[cs]e(\.md|\.txt)?|copying)$/i.test(f));
  assert.equal(readme.includes("to be decided"), !hasLicence,
    hasLicence ? "a LICENSE file exists: remove the 'to be decided' licence line from the README"
               : "no LICENSE file: the README must say the licence is 'to be decided'");
  assert.match(readme, /^Status: /m);
  assert.ok(!/tri-?x|t-?max|kodak|ilford|fuji/i.test(readme), "neutral stock names only");
  assert.ok(!/\/home\/|\/Users\/|[\w.-]+@[\w-]+\.\w+/.test(readme), "no personal paths or e-mail addresses");
  assert.ok(!readme.includes("<your Pages URL>"), "the Pages URL placeholder must be filled in");
  assert.ok(readme.includes("https://taikakim.github.io/filmgrain-sim/"));
});

test("every parameter has help: a .help button described by a role=tooltip text right after it", () => {
  const html = read("index.html");
  const tags = (name) => [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, "gi"))].map((m) => ({ tag: m[0], at: m.index }));
  const attr = (tag, a) => tag.match(new RegExp(`\\s${a}="([^"]*)"`, "i"))?.[1];
  for (const id of ["stock", "stops", "eref", "steps", "gain", "seed", "umpp", "agit", "formats"]) {
    const hid = `help-${id}`;
    const tips = tags("[a-z]+").filter((t) => attr(t.tag, "id") === hid);
    assert.equal(tips.length, 1, `exactly one #${hid}`);
    const tip = tips[0];
    assert.equal(attr(tip.tag, "role"), "tooltip", `#${hid} has role="tooltip"`);
    const tagName = tip.tag.match(/^<([a-z]+)/i)[1];
    const body = html.slice(tip.at + tip.tag.length, html.indexOf(`</${tagName}>`, tip.at));
    const text = body.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
    assert.ok(text.length > 0, `#${hid} has text`);
    assert.ok(text.length <= 300, `#${hid} is at most 300 chars (has ${text.length})`);
    assert.ok(!/tri-?x|t-?max|kodak|ilford|fuji/i.test(text), `#${hid}: neutral stock names only`);
    const btns = tags("button").filter((b) => attr(b.tag, "aria-describedby") === hid);
    assert.equal(btns.length, 1, `one button described by #${hid}`);
    assert.ok((attr(btns[0].tag, "class") ?? "").split(/\s+/).includes("help"), `the #${hid} button has class "help"`);
    assert.ok(attr(btns[0].tag, "aria-label"), `the #${hid} button has an aria-label`);
    // the CSS shows the tip with `.help:hover + .tip`: it must be the button's next sibling
    const after = html.slice(btns[0].at).match(/^<button\b[^>]*>[^<]*<\/button>\s*/i);
    assert.ok(after && btns[0].at + after[0].length === tip.at, `#${hid} follows its button directly`);
    assert.ok((attr(tip.tag, "class") ?? "").split(/\s+/).includes("tip"), `#${hid} has class "tip"`);
  }
});
