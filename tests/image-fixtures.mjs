// Image fixtures generated at test time, no dependencies: a tiny PNG encoder
// (node:zlib) for grayscale / RGB, and EXIF byte surgery for JPEGs.
import { deflateSync } from "node:zlib";

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/**
 * @param {number} w
 * @param {number} h
 * @param {1|3} channels 1 = grayscale, 3 = RGB (8 bit)
 * @param {(y: number, row: Uint8Array) => void} fillRow fills w*channels bytes
 * @returns {Buffer} PNG file
 */
export function encodePNG(w, h, channels, fillRow) {
  const stride = w * channels;
  const raw = Buffer.alloc((stride + 1) * h); // filter byte 0 (None) per row
  const row = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    fillRow(y, row);
    raw.set(row, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = channels === 1 ? 0 : 2; // bit depth 8; colour type gray / RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Smooth ramp plus a coarse checker, so crops are neither flat nor periodic. */
const tone = (x, y) => Math.min(255, Math.round(40 + 150 * (x / 400) % 150 + (((x >> 5) + (y >> 5)) & 1) * 40 + (y % 97) * 0.3));

export function grayPNG(w, h) {
  return encodePNG(w, h, 1, (y, row) => { for (let x = 0; x < w; x++) row[x] = tone(x, y); });
}
export function rgbPNG(w, h) {
  return encodePNG(w, h, 3, (y, row) => {
    for (let x = 0; x < w; x++) {
      const v = tone(x, y);
      row[3 * x] = v; row[3 * x + 1] = (v * 0.8) | 0; row[3 * x + 2] = 255 - v;
    }
  });
}
/** Cheap huge image: every row identical, so deflate makes it tiny. */
export function hugePNG(w, h) {
  const row0 = new Uint8Array(w);
  for (let x = 0; x < w; x++) row0[x] = 30 + ((x * 200) / w) | 0;
  return encodePNG(w, h, 1, (_y, row) => row.set(row0));
}

/**
 * Insert an EXIF APP1 segment (little-endian TIFF, one IFD0 entry: Orientation)
 * right after the JPEG SOI marker. Assumes the input has no EXIF segment yet
 * (true for canvas.toBlob output).
 */
export function withExifOrientation(jpeg, orientation) {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error("not a JPEG");
  const tiff = Buffer.alloc(8 + 2 + 12 + 4);
  tiff.write("II", 0, "latin1"); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);                       // one IFD entry
  tiff.writeUInt16LE(0x0112, 10);                 // tag Orientation
  tiff.writeUInt16LE(3, 12);                      // type SHORT
  tiff.writeUInt32LE(1, 14);                      // count
  tiff.writeUInt16LE(orientation, 18);            // value
  tiff.writeUInt32LE(0, 22);                      // no next IFD
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const seg = Buffer.alloc(4);
  seg[0] = 0xff; seg[1] = 0xe1; seg.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), seg, body, jpeg.subarray(2)]);
}

/** PNG whose IHDR claims w x h but whose pixel data is missing: no decoder can open it. */
export function headerOnlyPNG(w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    Buffer.from("0000ffff49444154deadbeef", "hex"), // truncated IDAT
  ]);
}

/** Minimal JPEG header (SOI + SOF0), enough for size probing; not decodable. */
export function headerOnlyJPEG(w, h) {
  const sof = Buffer.alloc(19);
  sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(17, 2); sof[4] = 8;
  sof.writeUInt16BE(h, 5); sof.writeUInt16BE(w, 7); sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof]);
}
