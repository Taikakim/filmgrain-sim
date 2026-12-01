// Image decoding and crop extraction for the UI (main thread). For previews the main
// thread never builds a full-image exposure array: it keeps the decoded ImageBitmap
// and converts only the crop that one render needs (region +/- MARGIN, clipped). The
// whole-photo export is the one exception: it assembles the full exposure from
// row strips (stripExposure) and hands it to the worker.
import { imageToExposure } from "./exposure.js";
import { MARGIN } from "./pipeline.js";

export const MIN_SIDE = 128;              // Stage A needs crops >= 97 px; keep a clear floor
export const MAX_PIXELS = 40_000_000;     // above this the user is asked to downscale
export const DOWNSCALE_PIXELS = 24_000_000;
export const UM_PER_PX = 5.9;             // the model's training pixel pitch
export const PRESET_MAX_PIXELS = 120_000_000; // rescale presets refuse anything larger
// Film formats for the rescale presets: `mm` is the frame's long side.
export const FORMATS = [
  { id: "super8", label: "Super 8", mm: 5.79 },
  { id: "16mm", label: "16 mm", mm: 10.26 },
  { id: "35mm", label: "35 mm", mm: 36 },
  { id: "6x7", label: "6\u00d77", mm: 70 },
];

export class DecodeError extends Error {}

/**
 * Decode a file. With `size` the browser decodes straight to that (displayed,
 * i.e. EXIF-oriented) size, so a huge photo is never held at full resolution.
 * @returns {Promise<ImageBitmap>} decoded with the EXIF orientation applied
 */
export async function decodeFile(file, size) {
  const opts = { imageOrientation: "from-image" };
  if (size) Object.assign(opts, { resizeWidth: size.w, resizeHeight: size.h, resizeQuality: "high" });
  try {
    return await createImageBitmap(file, opts);
  } catch (e) {
    throw new DecodeError(`could not decode "${file.name ?? "image"}": ${e?.message ?? e}`);
  }
}

/** EXIF orientation (1..8) from a JPEG APP1 payload ("Exif\0\0" + TIFF), or 1. */
function exifOrientation(b, start, end) {
  const t = start + 6;                                    // TIFF header
  if (t + 8 > end) return 1;
  const le = b[t] === 0x49;                               // "II" little, "MM" big endian
  if (!le && b[t] !== 0x4d) return 1;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (o) => v.getUint16(o, le), u32 = (o) => v.getUint32(o, le);
  const ifd = t + u32(t + 4);
  if (ifd + 2 > end) return 1;
  const n = u16(ifd);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + 12 * i;
    if (e + 12 > end) break;
    if (u16(e) === 0x0112) { const o = u16(e + 8); return o >= 1 && o <= 8 ? o : 1; }
  }
  return 1;
}

/** Displayed size from the first bytes of a PNG or JPEG, or null. */
function sizeFromHeader(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[12] === 0x49 && b[13] === 0x48 && b[14] === 0x44 && b[15] === 0x52) { // PNG, IHDR first
    const width = v.getUint32(16), height = v.getUint32(20);
    return width && height ? { width, height } : null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {  // JPEG: walk the marker segments
    let o = 2, orientation = 1;
    while (o + 4 <= b.length) {
      if (b[o] !== 0xff) return null;
      const m = b[o + 1];
      if (m === 0xff) { o++; continue; }                  // fill byte
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { o += 2; continue; } // no length
      const len = v.getUint16(o + 2);
      if (m === 0xe1 && o + 10 <= b.length && b[o + 4] === 0x45 && b[o + 5] === 0x78 && b[o + 6] === 0x69 && b[o + 7] === 0x66) {
        orientation = exifOrientation(b, o + 4, Math.min(b.length, o + 2 + len));
      }
      const sof = m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
      if (sof) {
        if (o + 9 > b.length) return null;
        const height = v.getUint16(o + 5), width = v.getUint16(o + 7);
        if (!width || !height) return null;
        return orientation >= 5 ? { width: height, height: width } : { width, height };
      }
      if (m === 0xd9 || m === 0xda) return null;          // end / scan before any frame header
      o += 2 + len;
    }
  }
  return null;
}

/** Last resort for other formats: let an <img> read the header. */
function sizeFromImg(file) {
  if (typeof document === "undefined" || typeof URL?.createObjectURL !== "function") return Promise.resolve(null);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    const done = (r) => { URL.revokeObjectURL(url); img.src = ""; resolve(r); };
    img.onload = () => done(img.naturalWidth && img.naturalHeight ? { width: img.naturalWidth, height: img.naturalHeight } : null);
    img.onerror = () => done(null);
    img.src = url;
  });
}

/**
 * Displayed (EXIF-oriented) pixel size of an image file WITHOUT decoding it:
 * PNG IHDR and JPEG SOF are parsed from the first bytes (JPEG orientation from
 * EXIF); other formats go through an <img>. Returns null when unknown.
 * @param {Blob} file
 * @returns {Promise<{width: number, height: number} | null>}
 */
export async function probeImageSize(file) {
  try {
    const head = new Uint8Array(await file.slice(0, 1 << 20).arrayBuffer());
    const s = sizeFromHeader(head);
    if (s) return s;
  } catch { /* fall through to the <img> probe */ }
  return sizeFromImg(file);
}

/** Size that keeps the aspect ratio and lands at about `pixels` pixels. */
export function downscaleSize(w, h, pixels = DOWNSCALE_PIXELS) {
  const s = Math.sqrt(pixels / (w * h));
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

/** Physical size in mm (unrounded) of a `w` x `h` px image at `umpp` µm per pixel. */
export function physicalSizeMm(w, h, umpp = UM_PER_PX) {
  return { w: (w * umpp) / 1000, h: (h * umpp) / 1000 };
}

/**
 * Pixel size of the same photo on a frame whose long side is `mm` millimetres, at the
 * model's pixel pitch: the long side becomes round(mm * 1000 / UM_PER_PX), aspect kept.
 */
export function formatSize(w, h, mm) {
  const long = Math.round((mm * 1000) / UM_PER_PX);
  const short = (s, l) => Math.max(1, Math.round((s * long) / l));
  return w >= h ? { w: long, h: short(h, w) } : { w: short(w, h), h: long };
}

export function resizeBitmap(bitmap, w, h) {
  return createImageBitmap(bitmap, { resizeWidth: w, resizeHeight: h, resizeQuality: "high" });
}

/** Crop rectangle for a region: region +/- MARGIN, clipped to the image. */
export function cropRect(region, w, h, margin = MARGIN) {
  const [y0, y1, x0, x1] = region;
  const ya = Math.max(0, y0 - margin), yb = Math.min(h, y1 + margin);
  const xa = Math.max(0, x0 - margin), xb = Math.min(w, x1 + margin);
  return { ya, yb, xa, xb, w: xb - xa, h: yb - ya, region: [y0 - ya, y1 - ya, x0 - xa, x1 - xa] };
}

function readRGBA(bitmap, sx, sy, sw, sh) {
  const canvas = typeof OffscreenCanvas === "function"
    ? new OffscreenCanvas(sw, sh)
    : Object.assign(document.createElement("canvas"), { width: sw, height: sh });
  const g = canvas.getContext("2d", { willReadFrequently: true });
  g.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  return g.getImageData(0, 0, sw, sh).data;
}

/**
 * Exposure of the crop one render needs (stops applied here).
 * @returns {{exposure: Float32Array, w: number, h: number, region: number[], rect: object}}
 *   `region` is the requested region shifted into crop coordinates.
 */
export function cropExposure(bitmap, region, stops) {
  const rect = cropRect(region, bitmap.width, bitmap.height);
  const rgba = readRGBA(bitmap, rect.xa, rect.ya, rect.w, rect.h);
  return { exposure: imageToExposure(rgba, rect.w, rect.h, stops), w: rect.w, h: rect.h, region: rect.region, rect };
}

/**
 * Exposure of rows [y0, y0 + rows) across the whole width (stops applied): one strip of
 * a whole-photo export, which reads the photo strip by strip, never through one canvas
 * the size of the photo.
 * @returns {Float32Array} rows * bitmap.width, row-major
 */
export function stripExposure(bitmap, y0, rows, stops) {
  const w = bitmap.width;
  return imageToExposure(readRGBA(bitmap, 0, y0, w, rows), w, rows, stops);
}

/** Linear luminance (0..1) -> sRGB-encoded 0..255. */
export function srgbEncode(l) {
  const c = !(l > 0) ? 0 : l >= 1 ? 1 : l; // NaN -> 0
  const v = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(v * 255);
}

/**
 * The "Original" view of a region: plain B&W of the photo (Rec.709 luma of the
 * linearised pixels, sRGB-encoded, no print curve, no exposure shift).
 * @returns {{gray: Uint8ClampedArray, w: number, h: number}} gray is w*h
 */
export function originalGray(bitmap, region) {
  const [y0, y1, x0, x1] = region;
  const w = x1 - x0, h = y1 - y0;
  const lin = imageToExposure(readRGBA(bitmap, x0, y0, w, h), w, h, 0);
  const gray = new Uint8ClampedArray(w * h);
  for (let i = 0; i < gray.length; i++) gray[i] = srgbEncode(lin[i]);
  return { gray, w, h };
}
