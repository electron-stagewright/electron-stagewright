# @electron-stagewright/plugin-ipc

Capture, invoke, and stub Electron IPC for agent-driven testing. The agent's other tools see the
DOM; this one sees the renderer↔main IPC traffic the DOM hides. The first transport-eval plugin
(ADR-010, built on the ADR-004 plugin contract): it instruments the main process through the session
transport's `evaluate('main', …)` seam, wrapping `ipcMain.handle`, opt-in `ipcMain.on`, and opt-in
`webContents.send` / `sendToFrame` for an explicit channel allowlist.

## Load it

IPC instrumentation runs main-process JavaScript, so the server must permit main eval. Prefer the
least-privilege target flag **`--allow-eval=main`** (bare `--allow-eval` also works, but grants
renderer eval too):

```sh
node packages/core/dist/cli.js --plugin @electron-stagewright/plugin-ipc --allow-eval=main

# Configure (optional): redacted arg fields, captured-event cap:
node packages/core/dist/cli.js --plugin @electron-stagewright/plugin-ipc --allow-eval=main \
  --plugin-config ipc='{"redact":["token"],"maxEvents":5000}'
```

Programmatically:

```js
import { createServer } from '@electron-stagewright/core'
import ipcPlugin from '@electron-stagewright/plugin-ipc'

const server = await createServer({
  plugins: [ipcPlugin],
  allowEval: { main: true, renderer: false },
  pluginConfigs: { ipc: { redact: ['token'] } },
})
```

## Tools

The loader namespaces each tool under the plugin name `ipc`:

- **`ipc_capture_start`** `{ channels, captureSend?, captureSendToRenderer?, sessionId? }` — start
  recording calls to the ipcMain channels in `channels` (an explicit allowlist — only these are
  captured). `captureSend` also records fire-and-forget on/send messages (default: invoke/handle
  only); `captureSendToRenderer` also records main→renderer `webContents.send`/`sendToFrame` pushes
  (needs an open window at start). Returns `{ capturing, channels }`.
- **`ipc_captured`** `{ channel?, sessionId? }` — return the captured calls, optionally filtered to
  one channel. Each event includes `channel`, `type` (`invoke`, `send`, or `send-to-renderer`),
  `args`, `ok`, `ms`, `ts`, optional `error`, and optional `webContentsId` (`webContentsId` is the
  target window for `send-to-renderer`); configured `redact` fields are stripped from `args`.
  Returns `{ count, events }`.
- **`ipc_capture_stop`** `{ sessionId? }` — stop the capture and restore the app's original ipcMain
  handlers/listeners and WebContents send methods. Returns `{ stopped, events }`.
- **`ipc_invoke`** `{ channel, args?, timeoutMs?, sessionId? }` — call a registered `ipcMain.handle`
  channel from the main process (driving the request the renderer would send) and return its result.
  `timeoutMs` bounds a hung handler. Returns `{ channel, result }`.
- **`ipc_stub`** `{ channel, response, sessionId? }` — make a captured channel's handler return
  `response` instead of running the app's handler, for the duration of the capture. The channel must
  be in the active allowlist; cleared when `ipc_capture_stop` restores the originals.
- **`ipc_main_stub`** `{ action?, module?, method?, response?, rejectWith?, once?, sessionId? }` —
  stub an allowlisted Electron main-process API for the session, record every invocation, and
  restore the original descriptor on `action: "clear"` or automatically before `electron_stop`,
  `electron_detach`, or server close (a stopped launched app simply exits with its stubs). Stubs and recorded calls are scoped to the calling session; a
  stub another hook has since wrapped turns inert instead of unwinding that hook. Allowed modules and methods (closed allowlist):
  - `shell`: `openExternal`, `openPath`, `showItemInFolder`, `beep`, `trashItem`
  - `dialog`: `showOpenDialog`, `showOpenDialogSync`, `showSaveDialog`, `showSaveDialogSync`,
    `showMessageBox`, `showMessageBoxSync`, `showErrorBox`
  - `app`: `getPath`, `getVersion`, `getName`, `isPackaged`, `getLocale`
  - `Notification`: `isSupported`, `show`
    `action` defaults to `"set"` (install stub); use `"calls"` to read recorded calls (with `redact`
    keys applied) and `"clear"` to restore matching or all stubs. Pass `rejectWith` to reject (async)
    or throw (sync) instead of returning `response`, and `once: true` to restore after one call.

Error codes: `ipc.EVAL_REQUIRED`, `ipc.MAIN_EVAL_UNSUPPORTED`, `ipc.ALREADY_CAPTURING`,
`ipc.NOT_CAPTURING`, `ipc.CHANNEL_NOT_ALLOWED`, `ipc.INVOKE_FAILED`, `ipc.MAIN_STUB_NOT_ALLOWED`,
`ipc.MAIN_STUB_FAILED`.

## Config

`ipc` plugin config (all optional):

- **`redact`** — argument property names to replace with `"[redacted]"` in captured events.
- **`maxEvents`** — cap on buffered captured events (default 1000); later calls are dropped.
- **`invokeAllow`** — optional allowlist of channels `ipc_invoke` may target. Omit for unrestricted
  invoke (the default); set to `[]` to block all invoke; set to a list to bound it. Independent of
  the capture/stub allowlist.

## Security

Capture, invoke, and stub all execute JavaScript in the app's main process via the transport's eval
seam. They are gated by the main eval opt-in plus channel allowlists:

- **The server's main eval opt-in (`--allow-eval=main`).** Without a policy that permits main eval,
  every instrumentation tool returns `ipc.EVAL_REQUIRED` — the same grant that exposes
  `electron_eval_main`. A bare `--allow-eval` also permits IPC instrumentation, but it grants both
  main and renderer eval; use `--allow-eval=main` when the plugin is the only eval-backed surface
  you need. This applies to capture, invoke, and stub alike.
- **An explicit channel allowlist for capture and stub.** `ipc_capture_start` requires at least one
  channel; only those channels are wrapped, recorded, or stubbable. There is no "capture
  everything".
- **An optional allowlist for invoke.** `ipc_invoke` is unrestricted by default — it names its
  channel per call (the agent's explicit choice) and is no more powerful than `electron_eval_main`,
  which main eval already permits. For defense-in-depth, set the `invokeAllow` config to bound it:
  when present, `ipc_invoke` refuses any channel outside the list — `undefined` (omitted) means
  unrestricted, `[]` means block all invoke, and a list means only those channels.

This is the same trust model as the eval tools: a first-party, in-process plugin (ADR-004) the
operator chose to load, with per-channel capture/stub allowlists and an optional invoke allowlist.
Captured `args` can include IPC payloads; use `redact` to drop sensitive fields before they reach
the agent.

## Scope and limitations

- **invoke/handle is the primary surface.** Capture wraps `ipcMain.handle` (request-response).
  `captureSend` additionally records `ipcMain.on` (fire-and-forget) messages — both listeners
  registered after capture starts AND those already registered for an allowlisted channel (re-wrapped
  on start, parity with the handle re-wrap). On stop, every wrapped `on` listener is detached and the
  app's original is restored, so capture leaves no recording residue (matching invoke/handle, whose
  originals are fully restored too). Pre-existing `ipcMain.once` listeners are left intact — only
  `on` listeners are re-wrapped — so their one-shot behaviour is never changed, at the cost of not
  capturing them.
- **`captureSendToRenderer` captures the main→renderer direction.** It wraps `webContents.send` (and
  `sendToFrame`) on the shared `WebContents` prototype, so one install covers every current and future
  window; each push on an allowlisted channel is recorded as a `send-to-renderer` event tagged with
  the target `webContentsId`, and the prototype methods are restored on stop. Reaching the prototype
  needs at least one window open at capture start; with none open, this direction is silently skipped.
- **Re-wrapping already-registered handlers is best-effort.** It uses Electron's internal handler
  map; handlers registered AFTER `ipc_capture_start` are always wrapped, and the gated smoke covers
  re-wrapping a handler registered at app startup.
- **`ipc_invoke` drives a registered handler from main** — it needs a handler to exist on the
  channel (otherwise `ipc.INVOKE_FAILED`); it does not synthesise a renderer.
- **One capture per session.** Each running app session captures, reads, stubs, and stops its IPC
  independently and concurrently; starting or stopping one never disturbs another. Pass `sessionId`
  to target a specific app when more than one is running (omitting it with several live sessions
  returns `BAD_ARGUMENT`). The capture registry and config are process-global, like other first-party
  plugins, so run independent server lifecycles in separate Node processes; within one server,
  session-id keying keeps concurrent captures from colliding. Requires a transport with main-process
  eval (Playwright Electron); others return `ipc.MAIN_EVAL_UNSUPPORTED`.
