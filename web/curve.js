// Taste-curve print view; mirrors renders/make_positive.py `to_positive_curve`.
// Python runs the first steps in float32 (D is a float32 array and Python
// float scalars are cast to float32), so those intermediates are emulated with
// Math.fround to be byte-exact. The LUT multiply is float64, as in numpy.

/**
 * @param {Float32Array} D density map
 * @param {number[]} lut taste curve, values in 0..1
 * @param {number} dmin
 * @param {number} dmax
 * @returns {Uint8ClampedArray}
 */
export function applyCurve(D, lut, dmin, dmax) {
  const n1 = Math.fround(lut.length - 1);
  const lo = Math.fround(dmin);
  const span = Math.fround(Math.max(dmax - dmin, 1e-9));
  const out = new Uint8ClampedArray(D.length);
  for (let i = 0; i < D.length; i++) {
    let a = Math.fround(Math.fround(D[i] - lo) / span);
    a = a < 0 ? 0 : a > 1 ? 1 : a; // np.clip (NaN falls through to index 0 below)
    const idx = Math.floor(Math.fround(a * n1)) || 0;
    out[i] = Math.trunc(lut[idx] * 255);
  }
  return out;
}
