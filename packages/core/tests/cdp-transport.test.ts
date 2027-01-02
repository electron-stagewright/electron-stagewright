/**
 * Unit tests for the CDP transport's connection pool — driven over an
 * in-memory fake CDP endpoint (an injected WebSocket factory + discovery
 * fetcher), so the protocol semantics are exercised without a real app:
 * pending-map resolution, per-method timeouts, the enabled-domain cache,
 * `awaitPromise` evaluation, console/dialog capture per target, screenshots,
 * graceful stop with SIGKILL escalation, and disconnect cleanup.
 *
 * The real-protocol behaviour against a live Electron app is covered by the
 * `STAGEWRIGHT_E2E`-gated `cdp-attach-smoke.test.ts`.
 */

import { type ChildProcess, type SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vite-plus/test'

import { CDPTransport, type FetchJson } from '../src/transports/cdp.js'
import { asCreatedWindowTarget, pageWebSocketUrl } from '../src/transports/cdp-helpers.js'
import type { ConsoleEntry } from '../src/transports/index.js'
import { runWalk } from '../src/tools/snapshot/inject.js'
import { FakeCdpServer, type FakeSocket, type Json } from './helpers/fake-cdp.js'

const BROWSER_WS = 'ws://127.0.0.1:9222/devtools/browser/b1'
const PAGE_T1_WS = 'ws://127.0.0.1:9222/devtools/page/T1'
const PAGE_T2_WS = 'ws://127.0.0.1:9222/devtools/page/T2'

class FakeChildProcess extends EventEmitter {
  readonly pid = 4242
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly killSignals: NodeJS.Signals[] = []

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killSignals.push(signal)
    this.signalCode = signal
    this.emit('exit', null, signal)
    return true
  }

  exit(code = 0): void {
    this.exitCode = code
    this.emit('exit', code, null)
  }

  asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess
  }
}

interface SetupOptions {
  readonly targets?: readonly Json[]
  readonly methodTimeoutMs?: number
}

function setup(opts: SetupOptions = {}) {
  const server = new FakeCdpServer()
  let targets: readonly Json[] = opts.targets ?? [
    {
      id: 'T1',
      type: 'page',
      title: 'Main',
      url: 'app://index.html',
      webSocketDebuggerUrl: PAGE_T1_WS,
    },
    // Non-page targets (service workers, devtools) must be filtered out.
    { id: 'SW', type: 'service_worker', title: 'sw', url: '', webSocketDebuggerUrl: 'ws://x/sw' },
  ]
  const fetchCalls: string[] = []
  const fetchJson: FetchJson = async (url) => {
    fetchCalls.push(url)
    if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
    if (url.endsWith('/json/list')) return targets
    throw new Error(`unexpected discovery url ${url}`)
  }
  const killed: number[] = []
  const transport = new CDPTransport({
    wsFactory: server.factory,
    fetchJson,
    killProcess: (pid) => killed.push(pid),
    defaultMethodTimeoutMs: opts.methodTimeoutMs ?? 250,
  })
  return {
    server,
    transport,
    killed,
    fetchCalls,
    setTargets: (next: readonly Json[]) => {
      targets = next
    },
  }
}

describe('CDPTransport.attach', () => {
  it('resolves the browser endpoint from /json/version and pools the page targets', async () => {
    const { server, transport } = setup()
    const session = await transport.attach({ port: 9222 })

    expect(session.transport).toBe('cdp')
    // One socket per target: the browser endpoint + the page target.
    expect(server.sockets.map((s) => s.url)).toEqual([BROWSER_WS, PAGE_T1_WS])
    // Capture enabled the Runtime + Page domains on the page target.
    expect(server.sentTo('page/T1', 'Runtime.enable')).toHaveLength(1)
    expect(server.sentTo('page/T1', 'Page.enable')).toHaveLength(1)

    const windows = await session.windowsList()
    expect(windows).toEqual([
      {
        id: 'T1',
        index: 0,
        title: 'Main',
        url: 'app://index.html',
        visible: true,
        focused: true,
      },
    ])
  })

  it('exposes the selected page as the default renderer surface under an opaque id', async () => {
    const { transport } = setup()
    const session = await transport.attach({ port: 9222 })

    const active = await session.activeSurface()
    expect(active).toEqual({
      id: expect.stringMatching(new RegExp(`^${session.id}-surface-\\d+$`)),
      kind: 'other',
      title: 'Main',
      url: 'app://index.html',
      active: true,
      capabilities: {
        snapshot: true,
        interaction: true,
        rendererEval: true,
      },
    })
    await expect(session.surfacesList()).resolves.toEqual([active])
  })

  it('formats IPv6 loopback hosts correctly for port-based discovery', async () => {
    const { transport, fetchCalls } = setup()
    await transport.attach({ port: 9222, host: '::1' })
    expect(fetchCalls[0]).toBe('http://[::1]:9222/json/version')
  })

  it('uses a given cdpUrl directly as the browser endpoint (no /json/version probe)', async () => {
    const { server, transport, fetchCalls } = setup()
    await transport.attach({ cdpUrl: BROWSER_WS })
    expect(server.sockets[0]?.url).toBe(BROWSER_WS)
    expect(fetchCalls).toContain('http://127.0.0.1:9222/json/list')
    expect(fetchCalls.some((u) => u.endsWith('/json/version'))).toBe(false)
  })

  it('derives HTTPS discovery from a secure CDP websocket URL', async () => {
    const { server, transport, fetchCalls } = setup()
    const secureWs = 'wss://localhost:9222/devtools/browser/b1'
    await transport.attach({ cdpUrl: secureWs })
    expect(server.sockets[0]?.url).toBe(secureWs)
    expect(fetchCalls).toContain('https://localhost:9222/json/list')
    expect(fetchCalls.some((u) => u.endsWith('/json/version'))).toBe(false)
  })

  it('rejects with CDP_DISCONNECTED when the discovery endpoint is unreachable', async () => {
    const { transport } = setup()
    const failing = new CDPTransport({
      wsFactory: setup().server.factory,
      fetchJson: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    await expect(failing.attach({ port: 1 })).rejects.toMatchObject({ code: 'CDP_DISCONNECTED' })
    expect(transport).toBeDefined()
  })
})

describe('CDPTransport.launch', () => {
  it('owns a packaged macOS launch, applies safe automation switches, and rejects detach', async () => {
    const server = new FakeCdpServer()
    const child = new FakeChildProcess()
    const spawnCalls: Array<{
      readonly command: string
      readonly args: readonly string[]
      readonly options: unknown
    }> = []
    const fetchJson: FetchJson = async (url) => {
      if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
      if (url.endsWith('/json/list')) {
        return [
          {
            id: 'T1',
            type: 'page',
            title: 'Packaged',
            url: 'app://packaged.html',
            webSocketDebuggerUrl: PAGE_T1_WS,
          },
        ]
      }
      throw new Error(`unexpected discovery url ${url}`)
    }
    const transport = new CDPTransport({
      wsFactory: server.factory,
      fetchJson,
      platform: 'darwin',
      reserveLoopbackPort: async () => 9333,
      spawnProcess: (command, args, options) => {
        spawnCalls.push({ command, args, options })
        return child.asChildProcess()
      },
      killProcess: () => {
        child.kill('SIGKILL')
      },
      defaultMethodTimeoutMs: 250,
    })
    server.respond('Browser.close', () => {
      queueMicrotask(() => child.exit(0))
      return {}
    })

    const session = await transport.launch({
      executablePath: '/Applications/Packaged.app/Contents/MacOS/Packaged',
      args: ['--app-mode=test'],
      env: { APP_ENV: 'test' },
      credentialStore: 'testing',
    })

    expect(spawnCalls).toHaveLength(1)
    expect(spawnCalls[0]).toMatchObject({
      command: '/Applications/Packaged.app/Contents/MacOS/Packaged',
      args: [
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=9333',
        '--use-mock-keychain',
        '--app-mode=test',
      ],
      options: {
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
        env: expect.objectContaining({ APP_ENV: 'test' }),
      },
    })
    await expect(session.windowsList()).resolves.toEqual([
      {
        id: 'T1',
        index: 0,
        title: 'Packaged',
        url: 'app://packaged.html',
        visible: true,
        focused: true,
      },
    ])
    await expect(session.detach()).rejects.toMatchObject({
      code: 'TRANSPORT_UNSUPPORTED',
    })
    await expect(transport.stop(session, { timeoutMs: 100 })).resolves.toEqual({
      escalated: false,
    })
    expect(child.killSignals).toEqual([])
  })

  it('adds the Linux basic store by default, respects an explicit store, and supports system mode', async () => {
    const launches: readonly {
      readonly options: Parameters<CDPTransport['launch']>[0]
      readonly expectedStoreArg: string | undefined
      readonly expectedLaunchSwitches: readonly string[]
    }[] = [
      {
        options: { executablePath: '/opt/App/app' },
        expectedStoreArg: '--password-store=basic',
        expectedLaunchSwitches: ['--password-store=basic'],
      },
      {
        options: {
          executablePath: '/opt/App/app',
          args: ['--password-store=gnome-libsecret'],
        },
        expectedStoreArg: '--password-store=gnome-libsecret',
        expectedLaunchSwitches: [],
      },
      {
        options: {
          executablePath: '/opt/App/app',
          credentialStore: 'system',
        },
        expectedStoreArg: undefined,
        expectedLaunchSwitches: [],
      },
    ]

    for (const scenario of launches) {
      const server = new FakeCdpServer()
      const child = new FakeChildProcess()
      let spawnedArgs: readonly string[] = []
      const transport = new CDPTransport({
        wsFactory: server.factory,
        platform: 'linux',
        reserveLoopbackPort: async () => 9333,
        spawnProcess: (_command, args) => {
          spawnedArgs = args
          return child.asChildProcess()
        },
        fetchJson: async (url) =>
          url.endsWith('/json/version')
            ? { webSocketDebuggerUrl: BROWSER_WS }
            : [
                {
                  id: 'T1',
                  type: 'page',
                  title: 'Packaged',
                  url: 'app://packaged.html',
                  webSocketDebuggerUrl: PAGE_T1_WS,
                },
              ],
      })
      const session = await transport.launch(scenario.options)
      const storeArgs = spawnedArgs.filter((arg) => arg.startsWith('--password-store='))
      expect(storeArgs).toEqual(
        scenario.expectedStoreArg === undefined ? [] : [scenario.expectedStoreArg],
      )
      // CDP never adds --no-sandbox, so second-instance must not replay one.
      expect(session.launchSwitches).toEqual(scenario.expectedLaunchSwitches)
      child.exit(0)
      await session.dispose()
    }
  })

  it('adds no credential-store switch on Windows', async () => {
    const server = new FakeCdpServer()
    const child = new FakeChildProcess()
    let spawnedArgs: readonly string[] = []
    const transport = new CDPTransport({
      wsFactory: server.factory,
      platform: 'win32',
      reserveLoopbackPort: async () => 9333,
      spawnProcess: (_command, args) => {
        spawnedArgs = args
        return child.asChildProcess()
      },
      fetchJson: async (url) =>
        url.endsWith('/json/version')
          ? { webSocketDebuggerUrl: BROWSER_WS }
          : [
              {
                id: 'T1',
                type: 'page',
                title: 'Packaged',
                url: 'app://packaged.html',
                webSocketDebuggerUrl: PAGE_T1_WS,
              },
            ],
    })

    const session = await transport.launch({ executablePath: 'C:\\Program Files\\App\\App.exe' })
    expect(spawnedArgs.some((arg) => arg.startsWith('--password-store'))).toBe(false)
    expect(spawnedArgs).not.toContain('--use-mock-keychain')
    child.exit(0)
    await session.dispose()
  })

  it('rejects caller-supplied remote-debugging switches before spawning', async () => {
    let spawned = false
    const transport = new CDPTransport({
      reserveLoopbackPort: async () => 9333,
      spawnProcess: () => {
        spawned = true
        return new FakeChildProcess().asChildProcess()
      },
    })

    await expect(
      transport.launch({
        executablePath: '/opt/App/app',
        args: ['--remote-debugging-port=9222'],
      }),
    ).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
    expect(spawned).toBe(false)
  })

  it('reports LAUNCH_FAILED when a loopback debugging port cannot be reserved', async () => {
    let spawned = false
    const transport = new CDPTransport({
      reserveLoopbackPort: async () => {
        throw new Error('address unavailable')
      },
      spawnProcess: () => {
        spawned = true
        return new FakeChildProcess().asChildProcess()
      },
    })

    await expect(transport.launch({ executablePath: '/opt/App/app' })).rejects.toMatchObject({
      code: 'LAUNCH_FAILED',
    })
    expect(spawned).toBe(false)
  })

  it('kills a packaged process when no CDP page appears before the bounded timeout', async () => {
    const child = new FakeChildProcess()
    const transport = new CDPTransport({
      reserveLoopbackPort: async () => 9333,
      spawnProcess: () => child.asChildProcess(),
      fetchJson: async () => {
        throw new Error('ECONNREFUSED')
      },
      launchPollIntervalMs: 1,
    })

    await expect(
      transport.launch({ executablePath: '/opt/App/app', timeoutMs: 10 }),
    ).rejects.toMatchObject({ code: 'LAUNCH_TIMEOUT' })
    expect(child.signalCode).toBe('SIGKILL')
  })

  it('recomputes the remaining launch budget between sequential discovery probes', async () => {
    const child = new FakeChildProcess()
    const probeBudgets: number[] = []
    let now = 1_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const transport = new CDPTransport({
        reserveLoopbackPort: async () => 9333,
        spawnProcess: () => child.asChildProcess(),
        fetchJson: async (url, timeoutMs) => {
          probeBudgets.push(timeoutMs)
          if (url.endsWith('/json/version')) {
            now += 7
            return { webSocketDebuggerUrl: BROWSER_WS }
          }
          now += 4
          return []
        },
      })

      await expect(
        transport.launch({ executablePath: '/opt/App/app', timeoutMs: 10 }),
      ).rejects.toMatchObject({
        code: 'LAUNCH_TIMEOUT',
        details: expect.objectContaining({ timeout_ms: 10 }),
      })
      expect(probeBudgets).toEqual([10, 3])
      expect(child.signalCode).toBe('SIGKILL')
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('reports LAUNCH_FAILED when the packaged process exits before CDP is ready', async () => {
    const child = new FakeChildProcess()
    const transport = new CDPTransport({
      reserveLoopbackPort: async () => 9333,
      spawnProcess: () => {
        queueMicrotask(() => child.exit(7))
        return child.asChildProcess()
      },
      fetchJson: async () => {
        throw new Error('not ready')
      },
      launchPollIntervalMs: 1,
    })

    await expect(
      transport.launch({ executablePath: '/opt/App/app', timeoutMs: 100 }),
    ).rejects.toMatchObject({
      code: 'LAUNCH_FAILED',
      details: expect.objectContaining({ exit_code: 7 }),
    })
  })

  it('reports an asynchronous spawn error and reaps the failed child handle', async () => {
    const child = new FakeChildProcess()
    const transport = new CDPTransport({
      reserveLoopbackPort: async () => 9333,
      spawnProcess: () => {
        queueMicrotask(() => child.emit('error', new Error('spawn EACCES')))
        return child.asChildProcess()
      },
      fetchJson: async () => {
        throw new Error('not ready')
      },
      launchPollIntervalMs: 1,
    })

    await expect(
      transport.launch({ executablePath: '/opt/App/app', timeoutMs: 100 }),
    ).rejects.toMatchObject({
      code: 'LAUNCH_FAILED',
      message: expect.stringContaining('spawn EACCES'),
    })
    expect(child.signalCode).toBe('SIGKILL')
  })

  it('escalates when Browser.close replies but the owned packaged process does not exit', async () => {
    const server = new FakeCdpServer()
    const child = new FakeChildProcess()
    const transport = new CDPTransport({
      wsFactory: server.factory,
      reserveLoopbackPort: async () => 9333,
      spawnProcess: () => child.asChildProcess(),
      fetchJson: async (url) =>
        url.endsWith('/json/version')
          ? { webSocketDebuggerUrl: BROWSER_WS }
          : [
              {
                id: 'T1',
                type: 'page',
                title: 'Packaged',
                url: 'app://packaged.html',
                webSocketDebuggerUrl: PAGE_T1_WS,
              },
            ],
    })
    server.respond('Browser.close', () => ({}))
    const session = await transport.launch({ executablePath: '/opt/App/app' })

    await expect(transport.stop(session, { timeoutMs: 10 })).resolves.toEqual({
      escalated: true,
    })
    expect(child.signalCode).toBe('SIGKILL')
  })

  it.each([
    ['darwin', true],
    ['linux', true],
    ['win32', false],
  ] as const)(
    'on %s spawns detached=%s and force-kills the whole tree before the pid',
    async (platform, detached) => {
      const server = new FakeCdpServer()
      const child = new FakeChildProcess()
      const spawned: SpawnOptions[] = []
      const trees: number[] = []
      const transport = new CDPTransport({
        platform,
        wsFactory: server.factory,
        reserveLoopbackPort: async () => 9333,
        spawnProcess: (_command, _args, options) => {
          spawned.push(options)
          return child.asChildProcess()
        },
        killProcessTree: async (pid) => {
          trees.push(pid)
          child.kill('SIGKILL')
          return true
        },
        fetchJson: async (url) =>
          url.endsWith('/json/version')
            ? { webSocketDebuggerUrl: BROWSER_WS }
            : [
                {
                  id: 'T1',
                  type: 'page',
                  title: 'Packaged',
                  url: 'app://packaged.html',
                  webSocketDebuggerUrl: PAGE_T1_WS,
                },
              ],
      })
      const session = await transport.launch({ executablePath: '/opt/App/app' })
      expect(spawned[0]?.detached).toBe(detached)

      await transport.forceKill(session)
      expect(trees).toEqual([4242])
      expect(child.killSignals).toEqual(['SIGKILL'])
    },
  )

  it('force-kills and reaps an owned packaged process without a graceful close', async () => {
    const server = new FakeCdpServer()
    const child = new FakeChildProcess()
    const transport = new CDPTransport({
      wsFactory: server.factory,
      reserveLoopbackPort: async () => 9333,
      spawnProcess: () => child.asChildProcess(),
      fetchJson: async (url) =>
        url.endsWith('/json/version')
          ? { webSocketDebuggerUrl: BROWSER_WS }
          : [
              {
                id: 'T1',
                type: 'page',
                title: 'Packaged',
                url: 'app://packaged.html',
                webSocketDebuggerUrl: PAGE_T1_WS,
              },
            ],
    })
    const session = await transport.launch({ executablePath: '/opt/App/app' })

    await expect(transport.forceKill(session)).resolves.toBeUndefined()
    expect(child.signalCode).toBe('SIGKILL')
    expect(server.sentTo('browser/b1', 'Browser.close')).toHaveLength(0)
  })
})

describe('CDP evaluation (pending map + awaitPromise + domain cache)', () => {
  it('sends the full walker source only for the first marker miss', async () => {
    const { server, transport } = setup()
    let evaluations = 0
    server.respond('Runtime.evaluate', () => {
      evaluations += 1
      return {
        result: { value: evaluations === 1 ? null : { schemaVersion: 1, entries: [], meta: {} } },
      }
    })
    const session = await transport.attach({ port: 9222 })
    const bundle = `globalThis.__stagewrightWalk = () => ({ schemaVersion: 1, entries: [], meta: {} });\n/*${'x'.repeat(30_000)}*/`

    for (let i = 0; i < 30; i++) {
      await runWalk(session, bundle, {})
    }

    const expressions = server
      .sentTo('page/T1', 'Runtime.evaluate')
      .map((frame) => String(frame.params?.['expression']))
    expect(expressions).toHaveLength(31)
    expect(expressions[0]).not.toContain(bundle)
    expect(expressions[1]).toContain(bundle)
    expect(expressions.slice(2).every((expression) => !expression.includes(bundle))).toBe(true)

    const sentBytes = expressions.reduce(
      (total, expression) => total + Buffer.byteLength(expression),
      0,
    )
    const fullEveryTimeBytes = Buffer.byteLength(expressions[1] ?? '') * 30
    expect(sentBytes).toBeLessThanOrEqual(fullEveryTimeBytes * 0.2)
  })

  it('switches the active renderer target for following implicit calls', async () => {
    const { server, transport } = setup({
      targets: [
        {
          id: 'T1',
          type: 'page',
          title: 'Main',
          url: 'app://main.html',
          webSocketDebuggerUrl: PAGE_T1_WS,
        },
        {
          id: 'T2',
          type: 'page',
          title: 'Preferences',
          url: 'app://preferences.html',
          webSocketDebuggerUrl: PAGE_T2_WS,
        },
      ],
    })
    server.respond('Runtime.evaluate', () => ({ result: { value: 'ok' } }))
    const session = await transport.attach({ port: 9222 })

    const switching = session.activateWindow({ kind: 'title', pattern: 'Preferences' })
    // The renderer action deliberately starts before activation resolves. It
    // must wait for the queued selection rather than race the old target.
    const evaluating = session.evaluate('renderer', 'return "ok";')
    await expect(switching).resolves.toMatchObject({
      id: 'T2',
      index: 1,
      focused: true,
    })
    await expect(evaluating).resolves.toBe('ok')
    expect(server.sentTo('page/T2', 'Runtime.evaluate')).toHaveLength(1)
    expect(server.sentTo('page/T1', 'Runtime.evaluate')).toHaveLength(0)
    await expect(session.windowsList()).resolves.toEqual([
      {
        id: 'T1',
        index: 0,
        title: 'Main',
        url: 'app://main.html',
        visible: true,
        focused: false,
      },
      {
        id: 'T2',
        index: 1,
        title: 'Preferences',
        url: 'app://preferences.html',
        visible: true,
        focused: true,
      },
    ])
  })

  it('evaluates in the renderer via Runtime.evaluate with awaitPromise + returnByValue', async () => {
    const { server, transport } = setup()
    server.respond('Runtime.evaluate', (params) => {
      expect(params).toMatchObject({ awaitPromise: true, returnByValue: true })
      expect(String(params?.['expression'])).toContain('return 40 + arg.delta;')
      expect(String(params?.['expression'])).toContain('{"delta":2}')
      return { result: { value: 42 } }
    })
    const session = await transport.attach({ port: 9222 })

    await expect(
      session.evaluate('renderer', 'return 40 + arg.delta;', { delta: 2 }),
    ).resolves.toBe(42)
    // The eval went to the PAGE socket, not the browser endpoint.
    expect(server.sentTo('page/T1', 'Runtime.evaluate')).toHaveLength(1)
    expect(server.sentTo('browser/b1', 'Runtime.evaluate')).toHaveLength(0)
  })

  it('refuses main eval without sending it to the browser endpoint', async () => {
    const { server, transport } = setup()
    const session = await transport.attach({ port: 9222 })

    expect(transport.capabilities.supportsMainEval).toBe(false)
    await expect(session.evaluate('main', 'return 1;')).rejects.toMatchObject({
      code: 'TRANSPORT_UNSUPPORTED',
      details: { capability: 'supportsMainEval' },
    })
    expect(server.sentTo('browser/b1', 'Runtime.evaluate')).toHaveLength(0)
  })

  it('sends each domain enable exactly once per connection (enabled-domain cache)', async () => {
    const { server, transport } = setup()
    server.respond('Runtime.evaluate', () => ({ result: { value: 1 } }))
    const session = await transport.attach({ port: 9222 })

    await session.evaluate('renderer', 'return 1;')
    await session.evaluate('renderer', 'return 1;')
    await session.evaluate('renderer', 'return 1;')

    expect(server.sentTo('page/T1', 'Runtime.enable')).toHaveLength(1)
  })

  it('maps exceptionDetails to EVAL_RUNTIME_ERROR', async () => {
    const { server, transport } = setup()
    server.respond('Runtime.evaluate', () => ({
      exceptionDetails: { exception: { description: 'ReferenceError: nope is not defined' } },
    }))
    const session = await transport.attach({ port: 9222 })

    await expect(session.evaluate('renderer', 'return nope;')).rejects.toMatchObject({
      code: 'EVAL_RUNTIME_ERROR',
    })
  })

  it('maps a CDP protocol error frame to INTERNAL_ERROR naming the method', async () => {
    const { server, transport } = setup()
    server.respond('Runtime.evaluate', () => {
      throw new Error('Invalid expression')
    })
    const session = await transport.attach({ port: 9222 })

    const failure = await session.evaluate('renderer', 'return 1;').catch((e: unknown) => e)
    expect(failure).toMatchObject({ code: 'INTERNAL_ERROR' })
    expect(String((failure as Error).message)).toContain('Runtime.evaluate')
  })

  it('rejects with CDP_TIMEOUT when a method never responds (per-method timeout)', async () => {
    const { server, transport } = setup({ methodTimeoutMs: 60 })
    server.neverReply('Runtime.evaluate')
    const session = await transport.attach({ port: 9222 })

    await expect(session.evaluate('renderer', 'return 1;')).rejects.toMatchObject({
      code: 'CDP_TIMEOUT',
    })
  })

  it('rejects pending calls with CDP_DISCONNECTED when the socket closes mid-call', async () => {
    const { server, transport } = setup({ methodTimeoutMs: 5000 })
    server.neverReply('Runtime.evaluate')
    const session = await transport.attach({ port: 9222 })

    const pending = session.evaluate('renderer', 'return 1;')
    // Let the send park in the pending map before dropping the socket.
    await new Promise((resolve) => setTimeout(resolve, 10))
    server.closeSockets('page/T1')

    await expect(pending).rejects.toMatchObject({ code: 'CDP_DISCONNECTED' })
  })
})

describe('CDP console + dialog capture', () => {
  it('buffers consoleAPICalled events attributed to their target id', async () => {
    const { server, transport } = setup()
    const session = await transport.attach({ port: 9222 })

    server.emit('page/T1', 'Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ value: 'hello' }, { value: 42 }, { description: 'DOMObject' }],
    })

    const { entries, overflowed } = await session.consoleLogs()
    expect(overflowed).toBe(0)
    expect(
      entries.map((e: ConsoleEntry) => ({ type: e.type, text: e.text, windowId: e.windowId })),
    ).toEqual([{ type: 'log', text: 'hello 42 DOMObject', windowId: 'T1' }])
  })

  it('captures Runtime.exceptionThrown as pageerror with location and preserves V8 timestamps', async () => {
    const { server, transport } = setup()
    const session = await transport.attach({ port: 9222 })
    const historicalTs = Date.now() - 10_000

    server.emit('page/T1', 'Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ value: 'replayed console error' }],
      timestamp: historicalTs,
    })
    server.emit('page/T1', 'Runtime.exceptionThrown', {
      timestamp: historicalTs + 50,
      exceptionDetails: {
        text: 'Uncaught',
        url: 'app://index.js',
        lineNumber: 12,
        columnNumber: 4,
        exception: { description: 'ReferenceError: missing is not defined' },
      },
    })

    const { entries, clearGeneration } = await session.consoleLogs()
    expect(clearGeneration).toBe(0)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      type: 'error',
      text: 'replayed console error',
      timestamp: historicalTs,
      windowId: 'T1',
    })
    expect(entries[1]).toMatchObject({
      type: 'pageerror',
      text: 'ReferenceError: missing is not defined',
      timestamp: historicalTs + 50,
      windowId: 'T1',
      location: { url: 'app://index.js', line: 12, column: 4 },
    })
  })

  it('reports inFlightNetworkCount as undefined when unarmed and counts active + pending body-capture requests when armed', async () => {
    const server = new FakeCdpServer()
    let releaseBody: (() => void) | undefined
    const fetchJson: FetchJson = async (url) => {
      if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
      if (url.endsWith('/json/list')) {
        return [
          {
            id: 'T1',
            type: 'page',
            title: 'Main',
            url: 'app://index.html',
            webSocketDebuggerUrl: PAGE_T1_WS,
          },
        ]
      }
      throw new Error(`unexpected discovery url ${url}`)
    }
    const transport = new CDPTransport({
      wsFactory: (url) => {
        const socket = server.factory(url) as FakeSocket
        return {
          close: () => socket.close(),
          addEventListener: (type, listener) => socket.addEventListener(type, listener),
          send: (raw: string) => {
            const frame = JSON.parse(raw) as { id: number; method: string }
            if (frame.method === 'Network.getResponseBody') {
              releaseBody = () =>
                socket.fire('message', {
                  data: JSON.stringify({
                    id: frame.id,
                    result: { body: '{"err":true}', base64Encoded: false },
                  }),
                })
              return
            }
            socket.send(raw)
          },
        }
      },
      fetchJson,
      killProcess: () => undefined,
      defaultMethodTimeoutMs: 500,
    })
    const session = await transport.attach({ port: 9222 })
    expect(session.inFlightNetworkCount?.()).toBeUndefined()

    await session.startNetworkCapture({ urls: ['/api/'], captureBodies: true })
    expect(session.inFlightNetworkCount?.()).toBe(0)

    // Pre-existing request before sinceMs
    server.emit('page/T1', 'Network.requestWillBeSent', {
      requestId: 'R-old',
      request: { url: 'https://app.test/api/stream', method: 'GET' },
      timestamp: 1,
    })
    const sinceMs = Date.now() + 5
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(session.inFlightNetworkCount?.()).toBe(1)
    expect(session.inFlightNetworkCount?.(sinceMs)).toBe(0)

    // Triggered request with async getResponseBody
    server.emit('page/T1', 'Network.requestWillBeSent', {
      requestId: 'R-new',
      request: { url: 'https://app.test/api/fail', method: 'POST' },
      timestamp: 2,
    })
    server.emit('page/T1', 'Network.responseReceived', {
      requestId: 'R-new',
      response: { status: 500, headers: { 'content-type': 'application/json' } },
    })
    expect(session.inFlightNetworkCount?.(sinceMs)).toBe(1)

    // loadingFinished removes from #inflight but body read is still pending -> count must remain 1!
    server.emit('page/T1', 'Network.loadingFinished', { requestId: 'R-new', timestamp: 2.1 })
    await vi.waitFor(() => {
      expect(releaseBody).toBeDefined()
    })
    expect(session.inFlightNetworkCount?.(sinceMs)).toBe(1)
    expect((await session.networkEvents()).events).toHaveLength(0)

    releaseBody?.()
    await vi.waitFor(async () => {
      expect((await session.networkEvents()).events).toHaveLength(1)
    })
    expect(session.inFlightNetworkCount?.(sinceMs)).toBe(0)

    // clearGeneration advances on networkEvents({ clear: true }) and stopNetworkCapture().
    const beforeClear = await session.networkEvents({ clear: true })
    const afterClear = await session.networkEvents()
    expect(afterClear.clearGeneration).toBeGreaterThan(beforeClear.clearGeneration ?? -1)

    // Target destroyed while body read is still pending -> inFlightNetworkCount drops to 0 IMMEDIATELY (before microtasks drain).
    releaseBody = undefined
    server.emit('page/T1', 'Network.requestWillBeSent', {
      requestId: 'R-drop',
      request: { url: 'https://app.test/api/drop', method: 'GET' },
      timestamp: 3,
    })
    server.emit('page/T1', 'Network.responseReceived', {
      requestId: 'R-drop',
      response: { status: 500, headers: { 'content-type': 'application/json' } },
    })
    server.emit('page/T1', 'Network.loadingFinished', { requestId: 'R-drop', timestamp: 3.1 })
    await vi.waitFor(() => {
      expect(releaseBody).toBeDefined()
    })
    // Both R-old (in #inflight) and R-drop (in #pendingRecordings) are counted before T1 is destroyed.
    expect(session.inFlightNetworkCount?.(sinceMs)).toBe(1)
    expect(session.inFlightNetworkCount?.()).toBe(2)
    server.emit('browser/b1', 'Target.targetDestroyed', { targetId: 'T1' })
    // Synchronously right after targetDestroyed (no await/flush!) -> both #inflight and #pendingRecordings are swept.
    expect(session.inFlightNetworkCount?.()).toBe(0)

    // Reconnect after browser socket drop clears any pending body-capture recordings as well.
    server.closeSockets('browser')
    await session.windowsList()
    releaseBody = undefined
    server.emit('page/T1', 'Network.requestWillBeSent', {
      requestId: 'R-rec',
      request: { url: 'https://app.test/api/rec', method: 'GET' },
      timestamp: 4,
    })
    server.emit('page/T1', 'Network.responseReceived', {
      requestId: 'R-rec',
      response: { status: 500, headers: { 'content-type': 'application/json' } },
    })
    server.emit('page/T1', 'Network.loadingFinished', { requestId: 'R-rec', timestamp: 4.1 })
    await vi.waitFor(() => {
      expect(releaseBody).toBeDefined()
    })
    expect(session.inFlightNetworkCount?.()).toBe(1)
    server.closeSockets('browser')
    expect(session.inFlightNetworkCount?.()).toBe(0)

    await session.stopNetworkCapture()
    expect(session.inFlightNetworkCount?.()).toBeUndefined()
  })

  it('keeps buffered diagnostics readable after the browser disconnects', async () => {
    const { server, transport } = setup()
    const session = await transport.attach({ port: 9222 })
    server.emit('page/T1', 'Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ value: 'crash' }],
    })

    server.closeSockets('browser')
    // Keep the endpoint down so the reconnect on the next app-touching call fails.
    server.refuseConnections = true

    await expect(session.consoleLogs()).resolves.toMatchObject({
      entries: [{ type: 'error', text: 'crash' }],
    })
    await expect(session.dialogEvents()).resolves.toMatchObject({ entries: [] })
    await expect(session.networkEvents()).resolves.toMatchObject({ events: [] })
    await expect(session.evaluate('renderer', 'return 1;')).rejects.toMatchObject({
      code: 'CDP_DISCONNECTED',
    })
  })

  it('auto-responds to javascriptDialogOpening per the policy and records the event', async () => {
    const { server, transport } = setup()
    const handled: Json[] = []
    server.respond('Page.handleJavaScriptDialog', (params) => {
      handled.push(params ?? {})
      return {}
    })
    const session = await transport.attach({ port: 9222 })

    // Default policy dismisses so the renderer can never hang.
    server.emit('page/T1', 'Page.javascriptDialogOpening', { type: 'confirm', message: 'sure?' })
    await new Promise((resolve) => setTimeout(resolve, 10))

    await session.setDialogPolicy({ action: 'accept', promptText: 'LIC-1' })
    server.emit('page/T1', 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'key?',
      defaultPrompt: 'x',
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(handled).toEqual([{ accept: false }, { accept: true, promptText: 'LIC-1' }])
    const { entries } = await session.dialogEvents()
    expect(entries[0]).toMatchObject({ type: 'confirm', action: 'dismiss', windowId: 'T1' })
    expect(entries[1]).toMatchObject({
      type: 'prompt',
      action: 'accept',
      promptText: 'LIC-1',
      defaultValue: 'x',
    })
  })
})

describe('CDP live target discovery', () => {
  it('enables Target.setDiscoverTargets on attach and eagerly hooks dialogs and console on new page targets', async () => {
    const { server, transport } = setup()
    const handled: { readonly url: string; readonly params: Json }[] = []
    server.respond('Page.handleJavaScriptDialog', (params, url) => {
      handled.push({ url, params: params ?? {} })
      return {}
    })
    const session = await transport.attach({ port: 9222 })

    expect(server.sentTo('browser/b1', 'Target.setDiscoverTargets')).toEqual([
      { url: BROWSER_WS, method: 'Target.setDiscoverTargets', params: { discover: true } },
    ])

    // A second window opens after attach; no tool touches it before it logs and opens a dialog.
    server.emit('browser/b1', 'Target.targetCreated', {
      targetInfo: {
        targetId: 'T2',
        type: 'page',
        title: 'Popup',
        url: 'app://popup.html',
      },
    })
    await vi.waitFor(() => {
      expect(server.sentTo('page/T2', 'Page.enable')).toHaveLength(1)
      expect(server.sentTo('page/T2', 'Runtime.enable')).toHaveLength(1)
    })

    server.emit('page/T2', 'Runtime.consoleAPICalled', {
      type: 'warn',
      args: [{ value: 'from-popup' }],
    })
    server.emit('page/T2', 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'leave popup?',
    })
    await vi.waitFor(() => {
      expect(handled).toHaveLength(1)
    })

    expect(handled[0]).toEqual({ url: PAGE_T2_WS, params: { accept: false } })
    const logs = await session.consoleLogs()
    expect(logs.entries).toContainEqual(
      expect.objectContaining({ type: 'warn', text: 'from-popup', windowId: 'T2' }),
    )
    const dialogs = await session.dialogEvents()
    expect(dialogs.entries).toContainEqual(
      expect.objectContaining({
        type: 'confirm',
        message: 'leave popup?',
        action: 'dismiss',
        windowId: 'T2',
      }),
    )
  })

  it('eagerly attaches capture to newly created webview targets', async () => {
    const { server, transport } = setup()
    const session = await transport.attach({ port: 9222 })

    server.emit('browser/b1', 'Target.targetCreated', {
      targetInfo: {
        targetId: 'WV1',
        type: 'webview',
        title: 'Guest',
        url: 'https://guest.example/',
      },
    })
    await vi.waitFor(() => {
      expect(server.sentTo('page/WV1', 'Page.enable')).toHaveLength(1)
      expect(server.sentTo('page/WV1', 'Runtime.enable')).toHaveLength(1)
    })

    server.emit('page/WV1', 'Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ value: 'guest-ready' }],
    })
    const logs = await session.consoleLogs()
    expect(logs.entries).toContainEqual(
      expect.objectContaining({ type: 'log', text: 'guest-ready', windowId: 'WV1' }),
    )
  })

  it('ignores non-window targets and malformed targetCreated payloads', async () => {
    const { server, transport } = setup()
    await transport.attach({ port: 9222 })
    const initialSockets = server.sockets.length

    for (const type of [
      'worker',
      'service_worker',
      'shared_worker',
      'iframe',
      'background_page',
      'other',
      'browser',
    ]) {
      server.emit('browser/b1', 'Target.targetCreated', {
        targetInfo: { targetId: `non-${type}`, type, title: '', url: '' },
      })
    }
    server.emit('browser/b1', 'Target.targetCreated', {})
    server.emit('browser/b1', 'Target.targetCreated', {
      targetInfo: { targetId: '', type: 'page' },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(server.sockets).toHaveLength(initialSockets)
  })

  it('deduplicates targets already pooled from /json/list when targetCreated replays them', async () => {
    const { server, transport } = setup()
    await transport.attach({ port: 9222 })

    server.emit('browser/b1', 'Target.targetCreated', {
      targetInfo: { targetId: 'T1', type: 'page', title: 'Main', url: 'app://index.html' },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(server.sockets.filter((s) => s.url === PAGE_T1_WS)).toHaveLength(1)
  })

  it('tolerates Target.setDiscoverTargets errors during attach', async () => {
    const { server, transport } = setup()
    server.respond('Target.setDiscoverTargets', () => {
      throw new Error('Target domain unavailable')
    })

    const session = await transport.attach({ port: 9222 })
    await expect(session.windowsList()).resolves.toHaveLength(1)
  })

  it('survives a single new target failing to open without breaking the session', async () => {
    const server = new FakeCdpServer()
    const fetchJson: FetchJson = async (url) => {
      if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
      if (url.endsWith('/json/list')) {
        return [
          {
            id: 'T1',
            type: 'page',
            title: 'Main',
            url: 'app://index.html',
            webSocketDebuggerUrl: PAGE_T1_WS,
          },
        ]
      }
      throw new Error(`unexpected discovery url ${url}`)
    }
    const transport = new CDPTransport({
      wsFactory: (url) => {
        const prev = server.refuseConnections
        if (url.includes('page/BAD')) server.refuseConnections = true
        const socket = server.factory(url)
        server.refuseConnections = prev
        return socket
      },
      fetchJson,
      killProcess: () => {},
      defaultMethodTimeoutMs: 250,
    })
    server.respond('Runtime.evaluate', () => ({ result: { value: 'alive' } }))

    const session = await transport.attach({ port: 9222 })
    server.emit('browser/b1', 'Target.targetCreated', {
      targetInfo: { targetId: 'BAD', type: 'page', title: 'Gone', url: 'about:blank' },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    // Existing target and later targets remain fully usable.
    await expect(session.evaluate('renderer', 'return "alive";')).resolves.toBe('alive')
    server.emit('browser/b1', 'Target.targetCreated', {
      targetInfo: { targetId: 'T2', type: 'page', title: 'Good', url: 'app://good.html' },
    })
    await vi.waitFor(() => {
      expect(server.sentTo('page/T2', 'Page.enable')).toHaveLength(1)
    })
  })

  it('closes pooled and in-flight sockets on targetDestroyed and ignores events after detach', async () => {
    const server = new FakeCdpServer()
    let heldOpen: (() => void) | undefined
    const fetchJson: FetchJson = async (url) => {
      if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
      if (url.endsWith('/json/list')) {
        return [
          {
            id: 'T1',
            type: 'page',
            title: 'Main',
            url: 'app://index.html',
            webSocketDebuggerUrl: PAGE_T1_WS,
          },
        ]
      }
      throw new Error(`unexpected discovery url ${url}`)
    }
    const transport = new CDPTransport({
      wsFactory: (url) => {
        const socket = server.factory(url)
        if (!url.includes('page/T3')) return socket
        return {
          send: (data: string) => socket.send(data),
          close: () => socket.close(),
          addEventListener: (type, listener) => {
            if (type === 'open') {
              heldOpen = () => listener({})
              return
            }
            socket.addEventListener(type, listener)
          },
        }
      },
      fetchJson,
      killProcess: () => {},
      defaultMethodTimeoutMs: 250,
    })

    const session = await transport.attach({ port: 9222 })
    server.emit('browser/b1', 'Target.targetCreated', {
      targetInfo: { targetId: 'T2', type: 'page', title: 'Popup', url: 'app://popup.html' },
    })
    await vi.waitFor(() => {
      expect(server.sentTo('page/T2', 'Page.enable')).toHaveLength(1)
    })
    const t2Socket = server.sockets.find((s) => s.url === PAGE_T2_WS)
    let t2Closed = false
    t2Socket?.addEventListener('close', () => {
      t2Closed = true
    })

    server.emit('browser/b1', 'Target.targetDestroyed', { targetId: 'T2' })
    expect(t2Closed).toBe(true)

    // A target destroyed while its WebSocket handshake is still in flight is closed once it opens.
    server.emit('browser/b1', 'Target.targetCreated', {
      targetInfo: { targetId: 'T3', type: 'page', title: 'Transient', url: 'about:blank' },
    })
    await vi.waitFor(() => {
      expect(heldOpen).toBeDefined()
    })
    const t3Socket = server.sockets.find((s) => s.url.includes('page/T3'))
    let t3Closed = false
    t3Socket?.addEventListener('close', () => {
      t3Closed = true
    })
    server.emit('browser/b1', 'Target.targetDestroyed', { targetId: 'T3' })
    heldOpen?.()
    await vi.waitFor(() => {
      expect(t3Closed).toBe(true)
    })

    await session.detach()
    const socketsAfterDetach = server.sockets.length
    server.emit('browser/b1', 'Target.targetCreated', {
      targetInfo: { targetId: 'T4', type: 'page', title: 'Late', url: 'about:blank' },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(server.sockets).toHaveLength(socketsAfterDetach)
  })

  it('pageWebSocketUrl preserves credentials, proxy prefix, and query string and rejects empty targetId', () => {
    expect(
      pageWebSocketUrl(
        'ws://user:pass@127.0.0.1:9222/proxy/v1/devtools/browser/b1?token=secret#frag',
        'T2',
      ),
    ).toBe('ws://user:pass@127.0.0.1:9222/proxy/v1/devtools/page/T2?token=secret')
    expect(pageWebSocketUrl('wss://127.0.0.1:9222/base/devtools/browser?k=1', 'T/2')).toBe(
      'wss://127.0.0.1:9222/base/devtools/page/T%2F2?k=1',
    )
    expect(pageWebSocketUrl(BROWSER_WS, '')).toBeUndefined()
    expect(pageWebSocketUrl('http://127.0.0.1:9222/devtools/browser/b1', 'T2')).toBeUndefined()
  })

  it('asCreatedWindowTarget rejects prerender pages and devtools:// URLs', () => {
    expect(
      asCreatedWindowTarget(
        {
          targetInfo: {
            targetId: 'PR1',
            type: 'page',
            subtype: 'prerender',
            title: 'Prerender',
            url: 'https://app.test/next',
          },
        },
        BROWSER_WS,
      ),
    ).toBeUndefined()
    expect(
      asCreatedWindowTarget(
        {
          targetInfo: {
            targetId: 'DT1',
            type: 'page',
            title: 'DevTools',
            url: 'devtools://devtools/bundled/inspector.html',
          },
        },
        BROWSER_WS,
      ),
    ).toBeUndefined()
    expect(
      asCreatedWindowTarget(
        {
          targetInfo: {
            targetId: 'DT2',
            type: 'page',
            title: 'Legacy DevTools',
            url: 'chrome-devtools://devtools/bundled/inspector.html',
          },
        },
        BROWSER_WS,
      ),
    ).toBeUndefined()
    expect(
      asCreatedWindowTarget(
        {
          targetInfo: {
            targetId: 'OK1',
            type: 'page',
            title: 'Main',
            url: 'app://index.html',
          },
        },
        'ws://127.0.0.1:9222/proxy/devtools/browser/b1?token=xyz',
      ),
    ).toEqual({
      id: 'OK1',
      type: 'page',
      title: 'Main',
      url: 'app://index.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/proxy/devtools/page/OK1?token=xyz',
    })
  })

  it('closes an in-flight targetCreated socket without pooling it when dispose() runs mid-open', async () => {
    const server = new FakeCdpServer()
    let heldOpen: (() => void) | undefined
    const fetchJson: FetchJson = async (url) => {
      if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
      if (url.endsWith('/json/list')) {
        return [
          {
            id: 'T1',
            type: 'page',
            title: 'Main',
            url: 'app://index.html',
            webSocketDebuggerUrl: PAGE_T1_WS,
          },
        ]
      }
      throw new Error(`unexpected discovery url ${url}`)
    }
    const transport = new CDPTransport({
      wsFactory: (url) => {
        const socket = server.factory(url)
        if (!url.includes('page/T2')) return socket
        return {
          send: (data: string) => socket.send(data),
          close: () => socket.close(),
          addEventListener: (type, listener) => {
            if (type === 'open') {
              heldOpen = () => listener({})
              return
            }
            socket.addEventListener(type, listener)
          },
        }
      },
      fetchJson,
      killProcess: () => {},
      defaultMethodTimeoutMs: 250,
    })

    const session = await transport.attach({ port: 9222 })
    server.emit('browser/b1', 'Target.targetCreated', {
      targetInfo: { targetId: 'T2', type: 'page', title: 'Late', url: 'app://late.html' },
    })
    await vi.waitFor(() => {
      expect(heldOpen).toBeDefined()
    })
    const t2Socket = server.sockets.find((s) => s.url.includes('page/T2'))
    let t2Closed = false
    t2Socket?.addEventListener('close', () => {
      t2Closed = true
    })

    await session.dispose()
    heldOpen?.()
    await vi.waitFor(() => {
      expect(t2Closed).toBe(true)
    })
    expect(server.sentTo('page/T2', 'Page.enable')).toHaveLength(0)
    expect(server.sentTo('page/T2', 'Runtime.enable')).toHaveLength(0)
  })

  it('ignores non-positive defaultMethodTimeoutMs in enableTargetDiscovery and shares attach timeoutMs across steps', async () => {
    const server = new FakeCdpServer()
    let discoveryReplied = false
    const listBudgets: number[] = []
    const fetchJson: FetchJson = async (url, timeoutMs) => {
      if (url.endsWith('/json/version')) {
        await new Promise((resolve) => setTimeout(resolve, 25))
        return { webSocketDebuggerUrl: BROWSER_WS }
      }
      if (url.endsWith('/json/list')) {
        listBudgets.push(timeoutMs)
        return [
          {
            id: 'T1',
            type: 'page',
            title: 'Main',
            url: 'app://index.html',
            webSocketDebuggerUrl: PAGE_T1_WS,
          },
        ]
      }
      throw new Error(`unexpected discovery url ${url}`)
    }
    const transport = new CDPTransport({
      wsFactory: (url) => {
        const socket = server.factory(url) as FakeSocket
        if (!url.includes('browser/b1')) return socket
        return {
          close: () => socket.close(),
          addEventListener: (type, listener) => socket.addEventListener(type, listener),
          send: (raw: string) => {
            const frame = JSON.parse(raw) as { id: number; method: string }
            if (frame.method === 'Target.setDiscoverTargets') {
              server.sent.push({ url: socket.url, method: frame.method })
              setTimeout(() => {
                discoveryReplied = true
                socket.fire('message', { data: JSON.stringify({ id: frame.id, result: {} }) })
              }, 20)
              return
            }
            socket.send(raw)
          },
        }
      },
      fetchJson,
      killProcess: () => {},
      defaultMethodTimeoutMs: 0,
    })

    const session = await transport.attach({ port: 9222, timeoutMs: 200 })
    // With defaultMethodTimeoutMs: 0, enableTargetDiscovery must not collapse to a 1ms timeout.
    expect(discoveryReplied).toBe(true)
    // Remaining budget passed to /json/list is strictly less than the initial attach timeoutMs.
    expect(listBudgets).toHaveLength(1)
    expect(listBudgets[0]).toBeLessThan(200)
    await session.dispose()
  })
})

describe('CDP screenshot', () => {
  it('captures via Page.captureScreenshot and decodes the base64 payload', async () => {
    const { server, transport } = setup()
    const pngBytes = Buffer.from('fake-png-bytes')
    server.respond('Page.captureScreenshot', (params) => {
      expect(params).toMatchObject({ format: 'png' })
      return { data: pngBytes.toString('base64') }
    })
    const session = await transport.attach({ port: 9222 })

    const shot = await session.screenshot({ kind: 'index', index: 0 })
    expect(Buffer.compare(shot, pngBytes)).toBe(0)
  })

  it('rejects with REF_NOT_FOUND for an out-of-range window index', async () => {
    const { transport } = setup()
    const session = await transport.attach({ port: 9222 })
    await expect(session.screenshot({ kind: 'index', index: 7 })).rejects.toMatchObject({
      code: 'REF_NOT_FOUND',
    })
  })
})

describe('CDP stop / dispose lifecycle', () => {
  it('detaches by closing sockets without sending Browser.close or killing the app', async () => {
    const { server, transport, killed } = setup()
    const session = await transport.attach({ port: 9222, pid: 4242 })

    await expect(session.detach()).resolves.toBeUndefined()
    expect(server.sentTo('browser/b1', 'Browser.close')).toHaveLength(0)
    expect(killed).toEqual([])
    await expect(session.consoleLogs()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })

  it('stops gracefully via Browser.close and releases the session', async () => {
    const { server, transport } = setup()
    server.respond('Browser.close', () => ({}))
    const session = await transport.attach({ port: 9222 })

    await expect(transport.stop(session)).resolves.toEqual({ escalated: false })
    expect(server.sentTo('browser/b1', 'Browser.close')).toHaveLength(1)
    await expect(session.consoleLogs()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
    // Idempotent: a second stop is a no-op.
    await expect(transport.stop(session)).resolves.toEqual({ escalated: false })
  })

  it('escalates to SIGKILL when Browser.close times out and a pid is known', async () => {
    const { server, transport, killed } = setup()
    server.neverReply('Browser.close')
    const session = await transport.attach({ port: 9222, pid: 4242 })

    await expect(transport.stop(session, { timeoutMs: 50 })).resolves.toEqual({ escalated: true })
    expect(killed).toEqual([4242])
  })

  it('cannot escalate without a pid — still releases the session', async () => {
    const { server, transport, killed } = setup()
    server.neverReply('Browser.close')
    const session = await transport.attach({ port: 9222 })

    await expect(transport.stop(session, { timeoutMs: 50 })).resolves.toEqual({ escalated: false })
    expect(killed).toEqual([])
    await expect(session.consoleLogs()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })

  it('dispose is idempotent and releases every pooled connection', async () => {
    const { transport } = setup()
    const session = await transport.attach({ port: 9222 })
    await session.dispose()
    await session.dispose()
    await expect(session.windowsList()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })

  it.each(['dispose', 'disconnect'] as const)(
    'closes a pooled connection that finishes opening after %s',
    async (end) => {
      const server = new FakeCdpServer()
      const fetchJson: FetchJson = async (url) => {
        if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
        if (url.endsWith('/json/list')) {
          return [
            {
              id: 'T1',
              type: 'page',
              title: 'Main',
              url: 'app://x',
              webSocketDebuggerUrl: PAGE_T1_WS,
            },
          ]
        }
        throw new Error(`unexpected url ${url}`)
      }
      // The first page connection (attach's pre-open) proceeds normally; the
      // SECOND one's `open` event is held so the session can be disposed while
      // that open is still in flight.
      let pageOpens = 0
      let heldOpen: (() => void) | undefined
      const transport = new CDPTransport({
        wsFactory: (url) => {
          const socket = server.factory(url)
          if (!url.includes('page/T1')) return socket
          pageOpens += 1
          if (pageOpens === 1) return socket
          const held: typeof socket = {
            send: (data: string) => socket.send(data),
            close: () => socket.close(),
            addEventListener: (type, listener) => {
              if (type === 'open') {
                heldOpen = () => listener({})
                return
              }
              socket.addEventListener(type, listener)
            },
          }
          return held
        },
        fetchJson,
        killProcess: () => {},
        defaultMethodTimeoutMs: 250,
      })

      const session = await transport.attach({ port: 9222 })
      // Drop the pooled page connection so the next renderer call re-opens it.
      server.closeSockets('page/T1')
      const evaluating = session.evaluate('renderer', 'return 1;')
      await vi.waitFor(() => {
        if (heldOpen === undefined) throw new Error('second page open not yet requested')
      })

      let closed = false
      const lateSocket = server.sockets.filter((s) => s.url.includes('page/T1')).at(-1)
      lateSocket?.addEventListener('close', () => {
        closed = true
      })

      // Release the open only AFTER dispose — the late connection must be swept,
      // not silently re-inserted into the cleared pool.
      if (end === 'dispose') await session.dispose()
      else server.closeSockets('browser')
      heldOpen?.()

      await expect(evaluating).rejects.toMatchObject({
        code: end === 'dispose' ? 'NOT_RUNNING' : 'CDP_DISCONNECTED',
      })
      expect(closed).toBe(true)
    },
  )

  it('reports ownsProcess true for launch and false for attach (with or without pid)', async () => {
    const server = new FakeCdpServer()
    const child = new FakeChildProcess()
    const fetchJson = async (url: string) =>
      url.endsWith('/json/version')
        ? { webSocketDebuggerUrl: BROWSER_WS }
        : [
            {
              id: 'T1',
              type: 'page',
              title: 'App',
              url: 'app://index.html',
              webSocketDebuggerUrl: PAGE_T1_WS,
            },
          ]
    const transport = new CDPTransport({
      wsFactory: server.factory,
      reserveLoopbackPort: async () => 9333,
      spawnProcess: () => child.asChildProcess(),
      fetchJson,
      killProcess: () => {},
    })

    const launched = await transport.launch({ executablePath: '/opt/App/app' })
    expect(launched.ownsProcess).toBe(true)
    child.exit(0)
    await launched.dispose()

    const attached = await transport.attach({ port: 9222 })
    expect(attached.ownsProcess).toBe(false)
    await attached.detach()

    const attachedWithPid = await transport.attach({ port: 9222, pid: 4242 })
    expect(attachedWithPid.ownsProcess).toBe(false)
    await attachedWithPid.detach()
  })

  it('validates goto URLs at the transport boundary and guards missing/negative currentIndex on forward navigation', async () => {
    const server = new FakeCdpServer()
    let navigateCalled = false
    let historyEntryCalled = false
    let historyResponse: { currentIndex?: number; entries?: { id: number }[] } = {
      currentIndex: -1,
      entries: [{ id: 1 }],
    }
    server.respond('Page.navigate', () => {
      navigateCalled = true
      return {}
    })
    server.respond('Page.getNavigationHistory', () => historyResponse)
    server.respond('Page.navigateToHistoryEntry', () => {
      historyEntryCalled = true
      return {}
    })
    const fetchJson = async (url: string) =>
      url.endsWith('/json/version')
        ? { webSocketDebuggerUrl: BROWSER_WS }
        : [
            {
              id: 'T1',
              type: 'page',
              title: 'App',
              url: 'http://localhost:3000/home',
              webSocketDebuggerUrl: PAGE_T1_WS,
            },
          ]
    const transport = new CDPTransport({ wsFactory: server.factory, fetchJson })
    const session = await transport.attach({ port: 9222 })

    await expect(
      session.navigate({ kind: 'id', id: 'T1' }, { action: 'goto', url: 'javascript:alert(1)' }),
    ).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
    await expect(
      session.navigate(
        { kind: 'id', id: 'T1' },
        { action: 'goto', url: 'file://attacker.example/share/x.html' },
      ),
    ).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
    expect(navigateCalled).toBe(false)

    // currentIndex: -1 or omitted must NOT jump to entries[0] on forward.
    await expect(
      session.navigate({ kind: 'id', id: 'T1' }, { action: 'forward' }),
    ).resolves.toEqual({ navigated: false })
    historyResponse = { entries: [{ id: 1 }] }
    await expect(
      session.navigate({ kind: 'id', id: 'T1' }, { action: 'forward' }),
    ).resolves.toEqual({ navigated: false })
    expect(historyEntryCalled).toBe(false)

    await session.detach()
  })
})
