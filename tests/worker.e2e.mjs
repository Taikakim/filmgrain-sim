// Real-browser test of web/worker.js (onnxruntime-web, WASM, single thread).
// A tiny Node http server serves web/ and tests/fixtures/ WITHOUT COOP/COEP
// headers (GitHub Pages cannot send them), Chromium drives tests/e2e-page.html.
import { test, expect, chromium, firefox, webkit } from "@playwright/test";
import * as ortNode from "onnxruntime-node";
import { readF32, readModelJSON } from "./helpers.mjs";
import { makeRunners } from "../web/runners.js";
import { renderRegion } from "../web/pipeline.js";
import { makeGaussian } from "../web/rng.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { startServer, WEB } from "./static-server.mjs";

function stats(a, b) {
  const n = a.length;
  const d = new Float64Array(n);
  let max = 0, sum = 0;
  for (let i = 0; i < n; i++) {
    const x = Math.abs(a[i] - b[i]);
    d[i] = x; sum += x;
    if (!(x <= max)) max = x; // NaN propagates
  }
  d.sort();
  return { max, mean: sum / n, p99: d[Math.floor(0.99 * (n - 1))] };
}

let server, origin, browser, page, requests;
const pageErrors = [];

// The tests share one page and one worker and depend on each other's state
// (test 1 loads the stock, test 3 produces `ref` for test 5, test 6 inspects the
// requests of all earlier tests). Serial mode makes a failure skip the rest
// instead of cascading into misleading "no stock loaded" errors (Playwright
// restarts its worker process, and re-runs beforeAll, after a failed test).
// Run the file as a whole; do not filter single tests with -g.
test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  server = await startServer();
  origin = `http://127.0.0.1:${server.address().port}`;
  // E2E_BROWSER=firefox|webkit runs the whole file on another engine (default chromium)
  browser = await ({ chromium, firefox, webkit }[process.env.E2E_BROWSER ?? "chromium"]).launch();
  const context = await browser.newContext();
  requests = [];
  context.on("request", (r) => requests.push({ url: r.url(), method: r.method() }));
  page = await context.newPage();
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await page.goto(`${origin}/e2e-page.html`);
  await page.waitForFunction(() => window.ready === true);
  await page.evaluate(() => window.T.start());
});

test.afterAll(async () => {
  await browser?.close();
  await new Promise((r) => server?.close(r));
});

const T = (fn, arg) => page.evaluate(fn, arg);

test("1. load A_trix400 -> ready", async () => {
  const t0 = Date.now();
  await T(() => window.T.post({ type: "load", stockId: "A_trix400" }));
  const m = await T(() => window.T.wait((m) => m.type === "ready"));
  expect(m).toEqual({ type: "ready", stockId: "A_trix400" });
  console.log(`# load -> ready: ${Date.now() - t0} ms (cold, incl. 14.8 MB wasm + 2 onnx graphs)`);
});

let ref; // steps-2 seed-5 result shared by tests 3 and 5
const REQ2 = { steps: 2, seed: 5 };

test("3. identical request twice -> byte-identical D", async () => {
  const out = await T(async (over) => {
    const t = window.T;
    t.post(await t.renderMsg({ id: 31, ...over }));
    await t.wait((m) => m.type === "done" && m.id === 31);
    t.post(await t.renderMsg({ id: 32, ...over }));
    await t.wait((m) => m.type === "done" && m.id === 32);
    return { a: t.getD(31), b: t.getD(32) };
  }, REQ2);
  expect(out.a.length).toBe(192 * 192);
  expect(Buffer.from(Float32Array.from(out.a).buffer).equals(Buffer.from(Float32Array.from(out.b).buffer))).toBe(true);
  ref = out.a;
  expect(ref.every(Number.isFinite)).toBe(true);
});

test("5. render without exposure (same imageId) matches; unknown imageId -> error", async () => {
  const out = await T(async (over) => {
    const t = window.T;
    const m = await t.renderMsg({ id: 51, ...over });
    delete m.exposure;
    t.post(m);
    const done = await t.wait((x) => x.type === "done" && x.id === 51);
    const bad = await t.renderMsg({ id: 52, imageId: "never-seen", ...over });
    delete bad.exposure;
    t.post(bad);
    const err = await t.wait((x) => x.type === "error" && x.id === 52);
    return { D: t.getD(51), h: done.h, w: done.w, err: err.message };
  }, REQ2);
  expect(out.h).toBe(192);
  expect(out.w).toBe(192);
  expect(Buffer.from(Float32Array.from(out.D).buffer).equals(Buffer.from(Float32Array.from(ref).buffer))).toBe(true);
  expect(out.err).toMatch(/imageId|exposure/i);
  // The worker survived the error.
  const ok = await T(async () => {
    const t = window.T;
    t.post({ type: "render", id: 53, imageId: "fx", w: 384, h: 224, region: [32, 224, 0, 192], eref: 0.65, steps: 1, gain: 1, seed: 1 });
    return (await t.wait((m) => m.id === 53 && (m.type === "done" || m.type === "error"))).type;
  });
  expect(ok).toBe("done");
});

test("4. browser (WASM) vs node (native) parity; timing", async () => {
  const r = await T(async () => {
    const t = window.T;
    t.post(await t.renderMsg({ id: 41, steps: 4, seed: 3 }));
    const done = await t.wait((m) => m.type === "done" && m.id === 41);
    const progress = t.msgs.filter((m) => m.type === "progress" && m.id === 41).map((m) => [m.done, m.total]);
    return { D: t.getD(41), ms: done.ms, h: done.h, w: done.w, progress };
  });
  expect(r.h).toBe(192); expect(r.w).toBe(192);
  expect(r.progress.length).toBeGreaterThan(0);
  expect(r.progress.at(-1)[0]).toBe(r.progress.at(-1)[1]);

  // Node reference: same stock/features/noise through onnxruntime-node.
  const MODELS = path.join(WEB, "models");
  const { features, stocks } = readModelJSON("stocks.json");
  const stock = stocks.find((s) => s.id === "A_trix400");
  const runners = await makeRunners(ortNode, MODELS, "A_trix400", {
    loadBytes: async (u) => new Uint8Array(await readFile(u)),
    sessionOptions: { intra_op_num_threads: 2 },
  });
  const g = makeGaussian(3);
  const noise = (n) => Float32Array.from({ length: n }, () => g());
  const ref = await renderRegion({
    exposure: readF32("exposure_crop.bin"), w: 384, h: 224, region: [32, 224, 0, 192], stock, features,
    eref: 0.65, steps: 4, gain: 1.15, temp: 1, runners, noise,
  });
  await runners.release();
  const s = stats(Float32Array.from(r.D), ref.D);
  const tileSteps = 9 * 4;
  console.log(`# browser-vs-node D: max=${s.max.toExponential(3)} mean=${s.mean.toExponential(3)} p99=${s.p99.toExponential(3)}`);
  console.log(`# steps-4 render: ${r.ms.toFixed(0)} ms for ${tileSteps} tile-steps = ${(r.ms / tileSteps).toFixed(1)} ms/tile-step (rough; includes Stage A)`);
  // Measured (Chromium WASM fp32 vs onnxruntime-node): max 2.7e-7. Pinned at ~40x
  // measured so other CPUs / SIMD kernels don't flake it (initially 1e-3).
  expect(s.max).toBeLessThan(1e-5);
});

test("2. back-to-back renders: only the second yields done, the first one cancelled", async () => {
  const out = await T(async () => {
    const t = window.T;
    const m1 = await t.renderMsg({ id: 21, steps: 8 });
    const m2 = await t.renderMsg({ id: 22, steps: 2 });
    t.post(m1);
    // wait until the first render is genuinely running (first progress), then supersede it
    await t.wait((m) => m.type === "progress" && m.id === 21);
    t.post(m2);
    await t.wait((m) => m.type === "done" && m.id === 22);
    await new Promise((r) => setTimeout(r, 500)); // stragglers?
    return t.summary().filter((m) => m.id === 21 || m.id === 22);
  });
  const of = (id, type) => out.filter((m) => m.id === id && m.type === type).length;
  expect(of(21, "done")).toBe(0);
  expect(of(21, "cancelled")).toBe(1);
  expect(of(22, "done")).toBe(1);
  expect(of(22, "cancelled")).toBe(0);
  // cancelled(21) precedes done(22): the new render starts only after the old one settled
  const order = out.filter((m) => m.type === "cancelled" || m.type === "done").map((m) => `${m.type}:${m.id}`);
  expect(order).toEqual(["cancelled:21", "done:22"]);
});

test("2b. explicit cancel message; cancel for a non-running id is ignored", async () => {
  const out = await T(async () => {
    const t = window.T;
    t.post({ type: "cancel", id: 9999 }); // nothing running: ignored
    t.post(await t.renderMsg({ id: 24, steps: 8 }));
    await t.wait((m) => m.type === "progress" && m.id === 24);
    t.post({ type: "cancel", id: 24 });
    await t.wait((m) => m.type === "cancelled" && m.id === 24);
    t.post({ type: "cancel", id: 24 }); // already settled: ignored
    await new Promise((r) => setTimeout(r, 500));
    return t.summary().filter((m) => m.id === 24 || m.id === 9999);
  });
  expect(out.filter((m) => m.id === 9999)).toEqual([]);
  expect(out.filter((m) => m.id === 24 && m.type === "cancelled").length).toBe(1);
  expect(out.filter((m) => m.id === 24 && m.type === "done").length).toBe(0);
});

test("8a. export 300 x 200: bands cover rows 0..200 once, finite D, progress, then export-done", async () => {
  const out = await T(async () => {
    const t = window.T;
    t.post(await t.exportMsg({ id: 91 }));
    const done = await t.wait((m) => m.id === 91 && (m.type === "export-done" || m.type === "error" || m.type === "cancelled"));
    const mine = t.msgs.filter((m) => m.id === 91);
    return {
      done,
      order: mine.filter((m) => m.type !== "export-progress").map((m) => m.type),
      bands: mine.filter((m) => m.type === "export-band")
        .map((m) => ({ y0: m.y0, rows: m.rows, len: m.D.length, finite: m.D.every(Number.isFinite) })),
      progress: mine.filter((m) => m.type === "export-progress").map((m) => [m.done, m.total]),
    };
  });
  expect(out.done.type).toBe("export-done");
  expect(out.done.ms).toBeGreaterThan(0);
  expect(out.order.at(-1)).toBe("export-done");
  expect(out.order.filter((x) => x === "export-done").length).toBe(1);
  let row = 0;
  for (const b of out.bands) {
    expect(b.y0).toBe(row);
    expect(b.len).toBe(b.rows * 300);
    expect(b.finite).toBe(true);
    row += b.rows;
  }
  expect(row).toBe(200);
  expect(out.progress.length).toBeGreaterThan(1);
  for (let i = 1; i < out.progress.length; i++) expect(out.progress[i][0]).toBeGreaterThanOrEqual(out.progress[i - 1][0]);
  expect(out.progress.at(-1)[0]).toBe(out.progress.at(-1)[1]);
});

test("8b. cancel mid-export: exactly one cancelled, no export-done", async () => {
  const out = await T(async () => {
    const t = window.T;
    t.post(await t.exportMsg({ id: 92, steps: 8 }));
    await t.wait((m) => m.type === "export-progress" && m.id === 92);
    t.post({ type: "cancel", id: 92 });
    await t.wait((m) => m.type === "cancelled" && m.id === 92);
    await new Promise((r) => setTimeout(r, 500)); // stragglers?
    return t.summary().filter((m) => m.id === 92 && m.type !== "export-progress");
  });
  expect(out.filter((m) => m.type === "cancelled").length).toBe(1);
  expect(out.filter((m) => m.type === "export-done").length).toBe(0);
  expect(out.filter((m) => m.type === "error").length).toBe(0);
});

test("8c/d. render -> export -> render without exposure: preview cache intact; done carries timing", async () => {
  const out = await T(async (over) => {
    const t = window.T;
    t.post(await t.renderMsg({ id: 93, ...over }));
    const d1 = await t.wait((m) => m.type === "done" && m.id === 93);
    // a different photo for the export: must not replace the preview image
    const ex = await t.exportMsg({ id: 94 });
    for (let i = 0; i < ex.exposure.length; i++) ex.exposure[i] *= 2;
    t.post(ex, [ex.exposure.buffer]);
    await t.wait((m) => m.type === "export-done" && m.id === 94);
    const m = await t.renderMsg({ id: 95, ...over });
    delete m.exposure;
    t.post(m);
    const d2 = await t.wait((x) => x.id === 95 && (x.type === "done" || x.type === "error"));
    return { type: d2.type, message: d2.message, D: d2.type === "done" ? t.getD(95) : null,
      t1: d1.timing, t2: d2.timing };
  }, REQ2);
  expect(out.type, out.message).toBe("done");
  // same imageId, same settings as test 3: byte-identical to its result
  expect(Buffer.from(Float32Array.from(out.D).buffer).equals(Buffer.from(Float32Array.from(ref).buffer))).toBe(true);
  for (const tm of [out.t1, out.t2]) {
    for (const k of ["msStageA", "msDit", "pxStageA", "tileSteps"]) expect(tm[k], k).toBeGreaterThan(0);
  }
  expect(out.t1.pxStageA).toBe(224 * 320); // region [32,224) x [0,192) + margin, clipped to 384 x 224
  expect(out.t1.tileSteps).toBe(9 * 2);
});

test("8e. an export for a stock that is not the loaded one is an error with its id; nothing is rendered", async () => {
  const out = await T(async () => {
    const t = window.T;
    t.post(await t.exportMsg({ id: 96, stockId: "B_trix400v2" }));   // A is loaded
    const r = await t.wait((m) => m.id === 96 && (m.type === "export-done" || m.type === "error" || m.type === "cancelled"));
    const noStock = await t.exportMsg({ id: 97 });
    delete noStock.stockId;
    t.post(noStock);
    const r2 = await t.wait((m) => m.id === 97 && (m.type === "export-done" || m.type === "error" || m.type === "cancelled"));
    return { r, r2, other: t.msgs.filter((m) => (m.id === 96 || m.id === 97) && m.type !== "error").map((m) => m.type) };
  });
  expect(out.r.type).toBe("error");
  expect(out.r.message).toBe('export is for stock "B_trix400v2" but "A_trix400" is loaded');
  expect(out.r2.type).toBe("error");
  expect(out.other).toEqual([]);
});

test("load switches stock; render before load is an error", async () => {
  const out = await T(async () => {
    const t = window.T;
    t.stop(); t.start(); // fresh worker, no load
    t.post(await t.renderMsg({ id: 61, steps: 1 }));
    const err = await t.wait((m) => m.id === 61 && (m.type === "error" || m.type === "done"));
    t.post({ type: "load", stockId: "B_trix400v2" });
    const r1 = await t.wait((m) => m.type === "ready");
    t.post({ type: "load", stockId: "A_trix400" });
    await t.wait((m) => m.type === "ready" && m.stockId === "A_trix400");
    return { err: err.type, msg: err.message, r1 };
  });
  expect(out.err).toBe("error");
  expect(out.msg).toMatch(/load/i);
  expect(out.r1.stockId).toBe("B_trix400v2");
});

test("load during a render cancels it, then the new stock renders", async () => {
  const out = await T(async () => {
    const t = window.T;
    t.stop(); t.start();
    t.post({ type: "load", stockId: "A_trix400" });
    await t.wait((m) => m.type === "ready");
    t.post(await t.renderMsg({ id: 71, steps: 8 }));
    await t.wait((m) => m.type === "progress" && m.id === 71);
    t.post({ type: "load", stockId: "B2_tmax400" });
    await t.wait((m) => m.type === "ready" && m.stockId === "B2_tmax400");
    t.post(await t.renderMsg({ id: 72, steps: 1 }));
    await t.wait((m) => m.type === "done" && m.id === 72);
    return t.summary().filter((m) => m.type === "cancelled" || m.type === "done" || m.type === "ready" || m.type === "error");
  });
  expect(out).toEqual([
    { type: "ready", id: undefined }, { type: "cancelled", id: 71 },
    { type: "ready", id: undefined }, { type: "done", id: 72 },
  ]);
});

test("7. failed load: error with id null, nothing stays loaded, worker recovers", async () => {
  const out = await T(async () => {
    const t = window.T;
    const W = 15_000; // a failed load answers at once; do not sit out the 60 s default
    t.stop(); t.start();
    t.post({ type: "load", stockId: "A_trix400" });
    await t.wait((m) => m.type === "ready", W);
    // bogus load after a good one: the previous stock must not stay usable
    t.post({ type: "load", stockId: "no_such_stock" });
    const loadErr = await t.wait((m) => m.type === "error" && m.id === null, W);
    t.post(await t.renderMsg({ id: 81, steps: 1 }));
    const renderErr = await t.wait((m) => m.id === 81 && (m.type === "error" || m.type === "done"), W);
    // recover
    t.post({ type: "load", stockId: "A_trix400" });
    await t.wait((m) => m.type === "ready" && m !== t.msgs[0], W);
    t.post(await t.renderMsg({ id: 82, steps: 1 }));
    const ok = await t.wait((m) => m.id === 82 && (m.type === "error" || m.type === "done"), W);
    return { loadErr: loadErr.message, renderType: renderErr.type, renderMsg: renderErr.message, ok: ok.type,
      readies: t.msgs.filter((m) => m.type === "ready").length };
  });
  expect(out.loadErr).toMatch(/load failed/);
  expect(out.renderType).toBe("error");
  expect(out.renderMsg).toMatch(/no stock loaded/);
  expect(out.readies).toBe(2);
  expect(out.ok).toBe("done"); // page/worker left healthy with A_trix400 loaded
});

test("6. every request stays on the test origin; no POST/PUT", async () => {
  expect(requests.length).toBeGreaterThan(5);
  for (const r of requests) {
    expect(r.url.startsWith(origin + "/"), r.url).toBe(true);
    expect(["GET", "HEAD"], `${r.method} ${r.url}`).toContain(r.method);
  }
  const urls = requests.map((r) => r.url.slice(origin.length));
  expect(urls).toContain("/vendor/ort/ort-wasm-simd-threaded.wasm");
  expect(pageErrors).toEqual([]);
});
