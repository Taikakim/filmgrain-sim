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
import { grayPNG, hugePNG, headerOnlyPNG, withExifOrientation } from "./image-fixtures.mjs";
import { MARGIN } from "../web/pipeline.js";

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
async function open({ viewport = { width: 1100, height: 900 }, noWorkers = false } = {}) {
  ctx = await browser.newContext({ viewport, acceptDownloads: true });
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
  expect(s.version).toBe("0.1.0");

  // Everything stayed on the test origin and was read-only.
  expect(requests.length).toBeGreaterThan(5);
  for (const r of requests) {
    expect(r.url.startsWith(origin) || r.url.startsWith("blob:") || r.url.startsWith("data:")).toBe(true);
    expect(["GET", "HEAD"]).toContain(r.method);
  }
});

test("9. scale readout and resample to a 36 mm frame; other stock applies its defaults", async () => {
  await open();
  await cheapSettings();
  await page.click("#sample-btn");
  await waitImage(2592, 1944);
  await expect(page.locator("#scale-readout")).toContainText("about 15.3 mm wide at the model's 5.9 µm/px");
  await page.click("#resample-36");
  await waitImage(6102, 4577);
  await expect(page.locator("#scale-readout")).toContainText("about 36.0 mm wide");
  expect((await posted()).filter((m) => m.type === "render").every((m) => m.expLen <= (512 + 2 * MARGIN) ** 2)).toBe(true);
  // switching stock sends a load and applies that stock's default EREF
  await page.selectOption("#stock", "B2_tmax400");
  await expect(page.locator("#eref-num")).toHaveValue("1.31");
  await expect.poll(async () => (await posted()).filter((m) => m.type === "load").map((m) => m.stockId)).toContain("B2_tmax400");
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
