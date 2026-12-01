// formatDuration: the rounded, plain-English times of the export estimate and status.
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatDuration } from "../web/duration.js";

test("formatDuration rounds sensibly at every scale", () => {
  const cases = [
    [0, "1 s"], [400, "1 s"], [3_400, "3 s"], [9_400, "9 s"],
    [12_000, "10 s"], [38_000, "40 s"], [41_000, "40 s"], [58_000, "1 min"],
    [60_000, "1 min"], [151_000, "2 min 30 s"], [419_000, "7 min"], [597_000, "10 min"],
    [17 * 60_000 + 20_000, "17 min"], [89 * 60_000, "89 min"],
    [92 * 60_000, "1 h 30 min"], [121 * 60_000, "2 h"], [200 * 60_000, "3 h 20 min"],
  ];
  for (const [ms, want] of cases) assert.equal(formatDuration(ms), want, `${ms} ms`);
});

test("formatDuration treats negative and non-finite input as the shortest time", () => {
  assert.equal(formatDuration(-5), "1 s");
  assert.equal(formatDuration(NaN), "1 s");
});
