# Compatibility

Use this page to distinguish package compatibility from combinations Electron Stagewright actually
proves in CI. “Supported” means the project accepts regressions for that surface; “real-runtime
verified” means a required hosted job launches Electron and drives the complete gated suite.

## Runtime matrix

| Operating system | Node 26            | Real Electron      | Notes                                                                                  |
| ---------------- | ------------------ | ------------------ | -------------------------------------------------------------------------------------- |
| Ubuntu latest    | Unit + integration | Node 26 under Xvfb | Also proves the Linux native-addon runtime fixture.                                    |
| macOS latest     | Unit + integration | Node 26 native     | Also proves the macOS native-addon runtime fixture and packed CLI.                     |
| Windows latest   | Unit + integration | Node 26 native     | Also proves the Windows native-addon runtime fixture (node-gyp + MSVC) and packed CLI. |

The package requires Node 26.15.0 or newer (`engines.node`, Active LTS per ADR-002). CI runs the
newest Node 26 release; newer lines may work but are not yet part of the maintained matrix. Patched
Maintenance LTS lines (Node `22.24.0+` and `24.24.0+`) are unsupported and untested; they emit a
non-blocking `warn` in `doctor` instead of failing. Older Maintenance LTS releases, unpatched Node 26
(`<26.15.0`), and EOL lines fail `doctor`.

### Electron version support

Electron maintains its latest three major release lines (currently **43**, **44**, and **45**).
Lines that Electron no longer maintains (**42 and earlier**) are unsupported: they no longer receive
Chromium security patches, and Electron Stagewright does not accept regressions specific to them.

| Electron line         | Support status | Hosted CI coverage                                                                                |
| --------------------- | -------------- | ------------------------------------------------------------------------------------------------- |
| `45` (latest stable)  | Supported      | Full real-Electron suite on Ubuntu, macOS, and Windows, plus compatibility matrix on Ubuntu.      |
| `44` (maintained)     | Supported      | Real-Electron compatibility smoke suite on Ubuntu (Xvfb).                                         |
| `43` (maintained)     | Supported      | Real-Electron compatibility smoke suite on Ubuntu (Xvfb).                                         |
| `46` (`beta` channel) | Preview watch  | Non-blocking (`continue-on-error`) real-Electron compatibility smoke suite on Ubuntu (Xvfb).      |
| `42` and earlier      | Unsupported    | None. End-of-life upstream; regressions specific to unmaintained Electron lines are not accepted. |

### Source resolution (not a qualification claim)

Source-resolved Electron: `45.7.0`; Playwright: `1.66.0`.

These exact development versions come from the `packages/core` importer in the frozen lockfile.
A unit consistency test checks only this source-resolution field. Installation or source checking
does not promote a combination to real-runtime verified compatibility.

Project-local `pnpm add` commands in the README, guides, and homepage pin `playwright@1.66.0` and
omit `electron` so installing Stagewright does not overwrite the app's own Electron version.
Standalone `npx`, global install, plugin manifest, and `init` fallback commands pin both
`electron@45.7.0` and `playwright@1.66.0` so isolated runs match the real-Electron CI pair.
Playwright `1.66` requires Electron 32 or newer; projects pinned to an older Electron major must
stay on a compatible Playwright release (note that Playwright `< 1.64.1` can miss startup windows
that have not navigated yet).

### Qualified compatibility evidence

- Previous guide assertion at source `6598c945a126eaf7cff40c9e816897ba044eaaac`:
  Electron 42 / Playwright 1.61
- Last qualified SHA and hosted run: **not recorded in the previous guide**. The source SHA above
  identifies the historical wording, not a recovered exact-head qualification certificate
- Historical qualified review head (now-unsupported Electron 42 line):
  `fbb7e6af10de50e07bd1741b281e4573615ffc36` (PR #86), Electron 42.11.10 / Playwright 1.63.0.
  Hosted checkout `8a10fa13e4b57846e60a6333b340ceed9fed7291` has the same tree
  `e34dccac316ff807b971601b31c8c678dee4a49f` as that head.
- [Real-Electron run 37556388351](https://github.com/electron-stagewright/electron-stagewright/actions/runs/37556388351)
  passed: Linux/macOS each executed 34 scenarios; Windows executed 33 and explicitly skipped
  the native-addon scenario. Packed CLI passed on all three platforms. The Linux framework
  matrix passed vanilla, React, Vue and Angular with 10 MCP round-trips each.
- [CI run 37556388404](https://github.com/electron-stagewright/electron-stagewright/actions/runs/37556388404)
  and [docs run 37556388443](https://github.com/electron-stagewright/electron-stagewright/actions/runs/37556388443)
  also passed. These results certify that historical review tree, not every later edit,
  sibling-PR combination, or release. PR #86 was subsequently merged.

For the Electron 45.7.0 / Playwright 1.66.0 tree (and any later tree), qualification remains pending until
its own required Ubuntu/macOS/Windows real-Electron results, Electron 43/44/45 compatibility
matrix results, packed-CLI evidence and four-framework real-MCP result are recorded. Every reviewed
scenario, including native-addon recovery, must execute on all three platforms; the runner rejects a
skip on any of them. No successful unit result, fixture build or peer-range declaration replaces
those checks.

Published peer ranges declare `electron >= 32.0.0` alongside `playwright >= 1.49.0`, but those
ranges are not a claim that every Electron/Playwright pair has been exercised. Starting with
Playwright 1.66.0, Playwright's Electron launcher resolves the main-process `electron` module via
`process.getBuiltinModule('module').createRequire(process.execPath)('electron')`, which requires the
Node runtime shipped in Electron 32 or newer. Applications still on Electron `< 32` can only use the
Playwright launch transport by pinning Playwright to `< 1.66.0` (for example `playwright@1.65.x`).
Because optional peer dependencies are still range-checked when `electron` is installed, those
projects also need a peer override (`npm install --legacy-peer-deps` or
`pnpm.peerDependencyRules.allowedVersions`). Both `electron_launch` and
`electron-stagewright doctor --json` check for this mismatch before launching. Run
`electron-stagewright doctor --json` against your installation and keep Electron and Playwright
aligned with your target app.

## Transport matrix

| Transport  | Launch/attach model                                                                   | Hosted evidence                                                                                                 | Important limits                                                                             |
| ---------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Playwright | Launches a development `main` through Playwright `_electron`.                         | Complete real-Electron suite on Ubuntu, macOS, and Windows.                                                     | Default and broadest capability surface.                                                     |
| CDP        | Launches an executable-only packaged app or attaches to an exposed loopback endpoint. | Real launch/attach, renderer, console, network, lifecycle, and surface-targeting smokes run in the gated suite. | No Electron main-process APIs; page roots are not classified as window or `WebContentsView`. |
| Injector   | Attaches through the Node inspector.                                                  | Unit and integration coverage for implemented main-process capabilities.                                        | Not represented as full renderer automation or as hosted end-to-end parity.                  |

Transport capability flags remain authoritative at runtime. A platform row being green does not make
an unsupported transport method available.

## Transport × tool matrix

This table names agent-facing tool families rather than protocol primitives. On CDP, page targets
(`BrowserWindow` and `WebContentsView` contents) are listed as `kind: "other"` because the protocol
exposes no ownership metadata to tell them apart; webview guests and iframes are classified.

| Tool family                                                         | Playwright launch                                                | CDP packaged/attach    | Injector                |
| ------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------- | ----------------------- |
| `electron_launch`                                                   | ✓ development `main`                                             | ✓ executable only      | —                       |
| `electron_attach` / `electron_inject`                               | —                                                                | ✓ attach               | ✓ inject                |
| `electron_snapshot` / `electron_find`                               | ✓ selected surface                                               | ✓ selected surface     | —                       |
| Renderer reads, waits, expectations, and interactions               | ✓ selected surface                                               | ✓ selected surface     | —                       |
| Window list, switch, and screenshot                                 | ✓                                                                | ✓                      | list only               |
| `electron_surfaces_list` / `electron_switch_surface`                | ✓ page/frame hierarchy                                           | ✓ page/frame hierarchy | —                       |
| `electron_eval_renderer`                                            | ✓                                                                | ✓                      | —                       |
| `electron_eval_main`                                                | ✓ Electron main process                                          | —                      | ✓ Electron main process |
| Console and dialog observation                                      | ✓                                                                | ✓                      | console only            |
| Network capture/stubbing and storage plugin transport seam          | ✓                                                                | ✓                      | —                       |
| Clock and native-UI plugin transport seam                           | ✓                                                                | —                      | —                       |
| WebMCP plugin (`@electron-stagewright/plugin-webmcp`, experimental) | ✓ Electron 45+ (`--enable-blink-features=WebMCP`, secure origin) | unverified E2E         | —                       |

Every successful launch, attach, or inject response includes the transport's raw `capabilities`
record. Use it for machine decisions; use the table for the narrower behavioral limits that one
boolean cannot express.

## Platform-specific capabilities

- `@electron-stagewright/plugin-production` validates packaged macOS `.app` bundles, Windows
  Authenticode signatures and AppImage embedded signatures. Platform tools and artifact type
  determine which checks can execute; unavailable prerequisites produce an explicit unknown result.
- Native-addon ABI recovery is real-runtime verified on Linux, macOS and Windows. The Windows
  fixture builds its addon with node-gyp against Electron's `node.lib`, as `@electron/rebuild` does.
- `@electron-stagewright/plugin-native-ui` follows Electron's application menu, notification, and
  tray APIs; operating-system presentation and behavior can still differ.
- Visual comparisons bind baselines to environment metadata. Do not share one baseline across
  operating systems and expect pixel identity.
- `@electron-stagewright/plugin-webmcp` (experimental) requires Electron 45+ (Chromium 156+)
  launched with `--enable-blink-features=WebMCP` and a secure origin (`http://127.0.0.1`,
  `http://localhost`, or `https://`); `file://` pages throw `SecurityError` when reading
  `document.modelContext`. Real-Electron E2E covers `PlaywrightElectronTransport` only (CDP
  execution is not yet E2E verified).

## Validate your own combination

1. Run `electron-stagewright doctor --json` with the same package set and app root your MCP host uses.
2. Run the packaged demo or your smallest real workflow: launch, snapshot, interact, assert, stop.
3. If the app has native addons, set `--app-root` so launches use the project runtime, and verify the reported Electron,
   Node, V8, and `NODE_MODULE_VERSION` facts.
4. Treat a combination outside the table as unverified until that workflow passes in your own CI.

Compatibility policy is recorded in [ADR-025](../adr/025-compatibility-confidence.md).
