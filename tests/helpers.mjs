// Shared test helpers (not a *.test.mjs file, so `node --test` does not run it).
// Node-only: reads fixtures from tests/fixtures/ and tables from web/models/.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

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
