import { test } from "node:test";
import assert from "node:assert/strict";
import { readF32, readU8, readModelJSON } from "./helpers.mjs";
import { applyCurve } from "../web/curve.js";

const stocks = readModelJSON("stocks.json");
const A = stocks.stocks.find((s) => s.id === "A_trix400");
const { lut } = readModelJSON("curve.json");

test("applyCurve equals Python to_positive_curve exactly", () => {
  const D = readF32("expected_D.bin");
  const want = readU8("expected_u8.bin");
  assert.equal(D.length, 192 * 192);
  assert.equal(want.length, 192 * 192);
  const got = applyCurve(D, lut, A.dmin, A.dmax);
  assert.ok(got instanceof Uint8ClampedArray);
  assert.equal(got.length, want.length);
  let diff = 0;
  for (let i = 0; i < want.length; i++) if (got[i] !== want[i]) diff++;
  assert.equal(diff, 0, `${diff} differing pixels`);
});

test("applyCurve clamps below dmin and above dmax", () => {
  const D = new Float32Array([-5, A.dmin - 1, A.dmax + 1, 99]);
  const out = applyCurve(D, lut, A.dmin, A.dmax);
  assert.equal(out[0], Math.trunc(lut[0] * 255));
  assert.equal(out[1], Math.trunc(lut[0] * 255));
  assert.equal(out[2], Math.trunc(lut[lut.length - 1] * 255));
  assert.equal(out[3], Math.trunc(lut[lut.length - 1] * 255));
});
