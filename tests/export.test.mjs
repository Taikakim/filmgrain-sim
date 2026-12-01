// Whole-photo export (web/export.js) with stub runners (no ONNX).
// Stage A stub: ctx = 0, mu = the crop itself. DiT stub: zeros. With gain 0,
// D = mu*0.5 + 1 exactly, so every band row must equal E*0.5 + 1 of the
// original image: proves crop-back to w, band order and row offsets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { exportImage } from "../web/export.js";
import { exportPlan, estimateMs, reflectExtend, DEFAULT_RATES } from "../web/exportplan.js";
import { ringGenerate, alphaSigma } from "../web/sampler.js";
import { encodeCond } from "../web/cond.js";
import { readModelJSON } from "./helpers.mjs";
import v8 from "node:v8";
import vm from "node:vm";

const { features, stocks } = readModelJSON("stocks.json");
const stock = stocks.find((s) => s.id === "A_trix400");
const WN = 72, WW = WN * WN;

function stubs() {
  const calls = [];
  return {
    calls,
    stageA: async (img, hc, wc, log10Eref) => {
      calls.push({ hc, wc, log10Eref });
      return { ctx: new Float32Array(7 * hc * wc), mu: Float32Array.from(img) };
    },
    dit: async (xt) => new Float32Array(xt.length),
  };
}

const ramp = (w, h) => Float32Array.from({ length: w * h }, (_, i) => i); // exact in fp32

async function runIdentity(w, h) {
  const E = ramp(w, h);
  const runners = stubs();
  const bands = [], progress = [];
  let drawn = 0;
  await exportImage({
    exposure: E, w, h, stock, features, eref: 0.65, steps: 2, gain: 0, runners,
    noise: (n) => { drawn += n; return new Float32Array(n); },
    onProgress: (done, total) => progress.push([done, total]),
    onBand: (b) => bands.push(b),
  });
  return { E, runners, bands, progress, drawn };
}

for (const [w, h, nBands] of [[200, 130, 1], [700, 600, 2]]) {
  test(`identity export ${w} x ${h}: ${nBands} band(s), D = E*0.5 + 1 everywhere`, async () => {
    const { E, runners, bands, progress, drawn } = await runIdentity(w, h);
    const plan = exportPlan(w, h);
    assert.equal(bands.length, nBands);
    let row = 0;
    for (const b of bands) {
      assert.equal(b.y0, row, "bands in order, contiguous");
      assert.equal(b.D.length, b.rows * w, "cropped back to w");
      row += b.rows;
    }
    assert.equal(row, h, "rows 0..h covered exactly once");
    for (const b of bands) {
      for (let y = 0; y < b.rows; y++) {
        for (let x = 0; x < w; x++) {
          const want = E[(b.y0 + y) * w + x] * 0.5 + 1;
          if (b.D[y * w + x] !== want) assert.fail(`D(${b.y0 + y},${x}) = ${b.D[y * w + x]}, want ${want}`);
        }
      }
    }
    // Stage A work matches the plan exactly; log10(eref) passed through
    assert.equal(runners.calls.reduce((s, c) => s + c.hc * c.wc, 0), plan.stageAPixels);
    for (const c of runners.calls) assert.equal(c.log10Eref, Math.log10(0.65));
    // one noise stream: every tile of every band drew its 72x72 window once
    assert.equal(drawn, plan.tiles * WW);
    // progress: monotone, ends at done === total = estimate at typical rates
    assert.ok(progress.length > 0);
    for (let i = 1; i < progress.length; i++) assert.ok(progress[i][0] >= progress[i - 1][0]);
    const [lastDone, lastTotal] = progress.at(-1);
    assert.equal(lastDone, lastTotal);
    assert.equal(lastTotal, Math.round(estimateMs(plan, 2, DEFAULT_RATES)));
  });
}

test("abort during band 2: AbortError, onBand called exactly once", async () => {
  const w = 700, h = 600, ac = new AbortController();
  let nBand = 0, ditAfter = 0;
  const runners = {
    stageA: async (img, hc, wc) => ({ ctx: new Float32Array(7 * hc * wc), mu: Float32Array.from(img) }),
    dit: async (xt) => {
      if (nBand === 1) { ditAfter++; ac.abort(); }
      return new Float32Array(xt.length);
    },
  };
  await assert.rejects(
    exportImage({
      exposure: ramp(w, h), w, h, stock, features, eref: 0.65, steps: 2, gain: 0, runners,
      noise: (n) => new Float32Array(n), signal: ac.signal, onBand: () => { nBand++; },
    }),
    (e) => e.name === "AbortError",
  );
  assert.equal(nBand, 1);
  assert.equal(ditAfter, 1, "no DiT call after the abort");
});

test("pre-aborted signal: AbortError before any Stage A call", async () => {
  const runners = stubs(), ac = new AbortController();
  ac.abort();
  await assert.rejects(
    exportImage({
      exposure: ramp(200, 130), w: 200, h: 130, stock, features, eref: 0.65, steps: 1, gain: 0, runners,
      noise: (n) => new Float32Array(n), signal: ac.signal, onBand: () => assert.fail("onBand"),
    }),
    (e) => e.name === "AbortError",
  );
  assert.equal(runners.calls.length, 0);
});

test("bad input: wrong exposure length, image below 97 px", async () => {
  const o = { stock, features, eref: 0.65, steps: 1, gain: 0, runners: stubs(),
    noise: (n) => new Float32Array(n), onBand: () => {} };
  await assert.rejects(exportImage({ ...o, exposure: new Float32Array(10), w: 200, h: 130 }), /length/);
  await assert.rejects(exportImage({ ...o, exposure: new Float32Array(200 * 96), w: 200, h: 96 }), /too small/);
});

// Seam: the band-wise export equals ONE ring run over the whole extended image.
// The DiT stub's output depends on the known ring (coupling term), so a missing
// or misplaced knownTop changes band 2. Stage A stub is pixel-local, so blocked
// Stage A equals a whole-image call. temp 0: noise order plays no role.
function coupledOracle(g) {
  return async (xt, ctxm, t, cc, B) => {
    const v = new Float32Array(xt.length);
    for (let b = 0; b < B; b++) {
      const ch0 = b * 9 * WW, m = (b * 9 + 8) * WW, off = b * WW;
      let sum = 0, cnt = 0;
      for (let p = 0; p < WW; p++) if (ctxm[m + p] === 1) { sum += xt[off + p]; cnt++; }
      const ring = cnt ? 0.5 * Math.sin(3 * sum / cnt) : 0;
      const [a, s] = alphaSigma(t[b]);
      for (let p = 0; p < WW; p++) {
        const q = off + p;
        const c = g(ctxm[ch0 + p]) + ring;
        v[q] = a * ((xt[q] - a * c) / s) - s * c;
      }
    }
    return v;
  };
}

test("two-band export (knownTop / tailOut) is byte-identical to one whole-image ring run", async () => {
  const w = 300, h = 600, steps = 2, gain = 1.15, eref = 0.65;
  const E = Float32Array.from({ length: w * h }, (_, i) => 0.2 + 0.15 * Math.sin(0.011 * i) + 0.1 * Math.cos(0.37 * (i % w)));
  const local = (v) => [0.5 * v - 0.1, Math.sqrt(v)]; // (ctx0, mu) per pixel
  const stageA = async (img, hc, wc) => {
    const n = hc * wc, ctx = new Float32Array(7 * n), mu = new Float32Array(n);
    for (let i = 0; i < n; i++) { const [c0, m] = local(img[i]); ctx[i] = c0; mu[i] = m; }
    return { ctx, mu };
  };
  const dit = coupledOracle((v) => 0.8 * Math.sin(5 * v));
  const zeros = (n) => new Float32Array(n);

  const bands = [];
  await exportImage({ exposure: E, w, h, stock, features, eref, steps, gain, temp: 0,
    runners: { stageA, dit }, noise: zeros, onBand: (b) => bands.push(b) });
  assert.equal(bands.length, 2);

  const { W64, H64 } = exportPlan(w, h);
  const X = reflectExtend(E, w, h, W64, H64);
  const { mu: muAll, ctx: ctxAll } = await stageA(X, H64, W64);
  const feat = new Float32Array(8 * H64 * W64);
  feat.set(ctxAll, 0); feat.set(muAll, 7 * H64 * W64);
  const whole = await ringGenerate({ feat, H: H64, W: W64, region: [0, H64, 0, W64],
    cond: encodeCond(stock.knobs, features, { EREF: eref }), steps, gain, temp: 0,
    resSd: stock.res_sd, noise: zeros, runDit: dit });

  const got = new Float32Array(w * h), want = new Float32Array(w * h);
  for (const b of bands) got.set(b.D, b.y0 * w);
  for (let y = 0; y < h; y++) want.set(whole.subarray(y * W64, y * W64 + w), y * w);
  assert.ok(Buffer.from(got.buffer).equals(Buffer.from(want.buffer)), "band-wise export differs from one region");
});

// Memory: at 6×7 the photo is ~420 MB, so exportImage must not keep the unextended exposure alive
// next to its reflect-extended copy. The caller hands it over in o.exposure (and keeps no other
// reference); by the first Stage A call (after the extension) it must be collectable.
test("exportImage lets go of the unextended photo once the extended copy exists", async () => {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc");
  let collected = false;
  const reg = new FinalizationRegistry(() => { collected = true; });
  const w = 200, h = 130;   // not multiples of 64: the photo is extended to a copy
  const o = { w, h, stock, features, eref: 0.65, steps: 1, gain: 0,
    noise: (n) => new Float32Array(n), onBand: () => {} };
  (() => { const e = ramp(w, h); reg.register(e, "photo"); o.exposure = e; })();
  const base = stubs();
  let atFirstStageA = null;
  o.runners = {
    dit: base.dit,
    stageA: async (...a) => {
      if (atFirstStageA === null) {
        for (let i = 0; i < 20 && !collected; i++) { gc(); await new Promise((r) => setTimeout(r, 5)); }
        atFirstStageA = collected;
      }
      return base.stageA(...a);
    },
  };
  const run = exportImage(o);
  assert.equal(o.exposure, null, "o.exposure is cleared at once");
  await run;
  assert.equal(atFirstStageA, true, "the unextended photo was collected before the first Stage A call");
});

