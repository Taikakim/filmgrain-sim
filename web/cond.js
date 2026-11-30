// Conditioning vector encoder; mirrors distill/cond.py `encode` / `_squash`.

export const COND_DIM = 64;

function squash(v, transform, lo, hi) {
  if (transform === "log") {
    v = Math.log(Math.max(v, 1e-12));
    lo = Math.log(lo);
    hi = Math.log(hi);
  } else if (transform !== "lin") {
    throw new Error(`unknown feature transform: ${transform}`);
  }
  return (2 * (v - lo)) / (hi - lo) - 1; // no clipping, like the reference
}

/**
 * @param {Record<string, number>} knobs
 * @param {{name: string, transform: string, lo: number, hi: number}[]} features
 * @param {Record<string, number>} [overrides] replace knob values (EREF, UM_PER_PX, AGITATION, ...)
 * @returns {Float32Array} length 64, zero padded
 */
export function encodeCond(knobs, features, overrides = {}) {
  if (features.length > COND_DIM) throw new Error(`too many features: ${features.length}`);
  const out = new Float32Array(COND_DIM);
  features.forEach((f, i) => {
    const v = Object.hasOwn(overrides, f.name) ? overrides[f.name] : knobs[f.name];
    if (typeof v !== "number" || Number.isNaN(v)) {
      throw new Error(`missing knob: ${f.name}`);
    }
    out[i] = squash(v, f.transform, f.lo, f.hi);
  });
  return out;
}
