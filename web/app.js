// Grain Preview: UI wiring and state. Main thread; the model runs in worker.js.
// For previews the main thread never builds a full-image exposure: each render
// crops the region +/- MARGIN from the decoded ImageBitmap (imageio.cropExposure)
// and sends only that crop to the worker as "the image". The whole-photo export
// is the exception: it assembles the full exposure from row strips and transfers it.
import { applyCurve } from "./curve.js";
import * as io from "./imageio.js";
import { createRegionPicker, centredRegion, snapToArray } from "./regionpicker.js";
import { SETTING_KEYS, SETTING_LABELS, snapshot, cacheKey, sameSettings, describeDiff } from "./settings.js";
import { createCache } from "./cache.js";
import { exportPlan, estimateMs, DEFAULT_RATES } from "./exportplan.js";
import { createPngWriter } from "./png.js";
import { formatDuration } from "./duration.js";

const $ = (s) => document.querySelector(s);
const APP = "grain-preview", VERSION = "0.2.0";
const DEBOUNCE_MS = 150;
const CACHE_BYTES = 96 * 2 ** 20;   // finished results (8-bit gray): a 1024² result is 1 MB
const EXPORT_STRIP = 256;           // rows of the photo read per canvas when building an export's exposure

const els = {
  app: $("#app"), notice: $("#notice"), status: $("#status"), progress: $("#progress"),
  fileInput: $("#file-input"), sample: $("#sample-btn"),
  empty: $("#empty"), photo: $("#photo-section"), result: $("#result-section"),
  picker: $("#picker"), pickerCanvas: $("#picker-canvas"), box: $("#region-box"),
  readout: $("#scale-readout"), umppNote: $("#umpp-note"), formats: $("#formats"), formatDesc: $("#format-desc"),
  native: $("#native-tile"), erefUnit: $("#eref-unit"),
  orig: $("#orig-canvas"), film: $("#film-canvas"), hold: $("#film-hold-canvas"),
  filmPanel: $("#film-panel"), caption: $("#film-caption"), origCaption: $("#orig-caption"),
  holdBtn: $("#hold-compare"), prevBtn: $("#prev-settings"), save: $("#save-png"), copy: $("#copy-settings"), json: $("#settings-json"),
  stock: $("#stock"), prompt: $("#downscale-prompt"), promptText: $("#downscale-text"),
  rail: $(".rail"), tools: $(".tools"),
  exportBtn: $("#export-btn"), exportConfirm: $("#export-confirm"), exportText: $("#export-confirm-text"),
  exportCancel: $("#export-cancel"),
};

const state = {
  stocks: [], features: [], lut: null, stock: null,
  model: "loading",                // loading | ready | error: of state.loadedStock in the worker
  workerFailed: false,             // no usable worker at all (modelFailed): loads are never retried
  loadedStock: null,               // id of the stock the worker has loaded or is loading (loads are lazy)
  erefByStock: {},                 // stock id -> the EREF last used with it (each stock keeps its own)
  original: null,                  // the decoded photo (after the 40 MP downscale, if any); rescales start from it
  format: "original",              // "original" or an io.FORMATS id: the size state.bitmap was rescaled to
  bitmap: null, imageKey: 0, region: null,   // bitmap: the working image (the original or a rescale of it)
  openSeq: 0,                      // bumped by every open/downscale/rescale/cancel: a late result of an older one is dropped
  eref: 1, stops: 0, steps: 8, gain: 1, seed: 1, umpp: null, agit: null,
  zoom: 1,
  renderSeq: 0, activeId: null, inflight: null, wantRender: false, timer: null,
  meta: null,                      // {id, snap, key} of the render in flight; key is fixed when it is posted
  cache: createCache(CACHE_BYTES), // cacheKey -> {gray, w, h, ms, snap, id}
  pending: null, pendingSize: null,  // downscale prompt: {file} | {bitmap}
  // Previous-settings swap (settings snapshots, see settings.js; regions play no part):
  shown: null,                     // settings of the last result fully displayed (render done or cache hit)
  prev: null,                      // the settings shown before those: what the swap goes back to
  swapped: null,                   // the settings a swap applied, while no manual change has followed
  rates: null,                     // {usPerStageAPx, msPerTileStep} measured by the last preview (null: none yet)
  exp: null,                       // the whole-photo export in progress (see startExport), or null
};

let worker = null;
let spaceHeld = false;   // a page-level Space hold is active

// ---------- messages ----------
function notify(text) { els.notice.textContent = text; els.notice.hidden = false; }
function clearNotice() { els.notice.hidden = true; els.notice.textContent = ""; }
function say(text) { els.status.textContent = text; }
// Status of opening a photo: while an export runs, the status line is the export's progress.
function sayIdle(text) { if (!state.exp) say(text); }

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

const stockEref = (stock) => round(clamp(stock.defaults.eref, eref().lo, eref().hi), 2);
// The EREF label shows the current stock's own value, the one "Reset to the stock's values" restores.
function updateErefDefault() { els.erefUnit.textContent = `EREF · default ${stockEref(state.stock)}`; }
// Init only: a stock switch keeps everything but EREF (see loadStock).
function applyStockDefaults() {
  const d = state.stock.defaults, k = state.stock.knobs;
  state.eref = stockEref(state.stock);
  updateErefDefault();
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
// flight (a stale result is never shown), then show the cached result for the
// newest settings at once, or mark the visible result stale and schedule a render.
function changed() {
  if (state.swapped && !sameSettings(snapshot(state), state.swapped)) setSwapped(null);
  updatePrevButton();
  refreshJson();
  updateScale();
  updateOrigCaption();
  invalidate();
  if (!els.exportConfirm.hidden) fillExportConfirm();
  if (!canRender()) return;
  // An export owns the worker: any render now would abort it. Render once it ends.
  if (state.exp) { state.wantRender = true; return; }
  const hit = state.cache.get(cacheKey(state.imageKey, state.region, snapshot(state)));
  if (hit) { state.wantRender = false; showCached(hit); return; }
  els.film.classList.add("stale");
  setFilmState("rendering");
  els.progress.value = 0;
  say(waitingText());
  clearTimeout(state.timer);
  state.timer = setTimeout(startRender, DEBOUNCE_MS);
}
// Status while a render is pending. The worker may first have to load the current stock.
// A failed load is retried by the next render (startRender), so "error" also means a load is coming.
function waitingText() {
  if (!worker || state.workerFailed) return "The grain model is not loaded.";
  return state.model === "ready" && state.stock.id === state.loadedStock ? "Updating..." : "Loading the grain model...";
}
// Ask the worker for a stock (it queues the load before any later render).
function requestLoad(id) {
  state.loadedStock = id;
  state.model = "loading"; els.app.dataset.model = "loading";
  updateExportBtn();
  worker.postMessage({ type: "load", stockId: id });
}
function invalidate() {
  clearTimeout(state.timer);
  state.timer = null;   // else a later "ready" would take the cleared timer for a pending render
  state.activeId = null;
  if (state.inflight !== null) { worker.postMessage({ type: "cancel", id: state.inflight }); state.inflight = null; }
}

async function startRender() {
  state.timer = null;
  if (!canRender() || !worker) return;
  if (state.exp) { state.wantRender = true; return; }   // never abort an export: render after it
  // The render snapshot: settings + region + stock label. Its key is computed here, once.
  const snap = { ...snapshot(state), region: state.region.slice(), stockLabel: state.stock.label, overrides: overrides() };
  // Render on the load's "ready". A load that failed earlier (the stock's model files did not
  // arrive, say) is tried again here, by the next render that needs it.
  if (snap.stock !== state.loadedStock || (state.model === "error" && !state.workerFailed)) {
    requestLoad(snap.stock); state.wantRender = true; say(waitingText()); return;
  }
  if (state.model !== "ready") { state.wantRender = true; return; }
  const id = ++state.renderSeq;
  state.activeId = id;
  const key = cacheKey(state.imageKey, snap.region, snap);
  let crop;
  try {
    crop = io.cropExposure(state.bitmap, snap.region, snap.stops);
  } catch (e) {
    if (state.activeId === id) fail(`Could not read the photo: ${e.message}`);
    return;
  }
  const r = crop.rect;
  const imageId = `${state.imageKey}|${r.ya},${r.yb},${r.xa},${r.xb}|${snap.stops}`;
  state.inflight = id;
  state.meta = { id, snap, key };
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
      if (m.stockId !== state.loadedStock) return;   // a newer load is already queued
      state.model = "ready"; els.app.dataset.model = "ready";
      updateExportBtn();
      if (state.exp) { if (state.exp.exposure) sendExport(state.exp); return; }   // renders wait for the export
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
      measureRates(m.timing);                         // a stale render's timing is still a real measurement
      if (m.id !== state.activeId) return;           // stale: never shown
      showResult(m);
      break;
    case "export-progress":
      if (m.id !== state.exp?.id) return;
      state.exp.done = m.done; state.exp.total = m.total;
      els.progress.max = m.total; els.progress.value = m.done;
      exportStatus(state.exp);
      break;
    case "export-band":
      if (m.id === state.exp?.id) exportBand(state.exp, m);
      break;
    case "export-done":
      if (m.id === state.exp?.id) exportDone(state.exp);
      break;
    case "cancelled":
      if (m.id === state.inflight) state.inflight = null;
      // An export the page did not cancel (its own cancel clears state.exp first).
      if (m.id === state.exp?.id) endExport(state.exp, { status: "Export cancelled." });
      break;
    case "error":
      if (m.id === null || m.id === undefined) {
        const loadFailed = /^load failed/.test(m.message);
        if (loadFailed) { state.model = "error"; els.app.dataset.model = "error"; updateExportBtn(); }
        if (state.exp && (loadFailed || state.exp.posted)) { exportFailed(state.exp, m.message); return; }
        notify(`The grain model reported a problem: ${m.message}`);
        if (canRender() && !state.exp) { setFilmState("error"); say("The render did not run."); }
      } else if (m.id === state.exp?.id) {
        exportFailed(state.exp, m.message);
      } else if (m.id === state.activeId) {
        fail(`The render failed: ${m.message}`);
      }
      break;
  }
}

// A finished render: everything comes from its own snapshot (state may have moved on),
// and it is cached under the key fixed when it was posted.
function showResult(m) {
  if (state.meta?.id !== m.id) return;   // never label a result with another render's settings
  const { snap, key } = state.meta;
  const { dmin, dmax } = state.stocks.find((s) => s.id === snap.stock);
  const gray = applyCurve(m.D, state.lut, dmin, dmax);
  const entry = { gray, w: m.w, h: m.h, ms: m.ms, snap, id: m.id };
  state.cache.set(key, entry, gray.byteLength);
  display(entry);
  say(`Done: ${m.w} x ${m.h} px in ${(m.ms / 1000).toFixed(1)} s.`);
}
function showCached(entry) {
  display(entry);
  say(`Done (cached): ${entry.w} x ${entry.h} px.`);
}
function display({ gray, w, h, snap, id }) {
  paintGray(els.film, gray, w, h);
  const d = els.film.dataset;
  Object.assign(d, {
    renderId: String(id), seed: String(snap.seed), steps: String(snap.steps), gain: String(snap.gain),
    eref: String(snap.eref), stops: String(snap.stops), stock: snap.stock, w: String(w), h: String(h),
    region: snap.region.join(","),
  });
  els.film.classList.remove("stale");
  if (!sameSettings(snap, state.shown)) {
    if (state.shown) state.prev = state.shown;
    state.shown = pickSettings(snap);
  }
  updatePrevButton();
  els.caption.textContent = filmCaption();
  updateOrigCaption();
  els.save.disabled = false;
  els.progress.value = els.progress.max;
  setFilmState("done");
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

// A newly opened photo: it becomes the original that every rescale starts from.
function adopt(bitmap) {
  const oldOriginal = state.original, oldWorking = state.bitmap;
  state.original = bitmap;
  state.format = "original";
  updateFormats();
  setImage(bitmap);
  if (oldWorking && oldWorking !== oldOriginal) oldWorking.close?.();
  oldOriginal?.close?.();
}

// Make `bitmap` the working image (a new image: imageKey++). `rect` ({cx, cy, w, h} in the new
// image's px) places the region; without it a centred region of up to 256 px is chosen.
function setImage(bitmap, rect) {
  if (state.exp) cancelExport();   // before the caller closes the bitmap the export reads
  els.exportConfirm.hidden = true;
  state.bitmap = bitmap;
  state.imageKey++;
  state.cache.clear();   // keys hold the imageKey, which only grows: no older entry can be hit again
  state.region = null;
  clearNotice();
  els.pickerCanvas.dataset.imgW = String(bitmap.width);
  els.pickerCanvas.dataset.imgH = String(bitmap.height);
  els.empty.hidden = true; els.photo.hidden = false; els.result.hidden = false;
  picker.setImage(bitmap);
  els.film.dataset.region = "";
  updateScale();
  showFormatDesc(state.format);
  updateExportBtn();
  if (rect) {
    setRegion(snapToArray({ x: rect.cx - rect.w / 2, y: rect.cy - rect.h / 2, w: rect.w, h: rect.h }, bitmap.width, bitmap.height));
  } else {
    const size = Math.min(256, Math.floor(Math.min(bitmap.width, bitmap.height) / 64) * 64);
    setRegion(centredRegion(size, bitmap.width, bitmap.height));
  }
}

// ---------- physical size and film-format presets (always at the model's 5.9 µm/px) ----------
const mmText = (v) => String(Math.round(v * 10) / 10);           // 5.79 -> "5.8", 36 -> "36"
const formatButtons = () => els.formats.querySelectorAll("button[data-format]");
/** Pixel size the original would have for a format id ("original" = as decoded). */
function formatTarget(id, o = state.original) {
  const f = io.FORMATS.find((x) => x.id === id);
  return f ? io.formatSize(o.width, o.height, f.mm) : { w: o.width, h: o.height };
}

function buildFormatButtons() {
  for (const f of io.FORMATS) {
    const b = Object.assign(document.createElement("button"), { type: "button", className: "btn chip", textContent: `${f.label} · ${mmText(f.mm)} mm` });
    b.dataset.format = f.id;
    b.setAttribute("aria-pressed", "false");
    b.setAttribute("aria-describedby", `format-desc-${f.id}`);
    const d = Object.assign(document.createElement("span"), { id: `format-desc-${f.id}`, className: "visually-hidden" });
    els.formats.append(b, d);
  }
  for (const b of formatButtons()) {
    b.addEventListener("click", () => rescaleTo(b.dataset.format));
    // The visible size line under the row follows the hovered or focused button.
    const show = () => showFormatDesc(b.dataset.format), back = () => showFormatDesc(state.format);
    b.addEventListener("pointerenter", show); b.addEventListener("focus", show);
    b.addEventListener("pointerleave", back); b.addEventListener("blur", back);
  }
}

// Per original: every button's label (frame mm and the resulting MP) and its size description,
// both in the visible line under the row (#format-desc) and for screen readers (aria-describedby).
const formatDesc = {};   // format id -> description text
function showFormatDesc(id) { els.formatDesc.textContent = formatDesc[id] ?? ""; }
function updateFormats() {
  const o = state.original;
  const long = Math.max(o.width, o.height);
  for (const b of formatButtons()) {
    const id = b.dataset.format, f = io.FORMATS.find((x) => x.id === id);
    const t = formatTarget(id, o), px = t.w * t.h, mp = (px / 1e6).toFixed(1);
    const label = f ? f.label : "Original", mm = f ? f.mm : io.physicalSizeMm(long, long).w;
    b.textContent = `${label} · ${mmText(mm)} mm · ${mp} MP`;
    let d = `${label}: ${t.w} × ${t.h} px, ${mp} MP.`;
    if (px > io.PRESET_MAX_PIXELS) d += ` Too large for this page (the limit is ${io.PRESET_MAX_PIXELS / 1e6} MP).`;
    else if (px > io.MAX_PIXELS) d += " Needs a lot of memory; desktop browsers only.";
    formatDesc[id] = d;
    $(`#format-desc-${id}`).textContent = d;
  }
}

function updateScale() {
  if (!state.bitmap) return;
  const { width: w, height: h } = state.bitmap;
  const s = io.physicalSizeMm(w, h);
  els.readout.textContent = `Photo physical size: ${s.w.toFixed(1)} × ${s.h.toFixed(1)} mm (${w} × ${h} px at ${io.UM_PER_PX} µm/px)`;
  const custom = state.umpp !== null && state.umpp !== io.UM_PER_PX;
  els.umppNote.hidden = !custom;
  if (custom) {
    const m = io.physicalSizeMm(w, h, state.umpp);
    els.umppNote.textContent = `Advanced pixel size is ${state.umpp} µm/px: the model is told this photo is ${m.w.toFixed(1)} × ${m.h.toFixed(1)} mm (extrapolation).`;
  } else els.umppNote.textContent = "";
  for (const b of formatButtons()) b.setAttribute("aria-pressed", String(b.dataset.format === state.format));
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
  sayIdle("");
  $("#downscale-yes").focus();
}

// A running export is cancelled only when a new photo is actually adopted (setImage): a file
// that fails to open, or a downscale prompt answered "Cancel", leaves the export running.
async function openFile(file) {
  const seq = ++state.openSeq;
  clearNotice();
  hidePrompt();
  sayIdle("Opening the photo...");
  const size = await io.probeImageSize(file).catch(() => null);
  if (seq !== state.openSeq) return;
  if (size && size.width * size.height > io.MAX_PIXELS) { showPrompt({ file }, size.width, size.height); return; }
  let bm;
  try {
    bm = await io.decodeFile(file);
  } catch {
    if (seq !== state.openSeq) return;
    sayIdle("");
    notify("This file could not be opened as a photo. Try a JPEG, PNG or WebP image.");
    return;
  }
  if (seq !== state.openSeq) { bm.close(); return; }
  if (bm.width < io.MIN_SIDE || bm.height < io.MIN_SIDE) {
    bm.close();
    sayIdle("");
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
  sayIdle("");
}
async function acceptDownscale() {
  const p = state.pending;
  if (!p) return;
  const seq = ++state.openSeq;
  const { w, h } = state.pendingSize;
  els.prompt.hidden = true;
  state.pending = null;
  const t = io.downscaleSize(w, h);
  sayIdle("Downscaling...");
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
      sayIdle("");
      notify("Image too small: needs at least 128 px on each side.");
      return;
    }
    adopt(small);
  } catch (e) {
    p.bitmap?.close?.();
    if (seq !== state.openSeq) return;
    sayIdle("");
    notify(`The photo could not be downscaled: ${e.message}`);
  }
}

// Rescale to a film format (or back to the original). Always from the original decoded bitmap,
// so resamples never compound; the region keeps its relative centre and its size.
let rescaleSeq = -1;   // openSeq of the rescale in flight, if any
async function rescaleTo(id) {
  if (!state.original || !state.bitmap) return;
  if (id === state.format) {
    // Already this size: only cancel a rescale to another format that is still running.
    if (rescaleSeq === state.openSeq) { state.openSeq++; say(""); }
    return;
  }
  const src = state.original;
  const t = formatTarget(id, src);
  if (t.w * t.h > io.PRESET_MAX_PIXELS) {
    notify(`Rescaling to this format would make a ${Math.round((t.w * t.h) / 1e6)} MP image; the limit is ${io.PRESET_MAX_PIXELS / 1e6} MP.`);
    return;
  }
  if (t.w < io.MIN_SIDE || t.h < io.MIN_SIDE) {
    notify(`Rescaling to this format would make a ${t.w} × ${t.h} px image; it needs at least 128 px on each side.`);
    return;
  }
  const seq = rescaleSeq = ++state.openSeq;
  clearNotice();
  let bm = src;
  if (id !== "original") {
    say("Rescaling...");
    try {
      bm = await io.resizeBitmap(src, t.w, t.h);
    } catch (e) {
      if (seq !== state.openSeq) return;
      say("");
      notify(`Rescaling failed: ${e.message}. The photo stays at its current size.`);
      return;
    }
    if (seq !== state.openSeq) { bm.close(); return; }
  }
  const old = state.bitmap;
  const [y0, y1, x0, x1] = state.region;
  const kx = bm.width / old.width, ky = bm.height / old.height;
  state.format = id;
  setImage(bm, { cx: ((x0 + x1) / 2) * kx, cy: ((y0 + y1) / 2) * ky, w: x1 - x0, h: y1 - y0 });
  if (old !== state.original) old.close();
  // Only over "Updating...": a loading or error status written by changed() must stay visible.
  if (id !== "original" && state.model === "ready" && state.stock.id === state.loadedStock) say(`Rescaled to ${t.w} × ${t.h} px.`);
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

// Page-level shortcuts (Space, P) only when nothing else owns the key: focus on the page itself or
// on the photo picker. On buttons, links, fields, selects, summaries, ranges... keys stay native.
const pageLevel = (t) => t === document.body || t === document.documentElement || t === els.picker;
const modified = (e) => e.ctrlKey || e.metaKey || e.altKey || e.shiftKey;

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
  document.addEventListener("keydown", (e) => {
    if (e.code !== "Space" || e.repeat || modified(e)) return;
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
    download(blob, `grain-preview-${d.stock}-seed${d.seed}.png`);
  }, "image/png");
}
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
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

// Each stock keeps its own EREF (its default value until the user changes it); stops, steps,
// gain, seed, pixel size and agitation are shared, so results already rendered stay cached. The
// worker loads the stock lazily: only when a render that is not in the cache needs it.
function loadStock(id) {
  selectStock(id, state.erefByStock[id] ?? stockEref(state.stocks.find((s) => s.id === id)));
  changed();
}
// Make `id` the current stock with `eref` (no render): the stock left keeps the EREF it had.
function selectStock(id, erefValue) {
  state.erefByStock[state.stock.id] = state.eref;
  state.stock = state.stocks.find((s) => s.id === id);
  state.eref = state.erefByStock[id] = erefValue;
  els.stock.value = id;
  writeControl("eref");
  updateErefDefault();
}

// ---------- whole-photo export ----------
// One worker job: the full exposure (built here from row strips) goes to the worker, which
// returns D band by band; each band goes through the print curve into the streaming PNG
// writer, and the finished file is downloaded. While it runs, the settings, the photo and
// the other toolbar buttons are inert and no render is posted (a render would abort it).
// It ends through endExport exactly once: done, cancelled (button, new photo), or failed.

// Per-unit speeds from a finished preview's timing; the estimate uses the latest.
function measureRates(t) {
  if (!t || !(t.pxStageA > 0) || !(t.tileSteps > 0)) return;
  const r = { usPerStageAPx: (t.msStageA * 1000) / t.pxStageA, msPerTileStep: t.msDit / t.tileSteps };
  if (Number.isFinite(r.usPerStageAPx) && Number.isFinite(r.msPerTileStep)) state.rates = r;
}
const canExport = () => !!(state.bitmap && state.stock && worker && state.lut && !state.exp);
function updateExportBtn() { els.exportBtn.disabled = !(canExport() && state.model === "ready"); }

function fillExportConfirm() {
  const { width: w, height: h } = state.bitmap;
  const ms = estimateMs(exportPlan(w, h), state.steps, state.rates ?? DEFAULT_RATES);
  const basis = state.rates
    ? "on this device (based on your last preview)"
    : "(typical speed; run a preview first for an estimate from this device)";
  els.exportText.textContent = `Process the whole photo (${w} × ${h} px, ${((w * h) / 1e6).toFixed(1)} MP) with ${state.stock.label}, `
    + `quality ${state.steps}, seed ${state.seed}? Estimated time: about ${formatDuration(ms)} ${basis}. `
    + "Same settings, new grain pattern. You can cancel."
    + (w * h > io.MAX_PIXELS ? " This needs a lot of memory; close other tabs. Desktop browsers only." : "");
}
function openExportConfirm() {
  if (!canExport()) return;
  fillExportConfirm();
  els.exportConfirm.hidden = false;
  $("#export-start").focus();
}
function closeExportConfirm() {
  els.exportConfirm.hidden = true;
  els.exportBtn.focus();
}

function lockForExport(on) {
  const hadFocus = els.exportCancel.contains(document.activeElement);
  for (const el of [els.rail, els.photo, els.tools]) el.inert = on;
  els.exportCancel.hidden = !on;
  document.body.toggleAttribute("data-busy", on || els.filmPanel.dataset.state === "rendering");
  updateExportBtn();
  if (on) els.exportCancel.focus();
  else if (hadFocus) els.exportBtn.focus();
}

// "Exporting… band B of N, about T left". Until a twentieth of the work is done the time left is
// the estimate scaled by the progress; after that it is projected from the measured pace.
function exportStatus(exp) {
  const n = exp.plan.bands.length, band = Math.min(n, exp.bands + 1);
  const r = exp.total > 0 ? exp.done / exp.total : 0;
  const left = r >= 0.05 && exp.tPosted !== null
    ? ((performance.now() - exp.tPosted) * (1 - r)) / r
    : exp.estimate * (1 - r);
  say(`Exporting… band ${band} of ${n}, about ${formatDuration(left)} left`);
}

async function startExport() {
  els.exportConfirm.hidden = true;
  if (!canExport()) return;
  const bitmap = state.bitmap, w = bitmap.width, h = bitmap.height;
  const snap = { ...snapshot(state), overrides: overrides() };
  const plan = exportPlan(w, h);
  const exp = {
    id: ++state.renderSeq, snap, w, h, plan,
    estimate: estimateMs(plan, snap.steps, state.rates ?? DEFAULT_RATES),
    t0: performance.now(), tPosted: null, done: 0, total: 0, bands: 0,
    writer: null, writes: Promise.resolve(), exposure: null, posted: false,
  };
  // A preview pending or in flight is dropped now and rendered after the export.
  if (state.inflight !== null || state.timer || state.wantRender || els.filmPanel.dataset.state === "rendering") state.wantRender = true;
  invalidate();
  state.exp = exp;
  clearNotice();
  els.progress.max = 1; els.progress.value = 0;
  lockForExport(true);
  exportStatus(exp);
  try {
    exp.writer = createPngWriter(w, h);
    const exposure = new Float32Array(w * h);
    for (let y = 0; y < h; y += EXPORT_STRIP) {
      const rows = Math.min(EXPORT_STRIP, h - y);
      exposure.set(io.stripExposure(bitmap, y, rows, snap.stops), y * w);
      await new Promise((r) => setTimeout(r, 0));   // let a cancel or a new photo in
      if (state.exp !== exp) return;
    }
    exp.exposure = exposure;
    sendExport(exp);
  } catch (e) {
    exportFailed(exp, e?.message ?? String(e));
  }
}

// Post the export once the worker has its stock (the normal lazy load path; "ready" calls back).
function sendExport(exp) {
  const s = exp.snap;
  if (s.stock !== state.loadedStock || state.model === "error") { requestLoad(s.stock); return; }
  if (state.model !== "ready") return;
  const exposure = exp.exposure;
  exp.exposure = null;
  try {
    worker.postMessage({
      type: "export", id: exp.id, stockId: s.stock, exposure, w: exp.w, h: exp.h,
      eref: s.eref, steps: s.steps, gain: s.gain, seed: s.seed, overrides: s.overrides,
    }, [exposure.buffer]);
  } catch (e) {
    exportFailed(exp, e?.message ?? String(e));
    return;
  }
  exp.posted = true;
  exp.tPosted = performance.now();
}

function exportBand(exp, m) {
  exp.bands++;
  const { dmin, dmax } = state.stocks.find((x) => x.id === exp.snap.stock);
  const gray = applyCurve(m.D, state.lut, dmin, dmax);
  // Writes are chained: each waits for the compressor to take the previous band.
  exp.writes = exp.writes.then(() => exp.writer.writeRows(gray));
  exp.writes.catch((e) => exportFailed(exp, e?.message ?? String(e)));
  exportStatus(exp);
}

async function exportDone(exp) {
  exp.posted = false;   // the worker's job is over: nothing to cancel there
  let blob;
  try {
    await exp.writes;
    blob = await exp.writer.finish();
  } catch (e) {
    exportFailed(exp, e?.message ?? String(e));
    return;
  }
  if (state.exp !== exp) return;   // cancelled while the PNG was being finished
  download(blob, `grain-${exp.snap.stock}-seed${exp.snap.seed}-${exp.w}x${exp.h}.png`);
  endExport(exp, { status: `Exported ${exp.w} × ${exp.h} px in ${formatDuration(performance.now() - exp.t0)}.` });
}

function cancelExport() {
  if (state.exp) endExport(state.exp, { status: "Export cancelled." });
}
function exportFailed(exp, message) {
  endExport(exp, { status: "The export did not finish.", notice: `The export did not finish: ${message}` });
}

// The one way an export ends (later calls for the same export do nothing): the worker job is
// cancelled if it is still running, the PNG writer is released, and the page is unlocked.
// A preview that was dropped or asked for meanwhile renders now.
function endExport(exp, { status, notice }) {
  if (state.exp !== exp) return;
  state.exp = null;
  if (exp.posted) worker.postMessage({ type: "cancel", id: exp.id });
  exp.posted = false;
  exp.writer?.abort();   // after a successful finish() this does nothing
  exp.exposure = null;
  lockForExport(false);
  if (notice) notify(notice);
  if (state.wantRender && canRender()) { state.wantRender = false; changed(); }
  say(status);
}

// ---------- previous-settings swap ----------
const pickSettings = (snap) => Object.fromEntries(SETTING_KEYS.map((k) => [k, snap[k] ?? null]));
const stockLabel = (id) => state.stocks.find((s) => s.id === id)?.label ?? id;
// Caption of the shown result; while a swap is shown it also says what differs from the newer settings.
function filmCaption() {
  const film = `Film: ${stockLabel(state.shown.stock)}`;
  if (!state.swapped || !state.prev || !sameSettings(state.shown, state.swapped)) return film;
  const labels = { ...SETTING_LABELS, ...Object.fromEntries(state.stocks.map((s) => [s.id, s.label])) };
  return `${film} · Previous: ${describeDiff(state.shown, state.prev, labels)}`;
}
function setSwapped(s) {
  state.swapped = s;
  els.prevBtn.setAttribute("aria-pressed", String(!!s));
  if (!s && state.shown) els.caption.textContent = filmCaption();
}
// What a swap goes to: "previous" is the last result fully displayed before the current settings.
// While the current settings are still rendering (never displayed), that is the shown result.
function swapTarget() {
  if (!state.shown || !state.stock) return null;
  return sameSettings(snapshot(state), state.shown) ? state.prev : state.shown;
}
function updatePrevButton() { els.prevBtn.disabled = !swapTarget(); }
// Current <-> previous: every control shows the swapped-in settings, and the normal change path
// serves the result (from the cache unless it was evicted or the region has moved since).
function swapSettings() {
  const target = swapTarget();
  if (!target) return;
  state.prev = snapshot(state);
  if (target.stock !== state.stock.id) selectStock(target.stock, target.eref);
  for (const k of ["eref", "stops", "steps", "gain", "umpp", "agit"]) { state[k] = target[k]; writeControl(k); }
  state.seed = target.seed; $("#seed").value = target.seed;
  setSwapped(state.swapped ? null : target);
  changed();
}

// ---------- wiring ----------
const picker = createRegionPicker(
  { frame: els.picker, canvas: els.pickerCanvas, box: els.box },
  { onRegion: (r) => setRegion(r), maxHeight: () => Math.max(220, window.innerHeight * 0.45) },
);

function wire() {
  buildFormatButtons();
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
    state.eref = state.erefByStock[state.stock.id] = stockEref(state.stock);
    state.umpp = state.stock.knobs.UM_PER_PX; state.agit = state.stock.knobs.AGITATION;
    writeControl("eref"); writeControl("umpp"); writeControl("agit"); changed();
  });
  document.querySelectorAll("button[data-size]").forEach((b) => b.addEventListener("click", () => setSquare(+b.dataset.size)));
  els.native.addEventListener("click", () => setSquare(64));
  $("#zoom-1x").addEventListener("click", () => { state.zoom = 1; applyZoom(); });
  $("#zoom-2x").addEventListener("click", () => { state.zoom = 2; applyZoom(); });
  els.save.addEventListener("click", savePng);
  els.copy.addEventListener("click", copySettings);
  els.exportBtn.addEventListener("click", openExportConfirm);
  $("#export-start").addEventListener("click", startExport);
  $("#export-no").addEventListener("click", closeExportConfirm);
  els.exportConfirm.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); closeExportConfirm(); } });
  els.exportCancel.addEventListener("click", cancelExport);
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
  els.prevBtn.addEventListener("click", swapSettings);
  document.addEventListener("keydown", (e) => {
    if (e.key?.toLowerCase() !== "p" || e.repeat || e.isComposing || modified(e) || !pageLevel(e.target)) return;
    if (els.prevBtn.disabled || state.exp) return;
    e.preventDefault(); swapSettings();
  });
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
  // Desktop only: phones and tablets get a plain note. Not #notice, which opening a photo clears.
  if (matchMedia("(pointer: coarse) and (hover: none)").matches) $("#desktop-note").hidden = false;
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
      if (state.exp) exportFailed(state.exp, e.message || "the render worker stopped");
      notify(`The render worker stopped: ${e.message || "unknown error"}`);
    };
  } catch {
    // No fallback to a plain-URL worker: that would run without the page's CSP.
    modelFailed();
    notify("This browser cannot start the grain model (it needs module Web Workers and WebAssembly). Try a current Chrome, Edge or Firefox.");
    return;
  }
  say("Loading the grain model...");
  requestLoad(state.stock.id);
}

function modelFailed() {
  state.workerFailed = true;
  state.model = "error"; els.app.dataset.model = "error";
  els.stock.disabled = true;      // loadStock would have no worker to talk to
  updateExportBtn();
  say("The grain model is not loaded.");
}
init();
