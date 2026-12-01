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
//     {type: "export", id, stockId, exposure: Float32Array, w, h, eref, steps, gain,
//        temp?, seed, overrides?}
//         Whole-photo export. `stockId` must be the loaded stock when the job
//         starts, otherwise `error` with the export's id (nothing is rendered).
//         `exposure` is the WHOLE photo (w·h, row-major,
//         ALREADY scaled by stops); transfer it. It is used for this export only:
//         it does NOT touch the preview `imageId` cache. The photo is
//         reflect-extended to the 64-grid, processed in bands of 512 rows
//         (web/export.js) and cropped back to w x h; the worker drops its
//         reference to the unextended photo once the extended copy exists.
//     {type: "cancel", id}                           cancels a render or an export
//   worker -> main
//     {type: "ready", stockId}                       after `load`
//     {type: "progress", id, done, total}            per DiT call
//     {type: "done", id, D: Float32Array, h, w, ms, timing}
//                                                    D is TRANSFERRED (detached
//                                                    on the worker side);
//                                                    timing = {msStageA, msDit,
//                                                    pxStageA, tileSteps}: Stage A
//                                                    crop pixels, tiles x steps and
//                                                    the ms each took (rates for the
//                                                    export estimate)
//     {type: "export-band", id, y0, rows, D: Float32Array}
//                                                    export result rows [y0, y0+rows),
//                                                    D = rows·w, row-major, TRANSFERRED;
//                                                    bands arrive in order and cover
//                                                    rows 0..h exactly once
//     {type: "export-progress", id, done, total}     after every Stage A block and DiT
//                                                    call; units of about 1 ms at the
//                                                    typical rates (DEFAULT_RATES), use
//                                                    the ratio only; ends at done === total
//     {type: "export-done", id, ms}                  after the last export-band
//     {type: "error", id, message}                   id is null when no render/export id applies:
//                                                    a failed `load` (message starts
//                                                    "load failed:"), an unknown message
//                                                    type without id, or the queue's
//                                                    last-resort catch (a bug)
//     {type: "cancelled", id}
//
// Semantics
//   - Work is strictly serialized (load, render and export share one queue).
//     A new `render`, `export` or `load`, or a `cancel` for its id, aborts the
//     running render or export through its AbortController; the aborted job
//     posts exactly ONE `cancelled` (its own id) and never a `done` /
//     `export-done`, even if it finished in the same tick (an export may have
//     posted some `export-band`s before; none follow the abort). The next job
//     starts only after the aborted one has settled. `cancel` for an id that is
//     not (or no longer) pending is ignored. A render or export queued behind a
//     running one that is superseded before it starts also yields `cancelled`.
//   - Previews queued behind an export wait for it (minutes for a large photo):
//     the page keeps its controls disabled while exporting.
//   - `load` releases the previous stock's ORT sessions before creating the new
//     ones, then posts `ready`. A failed `load` leaves no stock loaded.
//   - `render` before any (successful) `load` -> `error` (no implicit default
//     stock).
//   - An error in one job never kills the worker.
//   - Noise = makeGaussian(seed) (an export continues one stream across its
//     bands in band order); features come from models/stocks.json and the
//     stock is the stocks.json entry matching the loaded stockId.
import * as ort from "./vendor/ort/ort.wasm.min.mjs";
import { makeRunners } from "./runners.js";
import { renderRegion } from "./pipeline.js";
import { exportImage } from "./export.js";
import { makeGaussian } from "./rng.js";

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false; // we already are in a worker
ort.env.wasm.wasmPaths = new URL("./vendor/ort/", import.meta.url).href;

const MODELS = new URL("./models/", import.meta.url).href;

let stocksJson = null;        // {features, stocks}, fetched once
let loaded = null;            // {stockId, stock, runners} | null
let image = null;             // {imageId, exposure} | null (latest only)
const pending = new Map();    // id -> AbortController, for unsettled renders/exports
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
    const { D, h, w, timing } = await renderRegion({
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
    else post({ type: "done", id, D, h, w, ms, timing }, [D.buffer]);
  } catch (e) {
    settle();
    if (ac.signal.aborted) post({ type: "cancelled", id });
    else post({ type: "error", id, message: msgOf(e) });
  }
}

async function doExport(msg, ac) {
  const { id } = msg;
  const settle = () => { if (pending.get(id) === ac) pending.delete(id); };
  if (ac.signal.aborted) { settle(); post({ type: "cancelled", id }); return; }
  try {
    if (!loaded) throw new Error("no stock loaded: send {type: 'load', stockId} first");
    if (!msg.exposure) throw new Error("export needs the photo's exposure");
    if (msg.stockId !== loaded.stockId) {
      throw new Error(`export is for stock "${msg.stockId}" but "${loaded.stockId}" is loaded`);
    }
    const sj = await getStocks();
    const g = makeGaussian(msg.seed);
    const t0 = performance.now();
    // exportImage takes the exposure over (and clears opts.exposure); msg lets go of it
    // too, so once the reflect-extended copy exists the photo is held only once.
    const opts = {
      exposure: msg.exposure, w: msg.w, h: msg.h, stock: loaded.stock, features: sj.features,
      eref: msg.eref, steps: msg.steps, gain: msg.gain, temp: msg.temp, overrides: msg.overrides,
      runners: loaded.io,
      noise: (n) => Float32Array.from({ length: n }, g),
      signal: ac.signal,
      onProgress: (done, total) => { if (!ac.signal.aborted) post({ type: "export-progress", id, done, total }); },
      onBand: ({ y0, rows, D }) => {
        if (!ac.signal.aborted) post({ type: "export-band", id, y0, rows, D }, [D.buffer]);
      },
    };
    msg.exposure = null;
    await exportImage(opts);
    const ms = performance.now() - t0;
    settle();
    if (ac.signal.aborted) post({ type: "cancelled", id });
    else post({ type: "export-done", id, ms });
  } catch (e) {
    settle();
    if (ac.signal.aborted) post({ type: "cancelled", id });
    else post({ type: "error", id, message: msgOf(e) });
  }
}

// Last-resort catch: jobs handle their own errors (doLoad/doRender/doExport never reject),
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
    case "export": {
      abortAll();
      // The exposure lives in `msg` for this job only; `image` is left alone.
      const ac = new AbortController();
      pending.set(msg.id, ac);
      enqueue(() => doExport(msg, ac));
      break;
    }
    case "cancel":
      pending.get(msg.id)?.abort();
      break;
    default:
      post({ type: "error", id: msg?.id ?? null, message: `unknown message type "${msg?.type}"` });
  }
};
