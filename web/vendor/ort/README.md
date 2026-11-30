# Vendored onnxruntime-web

- Package: `onnxruntime-web` **1.31.1** (npm; published 2026-10-26; same
  version as the `onnxruntime-node` used by the Node tests).
- License: MIT, Copyright (c) Microsoft Corporation. The npm package ships no
  LICENSE file (the MIT notice is in the header of `ort.wasm.min.mjs`); the
  `LICENSE` here is the standard MIT text with that copyright holder.
- Build: WASM-only, single-threaded use (`ort.env.wasm.numThreads = 1`,
  `proxy = false`). No WebGPU / WebGL / JSEP / JSPI / asyncify variants are
  vendored, and nothing is loaded from a CDN at runtime.

| file | bytes | role |
| --- | ---: | --- |
| `ort.wasm.min.mjs` | 53725 | ORT Web ES module (`dist/ort.wasm.min.mjs`, the extern-wasm build); imported by `web/worker.js` |
| `ort-wasm-simd-threaded.mjs` | 24738 | emscripten loader, dynamic-imported from `wasmPaths` |
| `ort-wasm-simd-threaded.wasm` | 14848852 | ORT WASM runtime (SIMD; used with 1 thread as well) |
| `LICENSE` | 1073 | MIT text |

Why the "threaded" file name for a single-thread setup: ORT Web 1.31 ships one
non-JSEP WASM runtime, built with thread support; with `numThreads = 1` (and no
cross-origin isolation, which GitHub Pages cannot provide) it never spawns
sub-workers or needs `SharedArrayBuffer`.

## Re-vendoring

```
npm install --save-dev --save-exact onnxruntime-web@<version>   # pick a version >= 2 weeks old
node tools/vendor_ort.mjs                                       # copies the three files, prints sizes
```

Then update the version and sizes above, and re-run `npm test` and
`npx playwright test`.
