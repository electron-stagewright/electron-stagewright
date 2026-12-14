/**
 * Unit tests for `electron_open_url`: URL validation, the real `OPEN_URL_EVENT_BODY`
 * shim across macOS (`open-url`) and Linux/Windows (`second-instance`), `--allow-eval=main`
 * enforcement, `app.isDefaultProtocolClient` verification, and `second-instance`
 * process-spawn delivery with `shell: false`.
 */

import { EventEmitter } from 'node:events'
import type { SpawnOptions } from 'node:child_process'

import { afterEach, describe, expect, it, vi } from 'vitest'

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

function makeFakeChild(): SpawnedSecondInstance & { killCalls: number } {
  const child = new EventEmitter() as SpawnedSecondInstance & {
    pid: number
    killCalls: number
  }
  child.pid = 4242
  child.killCalls = 0
  child.kill = () => {
    child.killCalls += 1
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
    ['control character (NUL)', 'myapp://open\u0000bad'],
    ['control character (newline)', 'myapp://open\nbad'],
    ['malformed URL', 'not-a-url'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['uppercase JAVASCRIPT scheme', 'JAVASCRIPT:alert(1)'],
    ['file scheme', 'file:///etc/passwd'],
    ['data scheme', 'data:text/html,<script>alert(1)</script>'],
    ['vbscript scheme', 'vbscript:msgbox(1)'],
    ['about scheme', 'about:blank'],
    ['chrome scheme', 'chrome://settings'],
    ['devtools scheme', 'devtools://devtools/bundled/inspector.html'],
    ['blob scheme', 'blob:https://example.com/123'],
    ['view-source scheme', 'view-source:https://example.com'],
  ])('rejects %s', (_label, input) => {
    expect(validateDeepLinkUrl(input).ok).toBe(false)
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

    const res = await dispatcher.dispatch('electron_open_url', { url: 'myapp://open' })
    expect(res).toMatchObject({
      ok: false,
      code: 'PROTOCOL_NOT_REGISTERED',
      details: { scheme: 'myapp', url: 'myapp://open', platform: 'darwin' },
    })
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

    const res = await dispatcher.dispatch('electron_open_url', { url: 'myapp://open/42' })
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
      cwd: '/app',
      readyTimeoutMs: 0,
    })) as unknown as { ok: boolean; session_id: string }
    expect(launched.ok).toBe(true)

    const shellMetaUrl = 'myapp://cb?q=$(whoami);rm%20-rf'
    const res = await dispatcher.dispatch('electron_open_url', {
      url: shellMetaUrl,
      mode: 'second-instance',
      sessionId: launched.session_id,
    })
    expect(res).toMatchObject({
      ok: true,
      session_id: launched.session_id,
      url: shellMetaUrl,
      scheme: 'myapp',
      mode: 'second-instance',
      pid: 4242,
      exited: true,
      exit_code: 0,
      signal: null,
      timed_out: false,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      cmd: '/app/Electron',
      args: ['/app/main.js', '--user-data-dir=/tmp/ud', shellMetaUrl],
      opts: { cwd: '/app', stdio: 'ignore', shell: false, windowsHide: true },
    })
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

  it('second-instance mode kills a stray process on timeout and reports timed_out: true', async () => {
    const sessions = new SessionManager()
    const child = makeFakeChild()
    const spawnProcess: OpenUrlSpawnProcess = () => child
    sessions.register(new FakeTransport(), new FakeSession({ id: 's1' }), {
      executablePath: '/app/Electron',
      appPath: '/app/main.js',
    })
    const dispatcher = new Dispatcher({ sessions, allowEval: false })
    dispatcher.register(makeOpenUrlTool({ spawnProcess }))

    const res = await dispatcher.dispatch('electron_open_url', {
      url: 'myapp://open',
      mode: 'second-instance',
      timeoutMs: 20,
    })
    expect(res).toMatchObject({
      ok: true,
      mode: 'second-instance',
      exited: false,
      timed_out: true,
    })
    expect(child.killCalls).toBe(1)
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
