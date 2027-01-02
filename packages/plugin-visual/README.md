# `@electron-stagewright/plugin-visual`

Optional visual-regression tools for [Electron Stagewright](https://github.com/electron-stagewright/electron-stagewright).
The plugin captures selected `BrowserWindow` surfaces as PNGs, compares them to
operator-owned baselines with `pixelmatch`, and preserves bounded mismatch evidence.

## Install and configure

Install the core, this plugin, and Electron launch peers together. Configure absolute roots before
calling a visual tool:

```sh
electron-stagewright \
  --plugin @electron-stagewright/plugin-visual \
  --plugin-config visual='{"baselineDir":"/abs/project/visual-baselines","artifactsDir":"/abs/project/visual-artifacts","fontFingerprint":"linux-ci-fonts-v1"}'
```

`baselineDir` stores accepted `<name>.png` and `<name>.meta.json` pairs. `artifactsDir` stores
unique capture, actual, and diff images. Roots are optional at server startup so an operator can
inspect the plugin manifest first, but each relevant tool refuses to run until its root is supplied.

## Tools

- `visual_capture` writes a unique diagnostic PNG and metadata artifact. It never creates or changes
  a baseline.
- `visual_expect` compares with an existing baseline. A missing baseline is
  `visual.BASELINE_NOT_FOUND`; it never writes or updates one. A mismatch returns
  `visual.MISMATCH` with unique actual and diff artifact paths.
- `visual_update_baseline` replaces a baseline only with an explicit `confirm: true` argument. Use
  it after reviewing a deliberate UI change, never as an automatic CI recovery.

All tools accept bounded `masks`, `style`, `animations`, `caret`, and `settleMs` capture controls.
The fixed renderer preparation is temporary and is not arbitrary agent JavaScript, so it does not
need `--allow-eval`. Capture CSS cannot use `@import` or `url()`, so it cannot fetch external
resources while a screenshot is prepared.

## Fidelity and safety

- A selected `window` surface is required. Frames, webviews, and `WebContentsView` surfaces return
  `visual.SURFACE_UNSUPPORTED` instead of being mislabeled as a host-window crop.
- Metadata (`schemaVersion: 2`) binds a baseline to PNG dimensions, platform, architecture, Electron
  and Chromium versions, viewport, DPR, color scheme, locale, capture profile, optional font
  fingerprint, and the pixel comparator (`comparator: { name, version, metric }`). The full
  `userAgent` string is kept in the sidecar as informational diagnostic metadata (and used to derive
  the Chromium version), so bumping the app's own version does not invalidate baselines.
  `visual.ENV_MISMATCH` stops before any pixel diff with expected and current values when
  environment or capture-profile fields are incompatible (including Electron major/minor/prerelease
  or Chromium major changes). Stable Electron patch updates, same-major Chromium patch updates, and
  comparator differences (including reading legacy `schemaVersion: 1` baselines) do not block
  comparison; instead, `visual_expect` emits a non-blocking `environment_warning` or
  `comparator_warning` recommending review and regeneration with `visual_update_baseline`.
- Baseline names are strict root-level leaf names. Reads reject symlinks and non-regular files; all
  writes use unique temporary files and atomic rename under configured canonical roots.
- PNGs are bounded to 64 MiB encoded and 16 million pixels. A baseline sidecar stores the PNG's
  SHA-256, so an interrupted or externally mixed sidecar pair is rejected as
  `visual.BASELINE_INVALID` rather than compared misleadingly.

## Masking dynamic content: `masks` vs `ignoreRegions`

- **`masks` (capture-time CSS selectors):** temporarily covers matched elements in the renderer
  before taking the screenshot. Because masks change the captured PNG, they are included in
  `captureProfile.hash` and must match between baseline and comparison.
- **`ignoreRegions` (comparison-time pixel rectangles on `visual_expect`):** passes up to 50
  rectangles `{ x, y, width, height }` in **physical PNG pixels** (`CSS px × devicePixelRatio`) to
  `pixelmatch`'s `ignoreMask` without mutating the DOM or invalidating existing baselines.
  - Leave a 1–2 px margin around dynamic edges when anti-aliasing is present, because `pixelmatch`'s
    neighboring anti-aliasing check still reads across the mask boundary.
  - Every `visual_expect` response (both match and `visual.MISMATCH`) reports
    `image: { width, height }`, `ignored_pixels`, and `ignored_ratio`. `diff_ratio` always uses the
    full image pixel count as its denominator so ratios remain comparable across runs.

## Migrating from `pixelmatch` 7 (YIQ) to `pixelmatch` 8 (OKLab / HyAB)

This package uses `pixelmatch` 8, which replaces the YIQ color metric with **OKLab + HyAB**. Both
v7 and v8 default to `threshold: 0.1` and `checkerboard: true` for semitransparent pixels, but v8
also replaces the alternating checkerboard background with a per-pixel hash pattern, increasing
sensitivity on semitransparent alpha changes.

Empirical calibration on deterministic `32×32` synthetic PNG pairs (`tests/calibration.test.ts`)
confirmed that keeping the default `threshold: 0.1` preserves exact `0` vs `> 0` classification on
all opaque gating pairs while documenting where alpha-channel sensitivity shifts:

| Pair                                             | Group       | `pixelmatch@7.2.0` (`0.1`) | `pixelmatch@8.0.0` (`0.1`) |
| :----------------------------------------------- | :---------- | -------------------------: | -------------------------: |
| Identical image                                  | gating      |                          0 |                          0 |
| Sub-threshold luminance (+5)                     | gating      |                          0 |                          0 |
| Sub-threshold chrominance (±5)                   | gating      |                          0 |                          0 |
| Solid `8×8` block regression                     | gating      |                         64 |                         64 |
| Diagonal anti-aliased edge shift                 | gating      |                          0 |                          0 |
| Opaque RGB step +10 / +20 / +35 (`16×16`)        | informative |                0 / 0 / 256 |                0 / 0 / 256 |
| Semitransparent alpha Δ32 / Δ72 / Δ112 (`16×16`) | informative |                0 / 0 / 129 |              0 / 192 / 256 |

### Version compatibility and rollback

- **Reading `schemaVersion: 1` baselines on this version:** fully supported; `visual_expect` runs
  the comparison and includes `comparator_changed: true` plus `comparator_warning` in both match and
  `visual.MISMATCH` responses.
- **Mixed runner versions:** `@electron-stagewright/plugin-visual <= 0.2.11` only accepts
  `schemaVersion: 1` sidecars. Upgrade all local and CI runners together before regenerating
  baselines with `visual_update_baseline` (which writes `schemaVersion: 2`).
- **Rollback:** downgrading back to `0.2.11` requires restoring the previous `schemaVersion: 1`
  `.meta.json` sidecars from version control (or regenerating baselines under `0.2.11`).

Visual checks are pixel comparisons, not a substitute for accessibility, interaction, or semantic
assertions. Pair them with `a11y_audit`, snapshots, and `electron_expect_*` tools.
