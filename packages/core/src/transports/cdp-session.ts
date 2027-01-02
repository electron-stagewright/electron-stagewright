/**
 * Live CDP session implementation (target pooling, surface targeting, network capture/stubbing,
 * storage, and synthesized pointer/keyboard interaction).
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import { StagewrightError } from '../errors/registry.js'
import { isRefSelector, TARGET_RESOLVER_FN } from '../snapshot/resolve-target.js'
import { assertLoopbackAttachTarget } from './loopback.js'
import { assertSafeNavigationUrl } from './navigation.js'
import {
  CdpConnection,
  evaluateExpression,
  remoteObjectToText,
  unknownToText,
} from './cdp-connection.js'
import {
  CHECKED_STATE_BODY,
  FILL_BODY,
  FOCUS_BODY,
  NEXT_FRAME_BODY,
  POINTER_PROBE_BODY,
  RESOLVE_POINT_BODY,
  SELECT_OPTION_BODY,
  VIEWPORT_CENTER_BODY,
  parseKeyChord,
  statusToError,
  type ParsedKey,
  type PointerProbeState,
  type ResolvedPoint,
} from './cdp-interaction.js'
import {
  applyResponse,
  buildFailedEvent,
  buildFinishedEvent,
  buildRedirectEvent,
  mapAbortReason,
  mergeExtraInfoHeaders,
  startInflight,
  type CdpLoadingFailed,
  type CdpLoadingFinished,
  type CdpRequestPaused,
  type CdpRequestWillBeSent,
  type CdpResponseExtraInfo,
  type CdpResponseReceived,
  type InflightRequest,
} from './cdp-network.js'
import { copyDialogPolicy, resolveDialogResponse } from './dialog-policy.js'
import { runDomStorage } from './dom-storage.js'
import {
  bodyCapturePlan,
  bodyContentTypeAllowed,
  captureBodyField,
  copyNetworkFilter,
  copyNetworkStub,
  headerValue,
  matchesNetworkFilter,
  type BodyCapturePlan,
} from './network-filter.js'
import { buildScrollIntoViewBody } from './playwright-electron-bodies.js'
import { assertExpectedSurface, assertRendererPin } from './surface-guard.js'
import { originRelation } from './surface-origin.js'
import { RENDERER_RESIZE_BODY } from './window-size.js'
import {
  CONSOLE_CAP,
  DIALOG_CAP,
  DISCOVERY_TIMEOUT_MS,
  FRAME_CONTEXT_POLL_MS,
  FRAME_CONTEXT_WAIT_MS,
  INFLIGHT_CAP,
  MAX_FRAME_DEPTH,
  NETWORK_CAP,
  POINTER_SETTLE_ATTEMPTS,
  PROCESS_REAP_BUDGET_MS,
  RECONNECT_ATTEMPTS,
  RECONNECT_BACKOFF_MS,
  RECONNECT_BUDGET_MS,
  STOP_GRACEFUL_BUDGET_MS,
  TRANSPORT_ID,
  applyFulfilled,
  asCreatedWindowTarget,
  asRendererTargets,
  cdpCookieToStorage,
  delay,
  destroyedTargetId,
  fetchHeaderEntries,
  findFrame,
  frameUrl,
  inflightKey,
  inflightTargetPrefix,
  isWindowTarget,
  notImplemented,
  pointerNotDelivered,
  surfaceError,
  unsupported,
  type ActiveRenderer,
  type ActiveStub,
  type CdpCookie,
  type CdpFrameTree,
  type CdpSessionDeps,
  type CdpSurfaceRecord,
  type CdpTargetInfo,
  type ConsoleApiCalledParams,
  type DialogClosedParams,
  type DialogOpeningParams,
  type FulfilledResponse,
  type PointerTarget,
  type ProcessControl,
  type SurfaceNode,
} from './cdp-helpers.js'
import type {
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
  NetworkStubResponse,
  NotificationCaptureFilter,
  EvaluateOptions,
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
  WebStorageRequest,
  WebStorageResponse,
  WindowDescriptor,
  WindowRef,
  WindowSizeRequest,
  WindowSizeResult,
} from './types.js'

export class CdpSession implements TransportSession {
  public readonly id: string
  public readonly transport: TransportId = TRANSPORT_ID
  public readonly ipc: IpcChannel = { transport: TRANSPORT_ID }
  public readonly console: ConsoleStream = { transport: TRANSPORT_ID }

  #browser: CdpConnection
  readonly #httpBase: string
  readonly #deps: CdpSessionDeps
  readonly #processControl: ProcessControl
  /** The per-target connection pool: window targets open eagerly, iframe targets lazily. */
  readonly #pool = new Map<string, CdpConnection>()
  /** In-flight opens so two concurrent calls never double-connect one target. */
  readonly #opening = new Map<
    string,
    {
      readonly browser: CdpConnection
      dropped: boolean
      conn?: CdpConnection
      promise?: Promise<CdpConnection>
    }
  >()
  /** Selected window target (page or webview); falls back deterministically when it disappears. */
  #activeTargetId: string | undefined
  /** Selected surface below the active window; undefined selects the window's root frame. */
  #activeSurfaceId: string | undefined
  readonly #surfacesByFrame = new Map<string, CdpSurfaceRecord>()
  readonly #surfacesById = new Map<string, CdpSurfaceRecord>()
  #nextSurfaceId = 0
  /** Per target: frame id → its main-world execution context id. */
  readonly #frameContexts = new Map<string, Map<string, number>>()
  /** Last discovered targets, so a reconnect can re-select the window by url/title. */
  #knownTargets: readonly CdpTargetInfo[] = []
  #reconnecting: Promise<void> | undefined
  readonly #reconnectListeners = new Set<() => void>()
  /** Serializes target changes so concurrent switch calls cannot interleave. */
  #windowSwitch = Promise.resolve()
  #disposed = false

  readonly #consoleBuffer: ConsoleEntry[] = []
  #consoleOverflow = 0
  readonly #dialogBuffer: DialogEvent[] = []
  #dialogOverflow = 0
  #dialogPolicy: DialogPolicy = { action: 'dismiss' }
  readonly #pendingDialogs = new Set<Promise<void>>()
  readonly #dialogClosedWaiters = new Map<
    string,
    Array<(params: DialogClosedParams | undefined) => void>
  >()

  /**
   * Network-capture state. The four Network listeners attach per page connection (in `#attachCapture`)
   * but stay inert until a filter is armed; `Network.enable`/`disable` is toggled per connection on
   * arm/stop. `#inflight` correlates a request across its CDP events (keyed by target+requestId) until
   * the terminal `loadingFinished`/`loadingFailed`. `#networkStubs` drives Fetch interception, attached
   * lazily on the first stub and `Fetch.disable`d when the last clears.
   */
  #networkFilter: NetworkCaptureFilter | null = null
  readonly #networkBuffer: NetworkEvent[] = []
  #networkOverflow = 0
  readonly #inflight = new Map<string, InflightRequest>()
  /** Stub responses for requests whose `requestWillBeSent` has not arrived yet, keyed like `#inflight`. */
  readonly #fulfilledAhead = new Map<string, FulfilledResponse>()
  #networkStubs: ActiveStub[] = []

  constructor(
    browser: CdpConnection,
    httpBase: string,
    deps: CdpSessionDeps,
    processControl: ProcessControl = { ownsProcess: false },
  ) {
    this.id = `cdp-${randomUUID()}`
    this.#browser = browser
    this.#httpBase = httpBase
    this.#deps = deps
    this.#processControl = processControl
    this.#watchBrowser(browser)
  }

  #watchBrowser(browser: CdpConnection): void {
    browser.on('Target.targetCreated', (params) => {
      if (this.#disposed || this.#browser !== browser) return
      const target = asCreatedWindowTarget(params, browser.url)
      if (target === undefined) return
      void this.connectionFor(target).catch(() => {
        // Best-effort: a target that refuses or vanishes must not break the session.
      })
    })
    browser.on('Target.targetDestroyed', (params) => {
      if (this.#disposed || this.#browser !== browser) return
      const targetId = destroyedTargetId(params)
      if (targetId === undefined) return
      this.#dropTarget(targetId)
    })
    browser.onClose(() => {
      // Browser endpoint gone → every page socket opened through it is gone too.
      if (this.#browser !== browser) return
      for (const conn of this.#pool.values()) conn.close()
      this.#pool.clear()
      for (const [id, entry] of this.#opening) {
        if (entry.browser !== browser) continue
        entry.dropped = true
        entry.conn?.close()
        this.#opening.delete(id)
      }
      this.#clearDialogClosedWaiters()
    })
  }

  /** Ask the browser endpoint to announce created and destroyed targets. Best-effort. */
  async enableTargetDiscovery(timeoutMs?: number): Promise<void> {
    if (this.#disposed || this.#browser.closed) return
    if (timeoutMs !== undefined && timeoutMs <= 0) return
    const defaultTimeout =
      this.#deps.defaultMethodTimeoutMs !== undefined && this.#deps.defaultMethodTimeoutMs > 0
        ? this.#deps.defaultMethodTimeoutMs
        : DISCOVERY_TIMEOUT_MS
    const budget = Math.min(DISCOVERY_TIMEOUT_MS, timeoutMs ?? DISCOVERY_TIMEOUT_MS, defaultTimeout)
    try {
      await this.#browser.send(
        'Target.setDiscoverTargets',
        { discover: true },
        { timeoutMs: Math.max(1, budget) },
      )
    } catch {
      // Best-effort: endpoints without the Target domain still work via /json/list.
    }
  }

  #sweepTargetRequests(targetId: string): void {
    const prefix = inflightTargetPrefix(targetId)
    for (const key of this.#inflight.keys()) {
      if (key.startsWith(prefix)) this.#inflight.delete(key)
    }
    for (const key of this.#fulfilledAhead.keys()) {
      if (key.startsWith(prefix)) this.#fulfilledAhead.delete(key)
    }
  }

  #clearDialogClosedWaiters(targetId?: string): void {
    if (targetId !== undefined) {
      const waiters = this.#dialogClosedWaiters.get(targetId)
      if (waiters === undefined) return
      this.#dialogClosedWaiters.delete(targetId)
      for (const waiter of waiters) waiter(undefined)
      return
    }
    for (const waiters of this.#dialogClosedWaiters.values()) {
      for (const waiter of waiters) waiter(undefined)
    }
    this.#dialogClosedWaiters.clear()
  }

  #trackDialog(promise: Promise<void>): void {
    const tracked = promise
      .catch(() => {})
      .finally(() => {
        this.#pendingDialogs.delete(tracked)
      })
    this.#pendingDialogs.add(tracked)
  }

  async #settlePendingDialogs(maxWaitMs = 200): Promise<void> {
    if (this.#pendingDialogs.size === 0) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, maxWaitMs)
      timer.unref?.()
      void Promise.allSettled([...this.#pendingDialogs]).then(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  /** Close any pooled or in-flight connection for a destroyed target so sockets do not leak. */
  #dropTarget(targetId: string): void {
    this.#clearDialogClosedWaiters(targetId)
    const conn = this.#pool.get(targetId)
    if (conn !== undefined) {
      this.#pool.delete(targetId)
      conn.close()
    }
    const opening = this.#opening.get(targetId)
    if (opening !== undefined) {
      opening.dropped = true
      opening.conn?.close()
      this.#opening.delete(targetId)
      if (opening.promise !== undefined) {
        void opening.promise.then(
          (opened) => {
            const isCurrent = this.#pool.get(targetId) === opened
            if (isCurrent) this.#pool.delete(targetId)
            opened.close()
            if (isCurrent || !this.#pool.has(targetId)) {
              this.#sweepTargetRequests(targetId)
            }
          },
          () => {
            if (!this.#pool.has(targetId)) {
              this.#sweepTargetRequests(targetId)
            }
          },
        )
      }
    }
    this.#sweepTargetRequests(targetId)
  }

  get launchSwitches(): readonly string[] | undefined {
    return this.#processControl.launchSwitches
  }

  get ownsProcess(): boolean {
    return this.#processControl.ownsProcess
  }

  /** Run `listener` after each successful reconnect of a dropped attach session. */
  onReconnect(listener: () => void): () => void {
    this.#reconnectListeners.add(listener)
    return () => {
      this.#reconnectListeners.delete(listener)
    }
  }

  /** Open (or reuse) the pooled connection for one page target. */
  async connectionFor(target: CdpTargetInfo): Promise<CdpConnection> {
    this.#requireRunning()
    const browserAtStart = this.#browser
    const existing = this.#pool.get(target.id)
    if (existing !== undefined && !existing.closed) return existing
    const inFlight = this.#opening.get(target.id)
    if (
      inFlight !== undefined &&
      !inFlight.dropped &&
      inFlight.browser === browserAtStart &&
      inFlight.promise !== undefined
    ) {
      return inFlight.promise
    }
    assertLoopbackAttachTarget(TRANSPORT_ID, { cdpUrl: target.webSocketDebuggerUrl })
    const entry: {
      readonly browser: CdpConnection
      dropped: boolean
      conn?: CdpConnection
      promise?: Promise<CdpConnection>
    } = { browser: browserAtStart, dropped: false }
    const isStale = (): boolean =>
      this.#disposed || this.#browser !== browserAtStart || this.#browser.closed || entry.dropped
    const abortOpen = (conn: CdpConnection): never => {
      if (this.#pool.get(target.id) === conn) this.#pool.delete(target.id)
      conn.close()
      this.#sweepTargetRequests(target.id)
      this.#requireRunning()
      throw new StagewrightError(
        'CDP_DISCONNECTED',
        `CDP target ${target.id} closed while connecting.`,
        { transport: TRANSPORT_ID, targetId: target.id },
      )
    }
    const opening = (async () => {
      const conn = await CdpConnection.open(target.webSocketDebuggerUrl, {
        ...(this.#deps.wsFactory !== undefined ? { factory: this.#deps.wsFactory } : {}),
        ...(this.#deps.defaultMethodTimeoutMs !== undefined
          ? { defaultTimeoutMs: this.#deps.defaultMethodTimeoutMs }
          : {}),
      })
      // A dispose, reconnect, or targetDestroyed while this open was in flight
      // means this socket must close immediately and never enter the pool.
      if (isStale()) abortOpen(conn)
      entry.conn = conn
      conn.onClose(() => {
        if (this.#pool.get(target.id) === conn) this.#pool.delete(target.id)
      })
      this.#trackFrameContexts(conn, target.id)
      let captureState: { networkEnabled: boolean; fetchEnabled: boolean } | undefined
      if (isWindowTarget(target)) {
        captureState = await this.#attachCapture(conn, target.id, isStale)
      } else {
        // An out-of-process iframe socket only drives frames; it does not join capture.
        await this.#safeSend(() => conn.enable('Runtime')).catch(() => undefined)
      }
      if (isStale()) abortOpen(conn)
      if (!conn.closed) {
        this.#pool.set(target.id, conn)
        if (
          captureState !== undefined &&
          (captureState.networkEnabled !== (this.#networkFilter !== null) ||
            captureState.fetchEnabled !== this.#networkStubs.length > 0)
        ) {
          await this.#reconcileCapture(conn, captureState, isStale)
          if (isStale()) abortOpen(conn)
        }
      }
      this.#requireRunning()
      return conn
    })()
    entry.promise = opening
    this.#opening.set(target.id, entry)
    try {
      return await opening
    } finally {
      if (this.#opening.get(target.id) === entry) {
        this.#opening.delete(target.id)
      }
    }
  }

  /** Record each frame's main-world context; `Runtime.enable` replays the existing ones. */
  #trackFrameContexts(conn: CdpConnection, targetId: string): void {
    const contexts = new Map<string, number>()
    this.#frameContexts.set(targetId, contexts)
    conn.on('Runtime.executionContextCreated', (params) => {
      const context = (params as { context?: { id?: unknown; auxData?: unknown } } | undefined)
        ?.context
      const aux = context?.auxData as { isDefault?: unknown; frameId?: unknown } | undefined
      if (aux?.isDefault !== true || typeof aux.frameId !== 'string') return
      if (typeof context?.id === 'number') contexts.set(aux.frameId, context.id)
    })
    conn.on('Runtime.executionContextDestroyed', (params) => {
      const id = (params as { executionContextId?: unknown } | undefined)?.executionContextId
      for (const [frameId, contextId] of contexts) {
        if (contextId === id) contexts.delete(frameId)
      }
    })
    conn.on('Runtime.executionContextsCleared', () => contexts.clear())
    conn.onClose(() => {
      if (this.#frameContexts.get(targetId) === contexts) this.#frameContexts.delete(targetId)
    })
  }

  /** Guard a best-effort CDP send so even a synchronous throw settles as a rejection. */
  #safeSend(run: () => Promise<unknown>): Promise<unknown> {
    try {
      return run()
    } catch (err) {
      return Promise.reject(err)
    }
  }

  /** Console + dialog + network capture for one target. Best-effort: enable failures are non-fatal. */
  async #attachCapture(
    conn: CdpConnection,
    targetId: string,
    isStale: () => boolean,
  ): Promise<{ networkEnabled: boolean; fetchEnabled: boolean }> {
    conn.on('Runtime.consoleAPICalled', (params) => {
      this.#pushConsole((params ?? {}) as ConsoleApiCalledParams, targetId)
    })
    conn.on('Page.javascriptDialogOpening', (params) => {
      this.#trackDialog(this.#handleDialog(conn, (params ?? {}) as DialogOpeningParams, targetId))
    })
    conn.on('Page.javascriptDialogClosed', (params) => {
      const waiters = this.#dialogClosedWaiters.get(targetId)
      const waiter = waiters?.shift()
      if (waiters !== undefined && waiters.length === 0) {
        this.#dialogClosedWaiters.delete(targetId)
      }
      waiter?.((params ?? {}) as DialogClosedParams)
    })
    // Network listeners attach unconditionally but stay inert until a filter is armed (they early-out
    // on a null filter), mirroring the Playwright transport's attached-but-inert pattern.
    conn.on('Network.requestWillBeSent', (p) => this.#onNetworkRequest(targetId, p))
    conn.on('Network.responseReceived', (p) => this.#onNetworkResponse(targetId, p))
    conn.on('Network.responseReceivedExtraInfo', (p) => this.#onNetworkExtraInfo(targetId, p))
    conn.on('Network.loadingFinished', (p) => {
      void this.#onNetworkFinished(conn, targetId, p).catch(() => {})
    })
    conn.on('Network.loadingFailed', (p) => {
      void this.#onNetworkFailed(conn, targetId, p).catch(() => {})
    })
    // Fetch interception listener for stubbing — inert until a stub is registered.
    conn.on('Fetch.requestPaused', (p) => {
      void this.#onFetchPaused(conn, targetId, p).catch(() => {})
    })
    const state = {
      networkEnabled: this.#networkFilter !== null,
      fetchEnabled: this.#networkStubs.length > 0,
    }
    const enables: Promise<unknown>[] = [
      this.#safeSend(() => conn.enable('Runtime')),
      this.#safeSend(() => conn.enable('Page')),
    ]
    // A page target opened while capture/stubbing is already armed must catch up, so a window opened
    // mid-capture is covered (the multi-window contract). Direct send (not the enable cache) so a
    // later re-arm after stopNetworkCapture re-enables the domain.
    if (state.networkEnabled) {
      enables.push(this.#safeSend(() => conn.send('Network.enable')))
    }
    if (state.fetchEnabled) {
      enables.push(this.#safeSend(() => this.#enableFetch(conn)))
    }
    // Capture is best-effort — a target that refuses an enable still evals.
    await Promise.allSettled(enables)
    await this.#reconcileCapture(conn, state, isStale)
    return state
  }

  /** Reconcile Network/Fetch domains when capture or stubs armed/disarmed mid-open. */
  async #reconcileCapture(
    conn: CdpConnection,
    state: { networkEnabled: boolean; fetchEnabled: boolean },
    isStale: () => boolean,
  ): Promise<void> {
    while (!isStale() && !conn.closed) {
      const wantNetwork = this.#networkFilter !== null
      const wantFetch = this.#networkStubs.length > 0
      if (wantNetwork === state.networkEnabled && wantFetch === state.fetchEnabled) return
      const ops: Promise<unknown>[] = []
      if (wantNetwork !== state.networkEnabled) {
        state.networkEnabled = wantNetwork
        ops.push(
          this.#safeSend(() => conn.send(wantNetwork ? 'Network.enable' : 'Network.disable')),
        )
      }
      if (wantFetch !== state.fetchEnabled) {
        state.fetchEnabled = wantFetch
        ops.push(
          this.#safeSend(() => (wantFetch ? this.#enableFetch(conn) : conn.send('Fetch.disable'))),
        )
      }
      await Promise.allSettled(ops)
    }
  }

  /** Enable the Fetch domain with a catch-all request-stage pattern for stub interception. */
  #enableFetch(conn: CdpConnection): Promise<unknown> {
    return conn.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
  }

  /** Append a captured network event, dropping the oldest when the per-session ring is full. */
  #pushNetwork(event: NetworkEvent): void {
    this.#networkBuffer.push(event)
    if (this.#networkBuffer.length > NETWORK_CAP) {
      this.#networkBuffer.shift()
      this.#networkOverflow += 1
    }
  }

  #onNetworkRequest(targetId: string, raw: unknown): void {
    const filter = this.#networkFilter
    if (filter === null) return
    const params = (raw ?? {}) as CdpRequestWillBeSent
    if (typeof params.requestId !== 'string') return
    const key = inflightKey(targetId, params.requestId)
    // Redirect (fold A): CDP re-fires requestWillBeSent with the same requestId carrying the prior
    // hop's redirectResponse. Record that completed hop before starting the redirected request.
    if (params.redirectResponse !== undefined) {
      const prior = this.#inflight.get(key)
      if (prior !== undefined) {
        this.#pushNetwork(buildRedirectEvent(prior, params.redirectResponse, Date.now()))
      }
    }
    const fulfilled = this.#fulfilledAhead.get(key)
    this.#fulfilledAhead.delete(key)
    const inflight = startInflight(targetId, params, filter)
    if (inflight === null) {
      this.#inflight.delete(key)
      return
    }
    if (fulfilled !== undefined) applyFulfilled(inflight, fulfilled)
    this.#inflight.set(key, inflight)
    // Evict the oldest record(s) if completion events never arrived for prior requests, so a
    // long-armed capture over a streaming/long-poll app cannot grow the map without bound. Map
    // iteration is insertion-ordered, so the first key is the oldest.
    while (this.#inflight.size > INFLIGHT_CAP) {
      const oldest = this.#inflight.keys().next().value
      if (oldest === undefined) break
      this.#inflight.delete(oldest)
    }
  }

  #onNetworkResponse(targetId: string, raw: unknown): void {
    if (this.#networkFilter === null) return
    const params = (raw ?? {}) as CdpResponseReceived
    const inflight = this.#inflight.get(inflightKey(targetId, params.requestId))
    if (inflight === undefined || params.response === undefined) return
    applyResponse(inflight, params.response)
  }

  #onNetworkExtraInfo(targetId: string, raw: unknown): void {
    if (this.#networkFilter === null) return
    const params = (raw ?? {}) as CdpResponseExtraInfo
    const inflight = this.#inflight.get(inflightKey(targetId, params.requestId))
    if (inflight === undefined) return
    mergeExtraInfoHeaders(inflight, params)
  }

  async #onNetworkFinished(conn: CdpConnection, targetId: string, raw: unknown): Promise<void> {
    const filter = this.#networkFilter
    if (filter === null) return
    const params = (raw ?? {}) as CdpLoadingFinished
    const key = inflightKey(targetId, params.requestId)
    const inflight = this.#inflight.get(key)
    if (inflight === undefined) return
    this.#inflight.delete(key)
    const plan = bodyCapturePlan(filter)
    const requestBody =
      plan !== null
        ? await this.#captureRequestBody(conn, params.requestId, inflight, plan)
        : undefined
    const responseBody =
      plan !== null
        ? await this.#captureResponseBody(conn, params.requestId, inflight, plan)
        : undefined
    // The body reads are awaits — re-check the armed filter before pushing so a capture stopped or
    // re-armed mid-read cannot land a ghost in the cleared buffer (the Playwright ghost-guard lesson).
    if (this.#networkFilter !== filter) return
    this.#pushNetwork(
      buildFinishedEvent(
        inflight,
        params,
        { request: requestBody, response: responseBody },
        Date.now(),
      ),
    )
  }

  async #onNetworkFailed(conn: CdpConnection, targetId: string, raw: unknown): Promise<void> {
    const filter = this.#networkFilter
    if (filter === null) return
    const params = (raw ?? {}) as CdpLoadingFailed
    const key = inflightKey(targetId, params.requestId)
    const inflight = this.#inflight.get(key)
    if (inflight === undefined) return
    this.#inflight.delete(key)
    const plan = bodyCapturePlan(filter)
    // A failed request still carries a request body (the POST payload), so capture it on this path too.
    const requestBody =
      plan !== null
        ? await this.#captureRequestBody(conn, params.requestId, inflight, plan)
        : undefined
    if (this.#networkFilter !== filter) return
    this.#pushNetwork(buildFailedEvent(inflight, params, requestBody, Date.now()))
  }

  /** Read + cap the request body, gated by the request content-type; returns undefined when absent. */
  async #captureRequestBody(
    conn: CdpConnection,
    requestId: string,
    inflight: InflightRequest,
    plan: BodyCapturePlan,
  ): Promise<
    Pick<NetworkEvent, 'requestBody' | 'requestBodyBytes' | 'requestBodyTruncated'> | undefined
  > {
    if (!inflight.requestHasPostData) return undefined
    if (
      !bodyContentTypeAllowed(
        headerValue(inflight.requestHeaders ?? {}, 'content-type'),
        plan.contentTypes,
      )
    ) {
      return undefined
    }
    let postData = inflight.requestPostData
    if (postData === undefined) {
      // fold B: a large request body is not inlined in requestWillBeSent — fetch it explicitly.
      try {
        const res = await conn.send<{ postData?: string }>('Network.getRequestPostData', {
          requestId,
        })
        postData = res.postData
      } catch {
        return undefined
      }
    }
    if (postData === undefined || postData === '') return undefined
    const captured = captureBodyField(Buffer.from(postData, 'utf8'), plan.mode, plan.maxBytes)
    return {
      ...(captured.body !== undefined ? { requestBody: captured.body } : {}),
      requestBodyBytes: captured.bytes,
      ...(captured.truncated ? { requestBodyTruncated: true } : {}),
    }
  }

  /** Read + cap the response body via Network.getResponseBody, gated by the response content-type. */
  async #captureResponseBody(
    conn: CdpConnection,
    requestId: string,
    inflight: InflightRequest,
    plan: BodyCapturePlan,
  ): Promise<
    Pick<NetworkEvent, 'responseBody' | 'responseBodyBytes' | 'responseBodyTruncated'> | undefined
  > {
    if (!bodyContentTypeAllowed(inflight.responseContentType, plan.contentTypes)) return undefined
    let buf: Buffer
    if (inflight.fulfilledBody !== undefined) {
      buf = inflight.fulfilledBody
    } else {
      try {
        const res = await conn.send<{ body?: string; base64Encoded?: boolean }>(
          'Network.getResponseBody',
          { requestId },
        )
        if (res.body === undefined) return undefined
        buf = Buffer.from(res.body, res.base64Encoded === true ? 'base64' : 'utf8')
      } catch {
        // The body may already be evicted — record the event WITHOUT a body rather than dropping it.
        return undefined
      }
    }
    const captured = captureBodyField(buf, plan.mode, plan.maxBytes)
    return {
      ...(captured.body !== undefined ? { responseBody: captured.body } : {}),
      responseBodyBytes: captured.bytes,
      ...(captured.truncated ? { responseBodyTruncated: true } : {}),
    }
  }

  async #onFetchPaused(conn: CdpConnection, targetId: string, raw: unknown): Promise<void> {
    const params = (raw ?? {}) as CdpRequestPaused
    const requestId = params.requestId
    let consumedFiniteStub = false
    try {
      this.#pruneExpiredStubs()
      const url = params.request.url
      const method = params.request.method
      const active = this.#networkStubs.find(
        (entry) => entry.remaining > 0 && matchesNetworkFilter({ url, method }, entry.stub),
      )
      if (active === undefined) {
        await conn.send('Fetch.continueRequest', { requestId })
        return
      }
      if (Number.isFinite(active.remaining)) {
        active.remaining -= 1
        consumedFiniteStub = true
      }
      if (active.stub.delayMs !== undefined && active.stub.delayMs > 0)
        await delay(active.stub.delayMs)
      if (active.stub.abort !== undefined) {
        await conn.send('Fetch.failRequest', {
          requestId,
          errorReason: mapAbortReason(active.stub.abort),
        })
        return
      }
      const fulfill = active.stub.fulfill ?? {}
      const headers = fetchHeaderEntries(fulfill)
      this.#recordFulfilled(targetId, params, fulfill, headers)
      await conn.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: fulfill.status ?? 200,
        ...(headers !== undefined ? { responseHeaders: headers } : {}),
        ...(fulfill.body !== undefined
          ? { body: Buffer.from(fulfill.body, 'utf8').toString('base64') }
          : {}),
      })
    } catch {
      // A handler that throws must still resolve the paused request, or the renderer hangs.
      try {
        await conn.send('Fetch.continueRequest', { requestId })
      } catch {
        // The request/connection may already be gone; nothing more to do.
      }
    } finally {
      this.#pruneExpiredStubs()
      // When a `times`-limited stub's last use empties the list, disarm Fetch so non-stubbed traffic
      // is no longer intercepted — mirroring the Playwright transport's auto-detach on natural expiry.
      if (consumedFiniteStub && this.#networkStubs.length === 0) {
        await this.#disableFetchOnAllPages()
      }
    }
  }

  /**
   * Record the response a stub is about to fulfil. Chromium can deliver `responseReceived` after
   * `loadingFinished`, or not at all, for a fulfilled request; the status we send is authoritative.
   */
  #recordFulfilled(
    targetId: string,
    paused: CdpRequestPaused,
    fulfill: NetworkStubResponse,
    headers: readonly { name: string; value: string }[] | undefined,
  ): void {
    const filter = this.#networkFilter
    const networkId = paused.networkId
    if (filter === null || networkId === undefined) return
    if (!matchesNetworkFilter({ url: paused.request.url, method: paused.request.method }, filter)) {
      return
    }
    const fulfilled: FulfilledResponse = {
      response: {
        status: fulfill.status ?? 200,
        ...(headers !== undefined
          ? { headers: Object.fromEntries(headers.map(({ name, value }) => [name, value])) }
          : {}),
      },
      ...(fulfill.body !== undefined ? { body: Buffer.from(fulfill.body, 'utf8') } : {}),
    }
    const key = inflightKey(targetId, networkId)
    const inflight = this.#inflight.get(key)
    if (inflight !== undefined) {
      applyFulfilled(inflight, fulfilled)
      return
    }
    this.#fulfilledAhead.set(key, fulfilled)
    while (this.#fulfilledAhead.size > INFLIGHT_CAP) {
      const oldest = this.#fulfilledAhead.keys().next().value
      if (oldest === undefined) break
      this.#fulfilledAhead.delete(oldest)
    }
  }

  /** `Fetch.disable` on every pooled page connection (idempotent; a gone target is benign). */
  async #disableFetchOnAllPages(): Promise<void> {
    for (const conn of this.#pool.values()) {
      try {
        await conn.send('Fetch.disable')
      } catch {
        // Disabling Fetch on an already-gone target is benign.
      }
    }
  }

  #pruneExpiredStubs(): void {
    this.#networkStubs = this.#networkStubs.filter((entry) => entry.remaining > 0)
  }

  #pushConsole(params: ConsoleApiCalledParams, windowId: string): void {
    const text = (params.args ?? [])
      .map(remoteObjectToText)
      .filter((t) => t !== '')
      .join(' ')
    this.#consoleBuffer.push({
      type: params.type ?? 'log',
      text,
      timestamp: Date.now(),
      windowId,
    })
    if (this.#consoleBuffer.length > CONSOLE_CAP) {
      this.#consoleBuffer.shift()
      this.#consoleOverflow += 1
    }
  }

  async #handleDialog(
    conn: CdpConnection,
    params: DialogOpeningParams,
    windowId: string,
  ): Promise<void> {
    const type = params.type ?? 'alert'
    const message = params.message ?? ''
    const defaultValue = params.defaultPrompt ?? ''
    const policy = this.#dialogPolicy
    const { action, promptText } = resolveDialogResponse(policy, type)
    if (policy.oneShot === true) {
      this.#dialogPolicy = { action: 'dismiss' }
    }

    let resolveClosed!: (closed: DialogClosedParams | undefined) => void
    const closedPromise = new Promise<DialogClosedParams | undefined>((resolve) => {
      resolveClosed = resolve
    })
    let closedSettled = false
    const onClosed = (closed: DialogClosedParams | undefined): void => {
      if (closedSettled) return
      closedSettled = true
      resolveClosed(closed)
    }
    const queue = this.#dialogClosedWaiters.get(windowId)
    if (queue !== undefined) queue.push(onClosed)
    else this.#dialogClosedWaiters.set(windowId, [onClosed])

    const removeWaiter = (): void => {
      const current = this.#dialogClosedWaiters.get(windowId)
      if (current !== undefined) {
        const idx = current.indexOf(onClosed)
        if (idx !== -1) current.splice(idx, 1)
        if (current.length === 0) this.#dialogClosedWaiters.delete(windowId)
      }
      onClosed(undefined)
    }

    let failed = false
    let caughtError: unknown
    try {
      await conn.send('Page.handleJavaScriptDialog', {
        accept: action === 'accept',
        ...(promptText !== undefined ? { promptText } : {}),
      })
    } catch (err) {
      failed = true
      caughtError = err
    }

    let event: DialogEvent
    if (!failed) {
      removeWaiter()
      event = {
        type,
        message,
        action,
        ...(defaultValue !== '' ? { defaultValue } : {}),
        ...(promptText !== undefined ? { promptText } : {}),
        timestamp: Date.now(),
        windowId,
      }
    } else {
      const errText = caughtError instanceof Error ? caughtError.message : String(caughtError)
      let resolved: DialogEvent | undefined
      if (
        type === 'beforeunload' &&
        /no dialog is showing|already closed|already handled/i.test(errText)
      ) {
        const closed = await new Promise<DialogClosedParams | undefined>((resolve) => {
          const timer = setTimeout(() => {
            removeWaiter()
            resolve(undefined)
          }, 50)
          timer.unref?.()
          void closedPromise.then((value) => {
            clearTimeout(timer)
            resolve(value)
          })
        })
        if (typeof closed?.result === 'boolean') {
          if (closed.result) {
            resolved = {
              type,
              message,
              action: 'accept',
              ...(action !== 'accept' ? { requestedAction: action } : {}),
              ...(defaultValue !== '' ? { defaultValue } : {}),
              timestamp: Date.now(),
              windowId,
            }
          } else if (action === 'dismiss') {
            resolved = {
              type,
              message,
              action: 'dismiss',
              ...(defaultValue !== '' ? { defaultValue } : {}),
              timestamp: Date.now(),
              windowId,
            }
          } else {
            resolved = {
              type,
              message,
              action: 'failed',
              requestedAction: action,
              error: 'Electron blocked beforeunload before CDP could accept it.',
              ...(defaultValue !== '' ? { defaultValue } : {}),
              timestamp: Date.now(),
              windowId,
            }
          }
        }
      } else {
        removeWaiter()
      }

      event = resolved ?? {
        type,
        message,
        action: 'failed',
        requestedAction: action,
        error: errText,
        ...(defaultValue !== '' ? { defaultValue } : {}),
        timestamp: Date.now(),
        windowId,
      }
    }

    this.#dialogBuffer.push(event)
    if (this.#dialogBuffer.length > DIALOG_CAP) {
      this.#dialogBuffer.shift()
      this.#dialogOverflow += 1
    }
  }

  #requireNotDisposed(): void {
    if (this.#disposed) {
      throw new StagewrightError('NOT_RUNNING', 'CDPTransport session has been disposed.', {
        transport: TRANSPORT_ID,
        sessionId: this.id,
      })
    }
  }

  // Buffered diagnostics stay readable after a disconnect; anything touching the app does not.
  #requireRunning(): void {
    this.#requireNotDisposed()
    if (this.#browser.closed) throw this.#disconnectedError()
  }

  #disconnectedError(): StagewrightError {
    if (this.#processControl.ownsProcess) {
      return new StagewrightError(
        'SESSION_DISCONNECTED',
        'The launched app closed its CDP connection; this session cannot be recovered.',
        { transport: TRANSPORT_ID, sessionId: this.id },
      )
    }
    return new StagewrightError('CDP_DISCONNECTED', 'CDP browser connection has closed.', {
      transport: TRANSPORT_ID,
      sessionId: this.id,
    })
  }

  /**
   * Before an app-touching call, reconnect an attach session whose browser socket dropped.
   * Launched sessions are not reconnected: their socket only drops when the owned process dies.
   */
  async #ensureConnected(): Promise<void> {
    this.#requireNotDisposed()
    if (!this.#browser.closed) return
    if (this.#processControl.ownsProcess) throw this.#disconnectedError()
    this.#reconnecting ??= this.#reconnect().finally(() => {
      this.#reconnecting = undefined
    })
    await this.#reconnecting
  }

  async #reconnect(): Promise<void> {
    const deadline = Date.now() + RECONNECT_BUDGET_MS
    let attempts = 0
    let lastCause: unknown
    while (attempts < RECONNECT_ATTEMPTS && Date.now() < deadline) {
      if (attempts > 0) {
        await delay(
          Math.min(RECONNECT_BACKOFF_MS * 2 ** (attempts - 1), Math.max(0, deadline - Date.now())),
        )
      }
      attempts += 1
      this.#requireNotDisposed()
      let browser: CdpConnection
      try {
        browser = await this.#openBrowser(Math.max(1, deadline - Date.now()))
      } catch (cause) {
        lastCause = cause
        continue
      }
      if (this.#disposed) {
        browser.close()
        this.#requireNotDisposed()
      }
      this.#browser = browser
      this.#watchBrowser(browser)
      const discoveryBudget = deadline - Date.now()
      if (discoveryBudget > 0) {
        await this.enableTargetDiscovery(discoveryBudget)
      }
      if (this.#disposed) {
        browser.close()
        this.#requireNotDisposed()
      }
      if (this.#browser !== browser || browser.closed) {
        lastCause = new Error('CDP browser connection closed during target discovery.')
        continue
      }
      await this.#restoreTargets()
      if (this.#disposed) {
        browser.close()
        this.#requireNotDisposed()
      }
      if (this.#browser !== browser || browser.closed) {
        lastCause = new Error('CDP browser connection closed while restoring targets.')
        continue
      }
      for (const listener of this.#reconnectListeners) {
        try {
          listener()
        } catch {
          // A reconnect observer must never fail the call that reconnected.
        }
      }
      return
    }
    throw new StagewrightError(
      'CDP_DISCONNECTED',
      `Lost the CDP connection to ${this.#httpBase} and could not reconnect after ${attempts} attempt(s); the app may have exited or closed its debugging port.`,
      {
        transport: TRANSPORT_ID,
        sessionId: this.id,
        attempts,
        ...(lastCause !== undefined
          ? {
              cause: lastCause instanceof Error ? lastCause.message : unknownToText(lastCause),
            }
          : {}),
      },
    )
  }

  /** Re-discover the browser endpoint; the previous URL is the fallback for cdpUrl-only hosts. */
  async #openBrowser(timeoutMs: number): Promise<CdpConnection> {
    let url = this.#browser.url
    try {
      const version = await this.#deps.fetchJson(
        `${this.#httpBase}/json/version`,
        Math.min(DISCOVERY_TIMEOUT_MS, timeoutMs),
      )
      const wsUrl = (version as { webSocketDebuggerUrl?: unknown } | null)?.webSocketDebuggerUrl
      if (typeof wsUrl === 'string' && wsUrl !== '') url = wsUrl
    } catch {
      // Keep the previous browser URL.
    }
    assertLoopbackAttachTarget(TRANSPORT_ID, { cdpUrl: url })
    return CdpConnection.open(url, {
      ...(this.#deps.wsFactory !== undefined ? { factory: this.#deps.wsFactory } : {}),
      ...(this.#deps.defaultMethodTimeoutMs !== undefined
        ? { defaultTimeoutMs: this.#deps.defaultMethodTimeoutMs }
        : {}),
      connectTimeoutMs: timeoutMs,
    })
  }

  /** Re-select the previous window (by id, then url/title) and re-open capture on every target. */
  async #restoreTargets(): Promise<void> {
    const previous = this.#knownTargets.find((target) => target.id === this.#activeTargetId)
    // Requests seen on the dropped sockets will never finish.
    this.#inflight.clear()
    let targets: readonly CdpTargetInfo[]
    try {
      targets = await this.#fetchTargets()
    } catch {
      // Discovery hiccups are tolerated here as at attach; the next listing retries.
      return
    }
    const restored =
      targets.find((target) => target.id === this.#activeTargetId) ??
      (previous === undefined
        ? undefined
        : (targets.find(
            (target) => target.url === previous.url && target.title === previous.title,
          ) ?? targets.find((target) => target.url === previous.url)))
    // A window restored under a new id belongs to a restarted app, so its old frames are gone.
    if (restored?.id !== this.#activeTargetId) this.#activeSurfaceId = undefined
    this.#activeTargetId = restored?.id
    await Promise.allSettled(targets.map((target) => this.connectionFor(target)))
  }

  /** Current renderer targets (page, webview, iframe) from the discovery endpoint. */
  async #listTargets(): Promise<readonly CdpTargetInfo[]> {
    await this.#ensureConnected()
    return this.#fetchTargets()
  }

  async #fetchTargets(): Promise<readonly CdpTargetInfo[]> {
    this.#requireRunning()
    let listed: unknown
    try {
      listed = await this.#deps.fetchJson(`${this.#httpBase}/json/list`, DISCOVERY_TIMEOUT_MS)
    } catch (cause) {
      throw new StagewrightError(
        'CDP_DISCONNECTED',
        `Could not list CDP targets at ${this.#httpBase}/json/list.`,
        { cause: cause instanceof Error ? cause.message : String(cause) },
      )
    }
    this.#requireRunning()
    const targets = asRendererTargets(listed)
    this.#knownTargets = targets
    return targets
  }

  /** Current window targets: pages and webview guests. */
  async #listWindowTargets(): Promise<readonly CdpTargetInfo[]> {
    return (await this.#listTargets()).filter(isWindowTarget)
  }

  /**
   * The selected window among `targets`. When it closed, the first window becomes active and the
   * surface selection resets to its root frame.
   */
  #selectWindow(targets: readonly CdpTargetInfo[]): CdpTargetInfo {
    const windows = targets.filter(isWindowTarget)
    const selected = windows.find((target) => target.id === this.#activeTargetId)
    if (selected !== undefined) return selected
    const fallback = windows[0]
    if (fallback === undefined) {
      throw new StagewrightError('REF_NOT_FOUND', 'No page targets are open in the attached app.', {
        transport: TRANSPORT_ID,
        sessionId: this.id,
      })
    }
    this.#activeTargetId = fallback.id
    this.#activeSurfaceId = undefined
    return fallback
  }

  async #activeTarget(): Promise<CdpTargetInfo> {
    // Renderer-implicit operations wait for an earlier switch to settle, so a
    // concurrent title/index lookup cannot send a later read to the old target.
    await this.#windowSwitch
    return this.#selectWindow(await this.#listTargets())
  }

  async #resolveTarget(ref: WindowRef): Promise<CdpTargetInfo> {
    const targets = await this.#listWindowTargets()
    if (targets.length === 0) {
      throw new StagewrightError('REF_NOT_FOUND', 'No page targets are open in the attached app.', {
        transport: TRANSPORT_ID,
        ref,
      })
    }
    if (ref.kind === 'index') {
      const target = targets[ref.index]
      if (target === undefined) {
        throw new StagewrightError(
          'REF_NOT_FOUND',
          `Window index ${ref.index} is out of range (have ${targets.length} targets).`,
          { transport: TRANSPORT_ID, ref },
        )
      }
      return target
    }
    if (ref.kind === 'title') {
      const matcher =
        ref.pattern instanceof RegExp
          ? ref.pattern
          : new RegExp(`^${ref.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)
      const matched = targets.find((t) => matcher.test(t.title))
      if (matched !== undefined) return matched
      throw new StagewrightError(
        'REF_NOT_FOUND',
        `No window matched title pattern ${String(ref.pattern)}.`,
        { transport: TRANSPORT_ID, ref },
      )
    }
    const byId = targets.find((t) => t.id === ref.id)
    if (byId !== undefined) return byId
    throw new StagewrightError(
      'REF_NOT_FOUND',
      `Window id "${ref.id}" did not match any CDP page target.`,
      { transport: TRANSPORT_ID, ref },
    )
  }

  async evaluate<T = unknown>(
    target: 'main' | 'renderer',
    body: string,
    arg?: unknown,
    opts: EvaluateOptions = {},
  ): Promise<T> {
    assertRendererPin(TRANSPORT_ID, target, opts.expectedSurfaceId)
    if (target === 'main') throw unsupported('evaluate(main)', 'supportsMainEval')
    await this.#ensureConnected()
    const renderer = await this.#activeRenderer(opts.expectedSurfaceId)
    // The socket and context are bound here, so a later switch cannot redirect this evaluation;
    // resolving them awaits, so re-read the live selection too.
    assertExpectedSurface(TRANSPORT_ID, opts.expectedSurfaceId, renderer.record.id)
    this.#assertPinned(opts.expectedSurfaceId)
    return this.#evalIn<T>(renderer, body, arg)
  }

  /** The pooled connection for the selected window target. */
  async #pageConnection(): Promise<CdpConnection> {
    const page = await this.#activeTarget()
    return this.connectionFor(page)
  }

  async reload(target: WindowRef, opts: ReloadOptions = {}): Promise<void> {
    await this.#ensureConnected()
    const conn = await this.connectionFor(await this.#resolveTarget(target))
    await conn.send('Page.reload', { ignoreCache: opts.ignoreCache === true })
  }

  async navigate(target: WindowRef, request: NavigateRequest): Promise<NavigateResult> {
    if (request.action === 'goto') {
      assertSafeNavigationUrl(request.url)
    }
    await this.#ensureConnected()
    const conn = await this.connectionFor(await this.#resolveTarget(target))
    if (request.action === 'goto') {
      const res = await conn.send<{ readonly errorText?: string }>('Page.navigate', {
        url: request.url,
      })
      if (typeof res.errorText === 'string' && res.errorText !== '') {
        return { navigated: false, errorText: res.errorText }
      }
      return { navigated: true }
    }
    const history = await conn.send<{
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
    await conn.send('Page.navigateToHistoryEntry', { entryId: entry.id })
    return { navigated: true }
  }

  /** The endpoint exposes no main process or Browser window domain; the page resizes itself. */
  async setWindowSize(target: WindowRef, request: WindowSizeRequest): Promise<WindowSizeResult> {
    await this.#ensureConnected()
    const conn = await this.connectionFor(await this.#resolveTarget(target))
    return evaluateExpression<WindowSizeResult>(conn, RENDERER_RESIZE_BODY, { request })
  }

  async screenshot(target: WindowRef, opts: ScreenshotOptions = {}): Promise<Buffer> {
    await this.#ensureConnected()
    const info = await this.#resolveTarget(target)
    const conn = await this.connectionFor(info)
    try {
      await conn.enable('Page')
    } catch {
      // captureScreenshot itself fails with a precise error if Page is unusable.
    }
    const result = await conn.send<{ readonly data?: string }>('Page.captureScreenshot', {
      format: opts.format ?? 'png',
      ...(opts.quality !== undefined ? { quality: opts.quality } : {}),
      ...(opts.clip !== undefined ? { clip: { ...opts.clip, scale: 1 } } : {}),
      ...(opts.fullPage === true ? { captureBeyondViewport: true } : {}),
    })
    if (typeof result.data !== 'string') {
      throw new StagewrightError('INTERNAL_ERROR', 'Page.captureScreenshot returned no data.', {
        transport: TRANSPORT_ID,
      })
    }
    return Buffer.from(result.data, 'base64')
  }

  async windowsList(): Promise<readonly WindowDescriptor[]> {
    const targets = await this.#listWindowTargets()
    const active = targets.length > 0 ? this.#selectWindow(targets) : undefined
    return targets.map((t, i) => ({
      id: t.id,
      index: i,
      title: t.title,
      ...(t.url !== '' ? { url: t.url } : {}),
      visible: true,
      focused: t.id === active?.id,
    }))
  }

  async activateWindow(target: WindowRef): Promise<WindowDescriptor> {
    const run = this.#windowSwitch.then(async () => {
      const selected = await this.#resolveTarget(target)
      this.#activeTargetId = selected.id
      this.#activeSurfaceId = undefined
      const targets = await this.#listWindowTargets()
      const index = targets.findIndex((candidate) => candidate.id === selected.id)
      if (index === -1) {
        throw new StagewrightError(
          'REF_NOT_FOUND',
          'Selected CDP target closed during activation.',
          {
            transport: TRANSPORT_ID,
            ref: target,
          },
        )
      }
      return {
        id: selected.id,
        index,
        title: selected.title,
        ...(selected.url !== '' ? { url: selected.url } : {}),
        visible: true,
        focused: true,
      }
    })
    this.#windowSwitch = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  // --- Surface targeting (ADR-029): /json/list targets plus per-target frame trees. ---

  async surfacesList(): Promise<readonly SurfaceDescriptor[]> {
    const targets = await this.#listTargets()
    if (targets.some(isWindowTarget)) this.#selectWindow(targets)
    const nodes = await this.#surfaceNodes(targets)
    const byFrame = new Map(nodes.map((node) => [node.frameId, node]))
    const children = new Map<string | undefined, SurfaceNode[]>()
    for (const node of nodes) {
      const parent =
        node.parentFrameId !== undefined && byFrame.has(node.parentFrameId)
          ? node.parentFrameId
          : undefined
      const siblings = children.get(parent) ?? []
      siblings.push(node)
      children.set(parent, siblings)
    }

    const live = new Set<string>()
    const ordered: CdpSurfaceRecord[] = []
    const visit = (node: SurfaceNode, parent: CdpSurfaceRecord | undefined): void => {
      if (live.has(this.#surfaceRecord(node.frameId).id)) return
      const record = this.#applyNode(node, parent)
      live.add(record.id)
      ordered.push(record)
      for (const child of children.get(node.frameId) ?? []) visit(child, record)
    }
    for (const root of children.get(undefined) ?? []) visit(root, undefined)
    // Nodes left unvisited form a parent cycle; list them as roots instead of inventing parentage.
    for (const node of nodes) visit(node, undefined)

    for (const record of this.#surfacesById.values()) {
      if (!live.has(record.id)) record.closed = true
    }
    return ordered.map((record) => this.#descriptor(record))
  }

  async activeSurface(): Promise<SurfaceDescriptor> {
    return this.#descriptor((await this.#activeSelection()).record)
  }

  async activateSurface(surfaceId: string): Promise<SurfaceDescriptor> {
    const run = this.#windowSwitch.then(async () => {
      const surfaces = await this.surfacesList()
      const selected = surfaces.find((surface) => surface.id === surfaceId)
      const record = this.#surfacesById.get(surfaceId)
      if (selected === undefined || record === undefined) {
        if (record !== undefined) {
          throw surfaceError(
            'SURFACE_CLOSED',
            surfaceId,
            `Surface "${surfaceId}" is no longer live.`,
          )
        }
        throw surfaceError(
          'SURFACE_NOT_FOUND',
          surfaceId,
          `Surface "${surfaceId}" was not observed in this session.`,
        )
      }
      if (
        !selected.capabilities.snapshot ||
        !selected.capabilities.interaction ||
        !selected.capabilities.rendererEval ||
        record.inputTargetId === undefined
      ) {
        throw surfaceError(
          'SURFACE_UNSUPPORTED',
          surfaceId,
          `Surface "${surfaceId}" cannot be driven through the CDP transport.`,
        )
      }
      this.#activeTargetId = record.inputTargetId
      this.#activeSurfaceId = record.id
      return this.#descriptor(record)
    })
    this.#windowSwitch = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** The record for `frameId`, minting a new opaque id the first time the frame is seen. */
  #surfaceRecord(frameId: string): CdpSurfaceRecord {
    const existing = this.#surfacesByFrame.get(frameId)
    if (existing !== undefined) return existing
    const record: CdpSurfaceRecord = {
      id: `${this.id}-surface-${this.#nextSurfaceId}`,
      frameId,
      kind: 'other',
      targetId: frameId,
      inputTargetId: undefined,
      parentId: undefined,
      title: undefined,
      url: undefined,
      originRelation: undefined,
      closed: false,
    }
    this.#nextSurfaceId += 1
    this.#surfacesByFrame.set(frameId, record)
    this.#surfacesById.set(record.id, record)
    return record
  }

  /** Refresh a record from one discovery node placed under `parent`. */
  #applyNode(node: SurfaceNode, parent: CdpSurfaceRecord | undefined): CdpSurfaceRecord {
    const record = this.#surfaceRecord(node.frameId)
    const windowRoot = node.targetType === 'page' || node.targetType === 'webview'
    record.kind =
      node.targetType === 'page' ? 'other' : node.targetType === 'webview' ? 'webview' : 'frame'
    record.targetId = node.targetId
    record.inputTargetId = windowRoot ? node.frameId : parent?.inputTargetId
    record.parentId = parent?.id
    record.title = node.title
    record.url = node.url
    record.originRelation =
      record.kind === 'frame' && node.url !== undefined
        ? originRelation(parent?.url, node.url)
        : undefined
    record.closed = false
    return record
  }

  /** Every target root plus each target's in-process frames, targets first on a duplicate id. */
  async #surfaceNodes(targets: readonly CdpTargetInfo[]): Promise<readonly SurfaceNode[]> {
    const trees = await Promise.all(targets.map((target) => this.#frameTree(target)))
    const nodes: SurfaceNode[] = targets.map((target) => ({
      frameId: target.id,
      targetId: target.id,
      targetType: target.type,
      ...(target.parentId !== undefined ? { parentFrameId: target.parentId } : {}),
      ...(target.title !== '' ? { title: target.title } : {}),
      ...(target.url !== '' ? { url: target.url } : {}),
    }))
    const seen = new Set(nodes.map((node) => node.frameId))
    targets.forEach((target, index) => {
      // Children of the root frame hang off the target id, which is the root frame's id.
      const visit = (tree: CdpFrameTree, parentFrameId: string): void => {
        for (const child of tree.childFrames ?? []) {
          const frameId = child.frame?.id
          if (frameId === undefined) continue
          if (!seen.has(frameId)) {
            seen.add(frameId)
            const url = frameUrl(child.frame)
            nodes.push({
              frameId,
              targetId: target.id,
              parentFrameId,
              ...(url !== undefined ? { url } : {}),
            })
          }
          visit(child, frameId)
        }
      }
      const tree = trees[index]
      if (tree !== undefined) visit(tree, target.id)
    })
    return nodes
  }

  /** The target's frame tree; undefined when the target refuses or closes mid-read. */
  async #frameTree(target: CdpTargetInfo): Promise<CdpFrameTree | undefined> {
    try {
      const conn = await this.connectionFor(target)
      const result = await conn.send<{ readonly frameTree?: CdpFrameTree }>('Page.getFrameTree')
      return result.frameTree
    } catch {
      this.#requireRunning()
      return undefined
    }
  }

  #descriptor(record: CdpSurfaceRecord): SurfaceDescriptor {
    const active =
      this.#activeSurfaceId ?? this.#surfacesByFrame.get(this.#activeTargetId ?? '')?.id
    return {
      id: record.id,
      kind: record.kind,
      ...(record.parentId !== undefined ? { parentId: record.parentId } : {}),
      ...(record.title !== undefined ? { title: record.title } : {}),
      ...(record.url !== undefined ? { url: record.url } : {}),
      active: record.id === active,
      capabilities: {
        snapshot: true,
        interaction: record.inputTargetId !== undefined,
        rendererEval: true,
      },
      ...(record.originRelation !== undefined ? { originRelation: record.originRelation } : {}),
    }
  }

  /**
   * The active window plus the selected surface below it. A closed window falls back as
   * {@link #selectWindow} does; a selected frame that is gone reports `SURFACE_CLOSED`.
   */
  async #activeSelection(expectedSurfaceId?: string): Promise<{
    readonly window: CdpTargetInfo
    readonly record: CdpSurfaceRecord
    readonly targets: readonly CdpTargetInfo[]
  }> {
    await this.#windowSwitch
    this.#assertPinned(expectedSurfaceId)
    const targets = await this.#listTargets()
    this.#assertPinned(expectedSurfaceId)
    const window =
      expectedSurfaceId === undefined
        ? this.#selectWindow(targets)
        : this.#pinnedWindow(targets, expectedSurfaceId)
    const root = this.#surfaceRecord(window.id)
    if (root.inputTargetId === undefined || root.closed) {
      // First sight of this window without a listing: describe it from its target alone.
      root.kind = window.type === 'webview' ? 'webview' : 'other'
      root.targetId = window.id
      root.inputTargetId = window.id
      root.closed = false
    }
    root.title = window.title !== '' ? window.title : undefined
    root.url = window.url !== '' ? window.url : undefined
    const selectedId = this.#activeSurfaceId
    if (selectedId === undefined || selectedId === root.id) return { window, record: root, targets }
    const record = this.#surfacesById.get(selectedId)
    if (record === undefined) {
      throw surfaceError(
        'SURFACE_NOT_FOUND',
        selectedId,
        `Surface "${selectedId}" was not observed in this session.`,
      )
    }
    if (record.closed || !(await this.#locateFrame(record, targets))) {
      record.closed = true
      throw surfaceError('SURFACE_CLOSED', selectedId, `Surface "${selectedId}" is no longer live.`)
    }
    return { window, record, targets }
  }

  /** A moved selection outranks the liveness of the surface it moved to. */
  #assertPinned(expectedSurfaceId: string | undefined): void {
    if (expectedSurfaceId === undefined) return
    const activeId =
      this.#activeSurfaceId ??
      (this.#activeTargetId === undefined
        ? undefined
        : this.#surfacesByFrame.get(this.#activeTargetId)?.id)
    if (activeId !== undefined) assertExpectedSurface(TRANSPORT_ID, expectedSurfaceId, activeId)
  }

  /** The selected window for a pinned call, which never falls back to another window. */
  #pinnedWindow(targets: readonly CdpTargetInfo[], expectedSurfaceId: string): CdpTargetInfo {
    const selected = targets.find(
      (target) => isWindowTarget(target) && target.id === this.#activeTargetId,
    )
    if (selected !== undefined) return selected
    throw surfaceError(
      'SURFACE_CLOSED',
      expectedSurfaceId,
      `Surface "${expectedSurfaceId}" is no longer live.`,
    )
  }

  /** Find the target now hosting `record`'s frame, following an in-process/OOPIF move. */
  async #locateFrame(
    record: CdpSurfaceRecord,
    targets: readonly CdpTargetInfo[],
  ): Promise<boolean> {
    const own = targets.find((target) => target.id === record.frameId)
    if (own !== undefined) {
      record.targetId = own.id
      record.url = own.url !== '' ? own.url : undefined
      return true
    }
    const candidates = [
      ...targets.filter((target) => target.id === record.targetId),
      ...targets.filter((target) => target.id !== record.targetId),
    ]
    for (const target of candidates) {
      const frame = findFrame(await this.#frameTree(target), record.frameId)
      if (frame !== undefined) {
        record.targetId = target.id
        record.url = frameUrl(frame.frame)
        return true
      }
    }
    return false
  }

  /** Resolve the selected surface to the sockets and context that drive it. */
  async #activeRenderer(expectedSurfaceId?: string): Promise<ActiveRenderer> {
    const { window, record, targets } = await this.#activeSelection(expectedSurfaceId)
    const input = await this.connectionFor(window)
    if (record.frameId === window.id) {
      return { record, conn: input, contextId: undefined, input, isRoot: true, targets }
    }
    const host = targets.find((target) => target.id === record.targetId)
    if (host === undefined) {
      throw surfaceError('SURFACE_CLOSED', record.id, `Surface "${record.id}" is no longer live.`)
    }
    const conn = await this.connectionFor(host)
    const contextId = record.frameId === host.id ? undefined : await this.#frameContext(record)
    return { record, conn, contextId, input, isRoot: false, targets }
  }

  /** The main-world context of an in-process frame, waiting briefly for one mid-navigation. */
  async #frameContext(record: CdpSurfaceRecord): Promise<number> {
    const deadline = Date.now() + FRAME_CONTEXT_WAIT_MS
    for (;;) {
      const contextId = this.#frameContexts.get(record.targetId)?.get(record.frameId)
      if (contextId !== undefined) return contextId
      if (Date.now() >= deadline) {
        throw surfaceError(
          'SURFACE_UNSUPPORTED',
          record.id,
          `Surface "${record.id}" has no JavaScript context yet; retry once the frame has loaded.`,
        )
      }
      await delay(FRAME_CONTEXT_POLL_MS)
      this.#requireRunning()
    }
  }

  /** Evaluate in the active renderer, retrying once if a navigation replaced the frame's context. */
  async #evalIn<T>(renderer: ActiveRenderer, body: string, arg?: unknown): Promise<T> {
    const { conn, contextId, record } = renderer
    if (contextId === undefined) return evaluateExpression<T>(conn, body, arg)
    try {
      return await evaluateExpression<T>(conn, body, arg, { contextId })
    } catch (err) {
      if (!(err instanceof StagewrightError) || !/Cannot find context/i.test(err.message)) {
        throw err
      }
      return evaluateExpression<T>(conn, body, arg, { contextId: await this.#frameContext(record) })
    }
  }

  /**
   * Offset of the active frame's viewport inside its input root: the frame owners' content boxes,
   * summed across each target boundary up to the window target.
   */
  async #frameOffset(
    renderer: ActiveRenderer,
  ): Promise<{ readonly x: number; readonly y: number }> {
    let x = 0
    let y = 0
    let current = renderer.record
    for (let depth = 0; current.frameId !== current.inputTargetId; depth++) {
      const parent =
        current.parentId !== undefined ? this.#surfacesById.get(current.parentId) : undefined
      const owner = renderer.targets.find((target) => target.id === parent?.targetId)
      const host = owner !== undefined ? this.#surfacesByFrame.get(owner.id) : undefined
      if (
        parent === undefined ||
        owner === undefined ||
        host === undefined ||
        depth > MAX_FRAME_DEPTH
      ) {
        throw surfaceError(
          'SURFACE_UNSUPPORTED',
          renderer.record.id,
          `Surface "${renderer.record.id}" has no resolvable position in its window.`,
        )
      }
      const conn = await this.connectionFor(owner)
      const frameOwner = await conn.send<{ readonly backendNodeId?: number }>('DOM.getFrameOwner', {
        frameId: current.frameId,
      })
      const box = await conn.send<{ readonly model?: { readonly content?: readonly number[] } }>(
        'DOM.getBoxModel',
        { backendNodeId: frameOwner.backendNodeId },
      )
      x += box.model?.content?.[0] ?? 0
      y += box.model?.content?.[1] ?? 0
      // getBoxModel already places the owner in its target's root viewport, so the walk continues
      // from that target's root frame rather than from each in-process ancestor.
      current = host
    }
    return { x, y }
  }

  /** Give a non-root frame keyboard focus so key events dispatched on its window reach it. */
  async #focusFrame(renderer: ActiveRenderer): Promise<void> {
    if (!renderer.isRoot) await this.#evalIn(renderer, 'window.focus(); return true')
  }

  async consoleLogs(): Promise<ConsoleLogsResult> {
    this.#requireNotDisposed()
    return { entries: [...this.#consoleBuffer], overflowed: this.#consoleOverflow }
  }

  async setDialogPolicy(policy: DialogPolicy): Promise<void> {
    await this.#ensureConnected()
    this.#dialogPolicy = copyDialogPolicy(policy)
  }

  async dialogEvents(opts: DialogEventsOptions = {}): Promise<DialogEventsResult> {
    this.#requireNotDisposed()
    await this.#settlePendingDialogs()
    const result: DialogEventsResult = {
      entries: [...this.#dialogBuffer],
      overflowed: this.#dialogOverflow,
      policy: copyDialogPolicy(this.#dialogPolicy),
    }
    if (opts.clear === true) {
      this.#dialogBuffer.length = 0
      this.#dialogOverflow = 0
    }
    return result
  }

  // --- Network seam: capture over the Network domain, stub over the Fetch domain. ---

  async startNetworkCapture(filter: NetworkCaptureFilter): Promise<void> {
    await this.#ensureConnected()
    this.#networkFilter = copyNetworkFilter(filter)
    this.#networkBuffer.length = 0
    this.#networkOverflow = 0
    this.#inflight.clear()
    this.#fulfilledAhead.clear()
    // Enable the Network domain on every pooled page connection (direct send, not the enable cache, so
    // a later re-arm after a disable re-enables). A future window is enabled in #attachCapture.
    for (const conn of this.#pool.values()) {
      try {
        await conn.send('Network.enable')
      } catch {
        // Best-effort: a target that refuses simply will not contribute events.
      }
    }
  }

  async networkEvents(opts: NetworkEventsOptions = {}): Promise<NetworkEventsResult> {
    this.#requireNotDisposed()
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
    await this.#ensureConnected()
    this.#networkFilter = null
    this.#networkBuffer.length = 0
    this.#networkOverflow = 0
    this.#inflight.clear()
    this.#fulfilledAhead.clear()
    for (const conn of this.#pool.values()) {
      try {
        await conn.send('Network.disable')
      } catch {
        // Disabling an already-gone target is benign.
      }
    }
  }

  async stubNetwork(stub: NetworkStub): Promise<void> {
    await this.#ensureConnected()
    this.#pruneExpiredStubs()
    const wasEmpty = this.#networkStubs.length === 0
    this.#networkStubs.push({ stub: copyNetworkStub(stub), remaining: stub.times ?? Infinity })
    if (wasEmpty) {
      for (const conn of this.#pool.values()) {
        try {
          await this.#enableFetch(conn)
        } catch {
          // Best-effort: a target that refuses Fetch.enable simply is not intercepted.
        }
      }
    }
  }

  async clearNetworkStubs(url?: string): Promise<void> {
    await this.#ensureConnected()
    this.#networkStubs =
      url === undefined ? [] : this.#networkStubs.filter((entry) => !entry.stub.urls.includes(url))
    if (this.#networkStubs.length === 0) {
      await this.#disableFetchOnAllPages()
    }
  }

  // --- Clock seam: declared honest-false (canControlClock). The Emulation.setVirtualTimePolicy model
  // cannot honestly support the whole seam (notably resume-to-real), so the seam stays unwired and
  // these reject NOT_IMPLEMENTED until a CDP clock increment lands (see ADR-017). ---

  installClock(_options?: ClockInstallOptions): Promise<void> {
    return Promise.reject(notImplemented('installClock'))
  }

  setFixedTime(_time: ClockTime): Promise<void> {
    return Promise.reject(notImplemented('setFixedTime'))
  }

  setSystemTime(_time: ClockTime): Promise<void> {
    return Promise.reject(notImplemented('setSystemTime'))
  }

  advanceClock(_ms: number): Promise<void> {
    return Promise.reject(notImplemented('advanceClock'))
  }

  runClockFor(_ms: number): Promise<void> {
    return Promise.reject(notImplemented('runClockFor'))
  }

  pauseClockAt(_time: ClockTime): Promise<void> {
    return Promise.reject(notImplemented('pauseClockAt'))
  }

  resumeClock(): Promise<void> {
    return Promise.reject(notImplemented('resumeClock'))
  }

  // --- Storage seam: cookies over the CDP Storage/Network domains + localStorage via DOMStorage. ---

  async getCookies(filter?: CookieFilter): Promise<readonly StorageCookie[]> {
    await this.#ensureConnected()
    const cookies =
      filter?.urls !== undefined
        ? await this.#cookiesForUrls(filter.urls)
        : await this.#allBrowserCookies()
    return filter?.name !== undefined ? cookies.filter((c) => c.name === filter.name) : cookies
  }

  async setCookie(cookie: StorageCookie): Promise<void> {
    await this.#ensureConnected()
    const conn = await this.#pageConnection()
    await conn.send('Network.setCookie', {
      name: cookie.name,
      value: cookie.value,
      ...(cookie.url !== undefined ? { url: cookie.url } : {}),
      ...(cookie.domain !== undefined ? { domain: cookie.domain } : {}),
      ...(cookie.path !== undefined ? { path: cookie.path } : {}),
      ...(cookie.expires !== undefined ? { expires: cookie.expires } : {}),
      ...(cookie.httpOnly !== undefined ? { httpOnly: cookie.httpOnly } : {}),
      ...(cookie.secure !== undefined ? { secure: cookie.secure } : {}),
      ...(cookie.sameSite !== undefined ? { sameSite: cookie.sameSite } : {}),
    })
  }

  async clearCookies(filter?: CookieFilter): Promise<void> {
    await this.#ensureConnected()
    const conn = await this.#pageConnection()
    if (filter === undefined || (filter.urls === undefined && filter.name === undefined)) {
      await conn.send('Network.clearBrowserCookies')
      return
    }
    // Delete each matching cookie precisely by name (+ its domain/path); CDP has no URL-filtered clear.
    for (const c of await this.getCookies(filter)) {
      await conn.send('Network.deleteCookies', {
        name: c.name,
        ...(c.domain !== undefined ? { domain: c.domain } : {}),
        ...(c.path !== undefined ? { path: c.path } : {}),
      })
    }
  }

  async storageSnapshot(): Promise<StorageSnapshot> {
    await this.#ensureConnected()
    const conn = await this.#pageConnection()
    const cookies = await this.#allBrowserCookies()
    // CDP sees the active page's origin only (Playwright's storageState covers every visited one). A
    // failure leaves localStorage empty; the cookies still return.
    const origins: { origin: string; localStorage: { name: string; value: string }[] }[] = []
    try {
      const local = await runDomStorage(
        (method, params) => conn.send(method, params),
        {},
        { area: 'local', op: 'items' },
      )
      origins.push({
        origin: local.origin,
        localStorage: (local.entries ?? []).map(([name, value]) => ({ name, value })),
      })
    } catch {
      // cookies are still returned without the localStorage half
    }
    return { cookies, origins }
  }

  async webStorage(request: WebStorageRequest): Promise<WebStorageResponse> {
    await this.#ensureConnected()
    const renderer = await this.#activeRenderer()
    return runDomStorage(
      (method, params) => renderer.conn.send(method, params),
      { frameId: renderer.record.frameId },
      request,
    )
  }

  /** All cookies in the attached browser context. Prefer the modern Storage domain; fall back to page cookies. */
  async #allBrowserCookies(): Promise<readonly StorageCookie[]> {
    try {
      const res = await this.#browser.send<{ cookies?: readonly CdpCookie[] }>(
        'Storage.getCookies',
        {},
      )
      return (res.cookies ?? []).map(cdpCookieToStorage)
    } catch {
      // Older runtimes may not expose Storage.getCookies on the browser endpoint. Keep the seam resolving
      // honestly by falling back to Network.getCookies for the active page/subframes.
      const conn = await this.#pageConnection()
      const res = await conn.send<{ cookies?: readonly CdpCookie[] }>('Network.getCookies', {})
      return (res.cookies ?? []).map(cdpCookieToStorage)
    }
  }

  /** URL-applicable cookies via the Network domain, preserving the explicit URL filter semantics. */
  async #cookiesForUrls(urls: readonly string[]): Promise<readonly StorageCookie[]> {
    const conn = await this.#pageConnection()
    const res = await conn.send<{ cookies?: readonly CdpCookie[] }>('Network.getCookies', {
      urls: [...urls],
    })
    return (res.cookies ?? []).map(cdpCookieToStorage)
  }

  // --- Native UI seam: not reachable over CDP (canAccessNativeUI: false). ---
  // The application menu lives in the Electron main-process Node context, which the remote-debugging
  // endpoint does not expose, so the seam stays honestly unimplemented.

  getApplicationMenu(): Promise<NativeMenu | null> {
    return Promise.reject(notImplemented('getApplicationMenu'))
  }
  invokeApplicationMenuItem(_path: readonly string[]): Promise<MenuInvokeResult> {
    return Promise.reject(notImplemented('invokeApplicationMenuItem'))
  }
  startNotificationCapture(_filter?: NotificationCaptureFilter): Promise<void> {
    return Promise.reject(notImplemented('startNotificationCapture'))
  }
  capturedNotifications(): Promise<readonly NativeNotification[]> {
    return Promise.reject(notImplemented('capturedNotifications'))
  }
  stopNotificationCapture(): Promise<void> {
    return Promise.reject(notImplemented('stopNotificationCapture'))
  }

  armFileDialogs(): Promise<FileDialogArmResult> {
    return Promise.reject(notImplemented('armFileDialogs'))
  }

  fileDialogEvents(): Promise<FileDialogState> {
    return Promise.reject(notImplemented('fileDialogEvents'))
  }

  disarmFileDialogs(): Promise<FileDialogState> {
    return Promise.reject(notImplemented('disarmFileDialogs'))
  }
  getTrays(): Promise<readonly NativeTray[] | null> {
    return Promise.reject(notImplemented('getTrays'))
  }
  invokeTrayEvent(_id: number, _event: TrayEventName): Promise<TrayInvokeResult | null> {
    return Promise.reject(notImplemented('invokeTrayEvent'))
  }

  // --- Interaction surface: Input.dispatch* synthesis (see cdp-interaction.ts). ---

  /**
   * Resolve a selector to its centre point on the active surface, in its window's viewport, with a
   * light actionability check. `force` bypasses the visibility/disabled refusals (the element must
   * still exist).
   */
  async #interactionPoint(
    selector: string,
    opts: InteractionOptions = {},
  ): Promise<{ readonly conn: CdpConnection; readonly x: number; readonly y: number }> {
    return this.#pointIn(await this.#activeRenderer(), selector, opts, false)
  }

  async #pointIn(
    renderer: ActiveRenderer,
    selector: string,
    opts: InteractionOptions,
    probe: boolean,
  ): Promise<{ readonly conn: CdpConnection; readonly x: number; readonly y: number }> {
    const point = await this.#evalIn<ResolvedPoint>(renderer, RESOLVE_POINT_BODY, {
      selector,
      probe,
    })
    if (point.status !== 'ok') throw statusToError(point.status, selector)
    if (opts.force !== true) {
      if (point.visible !== true) {
        throw new StagewrightError('ELEMENT_NOT_VISIBLE', `"${selector}" is not visible.`, {
          selector,
        })
      }
      if (point.disabled === true) {
        throw new StagewrightError('ELEMENT_DISABLED', `"${selector}" is disabled.`, { selector })
      }
    }
    const offset = renderer.isRoot ? { x: 0, y: 0 } : await this.#frameOffset(renderer)
    return { conn: renderer.input, x: (point.x ?? 0) + offset.x, y: (point.y ?? 0) + offset.y }
  }

  /**
   * Move the pointer onto `selector`. The browser routes input into an out-of-process frame by
   * frame positions it updates asynchronously, so right after a layout change a move can land in
   * the parent; for those frames a probe confirms the move reached the element, waiting a rendered
   * frame between tries. `force` skips the probe.
   */
  async #movePointer(selector: string, opts: InteractionOptions): Promise<PointerTarget> {
    const renderer = await this.#activeRenderer()
    const probed = opts.force !== true && renderer.conn !== renderer.input
    for (let attempt = 1; ; attempt++) {
      const point = await this.#pointIn(renderer, selector, opts, probed)
      await point.conn.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: point.x,
        y: point.y,
        button: 'none',
      })
      if (!probed) return { ...point, renderer, probed }
      // A missing probe (the frame navigated) cannot be checked, so it never fails the move.
      const seen = await this.#readProbe(renderer, false)
      if (seen === null || seen.moved) return { ...point, renderer, probed }
      if (attempt >= POINTER_SETTLE_ATTEMPTS) {
        await this.#readProbe(renderer, true)
        throw pointerNotDelivered(renderer, selector, attempt)
      }
      await evaluateExpression(renderer.input, NEXT_FRAME_BODY)
      this.#requireRunning()
    }
  }

  async #readProbe(renderer: ActiveRenderer, dispose: boolean): Promise<PointerProbeState | null> {
    return this.#evalIn<PointerProbeState | null>(renderer, POINTER_PROBE_BODY, { dispose })
  }

  /** Read and dispose the probe after a press; throw when it saw the press land elsewhere. */
  async #confirmPress(target: PointerTarget, selector: string): Promise<void> {
    if (!target.probed) return
    const seen = await this.#readProbe(target.renderer, true)
    if (seen !== null && !seen.down) throw pointerNotDelivered(target.renderer, selector, 1)
  }

  /** Focus `selector` in the renderer (eval focus tolerates offscreen/hidden elements). */
  async #focus(renderer: ActiveRenderer, selector: string): Promise<void> {
    const result = await this.#evalIn<{ readonly status: string }>(renderer, FOCUS_BODY, {
      selector,
    })
    if (result.status !== 'ok') throw statusToError(result.status, selector)
  }

  /** Dispatch one keyDown/keyUp pair for a parsed chord. */
  async #pressParsed(conn: CdpConnection, parsed: ParsedKey): Promise<void> {
    await conn.send('Input.dispatchKeyEvent', {
      type: parsed.text !== undefined ? 'keyDown' : 'rawKeyDown',
      modifiers: parsed.modifiers,
      key: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.windowsVirtualKeyCode,
      ...(parsed.text !== undefined ? { text: parsed.text, unmodifiedText: parsed.text } : {}),
      ...(parsed.commands !== undefined ? { commands: parsed.commands } : {}),
    })
    await conn.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: parsed.modifiers,
      key: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.windowsVirtualKeyCode,
    })
  }

  async click(selector: string, opts: ClickOptions = {}): Promise<void> {
    await this.#ensureConnected()
    const target = await this.#movePointer(selector, opts)
    const { conn, x, y } = target
    const button = opts.button ?? 'left'
    const clickCount = opts.clickCount ?? 1
    try {
      for (let i = 1; i <= clickCount; i++) {
        await conn.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x,
          y,
          button,
          clickCount: i,
        })
        await conn.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x,
          y,
          button,
          clickCount: i,
        })
      }
    } catch (err) {
      if (target.probed) await this.#readProbe(target.renderer, true).catch(() => null)
      throw err
    }
    await this.#confirmPress(target, selector)
  }

  async hover(selector: string, opts: InteractionOptions = {}): Promise<void> {
    await this.#ensureConnected()
    const target = await this.#movePointer(selector, opts)
    if (target.probed) await this.#readProbe(target.renderer, true)
  }

  async fill(selector: string, value: string, _opts: InteractionOptions = {}): Promise<void> {
    await this.#ensureConnected()
    const renderer = await this.#activeRenderer()
    const result = await this.#evalIn<{ readonly status: string }>(renderer, FILL_BODY, {
      selector,
      value,
    })
    if (result.status !== 'ok') throw statusToError(result.status, selector)
  }

  async press(key: string, opts: PressOptions = {}): Promise<void> {
    await this.#ensureConnected()
    const renderer = await this.#activeRenderer()
    if (opts.selector !== undefined) await this.#focus(renderer, opts.selector)
    else await this.#focusFrame(renderer)
    await this.#pressParsed(renderer.input, parseKeyChord(key, this.#deps.platform))
  }

  async typeText(text: string, opts: PressOptions = {}): Promise<void> {
    await this.#ensureConnected()
    const renderer = await this.#activeRenderer()
    if (opts.selector !== undefined) await this.#focus(renderer, opts.selector)
    else await this.#focusFrame(renderer)
    const conn = renderer.input
    for (const ch of text) {
      if (ch === '\n' || ch === '\r') {
        await this.#pressParsed(conn, parseKeyChord('Enter', this.#deps.platform))
        continue
      }
      await conn.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: ch,
        text: ch,
        unmodifiedText: ch,
      })
      await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch })
    }
  }

  async selectOption(
    selector: string,
    values: readonly string[],
    _opts: InteractionOptions = {},
  ): Promise<readonly string[]> {
    await this.#ensureConnected()
    const result = await this.#evalIn<{
      readonly status: string
      readonly selected?: readonly string[]
    }>(await this.#activeRenderer(), SELECT_OPTION_BODY, { selector, values })
    if (result.status !== 'ok') throw statusToError(result.status, selector)
    return result.selected ?? []
  }

  async setChecked(
    selector: string,
    checked: boolean,
    opts: InteractionOptions = {},
  ): Promise<void> {
    await this.#ensureConnected()
    const state = await this.#evalIn<{
      readonly status: string
      readonly checked?: boolean
      readonly disabled?: boolean
    }>(await this.#activeRenderer(), CHECKED_STATE_BODY, { selector })
    if (state.status !== 'ok') throw statusToError(state.status, selector)
    if (state.disabled === true && opts.force !== true) {
      throw new StagewrightError('ELEMENT_DISABLED', `"${selector}" is disabled.`, { selector })
    }
    // Already in the requested state — a real click would TOGGLE it wrong.
    if (state.checked === checked) return
    await this.click(selector, opts)
  }

  async setInputFiles(
    selector: string,
    paths: readonly string[],
    _opts: InteractionOptions = {},
  ): Promise<void> {
    await this.#ensureConnected()
    const renderer = await this.#activeRenderer()
    const conn = renderer.conn
    // DOM.querySelector cannot cross a shadow boundary or reach into an in-process frame. Resolve
    // refs and frame selectors to a remote element instead; other CSS keeps its existing DOM path.
    if (isRefSelector(selector) || renderer.contextId !== undefined) {
      const result = await conn.send<{
        readonly result?: { readonly objectId?: string }
        readonly exceptionDetails?: { readonly text?: string }
      }>('Runtime.evaluate', {
        expression: `(() => { ${TARGET_RESOLVER_FN} return __swQueryTarget(${JSON.stringify(selector)}); })()`,
        returnByValue: false,
        ...(renderer.contextId !== undefined ? { contextId: renderer.contextId } : {}),
      })
      const objectId = result.result?.objectId
      try {
        if (result.exceptionDetails !== undefined) {
          throw new StagewrightError(
            'EVAL_RUNTIME_ERROR',
            `Could not resolve the file input ref: ${result.exceptionDetails.text ?? 'evaluation threw'}`,
            { selector },
          )
        }
        if (objectId === undefined) throw statusToError('no-match', selector)
        await conn.send('DOM.setFileInputFiles', { files: [...paths], objectId })
      } finally {
        if (objectId !== undefined) {
          // Cleanup must not replace a set-files failure when a page is closing.
          await conn.send('Runtime.releaseObject', { objectId }).catch(() => {})
        }
      }
      return
    }
    try {
      await conn.enable('DOM')
    } catch {
      // DOM.getDocument below fails with a precise error if the domain is unusable.
    }
    const doc = await conn.send<{ readonly root?: { readonly nodeId?: number } }>(
      'DOM.getDocument',
      {},
    )
    const rootId = doc.root?.nodeId
    if (typeof rootId !== 'number') {
      throw new StagewrightError('INTERNAL_ERROR', 'DOM.getDocument returned no root node.', {
        transport: TRANSPORT_ID,
      })
    }
    const found = await conn.send<{ readonly nodeId?: number }>('DOM.querySelector', {
      nodeId: rootId,
      selector,
    })
    if (typeof found.nodeId !== 'number' || found.nodeId === 0) {
      throw new StagewrightError('SELECTOR_NO_MATCH', `"${selector}" matched no element.`, {
        selector,
      })
    }
    await conn.send('DOM.setFileInputFiles', { files: [...paths], nodeId: found.nodeId })
  }

  async dragTo(source: string, target: string, opts: InteractionOptions = {}): Promise<void> {
    await this.#ensureConnected()
    const from = await this.#movePointer(source, opts)
    await from.conn.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: from.x,
      y: from.y,
      button: 'left',
      clickCount: 1,
    })
    try {
      await this.#confirmPress(from, source)
      const to = await this.#interactionPoint(target, opts)
      await to.conn.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: to.x,
        y: to.y,
        button: 'left',
      })
      await to.conn.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: to.x,
        y: to.y,
        button: 'left',
        clickCount: 1,
      })
    } catch (err) {
      // The button is already synthesised DOWN; leaving it held would corrupt
      // every later pointer interaction on the page. Release where the drag
      // started, then surface the original failure.
      try {
        await from.conn.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: from.x,
          y: from.y,
          button: 'left',
          clickCount: 1,
        })
      } catch {
        // Releasing on a target that just died is best-effort.
      }
      throw err
    }
  }

  async scroll(opts: ScrollOptions = {}): Promise<void> {
    await this.#ensureConnected()
    const renderer = await this.#activeRenderer()
    if (opts.selector !== undefined) {
      const found = await this.#evalIn<boolean>(renderer, buildScrollIntoViewBody(), {
        selector: opts.selector,
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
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
    const centre = await this.#evalIn<{ readonly x: number; readonly y: number }>(
      renderer,
      VIEWPORT_CENTER_BODY,
    )
    const offset = renderer.isRoot ? { x: 0, y: 0 } : await this.#frameOffset(renderer)
    await renderer.input.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: centre.x + offset.x,
      y: centre.y + offset.y,
      deltaX: opts.dx ?? 0,
      deltaY: opts.dy ?? 0,
    })
  }

  /**
   * Bounded graceful stop: ask the app to exit via `Browser.close`; when the
   * call times out (a hung app) escalate to SIGKILL when the session owns a
   * packaged child or an attach supplied a pid.
   */
  async stopGracefully(opts: StopOptions): Promise<StopResult> {
    if (this.#disposed) return { escalated: false }
    this.#disposed = true
    let escalated = false
    if (opts.force === true) {
      escalated = await this.#killAndReap()
    } else {
      const budget = opts.timeoutMs ?? STOP_GRACEFUL_BUDGET_MS
      const deadline = Date.now() + budget
      try {
        await this.#browser.send('Browser.close', undefined, {
          timeoutMs: budget,
        })
      } catch (err) {
        // A socket that drops right after Browser.close IS a successful close.
        // Only a TIMEOUT means the app ignored the request — escalate when we
        // hold a pid; without one, releasing the connections is all CDP can do.
        if (err instanceof StagewrightError && err.code === 'CDP_TIMEOUT') {
          escalated = await this.#killAndReap()
        }
      }
      // An owned packaged process is not considered stopped merely because Browser.close replied
      // or dropped the socket. Wait for the actual child exit within the same bounded budget.
      if (
        !escalated &&
        this.#processControl.ownsProcess &&
        this.#processControl.waitForExit !== undefined
      ) {
        const exited = await this.#processControl.waitForExit(Math.max(0, deadline - Date.now()))
        if (!exited) escalated = await this.#killAndReap()
      }
    }
    this.#closeAll()
    this.#processControl.release?.()
    return { escalated }
  }

  async #kill(): Promise<boolean> {
    if (this.#processControl.kill === undefined) return false
    try {
      return await this.#processControl.kill()
    } catch {
      return false
    }
  }

  async #killAndReap(): Promise<boolean> {
    const killed = await this.#kill()
    if (
      killed &&
      this.#processControl.ownsProcess &&
      this.#processControl.waitForExit !== undefined
    ) {
      await this.#processControl.waitForExit(PROCESS_REAP_BUDGET_MS)
    }
    return killed
  }

  #closeAll(): void {
    this.#clearDialogClosedWaiters()
    for (const conn of this.#pool.values()) conn.close()
    this.#pool.clear()
    for (const entry of this.#opening.values()) {
      entry.dropped = true
      entry.conn?.close()
    }
    this.#opening.clear()
    this.#browser.close()
  }

  async dispose(): Promise<void> {
    // Idempotent — releases every pooled connection without touching the app.
    if (this.#disposed) return
    this.#disposed = true
    this.#closeAll()
  }

  async detach(): Promise<void> {
    if (this.#processControl.ownsProcess) {
      throw new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        'This CDP launch session owns the Electron process and cannot detach without stopping it.',
        { transport: TRANSPORT_ID, capability: 'detach' },
      )
    }
    // Ordinary CDP attach owns sockets, never the Electron process. `dispose` is exactly the
    // process-preserving detach operation for this session kind.
    await this.dispose()
  }

  async forceKill(): Promise<void> {
    await this.stopGracefully({ force: true })
  }
}
