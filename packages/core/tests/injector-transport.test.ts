/**
 * Unit tests for the Injector transport — driven over the fake CDP endpoint
 * with every process-touching dependency injected: the `_debugProcess`
 * trigger, inspector discovery, liveness probes, and SIGKILL. Covers the
 * inject flow (trigger → poll → pid verification), the Windows fallback
 * (trigger fails but a listening inspector still attaches), main-process
 * evaluation with the command-line API, the window list through the Electron
 * API, console capture, detach-on-dispose, and quit-with-escalation stop.
 */

import { runInNewContext } from 'node:vm'

import { describe, expect, it } from 'vite-plus/test'

import { buildEvalExpression, type WebSocketFactory } from '../src/transports/cdp-connection.js'
import { InjectorTransport, withElectronModule } from '../src/transports/injector.js'
import type { FetchJson } from '../src/transports/cdp.js'
import { FakeCdpServer, type FakeSocket } from './helpers/fake-cdp.js'

const NODE_WS = 'ws://127.0.0.1:9229/node/abc'
const FOREIGN_NODE_WS = 'ws://127.0.0.1:9229/node/foreign'

interface SetupOptions {
  /** Targets served by /json/list; default: one inspector owned by pid 4242. */
  readonly targets?: readonly { title: string; webSocketDebuggerUrl: string }[]
  /** How many /json/list probes fail before targets appear (inspector startup). */
  readonly listFailuresBeforeUp?: number
  /** Throw from the _debugProcess trigger (the Windows-unreliability case). */
  readonly triggerThrows?: boolean
  /** Liveness sequence for processAlive; the last value repeats. */
  readonly aliveSequence?: readonly boolean[]
  /** Override main-eval timeout (fast timeout tests). */
  readonly evalTimeoutMs?: number
  /** Override busy-thread debugger probe timeout (fast timeout tests). */
  readonly busyProbeTimeoutMs?: number
}

function setup(opts: SetupOptions = {}) {
  const server = new FakeCdpServer()
  server.respond('Runtime.evaluate', () => ({ result: { value: 4242 } }))
  const targets = opts.targets ?? [{ title: 'electron[4242]', webSocketDebuggerUrl: NODE_WS }]
  let listCalls = 0
  const fetchCalls: string[] = []
  const fetchJson: FetchJson = async (url) => {
    fetchCalls.push(url)
    if (!url.endsWith('/json/list')) throw new Error(`unexpected url ${url}`)
    listCalls += 1
    if (listCalls <= (opts.listFailuresBeforeUp ?? 0)) throw new Error('ECONNREFUSED')
    return targets
  }
  const triggered: number[] = []
  const killed: number[] = []
  let aliveIndex = 0
  const aliveSequence = opts.aliveSequence ?? [false]
  const transport = new InjectorTransport({
    wsFactory: server.factory,
    fetchJson,
    debugProcess: (pid) => {
      triggered.push(pid)
      if (opts.triggerThrows === true) throw new Error('access denied (Windows)')
    },
    killProcess: (pid) => killed.push(pid),
    processAlive: () => {
      const value = aliveSequence[Math.min(aliveIndex, aliveSequence.length - 1)] ?? false
      aliveIndex += 1
      return value
    },
    pollIntervalMs: 5,
    ...(opts.evalTimeoutMs !== undefined ? { evalTimeoutMs: opts.evalTimeoutMs } : {}),
    ...(opts.busyProbeTimeoutMs !== undefined
      ? { busyProbeTimeoutMs: opts.busyProbeTimeoutMs }
      : {}),
  })
  return { server, transport, triggered, killed, fetchCalls }
}

describe('InjectorTransport.inject', () => {
  it('triggers the inspector and attaches to the pid-owned target', async () => {
    const { server, transport, triggered } = setup({ listFailuresBeforeUp: 2 })
    const session = await transport.inject({ pid: 4242 })

    expect(triggered).toEqual([4242])
    expect(session.transport).toBe('injector')
    expect(server.sockets.map((s) => s.url)).toEqual([NODE_WS])
  })

  it('still attaches when the trigger throws but an inspector is already listening (Windows fallback)', async () => {
    const { transport } = setup({ triggerThrows: true })
    const session = await transport.inject({ pid: 4242 })
    expect(session.transport).toBe('injector')
  })

  it('refuses an inspector owned by ANOTHER process with INJECT_FAILED', async () => {
    const { transport } = setup({
      targets: [{ title: 'electron[9999]', webSocketDebuggerUrl: NODE_WS }],
    })
    const failure = await transport.inject({ pid: 4242, timeoutMs: 50 }).catch((e: unknown) => e)
    expect(failure).toMatchObject({ code: 'INJECT_FAILED' })
    expect(String((failure as Error).message)).toContain('another process')
  })

  it("attaches to Electron's unlabelled main inspector once it reports the pid", async () => {
    const { server, transport } = setup({
      targets: [
        { title: 'node[9999]', webSocketDebuggerUrl: FOREIGN_NODE_WS },
        { title: 'electron/js2c/browser_init', webSocketDebuggerUrl: NODE_WS },
      ],
    })
    const session = await transport.inject({ pid: 4242 })

    expect(session.transport).toBe('injector')
    // The target labelled with another pid is never contacted.
    expect(server.sockets.map((s) => s.url)).toEqual([NODE_WS])
  })

  it('keeps polling when an unlabelled inspector is listed before its socket accepts', async () => {
    const { server, transport } = setup({
      targets: [{ title: 'electron/js2c/browser_init', webSocketDebuggerUrl: NODE_WS }],
    })
    server.refuseConnections = true
    setTimeout(() => {
      server.refuseConnections = false
    }, 20)
    const session = await transport.inject({ pid: 4242, timeoutMs: 1_000 })
    expect(session.transport).toBe('injector')
  })

  it('refuses an unlabelled inspector that reports another pid, contacting it once', async () => {
    const { server, transport } = setup({
      targets: [{ title: 'electron/js2c/browser_init', webSocketDebuggerUrl: NODE_WS }],
    })
    server.respond('Runtime.evaluate', () => ({ result: { value: 9999 } }))
    const failure = await transport.inject({ pid: 4242, timeoutMs: 50 }).catch((e: unknown) => e)

    expect(failure).toMatchObject({ code: 'INJECT_FAILED' })
    expect(String((failure as Error).message)).toContain('another process')
    expect(server.sockets).toHaveLength(1)
  })

  it('fails with INJECT_FAILED when no inspector appears within the budget', async () => {
    const { transport } = setup({ listFailuresBeforeUp: 1000, triggerThrows: true })
    const failure = await transport.inject({ pid: 4242, timeoutMs: 60 }).catch((e: unknown) => e)
    expect(failure).toMatchObject({ code: 'INJECT_FAILED' })
    // The Windows remediation hint surfaces when the trigger also failed.
    expect(String((failure as Error).message)).toContain('--inspect')
  })

  it('rejects a non-positive pid with BAD_ARGUMENT before touching the network', async () => {
    const { transport, triggered } = setup()
    await expect(transport.inject({ pid: 0 })).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
    expect(triggered).toEqual([])
  })
})

describe('InjectorTransport.attach', () => {
  it('attaches to a pre-enabled inspector by port', async () => {
    const { transport } = setup()
    const session = await transport.attach({ port: 9229 })
    expect(session.transport).toBe('injector')
  })

  it('uses the pid-owned pre-enabled inspector when a pid is supplied by port', async () => {
    const { server, transport } = setup({
      targets: [
        { title: 'electron[9999]', webSocketDebuggerUrl: FOREIGN_NODE_WS },
        { title: 'electron[4242]', webSocketDebuggerUrl: NODE_WS },
      ],
    })
    const session = await transport.attach({ port: 9229, pid: 4242 })

    expect(session.transport).toBe('injector')
    expect(server.sockets.map((s) => s.url)).toEqual([NODE_WS])
  })

  it("attaches by port to Electron's unlabelled main inspector once it reports the pid", async () => {
    const { server, transport } = setup({
      targets: [
        { title: 'node[9999]', webSocketDebuggerUrl: FOREIGN_NODE_WS },
        { title: 'electron/js2c/browser_init', webSocketDebuggerUrl: NODE_WS },
      ],
    })
    const session = await transport.attach({ port: 9229, pid: 4242 })

    expect(session.transport).toBe('injector')
    expect(server.sockets.map((s) => s.url)).toEqual([NODE_WS])
  })

  it('refuses a port attach when the supplied pid does not own the inspector', async () => {
    const { transport } = setup({
      targets: [{ title: 'electron[9999]', webSocketDebuggerUrl: FOREIGN_NODE_WS }],
    })
    const failure = await transport.attach({ port: 9229, pid: 4242 }).catch((e: unknown) => e)
    expect(failure).toMatchObject({ code: 'INJECT_FAILED' })
    expect(String((failure as Error).message)).toContain('another process')
  })

  it('verifies pid ownership for direct cdpUrl attaches before returning a session', async () => {
    const { server, transport } = setup()
    server.respond('Runtime.evaluate', (params) => {
      expect(params).toMatchObject({ includeCommandLineAPI: true, awaitPromise: true })
      return { result: { value: 9999 } }
    })

    const failure = await transport.attach({ cdpUrl: NODE_WS, pid: 4242 }).catch((e: unknown) => e)
    expect(failure).toMatchObject({ code: 'INJECT_FAILED' })
    expect(String((failure as Error).message)).toContain('does not match requested pid')
  })

  it('formats IPv6 loopback hosts correctly for port-based inspector discovery', async () => {
    const { transport, fetchCalls } = setup()
    await transport.attach({ port: 9229, host: '::1' })
    expect(fetchCalls[0]).toBe('http://[::1]:9229/json/list')
  })

  it('requires an explicit port or cdpUrl (no implicit probing)', async () => {
    const { transport } = setup()
    await expect(transport.attach({})).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
  })
})

describe('InjectorSession surface', () => {
  it('evaluates in the MAIN process with the command-line API exposed', async () => {
    const { server, transport } = setup()
    server.respond('Runtime.evaluate', (params) => {
      expect(params).toMatchObject({ includeCommandLineAPI: true, awaitPromise: true })
      return {
        result: { value: String(params?.['expression']).includes('process.pid') ? 4242 : 42 },
      }
    })
    const session = await transport.inject({ pid: 4242 })

    await expect(session.evaluate('main', 'return 40 + 2;')).resolves.toBe(42)
  })

  it('passes the electron module as electronApp and arguments[0], like the launch transport', async () => {
    const electron = { dialog: { showOpenDialog: () => undefined } }
    const expression = buildEvalExpression(
      withElectronModule(
        'return [arguments[0] === electronApp, typeof electronApp.dialog.showOpenDialog, arg.n]',
      ),
      { n: 7 },
    )
    const result: unknown = await runInNewContext(expression, { require: () => electron })
    expect(result).toEqual([true, 'function', 7])
  })

  it('prefers process.getBuiltinModule over require when resolving electron in main', async () => {
    const builtinElectron = { app: { getVersion: () => '32.0.0' } }
    const seen: { builtin?: string; execPath?: string; moduleId?: string; requireCalled: boolean } =
      {
        requireCalled: false,
      }
    const expression = buildEvalExpression(
      withElectronModule('return electronApp.app.getVersion()'),
      undefined,
    )

    const esmResult: unknown = await runInNewContext(expression, {
      process: {
        execPath: '/opt/Electron',
        getBuiltinModule: (name: string) => {
          seen.builtin = name
          return {
            createRequire: (execPath: string) => {
              seen.execPath = execPath
              return (id: string) => {
                seen.moduleId = id
                return builtinElectron
              }
            },
          }
        },
      },
    })
    expect(esmResult).toBe('32.0.0')
    expect(seen).toEqual({
      builtin: 'module',
      execPath: '/opt/Electron',
      moduleId: 'electron',
      requireCalled: false,
    })

    // When both process.getBuiltinModule and require are present, getBuiltinModule wins.
    const bothResult: unknown = await runInNewContext(expression, {
      process: {
        execPath: '/opt/Electron',
        getBuiltinModule: () => ({
          createRequire: () => () => builtinElectron,
        }),
      },
      require: () => {
        seen.requireCalled = true
        return { app: { getVersion: () => 'fallback' } }
      },
    })
    expect(bothResult).toBe('32.0.0')
    expect(seen.requireCalled).toBe(false)
  })

  it('falls back to require("electron") when process.getBuiltinModule is unavailable', async () => {
    const legacyElectron = { app: { getVersion: () => '31.7.7' } }
    const expression = buildEvalExpression(
      withElectronModule('return electronApp.app.getVersion()'),
      undefined,
    )

    const legacyResult: unknown = await runInNewContext(expression, {
      process: { execPath: '/opt/Electron' },
      require: (id: string) => {
        expect(id).toBe('electron')
        return legacyElectron
      },
    })
    expect(legacyResult).toBe('31.7.7')
  })

  it('uses the builtin-or-require electron loader in windowsList and stop expressions', async () => {
    const { server, transport } = setup({ aliveSequence: [false] })
    const captured: string[] = []
    server.respond('Runtime.evaluate', (params) => {
      const expr = typeof params?.['expression'] === 'string' ? params['expression'] : ''
      if (expr.includes('process.pid')) return { result: { value: 4242 } }
      captured.push(expr)
      if (expr.includes('getAllWindows')) return { result: { value: [] } }
      return { result: { value: true } }
    })
    const session = await transport.inject({ pid: 4242 })
    await session.windowsList()
    await transport.stop(session)

    expect(captured).toHaveLength(2)
    const [windowsExpr, quitExpr] = captured
    if (windowsExpr === undefined || quitExpr === undefined) {
      throw new Error('expected captured windowsList and quit expressions')
    }
    expect(windowsExpr).toContain("process.getBuiltinModule('module')")
    expect(quitExpr).toContain("process.getBuiltinModule('module')")

    let quitCount = 0
    const mockElectron = {
      BrowserWindow: {
        getAllWindows: () => [
          {
            id: 9,
            getTitle: () => 'ESM Window',
            isVisible: () => true,
            isFocused: () => false,
          },
        ],
      },
      app: {
        quit: () => {
          quitCount += 1
        },
      },
    }
    const esmContext = {
      process: {
        execPath: '/opt/Electron',
        getBuiltinModule: () => ({ createRequire: () => () => mockElectron }),
      },
    }
    await expect(runInNewContext(windowsExpr, esmContext)).resolves.toEqual([
      { id: '9', index: 0, title: 'ESM Window', visible: true, focused: false },
    ])
    await expect(runInNewContext(quitExpr, esmContext)).resolves.toBe(true)
    expect(quitCount).toBe(1)

    // Verify fallback path on the same expressions when getBuiltinModule is absent.
    const legacyContext = {
      process: { execPath: '/opt/Electron' },
      require: () => mockElectron,
    }
    await expect(runInNewContext(windowsExpr, legacyContext)).resolves.toEqual([
      { id: '9', index: 0, title: 'ESM Window', visible: true, focused: false },
    ])
    await expect(runInNewContext(quitExpr, legacyContext)).resolves.toBe(true)
    expect(quitCount).toBe(2)
  })

  it('keeps the wrappers intact when the code ends in a line comment', async () => {
    const plain = buildEvalExpression('return arg.n // done', { n: 2 })
    await expect(runInNewContext(plain)).resolves.toBe(2)
    const expression = buildEvalExpression(withElectronModule('return arg.n // done'), { n: 3 })
    const result: unknown = await runInNewContext(expression, { require: () => ({}) })
    expect(result).toBe(3)
  })

  it('declares no surface targeting and refuses a surface-pinned evaluation', async () => {
    const { server, transport } = setup()
    expect(transport.capabilities.supportsSurfaceTargeting).toBe(false)
    expect(transport.capabilities.supportsPinnedEvaluate).toBe(false)
    const session = await transport.inject({ pid: 4242 })
    const before = server.sent.filter((call) => call.method === 'Runtime.evaluate').length
    await expect(
      session.evaluate('renderer', 'return 1;', undefined, { expectedSurfaceId: 'any' }),
    ).rejects.toMatchObject({ code: 'TRANSPORT_UNSUPPORTED' })
    await expect(
      session.evaluate('main', 'return 1;', undefined, { expectedSurfaceId: 'any' }),
    ).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
    expect(server.sent.filter((call) => call.method === 'Runtime.evaluate')).toHaveLength(before)
  })

  it('refuses renderer evaluation with TRANSPORT_UNSUPPORTED', async () => {
    const { transport } = setup()
    const session = await transport.inject({ pid: 4242 })
    await expect(session.evaluate('renderer', 'return 1;')).rejects.toMatchObject({
      code: 'TRANSPORT_UNSUPPORTED',
    })
  })

  it('lists windows through the Electron API in the main process', async () => {
    const { server, transport } = setup()
    server.respond('Runtime.evaluate', (params) => {
      const expr = typeof params?.['expression'] === 'string' ? params['expression'] : ''
      if (expr.includes('process.pid')) return { result: { value: 4242 } }
      if (expr.includes('getAllWindows')) {
        return {
          result: {
            value: [{ id: '1', index: 0, title: 'Main', visible: true, focused: true }],
          },
        }
      }
      return { result: { value: null } }
    })
    const session = await transport.inject({ pid: 4242 })

    await expect(session.windowsList()).resolves.toEqual([
      { id: '1', index: 0, title: 'Main', visible: true, focused: true },
    ])
  })

  it('refuses active-window selection because it has no renderer target', async () => {
    const { transport } = setup()
    const session = await transport.inject({ pid: 4242 })

    await expect(session.activateWindow({ kind: 'index', index: 0 })).rejects.toMatchObject({
      code: 'TRANSPORT_UNSUPPORTED',
    })
  })

  it('buffers main-process console output', async () => {
    const { server, transport } = setup()
    const session = await transport.inject({ pid: 4242 })

    server.emit('node/abc', 'Runtime.consoleAPICalled', {
      type: 'warning',
      args: [{ value: 'main says hi' }],
    })

    const { entries } = await session.consoleLogs()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ type: 'warning', text: 'main says hi' })
  })

  it('interaction and screenshot reject with NOT_IMPLEMENTED (main process only)', async () => {
    const { transport } = setup()
    const session = await transport.inject({ pid: 4242 })
    await expect(session.click('#x')).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' })
    await expect(session.screenshot({ kind: 'index', index: 0 })).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED',
    })
    await expect(session.armFileDialogs([])).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' })
    await expect(session.fileDialogEvents()).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' })
    await expect(session.disarmFileDialogs()).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' })
  })

  it('dispose DETACHES without killing the app; methods reject afterwards', async () => {
    const { transport, killed } = setup({ aliveSequence: [true] })
    const session = await transport.inject({ pid: 4242 })

    await session.dispose()
    await session.dispose()

    expect(killed).toEqual([])
    await expect(session.consoleLogs()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })

  it('detach closes only the inspector session, not the injected app process', async () => {
    const { transport, killed } = setup({ aliveSequence: [true] })
    const session = await transport.inject({ pid: 4242 })

    await expect(session.detach()).resolves.toBeUndefined()
    expect(killed).toEqual([])
    await expect(session.consoleLogs()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })
})

describe('InjectorSession stop', () => {
  it('quits gracefully via the Electron API when the process exits in budget', async () => {
    const { server, transport, killed } = setup({ aliveSequence: [false] })
    const quits: string[] = []
    server.respond('Runtime.evaluate', (params) => {
      const expr = typeof params?.['expression'] === 'string' ? params['expression'] : ''
      if (expr.includes('process.pid')) return { result: { value: 4242 } }
      if (expr.includes('app.quit()')) quits.push(expr)
      return { result: { value: true } }
    })
    const session = await transport.inject({ pid: 4242 })

    await expect(transport.stop(session)).resolves.toEqual({ escalated: false })
    expect(quits).toHaveLength(1)
    expect(killed).toEqual([])
  })

  it('escalates to SIGKILL when the process survives the budget', async () => {
    const { transport, killed } = setup({ aliveSequence: [true, true, true, false] })
    const session = await transport.inject({ pid: 4242 })

    await expect(transport.stop(session, { timeoutMs: 30 })).resolves.toEqual({
      escalated: true,
    })
    expect(killed).toEqual([4242])
  })
})

describe('InjectorSession busy main-thread diagnosis', () => {
  it('diagnoses a timed-out evaluate() as MAIN_THREAD_BUSY with summarized stack and cleans up debugger', async () => {
    const { server, transport } = setup({ evalTimeoutMs: 40, busyProbeTimeoutMs: 300 })
    const session = await transport.inject({ pid: 4242 })

    // Simulate Electron 46: Runtime.evaluate waits while the main thread is busy.
    server.neverReply('Runtime.evaluate')
    server.respond('Debugger.pause', () => {
      queueMicrotask(() => {
        server.emit('node/abc', 'Debugger.paused', {
          reason: 'other',
          callFrames: [
            {
              functionName: 'spinLoop',
              url: 'file:///app/main.js',
              location: { scriptId: '1', lineNumber: 41, columnNumber: 2 },
            },
            {
              functionName: '',
              url: 'file:///app/index.js',
              location: { scriptId: '2', lineNumber: 0, columnNumber: 0 },
            },
          ],
        })
      })
      return {}
    })

    const err = await session.evaluate('main', 'return 1').catch((e: unknown) => e)
    expect(err).toMatchObject({
      code: 'MAIN_THREAD_BUSY',
      details: {
        transport: 'injector',
        method: 'Runtime.evaluate',
        timeoutMs: 40,
        stack: [
          { functionName: 'spinLoop', url: 'file:///app/main.js', lineNumber: 42 },
          { functionName: '(anonymous)', url: 'file:///app/index.js', lineNumber: 1 },
        ],
      },
    })
    expect((err as Error).message).toContain('spinLoop')

    const debuggerMethods = server.sent
      .map((frame) => frame.method)
      .filter((method) => method.startsWith('Debugger.'))
    expect(debuggerMethods).toEqual([
      'Debugger.enable',
      'Debugger.pause',
      'Debugger.resume',
      'Debugger.disable',
    ])
  })

  it('diagnoses a timed-out windowsList() as MAIN_THREAD_BUSY and caps long stacks', async () => {
    const { server, transport } = setup({ evalTimeoutMs: 40, busyProbeTimeoutMs: 300 })
    const session = await transport.inject({ pid: 4242 })

    server.neverReply('Runtime.evaluate')
    const frames = Array.from({ length: 15 }, (_, index) => ({
      functionName: `frame${index}`,
      url: `file:///app/f${index}.js`,
      location: { scriptId: String(index), lineNumber: index },
    }))
    server.respond('Debugger.pause', () => {
      queueMicrotask(() => server.emit('node/abc', 'Debugger.paused', { callFrames: frames }))
      return {}
    })

    const err = await session.windowsList().catch((e: unknown) => e)
    expect(err).toMatchObject({
      code: 'MAIN_THREAD_BUSY',
      details: { totalFrames: 15 },
    })
    const stack = (err as { details?: { stack?: unknown[] } }).details?.stack ?? []
    expect(stack).toHaveLength(10)
    expect(stack[0]).toEqual({ functionName: 'frame0', url: 'file:///app/f0.js', lineNumber: 1 })
  })

  it('re-enables Debugger on a subsequent timeout after Debugger.disable', async () => {
    const { server, transport } = setup({ evalTimeoutMs: 30, busyProbeTimeoutMs: 300 })
    const session = await transport.inject({ pid: 4242 })

    server.neverReply('Runtime.evaluate')
    server.respond('Debugger.pause', () => {
      queueMicrotask(() => {
        server.emit('node/abc', 'Debugger.paused', {
          callFrames: [{ functionName: 'busy', url: 'app.js', location: { lineNumber: 4 } }],
        })
      })
      return {}
    })

    await expect(session.evaluate('main', 'return 1')).rejects.toMatchObject({
      code: 'MAIN_THREAD_BUSY',
    })
    await expect(session.evaluate('main', 'return 2')).rejects.toMatchObject({
      code: 'MAIN_THREAD_BUSY',
    })

    const enables = server.sent.filter((f) => f.method === 'Debugger.enable')
    const disables = server.sent.filter((f) => f.method === 'Debugger.disable')
    expect(enables).toHaveLength(2)
    expect(disables).toHaveLength(2)
  })

  it('coalesces concurrent timeouts into a single debugger probe', async () => {
    const { server, transport } = setup({ evalTimeoutMs: 30, busyProbeTimeoutMs: 300 })
    const session = await transport.inject({ pid: 4242 })

    server.neverReply('Runtime.evaluate')
    server.respond('Debugger.pause', () => {
      setTimeout(() => {
        server.emit('node/abc', 'Debugger.paused', {
          callFrames: [{ functionName: 'heavy', url: 'main.js', location: { lineNumber: 9 } }],
        })
      }, 15)
      return {}
    })

    const [first, second] = await Promise.all([
      session.evaluate('main', 'return 1').catch((e: unknown) => e),
      session.windowsList().catch((e: unknown) => e),
    ])
    expect(first).toMatchObject({ code: 'MAIN_THREAD_BUSY' })
    expect(second).toMatchObject({ code: 'MAIN_THREAD_BUSY' })
    expect(server.sent.filter((f) => f.method === 'Debugger.enable')).toHaveLength(1)
    expect(server.sent.filter((f) => f.method === 'Debugger.disable')).toHaveLength(1)
  })

  it('falls back to original CDP_TIMEOUT when Debugger.paused times out, and still cleans up', async () => {
    const { server, transport } = setup({ evalTimeoutMs: 30, busyProbeTimeoutMs: 50 })
    const session = await transport.inject({ pid: 4242 })

    server.neverReply('Runtime.evaluate')
    // Debugger.pause succeeds, but Debugger.paused never arrives (e.g. hung in native code).
    server.respond('Debugger.pause', () => ({}))

    const err = await session.evaluate('main', 'return 1').catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'CDP_TIMEOUT' })

    const debuggerMethods = server.sent
      .map((frame) => frame.method)
      .filter((method) => method.startsWith('Debugger.'))
    expect(debuggerMethods).toEqual([
      'Debugger.enable',
      'Debugger.pause',
      'Debugger.resume',
      'Debugger.disable',
    ])
  })

  it('falls back to CDP_TIMEOUT when Debugger.enable fails without running cleanup', async () => {
    const { server, transport } = setup({ evalTimeoutMs: 30, busyProbeTimeoutMs: 200 })
    const session = await transport.inject({ pid: 4242 })

    server.neverReply('Runtime.evaluate')
    server.respond('Debugger.enable', () => {
      throw new Error('Debugger domain unavailable')
    })

    await expect(session.evaluate('main', 'return 1')).rejects.toMatchObject({
      code: 'CDP_TIMEOUT',
    })
    const debuggerMethods = server.sent
      .map((frame) => frame.method)
      .filter((method) => method.startsWith('Debugger.'))
    expect(debuggerMethods).toEqual(['Debugger.enable'])
  })

  it('swallows cleanup errors from Debugger.resume and Debugger.disable without masking MAIN_THREAD_BUSY', async () => {
    const { server, transport } = setup({ evalTimeoutMs: 30, busyProbeTimeoutMs: 300 })
    const session = await transport.inject({ pid: 4242 })

    server.neverReply('Runtime.evaluate')
    server.respond('Debugger.pause', () => {
      queueMicrotask(() => {
        server.emit('node/abc', 'Debugger.paused', {
          callFrames: [{ functionName: 'stuck', url: 'app.js', location: { lineNumber: 2 } }],
        })
      })
      return {}
    })
    server.respond('Debugger.resume', () => {
      throw new Error('resume failed')
    })
    server.respond('Debugger.disable', () => {
      throw new Error('disable failed')
    })

    await expect(session.evaluate('main', 'return 1')).rejects.toMatchObject({
      code: 'MAIN_THREAD_BUSY',
      details: {
        stack: [{ functionName: 'stuck', url: 'app.js', lineNumber: 3 }],
      },
    })
  })

  it('does not touch the Debugger domain on non-timeout evaluation failures', async () => {
    const { server, transport } = setup({ evalTimeoutMs: 100, busyProbeTimeoutMs: 100 })
    const session = await transport.inject({ pid: 4242 })

    server.respond('Runtime.evaluate', () => ({
      exceptionDetails: { text: 'Uncaught ReferenceError: nope is not defined' },
    }))

    await expect(session.evaluate('main', 'return nope')).rejects.toMatchObject({
      code: 'EVAL_RUNTIME_ERROR',
    })
    expect(server.sent.filter((f) => f.method.startsWith('Debugger.'))).toEqual([])
  })

  it('skips the busy probe when busyProbeTimeoutMs is 0 without touching Debugger', async () => {
    const { server, transport } = setup({ evalTimeoutMs: 30, busyProbeTimeoutMs: 0 })
    const session = await transport.inject({ pid: 4242 })

    server.neverReply('Runtime.evaluate')

    await expect(session.evaluate('main', 'return 1')).rejects.toMatchObject({
      code: 'CDP_TIMEOUT',
    })
    expect(server.sent.filter((f) => f.method.startsWith('Debugger.'))).toEqual([])
  })

  it('rejects invalid evalTimeoutMs and busyProbeTimeoutMs at construction', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() => new InjectorTransport({ evalTimeoutMs: bad })).toThrowError(
        expect.objectContaining({ code: 'BAD_ARGUMENT' }),
      )
    }
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() => new InjectorTransport({ busyProbeTimeoutMs: bad })).toThrowError(
        expect.objectContaining({ code: 'BAD_ARGUMENT' }),
      )
    }
  })

  it('gives Debugger.resume and Debugger.disable the full cleanup timeout even when busyProbeTimeoutMs is tiny', async () => {
    const server = new FakeCdpServer()
    server.respond('Runtime.evaluate', () => ({ result: { value: 4242 } }))
    const order: string[] = []
    const delayedFactory: WebSocketFactory = (url) => {
      const socket = server.factory(url) as FakeSocket
      const origSend = socket.send.bind(socket)
      socket.send = (raw: string) => {
        const frame = JSON.parse(raw) as { id: number; method: string }
        if (frame.method === 'Debugger.resume' || frame.method === 'Debugger.disable') {
          order.push(`send:${frame.method}`)
          setTimeout(() => {
            order.push(`reply:${frame.method}`)
            socket.fire('message', { data: JSON.stringify({ id: frame.id, result: {} }) })
          }, 60)
          return
        }
        origSend(raw)
      }
      return socket
    }
    const transport = new InjectorTransport({
      wsFactory: delayedFactory,
      fetchJson: async () => [{ title: 'electron[4242]', webSocketDebuggerUrl: NODE_WS }],
      debugProcess: () => undefined,
      evalTimeoutMs: 30,
      busyProbeTimeoutMs: 25,
    })
    const session = await transport.inject({ pid: 4242 })

    server.neverReply('Runtime.evaluate')
    server.respond('Debugger.pause', () => {
      queueMicrotask(() => {
        server.emit('node/abc', 'Debugger.paused', {
          callFrames: [{ functionName: 'spin', url: 'main.js', location: { lineNumber: 0 } }],
        })
      })
      return {}
    })

    await expect(session.evaluate('main', 'return 1')).rejects.toMatchObject({
      code: 'MAIN_THREAD_BUSY',
    })
    expect(order).toEqual([
      'send:Debugger.resume',
      'reply:Debugger.resume',
      'send:Debugger.disable',
      'reply:Debugger.disable',
    ])
  })

  it('declares canRecordVideo: false and rejects startScreencast with NOT_IMPLEMENTED', async () => {
    const { transport } = setup()
    expect(transport.capabilities.canRecordVideo).toBe(false)
    const session = await transport.inject({ pid: 4242 })
    expect(session.startScreencast).toBeTypeOf('function')
    await expect(
      session.startScreencast?.(
        { kind: 'index', index: 0 },
        { quality: 75 },
        { onFrame: () => {} },
      ),
    ).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' })
    await session.dispose()
  })
})
