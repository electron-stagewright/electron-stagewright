/**
 * Transport abstraction — the single contract every tool dispatches through.
 *
 * Domain contracts live in sibling modules (`types-capabilities.ts`, `types-lifecycle.ts`,
 * `types-observe.ts`, `types-interaction.ts`) and are re-exported here alongside
 * {@link TransportSession} and {@link ITransport}.
 *
 * @module
 */

export * from './types-capabilities.js'
export type * from './types-lifecycle.js'
export type * from './types-observe.js'
export type * from './types-interaction.js'

import type {
  SessionId,
  SurfaceDescriptor,
  TransportCapabilities,
  TransportId,
  WindowDescriptor,
  WindowRef,
} from './types-capabilities.js'
import type {
  AttachOptions,
  FileDialogArmResult,
  FileDialogResponse,
  FileDialogState,
  InjectOptions,
  LaunchOptions,
  NavigateRequest,
  NavigateResult,
  ReloadOptions,
  ScreenshotOptions,
  StopOptions,
  StopResult,
  WindowSizeRequest,
  WindowSizeResult,
} from './types-lifecycle.js'
import type {
  ConsoleLogsResult,
  ConsoleStream,
  DialogEventsOptions,
  DialogEventsResult,
  DialogPolicy,
  IpcChannel,
  NetworkCaptureFilter,
  NetworkEventsOptions,
  NetworkEventsResult,
  NetworkStub,
  ScreencastHandle,
  ScreencastListener,
  ScreencastOptions,
} from './types-observe.js'
import type {
  ClickOptions,
  ClockInstallOptions,
  ClockTime,
  CookieFilter,
  InteractionOptions,
  MenuInvokeResult,
  NativeMenu,
  NativeNotification,
  NativeTray,
  NotificationCaptureFilter,
  PressOptions,
  ScrollOptions,
  StorageCookie,
  StorageSnapshot,
  TrayEventName,
  TrayInvokeResult,
  TypeOutcome,
  WebStorageRequest,
  WebStorageResponse,
} from './types-interaction.js'

/** Options for {@link TransportSession.evaluate}. */
export interface EvaluateOptions {
  /**
   * Renderer only: run on the active surface only while it is this one, else reject with
   * `SURFACE_NOT_ACTIVE` (or the surface's closed/not-found error). Never changes the selection.
   * Honoured only where `capabilities.supportsPinnedEvaluate` is `true`.
   */
  readonly expectedSurfaceId?: string
  /**
   * Renderer only: use real timers and `Date` under a frozen page clock, where a waiting body would
   * hang. Never set it for user code. Ignored by transports that cannot control the clock.
   */
  readonly realTimers?: boolean
}

/**
 * A live session against an Electron app, returned by `launch`, `attach`, or
 * `inject`. Disposal is idempotent: calling `dispose()` twice MUST NOT throw,
 * and MUST NOT double-free underlying resources.
 */
export interface TransportSession {
  readonly id: SessionId
  readonly transport: TransportId
  /** True when this session launched and owns the Electron process; false for attach/inject. */
  readonly ownsProcess: boolean
  /**
   * Switches the transport itself added to a launched process (never caller args), so a second
   * instance can be spawned the same way. Absent for attach/inject.
   */
  readonly launchSwitches?: readonly string[] | undefined

  /** Evaluate a JavaScript body in the main process or a renderer. */
  evaluate<T = unknown>(
    target: 'main' | 'renderer',
    body: string,
    arg?: unknown,
    opts?: EvaluateOptions,
  ): Promise<T>

  /** Capture a screenshot of the given window. */
  screenshot(target: WindowRef, opts?: ScreenshotOptions): Promise<Buffer>

  /**
   * Optional: start streaming JPEG frames from a window via CDP `Page.startScreencast`.
   * Gated by `capabilities.canRecordVideo`.
   */
  startScreencast?(
    target: WindowRef,
    opts: ScreencastOptions,
    listener: ScreencastListener,
  ): Promise<ScreencastHandle>

  /** Reload the given window's page. Resolves once the reload is issued, not when it is ready. */
  reload(target: WindowRef, opts?: ReloadOptions): Promise<void>

  /**
   * Navigate the given window's page (goto/back/forward). Callers pass an absolute, validated URL
   * for `goto`. Resolves once the browser accepts or rejects the navigation (commit or error), not
   * after page load.
   */
  navigate(target: WindowRef, request: NavigateRequest): Promise<NavigateResult>

  /** Resize the given native window and resolve once its size settles. */
  setWindowSize(target: WindowRef, request: WindowSizeRequest): Promise<WindowSizeResult>

  /** Enumerate the current windows. */
  windowsList(): Promise<readonly WindowDescriptor[]>

  /**
   * Select the renderer window used by subsequent window-implicit operations
   * (evaluate, interaction, snapshot reads, and scrolling). This changes the
   * Stagewright target; a transport may additionally request native focus, but
   * callers must not depend on foreground OS-window activation.
   */
  activateWindow(target: WindowRef): Promise<WindowDescriptor>

  /** Enumerate renderer surfaces in parent-first order for explicit selection. */
  surfacesList(): Promise<readonly SurfaceDescriptor[]>

  /** Read the current implicit renderer target. */
  activeSurface(): Promise<SurfaceDescriptor>

  /** Select one live renderer surface by its opaque session-local identifier. */
  activateSurface(surfaceId: string): Promise<SurfaceDescriptor>

  /** Read the session's rolling console buffer (oldest first) plus the dropped-entry count. */
  consoleLogs(): Promise<ConsoleLogsResult>

  /**
   * Arm the auto-responder for native JS dialogs. The policy takes effect for the
   * NEXT dialog onward; it does not retroactively change already-handled dialogs.
   */
  setDialogPolicy(policy: DialogPolicy): Promise<void>

  /**
   * Read the captured dialog events (oldest first), the dropped-entry count, and
   * the active policy. Pass `{ clear: true }` to flush the buffer after reading.
   */
  dialogEvents(opts?: DialogEventsOptions): Promise<DialogEventsResult>

  // --- Network capture surface (requires `capabilities.canIntercept`) ---
  // Capture is ARMED (unlike the always-on console/dialog buffers): listeners only record once a
  // filter is set. A transport that cannot capture rejects these with `NOT_IMPLEMENTED`.

  /**
   * Arm network capture for the requests matching `filter` (an explicit URL allowlist + optional
   * method filter). Attaches to the current and future windows; re-arming replaces the filter and
   * resets the buffer. The capturing plugin tracks the per-session capture lifecycle on top of this.
   */
  startNetworkCapture(filter: NetworkCaptureFilter): Promise<void>

  /**
   * Read the captured network events (oldest first) plus the dropped-entry count. Pass
   * `{ clear: true }` to flush the buffer after reading. Returns an empty buffer when not capturing.
   */
  networkEvents(opts?: NetworkEventsOptions): Promise<NetworkEventsResult>

  /** Disarm network capture and clear its buffer. Safe to call when not capturing (a no-op). */
  stopNetworkCapture(): Promise<void>

  // --- Network stubbing surface (requires `capabilities.canIntercept`) ---
  // The MODIFY half of "intercept": a registered stub fulfills or aborts the requests matching its
  // allowlist. Independent of capture (a stubbed request is still captured). A transport that cannot
  // intercept rejects these with `NOT_IMPLEMENTED`.

  /**
   * Register a network stub on the current and future windows. A request matching the stub's allowlist
   * is fulfilled with its canned response (or aborted). Multiple stubs may be active; the first
   * registered match wins. Registering does not affect non-matching traffic.
   */
  stubNetwork(stub: NetworkStub): Promise<void>

  /**
   * Remove network stubs and restore live traffic — every stub, or only those whose allowlist includes
   * `url` (exact match) when given. Idempotent: safe to call when nothing is stubbed.
   */
  clearNetworkStubs(url?: string): Promise<void>

  // --- Clock control surface (requires `capabilities.canControlClock`) ---
  // Deterministic virtual time: install a fake clock, freeze it, and advance it to fire the app's
  // timers on demand. A transport that cannot control the clock rejects these with `NOT_IMPLEMENTED`.

  /**
   * Install a fake clock over the renderer's `Date` / `setTimeout` / `setInterval`, optionally at a
   * given start instant. Required before any other clock op. Re-installing replaces the fake clock.
   */
  installClock(options?: ClockInstallOptions): Promise<void>

  /**
   * Pin the clock to `time` and hold the timer queue there: `Date.now()` returns it and timers do NOT
   * auto-fire until {@link TransportSession.advanceClock}, {@link TransportSession.runClockFor}, or
   * {@link TransportSession.resumeClock} moves time again. The "stop the world" mode.
   */
  setFixedTime(time: ClockTime): Promise<void>

  /**
   * Set the clock to `time` and resume real-time progression from there. This shifts what the app sees
   * as the current time without immediately firing timers due before that instant.
   */
  setSystemTime(time: ClockTime): Promise<void>

  /**
   * Jump the clock forward by `ms`, firing every timer due in that window in order (then stopping at
   * the destination). The deterministic way to trigger time-based UI without real waiting.
   */
  advanceClock(ms: number): Promise<void>

  /**
   * Tick the clock forward by `ms`, firing timers at each interval as they come due (unlike
   * {@link TransportSession.advanceClock}, which jumps). Use for tight timer loops that re-schedule.
   */
  runClockFor(ms: number): Promise<void>

  /**
   * Fast-forward to `time` firing the timers due up to it, then HOLD there (a frozen pause at a future
   * instant). Combines advance + freeze in one step.
   */
  pauseClockAt(time: ClockTime): Promise<void>

  /** Resume the real clock (timers advance with real wall-clock time again). */
  resumeClock(): Promise<void>

  // --- Storage surface (requires `capabilities.canAccessStorage`) ---
  // Read and seed the app's cookies + read the storage snapshot, the no-eval way to set up and assert
  // persisted state. A transport that cannot access storage rejects these with `NOT_IMPLEMENTED`.

  /** Read the app's cookies, optionally narrowed by `filter` (URL and/or name). */
  getCookies(filter?: CookieFilter): Promise<readonly StorageCookie[]>

  /** Add or overwrite one cookie. The cookie MUST carry a `url` or a `domain` (Playwright requires one). */
  setCookie(cookie: StorageCookie): Promise<void>

  /** Clear cookies — all of them, or only those matching `filter` (URL and/or name). Idempotent. */
  clearCookies(filter?: CookieFilter): Promise<void>

  /** Read a point-in-time {@link StorageSnapshot} — every cookie plus each visited origin's localStorage. */
  storageSnapshot(): Promise<StorageSnapshot>

  /** Read or change the active surface's localStorage / sessionStorage without running page JS. */
  webStorage(request: WebStorageRequest): Promise<WebStorageResponse>

  // --- Native UI surface (requires `capabilities.canAccessNativeUI`) ---
  // Read and invoke the app's native chrome (the application menu + system trays) from the main process,
  // the no-eval way to assert native-UI state and trigger menu/tray actions. A transport that cannot reach
  // the main process rejects these with `NOT_IMPLEMENTED`.

  /** Read the app's application menu ({@link NativeMenu}), or `null` when the app has none set. */
  getApplicationMenu(): Promise<NativeMenu | null>

  /**
   * Invoke an application-menu item by its label/role `path` (each segment matched by label OR role).
   * Fires the app's own `click` handler; see {@link MenuInvokeResult} for the success/refusal outcomes.
   */
  invokeApplicationMenuItem(path: readonly string[]): Promise<MenuInvokeResult>

  /**
   * Arm notification capture: install a main-process hook that records each notification the app shows
   * (`new Notification(...).show()`), optionally narrowed by `filter`. Idempotent re-arm is the caller's
   * concern (the plugin refuses a double-arm). Subsequent shows accumulate until {@link stopNotificationCapture}.
   */
  startNotificationCapture(filter?: NotificationCaptureFilter): Promise<void>

  /** Read the notifications recorded since {@link startNotificationCapture}, oldest first. */
  capturedNotifications(): Promise<readonly NativeNotification[]>

  /** Disarm notification capture: restore the original `Notification.show` and drop the buffer. Idempotent. */
  stopNotificationCapture(): Promise<void>

  /**
   * Answer the app's native open/save file dialogs from a FIFO queue (ADR-019 amendment). Without
   * `append`, the queue and the recorded events start over. Gated by `canAccessNativeUI`.
   */
  armFileDialogs(
    responses: readonly FileDialogResponse[],
    opts?: { readonly append?: boolean },
  ): Promise<FileDialogArmResult>

  /** The dialogs answered since the last arm, and the answers still queued. */
  fileDialogEvents(): Promise<FileDialogState>

  /** Let dialogs reach the OS again; returns the dialogs answered and clears them. */
  disarmFileDialogs(): Promise<FileDialogState>

  /**
   * Read the app's system-tray icons ({@link NativeTray}) from the main process. Requires the session to
   * have been launched with `instrumentNative` (trays have no registry and are created at startup):
   * resolves `null` when the session was NOT instrumented (the plugin maps that to a distinct error), an
   * empty array when instrumented but no tray exists, otherwise the trays. A transport that cannot
   * instrument rejects with `NOT_IMPLEMENTED`.
   */
  getTrays(): Promise<readonly NativeTray[] | null>

  /**
   * Fire a tray interaction event (`click` / `right-click` / `double-click`, …) on the tray with `id`
   * (from {@link getTrays}), running the app's own `tray.on(event, …)` handler — the act half of the tray
   * surface. Like {@link getTrays} it requires the session to have been launched with `instrumentNative`:
   * resolves `null` when NOT instrumented (the plugin maps that to a distinct error), otherwise a
   * {@link TrayInvokeResult}. A transport that cannot instrument rejects with `NOT_IMPLEMENTED`.
   */
  invokeTrayEvent(id: number, event: TrayEventName): Promise<TrayInvokeResult | null>

  // --- Interaction surface (requires `capabilities.supportsInteraction`) ---
  // All operate on the active/default window with real user input. Transports
  // that cannot interact reject these with `NOT_IMPLEMENTED`.

  /** Click an element matched by `selector`. Supports button + multi-click via {@link ClickOptions}. */
  click(selector: string, opts?: ClickOptions): Promise<void>

  /** Set the value of a text input / textarea matched by `selector` (fires input events). */
  fill(selector: string, value: string, opts?: InteractionOptions): Promise<void | TypeOutcome>

  /** Hover the element matched by `selector`. */
  hover(selector: string, opts?: InteractionOptions): Promise<void>

  /** Press a key (e.g. `'Enter'`, `'Control+A'`); focuses `opts.selector` first when given. */
  press(key: string, opts?: PressOptions): Promise<void>

  /**
   * Type `text` as real per-character keystrokes (fires keydown/keypress/input/keyup
   * for each char), unlike {@link fill} which sets `.value` and fires a single input
   * event. Focuses `opts.selector` first when given; otherwise types into the active
   * element. Use this for inputs with per-keystroke handlers (editors, autocompletes).
   */
  typeText(text: string, opts?: PressOptions): Promise<void | TypeOutcome>

  /** Select option(s) by value in a `<select>` matched by `selector`. Returns the selected values. */
  selectOption(
    selector: string,
    values: readonly string[],
    opts?: InteractionOptions,
  ): Promise<readonly string[]>

  /** Check or uncheck a checkbox / radio matched by `selector`. */
  setChecked(selector: string, checked: boolean, opts?: InteractionOptions): Promise<void>

  /** Set the files of a file input matched by `selector` (absolute paths). */
  setInputFiles(
    selector: string,
    paths: readonly string[],
    opts?: InteractionOptions,
  ): Promise<void>

  /** Drag the element matched by `source` onto the element matched by `target`. */
  dragTo(source: string, target: string, opts?: InteractionOptions): Promise<void>

  /** Scroll an element into view (`opts.selector`) or the page by a wheel delta (`dx`/`dy`). */
  scroll(opts: ScrollOptions): Promise<void>

  /**
   * Release this session without requesting application shutdown. Only sessions
   * attached to an already-running app may support this; launch-owned sessions
   * reject with TRANSPORT_UNSUPPORTED and remain usable until an explicit stop.
   */
  detach(): Promise<void>

  /**
   * Optional: observe transparent reconnects of a dropped connection. The server uses it to drop
   * state that may not survive one, such as stored snapshots. Returns the unsubscribe function.
   */
  onReconnect?(listener: () => void): () => void

  readonly ipc: IpcChannel
  readonly console: ConsoleStream

  /**
   * Release session resources. Safe to call multiple times — the second and
   * subsequent invocations are no-ops. After dispose, every other method on
   * this session MUST throw `NOT_RUNNING`.
   */
  dispose(): Promise<void>
}

/**
 * The single contract every tool dispatches through. Three concrete
 * implementations exist: PlaywrightElectronTransport, CDPTransport,
 * InjectorTransport.
 */
export interface ITransport {
  readonly id: TransportId
  readonly capabilities: TransportCapabilities

  /** Spawn a new Electron app. */
  launch(opts: LaunchOptions): Promise<TransportSession>

  /** Connect to an already-running Electron app exposing a debug port. */
  attach(opts: AttachOptions): Promise<TransportSession>

  /** Inject a Node Inspector into a running Electron process that lacks one. */
  inject(opts: InjectOptions): Promise<TransportSession>

  /**
   * Gracefully shut down the session, escalating to SIGKILL when the graceful
   * close exceeds its budget (see {@link StopOptions.timeoutMs}). The result
   * reports whether escalation happened.
   */
  stop(session: TransportSession, opts?: StopOptions): Promise<StopResult>

  /** Forcefully kill the underlying process and release the session. */
  forceKill(session: TransportSession): Promise<void>
}
