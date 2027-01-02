/**
 * Minimal Chrome DevTools Protocol client used by `CDPTransport` (ADR-003).
 *
 * One {@link CdpConnection} wraps ONE WebSocket to ONE CDP target (the browser
 * endpoint or a page target) — the "one WebSocket per target" pool shape:
 *
 * - **Pending map by request id** — every `send` allocates an incrementing id
 *   and parks a resolver until the matching response frame arrives.
 * - **Per-method timeouts** — each `send` is bounded; a target that never
 *   responds rejects with `CDP_TIMEOUT` instead of wedging the dispatch.
 * - **Enabled-domain cache** — `enable('Runtime')` sends `Runtime.enable` once
 *   per connection and caches the in-flight/settled promise, so repeated calls
 *   are free and never race a duplicate enable.
 * - **Event listeners** — protocol events (`Runtime.consoleAPICalled`,
 *   `Page.javascriptDialogOpening`, …) fan out to registered handlers.
 *
 * The WebSocket is created through an injectable {@link WebSocketFactory} so
 * unit tests drive the protocol over an in-memory fake. The default factory
 * uses the global `WebSocket` (built into Node since v22) — no runtime
 * dependency.
 *
 * @module
 */

import process from 'node:process'

import { StagewrightError } from '../errors/registry.js'

/** The single event payload field this client reads (message frames carry `data`). */
export interface WebSocketLikeEvent {
  readonly data?: unknown
}

/** Event types the client subscribes to on a socket. */
export type WebSocketEventType = 'open' | 'message' | 'close' | 'error'

/**
 * Structural slice of the WHATWG WebSocket surface the CDP client drives. The
 * global `WebSocket` satisfies it; tests substitute an in-memory fake.
 */
export interface WebSocketLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: WebSocketEventType, listener: (event: WebSocketLikeEvent) => void): void
}

/** Creates the socket for a target URL. Injectable seam for tests. */
export type WebSocketFactory = (url: string) => WebSocketLike

/** Default per-method response budget. */
const DEFAULT_METHOD_TIMEOUT_MS = 15_000
/** Default budget for the WebSocket open handshake. */
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
/** Default upper bound on an inbound CDP WebSocket text frame before `JSON.parse()` (32 Mi UTF-16 code units). */
export const DEFAULT_MAX_FRAME_CHARS = 32 * 1024 * 1024
/** Max distinct oversized-frame method keys logged to stderr per connection before suppressing further warnings. */
export const MAX_LOGGED_OVERSIZED_METHODS = 64

const OVERSIZED_PREFIX_CHARS = 256
const LEADING_CDP_ID_RE = /^\s*\{\s*"id"\s*:\s*(\d+)\s*[,}]/
const LEADING_CDP_METHOD_RE = /^\s*\{\s*"method"\s*:\s*"([A-Za-z]+\.[A-Za-z]+)"\s*[,}]/
const LEADING_FETCH_REQUEST_ID_RE =
  /^\s*\{\s*"method"\s*:\s*"Fetch\.requestPaused"\s*,\s*"params"\s*:\s*\{\s*"requestId"\s*:\s*"([^"\\]{1,128})"\s*[,}]/

/** Diagnostic metadata reported when an inbound CDP frame is dropped before `JSON.parse()`. */
export interface OversizedCdpFrameInfo {
  readonly url: string
  readonly frameChars: number
  readonly maxFrameChars: number
  readonly id?: number
  readonly method?: string
  readonly requestId?: string
}

/** Validate a configured `maxFrameChars` limit, failing closed with `BAD_ARGUMENT`. */
export function validateMaxFrameChars(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new StagewrightError(
      'BAD_ARGUMENT',
      `maxFrameChars must be a positive safe integer; got ${String(value)}.`,
      { option: 'maxFrameChars', value },
    )
  }
  return value
}

function extractLeadingCdpId(prefix: string): number | undefined {
  const match = LEADING_CDP_ID_RE.exec(prefix)
  if (match?.[1] === undefined) return undefined
  const id = Number(match[1])
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

function extractLeadingCdpMethod(prefix: string): string | undefined {
  return LEADING_CDP_METHOD_RE.exec(prefix)?.[1]
}

function extractLeadingFetchRequestId(prefix: string): string | undefined {
  return LEADING_FETCH_REQUEST_ID_RE.exec(prefix)?.[1]
}

function createDefaultOversizedFrameLogger(): {
  readonly log: (info: OversizedCdpFrameInfo) => void
  readonly clear: () => void
} {
  const loggedMethods = new Set<string>()
  let capNoticed = false
  return {
    log: (info) => {
      const key = info.method ?? '<unknown>'
      if (loggedMethods.has(key)) return
      if (loggedMethods.size >= MAX_LOGGED_OVERSIZED_METHODS) {
        if (capNoticed) return
        capNoticed = true
        process.stderr.write(
          `[electron-stagewright] Suppressing further oversized CDP frame warnings from ${info.url} (logged ${MAX_LOGGED_OVERSIZED_METHODS} distinct methods).\n`,
        )
        return
      }
      loggedMethods.add(key)
      const methodPart = info.method !== undefined ? ` method=${info.method}` : ''
      process.stderr.write(
        `[electron-stagewright] Dropped oversized CDP frame from ${info.url}${methodPart} (${info.frameChars} chars > maxFrameChars ${info.maxFrameChars}).\n`,
      )
    },
    clear: () => {
      loggedMethods.clear()
      capNoticed = false
    },
  }
}

/** The default factory: the global WebSocket (Node >= 22 ships one). */
function defaultWebSocketFactory(url: string): WebSocketLike {
  const ctor = (globalThis as { WebSocket?: new (url: string) => unknown }).WebSocket
  if (ctor === undefined) {
    throw new StagewrightError(
      'TRANSPORT_UNSUPPORTED',
      'No global WebSocket implementation is available; the CDP transport requires Node 22+.',
    )
  }
  return new ctor(url) as WebSocketLike
}

/** A parked `send` awaiting its response frame. */
interface PendingEntry {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (err: unknown) => void
  readonly timer: ReturnType<typeof setTimeout>
}

/** Shape of a CDP response/event frame after JSON parsing. */
interface CdpFrame {
  readonly id?: number
  readonly result?: unknown
  readonly error?: { readonly code?: number; readonly message?: string }
  readonly method?: string
  readonly params?: unknown
}

function isCdpErrorShape(value: unknown): value is CdpFrame['error'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { code, message } = value as { code?: unknown; message?: unknown }
  return (
    (code === undefined || typeof code === 'number') &&
    (message === undefined || typeof message === 'string')
  )
}

/** Options accepted by {@link CdpConnection.open}. */
export interface CdpConnectionOptions {
  /** Socket factory override (tests). Defaults to the global WebSocket. */
  readonly factory?: WebSocketFactory
  /** Default per-method response budget. Defaults to 15s. */
  readonly defaultTimeoutMs?: number
  /** Budget for the open handshake. Defaults to 10s. */
  readonly connectTimeoutMs?: number
  /** Upper bound on inbound CDP frame length before `JSON.parse()`. Defaults to 32 Mi chars. */
  readonly maxFrameChars?: number
  /** Override the default deduplicated stderr warning sink for dropped oversized frames. */
  readonly onOversizedFrame?: (info: OversizedCdpFrameInfo) => void
}

/** Per-call options accepted by {@link CdpConnection.send}. */
export interface CdpSendOptions {
  /** Override the connection's default per-method timeout. */
  readonly timeoutMs?: number
}

/**
 * One live CDP WebSocket. Construct via {@link CdpConnection.open}; dispose via
 * {@link CdpConnection.close} (idempotent — pending calls reject with
 * `CDP_DISCONNECTED`, never hang).
 */
export class CdpConnection {
  readonly url: string
  readonly #socket: WebSocketLike
  readonly #defaultTimeoutMs: number
  readonly #maxFrameChars: number
  readonly #onOversizedFrame: (info: OversizedCdpFrameInfo) => void
  readonly #clearOversizedLogger: (() => void) | undefined
  #nextId = 1
  #closed = false
  readonly #pending = new Map<number, PendingEntry>()
  /** Enabled-domain cache: domain → the (in-flight or settled) enable promise. */
  readonly #enabling = new Map<string, Promise<void>>()
  readonly #eventHandlers = new Map<string, Set<(params: unknown) => void>>()
  readonly #closeHandlers = new Set<() => void>()
  readonly #oversizedHandlers = new Set<(info: OversizedCdpFrameInfo) => void>()

  private constructor(
    url: string,
    socket: WebSocketLike,
    defaultTimeoutMs: number,
    maxFrameChars: number,
    onOversizedFrame: (info: OversizedCdpFrameInfo) => void,
    clearOversizedLogger: (() => void) | undefined,
  ) {
    this.url = url
    this.#socket = socket
    this.#defaultTimeoutMs = defaultTimeoutMs
    this.#maxFrameChars = maxFrameChars
    this.#onOversizedFrame = onOversizedFrame
    this.#clearOversizedLogger = clearOversizedLogger
  }

  /** Open a connection to `url`, bounded by the connect timeout. */
  static open(url: string, opts: CdpConnectionOptions = {}): Promise<CdpConnection> {
    let maxFrameChars = DEFAULT_MAX_FRAME_CHARS
    if (opts.maxFrameChars !== undefined) {
      try {
        maxFrameChars = validateMaxFrameChars(opts.maxFrameChars)
      } catch (err) {
        return Promise.reject(err)
      }
    }
    const factory = opts.factory ?? defaultWebSocketFactory
    const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    const socket = factory(url)
    let onOversizedFrame: (info: OversizedCdpFrameInfo) => void
    let clearOversizedLogger: (() => void) | undefined
    if (opts.onOversizedFrame !== undefined) {
      onOversizedFrame = opts.onOversizedFrame
    } else {
      const defaultLogger = createDefaultOversizedFrameLogger()
      onOversizedFrame = defaultLogger.log
      clearOversizedLogger = defaultLogger.clear
    }
    const connection = new CdpConnection(
      url,
      socket,
      opts.defaultTimeoutMs ?? DEFAULT_METHOD_TIMEOUT_MS,
      maxFrameChars,
      onOversizedFrame,
      clearOversizedLogger,
    )

    return new Promise<CdpConnection>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        connection.close()
        reject(
          new StagewrightError('CDP_TIMEOUT', `CDP connect to ${url} timed out.`, {
            url,
            timeoutMs: connectTimeoutMs,
          }),
        )
      }, connectTimeoutMs)
      timer.unref?.()

      socket.addEventListener('open', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(connection)
      })
      socket.addEventListener('message', (event) => {
        connection.#onMessage(event)
      })
      socket.addEventListener('close', () => {
        connection.#onClosed()
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(
          new StagewrightError('CDP_DISCONNECTED', `CDP socket to ${url} closed during connect.`, {
            url,
          }),
        )
      })
      socket.addEventListener('error', () => {
        // The close event follows an error; treat error itself as fatal only
        // when the handshake has not completed (some sockets emit error+close).
        if (settled) return
        settled = true
        clearTimeout(timer)
        connection.close()
        reject(
          new StagewrightError('CDP_DISCONNECTED', `CDP socket to ${url} failed to connect.`, {
            url,
          }),
        )
      })
    })
  }

  /** Whether this connection has been closed (locally or by the peer). */
  get closed(): boolean {
    return this.#closed
  }

  /**
   * Send one CDP method call and await its response. Rejects with `CDP_TIMEOUT`
   * when the response does not arrive within the budget, `CDP_DISCONNECTED`
   * when the socket is (or becomes) closed, and `INTERNAL_ERROR` when the
   * target answers with a protocol error frame.
   */
  send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts: CdpSendOptions = {},
  ): Promise<T> {
    if (this.#closed) {
      return Promise.reject(
        new StagewrightError('CDP_DISCONNECTED', `CDP connection to ${this.url} is closed.`, {
          url: this.url,
          method,
        }),
      )
    }
    const id = this.#nextId++
    const timeoutMs = opts.timeoutMs ?? this.#defaultTimeoutMs
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(
          new StagewrightError('CDP_TIMEOUT', `CDP ${method} did not respond in ${timeoutMs}ms.`, {
            url: this.url,
            method,
            timeoutMs,
          }),
        )
      }, timeoutMs)
      timer.unref?.()
      this.#pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })
      try {
        this.#socket.send(
          JSON.stringify({ id, method, ...(params !== undefined ? { params } : {}) }),
        )
      } catch (cause) {
        clearTimeout(timer)
        this.#pending.delete(id)
        reject(
          new StagewrightError('CDP_DISCONNECTED', `CDP send of ${method} failed.`, {
            url: this.url,
            method,
            cause: cause instanceof Error ? cause.message : String(cause),
          }),
        )
      }
    })
  }

  /**
   * Enable a CDP domain exactly once per connection. Concurrent and repeated
   * calls share one in-flight promise (the enabled-domain cache); a FAILED
   * enable is evicted so a later call can retry.
   */
  enable(domain: string, opts: CdpSendOptions = {}): Promise<void> {
    const existing = this.#enabling.get(domain)
    if (existing !== undefined) return existing
    const enabling = this.send(`${domain}.enable`, undefined, opts).then(() => undefined)
    this.#enabling.set(domain, enabling)
    enabling.catch(() => {
      this.#enabling.delete(domain)
    })
    return enabling
  }

  /** Subscribe to a protocol event. Returns the unsubscribe function. */
  on(event: string, handler: (params: unknown) => void): () => void {
    let handlers = this.#eventHandlers.get(event)
    if (handlers === undefined) {
      handlers = new Set()
      this.#eventHandlers.set(event, handlers)
    }
    handlers.add(handler)
    return () => {
      handlers.delete(handler)
    }
  }

  /** Run `handler` when the connection closes (peer-initiated or local). Returns the unsubscribe function. */
  onClose(handler: () => void): () => void {
    this.#closeHandlers.add(handler)
    return () => {
      this.#closeHandlers.delete(handler)
    }
  }

  /** Run `handler` when an inbound unsolicited/unmatched frame is dropped for exceeding `maxFrameChars`. */
  onOversizedFrame(handler: (info: OversizedCdpFrameInfo) => void): () => void {
    this.#oversizedHandlers.add(handler)
    return () => {
      this.#oversizedHandlers.delete(handler)
    }
  }

  /**
   * Close the connection. Idempotent. Every pending call rejects with
   * `CDP_DISCONNECTED` so no caller is left hanging.
   */
  close(): void {
    if (this.#closed) return
    this.#closed = true
    for (const [id, entry] of this.#pending) {
      clearTimeout(entry.timer)
      this.#pending.delete(id)
      entry.reject(
        new StagewrightError(
          'CDP_DISCONNECTED',
          `CDP connection to ${this.url} closed while ${entry.method} was pending.`,
          { url: this.url, method: entry.method },
        ),
      )
    }
    try {
      this.#socket.close()
    } catch {
      // Closing an already-dead socket is benign.
    }
    const closeHandlers = [...this.#closeHandlers]
    this.#closeHandlers.clear()
    this.#oversizedHandlers.clear()
    this.#clearOversizedLogger?.()
    this.#eventHandlers.clear()
    this.#enabling.clear()
    for (const handler of closeHandlers) {
      try {
        handler()
      } catch {
        // A close observer must never break the close path.
      }
    }
  }

  /** Peer closed the socket — same cleanup as a local close. */
  #onClosed(): void {
    this.close()
  }

  #onMessage(event: WebSocketLikeEvent): void {
    if (this.#closed || typeof event.data !== 'string') return
    if (event.data.length > this.#maxFrameChars) {
      const prefix = event.data.slice(0, OVERSIZED_PREFIX_CHARS)
      const id = extractLeadingCdpId(prefix)
      if (id !== undefined) {
        const entry = this.#pending.get(id)
        if (entry !== undefined) {
          this.#pending.delete(id)
          clearTimeout(entry.timer)
          entry.reject(
            new StagewrightError(
              'CDP_MESSAGE_TOO_LARGE',
              `CDP response for ${entry.method} exceeded maxFrameChars (${event.data.length} > ${this.#maxFrameChars}).`,
              {
                url: this.url,
                method: entry.method,
                frameChars: event.data.length,
                maxFrameChars: this.#maxFrameChars,
              },
            ),
          )
          return
        }
      }
      const method = extractLeadingCdpMethod(prefix)
      const requestId =
        method === 'Fetch.requestPaused' ? extractLeadingFetchRequestId(prefix) : undefined
      const info: OversizedCdpFrameInfo = {
        url: this.url,
        frameChars: event.data.length,
        maxFrameChars: this.#maxFrameChars,
        ...(id !== undefined ? { id } : {}),
        ...(method !== undefined ? { method } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
      }
      try {
        this.#onOversizedFrame(info)
      } catch {
        // A warning sink must never break message dispatch.
      }
      for (const handler of [...this.#oversizedHandlers]) {
        try {
          handler(info)
        } catch {
          // One throwing observer must not break other observers.
        }
      }
      return
    }
    let frame: CdpFrame
    try {
      const parsed: unknown = JSON.parse(event.data)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
      frame = parsed as CdpFrame
    } catch {
      // A malformed frame is dropped; the per-method timeout backstops the caller.
      return
    }
    // Validate an error before consuming its pending entry: malformed frames must
    // leave both the resolver and timeout intact for a later valid response.
    if (frame.error !== undefined && !isCdpErrorShape(frame.error)) return
    if (typeof frame.id === 'number') {
      const entry = this.#pending.get(frame.id)
      // A response for an id we no longer track (timed out, or never ours) is
      // ignored — late responses must not crash the client.
      if (entry === undefined) return
      this.#pending.delete(frame.id)
      clearTimeout(entry.timer)
      if (frame.error !== undefined) {
        entry.reject(
          new StagewrightError(
            'INTERNAL_ERROR',
            `CDP ${entry.method} failed: ${frame.error.message ?? 'unknown CDP error'}`,
            { url: this.url, method: entry.method, cdpCode: frame.error.code ?? null },
          ),
        )
        return
      }
      entry.resolve(frame.result)
      return
    }
    if (typeof frame.method === 'string') {
      const handlers = this.#eventHandlers.get(frame.method)
      if (handlers === undefined) return
      for (const handler of handlers) {
        try {
          handler(frame.params)
        } catch {
          // One throwing listener must not break event fan-out.
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Shared Runtime.evaluate helpers — used by CDPTransport (page/browser targets)
// and InjectorTransport (the Node inspector speaks the same Runtime domain).
// ---------------------------------------------------------------------------

/** Shape of `Runtime.evaluate`'s response (the slice the transports read). */
export interface RuntimeEvaluateResult {
  readonly result?: { readonly value?: unknown; readonly description?: string }
  readonly exceptionDetails?: {
    readonly text?: string
    readonly exception?: { readonly description?: string }
  }
}

/**
 * Wrap a function-body string (the transport-wide eval contract) into a CDP
 * `Runtime.evaluate` expression. The argument is embedded as a JSON literal —
 * JSON is a JS literal subset except U+2028/U+2029, which are escaped.
 */
export function buildEvalExpression(body: string, arg: unknown): string {
  const serialised = JSON.stringify(arg === undefined ? null : arg) ?? 'null'
  const safe = serialised.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  return `(async (arg) => {\n${body}\n})(${safe})`
}

/** Readable text for an arbitrary value: strings as-is, primitives via String, objects as JSON. */
export function unknownToText(value: unknown): string {
  if (typeof value === 'string') return value
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    typeof value === 'symbol'
  ) {
    return String(value)
  }
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  try {
    return JSON.stringify(value) ?? Object.prototype.toString.call(value)
  } catch {
    return Object.prototype.toString.call(value)
  }
}

/** Render one console-argument RemoteObject to text. */
export function remoteObjectToText(obj: {
  readonly value?: unknown
  readonly description?: string
}): string {
  if (obj.value !== undefined) {
    return unknownToText(obj.value)
  }
  return obj.description ?? ''
}

/** Options accepted by {@link evaluateExpression}. */
export interface EvaluateExpressionOptions {
  /**
   * Expose the inspector's command-line API (`require`, …) to the expression.
   * Needed for Node-inspector targets (the Injector transport) where `require`
   * is not a global in the evaluated context.
   */
  readonly includeCommandLineAPI?: boolean
  /** Per-call timeout override. */
  readonly timeoutMs?: number
  /** Execution context to evaluate in; the target's main frame when omitted. */
  readonly contextId?: number
}

/**
 * Evaluate a function-body string against a connection via `Runtime.evaluate`
 * with `awaitPromise` (the eval contract is an async body) and `returnByValue`.
 * Throws `EVAL_RUNTIME_ERROR` when the evaluated code threw.
 */
export async function evaluateExpression<T = unknown>(
  conn: CdpConnection,
  body: string,
  arg?: unknown,
  opts: EvaluateExpressionOptions = {},
): Promise<T> {
  try {
    await conn.enable('Runtime')
  } catch {
    // Some targets evaluate fine without an explicit Runtime.enable.
  }
  const result = await conn.send<RuntimeEvaluateResult>(
    'Runtime.evaluate',
    {
      expression: buildEvalExpression(body, arg),
      awaitPromise: true,
      returnByValue: true,
      ...(opts.includeCommandLineAPI === true ? { includeCommandLineAPI: true } : {}),
      ...(opts.contextId !== undefined ? { contextId: opts.contextId } : {}),
    },
    opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {},
  )
  if (result.exceptionDetails !== undefined) {
    const detail =
      result.exceptionDetails.exception?.description ??
      result.exceptionDetails.text ??
      'evaluation threw'
    throw new StagewrightError('EVAL_RUNTIME_ERROR', `CDP evaluation threw: ${detail}`, {
      url: conn.url,
    })
  }
  return result.result?.value as T
}
