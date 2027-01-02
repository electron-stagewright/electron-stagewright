# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) (pre-1.0 policy in [ADR-015](docs/adr/015-project-governance.md)).

## [Unreleased]

## [0.13.0] - 2026-12-29

### Breaking Changes

- **core**: migrate MCP SDK from v1 to `@modelcontextprotocol/server` and client v2 — StagewrightServer.mcp and Dispatcher.bindToMcpServer now use `@modelcontextprotocol/server` v2 McpServer; embedders passing v1 transports or request handlers must migrate to v2. Missing artifact reads now throw ResourceNotFoundError, which the v2 wire codec encodes as -32602 (InvalidParams) with data.uri instead of legacy -32002. PLUGIN_API_VERSION remains 1.5.0. ([#215](https://github.com/electron-stagewright/electron-stagewright/pull/215))

### Features

- **plugin-webmcp**: add experimental WebMCP plugin and opt-in snapshot detection ([#218](https://github.com/electron-stagewright/electron-stagewright/pull/218))
- **core**: warn in doctor on patched Node 22/24 Maintenance LTS while keeping Node 26 Active LTS floor ([#214](https://github.com/electron-stagewright/electron-stagewright/pull/214))
- **plugin-visual**: upgrade to pixelmatch 8, record comparator metadata, and add ignoreRegions ([#213](https://github.com/electron-stagewright/electron-stagewright/pull/213))

### Bug Fixes

- **plugin-trace**: preserve detected_main for empty electron_launch Playwright export ([#246](https://github.com/electron-stagewright/electron-stagewright/pull/246))
- **plugin-trace**: account for all recorded arguments in Playwright export ([#245](https://github.com/electron-stagewright/electron-stagewright/pull/245))
- **plugin-webmcp**: pin evaluations to the resolved surface and cap list size ([#220](https://github.com/electron-stagewright/electron-stagewright/pull/220))
- **plugin-webmcp**: prefer the active document's tool and exclude unowned child-frame tools ([#219](https://github.com/electron-stagewright/electron-stagewright/pull/219))
- **core**: wait for first painted frame before launch reports ready ([#217](https://github.com/electron-stagewright/electron-stagewright/pull/217))
- **core**: cap portable artifacts so resources/read fits the stdio read buffer ([#216](https://github.com/electron-stagewright/electron-stagewright/pull/216))
- **core**: confine electron_navigate file: targets to the current document directory ([#211](https://github.com/electron-stagewright/electron-stagewright/pull/211))

### CI & Tooling

- **deps**: pin pnpm 11.29.1 and raise the supported floor ([#259](https://github.com/electron-stagewright/electron-stagewright/pull/259))
- **ci, docs**: harden main CI concurrency, document client auto-mode blocks, and add comparison freshness guard ([#212](https://github.com/electron-stagewright/electron-stagewright/pull/212))

## [0.12.0] - 2026-12-15

### Features

- **toolchain**: adopt Vite+ 1.10 unified toolchain and TypeScript 7 ([#208](https://github.com/electron-stagewright/electron-stagewright/pull/208))
- **core, plugin-ipc**: add electron_open_url deep link tool and main_stub mocking ([#207](https://github.com/electron-stagewright/electron-stagewright/pull/207))
- **core**: upgrade Electron to 45.7.0 and add 43/44/45 CI matrix ([#205](https://github.com/electron-stagewright/electron-stagewright/pull/205))
- **core**: update pinned Playwright to 1.66.0 and add doctor checks ([#202](https://github.com/electron-stagewright/electron-stagewright/pull/202))
- **plugin-production**: add Electron fuse and webPreferences security posture checks ([#204](https://github.com/electron-stagewright/electron-stagewright/pull/204))
- **host-supervisor, core**: escalate utilityProcess kill and diagnose busy main thread ([#201](https://github.com/electron-stagewright/electron-stagewright/pull/201))
- **core**: distribute Stagewright plugin manifest and verified agent skills ([#206](https://github.com/electron-stagewright/electron-stagewright/pull/206))
- **core**: strict tool schemas, electron_navigate, SPA ref stability, and tiered tool ordering ([#203](https://github.com/electron-stagewright/electron-stagewright/pull/203))
- **site**: refine Cue Frame homepage and docs showcase ([#180](https://github.com/electron-stagewright/electron-stagewright/pull/180))

### Bug Fixes

- **plugin-ipc**: restore IPC wrappers and stubs on session ending ([#200](https://github.com/electron-stagewright/electron-stagewright/pull/200))
- **core**: discover new CDP targets on attach for eager dialog and capture ([#199](https://github.com/electron-stagewright/electron-stagewright/pull/199))
- **core**: raise electron peer floor to &gt;=32 and guard Playwright 1.66 launch ([#198](https://github.com/electron-stagewright/electron-stagewright/pull/198))

## [0.11.0] - 2026-11-29

### Breaking Changes

- **plugins**: consolidate storage, clock, native-ui, and trace tool surfaces ([#170](https://github.com/electron-stagewright/electron-stagewright/pull/170))
- **core**: consolidate redundant core tools and default to enriched essential profile — Seven redundant core tools were removed (with dispatcher migration hints), `electron_switch_window` uses `windowId`/`windowIndex`, `electron_expect_url` uses `regex`, and the default `--tool-profile` is now `essential` (pass `--tool-profile full` for the complete core catalog). ([#169](https://github.com/electron-stagewright/electron-stagewright/pull/169))

### Features

- **core**: add opt-in isolated plugin host adapter and multi-webview CSP E2E ([#175](https://github.com/electron-stagewright/electron-stagewright/pull/175))
- **trace, core**: add Playwright Test codegen export and call/exec CLI driver ([#172](https://github.com/electron-stagewright/electron-stagewright/pull/172))
- **core**: add init onboarding CLI, app-root entry auto-detection, and server.json metadata ([#171](https://github.com/electron-stagewright/electron-stagewright/pull/171))

### Bug Fixes

- **examples**: replace left accent bar with active background tint in vscode example ([#176](https://github.com/electron-stagewright/electron-stagewright/pull/176))
- **core**: emit input JSON schemas, calibrate token estimates, and enrich error recovery ([#168](https://github.com/electron-stagewright/electron-stagewright/pull/168))
- **security**: harden app-root confinement, launch policy, and trace/network redaction ([#167](https://github.com/electron-stagewright/electron-stagewright/pull/167))
- **core**: preserve attached processes on shutdown and harden crash teardown ([#166](https://github.com/electron-stagewright/electron-stagewright/pull/166))

### Documentation

- align README, core README, and llms.txt around one-command init and agent workflow ([#177](https://github.com/electron-stagewright/electron-stagewright/pull/177))
- **site**: remove left accent bars from docs site UI and sync comparison docs ([#173](https://github.com/electron-stagewright/electron-stagewright/pull/173))

## [0.10.0] - 2026-11-14

### Features

- **plugin-budget**: measure builds without the main inspector, and gate peak memory ([#160](https://github.com/electron-stagewright/electron-stagewright/pull/160))
- **plugin-budget**: prepare rounds, skip failed ones, merge runs, and require samples ([#159](https://github.com/electron-stagewright/electron-stagewright/pull/159))
- **plugin-budget**: a check-only entry, --no-tolerance, and the memory phase from the run ([#158](https://github.com/electron-stagewright/electron-stagewright/pull/158))
- **host-supervisor**: abort grace, pause and resume, onStarted ([#156](https://github.com/electron-stagewright/electron-stagewright/pull/156))
- **host-supervisor**: structured error data, start info, and the exit reason ([#155](https://github.com/electron-stagewright/electron-stagewright/pull/155))

### Bug Fixes

- **core**: kill a launched app's whole process tree on a forced or escalated stop ([#163](https://github.com/electron-stagewright/electron-stagewright/pull/163))
- **host-supervisor, origin-migration**: drop the electron peer, document fork and the unreadable marker ([#157](https://github.com/electron-stagewright/electron-stagewright/pull/157))

### CI & Tooling

- raise the Node floor to the 26 LTS line ([#164](https://github.com/electron-stagewright/electron-stagewright/pull/164))

## [0.9.0] - 2026-11-13

### Features

- **host-supervisor**: add the utilityProcess transport, smoke and ADR-032 ([#152](https://github.com/electron-stagewright/electron-stagewright/pull/152))
- **host-supervisor**: add the worker_threads transport ([#151](https://github.com/electron-stagewright/electron-stagewright/pull/151))
- **host-supervisor**: supervise one stateful host behind a closed contract ([#149](https://github.com/electron-stagewright/electron-stagewright/pull/149))
- **origin-migration**: one-time file:// to custom-scheme storage copy ([#148](https://github.com/electron-stagewright/electron-stagewright/pull/148))
- **plugin-budget**: measure command for CI, and ADR-030 ([#146](https://github.com/electron-stagewright/electron-stagewright/pull/146))
- **plugin-budget**: MCP tools that measure a live session against a budget ([#145](https://github.com/electron-stagewright/electron-stagewright/pull/145))
- **plugin-budget**: performance budget format, check, and CLI ([#144](https://github.com/electron-stagewright/electron-stagewright/pull/144))

### Bug Fixes

- **host-supervisor**: contain onStats failures; deflake the origin-migration smoke ([#153](https://github.com/electron-stagewright/electron-stagewright/pull/153))
- **plugin-budget**: measure the first window, one call at a time, on this host ([#147](https://github.com/electron-stagewright/electron-stagewright/pull/147))
- **core**: bound Playwright cleanup after force kill ([#141](https://github.com/electron-stagewright/electron-stagewright/pull/141))
- **core**: fix the root causes of two intermittent Windows smoke failures ([#140](https://github.com/electron-stagewright/electron-stagewright/pull/140))
- **core**: say when a redirect used up the reload selector wait ([#139](https://github.com/electron-stagewright/electron-stagewright/pull/139))
- **core**: keep reload selector waits across redirects ([#138](https://github.com/electron-stagewright/electron-stagewright/pull/138))
- **core**: recommend profiles covering the whole verification recipe ([#137](https://github.com/electron-stagewright/electron-stagewright/pull/137))

### CI & Tooling

- reuse validated build for manifest budget check ([#143](https://github.com/electron-stagewright/electron-stagewright/pull/143))

## [0.8.1] - 2026-10-29

### Bug Fixes

- **core**: do not fail doctor on a missing server Electron under --app-root ([#135](https://github.com/electron-stagewright/electron-stagewright/pull/135))

## [0.8.0] - 2026-10-29

### Features

- **core**: default to the project Electron under --app-root ([#133](https://github.com/electron-stagewright/electron-stagewright/pull/133))
- **core**: name the missing recipe tools in the server instructions ([#131](https://github.com/electron-stagewright/electron-stagewright/pull/131))

### Bug Fixes

- **core**: keep development launches off the OS credential store ([#130](https://github.com/electron-stagewright/electron-stagewright/pull/130))
- **trace**: redact sensitive replay reports before truncation ([#128](https://github.com/electron-stagewright/electron-stagewright/pull/128))
- **core**: make doctor npx peer attribution conditional ([#127](https://github.com/electron-stagewright/electron-stagewright/pull/127))

### Documentation

- wait for first-run screens that open after launch ([#132](https://github.com/electron-stagewright/electron-stagewright/pull/132))
- **trace**: correct parameter example and source precedence ([#129](https://github.com/electron-stagewright/electron-stagewright/pull/129))

## [0.7.0] - 2026-10-23

### Features

- **trace**: parameterize replay specs with declared, typed values ([#125](https://github.com/electron-stagewright/electron-stagewright/pull/125))
- **native-ui**: answer native file dialogs without eval ([#123](https://github.com/electron-stagewright/electron-stagewright/pull/123))
- **lifecycle**: set a window's size without eval ([#122](https://github.com/electron-stagewright/electron-stagewright/pull/122))
- **find**: explain zero-match electron_find results ([#121](https://github.com/electron-stagewright/electron-stagewright/pull/121))
- **storage**: read and write Web Storage without eval ([#120](https://github.com/electron-stagewright/electron-stagewright/pull/120))
- **core**: add electron_reload ([#119](https://github.com/electron-stagewright/electron-stagewright/pull/119))
- **core**: capture the current frame and say when nothing changed ([#118](https://github.com/electron-stagewright/electron-stagewright/pull/118))
- **core**: report where keys go and wait for an editable focus ([#117](https://github.com/electron-stagewright/electron-stagewright/pull/117))
- **core**: report a renderer navigation during eval as RENDERER_NAVIGATED ([#114](https://github.com/electron-stagewright/electron-stagewright/pull/114))
- **core**: point a blocked require in electron_eval_main at the electron module ([#113](https://github.com/electron-stagewright/electron-stagewright/pull/113))

### Bug Fixes

- **core**: keep a role-mode expect_count polling across a navigation ([#116](https://github.com/electron-stagewright/electron-stagewright/pull/116))
- **core**: report RENDERER_NAVIGATED from every renderer tool ([#115](https://github.com/electron-stagewright/electron-stagewright/pull/115))
- **core**: drop CDP main eval and make inject reach Electron's main process ([#112](https://github.com/electron-stagewright/electron-stagewright/pull/112))

### Documentation

- **guides**: add the Verify a desktop change recipe ([#124](https://github.com/electron-stagewright/electron-stagewright/pull/124))
- clarify the update steps ([#111](https://github.com/electron-stagewright/electron-stagewright/pull/111))

## [0.6.3] - 2026-10-16

### Bug Fixes

- **docs**: keep npx from reusing a project's launch peers ([#109](https://github.com/electron-stagewright/electron-stagewright/pull/109))

## [0.6.2] - 2026-10-16

### Bug Fixes

- **core**: refuse launches that would download Electron onto stdout ([#106](https://github.com/electron-stagewright/electron-stagewright/pull/106))

### Documentation

- document updating and removing the server ([#107](https://github.com/electron-stagewright/electron-stagewright/pull/107))
- make the published install path work for agents ([#105](https://github.com/electron-stagewright/electron-stagewright/pull/105))

## [0.6.1] - 2026-10-15

### Bug Fixes

- **core**: confirm pointer delivery into out-of-process frames ([#103](https://github.com/electron-stagewright/electron-stagewright/pull/103))
- **release**: keep server.json within MCP Registry limits ([#102](https://github.com/electron-stagewright/electron-stagewright/pull/102))

## [0.6.0] - 2026-10-15

### Features

- **core**: target iframes, webviews and WebContentsViews over CDP ([#100](https://github.com/electron-stagewright/electron-stagewright/pull/100))
- **snapshot**: scope electron_snapshot to one element subtree with root ([#97](https://github.com/electron-stagewright/electron-stagewright/pull/97))
- **core**: serve portable evidence with output schemas ([#79](https://github.com/electron-stagewright/electron-stagewright/pull/79))
- **docs**: refresh website visual identity ([#75](https://github.com/electron-stagewright/electron-stagewright/pull/75))

### Bug Fixes

- **core**: honest session lifecycle and CDP disconnect recovery ([#99](https://github.com/electron-stagewright/electron-stagewright/pull/99))
- **core**: scope ref locks per surface and stop ref waits holding them ([#96](https://github.com/electron-stagewright/electron-stagewright/pull/96))
- **core**: pass macOS editing commands with CDP key chords ([#95](https://github.com/electron-stagewright/electron-stagewright/pull/95))
- **core**: hold the ref lock while resolving ref targets ([#93](https://github.com/electron-stagewright/electron-stagewright/pull/93))
- **core**: serialize accessibility walks per session ([#92](https://github.com/electron-stagewright/electron-stagewright/pull/92))
- **core**: skip miss diagnosis for cancelled waits, reads and screenshots ([#90](https://github.com/electron-stagewright/electron-stagewright/pull/90))
- **cli**: reject blank timeouts and print typed startup failures without a stack ([#91](https://github.com/electron-stagewright/electron-stagewright/pull/91))
- **cli**: shut down when the MCP host closes stdin ([#89](https://github.com/electron-stagewright/electron-stagewright/pull/89))
- **core**: resolve shadow refs consistently and honor cancellation ([#88](https://github.com/electron-stagewright/electron-stagewright/pull/88))
- **snapshot**: enforce diff estimate budgets without rounding drift ([#87](https://github.com/electron-stagewright/electron-stagewright/pull/87))
- **mcp**: validate completion snapshots and own request artifacts ([#86](https://github.com/electron-stagewright/electron-stagewright/pull/86))
- **cli**: make invalid usage diagnostics actionable ([#85](https://github.com/electron-stagewright/electron-stagewright/pull/85))
- **core**: stop cancelled host waits and role polling ([#83](https://github.com/electron-stagewright/electron-stagewright/pull/83))
- **core**: cancel requests and clean up late sessions ([#78](https://github.com/electron-stagewright/electron-stagewright/pull/78))
- **core**: preserve apps and harden transport failure paths ([#77](https://github.com/electron-stagewright/electron-stagewright/pull/77))

### Documentation

- **adr**: record the network collector extraction disposition ([#84](https://github.com/electron-stagewright/electron-stagewright/pull/84))
- distinguish source-resolved and qualified compatibility ([#82](https://github.com/electron-stagewright/electron-stagewright/pull/82))
- prepare launch readiness ([#76](https://github.com/electron-stagewright/electron-stagewright/pull/76))

### CI & Tooling

- qualify native-addon runtime recovery on Windows ([#98](https://github.com/electron-stagewright/electron-stagewright/pull/98))
- mechanical cleanup from the October review ([#94](https://github.com/electron-stagewright/electron-stagewright/pull/94))
- **deps**: refresh workspace resolutions and dependency overrides ([#80](https://github.com/electron-stagewright/electron-stagewright/pull/80))

## [0.5.0] - 2026-07-29

### Features

- expand production artifact validation ([#70](https://github.com/electron-stagewright/electron-stagewright/pull/70))
- **maintenance**: add release health collector ([#69](https://github.com/electron-stagewright/electron-stagewright/pull/69))
- **core**: report semantic progress for long operations ([#66](https://github.com/electron-stagewright/electron-stagewright/pull/66))
- **core**: report progress for bounded waits ([#65](https://github.com/electron-stagewright/electron-stagewright/pull/65))
- **core**: launch packaged apps over CDP ([#64](https://github.com/electron-stagewright/electron-stagewright/pull/64))

### Bug Fixes

- **core**: retain server failure breadcrumbs ([#72](https://github.com/electron-stagewright/electron-stagewright/pull/72))
- **core**: include screenshot evidence in testing profile ([#71](https://github.com/electron-stagewright/electron-stagewright/pull/71))
- **core**: preflight launch and server configuration ([#63](https://github.com/electron-stagewright/electron-stagewright/pull/63))
- **ci**: green the two red workflows — npx smoke expectation and bench plugin resolution ([#60](https://github.com/electron-stagewright/electron-stagewright/pull/60))

### Performance

- **bench**: measure published startup phases ([#62](https://github.com/electron-stagewright/electron-stagewright/pull/62))

### Documentation

- define privacy-safe release health metrics ([#68](https://github.com/electron-stagewright/electron-stagewright/pull/68))
- **adr**: define safe workflow composition ([#67](https://github.com/electron-stagewright/electron-stagewright/pull/67))

### CI & Tooling

- **e2e**: verify real Electron on Windows ([#61](https://github.com/electron-stagewright/electron-stagewright/pull/61))

## [0.4.1] - 2026-07-15

### Bug Fixes

- **core**: stop requiring Electron path.txt to resolve its runtime (0.4.1) ([#59](https://github.com/electron-stagewright/electron-stagewright/pull/59))
- **ci**: make the published npx smoke assert what it owns ([#58](https://github.com/electron-stagewright/electron-stagewright/pull/58))

## [0.4.0] - 2026-07-14

### Features

- **core**: select the target project Electron runtime, and prepare 0.4.0 ([#57](https://github.com/electron-stagewright/electron-stagewright/pull/57))

### Documentation

- **releasing**: single end-to-end runbook with troubleshooting ([a7d4089](https://github.com/electron-stagewright/electron-stagewright/commit/a7d4089b0c7ec82654233a1eda8d7705ea87e5ef))

### CI & Tooling

- **release**: manual npm publish + OIDC MCP Registry workflow ([269220a](https://github.com/electron-stagewright/electron-stagewright/commit/269220a9221d939144b218ca92e530f175d04216))

## [0.3.0] - 2026-07-13

### Features

- ship agent-native Electron testing improvements ([#55](https://github.com/electron-stagewright/electron-stagewright/pull/55))

### Documentation

- **releasing**: match tag convention to actual practice (vX.Y.Z) ([#54](https://github.com/electron-stagewright/electron-stagewright/pull/54))

## [0.2.0] - 2026-07-05

### Other Changes

- Deep review: security, correctness, and performance hardening ([#52](https://github.com/electron-stagewright/electron-stagewright/pull/52))

## [0.1.2] - 2026-06-25

### Features

- **docs**: add a social card and SEO metadata to the docs site ([#48](https://github.com/electron-stagewright/electron-stagewright/pull/48))
- **docs**: redesign the documentation site theme with dark mode ([#47](https://github.com/electron-stagewright/electron-stagewright/pull/47))

### Bug Fixes

- **docs**: make the documentation site responsive on mobile ([#49](https://github.com/electron-stagewright/electron-stagewright/pull/49))

### Documentation

- add a how-to for typing into code editors ([#50](https://github.com/electron-stagewright/electron-stagewright/pull/50))
- add a how-to for connecting an MCP client to the published server ([#46](https://github.com/electron-stagewright/electron-stagewright/pull/46))

### CI & Tooling

- **release**: add MCP Registry metadata for core (server.json + mcpName) ([#51](https://github.com/electron-stagewright/electron-stagewright/pull/51))

## [0.1.1] - 2026-06-23

### Bug Fixes

- **core**: advertise the real package version in serverInfo ([#43](https://github.com/electron-stagewright/electron-stagewright/pull/43))

## [0.1.0] - 2026-06-22

- Initial public release of Electron Stagewright.

[Unreleased]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.13.0...HEAD
[0.13.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.6.3...v0.7.0
[0.6.3]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/electron-stagewright/electron-stagewright/releases/tag/v0.1.0
