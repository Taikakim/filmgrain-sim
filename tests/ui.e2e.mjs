// Real-browser tests of the preview UI (web/index.html + app.js) in Chromium
// (E2E_BROWSER=firefox|webkit runs the file on another engine).
// Static server without COOP/COEP (like GitHub Pages); every test gets a fresh
// browser context, so the tests are independent. The model is real (ORT-web,
// WASM) so tests keep regions tiny (64/128) and steps at 2-4 to stay light.
// Serial mode: one browser, one single-thread WASM worker at a time (light
// on the CPU), and a failure skips the rest instead of stacking timeouts.
import { test, expect } from "@playwright/test";
import { launchBrowser, BROWSER_NAME } from "./browser.mjs";
import { startServer } from "./static-server.mjs";
import { grayPNG, hugePNG, headerOnlyPNG, withExifOrientation, encodePNG } from "./image-fixtures.mjs";
import { MARGIN } from "../web/pipeline.js";
import { readFileSync } from "node:fs";
import { parsePng } from "./helpers.mjs";

test.describe.configure({ mode: "serial" });

let server, origin, browser;
test.beforeAll(async () => {
  server = await startServer();
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchBrowser();
});
test.afterAll(async () => {
  await browser?.close();
  await new Promise((r) => server?.close(r));
});

const RENDER_WAIT = 90_000;
let ctx, page, requests, pageErrors;

// Fresh context + page; records requests, page errors and every message the
// main thread posts to a Worker (type/id/exposure length only).
async function open({ viewport = { width: 1100, height: 900 }, noWorkers = false, isMobile = false, hasTouch = false } = {}) {
  ctx = await browser.newContext({ viewport, acceptDownloads: true, ...(isMobile ? { isMobile } : {}), ...(hasTouch ? { hasTouch } : {}) });
  // clipboard permission names exist in Chromium only; elsewhere test 8 checks the status line instead
  if (BROWSER_NAME === "chromium") await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  requests = [];
  pageErrors = [];
  ctx.on("request", (r) => requests.push({ url: r.url(), method: r.method() }));
  await ctx.addInitScript(() => {
    // every createImageBitmap call: what was decoded, and with which resize
    window.__cib = [];
    window.__cibDelay = {};          // file name -> ms the decode result is held back (sequencing test)
    const origCib = window.createImageBitmap;
    window.createImageBitmap = function (src, ...rest) {
      const o = rest.find((x) => x && typeof x === "object" && !Array.isArray(x));
      window.__cib.push({ name: src?.name, resizeWidth: o?.resizeWidth, resizeHeight: o?.resizeHeight });
      const p = origCib.call(this, src, ...rest);
      const d = window.__cibDelay[src?.name];
      return d ? p.then((bm) => new Promise((r) => setTimeout(() => r(bm), d))) : p;
    };
    window.__posted = [];
    const orig = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (m, ...rest) {
      try {
        window.__posted.push({ type: m?.type, id: m?.id, stockId: m?.stockId, expLen: m?.exposure?.length ?? 0, w: m?.w, h: m?.h });
      } catch { /* instrumentation must never break the page */ }
      return orig.call(this, m, ...rest);
    };
  });
  if (noWorkers) {
    // a browser without (module) Web Workers: the constructor throws synchronously
    await ctx.addInitScript(() => { window.Worker = function Worker() { throw new Error("Workers are not available"); }; });
  }
  page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await page.goto(`${origin}/`);
  await expect(page.locator("#file-input")).toBeAttached();
}
test.afterEach(async () => {
  expect(pageErrors).toEqual([]);
  await ctx?.close();
});

const posted = () => page.evaluate(() => window.__posted);
const settings = async () => JSON.parse(await page.inputValue("#settings-json"));
const fileInput = (name, mimeType, buffer) => ({ name, mimeType, buffer });

async function chooseFile(f) { await page.setInputFiles("#file-input", f); }
async function waitImage(w, h) {
  const c = page.locator("#picker-canvas");
  await expect(c).toHaveAttribute("data-img-w", String(w), { timeout: 30_000 });
  await expect(c).toHaveAttribute("data-img-h", String(h));
}
const setNum = async (id, v) => { await page.fill(`#${id}`, String(v)); await page.dispatchEvent(`#${id}`, "change"); };
async function waitDone() {
  await expect(page.locator("#film-panel")).toHaveAttribute("data-state", "done", { timeout: RENDER_WAIT });
}
// Keep renders cheap: small step count set BEFORE choosing the image.
async function cheapSettings(steps = 2) { await setNum("steps-num", steps); }

test("1. a 100x100 image is refused with a plain message and no render is posted", async () => {
  await open();
  await chooseFile(fileInput("tiny.png", "image/png", grayPNG(100, 100)));
  await expect(page.locator("#notice")).toContainText("Image too small: needs at least 128 px on each side.");
  await page.waitForTimeout(1500);
  const types = (await posted()).map((m) => m.type);
  expect(types).not.toContain("render");
  // The page is still usable: a proper image works afterwards.
  await cheapSettings();
  await chooseFile(fileInput("ok.png", "image/png", grayPNG(256, 192)));
  await waitImage(256, 192);
  await expect(page.locator("#notice")).toBeHidden();
});

test("1b. a file that is not an image gives a plain message and clears the status line", async () => {
  await open();
  await expect(page.locator("#app")).toHaveAttribute("data-model", "ready", { timeout: 60_000 });   // no later "ready" message rewrites the status
  await chooseFile(fileInput("broken.png", "image/png", Buffer.from("this is not a picture")));
  await expect(page.locator("#notice")).toContainText("could not be opened as a photo");
  await expect(page.locator("#status")).toHaveText("");
  await cheapSettings();
  await chooseFile(fileInput("ok.png", "image/png", grayPNG(256, 192)));
  await waitImage(256, 192);
  await expect(page.locator("#notice")).toBeHidden();
});

test("1c. opening a second photo while a slow decode is running: the newer photo wins, the late result is dropped", async () => {
  await open();
  await cheapSettings();
  await page.evaluate(() => { window.__cibDelay["slow.png"] = 2500; });
  await chooseFile(fileInput("slow.png", "image/png", grayPNG(400, 300)));
  await chooseFile(fileInput("fast.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  // wait until the slow decode has really finished (it is delayed 2.5 s) and had its chance to adopt
  await expect.poll(() => page.evaluate(() => window.__cib.filter((c) => c.name === "slow.png").length)).toBe(1);
  await page.waitForTimeout(3500);
  await expect(page.locator("#picker-canvas")).toHaveAttribute("data-img-w", "300");
  await expect(page.locator("#picker-canvas")).toHaveAttribute("data-img-h", "200");
  await expect(page.locator("#notice")).toBeHidden();
  await page.click("#native-tile");
  await waitDone();
});

test("1d. a slow downscale decode overtaken by a newer photo is dropped", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("small.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  await page.evaluate(() => { window.__cibDelay["huge.png"] = 3000; });
  await chooseFile(fileInput("huge.png", "image/png", hugePNG(8000, 6000)));
  const prompt = page.locator("#downscale-prompt");
  await expect(prompt).toBeVisible({ timeout: 60_000 });
  await page.click("#downscale-yes");                    // slow reduced decode starts ...
  await expect.poll(() => page.evaluate(() => window.__cib.filter((c) => c.name === "huge.png").length)).toBe(1);
  await chooseFile(fileInput("fast.png", "image/png", grayPNG(256, 192)));   // ... and is overtaken
  await waitImage(256, 192);
  await page.waitForTimeout(4500);
  await expect(page.locator("#picker-canvas")).toHaveAttribute("data-img-w", "256");
  await expect(page.locator("#notice")).toBeHidden();
});

test("1e. without Web Workers the page says so plainly instead of waiting forever", async () => {
  await open({ noWorkers: true });
  await expect(page.locator("#notice")).toContainText("This browser cannot start the grain model");
  await expect(page.locator("#app")).toHaveAttribute("data-model", "error");
  await expect(page.locator("#status")).not.toContainText("Loading");
  // photos still open (picker, original panel); nothing is rendered
  await chooseFile(fileInput("ok.png", "image/png", grayPNG(256, 192)));
  await waitImage(256, 192);
  await expect(page.locator("#status")).toHaveText("The grain model is not loaded.");
  await page.waitForTimeout(800);
  expect((await posted()).map((m) => m.type)).not.toContain("render");
});

test("1f. the Original caption says when the exposure shift is not applied to it", async () => {
  await open();
  await cheapSettings();
  const cap = page.locator("#orig-caption");
  await expect(cap).toHaveText("Original");
  await chooseFile(fileInput("ok.png", "image/png", grayPNG(256, 192)));
  await waitImage(256, 192);
  await expect(cap).toHaveText("Original");
  await setNum("stops-num", 1);
  await expect(cap).toHaveText("Original (no exposure shift)");
  await setNum("stops-num", 0);
  await expect(cap).toHaveText("Original");
});

test("2. >40 MP image prompts for downscale, never posts a big exposure; 24 MP does not prompt", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("huge.png", "image/png", hugePNG(8000, 6000)));
  const prompt = page.locator("#downscale-prompt");
  await expect(prompt).toBeVisible({ timeout: 60_000 });
  await expect(prompt).toContainText("Downscale to about 24 MP");
  await expect(page.locator("#status")).not.toContainText("Opening");   // not stuck on "Opening the photo..."
  // Cancel: UI stays usable, nothing was rendered from the huge image.
  await page.click("#downscale-no");
  await expect(prompt).toBeHidden();
  await chooseFile(fileInput("small.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  await page.click("#native-tile");
  await waitDone();
  // Accepting the prompt downsizes to about 24 MP.
  await chooseFile(fileInput("huge.png", "image/png", hugePNG(8000, 6000)));
  await expect(prompt).toBeVisible({ timeout: 60_000 });
  await page.click("#downscale-yes");
  await expect(prompt).toBeHidden();
  // the previous (300x200) image stays up while the reduced decode runs
  await expect.poll(() => page.$eval("#picker-canvas", (c) => +c.dataset.imgW * +c.dataset.imgH), { timeout: 60_000 }).toBeGreaterThan(22e6);
  const [w, h] = await page.$eval("#picker-canvas", (c) => [+c.dataset.imgW, +c.dataset.imgH]);
  expect(w * h).toBeGreaterThan(22e6);
  expect(w * h).toBeLessThanOrEqual(24.5e6);
  expect(Math.abs(w / h - 8000 / 6000)).toBeLessThan(0.01);
  // the accept path decoded straight to the reduced size, never at full resolution
  const cib = (await page.evaluate(() => window.__cib)).filter((c) => c.name === "huge.png");
  expect(cib.length).toBeGreaterThan(0);
  for (const c of cib) { expect(c.resizeWidth).toBeLessThan(8000); expect(c.resizeHeight).toBeLessThan(6000); }
  const limit = (512 + 2 * MARGIN) ** 2;
  const big = (await posted()).filter((m) => m.expLen > limit);
  expect(big).toEqual([]);

  // A normal 6000x4000 camera frame (24 MP) is not prompted.
  await chooseFile(fileInput("frame.png", "image/png", hugePNG(6000, 4000)));
  await waitImage(6000, 4000);
  await expect(prompt).toBeHidden();
  expect((await posted()).filter((m) => m.expLen > limit)).toEqual([]);
});

test("2b. a header-only PNG claiming 20000x20000 prompts without ever being decoded", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("header-only.png", "image/png", headerOnlyPNG(20000, 20000)));
  const prompt = page.locator("#downscale-prompt");
  await expect(prompt).toBeVisible();
  await expect(prompt).toContainText("20000");
  await expect(prompt).toContainText("400 MP");
  const calls = () => page.evaluate(() => window.__cib.filter((c) => c.name === "header-only.png").length);
  expect(await calls()).toBe(0);
  // Cancel: still nothing decoded, the page works.
  await page.click("#downscale-no");
  await expect(prompt).toBeHidden();
  expect(await calls()).toBe(0);
  await chooseFile(fileInput("small.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  // Accepting a file that cannot be decoded ends in a plain message, and the page stays usable.
  await chooseFile(fileInput("header-only.png", "image/png", headerOnlyPNG(20000, 20000)));
  await expect(prompt).toBeVisible();
  await page.click("#downscale-yes");
  if (BROWSER_NAME === "firefox") {
    // Firefox's decoder accepts the truncated PNG and returns a blank 24 MP bitmap instead of an
    // error (found when this suite first ran on Firefox; no crash, the page keeps working).
    await waitImage(4899, 4899);
  } else {
    await expect(page.locator("#notice")).toContainText("could not be downscaled");
    await waitImage(300, 200);
  }
  // Either way the page is still usable.
  await page.click("#native-tile");
  await waitDone();
});

test("3a. a grayscale PNG renders without error", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("gray.png", "image/png", grayPNG(320, 256)));
  await waitImage(320, 256);
  await page.click("#native-tile");
  await waitDone();
  await expect(page.locator("#notice")).toBeHidden();
});

test("3b. an EXIF-rotated JPEG is shown upright (swapped dimensions) and renders", async () => {
  await open();
  const b64 = await page.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 400; c.height = 300;
    const g = c.getContext("2d");
    const grad = g.createLinearGradient(0, 0, 400, 300);
    grad.addColorStop(0, "#202020"); grad.addColorStop(1, "#e0d0b0");
    g.fillStyle = grad; g.fillRect(0, 0, 400, 300);
    g.fillStyle = "#804020"; g.fillRect(40, 40, 120, 90);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = ""; for (const x of bytes) s += String.fromCharCode(x);
    return btoa(s);
  });
  const jpeg = withExifOrientation(Buffer.from(b64, "base64"), 6);
  await cheapSettings();
  await chooseFile(fileInput("rot.jpg", "image/jpeg", jpeg));
  await waitImage(300, 400); // stored 400x300, orientation 6 -> portrait
  const box = await page.locator("#picker-canvas").boundingBox();
  expect(box.height).toBeGreaterThan(box.width);
  await page.click("#native-tile");
  await waitDone();
  await expect(page.locator("#notice")).toBeHidden();
  expect((await settings()).image).toEqual([300, 400]);
});

test("4. dragging a rectangle past the image corner gives the snapped, clamped region", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("g.png", "image/png", grayPNG(512, 384)));
  await waitImage(512, 384);
  const box = await page.locator("#picker-canvas").boundingBox();
  const sx = box.x + (128 / 512) * box.width, sy = box.y + (64 / 384) * box.height;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.8, { steps: 5 });
  await page.mouse.move(box.x + box.width + 70, box.y + box.height + 70, { steps: 5 });
  await expect(page.locator("#region-box")).toBeVisible();
  await page.mouse.up();
  const s = await settings();
  // start (128,64), end clamped to the corner (512,384): 384x320 at the grid origin
  expect(s.region).toEqual([64, 384, 128, 512]);
  for (const v of s.region) expect(v % 64).toBe(0);
  expect(s.image).toEqual([512, 384]);
});

test("5. 'Native tile (64x64)' renders a 64x64 result", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("g.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  await page.click("#native-tile");
  await waitDone();
  const info = await page.$eval("#film-canvas", (c) => ({ w: c.width, h: c.height, cssW: c.getBoundingClientRect().width }));
  expect(info.w).toBe(64);
  expect(info.h).toBe(64);
  const dpr = await page.evaluate(() => devicePixelRatio);
  expect(info.cssW).toBeCloseTo(64 / dpr, 0);
  const s = await settings();
  expect(s.region[1] - s.region[0]).toBe(64);
  expect(s.region[3] - s.region[2]).toBe(64);
});

test("6. changing settings during a render shows exactly one result: the newest, never a stale one", async () => {
  await open();
  await cheapSettings(64); // long enough (~4 s) that the change below lands mid-render
  await chooseFile(fileInput("g.png", "image/png", grayPNG(384, 256)));
  await waitImage(384, 256);
  await page.click('button[data-size="128"]');
  // record every result ever displayed (seed attribute changes on the film canvas)
  await page.evaluate(() => {
    window.__shown = [];
    new MutationObserver(() => {
      const c = document.querySelector("#film-canvas");
      window.__shown.push(`${c.dataset.seed}/${c.dataset.steps}`);
    }).observe(document.querySelector("#film-canvas"), { attributes: true, attributeFilter: ["data-seed", "data-steps", "data-render-id"] });
  });
  await page.waitForFunction(() => document.querySelector("#progress").value > 0, null, { timeout: 60_000 });
  await setNum("seed", 777);
  await setNum("steps-num", 3);
  await waitDone();
  await expect(page.locator("#film-canvas")).toHaveAttribute("data-seed", "777");
  await expect(page.locator("#film-canvas")).toHaveAttribute("data-steps", "3");
  expect(await page.locator("canvas#film-canvas").count()).toBe(1);
  const s = await settings();
  expect(s.seed).toBe(777);
  expect(s.steps).toBe(3);
  const shown = await page.evaluate(() => window.__shown);
  expect(shown.length).toBeGreaterThan(0);
  for (const v of shown) expect(v).toBe("777/3");
  await page.waitForTimeout(500); // nothing stale arrives late
  expect(await page.$eval("#film-canvas", (c) => `${c.dataset.seed}/${c.dataset.steps}`)).toBe("777/3");
});

test("7. hold-to-compare shows the original while pressed (button and space bar)", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("g.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  await page.click("#native-tile");
  await waitDone();
  const panel = page.locator("#film-panel");
  await expect(panel).toHaveAttribute("data-showing", "film");
  await expect(page.locator("#film-canvas")).toBeVisible();
  await page.locator("#hold-compare").hover();
  await page.mouse.down();
  await expect(panel).toHaveAttribute("data-showing", "original");
  await expect(page.locator("#film-canvas")).toBeHidden();
  await page.mouse.up();
  await expect(panel).toHaveAttribute("data-showing", "film");
  await expect(page.locator("#film-canvas")).toBeVisible();
  await page.mouse.move(5, 5);
  await page.evaluate(() => document.activeElement?.blur()); // nothing focused: the key goes to the page
  await page.keyboard.down("Space");
  await expect(panel).toHaveAttribute("data-showing", "original");
  await page.keyboard.up("Space");
  await expect(panel).toHaveAttribute("data-showing", "film");
});

test("7b. Enter and Space on the focused hold button hold the original", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("g.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  await page.click("#native-tile");
  await waitDone();
  const panel = page.locator("#film-panel");
  await page.focus("#hold-compare");
  for (const key of ["Enter", "Space"]) {
    await page.keyboard.down(key);
    await expect(panel).toHaveAttribute("data-showing", "original");
    await page.keyboard.up(key);
    await expect(panel).toHaveAttribute("data-showing", "film");
  }
});

test("7c. Space on the focused sample button (no image yet) loads the sample", async () => {
  await open();
  await cheapSettings();
  await page.focus("#sample-btn");
  await page.keyboard.press("Space");
  await waitImage(2592, 1944);
});

test("7d. with an image loaded Space still activates buttons and does not hold the compare view", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("g.png", "image/png", grayPNG(384, 256)));
  await waitImage(384, 256);
  // Space on a size chip selects that size and does not flip the compare view
  await page.focus('button[data-size="128"]');
  await page.keyboard.press("Space");
  await expect(page.locator('button[data-size="128"]')).toHaveClass(/active/);
  const s = await settings();
  expect(s.region[1] - s.region[0]).toBe(128);
  await expect(page.locator("#film-panel")).toHaveAttribute("data-showing", "film");
  // ...and Space in the number field types nothing special / does not hold the compare view
  await page.focus("#seed");
  await page.keyboard.down("Space");
  await expect(page.locator("#film-panel")).toHaveAttribute("data-showing", "film");
  await page.keyboard.up("Space");
});

test("8. sample photo renders non-empty, non-constant output; save and copy work; requests stay local", async () => {
  await open();
  await cheapSettings();
  await page.click("#sample-btn");
  await waitImage(2592, 1944);
  await page.click('button[data-size="64"]');
  await waitDone();
  const stat = await page.$eval("#film-canvas", (c) => {
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let lo = 255, hi = 0;
    for (let i = 0; i < d.length; i += 4) { lo = Math.min(lo, d[i]); hi = Math.max(hi, d[i]); }
    return { lo, hi, w: c.width, h: c.height };
  });
  expect(stat.w * stat.h).toBe(64 * 64);
  expect(stat.hi).toBeGreaterThan(stat.lo);
  const orig = await page.$eval("#orig-canvas", (c) => {
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let lo = 255, hi = 0;
    for (let i = 0; i < d.length; i += 4) { lo = Math.min(lo, d[i]); hi = Math.max(hi, d[i]); }
    return { lo, hi, w: c.width };
  });
  expect(orig.w).toBe(64);
  expect(orig.hi).toBeGreaterThan(orig.lo);

  // Save PNG (film only, named after stock and seed) and Copy settings.
  const s = await settings();
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#save-png")]);
  expect(dl.suggestedFilename()).toBe(`grain-preview-${s.stock}-seed${s.seed}.png`);
  await page.click("#copy-settings");
  if (BROWSER_NAME === "chromium") expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))).toEqual(s);
  else await expect(page.locator("#status")).toHaveText("Settings copied.");
  expect(s.app).toBe("grain-preview");
  expect(s.version).toBe("0.2.0");

  // Everything stayed on the test origin and was read-only.
  expect(requests.length).toBeGreaterThan(5);
  for (const r of requests) {
    expect(r.url.startsWith(origin) || r.url.startsWith("blob:") || r.url.startsWith("data:")).toBe(true);
    expect(["GET", "HEAD"]).toContain(r.method);
  }
});

test("9. physical size line, rescale presets, other stock applies its EREF", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("small.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  const readout = page.locator("#scale-readout");
  await expect(readout).toContainText("1.8 × 1.2 mm");
  await expect(readout).toContainText("300 × 200 px");
  await expect(page.locator("#umpp-note")).toBeHidden();
  const orig = page.locator('button[data-format="original"]'), s8 = page.locator('button[data-format="super8"]');
  await expect(orig).toHaveAttribute("aria-pressed", "true");
  await expect(orig).toContainText("Original · 1.8 mm · 0.1 MP");
  await expect(s8).toContainText("Super 8 · 5.8 mm · 0.6 MP");
  // the size of every format is visible, not only to screen readers: the line under the row
  // shows the current format, and the hovered or focused button's size while it is pointed at
  const desc = page.locator("#format-desc");
  await expect(desc).toBeVisible();
  await expect(desc).toHaveText("Original: 300 × 200 px, 0.1 MP.");
  const f67 = page.locator('button[data-format="6x7"]');
  await expect(f67).toContainText("6×7 · 70 mm · 93.8 MP");
  await f67.hover();
  await expect(desc).toHaveText("6×7: 11864 × 7909 px, 93.8 MP. Needs a lot of memory; desktop browsers only.");
  await page.mouse.move(0, 0);
  await expect(desc).toHaveText("Original: 300 × 200 px, 0.1 MP.");
  await s8.focus();
  await expect(desc).toHaveText("Super 8: 981 × 654 px, 0.6 MP.");
  await s8.blur();
  await s8.click();
  await waitImage(981, 654);
  await expect(s8).toHaveAttribute("aria-pressed", "true");
  await expect(orig).toHaveAttribute("aria-pressed", "false");
  await expect(readout).toContainText("981 × 654 px");
  await orig.click();
  await waitImage(300, 200);
  await expect(orig).toHaveAttribute("aria-pressed", "true");
  await expect(readout).toContainText("300 × 200 px");
  await page.click("summary:has-text('Advanced')");
  await setNum("umpp-num", 11.8);
  await expect(page.locator("#umpp-note")).toBeVisible();
  await expect(page.locator("#umpp-note")).toContainText("3.5 × 2.4 mm");
  await expect(readout).toContainText("1.8 × 1.2 mm");     // the physical size line stays at 5.9 µm/px
  await expect(page.locator("#picker-canvas")).toHaveAttribute("data-img-w", "300");   // a pixel size change never resamples
  expect((await posted()).filter((m) => m.type === "render").every((m) => m.expLen <= (512 + 2 * MARGIN) ** 2)).toBe(true);
  // switching stock applies its own EREF; the photo needs a render, so the stock is loaded
  await page.selectOption("#stock", "B2_tmax400");
  await expect(page.locator("#eref-num")).toHaveValue("1.31");
  await expect.poll(async () => (await posted()).filter((m) => m.type === "load").map((m) => m.stockId)).toContain("B2_tmax400");
});

const film = () => page.locator("#film-canvas");
const countPosted = async (type) => (await posted()).filter((m) => m.type === type).length;

test("9b. switching back to a stock already rendered shows the cached result: no render, no load", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("g.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  await page.click("#native-tile");
  await waitDone();
  await expect(film()).toHaveAttribute("data-stock", "A_trix400");
  const pixelsA = await page.$eval("#film-canvas", (c) => Array.from(c.getContext("2d").getImageData(0, 0, c.width, c.height).data).join(","));
  await page.selectOption("#stock", "B_trix400v2");
  await expect(film()).toHaveAttribute("data-stock", "B_trix400v2", { timeout: RENDER_WAIT });
  await waitDone();
  const renders = await countPosted("render"), loads = await countPosted("load");
  await page.selectOption("#stock", "A_trix400");
  await expect(film()).toHaveAttribute("data-stock", "A_trix400");
  await expect(page.locator("#film-panel")).toHaveAttribute("data-state", "done");
  await expect(page.locator("#status")).toHaveText("Done (cached): 64 x 64 px.");
  await expect(page.locator("#film-caption")).toHaveText("Film: 400 ISO traditional");
  await expect(film()).toHaveAttribute("data-eref", "0.65");
  await page.waitForTimeout(800);   // nothing is posted late either
  expect(await countPosted("render")).toBe(renders);
  expect(await countPosted("load")).toBe(loads);
  const pixelsBack = await page.$eval("#film-canvas", (c) => Array.from(c.getContext("2d").getImageData(0, 0, c.width, c.height).data).join(","));
  expect(pixelsBack).toBe(pixelsA);
  // a miss on A after the hit: the worker still has B loaded, so A is loaded first, then rendered
  await setNum("seed", 42);
  await waitDone();
  await expect(film()).toHaveAttribute("data-seed", "42");
  await expect(film()).toHaveAttribute("data-stock", "A_trix400");
  const after = await posted();
  const lastLoad = after.map((m) => m.type).lastIndexOf("load");
  expect(after[lastLoad].stockId).toBe("A_trix400");
  expect(after.slice(lastLoad).some((m) => m.type === "render")).toBe(true);
});

test("9c. a result is cached under the settings it was rendered with (a change mid-render never mislabels it)", async () => {
  await open();
  await cheapSettings(8);
  await chooseFile(fileInput("g.png", "image/png", grayPNG(384, 256)));
  await waitImage(384, 256);
  await page.click('button[data-size="256"]');
  await page.waitForFunction(() => document.querySelector("#progress").value > 0, null, { timeout: 60_000 });
  await setNum("gain-num", 1.5);
  await waitDone();
  await expect(film()).toHaveAttribute("data-gain", "1.5");
  expect((await settings()).gain).toBe(1.5);
  // back to the first gain: whether it renders or comes from the cache, the shown result is labelled 1.15
  await setNum("gain-num", 1.15);
  await waitDone();
  await expect(film()).toHaveAttribute("data-gain", "1.15");
  // and forward again: a cache hit holding the 1.5 result
  const renders = await countPosted("render");
  await setNum("gain-num", 1.5);
  await expect(page.locator("#status")).toHaveText("Done (cached): 256 x 256 px.");
  await expect(film()).toHaveAttribute("data-gain", "1.5");
  expect(await countPosted("render")).toBe(renders);
});

test("9d. each stock keeps its own EREF; the other settings are shared across a switch", async () => {
  await open();
  await expect(page.locator("#app")).toHaveAttribute("data-model", "ready", { timeout: 60_000 });
  await expect(page.locator("#eref-num")).toHaveValue("0.65");
  await setNum("gain-num", 2);
  await setNum("steps-num", 3);
  await setNum("eref-num", 0.9);
  await page.selectOption("#stock", "B_trix400v2");
  await expect(page.locator("#eref-num")).toHaveValue("0.78");
  await expect(page.locator("#gain-num")).toHaveValue("2");
  await expect(page.locator("#steps-num")).toHaveValue("3");
  const s = await settings();
  expect([s.stock, s.eref, s.gain, s.steps]).toEqual(["B_trix400v2", 0.78, 2, 3]);
  await expect(page.locator("#eref-unit")).toHaveText("EREF · default 0.78");
  await page.selectOption("#stock", "A_trix400");
  await expect(page.locator("#eref-num")).toHaveValue("0.9");     // A remembers the EREF the user set
  await expect(page.locator("#eref-unit")).toHaveText("EREF · default 0.65");
  await expect(page.locator("#gain-num")).toHaveValue("2");
  // "Reset to the stock's values" brings back the stock's own EREF (and pixel size, agitation)
  await page.click("summary:has-text('Advanced')");
  await setNum("agit-num", 0.5);
  await page.click("#reset-advanced");
  await expect(page.locator("#eref-num")).toHaveValue("0.65");
  await expect(page.locator("#agit-num")).toHaveValue("0");
  expect((await settings()).eref).toBe(0.65);
  await page.selectOption("#stock", "B_trix400v2");
  await page.selectOption("#stock", "A_trix400");
  await expect(page.locator("#eref-num")).toHaveValue("0.65");    // the reset value is the one A keeps
  // without a photo nothing needs rendering, so no stock other than the first is loaded
  expect((await posted()).filter((m) => m.type === "load").map((m) => m.stockId)).toEqual(["A_trix400"]);
});

test("9e. a lazy stock load that failed is tried again by the next preview", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("g.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  await page.click("#native-tile");
  await waitDone();
  // the first load of B fails in the worker (as missing model files would)
  await page.evaluate(() => {
    const orig = Worker.prototype.postMessage;
    let failed = false;
    Worker.prototype.postMessage = function (m, ...rest) {
      if (m?.type === "load" && m.stockId === "B_trix400v2" && !failed) { failed = true; m = { ...m, stockId: "no_such_stock" }; }
      return orig.call(this, m, ...rest);
    };
  });
  await page.selectOption("#stock", "B_trix400v2");
  await expect(page.locator("#app")).toHaveAttribute("data-model", "error", { timeout: 30_000 });
  await expect(page.locator("#notice")).toContainText("load failed");
  await expect(page.locator("#film-panel")).toHaveAttribute("data-state", "error");
  // the next preview that needs B loads it again and renders
  await setNum("seed", 7);
  await waitDone();
  await expect(film()).toHaveAttribute("data-stock", "B_trix400v2");
  await expect(film()).toHaveAttribute("data-seed", "7");
  await expect(page.locator("#app")).toHaveAttribute("data-model", "ready");
  const loads = (await posted()).filter((m) => m.type === "load").map((m) => m.stockId);
  expect(loads).toEqual(["A_trix400", "no_such_stock", "B_trix400v2"]);
});

test("10. at 375 px width there is no horizontal page scroll", async () => {
  await open({ viewport: { width: 375, height: 800 } });
  const noScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  expect(await noScroll()).toBe(true);
  await cheapSettings();
  await page.click("#sample-btn");
  await waitImage(2592, 1944);
  expect(await noScroll()).toBe(true);
  await page.click('button[data-size="256"]');
  await page.click("#zoom-2x");
  expect(await noScroll()).toBe(true);
  await page.click('button[data-size="64"]');
  await waitDone();
  expect(await noScroll()).toBe(true);
  await page.click("summary:has-text('Advanced')");
  expect(await noScroll()).toBe(true);
});

test("11. help shows on keyboard focus and on hover, hides on blur, and is not clipped", async () => {
  await open();
  const btn = page.locator('button[aria-describedby="help-gain"]');
  const tip = page.locator("#help-gain");
  await expect(tip).toBeHidden();
  await btn.focus();
  await expect(tip).toBeVisible();
  await btn.blur();
  await expect(tip).toBeHidden();
  await page.hover('button[aria-describedby="help-seed"]');
  await expect(page.locator("#help-seed")).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(page.locator("#help-seed")).toBeHidden();
  // every tip, focused, lies inside the viewport (and inside the rail for the rail's own),
  // and is the topmost element at its centre (not covered or cut off by a scroll box)
  await cheapSettings();
  await page.click("#sample-btn");          // shows the photo section with the formats row
  await expect(page.locator("#photo-section")).toBeVisible({ timeout: 30_000 });
  await page.click("summary:has-text('Advanced')");
  for (const id of ["stock", "stops", "eref", "steps", "gain", "seed", "umpp", "agit", "formats"]) {
    await page.focus(`button[aria-describedby="help-${id}"]`);
    await expect(page.locator(`#help-${id}`)).toBeVisible();
    const r = await page.evaluate((hid) => {
      const t = document.getElementById(hid), b = t.getBoundingClientRect();
      const rail = t.closest(".rail")?.getBoundingClientRect();
      const top = document.elementFromPoint(b.left + b.width / 2, b.top + Math.min(b.height / 2, 10));
      return { l: b.left, r: b.right, vw: document.documentElement.clientWidth,
               rl: rail?.left ?? 0, rr: rail?.right ?? Infinity, onTop: t.contains(top) };
    }, `help-${id}`);
    expect(r.l, id).toBeGreaterThanOrEqual(Math.max(0, r.rl));
    expect(r.r, id).toBeLessThanOrEqual(Math.min(r.vw, r.rr));
    expect(r.onTop, id).toBe(true);
  }
});

test("12. a touch phone gets the desktop-only note; a desktop does not", async () => {
  await open();
  await expect(page.locator("#desktop-note")).toBeHidden();
  await ctx.close();
  await open({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await expect(page.locator("#desktop-note")).toBeVisible();
  await expect(page.locator("#desktop-note")).toContainText("Designed for desktop browsers");
});

const prevBtn = () => page.locator("#prev-settings");
const caption = () => page.locator("#film-caption");
// A 64x64 result at gain 1.15 (the stock default), then one at gain 1.5: "previous" is the 1.15 one.
async function twoResults() {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("g.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  await page.click("#native-tile");
  await waitDone();
  await expect(film()).toHaveAttribute("data-gain", "1.15");
  await expect(prevBtn()).toBeDisabled();          // nothing before the first result
  await setNum("gain-num", 1.5);
  await waitDone();
  await expect(film()).toHaveAttribute("data-gain", "1.5");
  await expect(prevBtn()).toBeEnabled();
  await expect(prevBtn()).toHaveAttribute("aria-pressed", "false");
}

test("13. previous settings swap: from the cache both ways; after a region move it renders the new area", async () => {
  await twoResults();
  const renders = await countPosted("render");
  await prevBtn().click();
  await expect(page.locator("#gain-num")).toHaveValue("1.15");
  await expect(page.locator("#gain")).toHaveValue("1.15");
  await expect(film()).toHaveAttribute("data-gain", "1.15");
  await expect(page.locator("#status")).toHaveText("Done (cached): 64 x 64 px.");
  await expect(prevBtn()).toHaveAttribute("aria-pressed", "true");
  await expect(caption()).toHaveText("Film: 400 ISO traditional · Previous: grain strength 1.15 (now 1.5)");
  expect((await settings()).gain).toBe(1.15);
  await prevBtn().click();
  await expect(page.locator("#gain-num")).toHaveValue("1.5");
  await expect(film()).toHaveAttribute("data-gain", "1.5");
  await expect(prevBtn()).toHaveAttribute("aria-pressed", "false");
  await expect(caption()).toHaveText("Film: 400 ISO traditional");
  await page.waitForTimeout(500);   // nothing is posted late either
  expect(await countPosted("render")).toBe(renders);
  // swap, then move the region: the swap still works and renders the new area
  await prevBtn().click();
  await expect(film()).toHaveAttribute("data-gain", "1.15");
  const oldRegion = (await settings()).region;
  await page.focus("#picker");
  await page.keyboard.press("ArrowRight");
  await waitDone();
  const region = (await settings()).region;
  expect(region).not.toEqual(oldRegion);
  await expect(film()).toHaveAttribute("data-region", region.join(","));
  await expect(prevBtn()).toHaveAttribute("aria-pressed", "true");   // a region move is not a settings change
  const before = await countPosted("render");
  await prevBtn().click();
  await waitDone();
  await expect(film()).toHaveAttribute("data-gain", "1.5");
  await expect(film()).toHaveAttribute("data-region", region.join(","));
  expect(await countPosted("render")).toBeGreaterThan(before);
});

test("13b. the P key swaps at page level only; a manual change clears the swapped state", async () => {
  await twoResults();
  await page.evaluate(() => document.activeElement?.blur());   // nothing focused: the key goes to the page
  await page.keyboard.press("p");
  await expect(page.locator("#gain-num")).toHaveValue("1.15");
  await expect(prevBtn()).toHaveAttribute("aria-pressed", "true");
  // with a modifier, or while typing in a field, P does nothing
  await page.keyboard.press("Shift+P");
  await page.keyboard.press("Control+Alt+p");
  await expect(page.locator("#gain-num")).toHaveValue("1.15");
  await page.focus("#seed");
  await page.keyboard.press("p");
  await expect(page.locator("#gain-num")).toHaveValue("1.15");
  await expect(prevBtn()).toHaveAttribute("aria-pressed", "true");
  await page.focus("#picker");      // the photo picker counts as page level
  await page.keyboard.press("p");
  await expect(page.locator("#gain-num")).toHaveValue("1.5");
  await expect(prevBtn()).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("p");
  await expect(page.locator("#gain-num")).toHaveValue("1.15");
  await expect(caption()).toContainText("Previous:");
  // any manual change ends the swapped state
  await setNum("steps-num", 3);
  await expect(prevBtn()).toHaveAttribute("aria-pressed", "false");
  await expect(caption()).not.toContainText("Previous:");
  await waitDone();
  await expect(caption()).toHaveText("Film: 400 ISO traditional");
  await expect(film()).toHaveAttribute("data-steps", "3");
});

test("13c. a swap across stocks restores each stock with its own EREF, from the cache", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("g.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  await page.click("#native-tile");
  await waitDone();
  await setNum("eref-num", 0.9);
  await waitDone();
  await page.selectOption("#stock", "B_trix400v2");
  await expect(film()).toHaveAttribute("data-stock", "B_trix400v2", { timeout: RENDER_WAIT });
  await waitDone();
  await expect(page.locator("#eref-num")).toHaveValue("0.78");
  const renders = await countPosted("render"), loads = await countPosted("load");
  await prevBtn().click();
  await expect(page.locator("#stock")).toHaveValue("A_trix400");
  await expect(page.locator("#eref-num")).toHaveValue("0.9");
  await expect(film()).toHaveAttribute("data-stock", "A_trix400");
  await expect(page.locator("#status")).toHaveText("Done (cached): 64 x 64 px.");
  await expect(caption()).toHaveText("Film: 400 ISO traditional · Previous: film 400 ISO traditional (now 400 ISO traditional v2), exposure reference 0.9 (now 0.78)");
  await prevBtn().click();
  await expect(page.locator("#stock")).toHaveValue("B_trix400v2");
  await expect(page.locator("#eref-num")).toHaveValue("0.78");
  await page.waitForTimeout(500);
  expect(await countPosted("render")).toBe(renders);
  expect(await countPosted("load")).toBe(loads);
  // the stocks still remember their own EREF when switched by hand
  await page.selectOption("#stock", "A_trix400");
  await expect(page.locator("#eref-num")).toHaveValue("0.9");
  await page.selectOption("#stock", "B_trix400v2");
  await expect(page.locator("#eref-num")).toHaveValue("0.78");
});

test("13d. a swap while the newest change is still rendering goes to the shown result and back to the newest", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("g.png", "image/png", grayPNG(384, 256)));
  await waitImage(384, 256);
  await page.click('button[data-size="128"]');
  await waitDone();                                    // A: steps 2, gain 1.15
  await expect(prevBtn()).toBeDisabled();
  await setNum("steps-num", 64);                       // B: long enough (~4 s) to still be rendering below
  await setNum("gain-num", 1.5);
  expect(await prevBtn().isEnabled()).toBe(true);      // at once: A was displayed before B, so A is the previous
  await page.waitForFunction(() => document.querySelector("#progress").value > 0, null, { timeout: 60_000 });
  await expect(page.locator("#film-panel")).toHaveAttribute("data-state", "rendering");
  const renders = await countPosted("render");
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press("p");
  await expect(page.locator("#steps-num")).toHaveValue("2");
  await expect(page.locator("#gain-num")).toHaveValue("1.15");
  await expect(page.locator("#status")).toHaveText("Done (cached): 128 x 128 px.");
  await expect(film()).toHaveAttribute("data-steps", "2");
  await expect(film()).toHaveAttribute("data-gain", "1.15");
  await expect(prevBtn()).toHaveAttribute("aria-pressed", "true");
  await expect(caption()).toHaveText("Film: 400 ISO traditional · Previous: quality 2 (now 64), grain strength 1.15 (now 1.5)");
  await page.waitForTimeout(500);
  expect(await countPosted("render")).toBe(renders);
  // and back to the newest settings, which were never shown: they render now
  await page.keyboard.press("p");
  await expect(page.locator("#steps-num")).toHaveValue("64");
  await expect(page.locator("#gain-num")).toHaveValue("1.5");
  await expect(prevBtn()).toHaveAttribute("aria-pressed", "false");
  await waitDone();
  await expect(film()).toHaveAttribute("data-steps", "64");
  await expect(film()).toHaveAttribute("data-gain", "1.5");
  expect(await countPosted("render")).toBeGreaterThan(renders);
  // A is still the previous: one more swap shows it from the cache
  await page.keyboard.press("p");
  await expect(film()).toHaveAttribute("data-steps", "2");
  await expect(page.locator("#status")).toHaveText("Done (cached): 128 x 128 px.");
});

// ---------- whole-photo export ----------
const exportConfirm = () => page.locator("#export-confirm");
const status = () => page.locator("#status");
const isInert = (sel) => page.$eval(sel, (e) => e.inert);
async function readDownload(dl) { return parsePng(new Uint8Array(readFileSync(await dl.path()))); }
// The export is running in the worker (not just being prepared): progress has moved.
async function exportRunning() {
  await page.waitForFunction(() => document.querySelector("#status").textContent.startsWith("Exporting\u2026 band")
    && document.querySelector("#progress").value > 0, null, { timeout: 60_000 });
}
// Every download the page starts, for "no download" checks.
function collectDownloads() { const d = []; page.on("download", (x) => d.push(x)); return d; }
async function expectUnlocked() {
  for (const sel of [".rail", "#photo-section", ".tools"]) expect(await isInert(sel)).toBe(false);
  await expect(page.locator("#export-cancel")).toBeHidden();
}
async function beginExport() {
  await expect(page.locator("#export-btn")).toBeEnabled({ timeout: 60_000 });
  await page.click("#export-btn");
  await expect(exportConfirm()).toBeVisible();
  await page.click("#export-start");
  await exportRunning();
}

test("14. whole-photo export: confirmation with size and estimate, full-size PNG download, preview works after", async () => {
  await open();
  await cheapSettings();
  await expect(page.locator("#export-btn")).toBeDisabled();             // no photo yet
  await chooseFile(fileInput("g.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  await waitDone();
  await expect(exportConfirm()).toBeHidden();
  await page.click("#export-btn");
  await expect(exportConfirm()).toBeVisible();
  const text = page.locator("#export-confirm-text");
  await expect(text).toContainText("Process the whole photo (300 \u00d7 200 px, 0.1 MP) with 400 ISO traditional, quality 2, seed 1? Estimated time: about ");
  await expect(text).toHaveText(/Estimated time: about \d+ (s|min)( \d+ s)? on this device \(based on your last preview\)\. Same settings, new grain pattern\. You can cancel\.$/);
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: RENDER_WAIT }), page.click("#export-start")]);
  expect(dl.suggestedFilename()).toBe("grain-A_trix400-seed1-300x200.png");
  const png = await readDownload(dl);
  expect([png.width, png.height, png.colorType, png.bitDepth]).toEqual([300, 200, 0, 8]);
  let lo = 255, hi = 0;
  for (const v of png.gray) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  expect(hi).toBeGreaterThan(lo);
  await expect(status()).toHaveText(/^Exported 300 \u00d7 200 px in \d+ (s|min)( \d+ s)?\.$/);
  await expectUnlocked();
  await expect(exportConfirm()).toBeHidden();
  // the whole photo went to the worker in one export message (stops applied on the main thread)
  const exp = (await posted()).filter((m) => m.type === "export");
  expect(exp).toHaveLength(1);
  expect([exp[0].expLen, exp[0].w, exp[0].h]).toEqual([300 * 200, 300, 200]);
  // the preview works again
  await setNum("gain-num", 1.5);
  await expect(film()).toHaveAttribute("data-gain", "1.5", { timeout: RENDER_WAIT });
  await waitDone();
});

test("14b. a 300 x 600 photo exports across two bands and decodes to 300 x 600", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("tall.png", "image/png", grayPNG(300, 600)));
  await waitImage(300, 600);
  await waitDone();
  await page.click("#export-btn");
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: RENDER_WAIT }), page.click("#export-start")]);
  expect(dl.suggestedFilename()).toBe("grain-A_trix400-seed1-300x600.png");
  const png = await readDownload(dl);
  expect([png.width, png.height]).toEqual([300, 600]);
  // both bands carry grain: rows either side of the seam at 512 are not flat
  const spread = (y0, y1) => { let lo = 255, hi = 0; for (let i = y0 * 300; i < y1 * 300; i++) { lo = Math.min(lo, png.gray[i]); hi = Math.max(hi, png.gray[i]); } return hi - lo; };
  expect(spread(480, 512)).toBeGreaterThan(0);
  expect(spread(512, 600)).toBeGreaterThan(0);
  await expect(status()).toHaveText(/^Exported 300 \u00d7 600 px in /);
});

test("15. before any preview the estimate says it is typical; Cancel stops the export: no download, controls usable", async () => {
  await open();
  await expect(page.locator("#app")).toHaveAttribute("data-model", "ready", { timeout: 60_000 });
  await setNum("steps-num", 64);                         // slow enough to cancel mid-way
  await chooseFile(fileInput("big.png", "image/png", grayPNG(640, 512)));
  await waitImage(640, 512);
  await page.click("#export-btn");                       // the first preview is still rendering
  await expect(page.locator("#export-confirm-text")).toHaveText(/Estimated time: about .+ \(typical speed; run a preview first for an estimate from this device\)\. Same settings, new grain pattern\. You can cancel\.$/);
  await expect(page.locator("#export-confirm-text")).toContainText("quality 64");
  // the panel's own Cancel closes it and nothing is exported
  await page.click("#export-no");
  await expect(exportConfirm()).toBeHidden();
  expect(await countPosted("export")).toBe(0);
  const downloads = collectDownloads();
  await page.click("#export-btn");
  await page.click("#export-start");
  await exportRunning();
  await expect(status()).toHaveText(/^Exporting\u2026 band 1 of 1, about .+ left$/);
  for (const sel of [".rail", "#photo-section", ".tools"]) expect(await isInert(sel)).toBe(true);
  await expect(page.locator("#export-cancel")).toBeVisible();
  await page.click("#export-cancel");
  await expect(status()).toHaveText("Export cancelled.");
  await expectUnlocked();
  const p = await posted();
  const exportId = p.find((m) => m.type === "export").id;
  expect(p.some((m) => m.type === "cancel" && m.id === exportId)).toBe(true);
  await page.waitForTimeout(2000);
  expect(downloads).toHaveLength(0);
  // controls work: a cheaper setting renders
  await setNum("steps-num", 2);
  await expect(film()).toHaveAttribute("data-steps", "2", { timeout: RENDER_WAIT });
  await waitDone();
});

test("15b. a new photo during an export (file input, drop, sample button) cancels it and opens the new photo", async () => {
  await open();
  await setNum("steps-num", 32);
  const downloads = collectDownloads();
  await chooseFile(fileInput("a.png", "image/png", grayPNG(640, 512)));
  await waitImage(640, 512);
  // file input
  await beginExport();
  await chooseFile(fileInput("b.png", "image/png", grayPNG(512, 384)));
  await waitImage(512, 384);
  await expectUnlocked();
  await waitDone();
  expect(await countPosted("cancel")).toBeGreaterThan(0);
  // drop
  await beginExport();
  await page.evaluate(async () => {
    const r = await fetch("samples/horses.jpg");
    const dt = new DataTransfer();
    dt.items.add(new File([await r.blob()], "dropped.jpg", { type: "image/jpeg" }));
    window.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await waitImage(2592, 1944);
  await expectUnlocked();
  await setNum("steps-num", 2);                          // keep the next renders and export light
  await waitDone();
  // sample button (after a smaller photo, so the change is visible)
  await chooseFile(fileInput("c.png", "image/png", grayPNG(640, 512)));
  await waitImage(640, 512);
  await setNum("steps-num", 32);
  await waitDone();
  await beginExport();
  await page.click("#sample-btn");
  await waitImage(2592, 1944);
  await expectUnlocked();
  await waitDone();
  const p = await posted();
  const exports = p.filter((m) => m.type === "export").map((m) => m.id);
  expect(exports).toHaveLength(3);
  for (const id of exports) expect(p.some((m) => m.type === "cancel" && m.id === id)).toBe(true);
  await page.waitForTimeout(2000);
  expect(downloads).toHaveLength(0);
  await expect(page.locator("#status")).not.toContainText("Exporting");
});

test("15c. an export that fails to start says so plainly and gives the controls back", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("g.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  await waitDone();
  // a failure while handing the photo to the worker (as an allocation failure would)
  await page.evaluate(() => {
    const orig = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (m, ...rest) {
      if (m?.type === "export") throw new RangeError("Array buffer allocation failed");
      return orig.call(this, m, ...rest);
    };
  });
  await page.click("#export-btn");
  await page.click("#export-start");
  await expect(page.locator("#notice")).toHaveText("The export did not finish: Array buffer allocation failed");
  await expectUnlocked();
  await setNum("gain-num", 1.5);
  await expect(film()).toHaveAttribute("data-gain", "1.5", { timeout: RENDER_WAIT });
});

test("14c. above 40 MP the confirmation warns about memory (6×7 rescale; not started)", async () => {
  await open();
  await cheapSettings();
  await chooseFile(fileInput("g.png", "image/png", grayPNG(300, 200)));
  await waitImage(300, 200);
  await waitDone();
  await page.click("#export-btn");
  await expect(page.locator("#export-confirm-text")).not.toContainText("memory");
  await page.click("#export-no");
  await page.click('button[data-format="6x7"]');
  await waitImage(11864, 7909);
  await waitDone();
  await page.click("#export-btn");
  await expect(page.locator("#export-confirm-text")).toContainText("(11864 \u00d7 7909 px, 93.8 MP)");
  await expect(page.locator("#export-confirm-text")).toHaveText(/You can cancel\. This needs a lot of memory; close other tabs\. Desktop browsers only\.$/);
  await page.click("#export-no");
  expect(await countPosted("export")).toBe(0);
  await page.click('button[data-format="original"]');
  await waitImage(300, 200);
});

test("15d. a file that fails to open, or a downscale prompt answered Cancel, leaves a running export alone", async () => {
  await open();
  await setNum("steps-num", 32);
  await chooseFile(fileInput("a.png", "image/png", grayPNG(640, 512)));
  await waitImage(640, 512);
  await waitDone();
  await beginExport();
  const downloads = collectDownloads();
  await chooseFile(fileInput("broken.png", "image/png", Buffer.from("this is not a picture")));
  await expect(page.locator("#notice")).toContainText("could not be opened as a photo");
  await chooseFile(fileInput("huge.png", "image/png", headerOnlyPNG(20000, 20000)));
  await expect(page.locator("#downscale-prompt")).toBeVisible();
  await page.click("#downscale-no");
  await expect(page.locator("#downscale-prompt")).toBeHidden();
  // still exporting, and it finishes with the full-size PNG of the first photo
  await expect(status()).toHaveText(/^Exporting\u2026 band/);
  await expect.poll(() => downloads.length, { timeout: RENDER_WAIT }).toBe(1);
  expect(downloads[0].suggestedFilename()).toBe("grain-A_trix400-seed1-640x512.png");
  await expect(status()).toHaveText(/^Exported 640 \u00d7 512 px in /);
  expect(await countPosted("cancel")).toBe(0);
  await expect(page.locator("#picker-canvas")).toHaveAttribute("data-img-w", "640");
  await expectUnlocked();
});

// Mean of the film canvas (gray, R channel) and of a decoded PNG.
const filmMean = () => page.$eval("#film-canvas", (c) => {
  const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
  let s = 0;
  for (let i = 0; i < d.length; i += 4) s += d[i];
  return s / (d.length / 4);
});
const pngMean = (png) => { let s = 0; for (const v of png.gray) s += v; return s / png.gray.length; };

test("16. an export after lazy stock loads uses that stock, its print curve and its EREF end to end", async () => {
  await open();
  await cheapSettings();
  // a uniform mid-gray photo: preview and export see the same density everywhere, so their mean
  // gray levels must agree up to grain noise (the export is a new grain pattern)
  await chooseFile(fileInput("flat.png", "image/png", encodePNG(256, 192, 1, (_y, row) => row.fill(128))));
  await waitImage(256, 192);
  await waitDone();
  await expect(film()).toHaveAttribute("data-stock", "A_trix400");
  const previewA = await filmMean();
  // B2 is neither loaded nor cached: the switch loads it lazily, then previews it
  await page.selectOption("#stock", "B2_tmax400");
  await expect(film()).toHaveAttribute("data-stock", "B2_tmax400", { timeout: RENDER_WAIT });
  await waitDone();
  const previewB2 = await filmMean();
  const exportNow = async () => {
    await expect(page.locator("#export-btn")).toBeEnabled({ timeout: 60_000 });
    await page.click("#export-btn");
    const [dl] = await Promise.all([page.waitForEvent("download", { timeout: RENDER_WAIT }), page.click("#export-start")]);
    await expect(status()).toHaveText(/^Exported 256 \u00d7 192 px in /);
    return { name: dl.suggestedFilename(), mean: pngMean(await readDownload(dl)) };
  };
  const expB2 = await exportNow();
  // back to A: the preview is a cache hit (no load), so the worker still holds B2 and the
  // export itself has to load A before it starts
  await page.selectOption("#stock", "A_trix400");
  await expect(status()).toHaveText("Done (cached): 192 x 192 px.");
  const expA = await exportNow();
  expect(expB2.name).toBe("grain-B2_tmax400-seed1-256x192.png");
  expect(expA.name).toBe("grain-A_trix400-seed1-256x192.png");
  const p = await posted();
  const exps = p.filter((m) => m.type === "export");
  expect(exps.map((m) => m.stockId)).toEqual(["B2_tmax400", "A_trix400"]);
  const iA = p.indexOf(p.find((m) => m.type === "export" && m.stockId === "A_trix400"));
  expect(p.slice(0, iA).filter((m) => m.type === "load").at(-1).stockId).toBe("A_trix400");
  // TOL, in 8-bit gray levels. Measured (Chromium, 2026-12-01): export vs preview mean differ by 0.03
  // (A) and 0.025 (B2), the grain noise of a mean over 37k (preview) and 49k (export) pixels; A and B2
  // differ by 29. EREF sensitivity, measured on this photo with A: 0.65 -> 0.66 (+1.5 %) moves the
  // preview mean by +1.06 levels. 0.5 is 16 times the measured noise and still catches an EREF
  // that is off by about 1 %, let alone another stock's EREF or print curve.
  const TOL = 0.5;
  expect(Math.abs(expB2.mean - previewB2)).toBeLessThan(TOL);
  expect(Math.abs(expA.mean - previewA)).toBeLessThan(TOL);
  expect(Math.abs(previewA - previewB2)).toBeGreaterThan(5 * TOL);
});
