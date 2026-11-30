import { test } from "node:test";
import assert from "node:assert/strict";
import { srgbToLinear, imageToExposure } from "../web/exposure.js";

const px = (r, g, b, a, n = 1) => {
  const o = new Uint8ClampedArray(4 * n);
  for (let i = 0; i < n; i++) o.set([r, g, b, a], 4 * i);
  return o;
};

test("srgbToLinear endpoints and mid-grey", () => {
  assert.equal(srgbToLinear(0), 0);
  assert.ok(Math.abs(srgbToLinear(255) - 1) < 1e-12);
  assert.ok(Math.abs(srgbToLinear(118) - 0.18) < 0.002);
});

test("grey 118 gives about 0.18", () => {
  const e = imageToExposure(px(118, 118, 118, 255), 1, 1, 0);
  assert.ok(e instanceof Float32Array);
  assert.ok(Math.abs(e[0] - srgbToLinear(118)) < 0.002);
  assert.ok(Math.abs(e[0] - 0.18) < 0.002);
});

test("stops=1 doubles every value", () => {
  const rgba = new Uint8ClampedArray(4 * 6);
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37 + 11) % 256;
  const a = imageToExposure(rgba, 3, 2, 0);
  const b = imageToExposure(rgba, 3, 2, 1);
  assert.equal(a.length, 6);
  for (let i = 0; i < 6; i++) assert.ok(Math.abs(b[i] - 2 * a[i]) <= 1e-6 * Math.max(1, b[i]));
});

test("fully transparent equals opaque white (1.0)", () => {
  assert.equal(imageToExposure(px(0, 0, 0, 0), 1, 1, 0)[0], 1);
  assert.equal(imageToExposure(px(255, 255, 255, 255), 1, 1, 0)[0], 1);
});

test("all-black opaque is 0 and finite; all-white opaque is 1", () => {
  const k = imageToExposure(px(0, 0, 0, 255, 4), 2, 2, 0);
  const w = imageToExposure(px(255, 255, 255, 255, 4), 2, 2, 0);
  for (const v of k) assert.equal(v, 0);
  for (const v of w) assert.equal(v, 1);
});

test("half-transparent black lands strictly between 0 and 1", () => {
  const v = imageToExposure(px(0, 0, 0, 128), 1, 1, 0)[0];
  assert.ok(v > 0 && v < 1, `${v}`);
});

test("random RGBA is finite and non-negative, including stops +-8", () => {
  let s = 123456789;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) >>> 24);
  const w = 17, h = 13;
  const rgba = new Uint8ClampedArray(4 * w * h);
  for (let i = 0; i < rgba.length; i++) rgba[i] = rnd();
  for (const stops of [-8, 0, 8]) {
    const e = imageToExposure(rgba, w, h, stops);
    assert.ok(e instanceof Float32Array);
    assert.equal(e.length, w * h);
    for (const v of e) assert.ok(Number.isFinite(v) && v >= 0, `${v}`);
  }
});
