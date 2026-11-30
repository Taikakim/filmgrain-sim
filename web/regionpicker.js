// Rectangle picker drawn over the displayed photo.
//   drag  -> rectangle from the press point to the pointer, snapped with snapRegion
//   click -> the current size, centred on the click, snapped
//   arrows (frame focused) -> move the rectangle by one 64 px tile
// The photo itself is drawn into `canvas` at display size (a ~24 MP bitmap is
// never copied at full size). Region objects are [y0, y1, x0, x1] in image px.
import { snapRegion } from "./sampler.js";

export const TILE = 64;
export const MAX_REGION = 1024;   // 1024^2 takes about 16 s at 8 steps (docs/VERIFICATION.md); larger is untested (Stage A memory)

/** snapRegion plus the size cap, returned as [y0, y1, x0, x1]. */
export function snapToArray(rect, imgW, imgH) {
  const r = snapRegion(rect, imgW, imgH);
  return [r.y0, Math.min(r.y1, r.y0 + MAX_REGION), r.x0, Math.min(r.x1, r.x0 + MAX_REGION)];
}

/** Centred region of `size` px (tile multiple, clamped to the image). */
export function centredRegion(size, imgW, imgH, centre = [imgW / 2, imgH / 2]) {
  return snapToArray({ x: centre[0] - size / 2, y: centre[1] - size / 2, w: size, h: size }, imgW, imgH);
}

/**
 * @param {{frame: HTMLElement, canvas: HTMLCanvasElement, box: HTMLElement}} el
 * @param {{onRegion: (region: number[]) => void, maxHeight?: () => number}} opts
 */
export function createRegionPicker(el, opts) {
  const { frame, canvas, box } = el;
  let bitmap = null;
  let region = null;       // committed
  let live = null;         // being dragged
  let scale = 1;           // CSS px per image px
  let drag = null;

  const dims = () => [bitmap.width, bitmap.height];

  function layout() {
    if (!bitmap) return;
    const avail = frame.parentElement.clientWidth || bitmap.width;
    const maxH = opts.maxHeight?.() ?? Infinity;
    scale = Math.min(avail / bitmap.width, maxH / bitmap.height, 1);
    const cssW = Math.max(1, Math.round(bitmap.width * scale));
    const cssH = Math.max(1, Math.round(bitmap.height * scale));
    scale = cssW / bitmap.width;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    const g = canvas.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    drawBox();
  }

  function drawBox() {
    const r = live ?? region;
    box.hidden = !r || !bitmap;
    if (box.hidden) return;
    const [y0, y1, x0, x1] = r;
    box.style.left = `${x0 * scale}px`;
    box.style.top = `${y0 * scale}px`;
    box.style.width = `${(x1 - x0) * scale}px`;
    box.style.height = `${(y1 - y0) * scale}px`;
    box.dataset.size = `${x1 - x0} × ${y1 - y0}`;
  }

  function toImage(e) {
    const r = canvas.getBoundingClientRect();
    const [w, h] = dims();
    const x = ((e.clientX - r.left) / r.width) * w;
    const y = ((e.clientY - r.top) / r.height) * h;
    return [Math.min(w, Math.max(0, x)), Math.min(h, Math.max(0, y))];
  }

  const commit = (r) => { region = r; live = null; drawBox(); opts.onRegion(r); };

  frame.addEventListener("pointerdown", (e) => {
    if (!bitmap || e.button !== 0) return;
    frame.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, start: toImage(e), sx: e.clientX, sy: e.clientY, moved: false };
    frame.focus({ preventScroll: true });
    e.preventDefault();
  });
  frame.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 5) return;
    drag.moved = true;
    const [x, y] = toImage(e);
    const [sx, sy] = drag.start;
    live = snapToArray({ x: Math.min(sx, x), y: Math.min(sy, y), w: Math.abs(x - sx), h: Math.abs(y - sy) }, ...dims());
    drawBox();
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    if (frame.hasPointerCapture(e.pointerId)) frame.releasePointerCapture(e.pointerId);
    if (e.type === "pointercancel") { live = null; drawBox(); return; }
    if (d.moved) { if (live) commit(live); else drawBox(); return; }
    const [w, h] = dims();
    const [rw, rh] = region ? [region[3] - region[2], region[1] - region[0]] : [256, 256];
    const [cx, cy] = d.start;
    commit(snapToArray({ x: cx - rw / 2, y: cy - rh / 2, w: rw, h: rh }, w, h));
  };
  frame.addEventListener("pointerup", end);
  frame.addEventListener("pointercancel", end);

  frame.addEventListener("keydown", (e) => {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!step || !bitmap || !region) return;
    e.preventDefault();
    const [w, h] = dims();
    const [y0, y1, x0, x1] = region;
    commit(snapToArray({ x: x0 + step[0] * TILE, y: y0 + step[1] * TILE, w: x1 - x0, h: y1 - y0 }, w, h));
  });

  new ResizeObserver(() => layout()).observe(frame.parentElement);

  return {
    setImage(bm) { bitmap = bm; region = null; live = null; frame.hidden = !bm; layout(); },
    setRegion(r) { region = r; live = null; drawBox(); },
    getRegion: () => region,
    relayout: layout,
  };
}
