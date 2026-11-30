// Grain Preview: UI wiring and state. Main thread; the model runs in worker.js.
// The main thread never builds a full-image exposure: each render crops the
// region +/- MARGIN from the decoded ImageBitmap (imageio.cropExposure) and
// sends only that crop to the worker as "the image".
import { applyCurve } from "./curve.js";
import * as io from "./imageio.js";
import { createRegionPicker, centredRegion } from "./regionpicker.js";

const $ = (s) => document.querySelector(s);
const APP = "grain-preview", VERSION = "0.1.0";
const DEBOUNCE_MS = 150;

const els = {
  app: $("#app"), notice: $("#notice"), status: $("#status"), progress: $("#progress"),
  fileInput: $("#file-input"), sample: $("#sample-btn"),
  empty: $("#empty"), photo: $("#photo-section"), result: $("#result-section"),
  picker: $("#picker"), pickerCanvas: $("#picker-canvas"), box: $("#region-box"),
  readout: $("#scale-readout"), resample: $("#resample-36"), native: $("#native-tile"),
  orig: $("#orig-canvas"), film: $("#film-canvas"), hold: $("#film-hold-canvas"),
  filmPanel: $("#film-panel"), caption: $("#film-caption"), origCaption: $("#orig-caption"),
  holdBtn: $("#hold-compare"), save: $("#save-png"), copy: $("#copy-settings"), json: $("#settings-json"),
  stock: $("#stock"), prompt: $("#downscale-prompt"), promptText: $("#downscale-text"),
};

const state = {
  stocks: [], features: [], lut: null, stock: null,
  model: "loading",                // loading | ready | error
  bitmap: null, imageKey: 0, region: null,
  openSeq: 0,                      // bumped by every open/downscale/resample/cancel: a late result of an older one is dropped
  eref: 1, stops: 0, steps: 8, gain: 1, seed: 1, umpp: null, agit: null,
  zoom: 1,
  renderSeq: 0, activeId: null, inflight: null, wantRender: false, timer: null,
  meta: null,                      // {id, snap} of the render in flight
  pending: null, pendingSize: null,  // downscale prompt: {file} | {bitmap}
};

let worker = null;
let spaceHeld = false;   // a page-level Space hold is active

// ---------- messages ----------
function notify(text) { els.notice.textContent = text; els.notice.hidden = false; }
function clearNotice() { els.notice.hidden = true; els.notice.textContent = ""; }
function say(text) { els.status.textContent = text; }

// ---------- numeric controls: a range and a number box kept in sync ----------
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const CONTROLS = {
  stops: { lo: -3, hi: 3, dec: 1 },
  eref: { lo: 0.1, hi: 4, dec: 2 },
  steps: { lo: 2, hi: 64, dec: 0 },
  gain: { lo: 0, hi: 3, dec: 2 },
  umpp: { lo: 1, hi: 40, dec: 1 },
  agit: { lo: 0, hi: 1, dec: 2 },
};
const round = (v, dec) => Math.round(v * 10 ** dec) / 10 ** dec;
const sanitize = (key, v) => {
  const c = CONTROLS[key];
  return Number.isFinite(v) ? round(clamp(v, c.lo, c.hi), c.dec) : null;
};
function writeControl(key) {
  const v = state[key];
  $(`#${key}`).value = v; $(`#${key}-num`).value = v;
}
function bindControl(key) {
  const range = $(`#${key}`), num = $(`#${key}-num`);
  const apply = (raw, commit) => {
    const v = sanitize(key, parseFloat(raw));
    if (v === null) { if (commit) writeControl(key); return; }  // typing "" or "-": keep the old value
    state[key] = v;
    range.value = v;
    if (commit) num.value = v;
    changed();
  };
  range.addEventListener("input", () => { num.value = range.value; apply(range.value, true); });
  num.addEventListener("input", () => apply(num.value, false));
  num.addEventListener("change", () => apply(num.value, true));
}

// ---------- settings ----------
function eref() { return state.features.find((f) => f.name === "EREF"); }
function overrides() {
  const k = state.stock.knobs, o = {};
  if (state.umpp !== null && state.umpp !== k.UM_PER_PX) o.UM_PER_PX = state.umpp;
  if (state.agit !== null && state.agit !== k.AGITATION) o.AGITATION = state.agit;
  return Object.keys(o).length ? o : undefined;
}
function settingsObject() {
  const s = {
    app: APP, version: VERSION, stock: state.stock?.id ?? null,
    eref: state.eref, stops: state.stops, steps: state.steps, gain: state.gain, seed: state.seed,
    region: state.region, image: state.bitmap ? [state.bitmap.width, state.bitmap.height] : null,
  };
  const o = state.stock && overrides();
  if (o) s.overrides = o;
  return s;
}
// The Original panel is the plain black-and-white photo: it does not follow the exposure shift.
function updateOrigCaption() {
  els.origCaption.textContent = state.stops !== 0 ? "Original (no exposure shift)" : "Original";
}
function refreshJson() { els.json.value = JSON.stringify(settingsObject(), null, 2); }

function applyStockDefaults() {
  const d = state.stock.defaults, k = state.stock.knobs;
  const f = eref();
  state.eref = round(clamp(d.eref, f.lo, f.hi), 2);
  state.steps = d.steps; state.gain = d.gain;
  state.umpp = k.UM_PER_PX; state.agit = k.AGITATION;
  for (const key of ["eref", "steps", "gain", "umpp", "agit"]) writeControl(key);
}

// ---------- render scheduling ----------
const canRender = () => state.bitmap && state.region && state.stock;

function setFilmState(s) {
  els.filmPanel.dataset.state = s;
  document.body.toggleAttribute("data-busy", s === "rendering");
}

// Anything that changes what the result would look like: drop whatever is in
// flight (a stale result is never shown), mark the visible result stale, and
// schedule a render of the newest settings.
function changed() {
  refreshJson();
  updateOrigCaption();
  invalidate();
  if (!canRender()) return;
  els.film.classList.add("stale");
  setFilmState("rendering");
  els.progress.value = 0;
  say(state.model === "ready" ? "Updating..." : state.model === "error" ? "The grain model is not loaded." : "Loading the grain model...");
  clearTimeout(state.timer);
  state.timer = setTimeout(startRender, DEBOUNCE_MS);
}
function invalidate() {
  clearTimeout(state.timer);
  state.activeId = null;
  if (state.inflight !== null) { worker.postMessage({ type: "cancel", id: state.inflight }); state.inflight = null; }
}

async function startRender() {
  state.timer = null;
  if (!canRender()) return;
  if (state.model !== "ready") { state.wantRender = true; return; }
  const id = ++state.renderSeq;
  state.activeId = id;
  const snap = { ...settingsObject(), regionArr: state.region.slice(), stockLabel: state.stock.label };
  let crop;
  try {
    crop = io.cropExposure(state.bitmap, snap.regionArr, snap.stops);
  } catch (e) {
    if (state.activeId === id) fail(`Could not read the photo: ${e.message}`);
    return;
  }
  const r = crop.rect;
  const imageId = `${state.imageKey}|${r.ya},${r.yb},${r.xa},${r.xb}|${snap.stops}`;
  state.inflight = id;
  state.meta = { id, snap };
  worker.postMessage({
    type: "render", id, imageId, exposure: crop.exposure, w: crop.w, h: crop.h, region: crop.region,
    eref: snap.eref, steps: snap.steps, gain: snap.gain, seed: snap.seed, overrides: snap.overrides,
  }, [crop.exposure.buffer]);
}

function fail(message) {
  state.inflight = null;
  setFilmState("error");
  els.film.classList.add("stale");
  say("The render did not finish.");
  notify(message);
}

function onWorker(ev) {
  const m = ev.data;
  switch (m.type) {
    case "ready":
      if (m.stockId !== state.stock.id) return;      // a newer load is already queued
      state.model = "ready"; els.app.dataset.model = "ready";
      if (!canRender()) say("Choose a photo to begin.");
      else if (state.wantRender || state.timer) { state.wantRender = false; clearTimeout(state.timer); say("Rendering..."); startRender(); }
      break;
    case "progress":
      if (m.id !== state.activeId) return;
      els.progress.max = m.total; els.progress.value = m.done;
      say(`Rendering... ${m.done} of ${m.total}`);
      break;
    case "done":
      if (m.id === state.inflight) state.inflight = null;
      if (m.id !== state.activeId) return;           // stale: never shown
      showResult(m);
      break;
    case "cancelled":
      if (m.id === state.inflight) state.inflight = null;
      break;
    case "error":
      if (m.id === null || m.id === undefined) {
        if (/^load failed/.test(m.message)) { state.model = "error"; els.app.dataset.model = "error"; }
        notify(`The grain model reported a problem: ${m.message}`);
        if (canRender()) { setFilmState("error"); say("The render did not run."); }
      } else if (m.id === state.activeId) {
        fail(`The render failed: ${m.message}`);
      }
      break;
  }
}

function showResult(m) {
  const { snap } = state.meta;
  const { dmin, dmax } = state.stock;
  const gray = applyCurve(m.D, state.lut, dmin, dmax);
  paintGray(els.film, gray, m.w, m.h);
  const d = els.film.dataset;
  Object.assign(d, {
    renderId: String(m.id), seed: String(snap.seed), steps: String(snap.steps), gain: String(snap.gain),
    eref: String(snap.eref), stops: String(snap.stops), stock: snap.stock, w: String(m.w), h: String(m.h),
    region: snap.regionArr.join(","),
  });
  els.film.classList.remove("stale");
  els.caption.textContent = `Film: ${snap.stockLabel}`;
  updateOrigCaption();
  els.save.disabled = false;
  els.progress.value = els.progress.max;
  setFilmState("done");
  say(`Done: ${m.w} x ${m.h} px in ${(m.ms / 1000).toFixed(1)} s.`);
  applyZoom();
}

function paintGray(canvas, gray, w, h) {
  canvas.width = w; canvas.height = h;
  const img = new ImageData(w, h);
  const px = img.data;
  for (let i = 0; i < gray.length; i++) { const v = gray[i]; px[4 * i] = v; px[4 * i + 1] = v; px[4 * i + 2] = v; px[4 * i + 3] = 255; }
  canvas.getContext("2d").putImageData(img, 0, 0);
}

// ---------- region, image ----------
function setRegion(r) {
  state.region = r;
  picker.setRegion(r);
  const [y0, y1, x0, x1] = r;
  // The original panel follows the selection at once, before any render.
  const o = io.originalGray(state.bitmap, r);
  paintGray(els.orig, o.gray, o.w, o.h);
  paintGray(els.hold, o.gray, o.w, o.h);
  // The previous film result belongs to another area: show an empty frame of the new size.
  if (els.film.dataset.region !== r.join(",")) {
    els.film.width = x1 - x0; els.film.height = y1 - y0;
    for (const k of ["renderId", "seed", "steps", "gain", "eref", "stops", "stock", "w", "h", "region"]) delete els.film.dataset[k];
    els.save.disabled = true;
  }
  document.querySelectorAll("[data-size]").forEach((b) => {
    b.classList.toggle("active", +b.dataset.size === x1 - x0 && x1 - x0 === y1 - y0);
  });
  applyZoom();
  changed();
}

function setSquare(size) {
  if (!state.bitmap) return;
  const c = state.region ? [(state.region[2] + state.region[3]) / 2, (state.region[0] + state.region[1]) / 2] : undefined;
  setRegion(centredRegion(size, state.bitmap.width, state.bitmap.height, c));
}

function adopt(bitmap) {
  const old = state.bitmap;
  state.bitmap = bitmap;
  state.imageKey++;
  state.region = null;
  clearNotice();
  els.pickerCanvas.dataset.imgW = String(bitmap.width);
  els.pickerCanvas.dataset.imgH = String(bitmap.height);
  els.empty.hidden = true; els.photo.hidden = false; els.result.hidden = false;
  picker.setImage(bitmap);
  els.film.dataset.region = "";
  updateScale();
  const size = Math.min(256, Math.floor(Math.min(bitmap.width, bitmap.height) / 64) * 64);
  setRegion(centredRegion(size, bitmap.width, bitmap.height));
  old?.close?.();
}

function updateScale() {
  const w = state.bitmap.width;
  els.readout.textContent = `This image is ${w} × ${state.bitmap.height} px, about ${io.widthMm(w).toFixed(1)} mm wide at the model's 5.9 µm/px.`;
}

// A photo above the pixel limit is never decoded at full size: its dimensions are read from the
// file header first and the prompt is shown before any decode. `state.pending` holds either the
// file (decoded straight to the reduced size on accept) or, when the header could not be read, an
// already decoded bitmap (downscaled and closed on accept).
function showPrompt(pending, w, h) {
  state.pending = pending;
  state.pendingSize = { w, h };
  const mp = Math.round((w * h) / 1e6);
  els.promptText.textContent = `This photo is ${w} \u00d7 ${h} px (${mp} MP), more than this page can handle comfortably. It can be downscaled to about 24 MP first.`;
  els.prompt.hidden = false;
  say("");
  $("#downscale-yes").focus();
}

async function openFile(file) {
  const seq = ++state.openSeq;
  clearNotice();
  hidePrompt();
  say("Opening the photo...");
  const size = await io.probeImageSize(file).catch(() => null);
  if (seq !== state.openSeq) return;
  if (size && size.width * size.height > io.MAX_PIXELS) { showPrompt({ file }, size.width, size.height); return; }
  let bm;
  try {
    bm = await io.decodeFile(file);
  } catch {
    if (seq !== state.openSeq) return;
    say("");
    notify("This file could not be opened as a photo. Try a JPEG, PNG or WebP image.");
    return;
  }
  if (seq !== state.openSeq) { bm.close(); return; }
  if (bm.width < io.MIN_SIDE || bm.height < io.MIN_SIDE) {
    bm.close();
    say("");
    notify("Image too small: needs at least 128 px on each side.");
    return;
  }
  if (bm.width * bm.height > io.MAX_PIXELS) { showPrompt({ bitmap: bm }, bm.width, bm.height); return; }
  adopt(bm);
}
function hidePrompt() {
  els.prompt.hidden = true;
  state.pending?.bitmap?.close?.();
  state.pending = null;
}
// "No thanks" on the downscale prompt: whatever was opening is abandoned.
function cancelPrompt() {
  state.openSeq++;
  hidePrompt();
  say("");
}
async function acceptDownscale() {
  const p = state.pending;
  if (!p) return;
  const seq = ++state.openSeq;
  const { w, h } = state.pendingSize;
  els.prompt.hidden = true;
  state.pending = null;
  const t = io.downscaleSize(w, h);
  say("Downscaling...");
  try {
    let small;
    if (p.file) {
      small = await io.decodeFile(p.file, t);
    } else {
      small = await io.resizeBitmap(p.bitmap, t.w, t.h);
      p.bitmap.close();
    }
    if (seq !== state.openSeq) { small.close(); return; }
    if (small.width < io.MIN_SIDE || small.height < io.MIN_SIDE) {
      small.close();
      say("");
      notify("Image too small: needs at least 128 px on each side.");
      return;
    }
    adopt(small);
  } catch (e) {
    p.bitmap?.close?.();
    if (seq !== state.openSeq) return;
    say("");
    notify(`The photo could not be downscaled: ${e.message}`);
  }
}

async function resampleTo36() {
  if (!state.bitmap) return;
  const seq = ++state.openSeq;
  const { width: w, height: h } = state.bitmap;
  const t = io.frameSize(w, h);
  if (t.w * t.h > io.MAX_PIXELS) {
    notify(`Resampling to a 36 mm frame would make a ${Math.round((t.w * t.h) / 1e6)} MP image; the limit is 40 MP.`);
    return;
  }
  clearNotice();
  say("Resampling...");
  try {
    const bm = await io.resizeBitmap(state.bitmap, t.w, t.h);
    if (seq !== state.openSeq) { bm.close(); return; }
    adopt(bm);
    say(`Resampled to ${t.w} × ${t.h} px.`);
  } catch (e) {
    if (seq !== state.openSeq) return;
    say("");
    notify(`Resampling failed: ${e.message}`);
  }
}

// ---------- display ----------
function applyZoom() {
  const dpr = window.devicePixelRatio || 1;
  for (const c of [els.orig, els.film, els.hold]) {
    c.style.width = `${(c.width * state.zoom) / dpr}px`;
    c.style.height = `${(c.height * state.zoom) / dpr}px`;
  }
  $("#zoom-1x").setAttribute("aria-pressed", String(state.zoom === 1));
  $("#zoom-2x").setAttribute("aria-pressed", String(state.zoom === 2));
}

function showing(which) { els.filmPanel.dataset.showing = which; els.holdBtn.classList.toggle("held", which === "original"); }

function setupCompare() {
  const b = els.holdBtn;
  b.addEventListener("pointerdown", (e) => { b.setPointerCapture(e.pointerId); showing("original"); e.preventDefault(); });
  const release = () => { spaceHeld = false; showing("film"); };
  b.addEventListener("pointerup", release);
  b.addEventListener("pointercancel", release);
  b.addEventListener("lostpointercapture", release);
  b.addEventListener("blur", release);
  // The button's own keyboard alternative: hold Enter or Space while it has focus.
  b.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.code === "Space") && !e.repeat) { showing("original"); }
    if (e.key === "Enter" || e.code === "Space") e.preventDefault();
  });
  b.addEventListener("keyup", (e) => {
    if (e.key === "Enter" || e.code === "Space") { e.preventDefault(); showing("film"); }
  });
  // Space as a page-level hold only when nothing else owns the key: focus on the page itself or
  // on the photo picker. On buttons, links, fields, selects, summaries, ranges... Space stays native.
  const pageLevel = (t) => t === document.body || t === document.documentElement || t === els.picker;
  document.addEventListener("keydown", (e) => {
    if (e.code !== "Space" || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (!state.bitmap || !pageLevel(e.target)) return;
    e.preventDefault(); spaceHeld = true; showing("original");
  });
  document.addEventListener("keyup", (e) => {
    if (e.code !== "Space" || !spaceHeld) return;   // only release a hold this handler started
    e.preventDefault(); spaceHeld = false; showing("film");
  });
  window.addEventListener("blur", release);
}

// ---------- actions ----------
function savePng() {
  const d = els.film.dataset;
  if (!d.seed) return;
  els.film.toBlob((blob) => {
    if (!blob) { notify("The PNG could not be created."); return; }
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement("a"), { href: url, download: `grain-preview-${d.stock}-seed${d.seed}.png` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }, "image/png");
}

async function copySettings() {
  refreshJson();
  try {
    await navigator.clipboard.writeText(els.json.value);
    say("Settings copied.");
    return;
  } catch { /* fall through */ }
  try {
    els.json.focus(); els.json.select();
    if (document.execCommand("copy")) { say("Settings copied."); return; }
  } catch { /* fall through */ }
  say("Copying is not available here. The settings are in the box; select and copy them.");
}

function newSeed() {
  state.seed = Math.floor(Math.random() * 1_000_000);
  $("#seed").value = state.seed;
  changed();
}

function loadStock(id) {
  state.stock = state.stocks.find((s) => s.id === id);
  state.model = "loading"; els.app.dataset.model = "loading";
  state.wantRender = canRender() ? true : false;
  invalidate();
  applyStockDefaults();
  say("Loading the grain model...");
  worker.postMessage({ type: "load", stockId: id });
  changed();
}

// ---------- wiring ----------
const picker = createRegionPicker(
  { frame: els.picker, canvas: els.pickerCanvas, box: els.box },
  { onRegion: (r) => setRegion(r), maxHeight: () => Math.max(220, window.innerHeight * 0.45) },
);

function wire() {
  for (const k of Object.keys(CONTROLS)) bindControl(k);
  $("#seed").addEventListener("input", () => {
    const v = parseInt($("#seed").value, 10);
    if (Number.isFinite(v)) { state.seed = clamp(v, 0, 4294967295); changed(); }
  });
  $("#seed").addEventListener("change", () => { $("#seed").value = state.seed; });
  $("#new-seed").addEventListener("click", newSeed);
  els.stock.addEventListener("change", () => loadStock(els.stock.value));
  $("#preset-preview").addEventListener("click", () => {
    state.steps = state.stock.defaults.steps; state.gain = state.stock.defaults.gain;
    writeControl("steps"); writeControl("gain"); changed();
  });
  $("#preset-hq").addEventListener("click", () => {
    state.steps = 32; state.gain = 1.05; writeControl("steps"); writeControl("gain"); changed();
  });
  $("#reset-advanced").addEventListener("click", () => {
    state.umpp = state.stock.knobs.UM_PER_PX; state.agit = state.stock.knobs.AGITATION;
    writeControl("umpp"); writeControl("agit"); changed();
  });
  document.querySelectorAll("button[data-size]").forEach((b) => b.addEventListener("click", () => setSquare(+b.dataset.size)));
  els.native.addEventListener("click", () => setSquare(64));
  $("#zoom-1x").addEventListener("click", () => { state.zoom = 1; applyZoom(); });
  $("#zoom-2x").addEventListener("click", () => { state.zoom = 2; applyZoom(); });
  els.save.addEventListener("click", savePng);
  els.copy.addEventListener("click", copySettings);
  els.resample.addEventListener("click", resampleTo36);
  $("#downscale-yes").addEventListener("click", acceptDownscale);
  $("#downscale-no").addEventListener("click", cancelPrompt);
  els.fileInput.addEventListener("change", () => { const f = els.fileInput.files[0]; if (f) openFile(f); els.fileInput.value = ""; });
  els.sample.addEventListener("click", async () => {
    try {
      const r = await fetch("samples/horses.jpg");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      openFile(new File([await r.blob()], "horses.jpg", { type: "image/jpeg" }));
    } catch (e) { notify(`The sample photo could not be loaded: ${e.message}`); }
  });
  // drag and drop anywhere
  let depth = 0;
  addEventListener("dragenter", (e) => { e.preventDefault(); depth++; document.body.dataset.dragging = ""; });
  addEventListener("dragover", (e) => e.preventDefault());
  addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; delete document.body.dataset.dragging; } });
  addEventListener("drop", (e) => {
    e.preventDefault(); depth = 0; delete document.body.dataset.dragging;
    const f = e.dataTransfer?.files?.[0];
    if (f) openFile(f);
  });
  addEventListener("resize", applyZoom);
  setupCompare();
}

// The page's CSP is a <meta> tag (GitHub Pages cannot send headers), and a meta CSP
// governs the document only: a worker started from a plain same-origin URL gets no
// policy at all, although it is the code that holds the photo's pixels. A worker
// started from a blob: URL inherits the creator's policy, so a one-line module
// bootstrap imports the real worker.js (same origin, so allowed by script-src
// 'self'; its import.meta.url, and so every URL derived from it, is unchanged).
function startWorker() {
  const real = new URL("./worker.js", import.meta.url).href;
  const boot = URL.createObjectURL(new Blob([`import ${JSON.stringify(real)};`], { type: "text/javascript" }));
  const w = new Worker(boot, { type: "module" });
  w.addEventListener("message", () => URL.revokeObjectURL(boot), { once: true });
  return w;
}

async function init() {
  wire();
  try {
    const [sj, cj] = await Promise.all([
      fetch("models/stocks.json").then((r) => r.json()),
      fetch("models/curve.json").then((r) => r.json()),
    ]);
    state.stocks = sj.stocks; state.features = sj.features; state.lut = cj.lut;
  } catch (e) {
    modelFailed();
    notify(`The model files could not be loaded: ${e.message}`);
    return;
  }
  const f = eref();
  for (const id of ["eref", "eref-num"]) { $(`#${id}`).min = f.lo; $(`#${id}`).max = f.hi; }
  CONTROLS.eref.lo = f.lo; CONTROLS.eref.hi = f.hi;
  els.stock.replaceChildren(...state.stocks.map((s) => Object.assign(document.createElement("option"), { value: s.id, textContent: s.label })));
  state.stock = state.stocks[0];
  els.stock.value = state.stock.id;
  applyStockDefaults();
  $("#seed").value = state.seed; $("#stops").value = state.stops; $("#stops-num").value = state.stops;
  refreshJson();
  try {
    worker = startWorker();
    worker.onmessage = onWorker;
    worker.onerror = (e) => {
      if (state.model === "loading") modelFailed();   // the worker never came up: do not wait for it
      notify(`The render worker stopped: ${e.message || "unknown error"}`);
    };
  } catch {
    // No fallback to a plain-URL worker: that would run without the page's CSP.
    modelFailed();
    notify("This browser cannot start the grain model (it needs module Web Workers and WebAssembly). Try a current Chrome, Edge or Firefox.");
    return;
  }
  say("Loading the grain model...");
  worker.postMessage({ type: "load", stockId: state.stock.id });
}

function modelFailed() {
  state.model = "error"; els.app.dataset.model = "error";
  els.stock.disabled = true;      // loadStock would have no worker to talk to
  say("The grain model is not loaded.");
}
init();
