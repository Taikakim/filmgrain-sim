// Streaming 8-bit grayscale PNG writer for the whole-photo export: no canvas
// (browsers cap canvas size). Rows arrive band by band; each row gets filter
// byte 0 and goes through CompressionStream("deflate") (zlib format), whose
// output is cut into IDAT chunks of at most 1 MiB. Raw rows are not kept;
// only the compressed chunks are held until finish() builds the Blob.
// Runs in browsers and Node >= 22 (CompressionStream and Blob are global).

const SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const IDAT_MAX = 1 << 20; // bytes of compressed data per IDAT chunk

let CRC_TABLE = null;

function crcTable() {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  return CRC_TABLE;
}

/** Continue a running CRC (pre-/post-inversion done by the caller). */
function crcUpdate(c, bytes) {
  const t = crcTable();
  for (let i = 0; i < bytes.length; i++) c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return c;
}

/** CRC-32 (ISO 3309 / PNG), as an unsigned 32-bit number. */
export function crc32(bytes) {
  return (crcUpdate(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

const TYPE_BYTES = (type) => new Uint8Array([...type].map((ch) => ch.charCodeAt(0)));

/** One PNG chunk as Blob parts: length + type, data, CRC over type + data. */
function chunkParts(type, data) {
  const head = new Uint8Array(8);
  const typeBytes = TYPE_BYTES(type);
  new DataView(head.buffer).setUint32(0, data.length);
  head.set(typeBytes, 4);
  const tail = new Uint8Array(4);
  const c = crcUpdate(crcUpdate(0xffffffff, typeBytes), data);
  new DataView(tail.buffer).setUint32(0, (c ^ 0xffffffff) >>> 0);
  return [head, data, tail];
}

const posInt = (v) => Number.isInteger(v) && v > 0 && v <= 0x7fffffff;

/**
 * @param {number} w width in px
 * @param {number} h height in px
 * @returns {{writeRows(gray: Uint8Array): Promise<void>, finish(): Promise<Blob>, abort(): void}}
 *   writeRows takes whole rows (length a multiple of w, row-major) and resolves once the
 *   compressor has accepted them (back-pressure); the input may be reused right after the call.
 */
export function createPngWriter(w, h) {
  if (!posInt(w) || !posInt(h)) throw new Error(`bad PNG size ${w} x ${h}`);

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr[8] = 8; // bit depth; colour type 0 (gray), compression 0, filter 0, interlace 0
  const parts = [SIGNATURE, ...chunkParts("IHDR", ihdr)];

  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  let stage = new Uint8Array(IDAT_MAX); // compressed bytes waiting for their IDAT chunk
  let staged = 0;
  let rows = 0;
  let state = "open"; // "open" | "finishing" | "done" | "aborted"
  let failure = null;

  function emitIdat() {
    if (staged === 0) return;
    // A Blob per chunk lets the browser keep finished chunks out of the JS heap.
    parts.push(new Blob(chunkParts("IDAT", staged === IDAT_MAX ? stage : stage.slice(0, staged))));
    stage = new Uint8Array(IDAT_MAX);
    staged = 0;
  }

  // Drain the compressor concurrently with writes, so writer.write() can complete.
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || state === "aborted") break;
      let off = 0;
      while (off < value.length) {
        const n = Math.min(value.length - off, IDAT_MAX - staged);
        stage.set(value.subarray(off, off + n), staged);
        staged += n;
        off += n;
        if (staged === IDAT_MAX) emitIdat();
      }
    }
  })();
  pump.catch((e) => { failure ??= e; }); // surfaced by writeRows/finish; never unhandled

  const checkLive = () => {
    if (state === "aborted") throw new Error("PNG writer aborted");
    if (failure) throw failure;
  };
  const checkOpen = () => {
    checkLive();
    if (state !== "open") throw new Error("PNG writer already finished");
  };

  return {
    async writeRows(gray) {
      checkOpen();
      if (gray.length % w !== 0) throw new Error(`row data length ${gray.length} is not a multiple of width ${w}`);
      const n = gray.length / w;
      if (rows + n > h) throw new Error(`writing ${n} rows at row ${rows} goes beyond height ${h}`);
      rows += n;
      const raw = new Uint8Array(n * (w + 1)); // filter byte 0 (None) per row
      for (let y = 0; y < n; y++) raw.set(gray.subarray(y * w, (y + 1) * w), y * (w + 1) + 1);
      await writer.write(raw);
      checkLive();
    },

    async finish() {
      checkOpen();
      if (rows !== h) throw new Error(`only ${rows} of ${h} rows written`);
      state = "finishing";
      await writer.close();
      await pump;
      checkLive();
      emitIdat();
      parts.push(...chunkParts("IEND", new Uint8Array(0)));
      state = "done";
      return new Blob(parts, { type: "image/png" });
    },

    abort() {
      if (state === "done" || state === "aborted") return;
      state = "aborted";
      writer.abort(new Error("PNG writer aborted")).catch(() => {});
      parts.length = 0;
      stage = null;
    },
  };
}
