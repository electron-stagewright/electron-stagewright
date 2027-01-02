# Electron Stagewright

[![npm](https://img.shields.io/npm/v/@electron-stagewright/core?label=npm)](https://www.npmjs.com/package/@electron-stagewright/core)
[![Docs](https://img.shields.io/badge/docs-GitHub%20Pages-a94e08)](https://electron-stagewright.github.io/electron-stagewright/)
[![CI](https://github.com/electron-stagewright/electron-stagewright/actions/workflows/ci.yml/badge.svg)](https://github.com/electron-stagewright/electron-stagewright/actions/workflows/ci.yml)
[![Real Electron E2E](https://github.com/electron-stagewright/electron-stagewright/actions/workflows/e2e-electron.yml/badge.svg)](https://github.com/electron-stagewright/electron-stagewright/actions/workflows/e2e-electron.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-1f6f5c)](LICENSE)

**Agentic UX testing for real Electron apps. Cue the app, prove the experience, and return bounded evidence through MCP.**

Electron Stagewright is a Model Context Protocol (MCP) server that lets Claude Code, Codex, Cursor,
Cline, Aider, and any MCP-compatible agent operate real Electron applications. Launch or attach,
inspect the accessibility tree, interact through stable refs, assert behavior with retrying
expectations, and capture diagnostics without turning every check into another agent round-trip.

## Why this exists

Browser automation already has mature agent tooling. Electron adds a different boundary: the main
process, renderer surfaces, native menus and dialogs, multiple windows, packaged runtimes, and
signed release artifacts. A browser API exposed through MCP does not cover that whole product.

Electron Stagewright is designed **agent-first from the primitive level up**:

- **Errors carry hints, suggested next actions, and similar-ref alternatives** — agents recover without an extra round-trip asking for context.
- **Every response reports its own token cost** — agents budget in real time, not after the fact.
- **`get_state` returns the full state envelope in one call** — visible, enabled, checked, focused, disabled, aria-expanded, aria-busy, aria-invalid. No 4-call chain to decide if a button is clickable.
- **`wait_for_state` accepts composite predicates** — `{ visible: true, enabled: true, focused: false }` evaluated atomically by the server. One call replaces three.
- **Snapshots flag `recently_changed` elements** — agents focus reasoning on what differs from the last view instead of reprocessing the whole tree.
- **Snapshot diffs are a parameter, not a separate tool** — `electron_snapshot({ since: 'last' })` returns only deltas. Fewer APIs to remember.
- **Compact text encoding on demand** — `electron_snapshot({ format: 'text' })` renders one line per element (`[3] textbox "Email" value="" focused`) with only non-default state, cutting snapshot tokens 5-10x versus the JSON shape when the agent just needs to look.
- **`expect_*` primitives replace read-compare-retry chains** — `electron_expect_text({ ref, equals: 'Welcome', timeoutMs: 5000 })` is one call, not five.
- **`electron_find` queries the accessibility tree semantically** — `{ role: 'button', name_contains: 'Submit', visible: true }` — no CSS selectors, no XPath, no guessing.
- **Hot-reload-aware** — snapshot and find responses report when the renderer reloaded since the previous baseline, so agents know refs may need refreshing.
- **Framework-agnostic snapshot** — built on accessibility roles and ARIA instead of framework-internal properties. Current fixtures cover vanilla, React, Vue, and Angular; the broader renderer matrix is still expanding.

## Electron-deep workflows

The server treats three Electron-specific workflows as first-class:

1. **Attach to a running dev server without restarting it.** `electron_attach` connects to apps exposing a loopback CDP endpoint, and `electron_inject` can attach to a running main process via the Node Inspector handshake when no debug flag was arranged up front.
2. **Session traces with deterministic replay and per-tool token budgets.** Inspired by Playwright's `trace.zip` but designed for LLM agent sessions: a timeline of tool calls, arguments, results, timings, and token estimates — replayable against a fresh app instance, with budgets so agents can cap runaway loops.
3. **End-to-end validation of signed, notarized, packaged `.app` bundles** — `codesign`, Gatekeeper assessment, autoUpdater feed inspection, URL-scheme declaration checks, and crash reporter machinery. The full production surface, not just dev.

Microsoft's official Playwright MCP team [explicitly declined](https://github.com/microsoft/playwright-mcp/pull/1291) to support Electron ("you can release your own server for Electron" — Pavel Feldman, lead). This project takes the invitation seriously.

## Quick start

Requires **Node.js 26.15.0 or newer** (`node -v`); on Linux the server also needs a display (`DISPLAY`,
`WAYLAND_DISPLAY`, or `xvfb-run -a`).

### Recommended: one-command setup (`init`)

From your Electron project root, install the pinned package set once and run `init`. It auto-detects
your app entry, fetches a missing Electron binary quietly on stderr (keeping MCP stdout clean),
runs `doctor`, and writes the config for `claude-code`, `cursor`, `codex`, `vscode`, or
`claude-desktop`:

```bash
pnpm add --save-dev --save-exact @electron-stagewright/core@0.13.0 playwright@1.66.0
pnpm exec electron-stagewright init --client claude-code --app-root "$PWD" --write
```

> **Zero-install `npx` fallback** (no `package.json` edits; keep `--prefix ~/` and the exact `--package` list identical across commands):
>
> ```bash
> npx -y --prefix ~/ --package @electron-stagewright/core@0.13.0 \
>   --package playwright@1.66.0 --package electron@45.7.0 \
>   electron-stagewright init --client claude-code --app-root "$PWD" --write
> ```

Omit `--write` to preview the snippet without touching disk, or add `--json` for machine-readable
output.

### Plugin with bundled agent skills

The repository also ships a plugin manifest ([`.claude-plugin/plugin.json`](.claude-plugin/plugin.json))
and four Agent Skills under `skills/` (`verify-desktop-change`, `assert-ui-state`,
`capture-diagnostics`, and `doctor`) generated from the public guides and validated against the live
tool manifest. Load it in Claude Code with `claude --plugin-dir /abs/path/to/electron-stagewright`
(after priming Electron once with `install-electron`), or see
[Install as a plugin with skills](docs/guides/connect-your-mcp-client.md#install-as-a-plugin-with-skills).

### For AI agents (minimal playbook)

- **Configure non-interactively:** run `init --client <claude-code|cursor|codex|vscode|claude-desktop> --app-root "$PWD" --write --json`.
- **Default tool loop:** `electron_launch({})` (auto-detects the built Electron entry under `--app-root`) → `electron_snapshot({ format: "text" })` (5–10x fewer tokens than JSON) → act by `ref` (`electron_click`, `electron_type`, `electron_type_into_editor`) → assert (`electron_expect_text`, `electron_expect_state`) → `electron_stop()`.
- **Low-context shell mode (no MCP manifest loaded):** use `electron-stagewright call <tool> [args-json]` or `electron-stagewright exec <script.json>` — see [Drive Electron from the CLI](docs/guides/cli-driver.md).
- **LLM index:** read [llms.txt](llms.txt) for a compact map of every guide and tool reference.

### Manual setup

If you prefer explicit steps instead of `init`:

```bash
npx -y --prefix ~/ --package @electron-stagewright/core@0.13.0 \
  --package playwright@1.66.0 --package electron@45.7.0 install-electron
npx -y --prefix ~/ --package @electron-stagewright/core@0.13.0 \
  --package playwright@1.66.0 --package electron@45.7.0 electron-stagewright doctor --json
claude mcp add electron-stagewright -- \
  npx -y --prefix ~/ --package @electron-stagewright/core@0.13.0 \
  --package playwright@1.66.0 --package electron@45.7.0 \
  electron-stagewright --tool-profile essential --app-root "$PWD"
```

When `--app-root` is set, calling `electron_launch({})` with no `main` auto-detects the project's
built Electron entry (`package.json` `main`, `.vite/build/main.js`, `out/main/index.js`,
`dist-electron/main.js`, or `dist/main.js`) and uses the project's Electron binary when present.

`claude mcp list` should then show the server as connected (or run `/mcp` inside a session), and
its tools appear as `mcp__electron-stagewright__electron_launch` and so on. Keep the `--package`
list identical across all three commands: `npx` caches each list separately, so adding the demo or
a plugin package means running `install-electron` and `doctor` again with the new list. Keep
`--prefix ~/` too: without it, `npx` skips any listed package the current project already has at
that version (an Electron app often has both Playwright and Electron), and the server, which runs
from npx's cache, cannot load it. The server still runs in the current directory. To move to
a newer release later, follow
[Update to a new release](docs/guides/connect-your-mcp-client.md#update-to-a-new-release).

The default Claude Code scope is local: it is available only in the current project and stays out
of unrelated workspaces. To share a reviewed configuration with a team, use `--scope project`,
which writes the same `mcpServers` shape to `.mcp.json`. See the
[Claude Code MCP scopes](https://code.claude.com/docs/en/mcp) for the host-specific behavior.

To verify a host before pointing it at your app, add the pinned
`@electron-stagewright/demo@0.2.0` package and use the [demo guide](docs/guides/demo.md). The demo
is opt-in, so a normal core installation neither loads nor depends on it.

For local development, build the checkout and point your MCP host at the built CLI:

```bash
pnpm install
pnpm build

claude mcp add electron-stagewright -- \
  node /abs/path/to/electron-stagewright/packages/core/dist/cli.js
```

Shared project `.mcp.json` shape:

```json
{
  "mcpServers": {
    "electron-stagewright": {
      "command": "npx",
      "args": [
        "-y",
        "--prefix",
        "~/",
        "--package",
        "@electron-stagewright/core@0.13.0",
        "--package",
        "playwright@1.66.0",
        "--package",
        "electron@45.7.0",
        "electron-stagewright",
        "--tool-profile",
        "essential"
      ]
    }
  }
}
```

Then from any MCP-compatible agent (tool names as Claude Code shows them; other hosts prefix them
differently):

```jsonc
// Launch (auto-detects the built Electron entry under --app-root; pass main/env to override)
mcp__electron-stagewright__electron_launch({})

// Inspect in compact text format (5-10x fewer tokens than JSON)
mcp__electron-stagewright__electron_snapshot({ format: "text" })
// → [1] button "Open File"
//   [2] button "Settings"
//   [3] textbox "Email" value=""
//   [4] heading "Welcome"

// Interact by ref
mcp__electron-stagewright__electron_click({ ref: 2 })

// Wait for a composite state in one call
mcp__electron-stagewright__electron_wait_for_state({
  ref: 3, state: { focused: true, enabled: true }, timeoutMs: 2000
})

// Assert + retry in one call instead of read-compare-retry chain
mcp__electron-stagewright__electron_expect_text({ ref: 4, equals: "Welcome back" })

// Stop
mcp__electron-stagewright__electron_stop()
```

The full tool list — every tool, its parameters, and operation type — is in
[TOOL-REFERENCE.md](TOOL-REFERENCE.md), generated from the live dispatcher manifest
(`pnpm docs:tools`).

## Documentation

- [Getting started](docs/guides/getting-started.md) — from a clean checkout to a complete driven
  session against the bundled example app.
- [Try the packaged demo](docs/guides/demo.md) — verify a published MCP host setup against a local,
  multi-window Electron task board without supplying your own app path.
- [Connect your MCP client](docs/guides/connect-your-mcp-client.md) — wire the published package
  into Claude Code, Codex, Claude Desktop, Cursor, VS Code, opencode, or any MCP host, confirm it connected, update it, or remove it.
- [Launch, attach, or inject](docs/guides/launch-or-attach.md) — getting a session against YOUR
  app, including apps that are already running.
- [Assert UI state](docs/guides/assert-ui-state.md) — refs vs selectors, the `expect_*` family,
  waits, and snapshot diffs.
- [Type into code editors](docs/guides/type-into-code-editors.md) — the reliable Monaco / EditContext
  typing path, `replace`, the auto-pairing caveat, and how to verify the text landed.
- [Drive Electron from the CLI](docs/guides/cli-driver.md) — shell-first `call` and `exec`
  subcommands without loading an MCP tool manifest, plus exporting recorded traces as
  `@playwright/test` specs via `@electron-stagewright/plugin-trace`.
- [Capture diagnostics](docs/guides/capture-diagnostics.md) — screenshots, console, dialogs, and
  session traces.
- [Load, configure, and diagnose plugins](docs/guides/plugins.md) — explicitly load plugins, grant
  their narrowest gates, and inspect enabled tools and safe config with `electron_plugins`.
- [Migrate from electron-driver](docs/guides/migrate-from-electron-driver.md) — tool-by-tool
  mapping and the conceptual shifts.
- [Choose an Electron MCP server](docs/guides/choosing-an-electron-mcp-server.md) — compare
  Electron automation workflows by capability, trust boundary, recovery evidence, and your own app.
- [Compatibility](docs/guides/compatibility.md) — see which Node, Electron, operating-system, and
  transport combinations are verified by unit tests or real-runtime CI.
- [Concepts](docs/guides/concepts.md) — the agent-native model and why the server is shaped the way
  it is: the response envelope, refs, snapshots, retrying assertions, sessions, and the eval/plugin
  trust model, each linked to the decision that set it.
- [Security model](docs/guides/security-model.md) — the trust model, the controls behind
  `--allow-eval`, and a deployment checklist.
- [Guides index](docs/guides/README.md) · [TOOL-REFERENCE.md](TOOL-REFERENCE.md) ·
  [Architecture Decision Records](docs/adr/README.md).

## Server flags

Pass these after the CLI path in your MCP host config (the `args` array). All default to the safe
option; diagnostics go to stderr (stdout is reserved for the JSON-RPC protocol channel).

| Flag                                        | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--allow-eval[=main\|renderer]`             | Register the `electron_eval_main` / `electron_eval_renderer` tools, which run arbitrary JavaScript in the main / renderer process. Default off — the eval tools are hidden and uncallable. Bare `--allow-eval` enables both; `--allow-eval=renderer` (or `=main`) grants only that target for least privilege. Also gates plugin tools that call eval seams directly, such as IPC main-process tools (`main`) and storage IndexedDB tools (`renderer`).                                                                                                                                                   |
| `--app-root <dir>`                          | Confine host paths to within `<dir>`: `electron_launch`'s `main`, `executablePath`, and `cwd`, plus the files read by `electron_set_files` / `electron_drop_file`. Default unset (no confinement). Set it to your app/project root so a tool call cannot launch a binary from elsewhere on the host, nor read a file outside the project into the app under test. It also makes `electron_launch({ main })` use the Electron installed in that operator-configured root by default (`runtime: "server"` opts out); an explicit `executablePath` remains authoritative.                                    |
| `--screenshot-dir <dir>`                    | Default directory `electron_screenshot` writes into when the call gives no explicit path. Default: the OS temp dir.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `--operation-timeout-ms <n>`                | Per-dispatch backstop timeout (ms); a handler that never settles resolves as a retryable `OPERATION_TIMEOUT` instead of hanging the agent on a frozen app. Default 120000; `0` disables it.                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--tool-profile <profile>`                  | Select the core tool surface: `minimal` (20-tool compact loop for hosts with strict tool/context caps), `essential` (default — launch/attach, windows, snapshot/find, interact, navigate/reload, assert, screenshot, console logs, dialog handler), `testing` (broader test-driving tools), `debug` (inspector injection and discovery diagnostics), or `full` (complete core catalog). Eval authorization and explicitly loaded plugins compose independently.                                                                                                                                           |
| `--demo`                                    | Resolve an installed `@electron-stagewright/demo` package and use its Electron entry when `electron_launch` omits `main` and `executablePath`. It is opt-in and never becomes a normal core dependency. Install the pinned demo beside core when configuring a published `npx` or global setup. Cannot be combined with `--app-root`.                                                                                                                                                                                                                                                                     |
| `init [--client <client>] [--write]`        | Configure Claude Code, Cursor, Codex, VS Code, or Claude Desktop in one command: detects the app entry under `--app-root`, installs or locates Electron (pass `--skip-electron-install` to skip provisioning; progress goes to stderr), runs `doctor`, and prints or atomically writes the host config.                                                                                                                                                                                                                                                                                                   |
| `call <tool> [args-json]` / `exec <script>` | Run one tool call (`call`, tearing down its session on exit) or a multi-step JSON script (`exec`, keeping one session across steps) directly from the shell through the same dispatcher, `--app-root` confinement, and exit/signal (`SIGINT`/`SIGTERM`/`SIGHUP`) teardown as MCP stdio, without loading an MCP tool manifest.                                                                                                                                                                                                                                                                             |
| `doctor [--json]`                           | Run preflight checks without starting MCP stdio: Node, Playwright, Electron, Linux display, configured paths, eval policy, project runtime alignment, and the exact serve configuration. Pass the same plugin/config/profile/timeout/demo flags you plan to serve with; doctor imports and briefly sets up only those explicitly trusted plugins, validates the complete server object graph, then tears it down. JSON mode includes bounded runtime/configuration facts and exits non-zero when a required check fails. Run it as `electron-stagewright doctor --json`, never as an MCP server argument. |
| `production validate --app <path> [--json]` | Validate a packaged macOS `.app`, Windows `.exe`/`.msi`, or Linux `.AppImage` without starting MCP stdio. Requires `@electron-stagewright/plugin-production` installed beside core. Artifact-aware defaults select the relevant trust checks. JSON mode emits one versioned report; exits `0` with no failed checks, `1` with verified failures, and `2` for invalid usage or input.                                                                                                                                                                                                                      |
| `--plugin <name\|path>`                     | Load a plugin by package name, first-party short name, or file path. Repeatable; a single value may be comma-separated. e.g. `--plugin trace` expands to `@electron-stagewright/plugin-trace`. After loading one, call `electron_plugins` to inspect enabled or disabled tools and their gate requirements.                                                                                                                                                                                                                                                                                               |
| `--plugin-config <name>=<json>`             | Supply a plugin's config as inline JSON, validated against its schema. Keyed by plugin name; invalid input reports its Zod field path and correction input. `electron_plugins` returns only fields the plugin explicitly marks safe.                                                                                                                                                                                                                                                                                                                                                                      |

The server exits `0` after a clean shutdown (SIGINT, SIGTERM, or the host closing stdin), `1` when
startup or shutdown teardown fails, and `2` for invalid usage such as an unknown flag.

Security defaults worth knowing when wiring this into another project: arbitrary JS (the
`--allow-eval` policy) and host-path launches (`--app-root`) are opt-in; `electron_launch` refuses
runtime-altering env vars (`ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`, `LD_*`, `DYLD_*`); and
user-supplied regex / text / key arguments are length- and complexity-bounded so a hostile tool call
cannot wedge the server.

`essential` is the default profile: it covers launch/attach, window switching, snapshot/find,
interaction, navigation/reload, wait, assertions, screenshots, console logs, and dialog handling in
a compact initial manifest under 12K BPE tokens. Pass `--tool-profile minimal` (20 tools) for hosts
with strict tool or context caps, `--tool-profile testing` for broader interaction/read/surface
tools, `--tool-profile debug` for inspector injection and port discovery, or `--tool-profile full`
for the complete core catalog. See [ADR-021](docs/adr/021-tool-profiles-and-manifest-budgets.md) for
the measured budget policy.

## What each response looks like (the agent-UX detail)

Success, for example from `electron_expect_text`:

```jsonc
{
  "ok": true,
  "session_id": "pw-...",
  "matched": true,
  "actual": "Welcome back",
  "_meta": {
    "estimated_tokens": 24,
    "elapsed_ms": 142,
    "session_id": "pw-...",
  },
}
```

Error:

```jsonc
{
  "ok": false,
  "error": "ref 7 not found in current snapshot",
  "code": "REF_NOT_FOUND",
  "hint": "The DOM may have rerendered since the last snapshot.",
  "next_actions": ["electron_snapshot()", "electron_find({ role: \"button\" })"],
  "similar_refs": [
    { "ref": 9, "role": "button", "name": "Submit" },
    { "ref": 12, "role": "button", "name": "Cancel" },
  ],
  "retryable": false,
  "http": 404,
  "_meta": { "estimated_tokens": 89, "elapsed_ms": 23 },
}
```

The agent has everything to decide its next move without asking for context.

## Architecture

Three transport implementations behind a single `ITransport` interface, so the project survives if Playwright's experimental `_electron` API changes or gets deprecated:

- **`PlaywrightElectronTransport`** — `_electron.launch()`, fast path (default).
- **`CDPTransport`** — Chrome DevTools Protocol direct, no Playwright dependency; launches packaged executables through a managed loopback endpoint or attaches to an existing one, with iframe, webview and `WebContentsView` surface targeting plus snapshot/find, eval, observe, and interaction on the selected surface.
- **`InjectorTransport`** — Node Inspector handshake into a running process; supports main-process eval, window discovery, and console capture when an app was not started with a CDP endpoint.

Plugin model: a small core, with domain capabilities shipped as separate `@electron-stagewright/plugin-*` packages loaded explicitly via `--plugin` (the core never auto-scans). Shipped today:

| Plugin                                    | Alias        | Eval gate                                                                                                               | Purpose                                                                                                                                                                                                                         |
| ----------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@electron-stagewright/plugin-a11y`       | `a11y`       | None                                                                                                                    | Surface-scoped `axe-core` audits with bounded violations and incomplete checks.                                                                                                                                                 |
| `@electron-stagewright/plugin-budget`     | `budget`     | `--allow-eval=main` (+ renderer for IPC/startup/kept snapshots); `budget_check` & renderer summary leak check need none | Performance budgets for startup, per-process memory, main-thread stalls, IPC latency, bundle size, and cross-process heap-snapshot leak checks (`budget_check`, `budget_memory_leak_check`, `electron-stagewright-budget` CLI). |
| `@electron-stagewright/plugin-clock`      | `clock`      | None                                                                                                                    | Deterministic renderer virtual time via the Playwright clock seam.                                                                                                                                                              |
| `@electron-stagewright/plugin-ipc`        | `ipc`        | `--allow-eval=main`                                                                                                     | Capture, invoke, and stub Electron IPC channels and allowlisted main-process APIs.                                                                                                                                              |
| `@electron-stagewright/plugin-native-ui`  | `native-ui`  | None                                                                                                                    | Inspect/invoke the application menu, capture native notifications (including startup), and inspect/trigger system tray events.                                                                                                  |
| `@electron-stagewright/plugin-network`    | `network`    | None                                                                                                                    | Renderer request/response capture (metadata, headers, optional bounded bodies) and stubbing via the transport seam.                                                                                                             |
| `@electron-stagewright/plugin-production` | `production` | None for artifact validation; `--allow-eval=main` for live `webPreferences`                                             | Validate packaged macOS `.app`, Windows `.exe`/`.msi`, and Linux `.AppImage` artifacts (signing, notarization, Gatekeeper, fuses, updater/crash machinery) via MCP, API, or CLI.                                                |
| `@electron-stagewright/plugin-storage`    | `storage`    | None for cookies/snapshots/Web Storage; `--allow-eval=renderer` for IndexedDB                                           | Read, seed, and assert cookies, storage snapshots, `localStorage`/`sessionStorage`, and IndexedDB with default cookie redaction.                                                                                                |
| `@electron-stagewright/plugin-trace`      | `trace`      | None                                                                                                                    | Session traces, deterministic replay, per-tool token budgets, HTML trace viewer, and `@playwright/test` spec export (`trace_promote` / `electron-stagewright-replay --emit-playwright`).                                        |
| `@electron-stagewright/plugin-visual`     | `visual`     | None                                                                                                                    | BrowserWindow visual baselines with explicit update confirmation, environment metadata, confined artifact roots, and actual/diff evidence.                                                                                      |
| `@electron-stagewright/plugin-webmcp`     | `webmcp`     | None                                                                                                                    | Experimental: inspect, assert, and invoke page-registered `document.modelContext` WebMCP tools on Electron 45+ with `--enable-blink-features=WebMCP` on secure origins.                                                         |

Two packages ship inside your app rather than in a test session. **`origin-migration`** copies `localStorage` and OPFS from `file://` to a custom-scheme origin once, at startup, safe to interrupt and retry ([ADR-031](docs/adr/031-origin-migration-library.md)). **`host-supervisor`** runs one stateful host off the main thread, in a worker thread or a `utilityProcess`, and supervises its life — lazy start, drain on stop, cancellation, and fatal or bounded restart ([ADR-032](docs/adr/032-host-supervisor-library.md)); core's `createIsolatedPlugin` adapter builds on it for opt-in out-of-process plugin isolation ([ADR-033](docs/adr/033-out-of-process-plugin-isolation.md)).

## Dogfooding targets

The MCP is built against two real Electron applications maintained by the author, covering distinct verticals so the design doesn't accidentally bias to one shape:

- **Code-editor shape** — a code editor with runtime sandboxes, licensing, and IPC-heavy state. Stresses keyboard-driven flows, editor state, and license verification.
- **POS shape** — a multi-tenant Point of Sale desktop app with embedded Fastify server and SQLite. Stresses forms, large tables, embedded backend, auto-updater feeds.

If your Electron app has a shape these don't cover, [open an issue](https://github.com/electron-stagewright/electron-stagewright/issues) — we'd love to add it as an example fixture.

## Security

The server is a **privileged local tool, not a sandbox**: it drives a real app and, under an eval opt-in (`--allow-eval` or a target-specific variant), runs arbitrary JavaScript inside it, so only a trusted agent host should invoke it. The [security model](docs/guides/security-model.md) covers the trust boundaries, the controls (eval opt-in + blocklist, channel allowlists, launch confinement, structured redaction), and a deployment checklist; the posture is recorded in [ADR-014](docs/adr/014-security-posture-and-threat-model.md). To report a vulnerability, see [SECURITY.md](.github/SECURITY.md).

## Contributing

This project is in its earliest days. Issues and discussions welcome — read the [documentation site](https://electron-stagewright.github.io/electron-stagewright/), check [Troubleshooting](docs/guides/connect-your-mcp-client.md#troubleshooting), see [CONTRIBUTING.md](.github/CONTRIBUTING.md) for the workflow, [CODE_OF_CONDUCT.md](.github/CODE_OF_CONDUCT.md) for community expectations, and [GOVERNANCE.md](.github/GOVERNANCE.md) for how the project is run and the path to becoming a co-maintainer.

### Selecting test projects

`pnpm test` and `pnpm test:coverage` select the ordinary `unit` project, retained across
all six OS/Node CI cells. `pnpm test:real` selects the serialized `real-electron` project
and checks actual JSON results against `scripts/real-test-inventory.json` (37 reviewed files,
64 scenarios). It refuses missing binaries/required native-addon fixture inputs and rejects
missing, skipped or zero execution on every platform. Prepare the native-addon inputs with
`node scripts/prepare-native-addon-fixture.mjs` and export the variables it prints (on Windows it
also fetches Electron's `node.lib` and points at npm's bundled node-gyp, which needs MSVC).
Packed CLI qualification stays separate.

## License

MIT — see [LICENSE](LICENSE).
