/**
 * Main-process IPC instrumentation (ADR-010). The plugin drives the Electron main process through
 * the transport's `evaluate('main', body, arg)` — Playwright invokes our body with the electron
 * module namespace as `electronApp` and our payload as `arg`. {@link INSTRUMENT_BODY} is that body:
 * a single self-contained string (no imports, no closures over module scope — same constraint as
 * the snapshot walker) that dispatches on `arg.op` over a persistent `globalThis.__swIpc` state.
 *
 * It wraps `ipcMain.handle`, opt-in `ipcMain.on`, and opt-in `webContents.send` / `sendToFrame` so
 * each call to an ALLOWLISTED channel is recorded; it re-wraps already-registered handlers
 * best-effort via the internal handler map; it can invoke a registered channel from main; and it can
 * stub a channel's response. Stopping restores every original handler and method.
 *
 * Capture/invoke/stub all run arbitrary main-process JS, so the plugin gates them behind the
 * server's eval opt-in and an explicit channel allowlist (see `index.ts` / ADR-010).
 *
 * @module
 */

/**
 * One captured IPC call. `args` is the channel payload — the renderer's `invoke`/`send` arguments for
 * renderer→main events, or the main process's `webContents.send` arguments for `send-to-renderer`.
 */
export interface IpcEvent {
  /** The IPC channel name. */
  readonly channel: string
  /**
   * The IPC pattern: `invoke` (handle/invoke request-response), `send` (renderer→main fire-and-forget
   * on/send), or `send-to-renderer` (main→renderer `webContents.send`/`sendToFrame` push).
   */
  readonly type: 'invoke' | 'send' | 'send-to-renderer'
  /** The arguments passed on the channel (after the IpcMainEvent for renderer→main; after the channel for sends). */
  readonly args: readonly unknown[]
  /** Whether the underlying handler resolved (always true for `send`/`send-to-renderer`, which have no result). */
  readonly ok: boolean
  /** Handler duration in ms (0 for `send`, `send-to-renderer`, and stubbed responses). */
  readonly ms: number
  /** Epoch-ms when the call was recorded. */
  readonly ts: number
  /** The handler's error message, when `ok` is false. */
  readonly error?: string
  /** For `send-to-renderer`, the id of the target WebContents (window) the push was sent to. */
  readonly webContentsId?: number
}

/**
 * The op an {@link INSTRUMENT_BODY} eval performs against the main-process state:
 * - `install` — set up `__swIpc` + wrap `ipcMain.handle`/`on` (and, opt-in, `webContents.send`) for
 *   the allowlist.
 * - `read` — return the buffered events.
 * - `stop` — restore the original handlers + methods and clear `__swIpc`.
 * - `invoke` — call a registered handle channel from main and return its result.
 * - `stub` — make an allowlisted channel return a canned response until stop.
 */
export type IpcOp = 'install' | 'read' | 'stop' | 'invoke' | 'stub'

/**
 * The self-contained main-process body run via `transport.evaluate('main', INSTRUMENT_BODY, arg)`.
 * `arg` is `{ op, ... }`; the return shape depends on the op (install → `{ installed, channels }`,
 * read → `{ installed, events }`, stop → `{ stopped, events }`, invoke → `{ ok, result?, error? }`,
 * stub → `{ ok, stubbed?, error? }`). Everything it returns is structured-clone/JSON-safe.
 */
export const INSTRUMENT_BODY = `
const E = electronApp;
const ipcMain = E && E.ipcMain;
const g = globalThis;
const op = arg && arg.op;
if (!ipcMain) return { ok: false, error: 'ipcMain unavailable in this main process' };

const restoreState = (prev) => {
  if (!prev || !prev.installed) return { stopped: false, events: 0 };
  ipcMain.handle = prev.origHandle;
  for (const channel of prev.wrappedChannels) {
    if (prev.origRemoveHandler) prev.origRemoveHandler(channel);
    if (prev.origHandlers[channel]) prev.origHandle(channel, prev.origHandlers[channel]);
  }
  if (prev.captureSend) {
    ipcMain.on = prev.origOn;
    // Detach each wrapped on-listener and restore the app's original, so the capture leaves no
    // recording residue (the wrappers previously kept forwarding to the app until it exited).
    for (const w of prev.wrappedListeners || []) {
      if (prev.origRemoveListener) prev.origRemoveListener(w.channel, w.wrapper);
      prev.origOn(w.channel, w.original);
    }
  }
  if (prev.sendProto && prev.origSend) {
    // Restore the WebContents prototype methods so main->renderer pushes are no longer recorded.
    prev.sendProto.send = prev.origSend;
    if (prev.origSendToFrame) prev.sendProto.sendToFrame = prev.origSendToFrame;
  }
  const count = prev.events.length;
  delete g.__swIpc;
  return { stopped: true, events: count };
};

if (op === 'install') {
  const reinstalled = !!(g.__swIpc && g.__swIpc.installed);
  // Restore any prior capture first so stale stubs and wrappers never leak across sessions.
  if (reinstalled) restoreState(g.__swIpc);
  const state = {
    installed: true,
    owner: arg.owner !== undefined ? arg.owner : null,
    allow: arg.allow.slice(),
    captureSend: !!arg.captureSend,
    captureSendToRenderer: !!arg.captureSendToRenderer,
    maxEvents: arg.maxEvents > 0 ? arg.maxEvents : 1000,
    events: [],
    stubs: {},
    wrappedChannels: [],
    origHandlers: {},
    wrappedListeners: [],
    origHandle: ipcMain.handle.bind(ipcMain),
    origRemoveHandler:
      typeof ipcMain.removeHandler === 'function' ? ipcMain.removeHandler.bind(ipcMain) : null,
    origOn: ipcMain.on.bind(ipcMain),
    origRemoveListener:
      typeof ipcMain.removeListener === 'function' ? ipcMain.removeListener.bind(ipcMain) : null,
  };
  const record = (channel, type, args, ok, ms, error, webContentsId) => {
    if (state.events.length >= state.maxEvents) return;
    // Snapshot args at record time: a later app mutation must not rewrite history, and a
    // non-clonable payload is captured as a placeholder rather than breaking the eval round-trip.
    let snap;
    try {
      snap = structuredClone(args);
    } catch (cloneErr) {
      try {
        snap = JSON.parse(JSON.stringify(args));
      } catch (jsonErr) {
        snap = '[unserialisable]';
      }
    }
    const ev = { channel: channel, type: type, args: snap, ok: ok, ms: ms, ts: Date.now() };
    if (error !== undefined) ev.error = error;
    if (webContentsId !== undefined) ev.webContentsId = webContentsId;
    state.events.push(ev);
  };
  const wrapHandle = (channel, origFn) => {
    state.origHandlers[channel] = origFn;
    if (state.wrappedChannels.indexOf(channel) < 0) state.wrappedChannels.push(channel);
    if (state.origRemoveHandler) state.origRemoveHandler(channel);
    state.origHandle(channel, async (event, ...a) => {
      const start = Date.now();
      if (Object.prototype.hasOwnProperty.call(state.stubs, channel)) {
        record(channel, 'invoke', a, true, 0);
        return state.stubs[channel];
      }
      try {
        const r = origFn ? await origFn(event, ...a) : undefined;
        record(channel, 'invoke', a, true, Date.now() - start);
        return r;
      } catch (e) {
        record(channel, 'invoke', a, false, Date.now() - start, String((e && e.message) || e));
        throw e;
      }
    });
  };
  state.wrapHandle = wrapHandle;
  // Future handle registrations: wrap allowlisted channels, pass the rest through.
  ipcMain.handle = function (channel, fn) {
    if (state.allow.indexOf(channel) >= 0) return wrapHandle(channel, fn);
    return state.origHandle(channel, fn);
  };
  // Re-wrap already-registered handlers (best-effort: depends on the internal handler map).
  const internal = ipcMain._invokeHandlers;
  if (internal && typeof internal.get === 'function' && typeof internal.has === 'function') {
    for (const channel of state.allow) {
      if (internal.has(channel)) wrapHandle(channel, internal.get(channel));
    }
  }
  // send/on capture (opt-in): record fire-and-forget messages on allowlisted channels. Track each
  // wrapper so stop can detach it and restore the app's original (no recording residue), and re-wrap
  // listeners already registered for an allowlisted channel (parity with the handle re-wrap above),
  // so a listener added at startup is captured too — not only those registered after install.
  if (state.captureSend) {
    const wrapOn = (channel, origFn) => {
      const wrapper = (event, ...a) => {
        record(channel, 'send', a, true, 0);
        return origFn(event, ...a);
      };
      state.wrappedListeners.push({ channel: channel, wrapper: wrapper, original: origFn });
      return wrapper;
    };
    if (state.origRemoveListener && typeof ipcMain.rawListeners === 'function') {
      for (const channel of state.allow) {
        for (const raw of ipcMain.rawListeners(channel)) {
          // Skip once-wrappers (Node tags them with a .listener back-ref): re-registering one via .on
          // would turn a one-shot listener into a persistent one, and instrumentation must stay
          // transparent. Plain on-listeners (no .listener) are re-wrapped and captured.
          if (typeof raw === 'function' && !raw.listener) {
            state.origRemoveListener(channel, raw);
            state.origOn(channel, wrapOn(channel, raw));
          }
        }
      }
    }
    ipcMain.on = function (channel, fn) {
      if (state.allow.indexOf(channel) >= 0) return state.origOn(channel, wrapOn(channel, fn));
      return state.origOn(channel, fn);
    };
  }
  // main->renderer capture (opt-in): record webContents.send/sendToFrame pushes on allowlisted
  // channels. The send methods live on the shared WebContents prototype, so wrapping it once covers
  // every current and future window; we reach the prototype from a live webContents. With no window
  // open at install there is nothing to reach, so this capture is silently skipped.
  if (state.captureSendToRenderer) {
    const wcModule = E.webContents;
    const all =
      wcModule && typeof wcModule.getAllWebContents === 'function' ? wcModule.getAllWebContents() : [];
    if (all.length > 0) {
      const proto = Object.getPrototypeOf(all[0]);
      state.sendProto = proto;
      state.origSend = proto.send;
      proto.send = function (channel, ...a) {
        if (state.allow.indexOf(channel) >= 0) {
          record(channel, 'send-to-renderer', a, true, 0, undefined, this && this.id);
        }
        return state.origSend.call(this, channel, ...a);
      };
      if (typeof proto.sendToFrame === 'function') {
        state.origSendToFrame = proto.sendToFrame;
        proto.sendToFrame = function (frameId, channel, ...a) {
          if (state.allow.indexOf(channel) >= 0) {
            record(channel, 'send-to-renderer', a, true, 0, undefined, this && this.id);
          }
          return state.origSendToFrame.call(this, frameId, channel, ...a);
        };
      }
    }
  }
  g.__swIpc = state;
  return reinstalled
    ? { installed: true, channels: state.allow, reinstalled: true }
    : { installed: true, channels: state.allow };
}

const s = g.__swIpc;

if (op === 'read') {
  // structuredClone keeps cycles and BigInt, which JSON cannot carry: one such arg would otherwise
  // fail the whole read.
  const jsonSafe = (value) => {
    try {
      JSON.stringify(value);
      return value;
    } catch {
      return '[unserialisable]';
    }
  };
  const events = (s ? s.events : []).map((e) =>
    Array.isArray(e.args) ? Object.assign({}, e, { args: e.args.map(jsonSafe) }) : e,
  );
  return { installed: !!(s && s.installed), events: events };
}

if (op === 'stop') {
  if (arg && arg.owner !== undefined && s && s.installed && s.owner !== arg.owner) {
    return { stopped: false, events: 0 };
  }
  return restoreState(s);
}

if (op === 'stub') {
  if (!s || !s.installed) return { ok: false, error: 'not capturing' };
  if (s.allow.indexOf(arg.channel) < 0) return { ok: false, error: 'channel not allowed' };
  s.stubs[arg.channel] = arg.response;
  // If a handler is already registered but not yet wrapped (it predates the allowlist add), wrap it
  // now so the stub takes effect; future registrations are wrapped by the patched ipcMain.handle.
  const internal = ipcMain._invokeHandlers;
  if (s.wrappedChannels.indexOf(arg.channel) < 0 && internal && typeof internal.get === 'function') {
    if (internal.has(arg.channel) && s.wrapHandle) s.wrapHandle(arg.channel, internal.get(arg.channel));
  }
  return { ok: true, stubbed: arg.channel };
}

if (op === 'invoke') {
  const internal = ipcMain._invokeHandlers;
  const h = internal && typeof internal.get === 'function' ? internal.get(arg.channel) : null;
  if (!h) return { ok: false, error: 'no handler registered for channel ' + arg.channel };
  const fakeEvent = { sender: null, frameId: 0, processId: 0 };
  const args = Array.isArray(arg.args) ? arg.args : [];
  // Async so a synchronous handler throw rejects \`call\` instead of escaping the try below.
  const call = (async () => h(fakeEvent, ...args))();
  // If the timeout wins the race the handler Promise is abandoned; swallow its eventual rejection
  // so it never surfaces as an unhandled rejection in the app's main process.
  call.catch(() => {});
  let timer = null;
  try {
    const result =
      arg.timeoutMs > 0
        ? await Promise.race([
            call,
            new Promise((_, rej) => {
              timer = setTimeout(
                () => rej(new Error('ipc_invoke timed out after ' + arg.timeoutMs + 'ms')),
                arg.timeoutMs,
              );
            }),
          ])
        : await call;
    if (timer) clearTimeout(timer);
    return { ok: true, result: result };
  } catch (e) {
    if (timer) clearTimeout(timer);
    return { ok: false, error: String((e && e.message) || e) };
  }
}

return { ok: false, error: 'unknown ipc op: ' + String(op) };
`

/** Keep only events on `channel` (all events when `channel` is undefined). */
export function filterEvents(events: readonly IpcEvent[], channel?: string): IpcEvent[] {
  if (channel === undefined) return [...events]
  return events.filter((e) => e.channel === channel)
}

/** Recursively replace any property whose key is in `keys` with `'[redacted]'`. */
export function redactValue(value: unknown, keys: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => redactValue(item, keys))
  if (value !== null && typeof value === 'object') {
    // A null prototype keeps a payload field named `__proto__`.
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const [key, val] of Object.entries(value)) {
      out[key] = keys.has(key) ? '[redacted]' : redactValue(val, keys)
    }
    return out
  }
  return value
}

/**
 * Redact named argument fields from captured events before they reach the agent (privacy parity
 * with the trace plugin). Returns the events unchanged when `redactKeys` is empty.
 */
export function redactEvents(
  events: readonly IpcEvent[],
  redactKeys: readonly string[],
): IpcEvent[] {
  if (redactKeys.length === 0) return [...events]
  const keys = new Set(redactKeys)
  return events.map((e) => ({ ...e, args: e.args.map((a) => redactValue(a, keys)) }))
}
