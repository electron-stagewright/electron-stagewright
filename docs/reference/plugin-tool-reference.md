# Plugin tool reference

> Generated from the live first-party plugin manifests — do not edit by hand. Run `pnpm docs:tools` to regenerate.

This catalog documents 41 namespaced tools across 11 first-party plugins. Plugins are opt-in and loaded explicitly via `--plugin <name|path>` (they compose independently of `--tool-profile`). Tools marked with a "Requires `--allow-eval…`" label register only when the eval policy permits that target.

For core tools and `--tool-profile` membership, see [Tool reference](../../TOOL-REFERENCE.md). For loading, configuration, and troubleshooting, see [Load, configure, and diagnose plugins](../guides/plugins.md).

## Contents

- [plugin-a11y](#plugin-a11y) — `@electron-stagewright/plugin-a11y` (1 tool)
- [plugin-budget](#plugin-budget) — `@electron-stagewright/plugin-budget` (3 tools)
- [plugin-clock](#plugin-clock) — `@electron-stagewright/plugin-clock` (3 tools)
- [plugin-ipc](#plugin-ipc) — `@electron-stagewright/plugin-ipc` (6 tools)
- [plugin-native-ui](#plugin-native-ui) — `@electron-stagewright/plugin-native-ui` (4 tools)
- [plugin-network](#plugin-network) — `@electron-stagewright/plugin-network` (5 tools)
- [plugin-production](#plugin-production) — `@electron-stagewright/plugin-production` (2 tools)
- [plugin-storage](#plugin-storage) — `@electron-stagewright/plugin-storage` (5 tools)
- [plugin-trace](#plugin-trace) — `@electron-stagewright/plugin-trace` (6 tools)
- [plugin-visual](#plugin-visual) — `@electron-stagewright/plugin-visual` (3 tools)
- [plugin-webmcp](#plugin-webmcp) — `@electron-stagewright/plugin-webmcp` (3 tools)
- [Plugin introspection](#plugin-introspection) (`electron_plugins`)

## plugin-a11y

Accessibility audit plugin for Electron Stagewright: surface-scoped axe-core checks with bounded, agent-actionable findings.

- Package: `@electron-stagewright/plugin-a11y` ([README](../../packages/plugin-a11y/README.md))
- Enable: `--plugin a11y` (or `--plugin @electron-stagewright/plugin-a11y`)
- Namespace: `a11y` (`a11y_*`)
- Requirements: transport capabilities `supportsRendererEval`, `supportsSurfaceTargeting`
- Error codes: `a11y.ENGINE_FAILED`, `a11y.INVALID_SELECTOR`, `a11y.SCOPE_NOT_FOUND`, `a11y.UNSUPPORTED`

### `a11y_audit`

**Audit the selected renderer surface for accessibility issues**

Run axe-core against the selected renderer surface and return bounded violations plus incomplete checks, never a conformance claim. Select frames, webviews, and WebContentsViews explicitly with electron_surfaces_list/electron_switch_surface; cross-origin renderers are audited one surface at a time. Supports CSS scope/include/exclude, axe tags or rules, an impact floor, and bounded node selector paths. Open shadow DOM is covered by axe; closed shadow roots and hidden/inactive content need explicit app/test setup. Returns cache/injection measurements; zero violations only means this automated audit found none. Errors: a11y.UNSUPPORTED, a11y.INVALID_SELECTOR, a11y.SCOPE_NOT_FOUND, a11y.ENGINE_FAILED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `scope` | string | no | One CSS selector to audit. Cannot be combined with include. |
| `include` | string[] | no | CSS selectors to include as audit roots. Cannot be combined with scope. |
| `exclude` | string[] | no | CSS selectors to exclude from the audit. |
| `tags` | string[] | no | Axe tags to run, for example ["wcag2a", "wcag2aa"]. Mutually exclusive with rules. |
| `rules` | string[] | no | Exact axe rule ids to run. Mutually exclusive with tags. |
| `impactMin` | string | no | Only return findings at or above this impact. Omit to return every impact. |
| `maxViolations` | integer | no | Maximum violations and incomplete findings returned per category. Default 50. |
| `maxNodesPerViolation` | integer | no | Maximum affected-node selector paths returned per finding. Default 5. |
| `sessionId` | string | no | Target session; defaults to the only session. |

## plugin-budget

Performance budget plugin for Electron Stagewright: measure startup, per-process memory, main-thread blocking, IPC latency, and bundle size, and gate them against a budget file from an agent or CI.

- Package: `@electron-stagewright/plugin-budget` ([README](../../packages/plugin-budget/README.md))
- Enable: `--plugin budget` (or `--plugin @electron-stagewright/plugin-budget`)
- Namespace: `budget` (`budget_*`)
- Requirements: eval targets `main`, `renderer`; transport capabilities `supportsMainEval`, `supportsRendererEval`
- Error codes: `budget.BUDGET_INVALID`, `budget.BUDGET_NOT_FOUND`, `budget.EVAL_REQUIRED`, `budget.MAIN_EVAL_UNSUPPORTED`, `budget.NO_BUDGET`

### `budget_check`

**Check the app against its performance budget**

Answer "did my change break a performance budget?": measure the running app and the bundle entries, then compare them to the budget file. passed is false when any limit is exceeded and when nothing could be measured. Each result is pass, fail, or unmeasured (with the reason); requireMeasurement turns unmeasured into a failure, strict removes the tolerance. Runtime metrics need a session and main eval; without them only bundle size is checked. Returns: { ok, passed, reason?, budget_path, summary: { pass, fail, unmeasured }, results: [{ id, status, actual?, limit, allowed, unit, metric?, detail? }] }. Errors: budget.NO_BUDGET, budget.BUDGET_NOT_FOUND, budget.BUDGET_INVALID, ABSOLUTE_PATH_REQUIRED, NOT_RUNNING (unknown sessionId), BAD_ARGUMENT (several sessions and no sessionId, or a path outside --app-root).

- Operation: `query`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session; defaults to the only session. |
| `budgetPath` | string | no | Absolute path of the budget JSON file. Defaults to the configured budgetFile. |
| `windowMs` | integer | no | Idle window length in ms. |
| `strict` | boolean | no | Ignore thresholdPercent. |
| `requireMeasurement` | boolean | no | Fail budgeted metrics left unmeasured. |

### `budget_measure`

**Measure the running app**

Measure the running app without judging it: startup to first window, memory summed per process type in the platform metric (footprint on macOS, pss on Linux, privateBytes on Windows) plus workingSet, main-thread blocking, and IPC latency when a probe is known. Closes the window budget_start opened, or measures an idle window of windowMs. Returns: { ok, electron_version?, platform, measured: [{ id, value, unit, metric? }], unavailable?: { &lt;metric&gt;: reason } }. Errors: budget.EVAL_REQUIRED, budget.MAIN_EVAL_UNSUPPORTED, NOT_RUNNING, budget.BUDGET_NOT_FOUND, budget.BUDGET_INVALID, ABSOLUTE_PATH_REQUIRED.

- Operation: `query` · Requires `--allow-eval=main`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session; defaults to the only session. |
| `budgetPath` | string | no | Absolute path of the budget JSON file. Defaults to the configured budgetFile. |
| `windowMs` | integer | no | Idle window length in ms (default 2000). |
| `ipcProbe` | string | no | Renderer expression for the IPC probe. Ignored when budget_start opened the window. |

### `budget_start`

**Open a performance measurement window**

Start sampling main-thread blocking (and IPC round trips, when a probe is known) on the running app, then drive the app with other tools and call budget_measure or budget_check to close the window and read it. Without budget_start those tools measure an idle window. The IPC probe is the renderer expression in ipcProbe, else the budget file ipc.probe; it needs renderer eval. Starting again replaces the open window; an unread window expires after 10 minutes. Budget calls on one session run one at a time. Returns: { ok, started, ipc_probe, ipc_unavailable? }. Errors: budget.EVAL_REQUIRED (main eval is off), budget.MAIN_EVAL_UNSUPPORTED (transport lacks it), NOT_RUNNING (no session), budget.BUDGET_NOT_FOUND, budget.BUDGET_INVALID, ABSOLUTE_PATH_REQUIRED.

- Operation: `command` · Requires `--allow-eval=main`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session; defaults to the only session. |
| `budgetPath` | string | no | Absolute path of the budget JSON file. Defaults to the configured budgetFile. |
| `ipcProbe` | string | no | Renderer expression doing one IPC round trip, e.g. window.api.getVersion(). |
| `ipcIntervalMs` | integer | no | Probe spacing in ms. |

## plugin-clock

Clock plugin for Electron Stagewright: deterministic virtual time (install, freeze, and advance the clock) for testing time-dependent UI.

- Package: `@electron-stagewright/plugin-clock` ([README](../../packages/plugin-clock/README.md))
- Enable: `--plugin clock` (or `--plugin @electron-stagewright/plugin-clock`)
- Namespace: `clock` (`clock_*`)
- Requirements: transport capabilities `canControlClock`
- Error codes: `clock.NOT_INSTALLED`, `clock.UNSUPPORTED`

### `clock_advance`

**Advance the fake clock**

Move the fake clock forward by `ms`. mode="fast_forward" (default) fires due timers and jumps to the destination; mode="run_for" ticks through intermediate intervals for re-scheduling timer loops. Returns: { ok, advancedMs } (fast_forward) or { ok, ranForMs } (run_for). Errors: clock.NOT_INSTALLED, clock.UNSUPPORTED, NOT_RUNNING.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ms` | integer | yes | A forward duration in milliseconds. |
| `mode` | string | no | Advance mode: "fast_forward" (default) or "run_for" (step intervals). |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `clock_control`

**Control the fake clock lifecycle**

Install or change the renderer fake clock mode: action="install" (optional start `time`, required before other clock ops), "set_fixed" (freeze at `time`), "set_system" (set `time` and keep running), "pause" (fast-forward to `time` and hold), or "resume" (restore real wall-clock time). Returns: { ok, installed?, fixed?, systemTime?, pausedAt?, resumed?, time? }. Errors: clock.NOT_INSTALLED (post-install actions), clock.UNSUPPORTED, TRANSPORT_UNSUPPORTED (install: this Playwright cannot keep real timers), NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string | yes | Clock lifecycle action. |
| `time` | union | no | Target instant (optional for install; required for set_fixed/set_system/pause). |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `clock_status`

**Report the clock state**

Report whether a fake clock is installed on the session and its last applied mode ("installed" | "fixed" | "system" | "paused" | "running") and configured anchor `time`. Returns: { ok, installed, mode?, time? }. Errors: clock.UNSUPPORTED, NOT_RUNNING.

- Operation: `query`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session; defaults to the only session. |

## plugin-ipc

IPC plugin for Electron Stagewright: capture Electron IPC traffic by channel, invoke channels, and stub responses for agent-driven testing.

- Package: `@electron-stagewright/plugin-ipc` ([README](../../packages/plugin-ipc/README.md))
- Enable: `--plugin ipc` (or `--plugin @electron-stagewright/plugin-ipc`)
- Namespace: `ipc` (`ipc_*`)
- Requirements: eval targets `main`; transport capabilities `supportsMainEval`
- Error codes: `ipc.ALREADY_CAPTURING`, `ipc.CHANNEL_NOT_ALLOWED`, `ipc.EVAL_REQUIRED`, `ipc.INVOKE_FAILED`, `ipc.MAIN_EVAL_UNSUPPORTED`, `ipc.MAIN_STUB_FAILED`, `ipc.MAIN_STUB_NOT_ALLOWED`, `ipc.NOT_CAPTURING`

### `ipc_capture_start`

**Start capturing IPC calls**

Begin recording calls to the ipcMain channels in `channels` (an explicit allowlist — only these are captured). Instruments the main process, so the server must permit main eval (--allow-eval=main, or bare --allow-eval). captureSend also records fire-and-forget on/send messages (default invoke/handle only); captureSendToRenderer also records main->renderer webContents.send/sendToFrame pushes. Returns: { ok, capturing, channels }. Errors: ipc.EVAL_REQUIRED (main eval not permitted), ipc.MAIN_EVAL_UNSUPPORTED (transport lacks main eval), ipc.ALREADY_CAPTURING (call ipc_capture_stop first), NOT_RUNNING (no session), BAD_ARGUMENT (empty channels).

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `channels` | string[] | yes | Allowlist of ipcMain channel names to capture (required, at least one). |
| `captureSend` | boolean | no | Also capture fire-and-forget on/send messages, not just invoke/handle. |
| `captureSendToRenderer` | boolean | no | Also capture main->renderer webContents.send/sendToFrame pushes (needs an open window at start). |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `ipc_capture_stop`

**Stop capturing IPC calls**

Stop the active capture and restore the app’s original ipcMain handlers/listeners and WebContents send methods. Returns: { ok, stopped, events } (events = how many were captured). Errors: ipc.NOT_CAPTURING (nothing to stop), ipc.EVAL_REQUIRED, ipc.MAIN_EVAL_UNSUPPORTED, NOT_RUNNING.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `ipc_captured`

**Read captured IPC calls**

Return the IPC calls captured since ipc_capture_start, optionally filtered to one channel. Each event is { channel, type (invoke|send|send-to-renderer), args, ok, ms, ts, error?, webContentsId? }; configured redact fields are stripped from args. Returns: { ok, count, events }. Errors: ipc.NOT_CAPTURING (call ipc_capture_start first), ipc.EVAL_REQUIRED, ipc.MAIN_EVAL_UNSUPPORTED, NOT_RUNNING.

- Operation: `query`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `channel` | string | no | Only return events on this channel. |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `ipc_invoke`

**Invoke an ipcMain handle channel**

Call a registered ipcMain.handle channel from the main process (driving the request the renderer would normally send) and return its result. timeoutMs bounds a hung handler. If the invokeAllow plugin config is set, the channel must be in it. Returns: { ok, result }. Errors: ipc.EVAL_REQUIRED, ipc.MAIN_EVAL_UNSUPPORTED, ipc.INVOKE_FAILED (no handler / handler threw / timed out), ipc.CHANNEL_NOT_ALLOWED (channel not in invokeAllow), NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `channel` | string | yes | The ipcMain.handle channel to invoke. |
| `args` | array | no | Arguments passed after the IpcMainInvokeEvent. |
| `timeoutMs` | integer | no | Reject if the handler runs longer. |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `ipc_main_stub`

**Stub allowed main-process Electron APIs**

Mock allowlisted main-process Electron APIs (shell, dialog, app, Notification) for the session (stubs and calls are scoped to it), record their calls, and restore originals on action "clear" or session end (electron_stop / electron_detach). Requires --allow-eval=main and supportsMainEval. Actions: "set" (default; needs module + method, optional response or rejectWith, once), "calls" (read recorded calls, optional module/method filter; redacts configured keys), "clear" (restore matching or all stubs). Closed allowlist — other modules/methods are rejected. Returns: { ok, ... }. Errors: ipc.EVAL_REQUIRED, ipc.MAIN_EVAL_UNSUPPORTED, ipc.MAIN_STUB_NOT_ALLOWED, ipc.MAIN_STUB_FAILED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string | no | Action: "set" (install stub, default), "calls" (read calls), or "clear" (restore). |
| `module` | string | no | Allowlisted Electron module: shell, dialog, app, or Notification. |
| `method` | string | no | Allowlisted method/property name on module (e.g. openExternal, getPath). |
| `response` | any | no | Canned return value for action "set". |
| `rejectWith` | string | no | Error message to reject (async) or throw (sync) instead of returning response. |
| `once` | boolean | no | Restore the original method automatically after the first invocation. |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `ipc_stub`

**Stub an ipcMain handle channel**

Make a captured channel’s ipcMain.handle return `response` instead of running the app’s handler, for the duration of the capture. The channel MUST be in the active capture allowlist. Cleared when ipc_capture_stop restores the originals. Returns: { ok, stubbed }. Errors: ipc.NOT_CAPTURING (start a capture first), ipc.CHANNEL_NOT_ALLOWED (channel not in the allowlist), ipc.EVAL_REQUIRED, ipc.MAIN_EVAL_UNSUPPORTED, NOT_RUNNING.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `channel` | string | yes | The captured channel to stub. |
| `response` | any | yes | The value the stubbed handler resolves to. |
| `sessionId` | string | no | Target session; defaults to the only session. |

## plugin-native-ui

Native UI plugin for Electron Stagewright: read, assert, invoke app menus, capture shown notifications, and read or fire system-tray events.

- Package: `@electron-stagewright/plugin-native-ui` ([README](../../packages/plugin-native-ui/README.md))
- Enable: `--plugin native`, `--plugin native-ui` (or `--plugin @electron-stagewright/plugin-native-ui`)
- Namespace: `native` (`native_*`)
- Requirements: transport capabilities `canAccessNativeUI`
- Error codes: `native.ALREADY_CAPTURING`, `native.NOT_CAPTURING`, `native.NOT_INSTRUMENTED`, `native.UNSUPPORTED`

### `native_file_dialog`

**Control native open/save file dialogs**

Intercept native open/save file dialogs (no eval). action="arm" queues FIFO `responses` ({ kind: "open", paths } | { kind: "save", path } | { kind: "cancel" }, optional `append`); action="events" reads answered dialogs; action="disarm" restores OS pickers and returns events. Returns: { ok, armed, pending, hooked?, count?, events? }. Errors: ABSOLUTE_PATH_REQUIRED, native.UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string | yes | File-dialog action: "arm", "events", or "disarm". |
| `responses` | array | no | FIFO answers for action="arm" (empty cancels every dialog). |
| `append` | boolean | no | Append to queued answers instead of replacing (action="arm" only). |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `native_menu`

**Inspect or invoke the application menu**

Inspect or invoke the Electron application menu (no eval). action="list" (default) returns the full menu tree ({ ok, menu }); action="item" resolves one item by `path` ({ ok, found, item? }); action="invoke" triggers an item handler by `path` ({ ok, invoked, label?, role?, reason? }). Errors: native.UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string | no | Menu operation: "list" (default), "item", or "invoke". |
| `path` | string[] | no | Label/role path (required for item/invoke). |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `native_notifications`

**Capture or read native notifications**

Manage native Notification capture (no eval). Call action="start" first to arm capture (optional titleContains; also drains beforeArm startup notifications on instrumentNative sessions); action="list" (default) reads captured notifications; action="stop" disarms and returns them. Returns: { ok, capturing } (start) or { ok, count, notifications } (list/stop). Errors: native.UNSUPPORTED, native.ALREADY_CAPTURING, native.NOT_CAPTURING, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string | no | Notification operation: "list" (default), "start", or "stop". |
| `titleContains` | string | no | Filter captured notifications by title substring (action="start" only). |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `native_tray`

**Inspect or invoke system-tray icons**

Inspect or fire events on system-tray icons (requires electron_launch { main, instrumentNative: true }). action="list" (default) returns { ok, count, trays }; action="invoke" fires `event` on tray `id` and returns { ok, emitted, id?, event?, tray?, reason? }. Errors: native.NOT_INSTRUMENTED, native.UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string | no | Tray operation: "list" (default) or "invoke". |
| `id` | integer | no | Tray id (required for invoke). |
| `event` | string | no | Tray event to fire (required for invoke). |
| `sessionId` | string | no | Target session; defaults to the only session. |

## plugin-network

Network plugin for Electron Stagewright: capture and stub an Electron app's renderer request/response traffic by URL for agent-driven testing.

- Package: `@electron-stagewright/plugin-network` ([README](../../packages/plugin-network/README.md))
- Enable: `--plugin network` (or `--plugin @electron-stagewright/plugin-network`)
- Namespace: `network` (`network_*`)
- Requirements: transport capabilities `canIntercept`
- Error codes: `network.ALREADY_CAPTURING`, `network.NOT_CAPTURING`, `network.UNSUPPORTED`

### `network_capture_start`

**Start capturing network requests**

Begin recording the renderer requests whose URL contains any entry in `urls` (an explicit allowlist — only matching requests are captured; there is no capture-everything). Optionally restrict to `methods` (e.g. ["GET","POST"], case-insensitive). Captures metadata + headers only by default; set `captureBodies` (true, or "size" for byte-length only) to also capture request/response bodies (text-ish content types only, capped by `maxBodyBytes`). Returns: { ok, capturing, urls, methods? }. Errors: network.UNSUPPORTED (transport cannot capture), network.ALREADY_CAPTURING (call network_capture_stop first), NOT_RUNNING (no session), BAD_ARGUMENT (empty urls, or a body knob without captureBodies).

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `urls` | string[] | yes | Allowlist of URL substrings to capture (required, at least one). |
| `methods` | string[] | no | Optional HTTP-method allowlist (case-insensitive); omit to capture every method. |
| `captureBodies` | union | no | Capture request/response bodies (default off — headers/metadata only). true records the decoded body text (capped by maxBodyBytes); "size" records only the byte length, not the content. Bodies are captured only for text-ish content types (see bodyContentTypes). |
| `maxBodyBytes` | integer | no | Max body BYTES exposed per request when captureBodies is on (default 65536, hard cap 1048576). A larger body is truncated; its true byte length is still reported. |
| `bodyContentTypes` | string[] | no | Override the content-type substrings eligible for body capture (default json/text/xml/form/javascript); a body is captured only when its content-type contains one. |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `network_capture_stop`

**Stop capturing network requests**

Stop the active network capture and clear its buffer. Returns: { ok, stopped, events } (events = how many were retained when it stopped). Errors: network.NOT_CAPTURING (nothing to stop), network.UNSUPPORTED, NOT_RUNNING.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `network_captured`

**Read captured network requests**

Return the network events captured since network_capture_start. Each event is { method, url, resourceType?, status?, ok?, requestHeaders?, responseHeaders?, failure?, durationMs?, timestamp, windowId? }, plus requestBody?/responseBody? (+ *BodyBytes?/*BodyTruncated?) when captureBodies was set; configured redact headers are stripped (and bodies when redactBodies is on). Pass clear:true to flush the buffer after reading. Returns: { ok, count, events, overflowed }. Errors: network.NOT_CAPTURING (call network_capture_start first), network.UNSUPPORTED, NOT_RUNNING.

- Operation: `query`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `clear` | boolean | no | Flush the captured buffer after reading it. |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `network_stub`

**Stub or abort matching network requests**

Intercept the renderer requests whose URL contains any entry in `urls` and FULFILL them with a canned response (status 100-599, headers/contentType/body, default 200) or ABORT them with a Playwright-compatible reason (a simulated network failure) — so the app can be driven through states a live backend will not reliably produce. `abort` is mutually exclusive with the fulfill fields. `times` expires the stub after N uses; `delayMs` simulates a slow endpoint. Multiple stubs may be active (first match wins); a stubbed request is still captured. Returns: { ok, stubbed, abort? }. Errors: network.UNSUPPORTED (transport cannot intercept), NOT_RUNNING, BAD_ARGUMENT (empty urls, or abort+fulfill together).

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `urls` | string[] | yes | Allowlist of URL substrings to stub (required, at least one). |
| `methods` | string[] | no | Optional HTTP-method allowlist (case-insensitive); omit to stub every method. |
| `status` | integer | no | Fulfill: HTTP status code (100-599, default 200). |
| `headers` | object | no | Fulfill: response headers as a name->value map. |
| `contentType` | string | no | Fulfill: Content-Type shortcut. |
| `body` | string | no | Fulfill: response body as a string. |
| `abort` | string | no | Abort the request with this Playwright-compatible reason (e.g. "failed"). Mutually exclusive with the fulfill fields (status/headers/contentType/body) — pass one kind or the other, not both. |
| `times` | integer | no | Apply at most this many times, then the stub expires and the request goes live. |
| `delayMs` | integer | no | Delay before fulfilling/aborting, in ms, to simulate a slow endpoint. |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `network_unstub`

**Remove network stubs**

Remove network stubs and restore live traffic: every stub, or only those whose allowlist includes `url` (exact match) when given. Idempotent. Returns: { ok, unstubbed }. Errors: network.UNSUPPORTED, NOT_RUNNING.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `url` | string | no | Clear only stubs whose urls allowlist includes this exact entry; omit to clear all. |
| `sessionId` | string | no | Target session; defaults to the only session. |

## plugin-production

Production validation plugin for Electron Stagewright: validate packaged macOS apps for bundle structure, plist metadata, URL schemes, updater feeds, crash capture, signing, notarization, and Gatekeeper.

- Package: `@electron-stagewright/plugin-production` ([README](../../packages/plugin-production/README.md))
- Enable: `--plugin production` (or `--plugin @electron-stagewright/plugin-production`)
- Namespace: `production` (`production_*`)
- Requirements: eval targets `main`; transport capabilities `supportsMainEval`
- Error codes: `production.APP_NOT_FOUND`, `production.EVAL_REQUIRED`, `production.INSECURE_WEBPREFERENCES`, `production.INSPECTION_FAILED`, `production.MAIN_EVAL_UNSUPPORTED`, `production.NOT_A_BUNDLE`, `production.NO_WINDOWS`, `production.UNSUPPORTED_ARTIFACT`

### `production_expect_secure_webpreferences`

**Assert secure Electron webPreferences**

Inspect effective webPreferences of open BrowserWindow and non-DevTools webContents in the running session (requires --allow-eval=main and supportsMainEval). Fails if any window has nodeIntegration: true, contextIsolation: false, sandbox: false, webSecurity: false (unless allowWebSecurityFalse is true), or uninspectable webPreferences. Returns: { ok, session_id, passed, checked_count, insecure_count, excluded_count, skipped_devtools, windows, findings }. Errors: production.INSECURE_WEBPREFERENCES (with per-window findings and next_actions), production.EVAL_REQUIRED, production.MAIN_EVAL_UNSUPPORTED, production.NO_WINDOWS, production.INSPECTION_FAILED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Requires `--allow-eval=main`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session; defaults to the only session. |
| `excludeWindowIds` | integer[] | no | Optional BrowserWindow ids to exclude from the check. |
| `allowWebSecurityFalse` | boolean | no | Allow webSecurity: false without failing (default false; not recommended). |

### `production_validate`

**Validate a packaged Electron artifact**

Validate a packaged Electron release artifact and return structured results. Artifact-aware defaults run the macOS bundle, fuse security-posture, and signing checks for a .app, security-posture and windows-authenticode for a Windows .exe/.msi, or appimage-signature for a Linux .AppImage. A checks subset selects any check explicitly. Each result is pass, warn (advisory hardening gap, with next_actions), fail (verified bad, with next_actions), or unknown (missing tool, key, fuse wire, or platform). Returns: { ok, app_path, artifact_type, passed, summary: { pass, warn, fail, unknown }, checks }, where passed is true when no check failed (warn and unknown do not fail it). Errors: ABSOLUTE_PATH_REQUIRED, production.APP_NOT_FOUND, production.NOT_A_BUNDLE, production.UNSUPPORTED_ARTIFACT. Needs no app session and no --allow-eval; inspects disk only.

- Operation: `query`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `appPath` | string | yes | Absolute path to a packaged macOS .app, Windows .exe/.msi, or Linux .AppImage. |
| `checks` | string[] | no | Subset of checks to run by id; omit to run the artifact-aware defaults. |

## plugin-storage

Storage plugin for Electron Stagewright: read, seed, and assert an Electron app's cookies, storage snapshot, per-key localStorage/sessionStorage, and IndexedDB for agent-driven testing.

- Package: `@electron-stagewright/plugin-storage` ([README](../../packages/plugin-storage/README.md))
- Enable: `--plugin storage` (or `--plugin @electron-stagewright/plugin-storage`)
- Namespace: `storage` (`storage_*`)
- Requirements: eval targets `renderer`; transport capabilities `canAccessStorage`, `supportsRendererEval`
- Error codes: `storage.ACCESS_FAILED`, `storage.EVAL_REQUIRED`, `storage.NOT_FOUND`, `storage.UNSUPPORTED`

### `storage_cookies`

**Read, set, or clear cookies**

Manage app cookies (no eval). action="list" (default) returns cookies filtered by optional url/name with values redacted by default (configure revealValues to inspect); action="set" writes one cookie (requires name, value, and url or domain); action="clear" clears all or filtered cookies. Returns: { ok, count, cookies } (list) | { ok, set } (set) | { ok, cleared } (clear). Errors: storage.UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string | no | Cookie operation: "list" (default), "set", or "clear". |
| `url` | string | no | Cookie URL filter (list/clear) or target URL (set). |
| `name` | string | no | Cookie name filter (list/clear) or name to set. |
| `value` | string | no | Cookie value (action="set" only). |
| `domain` | string | no | Cookie domain (action="set", alternative to url). |
| `path` | string | no | Cookie path (action="set", default "/"). |
| `expires` | number | no | Expiry in epoch SECONDS (action="set"; omit for session cookie). |
| `httpOnly` | boolean | no |  |
| `secure` | boolean | no |  |
| `sameSite` | string | no |  |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `storage_idb_read`

**Inspect or read IndexedDB**

Read existing IndexedDB databases/stores (requires --allow-eval=renderer; never creates schemas). action="schema" lists databases (or stores when `database` is set); action="get" reads one record by `key`, a `range`, or all (capped by `limit`, default 1000; verbatim unless redactValues is on); action="keys" lists primary/index keys; action="count" counts matching records. Returns: { ok, origin, databases? | stores? | record? | records? | keys? | count?, truncated? }. Errors: storage.EVAL_REQUIRED, storage.UNSUPPORTED, storage.NOT_FOUND, storage.ACCESS_FAILED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Requires `--allow-eval=renderer`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string | yes | Read operation: "schema", "get", "keys", or "count". |
| `database` | string | no | Existing IndexedDB database name (optional for schema; required for get/keys/count). |
| `store` | string | no | Existing object store name (required for get/keys/count; omitted for schema). |
| `key` | union | no | Single key to read (action="get" only; mutually exclusive with range/limit). |
| `index` | string | no | Store index name (get/keys/count). |
| `range` | object | no | Key range filter (get/keys/count). |
| `limit` | integer | no | Max entries for get/keys (default 1000, max 10000). |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `storage_idb_write`

**Write, delete, or clear IndexedDB records**

Mutate records in an existing IndexedDB object store (requires --allow-eval=renderer; never creates schemas). action="set" puts `value` (optional explicit `key` for out-of-line stores); action="delete" removes one record by `key`; action="clear" empties the store. Returns: { ok, origin, key? | deleted? | cleared? }. Errors: storage.EVAL_REQUIRED, storage.UNSUPPORTED, storage.NOT_FOUND, storage.ACCESS_FAILED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Requires `--allow-eval=renderer`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string | yes | Write operation: "set", "delete", or "clear". |
| `database` | string | yes | The IndexedDB database name (must already exist). |
| `store` | string | yes | The object store name (must already exist in the database). |
| `sessionId` | string | no | Target session; defaults to the only session. |
| `key` | union | no | Primary key (required for delete; optional for set; omitted for clear). |
| `value` | any | no | JSON record value (required for action="set"). |

### `storage_kv`

**Read or mutate localStorage / sessionStorage**

Read or write Web Storage (`scope`: "local" | "session") without running page JS (no eval). action="get" reads `key` or `keys` (missing -> null, verbatim); action="set" writes `key` + `value`; action="remove" deletes `key`; action="keys" lists all keys; action="clear" clears the area. Returns: { ok, scope, origin, key?, value?, items?, set?, removed?, count?, keys?, cleared? }. Errors: storage.UNSUPPORTED, storage.ACCESS_FAILED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `scope` | string | yes | Web Storage area: "local" or "session". |
| `action` | string | yes | Storage operation: "get", "set", "remove", "keys", or "clear". |
| `key` | string | no | Single key (get/set/remove). |
| `keys` | string[] | no | Multiple keys to read in one round-trip (get). |
| `value` | string | no | String value to store (set). |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `storage_snapshot`

**Read the storage snapshot**

Return a point-in-time storage snapshot — every cookie plus each visited origin’s localStorage — the no-eval way to ASSERT persisted state. Cookie values are redacted by default; localStorage values are NOT (they are app state, not cookie secrets — treat them as sensitive if your app stores tokens there). Returns: { ok, cookies, origins }. Errors: storage.UNSUPPORTED, NOT_RUNNING.

- Operation: `query`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session; defaults to the only session. |

## plugin-trace

Trace plugin for Electron Stagewright: record a driving session to JSONL, report token usage, and replay the recorded tool calls.

- Package: `@electron-stagewright/plugin-trace` ([README](../../packages/plugin-trace/README.md))
- Enable: `--plugin trace` (or `--plugin @electron-stagewright/plugin-trace`)
- Namespace: `trace` (`trace_*`)
- Error codes: `trace.ALREADY_RECORDING`, `trace.ARTIFACT_INVALID`, `trace.ARTIFACT_NOT_FOUND`, `trace.ARTIFACT_WRITE_FAILED`, `trace.BUDGET_EXCEEDED`, `trace.NOT_RECORDING`

### `trace_promote`

**Promote a trace to a replay spec or Playwright test**

Convert a JSONL trace into a stagewright-replay spec (format: "replay", default) or a runnable @playwright/test Electron spec (format: "playwright"). Keeps tool args and ok checkpoints, normalizes session ids, applies args.* redactions before writing, and supports v2 parameters. Returns: { ok, path, source, steps, format?, translated_steps?, partial_steps?, commented_steps?, unsupported_tools?, parameters? } plus artifact metadata/resource_link. Errors: trace.ARTIFACT_NOT_FOUND, trace.ARTIFACT_INVALID, trace.ARTIFACT_WRITE_FAILED, BAD_ARGUMENT.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | string | yes | Source trace artifact (JSONL). |
| `out` | string | no | Output path. Defaults beside the trace with .replay.json (or .spec.ts for playwright). |
| `format` | string | no | Output format: "replay" (default) or "playwright" (@playwright/test .spec.ts). |
| `redactions` | string[] | no | Fields to redact before writing, such as args.password or args.headers.authorization. |
| `include` | string[] | no | Promote calls whose tool is in this list, plus required earlier session creators. |
| `exclude` | string[] | no | Skip matching calls unless one is required to create a selected session. |
| `parameters` | object | no | Parameters to declare, e.g. { "language": { "type": "string", "enum": ["en","es"], "value": "es" } }: the recorded value plus type, description, sensitive, enum, pattern, minLength/maxLength or minimum/maximum. |

### `trace_replay`

**Replay a recorded trace**

Re-run the tool calls a written trace artifact recorded, in order, against the current server, and report which steps reproduce. Session ids are remapped automatically (the replayed launch creates a fresh session; later calls are rewritten to it). A call "diverged" when its ok/code differs from the recording; diverged calls carry a bounded field-level diff. Options: dryRun (re-validate against current schemas WITHOUT launching — detects a tool whose signature changed), stopOnError, include/exclude (tool-name filters), maxCalls. Note: a trace recorded with redaction cannot be faithfully replayed — redacted arg values diverge (recorded ok → replayed BAD_ARGUMENT); re-record without redaction to replay. Returns: { ok, path, replayed, matched, diverged, skipped, dry_run, calls }. Errors: trace.ARTIFACT_NOT_FOUND (no artifact at path), trace.ARTIFACT_INVALID (bad JSONL).

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | string | yes | Path to a written trace artifact (JSONL) to replay. |
| `dryRun` | boolean | no | Re-validate each call against current schemas without dispatching (schema drift). |
| `stopOnError` | boolean | no | Halt after the first diverging call; remaining calls are reported skipped. |
| `include` | string[] | no | Only replay calls whose tool is in this list. |
| `exclude` | string[] | no | Skip calls whose tool is in this list. |
| `maxCalls` | integer | no | Replay at most this many calls. |

### `trace_start`

**Start a trace recording**

Begin recording every subsequent tool call (input, output, timing, token estimate) to a streaming JSONL artifact until trace_stop. Calls are written to path.partial; trace_stop adds a completion footer and atomically publishes path. Optional path (exact file) or dir (generated filename); defaults to the configured dir or the OS temp dir. The trace plugin’s own tools are not recorded. Set budgetTokens to track an estimated-token budget (reported by trace_status); set enforce:true to additionally BLOCK over-budget tool calls with trace.BUDGET_EXCEEDED. Returns: { ok, recording, path, budget? }. Errors: trace.ALREADY_RECORDING (a trace is already active; call trace_stop first; not retryable).

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | string | no | Exact output file path (takes precedence over dir). |
| `dir` | string | no | Output directory; the filename is generated. |
| `budgetTokens` | integer | no | Estimated-token budget for this recording. Overrides the configured default. |
| `enforce` | boolean | no | Block over-budget calls with trace.BUDGET_EXCEEDED (requires budgetTokens). |
| `warnThreshold` | number | no | Fraction of the budget (0 < warnThreshold <= 1) at which near_budget trips. Default 0.8. |

### `trace_status`

**Report trace status, budget, and token usage**

Report live recording status, streamed record count, and token budget ({ ok, recording, path?, records?, overflowed?, budget? }). Pass includeTokens: true for per-tool and largest-response token breakdowns on the live trace or on a written artifact at `path`. Needs no app. Errors: trace.NOT_RECORDING (includeTokens: true with no active trace and no path), trace.ARTIFACT_NOT_FOUND, trace.ARTIFACT_INVALID, BAD_ARGUMENT.

- Operation: `query`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | string | no | Path to a written trace artifact. Omit for live recording status. |
| `includeTokens` | boolean | no | Include per-tool and largest-response token breakdown. Default false. |

### `trace_stop`

**Stop the trace recording**

Stop the active recording, flush its JSONL artifact, add a completion footer, atomically publish the final path, and return a summary. Includes expiring artifact metadata and an MCP resource_link when portable size limits allow. Returns: { ok, path, records, total_estimated_tokens, overflowed, budget? }. Errors: trace.NOT_RECORDING (no active trace; call trace_start first; not retryable), trace.ARTIFACT_WRITE_FAILED (artifact could not be written; fix path/permissions and retry).

- Operation: `command`

_No parameters._

### `trace_view`

**Render a trace to an HTML report**

Render a written trace artifact to a single self-contained HTML report (inline CSS/JS, no external assets) that opens in any browser offline. Shows a summary (calls, ok/error counts, total estimated tokens, a budget bar when the trace carries a budget), the largest-response and per-tool token tables, and an expandable timeline of every call with its args and result. With no out path the report is written next to the trace with a .html extension. Returns: { ok, path, source, calls, bytes } where path is the written HTML file. Portable results also include expiring artifact metadata and an MCP resource_link. Errors: trace.ARTIFACT_NOT_FOUND (no artifact at path), trace.ARTIFACT_INVALID (bad JSONL), trace.ARTIFACT_WRITE_FAILED (the report could not be written).

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | string | yes | Path to a written trace artifact (JSONL) to render. |
| `out` | string | no | Output path for the HTML report. Defaults to the trace path with a .html extension. |

## plugin-visual

Visual baseline plugin for Electron Stagewright: safe, surface-aware screenshot capture and pixel comparison with bounded diagnostic artifacts.

- Package: `@electron-stagewright/plugin-visual` ([README](../../packages/plugin-visual/README.md))
- Enable: `--plugin visual` (or `--plugin @electron-stagewright/plugin-visual`)
- Namespace: `visual` (`visual_*`)
- Requirements: transport capabilities `supportsRendererEval`, `supportsSurfaceTargeting`
- Error codes: `visual.BASELINE_INVALID`, `visual.BASELINE_NOT_FOUND`, `visual.CAPTURE_FAILED`, `visual.ENV_MISMATCH`, `visual.IMAGE_TOO_LARGE`, `visual.INVALID_SELECTOR`, `visual.MISMATCH`, `visual.PATH_INVALID`, `visual.SURFACE_UNSUPPORTED`, `visual.UNSTABLE`, `visual.UNSUPPORTED`, `visual.WRITE_FAILED`

### `visual_capture`

**Capture a bounded visual diagnostic artifact**

Capture the selected BrowserWindow to a unique artifact under the configured visual artifact root. This never creates or changes a baseline. Fixed temporary preparation can settle layout, disable animations, hide the caret, apply bounded CSS, and mask bounded CSS selectors. Errors: visual.UNSUPPORTED, visual.SURFACE_UNSUPPORTED, visual.INVALID_SELECTOR, visual.UNSTABLE, visual.CAPTURE_FAILED, visual.IMAGE_TOO_LARGE, visual.PATH_INVALID.

- Operation: `screenshot`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | string | yes | Stable root-level baseline name; not a path. |
| `fullPage` | boolean | no | Capture the full scrollable BrowserWindow page. |
| `animations` | string | no | Disable CSS animations and transitions during capture by default. |
| `caret` | string | no | Hide the text caret during capture by default. |
| `style` | string | no | Bounded CSS applied only for this capture, then removed; resource-loading CSS is rejected. |
| `masks` | string[] | no | CSS selectors covered by temporary diagnostic masks; at most 20 selectors. |
| `settleMs` | integer | no | Bounded layout settle delay after two animation frames. Default 100 ms. |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `visual_expect`

**Compare the selected BrowserWindow with an existing visual baseline**

Compare a stable selected-BrowserWindow PNG against an existing configured-root baseline, optionally excluding physical-pixel ignoreRegions without modifying the DOM. A missing baseline is an error; this tool never writes or updates one. Metadata must match before comparison, while comparator changes emit a non-blocking warning. A mismatch atomically writes unique actual and diff artifacts. Errors: visual.BASELINE_NOT_FOUND, visual.BASELINE_INVALID, visual.ENV_MISMATCH, visual.MISMATCH, visual.UNSUPPORTED, visual.SURFACE_UNSUPPORTED, visual.INVALID_SELECTOR, visual.UNSTABLE, visual.CAPTURE_FAILED, visual.IMAGE_TOO_LARGE, visual.PATH_INVALID, visual.WRITE_FAILED.

- Operation: `query`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | string | yes | Stable root-level baseline name; not a path. |
| `fullPage` | boolean | no | Capture the full scrollable BrowserWindow page. |
| `animations` | string | no | Disable CSS animations and transitions during capture by default. |
| `caret` | string | no | Hide the text caret during capture by default. |
| `style` | string | no | Bounded CSS applied only for this capture, then removed; resource-loading CSS is rejected. |
| `masks` | string[] | no | CSS selectors covered by temporary diagnostic masks; at most 20 selectors. |
| `settleMs` | integer | no | Bounded layout settle delay after two animation frames. Default 100 ms. |
| `threshold` | number | no | Perceptual pixel threshold from 0 (strict) to 1. Default 0.1. |
| `maxDiffPixels` | integer | no | Maximum differing pixels allowed before mismatch. Default 0. |
| `maxDiffRatio` | number | no | Maximum differing-pixel ratio allowed before mismatch. Default 0. |
| `ignoreRegions` | object[] | no | Physical PNG-pixel rectangles (CSS px x devicePixelRatio) excluded via pixelmatch ignoreMask without modifying the DOM (max 50). |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `visual_update_baseline`

**Explicitly replace a visual baseline**

Capture the selected BrowserWindow and explicitly replace its configured-root baseline only when confirm is true. This destructive operation is separate from visual_expect; CI comparisons never update baselines implicitly. Errors: visual.UNSUPPORTED, visual.SURFACE_UNSUPPORTED, visual.INVALID_SELECTOR, visual.UNSTABLE, visual.CAPTURE_FAILED, visual.IMAGE_TOO_LARGE, visual.PATH_INVALID, visual.WRITE_FAILED.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | string | yes | Stable root-level baseline name; not a path. |
| `fullPage` | boolean | no | Capture the full scrollable BrowserWindow page. |
| `animations` | string | no | Disable CSS animations and transitions during capture by default. |
| `caret` | string | no | Hide the text caret during capture by default. |
| `style` | string | no | Bounded CSS applied only for this capture, then removed; resource-loading CSS is rejected. |
| `masks` | string[] | no | CSS selectors covered by temporary diagnostic masks; at most 20 selectors. |
| `settleMs` | integer | no | Bounded layout settle delay after two animation frames. Default 100 ms. |
| `confirm` | boolean | yes | Required explicit confirmation before replacing a baseline. |
| `sessionId` | string | no | Target session; defaults to the only session. |

## plugin-webmcp

Experimental WebMCP plugin for Electron Stagewright: list, validate, invoke, and assert page-registered WebMCP tools on the active renderer surface.

- Package: `@electron-stagewright/plugin-webmcp` ([README](../../packages/plugin-webmcp/README.md))
- Enable: `--plugin webmcp` (or `--plugin @electron-stagewright/plugin-webmcp`)
- Namespace: `webmcp` (`webmcp_*`)
- Requirements: transport capabilities `supportsRendererEval`
- Error codes: `webmcp.EXPECTATION_FAILED`, `webmcp.INVALID_ARGS`, `webmcp.INVALID_SCHEMA`, `webmcp.INVOCATION_FAILED`, `webmcp.INVOCATION_TIMEOUT`, `webmcp.SURFACE_NOT_ACTIVE`, `webmcp.TOOL_AMBIGUOUS`, `webmcp.TOOL_CHANGED`, `webmcp.TOOL_NOT_FOUND`, `webmcp.UNAVAILABLE`, `webmcp.UNSUPPORTED`

### `webmcp_expect_tool`

**Assert a page-registered WebMCP tool contract**

[Experimental] Assert whether a WebMCP tool is registered on the active renderer surface and optionally check its requiredArgs, expectedProperties, and declared readOnlyHint. Errors: webmcp.UNAVAILABLE, webmcp.UNSUPPORTED, webmcp.SURFACE_NOT_ACTIVE, webmcp.TOOL_AMBIGUOUS, webmcp.EXPECTATION_FAILED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | string | yes | Exact name of the WebMCP tool to assert on the active surface. |
| `exists` | boolean | no | Whether the tool is expected to be registered. Default true. |
| `requiredArgs` | string[] | no | Argument names expected inside inputSchema.required. |
| `expectedProperties` | string[] | no | Property names expected inside inputSchema.properties. |
| `readOnlyHint` | boolean | no | Expected value of annotations.readOnlyHint (omitted annotations count as false). |
| `surfaceId` | string | no | Optional guard asserting which surface is currently active. Fails with webmcp.SURFACE_NOT_ACTIVE without mutating global surface selection when it does not match. |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `webmcp_invoke`

**Validate and invoke a page-registered WebMCP tool**

[Experimental] Validate args server-side against the live inputSchema and invoke one page-registered WebMCP tool on the active renderer surface. Always classified as a mutating command regardless of page-declared readOnlyHint; fails closed on duplicate names across same-origin iframes (use electron_switch_surface), schema drift, or timeout. Errors: webmcp.UNAVAILABLE, webmcp.UNSUPPORTED, webmcp.SURFACE_NOT_ACTIVE, webmcp.TOOL_NOT_FOUND, webmcp.TOOL_AMBIGUOUS, webmcp.TOOL_CHANGED, webmcp.INVALID_SCHEMA, webmcp.INVALID_ARGS, webmcp.INVOCATION_TIMEOUT, webmcp.INVOCATION_FAILED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | string | yes | Exact name of the WebMCP tool registered on the active surface. |
| `args` | object | no | JSON object arguments validated server-side against the tool inputSchema. |
| `timeoutMs` | integer | no | Renderer invocation timeout in milliseconds (100..60000). Default 30000. |
| `surfaceId` | string | no | Optional guard asserting which surface is currently active. Fails with webmcp.SURFACE_NOT_ACTIVE without mutating global surface selection when it does not match. |
| `sessionId` | string | no | Target session; defaults to the only session. |

### `webmcp_list`

**List page-registered WebMCP tools**

[Experimental] List page-registered WebMCP tools exposed via document.modelContext on the active renderer surface. Requires Electron 45+ (Chromium 156+) launched with --enable-blink-features=WebMCP on a secure origin (not file://). Returns at most 200 tools and 384 KiB of bounded tool metadata tagged trust: "untrusted_app_content"; past either cap it reports truncated, omitted, and a next_actions hint to narrow with query. Errors: webmcp.UNAVAILABLE, webmcp.UNSUPPORTED, webmcp.SURFACE_NOT_ACTIVE, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `query` | string | no | Case-insensitive substring of the tool name, to narrow a truncated list. |
| `surfaceId` | string | no | Optional guard asserting which surface is currently active. Fails with webmcp.SURFACE_NOT_ACTIVE without mutating global surface selection when it does not match. |
| `sessionId` | string | no | Target session; defaults to the only session. |

## Plugin introspection

Registered automatically whenever at least one plugin is loaded (absent on a plugin-free server to keep the core manifest lean).

### `electron_plugins`

**List loaded plugins**

List the plugins loaded into this server: each plugin's name, version, enabled state, namespaced tools and their availability, error codes, declared eval/transport gates, and explicitly safe effective config. A disabled tool is hidden by the server eval policy; its reason says which target to enable. Use this to discover plugin capabilities beyond the core tool surface. Takes no arguments and needs no running app. Returns: { ok, plugins: [{ name, version, state, tools, errorCodes, requirements?, effectiveConfig? }] }. Errors: none.

- Operation: `query`

_No parameters._
