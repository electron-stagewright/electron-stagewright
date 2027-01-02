# @electron-stagewright/plugin-native-ui

Read, assert, **invoke**, **capture**, and **inspect** an Electron app's **native chrome** — the
application menu (the macOS menu bar / app menu), the notifications it shows, and system-tray state —
under agent-driven testing (ADR-019, built on the ADR-004 plugin contract). Ask "is the _Save_ item
enabled?", "did _Dark Mode_ get checked under _View_?", then **trigger** the action ("click File → Save"),
**assert the app notified the user** ("a _Saved_ notification appeared"), and **read the tray tooltip /
menu** — state, actions, and events that live in the Electron **main process**, outside the DOM the agent
already reads — all **without running agent-supplied JavaScript**.

Like the network, clock, and storage plugins, the tools ride a dedicated **transport seam** (a fixed
main-process serializer/walker over `Menu.getApplicationMenu()`, a fixed `Notification.prototype.show`
hook, and the opt-in launch-time `Tray` hook from ADR-020), not eval — so they do **not** require
`--allow-eval`. They run on the default **Playwright** launch transport (the only transport with real
Electron main-process access); the CDP attach and injector transports return `native.UNSUPPORTED`.

The application menu is cross-platform (Electron's `Menu` API); the **macOS menu bar** is its most
prominent surface. Tray event capture is the deferred follow-up.

## Load it

```sh
node packages/core/dist/cli.js --plugin @electron-stagewright/plugin-native-ui
```

Programmatically:

```js
import { createServer } from '@electron-stagewright/core'
import nativeUiPlugin from '@electron-stagewright/plugin-native-ui'

const server = await createServer({ plugins: [nativeUiPlugin] })
```

No configuration.

## Tools

The loader namespaces each tool under the plugin name `native`:

- **`native_menu`** `{ action?, path?, sessionId? }` — inspect or invoke the application menu:
  - `action: "list"` (default) — return the full application menu tree (`{ menu }`, `menu: null` if unset).
  - `action: "item"` — resolve one item by `path` (non-empty array of labels or roles, e.g. `["View","Dark Mode"]` or `["Help","quit"]`). Returns `{ found, item? }`.
  - `action: "invoke"` — trigger the app's own menu handler for `path`. Returns `{ invoked, label?, role?, reason? }` (`not_found`, `disabled`, `role`, `submenu`, `separator`, `no_handler`).
- **`native_notifications`** `{ action?, titleContains?, sessionId? }` — capture OS notifications shown by the app (`new Notification(...).show()`):
  - `action: "start"` — arm capture, optionally filtered by `titleContains`. Returns `{ capturing }`.
  - `action: "list"` (default) — return captured notifications oldest first (`{ count, notifications }`, tagged `beforeArm: true` for startup notifications on `instrumentNative` sessions).
  - `action: "stop"` — disarm and return captured notifications (`{ count, notifications }`).
- **`native_tray`** `{ action?, id?, event?, sessionId? }` — inspect or invoke system-tray icons (requires `electron_launch { main, instrumentNative: true }`; `native.NOT_INSTRUMENTED` otherwise):
  - `action: "list"` (default) — return all trays (`{ count, trays }` with `id`, `toolTip`, `title`, `hasImage`, `menu`).
  - `action: "invoke"` — emit `event` (`click`, `right-click`, `double-click`, `mouse-up`, `mouse-down`, `mouse-enter`, `mouse-leave`, `balloon-click`) on tray `id`. Returns `{ emitted, id?, event?, tray?, reason? }`.
- **`native_file_dialog`** `{ action, responses?, append?, sessionId? }` — queue deterministic answers for `dialog.showOpenDialog` / `showSaveDialog` (async and sync):
  - `action: "arm"` — queue FIFO `responses` (`{ kind: "open", paths }`, `{ kind: "save", path }`, or `{ kind: "cancel" }`; optional `append: true`). Paths must be absolute (`ABSOLUTE_PATH_REQUIRED` otherwise). Returns `{ armed, pending, hooked }`.
  - `action: "events"` — return dialogs shown since arming (`{ armed, pending, count, events }`).
  - `action: "disarm"` — restore real OS pickers, drop queued answers, and return events (`{ armed, pending, count, events }`).

```json
native_file_dialog { "action": "arm", "responses": [{ "kind": "open", "paths": ["/data/dump.sql"] }, { "kind": "save", "path": "/tmp/export.csv" }] }
electron_click { "selector": "#import" }
native_file_dialog { "action": "events" }
```

Error codes: `native.UNSUPPORTED` (the transport cannot access the native UI), `native.ALREADY_CAPTURING`
(a capture is already armed), `native.NOT_CAPTURING` (list/stop before arming), `native.NOT_INSTRUMENTED`
(`native_tray` without `instrumentNative`). Invalid arguments are core `BAD_ARGUMENT`. A relative
dialog answer path is core `ABSOLUTE_PATH_REQUIRED`, like `electron_set_files`.

## Security

Reading the application menu is **observation** of app chrome — not a secret surface: menu labels are no
more sensitive than the DOM text the agent already reads via a snapshot. The read runs a **fixed
serializer** in the main process (not agent-supplied JavaScript); the serializer touches only the data
fields, so the menu items' `click` handlers and Electron-internal refs are never read and the payload is
plain JSON.

Invoking a menu item (`native_menu` with `action: "invoke"`) **modifies** app behaviour — it fires the app's own menu
handler, the native-UI analog of `electron_click` firing a DOM handler. The agent supplies a path (data),
not code, so it is still **not** `--allow-eval` gated; it is bounded by the `canAccessNativeUI` capability
and the operator's choice to load the plugin. A disabled item is refused, and a built-in role item cannot
be invoked directly — press its accelerator with `electron_key` (`target: "window"`) instead (on macOS,
matched menu shortcuts dispatch directly via Electron's menu/responder/lifecycle APIs and bypass
`before-input-event` interception; on Linux and Windows, `target: "window"` focuses the target window and
`webContents` before dispatching `sendInputEvent`).

Notification capture **observes** the notifications the app shows by patching `Notification.prototype.show`
in the main process and recording only the data fields (title/body/subtitle/silent/urgency — never
handlers or refs). Although the fixed hook is installed via `evaluate`, the agent supplies only
start/list/stop (no executable input), so it is **not** `--allow-eval` gated — an observe surface bounded by
the capability and the operator-loaded plugin, no more sensitive than the notification text the user sees.

Tray read **observes** system-tray state by using launch-time native instrumentation (`electron_launch
{ main, instrumentNative: true }`) to install a fixed `Tray` hook before the app main runs. The agent
supplies only the opt-in flag, not code; the read returns tooltip/title, `hasImage`, and serialised context
menu state, never icon pixels.

Invoking a tray event (`native_tray` with `action: "invoke"`) **modifies** app behaviour — it fires the app's own tray
handler on the live `Tray`, the tray analog of `native_menu` invoke. The agent supplies a tray id + an
event name (data), not code, so it is still **not** `--allow-eval` gated; it is bounded by the
`canAccessNativeUI` capability, the `instrumentNative` launch opt-in, and the operator's choice to load the
plugin. A tray with no listener for the event is refused, not faked.

Answering a file dialog (`native_file_dialog` with `action: "arm"`) **modifies** app behaviour the way `electron_set_files`
does for a file input: the app reads or writes the paths the agent queued. The agent supplies answers
(data), never code, and the hook is fixed transport-owned source that passes calls through to the real
dialog until armed, so it is **not** `--allow-eval` gated. Arming is an ordinary tool call, so a trace
records what was queued; end the flow with `native_file_dialog` (`action: "events"` or `"disarm"`) so the answers given
are in the trace too.

## Scope and limitations

- **Application menu (read + invoke), notification capture, and tray (read + invoke).** This plugin
  reads/invokes the application menu, captures shown notifications (including startup ones under
  `instrumentNative`), and reads + fires tray events. The tray read/invoke and t=0 notification capture need
  `electron_launch { instrumentNative: true }` (a launch-time hook — trays and startup notifications happen
  before any agent could arm).
- **Notification capture is arm-then-observe, plus optional t=0.** Without `instrumentNative`, notifications
  shown before `native_notifications` (`action: "start"`) are not recorded; **with** it, the launch shim installs the same
  hook before the app's main runs, so startup notifications are captured and tagged `beforeArm`. Only
  **shown** notifications (`.show()`) are captured — a constructed-but-unshown notification notified no one.
  The hook patches the shared `Notification.prototype`, so it catches every shown notification regardless of
  how the app referenced the class. Under a `titleContains` filter the buffer records all and filters at
  read, so on a very noisy app a matching startup notification could be evicted past the 1000 cap before the read.
- **File dialogs answer `dialog.show*Dialog`.** Apps that open pickers another way (an `<input
  type="file">` in the page, or a native module) are not covered; use `electron_set_files` for inputs.
- **Playwright launch transport only.** The application menu lives in the Electron main-process Node
  context; only the Playwright transport reaches it (`electronApp.evaluate`). A CDP attach session
  exposes renderer targets only, with no main-process context, so it returns
  `native.UNSUPPORTED`; the injector stub does too. Requires a transport whose `canAccessNativeUI`
  capability is set.
- **Cross-platform, macOS-leaning.** `Menu.getApplicationMenu()` works on every platform, but the menu
  bar is the macOS-native surface this plugin is named for; Windows/Linux apps that set an application
  menu read back the same way.
