// Ring-wavefront DDIM sampler. Mirrors distill/sample.py generate_ring and
// distill/model.py ring_ddim / alpha_sigma exactly. The DiT itself is injected
// (runDit); this module only builds its inputs and consumes its output.
// No Node-only APIs: runs in a Web Worker.

const T = 64;          // tile (data.TILE)
const K = 8;           // ring width
const WN = T + K;      // window = 72
const D_MU = 1.0, D_SD = 0.5;   // data.denorm_D
const T_START = 0.999;

/** @param {number} t @returns {[number, number]} */
export function alphaSigma(t) {
  return [Math.cos((t * Math.PI) / 2), Math.sin((t * Math.PI) / 2)];
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Snap a pixel rect to the 64-grid, fully inside the image.
 * size = clamp(round(dim/64)*64, 64, floor(img/64)*64);
 * origin = clamp(round(pos/64)*64, 0, floor((img-size)/64)*64).
 */
export function snapRegion(rect, imgW, imgH) {
  const axis = (pos, dim, img) => {
    const size = clamp(Math.round(dim / T) * T, T, Math.floor(img / T) * T);
    const o = clamp(Math.round(pos / T) * T, 0, Math.floor((img - size) / T) * T);
    return [o, o + size];
  };
  const [x0, x1] = axis(rect.x, rect.w, imgW);
  const [y0, y1] = axis(rect.y, rect.h, imgH);
  return { y0, y1, x0, x1 };
}

const abortError = () => new DOMException("Aborted", "AbortError");

/**
 * Ring-wavefront DDIM generation of a grid-aligned region.
 *
 * Options:
 * - feat: Float32Array, shape (8,H,W) C-order: 7 Stage-A context channels,
 *   then mu as channel 7. Length must be 8*H*W.
 * - H, W: image height / width in pixels (of feat).
 * - region: ARRAY [y0, y1, x0, x1] in feat coordinates (note: not snapRegion's
 *   {y0,y1,x0,x1} object; pass [r.y0, r.y1, r.x0, r.x1]). ny = floor((y1-y0)/64),
 *   nx = floor((x1-x0)/64); output covers ny*64 x nx*64 and needs ny,nx >= 1.
 * - cond: Float32Array(64) conditioning vector, repeated per batch item.
 * - steps: integer >= 1, DDIM steps per batch.
 * - gain: multiplier on the generated residual (1.0 = as trained, unitless).
 * - temp: initial-noise scale (1.0 = as trained, unitless).
 * - resSd: residual std in normalised-D units (the bundle's res_sd, ~0.0948);
 *   the residual r is scaled by gain*resSd before adding mu.
 * - noise(n): returns Float32Array(n) of N(0,1)-like samples; called ONCE per
 *   chunk (batch) with n = B*72*72, laid out (B,1,72,72).
 * - runDit(xt, ctxm, t, c, B): the denoiser (v-prediction). Layouts, all
 *   Float32Array, C-order, window = 72x72 (64 tile + 8 ring):
 *     xt   (B,1,72,72)  current x_t
 *     ctxm (B,9,72,72)  channels 0..6 Stage-A context, 7 = mu, 8 = known mask (0/1)
 *     t    (B)          diffusion time, same value for the whole batch
 *     c    (B,64)       conditioning, cond repeated B times
 *   and it must resolve to v as Float32Array(B*72*72) = (B,1,72,72).
 *   ALIASING: xt, ctxm and t are the sampler's reused buffers. They are
 *   mutated again after the promise resolves (and on the next step), so a
 *   runDit must copy them if it keeps them, must NOT transfer them
 *   (postMessage transfer list would detach them and break the next step),
 *   and the returned v must not alias xt. Treat all inputs as read-only.
 * - batch: max tiles per chunk (default 64); a diagonal is split into chunks.
 * - onProgress(done, total): after each completed runDit call;
 *   total = chunks * steps.
 * - signal: AbortSignal, checked before every runDit call; rejects with
 *   DOMException "AbortError".
 * - knownTop: optional Float32Array(K*nx*64), row-major (K, nx*64): residual
 *   (normalised-D units, before gain/resSd) of the K image rows directly above
 *   the region, columns [x0, x0+nx*64). Pinned as known ring pixels, exactly
 *   as if those rows had been generated in the same call (band-wise export).
 *   Requires y0 >= K so the window features above the region are real rows,
 *   not the top replicate padding. Columns left of x0 stay unknown.
 * - tailOut: optional Float32Array(K*nx*64), filled with the region's last K
 *   residual rows, same layout as knownTop (feed it to the next band).
 *
 * @param {{feat: Float32Array, H: number, W: number,
 *   region: [number, number, number, number], cond: Float32Array,
 *   steps: number, gain: number, temp: number, resSd: number,
 *   noise: (n: number) => Float32Array,
 *   runDit: (xt: Float32Array, ctxm: Float32Array, t: Float32Array,
 *            c: Float32Array, B: number) => Promise<Float32Array>,
 *   batch?: number, onProgress?: (done: number, total: number) => void,
 *   signal?: AbortSignal, knownTop?: Float32Array, tailOut?: Float32Array}} o
 * @returns {Promise<Float32Array>} D, row-major (ny*64, nx*64):
 *   (mu + gain*r*resSd)*0.5 + 1.0
 */
export async function ringGenerate(o) {
  const { feat, H, W, region, cond, steps, gain, temp, resSd, noise, runDit,
    onProgress, signal, knownTop, tailOut } = o;
  const batch = o.batch ?? 64;
  const [y0, y1, x0, x1] = region;

  if (!(steps >= 1) || !Number.isInteger(steps)) throw new Error(`steps must be an integer >= 1 (got ${steps})`);
  if (!(batch >= 1)) throw new Error(`batch must be >= 1 (got ${batch})`);
  if (feat.length !== 8 * H * W) throw new Error(`feat length ${feat.length} != 8*H*W = ${8 * H * W}`);
  if (!(0 <= y0 && y0 <= y1 && y1 <= H && 0 <= x0 && x0 <= x1 && x1 <= W)) {
    throw new Error(`region [${region}] outside image ${H}x${W}`);
  }
  const ny = Math.floor((y1 - y0) / T), nx = Math.floor((x1 - x0) / T);
  if (ny < 1 || nx < 1) throw new Error("region contains no complete tile");
  const ringLen = K * nx * T;
  if (knownTop) {
    if (knownTop.length !== ringLen) throw new Error(`knownTop length ${knownTop.length} != K*nx*64 = ${ringLen}`);
    if (y0 < K) throw new Error("knownTop needs K real rows above the region");
  }
  if (tailOut && tailOut.length !== ringLen) throw new Error(`tailOut length ${tailOut.length} != K*nx*64 = ${ringLen}`);

  // Replicate-pad K at top and left: (8, H+K, W+K).
  const PH = H + K, PW = W + K;
  const fp = new Float32Array(8 * PH * PW);
  for (let c = 0; c < 8; c++) {
    for (let y = 0; y < PH; y++) {
      const src = c * H * W + Math.max(y - K, 0) * W;
      const dst = c * PH * PW + y * PW;
      const edge = feat[src];
      for (let x = 0; x < K; x++) fp[dst + x] = edge;
      fp.set(feat.subarray(src, src + W), dst + K);
    }
  }

  // Residual / known buffers, (ny*T+K, nx*T+K).
  const RH = ny * T + K, RW = nx * T + K;
  const res = new Float32Array(RH * RW);
  const known = new Uint8Array(RH * RW);
  if (knownTop) {
    // res rows 0..K-1, columns K.. (region columns); columns 0..K-1 stay unknown.
    for (let y = 0; y < K; y++) {
      const dst = y * RW + K;
      res.set(knownTop.subarray(y * nx * T, (y + 1) * nx * T), dst);
      known.fill(1, dst, dst + nx * T);
    }
  }

  // Anti-diagonal batches.
  const chunks = [];
  for (let diag = 0; diag < ny + nx - 1; diag++) {
    const tiles = [];
    for (let i = 0; i < ny; i++) {
      const j = diag - i;
      if (j >= 0 && j < nx) tiles.push([i, j]);
    }
    for (let k = 0; k < tiles.length; k += batch) chunks.push(tiles.slice(k, k + batch));
  }
  const total = chunks.length * steps;
  let done = 0;

  // Reusable per-batch-size buffers.
  const WW = WN * WN;
  const bufs = new Map();
  const getBufs = (B) => {
    let b = bufs.get(B);
    if (!b) {
      const c = new Float32Array(B * cond.length);
      for (let k = 0; k < B; k++) c.set(cond, k * cond.length);
      b = { ctxm: new Float32Array(B * 9 * WW), kn: new Float32Array(B * WW),
        x: new Float32Array(B * WW), t: new Float32Array(B), c };
      bufs.set(B, b);
    }
    return b;
  };

  for (const ch of chunks) {
    const B = ch.length;
    const { ctxm, kn, x, t: tArr, c } = getBufs(B);
    const mk = (b) => ctxm.subarray((b * 9 + 8) * WW, (b * 9 + 9) * WW);

    for (let b = 0; b < B; b++) {
      const [i, j] = ch[b];
      // features (channels 0..7)
      for (let cc = 0; cc < 8; cc++) {
        const dst0 = (b * 9 + cc) * WW;
        for (let y = 0; y < WN; y++) {
          const s = cc * PH * PW + (y0 + i * T + y) * PW + x0 + j * T;
          ctxm.set(fp.subarray(s, s + WN), dst0 + y * WN);
        }
      }
      // known residual + mask (channel 8)
      const m = mk(b), kb = b * WW;
      for (let y = 0; y < WN; y++) {
        const s = (i * T + y) * RW + j * T;
        kn.set(res.subarray(s, s + WN), kb + y * WN);
        for (let xx = 0; xx < WN; xx++) m[y * WN + xx] = known[s + xx];
      }
    }

    const n = noise(B * WW);
    if (n.length !== B * WW) throw new Error(`noise() returned ${n.length}, expected ${B * WW}`);
    for (let b = 0; b < B; b++) {
      const m = mk(b), off = b * WW;
      for (let p = 0; p < WW; p++) {
        const q = off + p;
        x[q] = m[p] * kn[q] + (1 - m[p]) * (temp * n[q]);
      }
    }

    for (let step = 0; step < steps; step++) {
      const t = T_START * (1 - step / steps);
      const tn = T_START * (1 - (step + 1) / steps);
      const [a, s] = alphaSigma(t);
      const [an, sn] = alphaSigma(tn);
      tArr.fill(t);
      if (signal?.aborted) throw abortError();
      const v = await runDit(x, ctxm, tArr, c, B);
      if (v.length !== B * WW) throw new Error(`runDit returned ${v.length}, expected ${B * WW}`);
      for (let b = 0; b < B; b++) {
        const m = mk(b), off = b * WW;
        for (let p = 0; p < WW; p++) {
          const q = off + p;
          const xv = x[q], vv = v[q];
          const x0p = a * xv - s * vv;
          const eps = s * xv + a * vv;
          x[q] = m[p] * kn[q] + (1 - m[p]) * (an * x0p + sn * eps);
        }
      }
      done++;
      if (onProgress) onProgress(done, total);
    }

    // Write each tile's bottom-right TxT into res and mark known.
    for (let b = 0; b < B; b++) {
      const [i, j] = ch[b];
      for (let y = 0; y < T; y++) {
        const src = b * WW + (K + y) * WN + K;
        const dst = (i * T + K + y) * RW + j * T + K;
        res.set(x.subarray(src, src + T), dst);
        known.fill(1, dst, dst + T);
      }
    }
  }

  if (tailOut) {
    for (let y = 0; y < K; y++) {
      const src = (RH - K + y) * RW + K;
      tailOut.set(res.subarray(src, src + nx * T), y * nx * T);
    }
  }

  // D = denorm(mu + gain * r * resSd) over the region.
  const OW = nx * T;
  const out = new Float32Array(ny * T * OW);
  const muBase = 7 * H * W;
  for (let y = 0; y < ny * T; y++) {
    const mrow = muBase + (y0 + y) * W + x0;
    const rrow = (K + y) * RW + K;
    for (let xx = 0; xx < OW; xx++) {
      out[y * OW + xx] = (feat[mrow + xx] + gain * res[rrow + xx] * resSd) * D_SD + D_MU;
    }
  }
  return out;
}
