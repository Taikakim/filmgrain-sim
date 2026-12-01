// Pure export planning (web/exportplan.js): band layout, Stage A pixel count,
// time estimate, reflect extension to the 64-grid.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BAND, BLOCK, K, DEFAULT_RATES, exportPlan, estimateMs, reflectExtend,
} from "../web/exportplan.js";
import { MARGIN } from "../web/pipeline.js";

test("constants match the global constraints", () => {
  assert.equal(BAND, 512);
  assert.equal(BLOCK, 1024);
  assert.equal(K, 8);
  assert.equal(MARGIN, 128);
  assert.deepEqual(DEFAULT_RATES, { usPerStageAPx: 6.5, msPerTileStep: 2.3 });
});

test("exportPlan(2592, 1944): 64-grid, 4 bands, 41 x 31 tiles", () => {
  const p = exportPlan(2592, 1944);
  assert.equal(p.W64, 2624);
  assert.equal(p.H64, 1984);
  assert.deepEqual(p.bands, [
    { y0: 0, y1: 512 }, { y0: 512, y1: 1024 }, { y0: 1024, y1: 1536 }, { y0: 1536, y1: 1984 },
  ]);
  assert.equal(p.tiles, 41 * 31);
  assert.equal(p.tiles, 1271);
});

test("exportPlan(200, 130): one band", () => {
  const p = exportPlan(200, 130);
  assert.equal(p.W64, 256);
  assert.equal(p.H64, 192);
  assert.deepEqual(p.bands, [{ y0: 0, y1: 192 }]);
  assert.equal(p.tiles, 4 * 3);
  // one Stage A block covering the whole extended image
  assert.equal(p.stageAPixels, 256 * 192);
});

test("exportPlan(2592, 1944).stageAPixels: margin overhead 1.5x..2.2x, exact hand count", () => {
  const p = exportPlan(2592, 1944);
  const ratio = p.stageAPixels / (2624 * 1984);
  assert.ok(ratio >= 1.5 && ratio <= 2.2, `ratio ${ratio}`);
  // Feature rows per band [y0-8, y1) +- 128, clipped to [0, 1984):
  //   [0,640) 640, [376,1152) 776, [888,1664) 776, [1400,1984) 584 -> 2776
  // Block columns [0,1024) [1024,2048) [2048,2624) +- 128, clipped to [0, 2624):
  //   1152 + 1280 + 704 = 3136
  assert.equal(p.stageAPixels, 2776 * 3136);
});

test("estimateMs(6000 x 4000, 8 steps, DEFAULT_RATES) is 5..8 min", () => {
  const p = exportPlan(6000, 4000);
  assert.equal(p.tiles, 94 * 63);
  const ms = estimateMs(p, 8, DEFAULT_RATES);
  assert.ok(ms >= 5 * 60e3 && ms <= 8 * 60e3, `estimate ${(ms / 60e3).toFixed(2)} min`);
  // = Stage A pixels * us/px + tiles * steps * ms/tile-step
  assert.equal(ms, (p.stageAPixels * 6.5) / 1000 + p.tiles * 8 * 2.3);
});

test("exportPlan rejects bad sizes and a band that is not a multiple of 64", () => {
  assert.throws(() => exportPlan(0, 100));
  assert.throws(() => exportPlan(100.5, 100));
  assert.throws(() => exportPlan(100, 100, { band: 100 }));
});

test("reflectExtend 3 x 2 -> 5 x 4 (mirror without repeating the edge; numpy 'reflect')", () => {
  const E = Float32Array.from([0, 1, 2, 3, 4, 5]);
  const want = Float32Array.from([
    0, 1, 2, 1, 0,
    3, 4, 5, 4, 3,
    0, 1, 2, 1, 0,
    3, 4, 5, 4, 3,
  ]);
  assert.deepEqual(reflectExtend(E, 3, 2, 5, 4), want);
});

test("reflectExtend: identity when no extension; input untouched; single row/column", () => {
  const E = Float32Array.from({ length: 12 }, (_, i) => i);
  const out = reflectExtend(E, 4, 3, 4, 3);
  assert.deepEqual(out, E);
  assert.notEqual(out, E);
  assert.deepEqual(reflectExtend(Float32Array.from([7]), 1, 1, 3, 2), Float32Array.from([7, 7, 7, 7, 7, 7]));
  assert.throws(() => reflectExtend(E, 4, 3, 3, 3));
  assert.throws(() => reflectExtend(E, 4, 4, 4, 4));
});
