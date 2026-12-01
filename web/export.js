// Whole-photo export, worker side: the photo is reflect-extended to the 64-grid,
// then processed in bands of BAND rows. Per band: Stage A in 2-D blocks with a
// discarded margin (stageABlocked), then the ring sampler with the band above's
// last K residual rows as known ring pixels (knownTop). Every output pixel is
// generated once; nothing is blended. No Node-only APIs: runs in a Web Worker.
import { encodeCond } from "./cond.js";
import { ringGenerate } from "./sampler.js";
import { stageABlocked } from "./stagea.js";
import { MARGIN } from "./pipeline.js";
import { BAND, BLOCK, K, DEFAULT_RATES, exportPlan, estimateMs, reflectExtend } from "./exportplan.js";

const MIN_SIDE = 97; // as renderRegion: Stage A reflect padding radius 96

const abortError = () => new DOMException("Aborted", "AbortError");

/**
 * @param {{exposure: Float32Array, w: number, h: number, stock: object,
 *   features: object[], eref: number, steps: number, gain: number,
 *   temp?: number, overrides?: Record<string, number>, runners: object,
 *   noise: (n: number) => Float32Array, signal?: AbortSignal,
 *   onProgress?: (done: number, total: number) => void,
 *   onBand: (b: {y0: number, rows: number, D: Float32Array}) => void,
 *   band?: number, block?: number, margin?: number, batch?: number}} o
 *   exposure: whole photo, row-major w·h, already scaled by stops. exportImage
 *     takes it over: it sets o.exposure to null at once and drops its own
 *     reference as soon as the reflect-extended copy exists, so a caller that
 *     keeps no other reference (worker.js) holds the photo once, not twice.
 *   noise: ONE stream, consumed in band order (deterministic per photo + settings).
 *   onBand: called once per band, in order; D is rows·w (cropped back to w),
 *     rows = min(y1, h) − y0. The callee owns D (it may transfer it).
 *   onProgress: done/total in work units of about 1 ms at DEFAULT_RATES
 *     (total = round(estimateMs(plan, steps, DEFAULT_RATES))); after every
 *     Stage A block and every DiT call; the last call has done === total.
 *     Only the ratio is meaningful on a given device.
 * @returns {Promise<void>} rejects with DOMException "AbortError" on abort.
 */
export async function exportImage(o) {
  const { w, h, stock, features, eref, steps, gain, runners, noise, signal, onProgress, onBand } = o;
  let exposure = o.exposure;
  o.exposure = null;
  if (signal?.aborted) throw abortError();
  if (exposure.length !== w * h) throw new Error(`exposure length ${exposure.length} != w*h = ${w * h}`);
  if (w < MIN_SIDE || h < MIN_SIDE) throw new Error(`image ${w}x${h} too small: each side must be >= ${MIN_SIDE}`);
  const block = o.block ?? BLOCK, margin = o.margin ?? MARGIN;
  const plan = exportPlan(w, h, { band: o.band ?? BAND, block, margin });
  const { W64, H64, bands } = plan;

  const cond = encodeCond(stock.knobs, features, { ...o.overrides, EREF: eref });
  const log10Eref = Math.log10(eref);
  const img = W64 === w && H64 === h ? exposure : reflectExtend(exposure, w, h, W64, H64);
  exposure = null;   // from here only the extended copy is used (at 6×7 the original is ~420 MB)

  // Progress in DEFAULT_RATES work units; done is rounded per report.
  const total = Math.round(estimateMs(plan, steps, DEFAULT_RATES));
  let work = 0, reported = -1;
  const report = () => {
    reported = Math.min(total, Math.round(work));
    if (onProgress) onProgress(reported, total);
  };
  const stageA = async (crop, hc, wc, l, c) => {
    const r = await runners.stageA(crop, hc, wc, l, c);
    work += (hc * wc * DEFAULT_RATES.usPerStageAPx) / 1000;
    report();
    return r;
  };
  const runDit = async (xt, ctxm, t, c, B) => {
    const v = await runners.dit(xt, ctxm, t, c, B);
    work += B * DEFAULT_RATES.msPerTileStep;
    report();
    return v;
  };

  // Features for rows [ra, y1): Stage A context channels 0..6, then mu.
  // A function of its own so ctx/mu can be collected once feat is built.
  const bandFeat = async (ra, y1) => {
    const { ctx, mu } = await stageABlocked({
      stageA, img, h: H64, w: W64, rows: [ra, y1], log10Eref, cond, block, margin, signal,
    });
    const n = (y1 - ra) * W64;
    const feat = new Float32Array(8 * n);
    feat.set(ctx, 0);
    feat.set(mu, 7 * n);
    return feat;
  };

  let knownTop;
  for (let bi = 0; bi < bands.length; bi++) {
    const { y0, y1 } = bands[bi];
    if (signal?.aborted) throw abortError();
    // First band: no rows above, plain path (region y0 = 0, replicate padding as a
    // whole-image run). Later bands: K feature rows above + the previous band's tail.
    const ra = bi === 0 ? 0 : y0 - K;
    const feat = await bandFeat(ra, y1);
    if (signal?.aborted) throw abortError();
    const tailOut = bi < bands.length - 1 ? new Float32Array(K * W64) : undefined;
    const D = await ringGenerate({
      feat, H: y1 - ra, W: W64, region: [y0 - ra, y1 - ra, 0, W64], cond,
      steps, gain, temp: o.temp ?? 1.0, resSd: stock.res_sd, noise, runDit,
      batch: o.batch, signal, knownTop, tailOut,
    });
    knownTop = tailOut;
    if (signal?.aborted) throw abortError();

    const rows = Math.min(y1, h) - y0; // > 0: bands are multiples of 64 and H64 - h < 64
    const out = new Float32Array(rows * w);
    for (let y = 0; y < rows; y++) out.set(D.subarray(y * W64, y * W64 + w), y * w);
    onBand({ y0, rows, D: out });
  }
  if (onProgress && reported !== total) onProgress(total, total);
}
