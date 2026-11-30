// Render worker: onnxruntime-web (WASM, single thread) + the region pipeline.
// MODULE worker, started by startWorker() in web/app.js through a blob: module bootstrap
// (so it inherits the page CSP), not by new Worker(new URL(...)).
// No Node-only APIs; every URL is derived from import.meta.url (static hosting,
// no COOP/COEP, nothing fetched from outside the page's own origin).
//
// Protocol
//   main -> worker
//     {type: "load", stockId}
//     {type: "render", id, imageId, exposure?: Float32Array, w, h,
//        region: [y0, y1, x0, x1], eref, steps, gain, temp?, seed, overrides?}
//         `exposure` is the image to render (the UI sends the region +/- MARGIN
//         crop), row-major, ALREADY scaled by stops.
//         The worker keeps the latest exposure keyed by `imageId`: the first
//         render of an imageId must carry `exposure`, later ones may omit it.
//         An unknown imageId without `exposure` -> `error`.
//     {type: "cancel", id}
//   worker -> main
//     {type: "ready", stockId}                       after `load`
//     {type: "progress", id, done, total}            per DiT call
//     {type: "done", id, D: Float32Array, h, w, ms}  D is TRANSFERRED (detached
//                                                    on the worker side)
//     {type: "error", id, message}                   id is null when no render id applies:
//                                                    a failed `load` (message starts
//                                                    "load failed:"), an unknown message
//                                                    type without id, or the queue's
//                                                    last-resort catch (a bug)
//     {type: "cancelled", id}
//
// Semantics
//   - Work is strictly serialized (load and render share one queue). A new
//     `render`, a `load` or a `cancel` aborts the running render through its
//     AbortController; the aborted render posts exactly ONE `cancelled` (its
//     own id) and never a `done`, even if it finished in the same tick. The next
//     job starts only after the aborted one has settled. `cancel` for an id that
//     is not (or no longer) pending is ignored. A render queued behind a running
//     one that is superseded before it starts also yields `cancelled`.
//   - `load` releases the previous stock's ORT sessions before creating the new
//     ones, then posts `ready`. A failed `load` leaves no stock loaded.
//   - `render` before any (successful) `load` -> `error` (no implicit default
//     stock).
//   - An error in one job never kills the worker.
//   - Noise = makeGaussian(seed); features come from models/stocks.json and the
//     stock is the stocks.json entry matching the loaded stockId.
import * as ort from "./vendor/ort/ort.wasm.min.mjs";
import { makeRunners } from "./runners.js";
import { renderRegion } from "./pipeline.js";
import { makeGaussian } from "./rng.js";

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false; // we already are in a worker
ort.env.wasm.wasmPaths = new URL("./vendor/ort/", import.meta.url).href;

const MODELS = new URL("./models/", import.meta.url).href;

let stocksJson = null;        // {features, stocks}, fetched once
let loaded = null;            // {stockId, stock, runners} | null
let image = null;             // {imageId, exposure} | null (latest only)
const pending = new Map();    // id -> AbortController, for unsettled renders
let tail = Promise.resolve(); // serialization queue

// ORT-web's WASM run executes on this thread, so between two DiT calls the only
// awaits are microtasks and incoming `render`/`cancel` messages (macrotasks)
// would starve until the whole render ends. Yield a macrotask before each ORT
// call. MessageChannel, not setTimeout(0): nested timers are clamped to >= 4 ms.
const yieldCh = new MessageChannel();
const yieldToEventLoop = () => new Promise((resolve) => {
  yieldCh.port1.onmessage = () => resolve();
  yieldCh.port2.postMessage(0);
});
const yielding = (r) => ({
  stageA: async (...a) => { await yieldToEventLoop(); return r.stageA(...a); },
  dit: async (...a) => { await yieldToEventLoop(); return r.dit(...a); },
});

const post = (m, transfer) => self.postMessage(m, transfer ?? []);
const msgOf = (e) => (e && e.message) || String(e);

async function getStocks() {
  if (!stocksJson) {
    const r = await fetch(new URL("stocks.json", MODELS));
    if (!r.ok) throw new Error(`failed to load stocks.json: HTTP ${r.status}`);
    stocksJson = await r.json();
  }
  return stocksJson;
}

async function doLoad({ stockId }) {
  try {
    if (loaded) {
      const old = loaded;
      loaded = null;
      await old.runners.release();
    }
    const sj = await getStocks();
    const stock = sj.stocks.find((s) => s.id === stockId);
    if (!stock) throw new Error(`unknown stock "${stockId}"`);
    const runners = await makeRunners(ort, MODELS, stockId, {
      sessionOptions: { executionProviders: ["wasm"] },
    });
    loaded = { stockId, stock, runners, io: yielding(runners) };
    post({ type: "ready", stockId });
  } catch (e) {
    post({ type: "error", id: null, message: `load failed: ${msgOf(e)}` });
  }
}

async function doRender(msg, ac) {
  const { id } = msg;
  const settle = () => { if (pending.get(id) === ac) pending.delete(id); };
  if (ac.signal.aborted) { settle(); post({ type: "cancelled", id }); return; }
  try {
    if (!loaded) throw new Error("no stock loaded: send {type: 'load', stockId} first");
    const exposure = msg.exposure ?? (image?.imageId === msg.imageId ? image.exposure : null);
    if (!exposure) throw new Error(`unknown imageId "${msg.imageId}" and no exposure supplied`);
    const sj = await getStocks();
    const g = makeGaussian(msg.seed);
    const t0 = performance.now();
    const { D, h, w } = await renderRegion({
      exposure, w: msg.w, h: msg.h, region: msg.region, stock: loaded.stock,
      features: sj.features, eref: msg.eref, steps: msg.steps, gain: msg.gain, temp: msg.temp,
      overrides: msg.overrides, runners: loaded.io,
      noise: (n) => Float32Array.from({ length: n }, g),
      signal: ac.signal,
      onProgress: (done, total) => { if (!ac.signal.aborted) post({ type: "progress", id, done, total }); },
    });
    const ms = performance.now() - t0;
    settle();
    // Finished in the same tick as an abort: the render is stale, never post done.
    if (ac.signal.aborted) post({ type: "cancelled", id });
    else post({ type: "done", id, D, h, w, ms }, [D.buffer]);
  } catch (e) {
    settle();
    if (ac.signal.aborted) post({ type: "cancelled", id });
    else post({ type: "error", id, message: msgOf(e) });
  }
}

// Last-resort catch: jobs handle their own errors (doLoad/doRender never reject),
// so reaching it means a bug; it is reported as {type: "error", id: null}.
const enqueue = (job) => { tail = tail.then(job).catch((e) => post({ type: "error", id: null, message: msgOf(e) })); };
const abortAll = () => { for (const ac of pending.values()) ac.abort(); };

self.onmessage = (ev) => {
  const msg = ev.data;
  switch (msg?.type) {
    case "load":
      abortAll(); // runners are about to be released
      enqueue(() => doLoad(msg));
      break;
    case "render": {
      abortAll();
      if (msg.exposure) image = { imageId: msg.imageId, exposure: msg.exposure };
      const ac = new AbortController();
      pending.set(msg.id, ac);
      enqueue(() => doRender(msg, ac));
      break;
    }
    case "cancel":
      pending.get(msg.id)?.abort();
      break;
    default:
      post({ type: "error", id: msg?.id ?? null, message: `unknown message type "${msg?.type}"` });
  }
};
