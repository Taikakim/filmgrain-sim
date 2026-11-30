import { test } from "node:test";
import assert from "node:assert/strict";
import { makeGaussian } from "../web/rng.js";

const take = (g, n) => Array.from({ length: n }, () => g());

test("same seed gives an identical sequence", () => {
  assert.deepEqual(take(makeGaussian(7), 1000), take(makeGaussian(7), 1000));
});

test("different seeds differ", () => {
  assert.notDeepEqual(take(makeGaussian(7), 100), take(makeGaussian(8), 100));
});

test("N(0,1) moments over 1e5 draws", () => {
  const xs = take(makeGaussian(12345), 1e5);
  assert.ok(xs.every(Number.isFinite));
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
  assert.ok(Math.abs(mean) < 0.01, `mean ${mean}`);
  assert.ok(Math.abs(sd - 1) < 0.01, `sd ${sd}`);
});
