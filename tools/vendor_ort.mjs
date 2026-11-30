// Re-vendor onnxruntime-web into web/vendor/ort/ (WASM-only build, no CDN at
// runtime). Usage: npm install --save-dev --save-exact onnxruntime-web@<ver>
// && node tools/vendor_ort.mjs. Writes the file list + sizes to stdout; keep
// web/vendor/ort/README.md in sync by hand.
import { copyFileSync, mkdirSync, statSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../node_modules/onnxruntime-web/dist/", import.meta.url));
const DST = fileURLToPath(new URL("../web/vendor/ort/", import.meta.url));
// ort.wasm.min.mjs is the "extern wasm" ES bundle: it dynamic-imports the
// emscripten loader and fetches the .wasm from env.wasm.wasmPaths.
const FILES = ["ort.wasm.min.mjs", "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"];

const pkg = JSON.parse(readFileSync(new URL("../node_modules/onnxruntime-web/package.json", import.meta.url), "utf8"));
mkdirSync(DST, { recursive: true });
for (const f of FILES) {
  copyFileSync(SRC + f, DST + f);
  console.log(`${f}\t${statSync(DST + f).size}`);
}
// The npm package ships no LICENSE file; web/vendor/ort/LICENSE (MIT,
// Microsoft) is maintained by hand and must stay.
if (!existsSync(DST + "LICENSE")) console.warn("WARNING: web/vendor/ort/LICENSE missing");
console.log(`onnxruntime-web ${pkg.version}`);
