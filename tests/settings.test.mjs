import { test } from "node:test";
import assert from "node:assert/strict";
import { SETTING_KEYS, snapshot, cacheKey, sameSettings, describeDiff } from "../web/settings.js";

const a = { stock: "A_trix400", eref: 0.65, stops: 0, steps: 8, gain: 1.15, seed: 1, umpp: 5.9, agit: 0 };
const labels = {
  stock: "film", eref: "exposure reference", stops: "exposure shift", steps: "quality", gain: "grain strength",
  seed: "seed", umpp: "pixel size", agit: "agitation",
  A_trix400: "400 ISO traditional", B_trix400v2: "400 ISO traditional v2",
};

test("SETTING_KEYS is the render inputs, in order", () => {
  assert.deepEqual(SETTING_KEYS, ["stock", "eref", "stops", "steps", "gain", "seed", "umpp", "agit"]);
});

test("snapshot has exactly SETTING_KEYS, stock = id, umpp/agit null when unset", () => {
  const state = { stock: { id: "A_trix400", label: "x" }, eref: 0.65, stops: 0, steps: 8, gain: 1.15, seed: 1,
    umpp: 5.9, agit: 0, region: [0, 64, 0, 64], bitmap: {}, zoom: 2 };
  const s = snapshot(state);
  assert.deepEqual(Object.keys(s), SETTING_KEYS);
  assert.deepEqual(s, a);
  const early = snapshot({ stock: null, eref: 1, stops: 0, steps: 8, gain: 1, seed: 1, umpp: null, agit: null });
  assert.equal(early.stock, null);
  assert.equal(early.umpp, null);
  assert.equal(early.agit, null);
  const missing = snapshot({ eref: 1, stops: 0, steps: 8, gain: 1, seed: 1 });
  assert.equal(missing.umpp, null);       // undefined and null are the same "unset"
  assert.equal(missing.stock, null);
});

test("cacheKey differs when any single field differs (every setting, region, imageKey)", () => {
  const region = [0, 64, 0, 64];
  const base = cacheKey(1, region, a);
  assert.equal(cacheKey(1, region.slice(), { ...a }), base, "stable for equal inputs");
  const alt = { stock: "B_trix400v2", eref: 0.66, stops: 0.1, steps: 9, gain: 1.16, seed: 2, umpp: 6, agit: 0.01 };
  for (const k of SETTING_KEYS) assert.notEqual(cacheKey(1, region, { ...a, [k]: alt[k] }), base, k);
  for (const k of ["umpp", "agit"]) assert.notEqual(cacheKey(1, region, { ...a, [k]: null }), base, `${k} null`);
  for (let i = 0; i < 4; i++) {
    const r = region.slice(); r[i] += 64;
    assert.notEqual(cacheKey(1, r, a), base, `region[${i}]`);
  }
  assert.notEqual(cacheKey(2, region, a), base, "imageKey");
  // null and undefined are the same unset value; key order of the settings object does not matter
  assert.equal(cacheKey(1, region, { ...a, umpp: undefined }), cacheKey(1, region, { ...a, umpp: null }));
  const reordered = Object.fromEntries(Object.entries(a).reverse());
  assert.equal(cacheKey(1, region, reordered), base);
  // extra fields (stockLabel, region copies...) are not part of the key
  assert.equal(cacheKey(1, region, { ...a, stockLabel: "x", regionArr: [9] }), base);
});

test("sameSettings compares exactly the SETTING_KEYS", () => {
  assert.equal(sameSettings(a, { ...a }), true);
  assert.equal(sameSettings(a, { ...a, stockLabel: "other", region: [1] }), true);
  for (const k of SETTING_KEYS) assert.equal(sameSettings(a, { ...a, [k]: k === "stock" ? "B" : 99 }), false, k);
  assert.equal(sameSettings({ ...a, umpp: null }, { ...a, umpp: undefined }), true);
  assert.equal(sameSettings(a, null), false);
  assert.equal(sameSettings(null, a), false);
});

test("describeDiff: one field", () => {
  assert.equal(describeDiff({ ...a, gain: 1.15 }, { ...a, gain: 1.3 }, labels), "grain strength 1.15 (now 1.3)");
});

test("describeDiff: two fields, comma-joined in SETTING_KEYS order", () => {
  // given in reverse order of change, reported in key order: eref before gain
  assert.equal(
    describeDiff({ ...a, gain: 1.15, eref: 0.65 }, { ...a, gain: 1.3, eref: 0.7 }, labels),
    "exposure reference 0.65 (now 0.7), grain strength 1.15 (now 1.3)",
  );
});

test("describeDiff: stock uses the stock label; same settings give an empty string", () => {
  assert.equal(describeDiff(a, { ...a, stock: "B_trix400v2" }, labels), "film 400 ISO traditional (now 400 ISO traditional v2)");
  assert.equal(describeDiff(a, { ...a }, labels), "");
  // unknown labels fall back to the key / id rather than "undefined"
  assert.equal(describeDiff(a, { ...a, stock: "Z", seed: 5 }, {}), "stock A_trix400 (now Z), seed 1 (now 5)");
});
