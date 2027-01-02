/**
 * Shared test doubles for the transport layer. A `FakeSession` / `FakeTransport` pair
 * implements the real `ITransport` / `TransportSession` contracts in-memory so
 * the server, dispatcher, session manager, and lifecycle tools can be exercised
 * without launching a real Electron app.
 *
 * Not a test file — it has no `.test.` segment, so vitest's default glob does not
 * pick it up.
 */

import { matchesNetworkFilter } from '../../core/src/transports/network-filter.js'
import { StagewrightError } from '../../core/src/errors/registry.js'
import {
  assertExpectedSurface,
  assertRendererPin,
} from '../../core/src/transports/surface-guard.js'
import {
  ARM_FILE_DIALOGS_BODY,
  FILE_DIALOG_STATE_BODY,
} from '../../core/src/transports/native-instrumentation.js'
import type {
  ClickOptions,
  ClockInstallOptions,
  ClockTime,
  ConsoleEntry,
  ConsoleLogsResult,
  CookieFilter,
  DialogEvent,
  DialogEventsOptions,
  EvaluateOptions,
  DialogEventsResult,
  DialogPolicy,
  ITransport,
  InteractionOptions,
  LaunchOptions,
  MenuInvokeResult,
  NativeMenu,
  NativeNotification,
  NativeTray,
  NavigateRequest,
  NavigateResult,
  NetworkCaptureFilter,
  NetworkEvent,
  NetworkEventsOptions,
  NetworkEventsResult,
  NetworkStub,
  NotificationCaptureFilter,
  PressOptions,
  ReloadOptions,
  ScreencastEndReason,
  ScreencastFrame,
  ScreencastHandle,
  ScreencastListener,
  ScreencastOptions,
  WebStorageRequest,
  WebStorageResponse,
  ScreenshotOptions,
  ScrollOptions,
  StopOptions,
  StopResult,
  StorageCookie,
  StorageSnapshot,
  SurfaceDescriptor,
  TransportCapabilities,
  TransportId,
  TransportSession,
  TrayEventName,
  TrayInvokeResult,
  WindowDescriptor,
  WindowRef,
  FileDialogArmResult,
  FileDialogResponse,
  FileDialogState,
  WindowSize,
  WindowSizeRequest,
  WindowSizeResult,
} from '../../core/src/transports/index.js'

import { fullCapabilities } from './capabilities.js'

/** Evaluate implementation: receives target/body/arg, returns the probe result. */
export type FakeEvaluate = (
  target: 'main' | 'renderer',
  body: string,
  arg?: unknown,
  opts?: EvaluateOptions,
) => Promise<unknown>

export interface FakeSessionOptions {
  readonly id?: string
  readonly transport?: TransportId
  /** True when the session launched and owns the Electron process (default true). */
  readonly ownsProcess?: boolean
  /** Switches reported as added by the transport at launch. */
  readonly launchSwitches?: readonly string[]
  readonly evaluate?: FakeEvaluate
  readonly windows?: readonly WindowDescriptor[]
  readonly surfaces?: readonly SurfaceDescriptor[]
  /** When set, `windowsList` rejects with this error (to exercise post-register cleanup). */
  readonly windowsError?: Error
  /** When set, `detach` rejects with this error instead of releasing the fake session. */
  readonly detachError?: Error
  /**
   * When set, every interaction method (click/fill/.../scroll/typeText) rejects
   * with this error before recording — used to exercise `diagnoseInteractionError`
   * mapping (e.g. a Playwright-like "element is not enabled" message → ELEMENT_DISABLED).
   */
  readonly interactionError?: Error
  /** Canned console buffer returned by `consoleLogs` (oldest first). */
  readonly consoleEntries?: readonly ConsoleEntry[]
  /** Canned dropped-entry count returned by `consoleLogs`. */
  readonly consoleOverflowed?: number
  /** Canned dialog buffer returned by `dialogEvents` (oldest first). */
  readonly dialogEntries?: readonly DialogEvent[]
  /** Canned dropped-event count returned by `dialogEvents`. */
  readonly dialogOverflowed?: number
  /** Initial dialog policy returned by `dialogEvents` (defaults to `{ action: 'dismiss' }`). */
  readonly dialogPolicy?: DialogPolicy
  /** Buffer returned by `screenshot` (defaults to an empty buffer). */
  readonly screenshotResult?: Buffer
  /** Cap for the simulated network ring buffer (default 1000); set small to exercise overflow. */
  readonly networkCap?: number
  /** When true, `ScreencastHandle.stop()` never resolves (simulates a hung renderer/CDP stop). */
  readonly hangScreencastStop?: boolean
  /** When set, `startScreencast` rejects with this error. */
  readonly screencastError?: Error
}

/** In-memory {@link TransportSession}. Tracks dispose calls for idempotency tests. */
export class FakeSession implements TransportSession {
  readonly id: string
  readonly transport: TransportId
  readonly ownsProcess: boolean
  readonly launchSwitches?: readonly string[]
  readonly ipc: { readonly transport: TransportId }
  readonly console: { readonly transport: TransportId }

  disposeCount = 0
  readonly #evaluate: FakeEvaluate
  readonly #windows: WindowDescriptor[]
  readonly #surfaces: SurfaceDescriptor[]
  readonly #windowsError?: Error
  readonly #detachError?: Error
  #activeWindowId: string | undefined
  #activeSurfaceId: string | undefined
  readonly #interactionError?: Error
  readonly #consoleEntries: readonly ConsoleEntry[]
  readonly #consoleOverflowed: number
  readonly #dialogEntries: DialogEvent[]
  #dialogOverflowed: number
  #dialogPolicy: DialogPolicy = { action: 'dismiss' }

  #networkCapturing = false
  #networkFilter: NetworkCaptureFilter | undefined = undefined
  readonly #networkBuffer: NetworkEvent[] = []
  #networkOverflow = 0
  readonly #networkCap: number

  #copyDialogPolicy(policy: DialogPolicy): DialogPolicy {
    return {
      action: policy.action,
      ...(policy.promptText !== undefined ? { promptText: policy.promptText } : {}),
      ...(policy.perType !== undefined ? { perType: { ...policy.perType } } : {}),
      ...(policy.oneShot !== undefined ? { oneShot: policy.oneShot } : {}),
    }
  }

  constructor(opts: FakeSessionOptions = {}) {
    this.id = opts.id ?? `fake-${Math.random().toString(36).slice(2, 10)}`
    this.transport = opts.transport ?? 'playwright-electron'
    this.ownsProcess = opts.ownsProcess ?? this.transport !== 'injector'
    if (opts.launchSwitches !== undefined) this.launchSwitches = opts.launchSwitches
    this.ipc = { transport: this.transport }
    this.console = { transport: this.transport }
    this.#evaluate = opts.evaluate ?? (async () => undefined)
    this.#windows = [...(opts.windows ?? [])]
    this.#activeWindowId =
      this.#windows.find((window) => window.focused)?.id ?? this.#windows[0]?.id
    this.#surfaces = [
      ...(opts.surfaces ?? [
        {
          id: '__default__',
          kind: 'window',
          active: true,
          capabilities: { snapshot: true, interaction: true, rendererEval: true },
        },
      ]),
    ]
    this.#activeSurfaceId =
      this.#surfaces.find((surface) => surface.active)?.id ?? this.#surfaces[0]?.id
    if (opts.windowsError !== undefined) this.#windowsError = opts.windowsError
    if (opts.detachError !== undefined) this.#detachError = opts.detachError
    if (opts.interactionError !== undefined) this.#interactionError = opts.interactionError
    this.#consoleEntries = opts.consoleEntries ?? []
    this.#consoleOverflowed = opts.consoleOverflowed ?? 0
    this.#dialogEntries = [...(opts.dialogEntries ?? [])]
    this.#dialogOverflowed = opts.dialogOverflowed ?? 0
    if (opts.dialogPolicy !== undefined)
      this.#dialogPolicy = this.#copyDialogPolicy(opts.dialogPolicy)
    this.#screenshotResult = opts.screenshotResult ?? Buffer.alloc(0)
    this.#hangScreencastStop = opts.hangScreencastStop === true
    this.#screencastError = opts.screencastError
    this.#networkCap = opts.networkCap ?? 1000
  }

  async consoleLogs(): Promise<ConsoleLogsResult> {
    return { entries: this.#consoleEntries, overflowed: this.#consoleOverflowed }
  }

  /** Records each `setDialogPolicy` call so tool tests can assert the forwarded policy. */
  readonly dialogPolicyCalls: DialogPolicy[] = []

  async setDialogPolicy(policy: DialogPolicy): Promise<void> {
    this.dialogPolicyCalls.push(this.#copyDialogPolicy(policy))
    this.#dialogPolicy = this.#copyDialogPolicy(policy)
  }

  async dialogEvents(opts: DialogEventsOptions = {}): Promise<DialogEventsResult> {
    const result: DialogEventsResult = {
      entries: [...this.#dialogEntries],
      overflowed: this.#dialogOverflowed,
      policy: this.#copyDialogPolicy(this.#dialogPolicy),
    }
    if (opts.clear === true) {
      this.#dialogEntries.length = 0
      this.#dialogOverflowed = 0
    }
    return result
  }

  /** Every filter passed to `startNetworkCapture`, so a tool test can assert the relayed knobs. */
  readonly networkCaptureFilters: NetworkCaptureFilter[] = []

  async startNetworkCapture(filter: NetworkCaptureFilter): Promise<void> {
    this.networkCaptureFilters.push(filter)
    this.#networkCapturing = true
    this.#networkFilter = filter
    this.#networkBuffer.length = 0
    this.#networkOverflow = 0
  }

  async networkEvents(opts: NetworkEventsOptions = {}): Promise<NetworkEventsResult> {
    const result: NetworkEventsResult = {
      events: [...this.#networkBuffer],
      overflowed: this.#networkOverflow,
    }
    if (opts.clear === true) {
      this.#networkBuffer.length = 0
      this.#networkOverflow = 0
    }
    return result
  }

  async stopNetworkCapture(): Promise<void> {
    this.#networkCapturing = false
    this.#networkFilter = undefined
    this.#networkBuffer.length = 0
    this.#networkOverflow = 0
  }

  /**
   * Test seam: simulate the app emitting one network event while capturing. Applies the armed filter
   * exactly as the real transport does at record time — an event before start, after stop, or outside
   * the allowlist is ignored — so a plugin test drives realistic capture without launching Electron.
   */
  emitNetwork(event: NetworkEvent): void {
    if (!this.#networkCapturing || this.#networkFilter === undefined) return
    if (!matchesNetworkFilter(event, this.#networkFilter)) return
    this.#networkBuffer.push(event)
    if (this.#networkBuffer.length > this.#networkCap) {
      this.#networkBuffer.shift()
      this.#networkOverflow += 1
    }
  }

  /** Recorded stub registrations and `clearNetworkStubs` calls, for asserting plugin orchestration. */
  readonly networkStubCalls: NetworkStub[] = []
  readonly clearNetworkStubsCalls: Array<string | undefined> = []

  async stubNetwork(stub: NetworkStub): Promise<void> {
    this.networkStubCalls.push(stub)
  }

  async clearNetworkStubs(url?: string): Promise<void> {
    this.clearNetworkStubsCalls.push(url)
  }

  /** Recorded clock-seam calls, for asserting the clock plugin's orchestration over the seam. */
  readonly clockCalls: Array<{ readonly method: string; readonly arg?: ClockTime | number }> = []

  async installClock(options?: ClockInstallOptions): Promise<void> {
    this.clockCalls.push(
      options?.time !== undefined
        ? { method: 'installClock', arg: options.time }
        : { method: 'installClock' },
    )
  }
  async setFixedTime(time: ClockTime): Promise<void> {
    this.clockCalls.push({ method: 'setFixedTime', arg: time })
  }
  async setSystemTime(time: ClockTime): Promise<void> {
    this.clockCalls.push({ method: 'setSystemTime', arg: time })
  }
  async advanceClock(ms: number): Promise<void> {
    this.clockCalls.push({ method: 'advanceClock', arg: ms })
  }
  async runClockFor(ms: number): Promise<void> {
    this.clockCalls.push({ method: 'runClockFor', arg: ms })
  }
  async pauseClockAt(time: ClockTime): Promise<void> {
    this.clockCalls.push({ method: 'pauseClockAt', arg: time })
  }
  async resumeClock(): Promise<void> {
    this.clockCalls.push({ method: 'resumeClock' })
  }

  /** Cookies the fake returns from `getCookies`/`storageSnapshot`, and the localStorage snapshot. */
  storageCookies: StorageCookie[] = []
  storageOrigins: StorageSnapshot['origins'] = []
  /** Recorded storage-seam calls, for asserting the plugin's relay + cookie redaction. */
  readonly setCookieCalls: StorageCookie[] = []
  readonly clearCookieCalls: Array<CookieFilter | undefined> = []
  readonly getCookieCalls: Array<CookieFilter | undefined> = []

  async getCookies(filter?: CookieFilter): Promise<readonly StorageCookie[]> {
    this.getCookieCalls.push(filter)
    const all = this.storageCookies
    return filter?.name !== undefined ? all.filter((c) => c.name === filter.name) : all
  }
  async setCookie(cookie: StorageCookie): Promise<void> {
    this.setCookieCalls.push(cookie)
    this.storageCookies.push(cookie)
  }
  async clearCookies(filter?: CookieFilter): Promise<void> {
    this.clearCookieCalls.push(filter)
    if (filter?.name !== undefined) {
      this.storageCookies = this.storageCookies.filter((c) => c.name !== filter.name)
    } else if (filter === undefined) {
      this.storageCookies = []
    }
  }
  async storageSnapshot(): Promise<StorageSnapshot> {
    return { cookies: this.storageCookies, origins: this.storageOrigins }
  }

  /** In-memory Web Storage areas the fake `webStorage` reads and writes. */
  readonly webStorageAreas = {
    local: new Map<string, string>(),
    session: new Map<string, string>(),
  }
  /** Origin reported by `webStorage`. */
  webStorageOrigin = 'https://app.example.com'
  /** When set, `webStorage` rejects with this error (to exercise access failures). */
  webStorageError: Error | undefined = undefined
  /** Recorded `webStorage` requests, in order. */
  readonly webStorageCalls: WebStorageRequest[] = []

  async webStorage(request: WebStorageRequest): Promise<WebStorageResponse> {
    this.webStorageCalls.push(request)
    if (this.webStorageError !== undefined) throw this.webStorageError
    const store = this.webStorageAreas[request.area]
    const origin = this.webStorageOrigin
    switch (request.op) {
      case 'items':
        return { origin, entries: [...store.entries()] }
      case 'set':
        store.set(request.key ?? '', request.value ?? '')
        return { origin }
      case 'remove':
        store.delete(request.key ?? '')
        return { origin }
      case 'clear':
        store.clear()
        return { origin }
    }
  }

  /** The application menu the fake returns from `getApplicationMenu` (null by default). */
  applicationMenu: NativeMenu | null = null
  async getApplicationMenu(): Promise<NativeMenu | null> {
    return this.applicationMenu
  }

  /** The result `invokeApplicationMenuItem` returns, and the paths it was called with. */
  invokeResult: MenuInvokeResult = { invoked: true, label: 'fake' }
  readonly invokeCalls: Array<readonly string[]> = []
  async invokeApplicationMenuItem(path: readonly string[]): Promise<MenuInvokeResult> {
    this.invokeCalls.push(path)
    return this.invokeResult
  }

  /** Notifications the fake returns, the arm/stop record, and the filters seen — for the capture relay. */
  notifications: NativeNotification[] = []
  readonly notificationStartCalls: Array<NotificationCaptureFilter | undefined> = []
  notificationStopCalls = 0
  async startNotificationCapture(filter?: NotificationCaptureFilter): Promise<void> {
    this.notificationStartCalls.push(filter)
  }
  async capturedNotifications(): Promise<readonly NativeNotification[]> {
    return this.notifications
  }
  async stopNotificationCapture(): Promise<void> {
    this.notificationStopCalls += 1
  }

  /** Dialogs that reached the fake OS (calls the file-dialog hook let through), in order. */
  readonly osFileDialogs: string[] = []

  /**
   * The app's `dialog` module: tests call it as the app would. Arming runs the transport's own hook,
   * arm and state bodies against it, so answers come from the same code as on the launch transport.
   */
  readonly electronDialog: Record<string, (...args: unknown[]) => unknown> = {
    showOpenDialog: async () => {
      this.osFileDialogs.push('showOpenDialog')
      return { canceled: true, filePaths: [] }
    },
    showOpenDialogSync: () => {
      this.osFileDialogs.push('showOpenDialogSync')
      return undefined
    },
    showSaveDialog: async () => {
      this.osFileDialogs.push('showSaveDialog')
      return { canceled: true, filePath: '' }
    },
    showSaveDialogSync: () => {
      this.osFileDialogs.push('showSaveDialogSync')
      return ''
    },
  }

  readonly #dialogHost: Record<string, unknown> = {}

  #runDialogBody<T>(body: string, arg: unknown): T {
    // A fixed, in-repo body (the same string the launch transport runs in main); no outside input.
    // oxlint-disable-next-line typescript/no-implied-eval
    const run = new Function('electron', 'host', 'arg', body) as (
      electron: unknown,
      host: unknown,
      arg: unknown,
    ) => T
    return run({ dialog: this.electronDialog }, this.#dialogHost, arg)
  }

  async armFileDialogs(
    responses: readonly FileDialogResponse[],
    opts: { readonly append?: boolean } = {},
  ): Promise<FileDialogArmResult> {
    const result = this.#runDialogBody<FileDialogArmResult | null>(ARM_FILE_DIALOGS_BODY, {
      responses,
      append: opts.append === true,
    })
    if (result === null) throw new Error('fake dialog module could not be hooked')
    return result
  }

  async fileDialogEvents(): Promise<FileDialogState> {
    return this.#runDialogBody<FileDialogState>(FILE_DIALOG_STATE_BODY, { disarm: false })
  }

  async disarmFileDialogs(): Promise<FileDialogState> {
    return this.#runDialogBody<FileDialogState>(FILE_DIALOG_STATE_BODY, { disarm: true })
  }

  /** Trays the fake returns from `getTrays`; `null` models a session not launched with instrumentNative. */
  trays: NativeTray[] | null = null
  async getTrays(): Promise<readonly NativeTray[] | null> {
    return this.trays
  }

  /** The result `invokeTrayEvent` returns (`null` = not instrumented), and the (id, event) pairs seen. */
  trayInvokeResult: TrayInvokeResult | null = {
    emitted: true,
    id: 0,
    event: 'click',
    tray: { id: 0, hasImage: false },
  }
  readonly trayInvokeCalls: Array<readonly [number, TrayEventName]> = []
  async invokeTrayEvent(id: number, event: TrayEventName): Promise<TrayInvokeResult | null> {
    this.trayInvokeCalls.push([id, event])
    return this.trayInvokeResult
  }

  /** Recorded screenshot calls, for asserting window targeting / clip / format. */
  readonly screenshotCalls: { readonly target: WindowRef; readonly opts?: ScreenshotOptions }[] = []
  readonly #screenshotResult: Buffer
  readonly #hangScreencastStop: boolean
  readonly #screencastError: Error | undefined
  readonly screencastCalls: { readonly target: WindowRef; readonly opts: ScreencastOptions }[] = []
  readonly #screencasts = new Map<
    string,
    { readonly listener: ScreencastListener; stopped: boolean }
  >()
  screencastStopCount = 0

  /** Throw the configured interaction error, if any, before recording a call. */
  #failIfConfigured(): void {
    if (this.#interactionError !== undefined) throw this.#interactionError
  }

  async evaluate<T = unknown>(
    target: 'main' | 'renderer',
    body: string,
    arg?: unknown,
    opts?: EvaluateOptions,
  ): Promise<T> {
    assertRendererPin('fake', target, opts?.expectedSurfaceId)
    if (target === 'renderer' && opts?.expectedSurfaceId !== undefined) {
      assertExpectedSurface('fake', opts.expectedSurfaceId, (await this.activeSurface()).id)
    }
    return (await this.#evaluate(target, body, arg, opts)) as T
  }

  /** Recorded reload calls, for asserting window targeting and cache bypass. */
  readonly reloadCalls: { readonly target: WindowRef; readonly opts?: ReloadOptions }[] = []

  async reload(target: WindowRef, opts?: ReloadOptions): Promise<void> {
    this.reloadCalls.push({ target, ...(opts !== undefined ? { opts } : {}) })
  }

  /** Recorded navigate calls, for asserting window targeting and action/URL resolution. */
  readonly navigateCalls: { readonly target: WindowRef; readonly request: NavigateRequest }[] = []
  /** Configurable outcome returned by {@link FakeSession.navigate}. Defaults to `{ navigated: true }`. */
  navigateResult:
    | NavigateResult
    | ((request: NavigateRequest, target: WindowRef) => NavigateResult | Promise<NavigateResult>) =
    {
      navigated: true,
    }

  async navigate(target: WindowRef, request: NavigateRequest): Promise<NavigateResult> {
    this.navigateCalls.push({ target, request })
    return typeof this.navigateResult === 'function'
      ? await this.navigateResult(request, target)
      : this.navigateResult
  }

  /** Native window the fake resizes: outer size, frame around the content, and limits. */
  windowFrame: {
    outer: WindowSize
    frame: WindowSize
    minimum: WindowSize | null
    maximum: WindowSize | null
  } = {
    outer: { width: 800, height: 600 },
    frame: { width: 0, height: 28 },
    minimum: null,
    maximum: null,
  }

  /** Recorded setWindowSize calls. */
  readonly setWindowSizeCalls: {
    readonly target: WindowRef
    readonly request: WindowSizeRequest
  }[] = []

  async setWindowSize(target: WindowRef, request: WindowSizeRequest): Promise<WindowSizeResult> {
    this.setWindowSizeCalls.push({ target, request })
    const { frame, minimum, maximum } = this.windowFrame
    const clamp = (value: number, min = 0, max = 0) =>
      Math.min(Math.max(value, min), max > 0 ? max : Infinity)
    const outer = {
      width: clamp(
        request.width + (request.content === true ? frame.width : 0),
        minimum?.width,
        maximum?.width,
      ),
      height: clamp(
        request.height + (request.content === true ? frame.height : 0),
        minimum?.height,
        maximum?.height,
      ),
    }
    this.windowFrame = { ...this.windowFrame, outer }
    return {
      outer,
      content: { width: outer.width - frame.width, height: outer.height - frame.height },
      minimum,
      maximum,
      method: 'browser_window',
    }
  }

  async screenshot(target: WindowRef, opts?: ScreenshotOptions): Promise<Buffer> {
    this.screenshotCalls.push({ target, ...(opts !== undefined ? { opts } : {}) })
    return this.#screenshotResult
  }

  async startScreencast(
    target: WindowRef,
    opts: ScreencastOptions,
    listener: ScreencastListener,
  ): Promise<ScreencastHandle> {
    if (this.#screencastError !== undefined) throw this.#screencastError
    this.screencastCalls.push({ target, opts })
    const windowId = this.#resolveWindowId(target)
    const entry = { listener, stopped: false }
    this.#screencasts.set(windowId, entry)
    return {
      stop: async () => {
        if (entry.stopped) return
        entry.stopped = true
        this.screencastStopCount += 1
        if (this.#screencasts.get(windowId) === entry) this.#screencasts.delete(windowId)
        if (this.#hangScreencastStop) {
          await new Promise<void>(() => {})
        }
      },
    }
  }

  /** Push a synthetic screencast frame into an active fake screencast (default: only/first active). */
  async emitScreencastFrame(frame: ScreencastFrame, windowId?: string): Promise<void> {
    const entry =
      windowId !== undefined
        ? this.#screencasts.get(windowId)
        : this.#screencasts.values().next().value
    if (entry === undefined || entry.stopped) return
    await entry.listener.onFrame(frame)
  }

  /** End an active fake screencast from the transport side (e.g. window_closed / disconnected). */
  endScreencast(reason: ScreencastEndReason, windowId?: string): void {
    const key = windowId ?? this.#screencasts.keys().next().value
    if (key === undefined) return
    const entry = this.#screencasts.get(key)
    if (entry === undefined || entry.stopped) return
    entry.stopped = true
    this.#screencasts.delete(key)
    entry.listener.onEnded?.(reason)
  }

  #resolveWindowId(target: WindowRef): string {
    if (target.kind === 'id') return target.id
    if (target.kind === 'index') return this.#windows[target.index]?.id ?? `win-${target.index}`
    const match = this.#windows.find((w) =>
      typeof target.pattern === 'string'
        ? w.title === target.pattern
        : target.pattern.test(w.title),
    )
    return match?.id ?? this.#windows[0]?.id ?? 'win-0'
  }

  async windowsList(): Promise<readonly WindowDescriptor[]> {
    if (this.#windowsError !== undefined) throw this.#windowsError
    const fallback = this.#windows[0]?.id
    if (!this.#windows.some((window) => window.id === this.#activeWindowId)) {
      this.#activeWindowId = fallback
    }
    return this.#windows.map((window) => ({
      ...window,
      focused: window.id === this.#activeWindowId,
    }))
  }

  /** Window selectors the fake was asked to activate, for lifecycle assertions. */
  readonly activateWindowCalls: WindowRef[] = []

  async activateWindow(target: WindowRef): Promise<WindowDescriptor> {
    this.activateWindowCalls.push(target)
    const windows = await this.windowsList()
    const selected =
      target.kind === 'id'
        ? windows.find((window) => window.id === target.id)
        : target.kind === 'index'
          ? windows[target.index]
          : windows.find((window) =>
              target.pattern instanceof RegExp
                ? target.pattern.test(window.title)
                : window.title === target.pattern,
            )
    if (selected === undefined) throw new Error(`No fake window matches ${JSON.stringify(target)}`)
    this.#activeWindowId = selected.id
    const root = this.#surfaces.find((surface) => surface.kind === 'window')
    if (root !== undefined) this.#activeSurfaceId = root.id
    return { ...selected, focused: true }
  }

  async surfacesList(): Promise<readonly SurfaceDescriptor[]> {
    return this.#surfaces.map((surface) => ({
      ...surface,
      active: surface.id === this.#activeSurfaceId,
    }))
  }

  async activeSurface(): Promise<SurfaceDescriptor> {
    const surface = this.#surfaces.find((candidate) => candidate.id === this.#activeSurfaceId)
    if (surface === undefined) throw new Error('No fake surface is active')
    return { ...surface, active: true }
  }

  /** Surface ids the fake was asked to activate, for lifecycle assertions. */
  readonly activateSurfaceCalls: string[] = []

  async activateSurface(surfaceId: string): Promise<SurfaceDescriptor> {
    this.activateSurfaceCalls.push(surfaceId)
    const surface = this.#surfaces.find((candidate) => candidate.id === surfaceId)
    if (surface === undefined) {
      throw new StagewrightError('SURFACE_NOT_FOUND', `No fake surface matches ${surfaceId}`, {
        surfaceId,
      })
    }
    if (
      !surface.capabilities.snapshot ||
      !surface.capabilities.interaction ||
      !surface.capabilities.rendererEval
    ) {
      throw new StagewrightError(
        'SURFACE_UNSUPPORTED',
        `Fake surface ${surfaceId} is not driveable`,
        {
          surfaceId,
        },
      )
    }
    this.#activeSurfaceId = surfaceId
    return { ...surface, active: true }
  }

  /** Recorded interaction calls, in order, for assertions in interaction-tool tests. */
  readonly interactions: { readonly method: string; readonly args: readonly unknown[] }[] = []

  async click(selector: string, opts?: ClickOptions): Promise<void> {
    this.#failIfConfigured()
    this.interactions.push({ method: 'click', args: [selector, opts] })
  }

  async fill(selector: string, value: string, opts?: InteractionOptions): Promise<void> {
    this.#failIfConfigured()
    this.interactions.push({ method: 'fill', args: [selector, value, opts] })
  }

  async hover(selector: string, opts?: InteractionOptions): Promise<void> {
    this.#failIfConfigured()
    this.interactions.push({ method: 'hover', args: [selector, opts] })
  }

  async press(key: string, opts?: PressOptions): Promise<void> {
    this.#failIfConfigured()
    this.interactions.push({ method: 'press', args: [key, opts] })
  }

  async typeText(text: string, opts?: PressOptions): Promise<void> {
    this.#failIfConfigured()
    this.interactions.push({ method: 'typeText', args: [text, opts] })
  }

  async selectOption(
    selector: string,
    values: readonly string[],
    opts?: InteractionOptions,
  ): Promise<readonly string[]> {
    this.#failIfConfigured()
    this.interactions.push({ method: 'selectOption', args: [selector, values, opts] })
    return values
  }

  async setChecked(selector: string, checked: boolean, opts?: InteractionOptions): Promise<void> {
    this.#failIfConfigured()
    this.interactions.push({ method: 'setChecked', args: [selector, checked, opts] })
  }

  async setInputFiles(
    selector: string,
    paths: readonly string[],
    opts?: InteractionOptions,
  ): Promise<void> {
    this.#failIfConfigured()
    this.interactions.push({ method: 'setInputFiles', args: [selector, paths, opts] })
  }

  async dragTo(source: string, target: string, opts?: InteractionOptions): Promise<void> {
    this.#failIfConfigured()
    this.interactions.push({ method: 'dragTo', args: [source, target, opts] })
  }

  async scroll(opts?: ScrollOptions): Promise<void> {
    this.#failIfConfigured()
    this.interactions.push({ method: 'scroll', args: [opts] })
  }

  detachCount = 0

  async detach(): Promise<void> {
    if (this.#detachError !== undefined) throw this.#detachError
    this.detachCount += 1
  }

  async dispose(): Promise<void> {
    this.disposeCount += 1
  }
}

export interface FakeTransportOptions {
  readonly id?: TransportId
  readonly capabilities?: TransportCapabilities
  readonly session?: FakeSession
  /** When set, `launch` rejects with this error (to exercise launch-error diagnosis). */
  readonly launchError?: Error
}

/** In-memory {@link ITransport}. Tracks stop/forceKill calls and disposes its session. */
export class FakeTransport implements ITransport {
  readonly id: TransportId
  readonly capabilities: TransportCapabilities
  readonly session: FakeSession

  stopCount = 0
  forceKillCount = 0
  launchCount = 0
  attachCount = 0
  injectCount = 0

  readonly #launchError?: Error

  constructor(opts: FakeTransportOptions = {}) {
    this.id = opts.id ?? 'playwright-electron'
    this.capabilities = opts.capabilities ?? fullCapabilities()
    this.session = opts.session ?? new FakeSession({ transport: this.id })
    if (opts.launchError !== undefined) this.#launchError = opts.launchError
  }

  async launch(_opts?: LaunchOptions): Promise<TransportSession> {
    this.launchCount += 1
    if (this.#launchError !== undefined) throw this.#launchError
    return this.session
  }

  async attach(): Promise<TransportSession> {
    this.attachCount += 1
    return this.session
  }

  async inject(): Promise<TransportSession> {
    this.injectCount += 1
    return this.session
  }

  async stop(session: TransportSession, _opts?: StopOptions): Promise<StopResult> {
    this.stopCount += 1
    await session.dispose()
    return { escalated: false }
  }

  async forceKill(session: TransportSession): Promise<void> {
    this.forceKillCount += 1
    await session.dispose()
  }
}
