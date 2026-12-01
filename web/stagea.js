// Stage A over large images in 2-D blocks. Stage A is deterministic and its
// reach (reflect padding 96 px, widest blur sigma 32, MeanNet 3 px) is inside
// MARGIN, so running each block on its crop ± margin (clipped to the image)
// and keeping only the block's interior equals one call over the whole image
// up to float rounding. Clipping at the image edge lets Stage A's own reflect
// padding see the true edge, exactly as a one-call run does.
// No Node-only APIs: runs in a Web Worker.
import { MARGIN } from "./pipeline.js";

const abortError = () => new DOMException("Aborted", "AbortError");

/**
 * Stage A features for rows [ra, rb) at full width.
 *
 * @param {{stageA: (img: Float32Array, h: number, w: number, log10Eref: number,
 *   cond: Float32Array) => Promise<{ctx: Float32Array, mu: Float32Array}>,
 *   img: Float32Array, h: number, w: number, rows: [number, number],
 *   log10Eref: number, cond: Float32Array, block?: number, margin?: number,
 *   signal?: AbortSignal}} o
 *   img: whole exposure, row-major h·w.
 * @returns {Promise<{ctx: Float32Array, mu: Float32Array}>} ctx channel-major
 *   7·(rb−ra)·w, mu (rb−ra)·w (same layout as runners.stageA).
 */
export async function stageABlocked({
  stageA, img, h, w, rows: [ra, rb], log10Eref, cond, block = 1024, margin = MARGIN, signal,
}) {
  if (signal?.aborted) throw abortError();
  if (img.length !== h * w) throw new Error(`img length ${img.length} != h*w = ${h * w}`);
  if (!(Number.isInteger(ra) && Number.isInteger(rb) && 0 <= ra && ra < rb && rb <= h)) {
    throw new Error(`rows [${ra}, ${rb}) outside image height ${h}`);
  }
  if (!(Number.isInteger(block) && block > 0)) throw new Error(`bad block size ${block}`);
  if (!(Number.isInteger(margin) && margin >= 0)) throw new Error(`bad margin ${margin}`);

  const nr = rb - ra, n = nr * w;
  const ctx = new Float32Array(7 * n);
  const mu = new Float32Array(n);

  for (let by0 = ra; by0 < rb; by0 += block) {
    const by1 = Math.min(rb, by0 + block);
    const ya = Math.max(0, by0 - margin), yb = Math.min(h, by1 + margin);
    const hc = yb - ya;
    for (let bx0 = 0; bx0 < w; bx0 += block) {
      const bx1 = Math.min(w, bx0 + block);
      const xa = Math.max(0, bx0 - margin), xb = Math.min(w, bx1 + margin);
      const wc = xb - xa;

      const crop = new Float32Array(hc * wc);
      for (let y = 0; y < hc; y++) {
        crop.set(img.subarray((ya + y) * w + xa, (ya + y) * w + xb), y * wc);
      }
      if (signal?.aborted) throw abortError();
      const r = await stageA(crop, hc, wc, log10Eref, cond);
      if (signal?.aborted) throw abortError();
      if (r.ctx.length !== 7 * hc * wc || r.mu.length !== hc * wc) {
        throw new Error(`stageA returned ctx ${r.ctx.length}, mu ${r.mu.length} for ${hc}x${wc}`);
      }

      // Copy the block interior out of the crop result.
      const oy = by0 - ya, ox = bx0 - xa, bw = bx1 - bx0;
      for (let y = 0; y < by1 - by0; y++) {
        const src = (oy + y) * wc + ox;
        const dst = (by0 - ra + y) * w + bx0;
        mu.set(r.mu.subarray(src, src + bw), dst);
        for (let c = 0; c < 7; c++) {
          const s = c * hc * wc + src;
          ctx.set(r.ctx.subarray(s, s + bw), c * n + dst);
        }
      }
    }
  }
  return { ctx, mu };
}
