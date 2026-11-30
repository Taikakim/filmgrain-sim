# Grain Preview

A browser-based film-grain preview: open a photo in your browser and see how a film-grain model would render a chosen area of it, side by side with the original. Nothing to install, nothing is uploaded.

Status: early preview. Feedback is very welcome.

Designed and led by [Taikakim](https://github.com/Taikakim). The code, tests and documentation in this repository were written by Claude (Anthropic's AI model) under Taikakim's direction.

## What it is, and what it is not

* It is a **research preview** of a small neural network that was **distilled from a physical grain simulation**. It runs entirely in your browser, on your CPU.
* It is **not a calibrated emulation of any real film**. The three variants are named neutrally ("400 ISO traditional", "400 ISO traditional v2", "400 ISO tabular (experimental)") on purpose: they are loosely modelled on 400 ISO traditional-grain and tabular-grain black-and-white negatives, and are neither made by nor endorsed by any film maker. Settings outside what the model saw in training (the "Advanced" pixel size and agitation) are extrapolation, and the page labels them so.
* It is **black and white only**. A colour photo is converted to black and white first.
* It is **trained on renders of one photograph.** How well it generalises to other photographs has not been measured. Please see "How good is it" below before forming an opinion about film grain from it.

## Try it

**[https://taikakim.github.io/filmgrain-sim/](https://taikakim.github.io/filmgrain-sim/)**

## How to use it

1. Click **Choose a photo** (or drop a photo anywhere on the page), or **Try the sample photo**. JPEG and PNG work; photos over 40 MP offer to downscale to about 24 MP.
2. Drag a rectangle on the photo to choose the area to preview, or click to place the current size there (arrow keys move it one tile). Sizes are multiples of 64 px; **Native tile (64x64)** is the model's own tile size and the fastest thing to look at.
3. Pick a **Stock**, then adjust:
   * **Exposure shift** (stops): brighter or darker exposure of the negative before the grain is generated. **Exposure reference** (EREF) sets which light level the simulator treats as 1.0; every stock has its own default, and it rarely needs touching.
   * **Quality** (steps): more steps are slower and a little more faithful. **Preview** (the stock's default, 8 steps) and **High quality** (32 steps, grain strength 1.05) are one-click presets.
   * **Grain strength**: a flat factor on the generated grain, 0 means no grain.
   * **Seed**: the grain pattern. The same seed and settings always give the same grain; **New seed** gives a different one.
4. The film result appears next to the original. **Hold the space bar, or hold the Hold to compare button,** to flip the film panel to the original. 1x / 2x zoom is next to it.
5. **Save PNG** saves the film result of the chosen area. **Copy settings** copies the settings as JSON (see Feedback).

### A note on scale

The model works at **5.9 µm per pixel**, the pixel pitch it was trained at. A 6000 px wide photo is therefore about 35 mm wide (a 35 mm film frame is 36 mm wide), which is the one situation where the grain is meaningful as film grain, viewed at **100 %**. At any other pixel scale (a photo that has been downsized, or a small crop) the grain is the grain of a differently sized piece of film: that is extrapolation. The page shows how wide your photo is at the model's scale, and **Resample to a 36 mm-wide frame** resamples your photo to the size a 36 mm frame would have at 5.9 µm/px, so that 100 % view is meaningful.

## Limits, stated plainly

* **Previews up to 1024 x 1024 px.** The region picker stops there.
* **No full-frame rendering in v1.** The first stage of the model needs a few hundred bytes of memory per pixel; a full 6000 x 4000 frame needs gigabytes, more than a browser's WebAssembly can address. It is not "slow", it is not supported. (A tiled first stage would be needed; see `docs/VERIFICATION.md`.)
* **Speed.** One thread, plain WebAssembly (no GPU). Measured at 8 steps on one desktop CPU (Ryzen 9; Chromium and Firefox alike; see `docs/VERIFICATION.md`): **256 x 256 about 2 s, 512 x 512 about 5 s, 1024 x 1024 about 16 s.** Smaller regions should take under about 2 s (an upper bound from the 256 x 256 figure, not a separate measurement). Other machines were not measured; a phone or an older laptop is likely to be slower. More steps cost more time.
* **First load** downloads about 16 MB (the WebAssembly runtime, once, plus about 1 MB per stock).
* **Browsers.** Tested in Chromium and Firefox on Linux. **Safari/WebKit has not been tested** (the test browser could not be started on the development machine). Colour management of the photo preview is whatever your browser does.
* Black and white only, and no blending between stocks.

## How good is it (honest summary)

The model was checked against the physical simulator it was distilled from, with the project's statistical gates (grain level, grain size distribution, spectrum, tile seams, seed-to-seed spread, whether it copies training tiles), on parts of the training photograph that the model had not been trained on. The full tables, method and caveats are in [`docs/VERIFICATION.md`](docs/VERIFICATION.md). In plain language:

* **Preview (8 steps):** the two traditional-grain variants are **marginal**. "400 ISO traditional" misses two gates on average over seeds: the grain-size (granularity) error in its worst exposure bin is 5.8 % against a 5 % limit, and the low-frequency grain spectrum is 0.107 against 0.10. "400 ISO traditional v2" misses the granularity gate (6.2 %), and its low-frequency spectrum is just inside the limit on average but over it for 4 of 8 individual seeds. Overall grain level, exposure response (D-logE), tile seams and the copy-the-training-data test all pass.
* **High quality (32 steps):** both traditional variants pass every gate except the worst-bin granularity (5.3 % and 6.0 % against 5 %), and that one is close to what the measurement itself can resolve: two independent runs of the *simulator* differ by 3.6 % on this very metric. So read it as "not demonstrated to pass", not as a measured 6 % defect. Per seed, 7 of 8 individual renders are over that limit.
* The preview strengths (1.15) and the high-quality strength (1.05) were **tuned on the same data they are reported on**; the "pass" marks are therefore optimistic, and there is no separate validation set (there is only one photograph).
* **The third variant, "400 ISO tabular (experimental)" (internal name `B2`), is EXPERIMENTAL.** It rests on one small crop and a **validation strip of 4 tiles** (64 x 256 px), too little to judge most gates (most sit at or below their own noise floor). Where the evidence is usable, it is not good: its exposure response (D-logE) is off by **0.013 against a 0.01 limit** (about three times the noise floor, identical at every step count, so it is the model and not the sampler), its tile **seams are visible to the metric** (1.19 against 1.05; the simulator's own value on that strip is 1.16, so the gate could not be met by anything), and the **spread between seeds** is outside the allowed range at 8 steps. It does get the overall grain level right and does not copy training tiles. Treat it as a demonstration of the idea, not as a finished stock.
* Same renders in the browser and in native code: browser (WebAssembly) versus native ONNX Runtime differ by at most about 3e-7 in density; Chromium and Firefox gave byte-identical results for all 32 renders compared.

None of this says how close the result is to a *real* film. The reference is the project's own simulator, itself an approximation.

## Privacy

* **Everything happens in your browser.** Your photo is read locally, rendered by a worker thread in the page, and never uploaded. There is no server component, no account, no analytics.
* This is **enforced by the browser, not just promised**: the page ships a Content-Security-Policy that allows connections only to the page's own origin (`connect-src 'self'`), only same-origin scripts (no inline scripts), and no form submission. The render worker, which handles the pixels, is started so that it inherits the same policy. Automated tests (`tests/privacy.e2e.mjs`, on Chromium and Firefox) try to send data to another origin from the page (`fetch`, `XMLHttpRequest`, `WebSocket`, `sendBeacon`, an `<img>`, a script, a stylesheet, an iframe, a form post) and from inside the render worker (`fetch`, `XMLHttpRequest`, `import`; the worker `import` check runs on Chromium only), and check that every attempt is blocked and that nothing arrives at a test server.
* The one network access is **loading the page's own files** (HTML, scripts, the model files, the sample photo) from the site it is served from. The host of those files (GitHub Pages) sees the usual request log of any website.
* "Copy settings" copies only settings (stock, strengths, seed, the chosen rectangle and the photo's pixel size), never pixels.
* Limits of the guarantee: the policy is a `<meta>` tag because GitHub Pages cannot send headers. It protects the published page against accidental or injected requests; it cannot stop someone who modifies their own copy of the page, and you can read the source to check it. The policy covers network requests, not top-level navigation (clicking a link or `window.open` can still leave the page); the page itself contains no such code. Safari is untested.

## Feedback

Please open an issue and paste the JSON from **Copy settings**, plus your browser and OS and what you saw. A template is in [`.github/ISSUE_TEMPLATE/feedback.md`](.github/ISSUE_TEMPLATE/feedback.md). Useful: the type of photo, what looked like film and what did not, and the seed (so the grain can be reproduced exactly). Please do not send photos you do not want to share; a description is enough.

## For developers

No build step: plain ES modules in `web/`, a module Web Worker, and a vendored onnxruntime-web (WASM, one thread). `npm install` is only needed to run the tests.

```
web/            the site (this folder is what gets published)
  index.html, app.js, style.css, regionpicker.js, imageio.js    UI, photo decoding, region picker
  worker.js, pipeline.js, sampler.js, runners.js, cond.js, ...  render worker and the JS port of the sampler
  models/       one folder per stock (dit.onnx, stage_a_mean.onnx), stocks.json, curve.json
  samples/      the sample photo
  vendor/ort/   onnxruntime-web (see its README for version and re-vendoring)
tests/          Node unit tests (*.test.mjs) and Playwright browser tests (*.e2e.mjs), fixtures/
tools/          vendor_ort.mjs (re-vendors onnxruntime-web)
docs/           VERIFICATION.md (+ raw results)
.github/        Pages workflow, feedback issue template
```

```
npm install
npm test                                  # Node unit tests, incl. static privacy checks of web/ (a few seconds)
npx playwright test                       # browser tests on Chromium (needs: npx playwright install chromium)
E2E_BROWSER=firefox npx playwright test tests/worker.e2e.mjs tests/ui.e2e.mjs tests/privacy.e2e.mjs   # same, on Firefox
```

Node 22 or newer is required (`engines` in `package.json`): the `npm test` script passes the glob `tests/*.test.mjs` to `node --test` unexpanded, because on Windows npm runs scripts through `cmd`, which does not expand globs, and only Node 22+ expands the pattern itself.

To look at the site locally, any static server works as long as it serves `.mjs` and `.wasm` with correct MIME types; the test server does: `node -e 'import("./tests/static-server.mjs").then(m => m.startServer()).then(s => console.log("http://127.0.0.1:" + s.address().port + "/"))'`. All URLs in `web/` are relative, so the site also works under a sub-path such as `/<repo>/`, which the privacy tests check.

**The model files are exported, not trained, here.** The ONNX graphs, `stocks.json` and `curve.json` in `web/models/`, and the reference fixtures in `tests/fixtures/`, were produced by Taikakim's private research code (the grain simulator, the distillation training and the export scripts), which is not part of this repository. The site and all tests use only these committed files. onnxruntime-web is vendored with `tools/vendor_ort.mjs` (see `web/vendor/ort/README.md`).

`docs/VERIFICATION.md` holds the measured quality gates and speed tables, with the raw results in `docs/verification-*.json`. They were measured with the same private research tooling.

Deployment: `.github/workflows/pages.yml` publishes `web/` to GitHub Pages on a push to `main` (after `npm test` passes) and on manual dispatch. It is prepared but has not been run.

## Credits and licences

* **This project** (code, model weights, documentation and the sample photo) is licensed under [Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)](https://creativecommons.org/licenses/by-nc/4.0/); see `LICENSE`. You are welcome to use, share and adapt it for non-commercial purposes with attribution. For commercial use, please contact [Taikakim](https://github.com/Taikakim).
* **Design and project lead:** Taikakim. **Implementation:** Claude (Anthropic), working from Taikakim's design and specification.
* **Model weights:** distilled from Taikakim's physical film-grain simulator. The training targets are simulator renders, not photographs.
* **Sample photo** (`web/samples/horses.jpg`): taken by Taikakim, same licence as the project.
* **onnxruntime-web** (vendored in `web/vendor/ort/`): MIT licence, Copyright (c) Microsoft Corporation; see `web/vendor/ort/LICENSE`.
