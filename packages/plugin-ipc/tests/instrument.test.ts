/**
 * Unit tests for the IPC plugin (ADR-010): the pure plugin-side helpers (channel filtering and arg
 * redaction over captured events) AND the main-process shim's send/on capture path, exercised by
 * executing the real INSTRUMENT_BODY against a mock ipcMain (a Node EventEmitter) — no Electron. The
 * handle/invoke/stub paths are additionally covered by the e2e tests (simulated main) and the gated
 * real-Electron smoke.
 */

import { EventEmitter } from 'node:events'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import { INSTRUMENT_BODY, filterEvents, redactEvents, type IpcEvent } from '../src/instrument.js'

function ev(channel: string, args: unknown[], type: 'invoke' | 'send' = 'invoke'): IpcEvent {
  return { channel, type, args, ok: true, ms: 0, ts: 0 }
}

describe('filterEvents', () => {
  const events = [ev('save', [1]), ev('open', [2]), ev('save', [3])]

  it('returns all events when no channel is given', () => {
    expect(filterEvents(events)).toHaveLength(3)
  })

  it('keeps only the named channel', () => {
    const result = filterEvents(events, 'save')
    expect(result).toHaveLength(2)
    expect(result.every((e) => e.channel === 'save')).toBe(true)
  })
})

describe('redactEvents', () => {
  it('returns events unchanged when no keys are configured', () => {
    const events = [ev('save', [{ token: 'x' }])]
    expect(redactEvents(events, [])).toEqual(events)
  })

  it('redacts named arg fields recursively', () => {
    const events = [ev('save', [{ token: 'secret', keep: 1, nested: { token: 'deep' } }])]
    const redacted = redactEvents(events, ['token'])
    expect(redacted[0]?.args[0]).toEqual({
      token: '[redacted]',
      keep: 1,
      nested: { token: '[redacted]' },
    })
    // The original is not mutated.
    expect((events[0]?.args[0] as { token?: string } | undefined)?.token).toBe('secret')
  })

  it('keeps a payload field named __proto__', () => {
    const payload: unknown = JSON.parse('{"__proto__":{"token":"secret"},"keep":1}')
    const redacted = redactEvents([ev('save', [payload])], ['token'])
    expect(JSON.stringify(redacted[0]?.args[0])).toBe(
      '{"__proto__":{"token":"[redacted]"},"keep":1}',
    )
  })
})

/**
 * The real INSTRUMENT_BODY is an async-function body (it `await`s in the invoke op) that mutates a
 * `globalThis.__swIpc` state. Build it once with the AsyncFunction constructor and run it against a
 * mock ipcMain so the send/on wrapping, pre-existing re-wrap, and detach-on-stop run for real.
 */
type ShimResult = Record<string, unknown>
const AsyncFunction = async function () {}.constructor as new (
  ...names: string[]
) => (electronApp: unknown, arg: unknown) => Promise<ShimResult>
const runShim = new AsyncFunction('electronApp', 'arg', INSTRUMENT_BODY)

/** A mock ipcMain: a real EventEmitter (on/removeListener/listeners/emit) plus a handle/invoke map. */
interface MockIpcMain extends EventEmitter {
  handle(channel: string, fn: (...a: unknown[]) => unknown): void
  removeHandler(channel: string): void
  _invokeHandlers: Map<string, (...a: unknown[]) => unknown>
}
function makeIpcMain(): MockIpcMain {
  const emitter = new EventEmitter()
  emitter.setMaxListeners(0)
  const invokeHandlers = new Map<string, (...a: unknown[]) => unknown>()
  return Object.assign(emitter, {
    handle(channel: string, fn: (...a: unknown[]) => unknown) {
      invokeHandlers.set(channel, fn)
    },
    removeHandler(channel: string) {
      invokeHandlers.delete(channel)
    },
    _invokeHandlers: invokeHandlers,
  }) as MockIpcMain
}
function shim(ipcMain: MockIpcMain, arg: Record<string, unknown>): Promise<ShimResult> {
  return runShim({ ipcMain }, arg)
}

describe('INSTRUMENT_BODY send/on capture (real shim, mock ipcMain)', () => {
  afterEach(() => {
    delete (globalThis as { __swIpc?: unknown }).__swIpc
  })

  const fakeEvent = { sender: null, frameId: 0, processId: 0 }
  const install = { op: 'install', allow: ['ping'], captureSend: true, maxEvents: 1000 }

  it('records a send on a future on-listener and still forwards to the app', async () => {
    const ipcMain = makeIpcMain()
    const seen: unknown[] = []
    await shim(ipcMain, install)
    // Registered AFTER install -> goes through the patched ipcMain.on -> wrapped.
    ipcMain.on('ping', (_e: unknown, payload: unknown) => seen.push(payload))
    ipcMain.emit('ping', fakeEvent, { hello: 1 })

    expect(seen).toEqual([{ hello: 1 }])
    expect(await shim(ipcMain, { op: 'read' })).toMatchObject({
      events: [{ channel: 'ping', type: 'send', args: [{ hello: 1 }] }],
    })
  })

  it('re-wraps an on-listener registered BEFORE capture started', async () => {
    const ipcMain = makeIpcMain()
    const seen: unknown[] = []
    ipcMain.on('ping', (_e: unknown, payload: unknown) => seen.push(payload))
    await shim(ipcMain, install)
    ipcMain.emit('ping', fakeEvent, { pre: true })

    expect(seen).toEqual([{ pre: true }])
    expect(await shim(ipcMain, { op: 'read' })).toMatchObject({
      events: [{ channel: 'ping', type: 'send', args: [{ pre: true }] }],
    })
  })

  it('detaches wrappers and restores the original listener on stop, with no residue', async () => {
    const ipcMain = makeIpcMain()
    const calls: unknown[] = []
    const original = (_e: unknown, payload: unknown): number => calls.push(payload)
    ipcMain.on('ping', original)
    await shim(ipcMain, install)
    ipcMain.emit('ping', fakeEvent, 'during')
    await shim(ipcMain, { op: 'stop' })

    // The exact original listener is back (wrapper detached) and the app still works after stop.
    expect(ipcMain.listeners('ping')).toEqual([original])
    ipcMain.emit('ping', fakeEvent, 'after')
    expect(calls).toEqual(['during', 'after'])
    expect((globalThis as { __swIpc?: unknown }).__swIpc).toBeUndefined()
  })

  it('does not wrap or record on-listeners for non-allowlisted channels', async () => {
    const ipcMain = makeIpcMain()
    const seen: unknown[] = []
    await shim(ipcMain, install)
    ipcMain.on('other', (_e: unknown, p: unknown) => seen.push(p))
    ipcMain.emit('other', fakeEvent, 'x')

    expect(seen).toEqual(['x'])
    expect(await shim(ipcMain, { op: 'read' })).toMatchObject({ events: [] })
  })

  it('leaves a pre-existing once-listener one-shot (does not convert it to persistent)', async () => {
    const ipcMain = makeIpcMain()
    const calls: unknown[] = []
    ipcMain.once('ping', (_e: unknown, p: unknown) => calls.push(p))
    await shim(ipcMain, install)
    ipcMain.emit('ping', fakeEvent, 'first')
    ipcMain.emit('ping', fakeEvent, 'second')

    // Fired exactly once (one-shot semantics preserved); re-wrapping it as persistent would have run
    // it twice. It is intentionally not captured — transparency wins over capturing a rare case.
    expect(calls).toEqual(['first'])
    expect(await shim(ipcMain, { op: 'read' })).toMatchObject({ events: [] })
  })
})

/** A WebContents stand-in: `send`/`sendToFrame` live on its prototype, like the real Electron class. */
interface MockWebContents {
  readonly id: number
  readonly sent: Array<{ channel: string; args: unknown[] }>
  send(channel: string, ...args: unknown[]): void
  sendToFrame(frameId: number, channel: string, ...args: unknown[]): void
}
/** Fresh class per call, so each test patches its own prototype in isolation. */
function makeWebContents(id = 7): MockWebContents {
  class WebContentsLike {
    readonly id = id
    readonly sent: Array<{ channel: string; args: unknown[] }> = []
    send(channel: string, ...args: unknown[]): void {
      this.sent.push({ channel, args })
    }
    sendToFrame(_frameId: number, channel: string, ...args: unknown[]): void {
      this.sent.push({ channel, args })
    }
  }
  return new WebContentsLike()
}
function appWith(webContentsList: readonly MockWebContents[]): {
  ipcMain: MockIpcMain
  webContents: { getAllWebContents: () => readonly MockWebContents[] }
} {
  return { ipcMain: makeIpcMain(), webContents: { getAllWebContents: () => webContentsList } }
}

describe('INSTRUMENT_BODY main->renderer capture (real shim, mock webContents)', () => {
  afterEach(() => {
    delete (globalThis as { __swIpc?: unknown }).__swIpc
  })

  const installToRenderer = {
    op: 'install',
    allow: ['push'],
    captureSendToRenderer: true,
    maxEvents: 1000,
  }

  it('records an allowlisted webContents.send (with webContentsId) and forwards it', async () => {
    const wc = makeWebContents(7)
    const electronApp = appWith([wc])
    await runShim(electronApp, installToRenderer)
    wc.send('push', { n: 1 })
    wc.send('other', { n: 2 })

    // Both forwarded to the app; only the allowlisted one is recorded.
    expect(wc.sent).toEqual([
      { channel: 'push', args: [{ n: 1 }] },
      { channel: 'other', args: [{ n: 2 }] },
    ])
    expect(await runShim(electronApp, { op: 'read' })).toMatchObject({
      events: [{ channel: 'push', type: 'send-to-renderer', args: [{ n: 1 }], webContentsId: 7 }],
    })
  })

  it('captures an allowlisted sendToFrame push', async () => {
    const wc = makeWebContents(3)
    const electronApp = appWith([wc])
    await runShim(electronApp, installToRenderer)
    wc.sendToFrame(42, 'push', { f: true })

    expect(await runShim(electronApp, { op: 'read' })).toMatchObject({
      events: [
        { channel: 'push', type: 'send-to-renderer', args: [{ f: true }], webContentsId: 3 },
      ],
    })
  })

  it('restores WebContents send methods on stop, leaving no residue', async () => {
    const wc = makeWebContents(1)
    const electronApp = appWith([wc])
    const proto = Object.getPrototypeOf(wc)
    const beforeSend = proto.send
    const beforeSendToFrame = proto.sendToFrame
    await runShim(electronApp, installToRenderer)
    expect(proto.send).not.toBe(beforeSend)
    expect(proto.sendToFrame).not.toBe(beforeSendToFrame)
    await runShim(electronApp, { op: 'stop' })
    expect(proto.send).toBe(beforeSend)
    expect(proto.sendToFrame).toBe(beforeSendToFrame)
  })

  it('skips main->renderer capture gracefully when no window is open', async () => {
    const electronApp = appWith([])
    expect(await runShim(electronApp, installToRenderer)).toMatchObject({ installed: true })
    expect(await runShim(electronApp, { op: 'read' })).toMatchObject({ events: [] })
  })

  it('returns send-to-renderer events that survive a JSON round-trip', async () => {
    const wc = makeWebContents(2)
    const electronApp = appWith([wc])
    await runShim(electronApp, installToRenderer)
    wc.send('push', { nested: { ok: true } })
    const read = (await runShim(electronApp, { op: 'read' })) as { events?: unknown }
    expect(JSON.parse(JSON.stringify(read.events))).toEqual(read.events)
  })

  it('does not double-wrap webContents.send on re-install and restores cleanly on stop', async () => {
    const wc = makeWebContents(5)
    const electronApp = appWith([wc])
    const proto = Object.getPrototypeOf(wc)
    const beforeSend = proto.send
    await runShim(electronApp, installToRenderer)
    // A second install runs stop restoration first before installing cleanly, so the prototype is
    // never double-wrapped (each push forwards and records once, and one stop restores original).
    expect(await runShim(electronApp, installToRenderer)).toMatchObject({
      installed: true,
      reinstalled: true,
    })
    wc.send('push', { x: 1 })
    expect(wc.sent).toEqual([{ channel: 'push', args: [{ x: 1 }] }])
    const read = (await runShim(electronApp, { op: 'read' })) as { events?: unknown[] }
    expect(read.events).toHaveLength(1)
    await runShim(electronApp, { op: 'stop' })
    expect(proto.send).toBe(beforeSend)
  })
})

describe('INSTRUMENT_BODY clean reinstall (real shim, mock ipcMain + webContents)', () => {
  afterEach(() => {
    delete (globalThis as { __swIpc?: unknown }).__swIpc
  })

  const fakeEvent = { sender: null, frameId: 0, processId: 0 }

  it('restores prior handlers, clears stale stubs, and cleanly installs the new allowlist', async () => {
    const ipcMain = makeIpcMain()
    const saveHandler = (_e: unknown, payload: unknown) => ({ saved: payload })
    const openHandler = (_e: unknown, payload: unknown) => ({ opened: payload })
    ipcMain.handle('save', saveHandler)
    ipcMain.handle('open', openHandler)

    // Session 1 captures and stubs 'save'.
    await shim(ipcMain, { op: 'install', allow: ['save'], maxEvents: 1000 })
    await shim(ipcMain, { op: 'stub', channel: 'save', response: { stubbed: true } })
    expect(await shim(ipcMain, { op: 'invoke', channel: 'save', args: [1] })).toEqual({
      ok: true,
      result: { stubbed: true },
    })

    // Session 2 reinstalls over the still-instrumented app with allow: ['open'].
    expect(await shim(ipcMain, { op: 'install', allow: ['open'], maxEvents: 1000 })).toEqual({
      installed: true,
      channels: ['open'],
      reinstalled: true,
    })

    // Prior 'save' handler is restored (no stale stub or wrapper) and 'open' is newly wrapped.
    expect(ipcMain._invokeHandlers.get('save')).toBe(saveHandler)
    expect(await shim(ipcMain, { op: 'invoke', channel: 'save', args: ['real'] })).toEqual({
      ok: true,
      result: { saved: 'real' },
    })
    expect(await shim(ipcMain, { op: 'invoke', channel: 'open', args: ['doc'] })).toEqual({
      ok: true,
      result: { opened: 'doc' },
    })
    expect(await shim(ipcMain, { op: 'read' })).toMatchObject({
      events: [{ channel: 'open', type: 'invoke', args: ['doc'] }],
    })
  })

  it('reports a synchronous handler throw as a failed invoke', async () => {
    const ipcMain = makeIpcMain()
    ipcMain.handle('boom', () => {
      throw new Error('sync explosion')
    })
    expect(await shim(ipcMain, { op: 'invoke', channel: 'boom', args: [] })).toEqual({
      ok: false,
      error: 'sync explosion',
    })
  })

  it('reads back a placeholder for args JSON cannot carry and keeps the rest', async () => {
    const ipcMain = makeIpcMain()
    ipcMain.handle('save', () => 'saved')
    await shim(ipcMain, { op: 'install', allow: ['save'], maxEvents: 1000 })
    const circular: Record<string, unknown> = {}
    circular['self'] = circular
    await shim(ipcMain, { op: 'invoke', channel: 'save', args: [circular, 1n, { id: 7 }] })

    const read = (await shim(ipcMain, { op: 'read' })) as { events: IpcEvent[] }
    expect(read.events[0]?.args).toEqual(['[unserialisable]', '[unserialisable]', { id: 7 }])
  })

  it('clears stubs even when reinstalling with the same channel allowlist', async () => {
    const ipcMain = makeIpcMain()
    ipcMain.handle('save', (_e: unknown, v: unknown) => ({ real: v }))

    await shim(ipcMain, { op: 'install', allow: ['save'], maxEvents: 1000 })
    await shim(ipcMain, { op: 'stub', channel: 'save', response: { fake: true } })
    await shim(ipcMain, { op: 'install', allow: ['save'], maxEvents: 1000 })

    expect(await shim(ipcMain, { op: 'invoke', channel: 'save', args: [42] })).toEqual({
      ok: true,
      result: { real: 42 },
    })
  })

  it('restores ipcMain.on and WebContents.send when opt-in capture flags are disabled on reinstall', async () => {
    const wc = makeWebContents(9)
    const electronApp = appWith([wc])
    const proto = Object.getPrototypeOf(wc)
    const origSend = proto.send
    const origSendToFrame = proto.sendToFrame
    const seen: unknown[] = []
    const origListener = (_e: unknown, payload: unknown): number => seen.push(payload)
    electronApp.ipcMain.on('ping', origListener)

    await runShim(electronApp, {
      op: 'install',
      allow: ['ping', 'push'],
      captureSend: true,
      captureSendToRenderer: true,
      maxEvents: 1000,
    })
    expect(proto.send).not.toBe(origSend)
    expect(electronApp.ipcMain.listeners('ping')).not.toEqual([origListener])

    // Reinstall with only handle capture enabled.
    await runShim(electronApp, {
      op: 'install',
      allow: ['save'],
      captureSend: false,
      captureSendToRenderer: false,
      maxEvents: 1000,
    })

    expect(proto.send).toBe(origSend)
    expect(proto.sendToFrame).toBe(origSendToFrame)
    expect(electronApp.ipcMain.listeners('ping')).toEqual([origListener])

    electronApp.ipcMain.emit('ping', fakeEvent, 'after')
    wc.send('push', { after: true })
    expect(seen).toEqual(['after'])
    expect(await runShim(electronApp, { op: 'read' })).toMatchObject({ events: [] })
  })

  it('guards op: stop by owner so an older session cannot wipe another session’s live capture', async () => {
    const ipcMain = makeIpcMain()
    ipcMain.handle('save', (_e, x) => ({ real: x }))

    await shim(ipcMain, { op: 'install', owner: 'sess-a:1', allow: ['save'], maxEvents: 1000 })
    // Session B overwrites instrumentation on the same Electron process with its own owner and stub.
    await shim(ipcMain, { op: 'install', owner: 'sess-b:2', allow: ['save'], maxEvents: 1000 })
    await shim(ipcMain, { op: 'stub', channel: 'save', response: { fromB: true } })

    // Session A's teardown stop must NOT wipe Session B's live capture or stub.
    expect(await shim(ipcMain, { op: 'stop', owner: 'sess-a:1' })).toEqual({
      stopped: false,
      events: 0,
    })
    expect(await shim(ipcMain, { op: 'invoke', channel: 'save', args: ['x'] })).toEqual({
      ok: true,
      result: { fromB: true },
    })

    // Session B's matching owner stop restores cleanly.
    expect(await shim(ipcMain, { op: 'stop', owner: 'sess-b:2' })).toEqual({
      stopped: true,
      events: 1,
    })
    expect(await shim(ipcMain, { op: 'read' })).toEqual({ installed: false, events: [] })
    expect(await shim(ipcMain, { op: 'invoke', channel: 'save', args: ['x'] })).toEqual({
      ok: true,
      result: { real: 'x' },
    })

    // Omitting owner (explicit ipc_capture_stop) still restores unconditionally.
    await shim(ipcMain, { op: 'install', owner: 'sess-c:3', allow: ['save'], maxEvents: 1000 })
    expect(await shim(ipcMain, { op: 'stop' })).toEqual({ stopped: true, events: 0 })
    expect(await shim(ipcMain, { op: 'read' })).toEqual({ installed: false, events: [] })
  })
})
