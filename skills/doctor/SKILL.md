---
name: doctor
description: 'Run standalone and in-session Stagewright environment preflight checks (Node, Playwright, Electron binary, Linux display, app-root runtime alignment) and apply deterministic fixes. Use when the MCP server fails to start, launch fails, or runtime checks warn.'
---

<!-- Generated from docs/guides/connect-your-mcp-client.md by packages/core/scripts/build-agent-resources.mjs. Do not edit manually. -->

# Diagnose Electron Stagewright setup

## Agent quick reference: environment doctor

1. **Run the standalone preflight first** (outside MCP stdio, with the exact flags the host uses):
   - Project-local install: `pnpm exec electron-stagewright doctor --json --app-root "$PWD"`
   - Pinned `npx` install: run `install-electron` first, then run
     `npx -y --prefix ~/ --package … -- electron-stagewright doctor --json` with the exact same
     `--prefix ~/` and `--package` list as the host config (placing `--prefix` and `--package`
     before `electron-stagewright`). Never append `doctor` to MCP server `args`.
2. **Inspect live session diagnostics when connected.**
   - Call `electron_doctor` (available under `--tool-profile debug` or `--tool-profile full`) to
     read `{ doctor_ok, checks, runtime }` inside a session without launching an app.
   - Use `electron_status` and `electron_info` to inspect an active session, `electron_discover_running`
     (in `debug` / `full`) to find running debuggable Electron instances, and `electron_plugins`
     (when plugins are loaded) to confirm enabled plugin tools and gate status.
3. **Fix each failed or warned check deterministically:**
   - `node` failed: upgrade to Node.js 26.15.0 or newer.
   - `electron` binary missing: run `install-electron` outside the MCP session so download output
     never corrupts MCP stdout.
   - `playwright` or `electron` not found under `npx`: pass `--prefix ~/` right after `-y` and keep
     the `--package` list identical across `install-electron`, `doctor`, and host config.
   - `npx` fails with `ENOENT` on native Windows or times out on first start: on Windows, wrap
     `npx.cmd` with `cmd.exe /d /c npx.cmd` (or run `electron-stagewright init --write` for a
     project-local `node` launch); on cold caches, pre-warm with `install-electron` or raise the
     client startup timeout.
   - `display` failed on Linux: forward `DISPLAY`, `WAYLAND_DISPLAY`, and `XAUTHORITY` into the MCP
     host, or wrap startup with `xvfb-run -a`.
   - `project_runtime` warned about ABI or native addons: configure `--app-root <project>` so
     `electron_launch` uses the app-local Electron binary instead of `runtime: "server"`.
4. **Distinguish client-side permission blocks from server errors:** if the agent reports that
   `electron_click` or `electron_type` was blocked and the server logs no incoming call, the host's
   automatic permission mode (for example Claude Code) blocked the action before sending it — switch
   to a confirmation permission mode or approve the action in the client.
5. **Regenerate host configuration when needed.** Run
   `electron-stagewright init --client <claude-code|cursor|codex|vscode|claude-desktop> --app-root "$PWD" --write`
   to verify Electron, re-run `doctor`, and atomically update the client config.
