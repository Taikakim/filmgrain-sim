import { test } from "node:test";
import assert from "node:assert/strict";
import { makeGaussian } from "../web/rng.js";
import { alphaSigma, snapRegion, ringGenerate } from "../web/sampler.js";

const K = 8, T = 64, WN = 72;
const D_OF = (mu, gain, c, resSd) => (mu + gain * c * resSd) * 0.5 + 1.0;

function makeFeat(H, W, mu0 = 0.3) {
  const feat = new Float32Array(8 * H * W);
  feat.fill(mu0, 7 * H * W);
  return feat;
}

function base(over = {}) {
  const H = over.H ?? 128, W = over.W ?? 192;
  const g = makeGaussian(0);
  return {
    feat: makeFeat(H, W), H, W, region: [0, H, 0, W],
    cond: new Float32Array(64), steps: 4, gain: 1.0, temp: 1.0, resSd: 0.0948,
    noise: (n) => Float32Array.from({ length: n }, () => g()),
    runDit: async (xt) => new Float32Array(xt.length),
    ...over,
  };
}

test("alphaSigma endpoints", () => {
  assert.deepEqual(alphaSigma(0), [1, 0]);
  const [a, s] = alphaSigma(1);
  assert.ok(Math.abs(a) < 1e-12 && Math.abs(s - 1) < 1e-12);
});

test("snapRegion", () => {
  // hanging off right/bottom edge of a 300x200 (WxH) image
  assert.deepEqual(snapRegion({ x: 250, y: 150, w: 128, h: 128 }, 300, 200),
    { y0: 64, y1: 192, x0: 128, x1: 256 });
  // negative origin
  assert.deepEqual(snapRegion({ x: -40, y: -10, w: 128, h: 128 }, 300, 200),
    { y0: 0, y1: 128, x0: 0, x1: 128 });
  // 70x70 -> 64x64
  assert.deepEqual(snapRegion({ x: 0, y: 0, w: 70, h: 70 }, 300, 200),
    { y0: 0, y1: 64, x0: 0, x1: 64 });
  // 100 -> round(100/64)=2 -> 128
  assert.deepEqual(snapRegion({ x: 0, y: 0, w: 100, h: 100 }, 300, 200),
    { y0: 0, y1: 128, x0: 0, x1: 128 });
  // 200x200 image, rect covering it
  assert.deepEqual(snapRegion({ x: 0, y: 0, w: 200, h: 200 }, 200, 200),
    { y0: 0, y1: 192, x0: 0, x1: 192 });
  // rect larger than the image
  assert.deepEqual(snapRegion({ x: -50, y: -50, w: 1000, h: 1000 }, 200, 130),
    { y0: 0, y1: 128, x0: 0, x1: 192 });
  // image exactly 64 wide
  assert.deepEqual(snapRegion({ x: 10, y: 0, w: 300, h: 64 }, 64, 200),
    { y0: 0, y1: 64, x0: 0, x1: 64 });
});

test("call counts: one runDit per diagonal per step, one noise per batch", async () => {
  const steps = 3;
  let dit = 0; const noiseN = []; const prog = [];
  const o = base({
    H: 128, W: 192, steps,
    runDit: async (xt, ctxm, t, c, B) => { dit++; return new Float32Array(B * WN * WN); },
    onProgress: (d, t) => prog.push([d, t]),
  });
  const g = makeGaussian(0);
  o.noise = (n) => { noiseN.push(n); return Float32Array.from({ length: n }, () => g()); };
  const out = await ringGenerate(o);
  assert.equal(out.length, 128 * 192);
  assert.equal(dit, 4 * steps);
  assert.deepEqual(noiseN, [1, 2, 2, 1].map((B) => B * WN * WN));
  assert.equal(prog.length, 4 * steps);
  assert.deepEqual(prog.at(-1), [4 * steps, 4 * steps]);
  assert.ok(prog.every(([d, t], i) => d === i + 1 && t === 4 * steps));
});

test("batch option splits a diagonal", async () => {
  const noiseN = [];
  const o = base({ H: 128, W: 192, batch: 1, steps: 1 });
  const g = makeGaussian(0);
  o.noise = (n) => { noiseN.push(n); return Float32Array.from({ length: n }, () => g()); };
  await ringGenerate(o);
  assert.equal(noiseN.length, 6);
});

test("determinism: byte-identical output", async () => {
  const run = async () => {
    // a pseudo-denoiser so output actually depends on the noise
    const o = base({ runDit: async (xt) => xt.map((v) => 0.1 * v) });
    return ringGenerate(o);
  };
  const a = await run(), b = await run();
  assert.deepEqual(new Uint8Array(a.buffer), new Uint8Array(b.buffer));
});

test("abort: pre-aborted signal", async () => {
  let calls = 0;
  const ac = new AbortController(); ac.abort();
  const o = base({ signal: ac.signal, runDit: async (xt) => { calls++; return new Float32Array(xt.length); } });
  await assert.rejects(ringGenerate(o), (e) => e.name === "AbortError");
  assert.equal(calls, 0);
});

test("abort: during the run", async () => {
  let calls = 0;
  const ac = new AbortController();
  const o = base({
    signal: ac.signal,
    runDit: async (xt) => { calls++; ac.abort(); return new Float32Array(xt.length); },
  });
  await assert.rejects(ringGenerate(o), (e) => e.name === "AbortError");
  assert.equal(calls, 1);
});

test("mask layout (first tile all 0; tile (1,1) from known/res bookkeeping)", async () => {
  // 2x2 tiles; diagonals: [(0,0)], [(0,1),(1,0)], [(1,1)]; steps=1 -> 3 calls.
  const masks = [];
  const o = base({
    H: 128, W: 128, steps: 1,
    runDit: async (xt, ctxm, t, c, B) => {
      const m = new Float32Array(B * WN * WN);
      for (let b = 0; b < B; b++)
        m.set(ctxm.subarray((b * 9 + 8) * WN * WN, (b * 9 + 9) * WN * WN), b * WN * WN);
      masks.push(m);
      return new Float32Array(B * WN * WN);
    },
  });
  await ringGenerate(o);
  assert.equal(masks.length, 3);
  assert.ok(masks[0].every((v) => v === 0), "tile (0,0) mask is 0 everywhere");
  // Tile (1,1): window [T:T+72, T:T+72] of the res/known buffer. Tile (0,0)
  // wrote rows/cols [K, T+K), (0,1) wrote rows [K,T+K) x cols [T+K,2T+K),
  // (1,0) wrote rows [T+K,2T+K) x cols [K,T+K). In window coordinates that is
  // known = (row < K) || (col < K) -- the corner [0:K,0:K] included (from
  // tile (0,0)'s bottom-right TxT block). Tile (1,1)'s own block is unknown.
  const m = masks[2];
  assert.equal(m.length, WN * WN);
  for (let y = 0; y < WN; y++)
    for (let x = 0; x < WN; x++)
      assert.equal(m[y * WN + x], y < K || x < K ? 1 : 0, `(${y},${x})`);
  // diagonal 1: tile (0,1) sees mask only on its left K columns, rows >= K
  const m01 = masks[1].subarray(0, WN * WN);
  for (let y = 0; y < WN; y++)
    for (let x = 0; x < WN; x++)
      assert.equal(m01[y * WN + x], x < K && y >= K ? 1 : 0, `01 (${y},${x})`);
});

function oracle(c) {
  return async (xt, ctxm, t, cc, B) => {
    const [a, s] = alphaSigma(t[0]);
    const v = new Float32Array(xt.length);
    for (let i = 0; i < v.length; i++) {
      const eps = (xt[i] - a * c) / s;
      v[i] = a * eps - s * c;
    }
    return v;
  };
}

test("oracle: exact v-prediction of constant target recovers denormed value", async () => {
  const c = 0.7, mu0 = 0.3, gain = 1.15, resSd = 0.0948;
  const o = base({ H: 128, W: 192, steps: 8, gain, resSd, runDit: oracle(c) });
  const out = await ringGenerate(o);
  const want = D_OF(mu0, gain, c, resSd);
  assert.equal(out.length, 128 * 192);
  for (let i = 0; i < out.length; i++)
    assert.ok(Math.abs(out[i] - want) < 1e-4, `px ${i}: ${out[i]} vs ${want}`);
});

test("oracle with an offset region; first tile mask still 0", async () => {
  const c = 0.7, mu0 = 0.3, gain = 1.15, resSd = 0.0948;
  const H = 256, W = 320;
  let firstMask = null;
  const inner = oracle(c);
  const o = base({
    H, W, region: [64, 192, 64, 256], steps: 8, gain, resSd,
    runDit: async (xt, ctxm, t, cc, B) => {
      if (!firstMask) firstMask = ctxm.slice(8 * WN * WN, 9 * WN * WN);
      return inner(xt, ctxm, t, cc, B);
    },
  });
  const out = await ringGenerate(o);
  assert.equal(out.length, 128 * 192);
  assert.ok(firstMask.every((v) => v === 0));
  const want = D_OF(mu0, gain, c, resSd);
  for (let i = 0; i < out.length; i++)
    assert.ok(Math.abs(out[i] - want) < 1e-4, `px ${i}`);
});

test("window features come from the padded feat at the right offsets", async () => {
  // feat channel 0 encodes position; check tile (0,0) of region [64,..,64,..]
  const H = 192, W = 192;
  const feat = makeFeat(H, W);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) feat[y * W + x] = y * 1000 + x;
  let first = null;
  await ringGenerate(base({
    H, W, feat, region: [64, 128, 64, 128], steps: 1,
    runDit: async (xt, ctxm, t, c, B) => { first = ctxm.slice(0, WN * WN); return new Float32Array(xt.length); },
  }));
  // padded coords (py,px) = window (wy,wx) + origin 64 -> original (py-K, px-K)
  assert.equal(first[0], (64 - K) * 1000 + (64 - K));
  assert.equal(first[5 * WN + 7], (69 - K) * 1000 + (71 - K));
  // top-left replicate pad: region at origin
  let z = null;
  await ringGenerate(base({
    H, W, feat, region: [0, 64, 0, 64], steps: 1,
    runDit: async (xt, ctxm) => { z = ctxm.slice(0, WN * WN); return new Float32Array(xt.length); },
  }));
  assert.equal(z[0], 0);                 // replicated corner
  assert.equal(z[3 * WN + 2], 0);        // still in pad
  assert.equal(z[K * WN + K + 5], 5);    // (0,5) of the image
  assert.equal(z[(K + 2) * WN + K], 2 * 1000);
});

test("validation errors", async () => {
  await assert.rejects(ringGenerate(base({ steps: 0 })), Error);
  await assert.rejects(ringGenerate(base({ region: [0, 129, 0, 192] })), Error);
  await assert.rejects(ringGenerate(base({ region: [-1, 127, 0, 192] })), Error);
  await assert.rejects(ringGenerate(base({ region: [0, 63, 0, 192] })), Error); // zero tiles
  await assert.rejects(ringGenerate(base({ feat: new Float32Array(10) })), Error);
});

test("known pixels are pinned to earlier tiles' results (position-dependent oracle)", async () => {
  // Target is a function of position: c = g(feat channel 0), with channel 0 a
  // distinct value per pixel. A known pixel at padded position p carries the
  // same channel-0 value in every window that contains it, so for a correct
  // res -> kn mapping the pinned xt at mask==1 equals g(ch0) at every step.
  const H = 192, W = 192, steps = 4, gain = 1.15, resSd = 0.0948;
  const region = [64, 192, 64, 192];      // 2x2 tiles, non-zero origin
  const feat = makeFeat(H, W);
  const mu = (y, x) => 0.2 + 0.1 * Math.sin(0.05 * x + 0.03 * y);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    feat[y * W + x] = 0.01 * y + 0.0173 * x;
    feat[7 * H * W + y * W + x] = mu(y, x);
  }
  const g = (v) => 0.8 * Math.sin(5 * v);
  const calls = [];
  const runDit = async (xt, ctxm, t, cc, B) => {
    calls.push({ B, xt: xt.slice(), mask: ctxm.filter((_, i) => Math.floor(i / (WN * WN)) % 9 === 8) });
    const v = new Float32Array(xt.length);
    for (let b = 0; b < B; b++) for (let p = 0; p < WN * WN; p++) {
      const q = b * WN * WN + p;
      const c = g(ctxm[b * 9 * WN * WN + p]);       // channel 0 at this pixel
      const [a, s] = alphaSigma(t[b]);
      v[q] = a * ((xt[q] - a * c) / s) - s * c;
    }
    return v;
  };
  const out = await ringGenerate(base({ H, W, feat, region, steps, gain, resSd, runDit }));
  assert.equal(calls.length, 3 * steps);

  let pinned = 0, free = 0, freeFar = 0;
  calls.forEach(({ B, xt, mask }, ci) => {
    // channel-0 values are not in `calls`; rebuild c at each window pixel from
    // geometry: tile list per diagonal is [(0,0)], [(0,1),(1,0)], [(1,1)].
    const diag = Math.floor(ci / steps);
    const tiles = [[[0, 0]], [[0, 1], [1, 0]], [[1, 1]]][diag];
    assert.equal(B, tiles.length);
    tiles.forEach(([i, j], b) => {
      for (let wy = 0; wy < WN; wy++) for (let wx = 0; wx < WN; wx++) {
        const q = b * WN * WN + wy * WN + wx;
        // window pixel -> padded feat position -> feat position (undo K pad, clamp)
        const fy = Math.max(region[0] + i * T + wy - K, 0), fx = Math.max(region[2] + j * T + wx - K, 0);
        const c = g(feat[fy * W + fx]);
        if (mask[q] === 1) { pinned++; assert.ok(Math.abs(xt[q] - c) < 1e-4, `call ${ci} tile ${i},${j} (${wy},${wx}): ${xt[q]} vs ${c}`); }
        else { free++; if (ci % steps === 0 && Math.abs(xt[q] - c) > 0.05) freeFar++; }
      }
    });
  });
  // mask counts: tile (1,1) has 72*72 - 64*64 known pixels, per step
  assert.ok(pinned >= steps * (WN * WN - T * T));
  // unknown pixels at the first step are noise, not the target
  assert.ok(freeFar > 0.9 * (free / steps), `noise not seen: ${freeFar}/${free / steps}`);
  // output: position-dependent mu and c, correct region offset
  for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) {
    const Y = 64 + y, X = 64 + x;
    const want = (mu(Y, X) + gain * g(feat[Y * W + X]) * resSd) * 0.5 + 1.0;
    assert.ok(Math.abs(out[y * 128 + x] - want) < 2e-4, `out (${y},${x}) ${out[y * 128 + x]} vs ${want}`);
  }
});

// Position-dependent oracle (as in the test above) with a coupling term: the
// target also depends on the window's known residual, so a tile's output
// changes if its ring is missing or wrong. Each batch item is independent of
// the others, so batch composition cannot affect the result.
function coupledOracle(g) {
  const WW = WN * WN;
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

function bandFeat(H, W) {
  const feat = new Float32Array(8 * H * W);
  for (let i = 0; i < feat.length; i++) feat[i] = 0.3 + 0.25 * Math.sin(0.0137 * i + 0.001 * (i % 977));
  return feat;
}

test("two bands with knownTop equal one region", async () => {
  const H = 256 + K, W = 192, steps = 4;
  const feat = bandFeat(H, W);
  const g = (v) => 0.8 * Math.sin(5 * v);
  const common = { W, cond: new Float32Array(64), steps, gain: 1.15, temp: 0, resSd: 0.0948,
    noise: (n) => new Float32Array(n), runDit: coupledOracle(g) };

  const whole = await ringGenerate({ ...common, feat, H, region: [K, K + 256, 0, W] });
  assert.equal(whole.length, 256 * W);

  const tail = new Float32Array(K * W);
  const top = await ringGenerate({ ...common, feat, H, region: [K, K + 128, 0, W], tailOut: tail });
  // second band's feat covers rows [128, 264): K rows above its region
  const H2 = 136, feat2 = new Float32Array(8 * H2 * W);
  for (let c = 0; c < 8; c++) feat2.set(feat.subarray(c * H * W + 128 * W, c * H * W + H * W), c * H2 * W);
  const bot = await ringGenerate({ ...common, feat: feat2, H: H2, region: [K, K + 128, 0, W], knownTop: tail });

  const both = new Float32Array(256 * W);
  both.set(top, 0); both.set(bot, 128 * W);
  assert.ok(Buffer.from(both.buffer).equals(Buffer.from(whole.buffer)), "band-wise D differs from one-region D");

  // the ring actually matters: without knownTop the second band differs
  const bare = await ringGenerate({ ...common, feat: feat2, H: H2, region: [K, K + 128, 0, W] });
  assert.ok(!Buffer.from(bare.buffer).equals(Buffer.from(bot.buffer)), "knownTop had no effect");
});

test("tailOut holds the region's last K residual rows", async () => {
  // constant-c oracle: residual is c everywhere in the region
  const c = 0.37, H = 136, W = 192;
  const tail = new Float32Array(K * W).fill(NaN);
  await ringGenerate(base({ H, W, feat: makeFeat(H, W), region: [K, K + 128, 0, W], temp: 0, tailOut: tail,
    runDit: async (xt, ctxm, t) => {
      const [a, s] = alphaSigma(t[0]);
      return Float32Array.from(xt, (x) => a * ((x - a * c) / s) - s * c);
    } }));
  for (let i = 0; i < tail.length; i++) assert.ok(Math.abs(tail[i] - c) < 1e-5, `tail ${i}: ${tail[i]}`);
});

test("knownTop / tailOut validation", async () => {
  const H = 136, W = 192, feat = makeFeat(H, W), region = [K, K + 128, 0, W];
  await assert.rejects(ringGenerate(base({ H, W, feat, region, knownTop: new Float32Array(K * W - 1) })), Error);
  await assert.rejects(ringGenerate(base({ H, W, feat, region, tailOut: new Float32Array(K * W + 1) })), Error);
  await assert.rejects(ringGenerate(base({ H, W, feat, region: [K - 1, K - 1 + 128, 0, W], knownTop: new Float32Array(K * W) })),
    /knownTop needs K real rows above the region/);
});
