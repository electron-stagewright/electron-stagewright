/**
 * Transport abstraction — the single contract every tool dispatches through.
 *
 * Three implementations sit behind this contract: PlaywrightElectronTransport
 * (default, uses Playwright's experimental _electron API), CDPTransport (raw
 * Chrome DevTools Protocol for packaged launches and loopback attach), and
 * InjectorTransport (Node Inspector injection for main-process capabilities).
 * Each transport declares a capability matrix at load time so the dispatcher
 * refuses unsupported operations with a registered error code from the central
 * registry instead of crashing into the underlying SDK.
 *
 * @module
 */

/** Identifier for each concrete transport implementation. */
export type TransportId = 'playwright-electron' | 'cdp' | 'injector'

/** Opaque session identifier — generated at launch/attach time. */
export type SessionId = string

/**
 * What a given transport can do. Inspected by the dispatcher BEFORE invoking any
 * method, so tools that need capabilities the active transport lacks are refused
 * at boot time (or at the first call) with a clear `TRANSPORT_UNSUPPORTED`
 * error rather than crashing partway through the SDK.
 */
export interface TransportCapabilities {
  /** The transport can spawn an Electron app from an executable path. */
  readonly canLaunch: boolean
  /** The transport can attach to an Electron process that is already running. */
  readonly canAttach: boolean
  /** The transport can inject a debugger into a running process that did not start with one. */
  readonly canInject: boolean
  /**
   * The transport can observe and/or intercept network traffic through the transport seam. The first
   * consumer is observe-only network capture; request/response mutation can build on the same flag
   * when a stubbing seam exists.
   */
  readonly canIntercept: boolean
  /** The transport can install a synthetic clock for time-based testing. */
  readonly canControlClock: boolean
  /** The transport can read and seed the app's storage (cookies + the storage snapshot) via the seam. */
  readonly canAccessStorage: boolean
  /** The transport can read, invoke, and capture the app's native UI (the application menu + notifications) from the main process via the seam. */
  readonly canAccessNativeUI: boolean
  /** The transport can evaluate JavaScript in the main process context. */
  readonly supportsMainEval: boolean
  /** The transport can evaluate JavaScript in a renderer (BrowserWindow) context. */
  readonly supportsRendererEval: boolean
  /**
   * The transport can perform real user input (click, type, hover, drag, …) on a
   * renderer element. Drives the `electron_*` interaction tools; a transport that
   * declares this `false` rejects those methods with `NOT_IMPLEMENTED`.
   */
  readonly supportsInteraction: boolean
  /** The transport can enumerate and explicitly select renderer surfaces (pages and frames). */
  readonly supportsSurfaceTargeting: boolean
  /**
   * Renderer `evaluate` honours `EvaluateOptions.expectedSurfaceId`. Absent means `false`, so a
   * transport written before the option is never trusted to enforce a pin it would ignore.
   */
  readonly supportsPinnedEvaluate?: boolean
  /** The transport can capture V8 heap snapshots of the Electron main process. */
  readonly supportsMainHeapSnapshot?: boolean
  /** The transport can capture V8 heap snapshots of the active renderer process. */
  readonly supportsRendererHeapSnapshot?: boolean
}

/**
 * Runtime names for the transport-capability contract. The mapped-object form
 * makes an added interface capability a compile-time error until it is exposed
 * to plugin introspection validation as well.
 */
const TRANSPORT_CAPABILITY_REGISTRY = {
  canLaunch: true,
  canAttach: true,
  canInject: true,
  canIntercept: true,
  canControlClock: true,
  canAccessStorage: true,
  canAccessNativeUI: true,
  supportsMainEval: true,
  supportsRendererEval: true,
  supportsInteraction: true,
  supportsSurfaceTargeting: true,
  supportsPinnedEvaluate: true,
  supportsMainHeapSnapshot: true,
  supportsRendererHeapSnapshot: true,
} as const satisfies Record<keyof TransportCapabilities, true>

/** Runtime capability names accepted by declarative plugin requirements. */
export const TRANSPORT_CAPABILITY_NAMES = Object.freeze(
  Object.keys(TRANSPORT_CAPABILITY_REGISTRY) as (keyof TransportCapabilities)[],
)

/**
 * Discriminated reference to a window. Each kind resolves differently:
 *
 * - `'index'`: position in the Electron app's BrowserWindow list (0-based).
 * - `'title'`: matches `window.document.title` — string for equality, RegExp for pattern.
 * - `'id'`: matches the transport-specific window identifier (CDP targetId, Playwright
 *   `Page` `_guid`, etc.).
 */
export type WindowRef =
  | { readonly kind: 'index'; readonly index: number }
  | { readonly kind: 'title'; readonly pattern: string | RegExp }
  | { readonly kind: 'id'; readonly id: string }

/** Snapshot of one Electron window, returned by `TransportSession.windowsList()`. */
export interface WindowDescriptor {
  readonly id: string
  readonly index: number
  readonly title: string
  readonly url?: string
  readonly visible: boolean
  readonly focused: boolean
}

/** Renderer primitive exposed by Electron and addressed independently by an agent. */
export type SurfaceKind = 'window' | 'webcontents_view' | 'webview' | 'frame' | 'other'

/** Operations the active transport can perform against one renderer surface. */
export interface SurfaceCapabilities {
  readonly snapshot: boolean
  readonly interaction: boolean
  readonly rendererEval: boolean
}

/**
 * A renderer target in the session-local surface hierarchy. IDs are opaque and
 * stable for the lifetime of the live page or frame; callers must never derive
 * them from a URL, title, index, or Electron process id.
 */
export interface SurfaceDescriptor {
  readonly id: string
  readonly kind: SurfaceKind
  readonly parentId?: string
  readonly title?: string
  readonly url?: string
  readonly active: boolean
  readonly capabilities: SurfaceCapabilities
  readonly originRelation?: 'same-origin' | 'cross-origin' | 'opaque'
}
