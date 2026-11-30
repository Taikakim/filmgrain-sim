// onnxruntime glue: loads one stock's two graphs and exposes plain-array
// runners. Works with onnxruntime-node and onnxruntime-web (the `ort` module is
// injected). No Node-only APIs: runs in a Web Worker.

const defaultLoadBytes = async (url) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`failed to load ${url}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
};

/**
 * @typedef {object} Runners
 * @property {(img: Float32Array, h: number, w: number, log10Eref: number,
 *   cond: Float32Array) => Promise<{ctx: Float32Array, mu: Float32Array}>} stageA
 * @property {(xt: Float32Array, ctxm: Float32Array, t: Float32Array,
 *   c: Float32Array, B: number) => Promise<Float32Array>} dit
 * @property {() => Promise<void>} release releases both ORT sessions; the
 *   runners must not be used afterwards. Rejects (after attempting both) if a
 *   session fails to release.
 */

/**
 * @param {*} ort onnxruntime-node or onnxruntime-web module
 * @param {string} base models directory URL/path (e.g. "models")
 * @param {string} stockId e.g. "A_trix400"
 * @param {{loadBytes?: (url: string) => Promise<Uint8Array>, sessionOptions?: object}} [opts]
 * @returns {Promise<Runners>}
 */
export async function makeRunners(ort, base, stockId, opts = {}) {
  const loadBytes = opts.loadBytes ?? defaultLoadBytes;
  const root = `${base.replace(/\/$/, "")}/${stockId}`;
  const create = async (name) => {
    const url = `${root}/${name}`;
    const bytes = await loadBytes(url);
    return ort.InferenceSession.create(bytes, { ...opts.sessionOptions });
  };
  // allSettled, not all: if one create fails the other must still be awaited
  // and released, otherwise its session leaks.
  const settled = await Promise.allSettled([create("stage_a_mean.onnx"), create("dit.onnx")]);
  const failed = settled.find((r) => r.status === "rejected");
  if (failed) {
    await Promise.allSettled(settled.filter((r) => r.status === "fulfilled").map((r) => r.value.release()));
    throw failed.reason;
  }
  const [sa, dit] = settled.map((r) => r.value);

  // Copy an output into a fresh Float32Array and release ORT's memory.
  const take = (t) => {
    const out = new Float32Array(t.data);
    t.dispose?.();
    return out;
  };

  return {
    async stageA(img, h, w, log10Eref, cond) {
      const r = await sa.run({
        img: new ort.Tensor("float32", img, [1, 1, h, w]),
        log10_eref: new ort.Tensor("float32", Float32Array.of(log10Eref), [1]),
        cond: new ort.Tensor("float32", cond, [1, cond.length]),
      });
      return { ctx: take(r.ctx), mu: take(r.mu) };
    },
    async dit(xt, ctxm, t, c, B) {
      const r = await dit.run({
        xt: new ort.Tensor("float32", xt, [B, 1, 72, 72]),
        ctx: new ort.Tensor("float32", ctxm, [B, 9, 72, 72]),
        t: new ort.Tensor("float32", t, [B]),
        c: new ort.Tensor("float32", c, [B, c.length / B]),
      });
      return take(r.v);
    },
    async release() {
      const res = await Promise.allSettled([sa.release(), dit.release()]);
      const bad = res.find((r) => r.status === "rejected");
      if (bad) throw bad.reason;
    },
  };
}
