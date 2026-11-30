// Deterministic Gaussian source: mulberry32 uniforms + Box-Muller.
// Both Box-Muller outputs are used (the second is cached), so the sequence
// is one N(0,1) sample per call and fully determined by the seed.

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** @param {number} seed @returns {() => number} N(0,1) sample per call */
export function makeGaussian(seed) {
  const uniform = mulberry32(seed);
  let cached = null;
  return function () {
    if (cached !== null) {
      const v = cached;
      cached = null;
      return v;
    }
    // u1 in (0,1] so log(u1) is finite
    const u1 = 1 - uniform();
    const u2 = uniform();
    const r = Math.sqrt(-2 * Math.log(u1));
    const th = 2 * Math.PI * u2;
    cached = r * Math.sin(th);
    return r * Math.cos(th);
  };
}
