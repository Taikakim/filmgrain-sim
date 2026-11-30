import { test } from "node:test";
import assert from "node:assert/strict";
import { readJSON, readModelJSON } from "./helpers.mjs";
import { encodeCond } from "../web/cond.js";

const stocks = readModelJSON("stocks.json");
const A = stocks.stocks.find((s) => s.id === "A_trix400");
const ref = readJSON("cond.json");

test("encodeCond matches the Python vector for A_trix400", () => {
  const v = encodeCond(A.knobs, stocks.features, { EREF: 0.65 });
  assert.ok(v instanceof Float32Array);
  assert.equal(v.length, 64);
  assert.equal(ref.vector.length, 64);
  for (let i = 0; i < 64; i++) {
    assert.ok(Math.abs(v[i] - ref.vector[i]) <= 1e-6, `elem ${i}: ${v[i]} vs ${ref.vector[i]}`);
  }
});

test("encodeCond throws naming the missing knob", () => {
  const knobs = { ...A.knobs };
  delete knobs.P_FOG;
  assert.throws(() => encodeCond(knobs, stocks.features), /P_FOG/);
});

test("a missing knob supplied by overrides is accepted", () => {
  const knobs = { ...A.knobs };
  delete knobs.EREF;
  const v = encodeCond(knobs, stocks.features, { EREF: 0.65 });
  const w = encodeCond(A.knobs, stocks.features, { EREF: 0.65 });
  assert.deepEqual(Array.from(v), Array.from(w));
});

test("overrides take effect: EREF changes element 0 only", () => {
  const a = encodeCond(A.knobs, stocks.features, { EREF: 0.65 });
  const b = encodeCond(A.knobs, stocks.features, { EREF: 1.3 });
  assert.notEqual(a[0], b[0]);
  for (let i = 1; i < 64; i++) assert.equal(a[i], b[i], `elem ${i}`);
  // does not mutate the caller's knobs
  assert.equal(A.knobs.EREF, 0.65);
});
