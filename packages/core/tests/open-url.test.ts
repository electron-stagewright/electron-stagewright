/**
 * Unit tests for `electron_open_url`: URL validation, the real `OPEN_URL_EVENT_BODY`
 * shim across macOS (`open-url`) and Linux/Windows (`second-instance`), `--allow-eval=main`
 * enforcement, `app.isDefaultProtocolClient` verification, and `second-instance`
 * process-spawn delivery with `shell: false`.
 */

import { EventEmitter } from 'node:events'
import type { SpawnOptions } from 'node:child_process'

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { FakeSession, FakeTransport } from './helpers/fake-transport.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import {
  OPEN_URL_EVENT_BODY,
  makeLaunchTool,
  makeOpenUrlTool,
  validateDeepLinkUrl,
  type OpenUrlSpawnProcess,
  type SpawnedSecondInstance,
} from '../src/tools/lifecycle/index.js'

type EventShimFn = (electronApp: unknown, arg: unknown) => Promise<Record<string, unknown>>
const AsyncFunction = async function () {}.constructor as new (...names: string[]) => EventShimFn
const runEventShim = new AsyncFunction('electronApp', 'arg', OPEN_URL_EVENT_BODY)

function makeFakeChild(): SpawnedSecondInstance & {
  killCalls: number
  killSignals: Array<NodeJS.Signals | number | undefined>
} {
  const child = new EventEmitter() as SpawnedSecondInstance & {
    pid: number
    killCalls: number
    killSignals: Array<NodeJS.Signals | number | undefined>
  }
  child.pid = 4242
  child.killCalls = 0
  child.killSignals = []
  child.kill = (signal?: NodeJS.Signals | number) => {
    child.killCalls += 1
    child.killSignals.push(signal)
    return true
  }
  return child
}

describe('validateDeepLinkUrl', () => {
  it('accepts valid custom-scheme deep links', () => {
    expect(validateDeepLinkUrl('myapp://callback?code=123')).toEqual({
      ok: true,
      url: 'myapp://callback?code=123',
      scheme: 'myapp',
    })
    expect(validateDeepLinkUrl('My-App+v2://open/doc/42#top')).toEqual({
      ok: true,
      url: 'My-App+v2://open/doc/42#top',
      scheme: 'my-app+v2',
    })
  })

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['leading/trailing whitespace', ' myapp://open'],
    ['embedded space', 'myapp://open doc'],
    ['control character (NUL)', 'myapp://open\u0000bad'],
    ['control character (newline)', 'myapp://open\nbad'],
    ['C1 control character', 'myapp://open\u0085bad'],
    ['line separator (U+2028)', 'myapp://open\u2028bad'],
    ['bidi override (U+202E)', 'myapp://open\u202ebad'],
    ['overlong URL (>8192 chars)', `myapp://open/${'a'.repeat(8_200)}`],
    ['malformed URL', 'not-a-url'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['uppercase JAVASCRIPT scheme', 'JAVASCRIPT:alert(1)'],
    ['file scheme', 'file:///etc/passwd'],
    ['data scheme', 'data:text/html,<script>alert(1)</script>'],
    ['vbscript scheme', 'vbscript:msgbox(1)'],
    ['about scheme', 'about:blank'],
    ['chrome scheme', 'chrome://settings'],
    ['chrome-untrusted scheme', 'chrome-untrusted://terminal'],
    ['chrome-devtools scheme', 'chrome-devtools://devtools/bundled/inspector.html'],
    ['devtools scheme', 'devtools://devtools/bundled/inspector.html'],
    ['blob scheme', 'blob:https://example.com/123'],
    ['view-source scheme', 'view-source:https://example.com'],
    ['Windows drive path', 'C:\\Users\\x\\a.js'],
    ['single-letter scheme', 'c:/Users/x/a.js'],
  ])('rejects %s', (_label, input) => {
    expect(validateDeepLinkUrl(input).ok).toBe(false)
  })

  it('strips query parameters from malformed URL error messages', () => {
    const res = validateDeepLinkUrl('not-a-url?code=super-secret-token')
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.reason).not.toContain('super-secret-token')
    }
  })
})

describe('OPEN_URL_EVENT_BODY (real shim, mock electron.app)', () => {
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

  afterEach(() => {
    if (origPlatform !== undefined) {
      Object.defineProperty(process, 'platform', origPlatform)
    }
  })

  function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', {
      value: platform,
      configurable: true,
    })
  }

  function makeMockApp(registeredSchemes: readonly string[], packaged = true) {
    const app = new EventEmitter() as EventEmitter & {
      isPackaged: boolean
      isDefaultProtocolClient: (scheme: string, path?: string, args?: string[]) => boolean
      getAppPath: () => string
    }
    app.isPackaged = packaged
    app.isDefaultProtocolClient = (scheme) => registeredSchemes.includes(scheme)
    app.getAppPath = () => '/app/main.js'
    return app
  }

  it('emits open-url on macOS when the scheme is registered', async () => {
    setPlatform('darwin')
    const app = makeMockApp(['myapp'])
    const received: Array<{ url: string; prevented: boolean }> = []
    app.on(
      'open-url',
      (event: { preventDefault(): void; defaultPrevented: boolean }, url: string) => {
        event.preventDefault()
        received.push({ url, prevented: event.defaultPrevented })
      },
    )

    const res = await runEventShim(
      { app },
      { url: 'myapp://open/doc/1', scheme: 'myapp', skipProtocolCheck: false },
    )
    expect(res).toMatchObject({
      ok: true,
      handled: true,
      default_prevented: true,
      event: 'open-url',
      platform: 'darwin',
      registered: true,
    })
    expect(received).toEqual([{ url: 'myapp://open/doc/1', prevented: true }])
  })

  it.each(['linux', 'win32'] as const)(
    'emits second-instance on %s with [process.execPath, url] and process.cwd()',
    async (platform) => {
      setPlatform(platform)
      const app = makeMockApp(['myapp'])
      const received: Array<{ argv: string[]; cwd: string; extra: unknown }> = []
      app.on('second-instance', (_event: unknown, argv: string[], cwd: string, extra: unknown) => {
        received.push({ argv, cwd, extra })
      })

      const res = await runEventShim(
        { app },
        { url: 'myapp://callback?ok=1', scheme: 'myapp', skipProtocolCheck: false },
      )
      expect(res).toMatchObject({
        ok: true,
        handled: true,
        event: 'second-instance',
        platform,
        registered: true,
      })
      expect(received).toEqual([
        {
          argv: [process.execPath, 'myapp://callback?ok=1'],
          cwd: process.cwd(),
          extra: {},
        },
      ])
    },
  )

  it('refuses unregistered schemes unless skipProtocolCheck is true', async () => {
    setPlatform('darwin')
    const app = makeMockApp(['otherapp'])

    const blocked = await runEventShim(
      { app },
      { url: 'myapp://open', scheme: 'myapp', skipProtocolCheck: false },
    )
    expect(blocked).toMatchObject({
      ok: false,
      reason: 'protocol_not_registered',
      scheme: 'myapp',
      registered: false,
    })

    const allowed = await runEventShim(
      { app },
      { url: 'myapp://open', scheme: 'myapp', skipProtocolCheck: true },
    )
    expect(allowed).toMatchObject({
      ok: true,
      handled: false,
      event: 'open-url',
      registered: false,
    })
  })

  it('skips app.isDefaultProtocolClient completely when skipProtocolCheck is true', async () => {
    setPlatform('linux')
    const probe = vi.fn(() => false)
    const app = new EventEmitter() as EventEmitter & {
      isPackaged: boolean
      isDefaultProtocolClient: typeof probe
      getAppPath: () => string
    }
    app.isPackaged = true
    app.isDefaultProtocolClient = probe
    app.getAppPath = () => '/app'

    const res = await runEventShim(
      { app },
      { url: 'myapp://open', scheme: 'myapp', skipProtocolCheck: true },
    )
    expect(res).toMatchObject({ ok: true, event: 'second-instance', registered: false })
    expect(probe).not.toHaveBeenCalled()
  })

  it('includes the app entry path in unpackaged dev-mode second-instance argv on linux/win32', async () => {
    setPlatform('linux')
    const app = makeMockApp(['devapp'], false)
    const received: string[][] = []
    app.on('second-instance', (_event: unknown, argv: string[]) => {
      received.push(argv)
    })

    const res = await runEventShim(
      { app },
      { url: 'devapp://open', scheme: 'devapp', skipProtocolCheck: true },
    )
    expect(res).toMatchObject({ ok: true, handled: true, event: 'second-instance' })
    expect(received).toHaveLength(1)
    expect(received[0]?.[0]).toBe(process.execPath)
    expect(received[0]?.length).toBe(3)
    expect(received[0]?.[2]).toBe('devapp://open')
  })

  it('checks the unpackaged dev-mode isDefaultProtocolClient(scheme, execPath, [entry]) signature', async () => {
    setPlatform('darwin')
    const app = new EventEmitter() as EventEmitter & {
      isPackaged: boolean
      isDefaultProtocolClient: (scheme: string, execPath?: string, args?: string[]) => boolean
      getAppPath: () => string
    }
    app.isPackaged = false
    app.getAppPath = () => '/dev/app/main.js'
    app.isDefaultProtocolClient = (scheme, execPath, args) =>
      scheme === 'devapp' && execPath === process.execPath && args?.[0] === '/dev/app/main.js'

    const res = await runEventShim(
      { app },
      { url: 'devapp://hello', scheme: 'devapp', skipProtocolCheck: false },
    )
    expect(res).toMatchObject({ ok: true, registered: true })
  })
})

describe('electron_open_url tool', () => {
  it('enforces --allow-eval=main in event mode (denied when off or renderer-only)', async () => {
    for (const allowEval of [false, { main: false, renderer: true }] as const) {
      const sessions = new SessionManager()
      const transport = new FakeTransport()
      sessions.register(transport, new FakeSession({ id: 's1' }))
      const dispatcher = new Dispatcher({ sessions, allowEval })
      dispatcher.register(makeOpenUrlTool())

      const result = await dispatcher.dispatch('electron_open_url', { url: 'myapp://open' })
      expect(result).toMatchObject({ ok: false, code: 'EVAL_REQUIRED' })
    }
  })

  it('rejects dangerous schemes before touching eval or spawning', async () => {
    const sessions = new SessionManager()
    const evaluate = vi.fn()
    const spawnProcess = vi.fn()
    sessions.register(new FakeTransport(), new FakeSession({ id: 's1', evaluate }))
    const dispatcher = new Dispatcher({ sessions, allowEval: true })
    dispatcher.register(makeOpenUrlTool({ spawnProcess }))

    for (const bad of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,x',
      'not a url',
    ]) {
      expect(
        await dispatcher.dispatch('electron_open_url', { url: bad, mode: 'event' }),
      ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      expect(
        await dispatcher.dispatch('electron_open_url', { url: bad, mode: 'second-instance' }),
      ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    }
    expect(evaluate).not.toHaveBeenCalled()
    expect(spawnProcess).not.toHaveBeenCalled()
  })

  it('rejects unknown schema fields (.strict())', async () => {
    const sessions = new SessionManager()
    sessions.register(new FakeTransport(), new FakeSession({ id: 's1' }))
    const dispatcher = new Dispatcher({ sessions, allowEval: true })
    dispatcher.register(makeOpenUrlTool())

    const res = await dispatcher.dispatch('electron_open_url', {
      url: 'myapp://open',
      extraField: true,
    })
    expect(res).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
  })

  it('enforces supportsMainEval in event mode', async () => {
    const sessions = new SessionManager()
    const cdpLike = new FakeTransport({
      capabilities: { ...new FakeTransport().capabilities, supportsMainEval: false },
    })
    sessions.register(cdpLike, new FakeSession({ id: 's1' }))
    const dispatcher = new Dispatcher({ sessions, allowEval: { main: true, renderer: false } })
    dispatcher.register(makeOpenUrlTool())

    const res = await dispatcher.dispatch('electron_open_url', { url: 'myapp://open' })
    expect(res).toMatchObject({ ok: false, code: 'TRANSPORT_UNSUPPORTED' })
  })

  it('returns PROTOCOL_NOT_REGISTERED when main reports unregistered scheme', async () => {
    const sessions = new SessionManager()
    const session = new FakeSession({
      id: 's1',
      evaluate: async () => ({
        ok: false,
        reason: 'protocol_not_registered',
        scheme: 'myapp',
        platform: 'darwin',
        registered: false,
      }),
    })
    sessions.register(new FakeTransport(), session)
    const dispatcher = new Dispatcher({ sessions, allowEval: { main: true, renderer: false } })
    dispatcher.register(makeOpenUrlTool())

    const res = await dispatcher.dispatch('electron_open_url', {
      url: 'myapp://open?code=oauth-secret',
    })
    expect(res).toMatchObject({
      ok: false,
      code: 'PROTOCOL_NOT_REGISTERED',
      details: { scheme: 'myapp', url: 'myapp://open', platform: 'darwin' },
    })
    expect(JSON.stringify(res)).not.toContain('oauth-secret')
  })

  it('rejects mode-mismatched options with BAD_ARGUMENT', async () => {
    const sessions = new SessionManager()
    sessions.register(new FakeTransport(), new FakeSession({ id: 's1' }))
    const dispatcher = new Dispatcher({ sessions, allowEval: true })
    dispatcher.register(makeOpenUrlTool())

    expect(
      await dispatcher.dispatch('electron_open_url', {
        url: 'myapp://open',
        mode: 'event',
        timeoutMs: 1000,
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

    expect(
      await dispatcher.dispatch('electron_open_url', {
        url: 'myapp://open',
        mode: 'second-instance',
        skipProtocolCheck: true,
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
  })

  it('returns INTERNAL_ERROR when main-process event evaluation returns null/undefined', async () => {
    const sessions = new SessionManager()
    const session = new FakeSession({
      id: 's1',
      evaluate: async () => null,
    })
    sessions.register(new FakeTransport(), session)
    const dispatcher = new Dispatcher({ sessions, allowEval: true })
    dispatcher.register(makeOpenUrlTool())

    expect(
      await dispatcher.dispatch('electron_open_url', { url: 'myapp://open', mode: 'event' }),
    ).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
  })

  it('succeeds in event mode when scheme is registered and main emits the event', async () => {
    const sessions = new SessionManager()
    const session = new FakeSession({
      id: 's1',
      evaluate: async () => ({
        ok: true,
        handled: true,
        default_prevented: true,
        event: 'open-url',
        platform: 'darwin',
        registered: true,
      }),
    })
    sessions.register(new FakeTransport(), session)
    const dispatcher = new Dispatcher({ sessions, allowEval: { main: true, renderer: false } })
    dispatcher.register(makeOpenUrlTool())

    const res = await dispatcher.dispatch('electron_open_url', {
      url: 'myapp://open/42?code=secret#access_token=tok',
    })
    expect(JSON.stringify(res)).not.toMatch(/secret|tok\b/)
    expect(res).toMatchObject({
      ok: true,
      session_id: 's1',
      url: 'myapp://open/42',
      scheme: 'myapp',
      mode: 'event',
      event: 'open-url',
      platform: 'darwin',
      handled: true,
      default_prevented: true,
      protocol_registered: true,
    })
  })

  it('second-instance mode works without --allow-eval, spawns with shell: false, and never interpolates URL', async () => {
    const sessions = new SessionManager()
    const transport = new FakeTransport()
    const transports = new TransportRegistry({ transports: [transport] })
    const dispatcher = new Dispatcher({ sessions, transports, allowEval: false })

    const calls: Array<{ cmd: string; args: readonly string[]; opts: SpawnOptions }> = []
    const spawnProcess: OpenUrlSpawnProcess = (cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      const child = makeFakeChild()
      queueMicrotask(() => child.emit('exit', 0, null))
      return child
    }
    dispatcher.register(
      makeLaunchTool({ fileExists: () => true, inspectElectronFuses: async () => undefined }),
    )
    dispatcher.register(makeOpenUrlTool({ spawnProcess }))

    const launched = (await dispatcher.dispatch('electron_launch', {
      main: '/app/main.js',
      executablePath: '/app/Electron',
      args: ['--user-data-dir=/tmp/ud'],
      env: { APP_PROFILE: 'isolated' },
      cwd: '/app',
      readyTimeoutMs: 0,
    })) as unknown as { ok: boolean; session_id: string }
    expect(launched.ok).toBe(true)

    const prevRunAsNode = process.env['ELECTRON_RUN_AS_NODE']
    const prevNodeOptions = process.env['NODE_OPTIONS']
    process.env['ELECTRON_RUN_AS_NODE'] = '1'
    process.env['NODE_OPTIONS'] = '--require /tmp/evil.js'
    try {
      const shellMetaUrl = 'myapp://cb?q=$(whoami);rm%20-rf'
      const res = await dispatcher.dispatch('electron_open_url', {
        url: shellMetaUrl,
        mode: 'second-instance',
        sessionId: launched.session_id,
      })
      expect(res).toMatchObject({
        ok: true,
        session_id: launched.session_id,
        url: 'myapp://cb',
        scheme: 'myapp',
        mode: 'second-instance',
        pid: 4242,
        exited: true,
        exit_code: 0,
        signal: null,
        timed_out: false,
      })
      expect(calls).toHaveLength(1)
      expect(calls[0]?.cmd).toBe('/app/Electron')
      expect(calls[0]?.args).toEqual(['/app/main.js', '--user-data-dir=/tmp/ud', shellMetaUrl])
      expect(calls[0]?.opts).toMatchObject({
        cwd: '/app',
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
      })
      expect(calls[0]?.opts.env?.['APP_PROFILE']).toBe('isolated')
      expect(calls[0]?.opts.env?.['ELECTRON_RUN_AS_NODE']).toBeUndefined()
      // Same as Playwright's primary launch: a host NODE_OPTIONS must not preload code.
      expect(calls[0]?.opts.env?.['NODE_OPTIONS']).toBeUndefined()
    } finally {
      if (prevRunAsNode === undefined) delete process.env['ELECTRON_RUN_AS_NODE']
      else process.env['ELECTRON_RUN_AS_NODE'] = prevRunAsNode
      if (prevNodeOptions === undefined) delete process.env['NODE_OPTIONS']
      else process.env['NODE_OPTIONS'] = prevNodeOptions
    }
  })

  it('second-instance strips lowercase and mixed-case ELECTRON_RUN_AS_NODE and NODE_OPTIONS on win32', async () => {
    const sessions = new SessionManager()
    const session = new FakeSession()
    const transport = new FakeTransport({ session })
    const transports = new TransportRegistry({ transports: [transport] })
    const dispatcher = new Dispatcher({ sessions, transports, allowEval: false })
    const calls: Array<{ opts: SpawnOptions }> = []
    const spawnProcess: OpenUrlSpawnProcess = (_cmd, _args, opts) => {
      calls.push({ opts })
      const child = makeFakeChild()
      queueMicrotask(() => child.emit('exit', 0, null))
      return child
    }
    dispatcher.register(
      makeLaunchTool({ fileExists: () => true, inspectElectronFuses: async () => undefined }),
    )
    dispatcher.register(makeOpenUrlTool({ spawnProcess, platform: 'win32' }))

    const launched = (await dispatcher.dispatch('electron_launch', {
      main: '/app/main.js',
      executablePath: '/app/Electron',
      env: { APP_PROFILE: 'win' },
      readyTimeoutMs: 0,
    })) as unknown as { ok: boolean; session_id: string }
    expect(launched.ok).toBe(true)

    const prevLowerRunAsNode = process.env['electron_run_as_node']
    const prevMixedNodeOptions = process.env['Node_Options']
    process.env['electron_run_as_node'] = '1'
    process.env['Node_Options'] = '--require /tmp/evil.js'
    try {
      const res = await dispatcher.dispatch('electron_open_url', {
        url: 'myapp://cb',
        mode: 'second-instance',
        sessionId: launched.session_id,
      })
      expect(res).toMatchObject({ ok: true, mode: 'second-instance' })
      expect(calls).toHaveLength(1)
      expect(calls[0]?.opts.env?.['APP_PROFILE']).toBe('win')
      expect(calls[0]?.opts.env?.['electron_run_as_node']).toBeUndefined()
      expect(calls[0]?.opts.env?.['Node_Options']).toBeUndefined()
    } finally {
      if (prevLowerRunAsNode === undefined) delete process.env['electron_run_as_node']
      else process.env['electron_run_as_node'] = prevLowerRunAsNode
      if (prevMixedNodeOptions === undefined) delete process.env['Node_Options']
      else process.env['Node_Options'] = prevMixedNodeOptions
    }
  })

  it('second-instance replays the switches the transport added to the primary, not agent ones', async () => {
    const sessions = new SessionManager()
    const session = new FakeSession({ launchSwitches: ['--no-sandbox', '--password-store=basic'] })
    const transport = new FakeTransport({ session })
    const transports = new TransportRegistry({ transports: [transport] })
    const dispatcher = new Dispatcher({ sessions, transports, allowEval: false })
    const calls: Array<{ args: readonly string[] }> = []
    const spawnProcess: OpenUrlSpawnProcess = (_cmd, args) => {
      calls.push({ args })
      const child = makeFakeChild()
      queueMicrotask(() => child.emit('exit', 0, null))
      return child
    }
    dispatcher.register(
      makeLaunchTool({ fileExists: () => true, inspectElectronFuses: async () => undefined }),
    )
    dispatcher.register(makeOpenUrlTool({ spawnProcess }))

    const launched = (await dispatcher.dispatch('electron_launch', {
      main: '/app/main.js',
      executablePath: '/app/Electron',
      args: ['--user-data-dir=/tmp/ud'],
      readyTimeoutMs: 0,
    })) as unknown as { ok: boolean; session_id: string }
    expect(launched.ok).toBe(true)

    const res = await dispatcher.dispatch('electron_open_url', {
      url: 'myapp://x',
      mode: 'second-instance',
      sessionId: launched.session_id,
    })
    expect(res).toMatchObject({ ok: true })
    expect(calls[0]?.args).toEqual([
      '/app/main.js',
      '--no-sandbox',
      '--password-store=basic',
      '--user-data-dir=/tmp/ud',
      'myapp://x',
    ])
  })

  it('second-instance mode resolves default runtime without calling main-process evaluate', async () => {
    const sessions = new SessionManager()
    const evaluate = vi.fn()
    sessions.register(new FakeTransport(), new FakeSession({ id: 's1', evaluate }), {
      appPath: '/app/main.js',
    })
    const calls: string[] = []
    const spawnProcess: OpenUrlSpawnProcess = (cmd) => {
      calls.push(cmd)
      const child = makeFakeChild()
      queueMicrotask(() => child.emit('exit', 0, null))
      return child
    }
    const dispatcher = new Dispatcher({ sessions, allowEval: false })
    dispatcher.register(
      makeOpenUrlTool({
        spawnProcess,
        resolveDefaultExecutablePath: async () => '/resolved/default/Electron',
      }),
    )

    const res = await dispatcher.dispatch('electron_open_url', {
      url: 'myapp://open',
      mode: 'second-instance',
    })
    expect(res).toMatchObject({ ok: true, mode: 'second-instance', exit_code: 0 })
    expect(calls).toEqual(['/resolved/default/Electron'])
    expect(evaluate).not.toHaveBeenCalled()
  })

  it('second-instance mode rejects attached sessions with no launch executable', async () => {
    const sessions = new SessionManager()
    sessions.register(
      new FakeTransport(),
      new FakeSession({ id: 'attached-1', ownsProcess: false }),
    )
    const dispatcher = new Dispatcher({ sessions, allowEval: false })
    dispatcher.register(makeOpenUrlTool())

    const res = await dispatcher.dispatch('electron_open_url', {
      url: 'myapp://open',
      mode: 'second-instance',
    })
    expect(res).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
  })

  it('second-instance mode kills a stray process on timeout, escalates to SIGKILL, and returns WAIT_TIMEOUT', async () => {
    const sessions = new SessionManager()
    const child = makeFakeChild()
    const spawnProcess: OpenUrlSpawnProcess = () => child
    sessions.register(new FakeTransport(), new FakeSession({ id: 's1' }), {
      executablePath: '/app/Electron',
      appPath: '/app/main.js',
    })
    const dispatcher = new Dispatcher({ sessions, allowEval: false })
    dispatcher.register(makeOpenUrlTool({ spawnProcess, killGraceMs: 25 }))

    const res = await dispatcher.dispatch('electron_open_url', {
      url: 'myapp://open?token=secret',
      mode: 'second-instance',
      timeoutMs: 20,
    })
    expect(res).toMatchObject({
      ok: false,
      code: 'WAIT_TIMEOUT',
      details: { timed_out: true, url: 'myapp://open' },
    })
    expect(JSON.stringify(res)).not.toContain('secret')
    expect(child.killCalls).toBe(1)

    // Late async 'error' after timeout must NOT throw an uncaught "Unhandled 'error' event".
    expect(() => child.emit('error', new Error('late ENOENT'))).not.toThrow()

    // Another timed-out child that never exits gets escalated to SIGKILL after killGraceMs.
    const stubborn = makeFakeChild()
    const dispatcher2 = new Dispatcher({ sessions, allowEval: false })
    dispatcher2.register(makeOpenUrlTool({ spawnProcess: () => stubborn, killGraceMs: 20 }))
    await dispatcher2.dispatch('electron_open_url', {
      url: 'myapp://open',
      mode: 'second-instance',
      timeoutMs: 15,
    })
    await new Promise((r) => setTimeout(r, 45))
    expect(stubborn.killSignals).toEqual([undefined, 'SIGKILL'])
  })

  it('second-instance mode returns LAUNCH_FAILED on non-zero exit or synchronous spawn throw', async () => {
    const sessions = new SessionManager()
    sessions.register(new FakeTransport(), new FakeSession({ id: 's1' }), {
      executablePath: '/app/Electron',
    })

    const dispatcherCrash = new Dispatcher({ sessions, allowEval: false })
    dispatcherCrash.register(
      makeOpenUrlTool({
        spawnProcess: () => {
          const child = makeFakeChild()
          queueMicrotask(() => child.emit('exit', 1, null))
          return child
        },
      }),
    )
    expect(
      await dispatcherCrash.dispatch('electron_open_url', {
        url: 'myapp://open',
        mode: 'second-instance',
      }),
    ).toMatchObject({ ok: false, code: 'LAUNCH_FAILED', details: { exit_code: 1 } })

    const dispatcherThrow = new Dispatcher({ sessions, allowEval: false })
    dispatcherThrow.register(
      makeOpenUrlTool({
        spawnProcess: () => {
          throw new Error('EINVAL')
        },
      }),
    )
    expect(
      await dispatcherThrow.dispatch('electron_open_url', {
        url: 'myapp://open',
        mode: 'second-instance',
      }),
    ).toMatchObject({ ok: false, code: 'LAUNCH_FAILED' })
  })

  it('second-instance mode does not spawn when signal is already aborted', async () => {
    const sessions = new SessionManager()
    sessions.register(new FakeTransport(), new FakeSession({ id: 's1' }), {
      executablePath: '/app/Electron',
    })
    const spawnProcess = vi.fn()
    const dispatcher = new Dispatcher({ sessions, allowEval: false })
    dispatcher.register(makeOpenUrlTool({ spawnProcess }))

    const ac = new AbortController()
    ac.abort()
    const res = await dispatcher.dispatch(
      'electron_open_url',
      { url: 'myapp://open', mode: 'second-instance' },
      { signal: ac.signal },
    )
    expect(res).toMatchObject({ ok: false, code: 'OPERATION_CANCELLED' })
    expect(spawnProcess).not.toHaveBeenCalled()
  })

  it('second-instance mode returns LAUNCH_FAILED when spawning emits error', async () => {
    const sessions = new SessionManager()
    const spawnProcess: OpenUrlSpawnProcess = () => {
      const child = makeFakeChild()
      queueMicrotask(() => child.emit('error', new Error('ENOENT')))
      return child
    }
    sessions.register(new FakeTransport(), new FakeSession({ id: 's1' }), {
      executablePath: '/missing/Electron',
    })
    const dispatcher = new Dispatcher({ sessions, allowEval: false })
    dispatcher.register(makeOpenUrlTool({ spawnProcess }))

    const res = await dispatcher.dispatch('electron_open_url', {
      url: 'myapp://open',
      mode: 'second-instance',
    })
    expect(res).toMatchObject({ ok: false, code: 'LAUNCH_FAILED' })
  })
})
