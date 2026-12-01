// Shared test helpers (not a *.test.mjs file, so `node --test` does not run it).
// Node-only: reads fixtures from tests/fixtures/ and tables from web/models/.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

const FIXTURES = new URL("./fixtures/", import.meta.url);
const MODELS = new URL("../web/models/", import.meta.url);

function readBytes(url) {
  return readFileSync(fileURLToPath(url));
}

// Copy into a fresh, offset-0 ArrayBuffer: Buffer.buffer may be a shared pool
// with an arbitrary byteOffset, which breaks Float32Array alignment.
function freshBuffer(buf) {
  const ab = new ArrayBuffer(buf.length);
  new Uint8Array(ab).set(buf);
  return ab;
}

/** Little-endian float32, C order. */
export function readF32(name) {
  const ab = freshBuffer(readBytes(new URL(name, FIXTURES)));
  if (ab.byteLength % 4 !== 0) throw new Error(`${name}: size not a multiple of 4`);
  const le = new DataView(ab);
  const out = new Float32Array(ab.byteLength / 4);
  for (let i = 0; i < out.length; i++) out[i] = le.getFloat32(i * 4, true);
  return out;
}

export function readU8(name) {
  return new Uint8Array(freshBuffer(readBytes(new URL(name, FIXTURES))));
}

export function readJSON(name) {
  return JSON.parse(readBytes(new URL(name, FIXTURES)).toString("utf8"));
}

export function readModelJSON(name) {
  return JSON.parse(readBytes(new URL(name, MODELS)).toString("utf8"));
}

// ---- PNG parsing (test-side reference decoder) ----

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
let crcTable = null;

function refCrc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Parse an 8-bit grayscale PNG: checks the signature, verifies every chunk
 * CRC (throws on mismatch), inflates the concatenated IDAT with node:zlib and
 * undoes PNG filter types 0-4. Also returns the chunk list for structural checks.
 * @returns {{width, height, colorType, bitDepth, gray: Uint8Array, chunks: {type, length}[]}}
 */
export function parsePng(bytes) {
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIG[i]) throw new Error("bad PNG signature");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks = [];
  const idat = [];
  let ihdr = null;
  let pos = 8;
  let sawEnd = false;
  while (pos < bytes.length) {
    if (pos + 12 > bytes.length) throw new Error("truncated chunk header");
    const len = dv.getUint32(pos);
    const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
    if (pos + 12 + len > bytes.length) throw new Error(`truncated ${type} chunk`);
    const crcStored = dv.getUint32(pos + 8 + len);
    const crcGot = refCrc32(bytes.subarray(pos + 4, pos + 8 + len));
    if (crcStored !== crcGot) throw new Error(`CRC mismatch in ${type} chunk at ${pos}`);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    chunks.push({ type, length: len });
    if (type === "IHDR") {
      const h = new DataView(data.buffer, data.byteOffset, data.byteLength);
      ihdr = {
        width: h.getUint32(0), height: h.getUint32(4), bitDepth: data[8], colorType: data[9],
        compression: data[10], filter: data[11], interlace: data[12],
      };
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      sawEnd = true;
      pos += 12 + len;
      break;
    }
    pos += 12 + len;
  }
  if (!ihdr || chunks[0].type !== "IHDR") throw new Error("IHDR must be first");
  if (!sawEnd || pos !== bytes.length) throw new Error("missing IEND or trailing bytes");
  if (ihdr.bitDepth !== 8 || ihdr.colorType !== 0 || ihdr.interlace !== 0) {
    throw new Error("parsePng supports only 8-bit grayscale, non-interlaced");
  }
  const { width: w, height: h } = ihdr;
  const raw = new Uint8Array(inflateSync(Buffer.concat(idat)));
  if (raw.length !== h * (w + 1)) throw new Error(`inflated ${raw.length} bytes, want ${h * (w + 1)}`);
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (w + 1)];
    const src = raw.subarray(y * (w + 1) + 1, (y + 1) * (w + 1));
    const row = gray.subarray(y * w, (y + 1) * w);
    const up = y > 0 ? gray.subarray((y - 1) * w, y * w) : new Uint8Array(w);
    for (let x = 0; x < w; x++) {
      const a = x > 0 ? row[x - 1] : 0, b = up[x], c = x > 0 ? up[x - 1] : 0;
      let pred;
      switch (ft) {
        case 0: pred = 0; break;
        case 1: pred = a; break;
        case 2: pred = b; break;
        case 3: pred = (a + b) >> 1; break;
        case 4: pred = paeth(a, b, c); break;
        default: throw new Error(`bad filter type ${ft} on row ${y}`);
      }
      row[x] = (src[x] + pred) & 0xff;
    }
  }
  return { width: w, height: h, colorType: ihdr.colorType, bitDepth: ihdr.bitDepth, gray, chunks };
}
