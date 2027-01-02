/**
 * Tests for `ipc_main_stub` and `MAIN_STUB_BODY`:
 * 1. Real `MAIN_STUB_BODY` shim executed against mock Electron modules (`shell`, `dialog`, `app`,
 *    `Notification`) — covers async/sync stubs, `rejectWith`, `once`, `app.isPackaged` getter,
 *    `Notification.prototype.show`, repeated stubbing, call recording, and exact descriptor
 *    restoration.
 * 2. Full server integration via `StagewrightServer` — covers `--allow-eval=main`, closed
 *    allowlist enforcement, redaction, and automatic restoration on `clear`, `electron_stop`,
 *    `electron_detach` (BEFORE socket disconnect!), and `server.close()`.
 */

import {
  FakeSession,
  FakeTransport,
  TestLifecycle,
  fullCapabilities,
} from '@electron-stagewright/testkit'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import {
  ARM_FILE_DIALOGS_BODY,
  FILE_DIALOG_STATE_BODY,
} from '../../core/src/transports/native-instrumentation.js'
import ipcPlugin, {
  MAIN_STUB_ALLOWLIST,
  MAIN_STUB_BODY,
  isAllowedMainStubTarget,
  redactMainStubCalls,
} from '../src/index.js'

const lifecycle = new TestLifecycle()

type MainStubShimFn = (electronApp: unknown, arg: unknown) => Promise<Record<string, unknown>>
const AsyncFunction = async function () {}.constructor as new (...names: string[]) => MainStubShimFn
const runMainStubShim = new AsyncFunction('electronApp', 'arg', MAIN_STUB_BODY)

function makeMockElectron() {
  const realCalls: string[] = []
  let packagedFlag = false

  class MockNotification {
    title: string
    body?: string
    constructor(opts: { title: string; body?: string }) {
      this.title = opts.title
      if (opts.body !== undefined) this.body = opts.body
    }
    static isSupported(): boolean {
      realCalls.push('Notification.isSupported')
      return true
    }
    show(): void {
      realCalls.push(`Notification.show:${this.title}`)
    }
  }

  const shell = {
    async openExternal(url: string): Promise<void> {
      realCalls.push(`shell.openExternal:${url}`)
    },
    async openPath(target: string): Promise<string> {
      realCalls.push(`shell.openPath:${target}`)
      return ''
    },
    showItemInFolder(target: string): void {
      realCalls.push(`shell.showItemInFolder:${target}`)
    },
    beep(): void {
      realCalls.push('shell.beep')
    },
    async trashItem(target: string): Promise<void> {
      realCalls.push(`shell.trashItem:${target}`)
    },
  }

  const dialog = {
    async showOpenDialog(_opts: unknown) {
      realCalls.push('dialog.showOpenDialog')
      return { canceled: true, filePaths: [] as string[] }
    },
    showOpenDialogSync() {
      realCalls.push('dialog.showOpenDialogSync')
      return undefined as string[] | undefined
    },
    async showSaveDialog() {
      realCalls.push('dialog.showSaveDialog')
      return { canceled: true, filePath: '' }
    },
    showSaveDialogSync() {
      realCalls.push('dialog.showSaveDialogSync')
      return undefined as string | undefined
    },
    async showMessageBox() {
      realCalls.push('dialog.showMessageBox')
      return { response: 0, checkboxChecked: false }
    },
    showMessageBoxSync() {
      realCalls.push('dialog.showMessageBoxSync')
      return 0
    },
    showErrorBox(title: string, content: string) {
      realCalls.push(`dialog.showErrorBox:${title}:${content}`)
    },
  }

  const app = {
    getPath(name: string): string {
      realCalls.push(`app.getPath:${name}`)
      return `/real/${name}`
    },
    getVersion(): string {
      return '1.0.0'
    },
    getName(): string {
      return 'RealApp'
    },
    getLocale(): string {
      return 'en-US'
    },
    get isPackaged(): boolean {
      return packagedFlag
    },
    quit(): void {
      realCalls.push('app.quit')
    },
  }

  return {
    electron: { shell, dialog, app, Notification: MockNotification },
    realCalls,
    setPackaged(v: boolean) {
      packagedFlag = v
    },
  }
}

afterEach(async () => {
  delete (globalThis as { __swMainStubs?: unknown }).__swMainStubs
  await lifecycle.cleanup()
})

describe('MAIN_STUB_BODY (real shim, mock Electron)', () => {
  it('stubs shell.openExternal (async), records calls without calling real method, and restores on clear', async () => {
    const { electron, realCalls } = makeMockElectron()

    expect(
      await runMainStubShim(electron, {
        op: 'set',
        module: 'shell',
        method: 'openExternal',
        response: undefined,
      }),
    ).toMatchObject({ ok: true, stubbed: 'shell.openExternal' })

    const promise = electron.shell.openExternal('https://example.com')
    expect(promise).toBeInstanceOf(Promise)
    await expect(promise).resolves.toBeUndefined()
    expect(realCalls).toEqual([])

    expect(
      await runMainStubShim(electron, { op: 'calls', module: 'shell', method: 'openExternal' }),
    ).toMatchObject({
      ok: true,
      calls: [{ module: 'shell', method: 'openExternal', args: ['https://example.com'] }],
      activeStubs: ['shell.openExternal'],
    })

    expect(await runMainStubShim(electron, { op: 'clear' })).toMatchObject({
      ok: true,
      restored: ['shell.openExternal'],
      activeStubs: [],
    })
    expect((globalThis as { __swMainStubs?: unknown }).__swMainStubs).toBeUndefined()

    await electron.shell.openExternal('https://after-clear.example')
    expect(realCalls).toEqual(['shell.openExternal:https://after-clear.example'])
  })

  it('supports rejectWith on async (rejects) and sync (throws) methods', async () => {
    const { electron } = makeMockElectron()

    await runMainStubShim(electron, {
      op: 'set',
      module: 'shell',
      method: 'openExternal',
      hasReject: true,
      rejectWith: 'network disabled',
    })
    await expect(electron.shell.openExternal('https://blocked.test')).rejects.toThrow(
      'network disabled',
    )

    await runMainStubShim(electron, {
      op: 'set',
      module: 'app',
      method: 'getPath',
      hasReject: true,
      rejectWith: 'path unavailable',
    })
    expect(() => electron.app.getPath('userData')).toThrow('path unavailable')

    const recorded = await runMainStubShim(electron, { op: 'calls' })
    expect(recorded['calls']).toMatchObject([
      { module: 'shell', method: 'openExternal', rejected: true },
      { module: 'app', method: 'getPath', rejected: true },
    ])
  })

  it('stubs app.getPath, dialog.showOpenDialog (with BrowserWindow arg), and app.isPackaged getter', async () => {
    const { electron, realCalls, setPackaged } = makeMockElectron()

    await runMainStubShim(electron, {
      op: 'set',
      module: 'app',
      method: 'getPath',
      response: '/tmp/test-user-data',
    })
    expect(electron.app.getPath('userData')).toBe('/tmp/test-user-data')

    await runMainStubShim(electron, {
      op: 'set',
      module: 'dialog',
      method: 'showOpenDialog',
      response: { canceled: false, filePaths: ['/tmp/doc.txt'] },
    })
    const fakeWin = { getTitle: () => 'Main' }
    await expect(
      (electron.dialog.showOpenDialog as unknown as (w: unknown, o: unknown) => Promise<unknown>)(
        fakeWin,
        { properties: ['openFile'] },
      ),
    ).resolves.toEqual({ canceled: false, filePaths: ['/tmp/doc.txt'] })

    await runMainStubShim(electron, {
      op: 'set',
      module: 'app',
      method: 'isPackaged',
      response: true,
    })
    expect(electron.app.isPackaged).toBe(true)

    const calls = await runMainStubShim(electron, { op: 'calls', module: 'dialog' })
    expect(calls['calls']).toMatchObject([
      {
        module: 'dialog',
        method: 'showOpenDialog',
        args: ['[BrowserWindow]', { properties: ['openFile'] }],
      },
    ])

    await runMainStubShim(electron, { op: 'clear' })
    expect(electron.app.getPath('userData')).toBe('/real/userData')
    expect(electron.app.isPackaged).toBe(false)
    setPackaged(true)
    expect(electron.app.isPackaged).toBe(true)
    expect(realCalls).toEqual(['app.getPath:userData'])
  })

  it('stubs Notification.isSupported and Notification.prototype.show and restores both', async () => {
    const { electron, realCalls } = makeMockElectron()

    await runMainStubShim(electron, {
      op: 'set',
      module: 'Notification',
      method: 'isSupported',
      response: false,
    })
    await runMainStubShim(electron, {
      op: 'set',
      module: 'Notification',
      method: 'show',
      response: undefined,
    })

    expect(electron.Notification.isSupported()).toBe(false)
    new electron.Notification({ title: 'Hello', body: 'World' }).show()
    expect(realCalls).toEqual([])

    const calls = await runMainStubShim(electron, { op: 'calls', module: 'Notification' })
    expect(calls['calls']).toMatchObject([
      { module: 'Notification', method: 'isSupported', args: [] },
      { module: 'Notification', method: 'show', args: [{ title: 'Hello', body: 'World' }] },
    ])

    await runMainStubShim(electron, { op: 'clear' })
    expect(electron.Notification.isSupported()).toBe(true)
    new electron.Notification({ title: 'Real' }).show()
    expect(realCalls).toEqual(['Notification.isSupported', 'Notification.show:Real'])
  })

  it('supports once: true (auto-restores after first call while keeping recorded call) and repeated stubbing', async () => {
    const { electron, realCalls } = makeMockElectron()

    await runMainStubShim(electron, {
      op: 'set',
      module: 'app',
      method: 'getPath',
      response: '/first',
    })
    // Re-stubbing must preserve the original method, not the first wrapper.
    await runMainStubShim(electron, {
      op: 'set',
      module: 'app',
      method: 'getPath',
      response: '/second',
      once: true,
    })

    expect(electron.app.getPath('temp')).toBe('/second')
    // Second call hits the real original implementation.
    expect(electron.app.getPath('temp')).toBe('/real/temp')
    expect(realCalls).toEqual(['app.getPath:temp'])

    const recorded = await runMainStubShim(electron, { op: 'calls', module: 'app' })
    expect(recorded['calls']).toHaveLength(1)
    expect(recorded['activeStubs']).toEqual([])
  })

  it('rejects disallowed modules and methods inside the shim itself (defense-in-depth)', async () => {
    const { electron } = makeMockElectron()
    const disallowed: ReadonlyArray<readonly [string, string]> = [
      ['fs', 'readFileSync'],
      ['child_process', 'exec'],
      ['app', 'quit'],
      ['__proto__', 'toString'],
      ['constructor', 'call'],
    ]
    for (const [mod, method] of disallowed) {
      expect(isAllowedMainStubTarget(mod, method)).toBe(false)
      expect(
        await runMainStubShim(electron, { op: 'set', module: mod, method, response: null }),
      ).toMatchObject({ ok: false })
    }
  })

  it('rejects op: clear with method and no module instead of wiping all stubs', async () => {
    const { electron } = makeMockElectron()
    await runMainStubShim(electron, {
      op: 'set',
      module: 'shell',
      method: 'openExternal',
      response: null,
    })
    await runMainStubShim(electron, {
      op: 'set',
      module: 'Notification',
      method: 'show',
      response: undefined,
    })

    const res = await runMainStubShim(electron, { op: 'clear', method: 'show' })
    expect(res).toMatchObject({ ok: false })

    const calls = await runMainStubShim(electron, { op: 'calls' })
    expect(calls['activeStubs']).toEqual(['shell.openExternal', 'Notification.show'])
  })

  it('sanitizes cyclic objects, BigInt, and throwing getters into CDP/JSON-safe call args', async () => {
    const { electron } = makeMockElectron()
    await runMainStubShim(electron, {
      op: 'set',
      module: 'dialog',
      method: 'showMessageBox',
      response: { response: 0 },
    })

    const cyclic: Record<string, unknown> = {
      message: 'hello',
      big: 42n,
      set: new Set(['a', 'b']),
    }
    cyclic['self'] = cyclic
    Object.defineProperty(cyclic, 'boom', {
      enumerable: true,
      get() {
        throw new Error('native getter boom')
      },
    })

    await (electron.dialog.showMessageBox as unknown as (o: unknown) => Promise<unknown>)(cyclic)
    const calls = await runMainStubShim(electron, { op: 'calls', module: 'dialog' })
    expect(calls['ok']).toBe(true)
    expect(() => JSON.stringify(calls)).not.toThrow()
    expect(calls['calls']).toMatchObject([
      {
        module: 'dialog',
        method: 'showMessageBox',
        args: [
          {
            message: 'hello',
            big: '42n',
            set: ['a', 'b'],
            self: '[Circular]',
            boom: '[unserialisable]',
          },
        ],
      },
    ])
  })

  it('preserves stub tracking and reports ok: false when restore fails on a non-configurable property', async () => {
    const { electron } = makeMockElectron()
    await runMainStubShim(electron, {
      op: 'set',
      module: 'shell',
      method: 'beep',
      response: undefined,
    })
    // Simulate app code locking the installed stub non-configurable & non-writable.
    Object.defineProperty(electron.shell, 'beep', { configurable: false, writable: false })

    const cleared = await runMainStubShim(electron, { op: 'clear' })
    expect(cleared).toMatchObject({
      ok: false,
      restored: [],
      failed: ['shell.beep'],
      activeStubs: ['shell.beep'],
    })
    expect((globalThis as { __swMainStubs?: unknown }).__swMainStubs).toBeDefined()
  })

  it('re-set over a foreign wrapper stacks on top of it and clear restores that wrapper', async () => {
    const { electron } = makeMockElectron()
    await runMainStubShim(electron, {
      op: 'set',
      module: 'app',
      method: 'getName',
      response: 'FirstStub',
    })
    // App code wraps the stubbed method with its own delegating function.
    const inner = electron.app.getName
    electron.app.getName = function (this: unknown) {
      return `wrapped:${inner.call(this)}`
    }
    expect(electron.app.getName()).toBe('wrapped:FirstStub')

    await runMainStubShim(electron, {
      op: 'set',
      module: 'app',
      method: 'getName',
      response: 'SecondStub',
    })
    expect(electron.app.getName()).toBe('SecondStub')

    expect(await runMainStubShim(electron, { op: 'clear' })).toMatchObject({ ok: true })
    expect(electron.app.getName()).toBe('wrapped:RealApp')
  })

  it('clear on a dialog stub keeps the native file-dialog hook that wrapped it', async () => {
    const { electron, realCalls } = makeMockElectron()
    const host: Record<string, unknown> = {}
    const runDialogBody = (body: string, arg: unknown): unknown =>
      (
        new Function('electron', 'host', 'arg', body) as (
          e: unknown,
          h: unknown,
          a: unknown,
        ) => unknown
      )(electron, host, arg)
    await runMainStubShim(electron, {
      op: 'set',
      module: 'dialog',
      method: 'showOpenDialog',
      response: { canceled: false, filePaths: ['/stub'] },
    })
    runDialogBody(ARM_FILE_DIALOGS_BODY, {
      responses: [
        { kind: 'open', paths: ['/hook-1'] },
        { kind: 'open', paths: ['/hook-2'] },
      ],
    })
    await expect(electron.dialog.showOpenDialog({})).resolves.toEqual({
      canceled: false,
      filePaths: ['/hook-1'],
    })

    expect(
      await runMainStubShim(electron, { op: 'clear', module: 'dialog', method: 'showOpenDialog' }),
    ).toMatchObject({ ok: true, restored: ['dialog.showOpenDialog'], activeStubs: [] })
    await expect(electron.dialog.showOpenDialog({})).resolves.toEqual({
      canceled: false,
      filePaths: ['/hook-2'],
    })

    // Disarmed, the hook falls through the inert stub to the real dialog.
    runDialogBody(FILE_DIALOG_STATE_BODY, { disarm: true })
    await electron.dialog.showOpenDialog({})
    expect(realCalls).toEqual(['dialog.showOpenDialog'])
  })

  it('scopes stubs and recorded calls by owner', async () => {
    const { electron, realCalls } = makeMockElectron()
    await runMainStubShim(electron, {
      op: 'set',
      owner: 'A',
      module: 'shell',
      method: 'openExternal',
      response: null,
    })
    await runMainStubShim(electron, {
      op: 'set',
      owner: 'B',
      module: 'app',
      method: 'getPath',
      response: '/b',
    })
    await electron.shell.openExternal('https://secret-a.test')

    expect(await runMainStubShim(electron, { op: 'calls', owner: 'B' })).toMatchObject({
      ok: true,
      calls: [],
      activeStubs: ['app.getPath'],
    })
    expect(await runMainStubShim(electron, { op: 'clear', owner: 'B' })).toMatchObject({
      ok: true,
      restored: ['app.getPath'],
    })
    await electron.shell.openExternal('https://still-stubbed.test')
    expect(realCalls).toEqual([])
    expect(await runMainStubShim(electron, { op: 'calls', owner: 'A' })).toMatchObject({
      calls: [{ args: ['https://secret-a.test'] }, { args: ['https://still-stubbed.test'] }],
      activeStubs: ['shell.openExternal'],
    })
  })

  it('bounds maxCalls with a ring buffer and reports droppedCalls on overflow', async () => {
    const { electron } = makeMockElectron()
    await runMainStubShim(electron, {
      op: 'set',
      module: 'app',
      method: 'getPath',
      response: '/stub',
      maxCalls: 2,
    })
    electron.app.getPath('first')
    electron.app.getPath('second')
    electron.app.getPath('third')

    const calls = await runMainStubShim(electron, { op: 'calls' })
    expect(calls['droppedCalls']).toBe(1)
    expect(calls['calls']).toMatchObject([{ args: ['second'] }, { args: ['third'] }])
  })
})

describe('ipc_main_stub plugin integration', () => {
  it('enforces --allow-eval=main and supportsMainEval', async () => {
    const { server: noEval } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session: new FakeSession(),
      allowEval: false,
    })
    await lifecycle.launch(noEval)
    expect(
      await noEval.dispatcher.dispatch('ipc_main_stub', {
        module: 'shell',
        method: 'openExternal',
        response: null,
      }),
    ).toMatchObject({ ok: false, code: 'ipc.EVAL_REQUIRED' })

    const { server: noMain } = await lifecycle.createPluginTestServer(ipcPlugin, {
      transport: new FakeTransport({ capabilities: fullCapabilities({ supportsMainEval: false }) }),
      allowEval: { main: true, renderer: false },
    })
    await lifecycle.launch(noMain)
    expect(
      await noMain.dispatcher.dispatch('ipc_main_stub', {
        module: 'shell',
        method: 'openExternal',
        response: null,
      }),
    ).toMatchObject({ ok: false, code: 'ipc.MAIN_EVAL_UNSUPPORTED' })
  })

  it('rejects disallowed modules/methods with ipc.MAIN_STUB_NOT_ALLOWED before hitting transport', async () => {
    const evalCalls: unknown[] = []
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session: new FakeSession({
        evaluate: async (_t, _b, arg) => {
          evalCalls.push(arg)
          return { ok: true }
        },
      }),
      allowEval: { main: true, renderer: false },
    })
    await lifecycle.launch(server)
    evalCalls.length = 0

    for (const bad of [
      { module: 'fs', method: 'readFileSync', response: '' },
      { module: 'child_process', method: 'execSync', response: '' },
      { module: 'app', method: 'quit', response: null },
    ]) {
      expect(await server.dispatcher.dispatch('ipc_main_stub', bad)).toMatchObject({
        ok: false,
        code: 'ipc.MAIN_STUB_NOT_ALLOWED',
        details: { allowed: MAIN_STUB_ALLOWLIST },
      })
    }
    expect(evalCalls).toEqual([])
  })

  it('redacts configured sensitive keys from ipc_main_stub calls', async () => {
    const { electron } = makeMockElectron()
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session: new FakeSession({
        evaluate: (_t, _b, arg) => runMainStubShim(electron, arg),
      }),
      allowEval: { main: true, renderer: false },
      pluginConfigs: { ipc: { redact: ['token'] } },
    })
    await lifecycle.launch(server)

    expect(
      await server.dispatcher.dispatch('ipc_main_stub', {
        module: 'dialog',
        method: 'showMessageBox',
        response: { response: 0 },
      }),
    ).toMatchObject({ ok: true, stubbed: 'dialog.showMessageBox' })

    await (electron.dialog.showMessageBox as unknown as (o: unknown) => Promise<unknown>)({
      message: 'ok',
      token: 'super-secret',
    })

    expect(
      await server.dispatcher.dispatch('ipc_main_stub', { action: 'calls', module: 'dialog' }),
    ).toMatchObject({
      ok: true,
      count: 1,
      calls: [
        {
          module: 'dialog',
          method: 'showMessageBox',
          args: [{ message: 'ok', token: '[redacted]' }],
        },
      ],
    })

    // Also redacts matching query parameters from shell.openExternal URL strings.
    await server.dispatcher.dispatch('ipc_main_stub', {
      module: 'shell',
      method: 'openExternal',
      response: null,
    })
    await electron.shell.openExternal('https://example.com/cb?token=secret123&ok=1')
    const urlCalls = (await server.dispatcher.dispatch('ipc_main_stub', {
      action: 'calls',
      module: 'shell',
      method: 'openExternal',
    })) as unknown as { ok: boolean; calls: Array<{ args: string[] }> }
    expect(urlCalls.ok).toBe(true)
    expect(urlCalls.calls[0]?.args[0]).toContain('ok=1')
    expect(urlCalls.calls[0]?.args[0]).not.toContain('secret123')
  })

  it('redacts configured keys in a URL fragment passed to shell.openExternal', () => {
    const [call] = redactMainStubCalls(
      [
        {
          module: 'shell',
          method: 'openExternal',
          args: ['myapp://cb#token=frag-secret&state=s1'],
          ts: 0,
        },
      ],
      ['token'],
    )
    expect(call?.args[0]).not.toContain('frag-secret')
    expect(call?.args[0]).toContain('state=s1')
  })

  it('rejects empty rejectWith and set-only options on calls/clear with BAD_ARGUMENT', async () => {
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session: new FakeSession(),
      allowEval: { main: true, renderer: false },
    })
    await lifecycle.launch(server)

    expect(
      await server.dispatcher.dispatch('ipc_main_stub', {
        module: 'shell',
        method: 'openExternal',
        rejectWith: '',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

    expect(
      await server.dispatcher.dispatch('ipc_main_stub', {
        action: 'calls',
        once: true,
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

    expect(
      await server.dispatcher.dispatch('ipc_main_stub', {
        action: 'clear',
        response: {},
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
  })

  it('maps failed or null evaluate replies on calls/clear to ipc.MAIN_STUB_FAILED without dropping session tracking', async () => {
    let mode: 'set' | 'fail-calls' | 'fail-clear' | 'ok-clear' = 'set'
    const ops: string[] = []
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      transport: new FakeTransport({
        session: new FakeSession({
          id: 'track-s1',
          ownsProcess: false,
          evaluate: async (_t, _b, arg) => {
            const op = (arg as { op?: string })?.op ?? ''
            ops.push(op)
            if (op === 'set') return { ok: true, stubbed: 'shell.beep' }
            if (mode === 'fail-calls') return null
            if (mode === 'fail-clear')
              return { ok: false, error: 'restore blocked', failed: ['shell.beep'] }
            return { ok: true, restored: ['shell.beep'], activeStubs: [], callsCleared: 0 }
          },
        }),
        capabilities: fullCapabilities({ canAttach: true, supportsMainEval: true }),
      }),
      allowEval: { main: true, renderer: false },
    })
    const attached = (await server.dispatcher.dispatch('electron_attach', {
      port: 9222,
    })) as unknown as { ok: boolean; session_id: string }
    const sessionId = attached.session_id
    await server.dispatcher.dispatch('ipc_main_stub', {
      sessionId,
      module: 'shell',
      method: 'beep',
      response: null,
    })

    mode = 'fail-calls'
    expect(
      await server.dispatcher.dispatch('ipc_main_stub', { sessionId, action: 'calls' }),
    ).toMatchObject({
      ok: false,
      code: 'ipc.MAIN_STUB_FAILED',
    })

    mode = 'fail-clear'
    expect(
      await server.dispatcher.dispatch('ipc_main_stub', { sessionId, action: 'clear' }),
    ).toMatchObject({
      ok: false,
      code: 'ipc.MAIN_STUB_FAILED',
      details: { failed: ['shell.beep'] },
    })

    // Because failed clear kept the session tracked, electron_detach still restores it via onSessionEnding.
    mode = 'ok-clear'
    ops.length = 0
    await server.dispatcher.dispatch('electron_detach', { sessionId })
    expect(ops).toContain('clear')
  })

  it('cleans up stub when electron_detach races an in-flight action: set', async () => {
    const { electron, realCalls } = makeMockElectron()
    let releaseSet!: () => void
    const setStarted = new Promise<void>((resolve) => {
      releaseSet = resolve
    })
    let finishSet!: () => void
    const setGate = new Promise<void>((resolve) => {
      finishSet = resolve
    })
    const attachSession = new FakeSession({
      id: 'race-s1',
      ownsProcess: false,
      evaluate: async (_t, _b, arg) => {
        const op = (arg as { op?: string })?.op
        if (op === 'set') {
          const res = await runMainStubShim(electron, arg)
          releaseSet()
          await setGate
          return res
        }
        return runMainStubShim(electron, arg)
      },
    })
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      transport: new FakeTransport({
        session: attachSession,
        capabilities: fullCapabilities({ canAttach: true, supportsMainEval: true }),
      }),
      allowEval: { main: true, renderer: false },
    })
    const attached = (await server.dispatcher.dispatch('electron_attach', {
      port: 9222,
    })) as unknown as { ok: boolean; session_id: string }
    expect(attached.ok).toBe(true)

    const setPromise = server.dispatcher.dispatch('ipc_main_stub', {
      sessionId: attached.session_id,
      module: 'app',
      method: 'getPath',
      response: '/raced',
    })
    await setStarted

    // Detach starts while `set` is still in flight.
    const detachPromise = server.dispatcher.dispatch('electron_detach', {
      sessionId: attached.session_id,
    })
    finishSet()
    const [setResult] = await Promise.all([setPromise, detachPromise])
    expect(setResult).toMatchObject({ ok: false, code: 'NOT_RUNNING' })

    // Original app.getPath must be restored after both complete.
    expect(electron.app.getPath('userData')).toBe('/real/userData')
    expect(realCalls).toEqual(['app.getPath:userData'])
  })

  it('stops a launched app without waiting on a hung set or restoring its stubs', async () => {
    const mainOps: string[] = []
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session: new FakeSession({
        evaluate: (_t, body, arg) => {
          if (body !== MAIN_STUB_BODY) return Promise.resolve(undefined)
          const op = (arg as { op?: string }).op ?? ''
          mainOps.push(op)
          return op === 'set' ? new Promise(() => {}) : Promise.resolve({ ok: true, restored: [] })
        },
      }),
      allowEval: { main: true, renderer: false },
    })
    await lifecycle.launch(server)
    void server.dispatcher.dispatch('ipc_main_stub', {
      module: 'app',
      method: 'getPath',
      response: '/hung',
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const started = Date.now()
    expect(await server.dispatcher.dispatch('electron_stop', {})).toMatchObject({ ok: true })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(mainOps).toEqual(['set'])
  })

  it('reports NOT_RUNNING when set settles after the session is gone', async () => {
    let finishSet!: (value: unknown) => void
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session: new FakeSession({
        evaluate: (_t, _b, arg) =>
          (arg as { op?: string }).op === 'set'
            ? new Promise((resolve) => {
                finishSet = resolve
              })
            : Promise.resolve({ ok: true, restored: [] }),
      }),
      allowEval: { main: true, renderer: false },
    })
    await lifecycle.launch(server)
    const pending = server.dispatcher.dispatch('ipc_main_stub', {
      module: 'app',
      method: 'getPath',
      response: '/late',
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await server.dispatcher.dispatch('electron_stop', {})
    finishSet({ ok: true, stubbed: 'app.getPath' })
    expect(await pending).toMatchObject({ ok: false, code: 'NOT_RUNNING' })
  })

  it('restores remaining stubs when plugin teardown runs directly', async () => {
    const { electron, realCalls } = makeMockElectron()
    const instance = ipcPlugin.createInstance?.()
    if (instance === undefined) throw new Error('expected createInstance')
    const session = new FakeSession({
      id: 'direct-s1',
      evaluate: (_t, _b, arg) => runMainStubShim(electron, arg),
    })
    await instance.setup?.({ redact: [], maxEvents: 1000 }, undefined)
    const tool = instance.tools?.find((t) => t.name === 'main_stub')
    if (tool === undefined) throw new Error('expected main_stub tool')
    const ctx = {
      sessions: {
        has: () => true,
        resolve: () => ({ id: 'direct-s1', session, transport: new FakeTransport() }),
      },
      allowEval: true,
      startedAt: 0,
      now: () => 0,
    }
    await tool.handler(
      { action: 'set', module: 'app', method: 'getPath', response: '/stubbed' },
      ctx as never,
    )
    expect(electron.app.getPath('userData')).toBe('/stubbed')

    await instance.teardown?.()
    expect(electron.app.getPath('userData')).toBe('/real/userData')
    expect(realCalls).toEqual(['app.getPath:userData'])
  })

  it('accepts new stubs again after a failed detach keeps an attached session live', async () => {
    const { electron } = makeMockElectron()
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      transport: new FakeTransport({
        session: new FakeSession({
          id: 'detach-fail-s1',
          ownsProcess: false,
          detachError: new Error('socket busy'),
          evaluate: (_t, _b, arg) => runMainStubShim(electron, arg),
        }),
        capabilities: fullCapabilities({ canAttach: true, supportsMainEval: true }),
      }),
      allowEval: { main: true, renderer: false },
    })
    const attached = (await server.dispatcher.dispatch('electron_attach', {
      port: 9222,
    })) as unknown as { ok: boolean; session_id: string }
    expect(attached.ok).toBe(true)
    const stub = { sessionId: attached.session_id, module: 'app', method: 'getPath' }
    expect(
      await server.dispatcher.dispatch('ipc_main_stub', { ...stub, response: '/first' }),
    ).toMatchObject({ ok: true })

    expect(
      (await server.dispatcher.dispatch('electron_detach', { sessionId: attached.session_id })).ok,
    ).toBe(false)
    expect(electron.app.getPath('userData')).toBe('/real/userData')

    expect(
      await server.dispatcher.dispatch('ipc_main_stub', { ...stub, response: '/second' }),
    ).toMatchObject({ ok: true })
    expect(electron.app.getPath('userData')).toBe('/second')
  })

  it('keeps stubs on a rejected detach of a launched session and skips restore on forced stop', async () => {
    const { electron } = makeMockElectron()
    const ops: string[] = []
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session: new FakeSession({
        ownsProcess: true,
        detachError: new Error('launch-owned sessions cannot detach'),
        evaluate: (_t, _b, arg) => {
          const op = (arg as { op?: string } | undefined)?.op
          if (op !== undefined) ops.push(op)
          return runMainStubShim(electron, arg)
        },
      }),
      allowEval: { main: true, renderer: false },
    })
    await lifecycle.launch(server)
    await server.dispatcher.dispatch('ipc_main_stub', {
      module: 'app',
      method: 'getPath',
      response: '/stubbed',
    })

    expect((await server.dispatcher.dispatch('electron_detach', {})).ok).toBe(false)
    expect(electron.app.getPath('userData')).toBe('/stubbed')
    expect(
      await server.dispatcher.dispatch('ipc_main_stub', {
        module: 'app',
        method: 'getName',
        response: 'still-live',
      }),
    ).toMatchObject({ ok: true })

    expect((await server.dispatcher.dispatch('electron_stop', { force: true })).ok).toBe(true)
    expect(ops).toEqual(['set', 'set'])
  })

  it("keeps one session's stubs and calls out of another session on the same app", async () => {
    const { electron, realCalls } = makeMockElectron()
    const attachServer = async (id: string) => {
      const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
        transport: new FakeTransport({
          session: new FakeSession({
            id,
            ownsProcess: false,
            evaluate: (_t, _b, arg) => runMainStubShim(electron, arg),
          }),
          capabilities: fullCapabilities({ canAttach: true, supportsMainEval: true }),
        }),
        allowEval: { main: true, renderer: false },
      })
      const attached = (await server.dispatcher.dispatch('electron_attach', {
        port: 9222,
      })) as unknown as { ok: boolean; session_id: string }
      expect(attached.ok).toBe(true)
      return { server, sessionId: attached.session_id }
    }
    const a = await attachServer('owner-a')
    const b = await attachServer('owner-b')
    await a.server.dispatcher.dispatch('ipc_main_stub', {
      sessionId: a.sessionId,
      module: 'shell',
      method: 'openExternal',
      response: null,
    })
    await b.server.dispatcher.dispatch('ipc_main_stub', {
      sessionId: b.sessionId,
      module: 'app',
      method: 'getPath',
      response: '/b',
    })
    await electron.shell.openExternal('https://a-only.test')

    expect(
      await b.server.dispatcher.dispatch('ipc_main_stub', {
        sessionId: b.sessionId,
        action: 'calls',
      }),
    ).toMatchObject({ ok: true, count: 0, active_stubs: ['app.getPath'] })
    expect(
      await b.server.dispatcher.dispatch('electron_detach', { sessionId: b.sessionId }),
    ).toMatchObject({ ok: true })

    expect(electron.app.getPath('userData')).toBe('/real/userData')
    await electron.shell.openExternal('https://after-b-detach.test')
    expect(realCalls).toEqual(['app.getPath:userData'])
    expect(
      await a.server.dispatcher.dispatch('ipc_main_stub', {
        sessionId: a.sessionId,
        action: 'calls',
      }),
    ).toMatchObject({ ok: true, count: 2, active_stubs: ['shell.openExternal'] })
  })

  it('leaves stubs to die with a stopped launched app and restores them BEFORE electron_detach disconnect', async () => {
    // 1) electron_stop of an owned app sends no restore: the process exits with its stubs
    const { electron: stopElectron, realCalls: stopRealCalls } = makeMockElectron()
    const { server: stopServer } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session: new FakeSession({
        evaluate: (_t, _b, arg) => runMainStubShim(stopElectron, arg),
      }),
      allowEval: { main: true, renderer: false },
    })
    await lifecycle.launch(stopServer)
    await stopServer.dispatcher.dispatch('ipc_main_stub', {
      module: 'shell',
      method: 'openExternal',
      response: null,
    })
    await stopElectron.shell.openExternal('https://stubbed.test')
    expect(stopRealCalls).toEqual([])

    expect(await stopServer.dispatcher.dispatch('electron_stop', {})).toMatchObject({
      ok: true,
      stopped: true,
    })
    await stopElectron.shell.openExternal('https://after-stop.test')
    expect(stopRealCalls).toEqual([])

    // 2) electron_detach restoration (must restore BEFORE socket detaches!)
    const { electron: detachElectron, realCalls: detachRealCalls } = makeMockElectron()
    let detached = false
    const attachSession = new FakeSession({
      id: 'attached-s1',
      ownsProcess: false,
      evaluate: async (_t, _b, arg) => {
        if (detached) throw new Error('already detached')
        return runMainStubShim(detachElectron, arg)
      },
    })
    const origDetach = attachSession.detach.bind(attachSession)
    attachSession.detach = async () => {
      detached = true
      await origDetach()
    }
    const { server: detachServer } = await lifecycle.createPluginTestServer(ipcPlugin, {
      transport: new FakeTransport({
        session: attachSession,
        capabilities: fullCapabilities({ canAttach: true, supportsMainEval: true }),
      }),
      allowEval: { main: true, renderer: false },
    })
    const attached = (await detachServer.dispatcher.dispatch('electron_attach', {
      port: 9222,
    })) as unknown as { ok: boolean; session_id: string }
    expect(attached.ok).toBe(true)

    expect(
      await detachServer.dispatcher.dispatch('ipc_main_stub', {
        sessionId: attached.session_id,
        module: 'app',
        method: 'getPath',
        response: '/stubbed/path',
      }),
    ).toMatchObject({ ok: true, stubbed: 'app.getPath' })
    expect(detachElectron.app.getPath('userData')).toBe('/stubbed/path')

    expect(
      await detachServer.dispatcher.dispatch('electron_detach', {
        sessionId: attached.session_id,
      }),
    ).toMatchObject({ ok: true, detached: true })

    // The running app's original method is restored even though Stagewright only detached!
    expect(detachElectron.app.getPath('userData')).toBe('/real/userData')
    expect(detachRealCalls).toEqual(['app.getPath:userData'])
  })
})
