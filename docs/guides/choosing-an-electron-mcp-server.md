# Choose an Electron MCP server

Electron automation servers overlap in the basics: launch an app, inspect its UI, and send input.
The useful choice is therefore about the workflow you need to prove, the trust boundary you can
accept, and the recovery information your agent needs when a run does not go as planned — not a
single tool-count or latency score.

This guide compares the public surfaces that were reviewed on **2027-01-02**. Projects change;
follow the linked primary documentation before making a production decision.

## The practical choices

| If your primary need is…                                                               | Start by evaluating…                                                                | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unified WebdriverIO automation across browsers, local Electron, mobile, and clouds     | [`@wdio/mcp`](https://github.com/webdriverio/mcp)                                   | Its [`v4.4.2`](https://github.com/webdriverio/mcp/releases/tag/v4.4.2) (MIT) README documents a unified WebdriverIO MCP server for browsers, local Electron (`trigger_electron_deeplink`, `execute_electron_script`, session-scoped `mock`), iOS, and Android, plus cloud device providers and the [`wdio session`](https://webdriver.io/docs/session) CLI.                                                                                                                           |
| One CLI, MCP server, or Node API across mobile, TV, web, and macOS/Linux desktop       | [`agent-device`](https://github.com/callstack/agent-device)                         | Its [`v0.22.23`](https://github.com/callstack/agent-device/releases/tag/v0.22.23) (MIT) README documents `agent-device mcp`, accessibility snapshots with `@eN` refs across iOS, Android, TV, web, Linux AT-SPI, and macOS (including Electron via the native accessibility tree rather than Playwright `_electron` or main-process IPC inspection).                                                                                                                                  |
| Static Electron authoring help (IPC scaffolding, static audits, upgrade advice)        | [`@yawlabs/electron-mcp`](https://github.com/YawLabs/electron-mcp)                  | Its [`v1.8.5`](https://github.com/YawLabs/electron-mcp/releases/tag/v1.8.5) (MIT) README documents a read-only, zero-runtime-dependency stdio server with 18 static tools for IPC bridges, security checklists, Electron v28–v45 migrations, build errors, and `@electron/fuses`/CSP configs. Authoring guidance only, not a runtime app driver.                                                                                                                                      |
| Browser-first MCP automation (or CDP attach to an exposed renderer)                    | [Playwright MCP](https://github.com/microsoft/playwright-mcp)                       | Microsoft's official browser MCP server ([`v0.0.88`](https://github.com/microsoft/playwright-mcp/releases/tag/v0.0.88), Apache-2.0) provides accessibility snapshots, isolated-context crash recovery, per-client HTTP/SSE output dirs, symlink checks, and 1,000-entry tab retention, but [does not add `_electron` launch or main-process support](https://github.com/microsoft/playwright-mcp/pull/1291).                                                                          |
| Low-context CLI and stdio MCP browser automation (`agent-browser mcp`)                 | [agent-browser](https://github.com/vercel-labs/agent-browser)                       | A persistent-daemon CLI and stdio MCP server ([`v0.45.1`](https://github.com/vercel-labs/agent-browser/releases/tag/v0.45.1), Apache-2.0) with `@eN` refs, opt-in `--observe` delta diffs across 30 mutating MCP tools and `batch`, BFCache ref preservation, `--max-sessions`, concise confirmations, and `ActionPolicy` gating. Attaches over CDP to a renderer only; no Electron launch, main-process IPC, native UI, or packaged-artifact checks.                                 |
| Deep Chromium DevTools inspection over CDP                                             | [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)        | Official DevTools-first server ([`v1.17.0`](https://github.com/ChromeDevTools/chrome-devtools-mcp/releases/tag/chrome-devtools-mcp-v1.17.0), BSD-3-Clause) for network, performance traces (`performance_analyze_custom_track`), window recording (`screencast_start`), WebMCP abort forwarding, and DOM via CDP (including an Electron renderer exposed with `--remote-debugging-port`), without Electron launch, main-process IPC, or packaged-build validation.                    |
| A compact, single-session Playwright driver for a built Electron entry point           | [electron-driver](https://github.com/mesomya/electron-driver)                       | Its public v0.3.1 (MIT) README describes a 38-tool Playwright `_electron` server with one owned session, selector-oriented interaction, screenshots, console capture, and main/renderer eval. Maintenance note: no repository pushes since `2026-04-12`.                                                                                                                                                                                                                              |
| CDP-oriented automation and a configurable security-level model                        | [laststance/electron-mcp-server](https://github.com/laststance/electron-mcp-server) | Its [`v2.0.1`](https://github.com/ryota-murakami/electron-mcp-server/releases/tag/v2.0.1) (MIT; repo redirects to [`ryota-murakami/electron-mcp-server`](https://github.com/ryota-murakami/electron-mcp-server)) README describes CDP integration, granular `electron_*` tools, and `STRICT` through `DEVELOPMENT` security profiles. Maintenance note: no repository pushes since `2026-05-07`.                                                                                      |
| Agentic UX testing for Electron that must inspect, assert, recover, and leave evidence | Electron Stagewright                                                                | Combines stable snapshot refs, retrying `electron_expect_*` assertions, structured recovery envelopes, multi-session launch/attach/inject, deep-link delivery (`electron_open_url`), CLI `call`/`exec`, and explicit plugins (main-process `ipc_main_stub` mocks, static Electron V1 fuse + live `webPreferences` security checks, and `@playwright/test` export via `plugin-trace`). Trade-off: heavier setup than a bare CDP attach if you only need quick renderer DOM inspection. |

None of these rows is a claim that one project is universally better. The right answer depends on
your app, the host agent, and the workflow you need to make repeatable.

## Choose Electron Stagewright when

- **An agent must verify an outcome, not merely send input.** The `electron_expect_*` family keeps
  polling, comparison, and the final expected/actual evidence in one server-side call. See
  [Assert UI state](./assert-ui-state.md).
- **Your app needs a resilient inspection loop.** Snapshots use accessible roles, names, state, and
  stable refs; errors carry codes, recovery hints, and similar-ref candidates instead of leaving
  the host to parse prose. [Concepts](./concepts.md) explains that model.
- **You need more than a fresh launch.** A session can launch, attach through CDP, inject into a
  compatible running process, or deliver deep links (`electron_open_url` in `event` or
  `second-instance` mode; see [Security model](./security-model.md)). With `--app-root`, apps run
  on their own project Electron by default, so native modules are tested against the runtime that
  will load them. See [Launch, attach, or inject](./launch-or-attach.md).
- **The workflow needs specialized, explicit capabilities.** First-party plugins add trace/replay,
  IPC observation and allowlisted main-process mocks (`ipc_main_stub` for `shell`, `dialog`, `app`,
  and `Notification`), network capture and stubbing, virtual time, storage, native UI, production
  validation (including static Electron V1 fuse checks and live `webPreferences` security-posture
  assertions), accessibility audits, and visual baselines without making every server expose every
  tool. See [Load, configure, and diagnose plugins](./plugins.md).

## Evaluate alternatives on their strengths

It is healthy to keep the surrounding ecosystem in the evaluation set.

- Start with **[`@wdio/mcp`](https://github.com/webdriverio/mcp)** when your team already uses
  WebdriverIO across browsers, local Electron, and mobile devices or needs cloud device farm
  routing; compare [`wdio session`](https://webdriver.io/docs/session) for shell-first agent flows.
- Start with **[`agent-device`](https://github.com/callstack/agent-device)** when a single workflow
  must drive iOS, Android, TV, web, and macOS/Linux desktop accessibility trees through its CLI,
  `agent-device mcp`, or Node API.
- Pair **[`@yawlabs/electron-mcp`](https://github.com/YawLabs/electron-mcp)** as a read-only,
  zero-runtime-dependency authoring aid (IPC bridge scaffolding, static security checklist audits,
  and Electron upgrade guidance) alongside a runtime driver when you need code-level guidance.
- Start with **electron-driver** when a small Playwright-powered surface and a known main-process
  entry are enough for the task (noting it has had no repository pushes since `2026-04-12`). Its
  README is also the source of the mechanical mapping in our
  [migration guide](./migrate-from-electron-driver.md).
- Start with **laststance** (`ryota-murakami/electron-mcp-server`, no repository pushes since
  `2026-05-07`) when its CDP-centric workflow and its environment-configured security levels match
  your operating model. Read its current security documentation before assuming a profile gives the
  same guarantees as this project's explicit eval and plugin gates.
- Start with **Playwright MCP**, **agent-browser** (`agent-browser mcp` or CLI), or **Chrome
  DevTools MCP** when you are automating a standard web app or only need CDP attachment to an
  already-running renderer without main-process, native-UI, or packaged-build coverage. If you want
  a shell-first workflow for Electron without loading an MCP tool manifest, compare Electron
  Stagewright's [`call` and `exec` CLI driver](./cli-driver.md) (single-shot `call` closes its
  session on exit; `exec <script>` keeps one session across steps) alongside MCP mode, and enable
  `@electron-stagewright/plugin-trace` when you want to export recorded traces as `@playwright/test`
  specs.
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
