/**
 * Transport lifecycle, window, file-dialog, and screenshot option contracts.
 *
 * @module
 */

/** Options accepted by `ITransport.launch`. */
export interface LaunchOptions {
  /**
   * Absolute path to the app's main-process JavaScript entry. For Playwright's
   * Electron driver this is passed as the first command-line argument, not as
   * `executablePath`.
   */
  readonly appPath?: string
  /** Electron executable or packaged app binary to launch. Defaults to Playwright's bundled Electron. */
  readonly executablePath?: string
  /** Extra arguments appended after `appPath` when present. */
  readonly args?: readonly string[]
  /** Environment variables to set in the spawned Electron process. */
  readonly env?: Readonly<Record<string, string>>
  /** Working directory for the spawned process. Defaults to the parent process cwd. */
  readonly cwd?: string
  /** Maximum time to wait for the first window to appear. */
  readonly timeoutMs?: number
  /**
   * Credential-store policy for executable-only packaged launches. `testing` (the default) avoids
   * blocking OS credential prompts by adding `--use-mock-keychain` on macOS or
   * `--password-store=basic` on Linux. `system` adds neither switch so genuine `safeStorage`
   * behavior can be verified.
   */
  readonly credentialStore?: 'testing' | 'system'
  /**
   * Opt in to launch-time native instrumentation (default off). When `true`, the transport wraps the
   * app's main entry with a fixed, transport-owned hook installed BEFORE the app's own main runs, so
   * native UI created at startup (e.g. the system `Tray`) is observable from t=0 — which a hook armed
   * after launch would miss. Requires `appPath`/`main`; executablePath-only launches cannot be wrapped.
   * Runs no agent code; the operator opts into the main-entry wrapping.
   */
  readonly instrumentNative?: boolean
  /**
   * Keep the Chromium sandbox enabled on Linux Playwright launches (default `false`/unset, where
   * Playwright prepends `--no-sandbox` for restricted containers). Requires Playwright `>= 1.59`.
   */
  readonly chromiumSandbox?: boolean
}

/** Options accepted by `ITransport.attach`. At least one identifier MUST be provided. */
export interface AttachOptions {
  /** Process ID of the running Electron app, used for ownership checks and stop escalation. */
  readonly pid?: number
  /** Full Chrome DevTools Protocol URL (e.g. `ws://localhost:9222/devtools/browser/...`). */
  readonly cdpUrl?: string
  /** CDP port (the transport resolves the browser endpoint from `/json/version`). */
  readonly port?: number
  /** Host name when using `port`. Defaults to `localhost`. */
  readonly host?: string
  /** Maximum time to wait for the attach handshake. */
  readonly timeoutMs?: number
}

/** Options accepted by `ITransport.inject`. */
export interface InjectOptions {
  /** Process ID of the running Electron app to inject the Node Inspector into. */
  readonly pid: number
  /** Maximum time to wait for the inspector handshake. */
  readonly timeoutMs?: number
}

/** Options accepted by `ITransport.stop`. */
export interface StopOptions {
  /**
   * Maximum time to wait for graceful shutdown before escalating to a SIGKILL.
   * Transports default this to a bounded budget (10s for the Playwright
   * transport) so a hung app can never wedge a stop indefinitely.
   */
  readonly timeoutMs?: number
  /** Skip graceful shutdown entirely and SIGKILL the process. */
  readonly force?: boolean
}

/**
 * Result of `ITransport.stop`. `escalated: true` means the graceful close did
 * not finish within its budget and the transport force-killed the process
 * instead — the session is still fully released either way, so the caller
 * never inherits an orphaned process with no handle to it.
 */
export interface StopResult {
  /** True when graceful shutdown timed out and the process was SIGKILLed. */
  readonly escalated: boolean
}

/** Options accepted by `TransportSession.screenshot`. */
/** Options for {@link TransportSession.reload}. */
export interface ReloadOptions {
  /** Bypass the HTTP cache, like a hard reload. */
  readonly ignoreCache?: boolean
}

/**
 * Navigation operation issued through {@link TransportSession.navigate}.
 * For `goto`, callers pass an absolute, already-validated URL; transports also enforce a
 * blocked-scheme and remote-`file:` backstop before issuing `Page.navigate`.
 */
export type NavigateRequest =
  | { readonly action: 'goto'; readonly url: string }
  | { readonly action: 'back' }
  | { readonly action: 'forward' }

/** Outcome of issuing a window navigation. */
export type NavigateResult =
  | { readonly navigated: true }
  | {
      /** False when back/forward had no history entry or the browser rejected the navigation. */
      readonly navigated: false
      /** Browser-reported failure (e.g. `net::ERR_ABORTED` from `Page.navigate` when the app cancels navigation), if any. */
      readonly errorText?: string
    }

/** A width and height in device-independent pixels. */
export interface WindowSize {
  readonly width: number
  readonly height: number
}

/** What to resize: the outer window frame, or the content area when `content` is true. */
export interface WindowSizeRequest extends WindowSize {
  readonly content?: boolean
}

/** The window after the resize settled. */
export interface WindowSizeResult {
  readonly outer: WindowSize
  readonly content: WindowSize
  /** The window's minimum / maximum outer size; null when none is set or the transport cannot tell. */
  readonly minimum: WindowSize | null
  readonly maximum: WindowSize | null
  /** The window was in kiosk, fullscreen or maximized state and was restored first. */
  readonly restored_from?: 'kiosk' | 'fullscreen' | 'maximized'
  readonly method: 'browser_window' | 'renderer'
}

/** A queued answer for the next native file dialog; paths are absolute. */
export type FileDialogResponse =
  | { readonly kind: 'open'; readonly paths: readonly string[] }
  | { readonly kind: 'save'; readonly path: string }
  | { readonly kind: 'cancel' }

/** The options an app passed to a file dialog, reduced to data fields. */
export interface FileDialogOptions {
  readonly title?: string
  readonly defaultPath?: string
  readonly buttonLabel?: string
  readonly message?: string
  readonly nameFieldLabel?: string
  readonly filters?: readonly { readonly name: string; readonly extensions: readonly string[] }[]
  readonly properties?: readonly string[]
}

/** One file dialog the app showed while answers were armed, and the answer it got. */
export interface FileDialogEvent {
  readonly kind: 'open' | 'save'
  readonly sync: boolean
  readonly options: FileDialogOptions
  /** Title of the parent window, when the app passed one. */
  readonly window?: string
  readonly answer: FileDialogResponse
  /** Why a dialog was cancelled without a queued cancel. */
  readonly reason?: 'queue_empty' | 'kind_mismatch'
  /** Several paths answered a dialog that did not allow `multiSelections`; a real picker returns one. */
  readonly warning?: 'multiple_paths'
  readonly at: number
}

/** File-dialog answering state: whether armed, answers still queued, and the dialogs answered. */
export interface FileDialogState {
  readonly armed: boolean
  readonly pending: number
  readonly events: readonly FileDialogEvent[]
}

/** Result of arming: answers queued, and whether the hook predates the app's main or was added on arm. */
export interface FileDialogArmResult {
  readonly pending: number
  readonly hooked: 'launch' | 'arm'
}

export interface ScreenshotOptions {
  /** Capture the full scrollable page rather than just the viewport. */
  readonly fullPage?: boolean
  /** Restrict the capture to a rectangle in CSS pixels. */
  readonly clip?: { x: number; y: number; width: number; height: number }
  /** Output image format. Defaults to `'png'`. */
  readonly format?: 'png' | 'jpeg'
  /** JPEG quality (0-100). Ignored when format is `'png'`. */
  readonly quality?: number
}
