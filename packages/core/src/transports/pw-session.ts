/**
 * Live Playwright `_electron` session implementation (windows, surfaces, interaction,
 * clock, storage, network capture/stubbing, dialogs, and teardown).
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import { StagewrightError } from '../errors/registry.js'
import {
  BEFORE_UNLOAD_CONSUME_BODY,
  BEFORE_UNLOAD_SYNC_BODY,
  type BeforeUnloadConsumeArg,
  type BeforeUnloadConsumeResult,
  type BeforeUnloadSyncArg,
} from './beforeunload-hook.js'
import { copyDialogPolicy, resolveDialogResponse } from './dialog-policy.js'
import { runDomStorage } from './dom-storage.js'
import { ARM_FILE_DIALOGS_BODY, FILE_DIALOG_STATE_BODY } from './native-instrumentation.js'
import { assertSafeNavigationUrl } from './navigation.js'
import {
  bodyCapturePlan,
  copyNetworkFilter,
  copyNetworkStub,
  matchesNetworkFilter,
} from './network-filter.js'
import type {
  EvalPayload,
  PWCdpSession,
  PWConsoleMessage,
  PWDialog,
  PWElectronApp,
  PWFrame,
  PWPage,
  PWRequest,
  PWRoute,
} from './playwright-electron-api.js'
import {
  EDITABLE_SIGNATURE_BODY,
  TYPE_EFFECT_SETTLE_MS,
  buildScrollIntoViewBody,
  hasRealTimers,
  runWithRealTimers,
} from './playwright-electron-bodies.js'
import { isPageClockHeld } from './page-clock.js'
import { killProcessTree, type KillProcessTree } from './process-tree.js'
import {
  POST_KILL_SETTLE_MS,
  ROOT_SURFACE_METADATA_BODY,
  STOP_GRACEFUL_BUDGET_MS,
  SURFACE_CAPABILITIES,
  TRANSPORT_ID,
  closeWithinBudget,
  delay,
  killProcess,
  onGlobalThis,
  pwCookieToStorage,
  removeShimDir,
  requestBodyFields,
  responseBodyFields,
  safeDurationMs,
  storageCookieToPw,
  timedOut,
  toActionOptions,
  toClickOptions,
  toTimeoutOptions,
  type ActiveStub,
  type KnownSurface,
  type RendererCapability,
  type RendererTarget,
  type RootSurfaceMetadata,
} from './pw-helpers.js'
import { escapeRegex } from './pw-launch.js'
import {
  invokeApplicationMenu,
  invokeNativeTrayEvent,
  readApplicationMenu,
  readCapturedNotifications,
  readNativeTrays,
  startNativeNotificationCapture,
  stopNativeNotificationCapture,
} from './pw-native-ui.js'
import { assertExpectedSurface, assertRendererPin } from './surface-guard.js'
import { originRelation } from './surface-origin.js'
import { RESIZE_BY_TARGET_BODY } from './window-size.js'
import type {
  EvaluateOptions,
  ClickOptions,
  ClockInstallOptions,
  ClockTime,
  ConsoleEntry,
  ConsoleLogsResult,
  ConsoleStream,
  CookieFilter,
  DialogEvent,
  DialogEventsOptions,
  DialogEventsResult,
  DialogPolicy,
  FileDialogArmResult,
  FileDialogResponse,
  FileDialogState,
  InteractionOptions,
  IpcChannel,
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
  ScreenshotOptions,
  ScrollOptions,
  StopOptions,
  StopResult,
  StorageCookie,
  StorageSnapshot,
  SurfaceDescriptor,
  TransportId,
  TransportSession,
  TrayEventName,
  TrayInvokeResult,
  TypeOutcome,
  WebStorageRequest,
  WebStorageResponse,
  WindowDescriptor,
  WindowRef,
  WindowSizeRequest,
  WindowSizeResult,
} from './types.js'

export class PlaywrightSession implements TransportSession {
  public readonly id: string
  public readonly transport: TransportId = TRANSPORT_ID
  public readonly ownsProcess = true
  public readonly ipc: IpcChannel = { transport: TRANSPORT_ID }
  public readonly console: ConsoleStream = { transport: TRANSPORT_ID }

  private app: PWElectronApp | null
  private disposed = false
  /** Set when the launched process exits on its own; the session cannot recover from that. */
  private exited = false
  private readonly windowIds = new WeakMap<PWPage, string>()
  private nextWindowId = 0
  /** Opaque ids for page roots and frames; never derived from mutable renderer metadata. */
  private readonly surfaceIds = new WeakMap<object, string>()
  private readonly surfaces = new Map<string, KnownSurface>()
  private nextSurfaceId = 0
  private activeSurfaceId: string | undefined
  /** Session-selected renderer target; undefined means the first live page. */
  private activeWindowId: string | undefined
  /** Serializes switches so two agents cannot interleave their target updates. */
  private windowSwitch = Promise.resolve()
  /** True when this session was launched with `instrumentNative` (the tray hook is in place). */
  private readonly instrumented: boolean
  /** Temp dir holding the launch shim, removed on dispose; undefined when not instrumented. */
  private readonly shimDir: string | undefined
  readonly launchSwitches?: readonly string[]

  /** Max console entries retained; older ones are dropped and counted in `#consoleOverflow`. */
  static readonly #CONSOLE_CAP = 1000
  private readonly consoleBuffer: ConsoleEntry[] = []
  private consoleOverflow = 0

  /** Max dialog events retained; older ones are dropped and counted in `dialogOverflow`. */
  static readonly #DIALOG_CAP = 200
  private readonly dialogBuffer: DialogEvent[] = []
  private dialogOverflow = 0
  /**
   * Active dialog auto-response policy. Defaults to `dismiss` so that — the moment
   * a `dialog` listener is attached (which stops Playwright's own auto-dismiss) —
   * every dialog is still resolved and the renderer never hangs, even before the
   * agent arms anything.
   */
  private dialogPolicy: DialogPolicy = { action: 'dismiss' }
  /** Monotonic generation guarding main-process `will-prevent-unload` policy syncs. */
  private dialogPolicyGeneration = 0
  /** In-flight dialog handlers awaited briefly by `dialogEvents()` before reading the buffer. */
  private readonly pendingDialogs = new Set<Promise<void>>()
  /** Opportunistic cache of each page's CDP targetId for strict `webContents.id` event matching. */
  private readonly pageTargetIds = new WeakMap<PWPage, string>()
  private readonly pageTargetIdLoads = new WeakMap<PWPage, Promise<string | undefined>>()

  /** Pages that already have console/dialog/network listeners, so re-attach is a no-op. */
  private readonly capturedPages = new WeakSet<PWPage>()

  /** Max network events retained; older ones are dropped and counted in `networkOverflow`. */
  static readonly #NETWORK_CAP = 1000
  private readonly networkBuffer: NetworkEvent[] = []
  private networkOverflow = 0
  /**
   * The active capture filter, or `null` when not capturing. Network listeners attach alongside the
   * console/dialog ones (so current and future windows are covered with no extra bookkeeping) but
   * stay inert until armed — they record only while this is non-null, so `stopNetworkCapture` is just
   * nulling it, with no fragile per-page listener detach.
   */
  private networkFilter: NetworkCaptureFilter | null = null

  /**
   * Active network stubs (first registered match wins) and the pages a catch-all interceptor is
   * attached to. The route is attached lazily on the first stub and removed when the last is cleared,
   * so non-stubbed traffic is never intercepted once stubbing is off. `routeHandler` is a single stable
   * reference so `page.route` / `page.unroute` pair up.
   */
  private networkStubs: ActiveStub[] = []
  private readonly stubbedPages = new Set<PWPage>()
  private readonly routeHandler = (route: PWRoute): Promise<void> => this.handleRoute(route)

  /** Window-recovery budget — how long `activePage` waits for a window to (re)appear. */
  private readonly windowRecoveryBudgetMs: number

  constructor(
    app: PWElectronApp,
    initialPage?: PWPage,
    windowRecoveryBudgetMs?: number,
    instrumentation?: {
      readonly instrumented: boolean
      readonly shimDir?: string
      readonly launchSwitches?: readonly string[]
    },
    private readonly killTree: KillProcessTree = killProcessTree,
  ) {
    this.id = `pw-${randomUUID()}`
    this.app = app
    this.instrumented = instrumentation?.instrumented ?? false
    this.shimDir = instrumentation?.shimDir
    if (instrumentation?.launchSwitches !== undefined) {
      this.launchSwitches = instrumentation.launchSwitches
    }
    this.windowRecoveryBudgetMs =
      windowRecoveryBudgetMs ?? PlaywrightSession.#WINDOW_RECOVERY_BUDGET_MS
    // Best-effort console + dialog capture across EVERY window: the launch-time
    // window(s) and any window the app opens later (the `window` event). A failure
    // to attach is non-fatal — the buffers simply stay empty. When the caller
    // already resolved the first window (launch does), reuse it so we make no
    // extra firstWindow() call.
    if (initialPage !== undefined) {
      this.activeWindowId = this.idForWindow(initialPage)
      this.activeSurfaceId = this.idForSurface(initialPage)
      this.attachCaptureTo(initialPage)
    }
    try {
      for (const page of app.windows()) this.attachCaptureTo(page)
      app.on?.('window', (page) => this.attachCaptureTo(page))
      app.on?.('close', () => {
        this.exited = true
      })
      void this.syncBeforeUnloadHook(app, this.dialogPolicy, 0)
    } catch {
      // Event capture is best-effort; a dead app handle is not an error here.
    }
  }

  private trackDialog(promise: Promise<void>): void {
    const tracked = promise
      .catch(() => {})
      .finally(() => {
        this.pendingDialogs.delete(tracked)
      })
    this.pendingDialogs.add(tracked)
  }

  private async settlePendingDialogs(maxWaitMs = 200): Promise<void> {
    if (this.pendingDialogs.size === 0) return
    await timedOut(Promise.allSettled([...this.pendingDialogs]), maxWaitMs)
  }

  private cachePageTargetId(page: PWPage): Promise<string | undefined> {
    const existing = this.pageTargetIds.get(page)
    if (existing !== undefined) return Promise.resolve(existing)
    const inflight = this.pageTargetIdLoads.get(page)
    if (inflight !== undefined) return inflight
    const load = (async (): Promise<string | undefined> => {
      let cdp: PWCdpSession | undefined
      try {
        const context = page.context()
        if (context.newCDPSession === undefined) return undefined
        cdp = await context.newCDPSession(page)
        const info = await cdp.send<{ readonly targetInfo?: { readonly targetId?: unknown } }>(
          'Target.getTargetInfo',
        )
        const targetId = info.targetInfo?.targetId
        if (typeof targetId === 'string' && targetId !== '') {
          this.pageTargetIds.set(page, targetId)
          return targetId
        }
      } catch {
        // Best-effort; fake or closed pages may not expose CDP target info.
      } finally {
        if (cdp !== undefined) await cdp.detach().catch(() => undefined)
        this.pageTargetIdLoads.delete(page)
      }
      return undefined
    })()
    this.pageTargetIdLoads.set(page, load)
    return load
  }

  private evalMainBody<T = unknown>(app: PWElectronApp, body: string, arg?: unknown): Promise<T> {
    const payload: EvalPayload = arg === undefined ? { body } : { body, arg }
    return app.evaluate<T>(
      (electronApp, input) =>
        // oxlint-disable-next-line typescript/no-implied-eval
        Function(
          'electronApp',
          'arg',
          `"use strict"; return (async () => {\n${input.body}\n})()`,
        )(electronApp, input.arg),
      payload,
    )
  }

  private async syncBeforeUnloadHook(
    app: PWElectronApp | null,
    policy: DialogPolicy,
    generation: number,
    timeoutMs = 500,
  ): Promise<void> {
    if (app === null || this.exited || timeoutMs <= 0) return
    const action = resolveDialogResponse(policy, 'beforeunload').action
    const oneShot = policy.oneShot === true && action === 'accept'
    const arg: BeforeUnloadSyncArg = { action, oneShot, generation }
    await timedOut(
      this.evalMainBody(app, onGlobalThis(BEFORE_UNLOAD_SYNC_BODY), arg).catch(() => undefined),
      timeoutMs,
    )
  }

  private async consumeBeforeUnloadOutcome(
    page: PWPage,
    pageUrl: string | undefined,
    receivedAt: number,
  ): Promise<BeforeUnloadConsumeResult | null> {
    const app = this.app
    if (app === null || this.exited) return null
    let result: BeforeUnloadConsumeResult | null = null
    await timedOut(
      (async () => {
        const targetId = this.pageTargetIds.get(page) ?? (await this.cachePageTargetId(page))
        const arg: BeforeUnloadConsumeArg = {
          ...(targetId !== undefined ? { targetId } : {}),
          ...(pageUrl !== undefined ? { url: pageUrl } : {}),
          minAt: receivedAt - 5_000,
        }
        const res = await this.evalMainBody<BeforeUnloadConsumeResult | null>(
          app,
          onGlobalThis(BEFORE_UNLOAD_CONSUME_BODY),
          arg,
        )
        if (res !== null && typeof res === 'object' && typeof res.allowed === 'boolean') {
          result = res
        }
      })().catch(() => undefined),
      200,
    )
    return result
  }

  /** Attach console + dialog + network listeners to `page` exactly once (later windows included). */
  private attachCaptureTo(page: PWPage): void {
    if (this.capturedPages.has(page)) return
    this.capturedPages.add(page)
    const windowId = this.idForWindow(page)
    void this.cachePageTargetId(page)
    try {
      page.on('console', (message) => this.pushConsole(message, windowId))
      page.on('dialog', (dialog) => {
        // `handleDialog` is fire-and-forget; track it so `dialogEvents()` can settle in-flight
        // handlers and swallow rejections so one malformed dialog never terminates the server.
        this.trackDialog(this.handleDialog(page, dialog, windowId))
      })
      // Network listeners attach unconditionally but are inert until capture is armed (they early-out
      // on a null filter). `requestfinished` reads the response (async); `requestfailed` is sync.
      page.on('requestfinished', (request) => {
        void this.recordRequestFinished(request, windowId).catch(() => {})
      })
      page.on('requestfailed', (request) => this.recordRequestFailed(request, windowId))
    } catch {
      // A page that refuses listeners (already closed) is skipped, not fatal.
    }
    // A window opened while stubbing is active needs the interceptor too (best-effort, async).
    if (this.networkStubs.length > 0) void this.attachStubRouteTo(page).catch(() => {})
  }

  /** Resolve a native JS dialog per the active policy and record what happened. */
  private async handleDialog(page: PWPage, dialog: PWDialog, windowId: string): Promise<void> {
    const receivedAt = Date.now()
    let pageUrl: string | undefined
    try {
      pageUrl = page.url()
    } catch {
      pageUrl = undefined
    }
    // Read the dialog's fields BEFORE responding — accept()/dismiss() can invalidate
    // the handle. A getter on a malformed/raced handle can itself throw; if it does,
    // we must STILL dismiss the dialog (below), or the renderer stays blocked on the
    // modal forever — Playwright disables its own auto-dismiss once a `dialog` listener
    // is attached.
    let fields: { type: string; message: string; defaultValue: string } | undefined
    try {
      fields = {
        type: dialog.type(),
        message: dialog.message(),
        defaultValue: dialog.defaultValue(),
      }
    } catch {
      fields = undefined
    }

    const policy = this.dialogPolicy
    // With no readable type, resolve the response as a safe dismiss.
    const { action, promptText } = resolveDialogResponse(policy, fields?.type ?? 'beforeunload')

    // A one-shot policy reverts to the safe default after a single dialog, so a
    // lingering `accept` cannot silently confirm a later, unexpected dialog. Only a
    // real (readable) dialog consumes the one-shot grant.
    if (policy.oneShot === true && fields !== undefined) {
      const revertedPolicy: DialogPolicy = { action: 'dismiss' }
      this.dialogPolicy = revertedPolicy
      this.dialogPolicyGeneration += 1
      const revertedGeneration = this.dialogPolicyGeneration
      if (resolveDialogResponse(policy, 'beforeunload').action === 'accept') {
        // Revert main at the new generation so a synchronous reload cannot hit stale accept and an
        // in-flight oneShot accept sync at the prior generation cannot overwrite main later.
        await this.syncBeforeUnloadHook(this.app, revertedPolicy, revertedGeneration, 200)
      }
    }

    let failed = false
    let caughtError: unknown
    try {
      // A dialog we could not read is always dismissed (never accepted), regardless of policy.
      if (action === 'accept' && fields !== undefined) {
        await dialog.accept(promptText)
      } else {
        await dialog.dismiss()
      }
    } catch (err) {
      failed = true
      caughtError = err
    }

    // Only record a dialog whose fields we actually read — a malformed handle yields
    // no trustworthy type/message, so recording a fabricated entry would mislead a
    // post-mortem. It was still dismissed above, so the renderer is unblocked.
    if (fields === undefined) return

    if (!failed) {
      this.pushDialog({
        type: fields.type,
        message: fields.message,
        action,
        ...(fields.defaultValue !== '' ? { defaultValue: fields.defaultValue } : {}),
        ...(promptText !== undefined ? { promptText } : {}),
        timestamp: Date.now(),
        windowId,
      })
      return
    }

    const errText = caughtError instanceof Error ? caughtError.message : String(caughtError)
    if (fields.type === 'beforeunload') {
      const outcome = await this.consumeBeforeUnloadOutcome(page, pageUrl, receivedAt)
      if (outcome !== null) {
        if (outcome.allowed) {
          this.pushDialog({
            type: fields.type,
            message: fields.message,
            action: 'accept',
            ...(action !== 'accept' ? { requestedAction: action } : {}),
            ...(fields.defaultValue !== '' ? { defaultValue: fields.defaultValue } : {}),
            timestamp: Date.now(),
            windowId,
          })
          return
        }
        if (action === 'dismiss') {
          this.pushDialog({
            type: fields.type,
            message: fields.message,
            action: 'dismiss',
            ...(fields.defaultValue !== '' ? { defaultValue: fields.defaultValue } : {}),
            timestamp: Date.now(),
            windowId,
          })
          return
        }
        this.pushDialog({
          type: fields.type,
          message: fields.message,
          action: 'failed',
          requestedAction: action,
          error: 'Electron blocked beforeunload before the accept policy took effect.',
          ...(fields.defaultValue !== '' ? { defaultValue: fields.defaultValue } : {}),
          timestamp: Date.now(),
          windowId,
        })
        return
      }
    }

    this.pushDialog({
      type: fields.type,
      message: fields.message,
      action: 'failed',
      requestedAction: action,
      error: errText,
      ...(fields.defaultValue !== '' ? { defaultValue: fields.defaultValue } : {}),
      timestamp: Date.now(),
      windowId,
    })
  }

  /** Append a captured dialog event, dropping the oldest when the buffer is full. */
  private pushDialog(entry: DialogEvent): void {
    this.dialogBuffer.push(entry)
    if (this.dialogBuffer.length > PlaywrightSession.#DIALOG_CAP) {
      this.dialogBuffer.shift()
      this.dialogOverflow += 1
    }
  }

  /** Append a captured console message, dropping the oldest when the buffer is full. */
  private pushConsole(message: PWConsoleMessage, windowId: string): void {
    const loc = message.location()
    const entry: ConsoleEntry = {
      type: message.type(),
      text: message.text(),
      timestamp: Date.now(),
      windowId,
      ...(loc.url !== undefined || loc.lineNumber !== undefined
        ? {
            location: {
              ...(loc.url !== undefined ? { url: loc.url } : {}),
              ...(loc.lineNumber !== undefined ? { line: loc.lineNumber } : {}),
              ...(loc.columnNumber !== undefined ? { column: loc.columnNumber } : {}),
            },
          }
        : {}),
    }
    this.consoleBuffer.push(entry)
    if (this.consoleBuffer.length > PlaywrightSession.#CONSOLE_CAP) {
      this.consoleBuffer.shift()
      this.consoleOverflow += 1
    }
  }

  async consoleLogs(): Promise<ConsoleLogsResult> {
    this.requireNotDisposed()
    return { entries: [...this.consoleBuffer], overflowed: this.consoleOverflow }
  }

  async setDialogPolicy(policy: DialogPolicy): Promise<void> {
    const app = this.requireRunning()
    const next = copyDialogPolicy(policy)
    this.dialogPolicy = next
    this.dialogPolicyGeneration += 1
    await this.syncBeforeUnloadHook(app, next, this.dialogPolicyGeneration)
  }

  async dialogEvents(opts: DialogEventsOptions = {}): Promise<DialogEventsResult> {
    this.requireNotDisposed()
    await this.settlePendingDialogs()
    // Snapshot the buffer (a copy) BEFORE an optional clear, so the returned
    // entries survive the flush.
    const result: DialogEventsResult = {
      entries: [...this.dialogBuffer],
      overflowed: this.dialogOverflow,
      policy: copyDialogPolicy(this.dialogPolicy),
    }
    if (opts.clear === true) {
      this.dialogBuffer.length = 0
      this.dialogOverflow = 0
    }
    return result
  }

  /** Record a completed request when capturing and its method+URL match the active filter. */
  private async recordRequestFinished(request: PWRequest, windowId: string): Promise<void> {
    const filter = this.networkFilter
    if (filter === null) return
    const method = request.method()
    const url = request.url()
    if (!matchesNetworkFilter({ method, url }, filter)) return
    // Read the synchronous request fields BEFORE the first await (the response) — the
    // event-capture lesson from the console/dialog buffers, applied defensively here too.
    const resourceType = request.resourceType()
    const requestHeaders = request.headers()
    const durationMs = safeDurationMs(request)
    const bodyPlan = bodyCapturePlan(filter)
    const requestBody =
      bodyPlan !== null ? requestBodyFields(request, requestHeaders, bodyPlan) : {}
    const response = await request.response()
    // stopNetworkCapture() / startNetworkCapture() can run during the await above. If the armed filter
    // changed, this in-flight response belongs to a capture that is no longer active — drop it rather
    // than push a ghost into a buffer that stop cleared (or a re-arm replaced).
    if (this.networkFilter !== filter) return
    const status = response?.status()
    const responseHeaders = response?.headers()
    let responseBody: Pick<
      NetworkEvent,
      'responseBody' | 'responseBodyBytes' | 'responseBodyTruncated'
    > = {}
    if (bodyPlan !== null && response !== null && responseHeaders !== undefined) {
      responseBody = await responseBodyFields(response, responseHeaders, bodyPlan)
      // The body read is a SECOND await — re-check the armed filter once more before the push, so a
      // capture stopped/re-armed mid-body-read cannot land a ghost in the cleared buffer.
      if (this.networkFilter !== filter) return
    }
    this.pushNetwork({
      method,
      url,
      resourceType,
      ...(status !== undefined ? { status, ok: status >= 200 && status < 300 } : {}),
      requestHeaders,
      ...requestBody,
      ...(responseHeaders !== undefined ? { responseHeaders } : {}),
      ...responseBody,
      ...(durationMs !== undefined ? { durationMs } : {}),
      timestamp: Date.now(),
      windowId,
    })
  }

  /** Record a failed request when capturing and its method+URL match the active filter. */
  private recordRequestFailed(request: PWRequest, windowId: string): void {
    const filter = this.networkFilter
    if (filter === null) return
    const method = request.method()
    const url = request.url()
    if (!matchesNetworkFilter({ method, url }, filter)) return
    const requestHeaders = request.headers()
    const durationMs = safeDurationMs(request)
    const bodyPlan = bodyCapturePlan(filter)
    // A failed request still has a request body (the POST payload), so capture it on this path too.
    const requestBody =
      bodyPlan !== null ? requestBodyFields(request, requestHeaders, bodyPlan) : {}
    this.pushNetwork({
      method,
      url,
      resourceType: request.resourceType(),
      requestHeaders,
      ...requestBody,
      failure: request.failure()?.errorText ?? 'request failed',
      ...(durationMs !== undefined ? { durationMs } : {}),
      timestamp: Date.now(),
      windowId,
    })
  }

  /** Append a captured network event, dropping the oldest when the buffer is full. */
  private pushNetwork(entry: NetworkEvent): void {
    this.networkBuffer.push(entry)
    if (this.networkBuffer.length > PlaywrightSession.#NETWORK_CAP) {
      this.networkBuffer.shift()
      this.networkOverflow += 1
    }
  }

  async startNetworkCapture(filter: NetworkCaptureFilter): Promise<void> {
    this.requireRunning()
    this.networkFilter = copyNetworkFilter(filter)
    this.networkBuffer.length = 0
    this.networkOverflow = 0
  }

  async networkEvents(opts: NetworkEventsOptions = {}): Promise<NetworkEventsResult> {
    this.requireNotDisposed()
    const result: NetworkEventsResult = {
      events: [...this.networkBuffer],
      overflowed: this.networkOverflow,
    }
    if (opts.clear === true) {
      this.networkBuffer.length = 0
      this.networkOverflow = 0
    }
    return result
  }

  async stopNetworkCapture(): Promise<void> {
    this.requireRunning()
    this.networkFilter = null
    this.networkBuffer.length = 0
    this.networkOverflow = 0
  }

  /**
   * The catch-all interceptor: fulfill/abort the first matching active stub (honouring `times` and
   * `delayMs`), else let the request continue. MUST resolve the route on every path — a route left
   * unresolved hangs the request — so a thrown handler falls back to `continue()`.
   */
  private async handleRoute(route: PWRoute): Promise<void> {
    let consumedFiniteStub = false
    try {
      this.pruneExpiredStubs()
      const request = route.request()
      const url = request.url()
      const method = request.method()
      const active = this.networkStubs.find(
        (entry) => entry.remaining > 0 && matchesNetworkFilter({ url, method }, entry.stub),
      )
      if (active === undefined) {
        if (this.networkStubs.length === 0) await this.detachStubRoutes()
        await route.continue()
        return
      }
      if (Number.isFinite(active.remaining)) {
        active.remaining -= 1
        consumedFiniteStub = true
      }
      if (active.stub.delayMs !== undefined && active.stub.delayMs > 0) {
        await delay(active.stub.delayMs)
      }
      if (active.stub.abort !== undefined) {
        await route.abort(active.stub.abort)
        return
      }
      const fulfill = active.stub.fulfill ?? {}
      await route.fulfill({
        ...(fulfill.status !== undefined ? { status: fulfill.status } : {}),
        ...(fulfill.headers !== undefined ? { headers: fulfill.headers } : {}),
        ...(fulfill.contentType !== undefined ? { contentType: fulfill.contentType } : {}),
        ...(fulfill.body !== undefined ? { body: fulfill.body } : {}),
      })
    } catch {
      // Never leave a route unresolved: fall back to live traffic.
      try {
        await route.continue()
      } catch {
        // The route was already resolved, or the page went away — nothing left to do.
      }
    } finally {
      if (consumedFiniteStub) await this.detachStubRoutesIfIdle()
    }
  }

  /** Drop spent finite-use stubs so `times` expiry really turns interception off when idle. */
  private pruneExpiredStubs(): void {
    this.networkStubs = this.networkStubs.filter((entry) => entry.remaining > 0)
  }

  /** Remove the catch-all route once no active stubs remain (including all-expired `times` stubs). */
  private async detachStubRoutesIfIdle(): Promise<void> {
    this.pruneExpiredStubs()
    if (this.networkStubs.length === 0) await this.detachStubRoutes()
  }

  /** Attach the catch-all interceptor to `page` exactly once. */
  private async attachStubRouteTo(page: PWPage): Promise<void> {
    if (this.stubbedPages.has(page)) return
    this.stubbedPages.add(page)
    try {
      await page.route('**/*', this.routeHandler)
    } catch {
      // A page that refuses the route (already closed) is dropped, not fatal.
      this.stubbedPages.delete(page)
    }
  }

  /** Remove the interceptor from every routed page and forget them (called when the last stub clears). */
  private async detachStubRoutes(): Promise<void> {
    const pages = [...this.stubbedPages]
    this.stubbedPages.clear()
    for (const page of pages) {
      try {
        await page.unroute('**/*', this.routeHandler)
      } catch {
        // The page is closed or was never routed — nothing to undo.
      }
    }
  }

  async stubNetwork(stub: NetworkStub): Promise<void> {
    const app = this.requireRunning()
    this.pruneExpiredStubs()
    const wasEmpty = this.networkStubs.length === 0
    this.networkStubs.push({ stub: copyNetworkStub(stub), remaining: stub.times ?? Infinity })
    if (wasEmpty) {
      try {
        for (const page of app.windows()) await this.attachStubRouteTo(page)
      } catch {
        // Best-effort across windows; a dead handle is not fatal to registering the stub.
      }
    }
  }

  async clearNetworkStubs(url?: string): Promise<void> {
    this.requireRunning()
    this.networkStubs =
      url === undefined ? [] : this.networkStubs.filter((entry) => !entry.stub.urls.includes(url))
    if (this.networkStubs.length === 0) await this.detachStubRoutes()
  }

  // --- Clock control: Playwright's page.clock over the active window (ADR-017). ---

  async installClock(options: ClockInstallOptions = {}): Promise<void> {
    this.requireRunning()
    const page = await this.activePage()
    await page.clock.install(options.time !== undefined ? { time: options.time } : {})
    // The originals live in a Playwright internal: refuse clock control rather than hang later.
    // A check that cannot run (the page is navigating) proves nothing.
    if ((await page.evaluate<boolean>(hasRealTimers).catch(() => undefined)) === false) {
      // Playwright cannot uninstall its clock, so leave it at the current time and running.
      await page.clock.setSystemTime(Date.now()).catch(() => undefined)
      await page.clock.resume().catch(() => undefined)
      throw new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        'This Playwright build cannot keep real timers available while the page clock is controlled. ' +
          'Relaunch the app to restore its native clock.',
        { transport: TRANSPORT_ID, capability: 'canControlClock' },
      )
    }
  }

  async setFixedTime(time: ClockTime): Promise<void> {
    this.requireRunning()
    const clock = (await this.activePage()).clock
    // Playwright's setFixedTime only pins Date while real-time timers keep firing. The Stagewright
    // seam promises a true hold: Date is set to the instant AND the fake timer queue stays paused
    // until advance/runFor/resume moves it again.
    await clock.setSystemTime(time)
    await clock.pauseAt(time)
  }

  async setSystemTime(time: ClockTime): Promise<void> {
    this.requireRunning()
    const clock = (await this.activePage()).clock
    await clock.setSystemTime(time)
    await clock.resume()
  }

  async advanceClock(ms: number): Promise<void> {
    this.requireRunning()
    await (await this.activePage()).clock.fastForward(ms)
  }

  async runClockFor(ms: number): Promise<void> {
    this.requireRunning()
    await (await this.activePage()).clock.runFor(ms)
  }

  async pauseClockAt(time: ClockTime): Promise<void> {
    this.requireRunning()
    await (await this.activePage()).clock.pauseAt(time)
  }

  async resumeClock(): Promise<void> {
    this.requireRunning()
    await (await this.activePage()).clock.resume()
  }

  // --- Storage: Playwright's BrowserContext cookies + storageState (ADR-018, no eval). ---

  async getCookies(filter?: CookieFilter): Promise<readonly StorageCookie[]> {
    this.requireRunning()
    const ctx = (await this.activePage()).context()
    const raw = await ctx.cookies(filter?.urls !== undefined ? [...filter.urls] : undefined)
    const cookies = raw.map(pwCookieToStorage)
    return filter?.name !== undefined ? cookies.filter((c) => c.name === filter.name) : cookies
  }

  async setCookie(cookie: StorageCookie): Promise<void> {
    this.requireRunning()
    const ctx = (await this.activePage()).context()
    await ctx.addCookies([storageCookieToPw(cookie)])
  }

  async clearCookies(filter?: CookieFilter): Promise<void> {
    this.requireRunning()
    const ctx = (await this.activePage()).context()
    if (filter === undefined || (filter.urls === undefined && filter.name === undefined)) {
      await ctx.clearCookies()
      return
    }
    if (filter.urls === undefined && filter.name !== undefined) {
      await ctx.clearCookies({ name: filter.name })
      return
    }
    // URL-scoped (optionally + name): read the matching cookies and clear each precisely by
    // name/domain/path, since Playwright's clearCookies has no URL option.
    for (const c of await this.getCookies(filter)) {
      await ctx.clearCookies({
        name: c.name,
        ...(c.domain !== undefined ? { domain: c.domain } : {}),
        ...(c.path !== undefined ? { path: c.path } : {}),
      })
    }
  }

  async webStorage(request: WebStorageRequest): Promise<WebStorageResponse> {
    this.requireRunning()
    const { target, rootPage } = await this.activeRenderer()
    return this.domStorage(target, rootPage, request)
  }

  /** Run a Web Storage request for `target`, a page or a frame inside `rootPage`, over CDP. */
  private async domStorage(
    target: RendererTarget,
    rootPage: PWPage,
    request: WebStorageRequest,
  ): Promise<WebStorageResponse> {
    const context = rootPage.context()
    if (context.newCDPSession === undefined) {
      throw new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        'This Playwright build cannot open a CDP session to reach Web Storage.',
        { transport: TRANSPORT_ID, capability: 'webStorage' },
      )
    }
    // An out-of-process frame has its own CDP target, where it is the main frame; an in-process
    // frame has none and is matched by URL in its page's frame tree.
    let cdp: PWCdpSession | undefined
    let selector: { url?: string } = {}
    if (target !== rootPage) {
      cdp = await context.newCDPSession(target).catch(() => undefined)
      if (cdp === undefined) selector = { url: target.url() }
    }
    cdp ??= await context.newCDPSession(rootPage)
    const session = cdp
    try {
      return await runDomStorage(
        (method, params) => session.send(method, params),
        selector,
        request,
      )
    } finally {
      await session.detach().catch(() => undefined)
    }
  }

  async storageSnapshot(): Promise<StorageSnapshot> {
    this.requireRunning()
    const page = await this.activePage()
    const ctx = page.context()
    let state: Awaited<ReturnType<typeof ctx.storageState>>
    try {
      state = await ctx.storageState()
    } catch {
      // storageState opens a helper page per frame origin, which Electron refuses (Target.createTarget
      // is not supported) when the app has a cross-origin frame. Fall back to the cookies plus the
      // active page's localStorage, as the CDP transport reports.
      const cookies = (await ctx.cookies()).map(pwCookieToStorage)
      const local = await this.domStorage(page, page, { area: 'local', op: 'items' }).catch(
        () => undefined,
      )
      return {
        cookies,
        origins:
          local === undefined
            ? []
            : [
                {
                  origin: local.origin,
                  localStorage: (local.entries ?? []).map(([name, value]) => ({ name, value })),
                },
              ],
      }
    }
    return {
      cookies: state.cookies.map(pwCookieToStorage),
      origins: state.origins.map((o) => ({
        origin: o.origin,
        localStorage: o.localStorage.map((e) => ({ name: e.name, value: e.value })),
      })),
    }
  }

  // --- Native UI: read/invoke the application menu from the main process (ADR-019, no agent eval). ---

  async getApplicationMenu(): Promise<NativeMenu | null> {
    return readApplicationMenu(this.requireRunning())
  }

  async invokeApplicationMenuItem(path: readonly string[]): Promise<MenuInvokeResult> {
    return invokeApplicationMenu(this.requireRunning(), path)
  }

  async startNotificationCapture(filter?: NotificationCaptureFilter): Promise<void> {
    return startNativeNotificationCapture(this.requireRunning(), filter)
  }

  async capturedNotifications(): Promise<readonly NativeNotification[]> {
    return readCapturedNotifications(this.requireRunning())
  }

  async stopNotificationCapture(): Promise<void> {
    return stopNativeNotificationCapture(this.requireRunning())
  }

  // --- Native file dialogs: answer open/save dialogs from a queue (ADR-019 amendment). ---

  async armFileDialogs(
    responses: readonly FileDialogResponse[],
    opts: { readonly append?: boolean } = {},
  ): Promise<FileDialogArmResult> {
    this.requireRunning()
    const result = await this.evaluate<FileDialogArmResult | null>(
      'main',
      onGlobalThis(ARM_FILE_DIALOGS_BODY),
      { responses, append: opts.append === true },
    )
    if (result === null) {
      throw new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        'The app has no Electron dialog module to answer.',
        { transport: TRANSPORT_ID, capability: 'armFileDialogs' },
      )
    }
    return result
  }

  async fileDialogEvents(): Promise<FileDialogState> {
    this.requireRunning()
    return this.evaluate<FileDialogState>('main', onGlobalThis(FILE_DIALOG_STATE_BODY), {
      disarm: false,
    })
  }

  async disarmFileDialogs(): Promise<FileDialogState> {
    this.requireRunning()
    return this.evaluate<FileDialogState>('main', onGlobalThis(FILE_DIALOG_STATE_BODY), {
      disarm: true,
    })
  }

  async getTrays(): Promise<readonly NativeTray[] | null> {
    return readNativeTrays(this.requireRunning(), this.instrumented)
  }

  async invokeTrayEvent(id: number, event: TrayEventName): Promise<TrayInvokeResult | null> {
    return invokeNativeTrayEvent(this.requireRunning(), this.instrumented, id, event)
  }

  // Buffered diagnostics stay readable after the app exits; anything touching the app does not.
  private requireNotDisposed(): void {
    if (this.disposed) {
      throw new StagewrightError(
        'NOT_RUNNING',
        'PlaywrightElectronTransport session has been disposed.',
        { transport: TRANSPORT_ID, sessionId: this.id },
      )
    }
  }

  private requireRunning(): PWElectronApp {
    if (this.disposed || this.app === null) {
      throw new StagewrightError(
        'NOT_RUNNING',
        'PlaywrightElectronTransport session has been disposed.',
        {
          transport: TRANSPORT_ID,
          sessionId: this.id,
        },
      )
    }
    if (this.exited) {
      throw new StagewrightError(
        'SESSION_DISCONNECTED',
        'The launched Electron app has exited; this session cannot be recovered.',
        { transport: TRANSPORT_ID, sessionId: this.id },
      )
    }
    return this.app
  }

  async evaluate<T = unknown>(
    target: 'main' | 'renderer',
    body: string,
    arg?: unknown,
    opts: EvaluateOptions = {},
  ): Promise<T> {
    const app = this.requireRunning()
    assertRendererPin(TRANSPORT_ID, target, opts.expectedSurfaceId)
    const payload: EvalPayload = arg === undefined ? { body } : { body, arg }
    // Playwright serialises a function plus one argument into the target context.
    // Main process receives (electron module namespace, payload); renderer receives
    // (payload). The payload body is still executed dynamically, but the wrapper is
    // actually invoked by Playwright instead of being treated as a passive string.
    //
    // Security note: this transport does NOT validate body content. The dispatcher
    // is responsible for calling validateEvalContent (see errors/operation-type.ts)
    // before invoking this method. Direct callers (tests, application code) that
    // bypass the dispatcher inherit the responsibility for validating untrusted
    // payloads. Prefer structured function serialization at any public API boundary
    // that accepts untrusted JavaScript.
    if (target === 'main') {
      return this.evalMainBody<T>(app, body, arg)
    }
    const { target: renderer, surfaceId } = await this.activeRenderer(
      'rendererEval',
      opts.expectedSurfaceId,
    )
    // The target is bound here, so a later switch cannot redirect this evaluation; resolving it
    // awaits, so re-read the live selection too.
    assertExpectedSurface(TRANSPORT_ID, opts.expectedSurfaceId, surfaceId)
    this.assertPinned(opts.expectedSurfaceId)
    if (opts.realTimers === true) return renderer.evaluate<T>(runWithRealTimers, payload)
    return renderer.evaluate<T>(
      (input) =>
        // oxlint-disable-next-line typescript/no-implied-eval
        Function('arg', `"use strict"; return (async () => {\n${input.body}\n})()`)(input.arg),
      payload,
    )
  }

  async reload(target: WindowRef, opts: ReloadOptions = {}): Promise<void> {
    const app = this.requireRunning()
    const page = await this.resolveWindow(app, target)
    const context = page.context()
    if (context.newCDPSession === undefined) {
      throw new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        'This Playwright build cannot open a CDP session to reload the page.',
        { transport: TRANSPORT_ID, capability: 'reload' },
      )
    }
    const cdp = await context.newCDPSession(page)
    try {
      await this.syncBeforeUnloadHook(app, this.dialogPolicy, this.dialogPolicyGeneration)
      await cdp.send('Page.reload', { ignoreCache: opts.ignoreCache === true })
    } finally {
      await cdp.detach().catch(() => undefined)
    }
  }

  async navigate(target: WindowRef, request: NavigateRequest): Promise<NavigateResult> {
    if (request.action === 'goto') {
      assertSafeNavigationUrl(request.url)
    }
    const app = this.requireRunning()
    const page = await this.resolveWindow(app, target)
    const context = page.context()
    if (context.newCDPSession === undefined) {
      throw new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        'This Playwright build cannot open a CDP session to navigate the page.',
        { transport: TRANSPORT_ID, capability: 'navigate' },
      )
    }
    const cdp = await context.newCDPSession(page)
    try {
      await this.syncBeforeUnloadHook(app, this.dialogPolicy, this.dialogPolicyGeneration)
      if (request.action === 'goto') {
        const res = await cdp.send<{ readonly errorText?: string }>('Page.navigate', {
          url: request.url,
        })
        if (typeof res.errorText === 'string' && res.errorText !== '') {
          return { navigated: false, errorText: res.errorText }
        }
        return { navigated: true }
      }
      const history = await cdp.send<{
        readonly currentIndex?: number
        readonly entries?: readonly { readonly id: number }[]
      }>('Page.getNavigationHistory')
      const currentIndex = history.currentIndex
      const entries = history.entries ?? []
      if (
        typeof currentIndex !== 'number' ||
        !Number.isInteger(currentIndex) ||
        currentIndex < 0 ||
        currentIndex >= entries.length
      ) {
        return { navigated: false }
      }
      const targetIndex = currentIndex + (request.action === 'back' ? -1 : 1)
      const entry = entries[targetIndex]
      if (entry === undefined) return { navigated: false }
      await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id })
      return { navigated: true }
    } finally {
      await cdp.detach().catch(() => undefined)
    }
  }

  async setWindowSize(target: WindowRef, request: WindowSizeRequest): Promise<WindowSizeResult> {
    const app = this.requireRunning()
    const page = await this.resolveWindow(app, target)
    const context = page.context()
    if (context.newCDPSession === undefined) {
      throw new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        'This Playwright build cannot open a CDP session to find the native window.',
        { transport: TRANSPORT_ID, capability: 'setWindowSize' },
      )
    }
    const cdp = await context.newCDPSession(page)
    let targetId: unknown
    try {
      const info = await cdp.send<{ readonly targetInfo?: { readonly targetId?: unknown } }>(
        'Target.getTargetInfo',
      )
      targetId = info.targetInfo?.targetId
    } finally {
      await cdp.detach().catch(() => undefined)
    }
    const result =
      typeof targetId === 'string'
        ? await this.evaluate<WindowSizeResult | null>('main', RESIZE_BY_TARGET_BODY, {
            targetId,
            request,
          })
        : null
    if (result === null) {
      throw new StagewrightError('REF_NOT_FOUND', 'The page is not shown in a BrowserWindow.', {
        transport: TRANSPORT_ID,
        ref: target,
      })
    }
    return result
  }

  async screenshot(target: WindowRef, opts: ScreenshotOptions = {}): Promise<Buffer> {
    const app = this.requireRunning()
    const page = await this.resolveWindow(app, target)
    const playwrightOpts: Parameters<PWPage['screenshot']>[0] = {}
    if (opts.fullPage !== undefined) playwrightOpts.fullPage = opts.fullPage
    if (opts.clip !== undefined) playwrightOpts.clip = opts.clip
    if (opts.format !== undefined) playwrightOpts.type = opts.format
    if (opts.quality !== undefined) playwrightOpts.quality = opts.quality
    return page.screenshot(playwrightOpts)
  }

  async windowsList(): Promise<readonly WindowDescriptor[]> {
    const app = this.requireRunning()
    const pages = this.openPages(app)
    const fallback = pages[0]
    if (
      fallback !== undefined &&
      !pages.some((page) => this.idForWindow(page) === this.activeWindowId)
    ) {
      this.activeWindowId = this.idForWindow(fallback)
      this.activeSurfaceId = this.idForSurface(fallback)
    }
    const descriptors: WindowDescriptor[] = []
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i]
      if (page === undefined) continue
      const title = await page.title().catch(() => '')
      const url = page.url()
      descriptors.push({
        id: this.idForWindow(page),
        index: i,
        title,
        ...(url ? { url } : {}),
        visible: true,
        focused: this.idForWindow(page) === this.activeWindowId,
      })
    }
    return descriptors
  }

  async activateWindow(target: WindowRef): Promise<WindowDescriptor> {
    const run = this.windowSwitch.then(async () => {
      const app = this.requireRunning()
      const page = await this.resolveWindow(app, target)
      const id = this.idForWindow(page)
      this.activeWindowId = id
      this.activeSurfaceId = this.idForSurface(page)
      const windows = await this.windowsList()
      const active = windows.find((window) => window.id === id)
      if (active === undefined) {
        throw new StagewrightError(
          'REF_NOT_FOUND',
          'Selected Electron window closed during activation.',
          {
            transport: TRANSPORT_ID,
            ref: target,
          },
        )
      }
      return active
    })
    this.windowSwitch = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async surfacesList(): Promise<readonly SurfaceDescriptor[]> {
    const app = this.requireRunning()
    const pages = this.openPages(app)
    const drafts = await Promise.all(pages.map((page) => this.describeRootSurface(page)))
    const rootIdByWebContents = new Map<number, string>()
    for (const draft of drafts) {
      if (draft.metadata.webContentsId !== undefined) {
        rootIdByWebContents.set(draft.metadata.webContentsId, draft.id)
      }
    }

    const pending = [...drafts]
    const orderedRoots: typeof drafts = []
    while (pending.length > 0) {
      const next = pending.find((draft) => {
        const parentId =
          draft.metadata.parentWebContentsId === undefined
            ? undefined
            : rootIdByWebContents.get(draft.metadata.parentWebContentsId)
        return parentId === undefined || !pending.some((candidate) => candidate.id === parentId)
      })
      // A malformed/native ownership cycle should not block discovery. Returning it as a root is
      // honest (without invented parentage) and preserves the rest of the live surface tree.
      const chosen = next ?? pending[0]
      if (chosen === undefined) break
      pending.splice(pending.indexOf(chosen), 1)
      orderedRoots.push(chosen)
    }

    const live = new Set<string>()
    const descriptors: SurfaceDescriptor[] = []
    for (const root of orderedRoots) {
      const parentId =
        root.metadata.parentWebContentsId === undefined
          ? undefined
          : rootIdByWebContents.get(root.metadata.parentWebContentsId)
      const record: KnownSurface = {
        id: root.id,
        target: root.page,
        rootPage: root.page,
        kind: root.metadata.kind,
        ...(parentId !== undefined ? { parentId } : {}),
        ...(root.metadata.title !== undefined ? { title: root.metadata.title } : {}),
        ...(root.metadata.url !== undefined ? { url: root.metadata.url } : {}),
        // CDP metadata is necessary for an honest Electron ownership label, not for the generic
        // Playwright Page seam itself. Keep an unclassified root driveable: the transport still
        // owns a live Page and can snapshot/evaluate/interact with it without guessing whether it
        // came from a BrowserWindow, WebContentsView, or another Electron primitive.
        capabilities: SURFACE_CAPABILITIES,
        closed: false,
      }
      this.surfaces.set(record.id, record)
      live.add(record.id)
      descriptors.push(this.surfaceDescriptor(record))
      this.appendFrameSurfaces(root.page, record, live, descriptors)
    }
    for (const [id, surface] of this.surfaces) {
      if (!live.has(id)) surface.closed = true
    }
    if (this.activeSurfaceId === undefined && descriptors[0] !== undefined) {
      this.activeSurfaceId = descriptors[0].id
    }
    return descriptors.map((descriptor) => ({
      ...descriptor,
      active: descriptor.id === this.activeSurfaceId,
    }))
  }

  async activeSurface(): Promise<SurfaceDescriptor> {
    await this.windowSwitch
    let id = this.activeSurfaceId
    if (id === undefined) {
      const page = await this.resolveActivePage()
      id = this.idForSurface(page)
      this.activeSurfaceId = id
    }
    let surface = this.surfaces.get(id)
    if (surface === undefined) {
      await this.surfacesList()
      surface = this.surfaces.get(id)
    }
    if (surface === undefined) {
      throw new StagewrightError(
        'SURFACE_NOT_FOUND',
        `Surface "${id}" was not observed in this session.`,
        {
          transport: TRANSPORT_ID,
          surfaceId: id,
        },
      )
    }
    if (surface.closed || !this.surfaceIsLive(surface)) {
      surface.closed = true
      throw new StagewrightError('SURFACE_CLOSED', `Surface "${id}" is no longer live.`, {
        transport: TRANSPORT_ID,
        surfaceId: id,
      })
    }
    return this.surfaceDescriptor(surface)
  }

  async activateSurface(surfaceId: string): Promise<SurfaceDescriptor> {
    const run = this.windowSwitch.then(async () => {
      const surfaces = await this.surfacesList()
      const selected = surfaces.find((surface) => surface.id === surfaceId)
      if (selected === undefined) {
        const known = this.surfaces.get(surfaceId)
        if (known !== undefined) {
          known.closed = true
          throw new StagewrightError(
            'SURFACE_CLOSED',
            `Surface "${surfaceId}" is no longer live.`,
            {
              transport: TRANSPORT_ID,
              surfaceId,
            },
          )
        }
        throw new StagewrightError(
          'SURFACE_NOT_FOUND',
          `Surface "${surfaceId}" was not observed in this session.`,
          {
            transport: TRANSPORT_ID,
            surfaceId,
          },
        )
      }
      if (
        !selected.capabilities.snapshot ||
        !selected.capabilities.interaction ||
        !selected.capabilities.rendererEval
      ) {
        throw new StagewrightError(
          'SURFACE_UNSUPPORTED',
          `Surface "${surfaceId}" cannot be driven through the Playwright transport.`,
          { transport: TRANSPORT_ID, surfaceId },
        )
      }
      const known = this.surfaces.get(surfaceId)
      if (known === undefined || known.closed || !this.surfaceIsLive(known)) {
        if (known !== undefined) known.closed = true
        throw new StagewrightError('SURFACE_CLOSED', `Surface "${surfaceId}" is no longer live.`, {
          transport: TRANSPORT_ID,
          surfaceId,
        })
      }
      this.activeWindowId = this.idForWindow(known.rootPage)
      this.activeSurfaceId = surfaceId
      return this.surfaceDescriptor(known)
    })
    this.windowSwitch = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** Default window-recovery budget (see {@link activePage}). */
  static readonly #WINDOW_RECOVERY_BUDGET_MS = 10_000
  /** Per-attempt slice for waiting on a `window` event during recovery. */
  static readonly #WINDOW_RECOVERY_SLICE_MS = 1_000
  /** Pause between known-list re-checks when `firstWindow` rejects immediately. */
  static readonly #WINDOW_RECOVERY_POLL_MS = 100

  /** The pages Playwright currently tracks that are not closed. */
  private openPages(app: PWElectronApp): readonly PWPage[] {
    return app.windows().filter((page) => page.isClosed === undefined || !page.isClosed())
  }

  /**
   * The active window that interaction targets — the first non-closed known
   * window. When the known list is momentarily empty (seen after an in-page
   * modal confirm: Playwright drops the page and `firstWindow()` blocks 30s
   * waiting for a NEW `window` event that never fires), this alternates short
   * `firstWindow` waits with re-checks of the known list, so a window that
   * Playwright re-registers WITHOUT an event is still found. Bounded by the
   * window-recovery budget; a session that truly has no window fails with a
   * registered code instead of hanging.
   */
  private async activePage(): Promise<PWPage> {
    // A call that starts after switch_window must observe that selected target,
    // not race a title/index lookup and use the previous page. Activation itself
    // uses resolveActivePage directly to avoid waiting on its own queue entry.
    await this.windowSwitch
    return this.resolveActivePage()
  }

  private async resolveActivePage(): Promise<PWPage> {
    const app = this.requireRunning()
    const pages = this.openPages(app)
    const selected = pages.find((page) => this.idForWindow(page) === this.activeWindowId)
    if (selected !== undefined) return selected
    const known = pages[0]
    if (known !== undefined) {
      this.activeWindowId = this.idForWindow(known)
      this.activeSurfaceId = this.idForSurface(known)
      return known
    }
    const deadline = Date.now() + this.windowRecoveryBudgetMs
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const attemptStarted = Date.now()
      try {
        const page = await app.firstWindow({
          timeout: Math.min(remaining, PlaywrightSession.#WINDOW_RECOVERY_SLICE_MS),
        })
        if (page.isClosed === undefined || !page.isClosed()) {
          this.activeWindowId = this.idForWindow(page)
          this.activeSurfaceId = this.idForSurface(page)
          return page
        }
      } catch {
        // Slice elapsed (or firstWindow rejected outright) — re-check the known
        // list below. Pause briefly when the rejection was immediate so a
        // hard-failing firstWindow cannot spin this loop hot.
        if (Date.now() - attemptStarted < PlaywrightSession.#WINDOW_RECOVERY_POLL_MS) {
          await delay(PlaywrightSession.#WINDOW_RECOVERY_POLL_MS)
        }
      }
      const reappeared = this.openPages(app)[0]
      if (reappeared !== undefined) {
        this.activeWindowId = this.idForWindow(reappeared)
        this.activeSurfaceId = this.idForSurface(reappeared)
        return reappeared
      }
    }
    throw new StagewrightError(
      'REF_NOT_FOUND',
      `No windows are open in the Electron app (waited ${this.windowRecoveryBudgetMs}ms for one to appear).`,
      { transport: TRANSPORT_ID, sessionId: this.id },
    )
  }

  async click(selector: string, opts: ClickOptions = {}): Promise<void> {
    await (await this.activeRenderer('interaction')).target.click(selector, toClickOptions(opts))
  }

  async fill(
    selector: string,
    value: string,
    opts: InteractionOptions = {},
  ): Promise<void | TypeOutcome> {
    const before = await this.readEditableSignature(selector, 0)
    await (
      await this.activeRenderer('interaction')
    ).target.fill(selector, value, toActionOptions(opts))
    return this.assertTyped(selector, value, before)
  }

  async hover(selector: string, opts: InteractionOptions = {}): Promise<void> {
    await (await this.activeRenderer('interaction')).target.hover(selector, toActionOptions(opts))
  }

  async press(key: string, opts: PressOptions = {}): Promise<void> {
    const { target, rootPage } = await this.activeRenderer('interaction')
    if (opts.selector === undefined) {
      if (target !== rootPage) await target.evaluate(() => window.focus())
      await rootPage.keyboard.press(key)
      return
    }
    if (opts.force === true) {
      // Editor-aware path: focus the (possibly offscreen / aria-hidden) selector — focus
      // tolerates non-visible elements — then emit the key globally so editors like Monaco
      // receive it. Avoids page.press' visibility actionability (ELEMENT_NOT_VISIBLE).
      await target.focus(opts.selector, toTimeoutOptions(opts))
      await rootPage.keyboard.press(key)
      return
    }
    await target.press(opts.selector, key, toTimeoutOptions(opts))
  }

  async typeText(text: string, opts: PressOptions = {}): Promise<void | TypeOutcome> {
    const { target, rootPage } = await this.activeRenderer('interaction')
    if (opts.selector === undefined) {
      if (target !== rootPage) await target.evaluate(() => window.focus())
      await rootPage.keyboard.type(text)
      return
    }
    if (opts.force === true) {
      // See press(): focus tolerates offscreen / aria-hidden inputs, then type globally. But a
      // focused-yet-inert input (e.g. a modern Monaco editor's hidden textarea, whose real input
      // is an EditContext element) silently swallows the keystrokes — so verify the content
      // actually changed and surface TYPE_NO_EFFECT instead of a false success.
      const before = await this.readEditableSignature(opts.selector, 0)
      await target.focus(opts.selector, toTimeoutOptions(opts))
      await rootPage.keyboard.type(text)
      return this.assertTyped(opts.selector, text, before)
    }
    // page.type focuses the selector and emits a real keystroke per character.
    const before = await this.readEditableSignature(opts.selector, 0)
    await target.type(opts.selector, text, toTimeoutOptions(opts))
    return this.assertTyped(opts.selector, text, before)
  }

  /** Read an element's editable content (value or textContent), or null when absent. */
  private async readEditableSignature(selector: string, settleMs: number): Promise<string | null> {
    return this.evaluate<string | null>(
      'renderer',
      EDITABLE_SIGNATURE_BODY,
      { selector, settleMs },
      { realTimers: true },
    )
  }

  /**
   * After a fill/type, confirm the text landed: the editable content changed, or already equals
   * the typed text (an idempotent re-fill). When non-empty text leaves the content unchanged and
   * not equal to it, the target ignored the input — throw `TYPE_NO_EFFECT`.
   *
   * Deliberately errs toward NOT throwing — a missed swallow is cheaper than a false rejection
   * that blocks a type that actually worked:
   * - empty text is a no-op (clearing / typing nothing is a legitimate no-change);
   * - an unreadable signature (`null`: the element is gone, or not reachable by the eval's
   *   resolver — e.g. a plain CSS selector matching inside a shadow root Playwright pierced, since
   *   only snapshot-ref selectors cross shadow boundaries in the eval) skips the check rather than
   *   risk a spurious failure;
   * - an editor whose model updates asynchronously gets {@link TYPE_EFFECT_SETTLE_MS} to settle
   *   before the re-read. A model slower than that settle is the residual false-negative this
   *   check accepts to keep the common (synchronous) case honest;
   * - a held page clock stops an editor that paints on it, so the outcome is reported as unverified.
   */
  private async assertTyped(
    selector: string,
    text: string,
    before: string | null,
  ): Promise<void | TypeOutcome> {
    if (text.length === 0) return
    const after = await this.readEditableSignature(selector, TYPE_EFFECT_SETTLE_MS)
    if (after === null) return
    const landed = after !== before || after === text
    if (!landed) {
      if (await isPageClockHeld(this)) return { effectVerified: false }
      throw new StagewrightError(
        'TYPE_NO_EFFECT',
        `Text did not land in "${selector}": its editable content did not change. The target ` +
          "likely ignores input routed to it (a code editor's hidden textarea). Click the " +
          'editor content area, then type into the active element with no selector.',
        { selector },
      )
    }
  }

  async selectOption(
    selector: string,
    values: readonly string[],
    opts: InteractionOptions = {},
  ): Promise<readonly string[]> {
    return (await this.activeRenderer('interaction')).target.selectOption(
      selector,
      values,
      toActionOptions(opts),
    )
  }

  async setChecked(
    selector: string,
    checked: boolean,
    opts: InteractionOptions = {},
  ): Promise<void> {
    const { target } = await this.activeRenderer('interaction')
    if (checked) {
      await target.check(selector, toActionOptions(opts))
    } else {
      await target.uncheck(selector, toActionOptions(opts))
    }
  }

  async setInputFiles(
    selector: string,
    paths: readonly string[],
    opts: InteractionOptions = {},
  ): Promise<void> {
    await (
      await this.activeRenderer('interaction')
    ).target.setInputFiles(selector, paths, toTimeoutOptions(opts))
  }

  async dragTo(source: string, target: string, opts: InteractionOptions = {}): Promise<void> {
    await (
      await this.activeRenderer('interaction')
    ).target.dragAndDrop(source, target, toActionOptions(opts))
  }

  async scroll(opts: ScrollOptions = {}): Promise<void> {
    const { target, rootPage } = await this.activeRenderer('interaction')
    if (opts.selector !== undefined) {
      // Scroll the element into view via the renderer; avoids needing a separate
      // Playwright locator API in the minimal page surface. The body reports
      // whether the element was found so a no-match surfaces as SELECTOR_NO_MATCH
      // instead of resolving silently — every other interaction method rejects on
      // a missing target, and scroll must not diverge or the tool layer would
      // report a phantom success it cannot diagnose.
      const found = await target.evaluate<boolean>(runWithRealTimers, {
        body: buildScrollIntoViewBody(),
        arg: { selector: opts.selector, timeoutMs: opts.timeoutMs },
      })
      if (!found) {
        throw new StagewrightError(
          'SELECTOR_NO_MATCH',
          `scroll target "${opts.selector}" matched no element.`,
          { transport: TRANSPORT_ID, selector: opts.selector },
        )
      }
      return
    }
    if (target === rootPage) {
      await rootPage.mouse.wheel(opts.dx ?? 0, opts.dy ?? 0)
      return
    }
    await target.evaluate<void>(
      (input) =>
        // oxlint-disable-next-line typescript/no-implied-eval
        Function('arg', `"use strict"; return window.scrollBy(arg.dx, arg.dy);`)(input.arg),
      { body: '', arg: { dx: opts.dx ?? 0, dy: opts.dy ?? 0 } },
    )
  }

  async detach(): Promise<void> {
    this.requireRunning()
    throw new StagewrightError(
      'TRANSPORT_UNSUPPORTED',
      'This Playwright launch session owns the Electron process and cannot detach without stopping it.',
      { transport: TRANSPORT_ID, capability: 'detach' },
    )
  }

  private async resolveWindow(app: PWElectronApp, ref: WindowRef): Promise<PWPage> {
    let pages = this.openPages(app)
    if (pages.length === 0) {
      // A modal swap / navigation can momentarily empty the known list — give the
      // window-recovery path a chance before concluding none exist.
      try {
        await this.resolveActivePage()
      } catch {
        // Fall through to the precise REF_NOT_FOUND below.
      }
      pages = this.openPages(app)
    }
    if (pages.length === 0) {
      throw new StagewrightError('REF_NOT_FOUND', 'No windows are open in the Electron app.', {
        transport: TRANSPORT_ID,
        ref,
      })
    }
    if (ref.kind === 'index') {
      const page = pages[ref.index]
      if (page === undefined) {
        throw new StagewrightError(
          'REF_NOT_FOUND',
          `Window index ${ref.index} is out of range (have ${pages.length} windows).`,
          { transport: TRANSPORT_ID, ref },
        )
      }
      return page
    }
    if (ref.kind === 'title') {
      const matcher =
        ref.pattern instanceof RegExp ? ref.pattern : new RegExp(`^${escapeRegex(ref.pattern)}$`)
      for (const page of pages) {
        const title = await page.title().catch(() => '')
        if (matcher.test(title)) return page
      }
      throw new StagewrightError(
        'REF_NOT_FOUND',
        `No window matched title pattern ${String(ref.pattern)}.`,
        { transport: TRANSPORT_ID, ref },
      )
    }
    for (const page of pages) {
      if (this.idForWindow(page) === ref.id) {
        return page
      }
    }
    throw new StagewrightError(
      'REF_NOT_FOUND',
      `Window id "${ref.id}" was not produced by this session.`,
      { transport: TRANSPORT_ID, ref },
    )
  }

  /** Resolve the selected surface to the actual Playwright page or frame. */
  private assertPinned(expectedSurfaceId: string | undefined): void {
    if (expectedSurfaceId === undefined || this.activeSurfaceId === undefined) return
    assertExpectedSurface(TRANSPORT_ID, expectedSurfaceId, this.activeSurfaceId)
  }

  private async activeRenderer(
    capability: RendererCapability = 'rendererEval',
    expectedSurfaceId?: string,
  ): Promise<{
    readonly target: RendererTarget
    readonly rootPage: PWPage
    readonly surfaceId: string
  }> {
    if (expectedSurfaceId === undefined) {
      // Preserve the mature window-recovery behaviour before looking up a selected frame/page. If the
      // root disappeared, activePage deterministically selects a live replacement and resets the
      // active surface to that root; a still-live selected frame keeps its root selected unchanged.
      await this.activePage()
    } else {
      // A pinned call never recovers the selection, and a moved selection outranks its liveness.
      await this.windowSwitch
      this.assertPinned(expectedSurfaceId)
    }
    const descriptor = await this.activeSurface()
    const surface = this.surfaces.get(descriptor.id)
    if (surface === undefined || surface.closed || !this.surfaceIsLive(surface)) {
      if (surface !== undefined) surface.closed = true
      throw new StagewrightError(
        'SURFACE_CLOSED',
        `Surface "${descriptor.id}" is no longer live.`,
        {
          transport: TRANSPORT_ID,
          surfaceId: descriptor.id,
        },
      )
    }
    if (!surface.capabilities[capability]) {
      throw new StagewrightError(
        'SURFACE_UNSUPPORTED',
        `Surface "${descriptor.id}" does not support ${capability}.`,
        { transport: TRANSPORT_ID, surfaceId: descriptor.id, capability },
      )
    }
    return { target: surface.target, rootPage: surface.rootPage, surfaceId: descriptor.id }
  }

  /** Gather stable Electron ownership metadata for one Playwright page root. */
  private async describeRootSurface(page: PWPage): Promise<{
    readonly id: string
    readonly page: PWPage
    readonly metadata: RootSurfaceMetadata
  }> {
    const fallbackTitle = await page.title().catch(() => '')
    const fallbackUrl = page.url()
    let metadata: RootSurfaceMetadata = {
      kind: 'other',
      ...(fallbackTitle ? { title: fallbackTitle } : {}),
      ...(fallbackUrl ? { url: fallbackUrl } : {}),
    }
    let cdp: PWCdpSession | undefined
    try {
      const context = page.context()
      if (context.newCDPSession === undefined)
        return { id: this.idForSurface(page), page, metadata }
      cdp = await context.newCDPSession(page)
      const targetInfo = await cdp.send<{ readonly targetInfo?: { readonly targetId?: unknown } }>(
        'Target.getTargetInfo',
      )
      const targetId = targetInfo.targetInfo?.targetId
      if (typeof targetId === 'string') {
        this.pageTargetIds.set(page, targetId)
        const resolved = await this.evaluate<RootSurfaceMetadata>(
          'main',
          ROOT_SURFACE_METADATA_BODY,
          { targetId },
        )
        metadata = {
          ...resolved,
          ...(resolved.title === undefined && fallbackTitle ? { title: fallbackTitle } : {}),
          ...(resolved.url === undefined && fallbackUrl ? { url: fallbackUrl } : {}),
        }
      }
    } catch {
      // A live page without a CDP identity cannot be labelled honestly. Keep it visible as `other`
      // rather than guessing ownership from its mutable URL or title; it remains driveable through
      // the generic Playwright Page seam.
    } finally {
      if (cdp !== undefined) await cdp.detach().catch(() => undefined)
    }
    return { id: this.idForSurface(page), page, metadata }
  }

  /** Append every child iframe below a root page in parent-first order. */
  private appendFrameSurfaces(
    page: PWPage,
    root: KnownSurface,
    live: Set<string>,
    descriptors: SurfaceDescriptor[],
  ): void {
    const visit = (frame: PWFrame, parent: KnownSurface): void => {
      for (const child of frame.childFrames()) {
        const url = child.url()
        const record: KnownSurface = {
          id: this.idForSurface(child),
          target: child,
          rootPage: page,
          kind: 'frame',
          parentId: parent.id,
          ...(url ? { url } : {}),
          ...(url ? { originRelation: originRelation(parent.url, url) } : {}),
          // Electron's webview host exposes a transient child `about:blank` frame before the
          // guest commits its real document. Keep it observable for hierarchy diagnostics, but do
          // not let an agent snapshot or interact with that unstable placeholder.
          capabilities:
            url === 'about:blank'
              ? { snapshot: false, interaction: false, rendererEval: false }
              : SURFACE_CAPABILITIES,
          closed: false,
        }
        this.surfaces.set(record.id, record)
        live.add(record.id)
        descriptors.push(this.surfaceDescriptor(record))
        visit(child, record)
      }
    }
    try {
      const mainFrame = page.mainFrame?.()
      if (mainFrame !== undefined) visit(mainFrame, root)
    } catch {
      // A page can close while enumerating its frame tree. The next list call will retain a tombstone
      // for any already-observed descendants; discovery itself remains usable for the other roots.
    }
  }

  private surfaceDescriptor(surface: KnownSurface): SurfaceDescriptor {
    return {
      id: surface.id,
      kind: surface.kind,
      ...(surface.parentId !== undefined ? { parentId: surface.parentId } : {}),
      ...(surface.title !== undefined ? { title: surface.title } : {}),
      ...(surface.url !== undefined ? { url: surface.url } : {}),
      active: surface.id === this.activeSurfaceId,
      capabilities: surface.capabilities,
      ...(surface.originRelation !== undefined ? { originRelation: surface.originRelation } : {}),
    }
  }

  private surfaceIsLive(surface: KnownSurface): boolean {
    if (surface.rootPage.isClosed?.() === true) return false
    return surface.target === surface.rootPage || !(surface.target as PWFrame).isDetached()
  }

  private idForWindow(page: PWPage): string {
    const existing = this.windowIds.get(page)
    if (existing !== undefined) return existing
    const id = `${this.id}-window-${this.nextWindowId}`
    this.nextWindowId += 1
    this.windowIds.set(page, id)
    return id
  }

  private idForSurface(target: object): string {
    const existing = this.surfaceIds.get(target)
    if (existing !== undefined) return existing
    const id = `${this.id}-surface-${this.nextSurfaceId}`
    this.nextSurfaceId += 1
    this.surfaceIds.set(target, id)
    return id
  }

  async dispose(): Promise<void> {
    // Idempotent — second and subsequent calls are no-ops, never throw. Routes
    // through the bounded graceful close so a hung app cannot wedge shutdown.
    await this.stopGracefully({})
  }

  /**
   * Bounded graceful shutdown with SIGKILL escalation. Closes the app within
   * `opts.timeoutMs` (default {@link STOP_GRACEFUL_BUDGET_MS}); when the close
   * does not settle in time — a hung renderer, a dev-server-backed session —
   * SIGKILLs the process so the caller never inherits an orphan it has no
   * handle to. Idempotent: a second call is a no-op reporting no escalation.
   * Stopping multiple dirty windows cleanly requires a non-one-shot
   * `beforeunload: 'accept'` policy.
   */
  async stopGracefully(opts: StopOptions): Promise<StopResult> {
    if (this.disposed) return { escalated: false }
    this.disposed = true
    const app = this.app
    this.app = null
    try {
      if (app === null) return { escalated: false }

      if (opts.force === true) {
        await killProcess(app, this.killTree)
        // A broken Playwright handle can leave close() pending even after SIGKILL.
        await timedOut(
          app.close().catch(() => {}),
          POST_KILL_SETTLE_MS,
        )
        return { escalated: true }
      }

      let budget = opts.timeoutMs ?? STOP_GRACEFUL_BUDGET_MS
      if (
        resolveDialogResponse(this.dialogPolicy, 'beforeunload').action === 'accept' &&
        budget > 0
      ) {
        const started = Date.now()
        await this.syncBeforeUnloadHook(
          app,
          this.dialogPolicy,
          this.dialogPolicyGeneration,
          Math.min(500, budget),
        )
        budget = Math.max(0, budget - (Date.now() - started))
      }

      return {
        escalated: await closeWithinBudget(app, budget, this.killTree),
      }
    } finally {
      // Remove the launch shim after the app exits so Windows does not hold open file handles.
      await removeShimDir(this.shimDir)
    }
  }

  async forceKill(): Promise<void> {
    await this.stopGracefully({ force: true })
  }
}
