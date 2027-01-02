# Run Electron Stagewright in GitHub Actions (CI)

Use the reusable composite action at
[`.github/actions/setup/action.yml`](../../.github/actions/setup/action.yml) to install or reuse
`@electron-stagewright/core`, cache the Electron binary across Linux, macOS, and Windows runners,
ensure `xvfb-run` is available on headless Linux, and run `electron-stagewright doctor --json` as a
preflight check.

## Quick start (Ubuntu)

The action does not bundle `actions/setup-node`, so configure Node.js 26.15.0 or newer first
(default `ubuntu-24.04` runners ship an older Node 22 build). On Ubuntu 24.04+ and 26.04 runners,
set `ELECTRON_DISABLE_SANDBOX: '1'` explicitly to work around AppArmor unprivileged user-namespace
restrictions — the action never exports that variable implicitly.

```yaml
name: Electron UX checks

on: [push, pull_request]

permissions:
  contents: read

jobs:
  e2e:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    env:
      ELECTRON_DISABLE_SANDBOX: '1'
    steps:
      - uses: actions/checkout@v6

      - uses: actions/setup-node@v6
        with:
          node-version: 26
          check-latest: true

      - name: Install project dependencies
        run: npm ci

      - name: Setup Electron Stagewright
        id: stagewright
        uses: electron-stagewright/electron-stagewright/.github/actions/setup@main
        with:
          version: 'auto'

      - name: Run scripted Electron check
        shell: bash
        env:
          XVFB_PREFIX: ${{ steps.stagewright.outputs.xvfb-prefix }}
        run: |
          $XVFB_PREFIX electron-stagewright exec ./tests/smoke.stagewright.json --app-root "$PWD"
```

> **Pinning the action ref:** Until the first tagged release that ships `.github/actions/setup`,
> reference `@main` or pin a full commit SHA from `electron-stagewright/electron-stagewright` (for
> example `electron-stagewright/electron-stagewright/.github/actions/setup@<40-char-sha>`). During a
> release-bump window on `main` before npm publish finishes, passing an explicit `version: '0.13.0'`
> shields isolated installs from requesting an unpublished version.

## Cross-platform matrix (Linux, macOS, Windows)

Use `version: '0.13.0'` when the repository does not declare `@electron-stagewright/core` as a
local dependency. The action installs the pinned package set into an isolated directory under
`RUNNER_TEMP` without mutating your `package.json`, lockfile, or `node_modules`, and prepends its
`.bin` directory to `PATH` for subsequent steps.

```yaml
name: Cross-platform Electron checks

on: [push, pull_request]

permissions:
  contents: read

jobs:
  e2e:
    runs-on: ${{ matrix.os }}
    timeout-minutes: 25
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, macos-latest, windows-latest]
    env:
      ELECTRON_DISABLE_SANDBOX: ${{ matrix.os == 'ubuntu-latest' && '1' || '' }}
    steps:
      - uses: actions/checkout@v6

      - uses: actions/setup-node@v6
        with:
          node-version: 26
          check-latest: true

      - name: Build app
        run: npm ci && npm run build

      - name: Setup Electron Stagewright
        id: stagewright
        uses: electron-stagewright/electron-stagewright/.github/actions/setup@main
        with:
          version: '0.13.0'

      - name: Verify CLI and run checks
        shell: bash
        env:
          XVFB_PREFIX: ${{ steps.stagewright.outputs.xvfb-prefix }}
        run: |
          electron-stagewright --version
          $XVFB_PREFIX electron-stagewright exec ./tests/smoke.stagewright.json --app-root "$PWD"
```

Use `shell: bash` on steps that expand `xvfb-prefix`: on headless Linux it evaluates to
`xvfb-run --auto-servernum`, while on macOS, Windows, and headed Linux runners it is empty so the
same step works across all three operating systems.

## Project-local reuse vs pinned isolated install

- **Project-local (`version: 'auto'`, default):** walks upward from `working-directory` (stopping at
  `GITHUB_WORKSPACE` when inside it) to locate `node_modules/@electron-stagewright/core`, follows
  pnpm/workspace symlinks safely, and verifies that both `playwright` and `electron` resolve from
  that install (skipping the `electron` peer requirement when `ELECTRON_OVERRIDE_DIST_PATH` is set).
  If local peers are incomplete or `@electron-stagewright/core` is absent, it falls back cleanly to
  an isolated `RUNNER_TEMP` install.
- **Pinned isolated (`version: '0.13.0'`):** always installs the exact requested versions into a
  private `RUNNER_TEMP` prefix, leaving your workspace untouched.
- **Monorepos:** pass `working-directory: packages/desktop` so version detection, hoisted `.bin`
  lookup, and `doctor --json` run against the Electron workspace package.

## Electron binary caching

Electron 42+ does not extract its binary during `npm install` or `pnpm install`. The action:

1. Detects the Electron version using this precedence: explicit `electron-version` input ->
   installed `node_modules/electron/package.json` (walking upward) -> lockfile (`pnpm-lock.yaml`,
   `package-lock.json`, `yarn.lock`, walking upward) -> `package.json` -> bundled default.
2. Caches the Electron release zip with `actions/cache@v5` under the key
   `stagewright-electron-${{ runner.os }}-${{ runner.arch }}-<electron-version>`.
3. Uses `electron_config_cache` (the environment variable read by `electron/install.js`), falling
   back to `ELECTRON_CACHE`, then the OS default cache directory:
   - Linux: `${XDG_CACHE_HOME:-$HOME/.cache}/electron`
   - macOS: `~/Library/Caches/electron`
   - Windows: `%LOCALAPPDATA%\electron\Cache`
4. Verifies `dist/version`, `path.txt`, and the extracted executable before skipping `install.js`,
   and verifies again after `install.js` exits so silent no-ops fail loudly instead of causing
   downstream launch timeouts.

To use a custom cache directory, set `electron_config_cache` in your job or step `env:`.

## Inputs

| Input                | Default  | Description                                                                                                        |
| -------------------- | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `version`            | `'auto'` | `'auto'` (reuse project-local install when complete) or an exact semver pin for `@electron-stagewright/core`.      |
| `electron-version`   | `'auto'` | `'auto'` (detect from `node_modules`, lockfile, or `package.json`) or an exact semver pin for `electron`.          |
| `playwright-version` | `'auto'` | `'auto'` (detect from `node_modules`, lockfile, or `package.json`) or an exact semver pin for `playwright`.        |
| `working-directory`  | `'.'`    | Project directory used to detect local installs, resolve Electron metadata, and set `cwd` for `doctor --json`.     |
| `cache`              | `'true'` | Enable (`'true'`) or disable (`'false'`) `actions/cache@v5` for the Electron binary archive.                       |
| `setup-xvfb`         | `'true'` | Ensure both `xvfb-run` and `xauth` are installed on headless Linux runners and populate `xvfb-prefix`.             |
| `run-doctor`         | `'true'` | Run `electron-stagewright doctor --json` preflight (`'true'` or `'false'`).                                        |
| `fail-on-doctor`     | `'true'` | Fail the action if `doctor-status` is `'fail'` (`'true'` or `'false'`). `doctor-status` is written before failing. |

## Outputs

| Output             | Description                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------- |
| `version`          | Resolved `@electron-stagewright/core` version (for example `0.13.0`).                                       |
| `doctor-status`    | Preflight outcome: `'pass'`, `'fail'`, or `'skipped'`.                                                      |
| `binary-path`      | Resolved Electron executable path (`ELECTRON_OVERRIDE_DIST_PATH` first, then project or isolated Electron). |
| `cli-path`         | Resolved path to the `electron-stagewright` CLI entrypoint.                                                 |
| `electron-version` | Resolved Electron version used for cache keying and binary provisioning.                                    |
| `cache-hit`        | Normalized `'true'` or `'false'` indicating whether the Electron archive cache hit.                         |
| `xvfb-prefix`      | `'xvfb-run --auto-servernum'` on headless Linux when `setup-xvfb: 'true'`, otherwise empty string `''`.     |

## Troubleshooting

- **Node version warning or `doctor` fails on `node`:** Add `actions/setup-node@v6` with
  `node-version: 26` and `check-latest: true` before calling the setup action.
- **Keep diagnostics when `doctor` fails:** Set `fail-on-doctor: 'false'`, inspect
  `steps.stagewright.outputs.doctor-status`, and upload logs before failing the job explicitly.
- **Headless Linux without `apt-get` (Alpine/Fedora containers):** Install `xvfb` and `xauth` in
  your container image before this step, or pass `setup-xvfb: 'false'` and supply your own display.
- **Custom prebuilt Electron binary:** Set `ELECTRON_OVERRIDE_DIST_PATH` to the directory containing
  your Electron binary; the action skips `install.js` and exposes the resolved path in `binary-path`.
- **Running commands without an MCP host:** See [Drive Electron from the CLI](./cli-driver.md) for
  `electron-stagewright call` and `electron-stagewright exec`.
