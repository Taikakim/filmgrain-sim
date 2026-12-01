import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { parsePng } from "./helpers.mjs";
import { createPngWriter, crc32 } from "../web/png.js";

async function blobBytes(blob) {
  return new Uint8Array(await blob.arrayBuffer());
}

function gradient(w, h) {
  const g = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[y * w + x] = (x * 7 + y * 11) & 0xff;
  return g;
}

test("crc32 of 'IEND' is the standard IEND CRC", () => {
  assert.equal(crc32(new TextEncoder().encode("IEND")), 0xae426082);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test("37 x 23 gradient in three uneven writeRows calls round-trips exactly", async () => {
  const w = 37, h = 23;
  const g = gradient(w, h);
  const png = createPngWriter(w, h);
  await png.writeRows(g.subarray(0, 5 * w));
  await png.writeRows(g.subarray(5 * w, 16 * w));
  await png.writeRows(g.subarray(16 * w));
  const blob = await png.finish();
  assert.equal(blob.type, "image/png");
  const bytes = await blobBytes(blob);
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  // IHDR: length 13, width, height, depth 8, colour type 0, compression/filter/interlace 0.
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(dv.getUint32(8), 13);
  assert.equal(String.fromCharCode(...bytes.subarray(12, 16)), "IHDR");
  assert.deepEqual([dv.getUint32(16), dv.getUint32(20), ...bytes.subarray(24, 29)], [w, h, 8, 0, 0, 0, 0]);
  const p = parsePng(bytes); // verifies every chunk CRC, inflates IDAT, undoes filters
  assert.equal(p.width, w);
  assert.equal(p.height, h);
  assert.equal(p.bitDepth, 8);
  assert.equal(p.colorType, 0);
  assert.deepEqual(p.chunks.map((c) => c.type).filter((t, i, a) => a[i - 1] !== t), ["IHDR", "IDAT", "IEND"]);
  assert.deepEqual(p.gray, g);
});

test("finish rejects when fewer than h rows were written", async () => {
  const w = 37, h = 23;
  const png = createPngWriter(w, h);
  await png.writeRows(gradient(w, 22));
  await assert.rejects(png.finish(), /22.*23|rows/);
});

test("abort then finish rejects", async () => {
  const w = 37, h = 23;
  const png = createPngWriter(w, h);
  await png.writeRows(gradient(w, 10));
  png.abort();
  await assert.rejects(png.finish(), /abort/i);
  await assert.rejects(png.writeRows(gradient(w, 1)), /abort/i);
});

test("writeRows rejects partial rows and rows beyond h", async () => {
  const png = createPngWriter(10, 3);
  await assert.rejects(png.writeRows(new Uint8Array(15)), /multiple/);
  await png.writeRows(new Uint8Array(20));
  await assert.rejects(png.writeRows(new Uint8Array(20)), /beyond|exceed|too many/i);
  png.abort();
});

test("incompressible data is split into IDAT chunks of at most 1 MiB", async () => {
  const w = 1200, h = 1000; // ~1.2 MB of noise -> at least two IDAT chunks
  const g = new Uint8Array(w * h);
  let s = 12345;
  for (let i = 0; i < g.length; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    g[i] = s >>> 24;
  }
  const png = createPngWriter(w, h);
  for (let y = 0; y < h; y += 137) await png.writeRows(g.subarray(y * w, Math.min(h, y + 137) * w));
  const p = parsePng(await blobBytes(await png.finish()));
  const idat = p.chunks.filter((c) => c.type === "IDAT");
  assert.ok(idat.length >= 2, `${idat.length} IDAT chunks`);
  for (const c of idat) assert.ok(c.length > 0 && c.length <= 1 << 20, `IDAT of ${c.length} bytes`);
  assert.deepEqual(p.gray, g);
});

// The test-side decoder is reused by later e2e checks: prove it undoes all five filters.
test("parsePng undoes filter types 0-4 and rejects a bad CRC", () => {
  const w = 6, h = 5;
  const img = gradient(w, h).map((v, i) => (v * 31 + i * i) & 0xff);
  const raw = new Uint8Array(h * (w + 1));
  for (let y = 0; y < h; y++) {
    const ft = y; // rows use filters 0, 1, 2, 3, 4
    raw[y * (w + 1)] = ft;
    for (let x = 0; x < w; x++) {
      const a = x > 0 ? img[y * w + x - 1] : 0;
      const b = y > 0 ? img[(y - 1) * w + x] : 0;
      const c = x > 0 && y > 0 ? img[(y - 1) * w + x - 1] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const pred = [0, a, b, (a + b) >> 1, paeth][ft];
      raw[y * (w + 1) + 1 + x] = (img[y * w + x] - pred) & 0xff;
    }
  }
  const chunk = (type, data) => {
    const td = new Uint8Array(4 + data.length);
    td.set(new TextEncoder().encode(type));
    td.set(data, 4);
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    out.set(td, 4);
    dv.setUint32(8 + data.length, crc32(td));
    return out;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, w);
  new DataView(ihdr.buffer).setUint32(4, h);
  ihdr[8] = 8;
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr), chunk("IDAT", new Uint8Array(deflateSync(raw))), chunk("IEND", new Uint8Array(0)),
  ];
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((o, p) => (bytes.set(p, o), o + p.length), 0);
  assert.deepEqual(parsePng(bytes).gray, img);
  bytes[8 + 25 + 8 + 2] ^= 1; // a byte of IDAT data (after signature, IHDR chunk, IDAT header)
  assert.throws(() => parsePng(bytes), /CRC/);
});
