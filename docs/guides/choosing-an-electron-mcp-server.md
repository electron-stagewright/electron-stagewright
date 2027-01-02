# Choose an Electron MCP server

Electron automation servers overlap in the basics: launch an app, inspect its UI, and send input.
The useful choice is therefore about the workflow you need to prove, the trust boundary you can
accept, and the recovery information your agent needs when a run does not go as planned — not a
single tool-count or latency score.

This guide compares the public surfaces that were reviewed on **2027-01-02**. Projects change;
follow the linked primary documentation before making a production decision.

## The practical choices

| If your primary need is…                                                               | Start by evaluating…                                                                | Why                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A compact, single-session Playwright driver for a built Electron entry point           | [electron-driver](https://github.com/mesomya/electron-driver)                       | Its public v0.3.1 README describes a 38-tool Playwright `_electron` server with one owned session, selector-oriented interaction, screenshots, console capture, and main/renderer eval.                                                                                                                                                      |
| CDP-oriented automation and a configurable security-level model                        | [laststance/electron-mcp-server](https://github.com/laststance/electron-mcp-server) | Its v2.0.1 README describes CDP integration, granular `electron_*` tools, and `STRICT` through `DEVELOPMENT` security profiles.                                                                                                                                                                                                              |
| Browser-first MCP automation (or CDP attach to an exposed renderer)                    | [Playwright MCP](https://github.com/microsoft/playwright-mcp)                       | Microsoft's official browser MCP server provides accessibility snapshots and can attach to a remote CDP endpoint, but [does not add `_electron` launch or main-process support](https://github.com/microsoft/playwright-mcp/pull/1291).                                                                                                      |
| Low-context CLI-first browser automation (standalone CLI, not an MCP server)           | [agent-browser](https://github.com/vercel-labs/agent-browser)                       | A persistent-daemon CLI built for shell-native agents without loading an MCP tool manifest. It can attach to a renderer over CDP, but does not manage Electron launch, main-process IPC, native menus/tray, or packaged-artifact checks.                                                                                                     |
| OS accessibility-tree computer-use CLI across native desktop apps (standalone CLI)     | [agent-desktop](https://github.com/vercel-labs/agent-desktop)                       | Vercel's Rust CLI (v1.4.1, Apache-2.0) drives macOS, Windows, and Linux apps through OS accessibility trees without CDP or WebView attachment. It spans non-Electron windows and system chrome, but does not manage Electron launch, main-process IPC, DOM snapshot refs, or packaged-artifact checks.                                       |
| CLI-first UI automation for mobile and desktop targets (standalone CLI)                | [agent-device](https://github.com/callstack/agent-device)                           | Callstack's MIT-licensed CLI (v0.22.23) covers mobile simulators/devices and desktop targets with raw PNG screenshot transport, `--timeout <ms>` wait budgets, and changing-node diagnostics on unsettled waits. It does not manage Electron launch, main-process IPC, or packaged-build validation.                                         |
| Deep Chromium DevTools inspection over CDP                                             | [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)        | Official DevTools-first server for inspecting network, performance traces, and DOM via CDP (including an Electron renderer exposed with `--remote-debugging-port`), without Electron launch, main-process IPC, or packaged-build validation.                                                                                                 |
| Agentic UX testing for Electron that must inspect, assert, recover, and leave evidence | Electron Stagewright                                                                | Combines stable snapshot refs, retrying `electron_expect_*` assertions, structured recovery envelopes, multi-session launch/attach/inject, CLI `call`/`exec`, and explicit plugins (including `@playwright/test` export via `plugin-trace`). Trade-off: heavier setup than a bare CDP attach if you only need quick renderer DOM inspection. |

None of these rows is a claim that one project is universally better. The right answer depends on
your app, the host agent, and the workflow you need to make repeatable.

## Choose Electron Stagewright when

- **An agent must verify an outcome, not merely send input.** The `electron_expect_*` family keeps
  polling, comparison, and the final expected/actual evidence in one server-side call. See
  [Assert UI state](./assert-ui-state.md).
- **Your app needs a resilient inspection loop.** Snapshots use accessible roles, names, state, and
  stable refs; errors carry codes, recovery hints, and similar-ref candidates instead of leaving
  the host to parse prose. [Concepts](./concepts.md) explains that model.
- **You need more than a fresh launch.** A session can launch, attach through CDP, or inject into a
  compatible running process. With `--app-root`, apps run on their own project Electron
  by default, so native modules are tested against the runtime that will load them. See
  [Launch, attach, or inject](./launch-or-attach.md).
- **The workflow needs specialized, explicit capabilities.** First-party plugins add trace/replay,
  IPC observation, network capture and stubbing, virtual time, storage, native UI, production
  validation, accessibility audits, and visual baselines without making every server expose every
  tool. See [Load, configure, and diagnose plugins](./plugins.md).

## Evaluate alternatives on their strengths

It is healthy to keep the surrounding ecosystem in the evaluation set.

- Start with **electron-driver** when a small Playwright-powered surface and a known main-process
  entry are enough for the task. Its README is also the source of the mechanical mapping in our
  [migration guide](./migrate-from-electron-driver.md).
- Start with **laststance** when its CDP-centric workflow and its environment-configured security
  levels match your operating model. Read its current security documentation before assuming a
  profile gives the same guarantees as this project's explicit eval and plugin gates.
- Start with **Playwright MCP**, **agent-browser**, or **Chrome DevTools MCP** when you are
  automating a standard web app or only need CDP attachment to an already-running renderer without
  main-process, native-UI, or packaged-build coverage. If you want a shell-first workflow for
  Electron without loading an MCP tool manifest, compare Electron Stagewright's
  [`call` and `exec` CLI driver](./cli-driver.md) (single-shot `call` closes its session on exit;
  `exec <script>` keeps one session across steps) alongside MCP mode, and enable
  `@electron-stagewright/plugin-trace` when you want to export recorded traces as `@playwright/test`
  specs.
- Start with **agent-desktop** (`vercel-labs/agent-desktop`) when your workflow must cross into
  arbitrary native OS windows or system dialogs outside Electron's WebView and you prefer an OS
  accessibility-tree CLI over CDP/Playwright automation.
- Start with **agent-device** (`callstack/agent-device`) when you are automating iOS/Android
  simulators or cross-platform desktop/mobile flows from a shell CLI and want raw PNG screenshot
  transport and `--timeout <ms>` wait budgets rather than an Electron-specific MCP server.
- Note that [`robertn702/playwright-mcp-electron`](https://github.com/robertn702/playwright-mcp-electron)
  was archived on 2026-10-24. Teams migrating off it can evaluate the active options in the table
  above against the selection checklist below.

Use a disposable test app and the same host configuration for every candidate. A successful
installation is not evidence that the server can prove your real workflow.

## Compare workflows, not a leaderboard

Tool counts, raw request bytes, and a local latency number measure different things. A server that
returns a richer recovery envelope or keeps a retry loop on the server may transfer more data for a
single primitive action while reducing the number of agent turns needed to finish a workflow.

Electron Stagewright keeps a reproducible, shared-task benchmark harness in
[`packages/bench`](../../packages/bench/README.md). It records protocol facts and uses pinned
adapters, but it is deliberately **not** a universal public ranking: one machine, one host, and a
small fixture cannot predict your app's startup, renderer complexity, security policy, or agent
behavior.

For a decision you can defend, run the same three workflows against each candidate:

1. **Inspect:** launch or attach, find an accessible control, and obtain the state needed for the
   next action.
2. **Change and assert:** mutate the app, then prove the expected result with a bounded wait and
   useful failure evidence.
3. **Recover:** deliberately invalidate a ref, reload a renderer, close a window, or introduce a
   slow response. Check whether the host gets a stable error, an actionable next step, and enough
   context to continue safely.

Keep the artifacts, versions, app fixture, host configuration, and hardware facts beside the
result. That evidence is more useful than a copied benchmark number.

## A short selection checklist

Before committing to a server, answer these questions with a real app:

1. Can it reach the app in the mode you need: launch, CDP attach, or process injection?
2. Can an agent identify controls through the accessibility semantics your app actually exposes?
3. Does a failed assertion report a machine-readable cause and a safe recovery path?
4. Are powerful capabilities — eval, network mutation, storage reads, or native instrumentation —
   explicit opt-ins with an understandable operator boundary?
5. Can you save a reproducible artifact or test specification when a workflow fails?

If the answer is consistently yes, the server is a good fit for your workflow — regardless of
which name appears first in a comparison table.
