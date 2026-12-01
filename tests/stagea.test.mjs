// Blocked Stage A (web/stagea.js) vs one onnxruntime call over the whole image.
// Stage A is deterministic, so the two must agree up to float rounding.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import * as ort from "onnxruntime-node";
import { readModelJSON } from "./helpers.mjs";
import { makeRunners } from "../web/runners.js";
import { encodeCond } from "../web/cond.js";
import { makeGaussian } from "../web/rng.js";
import { stageABlocked } from "../web/stagea.js";

const MODELS = fileURLToPath(new URL("../web/models", import.meta.url));
const stocksJson = readModelJSON("stocks.json");
const A = stocksJson.stocks.find((s) => s.id === "A_trix400");
const H = 500, W = 700, EREF = 0.65;

let runners, img, cond, full;
before(async () => {
  runners = await makeRunners(ort, MODELS, "A_trix400", {
    loadBytes: async (url) => new Uint8Array(await readFile(url)),
    sessionOptions: { intraOpNumThreads: 1, interOpNumThreads: 1 },
  });
  // Smooth gradient + seeded noise, strictly positive exposure.
  const g = makeGaussian(12345);
  img = new Float32Array(H * W);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const base = 0.05 + 1.2 * (x / (W - 1)) * (0.5 + 0.5 * Math.sin((3 * y) / H));
      img[y * W + x] = Math.max(1e-3, base * (1 + 0.15 * g()));
    }
  }
  cond = encodeCond(A.knobs, stocksJson.features, { EREF });
  full = await runners.stageA(img, H, W, Math.log10(EREF), cond);
});
after(async () => { await runners?.release(); });

function maxAbs(a, b) {
  assert.equal(a.length, b.length);
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (!(d <= m)) m = Number.isNaN(d) ? NaN : d;
  }
  return m;
}

for (const [ra, rb] of [[0, 500], [100, 356]]) {
  test(`blocked Stage A equals one call (rows [${ra}, ${rb}), block 192)`, async () => {
    let calls = 0;
    const stageA = (...a) => { calls++; return runners.stageA(...a); };
    const { ctx, mu } = await stageABlocked({
      stageA, img, h: H, w: W, rows: [ra, rb], log10Eref: Math.log10(EREF), cond, block: 192,
    });
    const n = (rb - ra) * W;
    assert.equal(ctx.length, 7 * n);
    assert.equal(mu.length, n);
    // Expected: same rows cut out of the one-call result, channel-major.
    const ctxRef = new Float32Array(7 * n);
    for (let c = 0; c < 7; c++) {
      ctxRef.set(full.ctx.subarray(c * H * W + ra * W, c * H * W + rb * W), c * n);
    }
    const muRef = full.mu.subarray(ra * W, rb * W);
    const perCh = [];
    for (let c = 0; c < 7; c++) {
      perCh.push(maxAbs(ctx.subarray(c * n, (c + 1) * n), ctxRef.subarray(c * n, (c + 1) * n)));
    }
    const dc = Math.max(...perCh), dm = maxAbs(mu, muRef);
    console.log(`# rows [${ra},${rb}) blocks=${calls} ctx max|d|=${dc.toExponential(3)} ` +
      `(per ch ${perCh.map((v) => v.toExponential(2)).join(" ")}) mu max|d|=${dm.toExponential(3)}`);
    assert.ok(calls > 1, `expected several blocks, got ${calls}`);
    assert.ok(dc <= 1e-5, `ctx max diff ${dc}`);
    assert.ok(dm <= 1e-5, `mu max diff ${dm}`);
  });
}

test("aborted signal rejects with AbortError and never calls stageA", async () => {
  let calls = 0;
  const stageA = async () => { calls++; throw new Error("must not be called"); };
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    stageABlocked({
      stageA, img, h: H, w: W, rows: [0, H], log10Eref: Math.log10(EREF), cond,
      block: 192, signal: ac.signal,
    }),
    (e) => e.name === "AbortError",
  );
  assert.equal(calls, 0);
});
