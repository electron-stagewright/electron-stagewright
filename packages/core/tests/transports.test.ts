/**
 * Unit tests for the transport abstraction. These focus on the shared contract
 * around the Playwright, CDP, and Injector implementations; protocol-specific
 * happy paths live in their dedicated fake-endpoint suites. These tests cover:
 *
 * - Capability matrix inspection (every transport declares its caps explicitly).
 * - Table-driven capability-vs-method drift detection (every method whose
 *   capability is `false` rejects with `TRANSPORT_UNSUPPORTED`).
 * - `assertCapability` helper.
 * - Refused-when-unsupported behaviour (Playwright transport's `attach` and
 *   `inject` reject because the matrix says false).
 * - Idempotent dispose contract on the abstract level (we cannot exercise the
 *   real Playwright session without launching Electron, but we can pin the
 *   contract via the type system and a lightweight runtime fake).
 */

import { existsSync } from 'node:fs'
import vm from 'node:vm'

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { StagewrightError } from '../src/errors/registry.js'
import {
  CDPTransport,
  InjectorTransport,
  PlaywrightElectronTransport,
  assertCapability,
  type AttachOptions,
  type InjectOptions,
  type ITransport,
  type LaunchOptions,
  type StopOptions,
  type TransportCapabilities,
  type TransportSession,
} from '../src/transports/index.js'
import type {
  PWConsoleMessage,
  PWDialog,
  PWRequest,
  PWRoute,
} from '../src/transports/playwright-electron-api.js'
import {
  buildPlaywrightLaunchOptions,
  loadPlaywrightElectron,
} from '../src/transports/playwright-electron.js'
import { NOTIFICATION_HOOK_BODY } from '../src/transports/native-instrumentation.js'
import {
  bodyContentTypeAllowed,
  captureBodyField,
  DEFAULT_BODY_CONTENT_TYPES,
  headerValue,
} from '../src/transports/network-filter.js'

const FAKE_SESSION: TransportSession = {
  id: 'fake-session',
  transport: 'playwright-electron',
  ownsProcess: true,
  ipc: { transport: 'playwright-electron' },
  console: { transport: 'playwright-electron' },
  evaluate: async <T = unknown>() => undefined as T,
  screenshot: async () => Buffer.alloc(0),
  reload: async () => undefined,
  navigate: async () => ({ navigated: true }),
  setWindowSize: async () => {
    throw new Error('unused')
  },
  webStorage: async () => ({ origin: 'https://app.example.com', entries: [] }),
  windowsList: async () => [],
  activateWindow: async () => ({
    id: 'fake-window',
    index: 0,
    title: '',
    visible: true,
    focused: true,
  }),
  surfacesList: async () => [],
  activeSurface: async () => ({
    id: 'fake-surface',
    kind: 'window',
    active: true,
    capabilities: { snapshot: true, interaction: true, rendererEval: true },
  }),
  activateSurface: async () => ({
    id: 'fake-surface',
    kind: 'window',
    active: true,
    capabilities: { snapshot: true, interaction: true, rendererEval: true },
  }),
  consoleLogs: async () => ({ entries: [], overflowed: 0 }),
  setDialogPolicy: async () => undefined,
  dialogEvents: async () => ({ entries: [], overflowed: 0, policy: { action: 'dismiss' } }),
  startNetworkCapture: async () => undefined,
  networkEvents: async () => ({ events: [], overflowed: 0 }),
  stopNetworkCapture: async () => undefined,
  stubNetwork: async () => undefined,
  clearNetworkStubs: async () => undefined,
  installClock: async () => undefined,
  setFixedTime: async () => undefined,
  setSystemTime: async () => undefined,
  advanceClock: async () => undefined,
  runClockFor: async () => undefined,
  pauseClockAt: async () => undefined,
  resumeClock: async () => undefined,
  getCookies: async () => [],
  setCookie: async () => undefined,
  clearCookies: async () => undefined,
  storageSnapshot: async () => ({ cookies: [], origins: [] }),
  getApplicationMenu: async () => null,
  invokeApplicationMenuItem: async () => ({ invoked: false, reason: 'not_found' }) as const,
  startNotificationCapture: async () => undefined,
  capturedNotifications: async () => [],
  stopNotificationCapture: async () => undefined,
  armFileDialogs: async () => ({ pending: 0, hooked: 'arm' }),
  fileDialogEvents: async () => ({ armed: false, pending: 0, events: [] }),
  disarmFileDialogs: async () => ({ armed: false, pending: 0, events: [] }),
  getTrays: async () => null,
  invokeTrayEvent: async () => null,
  click: async () => undefined,
  fill: async () => undefined,
  hover: async () => undefined,
  press: async () => undefined,
  typeText: async () => undefined,
  selectOption: async (_selector, values) => values,
  setChecked: async () => undefined,
  setInputFiles: async () => undefined,
  dragTo: async () => undefined,
  scroll: async () => undefined,
  detach: async () => undefined,
  dispose: async () => undefined,
}

function createFakePage(
  title: string,
  opts: {
    evalResult?: unknown
    inertSelectors?: readonly string[]
    goneSelectors?: readonly string[]
  } = {},
) {
  let screenshotCalls = 0
  // Records every interaction method invocation, in order, so tests can assert
  // PlaywrightSession routed the call to the right page method with the mapped
  // actionability options ({ force, timeoutMs } -> { force, timeout }).
  const interactions: { readonly method: string; readonly args: readonly unknown[] }[] = []
  const consoleHandlers: ((message: unknown) => void)[] = []
  const dialogHandlers: ((dialog: unknown) => void)[] = []
  const requestFinishedHandlers: ((request: unknown) => void)[] = []
  const requestFailedHandlers: ((request: unknown) => void)[] = []
  const routeHandlers: { url: string; handler: (route: PWRoute) => void | Promise<void> }[] = []
  // Records page.clock calls so the PlaywrightSession clock-seam tests can assert the mapping
  // (installClock -> install, advanceClock -> fastForward, setFixedTime -> setSystemTime+pauseAt, etc.).
  const clockCalls: { method: string; arg?: unknown }[] = []
  // Backing store for the fake BrowserContext (the storage seam): cookies + a storageState snapshot.
  type FakeCookie = { name: string; value: string; domain?: string; path?: string; url?: string }
  let cookieStore: FakeCookie[] = []
  const storageStateData = {
    cookies: cookieStore,
    origins: [] as { origin: string; localStorage: { name: string; value: string }[] }[],
  }
  const clearCookiesCalls: { name?: string; domain?: string; path?: string }[] = []
  // Editable-content model backing the type-effect check: fill/type/keyboard-type update a
  // selector's content; the type-effect signature read (evaluate with arg.settleMs) reads it.
  // Selectors in `inertSelectors` swallow input (content never changes), simulating a modern
  // editor's hidden textarea that ignores keystrokes — so a force-type into them is a no-op.
  const inert = new Set(opts.inertSelectors ?? [])
  // Selectors whose editable signature reads back as null — the element is gone or not reachable
  // via document.querySelector (e.g. inside a shadow root Playwright pierced but our eval cannot).
  // The effect check must skip (not throw) for these, even if input was routed to them.
  const gone = new Set(opts.goneSelectors ?? [])
  const editable = new Map<string, string>()
  let focused: string | undefined
  const setContent = (selector: string, value: string): void => {
    if (!inert.has(selector)) editable.set(selector, value)
  }
  const appendContent = (selector: string, text: string): void => {
    if (!inert.has(selector)) editable.set(selector, (editable.get(selector) ?? '') + text)
  }
  return {
    get screenshotCalls() {
      return screenshotCalls
    },
    clockCalls,
    clock: {
      install: async (options?: { time?: number | string }) => {
        clockCalls.push(
          options?.time !== undefined
            ? { method: 'install', arg: options.time }
            : { method: 'install' },
        )
      },
      setFixedTime: async (time: number | string) => {
        clockCalls.push({ method: 'setFixedTime', arg: time })
      },
      setSystemTime: async (time: number | string) => {
        clockCalls.push({ method: 'setSystemTime', arg: time })
      },
      fastForward: async (ticks: number) => {
        clockCalls.push({ method: 'fastForward', arg: ticks })
      },
      runFor: async (ticks: number) => {
        clockCalls.push({ method: 'runFor', arg: ticks })
      },
      pauseAt: async (time: number | string) => {
        clockCalls.push({ method: 'pauseAt', arg: time })
      },
      resume: async () => {
        clockCalls.push({ method: 'resume' })
      },
    },
    // Inspectors for the storage seam tests.
    get cookieStore() {
      return cookieStore
    },
    clearCookiesCalls,
    setStorageOrigins(
      origins: { origin: string; localStorage: { name: string; value: string }[] }[],
    ) {
      storageStateData.origins = origins
    },
    context() {
      return {
        cookies: async (_urls?: string | readonly string[]) => [...cookieStore],
        addCookies: async (cookies: readonly FakeCookie[]) => {
          cookieStore.push(...cookies)
        },
        clearCookies: async (options?: { name?: string; domain?: string; path?: string }) => {
          clearCookiesCalls.push(options ?? {})
          cookieStore =
            options?.name !== undefined ? cookieStore.filter((c) => c.name !== options.name) : []
          storageStateData.cookies = cookieStore
        },
        storageState: async () => ({
          cookies: [...cookieStore],
          origins: storageStateData.origins,
        }),
      }
    },
    interactions,
    url: () => `app:///${title}`,
    title: async () => title,
    evaluate: async <T = unknown>(
      fn: (payload: { readonly body: string; readonly arg?: unknown }) => unknown,
      arg?: { readonly body: string; readonly arg?: unknown },
    ): Promise<T> => {
      // The type-effect check reads an editable signature: arg carries { selector, settleMs }.
      // Serve it from the editable-content model so fill/type effect verification can be tested
      // without a real DOM.
      const inner = arg?.arg as { selector?: unknown; settleMs?: unknown } | undefined
      if (inner && 'settleMs' in inner && typeof inner.selector === 'string') {
        if (gone.has(inner.selector)) return null as T
        return (editable.get(inner.selector) ?? '') as T
      }
      // The scroll-into-view body queries `document`, which does not exist in the
      // Node test environment. When a test supplies `evalResult`, short-circuit to
      // it so the transport's found/not-found handling can be exercised without a
      // DOM (the real renderer execution is covered by the gated Electron smoke).
      if (opts.evalResult !== undefined) return opts.evalResult as T
      if (arg === undefined) return undefined as T
      return fn(arg) as T
    },
    screenshot: async () => {
      screenshotCalls += 1
      return Buffer.from(title)
    },
    isVisible: async () => true,
    focus: async (selector: string, opts?: unknown) => {
      focused = selector
      interactions.push({ method: 'focus', args: [selector, opts] })
    },
    click: async (selector: string, opts?: unknown) => {
      focused = selector
      interactions.push({ method: 'click', args: [selector, opts] })
    },
    fill: async (selector: string, value: string, opts?: unknown) => {
      setContent(selector, value)
      interactions.push({ method: 'fill', args: [selector, value, opts] })
    },
    hover: async (selector: string, opts?: unknown) => {
      interactions.push({ method: 'hover', args: [selector, opts] })
    },
    press: async (selector: string, key: string, opts?: unknown) => {
      interactions.push({ method: 'press', args: [selector, key, opts] })
    },
    type: async (selector: string, text: string, opts?: unknown) => {
      appendContent(selector, text)
      interactions.push({ method: 'type', args: [selector, text, opts] })
    },
    selectOption: async (selector: string, values: readonly string[], opts?: unknown) => {
      interactions.push({ method: 'selectOption', args: [selector, values, opts] })
      return values
    },
    check: async (selector: string, opts?: unknown) => {
      interactions.push({ method: 'check', args: [selector, opts] })
    },
    uncheck: async (selector: string, opts?: unknown) => {
      interactions.push({ method: 'uncheck', args: [selector, opts] })
    },
    setInputFiles: async (selector: string, files: readonly string[], opts?: unknown) => {
      interactions.push({ method: 'setInputFiles', args: [selector, files, opts] })
    },
    dragAndDrop: async (source: string, target: string, opts?: unknown) => {
      interactions.push({ method: 'dragAndDrop', args: [source, target, opts] })
    },
    keyboard: {
      press: async (key: string) => {
        interactions.push({ method: 'keyboard.press', args: [key] })
      },
      type: async (text: string) => {
        // Global keystrokes land in the focused element (the force path focuses first).
        if (focused !== undefined) appendContent(focused, text)
        interactions.push({ method: 'keyboard.type', args: [text] })
      },
    },
    mouse: {
      wheel: async (deltaX: number, deltaY: number) => {
        interactions.push({ method: 'mouse.wheel', args: [deltaX, deltaY] })
      },
    },
    // Console- and dialog-event capture: store each listener and expose emitters so
    // tests can drive PlaywrightSession's buffers without a real renderer.
    consoleHandlers,
    dialogHandlers,
    on(
      event: 'console' | 'dialog' | 'requestfinished' | 'requestfailed',
      handler:
        | ((message: PWConsoleMessage) => void)
        | ((dialog: PWDialog) => void)
        | ((request: PWRequest) => void),
    ) {
      if (event === 'console') consoleHandlers.push(handler as (arg: unknown) => void)
      else if (event === 'dialog') dialogHandlers.push(handler as (arg: unknown) => void)
      else if (event === 'requestfinished')
        requestFinishedHandlers.push(handler as (arg: unknown) => void)
      else if (event === 'requestfailed')
        requestFailedHandlers.push(handler as (arg: unknown) => void)
    },
    emitConsole(message: { type: string; text: string; location?: unknown }) {
      const msg = {
        type: () => message.type,
        text: () => message.text,
        location: () => message.location ?? {},
      }
      for (const handler of consoleHandlers) handler(msg)
    },
    /**
     * Drive a native dialog through the attached listener. Returns a record of how
     * the session resolved it (accept/dismiss + any prompt text) for assertions.
     */
    emitDialog(spec: {
      type: string
      message?: string
      defaultValue?: string
      throwOnRead?: boolean
    }) {
      const record: { accepted: boolean; dismissed: boolean; promptText: string | undefined } = {
        accepted: false,
        dismissed: false,
        promptText: undefined,
      }
      const dialog = {
        type: () => {
          // Simulate a malformed dialog handle whose getter throws, to exercise the
          // listener's fire-and-forget rejection guard.
          if (spec.throwOnRead === true) throw new Error('broken dialog handle')
          return spec.type
        },
        message: () => spec.message ?? '',
        defaultValue: () => spec.defaultValue ?? '',
        accept: async (promptText?: string) => {
          record.accepted = true
          record.promptText = promptText
        },
        dismiss: async () => {
          record.dismissed = true
        },
      }
      for (const handler of dialogHandlers) handler(dialog)
      return record
    },
    /** Drive a completed request through the `requestfinished` listeners (with an optional response). */
    emitRequestFinished(spec: {
      url: string
      method?: string
      resourceType?: string
      requestHeaders?: Record<string, string>
      postData?: string
      status?: number
      responseHeaders?: Record<string, string>
      responseBody?: string
      /** When set, the fake `response.body()` rejects (simulates an already-consumed / absent body). */
      responseBodyThrows?: boolean
      /** Awaited inside `response.body()` — lets a test interleave a stop into the body await. */
      onBodyRead?: () => void | Promise<void>
      durationMs?: number
    }): void {
      const request: PWRequest = {
        url: () => spec.url,
        method: () => spec.method ?? 'GET',
        resourceType: () => spec.resourceType ?? 'fetch',
        headers: () => spec.requestHeaders ?? {},
        postData: () => spec.postData ?? null,
        timing: () => ({ startTime: 0, responseEnd: spec.durationMs ?? -1 }),
        failure: () => null,
        response: async () =>
          spec.status === undefined
            ? null
            : {
                status: () => spec.status as number,
                headers: () => spec.responseHeaders ?? {},
                body: async () => {
                  if (spec.onBodyRead !== undefined) await spec.onBodyRead()
                  if (spec.responseBodyThrows === true) throw new Error('body unavailable')
                  return Buffer.from(spec.responseBody ?? '', 'utf8')
                },
              },
      }
      for (const handler of requestFinishedHandlers) handler(request)
    },
    /** Drive a failed request through the `requestfailed` listeners. */
    emitRequestFailed(spec: {
      url: string
      method?: string
      requestHeaders?: Record<string, string>
      postData?: string
      errorText?: string
    }): void {
      const request: PWRequest = {
        url: () => spec.url,
        method: () => spec.method ?? 'GET',
        resourceType: () => 'fetch',
        headers: () => spec.requestHeaders ?? {},
        postData: () => spec.postData ?? null,
        timing: () => ({ startTime: 0, responseEnd: -1 }),
        failure: () => ({ errorText: spec.errorText ?? 'net::ERR_FAILED' }),
        response: async () => null,
      }
      for (const handler of requestFailedHandlers) handler(request)
    },
    // Request-interception stubbing: store each registered route handler (and drop it on unroute) so
    // tests can drive PlaywrightSession's stub seam without a real renderer.
    async route(url: string, handler: (route: PWRoute) => void | Promise<void>) {
      routeHandlers.push({ url, handler })
    },
    async unroute(url: string, handler: (route: PWRoute) => void | Promise<void>) {
      const index = routeHandlers.findIndex((r) => r.url === url && r.handler === handler)
      if (index !== -1) routeHandlers.splice(index, 1)
    },
    /**
     * Drive a request through the registered interceptor(s) and report how the route resolved
     * (`fulfilled` opts / `aborted` code / `continued`). `intercepted` is false when no route is
     * attached — i.e. the request would have gone live.
     */
    async emitRoute(spec: { url: string; method?: string }) {
      const record: {
        intercepted: boolean
        continued: boolean
        fulfilled: Parameters<PWRoute['fulfill']>[0] | undefined
        aborted: string | undefined
      } = {
        intercepted: routeHandlers.length > 0,
        continued: false,
        fulfilled: undefined,
        aborted: undefined,
      }
      const route: PWRoute = {
        request: () =>
          ({ url: () => spec.url, method: () => spec.method ?? 'GET' }) as unknown as PWRequest,
        continue: async () => {
          record.continued = true
        },
        fulfill: async (opts) => {
          record.fulfilled = opts
        },
        abort: async (code) => {
          record.aborted = code
        },
      }
      for (const { handler } of routeHandlers) await handler(route)
      return record
    },
  }
}

function createFakeElectronApp(
  initialPages: ReturnType<typeof createFakePage>[],
  electronModule: unknown = { value: 3 },
  appOpts: { readonly hangClose?: boolean } = {},
) {
  let pages = initialPages
  let closeCalls = 0
  let firstWindowCalls = 0
  const killSignals: string[] = []
  const windowHandlers: ((page: ReturnType<typeof createFakePage>) => void)[] = []
  const closeHandlers: (() => void)[] = []
  return {
    get closeCalls() {
      return closeCalls
    },
    get firstWindowCalls() {
      return firstWindowCalls
    },
    killSignals,
    setPages: (nextPages: ReturnType<typeof createFakePage>[]) => {
      pages = nextPages
    },
    /** Register a late-opened window the way Playwright fires its `window` event. */
    emitWindow(page: ReturnType<typeof createFakePage>) {
      pages = [...pages, page]
      for (const handler of windowHandlers) handler(page)
    },
    /** Simulate the app process exiting on its own, as Playwright's `close` event reports. */
    emitClose() {
      for (const handler of closeHandlers) handler()
    },
    on(event: 'window' | 'close', handler: (page: ReturnType<typeof createFakePage>) => void) {
      if (event === 'window') windowHandlers.push(handler)
      if (event === 'close') closeHandlers.push(handler as () => void)
    },
    windows: () => pages,
    firstWindow: async () => {
      firstWindowCalls += 1
      const page = pages[0]
      if (page === undefined) throw new Error('no windows')
      return page
    },
    evaluate: async <T = unknown>(
      fn: (
        electronApp: unknown,
        payload: { readonly body: string; readonly arg?: unknown },
      ) => unknown,
      arg?: { readonly body: string; readonly arg?: unknown },
    ): Promise<T> => {
      // Mirror real Playwright: electronApp.evaluate(fn) runs the fn with the electron module as the
      // first arg whether or not a payload is given (the native-UI serializer takes no payload arg).
      return fn(electronModule, arg as { readonly body: string; readonly arg?: unknown }) as T
    },
    close: async () => {
      closeCalls += 1
      // A hung app never resolves its close — exercises the stop escalation.
      if (appOpts.hangClose === true) await new Promise(() => {})
    },
    process: () => ({
      pid: 123,
      kill: (signal: string) => {
        killSignals.push(signal)
        return true
      },
    }),
  }
}

describe('PlaywrightElectronTransport', () => {
  const t = new PlaywrightElectronTransport()

  it('declares its capabilities up front', () => {
    expect(t.id).toBe('playwright-electron')
    expect(t.capabilities).toMatchObject({
      canLaunch: true,
      canAttach: false,
      canInject: false,
      canIntercept: true,
      canControlClock: true,
      canAccessStorage: true,
      canAccessNativeUI: true,
      supportsMainEval: true,
      supportsRendererEval: true,
      supportsInteraction: true,
      supportsPinnedEvaluate: true,
    })
  })

  it('attach() rejects with TRANSPORT_UNSUPPORTED (canAttach is false)', async () => {
    await expect(t.attach({} as AttachOptions)).rejects.toBeInstanceOf(StagewrightError)
    await expect(t.attach({} as AttachOptions)).rejects.toMatchObject({
      code: 'TRANSPORT_UNSUPPORTED',
    })
  })

  it('inject() rejects with TRANSPORT_UNSUPPORTED (canInject is false)', async () => {
    await expect(t.inject({ pid: 0 } as InjectOptions)).rejects.toBeInstanceOf(StagewrightError)
    await expect(t.inject({ pid: 0 } as InjectOptions)).rejects.toMatchObject({
      code: 'TRANSPORT_UNSUPPORTED',
    })
  })

  it('stop() and forceKill() delegate to session.dispose() and are safe on a fresh fake', async () => {
    await expect(t.stop(FAKE_SESSION)).resolves.toEqual({ escalated: false })
    await expect(t.forceKill(FAKE_SESSION)).resolves.toBeUndefined()
  })

  it('launch() surfaces TRANSPORT_UNSUPPORTED when the playwright peer cannot load', async () => {
    // The transport contract is that a peer-load failure reaches the caller as a
    // registered StagewrightError, never a raw dependency error. We inject a
    // failing loader so this is deterministic regardless of whether playwright
    // happens to be installed in the dev environment (it is a devDep for the
    // real-Electron smoke test, so we must not depend on its absence here).
    const missing = new PlaywrightElectronTransport({
      loadElectron: () =>
        Promise.reject(
          new StagewrightError(
            'TRANSPORT_UNSUPPORTED',
            'Playwright peer dependency is not installed.',
          ),
        ),
    })
    const result = await missing
      .launch({ appPath: '/nonexistent/app' } as LaunchOptions)
      .catch((e: unknown) => e)
    expect(result).toBeInstanceOf(StagewrightError)
    expect((result as StagewrightError).code).toBe('TRANSPORT_UNSUPPORTED')
  })

  it('reports an actionable remediation when Playwright cannot resolve Electron', async () => {
    const missingRuntime = new PlaywrightElectronTransport({
      loadElectron: async () => ({
        launch: async () => {
          throw new Error("Cannot find module 'electron'")
        },
      }),
    })

    await expect(missingRuntime.launch({ appPath: '/abs/main.js' })).rejects.toMatchObject({
      code: 'ELECTRON_RUNTIME_MISSING',
      message: expect.stringContaining('--package electron'),
      details: { reason: 'package_missing' },
    })
  })

  it('refuses a default-runtime launch before Playwright can download a missing binary', async () => {
    const launched: unknown[] = []
    const electron = await loadPlaywrightElectron({
      importPlaywright: async () => ({
        _electron: {
          launch: (opts) => {
            launched.push(opts)
            return Promise.reject(new Error('launched'))
          },
        },
      }),
      inspectElectron: async () => ({
        ok: false,
        reason: 'binary_missing',
        message: 'electron@42.11.10 has no binary.',
        version: '42.11.10',
      }),
    })
    const transport = new PlaywrightElectronTransport({ loadElectron: async () => electron })

    await expect(transport.launch({ appPath: '/abs/main.js' })).rejects.toMatchObject({
      code: 'ELECTRON_RUNTIME_MISSING',
      message: expect.stringContaining('install-electron'),
      details: { reason: 'binary_missing', electron_version: '42.11.10' },
    })
    expect(launched).toEqual([])
  })

  it.each(['package_missing', 'binary_missing'] as const)(
    'launches a named executable even when the default runtime has %s',
    async (reason) => {
      let inspected = false
      const app = createFakeElectronApp([])
      const electron = await loadPlaywrightElectron({
        importPlaywright: async () => ({
          _electron: { launch: async () => app },
        }),
        inspectElectron: async () => {
          inspected = true
          return { ok: false, reason, message: 'Default Electron is unavailable.' }
        },
      })

      await expect(electron.launch({ executablePath: '/abs/Electron' })).resolves.toBe(app)
      expect(inspected).toBe(false)
    },
  )

  it('maps a main-process appPath to Playwright args instead of executablePath', () => {
    const opts = buildPlaywrightLaunchOptions(
      {
        appPath: '/abs/main.js',
        args: ['--dev'],
        cwd: '/tmp/app',
        timeoutMs: 123,
      },
      'win32',
    )
    expect(opts).toMatchObject({
      args: ['/abs/main.js', '--dev'],
      cwd: '/tmp/app',
      timeout: 123,
    })
    expect(Object.prototype.hasOwnProperty.call(opts, 'executablePath')).toBe(false)
  })

  it('supports an explicit Electron executable plus a main entry', () => {
    const opts = buildPlaywrightLaunchOptions(
      {
        executablePath: '/Applications/MyApp.app/Contents/MacOS/MyApp',
        appPath: '/abs/main.js',
        args: ['--flag'],
      },
      'win32',
    )
    expect(opts.executablePath).toBe('/Applications/MyApp.app/Contents/MacOS/MyApp')
    expect(opts.args).toEqual(['/abs/main.js', '--flag'])
  })

  it('allows executable-only launches for packaged apps', () => {
    const opts = buildPlaywrightLaunchOptions(
      {
        executablePath: '/Applications/MyApp.app/Contents/MacOS/MyApp',
        args: ['--flag'],
      },
      'win32',
    )
    expect(opts.executablePath).toBe('/Applications/MyApp.app/Contents/MacOS/MyApp')
    expect(opts.args).toEqual(['--flag'])
  })

  it.each([
    {
      platform: 'darwin' as const,
      args: undefined,
      expected: ['/abs/main.js', '--use-mock-keychain'],
    },
    {
      platform: 'linux' as const,
      args: undefined,
      expected: ['/abs/main.js', '--password-store=basic'],
    },
    { platform: 'win32' as const, args: undefined, expected: ['/abs/main.js'] },
    {
      platform: 'darwin' as const,
      args: ['--use-mock-keychain'],
      expected: ['/abs/main.js', '--use-mock-keychain'],
    },
    {
      platform: 'linux' as const,
      args: ['--password-store=gnome-libsecret'],
      expected: ['/abs/main.js', '--password-store=gnome-libsecret'],
    },
    {
      platform: 'darwin' as const,
      args: ['--', '--use-mock-keychain'],
      expected: ['/abs/main.js', '--use-mock-keychain', '--', '--use-mock-keychain'],
    },
  ])(
    'keeps a $platform development launch off the OS credential store by default',
    ({ platform, args, expected }) => {
      const opts = buildPlaywrightLaunchOptions(
        { appPath: '/abs/main.js', ...(args !== undefined ? { args } : {}) },
        platform,
      )
      expect(opts.args).toEqual(expected)
    },
  )

  it('adds no credential-store switch under credentialStore "system"', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const opts = buildPlaywrightLaunchOptions(
        { appPath: '/abs/main.js', credentialStore: 'system' },
        platform,
      )
      expect(opts.args).toEqual(['/abs/main.js'])
    }
  })

  it('merges caller env over process.env instead of replacing the environment', () => {
    const oldValue = process.env['STAGEWRIGHT_TEST_KEEP']
    process.env['STAGEWRIGHT_TEST_KEEP'] = 'from-process'
    try {
      const opts = buildPlaywrightLaunchOptions({
        appPath: '/abs/main.js',
        env: { STAGEWRIGHT_TEST_CUSTOM: 'from-call' },
      })
      expect(opts.env?.['STAGEWRIGHT_TEST_KEEP']).toBe('from-process')
      expect(opts.env?.['STAGEWRIGHT_TEST_CUSTOM']).toBe('from-call')
    } finally {
      if (oldValue === undefined) {
        delete process.env['STAGEWRIGHT_TEST_KEEP']
      } else {
        process.env['STAGEWRIGHT_TEST_KEEP'] = oldValue
      }
    }
  })

  it('rejects launches with no appPath or executablePath', () => {
    expect(() => buildPlaywrightLaunchOptions({})).toThrow(StagewrightError)
    try {
      buildPlaywrightLaunchOptions({})
    } catch (err) {
      expect(err).toBeInstanceOf(StagewrightError)
      if (err instanceof StagewrightError) {
        expect(err.code).toBe('BAD_ARGUMENT')
      }
    }
  })

  it('keeps window ids stable when Playwright window ordering changes', async () => {
    const pageA = createFakePage('A')
    const pageB = createFakePage('B')
    const app = createFakeElectronApp([pageA, pageB])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })

    const session = await transport.launch({ appPath: '/abs/main.js' })
    const firstList = await session.windowsList()
    expect(firstList.map((w) => w.title)).toEqual(['A', 'B'])
    const firstId = firstList[0]?.id
    expect(firstId).toBeDefined()

    app.setPages([pageB, pageA])
    await session.screenshot({ kind: 'id', id: firstId ?? '' })

    expect(pageA.screenshotCalls).toBe(1)
    expect(pageB.screenshotCalls).toBe(0)
  })

  it('hands the default credential-store switch to Playwright on launch', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    let received: { args?: readonly string[] } | undefined
    const transport = new PlaywrightElectronTransport({
      platform: 'linux',
      loadElectron: async () => ({
        launch: async (opts) => {
          received = opts
          return app
        },
      }),
    })

    await transport.launch({ appPath: '/abs/main.js', args: ['--dev'] })

    expect(received?.args).toEqual(['/abs/main.js', '--password-store=basic', '--dev'])
  })

  it.each([
    { platform: 'linux', opts: {}, expected: ['--no-sandbox', '--password-store=basic'] },
    { platform: 'darwin', opts: {}, expected: ['--use-mock-keychain'] },
    { platform: 'darwin', opts: { args: ['--use-mock-keychain'] }, expected: [] },
    { platform: 'darwin', opts: { credentialStore: 'system' }, expected: [] },
    { platform: 'win32', opts: {}, expected: [] },
  ] as const)(
    'records only the switches it added to the $platform launch',
    async ({ platform, opts, expected }) => {
      const app = createFakeElectronApp([createFakePage('A')])
      const transport = new PlaywrightElectronTransport({
        platform,
        loadElectron: async () => ({ launch: async () => app }),
      })

      const session = await transport.launch({ appPath: '/abs/main.js', ...opts })

      expect(session.launchSwitches).toEqual(expected)
    },
  )

  it('gives firstWindow only the part of timeoutMs that launch left', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const page = await app.firstWindow()
    let windowTimeout: number | undefined
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({
        launch: async () => {
          await new Promise((resolve) => setTimeout(resolve, 50))
          return {
            ...app,
            firstWindow: async (options?: { timeout?: number }) => {
              windowTimeout = options?.timeout
              return page
            },
          }
        },
      }),
    })

    await transport.launch({ appPath: '/abs/main.js', timeoutMs: 1000 })

    expect(windowTimeout).toBeGreaterThan(0)
    expect(windowTimeout).toBeLessThanOrEqual(960)
  })

  it('waits for the first window before returning a launched session', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })

    await transport.launch({ appPath: '/abs/main.js' })

    expect(app.firstWindowCalls).toBe(1)
  })

  it('reaps a launch whose first window never arrives when close() hangs', async () => {
    vi.useFakeTimers()
    try {
      const app = createFakeElectronApp([], undefined, { hangClose: true })
      const transport = new PlaywrightElectronTransport({
        loadElectron: async () => ({ launch: async () => app }),
      })

      const launching = transport.launch({ appPath: '/abs/main.js' })
      const settled = expect(launching).rejects.toMatchObject({ code: 'LAUNCH_FAILED' })
      await vi.advanceTimersByTimeAsync(15_000)
      await settled

      expect(app.closeCalls).toBe(1)
      expect(app.killSignals).toEqual(['SIGKILL'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('executes main and renderer evaluate bodies with the supplied arg', async () => {
    const app = createFakeElectronApp([createFakePage('A')], { value: 40 })
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })

    const session = await transport.launch({ appPath: '/abs/main.js' })
    await expect(
      session.evaluate('main', 'return electronApp.value + arg.delta;', { delta: 2 }),
    ).resolves.toBe(42)
    await expect(session.evaluate('renderer', 'return arg.label;', { label: 'ok' })).resolves.toBe(
      'ok',
    )
  })

  it('evaluates with expectedSurfaceId only on that active surface and refuses it for main', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })
    const active = await session.activeSurface()
    const hits: number[] = []
    const body = 'arg.hits.push(1); return arg.hits.length;'

    await expect(
      session.evaluate('renderer', body, { hits }, { expectedSurfaceId: active.id }),
    ).resolves.toBe(1)
    await expect(
      session.evaluate('renderer', body, { hits }, { expectedSurfaceId: 'surface-elsewhere' }),
    ).rejects.toMatchObject({
      code: 'SURFACE_NOT_ACTIVE',
      details: { surfaceId: 'surface-elsewhere', activeSurfaceId: active.id },
    })
    await expect(
      session.evaluate('main', body, { hits }, { expectedSurfaceId: active.id }),
    ).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
    expect(hits).toEqual([1])
    await expect(session.activeSurface()).resolves.toMatchObject({ id: active.id })
  })

  it('refuses a pinned evaluation as not-active before recovering a closed selected window', async () => {
    const pageA = createFakePage('A')
    const app = createFakeElectronApp([pageA, createFakePage('B')])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })
    const [surfaceA, surfaceB] = await session.surfacesList()
    if (surfaceA === undefined || surfaceB === undefined) throw new Error('expected two surfaces')
    await session.activateSurface(surfaceB.id)
    app.setPages([pageA])
    const hits: number[] = []

    await expect(
      session.evaluate(
        'renderer',
        'arg.hits.push(1);',
        { hits },
        { expectedSurfaceId: surfaceA.id },
      ),
    ).rejects.toMatchObject({
      code: 'SURFACE_NOT_ACTIVE',
      details: { surfaceId: surfaceA.id, activeSurfaceId: surfaceB.id },
    })
    expect(hits).toEqual([])
    // Recovery to a live window is left to the next unpinned call.
    await expect(session.activeSurface()).resolves.toMatchObject({ id: surfaceB.id })
  })

  it('reports a non-retryable SESSION_DISCONNECTED once the launched app exits on its own', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })

    const session = await transport.launch({ appPath: '/abs/main.js' })
    app.emitClose()

    await expect(session.windowsList()).rejects.toMatchObject({ code: 'SESSION_DISCONNECTED' })
    await expect(session.evaluate('renderer', 'return 1;')).rejects.toMatchObject({
      code: 'SESSION_DISCONNECTED',
    })
    await expect(session.consoleLogs()).resolves.toMatchObject({ entries: [] })
    await expect(transport.stop(session)).resolves.toEqual({ escalated: false })
  })

  it('kills the whole process tree on a forced stop, and SIGKILLs the pid when that fails', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const trees: number[] = []
    let treeKilled = true
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
      killProcessTree: async (pid) => {
        trees.push(pid)
        return treeKilled
      },
    })
    await transport.forceKill(await transport.launch({ appPath: '/abs/main.js' }))
    expect(trees).toEqual([123])
    expect(app.killSignals).toEqual([])

    treeKilled = false
    await transport.forceKill(await transport.launch({ appPath: '/abs/main.js' }))
    expect(trees).toEqual([123, 123])
    expect(app.killSignals).toEqual(['SIGKILL'])
  })

  it('tells the tree killer when the app has already exited, and skips the pid fallback', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const process = app.process
    app.process = () => ({ ...process(), exitCode: 0, signalCode: null })
    const seen: Array<{ readonly exited?: boolean } | undefined> = []
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
      killProcessTree: async (_pid, opts) => {
        seen.push(opts)
        return false
      },
    })
    await transport.forceKill(await transport.launch({ appPath: '/abs/main.js' }))
    expect(seen).toEqual([{ exited: true }])
    expect(app.killSignals).toEqual([])
  })

  it('kills the whole process tree when a hung close escalates', async () => {
    vi.useFakeTimers()
    try {
      const app = createFakeElectronApp([createFakePage('A')], undefined, { hangClose: true })
      const trees: number[] = []
      const transport = new PlaywrightElectronTransport({
        loadElectron: async () => ({ launch: async () => app }),
        killProcessTree: async (pid) => {
          trees.push(pid)
          return true
        },
      })
      const session = await transport.launch({ appPath: '/abs/main.js' })
      const stopping = transport.stop(session, { timeoutMs: 1_000 })
      await vi.advanceTimersByTimeAsync(7_000)
      await expect(stopping).resolves.toEqual({ escalated: true })
      expect(trees).toEqual([123])
      expect(app.killSignals).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('forceKill() sends SIGKILL for Playwright-owned sessions and marks them stopped', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })

    const session = await transport.launch({ appPath: '/abs/main.js' })
    await transport.forceKill(session)
    await transport.forceKill(session)

    expect(app.killSignals).toEqual(['SIGKILL'])
    expect(app.closeCalls).toBe(1)
    await expect(session.windowsList()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })

  it('routes interaction methods to the active page with mapped actionability options', async () => {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    // { force, timeoutMs } collapses to Playwright's { force, timeout }.
    await session.click('#go', { force: true, timeoutMs: 500 })
    await session.fill('#name', 'Ada', { timeoutMs: 250 })
    await session.hover('#menu')
    await session.setChecked('#agree', true)
    await session.setChecked('#agree', false)
    await session.setInputFiles('#file', ['/abs/a.txt', '/abs/b.txt'], {
      force: true,
      timeoutMs: 125,
    })
    await session.dragTo('#src', '#dst', { force: true })

    expect(page.interactions).toEqual([
      { method: 'click', args: ['#go', { force: true, timeout: 500 }] },
      { method: 'fill', args: ['#name', 'Ada', { timeout: 250 }] },
      { method: 'hover', args: ['#menu', {}] },
      { method: 'check', args: ['#agree', {}] },
      { method: 'uncheck', args: ['#agree', {}] },
      { method: 'setInputFiles', args: ['#file', ['/abs/a.txt', '/abs/b.txt'], { timeout: 125 }] },
      { method: 'dragAndDrop', args: ['#src', '#dst', { force: true }] },
    ])

    expect(session.transport).toBe('playwright-electron')
  })

  it('maps click button + clickCount onto Playwright click options', async () => {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await session.click('#ctx', { button: 'right', clickCount: 2, timeoutMs: 300 })

    expect(page.interactions).toEqual([
      { method: 'click', args: ['#ctx', { timeout: 300, button: 'right', clickCount: 2 }] },
    ])
  })

  it('typeText emits real keystrokes via the selector or the active keyboard', async () => {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await session.typeText('hello', { selector: '#editor', timeoutMs: 200 })
    await session.typeText('world')

    expect(page.interactions).toEqual([
      { method: 'type', args: ['#editor', 'hello', { timeout: 200 }] },
      { method: 'keyboard.type', args: ['world'] },
    ])
  })

  it('returns the resolved values from selectOption', async () => {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await expect(session.selectOption('#sel', ['x', 'y'])).resolves.toEqual(['x', 'y'])
    expect(page.interactions).toEqual([{ method: 'selectOption', args: ['#sel', ['x', 'y'], {}] }])
  })

  it('press targets a selector when given one, else the active keyboard', async () => {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await session.press('Enter', { selector: '#input', timeoutMs: 100 })
    await session.press('Escape')

    expect(page.interactions).toEqual([
      { method: 'press', args: ['#input', 'Enter', { timeout: 100 }] },
      { method: 'keyboard.press', args: ['Escape'] },
    ])
  })

  it('force routes typeText/press through focus + the active keyboard (offscreen editor inputs)', async () => {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    // force:true must NOT call page.type/page.press (which enforce visibility and would
    // reject Monaco's aria-hidden textarea); instead focus the selector (focus tolerates
    // non-visible elements) then drive the global keyboard.
    await session.typeText('hi', {
      selector: '.monaco-editor textarea',
      force: true,
      timeoutMs: 300,
    })
    await session.press('Control+A', { selector: '.monaco-editor textarea', force: true })

    expect(page.interactions).toEqual([
      { method: 'focus', args: ['.monaco-editor textarea', { timeout: 300 }] },
      { method: 'keyboard.type', args: ['hi'] },
      { method: 'focus', args: ['.monaco-editor textarea', {}] },
      { method: 'keyboard.press', args: ['Control+A'] },
    ])
  })

  it('force-typing into an input that ignores it returns TYPE_NO_EFFECT (no false ok)', async () => {
    // The selector is inert — it swallows keystrokes (a modern Monaco editor's hidden textarea
    // whose real input is an EditContext element). The content never changes, so the type-effect
    // check must reject instead of reporting success.
    const page = createFakePage('A', { inertSelectors: ['.monaco-editor textarea'] })
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await expect(
      session.typeText('hello', { selector: '.monaco-editor textarea', force: true }),
    ).rejects.toMatchObject({ code: 'TYPE_NO_EFFECT' })
  })

  it('fill into an input that ignores it returns TYPE_NO_EFFECT', async () => {
    const page = createFakePage('A', { inertSelectors: ['#readonly'] })
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await expect(session.fill('#readonly', 'value', { force: true })).rejects.toMatchObject({
      code: 'TYPE_NO_EFFECT',
    })
  })

  it('fill that lands (content changes) resolves without error', async () => {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await expect(session.fill('#name', 'Ada')).resolves.toBeUndefined()
  })

  it('force-typing into an editable that accepts it resolves (content lands)', async () => {
    // Force-path success symmetry: when the focused target DOES accept keystrokes (a
    // contenteditable / EditContext content area, modelled here by a non-inert selector whose
    // content grows), the effect check sees the change and reports success — it only rejects a
    // genuine swallow. Without this case, only the failing force path was exercised.
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await expect(
      session.typeText('hello', { selector: '#editable', force: true }),
    ).resolves.toBeUndefined()
  })

  it('non-force typing into an input that ignores it returns TYPE_NO_EFFECT', async () => {
    // The non-force path (page.type, real per-character keystrokes) runs the same effect check
    // as the force path — a swallowed keystroke must reject, not report a false success.
    const page = createFakePage('A', { inertSelectors: ['#inert'] })
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await expect(session.typeText('hello', { selector: '#inert' })).rejects.toMatchObject({
      code: 'TYPE_NO_EFFECT',
    })
  })

  it('typing a selector whose content cannot be read back does not block (null signature)', async () => {
    // A null signature read means the element is gone / unreachable via document.querySelector;
    // the effect check skips rather than risk a spurious TYPE_NO_EFFECT, even though input was
    // routed to it (here keyboard.type after focus). Errs toward not-throwing by design.
    const page = createFakePage('A', { goneSelectors: ['#gone'] })
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await expect(
      session.typeText('hello', { selector: '#gone', force: true }),
    ).resolves.toBeUndefined()
  })

  it('scrolls via the mouse wheel when no selector is supplied', async () => {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await session.scroll({ dx: 0, dy: 480 })
    await session.scroll({})

    expect(page.interactions).toEqual([
      { method: 'mouse.wheel', args: [0, 480] },
      { method: 'mouse.wheel', args: [0, 0] },
    ])
  })

  it('resolves when scroll-into-view finds the target element', async () => {
    const page = createFakePage('A', { evalResult: true })
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await expect(session.scroll({ selector: '#present' })).resolves.toBeUndefined()
    // The selector path goes through the renderer, never the wheel.
    expect(page.interactions).toEqual([])
  })

  it('waits up to timeoutMs for scroll-into-view to find the target element', async () => {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })
    const documentGlobal = globalThis as typeof globalThis & { document?: Document }
    const previousDocument = documentGlobal.document
    let scrolled = false
    let queries = 0
    const lateButton = {
      scrollIntoView: () => {
        scrolled = true
      },
    }

    // Keep the renderer poll deterministic: the first lookup misses, then the
    // next polling pass finds the element. A host timer used to add a JSDOM node
    // after 1 ms, which could be delayed past this test's short deadline when
    // the full Electron suite was busy launching processes.
    documentGlobal.document = {
      querySelector: (selector: string) =>
        selector === '#late' && queries++ > 0 ? lateButton : null,
    } as unknown as Document

    try {
      await expect(session.scroll({ selector: '#late', timeoutMs: 1_000 })).resolves.toBeUndefined()
    } finally {
      if (previousDocument === undefined) {
        delete documentGlobal.document
      } else {
        documentGlobal.document = previousDocument
      }
    }
    expect(scrolled).toBe(true)
    expect(queries).toBeGreaterThanOrEqual(2)
  })

  it('rejects with SELECTOR_NO_MATCH when scroll-into-view finds no element', async () => {
    const page = createFakePage('A', { evalResult: false })
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await expect(session.scroll({ selector: '#missing' })).rejects.toMatchObject({
      code: 'SELECTOR_NO_MATCH',
    })
  })

  it('refuses interaction after the session is disposed', async () => {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })
    await session.dispose()

    await expect(session.click('#go')).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })
})

describe('CDPTransport', () => {
  const t = new CDPTransport()

  it('declares its capabilities up front', () => {
    expect(t.id).toBe('cdp')
    expect(t.capabilities).toMatchObject({
      canLaunch: true,
      canAttach: true,
      canInject: false,
      canIntercept: true,
      canControlClock: false,
      canAccessStorage: true,
      canAccessNativeUI: false,
      supportsMainEval: false,
      supportsRendererEval: true,
      supportsInteraction: true,
    })
  })

  it('launch() rejects a non-packaged appPath shape with BAD_ARGUMENT', async () => {
    await expect(t.launch({ appPath: '/' } as LaunchOptions)).rejects.toMatchObject({
      code: 'BAD_ARGUMENT',
    })
  })

  it('inject() rejects with TRANSPORT_UNSUPPORTED', async () => {
    await expect(t.inject({ pid: 0 } as InjectOptions)).rejects.toMatchObject({
      code: 'TRANSPORT_UNSUPPORTED',
    })
  })

  it('attach() without port or cdpUrl rejects with BAD_ARGUMENT (pid alone is not attachable)', async () => {
    await expect(t.attach({} as AttachOptions)).rejects.toMatchObject({
      code: 'BAD_ARGUMENT',
    })
    await expect(t.attach({ pid: 1234 } as AttachOptions)).rejects.toMatchObject({
      code: 'BAD_ARGUMENT',
    })
  })

  it('stop() and forceKill() on a non-CDP session fall back to dispose()', async () => {
    // The protocol-level behaviour (Browser.close, escalation, the pool) is
    // covered by cdp-transport.test.ts against a fake CDP endpoint.
    await expect(t.stop(FAKE_SESSION, {} as StopOptions)).resolves.toEqual({ escalated: false })
    await expect(t.forceKill(FAKE_SESSION)).resolves.toBeUndefined()
  })
})

describe('InjectorTransport', () => {
  const t = new InjectorTransport()

  it('declares its capabilities up front', () => {
    expect(t.id).toBe('injector')
    expect(t.capabilities).toMatchObject({
      canLaunch: false,
      canAttach: true,
      canInject: true,
      canIntercept: false,
      canControlClock: false,
      canAccessStorage: false,
      canAccessNativeUI: false,
      supportsMainEval: true,
      supportsRendererEval: false,
      supportsInteraction: false,
    })
  })

  it('launch() rejects with TRANSPORT_UNSUPPORTED', async () => {
    await expect(t.launch({ appPath: '/' } as LaunchOptions)).rejects.toMatchObject({
      code: 'TRANSPORT_UNSUPPORTED',
    })
  })

  it('attach() without an endpoint and inject() with an invalid pid reject with BAD_ARGUMENT', async () => {
    await expect(t.attach({} as AttachOptions)).rejects.toMatchObject({
      code: 'BAD_ARGUMENT',
    })
    await expect(t.inject({ pid: 0 } as InjectOptions)).rejects.toMatchObject({
      code: 'BAD_ARGUMENT',
    })
  })
})

describe('assertCapability helper', () => {
  const playwright = new PlaywrightElectronTransport()
  const cdp = new CDPTransport()

  it('returns silently when the transport supports the capability', () => {
    expect(() => assertCapability(playwright, 'canLaunch')).not.toThrow()
    expect(() => assertCapability(cdp, 'canAttach')).not.toThrow()
  })

  it('throws TRANSPORT_UNSUPPORTED with a structured details payload', () => {
    expect(() => assertCapability(playwright, 'canAttach')).toThrow(StagewrightError)
    try {
      assertCapability(playwright, 'canAttach')
    } catch (err) {
      expect(err).toBeInstanceOf(StagewrightError)
      if (err instanceof StagewrightError) {
        expect(err.code).toBe('TRANSPORT_UNSUPPORTED')
        expect(err.details).toEqual({
          transport: 'playwright-electron',
          capability: 'canAttach',
        })
      }
    }
  })
})

describe('capability-vs-method drift (table-driven)', () => {
  // For each transport, we walk its declared capabilities and assert that the
  // refused-method behaviour matches: capability false → method rejects with
  // TRANSPORT_UNSUPPORTED. Positive paths are covered by transport-specific
  // tests with fake Playwright/CDP/Injector endpoints, so this table only pins
  // the refused-when-unsupported path.

  type RefusedMethod = {
    name: string
    invoke: (t: ITransport) => Promise<unknown>
    expectedCap: keyof TransportCapabilities | null
  }

  const refusedMethods: readonly RefusedMethod[] = [
    {
      name: 'launch',
      invoke: (t) => t.launch({ appPath: '/x' }),
      expectedCap: 'canLaunch',
    },
    {
      name: 'attach',
      invoke: (t) => t.attach({}),
      expectedCap: 'canAttach',
    },
    {
      name: 'inject',
      invoke: (t) => t.inject({ pid: 0 }),
      expectedCap: 'canInject',
    },
  ]

  const transports: readonly ITransport[] = [
    new PlaywrightElectronTransport(),
    new CDPTransport(),
    new InjectorTransport(),
  ]

  for (const transport of transports) {
    for (const method of refusedMethods) {
      if (method.expectedCap === null) continue
      const hasCapability = transport.capabilities[method.expectedCap]
      if (hasCapability) {
        // Positive-path methods are exercised by transport-specific tests with
        // fake endpoints. We only pin the refused-when-unsupported path here.
        continue
      }
      it(`${transport.id}.${method.name}() rejects with TRANSPORT_UNSUPPORTED (capability ${method.expectedCap} is false)`, async () => {
        const result = await method.invoke(transport).catch((e) => e)
        expect(result).toBeInstanceOf(StagewrightError)
        if (result instanceof StagewrightError) {
          expect(result.code).toBe('TRANSPORT_UNSUPPORTED')
        }
      })
    }
  }
})

describe('TransportSession idempotent dispose contract (type-level)', () => {
  it('the contract documents dispose() as idempotent', () => {
    // A type-level sanity check that the interface signature is stable.
    // Runtime idempotency needs a real Electron app; the fake here confirms the
    // call signature compiles and a fake implementation treats the second call
    // as a no-op.
    let calls = 0
    const session: TransportSession = {
      ...FAKE_SESSION,
      dispose: async () => {
        if (calls === 0) calls++
      },
    }
    return Promise.all([session.dispose(), session.dispose(), session.dispose()]).then(() => {
      expect(calls).toBe(1)
    })
  })
})

describe('PlaywrightSession console buffer', () => {
  it('captures console messages from the first window for consoleLogs', async () => {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    page.emitConsole({ type: 'error', text: 'boom', location: { url: 'app://x', lineNumber: 4 } })
    page.emitConsole({ type: 'log', text: 'ok' })

    const { entries, overflowed } = await session.consoleLogs()
    expect(overflowed).toBe(0)
    expect(entries.map((e) => ({ type: e.type, text: e.text }))).toEqual([
      { type: 'error', text: 'boom' },
      { type: 'log', text: 'ok' },
    ])
    expect(entries[0]?.location).toEqual({ url: 'app://x', line: 4 })
    expect(typeof entries[0]?.timestamp).toBe('number')
  })

  it('drops the oldest entries past the cap and counts the overflow', async () => {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    for (let i = 0; i < 1005; i++) page.emitConsole({ type: 'log', text: `m${i}` })

    const { entries, overflowed } = await session.consoleLogs()
    expect(entries).toHaveLength(1000)
    expect(overflowed).toBe(5)
    expect(entries[0]?.text).toBe('m5')
    expect(entries.at(-1)?.text).toBe('m1004')
  })
})

describe('PlaywrightSession network capture', () => {
  // recordRequestFinished awaits the response (fire-and-forget), so let its microtasks settle.
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  async function launchWithPage() {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })
    return { page, session }
  }

  it('records only allowlisted finished requests with response metadata', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'] })

    page.emitRequestFinished({
      method: 'GET',
      url: 'https://app.test/api/items',
      status: 200,
      requestHeaders: { accept: 'application/json' },
      responseHeaders: { 'content-type': 'application/json' },
      durationMs: 17,
    })
    page.emitRequestFinished({ method: 'GET', url: 'https://cdn.test/logo.png', status: 200 })
    await flush()

    const { events, overflowed } = await session.networkEvents()
    expect(overflowed).toBe(0)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      method: 'GET',
      url: 'https://app.test/api/items',
      resourceType: 'fetch',
      status: 200,
      ok: true,
      requestHeaders: { accept: 'application/json' },
      responseHeaders: { 'content-type': 'application/json' },
      durationMs: 17,
    })
    expect(typeof events[0]?.timestamp).toBe('number')
  })

  it('records a failed request with its failure text and no status', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'] })
    page.emitRequestFailed({
      method: 'POST',
      url: 'https://app.test/api/save',
      errorText: 'net::ERR_ABORTED',
    })
    await flush()

    const { events } = await session.networkEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      method: 'POST',
      url: 'https://app.test/api/save',
      failure: 'net::ERR_ABORTED',
    })
    expect(events[0]?.status).toBeUndefined()
    expect(events[0]?.ok).toBeUndefined()
  })

  it('restricts capture to the named methods', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'], methods: ['POST'] })
    page.emitRequestFinished({ method: 'GET', url: 'https://app.test/api/x', status: 200 })
    page.emitRequestFinished({ method: 'POST', url: 'https://app.test/api/x', status: 201 })
    await flush()

    expect((await session.networkEvents()).events.map((e) => e.method)).toEqual(['POST'])
  })

  it('records nothing until armed, and stop disarms and clears', async () => {
    const { page, session } = await launchWithPage()
    // Before arming: ignored (the listeners are attached but inert).
    page.emitRequestFinished({ method: 'GET', url: 'https://app.test/api/early', status: 200 })
    await flush()
    expect((await session.networkEvents()).events).toHaveLength(0)

    await session.startNetworkCapture({ urls: ['/api/'] })
    page.emitRequestFinished({ method: 'GET', url: 'https://app.test/api/live', status: 200 })
    await flush()
    expect((await session.networkEvents()).events).toHaveLength(1)

    // Stop disarms + clears; a later request is ignored and the buffer stays empty.
    await session.stopNetworkCapture()
    expect((await session.networkEvents()).events).toHaveLength(0)
    page.emitRequestFinished({ method: 'GET', url: 'https://app.test/api/after', status: 200 })
    await flush()
    expect((await session.networkEvents()).events).toHaveLength(0)
  })

  it('flushes the buffer when clear is passed and rejects after dispose', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'] })
    page.emitRequestFinished({ method: 'GET', url: 'https://app.test/api/a', status: 200 })
    await flush()
    expect((await session.networkEvents({ clear: true })).events).toHaveLength(1)
    expect((await session.networkEvents()).events).toHaveLength(0)

    await session.dispose()
    await expect(session.networkEvents()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })

  it('drops an in-flight request whose response resolves after stop (no ghost event)', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'] })
    // recordRequestFinished suspends at `await request.response()`; stop() runs its synchronous body
    // (nulling the filter + clearing the buffer) before that await resolves. The fixed code re-checks
    // the filter after the await and drops the event, so it never lands in the cleared buffer.
    page.emitRequestFinished({ method: 'GET', url: 'https://app.test/api/inflight', status: 200 })
    await session.stopNetworkCapture()
    await flush()
    expect((await session.networkEvents()).events).toHaveLength(0)
  })

  it('captures request and response bodies when captureBodies is on (text content type)', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'], captureBodies: true })
    page.emitRequestFinished({
      method: 'POST',
      url: 'https://app.test/api/save',
      status: 200,
      requestHeaders: { 'content-type': 'application/json' },
      postData: '{"name":"ada"}',
      responseHeaders: { 'content-type': 'application/json; charset=utf-8' },
      responseBody: '{"ok":true}',
    })
    await flush()
    const [event] = (await session.networkEvents()).events
    expect(event).toMatchObject({
      requestBody: '{"name":"ada"}',
      requestBodyBytes: 14,
      responseBody: '{"ok":true}',
      responseBodyBytes: 11,
    })
    expect(event?.requestBodyTruncated).toBeUndefined()
    expect(event?.responseBodyTruncated).toBeUndefined()
    // invariant A1: the body fields round-trip through JSON (string/number, no Buffer leak).
    expect(JSON.parse(JSON.stringify(event))).toEqual(event)
  })

  it('records only the byte length in size-only mode (no body content)', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'], captureBodies: 'size' })
    page.emitRequestFinished({
      method: 'GET',
      url: 'https://app.test/api/items',
      status: 200,
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: '[1,2,3]',
    })
    await flush()
    const [event] = (await session.networkEvents()).events
    expect(event?.responseBodyBytes).toBe(7)
    expect(event?.responseBody).toBeUndefined()
    expect(event?.responseBodyTruncated).toBeUndefined()
  })

  it('truncates an oversize body to maxBodyBytes and reports the true size', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'], captureBodies: true, maxBodyBytes: 4 })
    page.emitRequestFinished({
      method: 'GET',
      url: 'https://app.test/api/big',
      status: 200,
      responseHeaders: { 'content-type': 'text/plain' },
      responseBody: 'abcdefgh',
    })
    await flush()
    const [event] = (await session.networkEvents()).events
    expect(event?.responseBodyBytes).toBe(8)
    expect(event?.responseBodyTruncated).toBe(true)
    expect(event?.responseBody).toBe('abcd…[+4 bytes truncated]')
  })

  it('skips the body for a non-text content type', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'], captureBodies: true })
    page.emitRequestFinished({
      method: 'GET',
      url: 'https://app.test/api/logo',
      status: 200,
      responseHeaders: { 'content-type': 'image/png' },
      responseBody: 'PNGDATA',
    })
    await flush()
    const [event] = (await session.networkEvents()).events
    expect(event?.responseBody).toBeUndefined()
    expect(event?.responseBodyBytes).toBeUndefined()
  })

  it('captures no body when captureBodies is not set', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'] })
    page.emitRequestFinished({
      method: 'GET',
      url: 'https://app.test/api/x',
      status: 200,
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: '{"a":1}',
    })
    await flush()
    const [event] = (await session.networkEvents()).events
    expect(event?.responseBody).toBeUndefined()
    expect(event?.responseBodyBytes).toBeUndefined()
  })

  it('records the event without a body when the body read throws', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'], captureBodies: true })
    page.emitRequestFinished({
      method: 'GET',
      url: 'https://app.test/api/x',
      status: 200,
      responseHeaders: { 'content-type': 'application/json' },
      responseBodyThrows: true,
    })
    await flush()
    const { events } = await session.networkEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ url: 'https://app.test/api/x', status: 200 })
    expect(events[0]?.responseBody).toBeUndefined()
  })

  it('drops an event whose body read finishes after stop (no ghost event)', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'], captureBodies: true })
    // The fake awaits onBodyRead INSIDE response.body(); stopping there exercises the post-body-await
    // filter re-check, so the resolved event never lands in the cleared buffer.
    page.emitRequestFinished({
      method: 'GET',
      url: 'https://app.test/api/inflight',
      status: 200,
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: '{"a":1}',
      onBodyRead: () => session.stopNetworkCapture(),
    })
    await flush()
    expect((await session.networkEvents()).events).toHaveLength(0)
  })

  it('honours a bodyContentTypes override', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({
      urls: ['/api/'],
      captureBodies: true,
      bodyContentTypes: ['application/custom'],
    })
    // The default text-ish types are now excluded; only the override matches.
    page.emitRequestFinished({
      method: 'GET',
      url: 'https://app.test/api/json',
      status: 200,
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: '{"a":1}',
    })
    page.emitRequestFinished({
      method: 'GET',
      url: 'https://app.test/api/custom',
      status: 200,
      responseHeaders: { 'content-type': 'application/custom' },
      responseBody: 'CUSTOM',
    })
    await flush()
    const events = (await session.networkEvents()).events
    expect(events.find((e) => e.url.endsWith('/json'))?.responseBody).toBeUndefined()
    expect(events.find((e) => e.url.endsWith('/custom'))?.responseBody).toBe('CUSTOM')
  })

  it('captures the request body on a failed request', async () => {
    const { page, session } = await launchWithPage()
    await session.startNetworkCapture({ urls: ['/api/'], captureBodies: true })
    page.emitRequestFailed({
      method: 'POST',
      url: 'https://app.test/api/save',
      requestHeaders: { 'content-type': 'application/json' },
      postData: '{"x":1}',
      errorText: 'net::ERR_ABORTED',
    })
    await flush()
    const [event] = (await session.networkEvents()).events
    expect(event).toMatchObject({
      failure: 'net::ERR_ABORTED',
      requestBody: '{"x":1}',
      requestBodyBytes: 7,
    })
  })
})

describe('PlaywrightSession network stubbing', () => {
  async function launchWithPage() {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })
    return { page, session }
  }

  it('fulfills a matching request with the canned response and continues a non-match', async () => {
    const { page, session } = await launchWithPage()
    await session.stubNetwork({
      urls: ['/api/'],
      fulfill: { status: 503, contentType: 'application/json', body: '{"down":true}' },
    })

    const hit = await page.emitRoute({ url: 'https://app.test/api/items', method: 'GET' })
    expect(hit.fulfilled).toMatchObject({
      status: 503,
      contentType: 'application/json',
      body: '{"down":true}',
    })
    expect(hit.aborted).toBeUndefined()

    const miss = await page.emitRoute({ url: 'https://cdn.test/logo.png' })
    expect(miss.continued).toBe(true)
    expect(miss.fulfilled).toBeUndefined()
  })

  it('aborts a matching request when the stub specifies abort', async () => {
    const { page, session } = await launchWithPage()
    await session.stubNetwork({ urls: ['/api/'], abort: 'failed' })
    const hit = await page.emitRoute({ url: 'https://app.test/api/x' })
    expect(hit.aborted).toBe('failed')
    expect(hit.fulfilled).toBeUndefined()
  })

  it('restricts a stub to the named methods', async () => {
    const { page, session } = await launchWithPage()
    await session.stubNetwork({ urls: ['/api/'], methods: ['POST'], fulfill: { status: 201 } })
    expect((await page.emitRoute({ url: 'https://app.test/api/x', method: 'GET' })).continued).toBe(
      true,
    )
    expect(
      (await page.emitRoute({ url: 'https://app.test/api/x', method: 'POST' })).fulfilled,
    ).toBeDefined()
  })

  it('expires a stub after `times` uses, then detaches the catch-all route', async () => {
    const { page, session } = await launchWithPage()
    await session.stubNetwork({ urls: ['/api/'], fulfill: { status: 200 }, times: 1 })
    expect((await page.emitRoute({ url: 'https://app.test/api/x' })).fulfilled).toBeDefined()
    // Second hit: the one-shot stub is spent and no other stubs remain, so the route is removed and
    // the request goes live without even paying Playwright's interception/cache-disabling cost.
    expect((await page.emitRoute({ url: 'https://app.test/api/x' })).intercepted).toBe(false)
  })

  it('keeps the route attached while another stub remains active', async () => {
    const { page, session } = await launchWithPage()
    await session.stubNetwork({ urls: ['/api/a'], fulfill: { status: 201 }, times: 1 })
    await session.stubNetwork({ urls: ['/api/b'], fulfill: { status: 202 } })

    expect((await page.emitRoute({ url: 'https://app.test/api/a' })).fulfilled).toMatchObject({
      status: 201,
    })
    expect((await page.emitRoute({ url: 'https://app.test/api/a' })).continued).toBe(true)
    expect((await page.emitRoute({ url: 'https://app.test/api/b' })).fulfilled).toMatchObject({
      status: 202,
    })
  })

  it('clears all stubs and unroutes, so later requests are not intercepted', async () => {
    const { page, session } = await launchWithPage()
    await session.stubNetwork({ urls: ['/api/'], fulfill: { status: 200 } })
    await session.clearNetworkStubs()
    // The catch-all route was removed; the request would go live (no interceptor attached).
    expect((await page.emitRoute({ url: 'https://app.test/api/x' })).intercepted).toBe(false)
  })

  it('clears only the named stub when a url is passed (granular unstub)', async () => {
    const { page, session } = await launchWithPage()
    await session.stubNetwork({ urls: ['/api/a'], fulfill: { status: 201 } })
    await session.stubNetwork({ urls: ['/api/b'], fulfill: { status: 202 } })
    await session.clearNetworkStubs('/api/a')

    // /api/a now goes live; /api/b is still stubbed (the interceptor stays attached).
    expect((await page.emitRoute({ url: 'https://app.test/api/a' })).continued).toBe(true)
    expect((await page.emitRoute({ url: 'https://app.test/api/b' })).fulfilled).toMatchObject({
      status: 202,
    })
  })

  it('applies delayMs and still fulfills', async () => {
    const { page, session } = await launchWithPage()
    await session.stubNetwork({ urls: ['/api/'], fulfill: { status: 200 }, delayMs: 1 })
    expect((await page.emitRoute({ url: 'https://app.test/api/x' })).fulfilled).toBeDefined()
  })
})

describe('PlaywrightSession clock control', () => {
  async function launchWithPage() {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })
    return { page, session }
  }

  it('maps each clock seam method onto the page.clock call', async () => {
    const { page, session } = await launchWithPage()
    await session.installClock({ time: '2026-01-01T00:00:00Z' })
    await session.setFixedTime(1000)
    await session.setSystemTime(2000)
    await session.advanceClock(5000)
    await session.runClockFor(250)
    await session.pauseClockAt(9000)
    await session.resumeClock()
    expect(page.clockCalls).toEqual([
      { method: 'install', arg: '2026-01-01T00:00:00Z' },
      { method: 'setSystemTime', arg: 1000 },
      { method: 'pauseAt', arg: 1000 },
      { method: 'setSystemTime', arg: 2000 },
      { method: 'resume' },
      { method: 'fastForward', arg: 5000 },
      { method: 'runFor', arg: 250 },
      { method: 'pauseAt', arg: 9000 },
      { method: 'resume' },
    ])
  })

  it('installs with no initial time when none is given', async () => {
    const { page, session } = await launchWithPage()
    await session.installClock()
    expect(page.clockCalls).toEqual([{ method: 'install' }])
  })

  it('rejects clock ops after dispose', async () => {
    const { session } = await launchWithPage()
    await session.dispose()
    await expect(session.installClock()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
    await expect(session.advanceClock(1)).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })
})

describe('PlaywrightSession real timers under a frozen clock', () => {
  const FROZEN_MS = 1_700_000_000_000
  const WAIT_BODY = 'await new Promise((r) => setTimeout(r, 1)); return Date.now()'

  /** A page whose evaluations run from source in their own realm, as Playwright runs them. */
  async function launchInRealm(globals: Record<string, unknown> = {}) {
    const realm = vm.createContext({ setTimeout, clearTimeout, performance, ...globals })
    const page = createFakePage('A')
    Object.assign(page, {
      evaluate: async (fn: unknown, arg: unknown) => vm.runInContext(`(${String(fn)})`, realm)(arg),
    })
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })
    /** Replace the page timers with ones that never fire, keeping the originals under `key`. */
    const freeze = (key: 'builtins' | 'builtin' = 'builtins'): void => {
      const RealDate = vm.runInContext('Date', realm) as DateConstructor
      Object.assign(realm, {
        __pwClock: { [key]: { setTimeout, clearTimeout, Date: RealDate } },
        setTimeout: () => 0,
        performance: { now: () => 0 },
        Date: class extends RealDate {
          static override now = (): number => FROZEN_MS
        },
      })
    }
    return { page, session, freeze }
  }

  it.each(['builtins', 'builtin'] as const)(
    'finishes a wait on the real clock saved under %s',
    async (key) => {
      const { session, freeze } = await launchInRealm()
      freeze(key)
      const now = await session.evaluate<number>('renderer', WAIT_BODY, undefined, {
        realTimers: true,
      })
      expect(now).toBeGreaterThan(FROZEN_MS)
    },
  )

  it('keeps real timers for code installed before the clock froze', async () => {
    const { session, freeze } = await launchInRealm()
    await session.evaluate(
      'renderer',
      'globalThis.engine = async () => { await new Promise((r) => setTimeout(r, 1)); return "ran" }',
      undefined,
      { realTimers: true },
    )
    freeze()
    await expect(
      session.evaluate('renderer', 'return globalThis.engine()', undefined, { realTimers: true }),
    ).resolves.toBe('ran')
  })

  it('runs with the page timers when no clock is installed', async () => {
    const { session } = await launchInRealm()
    await expect(
      session.evaluate('renderer', `${WAIT_BODY} > arg.since`, { since: 0 }, { realTimers: true }),
    ).resolves.toBe(true)
  })

  it('shows the frozen clock to a body that does not ask for real timers', async () => {
    const { session, freeze } = await launchInRealm()
    freeze()
    await expect(session.evaluate('renderer', 'return Date.now()')).resolves.toBe(FROZEN_MS)
  })

  it.each(['builtins', 'builtin'])('installs when the originals are under %s', async (key) => {
    const { session } = await launchInRealm({ __pwClock: { [key]: { setTimeout } } })
    await expect(session.installClock()).resolves.toBeUndefined()
  })

  it('refuses to install when the originals cannot be found, leaving the current time running', async () => {
    const { page, session } = await launchInRealm({ __pwClock: { originals: { setTimeout } } })
    vi.useFakeTimers({ toFake: ['Date'], now: FROZEN_MS })
    try {
      await expect(session.installClock({ time: 0 })).rejects.toMatchObject({
        code: 'TRANSPORT_UNSUPPORTED',
        message: expect.stringContaining('Relaunch the app to restore its native clock.'),
        details: { transport: 'playwright-electron', capability: 'canControlClock' },
      })
    } finally {
      vi.useRealTimers()
    }
    expect(page.clockCalls).toEqual([
      { method: 'install', arg: 0 },
      { method: 'setSystemTime', arg: FROZEN_MS },
      { method: 'resume' },
    ])
  })

  it('keeps the refusal when the clock cannot be put back', async () => {
    const { page, session } = await launchInRealm({ __pwClock: {} })
    const failing = async () => Promise.reject(new Error('page closed'))
    Object.assign(page.clock, { setSystemTime: failing, resume: failing })
    await expect(session.installClock()).rejects.toMatchObject({ code: 'TRANSPORT_UNSUPPORTED' })
  })

  it('installs when the page is navigating and the originals cannot be checked', async () => {
    const { page, session } = await launchInRealm()
    Object.assign(page, { evaluate: async () => Promise.reject(new Error('context destroyed')) })
    await expect(session.installClock()).resolves.toBeUndefined()
  })

  it('ends a scroll to a missing selector on its own budget', async () => {
    const { session, freeze } = await launchInRealm({ document: { querySelector: () => null } })
    freeze()
    await expect(session.scroll({ selector: '#nope', timeoutMs: 20 })).rejects.toMatchObject({
      code: 'SELECTOR_NO_MATCH',
    })
  })

  it('verifies filled and typed text', async () => {
    const element = { value: '' }
    const { page, session, freeze } = await launchInRealm({
      document: { querySelector: () => element },
    })
    const write = async (_selector: string, value: string): Promise<void> => {
      element.value = value
    }
    Object.assign(page, { fill: write, type: write })
    freeze()
    await expect(session.fill('#name', 'Ada')).resolves.toBeUndefined()
    await expect(session.typeText('Grace', { selector: '#name' })).resolves.toBeUndefined()
  })

  it('calls an unchanged target a failure only while the page clock runs', async () => {
    const element = { value: '' }
    const { page, session, freeze } = await launchInRealm({
      document: { querySelector: () => element },
    })
    const swallow = async (): Promise<void> => undefined
    Object.assign(page, { fill: swallow, type: swallow })
    const noEffect = { code: 'TYPE_NO_EFFECT' }
    await expect(session.fill('#name', 'Ada')).rejects.toMatchObject(noEffect)
    await expect(session.typeText('Ada', { selector: '#name' })).rejects.toMatchObject(noEffect)
    freeze()
    const unverified = { effectVerified: false }
    await expect(session.fill('#name', 'Ada')).resolves.toEqual(unverified)
    await expect(session.typeText('Ada', { selector: '#name' })).resolves.toEqual(unverified)
  })
})

describe('PlaywrightSession storage access', () => {
  async function launchWithPage() {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })
    return { page, session }
  }

  it('sets a cookie through the context (addCookies) verbatim', async () => {
    const { page, session } = await launchWithPage()
    await session.setCookie({ name: 'auth', value: 'tok', url: 'https://app.example.com' })
    expect(page.cookieStore).toEqual([
      { name: 'auth', value: 'tok', url: 'https://app.example.com' },
    ])
  })

  it('reads cookies and applies the name filter', async () => {
    const { page, session } = await launchWithPage()
    await page.context().addCookies([
      { name: 'auth', value: 'a', domain: 'app.example.com', path: '/' },
      { name: 'theme', value: 'dark', domain: 'app.example.com', path: '/' },
    ])
    expect(await session.getCookies()).toHaveLength(2)
    expect(await session.getCookies({ name: 'auth' })).toEqual([
      { name: 'auth', value: 'a', domain: 'app.example.com', path: '/' },
    ])
  })

  it('clears all cookies when no filter is given', async () => {
    const { page, session } = await launchWithPage()
    await page.context().addCookies([{ name: 'auth', value: 'a' }])
    await session.clearCookies()
    expect(page.cookieStore).toEqual([])
    expect(page.clearCookiesCalls).toEqual([{}])
  })

  it('clears one cookie by name', async () => {
    const { page, session } = await launchWithPage()
    await page.context().addCookies([
      { name: 'auth', value: 'a' },
      { name: 'theme', value: 'dark' },
    ])
    await session.clearCookies({ name: 'auth' })
    expect(page.cookieStore.map((c) => c.name)).toEqual(['theme'])
    expect(page.clearCookiesCalls).toEqual([{ name: 'auth' }])
  })

  it('clears a url-scoped cookie precisely by name/domain/path (no URL option on clearCookies)', async () => {
    const { page, session } = await launchWithPage()
    await page
      .context()
      .addCookies([{ name: 'auth', value: 'a', domain: 'app.example.com', path: '/' }])
    await session.clearCookies({ urls: ['https://app.example.com'] })
    // The url-scoped branch reads the matching cookies and clears each by its precise key.
    expect(page.clearCookiesCalls).toEqual([{ name: 'auth', domain: 'app.example.com', path: '/' }])
  })

  it('maps the storage state into the snapshot (cookies + origins)', async () => {
    const { page, session } = await launchWithPage()
    await page.context().addCookies([{ name: 'auth', value: 'a', domain: 'app.example.com' }])
    page.setStorageOrigins([
      { origin: 'https://app.example.com', localStorage: [{ name: 'cart', value: '3-items' }] },
    ])
    expect(await session.storageSnapshot()).toEqual({
      cookies: [{ name: 'auth', value: 'a', domain: 'app.example.com' }],
      origins: [
        { origin: 'https://app.example.com', localStorage: [{ name: 'cart', value: '3-items' }] },
      ],
    })
  })

  it('rejects storage ops after dispose', async () => {
    const { session } = await launchWithPage()
    await session.dispose()
    await expect(session.getCookies()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
    await expect(
      session.setCookie({ name: 'a', value: 'b', url: 'https://x.example' }),
    ).rejects.toMatchObject({ code: 'NOT_RUNNING' })
    await expect(session.clearCookies()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
    await expect(session.storageSnapshot()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })
})

describe('PlaywrightSession native UI', () => {
  // A fake Electron application menu shaped like Menu.getApplicationMenu()'s return: items carry data
  // fields plus a `click` handler and a `commandId` internal ref that the serializer MUST drop.
  function fakeAppMenu() {
    return {
      items: [
        {
          label: 'Edit',
          type: 'submenu',
          enabled: true,
          visible: true,
          commandId: 42,
          submenu: {
            items: [
              {
                label: 'Undo',
                role: 'undo',
                type: 'normal',
                enabled: true,
                visible: true,
                accelerator: 'CmdOrCtrl+Z',
                click: () => undefined,
              },
              { label: '', type: 'separator', enabled: true, visible: true },
              {
                label: 'Spellcheck',
                type: 'checkbox',
                enabled: true,
                visible: true,
                checked: true,
              },
              { label: 'Writing Tools', type: 'header', enabled: true, visible: true },
              { label: 'Palette', type: 'palette', enabled: true, visible: true },
              { label: 'Paste', role: 'paste', type: 'normal', enabled: false, visible: true },
            ],
          },
        },
      ],
    }
  }

  async function launchWithMenu(electronModule: unknown) {
    const app = createFakeElectronApp([createFakePage('A')], electronModule)
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })
    return { session }
  }

  it('serializes the application menu, dropping handlers and internal refs', async () => {
    const { session } = await launchWithMenu({ Menu: { getApplicationMenu: () => fakeAppMenu() } })
    const menu = await session.getApplicationMenu()
    expect(menu).toEqual({
      items: [
        {
          label: 'Edit',
          type: 'submenu',
          enabled: true,
          visible: true,
          submenu: [
            {
              label: 'Undo',
              role: 'undo',
              type: 'normal',
              enabled: true,
              visible: true,
              accelerator: 'CmdOrCtrl+Z',
            },
            { label: '', type: 'separator', enabled: true, visible: true },
            { label: 'Spellcheck', type: 'checkbox', enabled: true, visible: true, checked: true },
            { label: 'Writing Tools', type: 'header', enabled: true, visible: true },
            { label: 'Palette', type: 'palette', enabled: true, visible: true },
            { label: 'Paste', role: 'paste', type: 'normal', enabled: false, visible: true },
          ],
        },
      ],
    })
    // The click handler and the commandId internal ref are gone — the payload is pure JSON.
    expect(JSON.parse(JSON.stringify(menu))).toEqual(menu)
    expect(menu?.items[0]).not.toHaveProperty('commandId')
    expect(menu?.items[0]?.submenu?.[0]).not.toHaveProperty('click')
  })

  it('returns null when the app has no application menu', async () => {
    const { session } = await launchWithMenu({ Menu: { getApplicationMenu: () => null } })
    expect(await session.getApplicationMenu()).toBeNull()
  })

  it('returns null when the electron module exposes no Menu', async () => {
    const { session } = await launchWithMenu({})
    expect(await session.getApplicationMenu()).toBeNull()
  })

  it('rejects getApplicationMenu after dispose', async () => {
    const { session } = await launchWithMenu({ Menu: { getApplicationMenu: () => fakeAppMenu() } })
    await session.dispose()
    await expect(session.getApplicationMenu()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })

  // A live menu whose click handlers push to `record`, plus a disabled item, a role item, a separator,
  // a no-handler item, and a throwing item — one instance reused across invokes so `record` accumulates.
  function fakeInvokeMenu(
    record: string[],
    clickArgs: { event: unknown; window: unknown; webContents: unknown }[],
  ) {
    // Electron MenuItem instances always expose a click wrapper. When an app supplied a click option,
    // the click property keeps the option slot before Electron's default fields; default-only wrappers
    // appear at the end. These fakes mirror that observable shape so `no_handler` stays covered.
    const save = {
      label: 'Save',
      click: (event: unknown, window: unknown, webContents: unknown) => {
        record.push('Save')
        clickArgs.push({ event, window, webContents })
      },
      submenu: null,
      type: 'normal',
      role: null,
      enabled: true,
      visible: true,
      checked: false,
      commandId: 1,
      userAccelerator: null,
    }
    const inertDefaultClick = {
      label: 'DefaultClick',
      submenu: null,
      type: 'normal',
      role: null,
      enabled: true,
      visible: true,
      checked: false,
      commandId: 2,
      userAccelerator: null,
      click: () => record.push('DefaultClick'),
    }
    return {
      items: [
        {
          label: 'File',
          type: 'submenu',
          enabled: true,
          submenu: {
            items: [
              save,
              {
                label: 'Locked',
                type: 'normal',
                enabled: false,
                click: () => record.push('Locked'),
              },
              {
                label: '',
                type: 'separator',
                enabled: true,
                click: () => record.push('Separator'),
              },
              { label: 'Inert', type: 'normal', enabled: true },
              inertDefaultClick,
              {
                label: 'Boom',
                type: 'normal',
                enabled: true,
                click: () => {
                  throw new Error('boom')
                },
              },
            ],
          },
        },
        {
          label: 'Help',
          type: 'submenu',
          enabled: true,
          submenu: {
            items: [
              {
                label: 'Quit',
                role: 'quit',
                type: 'normal',
                enabled: true,
                click: () => record.push('Quit'),
              },
            ],
          },
        },
      ],
    }
  }

  async function launchWithInvokeMenu() {
    const record: string[] = []
    const clickArgs: { event: unknown; window: unknown; webContents: unknown }[] = []
    const focusedWebContents = { id: 'focused-web-contents' }
    const focusedWindow = { webContents: focusedWebContents }
    const menu = fakeInvokeMenu(record, clickArgs)
    const { session } = await launchWithMenu({
      Menu: { getApplicationMenu: () => menu },
      BrowserWindow: {
        getFocusedWindow: () => focusedWindow,
        getAllWindows: () => [focusedWindow],
      },
    })
    return { session, record, clickArgs, focusedWindow, focusedWebContents }
  }

  it('invokes an app-defined click handler and echoes the resolved item', async () => {
    const { session, record, clickArgs, focusedWindow, focusedWebContents } =
      await launchWithInvokeMenu()
    expect(await session.invokeApplicationMenuItem(['File', 'Save'])).toEqual({
      invoked: true,
      label: 'Save',
    })
    expect(record).toEqual(['Save'])
    expect(clickArgs).toHaveLength(1)
    expect(clickArgs[0]?.event).toEqual({})
    expect(clickArgs[0]?.window).toBe(focusedWindow)
    expect(clickArgs[0]?.webContents).toBe(focusedWebContents)
  })

  it('falls back to the first app window when no window is focused', async () => {
    const record: string[] = []
    const clickArgs: { event: unknown; window: unknown; webContents: unknown }[] = []
    const firstWebContents = { id: 'first-web-contents' }
    const firstWindow = { webContents: firstWebContents }
    const menu = fakeInvokeMenu(record, clickArgs)
    const { session } = await launchWithMenu({
      Menu: { getApplicationMenu: () => menu },
      BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [firstWindow] },
    })

    expect(await session.invokeApplicationMenuItem(['File', 'Save'])).toEqual({
      invoked: true,
      label: 'Save',
    })
    expect(record).toEqual(['Save'])
    expect(clickArgs[0]?.window).toBe(firstWindow)
    expect(clickArgs[0]?.webContents).toBe(firstWebContents)
  })

  it('refuses a disabled item without firing its handler', async () => {
    const { session, record } = await launchWithInvokeMenu()
    expect(await session.invokeApplicationMenuItem(['File', 'Locked'])).toEqual({
      invoked: false,
      reason: 'disabled',
    })
    expect(record).toEqual([])
  })

  it('classifies the no-handler refusals (role / submenu / separator / no_handler / not_found)', async () => {
    const { session, record } = await launchWithInvokeMenu()
    expect(await session.invokeApplicationMenuItem(['Help', 'quit'])).toEqual({
      invoked: false,
      reason: 'role',
    })
    expect(await session.invokeApplicationMenuItem(['File'])).toEqual({
      invoked: false,
      reason: 'submenu',
    })
    expect(await session.invokeApplicationMenuItem(['File', ''])).toEqual({
      invoked: false,
      reason: 'separator',
    })
    expect(await session.invokeApplicationMenuItem(['File', 'Inert'])).toEqual({
      invoked: false,
      reason: 'no_handler',
    })
    expect(await session.invokeApplicationMenuItem(['File', 'DefaultClick'])).toEqual({
      invoked: false,
      reason: 'no_handler',
    })
    expect(await session.invokeApplicationMenuItem(['File', 'Nope'])).toEqual({
      invoked: false,
      reason: 'not_found',
    })
    expect(record).toEqual([])
  })

  it('surfaces a throwing handler as a clean error', async () => {
    const { session } = await launchWithInvokeMenu()
    await expect(session.invokeApplicationMenuItem(['File', 'Boom'])).rejects.toThrow(
      /menu item handler threw/,
    )
  })

  it('returns not_found when the app has no application menu', async () => {
    const { session } = await launchWithMenu({ Menu: { getApplicationMenu: () => null } })
    expect(await session.invokeApplicationMenuItem(['File'])).toEqual({
      invoked: false,
      reason: 'not_found',
    })
  })

  it('honors the launch-time menu click registry when Electron uses a fixed MenuItem key order', async () => {
    // Mirror Electron 45+ native MenuItem: `click` appears before `submenu` on EVERY item.
    const markFired: string[] = []
    const markItem = {
      click: () => {
        markFired.push('mark')
      },
      label: 'Mark',
      type: 'normal',
      submenu: null,
      commandId: 10,
      userAccelerator: null,
    }
    const inertItem = {
      click: () => {
        markFired.push('inert-should-not-run')
      },
      label: 'Inert',
      type: 'normal',
      submenu: null,
      commandId: 11,
      userAccelerator: null,
    }
    const registry = new WeakMap<object, boolean>([
      [markItem, true],
      [inertItem, false],
    ])
    const globals = globalThis as Record<string, unknown>
    const previous = globals['__stagewright_menuClickRegistry']
    globals['__stagewright_menuClickRegistry'] = registry
    try {
      const { session } = await launchWithMenu({
        Menu: {
          getApplicationMenu: () => ({
            items: [{ label: 'File', type: 'submenu', submenu: { items: [markItem, inertItem] } }],
          }),
        },
      })
      expect(await session.invokeApplicationMenuItem(['File', 'Mark'])).toEqual({
        invoked: true,
        label: 'Mark',
      })
      expect(await session.invokeApplicationMenuItem(['File', 'Inert'])).toEqual({
        invoked: false,
        reason: 'no_handler',
      })
      expect(markFired).toEqual(['mark'])
    } finally {
      if (previous === undefined) delete globals['__stagewright_menuClickRegistry']
      else globals['__stagewright_menuClickRegistry'] = previous
    }
  })

  it('detects post-creation item.click assignment when registry stores Electron default click ref', async () => {
    const fired: string[] = []
    const defaultClick = () => {
      fired.push('default-should-not-run')
    }
    const dynamicItem = {
      click: defaultClick,
      label: 'Dynamic',
      type: 'normal',
      submenu: null,
      commandId: 12,
      userAccelerator: null,
    }
    const registry = new WeakMap<object, unknown>([[dynamicItem, defaultClick]])
    const globals = globalThis as Record<string, unknown>
    const previous = globals['__stagewright_menuClickRegistry']
    globals['__stagewright_menuClickRegistry'] = registry
    try {
      const { session } = await launchWithMenu({
        Menu: {
          getApplicationMenu: () => ({
            items: [{ label: 'File', type: 'submenu', submenu: { items: [dynamicItem] } }],
          }),
        },
      })
      expect(await session.invokeApplicationMenuItem(['File', 'Dynamic'])).toEqual({
        invoked: false,
        reason: 'no_handler',
      })
      dynamicItem.click = () => {
        fired.push('assigned-later')
      }
      expect(await session.invokeApplicationMenuItem(['File', 'Dynamic'])).toEqual({
        invoked: true,
        label: 'Dynamic',
      })
      expect(fired).toEqual(['assigned-later'])
    } finally {
      if (previous === undefined) delete globals['__stagewright_menuClickRegistry']
      else globals['__stagewright_menuClickRegistry'] = previous
    }
  })

  it('does not apply the Electron <= 44 key-order heuristic on unregistered Electron 45+ items', async () => {
    const fired: string[] = []
    // Intentionally place `click` AFTER `submenu` so the Electron <= 44 key-order heuristic would
    // return false if erroneously executed on Electron 45+.
    const imperativeItem = {
      label: 'Imperative',
      type: 'normal',
      submenu: null,
      commandId: 13,
      userAccelerator: null,
      click: () => {
        fired.push('imperative')
      },
    }
    const prevDesc = Object.getOwnPropertyDescriptor(process.versions, 'electron')
    Object.defineProperty(process.versions, 'electron', {
      value: '45.7.0',
      configurable: true,
      enumerable: true,
    })
    try {
      const { session } = await launchWithMenu({
        Menu: {
          getApplicationMenu: () => ({
            items: [{ label: 'File', type: 'submenu', submenu: { items: [imperativeItem] } }],
          }),
        },
      })
      expect(await session.invokeApplicationMenuItem(['File', 'Imperative'])).toEqual({
        invoked: true,
        label: 'Imperative',
      })
      expect(fired).toEqual(['imperative'])
    } finally {
      if (prevDesc !== undefined) {
        Object.defineProperty(process.versions, 'electron', prevDesc)
      } else {
        delete (process.versions as Record<string, unknown>)['electron']
      }
    }
  })

  it('rejects invokeApplicationMenuItem after dispose', async () => {
    const { session } = await launchWithInvokeMenu()
    await session.dispose()
    await expect(session.invokeApplicationMenuItem(['File', 'Save'])).rejects.toMatchObject({
      code: 'NOT_RUNNING',
    })
  })

  it('serializes userAccelerator and getDefaultRoleAccelerator regardless of registerAccelerator', async () => {
    const { session } = await launchWithMenu({
      Menu: {
        getApplicationMenu: () => ({
          items: [
            {
              label: 'View',
              type: 'submenu',
              enabled: true,
              visible: true,
              submenu: {
                items: [
                  {
                    label: 'Zoom In',
                    role: 'zoomin',
                    type: 'normal',
                    enabled: true,
                    visible: true,
                    getDefaultRoleAccelerator: () => 'CommandOrControl+Plus',
                  },
                  {
                    label: 'Copy',
                    role: 'copy',
                    type: 'normal',
                    enabled: true,
                    visible: true,
                    userAccelerator: 'CmdOrCtrl+C',
                    registerAccelerator: false,
                  },
                ],
              },
            },
          ],
        }),
      },
    })
    const menu = await session.getApplicationMenu()
    expect(menu?.items[0]?.submenu?.[0]?.accelerator).toBe('CommandOrControl+Plus')
    expect(menu?.items[0]?.submenu?.[1]?.accelerator).toBe('CmdOrCtrl+C')
  })

  it('invokeApplicationMenu skips hidden items, strips mnemonics, and matches roles case-insensitively', async () => {
    const fired: string[] = []
    const menu = {
      items: [
        {
          label: '&File',
          type: 'submenu',
          visible: false,
          enabled: true,
          submenu: {
            items: [
              {
                label: '&Save',
                visible: true,
                enabled: true,
                click: () => fired.push('hidden-parent'),
              },
            ],
          },
        },
        {
          label: '&File',
          type: 'submenu',
          visible: true,
          enabled: true,
          submenu: {
            items: [
              {
                label: 'Preferences',
                visible: false,
                enabled: true,
                click: () => fired.push('hidden-pref'),
              },
              {
                label: 'Preferences',
                visible: true,
                enabled: true,
                click: () => fired.push('visible-pref'),
              },
              {
                label: 'Hidden Only',
                visible: false,
                enabled: true,
                click: () => fired.push('hidden-only'),
              },
              { label: '&Save', visible: true, enabled: true, click: () => fired.push('save') },
              {
                label: 'Copy && Paste',
                visible: true,
                enabled: true,
                click: () => fired.push('copy-paste'),
              },
              { label: 'Zoom In', role: 'zoomin', visible: true, enabled: true },
            ],
          },
        },
      ],
    }
    const { session } = await launchWithMenu({ Menu: { getApplicationMenu: () => menu } })

    expect(await session.invokeApplicationMenuItem(['File', 'Preferences'])).toEqual({
      invoked: true,
      label: 'Preferences',
    })
    expect(await session.invokeApplicationMenuItem(['File', 'Hidden Only'])).toEqual({
      invoked: false,
      reason: 'not_found',
    })
    expect(await session.invokeApplicationMenuItem(['File', 'Save'])).toEqual({
      invoked: true,
      label: '&Save',
    })
    expect(await session.invokeApplicationMenuItem(['File', 'Copy & Paste'])).toEqual({
      invoked: true,
      label: 'Copy && Paste',
    })
    expect(await session.invokeApplicationMenuItem(['File', 'zoomIn'])).toEqual({
      invoked: false,
      reason: 'role',
    })
    expect(fired).toEqual(['visible-pref', 'save', 'copy-paste'])
  })

  describe('PlaywrightSession.press target="window"', () => {
    function createPageWithTargetId(title: string, targetId?: string) {
      const page = createFakePage(title)
      const baseContext = page.context()
      return {
        ...page,
        context() {
          return {
            ...baseContext,
            ...(targetId !== undefined
              ? {
                  newCDPSession: async () => ({
                    send: async (method: string) =>
                      method === 'Target.getTargetInfo' ? { targetInfo: { targetId } } : {},
                    detach: async () => undefined,
                  }),
                }
              : {}),
          }
        },
      }
    }

    async function launchWindowKeySession(
      electronModule: unknown,
      platform: NodeJS.Platform,
      targetId?: string,
    ) {
      const page = createPageWithTargetId('Main', targetId)
      const app = createFakeElectronApp(
        [page as unknown as ReturnType<typeof createFakePage>],
        electronModule,
      )
      const transport = new PlaywrightElectronTransport({
        loadElectron: async () => ({ launch: async () => app }),
        platform,
      })
      const session = await transport.launch({ appPath: '/abs/main.js' })
      return { session, page }
    }

    it('on darwin dispatches custom click, non-native role, responder role (even with registerAccelerator:false), hidden acceleratorWorksWhenHidden, lifecycle roles, and falls back when unmatched', async () => {
      const calls: string[] = []
      const sentInputs: unknown[] = []
      const targetWc = {
        selectAll: () => calls.push('wc.selectAll'),
        copy: () => calls.push('wc.copy'),
        sendInputEvent: (ev: unknown) => sentInputs.push(ev),
      }
      const win = {
        webContents: targetWc,
        close: () => calls.push('win.close'),
        minimize: () => calls.push('win.minimize'),
        isFullScreen: () => false,
        setFullScreen: (v: boolean) => calls.push(`win.setFullScreen(${v})`),
      }
      const appMod = {
        quit: () => calls.push('app.quit'),
        hide: () => calls.push('app.hide'),
      }
      const customClickItem = {
        label: '&Save',
        accelerator: 'CmdOrCtrl+S',
        enabled: true,
        visible: true,
        click: (ev: unknown, w: unknown, wc: unknown) => {
          calls.push(
            `click:Save:${(ev as { triggeredByAccelerator?: boolean }).triggeredByAccelerator}:${w === win}:${wc === targetWc}`,
          )
        },
      }
      const zoomInItem = {
        label: 'Zoom In',
        role: 'zoomin',
        enabled: true,
        visible: true,
        getDefaultRoleAccelerator: () => 'CommandOrControl+Plus',
        click: () => calls.push('click:zoomin'),
      }
      const copyItem = {
        label: 'Copy',
        role: 'copy',
        accelerator: 'CmdOrCtrl+C',
        registerAccelerator: false,
        enabled: true,
        visible: true,
      }
      const hiddenShortcutItem = {
        label: 'Hidden Action',
        accelerator: 'CmdOrCtrl+H',
        enabled: true,
        visible: false,
        acceleratorWorksWhenHidden: true,
        click: () => calls.push('click:hidden'),
      }
      const quitItem = {
        label: 'Quit',
        role: 'quit',
        accelerator: 'CmdOrCtrl+Q',
        enabled: true,
        visible: true,
      }
      const hideOthersItem = {
        label: 'Hide Others',
        role: 'hideothers',
        accelerator: 'CmdOrCtrl+Alt+H',
        enabled: true,
        visible: true,
        click: () => calls.push('should-not-run'),
      }
      const electronModule = {
        app: appMod,
        BrowserWindow: {
          fromWebContents: () => win,
          getFocusedWindow: () => win,
          getAllWindows: () => [win],
        },
        webContents: {
          fromDevToolsTargetId: (id: string) => (id === 'T1' ? targetWc : undefined),
        },
        Menu: {
          getApplicationMenu: () => ({
            items: [
              {
                label: '&File',
                type: 'submenu',
                enabled: true,
                visible: true,
                submenu: {
                  items: [
                    customClickItem,
                    zoomInItem,
                    copyItem,
                    hiddenShortcutItem,
                    quitItem,
                    hideOthersItem,
                  ],
                },
              },
            ],
          }),
        },
      }
      const { session } = await launchWindowKeySession(electronModule, 'darwin', 'T1')

      // Custom click
      expect(await session.press('CmdOrCtrl+S', { target: 'window' })).toEqual({
        menuItem: { label: 'Save', accelerator: 'CmdOrCtrl+S' },
      })
      // Non-native macOS role via Plus/= equivalence on darwin
      expect(await session.press('Meta+=', { target: 'window' })).toEqual({
        menuItem: { label: 'Zoom In', role: 'zoomin', accelerator: 'CommandOrControl+Plus' },
      })
      // Responder role with registerAccelerator:false
      expect(await session.press('CmdOrCtrl+C', { target: 'window' })).toEqual({
        menuItem: { label: 'Copy', role: 'copy', accelerator: 'CmdOrCtrl+C' },
      })
      // Hidden item with acceleratorWorksWhenHidden:true
      expect(await session.press('CmdOrCtrl+H', { target: 'window' })).toEqual({
        menuItem: { label: 'Hidden Action', accelerator: 'CmdOrCtrl+H' },
      })
      // Lifecycle role quit scheduled via setImmediate
      expect(await session.press('CmdOrCtrl+Q', { target: 'window' })).toEqual({
        menuItem: { label: 'Quit', role: 'quit', accelerator: 'CmdOrCtrl+Q' },
      })
      expect(calls).not.toContain('app.quit')
      await new Promise((r) => setImmediate(r))
      expect(calls).toContain('app.quit')
      // Uninstrumented AppKit-only role fails loudly
      await expect(session.press('CmdOrCtrl+Alt+H', { target: 'window' })).rejects.toMatchObject({
        code: 'TRANSPORT_UNSUPPORTED',
      })
      // Unmatched key falls back to sendInputEvent
      expect(await session.press('Escape', { target: 'window' })).toEqual({
        menuItem: null,
      })

      expect(calls).toEqual([
        'click:Save:true:true:true',
        'click:zoomin',
        'wc.copy',
        'click:hidden',
        'app.quit',
      ])
      expect(sentInputs).toEqual([
        { type: 'keyDown', keyCode: 'Escape', modifiers: [] },
        { type: 'keyUp', keyCode: 'Escape', modifiers: [] },
      ])
    })

    it('on darwin routes responder role to <webview> guest targetWc while resolving BrowserWindow from hostWc', async () => {
      const calls: string[] = []
      const hostWc = { selectAll: () => calls.push('host.selectAll') }
      const guestWc = {
        hostWebContents: hostWc,
        selectAll: () => calls.push('guest.selectAll'),
      }
      const win = { webContents: hostWc }
      const electronModule = {
        BrowserWindow: {
          fromWebContents: (wc: unknown) => (wc === hostWc ? win : null),
          getFocusedWindow: () => win,
          getAllWindows: () => [win],
        },
        webContents: {
          fromDevToolsTargetId: (id: string) => (id === 'GUEST-1' ? guestWc : undefined),
        },
        Menu: {
          getApplicationMenu: () => ({
            items: [
              {
                label: 'Edit',
                type: 'submenu',
                enabled: true,
                visible: true,
                submenu: {
                  items: [
                    {
                      label: 'Select All',
                      role: 'selectall',
                      accelerator: 'CmdOrCtrl+A',
                      enabled: true,
                      visible: true,
                    },
                  ],
                },
              },
            ],
          }),
        },
      }
      const { session } = await launchWindowKeySession(electronModule, 'darwin', 'GUEST-1')
      await expect(session.press('CmdOrCtrl+A', { target: 'window' })).resolves.toEqual({
        menuItem: { label: 'Select All', role: 'selectall', accelerator: 'CmdOrCtrl+A' },
      })
      expect(calls).toEqual(['guest.selectAll'])
    })

    it('fails with REF_NOT_FOUND when targetId is stale instead of falling back to another window', async () => {
      const otherWc = { sendInputEvent: () => undefined }
      const otherWin = { webContents: otherWc }
      const electronModule = {
        BrowserWindow: {
          fromWebContents: () => otherWin,
          getFocusedWindow: () => otherWin,
          getAllWindows: () => [otherWin],
        },
        webContents: {
          fromDevToolsTargetId: () => undefined,
        },
        Menu: { getApplicationMenu: () => null },
      }
      const { session } = await launchWindowKeySession(electronModule, 'darwin', 'STALE-TARGET')
      await expect(session.press('CmdOrCtrl+S', { target: 'window' })).rejects.toMatchObject({
        code: 'REF_NOT_FOUND',
      })
    })

    it('on linux focuses win+targetWc, sends lowercase keyCode for unshifted letter, allows bare-Xvfb single-window fallback, and fails with WAIT_TIMEOUT when another window or DevTools holds focus', async () => {
      const sent: unknown[] = []
      let focusedWin: unknown = null
      let focusedWc: unknown = null
      const targetWc = {
        focus: () => {
          focusedWc = targetWc
        },
        sendInputEvent: (ev: unknown) => sent.push(ev),
      }
      const win = {
        webContents: targetWc,
        focus: () => {
          focusedWin = win
        },
      }
      const electronModule = {
        BrowserWindow: {
          fromWebContents: () => win,
          getFocusedWindow: () => focusedWin,
          getAllWindows: () => [win],
        },
        webContents: {
          fromDevToolsTargetId: () => targetWc,
          getFocusedWebContents: () => focusedWc,
        },
        Menu: {
          getApplicationMenu: () => ({
            items: [
              {
                label: '&File',
                type: 'submenu',
                enabled: true,
                visible: true,
                submenu: {
                  items: [
                    {
                      label: '&Save',
                      accelerator: 'CmdOrCtrl+S',
                      enabled: true,
                      visible: true,
                    },
                  ],
                },
              },
            ],
          }),
        },
      }
      const { session } = await launchWindowKeySession(electronModule, 'linux', 'T1')
      expect(await session.press('CmdOrCtrl+S', { target: 'window' })).toEqual({
        menuItem: { label: 'Save', accelerator: 'CmdOrCtrl+S' },
      })
      expect(sent).toEqual([
        { type: 'keyDown', keyCode: 's', modifiers: ['control'] },
        { type: 'keyUp', keyCode: 's', modifiers: ['control'] },
      ])

      // Docked DevTools holding focus -> WAIT_TIMEOUT
      const devtoolsWc = {}
      const contestedElectron = {
        ...electronModule,
        BrowserWindow: {
          fromWebContents: () => win,
          getFocusedWindow: () => win,
          getAllWindows: () => [win],
        },
        webContents: {
          fromDevToolsTargetId: () => targetWc,
          getFocusedWebContents: () => devtoolsWc,
        },
      }
      const { session: contested } = await launchWindowKeySession(contestedElectron, 'linux', 'T1')
      await expect(
        contested.press('CmdOrCtrl+S', { target: 'window', timeoutMs: 40 }),
      ).rejects.toMatchObject({ code: 'WAIT_TIMEOUT' })

      // Two windows where focus stays on other window -> WAIT_TIMEOUT
      const otherWin = {}
      const multiWinElectron = {
        ...electronModule,
        BrowserWindow: {
          fromWebContents: () => win,
          getFocusedWindow: () => otherWin,
          getAllWindows: () => [win, otherWin],
        },
        webContents: {
          fromDevToolsTargetId: () => targetWc,
          getFocusedWebContents: () => null,
        },
      }
      const { session: multiWin } = await launchWindowKeySession(multiWinElectron, 'linux', 'T1')
      await expect(
        multiWin.press('CmdOrCtrl+S', { target: 'window', timeoutMs: 40 }),
      ).rejects.toMatchObject({ code: 'WAIT_TIMEOUT' })

      // Single-window bare Xvfb (no focused window or webContents) -> proceeds to sendInputEvent
      const xvfbSent: unknown[] = []
      const xvfbWc = { focus: () => undefined, sendInputEvent: (ev: unknown) => xvfbSent.push(ev) }
      const xvfbWin = { webContents: xvfbWc, focus: () => undefined }
      const xvfbElectron = {
        ...electronModule,
        BrowserWindow: {
          fromWebContents: () => xvfbWin,
          getFocusedWindow: () => null,
          getAllWindows: () => [xvfbWin],
        },
        webContents: {
          fromDevToolsTargetId: () => xvfbWc,
          getFocusedWebContents: () => null,
        },
      }
      const { session: xvfb } = await launchWindowKeySession(xvfbElectron, 'linux', 'T1')
      expect(await xvfb.press('CmdOrCtrl+S', { target: 'window', timeoutMs: 40 })).toEqual({
        menuItem: { label: 'Save', accelerator: 'CmdOrCtrl+S' },
      })
      expect(xvfbSent).toHaveLength(2)
    })

    it('on darwin exercises minimize/togglefullscreen/hide/close lifecycle roles, WeakMap click-registry override for other roles, and matchesMenuAccelerator parity', async () => {
      const { matchesMenuAccelerator } = await import('../src/transports/key-accelerator.js')
      const { MENU_CLICK_REGISTRY_GLOBAL } =
        await import('../src/transports/native-instrumentation.js')
      const calls: string[] = []
      const targetWc = { sendInputEvent: () => undefined }
      let fullScreen = false
      const win = {
        webContents: targetWc,
        close: () => calls.push('win.close'),
        minimize: () => calls.push('win.minimize'),
        isFullScreen: () => fullScreen,
        setFullScreen: (flag: boolean) => {
          fullScreen = flag
          calls.push(`win.setFullScreen(${flag})`)
        },
      }
      const customHideOthers = {
        label: 'Hide Others',
        role: 'hideothers',
        accelerator: 'CmdOrCtrl+Alt+H',
        enabled: true,
        visible: true,
        click: () => calls.push('custom:hideothers'),
      }
      const defaultAboutClick = () => calls.push('default-about-should-not-run')
      const defaultAbout = {
        label: 'About',
        role: 'about',
        accelerator: 'CmdOrCtrl+Alt+A',
        enabled: true,
        visible: true,
        click: defaultAboutClick,
      }
      const registry = new WeakMap<object, unknown>()
      registry.set(customHideOthers, true)
      registry.set(defaultAbout, defaultAboutClick)
      const g = globalThis as Record<string, unknown>
      const prevRegistry = g[MENU_CLICK_REGISTRY_GLOBAL]
      g[MENU_CLICK_REGISTRY_GLOBAL] = registry

      const electronModule = {
        app: { hide: () => calls.push('app.hide') },
        BrowserWindow: {
          fromWebContents: () => win,
          getFocusedWindow: () => win,
          getAllWindows: () => [win],
        },
        webContents: { fromDevToolsTargetId: () => targetWc },
        Menu: {
          getApplicationMenu: () => ({
            items: [
              {
                label: 'Window',
                type: 'submenu',
                enabled: true,
                visible: true,
                submenu: {
                  items: [
                    {
                      label: 'Minimize',
                      role: 'minimize',
                      accelerator: 'CmdOrCtrl+M',
                      enabled: true,
                      visible: true,
                    },
                    {
                      label: 'Full Screen',
                      role: 'togglefullscreen',
                      accelerator: 'Ctrl+Cmd+F',
                      enabled: true,
                      visible: true,
                    },
                    {
                      label: 'Hide',
                      role: 'hide',
                      accelerator: 'Cmd+H',
                      enabled: true,
                      visible: true,
                    },
                    {
                      label: 'Close',
                      role: 'close',
                      accelerator: 'CmdOrCtrl+W',
                      enabled: true,
                      visible: true,
                    },
                    customHideOthers,
                    defaultAbout,
                  ],
                },
              },
            ],
          }),
        },
      }
      try {
        const { session } = await launchWindowKeySession(electronModule, 'darwin', 'T1')
        await session.press('CmdOrCtrl+M', { target: 'window' })
        await session.press('Control+Meta+F', { target: 'window' })
        await session.press('Meta+H', { target: 'window' })
        await session.press('CmdOrCtrl+W', { target: 'window' })
        expect(calls).not.toContain('win.close')
        await new Promise((r) => setImmediate(r))
        await session.press('CmdOrCtrl+Alt+H', { target: 'window' })
        await expect(session.press('CmdOrCtrl+Alt+A', { target: 'window' })).rejects.toMatchObject({
          code: 'TRANSPORT_UNSUPPORTED',
        })

        expect(calls).toEqual([
          'win.minimize',
          'win.setFullScreen(true)',
          'app.hide',
          'win.close',
          'custom:hideothers',
        ])

        // Parity check between sendWindowKey's inline matcher and matchesMenuAccelerator across platforms
        const cases: ReadonlyArray<readonly [NodeJS.Platform, string, string]> = [
          ['darwin', 'ControlOrMeta+S', 'CmdOrCtrl+S'],
          ['darwin', 'Meta+=', 'CommandOrControl+Plus'],
          ['darwin', 'ControlOrMeta++', 'CommandOrControl+Plus'],
          ['darwin', 'CmdOrCtrl+Shift+S', 'CmdOrCtrl+S'],
          ['linux', 'Control+=', 'CommandOrControl+Plus'],
          ['linux', 'ControlOrMeta++', 'CommandOrControl+Plus'],
          ['linux', 'ArrowLeft', 'Left'],
          ['win32', 'Control+Equal', 'Ctrl+='],
        ]
        for (const [plat, pressed, accel] of cases) {
          const expected = matchesMenuAccelerator(pressed, accel, plat)
          const wc = { focus: () => undefined, sendInputEvent: () => undefined }
          const w = { webContents: wc, focus: () => undefined }
          const mod = {
            BrowserWindow: {
              fromWebContents: () => w,
              getFocusedWindow: () => w,
              getAllWindows: () => [w],
            },
            webContents: { fromDevToolsTargetId: () => wc, getFocusedWebContents: () => wc },
            Menu: {
              getApplicationMenu: () => ({
                items: [
                  {
                    label: 'Test',
                    accelerator: accel,
                    enabled: true,
                    visible: true,
                    click: () => undefined,
                  },
                ],
              }),
            },
          }
          const { session: s } = await launchWindowKeySession(mod, plat, 'T1')
          const outcome = await s.press(pressed, { target: 'window' })
          expect(Boolean(outcome && 'menuItem' in outcome && outcome.menuItem !== null)).toBe(
            expected,
          )
        }
      } finally {
        if (prevRegistry !== undefined) g[MENU_CLICK_REGISTRY_GLOBAL] = prevRegistry
        else delete g[MENU_CLICK_REGISTRY_GLOBAL]
      }
    })

    it('guards isDestroyed across close/keyDown/focus-poll, sanitizes click errors, bounds cycles, and gates platform menu flags', async () => {
      // 1. Closing on keyDown skips keyUp instead of crashing on destroyed webContents.
      let destroyed = false
      const events: string[] = []
      const closingWc = {
        isDestroyed: () => destroyed,
        focus: () => undefined,
        sendInputEvent: (ev: { type: string }) => {
          events.push(ev.type)
          if (ev.type === 'keyDown') destroyed = true
          else if (destroyed) throw new Error('Object has been destroyed')
        },
      }
      const closingWin = {
        webContents: closingWc,
        isDestroyed: () => destroyed,
        focus: () => undefined,
      }
      const { session: linuxClosing } = await launchWindowKeySession(
        {
          BrowserWindow: {
            fromWebContents: () => closingWin,
            getFocusedWindow: () => closingWin,
            getAllWindows: () => [closingWin],
          },
          webContents: {
            fromDevToolsTargetId: () => closingWc,
            getFocusedWebContents: () => closingWc,
          },
          Menu: { getApplicationMenu: () => null },
        },
        'linux',
        'T1',
      )
      await expect(linuxClosing.press('Control+W', { target: 'window' })).resolves.toEqual({
        menuItem: null,
      })
      expect(events).toEqual(['keyDown'])

      // 2. macOS deferred close checks isDestroyed() before calling win.close() (no uncaught throw).
      let macWinDestroyed = false
      const macWin = {
        isDestroyed: () => macWinDestroyed,
        close: () => {
          if (macWinDestroyed) throw new Error('Object has been destroyed')
        },
      }
      const macWc = { isDestroyed: () => false, sendInputEvent: () => undefined }
      const { session: macClose } = await launchWindowKeySession(
        {
          BrowserWindow: {
            fromWebContents: () => macWin,
            getFocusedWindow: () => macWin,
            getAllWindows: () => [macWin],
          },
          webContents: { fromDevToolsTargetId: () => macWc },
          Menu: {
            getApplicationMenu: () => ({
              items: [
                {
                  label: 'Close',
                  role: 'close',
                  accelerator: 'CmdOrCtrl+W',
                  enabled: true,
                  visible: true,
                },
              ],
            }),
          },
        },
        'darwin',
        'T1',
      )
      await macClose.press('CmdOrCtrl+W', { target: 'window' })
      macWinDestroyed = true
      await new Promise((r) => setImmediate(r))

      // 3. Destroyed targetWc returns REF_NOT_FOUND before dispatching.
      const deadWc = { isDestroyed: () => true, sendInputEvent: () => undefined }
      const { session: deadSession } = await launchWindowKeySession(
        {
          BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
          webContents: { fromDevToolsTargetId: () => deadWc },
          Menu: { getApplicationMenu: () => null },
        },
        'darwin',
        'T1',
      )
      await expect(deadSession.press('CmdOrCtrl+S', { target: 'window' })).rejects.toMatchObject({
        code: 'REF_NOT_FOUND',
      })

      // 4. Platform-gated acceleratorWorksWhenHidden (macOS-only) and registerAccelerator (Linux/Win-only).
      const platformMenu = {
        items: [
          {
            label: 'Hidden Mac Only',
            accelerator: 'CmdOrCtrl+H',
            enabled: true,
            visible: false,
            acceleratorWorksWhenHidden: true,
            click: () => undefined,
          },
          {
            label: 'Copy No Reg',
            role: 'copy',
            accelerator: 'CmdOrCtrl+C',
            registerAccelerator: false,
            enabled: true,
            visible: true,
          },
          {
            label: 'Custom No Reg',
            accelerator: 'CmdOrCtrl+K',
            registerAccelerator: false,
            enabled: true,
            visible: true,
            click: () => undefined,
          },
        ],
      }
      const liveWc = {
        isDestroyed: () => false,
        focus: () => undefined,
        copy: () => undefined,
        sendInputEvent: () => undefined,
      }
      const liveWin = {
        webContents: liveWc,
        isDestroyed: () => false,
        focus: () => undefined,
      }
      const makePlatMod = () => ({
        BrowserWindow: {
          fromWebContents: () => liveWin,
          getFocusedWindow: () => liveWin,
          getAllWindows: () => [liveWin],
        },
        webContents: {
          fromDevToolsTargetId: () => liveWc,
          getFocusedWebContents: () => liveWc,
        },
        Menu: { getApplicationMenu: () => platformMenu },
      })
      const { session: linuxPlat } = await launchWindowKeySession(makePlatMod(), 'linux', 'T1')
      // Linux ignores acceleratorWorksWhenHidden and honors registerAccelerator:false even on copy.
      expect(await linuxPlat.press('CmdOrCtrl+H', { target: 'window' })).toEqual({ menuItem: null })
      expect(await linuxPlat.press('CmdOrCtrl+C', { target: 'window' })).toEqual({ menuItem: null })
      expect(await linuxPlat.press('CmdOrCtrl+K', { target: 'window' })).toEqual({ menuItem: null })
      // macOS honors acceleratorWorksWhenHidden and ignores registerAccelerator:false.
      const { session: macPlat } = await launchWindowKeySession(makePlatMod(), 'darwin', 'T1')
      expect(await macPlat.press('CmdOrCtrl+H', { target: 'window' })).toMatchObject({
        menuItem: { label: 'Hidden Mac Only' },
      })
      expect(await macPlat.press('CmdOrCtrl+K', { target: 'window' })).toMatchObject({
        menuItem: { label: 'Custom No Reg' },
      })

      // 5. Cyclic submenu + cyclic hostWebContents terminate cleanly, and throwing click is sanitized.
      const cyclicMenu: {
        label: string
        type: string
        enabled: boolean
        visible: boolean
        submenu: { items: unknown[] }
      } = {
        label: 'Loop',
        type: 'submenu',
        enabled: true,
        visible: true,
        submenu: { items: [] },
      }
      cyclicMenu.submenu.items.push(cyclicMenu)
      const cyclicWc: {
        hostWebContents?: unknown
        isDestroyed: () => boolean
        sendInputEvent: () => void
      } = {
        isDestroyed: () => false,
        sendInputEvent: () => undefined,
      }
      cyclicWc.hostWebContents = cyclicWc
      const { session: cyclicSession } = await launchWindowKeySession(
        {
          BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
          webContents: { fromDevToolsTargetId: () => cyclicWc },
          Menu: {
            getApplicationMenu: () => ({
              items: [
                cyclicMenu,
                {
                  label: 'Explode',
                  accelerator: 'CmdOrCtrl+E',
                  enabled: true,
                  visible: true,
                  click: () => {
                    throw new Error('handler kaboom')
                  },
                },
                {
                  label: 'Proto',
                  accelerator: 'CmdOrCtrl+constructor',
                  enabled: true,
                  visible: true,
                  click: () => undefined,
                },
              ],
            }),
          },
        },
        'darwin',
        'T1',
      )
      await expect(cyclicSession.press('Escape', { target: 'window' })).resolves.toEqual({
        menuItem: null,
      })
      await expect(cyclicSession.press('CmdOrCtrl+E', { target: 'window' })).rejects.toThrow(
        'menu item handler threw: handler kaboom',
      )
    })

    it('invokeApplicationMenu backtracks across duplicate visible submenus and leaf-before-submenu paths with bounded traversal', async () => {
      const fired: string[] = []
      const cyclic: {
        label: string
        visible: boolean
        enabled: boolean
        submenu: { items: unknown[] }
      } = {
        label: 'Loop',
        visible: true,
        enabled: true,
        submenu: { items: [] },
      }
      cyclic.submenu.items.push(cyclic)
      const menu = {
        items: [
          { label: 'File', visible: true, enabled: true, click: () => fired.push('leaf-file') },
          {
            label: 'File',
            visible: true,
            enabled: true,
            submenu: {
              items: [
                { label: 'Open', visible: true, enabled: true, click: () => fired.push('open') },
              ],
            },
          },
          {
            label: '&File',
            visible: true,
            enabled: true,
            submenu: {
              items: [
                { label: '&Save', visible: true, enabled: true, click: () => fired.push('save') },
              ],
            },
          },
          cyclic,
        ],
      }
      const { session } = await launchWithMenu({ Menu: { getApplicationMenu: () => menu } })
      expect(await session.invokeApplicationMenuItem(['File', 'Save'])).toEqual({
        invoked: true,
        label: '&Save',
      })
      expect(await session.invokeApplicationMenuItem(['Loop', 'Loop', 'Missing'])).toEqual({
        invoked: false,
        reason: 'not_found',
      })
      expect(fired).toEqual(['save'])
    })
  })
})

describe('PlaywrightSession notification capture', () => {
  const NOTIF_KEY = '__stagewright_notificationCapture'
  afterEach(() => {
    // The hook stores state on the (real) test-process global; clean it so tests do not leak into each
    // other (a failed test that never reached stop would otherwise keep the patched prototype global).
    delete (globalThis as Record<string, unknown>)[NOTIF_KEY]
  })

  async function launchWithNotifications() {
    const shown: string[] = []
    class FakeNotification {
      title?: string
      body?: string
      subtitle?: string
      silent?: boolean
      urgency?: string
      constructor(opts?: Record<string, unknown>) {
        Object.assign(this, opts ?? {})
      }
      show(): void {
        shown.push(String(this.title))
      }
    }
    const app = createFakeElectronApp([createFakePage('A')], { Notification: FakeNotification })
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })
    return { session, FakeNotification, shown }
  }

  it('records each shown notification (data fields only) and still runs the original show', async () => {
    const { session, FakeNotification, shown } = await launchWithNotifications()
    await session.startNotificationCapture()
    new FakeNotification({ title: 'Saved', body: 'All changes saved', silent: false }).show()
    new FakeNotification({ title: 'Hi' }).show()
    expect(shown).toEqual(['Saved', 'Hi']) // the original show still fired

    const caught = await session.capturedNotifications()
    expect(caught).toHaveLength(2)
    expect(caught[0]).toMatchObject({ title: 'Saved', body: 'All changes saved', silent: false })
    expect(typeof caught[0]?.at).toBe('number')
    expect(caught[1]).toMatchObject({ title: 'Hi' })
    expect(caught[1]).not.toHaveProperty('body') // an absent field is omitted, not null
    expect(JSON.parse(JSON.stringify(caught))).toEqual(caught) // wire-serialisable
  })

  it('applies the titleContains filter', async () => {
    const { session, FakeNotification } = await launchWithNotifications()
    await session.startNotificationCapture({ titleContains: 'Save' })
    new FakeNotification({ title: 'Saved' }).show()
    new FakeNotification({ title: 'Error' }).show()
    expect((await session.capturedNotifications()).map((n) => n.title)).toEqual(['Saved'])
  })

  it('records a notification shown via a reference captured BEFORE arming (prototype patch)', async () => {
    const { session, FakeNotification } = await launchWithNotifications()
    // Simulate `const { Notification } = require('electron')` at app import — a reference taken before the
    // hook installs. A prototype patch (not a constructor swap) still catches its `.show()`.
    const Destructured = FakeNotification
    await session.startNotificationCapture()
    new Destructured({ title: 'ViaRef' }).show()
    expect((await session.capturedNotifications()).map((n) => n.title)).toEqual(['ViaRef'])
  })

  it('bounds the buffer at the cap, dropping the oldest', async () => {
    const { session, FakeNotification } = await launchWithNotifications()
    await session.startNotificationCapture()
    const CAP = 1000
    for (let i = 0; i < CAP + 5; i += 1) new FakeNotification({ title: `n${i}` }).show()
    const caught = await session.capturedNotifications()
    expect(caught).toHaveLength(CAP)
    // The 5 oldest were dropped; the newest is retained.
    expect(caught[0]?.title).toBe('n5')
    expect(caught[caught.length - 1]?.title).toBe(`n${CAP + 4}`)
  })

  it('stop restores the original show and drops the buffer', async () => {
    const { session, FakeNotification } = await launchWithNotifications()
    const origShow = FakeNotification.prototype.show
    await session.startNotificationCapture()
    expect(FakeNotification.prototype.show).not.toBe(origShow) // patched
    await session.stopNotificationCapture()
    expect(FakeNotification.prototype.show).toBe(origShow) // restored
    new FakeNotification({ title: 'After' }).show()
    expect(await session.capturedNotifications()).toEqual([]) // buffer gone
  })

  it('does not clobber a later app patch when capture stops', async () => {
    const { session, FakeNotification, shown } = await launchWithNotifications()
    await session.startNotificationCapture()
    const stagewrightShow = FakeNotification.prototype.show
    const appPatchedShow = function (this: InstanceType<typeof FakeNotification>): void {
      stagewrightShow.call(this)
    }
    FakeNotification.prototype.show = appPatchedShow

    await session.stopNotificationCapture()

    expect(FakeNotification.prototype.show).toBe(appPatchedShow)
    new FakeNotification({ title: 'AfterStop' }).show()
    expect(shown).toEqual(['AfterStop'])
    expect(await session.capturedNotifications()).toEqual([])
  })

  describe('file dialogs', () => {
    const DIALOG_KEY = '__stagewright_fileDialogs'
    afterEach(() => {
      delete (globalThis as Record<string, unknown>)[DIALOG_KEY]
    })

    async function launchWithDialog(electron: Record<string, unknown>) {
      const app = createFakeElectronApp([createFakePage('A')], electron)
      const transport = new PlaywrightElectronTransport({
        loadElectron: async () => ({ launch: async () => app }),
      })
      return transport.launch({ appPath: '/abs/main.js' })
    }

    it('arms, answers, reports and disarms through the main process', async () => {
      const os: string[] = []
      const dialog = {
        showOpenDialog: async () => (os.push('open'), { canceled: true, filePaths: [] }),
        showSaveDialogSync: () => (os.push('saveSync'), ''),
      }
      const session = await launchWithDialog({ dialog })
      await expect(
        session.armFileDialogs([{ kind: 'open', paths: ['/data/a.sql'] }]),
      ).resolves.toEqual({ pending: 1, hooked: 'arm' })
      await expect(dialog.showOpenDialog()).resolves.toEqual({
        canceled: false,
        filePaths: ['/data/a.sql'],
      })
      await expect(session.fileDialogEvents()).resolves.toMatchObject({
        armed: true,
        pending: 0,
        events: [{ kind: 'open', answer: { paths: ['/data/a.sql'] } }],
      })
      await expect(session.disarmFileDialogs()).resolves.toMatchObject({ armed: false })
      dialog.showSaveDialogSync()
      expect(os).toEqual(['saveSync'])
    })

    it('refuses with TRANSPORT_UNSUPPORTED when the app has no dialog module', async () => {
      const session = await launchWithDialog({})
      await expect(session.armFileDialogs([])).rejects.toMatchObject({
        code: 'TRANSPORT_UNSUPPORTED',
      })
      await expect(session.fileDialogEvents()).resolves.toEqual({
        armed: false,
        pending: 0,
        events: [],
      })
    })
  })

  it('rejects capture ops after dispose', async () => {
    const { session } = await launchWithNotifications()
    await session.dispose()
    await expect(session.startNotificationCapture()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
    await expect(session.capturedNotifications()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
    await expect(session.stopNotificationCapture()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })

  // Simulate the launch shim installing the t=0 notification hook (the fake app never runs the real shim).
  function installLaunchNotificationHook(FakeNotification: unknown): void {
    new Function('electron', 'host', NOTIFICATION_HOOK_BODY)(
      { Notification: FakeNotification },
      globalThis,
    )
  }

  it('captures a notification shown BEFORE arming on an instrumented session (t=0), tagging it beforeArm', async () => {
    const { session, FakeNotification } = await launchWithNotifications()
    installLaunchNotificationHook(FakeNotification) // the launch shim's t=0 hook
    // A startup notification fires before the agent could arm.
    new FakeNotification({ title: 'Startup', body: 'Restored your session' }).show()
    // The agent arms (ADOPTS the t=0 buffer, does not reset it) and the app shows another.
    await session.startNotificationCapture()
    new FakeNotification({ title: 'Later' }).show()

    const caught = await session.capturedNotifications()
    expect(caught.map((n) => n.title)).toEqual(['Startup', 'Later'])
    expect(caught[0]).toMatchObject({
      title: 'Startup',
      body: 'Restored your session',
      beforeArm: true,
    })
    expect(caught[1]).toMatchObject({ title: 'Later' })
    expect(caught[1]).not.toHaveProperty('beforeArm') // shown after arming
    expect(caught[0]).not.toHaveProperty('_seq') // the internal sequence never crosses the wire
    expect(JSON.parse(JSON.stringify(caught))).toEqual(caught) // wire-serialisable
  })

  it('applies the titleContains filter at read time across pre-arm and post-arm records', async () => {
    const { session, FakeNotification } = await launchWithNotifications()
    installLaunchNotificationHook(FakeNotification)
    new FakeNotification({ title: 'Saved at startup' }).show()
    new FakeNotification({ title: 'Error at startup' }).show()
    await session.startNotificationCapture({ titleContains: 'Saved' })
    new FakeNotification({ title: 'Saved again' }).show()
    new FakeNotification({ title: 'Error again' }).show()
    // The launch hook records ALL; the filter applies at read, uniformly over pre-arm and post-arm records.
    expect((await session.capturedNotifications()).map((n) => n.title)).toEqual([
      'Saved at startup',
      'Saved again',
    ])
  })
})

describe('PlaywrightSession native trays (launch-time instrumentation)', () => {
  const TRAY_KEY = '__stagewright_trayRegistry'
  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[TRAY_KEY]
  })

  function makeTransport(app: ReturnType<typeof createFakeElectronApp>) {
    return new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
  }

  it('getTrays returns null when the session was NOT launched with instrumentNative', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({ appPath: '/abs/main.js' })
    expect(await session.getTrays()).toBeNull()
  })

  it('rejects instrumentNative when there is no appPath to wrap', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    await expect(
      makeTransport(app).launch({
        executablePath: '/abs/App.app/Contents/MacOS/App',
        instrumentNative: true,
      }),
    ).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
  })

  it('launch writes a shim main as args[0] and instruments the session', async () => {
    let launchedArgs: readonly string[] | undefined
    const app = createFakeElectronApp([createFakePage('A')])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({
        launch: async (opts: { args?: readonly string[] }) => {
          launchedArgs = opts.args
          return app
        },
      }),
    })
    const session = await transport.launch({ appPath: '/abs/app/main.js', instrumentNative: true })
    // The first arg is the generated shim, not the app's real main.
    expect(launchedArgs?.[0]).toMatch(/stagewright-shim\.cjs$/)
    expect(launchedArgs?.[0]).not.toBe('/abs/app/main.js')
    // The shim file exists on disk while the session lives, and is removed on dispose.
    const shimPath = launchedArgs?.[0] as string
    expect(existsSync(shimPath)).toBe(true)
    await session.dispose()
    expect(existsSync(shimPath)).toBe(false)
  })

  it('getTrays reads the registry the shim populates when instrumented', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({
      appPath: '/abs/main.js',
      instrumentNative: true,
    })
    // The fake app.evaluate runs against the test-process global; stand in for the shim's registry.
    ;(globalThis as Record<string, unknown>)[TRAY_KEY] = [
      { inst: {}, rec: { id: 0, hasImage: true, toolTip: 'Status', menu: { items: [] } } },
      { inst: {}, rec: { id: 1, hasImage: false, title: 'Second' } },
    ]
    expect(await session.getTrays()).toEqual([
      { id: 0, hasImage: true, toolTip: 'Status', menu: { items: [] } },
      { id: 1, hasImage: false, title: 'Second' },
    ])
    await session.dispose()
  })

  it('getTrays returns [] when instrumented but no tray was created', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({
      appPath: '/abs/main.js',
      instrumentNative: true,
    })
    ;(globalThis as Record<string, unknown>)[TRAY_KEY] = []
    expect(await session.getTrays()).toEqual([])
    await session.dispose()
  })

  it('rejects getTrays after dispose', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({
      appPath: '/abs/main.js',
      instrumentNative: true,
    })
    await session.dispose()
    await expect(session.getTrays()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })

  // A fake live Tray standing in for the registry `inst`. `emit` mirrors Node's EventEmitter: it returns
  // true iff the event had listeners (`listeners`, default 1), and only records a run when one exists —
  // so `listeners: 0` models a tray with no handler for the event (emit is inert and returns false).
  function fakeTrayInst(
    opts: {
      listeners?: number
      bounds?: unknown
      throwOnEmit?: boolean
      throwOnGetBounds?: boolean
    } = {},
  ) {
    const calls: Array<{ event: string; args: unknown[] }> = []
    return {
      calls,
      getBounds: () => {
        // getBounds can throw on a destroyed tray / headless platform; the transport falls back to zero
        // bounds rather than letting the throw abort the whole invoke.
        if (opts.throwOnGetBounds === true) throw new Error('no display')
        return opts.bounds ?? { x: 1, y: 2, width: 3, height: 4 }
      },
      emit: (event: string, ...args: unknown[]): boolean => {
        if (opts.throwOnEmit === true) throw new Error('boom')
        const hadListeners = (opts.listeners ?? 1) > 0
        if (hadListeners) calls.push({ event, args })
        return hadListeners
      },
    }
  }

  it('invokeTrayEvent emits on the live tray with synthesized args and echoes id+event+tray', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({
      appPath: '/abs/main.js',
      instrumentNative: true,
    })
    const inst = fakeTrayInst({ bounds: { x: 10, y: 20, width: 30, height: 40 } })
    ;(globalThis as Record<string, unknown>)[TRAY_KEY] = [
      { inst, rec: { id: 0, hasImage: true, toolTip: 'Status' } },
    ]
    expect(await session.invokeTrayEvent(0, 'click')).toEqual({
      emitted: true,
      id: 0,
      event: 'click',
      tray: { id: 0, hasImage: true, toolTip: 'Status' },
    })
    // The handler ran with the real tray bounds and an empty event + zero position.
    expect(inst.calls).toEqual([
      { event: 'click', args: [{}, { x: 10, y: 20, width: 30, height: 40 }, { x: 0, y: 0 }] },
    ])
    await session.dispose()
  })

  it('invokeTrayEvent falls back to zero bounds when getBounds throws (headless/destroyed tray)', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({
      appPath: '/abs/main.js',
      instrumentNative: true,
    })
    const inst = fakeTrayInst({ throwOnGetBounds: true })
    ;(globalThis as Record<string, unknown>)[TRAY_KEY] = [{ inst, rec: { id: 0, hasImage: false } }]
    // A throwing getBounds must not abort the invoke: the handler still fires, with the zero-bounds fallback.
    expect(await session.invokeTrayEvent(0, 'click')).toEqual({
      emitted: true,
      id: 0,
      event: 'click',
      tray: { id: 0, hasImage: false },
    })
    expect(inst.calls).toEqual([
      { event: 'click', args: [{}, { x: 0, y: 0, width: 0, height: 0 }, { x: 0, y: 0 }] },
    ])
    await session.dispose()
  })

  it('invokeTrayEvent returns not_found for an unknown tray id', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({
      appPath: '/abs/main.js',
      instrumentNative: true,
    })
    ;(globalThis as Record<string, unknown>)[TRAY_KEY] = [
      { inst: fakeTrayInst(), rec: { id: 0, hasImage: false } },
    ]
    expect(await session.invokeTrayEvent(99, 'click')).toEqual({
      emitted: false,
      reason: 'not_found',
    })
    await session.dispose()
  })

  it('invokeTrayEvent returns no_listener when the tray has no handler for the event', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({
      appPath: '/abs/main.js',
      instrumentNative: true,
    })
    const inst = fakeTrayInst({ listeners: 0 })
    ;(globalThis as Record<string, unknown>)[TRAY_KEY] = [{ inst, rec: { id: 0, hasImage: false } }]
    expect(await session.invokeTrayEvent(0, 'right-click')).toEqual({
      emitted: false,
      reason: 'no_listener',
    })
    expect(inst.calls).toEqual([]) // no handler ran (emit returned false)
    await session.dispose()
  })

  it('invokeTrayEvent reports a null readback when the handler destroys the tray', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({
      appPath: '/abs/main.js',
      instrumentNative: true,
    })
    const entry0: { inst?: unknown; rec: { id: number; hasImage: boolean } } = {
      rec: { id: 0, hasImage: true },
    }
    const registry: Array<{ inst?: unknown; rec: { id: number; hasImage: boolean } }> = [entry0]
    entry0.inst = {
      getBounds: () => ({ x: 1, y: 2, width: 3, height: 4 }),
      emit: () => {
        registry.splice(0, 1) // mirrors the launch-time hook's destroy() cleanup
        return true
      },
    }
    ;(globalThis as Record<string, unknown>)[TRAY_KEY] = registry
    expect(await session.invokeTrayEvent(0, 'click')).toEqual({
      emitted: true,
      id: 0,
      event: 'click',
      tray: null,
    })
    await session.dispose()
  })

  it('invokeTrayEvent returns null when the session was NOT instrumented', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({ appPath: '/abs/main.js' })
    expect(await session.invokeTrayEvent(0, 'click')).toBeNull()
    await session.dispose()
  })

  it('invokeTrayEvent re-surfaces a throwing handler as a clean error', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({
      appPath: '/abs/main.js',
      instrumentNative: true,
    })
    ;(globalThis as Record<string, unknown>)[TRAY_KEY] = [
      { inst: fakeTrayInst({ throwOnEmit: true }), rec: { id: 0, hasImage: false } },
    ]
    await expect(session.invokeTrayEvent(0, 'click')).rejects.toThrow(/tray handler threw/)
    await session.dispose()
  })

  it('invokeTrayEvent result is wire-serialisable', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({
      appPath: '/abs/main.js',
      instrumentNative: true,
    })
    ;(globalThis as Record<string, unknown>)[TRAY_KEY] = [
      { inst: fakeTrayInst(), rec: { id: 0, hasImage: true, toolTip: 'T' } },
    ]
    const result = await session.invokeTrayEvent(0, 'click')
    expect(JSON.parse(JSON.stringify(result))).toEqual(result)
    await session.dispose()
  })

  it('rejects invokeTrayEvent after dispose', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const session = await makeTransport(app).launch({
      appPath: '/abs/main.js',
      instrumentNative: true,
    })
    await session.dispose()
    await expect(session.invokeTrayEvent(0, 'click')).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })
})

describe('PlaywrightSession dialog handling', () => {
  // The dialog listener is fire-and-forget (`void handleDialog`), so a macrotask
  // tick lets its microtasks settle before we assert. The fake dialog's
  // accept/dismiss resolve synchronously and real dialogs are modal (a new one
  // cannot arrive until the current resolves), so a single tick is sufficient;
  // multi-dialog tests still flush between emits to keep ordering deterministic.
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  async function launchWithPage() {
    const page = createFakePage('A')
    const app = createFakeElectronApp([page])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })
    return { page, session }
  }

  it('dismisses by default and records the event so dialogs never hang', async () => {
    const { page, session } = await launchWithPage()
    const record = page.emitDialog({ type: 'confirm', message: 'proceed?' })
    await flush()
    expect(record.dismissed).toBe(true)
    expect(record.accepted).toBe(false)

    const { entries, policy } = await session.dialogEvents()
    expect(policy).toEqual({ action: 'dismiss' })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ type: 'confirm', message: 'proceed?', action: 'dismiss' })
    expect(typeof entries[0]?.timestamp).toBe('number')
  })

  it('accepts when armed and submits promptText to prompt() dialogs', async () => {
    const { page, session } = await launchWithPage()
    await session.setDialogPolicy({ action: 'accept', promptText: 'LIC-123' })

    const promptRec = page.emitDialog({ type: 'prompt', message: 'key?', defaultValue: 'x' })
    const confirmRec = page.emitDialog({ type: 'confirm', message: 'ok?' })
    await flush()

    expect(promptRec.accepted).toBe(true)
    expect(promptRec.promptText).toBe('LIC-123')
    // promptText is only meaningful for prompt(); confirm accepts without it.
    expect(confirmRec.accepted).toBe(true)
    expect(confirmRec.promptText).toBeUndefined()

    const { entries } = await session.dialogEvents()
    expect(entries[0]).toMatchObject({
      type: 'prompt',
      action: 'accept',
      defaultValue: 'x',
      promptText: 'LIC-123',
    })
    expect(entries[1]).toMatchObject({ type: 'confirm', action: 'accept' })
    expect(entries[1]?.promptText).toBeUndefined()
  })

  it('honours per-type overrides, falling back to the default action', async () => {
    const { page, session } = await launchWithPage()
    await session.setDialogPolicy({
      action: 'accept',
      perType: { beforeunload: 'dismiss' },
    })

    const confirmRec = page.emitDialog({ type: 'confirm', message: 'ok?' })
    const beforeRec = page.emitDialog({ type: 'beforeunload', message: 'leave?' })
    await flush()

    expect(confirmRec.accepted).toBe(true)
    expect(beforeRec.dismissed).toBe(true)
  })

  it('reverts to dismiss after one dialog when oneShot is set', async () => {
    const { page, session } = await launchWithPage()
    await session.setDialogPolicy({ action: 'accept', oneShot: true })

    const first = page.emitDialog({ type: 'confirm', message: 'first?' })
    await flush()
    const second = page.emitDialog({ type: 'confirm', message: 'second?' })
    await flush()

    expect(first.accepted).toBe(true)
    expect(second.dismissed).toBe(true)
    const { policy } = await session.dialogEvents()
    expect(policy).toEqual({ action: 'dismiss' })
  })

  it('returns a defensive copy of the active dialog policy', async () => {
    const { page, session } = await launchWithPage()
    await session.setDialogPolicy({ action: 'accept', perType: { confirm: 'dismiss' } })

    const observed = await session.dialogEvents()
    const observedPolicy = observed.policy as { perType: Record<string, string> }
    observedPolicy.perType['confirm'] = 'accept'

    const record = page.emitDialog({ type: 'confirm', message: 'should stay dismissed' })
    await flush()

    expect(record.dismissed).toBe(true)
    expect(record.accepted).toBe(false)
  })

  it('drops the oldest events past the cap and counts the overflow', async () => {
    const { page, session } = await launchWithPage()
    for (let i = 0; i < 205; i++) page.emitDialog({ type: 'alert', message: `d${i}` })
    await flush()

    const { entries, overflowed } = await session.dialogEvents()
    expect(entries).toHaveLength(200)
    expect(overflowed).toBe(5)
    expect(entries[0]?.message).toBe('d5')
    expect(entries.at(-1)?.message).toBe('d204')
  })

  it('clears the buffer after reading when asked', async () => {
    const { page, session } = await launchWithPage()
    page.emitDialog({ type: 'alert', message: 'hi' })
    await flush()

    const first = await session.dialogEvents({ clear: true })
    expect(first.entries).toHaveLength(1)
    const second = await session.dialogEvents()
    expect(second.entries).toHaveLength(0)
    expect(second.overflowed).toBe(0)
  })

  it('rejects dialog methods after dispose with NOT_RUNNING', async () => {
    const { session } = await launchWithPage()
    await session.dispose()
    await expect(session.dialogEvents()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
    await expect(session.setDialogPolicy({ action: 'accept' })).rejects.toMatchObject({
      code: 'NOT_RUNNING',
    })
  })

  it('survives a malformed dialog handle and keeps capturing later dialogs', async () => {
    const { page, session } = await launchWithPage()
    // A throwing getter would otherwise become an unhandled rejection (the listener
    // is fire-and-forget) and crash the process under Node's default policy. vitest
    // surfaces unhandled rejections as failures, so this also guards the `.catch()`.
    const broken = page.emitDialog({ type: 'confirm', message: 'boom', throwOnRead: true })
    await flush()
    page.emitDialog({ type: 'alert', message: 'ok' })
    await flush()

    // The broken dialog is still DISMISSED even though its getters threw — otherwise the
    // renderer would stay blocked on the modal forever (Playwright's auto-dismiss is off
    // once a dialog listener is attached). It is not recorded (no trustworthy fields).
    expect(broken.dismissed).toBe(true)
    expect(broken.accepted).toBe(false)
    const { entries } = await session.dialogEvents()
    expect(entries.map((e) => e.type)).toEqual(['alert'])
  })
})

describe('PlaywrightSession multi-window capture', () => {
  function launchWith(pages: ReturnType<typeof createFakePage>[]) {
    const app = createFakeElectronApp(pages)
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    return { app, launch: () => transport.launch({ appPath: '/abs/main.js' }) }
  }

  it('captures console and dialogs from later windows, attributed by windowId', async () => {
    const pageA = createFakePage('A')
    const { app, launch } = launchWith([pageA])
    const session = await launch()

    const pageB = createFakePage('B')
    app.emitWindow(pageB)

    pageA.emitConsole({ type: 'log', text: 'from A' })
    pageB.emitConsole({ type: 'warning', text: 'from B' })
    const recordB = pageB.emitDialog({ type: 'confirm', message: 'close B?' })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const windows = await session.windowsList()
    const { entries } = await session.consoleLogs()
    expect(entries.map((e) => ({ text: e.text, windowId: e.windowId }))).toEqual([
      { text: 'from A', windowId: windows[0]?.id },
      { text: 'from B', windowId: windows[1]?.id },
    ])
    // The dialog from the SECOND window was auto-resolved and recorded too.
    expect(recordB.dismissed).toBe(true)
    const dialogs = await session.dialogEvents()
    expect(dialogs.entries[0]).toMatchObject({ message: 'close B?', windowId: windows[1]?.id })
  })

  it('attaches capture to a window exactly once even when re-announced', async () => {
    const pageA = createFakePage('A')
    const { app, launch } = launchWith([pageA])
    const session = await launch()

    // Playwright can hand the same page through windows() AND the window event;
    // the capture set must dedupe or every message doubles.
    app.emitWindow(pageA)
    pageA.emitConsole({ type: 'log', text: 'once' })

    const { entries } = await session.consoleLogs()
    expect(entries).toHaveLength(1)
  })

  it('switches the active interaction target and recovers to a live window after close', async () => {
    const pageA = createFakePage('A')
    const pageB = createFakePage('B')
    const { app, launch } = launchWith([pageA, pageB])
    const session = await launch()
    const windows = await session.windowsList()
    const second = windows[1]
    if (second === undefined) throw new Error('fixture did not expose second window')

    await expect(session.activateWindow({ kind: 'id', id: second.id })).resolves.toMatchObject({
      id: second.id,
      focused: true,
    })
    await session.click('#second')
    expect(pageB.interactions.at(-1)).toMatchObject({ method: 'click', args: ['#second', {}] })

    app.setPages([pageA])
    await session.click('#recovered')
    expect(pageA.interactions.at(-1)).toMatchObject({ method: 'click', args: ['#recovered', {}] })
    await expect(session.windowsList()).resolves.toMatchObject([{ title: 'A', focused: true }])
  })

  it('serializes a pending switch before a following implicit interaction', async () => {
    const pageA = createFakePage('A')
    const pageB = createFakePage('B')
    const { launch } = launchWith([pageA, pageB])
    const session = await launch()
    const second = (await session.windowsList())[1]
    if (second === undefined) throw new Error('fixture did not expose second window')

    const switching = session.activateWindow({ kind: 'id', id: second.id })
    const clicking = session.click('#after-switch')
    await Promise.all([switching, clicking])

    expect(pageB.interactions.at(-1)).toMatchObject({
      method: 'click',
      args: ['#after-switch', {}],
    })
    expect(pageA.interactions).toHaveLength(0)
  })

  it('rejects detach for a launch-owned Playwright session without closing the app', async () => {
    const page = createFakePage('A')
    const { app, launch } = launchWith([page])
    const session = await launch()

    await expect(session.detach()).rejects.toMatchObject({ code: 'TRANSPORT_UNSUPPORTED' })
    expect(app.closeCalls).toBe(0)
    await expect(session.windowsList()).resolves.toHaveLength(1)
  })
})

describe('PlaywrightSession stop escalation', () => {
  it.each([
    ['forceKill', false],
    ['force stop', false],
    ['forceKill', true],
    ['force stop', true],
  ] as const)(
    '%s bounds a hung Playwright close (SIGKILL throws: %s)',
    async (operation, killThrows) => {
      vi.useFakeTimers()
      try {
        const app = createFakeElectronApp([createFakePage('A')], undefined, { hangClose: true })
        const transport = new PlaywrightElectronTransport({
          loadElectron: async () => ({ launch: async () => app }),
        })
        if (killThrows) {
          app.process = () => ({
            pid: 123,
            kill: (signal: string) => {
              app.killSignals.push(signal)
              throw new Error('process already gone')
            },
          })
        }
        const session = await transport.launch({ appPath: '/abs/main.js' })
        let settled = false
        const stopping = (
          operation === 'forceKill'
            ? transport.forceKill(session).then(() => ({ escalated: true }))
            : transport.stop(session, { force: true })
        ).finally(() => {
          settled = true
        })

        await vi.advanceTimersByTimeAsync(4_999)
        expect(app.killSignals).toEqual(['SIGKILL'])
        expect(settled).toBe(false)
        await vi.advanceTimersByTimeAsync(1)

        expect(settled).toBe(true)
        await expect(stopping).resolves.toEqual({ escalated: true })
        expect(app.killSignals).toEqual(['SIGKILL'])
        expect(app.closeCalls).toBe(1)
        await expect(session.windowsList()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
        await expect(transport.forceKill(session)).resolves.toBeUndefined()
        expect(app.killSignals).toEqual(['SIGKILL'])
        expect(app.closeCalls).toBe(1)
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('handles a Playwright close rejection after the force-kill settle window', async () => {
    vi.useFakeTimers()
    try {
      const app = createFakeElectronApp([createFakePage('A')])
      let rejectClose!: (reason: Error) => void
      app.close = () =>
        new Promise<void>((_resolve, reject) => {
          rejectClose = reject
        })
      const transport = new PlaywrightElectronTransport({
        loadElectron: async () => ({ launch: async () => app }),
      })
      const session = await transport.launch({ appPath: '/abs/main.js' })
      let settled = false
      const stopping = transport.forceKill(session).finally(() => {
        settled = true
      })

      await vi.advanceTimersByTimeAsync(4_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await expect(stopping).resolves.toBeUndefined()
      rejectClose(new Error('Playwright closed after SIGKILL'))
      await vi.advanceTimersByTimeAsync(0)

      expect(app.killSignals).toEqual(['SIGKILL'])
      await expect(transport.stop(session)).resolves.toEqual({ escalated: false })
    } finally {
      vi.useRealTimers()
    }
  })

  it('escalates to SIGKILL when the graceful close exceeds its budget', async () => {
    const app = createFakeElectronApp([createFakePage('A')], { value: 1 }, { hangClose: true })
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    const result = await transport.stop(session, { timeoutMs: 40 })

    expect(result).toEqual({ escalated: true })
    expect(app.killSignals).toEqual(['SIGKILL'])
    // The session is released regardless of the hung close.
    await expect(session.windowsList()).rejects.toMatchObject({ code: 'NOT_RUNNING' })
  })

  it('does not escalate when the close resolves within the budget', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await expect(transport.stop(session, { timeoutMs: 1000 })).resolves.toEqual({
      escalated: false,
    })
    expect(app.killSignals).toEqual([])
    expect(app.closeCalls).toBe(1)
  })

  it('a second stop after an escalation is a no-op that reports no escalation', async () => {
    const app = createFakeElectronApp([createFakePage('A')], { value: 1 }, { hangClose: true })
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    await expect(transport.stop(session, { timeoutMs: 40 })).resolves.toEqual({ escalated: true })
    await expect(transport.stop(session, { timeoutMs: 40 })).resolves.toEqual({ escalated: false })
    expect(app.killSignals).toEqual(['SIGKILL'])
  })
})

describe('PlaywrightSession window recovery (activePage)', () => {
  it('recovers when the known window list empties and later repopulates', async () => {
    const pageA = createFakePage('A')
    const app = createFakeElectronApp([pageA])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
      windowRecoveryBudgetMs: 2000,
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    // Seen after an in-page modal confirm: Playwright momentarily drops the page
    // from windows() and firstWindow() would block on a window event that never
    // fires. The page then re-registers WITHOUT an event.
    app.setPages([])
    setTimeout(() => app.setPages([pageA]), 150)

    await expect(session.click('#go')).resolves.toBeUndefined()
    expect(pageA.interactions.at(-1)).toMatchObject({ method: 'click' })
  })

  it('fails with REF_NOT_FOUND when no window reappears within the budget', async () => {
    const app = createFakeElectronApp([createFakePage('A')])
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
      windowRecoveryBudgetMs: 150,
    })
    const session = await transport.launch({ appPath: '/abs/main.js' })

    app.setPages([])

    await expect(session.click('#go')).rejects.toMatchObject({ code: 'REF_NOT_FOUND' })
  })
})

describe('network body helpers', () => {
  it('captureBodyField: returns the full body under the cap, no truncation', () => {
    const result = captureBodyField(Buffer.from('hello', 'utf8'), true, 64)
    expect(result).toEqual({ body: 'hello', bytes: 5, truncated: false })
  })

  it('captureBodyField: an exact-cap body is not truncated', () => {
    const result = captureBodyField(Buffer.from('abcd', 'utf8'), true, 4)
    expect(result).toEqual({ body: 'abcd', bytes: 4, truncated: false })
  })

  it('captureBodyField: truncates by BYTES and appends the dropped-byte marker', () => {
    const result = captureBodyField(Buffer.from('abcdefgh', 'utf8'), true, 4)
    expect(result).toEqual({ body: 'abcd…[+4 bytes truncated]', bytes: 8, truncated: true })
  })

  it('captureBodyField: size mode reports byte length only (no text)', () => {
    // "café" is 5 bytes (é is 2) — the byte count is honest even for multibyte content.
    const result = captureBodyField(Buffer.from('café', 'utf8'), 'size', 4)
    expect(result).toEqual({ bytes: 5, truncated: false })
    expect(result.body).toBeUndefined()
  })

  it('bodyContentTypeAllowed: matches text-ish types and rejects binary / absent', () => {
    const allow = ['application/json', 'text/', 'xml']
    expect(bodyContentTypeAllowed('application/json; charset=utf-8', allow)).toBe(true)
    expect(bodyContentTypeAllowed('TEXT/HTML', allow)).toBe(true)
    expect(bodyContentTypeAllowed('image/png', allow)).toBe(false)
    expect(bodyContentTypeAllowed(undefined, allow)).toBe(false)
    expect(bodyContentTypeAllowed('application/json', [])).toBe(false)
  })

  it('headerValue: case-insensitive lookup', () => {
    expect(headerValue({ 'Content-Type': 'text/plain' }, 'content-type')).toBe('text/plain')
    expect(headerValue({ 'content-type': 'application/json' }, 'Content-Type')).toBe(
      'application/json',
    )
    expect(headerValue({ accept: '*/*' }, 'content-type')).toBeUndefined()
  })

  it('DEFAULT_BODY_CONTENT_TYPES: captures vendor/problem JSON media types', () => {
    expect(bodyContentTypeAllowed('application/problem+json', DEFAULT_BODY_CONTENT_TYPES)).toBe(
      true,
    )
    expect(bodyContentTypeAllowed('application/vnd.api+json', DEFAULT_BODY_CONTENT_TYPES)).toBe(
      true,
    )
  })
})
