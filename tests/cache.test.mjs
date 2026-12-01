import { test } from "node:test";
import assert from "node:assert/strict";
import { createCache } from "../web/cache.js";

test("get refreshes an entry: the least recently used one is evicted first", () => {
  const c = createCache(100);
  c.set("a", "A", 40);
  c.set("b", "B", 40);
  assert.equal(c.get("a"), "A");          // a is now newer than b
  c.set("c", "C", 40);                    // 120 > 100: evict the oldest (b)
  assert.equal(c.get("b"), undefined);
  assert.equal(c.get("a"), "A");
  assert.equal(c.get("c"), "C");
  assert.equal(c.size, 2);
  assert.equal(c.bytes, 80);
});

test("byte eviction: 3 x 40 B into 100 B keeps the last two", () => {
  const c = createCache(100);
  c.set("1", 1, 40); c.set("2", 2, 40); c.set("3", 3, 40);
  assert.equal(c.get("1"), undefined);
  assert.equal(c.get("2"), 2);
  assert.equal(c.get("3"), 3);
  assert.equal(c.bytes, 80);
  assert.equal(c.size, 2);
});

test("an entry larger than the budget is not stored and evicts nothing", () => {
  const c = createCache(100);
  c.set("a", "A", 40);
  c.set("big", "X", 101);
  assert.equal(c.get("big"), undefined);
  assert.equal(c.get("a"), "A");
  assert.equal(c.bytes, 40);
  assert.equal(c.size, 1);
  c.set("exact", "E", 100);                // exactly the budget fits (alone)
  assert.equal(c.get("exact"), "E");
  assert.equal(c.get("a"), undefined);
  assert.equal(c.bytes, 100);
});

test("re-setting a key replaces it and its byte count", () => {
  const c = createCache(100);
  c.set("a", "A1", 40);
  c.set("a", "A2", 10);
  assert.equal(c.get("a"), "A2");
  assert.equal(c.bytes, 10);
  assert.equal(c.size, 1);
  c.set("a", "A3", 200);                   // oversize replacement: the old entry goes too (never stale)
  assert.equal(c.get("a"), undefined);
  assert.equal(c.bytes, 0);
});

test("delete and clear", () => {
  const c = createCache(100);
  c.set("a", "A", 30); c.set("b", "B", 30);
  c.delete("a");
  assert.equal(c.get("a"), undefined);
  assert.equal(c.bytes, 30);
  c.delete("nope");
  assert.equal(c.bytes, 30);
  c.clear();
  assert.equal(c.get("b"), undefined);
  assert.equal(c.bytes, 0);
  assert.equal(c.size, 0);
});
