# Verification of the shipped models

> The measurement tools named in this document (`verify_shipped.py`, `render_heldout.mjs`, `bench_speed.mjs`, `export_web.py`, `measure_export.mjs`) belong to Taikakim's private research code and are not included in this public repository. The raw results are in `docs/verification-*.json`.

Measured 2026-11-26 on the shipped ONNX files (`web/models/<stock>/`), rendered by the real
worker (`web/worker.js`, onnxruntime-web WASM, single thread) in headless Chromium 159 and
Firefox 159, against the simulator renders in `../renders`. The gates are the ones in
`../distill/PLAN.md` section 4, computed with the metric code in `../distill/gates.py` (imported,
not re-implemented). `../distill` and `../renders` are Taikakim's private research checkout and are
not part of this repository. Thresholds are the PLAN thresholds, unchanged; the default gains were
selected on the same data (see Summary). Failing gates are listed as failing.

## Summary

| stock | Preview (8 steps, gain 1.15) | High quality (32 steps, gain 1.05) |
|---|---|---|
| A_trix400 | fails 48 um granularity worst bin (5.8 % vs 5 %), Wiener < 40 lp/mm (0.107 vs 0.10) | fails 48 um granularity worst bin (5.3 %) only |
| B_trix400v2 | fails 48 um granularity worst bin (6.2 %) only | fails 48 um granularity worst bin (6.0 %) only |
| B2_tmax400 | fails 6 gates (D-logE, 2 per-bin grain gates, Wiener < 40, seam, seed spread) | fails 5 gates (same minus seed spread) |

* "Worst bin" 48 um granularity: the sim-vs-sim noise floor of this very metric on the A/B region is
  3.6 % (two independent simulator realisations, 10 bins, worst bin), against a 5 % gate. The
  A/B misses (5.3 to 6.2 %) are 1.5 to 1.7 times the floor, and because the simulator reference is
  one fixed realisation, averaging over generator seeds does not remove its share of that noise.
  Read it as "not demonstrated to pass", not as a measured 6 % defect.
* A's Wiener < 40 lp/mm miss at 8 steps is 0.107 vs 0.10 (floor 0.056). A at 16 steps, gain 1.08
  passes it (0.071); see the extra table.
* B2 cannot be judged by these gates in any strong sense: the only held-out data is a 64 x 256 px strip
  (4 tiles). Its sim-sim floor already exceeds the threshold for five gates (worst-bin pixel std, worst-bin
  granularity, both Wiener gates, seam), and the simulator seam ratio on that strip is itself 1.164. One failure looks real: D-logE 0.013 against a 0.004
  floor (identical at all gains and step counts, so it is the MeanNet, not the sampler).
* Defaults: Preview gain 1.15 for all three stocks (selection below). **For B2, 1.15 is chosen over the
  rule's plain argmin of 1.08** (score 1.70 vs 1.43, both failing): the rule has a 0.30 tie tolerance that
  I set after seeing the first sweep, just above the observed 0.27 gap, so it reproduces the value I wanted
  (the best-calibrated high-frequency spectrum, and the same gain as the other stocks). A and B do not
  depend on the tolerance.
* "High quality" gain changed from 1.0 to **1.05**. Only these two candidates were tried at 32 steps, with
  no prior rule: 1.0 fails the Wiener < 40 lp/mm gate on A (0.114) and B (0.111), 1.05 passes it (0.065,
  0.065) with no new failure on A and B. On B2 (already failing) 1.05 is slightly worse on four numbers:
  D-logE 0.0130 vs 0.0125, worst-bin pixel std 6.83 vs 6.59 %, worst-bin granularity 14.14 vs 13.24 %,
  Wiener < 40 0.202 vs 0.192 (the Wiener to Nyquist and seed-spread gates pass at 1.05 and fail at 1.0).
* **Selection and evaluation share data.** The preview gains and the HQ gain were chosen on the same held-out
  regions and seeds that the tables then report, so the "pass" marks are optimistic by that selection;
  there is no separate validation set (there is only one photograph).
* **Pass marks are on seed means** (each seed is one render). Per-seed counts are in the next section and
  in `docs/verification-results.json`: e.g. B Preview Wiener < 40 "passes" at 0.098 but 4 of 8 individual
  seeds exceed 0.10, and A Preview exceeds it in 6 of 8 seeds; the HQ gain 1.05 has 0 of 8 seeds over it.

## Method

* **Held-out data** (all from `../renders`, read only), same regions as the earlier PLAN checks:

  | stock | simulator reference | region (rows, cols) | eref |
  |---|---|---|---|
  | A_trix400 | `still1920/still_e060_D.npy` (held-out config) | 1536-1920, 0-1344 (6 x 21 tiles) | 0.60 |
  | B_trix400v2 | `demo1920_D.npy` | 1536-1920, 0-1344 | 0.78 |
  | B2_tmax400 | `stock2/tmax400_crop_D.npy` (crop at row 1216, col 400) | 1419-1483, 416-672 (1 x 4 tiles, the bottom-35 % strip) | 1.31 |

  Exposure input: `demo1920_exposure.npy`, 0 stops. For A and B the generator has seen neither the config
  (A) nor the rows (A, B). B2 has seen its own crop above the strip only.
* **Rendering**: `render_heldout.mjs` starts a static server (no COOP/COEP), opens
  `tests/e2e-page.html` in Playwright and posts `load` / `render` messages to the real module worker,
  as the UI does: the worker receives the region +/- 128 px (MARGIN) crop as "the image", with the region
  shifted into crop coordinates. D is read back and written as float32 `.bin`. Seeds 1..8 (A, B) and
  1..24 (B2: 0.5 s per render). Renders are bit-reproducible: a second full run into a fresh directory gave
  byte-identical D for all 200 files present in both runs (byte comparison with the private tooling), and Firefox gave
  byte-identical D to Chromium for the 32 files rendered in both (A preview, 8 seeds; B2 preview, 24 seeds).
* **Gates** (`verify_shipped.py`; the numbers in the tables are the mean over seeds of the per-seed
  gate value, so each is "a typical single render"; worst seed and the number of seeds over each threshold
  are in the next section and in `docs/verification-results.json`):
  D-logE max |dD| over 10 exposure bins; pixel std and 48 um granularity proxy (std of the 8 x 8 box mean of
  the high-passed D) per bin and global; Wiener spectrum ln(gen/sim), max |.| below 40 lp/mm and up to
  Nyquist; seam ratio across/within 64 px tile boundaries; hp correlation gen-gen against sim-sim;
  seed spread (gen sd over seeds / sim sd over 24 independent simulator frames of px_std and the three
  Wiener bands); memorisation (median and p99 of the max cosine of generated 64 x 64 hp tiles to the
  training tiles, ratio to the same statistic of the simulator tiles of the same region).
* **Sim-sim floor column**: the same gate code applied to 6 independent simulator realisations (the
  `motion1920` frames, trix400 at eref 0.55, cropped to the same region) against frame 0. It is what a
  perfect generator would score from realisation noise alone, with the caveat that the config is the
  motion one, not each stock's own.
* **Decorrelation reference**: the PLAN's sim-sim hp correlation (0.388) from motion frames 0 and 1 for A
  and B. (`still_e078` and `demo_v2_e078` share one realisation, hp corr 0.96, so they cannot be used.)
  B2 has no independent simulator realisation at its own config; its gate compares gen-gen with gen-sim
  correlation instead (a faithful model gives the same value for both).
* **Memorisation bank**: all training tiles (non-held-out sources, rows < 1536, stride 32) for A and B;
  for B2 only the crop's own training rows above the held-out strip (about 36 tiles), compared with the
  4 simulator tiles of the strip, so the B2 statistic is weak.

## Seeds individually over a threshold

The gate tables below show seed means. Same runs, per seed: number of seeds whose own value exceeds the
threshold (of 8 for A and B, 24 for B2; gates not listed: 0 seeds over), and the worst seed.

| stock / run | seeds over threshold | worst seed: D-logE, px bin, gran bin, Wiener < 40, Wiener all, seam |
|---|---|---|
| A Preview 8 st g1.15 | gran bin 5/8, Wiener < 40 6/8 | 0.0022, 4.80 %, 7.86 %, 0.120, 0.140, 1.025 |
| A HQ 32 st g1.05 | gran bin 7/8 | 0.0021, 2.05 %, 5.87 %, 0.085, 0.114, 1.016 |
| B Preview 8 st g1.15 | gran bin 7/8, Wiener < 40 4/8 | 0.0026, 4.59 %, 8.13 %, 0.117, 0.140, 1.015 |
| B HQ 32 st g1.05 | gran bin 7/8 | 0.0027, 1.95 %, 6.57 %, 0.083, 0.110, 1.009 |
| B2 Preview 8 st g1.15 | D-logE 22/24, px bin 20/24, gran bin 24/24, Wiener < 40 24/24, Wiener all 10/24, seam 24/24 | 0.0167, 9.00 %, 31.5 %, 0.285, 0.328, 1.321 |
| B2 HQ 32 st g1.05 | D-logE 22/24, px bin 22/24, gran bin 24/24, Wiener < 40 24/24, Wiener all 8/24, seam 24/24 | 0.0173, 9.41 %, 34.6 %, 0.309, 0.372, 1.316 |

The B2 Preview/HQ seed-mean for Wiener to Nyquist passes (0.242, 0.237) although 10 and 8 of 24 seeds exceed 0.25.

## Gate tables

Threshold column as in PLAN section 4. "pass"/"FAIL" is against that threshold. The superseded column is the
32-step, gain 1.0 run that the "High quality" button used before this task.

### A_trix400 (8 seeds)

| gate | threshold | Preview 8 st, g 1.15 | High quality 32 st, g 1.05 | (32 st, g 1.0, superseded) | sim-sim floor |
|---|---|---|---|---|---|
| D-logE max abs dD, 10 bins | <= 0.01 D | 0.0018 pass | 0.0018 pass | 0.0018 pass | 0.0011 |
| pixel std error, global | <= 5 % | 2.55 % pass | 0.21 % pass | 3.10 % pass | 0.10 % |
| pixel std error, worst bin | <= 5 % | 3.94 % pass | 1.63 % pass | 4.62 % pass | 0.85 % |
| 48 um granularity error, global | <= 5 % | 0.37 % pass | 0.39 % pass | 0.32 % pass | 0.23 % |
| 48 um granularity error, worst bin | <= 5 % | 5.77 % **FAIL** | 5.34 % **FAIL** | 5.62 % **FAIL** | 3.56 % |
| Wiener max abs ln(gen/sim) < 40 lp/mm | <= 0.10 | 0.107 **FAIL** | 0.065 pass | 0.114 **FAIL** | 0.056 |
| Wiener max abs ln(gen/sim) to Nyquist | <= 0.25 | 0.120 pass | 0.082 pass | 0.145 pass | 0.056 |
| tile seam ratio (ring) | <= 1.05 | 1.018 pass | 1.009 pass | 1.008 pass | 0.994 |
| abs(hp corr gen-gen minus sim-sim) | <= 0.03 | 0.016 pass | 0.003 pass | 0.020 pass | - |
| seed spread, worst gen sd / sim sd | 0.5x-2x | 1.79x pass | 1.87x pass | 1.80x pass | - |
| memorisation NN-cos median, gen/sim | <= 1.1 | 1.030 pass | 1.018 pass | 1.039 pass | - |
| memorisation NN-cos p99, gen/sim | <= 1.1 | 1.016 pass | 1.004 pass | 1.018 pass | - |

Simulator seam ratio on the region 1.010; hp corr gen-gen 0.404 (preview), 0.385 (HQ) vs sim-sim 0.388.
Seed-spread ratios (preview): px_std 1.79, w_low 0.67, w_mid 0.96, w_high 0.81. These agree with the PLAN's
reference numbers for the ring models (A on still_e060 at 32 steps: D-logE 0.0013, seam 1.013, Wiener
within 0.12 ln; here at 32 steps g 1.0: 0.0018, 1.008, 0.145).

### B_trix400v2 (8 seeds)

| gate | threshold | Preview 8 st, g 1.15 | High quality 32 st, g 1.05 | (32 st, g 1.0, superseded) | sim-sim floor |
|---|---|---|---|---|---|
| D-logE max abs dD, 10 bins | <= 0.01 D | 0.0023 pass | 0.0024 pass | 0.0024 pass | 0.0011 |
| pixel std error, global | <= 5 % | 2.44 % pass | 0.20 % pass | 3.05 % pass | 0.10 % |
| pixel std error, worst bin | <= 5 % | 3.76 % pass | 1.47 % pass | 4.50 % pass | 0.85 % |
| 48 um granularity error, global | <= 5 % | 0.40 % pass | 0.27 % pass | 0.38 % pass | 0.23 % |
| 48 um granularity error, worst bin | <= 5 % | 6.18 % **FAIL** | 5.96 % **FAIL** | 6.11 % **FAIL** | 3.56 % |
| Wiener max abs ln(gen/sim) < 40 lp/mm | <= 0.10 | 0.098 pass | 0.065 pass | 0.111 **FAIL** | 0.056 |
| Wiener max abs ln(gen/sim) to Nyquist | <= 0.25 | 0.126 pass | 0.080 pass | 0.148 pass | 0.056 |
| tile seam ratio (ring) | <= 1.05 | 1.009 pass | 1.002 pass | 1.001 pass | 0.994 |
| abs(hp corr gen-gen minus sim-sim) | <= 0.03 | 0.024 pass | 0.006 pass | 0.029 pass | - |
| seed spread, worst gen sd / sim sd | 0.5x-2x | 1.85x pass | 1.94x pass | 1.86x pass | - |
| memorisation NN-cos median, gen/sim | <= 1.1 | 1.028 pass | 1.015 pass | 1.037 pass | - |
| memorisation NN-cos p99, gen/sim | <= 1.1 | 1.015 pass | 1.007 pass | 1.018 pass | - |

Simulator seam ratio 1.004; hp corr gen-gen 0.412 / 0.394 vs sim-sim 0.388 (motion pair, e0.55: not B's own
config). Seed-spread ratios (preview): px_std 1.85, w_low 0.65, w_mid 0.93, w_high 0.81.

### B2_tmax400 (24 seeds, 64 x 256 px strip: weak evidence)

| gate | threshold | Preview 8 st, g 1.15 | High quality 32 st, g 1.05 | (32 st, g 1.0, superseded) | sim-sim floor |
|---|---|---|---|---|---|
| D-logE max abs dD, 10 bins | <= 0.01 D | 0.0127 **FAIL** | 0.0130 **FAIL** | 0.0125 **FAIL** | 0.0041 |
| pixel std error, global | <= 5 % | 0.28 % pass | 0.22 % pass | 0.31 % pass | 0.64 % |
| pixel std error, worst bin | <= 5 % | 6.48 % **FAIL** | 6.83 % **FAIL** | 6.59 % **FAIL** | 6.77 % |
| 48 um granularity error, global | <= 5 % | 2.00 % pass | 2.03 % pass | 1.99 % pass | 0.99 % |
| 48 um granularity error, worst bin | <= 5 % | 12.86 % **FAIL** | 14.14 % **FAIL** | 13.24 % **FAIL** | 19.62 % |
| Wiener max abs ln(gen/sim) < 40 lp/mm | <= 0.10 | 0.191 **FAIL** | 0.202 **FAIL** | 0.192 **FAIL** | 0.285 |
| Wiener max abs ln(gen/sim) to Nyquist | <= 0.25 | 0.242 pass | 0.237 pass | 0.260 **FAIL** | 0.309 |
| tile seam ratio (ring) | <= 1.05 | 1.193 **FAIL** | 1.187 **FAIL** | 1.194 **FAIL** | 1.081 |
| abs(hp corr gen-gen minus gen-sim) | <= 0.03 | 0.000 pass | 0.002 pass | 0.000 pass | - |
| seed spread, worst gen sd / sim sd | 0.5x-2x | 2.03x **FAIL** | 1.92x pass | 2.01x **FAIL** | - |
| memorisation NN-cos median, gen/sim | <= 1.1 | 1.008 pass | 1.006 pass | 1.010 pass | - |
| memorisation NN-cos p99, gen/sim | <= 1.1 | 0.987 pass | 0.986 pass | 0.988 pass | - |

Simulator seam ratio on this strip is 1.164, so the 1.05 seam gate cannot be met by anything on this data
(gen 1.19). The seed-spread numbers (px_std 0.59, w_low 0.51, w_mid 0.49, w_high 0.89; ratio is
gen sd / sim sd, reported above as worst of r and 1/r) compare against simulator frames of another config.
The per-bin and spectrum gates sit at or below their own sim-sim floor, so they cannot separate a model
defect from region noise. What the strip does show: the global grain level is right (pixel std 0.3 %,
granularity 2 %), the memorisation ratios are at 1, and the D-logE miss is real-looking (3x the floor).

## Gain sweep (8 steps)

Gains {1.0, 1.08, 1.15, 1.25}, same seeds and regions. **Selection rule** (implemented in
`select_gain` in `verify_shipped.py`; `--sweep` prints it): each gain gets a score, the worst
normalised violation (value / threshold) of the six gain-sensitive gates (pixel std global and worst bin,
granularity global and worst bin, Wiener < 40 lp/mm, Wiener to Nyquist), using seed-averaged numbers for
the per-bin and per-frequency ones, since a gain is a systematic calibration and realisation noise should
not pick it. Lowest score wins; gains within 0.30 of the best are treated as ties and the tie goes to the
smallest |seed-averaged mean ln(gen/sim) over 40-82 lp/mm|. The 0.30 tolerance is a judgement, chosen
because the score is noise-limited; without it B2 would get 1.08 (score 1.43 vs 1.70 for 1.15, both
failing, and 1.08 leaves a -0.14 ln high-frequency deficit that 1.15 does not). A and B are unaffected
by the tolerance. The rule was fixed after the first sweep had been seen, so it is a documented choice and
not a blind prediction.

| stock | gain | score | px glob | px bin (seed-avg) | gran bin (seed-avg) | Wiener < 40 (seed-avg) | Wiener all (seed-avg) | mean ln 40-82 lp/mm | gates failing (seed-mean value) |
|---|---|---|---|---|---|---|---|---|---|
| A | 1.00 | 3.18 | 9.91 % | 13.71 % | 10.19 % | 0.318 | 0.390 | -0.331 | px_glob, px_bin, gran_bin, w_low, w_all, decor |
| A | 1.08 | 1.96 | 6.04 % | 8.14 % | 7.67 % | 0.196 | 0.237 | -0.179 | px_glob, px_bin, gran_bin, w_low, decor |
| A | **1.15** | **1.07** | 2.55 % | 3.70 % | 5.36 % | 0.093 | 0.111 | -0.054 | gran_bin, w_low |
| A | 1.25 | 1.39 | 2.59 % | 5.06 % | 5.64 % | 0.139 | 0.175 | +0.112 | px_bin, gran_bin, w_low |
| B | 1.00 | 3.12 | 9.71 % | 13.72 % | 10.61 % | 0.312 | 0.398 | -0.339 | px_glob, px_bin, gran_bin, w_low, w_all, decor |
| B | 1.08 | 1.84 | 5.89 % | 8.08 % | 8.01 % | 0.184 | 0.245 | -0.187 | px_glob, px_bin, gran_bin, w_low, w_all, decor |
| B | **1.15** | **1.13** | 2.44 % | 3.43 % | 5.63 % | 0.086 | 0.119 | -0.062 | gran_bin |
| B | 1.25 | 1.49 | 2.63 % | 4.93 % | 6.43 % | 0.149 | 0.173 | +0.104 | px_bin, gran_bin, w_low |
| B2 | 1.00 | 2.18 | 0.75 % | 6.12 % | 5.64 % | 0.218 | 0.384 | -0.282 | dlogE, px_bin, gran_bin, w_low, w_all, seam, spread |
| B2 | 1.08 (argmin) | **1.43** | 0.48 % | 6.25 % | 7.13 % | 0.141 | 0.260 | -0.141 | dlogE, px_bin, gran_bin, w_low, w_all, seam, spread |
| B2 | **1.15 (chosen over argmin 1.08 via the 0.30 tie tolerance)** | 1.70 | 0.28 % | 6.39 % | 8.52 % | 0.155 | 0.156 | -0.024 | dlogE, px_bin, gran_bin, w_low, seam, spread |
| B2 | 1.25 | 2.13 | 0.26 % | 6.60 % | 10.63 % | 0.177 | 0.217 | +0.132 | dlogE, px_bin, gran_bin, w_low, w_all, seam |

**Selected: A 1.15, B 1.15, B2 1.15** (the previous placeholder, now measured). Written to
`DEFAULT_GAIN` in `export_web.py` and `web/models/stocks.json` `defaults.gain`. Gain 1.0 at 8 steps
loses 10 % of the pixel std and ~0.33 ln of high-frequency Wiener power; 1.25 overshoots high frequencies.
The residual error at 1.15 is a systematic deficit of about -0.05 ln at 40-82 lp/mm and a dip of about
-0.09 ln near 20-30 lp/mm (A, seed-averaged), which no flat gain removes, and the same dip is there at 32
steps, so it belongs to the model and not to the step count.

### Extra: more steps

At 32 steps, gain 1.05 vs 1.0 (seed-averaged mean ln 40-82 lp/mm): A +0.013 vs -0.083, B +0.006 vs -0.091,
B2 +0.033 vs -0.058. Hence the new "High quality" gain. At 16 steps (A and B fail at 8 on a gate, so this was
checked; run `--extra 16:1.08 16:1.15`):

| stock | 16 st, g | px glob | px bin | gran bin | Wiener < 40 | Wiener all | seam | spread | failing |
|---|---|---|---|---|---|---|---|---|---|
| A | 1.08 | 1.19 % | 2.46 % | 5.35 % | 0.071 | 0.082 | 1.012 | 1.84x | gran_bin |
| A | 1.15 | 2.75 % | 5.50 % | 5.96 % | 0.150 | 0.180 | 1.013 | 1.94x | px_bin, gran_bin, w_low |
| B | 1.08 | 1.13 % | 2.29 % | 5.93 % | 0.064 | 0.082 | 1.004 | 1.90x | gran_bin |
| B | 1.15 | 2.76 % | 5.40 % | 6.65 % | 0.154 | 0.177 | 1.006 | 2.01x | px_bin, gran_bin, w_low, spread |
| B2 | 1.08 | 0.23 % | 6.70 % | 13.62 % | 0.196 | 0.233 | 1.189 | 1.96x | same gates as 8 steps |

16 steps with gain 1.08 is the better-calibrated recipe (as the PLAN found); it costs twice the DiT time
of 8 steps. The product's Preview stays at 8 steps because the DiT is the minor part of the wall time (next section).

## Speed

Ryzen 9 9900X, one WASM thread, headless browsers started by Playwright, `bench_speed.mjs`
(`--backend chromium|firefox|native`), seed 1, A_trix400, region at (256, 128) of the 1920 x 1371 test image,
3 repetitions each after a warm-up render; median and (min-max). The machine was shared (load average 3-5
from other jobs), so absolute values may carry a few percent of noise. Stage A and the DiT are separated by
rendering each region at 2 and 8 steps: T(steps) = Stage A + steps x DiT, so DiT per step = (T8 - T2) / 6 and
Stage A = T2 - 2 x DiT. "ms per tile-step" is the DiT slope per tile per step; the end-to-end figure divides
the whole 8-step render time (Stage A included) by tiles x 8.

| browser | region | tiles | 2 steps, ms | 8 steps, ms | Stage A, ms | DiT ms / tile-step | end-to-end ms / tile-step (8 st) |
|---|---|---|---|---|---|---|---|
| Chromium 159 | 256 x 256 | 16 | 1769 (1764-1775) | 1987 (1985-1987) | 1696 | 2.28 | 15.5 |
| Chromium 159 | 512 x 512 | 64 | 4348 (4341-4350) | 5015 (4978-5252) | 4126 | 1.73 | 9.8 |
| Chromium 159 | 1024 x 1024 | 256 | 11789 (11765-11789) | 15847 (15362-15929) | 10436 | 2.64 | 7.7 |
| Firefox 159 | 256 x 256 | 16 | 1760 (1757-1771) | 2000 (1982-2024) | 1680 | 2.50 | 15.6 |
| Firefox 159 | 512 x 512 | 64 | 4108 (4095-4113) | 4989 (4945-4992) | 3814 | 2.29 | 9.7 |
| Firefox 159 | 1024 x 1024 | 256 | 11773 (11648-11785) | 15286 (15278-15355) | 10602 | 2.29 | 7.5 |
| onnxruntime-node 1.31.1, 1 thread | 256 x 256 | 16 | 474 (388-580) | 641 (610-668) | 418 | 1.74 | 5.0 |
| onnxruntime-node, 1 thread | 512 x 512 | 64 | 939 (928-1014) | 1684 (1440-1712) | 690 | 1.94 | 3.3 |
| onnxruntime-node, 1 thread | 1024 x 1024 | 256 | 2340 (2219-2714) | 4898 (4056-5224) | 1487 | 1.67 | 2.4 |

* The DiT costs about 2 to 2.6 ms per tile-step in the browser (the DiT slope is noisy between regions, 1.7 to
  2.6), nearly the same as native. **Stage A is the bottleneck: about 6.5 us per pixel of the (region + 2 x 128 px)
  crop, 4 to 7 times slower in WASM than native (7x at 1024 x 1024)**, and it makes up 85 % (256 x 256) to 66 % (1024 x 1024) of the
  8-step wall time. The older "about 15 ms per tile-step" figure (also printed by the worker e2e test) is the
  end-to-end figure on a tiny region and is mostly Stage A.
* Wall time for a Preview (8 steps): 256 x 256 about 2.0 s, 512 x 512 about 5.0 s, 1024 x 1024 about 15 to 16 s,
  Chromium and Firefox alike. (The comment in `web/regionpicker.js` that a larger region "would take hours in
  WASM" was out of date for 1024 px and has been corrected.)
* Cold `load` to `ready` (14.8 MB wasm + 2 ONNX graphs, 0.86 MB, browser started fresh, local loopback server):
  Chromium 192 ms (192-212), Firefox 193 ms (182-202). Over a real network add the download of those 15.7 MB
  (wasm once, ONNX per stock).
* WebKit: not measured (see below).

### Memory / size limit (preview)

Stage A runs as one ORT call on the crop with 64-channel activations, about 4 x 64 = 256 bytes per crop pixel per
activation. The 1024 x 1024 region (the UI's MAX_REGION; crop 1280 x 1280, 420 MB per activation) rendered at
2 and 8 steps in Chromium and Firefox without running out of memory (finite D, 3 repetitions each). A whole
6000 x 4000 photo in one call would be 24 MP, 6.1 GB per activation, which cannot fit in wasm32 (4 GB address
space). The preview therefore stays at 1024 x 1024 px at most; the whole photo goes through the tiled export
in the next section, which never makes a Stage A call larger than 1280 x 1280. The point where a single preview
region stops fitting (somewhere above 1024 px) was not probed.

## Full-photo export

Version 0.2 adds "Process whole photo…": the photo is reflect-extended on the right and bottom to the next
multiple of 64 px (cropped back afterwards) and processed in bands of 512 rows. Per band, Stage A runs in 2-D
blocks of at most 1024 x 1024 output pixels, each on its crop +- 128 px (MARGIN; clipped to the image), and only
the block's interior is kept; the grain step then runs the band's tiles with the last 8 residual rows of the band
above as known ring pixels (`knownTop`), exactly as a tile's left and top neighbours are inside one region. The
noise is one `makeGaussian(seed)` stream continued across bands. Every output pixel is generated once; nothing is
blended. The export is a new realisation of the same settings: the previewed area is not pixel-identical to the
preview (different tile neighbourhoods and noise order).

**Correctness of the tiling** (Node unit tests, run by `npm test`):

* **Stage A in blocks equals one call:** `tests/stagea.test.mjs` runs stock A's real Stage A (onnxruntime-node)
  on a 700 x 500 test image once whole and once in 192 px blocks with the 128 px margin, for all rows and for
  rows 100 to 356. **Max |Δ| = 0** for the 7 context channels and for the mean (the test allows 1e-5). The margin is
  what makes this exact: while the blocked path was built, a 64 px margin gave max |Δ| of about 1.4e-3, and the
  result became exact from 96 px (context) and 100 px (mean), consistent with Stage A's reach of 99 px (reflect
  padding 96 + MeanNet 3) being inside the 128 px margin.
* **Bands equal one region:** with the band split, the sampler with `knownTop` / `tailOut` gives **byte-identical**
  D to one whole-region run (`tests/sampler.test.mjs`, "two bands with knownTop equal one region": 2 bands x 128
  rows, 4 steps; and without `knownTop` the second band differs, so the ring is actually used), and the whole
  export path (reflect extension, blocked Stage A, bands, crop) gives byte-identical D to one ring run over the
  extended image (`tests/export.test.mjs`, 300 x 600, 2 bands). Both tests use a deterministic oracle in place of
  the DiT and zero noise, so they check the band bookkeeping (positions, ring, masks, feature rows) exactly; with
  real noise the export differs from a one-region run only by the order in which the noise stream is consumed.
* **PNG writer:** `tests/png.test.mjs` decodes the streamed 8-bit grayscale PNG (Node zlib) back to the exact
  bytes, with valid CRCs. Encoding costs about 33 ms per MP in Node (not part of the page's estimate).

**Measured export times** (2026-12-01, `measure_export.mjs`, raw runs in `docs/verification-export.json`): the real
page served by the test server, `web/samples/horses.jpg` (2592 x 1944) opened with "Try the sample photo",
optionally "Rescale to: 35 mm" (6102 x 4577) or "6×7" (11864 x 8898), stock A ("400 ISO traditional"), 8 steps, seed 1, gain 1.15. A 256 x 256 preview
was rendered first (for 35 mm, after the rescale), so the shown estimate is the page's own "on this device" estimate from that preview's
speed. Wall time is from clicking Start to the browser's download event (exposure preparation, worker,
print curve and PNG encoding included). Ryzen 9 9900X, one WASM thread, headless Playwright browsers, one
run each, one browser at a time, machine shared (load average 1.0 to 4.6 from other jobs). 6×7 was run once, in
Chromium only (about half an hour), under `nice -n 19`, after the memory change described below.

| photo | browser | bands, tiles | estimate shown | wall time | PNG |
|---|---|---|---|---|---|
| Original, 2592 x 1944 (5.0 MP) | Chromium 159 | 4, 1271 | about 1 min 30 s | 80.4 s (1 min 20 s) | 2592 x 1944, 3.80 MB |
| Original, 2592 x 1944 (5.0 MP) | Firefox 159 | 4, 1271 | about 1 min 20 s | 81.2 s (1 min 21 s) | 2592 x 1944, 3.80 MB |
| 35 mm, 6102 x 4577 (27.9 MP) | Chromium 159 | 9, 6912 | about 7 min 40 s | 453.8 s (7 min 34 s) | 6102 x 4577, 21.1 MB |
| 35 mm, 6102 x 4577 (27.9 MP) | Firefox 159 | 9, 6912 | about 7 min 50 s | 453.6 s (7 min 34 s) | 6102 x 4577, 21.1 MB |
| 6×7, 11864 x 8898 (105.6 MP) | Chromium 159 | 18, 26040 | about 29 min | 1727.2 s (28 min 47 s) | 11864 x 8898, 79.7 MB |

* **Estimate error** (shown estimate, which is rounded to 10 s, or to the minute above 10 min, against the wall
  time): Chromium Original +12 %, Firefox Original -1.5 %, Chromium 35 mm +1.4 %, Firefox 35 mm +3.6 %,
  Chromium 6×7 +0.7 %. The estimate is Stage A pixels (margins included) x the
  preview's Stage A time per pixel + tiles x steps x the preview's DiT time per tile-step; it leaves out the PNG
  encoding (about 1 s at 28 MP, from the Node figure) and the exposure preparation. With the typical rates from the Speed section
  instead (6.5 us per Stage A pixel, 2.3 ms per tile-step) the formula gives 80 s, 451 s and 1766 s.
* Every PNG decodes (`parsePng` from `tests/helpers.mjs`) to the photo's exact size, 8-bit grayscale. The Chromium
  and Firefox files of the same photo differ slightly in byte size (3,797,297 vs 3,798,131 B at Original) because
  the zlib streams of the two browsers' `CompressionStream` differ; whether the gray values are identical was not
  compared.
* **Memory**: `performance.measureUserAgentSpecificMemory` is not defined on this page in either browser (it
  needs a cross-origin-isolated page, which GitHub Pages cannot provide). For the 6×7 run only, the resident
  memory (RSS) of the headless browser's processes was sampled with `ps` every 5 s: the largest process (the
  page with its worker) peaked at **3.08 GB** (1.18 GB before Start, with the 6×7 photo open and previewed), all
  browser processes together at 3.45 GB (an upper bound: RSS counts shared pages once per process). The original
  and 35 mm runs have no memory figure. From the code (W = width on the 64-px grid): the main thread builds the
  whole photo's Float32 exposure (4 B per pixel, 422 MB at 6×7) and transfers it (moves it, no copy) to the
  worker, which reflect-extends it to a copy on the 64-px grid (427 MB) and then drops the unextended photo. (Up
  to the 6×7 run the worker kept both for the whole export, about 420 MB more at 6×7; that version was not
  measured at 6×7.) Per band the worker holds the 8-channel features of 520 rows (8 x 520 x W x 4 B), briefly
  twice while they are assembled, and then the sampler's padded copy of them (8 x 528 x (W + 8) x 4 B) next to
  the features: about 100 MB + 100 MB at 35 mm (W = 6144), 200 MB + 200 MB at 6×7 (W = 11904), plus the
  sampler's smaller residual buffers. One Stage A call never exceeds a 1280 x 1280 crop (WebAssembly memory,
  which does not shrink once grown). The main thread also keeps the photo's bitmap and the compressed PNG until
  the download (80 MB at 6×7). 35 mm (28 MP) finished in both browsers, 6×7 (105.6 MP) in Chromium; 6×7 was not
  tried in Firefox, and a machine with less free memory may not manage it.
* Where the time goes at 35 mm: the margins of the 1024 px blocks and of the 520-row band features make Stage A
  process 49.9 M crop pixels for 28.3 M extended pixels (1.8x); at the typical rates that is about 324 s of Stage A
  and 127 s of DiT (6912 tiles x 8 steps). The 0.1 version of this document guessed about 4.5 min for a tiled
  24 MP frame; that guess left the margins out and was too low.

## Firefox and WebKit: worker e2e suite

`E2E_BROWSER=firefox npx playwright test tests/worker.e2e.mjs` (the file reads `E2E_BROWSER`, default chromium).

* **Firefox 159: 10 of 10 passed** (load -> ready, byte-identical repeat, render without exposure / unknown imageId,
  WASM-vs-native parity max 2.7e-7, back-to-back cancel, explicit cancel, stock switch / render-before-load,
  load during render, failed load recovery, same-origin / no POST). Chromium: 10 of 10 (unchanged).
* **0.2.0 (2026-12-01):** the worker suite has 14 tests (export added: a 300 x 200 export, cancel mid-export,
  render / export / render, an export for a stock that is not loaded). All three browser suites (ui 38, worker 14,
  privacy 7: 59 tests) pass on Chromium 159 and on Firefox 159.
* **WebKit: could not run on the development machine.** Playwright's WebKit build is installed but will not
  launch there: `browserType.launch: Host system is missing dependencies to run browsers ... sudo apt-get
  install libicu74 libxml2`. Extracting the Ubuntu libicu74 and libxml2 2.9 packages into a private
  `LD_LIBRARY_PATH` removed those two, but `libjxl.so.0.8` and `libbacktrace.so.0` remain missing and
  there was no way to install them. WebKit (Safari) behaviour of the worker is therefore **untested**; a macOS or Ubuntu
  24.04 run of `E2E_BROWSER=webkit npx playwright test tests/worker.e2e.mjs` is still open.

## Known limitations

* **One training image.** All stocks were trained on renders of one 1920 x 1371 photo; "held-out" means unseen
  rows of the same photo (A, B) and an unseen config (A). Generalisation to other photographs is not tested here.
* **B2 is one small crop**: 320 x 320 px of render, held-out strip 64 x 256 px (one tile row, 4 tiles). Its gates
  are mostly below their own noise floor; its memorisation test uses a bank of ~36 tiles; it was trained on that
  crop plus A's weights. Treat B2 as a demonstration stock.
* **One simulator realisation per reference.** The per-bin granularity gate has a sim-sim floor of 3.6 % at the
  5 % threshold, so the A/B granularity "FAIL" is within a factor 1.7 of noise (above).
* **Sim-sim references come from another config** (motion frames, trix400 e0.55) for the noise floor, the seed
  spread denominator and the decorrelation gate of B and B2.
* **dmin / dmax** in `stocks.json` (display range) are single-image extremes of one render per stock.
* **Not run**: Kodak MTF gate (needs the simulator in the loop), PLAN's whole-image end-to-end gate, the
  gate self-test (broken-generator variants). Cross-browser: Chromium and Firefox only; the 32 D arrays
  rendered in both were byte-identical (not a statement about other stocks / presets / browsers).
* Gain is a flat factor on the generated residual; it cannot fix the ~-0.09 ln dip near 20-30 lp/mm.

## Reproduce

The gate, sweep and speed runs were made with the private research tooling mentioned at the top and cannot be re-run from this repository. Every number above is in `docs/verification-results.json` and `docs/verification-speed-*.json`. The parity and browser tests that *can* be run here are described in the README (`npm test`, `npx playwright test`).
