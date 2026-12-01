import { test } from "node:test";
import assert from "node:assert/strict";
import { cropRect, downscaleSize, physicalSizeMm, formatSize, FORMATS, PRESET_MAX_PIXELS, srgbEncode, MAX_PIXELS } from "../web/imageio.js";
import { srgbToLinear } from "../web/exposure.js";

test("cropRect: region +/- MARGIN clipped, region shifted into crop coordinates", () => {
  const c = cropRect([256, 384, 64, 192], 1000, 800);
  assert.deepEqual([c.ya, c.yb, c.xa, c.xb], [128, 512, 0, 320]);
  assert.deepEqual(c.region, [128, 256, 64, 192]);
  assert.equal(c.w, 320); assert.equal(c.h, 384);
  const full = cropRect([0, 128, 0, 128], 128, 128);
  assert.deepEqual([full.w, full.h], [128, 128]);
});

test("every crop of a >=128 px image has both sides >= 97", () => {
  for (const [w, h] of [[128, 128], [130, 700]]) {
    for (let y0 = 0; y0 + 64 <= h; y0 += 64) for (let x0 = 0; x0 + 64 <= w; x0 += 64) {
      const c = cropRect([y0, y0 + 64, x0, x0 + 64], w, h);
      assert.ok(c.w >= 97 && c.h >= 97, `${w}x${h} @${y0},${x0}`);
    }
  }
});

test("downscaleSize lands near 24 MP with the aspect ratio kept", () => {
  const { w, h } = downscaleSize(8000, 6000);
  assert.ok(Math.abs(w * h - 24e6) / 24e6 < 0.001);
  assert.ok(Math.abs(w / h - 4 / 3) < 0.001);
  assert.ok(w * h <= MAX_PIXELS);
});

test("physical size at 5.9 um/px", () => {
  const s = physicalSizeMm(2592, 1944);
  assert.equal(s.w.toFixed(1), "15.3"); assert.equal(s.h.toFixed(1), "11.5");
  assert.equal(physicalSizeMm(2592, 1944, 11.8).w.toFixed(1), "30.6");
});
test("formatSize sets the long side", () => {
  assert.deepEqual(formatSize(2592, 1944, 36), { w: 6102, h: 4577 });
  assert.deepEqual(formatSize(1944, 2592, 36), { w: 4577, h: 6102 });   // portrait
  assert.deepEqual(formatSize(2592, 1944, 5.79), { w: 981, h: 736 });
  assert.equal(formatSize(4000, 3000, 70).w, 11864);
  assert.deepEqual(FORMATS.map((f) => f.mm), [5.79, 10.26, 36, 70]);
  assert.equal(PRESET_MAX_PIXELS, 120_000_000);
});

test("srgbEncode inverts srgbToLinear on all 8-bit codes", () => {
  for (let v = 0; v < 256; v++) assert.equal(srgbEncode(srgbToLinear(v)), v);
  assert.equal(srgbEncode(-1), 0); assert.equal(srgbEncode(7), 255); assert.equal(srgbEncode(NaN), 0);
});

import { probeImageSize } from "../web/imageio.js";
import { grayPNG, headerOnlyPNG, headerOnlyJPEG, withExifOrientation } from "./image-fixtures.mjs";

test("probeImageSize: PNG IHDR (real file and header-only)", async () => {
  assert.deepEqual(await probeImageSize(new Blob([grayPNG(37, 21)])), { width: 37, height: 21 });
  assert.deepEqual(await probeImageSize(new Blob([headerOnlyPNG(20000, 20000)])), { width: 20000, height: 20000 });
});

test("probeImageSize: JPEG SOF, EXIF orientation swaps the displayed size", async () => {
  const j = headerOnlyJPEG(400, 300);
  assert.deepEqual(await probeImageSize(new Blob([j])), { width: 400, height: 300 });
  for (const o of [1, 2, 3, 4]) assert.deepEqual(await probeImageSize(new Blob([withExifOrientation(j, o)])), { width: 400, height: 300 }, `o=${o}`);
  for (const o of [5, 6, 7, 8]) assert.deepEqual(await probeImageSize(new Blob([withExifOrientation(j, o)])), { width: 300, height: 400 }, `o=${o}`);
});

test("probeImageSize: garbage and truncated input give null", async () => {
  assert.equal(await probeImageSize(new Blob([Buffer.from("not an image at all, just text")])), null);
  assert.equal(await probeImageSize(new Blob([])), null);
  assert.equal(await probeImageSize(new Blob([Buffer.from([0xff, 0xd8, 0xff])])), null);
  assert.equal(await probeImageSize(new Blob([headerOnlyPNG(1, 1).subarray(0, 20)])), null);
});
