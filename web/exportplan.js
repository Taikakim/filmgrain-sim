// Whole-photo export planning: band layout, Stage A work, time estimate and
// the reflect extension to the 64-grid. Pure functions; imported by the page
// (estimate) and the worker (export). No Node-only APIs, no worker-only code.
import { MARGIN } from "./pipeline.js";

export const BAND = 512;   // band height in px (8 tile rows)
export const BLOCK = 1024; // Stage A block side in px (each block runs on its crop +- MARGIN)
export const K = 8;        // ring width: feature rows above a band, knownTop rows

const TILE = 64;

/** Typical speeds from docs/VERIFICATION.md (used until the device has its own). */
export const DEFAULT_RATES = { usPerStageAPx: 6.5, msPerTileStep: 2.3 };

const posInt = (v) => Number.isInteger(v) && v > 0;

/**
 * Crop rows (or columns) [a, b) of blocks of side `block` over [lo, hi), each
 * widened by `margin` and clipped to [0, n): the same crops as stageABlocked.
 */
function blockSpan(lo, hi, n, block, margin) {
  let sum = 0;
  for (let b0 = lo; b0 < hi; b0 += block) {
    const b1 = Math.min(hi, b0 + block);
    sum += Math.min(n, b1 + margin) - Math.max(0, b0 - margin);
  }
  return sum;
}

/**
 * Export layout for a w x h photo.
 * W64/H64: the photo reflect-extended to the next multiple of 64 (the grain
 * step needs whole tiles); the result is cropped back to w x h.
 * bands: [y0, y1) row ranges tiling [0, H64), `band` rows each (last shorter).
 * stageAPixels: total crop pixels of every Stage A block of every band (band
 * feature rows [y0 - K, y1) clipped at 0, blocks +- margin clipped to the
 * extended image), i.e. the Stage A work including the discarded margins.
 * tiles: 64 x 64 tiles of the extended image.
 *
 * @param {number} w @param {number} h
 * @param {{band?: number, block?: number, margin?: number}} [opts]
 * @returns {{W64: number, H64: number, bands: {y0: number, y1: number}[],
 *   stageAPixels: number, tiles: number}}
 */
export function exportPlan(w, h, { band = BAND, block = BLOCK, margin = MARGIN } = {}) {
  if (!posInt(w) || !posInt(h)) throw new Error(`bad image size ${w} x ${h}`);
  if (!posInt(band) || band % TILE !== 0) throw new Error(`band ${band} must be a positive multiple of ${TILE}`);
  if (!posInt(block)) throw new Error(`bad block size ${block}`);
  if (!(Number.isInteger(margin) && margin >= 0)) throw new Error(`bad margin ${margin}`);
  const W64 = Math.ceil(w / TILE) * TILE, H64 = Math.ceil(h / TILE) * TILE;
  const bands = [];
  for (let y0 = 0; y0 < H64; y0 += band) bands.push({ y0, y1: Math.min(H64, y0 + band) });
  const cols = blockSpan(0, W64, W64, block, margin);
  let rows = 0;
  for (const { y0, y1 } of bands) rows += blockSpan(Math.max(0, y0 - K), y1, H64, block, margin);
  return { W64, H64, bands, stageAPixels: rows * cols, tiles: (W64 / TILE) * (H64 / TILE) };
}

/**
 * Estimated export time in ms: Stage A pixels at usPerStageAPx plus
 * tiles x steps at msPerTileStep (PNG encoding not included).
 * @param {{stageAPixels: number, tiles: number}} plan
 * @param {number} steps
 * @param {{usPerStageAPx: number, msPerTileStep: number}} rates
 */
export function estimateMs(plan, steps, rates) {
  return (plan.stageAPixels * rates.usPerStageAPx) / 1000 + plan.tiles * steps * rates.msPerTileStep;
}

// Mirror index into [0, n) without repeating the edge (numpy pad "reflect"):
// i' = 2n - 2 - i for n <= i < 2n - 1, periodic with period 2n - 2 beyond.
function mirror(i, n) {
  if (n === 1) return 0;
  const p = 2 * n - 2, m = i % p;
  return m < n ? m : p - m;
}

/**
 * Extend a w x h image (row-major) to W x H (W >= w, H >= h) by mirroring on
 * the right and bottom: x' = 2w - 2 - x, y' = 2h - 2 - y (repeated if the
 * extension is wider than the image). Returns a new array.
 * @param {Float32Array} exposure @param {number} w @param {number} h
 * @param {number} W @param {number} H
 * @returns {Float32Array}
 */
export function reflectExtend(exposure, w, h, W, H) {
  if (exposure.length !== w * h) throw new Error(`exposure length ${exposure.length} != w*h = ${w * h}`);
  if (!(W >= w && H >= h)) throw new Error(`cannot extend ${w} x ${h} to ${W} x ${H}`);
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const sy = mirror(y, h) * w, dy = y * W;
    out.set(exposure.subarray(sy, sy + w), dy);
    for (let x = w; x < W; x++) out[dy + x] = exposure[sy + mirror(x, w)];
  }
  return out;
}
