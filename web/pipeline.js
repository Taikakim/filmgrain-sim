// Region render pipeline: crop (region + margin) -> Stage A -> ring sampler.
// Mirrors distill/sample.py `generate`. No Node-only APIs: runs in a Worker.
import { encodeCond } from "./cond.js";
import { ringGenerate } from "./sampler.js";

export const MARGIN = 128;       // sample.py generate(margin=128): 4 sigma of the widest blur
const MIN_SIDE = 97;             // Stage A reflect padding radius 96

/**
 * @param {{exposure: Float32Array, w: number, h: number,
 *   region: [number, number, number, number], stock: object,
 *   features: object[], eref: number, steps: number, gain: number,
 *   temp?: number, overrides?: Record<string, number>, runners: object,
 *   noise: (n: number) => Float32Array, signal?: AbortSignal,
 *   onProgress?: (done: number, total: number) => void, batch?: number}} o
 *   exposure: whole image, row-major, already scaled by stops.
 * @returns {Promise<{D: Float32Array, h: number, w: number, timing: {msStageA: number,
 *   msDit: number, pxStageA: number, tileSteps: number}}>}
 *   timing: wall ms of the Stage A call and of the sampler, Stage A crop pixels
 *   (region + margin) and tiles x steps; the page turns them into per-unit rates
 *   for the export estimate.
 */
export async function renderRegion(o) {
  o.signal?.throwIfAborted();
  const { exposure, w, h, region, stock, features, eref, steps, gain, runners } = o;
  const [y0, y1, x0, x1] = region;
  if (exposure.length !== w * h) throw new Error(`exposure length ${exposure.length} != w*h = ${w * h}`);
  if (w < MIN_SIDE || h < MIN_SIDE) throw new Error(`image ${w}x${h} too small: each side must be >= ${MIN_SIDE}`);
  if (!(0 <= y0 && y0 < y1 && y1 <= h && 0 <= x0 && x0 < x1 && x1 <= w)) {
    throw new Error(`region [${region}] outside image ${h}x${w}`);
  }

  const cond = encodeCond(stock.knobs, features, { ...o.overrides, EREF: eref });

  const ya = Math.max(0, y0 - MARGIN), yb = Math.min(h, y1 + MARGIN);
  const xa = Math.max(0, x0 - MARGIN), xb = Math.min(w, x1 + MARGIN);
  const hc = yb - ya, wc = xb - xa;
  const crop = new Float32Array(hc * wc);
  for (let y = 0; y < hc; y++) {
    crop.set(exposure.subarray((ya + y) * w + xa, (ya + y) * w + xb), y * wc);
  }

  const tA = performance.now();
  const { ctx, mu } = await runners.stageA(crop, hc, wc, Math.log10(eref), cond);
  const msStageA = performance.now() - tA;
  o.signal?.throwIfAborted(); // cancelled during Stage A: don't start the sampler
  const feat = new Float32Array(8 * hc * wc);
  feat.set(ctx, 0);
  feat.set(mu, 7 * hc * wc);

  const tD = performance.now();
  const D = await ringGenerate({
    feat, H: hc, W: wc, region: [y0 - ya, y1 - ya, x0 - xa, x1 - xa], cond,
    steps, gain, temp: o.temp ?? 1.0, resSd: stock.res_sd, noise: o.noise,
    runDit: runners.dit, batch: o.batch, onProgress: o.onProgress, signal: o.signal,
  });
  const msDit = performance.now() - tD;
  const oh = Math.floor((y1 - y0) / 64) * 64, ow = Math.floor((x1 - x0) / 64) * 64;
  const timing = { msStageA, msDit, pxStageA: hc * wc, tileSteps: (oh / 64) * (ow / 64) * steps };
  return { D, h: oh, w: ow, timing };
}
