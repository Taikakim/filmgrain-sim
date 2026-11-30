// Image -> relative scene exposure for the grain model.

/** Standard sRGB EOTF on a 0..255 input. */
export function srgbToLinear(v8) {
  const c = v8 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

const LUT = new Float64Array(256);
for (let i = 0; i < 256; i++) LUT[i] = srgbToLinear(i);

/**
 * Alpha is composited over WHITE on the sRGB-encoded values (what a browser
 * canvas shows), then linearised; luma is Rec.709; result is scaled by 2^stops.
 * @param {Uint8ClampedArray} rgba
 * @param {number} w
 * @param {number} h
 * @param {number} stops
 * @returns {Float32Array} length w*h, finite and >= 0
 */
export function imageToExposure(rgba, w, h, stops) {
  const n = w * h;
  const out = new Float32Array(n);
  const gain = Math.pow(2, stops);
  for (let i = 0; i < n; i++) {
    const p = 4 * i;
    const al = rgba[p + 3];
    let r, g, b;
    if (al === 255) {
      r = LUT[rgba[p]];
      g = LUT[rgba[p + 1]];
      b = LUT[rgba[p + 2]];
    } else {
      const a = al / 255;
      const k = 255 * (1 - a);
      r = srgbToLinear(rgba[p] * a + k);
      g = srgbToLinear(rgba[p + 1] * a + k);
      b = srgbToLinear(rgba[p + 2] * a + k);
    }
    const y = (0.2126 * r + 0.7152 * g + 0.0722 * b) * gain;
    out[i] = y > 0 ? y : 0; // also maps NaN to 0
  }
  return out;
}
