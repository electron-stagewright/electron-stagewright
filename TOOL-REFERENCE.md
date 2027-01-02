# Tool reference

> Generated from the dispatcher manifest — do not edit by hand. Run `pnpm docs:tools` to regenerate.

The server exposes 54 tools across 7 operation types. Tools marked with a "Requires `--allow-eval…`" label register only when the eval policy permits that target. Each tool's `Profiles` badge lists the `--tool-profile` values that expose it (`essential` is the default).

For the call sequence that checks a UI change end to end, see [Verify a desktop change](docs/guides/verify-desktop-change.md). For first-party opt-in plugin tools, see [Plugin tool reference](docs/reference/plugin-tool-reference.md).

## Contents

- [Command tools](#command-tools) (23)
- [Dialog tools](#dialog-tools) (1)
- [Eval tools](#eval-tools) (2)
- [Logs tools](#logs-tools) (1)
- [Query tools](#query-tools) (24)
- [Screenshot tools](#screenshot-tools) (1)
- [Window_info tools](#window_info-tools) (2)

## Command tools

### `electron_attach`

**Attach to running Electron app**

Attach to a running Electron app exposing a loopback CDP endpoint (port + optional host, or cdpUrl; optional pid lets electron_stop escalate to SIGKILL). Returns: { ok, session_id, transport, windows, capabilities }. Errors: TRANSPORT_UNSUPPORTED, CDP_DISCONNECTED (retryable), CDP_TIMEOUT (retryable), BAD_ARGUMENT, HOST_PERMISSION_DENIED.

- Operation: `command` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `port` | integer | no | CDP port; the endpoint is resolved from /json/version. |
| `host` | string | no | Loopback host for port-based attach. Defaults to localhost. |
| `cdpUrl` | string | no | Full CDP WebSocket URL on a loopback host. |
| `pid` | integer | no | Process id of the running app. |
| `timeoutMs` | integer | no | Max wait for the attach handshake. |

### `electron_check`

**Check or uncheck a checkbox**

Check a checkbox/radio (checked: true, default) or uncheck a checkbox (checked: false); no-op if already in that state (radios cannot be unchecked). Options: force, timeoutMs. Returns: { ok, session_id, target, checked }. Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (similar_refs), ELEMENT_NOT_VISIBLE (retryable), ELEMENT_DISABLED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Profiles: `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `checked` | boolean | no | Target state: true to check (default), false to uncheck a checkbox. |
| `force` | boolean | no | Bypass actionability checks (visibility/enabled/stable). Default false. |
| `timeoutMs` | integer | no | Actionability budget in ms (default 5000, clamped to 30000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_click`

**Click an element**

Click the element identified by ref (from a snapshot) or selector. Options: button (left|right|middle, default left), clickCount (2 = double-click), force (bypass actionability), timeoutMs. Returns: { ok, session_id, target }. Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (no such element — re-snapshot; not retryable, carries similar_refs), ELEMENT_NOT_VISIBLE (retryable), ELEMENT_DISABLED (not retryable), POINTER_NOT_DELIVERED (the click landed on another element or frame; retryable), NOT_RUNNING, BAD_ARGUMENT (ref+selector both/neither).

- Operation: `command` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `button` | string | no | Mouse button. Default left. |
| `clickCount` | integer | no | Number of clicks (2 for a double-click). Default 1. |
| `force` | boolean | no | Bypass actionability checks (visibility/enabled/stable). Default false. |
| `timeoutMs` | integer | no | Actionability budget in ms (default 5000, clamped to 30000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_detach`

**Detach from Electron app**

Disconnect from an attached or injected app without stopping it. Launch-owned sessions cannot detach — use electron_stop instead. Returns: { ok, session_id, detached: true }. Errors: TRANSPORT_UNSUPPORTED (launch-owned session; not retryable), NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_drag`

**Drag one element onto another**

Drag the source element (ref or selector) onto the target element (targetRef or targetSelector), using the real mouse API. Options: force, timeoutMs. Returns: { ok, session_id, source, target }. Errors: SELECTOR_NO_MATCH / REF_NOT_FOUND (carries similar_refs), ELEMENT_NOT_VISIBLE (retryable), POINTER_NOT_DELIVERED (retryable), NOT_RUNNING, BAD_ARGUMENT (a side missing or both ref+selector given).

- Operation: `command` · Profiles: `testing`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `targetRef` | integer | no | Drop-target ref. Provide targetRef OR targetSelector. |
| `targetSelector` | string | no | Drop-target CSS/text selector. Provide targetRef OR targetSelector. |
| `force` | boolean | no | Bypass actionability checks (visibility/enabled/stable). Default false. |
| `timeoutMs` | integer | no | Actionability budget in ms (default 5000, clamped to 30000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_drop_file`

**Drop files onto an element**

Simulate dropping OS files onto the element identified by ref or selector. Web DataTransfer mode: reads each path on the host running the server, rebuilds the files in the renderer, and dispatches dragenter/dragover/drop with a real DataTransfer — engaging standard web drop handlers. Paths must be ABSOLUTE (max 10 files, 5242880 bytes each). default_prevented reports whether a drop handler engaged (called preventDefault); false usually means the target has no web drop handler. Apps that resolve dropped files to native OS paths need an app-specific IPC convention this tool does not simulate. Options: mimeType, timeoutMs. Returns: { ok, session_id, target, files, default_prevented }. Errors: ABSOLUTE_PATH_REQUIRED, FILE_NOT_FOUND, BAD_ARGUMENT (too many/large files, or ref+selector both), SELECTOR_NO_MATCH / REF_NOT_FOUND (carries similar_refs), NOT_RUNNING, HOST_PERMISSION_DENIED.

- Operation: `command` · Profiles: `testing`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `paths` | string[] | yes | Absolute file paths to drop. |
| `mimeType` | string | no | MIME type override applied to every file (defaults to extension-based). |
| `timeoutMs` | integer | no | Actionability budget in ms (default 5000, clamped to 30000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_hover`

**Hover an element**

Hover the element identified by ref or selector (e.g. to reveal a tooltip or menu). Options: force, timeoutMs. Returns: { ok, session_id, target }. Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (carries similar_refs), ELEMENT_NOT_VISIBLE (retryable), POINTER_NOT_DELIVERED (retryable), NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Profiles: `testing`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `force` | boolean | no | Bypass actionability checks (visibility/enabled/stable). Default false. |
| `timeoutMs` | integer | no | Actionability budget in ms (default 5000, clamped to 30000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_inject`

**Inject into running Electron app**

Attach to a running Electron process that was NOT started with a debug flag, by injecting the Node inspector. Provide pid. Returns: { ok, session_id, transport, windows, capabilities }. Errors: INJECT_FAILED (handshake failed or inspector belongs to another process; retryable — try electron_attach when the app already exposes a debug endpoint), TRANSPORT_UNSUPPORTED, BAD_ARGUMENT, HOST_PERMISSION_DENIED.

- Operation: `command` · Profiles: `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `pid` | integer | yes | Process id of the running Electron app. |
| `timeoutMs` | integer | no | Max wait for the inspector handshake. |

### `electron_key`

**Press a key, chord, or sequence**

Press one key/chord (`key`, e.g. 'Enter', 'Control+A') or an ordered list (`keys`, e.g. ['Control+A', 'Delete']). Focuses ref/selector first when given; otherwise presses against the active element. Options: force, timeoutMs, waitForFocusMs, requireEditable (checked before first key). Returns: { ok, session_id, key?, keys?, focused }. Errors: SELECTOR_NO_MATCH / REF_NOT_FOUND (similar_refs), ELEMENT_NOT_VISIBLE (retryable), NO_FOCUSED_EDITABLE, NOT_RUNNING, BAD_ARGUMENT (key+keys both/neither or ref+selector both).

- Operation: `command` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `key` | string | no | Single key or chord, e.g. 'Enter' or 'Control+A'. Mutually exclusive with keys. |
| `keys` | string[] | no | Ordered keys/chords to press. Mutually exclusive with key. |
| `force` | boolean | no | Bypass actionability checks (visibility/enabled/stable). Default false. |
| `timeoutMs` | integer | no | Actionability budget in ms (default 5000, clamped to 30000). |
| `waitForFocusMs` | integer | no | No target: wait up to this many ms for an editable element to take focus. |
| `requireEditable` | boolean | no | Fail with NO_FOCUSED_EDITABLE unless keys go to an editable element. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_keyboard_type`

**Type text as real keystrokes**

Type real per-character keystrokes into ref/selector or the active element. For code editors (Monaco/EditContext), use electron_type_into_editor instead of hidden textareas. Options: force, timeoutMs, waitForFocusMs, requireEditable. Returns: { ok, session_id, typed, focused: { role, name, editable } | null, effect_verified? }. effect_verified: false = the page clock is held, so the text may not show yet; do not retype, advance it and read. Errors: SELECTOR_NO_MATCH / REF_NOT_FOUND (similar_refs), ELEMENT_NOT_VISIBLE (retryable), TYPE_NO_EFFECT, NO_FOCUSED_EDITABLE, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Profiles: `testing`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `text` | string | yes | The text to type, character by character. |
| `force` | boolean | no | Bypass actionability checks (visibility/enabled/stable). Default false. |
| `timeoutMs` | integer | no | Actionability budget in ms (default 5000, clamped to 30000). |
| `waitForFocusMs` | integer | no | No target: wait up to this many ms for an editable element to take focus. |
| `requireEditable` | boolean | no | Fail with NO_FOCUSED_EDITABLE unless keys go to an editable element. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_launch`

**Launch Electron app**

Launch an Electron app and start a session. Provide main (absolute main-process entry) or executablePath (packaged app, loopback CDP; --demo supplies a default entry). With --app-root, omitting main auto-detects the project entry and prefers the project Electron (runtime: "project" | "server"). credentialStore defaults to "testing" (mock keychain); use "system" for real safeStorage. Waits up to readyTimeoutMs (default 5000) for initial render and optional waitForUrl/waitForSelector; single-instance by default (allowMultiple: true overrides). Returns: { ok, session_id, transport, windows, renderer_ready, runtime_source, runtime_fallback?, detected_main?, detected_entry_source?, launch_mode, capabilities }. Errors: ALREADY_RUNNING, ABSOLUTE_PATH_REQUIRED, FILE_NOT_FOUND, BAD_ARGUMENT (missing entry, outside --app-root, denied launch arg/env, invalid selector, or instrumentNative without main), FUSES_BLOCK_LAUNCH, ELECTRON_RUNTIME_MISSING, SINGLE_INSTANCE_LOCK, LAUNCH_FAILED, LAUNCH_TIMEOUT (retryable), WAIT_TIMEOUT (retryable; session remains live), TRANSPORT_UNSUPPORTED, HOST_PERMISSION_DENIED.

- Operation: `command` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `main` | string | no | Absolute path to the app main-process JS entry. Optional when executablePath is given, --demo is set, or --app-root contains a detectable entry (package.json main, .vite/build/main.js, out/main/index.js, dist-electron/main.js, dist/main.js). |
| `executablePath` | string | no | Absolute path to an Electron/app binary. Defaults to the bundled Electron. |
| `runtime` | string | no | "project" uses Electron resolved from the operator-configured --app-root and requires main; "server" uses the server's own Electron. An explicit executablePath takes precedence. Default: "project" when --app-root is set and the project has Electron, otherwise "server". |
| `args` | string[] | no | Extra CLI args appended after the entry. |
| `env` | object | no | Environment variables for the spawned process. |
| `cwd` | string | no | Working directory for the spawned process. |
| `timeoutMs` | integer | no | Max wait (ms) for the app to start and show its first window. Capped at 50000 so it plus readyTimeoutMs stays under the dispatch timeout backstop. |
| `credentialStore` | string | no | Default "testing" avoids blocking credential prompts with --use-mock-keychain on macOS or --password-store=basic on Linux. Use "system" to verify genuine safeStorage behavior. |
| `readyTimeoutMs` | integer | no | Max wait (ms) for initial render plus optional waitForUrl/waitForSelector. Default 5000; 0 returns immediately with instantaneous renderer_ready. Capped at 60000. |
| `waitForUrl` | string | no | After initial render, wait within readyTimeoutMs for location.href to contain this substring (e.g. post-redirect route like "/login"). |
| `waitForSelector` | string | no | After initial render (and waitForUrl if set), wait within readyTimeoutMs for this selector to be visible. |
| `allowMultiple` | boolean | no | Allow launching when a session already exists. Default false (single instance). |
| `instrumentNative` | boolean | no | Wrap the app main entry with fixed hooks installed before it runs, so startup Tray state is readable/invokable (native_tray) and startup notifications can be captured with beforeArm. Off by default; runs no agent code. Requires main; executablePath-only launches cannot be instrumented. Launch transport only. |

### `electron_navigate`

**Navigate a window**

Navigate the active window (or windowId, which also selects it) without eval: action "goto" (default) with path (resolved against current origin) or same-origin/custom-protocol url, or history "back" / "forward". Blocks untrusted schemes (javascript:, data:, blob:, vbscript:) and cross-origin transitions. Waits within readyTimeoutMs (default 5000) for readiness and optional waitForSelector. Full-document navigations clear prior refs; same-document transitions keep them. Returns: { ok, session_id, navigated, renderer_ready, previous_url, url }. Errors: BAD_ARGUMENT (missing/conflicting path|url, blocked scheme/origin, rejected navigation, invalid selector), WAIT_TIMEOUT (retryable), REF_NOT_FOUND, TRANSPORT_UNSUPPORTED, NOT_RUNNING.

- Operation: `command` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string | no | Navigation action. Default "goto". |
| `path` | string | no | Route, query, or hash resolved against the current window origin (action "goto"). |
| `url` | string | no | Same-origin or matching custom-protocol URL to load (action "goto"). |
| `waitForSelector` | string | no | Once the page is ready, wait for this selector to be visible. |
| `readyTimeoutMs` | integer | no | Budget in ms for navigation, readiness, and waitForSelector. Default 5000. |
| `windowId` | string | no | Window to navigate and select. Default: active. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_open_url`

**Trigger a deep link URL**

Deliver a deep link URL (e.g. myapp://open/item) to a running Electron app. mode "event" (default) requires --allow-eval=main and supportsMainEval: validates that the scheme is registered via app.isDefaultProtocolClient (unless skipProtocolCheck: true), then emits open-url on macOS or second-instance on Windows/Linux. mode "second-instance" needs no eval flag: spawns the launched executable directly (shell: false) with the URL argument to exercise the real single-instance lock. Dangerous schemes (javascript:, file:, data:, etc.) are always rejected. Returns: { ok, session_id, url, scheme, mode, ... }. Errors: EVAL_REQUIRED (event mode without --allow-eval=main), PROTOCOL_NOT_REGISTERED (scheme not registered by the app), WAIT_TIMEOUT, TRANSPORT_UNSUPPORTED, LAUNCH_FAILED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Profiles: `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `url` | string | yes | Deep link URL with a custom/registered scheme (e.g. "myapp://callback?code=123"). |
| `mode` | string | no | Delivery mode: "event" (default) emits open-url (macOS) or second-instance (Windows/Linux) in the main process (requires --allow-eval=main); "second-instance" spawns the launched app executable with the URL argument to exercise the real single-instance lock. |
| `skipProtocolCheck` | boolean | no | Skip the app.isDefaultProtocolClient(scheme) check in "event" mode (for unsigned dev builds or headless CI). Default false. |
| `timeoutMs` | integer | no | Max wait (ms) for the secondary process to exit in "second-instance" mode (default 5000, max 30000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_reload`

**Reload a window**

Reload the active window (or windowId, which also selects it) and wait, within readyTimeoutMs (default 5000), for the new page to render, like electron_launch; then optionally for waitForSelector to be visible, following redirects within the same budget. Use it instead of location.reload() in eval. ignoreCache does a hard reload. Refs from before the reload are gone. Returns: { ok, session_id, renderer_ready, url }. Errors: WAIT_TIMEOUT (waitForSelector not visible in time; details.navigating when a redirect was still loading; retryable), REF_NOT_FOUND (no such window), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT (invalid selector).

- Operation: `command` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ignoreCache` | boolean | no | Bypass the HTTP cache (hard reload). |
| `waitForSelector` | string | no | Once the page is ready, wait for this selector to be visible. |
| `readyTimeoutMs` | integer | no | Budget in ms for the new page and waitForSelector. Default 5000. |
| `windowId` | string | no | Window to reload and select. Default: active. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_scroll`

**Scroll the page or an element into view**

Scroll an element (ref/selector) into view, OR dispatch a wheel delta (dx/dy); provide one mode. Options: timeoutMs. Returns: { ok, session_id, target } (into-view) or { ok, session_id, dx, dy } (wheel). Errors: SELECTOR_NO_MATCH / REF_NOT_FOUND (similar_refs), NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `dx` | number | no | Horizontal wheel delta in CSS px (mutually exclusive with ref/selector). |
| `dy` | number | no | Vertical wheel delta in CSS px (mutually exclusive with ref/selector). |
| `timeoutMs` | integer | no | Actionability budget in ms (default 5000, clamped to 30000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_select_option`

**Select option(s) in a dropdown**

Select option(s) by value in the <select> identified by ref or selector. Options: force, timeoutMs. Returns: { ok, session_id, target, selected } (selected = the values actually chosen). Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (carries similar_refs), ELEMENT_NOT_VISIBLE (retryable), ELEMENT_DISABLED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Profiles: `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `values` | string[] | yes | Option values to select. |
| `force` | boolean | no | Bypass actionability checks (visibility/enabled/stable). Default false. |
| `timeoutMs` | integer | no | Actionability budget in ms (default 5000, clamped to 30000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_set_files`

**Set files on a file input**

Set the files of the <input type=file> identified by ref or selector. Paths must be ABSOLUTE and exist on the host running the server (max 20 files, 52428800 bytes each). Options: timeoutMs. Returns: { ok, session_id, target, files }. Errors: ABSOLUTE_PATH_REQUIRED (relative path; not retryable), FILE_NOT_FOUND (missing path), BAD_ARGUMENT (too many/large files, or ref+selector both), SELECTOR_NO_MATCH / REF_NOT_FOUND (carries similar_refs), NOT_RUNNING, HOST_PERMISSION_DENIED.

- Operation: `command` · Profiles: `testing`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `paths` | string[] | yes | Absolute file paths to attach. |
| `timeoutMs` | integer | no | Actionability budget in ms (default 5000, clamped to 30000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_set_window_size`

**Set a window’s size**

Resize the active window (or windowId) to width x height, of the whole window or, with area "content", of its web content, without eval. Waits for the size to settle and reports what the window really got: an app minimum/maximum size or the screen can clamp it. A maximized or fullscreen window is restored first. Returns: { ok, session_id, window_id, requested, actual, clamped, clamped_by?, window, content, min_size, max_size, restored_from?, method }; clamped_by is minimum_size, maximum_size or window_system; min_size/max_size are null when unset or unknown. CDP attach resizes from the page: it cannot read the limits, and content is the page viewport in CSS pixels (scaled by page zoom). Errors: REF_NOT_FOUND (no such window), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Profiles: `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `width` | integer | yes | Width in device-independent pixels. |
| `height` | integer | yes | Height in device-independent pixels. |
| `area` | string | no | Size the whole window (default) or only its web content area. |
| `windowId` | string | no | Window to resize (from electron_windows_list). Default: active. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_stop`

**Stop Electron app**

Stop a session and release it. Defaults to graceful close, escalating to SIGKILL after timeoutMs (default 10s, reported as escalated: true). Pass force: true for immediate SIGKILL. Returns: { ok, session_id, stopped: true, escalated, forced }. Errors: NOT_RUNNING (no such session; not retryable), BAD_ARGUMENT (multiple sessions or force+timeoutMs).

- Operation: `command` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |
| `force` | boolean | no | Immediate SIGKILL without graceful close. Default false. |
| `timeoutMs` | integer | no | Graceful-close budget in ms before SIGKILL escalation (default 10000). Invalid with force: true. |

### `electron_switch_surface`

**Switch active renderer surface**

Select a live renderer surface by the opaque id returned by electron_surfaces_list. Following snapshot, find, renderer reads/eval, waits, expectations, and interactions target that surface; a ref from a different surface is rejected rather than reused. Returns: { ok, session_id, active, active_surface_id }. Errors: SURFACE_NOT_FOUND (the id was never observed in this session), SURFACE_CLOSED (it detached or closed), SURFACE_UNSUPPORTED (the live surface cannot be driven), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Profiles: `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `surfaceId` | string | yes | Opaque id returned by electron_surfaces_list. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_switch_window`

**Switch active Electron window**

Select the active window by precedence windowId > windowTitle > windowIndex > default. Changes Stagewright's renderer target without promising native OS foreground focus. Returns: { ok, session_id, active, active_window_id }. Errors: REF_NOT_FOUND (no match; not retryable), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `windowId` | string | no | Transport window id (highest precedence). |
| `windowTitle` | string | no | Exact window title (second precedence). |
| `windowIndex` | integer | no | 0-based window index (third precedence). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_type`

**Type text into an input**

Set the value of an input/textarea (ref or selector; pass text: "" to clear). For code editors (Monaco/CodeMirror), use electron_type_into_editor (--tool-profile testing|full). Options: force, timeoutMs. Returns: { ok, session_id, target, effect_verified? }. effect_verified: false = the page clock is held, so the text may not show yet; do not retype, advance it and read. Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (similar_refs), ELEMENT_NOT_VISIBLE (retryable), ELEMENT_DISABLED, TYPE_NO_EFFECT, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `text` | string | yes | Text to set as the element value; pass "" to clear. |
| `force` | boolean | no | Bypass actionability checks (visibility/enabled/stable). Default false. |
| `timeoutMs` | integer | no | Actionability budget in ms (default 5000, clamped to 30000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_type_into_editor`

**Type into a code editor**

Click a code editor content area (ref/selector, e.g. ".monaco-editor .view-lines") and type real keystrokes into the focused editor (Monaco/EditContext, CodeMirror, contenteditable). Pass replace: true to select-all before typing (or clear when text is ""). Caveat: real keystrokes trigger editor auto-pairing of quotes/brackets, so type pairing-safe fragments or pass replace: true with full text. Returns: { ok, session_id, target, typed, replaced, effect_verified? }. effect_verified: false = the page clock is held, so the text may not show yet; do not retype, advance it and read. Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (similar_refs), ELEMENT_NOT_VISIBLE (retryable), TYPE_NO_EFFECT, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `command` · Profiles: `testing`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `text` | string | yes | The text to type into the focused editor. |
| `replace` | boolean | no | Select all before typing, replacing the editor contents instead of appending. |
| `timeoutMs` | integer | no | Actionability budget in ms (default 5000, clamped to 30000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

## Dialog tools

### `electron_dialog_handler`

**Handle native dialogs**

Arm the auto-responder for native JS dialogs (alert/confirm/prompt/beforeunload; default dismiss) and/or read observed dialogs. Pass action/perType/promptText/oneShot to arm; omit them to inspect. Read filters: type, since, limit (default 50, max 200), clear. Returns: { ok, session_id, policy, entries, count, overflowed }. Errors: NOT_RUNNING, BAD_ARGUMENT (promptText without accepting prompt, or oneShot without a policy).

- Operation: `dialog` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string | no | Default response for every dialog. Omit (with no perType) for an inspect-only call. |
| `perType` | object | no | Per-kind response overrides; a kind not listed falls back to action. |
| `promptText` | string | no | Text submitted to prompt() dialogs when they are accepted. |
| `oneShot` | boolean | no | Apply the policy to exactly the next dialog, then revert to dismiss. |
| `type` | union | no | Dialog kind(s) to include when reading, e.g. "confirm" or ["confirm","prompt"]. |
| `since` | integer | no | Only events with timestamp >= this (epoch ms). |
| `limit` | integer | no | Max events to return (default 50, max 200); keeps the most recent. |
| `clear` | boolean | no | Flush the entire dialog buffer after reading (not just the returned subset). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

## Eval tools

### `electron_eval_main`

**Evaluate JS in the main process**

Evaluate JavaScript in the main process and return the returned/awaited value; the code receives a JSON `arg`. After a `main`-entry launch or an inject it also gets the electron module as `electronApp` (`arguments[0]`); `require`/`import()` are blocked; CDP sessions (attach, packaged launch) have no main eval. Only available when the eval policy permits the main target (start the server with --allow-eval, or --allow-eval=main); otherwise this tool is not registered. The code passes a keyword blocklist and a structural (AST) check before running, and large or non-JSON results are serialised/truncated. Returns: { ok, session_id, result, truncated?, result_serialized?, result_chars? }. Errors: EVAL_BLOCKED_KEYWORD / EVAL_BLOCKED_CONSTRUCT (blocked keyword or construct; not retryable), EVAL_SYNTAX_ERROR, EVAL_RUNTIME_ERROR, EVAL_TIMEOUT (retryable), TRANSPORT_UNSUPPORTED (transport cannot eval here), NOT_RUNNING, BAD_ARGUMENT (multiple sessions).

- Operation: `eval` · Requires `--allow-eval=main` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `code` | string | yes | JavaScript to evaluate in the main process. Receives the JSON `arg`. |
| `arg` | any | no | JSON value passed to the code as `arg`. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_eval_renderer`

**Evaluate JS in the focused renderer**

Evaluate JavaScript in the focused renderer and return the returned/awaited value; the code receives a JSON `arg`. Only available when the eval policy permits the renderer target (start the server with --allow-eval, or --allow-eval=renderer); otherwise this tool is not registered. The code passes a keyword blocklist and a structural (AST) check before running, and large or non-JSON results are serialised/truncated. Returns: { ok, session_id, result, truncated?, result_serialized?, result_chars? }. Errors: EVAL_BLOCKED_KEYWORD / EVAL_BLOCKED_CONSTRUCT (blocked keyword or construct; not retryable), EVAL_SYNTAX_ERROR, EVAL_RUNTIME_ERROR, EVAL_TIMEOUT (retryable), RENDERER_NAVIGATED (page reloaded mid-call; retryable), TRANSPORT_UNSUPPORTED (transport cannot eval here), NOT_RUNNING, BAD_ARGUMENT (multiple sessions).

- Operation: `eval` · Requires `--allow-eval=renderer` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `code` | string | yes | JavaScript to evaluate in the focused renderer. Receives the JSON `arg`. |
| `arg` | any | no | JSON value passed to the code as `arg`. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

## Logs tools

### `electron_console_logs`

**Read console logs**

Read captured renderer console entries (newest last). Filters: type, match (regex), since (epoch ms), limit (default 200, max 1000). Returns: { ok, session_id, entries: [{ type, text, timestamp, windowId?, location? }], count, overflowed }. Errors: NOT_RUNNING, BAD_ARGUMENT.

- Operation: `logs` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | union | no | Console level(s) to include, e.g. "error" or ["warning", "error"]. |
| `match` | string | no | Regular expression the entry text must match. |
| `since` | integer | no | Only entries with timestamp >= this (epoch ms). |
| `limit` | integer | no | Max entries to return (default 200, max 1000); keeps the most recent. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

## Query tools

### `electron_discover_running`

**Discover running Electron apps**

Scan the conventional CDP debug ports (9222-9225 by default) for already-running, debuggable Electron apps on loopback only. No session required. Returns: { ok, targets, count, scanned } where each target is { targetId, port, appName, pid } and scanned reports { host, ports, elapsed_ms } so an empty result is unambiguous. Errors: BAD_ARGUMENT (non-loopback host, invalid port list, or timeout outside bounds), HOST_PERMISSION_DENIED. A failed probe is simply "no target on that port".

- Operation: `query` · Profiles: `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ports` | integer[] | no | Ports to scan. Defaults to 9222-9225. Max 64. |
| `host` | string | no | Loopback host to scan. Defaults to 127.0.0.1. |
| `timeoutMs` | integer | no | Per-port timeout in ms. Defaults to 300. Max 5000. |

### `electron_doctor`

**Diagnose Electron Stagewright environment**

Run non-mutating preflight checks without starting an Electron session: Node version, Playwright, Electron, Linux display, configured app root and screenshot directory, eval policy, and project Electron runtime alignment. Returns: { ok, doctor_ok, checks, runtime }, where runtime includes server and, with --app-root, target Electron/Node/V8/ABI facts plus a bounded native-addon inventory. Inspect failed checks and warnings before electron_launch. Errors: none.

- Operation: `query` · Profiles: `debug`, `full`

_No parameters._

### `electron_elements_list`

**List elements matching a selector**

Return every element matching a CSS selector as { ref, role, name, bbox }, capped at `limit` (default 50, max 200). When more matched than returned,  `truncated` is the number dropped and `count` is the true total. Returns: { ok, session_id, matches, count, truncated }. Errors: TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT (invalid selector, limit, or multiple sessions).

- Operation: `query` · Profiles: `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `selector` | string | yes | CSS selector to match (e.g. "button", "[role=tab]"). |
| `limit` | integer | no | Max matches to return (default 50, max 200). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_exists`

**Check whether an element exists**

Return whether the element identified by ref or selector is present in the DOM. A no-match is a normal result (exists: false), NOT an error — so an agent can poll for appearance/disappearance. Returns: { ok, session_id, exists }. Errors: TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT (invalid selector or ref+selector both/neither).

- Operation: `query` · Profiles: `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_expect_count`

**Expect a match count**

Assert element match count satisfies equals/min/max, polling until timeoutMs. Target by CSS selector (+ optional visible filter) OR accessibility filters (role, name_contains, name_exact, visible, enabled, interactive). Returns: { ok, session_id, matched, actual }. Errors: EXPECTATION_FAILED (expected + actual; retryable), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Profiles: `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `selector` | string | no | CSS selector to count. Omit to count by role/name. |
| `role` | string | no | Accessibility role to match (role mode). |
| `name_contains` | string | no | Substring the accessible name must contain (role mode). |
| `name_exact` | string | no | Exact accessible name to match (role mode). |
| `visible` | boolean | no | Count only visible (or hidden) matches. |
| `enabled` | boolean | no | Restrict to enabled (or disabled) matches (role mode). |
| `interactive` | boolean | no | Restrict to interactive matches (role mode). |
| `equals` | integer | no | The match count must equal this. |
| `min` | integer | no | The match count must be >= this. |
| `max` | integer | no | The match count must be <= this. |
| `timeoutMs` | integer | no | Max poll time in ms before EXPECTATION_FAILED (default 5000, clamped to 60000). 0 = check once. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_expect_state`

**Expect an element state**

Assert ref or selector atomically matches all given state flags (e.g. { visible: true, enabled: true }), polling until timeoutMs. Returns: { ok, session_id, matched, state }. Errors: EXPECTATION_FAILED (expected + actual; retryable), REF_NOT_FOUND (similar_refs), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Profiles: `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `state` | object | yes | Element state flags to match (provide at least one of visible, enabled, disabled, checked, selected, expanded, pressed, focused, readonly, required, invalid, busy). |
| `timeoutMs` | integer | no | Max poll time in ms before EXPECTATION_FAILED (default 5000, clamped to 60000). 0 = check once. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_expect_text`

**Expect element text or attribute**

Assert an element text (or named `attribute`) matches a predicate, polling until timeoutMs (0 = one-shot). Provide exactly one of: equals, contains, regex, not_equals, not_contains; optional flags (i/m/s/u) for regex. Returns: { ok, session_id, matched, actual }. Errors: EXPECTATION_FAILED (expected + actual; retryable), SELECTOR_NO_MATCH (missing target on timeoutMs: 0; similar_refs), REF_NOT_FOUND (stale ref; similar_refs), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Profiles: `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `attribute` | string | no | HTML/ARIA attribute name via getAttribute() (e.g. "aria-label"). Omit for displayed text; use expect_value/expect_state for live form state. |
| `equals` | string | no | The text must equal this exactly. |
| `contains` | string | no | The text must contain this substring. |
| `regex` | string | no | The text must match this JavaScript regular expression. |
| `not_equals` | string | no | The text must NOT equal this. |
| `not_contains` | string | no | The text must NOT contain this substring. |
| `flags` | string | no | Optional regex flags (any of i, m, s, u) applied to the regex predicate; g and y are rejected as stateful. Only valid alongside a regex predicate. |
| `timeoutMs` | integer | no | Max poll time in ms before EXPECTATION_FAILED (default 5000, clamped to 60000). 0 = check once. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_expect_url`

**Expect the window URL**

Assert the active window's URL (location.href) satisfies contains or regex, polling until timeoutMs. Optional flags (i/m/s/u) apply to regex; g and y are rejected as stateful. Returns: { ok, session_id, matched, actual }. Errors: EXPECTATION_FAILED (expected + actual; retryable), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Profiles: `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `contains` | string | no | The URL must contain this substring. |
| `regex` | string | no | The URL must match this JavaScript regular expression. |
| `flags` | string | no | Optional regex flags (any of i, m, s, u) applied to the regex predicate; g and y are rejected as stateful. Only valid alongside a regex predicate. |
| `timeoutMs` | integer | no | Max poll time in ms before EXPECTATION_FAILED (default 5000, clamped to 60000). 0 = check once. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_expect_value`

**Expect form control value**

Assert a form control .value matches a predicate, polling until timeoutMs (0 = one-shot). Provide exactly one of: equals, contains, regex, not_equals, not_contains; optional flags (i/m/s/u) for regex. Returns: { ok, session_id, matched, actual }. Errors: EXPECTATION_FAILED (expected + actual; retryable), SELECTOR_NO_MATCH (missing target on timeoutMs: 0; similar_refs), REF_NOT_FOUND (stale ref; similar_refs), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Profiles: `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `equals` | string | no | The text must equal this exactly. |
| `contains` | string | no | The text must contain this substring. |
| `regex` | string | no | The text must match this JavaScript regular expression. |
| `not_equals` | string | no | The text must NOT equal this. |
| `not_contains` | string | no | The text must NOT contain this substring. |
| `flags` | string | no | Optional regex flags (any of i, m, s, u) applied to the regex predicate; g and y are rejected as stateful. Only valid alongside a regex predicate. |
| `timeoutMs` | integer | no | Max poll time in ms before EXPECTATION_FAILED (default 5000, clamped to 60000). 0 = check once. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_find`

**Find elements by role and name**

Find elements by accessibility role, name_contains/name_exact, visible, enabled, or interactive (no CSS selectors); optional limit caps results while count reports the full total. Returns: { ok, surface_id, matches: [{ ref, role, name, bbox }], count, truncated, renderer_reloaded, url_changed, previous_url?, url? } (plus diagnostic hints on zero matches). Errors: NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |
| `role` | string | no | Accessibility role to match exactly (e.g. "button"). |
| `name_contains` | string | no | Substring the accessible name must contain. |
| `name_exact` | string | no | Exact accessible name to match. |
| `visible` | boolean | no | Restrict to visible (or hidden) elements. |
| `enabled` | boolean | no | Restrict to enabled (or disabled) elements. |
| `interactive` | boolean | no | Restrict to interactive (or non-interactive) elements. |
| `limit` | integer | no | Cap the matches returned (in document order); count still reports the true total so a truncation is detectable. Unset returns every match. |

### `electron_focused_element`

**Get the focused element**

Return the element that currently has focus as { ref, role, name }, or focused: null when nothing (or only the body) is focused. Useful after a Tab press or to confirm focus moved. Returns: { ok, session_id, focused }. Errors: TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT (multiple sessions).

- Operation: `query` · Profiles: `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_get_attribute`

**Get an element attribute**

Return the value of attribute `name` on the element identified by ref or selector (null when the attribute is absent — that is not an error). Returns: { ok, session_id, value }. Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (carries similar_refs), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Profiles: `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `name` | string | yes | Attribute name, e.g. "href" or "aria-label". |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_get_bbox`

**Get an element’s bounding box**

Return the bounding box (CSS pixels) of the element identified by ref or selector. Returns: { ok, session_id, bbox: { x, y, w, h } }. Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (carries similar_refs), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Profiles: `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_get_computed_style`

**Get computed CSS properties**

Return the computed value of each requested CSS property (kebab-case, e.g. "background-color") for the element identified by ref or selector (max 50 properties). Only the requested properties are returned, never the full declaration. Returns: { ok, session_id, style: { <prop>: <value> } }. Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (carries similar_refs), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Profiles: `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `properties` | string[] | yes | CSS properties to read, kebab-case (e.g. ["display", "background-color"]). Max 50. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_get_state`

**Get an element’s full state**

Return the full state envelope of the element identified by ref or selector: { visible, enabled, disabled, checked, selected, expanded, pressed, focused, readonly, required, invalid, busy } plus its role and name. One call answers "is this clickable / checked / focused". Returns: { ok, session_id, ref, role, name, state }. Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (carries similar_refs), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT (invalid selector or ref+selector both/neither).

- Operation: `query` · Profiles: `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_get_text`

**Get an element’s text**

Return the text of the element identified by ref or selector: its trimmed textContent, or — when that is empty — the accessible label that electron_find matches on (aria-labelledby/aria-label, native labels, alt, title, placeholder), so a find-by-name then get_text chain works on labelled controls. Returns: { ok, session_id, text }. Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (no such element; carries similar_refs), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT (invalid selector or ref+selector both/neither).

- Operation: `query` · Profiles: `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_get_value`

**Get a form control’s value**

Return the .value of the input/textarea/select identified by ref or selector (null if the element has no value). Returns: { ok, session_id, value }. Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (carries similar_refs), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Profiles: `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_info`

**Electron app info**

Report runtime versions (electron/node/chrome/v8), app paths, packaged flag, macOS code-signature status, active transport, and capabilities (versions/app are null on CDP without main eval). Returns: { ok, session_id, transport, versions, app, signature, capabilities }. Errors: NOT_RUNNING (not retryable), BAD_ARGUMENT (multiple sessions live — pass sessionId).

- Operation: `query` · Profiles: `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_snapshot`

**Snapshot renderer accessibility tree**

Capture the active renderer accessibility tree with stable DOM refs (`data-sw-ref`). Use format: "text" for compact one-line entries (5-10x fewer tokens), since: "last" for deltas (with optional diffFormat and budgetTokens), interactiveOnly to drop landmarks, root to scope, and maxEntries to cap. renderer_reloaded marks a new document (refs reset); url_changed marks any URL change (refs stay valid on SPA routes). Returns: { ok, surface_id, kind: "full" | "diff", snapshot?, diff?, snapshot_text?, diff_text?, diff_format?, renderer_reloaded, url_changed, previous_url?, url?, truncated }. Errors: NOT_RUNNING, BAD_ARGUMENT, REF_NOT_FOUND / SELECTOR_NO_MATCH (root missing).

- Operation: `query` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |
| `since` | string | no | Return only the delta since the previous snapshot for this session. |
| `interactiveOnly` | boolean | no | Return only interactive elements (drops landmarks) to save tokens. |
| `root` | object | no | Return only this element subtree (one of ref/selector; refs exist only on interactive elements, so use selector for dialogs/panels). Diffs scope too; refs stay global. |
| `maxEntries` | integer | no | Cap the number of entries returned. Defaults to 2000. |
| `format` | string | no | Payload encoding. 'json' (default) returns the structured snapshot/diff objects. 'text' returns a compact one-line-per-entry rendering (5-10x fewer tokens): ref, role, quoted name, non-empty value/placeholder, and only NON-default state flags; ~ prefixes recently-changed entries, [-] marks non-targetable landmarks. |
| `diffFormat` | string | no | Encoding for since:'last' diffs. 'compact' (default) carries only the changed fields per entry; 'full' carries complete prev/curr entries. Ignored when format:'text'. |
| `budgetTokens` | integer | no | Server-side token cap for a since:'last' diff payload: the char/4 estimate of the added/removed/changed arrays (ref_map and _meta are not counted). Lowest-value entries (non-interactive removed/changed first) are dropped until the estimate fits; _meta.truncated_entries reports how many were omitted. |

### `electron_status`

**Electron Stagewright status**

Return compact server orientation: version, started_at, uptime_ms, tool_profile, eval_policy, registered_tools_count, last_error (server-level failure breadcrumb), active_sessions, and per-session transport/readiness/surface/last_error/dialog policy. Never returns arguments, paths, logs, stack traces, dialog entries, or prompt text. Returns: { ok, server: { version, started_at, uptime_ms, tool_profile?, eval_policy?, registered_tools_count?, last_error? }, active_sessions, sessions }. Errors: none.

- Operation: `query` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

_No parameters._

### `electron_wait`

**Wait a fixed duration**

Pause for ms milliseconds (clamped to 60000). Prefer electron_wait_for_state or electron_wait_for_selector — a fixed wait is slower and more brittle than waiting on a condition. Returns: { ok, session_id, waited_ms }. Errors: NOT_RUNNING (no session), BAD_ARGUMENT (multiple sessions).

- Operation: `query` · Profiles: `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ms` | integer | yes | Milliseconds to wait (clamped to the max). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_wait_for_event`

**Wait for a DOM event**

Wait until a named DOM event (e.g. "transitionend", "load", a custom event) fires on the element identified by ref or selector — or on document when neither is given. Returns: { ok, session_id, fired, event }. Errors: WAIT_TIMEOUT (event did not fire within timeoutMs; retryable), SELECTOR_NO_MATCH (target element not present), REF_NOT_FOUND (stale ref; carries similar_refs), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT (invalid selector, or ref+selector both).

- Operation: `query` · Profiles: `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `eventName` | string | yes | DOM event name to wait for, e.g. "transitionend". |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `timeoutMs` | integer | no | Max wait in ms (default 5000, clamped to 60000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_wait_for_selector`

**Wait for a selector state**

Wait until ref or selector reaches state: attached, visible (default), hidden, or detached. Use state: 'attached' for offscreen/aria-hidden editor inputs. Returns: { ok, session_id, matched, state }. Errors: WAIT_TIMEOUT (retryable), REF_NOT_FOUND (similar_refs), RENDERER_NAVIGATED, TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `state` | string | no | Target state to wait for. Default visible. |
| `timeoutMs` | integer | no | Max wait in ms (default 5000, clamped to 60000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_wait_for_state`

**Wait for an element state**

Wait until ref or selector atomically matches all given state flags (visible, enabled, disabled, checked, selected, expanded, pressed, focused, readonly, required, invalid, busy). Returns: { ok, session_id, matched, state }. Errors: WAIT_TIMEOUT (last_state; retryable), REF_NOT_FOUND (similar_refs), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.

- Operation: `query` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `state` | object | yes | Element state flags to match (provide at least one of visible, enabled, disabled, checked, selected, expanded, pressed, focused, readonly, required, invalid, busy). |
| `timeoutMs` | integer | no | Max wait in ms (default 5000, clamped to 60000). |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

## Screenshot tools

### `electron_screenshot`

**Capture a screenshot**

Capture a window or element (ref/selector) screenshot to disk (bytes are not returned inline). Window targeting: windowId > windowTitle > windowIndex (default active), with optional fullPage or clip. Output: absolute path, absolute dir, server --screenshot-dir, or OS temp dir; supports format (png|jpeg), quality, settleMs, and waitForFrame (default true). May attach portable artifact + MCP resource_link. Returns: { ok, session_id, path, bytes, format, width?, height?, content_sha256, same_as_previous, overwrote, frame_waited }. Errors: ABSOLUTE_PATH_REQUIRED, REF_NOT_FOUND, SELECTOR_NO_MATCH, SURFACE_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT, RENDERER_NAVIGATED, HOST_PERMISSION_DENIED.

- Operation: `screenshot` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `ref` | integer | no | Element ref from a snapshot (resolves to [data-sw-ref="N"]). Provide ref OR selector. |
| `selector` | string | no | CSS selector. Provide ref OR selector, not both. |
| `fullPage` | boolean | no | Capture the full scrollable page (window capture only). |
| `clip` | object | no | Explicit capture rectangle in CSS pixels (window capture only). |
| `format` | string | no | Image format. Default png. |
| `quality` | integer | no | JPEG quality 0-100 (jpeg only). |
| `path` | string | no | Absolute output file path. Takes precedence over dir / the server default. |
| `dir` | string | no | Absolute output DIRECTORY; the filename is generated. Use this (or the server --screenshot-dir default) for a stable, per-session artifact location instead of the OS temp dir. Mutually exclusive with path. |
| `windowId` | string | no | Target window transport id (highest precedence). |
| `windowTitle` | string | no | Target window by exact title. |
| `windowIndex` | integer | no | Target window by 0-based index. |
| `waitForFrame` | boolean | no | Wait for the active window to paint a new frame before capturing. |
| `settleMs` | integer | no | Extra wait in ms before capturing, e.g. for animations. |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

## Window_info tools

### `electron_surfaces_list`

**List Electron renderer surfaces**

List the session renderer surfaces in parent-first order: BrowserWindow roots, WebContentsViews, webview guests, and iframe children. Each opaque id is stable only while its surface stays live; select it with electron_switch_surface before snapshot/find/renderer interactions. Returns: { ok, session_id, surfaces, active_surface_id, count }. Existing window tools remain compatible for window-only flows. Errors: TRANSPORT_UNSUPPORTED (surface targeting is unavailable on this transport; not retryable), NOT_RUNNING, BAD_ARGUMENT (multiple sessions).

- Operation: `window_info` · Profiles: `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |

### `electron_windows_list`

**List Electron windows**

List the app windows with their id, index, title, url, and visibility. Pass sessionId to target a specific session. Returns: { ok, session_id, windows, active_window_id, count }. Errors: NOT_RUNNING (no such session; not retryable), BAD_ARGUMENT (multiple sessions — pass sessionId).

- Operation: `window_info` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | string | no | Target session id. Omit when a single session is running. |
