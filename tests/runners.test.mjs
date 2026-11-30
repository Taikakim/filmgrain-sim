// makeRunners lifecycle with a stub `ort` (no ONNX, no browser).
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeRunners } from "../web/runners.js";

function stubOrt({ failOn } = {}) {
  const sessions = [];
  let n = 0;
  const ort = {
    Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } },
    InferenceSession: {
      async create(bytes) {
        const idx = n++;
        if (failOn === idx) throw new Error(`create ${idx} failed`);
        const s = { idx, released: 0, async release() { this.released++; } };
        sessions.push(s);
        return s;
      },
    },
  };
  return { ort, sessions };
}
const loadBytes = async () => new Uint8Array(4);

test("release() releases both sessions", async () => {
  const { ort, sessions } = stubOrt();
  const r = await makeRunners(ort, "models", "X", { loadBytes });
  assert.equal(sessions.length, 2);
  assert.equal(typeof r.release, "function");
  await r.release();
  assert.deepEqual(sessions.map((s) => s.released), [1, 1]);
});

test("release() resolves even if one session release rejects, and still releases the other", async () => {
  const { ort, sessions } = stubOrt();
  const r = await makeRunners(ort, "models", "X", { loadBytes });
  sessions[0].release = async () => { throw new Error("boom"); };
  await assert.rejects(r.release(), /boom/);
  assert.equal(sessions[1].released, 1);
});

test("second create failing releases the first session and rethrows", async () => {
  const { ort, sessions } = stubOrt({ failOn: 1 });
  await assert.rejects(makeRunners(ort, "models", "X", { loadBytes }), /create 1 failed/);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].released, 1);
});

test("first create failing after second succeeded releases the second session", async () => {
  const { ort, sessions } = stubOrt({ failOn: 0 });
  await assert.rejects(makeRunners(ort, "models", "X", { loadBytes }), /create 0 failed/);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].released, 1);
});
