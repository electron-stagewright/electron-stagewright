# @electron-stagewright/core

The core MCP server for [Electron Stagewright](https://github.com/electron-stagewright/electron-stagewright):
agentic UX testing for real Electron apps.

Launch or attach, inspect the accessibility tree, interact through stable refs, assert behavior with
retrying expectations, and capture bounded evidence through the Model Context Protocol.

> Early release. Published versions are exercised against real Electron on macOS, Windows, and
> Linux; APIs may still evolve before 1.0.

[Run the packaged demo](https://electron-stagewright.github.io/electron-stagewright/guides/demo.html)
or read the
[getting-started guide](https://electron-stagewright.github.io/electron-stagewright/guides/getting-started.html)
before pointing the server at your own app.

## Quick start (one-command `init`)

Requires Node.js 26.15.0 or newer, and on Linux a display (`DISPLAY`, `WAYLAND_DISPLAY`, or
`xvfb-run -a`). From your Electron project root, install locally and run `init` to auto-detect your
app entry, fetch Electron quietly on stderr (keeping MCP stdout clean), run `doctor`, and write your
client config (`claude-code`, `cursor`, `codex`, `vscode`, or `claude-desktop`):

```bash
pnpm add --save-dev --save-exact @electron-stagewright/core@0.13.0 playwright@1.66.0
pnpm exec electron-stagewright init --client claude-code --app-root "$PWD" --write
```

Or use the pinned zero-install `npx` fallback (keep `--prefix ~/` and the exact `--package` list
identical across commands):

```bash
npx -y --prefix ~/ --package @electron-stagewright/core@0.13.0 \
  --package playwright@1.66.0 --package electron@45.7.0 \
  electron-stagewright init --client claude-code --app-root "$PWD" --write
```

### Manual steps

```bash
npx -y --prefix ~/ --package @electron-stagewright/core@0.13.0 \
  --package playwright@1.66.0 --package electron@45.7.0 install-electron
npx -y --prefix ~/ --package @electron-stagewright/core@0.13.0 \
  --package playwright@1.66.0 --package electron@45.7.0 electron-stagewright doctor --json
npx -y --prefix ~/ --package @electron-stagewright/core@0.13.0 \
  --package playwright@1.66.0 --package electron@45.7.0 electron-stagewright
```

Or install globally once and run the bin directly:

```bash
npm install -g @electron-stagewright/core@0.13.0 playwright@1.66.0 electron@45.7.0
install-electron
electron-stagewright
```

## Use from a checkout

```bash
pnpm install
pnpm build
node packages/core/dist/cli.js
```

Useful CLI subcommands and flags:

- `init [--client <client>] [--app-root <dir>] [--write] [--json]` detects the Electron entry,
  provisions Electron quietly, runs `doctor`, and prints or atomically writes the client config.
- `call <tool> [args-json]` / `exec <script.json>` drives Electron directly from the shell through
  the same dispatcher and `--app-root` confinement without loading an MCP tool manifest.
- `--tool-profile <essential|testing|debug|full>` selects the core tool surface. `essential` is the
  default (compact manifest under 12K BPE tokens covering launch/attach, windows, snapshot/find,
  interact, wait, assert, screenshot, console logs, and dialogs); eval and explicitly loaded plugins
  compose independently.
- `--allow-eval[=main|renderer]` registers `electron_eval_main` and/or `electron_eval_renderer`.
- `--screenshot-dir <path>` changes where screenshots are written when a tool call omits an explicit
  path.
- `--app-root <path>` confines launch/file/screenshot paths, enables `electron_launch({})` entry
  auto-detection, and defaults to the project's Electron binary (`runtime: "server"` opts out).
- `--chromium-sandbox` keeps the Chromium sandbox enabled on Linux Playwright launches (requires
  Playwright `>= 1.59.0` and Linux host sandbox support).
- `doctor --json` runs a machine-readable preflight for Node, Playwright, Electron, display setup,
  configured paths, eval policy, target runtime alignment, and the exact serve configuration. Run it
  as `electron-stagewright doctor --json`, never as an MCP server argument.
- `production validate --app <path> --json` delegates macOS, Windows, or Linux release-artifact
  validation to `@electron-stagewright/plugin-production` without starting MCP stdio.

## Use with Claude Code

```bash
claude mcp add electron-stagewright -- \
  npx -y --prefix ~/ --package @electron-stagewright/core@0.13.0 \
  --package playwright@1.66.0 --package electron@45.7.0 \
  electron-stagewright --tool-profile essential --app-root "$PWD"
```

Run `claude mcp list` to confirm the server is connected; its tools appear as
`mcp__electron-stagewright__electron_launch` and so on.

## License

MIT. See [LICENSE](../../LICENSE) at the repository root.
