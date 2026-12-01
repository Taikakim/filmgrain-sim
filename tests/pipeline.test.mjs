// renderRegion crop / region-shift plumbing, with stub runners (no ONNX).
// Stage A stub: ctx = 0, mu = the cropped exposure itself. DiT stub: zeros.
// With gain 0, D = mu*0.5 + 1 exactly, so D[y][x] must equal
// E[y0+y][x0+x]*0.5 + 1 only if the crop origin shift is right.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderRegion, MARGIN } from "../web/pipeline.js";
import { readModelJSON } from "./helpers.mjs";

const { features, stocks } = readModelJSON("stocks.json");
const stock = stocks.find((s) => s.id === "A_trix400");
const H = 480, W = 512;
const E = Float32Array.from({ length: H * W }, (_, i) => i); // E[y*W+x] = y*W+x (exact in fp32)

function stubs() {
  const calls = [];
  return {
    calls,
    stageA: async (img, hc, wc, log10Eref, cond) => {
      calls.push({ img: Float32Array.from(img), hc, wc, log10Eref });
      const mu = Float32Array.from(img);
      return { ctx: new Float32Array(7 * hc * wc), mu };
    },
    dit: async (xt) => new Float32Array(xt.length),
  };
}

// [region, expected crop rows [ya,yb) and cols [xa,xb)]
const cases = {
  "interior (margin on all four sides)": [[192, 320, 192, 320], [64, 448, 64, 448]],
  "left edge, interior vertically": [[192, 320, 0, 128], [64, 448, 0, 256]],
  "top edge, interior horizontally": [[0, 128, 192, 320], [0, 256, 64, 448]],
  "bottom-right corner": [[352, 480, 384, 512], [224, 480, 256, 512]],
  "full image": [[0, 480, 0, 512], [0, 480, 0, 512]],
};

for (const [name, [region, [ya, yb, xa, xb]]] of Object.entries(cases)) {
  test(`crop + shift: ${name}`, async () => {
    assert.equal(MARGIN, 128);
    const runners = stubs();
    const [y0, y1, x0, x1] = region;
    const { D, h, w } = await renderRegion({
      exposure: E, w: W, h: H, region, stock, features, eref: 0.65, steps: 1,
      gain: 0, runners, noise: (n) => new Float32Array(n),
    });
    assert.equal(runners.calls.length, 1);
    const c = runners.calls[0];
    assert.equal(c.hc, yb - ya);
    assert.equal(c.wc, xb - xa);
    assert.equal(c.log10Eref, Math.log10(0.65));
    // crop content is exactly E[ya:yb, xa:xb]
    for (let y = 0; y < c.hc; y++) {
      for (let x = 0; x < c.wc; x++) {
        if (c.img[y * c.wc + x] !== E[(ya + y) * W + xa + x]) assert.fail(`crop mismatch at (${y},${x})`);
      }
    }
    // output covers floor-to-64 of the region and carries the right pixels
    assert.equal(h, Math.floor((y1 - y0) / 64) * 64);
    assert.equal(w, Math.floor((x1 - x0) / 64) * 64);
    assert.equal(D.length, h * w);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const want = E[(y0 + y) * W + x0 + x] * 0.5 + 1;
        if (D[y * w + x] !== want) assert.fail(`D(${y},${x}) = ${D[y * w + x]}, want ${want}`);
      }
    }
  });
}

// --- cancellation (R15b) -----------------------------------------------------

test("pre-aborted signal rejects with AbortError before Stage A runs", async () => {
  const runners = stubs();
  const ac = new AbortController(); ac.abort();
  await assert.rejects(
    renderRegion({
      exposure: E, w: W, h: H, region: [192, 320, 192, 320], stock, features, eref: 0.65,
      steps: 1, gain: 0, runners, noise: (n) => new Float32Array(n), signal: ac.signal,
    }),
    (e) => e.name === "AbortError",
  );
  assert.equal(runners.calls.length, 0, "stageA must not be called");
});

test("abort during Stage A: AbortError and the DiT is never called", async () => {
  const ac = new AbortController();
  let ditCalls = 0;
  const runners = {
    stageA: async (img, hc, wc) => {
      ac.abort(); // cancellation arrives while Stage A is running
      return { ctx: new Float32Array(7 * hc * wc), mu: new Float32Array(hc * wc) };
    },
    dit: async (xt) => { ditCalls++; return new Float32Array(xt.length); },
  };
  await assert.rejects(
    renderRegion({
      exposure: E, w: W, h: H, region: [192, 320, 192, 320], stock, features, eref: 0.65,
      steps: 2, gain: 0, runners, noise: (n) => new Float32Array(n), signal: ac.signal,
    }),
    (e) => e.name === "AbortError",
  );
  assert.equal(ditCalls, 0);
});

// --- timing (export estimate rates) ------------------------------------------

test("renderRegion reports timing: Stage A crop pixels, tile-steps, ms", async () => {
  const runners = stubs();
  const r = await renderRegion({
    exposure: E, w: W, h: H, region: [192, 320, 192, 320], stock, features, eref: 0.65, steps: 3,
    gain: 0, runners, noise: (n) => new Float32Array(n),
  });
  assert.deepEqual(Object.keys(r.timing).sort(), ["msDit", "msStageA", "pxStageA", "tileSteps"]);
  assert.equal(r.timing.pxStageA, 384 * 384); // crop [64,448) x [64,448)
  assert.equal(r.timing.tileSteps, 2 * 2 * 3);
  assert.ok(r.timing.msStageA >= 0 && Number.isFinite(r.timing.msStageA));
  assert.ok(r.timing.msDit >= 0 && Number.isFinite(r.timing.msDit));
});
