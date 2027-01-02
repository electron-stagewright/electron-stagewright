/**
 * Transport interaction, virtual clock, storage, and native UI contracts.
 *
 * @module
 */

/**
 * Common options for interaction methods. `selector` is a CSS or text selector
 * the tool layer has already resolved (a snapshot `ref` becomes
 * `[data-sw-ref="<ref>"]` before reaching the transport).
 */
export interface InteractionOptions {
  /**
   * Bypass actionability checks (visibility, enabled, stable, receives-events).
   * Default false — the transport waits for the element to be actionable and
   * surfaces a failure the tool maps to `ELEMENT_DISABLED` / `ELEMENT_NOT_VISIBLE`.
   */
  readonly force?: boolean
  /** Max wait for the element to become actionable, in ms. */
  readonly timeoutMs?: number
}

/** Options for {@link TransportSession.press} and {@link TransportSession.typeText}. */
export interface PressOptions {
  /** When set, focus this element before pressing the key / typing; otherwise act globally. */
  readonly selector?: string
  /**
   * Bypass actionability checks on `selector` (visibility/stability). Default false. Set
   * true only for offscreen / aria-hidden inputs that really accept keyboard input. Modern
   * code-editor hidden hosts can swallow text; use `electron_type_into_editor` on the visible
   * editor content area instead. No effect when `selector` is absent (global keystrokes).
   */
  readonly force?: boolean
  /** Max wait for the element to receive the key / text, in ms. */
  readonly timeoutMs?: number
}

/** Options for {@link TransportSession.press} (extends {@link PressOptions} with dispatch target). */
export interface KeyPressOptions extends PressOptions {
  /** `'page'` (default) sends to the renderer; `'window'` dispatches native menu shortcuts. */
  readonly target?: 'page' | 'window'
}

/** Outcome returned by {@link TransportSession.press} when `target: 'window'`. */
export interface KeyPressOutcome {
  /** The matched enabled application menu item, or `null` when no menu accelerator matched. */
  readonly menuItem: {
    readonly label: string
    readonly role?: string
    readonly accelerator?: string
  } | null
}

/** Returned by a fill or type whose effect cannot be checked because the page clock is held. */
export interface TypeOutcome {
  readonly effectVerified: false
}

/**
 * Options for {@link TransportSession.click}. Extends the common actionability
 * options with pointer-button selection and multi-click support, so one `click`
 * method covers right-click (context menus) and double-click (click-to-edit)
 * without separate transport methods.
 */
export interface ClickOptions extends InteractionOptions {
  /** Which mouse button to use. Defaults to `'left'`. */
  readonly button?: 'left' | 'right' | 'middle'
  /** Number of sequential clicks (2 for a double-click). Defaults to 1; must be a positive integer. */
  readonly clickCount?: number
}

/** Options for {@link TransportSession.scroll}. */
export interface ScrollOptions {
  /** When set, scroll this element into view (centred). */
  readonly selector?: string
  /** Horizontal wheel delta in CSS pixels (used when `selector` is omitted). */
  readonly dx?: number
  /** Vertical wheel delta in CSS pixels (used when `selector` is omitted). */
  readonly dy?: number
  /** Max wait for the element, in ms. */
  readonly timeoutMs?: number
}

/**
 * An instant for the clock seam — epoch milliseconds (a number) or an ISO-8601 string (e.g.
 * `'2026-01-01T00:00:00Z'`). Both are JSON-serialisable; the transport parses either.
 */
export type ClockTime = number | string

/** Options for {@link TransportSession.installClock}. */
export interface ClockInstallOptions {
  /**
   * The instant the installed fake clock starts at. When omitted, the clock installs at the current
   * real time under the transport's fake-clock controller. Use `setFixedTime` / `pauseClockAt` to
   * hold time, or `resumeClock` to let it progress with real wall-clock time.
   */
  readonly time?: ClockTime
}

/**
 * One HTTP cookie, as read from / written to the app's storage. JSON-serialisable: `expires` is epoch
 * SECONDS (a number; `-1`/absent means a session cookie), never a `Date`. The cookie VALUE can carry a
 * secret (an auth token), so the storage plugin redacts it by default before it reaches the agent.
 */
export interface StorageCookie {
  readonly name: string
  readonly value: string
  /** Cookie domain (e.g. `app.example.com`); set this OR `url` when writing. */
  readonly domain?: string
  readonly path?: string
  /** Expiry in epoch SECONDS; absent or `-1` is a session cookie. */
  readonly expires?: number
  readonly httpOnly?: boolean
  readonly secure?: boolean
  readonly sameSite?: 'Strict' | 'Lax' | 'None'
  /** A URL the cookie applies to; set this OR `domain`+`path` when writing. */
  readonly url?: string
}

/** Narrows a cookie read/clear: by the URL the cookie applies to and/or its name. Absent = all cookies. */
export interface CookieFilter {
  /** Only cookies that apply to these URLs. */
  readonly urls?: readonly string[]
  /** Only the cookie with this exact name. */
  readonly name?: string
}

/** Per-origin localStorage entries in a {@link StorageSnapshot}. */
export interface StorageOrigin {
  readonly origin: string
  readonly localStorage: readonly { readonly name: string; readonly value: string }[]
}

/** Which Web Storage area a {@link WebStorageRequest} targets. */
export type WebStorageArea = 'local' | 'session'

/**
 * One Web Storage operation on the active surface's origin, performed through the browser's storage
 * protocol rather than page JavaScript: read every item, or set, remove or clear.
 */
export interface WebStorageRequest {
  readonly area: WebStorageArea
  readonly op: 'items' | 'set' | 'remove' | 'clear'
  readonly key?: string
  readonly value?: string
}

/** The outcome of a {@link WebStorageRequest}: the origin it ran against, and `entries` for `items`. */
export interface WebStorageResponse {
  readonly origin: string
  readonly entries?: readonly (readonly [string, string])[]
}

/**
 * A point-in-time snapshot of the app's storage: every cookie plus each visited origin's localStorage.
 * Read-only and JSON-serialisable — the no-eval way to ASSERT storage state. Cookie values are
 * redacted by the plugin before the agent.
 */
export interface StorageSnapshot {
  readonly cookies: readonly StorageCookie[]
  readonly origins: readonly StorageOrigin[]
}

/**
 * One entry in the app's native application menu, as read from the main process. JSON-serialisable: only
 * the data fields survive (the `click` handler and Electron-internal refs are dropped). `checked` is
 * present only for `checkbox` / `radio` items; `accelerator` / `role` / `sublabel` / `toolTip` are
 * present only when set. `role` is surfaced so role-based items (e.g. `quit`, `paste`) that carry no
 * explicit `label` until rendered are still findable by the agent.
 */
export interface NativeMenuItem {
  /** Developer-assigned id, when the app set one. */
  readonly id?: string
  /** The item's visible label (empty string for a separator or a role-only item with no label). */
  readonly label: string
  /** The built-in role (`quit`, `paste`, `toggledevtools`, …), when the item is role-based. */
  readonly role?: string
  /** Item kind. `separator` / `header` / `palette` items carry no actionable state. */
  readonly type: 'normal' | 'separator' | 'submenu' | 'checkbox' | 'radio' | 'header' | 'palette'
  /** The keyboard accelerator (e.g. `CmdOrCtrl+S`), when set. */
  readonly accelerator?: string
  /** Whether the item is enabled (the live property, not a stale attribute). */
  readonly enabled: boolean
  /** Whether the item is visible. */
  readonly visible: boolean
  /** Checked state — present only for `checkbox` / `radio` items. */
  readonly checked?: boolean
  readonly sublabel?: string
  readonly toolTip?: string
  /** Nested submenu items, present only for `submenu` items. */
  readonly submenu?: readonly NativeMenuItem[]
}

/**
 * A point-in-time read of the app's native application menu (the macOS menu bar / app menu), read from
 * the Electron main process. Read-only and JSON-serialisable — the no-eval way to ASSERT native-UI
 * state (is the Save item enabled? is Dark Mode checked?). `null` (not this type) is returned when the
 * app has no application menu set.
 */
export interface NativeMenu {
  readonly items: readonly NativeMenuItem[]
}

/**
 * The outcome of invoking an application-menu item by path. JSON-serialisable.
 *
 * On success (`invoked: true`) the resolved item's `label` (and `role`, when set) are echoed so the
 * agent can confirm WHICH item fired. On failure (`invoked: false`) `reason` says why no handler ran:
 * - `not_found` — the path did not resolve to an item (or the app has no application menu).
 * - `disabled` — the item resolved but is disabled; a user could not click it, so it is refused.
 * - `role` — a built-in role item (e.g. `quit`, `reload`); Electron wires the role internally and
 *   exposes no callable handler, so it cannot be invoked programmatically — press its accelerator with
 *   `electron_key` (`target: "window"`) instead.
 * - `submenu` — the item is a submenu parent (descend into it, do not invoke it).
 * - `separator` — the item is a separator (not actionable).
 * - `no_handler` — the item is enabled and none of the above, but carries no app-defined `click` handler.
 */
export type MenuInvokeResult =
  | { readonly invoked: true; readonly label: string; readonly role?: string }
  | {
      readonly invoked: false
      readonly reason: 'not_found' | 'disabled' | 'role' | 'submenu' | 'separator' | 'no_handler'
    }

/** Narrows a notification capture to those whose title contains this substring. Absent = capture all. */
export interface NotificationCaptureFilter {
  /** Only record notifications whose `title` contains this substring. */
  readonly titleContains?: string
}

/**
 * One native notification the app showed (`new Notification(...).show()`), recorded from the main
 * process. JSON-serialisable: only the data fields are read off the instance at show time (no handlers
 * or refs). `at` is epoch milliseconds when the notification was shown. Optional fields are present only
 * when the app set them.
 */
export interface NativeNotification {
  readonly title: string
  readonly body?: string
  readonly subtitle?: string
  /** Whether the notification suppressed its sound. */
  readonly silent?: boolean
  /** Linux urgency hint, when set. */
  readonly urgency?: 'normal' | 'critical' | 'low'
  /** Epoch milliseconds when `.show()` was called. */
  readonly at: number
  /**
   * Present and `true` only for a notification shown BEFORE the agent armed capture — a startup / t=0
   * notification caught by launch-time instrumentation (requires `instrumentNative`). Omitted for a
   * notification shown after arming. Lets the agent distinguish "the app notified at startup" from "the
   * app notified in response to what I did".
   */
  readonly beforeArm?: boolean
}

/**
 * One system-tray icon the app created, read from the main process via launch-time instrumentation. The
 * icon image is reported as `hasImage` (a boolean), never pixels — the assertable state is the tooltip,
 * the title (macOS menu-bar text), and the context menu. JSON-serialisable. Requires the session to have
 * been launched with `LaunchOptions.instrumentNative`; otherwise the tray is invisible (no registry).
 */
export interface NativeTray {
  /** Stable per-session id (creation order), used by tray event invocation. */
  readonly id: number
  /** The tray's hover tooltip, when set. */
  readonly toolTip?: string
  /** The tray's title (macOS menu-bar text next to the icon), when set. */
  readonly title?: string
  /** Whether the tray has an icon image set (the pixels are not returned). */
  readonly hasImage: boolean
  /** The tray's context menu, when one was set (serialised like the application menu). */
  readonly menu?: NativeMenu
}

/**
 * A tray interaction event an agent can fire programmatically via {@link TransportSession.invokeTrayEvent}.
 * `click` / `right-click` / `double-click` are the cross-platform primary events; the `mouse-*` events
 * (macOS) and `balloon-click` (Windows) are platform-specific. Firing an event runs the app's own
 * `tray.on(event, …)` handler — it does NOT reproduce a native click's side effects (notably a real
 * `right-click` auto-opens the tray's context menu; emitting the event does not).
 */
export type TrayEventName =
  | 'click'
  | 'right-click'
  | 'double-click'
  | 'mouse-up'
  | 'mouse-down'
  | 'mouse-enter'
  | 'mouse-leave'
  | 'balloon-click'

/**
 * The outcome of firing a tray event by id ({@link TransportSession.invokeTrayEvent}). JSON-serialisable,
 * mirroring {@link MenuInvokeResult} for the tray surface.
 *
 * On success (`emitted: true`) the resolved `id` + `event` are echoed, plus `tray` — the tray's record
 * read back AFTER the handler ran, so a handler that mutates its own tray (e.g. toggles the tooltip) is
 * observable in one call; `tray` is `null` if the handler destroyed the tray. On failure
 * (`emitted: false`) `reason` says why nothing fired:
 * - `not_found` — no live tray has that id (it was never created, or has since been destroyed).
 * - `no_listener` — the tray exists but registered no handler for `event`; emitting would be inert, so it
 *   is reported rather than reported as a successful fire (the tray analog of menu `no_handler`).
 */
export type TrayInvokeResult =
  | {
      readonly emitted: true
      readonly id: number
      readonly event: TrayEventName
      readonly tray: NativeTray | null
    }
  | { readonly emitted: false; readonly reason: 'not_found' | 'no_listener' }
