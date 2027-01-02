/**
 * Transport observation contracts: IPC, console logs, dialogs, and network capture/stubbing.
 *
 * @module
 */

import type { TransportId } from './types-capabilities.js'

/**
 * IPC observation/injection surface for a session. Minimal placeholder shape for
 * transports that can surface IPC channels; concrete IPC tools can extend this
 * contract without changing session ownership.
 */
export interface IpcChannel {
  /** Which transport produced this channel. */
  readonly transport: TransportId
}

/**
 * Rolling console buffer surface for a session. Minimal placeholder shape for
 * transports that can surface console output; concrete log tools can extend this
 * contract without changing session ownership.
 */
export interface ConsoleStream {
  /** Which transport produced this stream. */
  readonly transport: TransportId
}

/**
 * One captured console message from the app's renderer, in the rolling per-session
 * buffer read by `TransportSession.consoleLogs`. All fields are JSON-serialisable.
 */
export interface ConsoleEntry {
  /** Console level reported by the renderer (`'log'`, `'info'`, `'warning'`, `'error'`, `'debug'`, …). */
  readonly type: string
  /** The message text. */
  readonly text: string
  /** Epoch milliseconds when the message was captured by the server. */
  readonly timestamp: number
  /**
   * Transport-scoped id of the window that emitted this message (matches
   * `WindowDescriptor.id`). Present when capture is attached per-window, so an
   * aggregated multi-window buffer stays attributable.
   */
  readonly windowId?: string
  /** Source location, when the renderer reports one. */
  readonly location?: {
    readonly url?: string
    readonly line?: number
    readonly column?: number
  }
}

/**
 * Result of reading a session's console buffer. `entries` is the retained tail
 * (oldest first); `overflowed` is the number of older entries the capped ring
 * dropped, so an agent knows the view is incomplete.
 */
export interface ConsoleLogsResult {
  readonly entries: readonly ConsoleEntry[]
  readonly overflowed: number
}

/** How the dialog auto-responder resolves a native JS dialog. */
export type DialogAction = 'accept' | 'dismiss'

/** The kinds of native JS dialog an Electron renderer can raise. */
export type DialogType = 'alert' | 'confirm' | 'prompt' | 'beforeunload'

/**
 * The auto-response policy for native JS dialogs (`alert` / `confirm` / `prompt` /
 * `beforeunload`). These dialogs block the renderer until something answers, so
 * there is no time to round-trip to the agent — the session applies this policy
 * the instant a dialog fires. The policy is forward-looking: it governs the next
 * dialog onward and never retroactively changes an already-handled dialog.
 */
export interface DialogPolicy {
  /** Default action for any dialog without a more specific {@link DialogPolicy.perType} entry. */
  readonly action: DialogAction
  /** Text submitted to a `prompt()` dialog when its effective action is `accept`; ignored otherwise. */
  readonly promptText?: string
  /**
   * Per-type overrides (e.g. accept `confirm` but dismiss `beforeunload`). A type
   * absent from this map falls back to {@link DialogPolicy.action}.
   */
  readonly perType?: Partial<Record<DialogType, DialogAction>>
  /**
   * When true, the policy resolves exactly ONE dialog and then reverts to the safe
   * `dismiss` default. Prevents a lingering `accept` from silently confirming a
   * later, unexpected (possibly destructive) dialog.
   */
  readonly oneShot?: boolean
}

/**
 * One observed native JS dialog, recorded in the per-session ring buffer AFTER the
 * auto-responder resolved it. All fields are JSON-serialisable.
 */
export interface DialogEvent {
  /** Dialog kind reported by the renderer (`'alert'`/`'confirm'`/`'prompt'`/`'beforeunload'`, …). */
  readonly type: string
  /** The dialog's message text. */
  readonly message: string
  /** How the auto-responder resolved this dialog. */
  readonly action: DialogAction
  /** The `prompt()` default value, when the renderer supplied a non-empty one. */
  readonly defaultValue?: string
  /** The text submitted to a `prompt()` accept, when any. */
  readonly promptText?: string
  /** Epoch milliseconds when the dialog was captured by the server. */
  readonly timestamp: number
  /**
   * Transport-scoped id of the window that raised this dialog (matches
   * `WindowDescriptor.id`). Present when capture is attached per-window.
   */
  readonly windowId?: string
}

/** Options for {@link TransportSession.dialogEvents}. */
export interface DialogEventsOptions {
  /** When true, flush the entire dialog buffer (and overflow counter) AFTER reading it. */
  readonly clear?: boolean
}

/**
 * Result of reading a session's dialog buffer. `entries` is the retained tail
 * (oldest first); `overflowed` is the number of older entries the capped ring
 * dropped; `policy` is the auto-response policy currently in effect.
 */
export interface DialogEventsResult {
  readonly entries: readonly DialogEvent[]
  readonly overflowed: number
  readonly policy: DialogPolicy
}

/**
 * The capture filter armed by {@link TransportSession.startNetworkCapture}. Capture is opt-in and
 * bounded to an explicit URL allowlist — there is no capture-everything — so a careless arm cannot
 * silently record the whole app's traffic. All fields are JSON-serialisable.
 */
export interface NetworkCaptureFilter {
  /**
   * URL substrings to capture (an allowlist — at least one is required). A request is recorded when
   * its full URL CONTAINS any entry, e.g. `['/api/', 'auth.example.com']`. Substring rather than glob
   * keeps the semantics predictable and transport-neutral.
   */
  readonly urls: readonly string[]
  /**
   * Optional HTTP-method allowlist (case-insensitive, e.g. `['GET', 'POST']`). When omitted or empty,
   * every method whose URL matches is captured.
   */
  readonly methods?: readonly string[]
  /**
   * Opt into capturing request/response bodies (default off — headers + metadata only). `true` records
   * the decoded body text, capped by {@link NetworkCaptureFilter.maxBodyBytes}; `'size'` records ONLY
   * the byte length without the body content, so an agent can assert payload
   * size/presence while the body's secrets never reach it. Bodies are captured only for text-ish
   * content types (see {@link NetworkCaptureFilter.bodyContentTypes}). Body content is NOT
   * value-redacted by the transport — the explicit opt-in, the URL allowlist, the size cap, and the
   * content-type gate are the bound.
   */
  readonly captureBodies?: boolean | 'size'
  /**
   * Maximum body BYTES exposed per request when {@link NetworkCaptureFilter.captureBodies} records
   * text (a transport default applies when omitted). A larger body is truncated to this many UTF-8
   * bytes and the event's `*BodyTruncated` flag is set; the true byte length is still reported in
   * `*BodyBytes`. This caps what reaches the agent, not what the underlying transport buffers.
   */
  readonly maxBodyBytes?: number
  /**
   * Content-type substrings whose bodies are eligible for capture, overriding the transport's text-ish
   * default (json / text / xml / form-urlencoded / javascript). A body is captured only when its
   * `content-type` header CONTAINS one of these (case-insensitive) — the guard that keeps binary
   * payloads (images, archives) from being decoded as text. An explicit empty list captures no body.
   */
  readonly bodyContentTypes?: readonly string[]
}

/**
 * One captured network request/response, recorded at terminal state (the request finished or failed),
 * in the per-session ring buffer read by {@link TransportSession.networkEvents}. Headers and bodies
 * can carry secrets; bodies are captured only when {@link NetworkCaptureFilter.captureBodies} opts in
 * (off by default — headers + metadata only), and the capturing plugin redacts named headers (and,
 * with `redactBodies`, body content) before the event reaches the agent. All fields are
 * JSON-serialisable (no `Headers` objects/`Buffer` — plain records/strings/numbers).
 */
export interface NetworkEvent {
  /** HTTP method (`GET`, `POST`, …). */
  readonly method: string
  /** Full request URL. */
  readonly url: string
  /** Playwright resource type when known (`fetch`, `xhr`, `document`, `stylesheet`, …). */
  readonly resourceType?: string
  /** Response status code; absent when the request failed before a response. */
  readonly status?: number
  /** True when {@link NetworkEvent.status} is in the 2xx range; absent on failure. */
  readonly ok?: boolean
  /** Request headers as a plain record; redactable by the capturing plugin. */
  readonly requestHeaders?: Record<string, string>
  /**
   * Decoded request body (e.g. a POST payload), captured only when {@link NetworkCaptureFilter.captureBodies}
   * is `true` and the request's content-type is text-ish; absent in `'size'` mode and when no body / a
   * non-text content-type. Capped to {@link NetworkCaptureFilter.maxBodyBytes}.
   */
  readonly requestBody?: string
  /** True (full) byte length of the request body, even when {@link NetworkEvent.requestBody} is truncated or size-only. */
  readonly requestBodyBytes?: number
  /** True when {@link NetworkEvent.requestBody} was cut to the byte cap (an inline marker tails the text). */
  readonly requestBodyTruncated?: boolean
  /** Response headers as a plain record; redactable by the capturing plugin. Absent on failure. */
  readonly responseHeaders?: Record<string, string>
  /**
   * Decoded response body, captured only when {@link NetworkCaptureFilter.captureBodies} is `true` and
   * the response content-type is text-ish; absent in `'size'` mode, on failure, and for a non-text
   * content-type. Capped to {@link NetworkCaptureFilter.maxBodyBytes}.
   */
  readonly responseBody?: string
  /** True (full) byte length of the response body, even when {@link NetworkEvent.responseBody} is truncated or size-only. */
  readonly responseBodyBytes?: number
  /** True when {@link NetworkEvent.responseBody} was cut to the byte cap (an inline marker tails the text). */
  readonly responseBodyTruncated?: boolean
  /** Failure text (e.g. `net::ERR_ABORTED`) when the request failed; absent on success. */
  readonly failure?: string
  /** Total request duration in ms, when the transport's timing is available. */
  readonly durationMs?: number
  /** Epoch milliseconds when the event was recorded by the server. */
  readonly timestamp: number
  /** Transport-scoped id of the window that issued the request (matches {@link WindowDescriptor.id}). */
  readonly windowId?: string
}

/** Options for {@link TransportSession.networkEvents}. */
export interface NetworkEventsOptions {
  /** When true, flush the entire network buffer (and overflow counter) AFTER reading it. */
  readonly clear?: boolean
}

/**
 * Result of reading a session's network buffer. `events` is the retained tail (oldest first);
 * `overflowed` is the number of older entries the capped ring dropped, so an agent knows the view is
 * incomplete.
 */
export interface NetworkEventsResult {
  readonly events: readonly NetworkEvent[]
  readonly overflowed: number
}

/** The canned response a {@link NetworkStub} fulfills a matched request with. JSON-serialisable. */
export interface NetworkStubResponse {
  /** HTTP status code (100-599). Defaults to 200. */
  readonly status?: number
  /** Response headers as a plain record. */
  readonly headers?: Record<string, string>
  /** Content-Type shortcut (maps to Playwright's `contentType`); a `headers` entry takes precedence. */
  readonly contentType?: string
  /** Response body as a string. */
  readonly body?: string
}

/**
 * Playwright-compatible abort reasons for {@link NetworkStub.abort}. The names mirror
 * `Route.abort(errorCode)` so a user-facing `network_stub` call cannot silently degrade to live
 * traffic because the underlying transport rejected an unknown reason.
 */
export type NetworkAbortReason =
  | 'aborted'
  | 'accessdenied'
  | 'addressunreachable'
  | 'blockedbyclient'
  | 'blockedbyresponse'
  | 'connectionaborted'
  | 'connectionclosed'
  | 'connectionfailed'
  | 'connectionrefused'
  | 'connectionreset'
  | 'internetdisconnected'
  | 'namenotresolved'
  | 'timedout'
  | 'failed'

/**
 * A network stub registered by {@link TransportSession.stubNetwork}. It MODIFIES what the app receives:
 * a request matching the allowlist is fulfilled with a canned response ({@link NetworkStub.fulfill},
 * or the default 200 response when omitted) or aborted ({@link NetworkStub.abort}). Like capture, it is
 * bounded to an explicit URL allowlist (no stub-everything). All fields are JSON-serialisable (A1).
 */
export interface NetworkStub {
  /** URL substrings to stub (an allowlist — at least one). A request matches when its URL CONTAINS any. */
  readonly urls: readonly string[]
  /** Optional HTTP-method allowlist (case-insensitive); omit to stub every method whose URL matches. */
  readonly methods?: readonly string[]
  /** The canned response to fulfill with. Mutually exclusive with {@link NetworkStub.abort}. */
  readonly fulfill?: NetworkStubResponse
  /** Abort the request with this Playwright-compatible reason. Mutually exclusive with `fulfill`. */
  readonly abort?: NetworkAbortReason
  /** Apply at most this many times, then the stub expires and the request goes live. Omit for unlimited. */
  readonly times?: number
  /** Delay before fulfilling/aborting, in ms, to simulate a slow endpoint. */
  readonly delayMs?: number
}

/** Why an active CDP screencast ended from the transport side. */
export type ScreencastEndReason = 'window_closed' | 'disconnected' | 'session_ended'

/** Options for {@link TransportSession.startScreencast}. */
export interface ScreencastOptions {
  /** JPEG quality (1–100). */
  readonly quality: number
  /** Maximum frame width in pixels. */
  readonly maxWidth?: number
  /** Maximum frame height in pixels. */
  readonly maxHeight?: number
  /** Capture every Nth compositor frame (>= 1). Defaults to 1. */
  readonly everyNthFrame?: number
}

/** One raw JPEG frame emitted by Chromium's `Page.screencastFrame` event. */
export interface ScreencastFrame {
  /** Base64-encoded JPEG frame bytes (decoded lazily by consumers that accept the frame). */
  readonly dataBase64: string
  /** Optional compositor timestamp in seconds reported by CDP metadata. */
  readonly timestamp?: number
  /** Optional device viewport width from CDP metadata. */
  readonly deviceWidth?: number
  /** Optional device viewport height from CDP metadata. */
  readonly deviceHeight?: number
}

/** Callbacks passed to {@link TransportSession.startScreencast}. */
export interface ScreencastListener {
  /** Invoked for each frame; transport acks the frame in `try/finally` after this settles. */
  readonly onFrame: (frame: ScreencastFrame) => void | Promise<void>
  /** Invoked once when the window or connection ends before `handle.stop()` is called. */
  readonly onEnded?: (reason: ScreencastEndReason) => void
}

/** Handle returned by {@link TransportSession.startScreencast}. */
export interface ScreencastHandle {
  /** Stop the screencast and detach its event listeners. Idempotent. */
  stop(): Promise<void>
}
