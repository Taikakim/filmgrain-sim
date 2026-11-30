// End-to-end parity: JS pipeline (onnxruntime-node) vs the PyTorch reference
// fixtures in tests/fixtures/. Stage A and the full ring sampler are checked.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import * as ort from "onnxruntime-node";
import { readF32, readU8, readJSON, readModelJSON } from "./helpers.mjs";
import { makeRunners } from "../web/runners.js";
import { renderRegion, MARGIN } from "../web/pipeline.js";
import { encodeCond } from "../web/cond.js";
import { applyCurve } from "../web/curve.js";
import { makeGaussian } from "../web/rng.js";

const MODELS = fileURLToPath(new URL("../web/models", import.meta.url));
const stocksJson = readModelJSON("stocks.json");
const A = stocksJson.stocks.find((s) => s.id === "A_trix400");
const { lut } = readModelJSON("curve.json");
const fx = readJSON("fixtures.json");
const FW = 384; // fixture exposure width (224x384)
const FH = 224;

let runners;
before(async () => {
  runners = await makeRunners(ort, MODELS, "A_trix400", {
    loadBytes: async (url) => new Uint8Array(await readFile(url)),
    sessionOptions: { intra_op_num_threads: 2 },
  });
});

function stats(a, b) {
  const d = new Float64Array(a.length);
  let max = 0, sum = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Math.abs(a[i] - b[i]);
    d[i] = x; sum += x; if (!(x <= max)) max = Number.isNaN(x) ? NaN : x;
  }
  const s = Float64Array.from(d).sort();
  return { max, mean: sum / a.length, p99: s[Math.floor(0.99 * (s.length - 1))] };
}

test("Stage A parity vs PyTorch (ctx, mu)", async () => {
  const exp = readF32("exposure_crop.bin");
  const [r0, r1] = fx.stage_a_rows, [c0, c1] = fx.stage_a_cols;
  const h = r1 - r0, w = c1 - c0;
  const crop = new Float32Array(h * w);
  for (let y = 0; y < h; y++) {
    crop.set(exp.subarray((r0 + y) * FW + c0, (r0 + y) * FW + c1), y * w);
  }
  const cond = Float32Array.from(readJSON("cond.json").vector);
  const { ctx, mu } = await runners.stageA(crop, h, w, Math.log10(0.65), cond);
  const sc = stats(ctx, readF32("stage_a_ctx.bin"));
  const sm = stats(mu, readF32("stage_a_mu.bin"));
  console.log(`# stage A ctx max=${sc.max.toExponential(3)} mean=${sc.mean.toExponential(3)}; mu max=${sm.max.toExponential(3)} mean=${sm.mean.toExponential(3)}`);
  assert.equal(ctx.length, 7 * h * w);
  assert.equal(mu.length, h * w);
  // Measured (fp32 CPU, ORT 1.31.1): ctx max 2.4e-7, mu max 6.0e-7. Thresholds
  // are ~4x measured (initially 1e-4).
  assert.ok(sc.max < 1e-6, `ctx max diff ${sc.max}`);
  assert.ok(sm.max < 2.5e-6, `mu max diff ${sm.max}`);
});

function exposureFixture() { return readF32("exposure_crop.bin"); }
function features() { return stocksJson.features; }

test("end-to-end parity vs PyTorch (D and u8)", async () => {
  const noises = [0, 1, 2, 3, 4].map((k) => readF32(`noise_${k}.bin`));
  let call = 0;
  const noise = (n) => {
    assert.ok(call < noises.length, "more noise() calls than recorded");
    const a = noises[call++];
    assert.equal(n, a.length, `noise call ${call - 1}: n=${n} vs recorded ${a.length}`);
    return a;
  };
  const { D, h, w } = await renderRegion({
    exposure: exposureFixture(), w: FW, h: FH, region: fx.region, stock: A,
    features: features(), eref: 0.65, steps: 4, gain: 1.15, temp: 1.0,
    runners, noise,
  });
  assert.equal(call, 5);
  assert.equal(h, 192);
  assert.equal(w, 192);
  const exp = readF32("expected_D.bin");
  const s = stats(D, exp);
  console.log(`# D max=${s.max.toExponential(3)} mean=${s.mean.toExponential(3)} p99=${s.p99.toExponential(3)}`);
  // Measured (fp32 CPU, ORT 1.31.1, 4 steps, 6 tiles): max 3.6e-7, mean 3.7e-8,
  // p99 1.5e-7 D. Thresholds are ~4-5x measured (initially max 1e-3, mean 1e-4).
  assert.ok(s.max < 1.5e-6, `max |dD| ${s.max}`);
  assert.ok(s.mean < 2e-7, `mean |dD| ${s.mean}`);
  assert.ok(s.p99 < 7e-7, `p99 |dD| ${s.p99}`);

  const u8 = applyCurve(D, lut, A.dmin, A.dmax);
  const ref = readU8("expected_u8.bin");
  let ndiff = 0, maxd = 0;
  for (let i = 0; i < u8.length; i++) {
    const d = Math.abs(u8[i] - ref[i]);
    if (d) ndiff++;
    if (d > maxd) maxd = d;
  }
  console.log(`# u8 differing pixels=${ndiff}/${u8.length} maxdiff=${maxd}`);
  assert.ok(ndiff < 0.001 * u8.length, `u8 differs in ${ndiff} px`);
  assert.ok(maxd <= 1, `u8 max level diff ${maxd}`);
});

const gaussNoise = (seed) => { const g = makeGaussian(seed); return (n) => Float32Array.from({ length: n }, () => g()); };
const flat = (v) => new Float32Array(256 * 256).fill(v);
const base = (extra) => ({
  w: 256, h: 256, region: [0, 256, 0, 256], stock: A, features: features(),
  eref: 0.65, steps: 2, gain: 1.0, runners, noise: gaussNoise(1),
  ...extra,
});

for (const [name, v] of [["black", 0], ["white", 1e4]]) {
  test(`no NaN on constant ${name} exposure`, async () => {
    const { D } = await renderRegion(base({ exposure: flat(v) }));
    assert.equal(D.length, 256 * 256);
    for (let i = 0; i < D.length; i++) assert.ok(Number.isFinite(D[i]), `non-finite D at ${i}`);
  });
}

test("abort rejects with AbortError", async () => {
  const ac = new AbortController(); ac.abort();
  await assert.rejects(renderRegion(base({ exposure: flat(0.5), signal: ac.signal })),
    (e) => e.name === "AbortError");
});

test("progress reaches total", async () => {
  const calls = [];
  await renderRegion(base({ exposure: flat(0.5), onProgress: (d, t) => calls.push([d, t]) }));
  assert.ok(calls.length > 0);
  const [d, t] = calls.at(-1);
  assert.equal(d, t);
  assert.ok(calls.every(([a, b], i) => a === i + 1 && b === t));
});

test("validation errors", async () => {
  await assert.rejects(renderRegion(base({ exposure: new Float32Array(96 * 256).fill(1), w: 256, h: 96, region: [0, 96, 0, 256] })), /97/);
  await assert.rejects(renderRegion(base({ exposure: new Float32Array(10) })), /length/);
  await assert.rejects(renderRegion(base({ exposure: flat(1), region: [0, 300, 0, 256] })), /region/);
});

test("MARGIN is 128", () => assert.equal(MARGIN, 128));

test("translation invariance: interior region equals the same region of a shifted sub-image", async () => {
  // Smooth synthetic exposure: gradient + bright blob, 512x512.
  const N = 512;
  const E = new Float32Array(N * N);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const blob = 3 * Math.exp(-(((x - 250) ** 2 + (y - 270) ** 2) / (2 * 40 * 40)));
      E[y * N + x] = 0.05 + 0.5 * (x / N) + 0.3 * (y / N) + blob;
    }
  }
  const SUB = 64, M = 384; // sub-image E[64:448, 64:448]
  const sub = new Float32Array(M * M);
  for (let y = 0; y < M; y++) sub.set(E.subarray((SUB + y) * N + SUB, (SUB + y) * N + SUB + M), y * M);

  const shifts = [];
  const spy = (inner) => ({
    stageA: async (img, hc, wc, l, c) => { shifts.push([hc, wc]); return inner.stageA(img, hc, wc, l, c); },
    dit: inner.dit,
  });
  const common = { stock: A, features: features(), eref: 0.65, steps: 2, gain: 1.0, temp: 1.0 };
  // full image: crop = rows/cols 64..448 (ya = xa = 64); sub-image: crop = everything (ya = xa = 0)
  const full = await renderRegion({ ...common, exposure: E, w: N, h: N, region: [192, 320, 192, 320],
    runners: spy(runners), noise: gaussNoise(7) });
  const part = await renderRegion({ ...common, exposure: sub, w: M, h: M, region: [128, 256, 128, 256],
    runners: spy(runners), noise: gaussNoise(7) });
  assert.deepEqual(shifts, [[384, 384], [384, 384]]); // identical Stage A input shape
  assert.equal(full.D.length, 128 * 128);
  assert.equal(part.D.length, 128 * 128);
  const s = stats(full.D, part.D);
  console.log(`# translation invariance max=${s.max.toExponential(3)} mean=${s.mean.toExponential(3)}`);
  assert.ok(s.max < 1e-6, `max |dD| ${s.max}`);
  // the render is not degenerate: grain varies across the region
  let lo = Infinity, hi = -Infinity;
  for (const v of full.D) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  assert.ok(hi - lo > 0.05, `D range ${hi - lo}`);
});
