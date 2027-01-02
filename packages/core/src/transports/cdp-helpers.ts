/**
 * Shared constants, process-control helpers, discovery utilities, and data converters
 * for {@link CDPTransport} and {@link CdpSession}.
 *
 * @module
 */

import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import process from 'node:process'

import { StagewrightError } from '../errors/registry.js'
import type { CdpConnection, WebSocketFactory } from './cdp-connection.js'
import {
  applyResponse,
  type CdpRequestPaused,
  type CdpResponse,
  type InflightRequest,
} from './cdp-network.js'
import { headerValue } from './network-filter.js'
import type {
  NetworkStub,
  NetworkStubResponse,
  StorageCookie,
  SurfaceDescriptor,
  SurfaceKind,
  TransportCapabilities,
  TransportId,
} from './types.js'

export const TRANSPORT_ID: TransportId = 'cdp'

/** Default budget for a graceful `Browser.close` before escalating. */
export const STOP_GRACEFUL_BUDGET_MS = 10_000
/** Default budget for a packaged process to expose CDP and its first page target. */
export const LAUNCH_BUDGET_MS = 30_000
/** Budget for the `/json/version` + `/json/list` HTTP discovery probes. */
export const DISCOVERY_TIMEOUT_MS = 5_000
/** Each packaged-launch discovery request is short so one dead probe cannot consume the budget. */
export const LAUNCH_PROBE_TIMEOUT_MS = 750
/** Delay between packaged-launch discovery attempts. */
export const LAUNCH_POLL_INTERVAL_MS = 100
/** Best-effort SIGKILL reap budget for an owned packaged process. */
export const PROCESS_REAP_BUDGET_MS = 2_000
/** Reconnect attempts after an attached session's browser socket drops. */
export const RECONNECT_ATTEMPTS = 3
/** Backoff before the second reconnect attempt; doubles for each later one. */
export const RECONNECT_BACKOFF_MS = 250
/** Upper bound for one reconnect, across every attempt. */
export const RECONNECT_BUDGET_MS = 10_000
/** Max console entries retained per session (matches the Playwright transport). */
export const CONSOLE_CAP = 1000
/** Max dialog events retained per session (matches the Playwright transport). */
export const DIALOG_CAP = 200
/** Budget for a selected frame to expose its main-world context, e.g. mid-navigation. */
export const FRAME_CONTEXT_WAIT_MS = 2_000
/** Poll interval while waiting for a frame's main-world context. */
export const FRAME_CONTEXT_POLL_MS = 50
/** Upper bound on frame boundaries walked to an input root; guards a malformed parent chain. */
export const MAX_FRAME_DEPTH = 64
/** Frames waited for an out-of-process frame's pointer move to land before giving up. */
export const POINTER_SETTLE_ATTEMPTS = 10

/** Fetches and JSON-parses an HTTP discovery endpoint, bounded. Injectable seam. */
export type FetchJson = (url: string, timeoutMs: number) => Promise<unknown>

/** Sends SIGKILL to a pid. Injectable seam so unit tests never kill a real process. */
export type KillProcess = (pid: number) => void
/** Spawns a packaged executable. Injectable seam so unit tests never create a process. */
export type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess
/** Reserves one currently-free TCP port on IPv4 loopback. Injectable seam for deterministic tests. */
export type ReserveLoopbackPort = () => Promise<number>

export const defaultFetchJson: FetchJson = async (url, timeoutMs) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url}`)
  }
  return response.json()
}

export const defaultKillProcess: KillProcess = (pid) => {
  process.kill(pid, 'SIGKILL')
}

export const defaultSpawnProcess: SpawnProcess = (command, args, options) =>
  spawn(command, [...args], options)

export const defaultReserveLoopbackPort: ReserveLoopbackPort = async () => {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true })
  })
  server.unref()
  const address = server.address()
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) reject(error)
      else resolve()
    })
  })
  if (address === null || typeof address === 'string') {
    throw new StagewrightError(
      'INTERNAL_ERROR',
      'Could not determine the reserved loopback port.',
      { transport: TRANSPORT_ID },
    )
  }
  return address.port
}

export function processHasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

export async function waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (processHasExited(child)) return true
  if (timeoutMs <= 0) return false
  return new Promise<boolean>((resolve) => {
    let timer: NodeJS.Timeout | undefined
    const finish = (exited: boolean) => {
      if (timer !== undefined) clearTimeout(timer)
      child.removeListener('exit', onExit)
      resolve(exited)
    }
    const onExit = () => finish(true)
    child.once('exit', onExit)
    timer = setTimeout(() => finish(processHasExited(child)), timeoutMs)
    timer.unref()
  })
}

/** Process groups of detached packaged apps still owned, killed if this process exits first. */
export const ownedGroups = new Set<number>()
let exitHookInstalled = false

export function holdGroup(pid: number): void {
  ownedGroups.add(pid)
  if (exitHookInstalled) return
  exitHookInstalled = true
  // A detached child no longer receives the signals sent to this process's own group.
  process.once('exit', () => {
    for (const group of ownedGroups) {
      try {
        process.kill(-group, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  })
}

export interface ProcessControl {
  readonly ownsProcess: boolean
  readonly kill?: () => boolean | Promise<boolean>
  /** Called once the session no longer owns the process. */
  readonly release?: () => void
  readonly waitForExit?: (timeoutMs: number) => Promise<boolean>
  /** Switches the transport added to a process it launched. */
  readonly launchSwitches?: readonly string[]
}

export function formatLoopbackHostForHttp(host: string): string {
  return host === '::1' ? '[::1]' : host
}

export function httpBaseFromCdpWebSocket(parsed: URL): string {
  const protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
  return `${protocol}//${parsed.host}`
}

export function unsupported(
  method: string,
  capability: keyof TransportCapabilities,
): StagewrightError {
  return new StagewrightError('TRANSPORT_UNSUPPORTED', `CDPTransport does not support ${method}.`, {
    transport: TRANSPORT_ID,
    method,
    capability,
  })
}

/**
 * For a seam method whose capability is honest-false here (the clock seam). The capability gate
 * (`canControlClock: false`) refuses a caller first; this is the contract-level signal for a direct
 * caller that bypasses the gate, distinct from a permanent transport limitation.
 */
export function notImplemented(method: string): StagewrightError {
  return new StagewrightError(
    'NOT_IMPLEMENTED',
    `CDPTransport does not yet implement ${method}; clock control over the CDP Emulation domain is a planned follow-up.`,
    { transport: TRANSPORT_ID, method },
  )
}

/** The `Network.Cookie` slice we read. `expires` is epoch SECONDS; `-1` means a session cookie. */
export interface CdpCookie {
  readonly name: string
  readonly value: string
  readonly domain?: string
  readonly path?: string
  readonly expires?: number
  readonly httpOnly?: boolean
  readonly secure?: boolean
  readonly sameSite?: 'Strict' | 'Lax' | 'None'
}

/** Map a CDP cookie to the JSON-serialisable {@link StorageCookie} (drops the `-1` session sentinel). */
export function cdpCookieToStorage(c: CdpCookie): StorageCookie {
  return {
    name: c.name,
    value: c.value,
    ...(c.domain !== undefined ? { domain: c.domain } : {}),
    ...(c.path !== undefined ? { path: c.path } : {}),
    ...(c.expires !== undefined && c.expires >= 0 ? { expires: c.expires } : {}),
    ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
    ...(c.secure !== undefined ? { secure: c.secure } : {}),
    ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
  }
}

/** Max network events retained per session; older ones are dropped and counted in the overflow. */
export const NETWORK_CAP = 1000

/**
 * Max in-flight request records retained while capture is armed. A request whose completion event
 * (`loadingFinished`/`loadingFailed`) never arrives — target destroyed mid-flight, a hung request,
 * an SSE/long-poll stream — would otherwise accumulate its headers + inline post-data in `#inflight`
 * unboundedly until stop/re-arm. Once the cap is reached the OLDEST inflight record is evicted (its
 * eventual completion simply finds no record and is ignored), bounding memory on a long capture.
 */
export const INFLIGHT_CAP = 2000

/** Resolve after `ms`, for a stub's simulated slow endpoint (`delayMs`). */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** The composite key prefix for one target's in-flight entries. */
export function inflightTargetPrefix(targetId: string): string {
  return `${targetId} `
}

/** The composite key for the in-flight correlation map: a request id is unique per target only. */
export function inflightKey(targetId: string, requestId: string): string {
  return `${inflightTargetPrefix(targetId)}${requestId}`
}

/** A registered stub plus its remaining-use budget (`Infinity` when {@link NetworkStub.times} is unset). */
export interface ActiveStub {
  readonly stub: NetworkStub
  remaining: number
}

/** The response a stub fulfilled a request with, applied to its capture record. */
export interface FulfilledResponse {
  readonly response: CdpResponse
  readonly body?: Buffer
}

export function applyFulfilled(inflight: InflightRequest, fulfilled: FulfilledResponse): void {
  applyResponse(inflight, fulfilled.response)
  if (fulfilled.body !== undefined) inflight.fulfilledBody = fulfilled.body
}

const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function hasControlChars(value: string, allowTab: boolean): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0x09) {
      if (!allowTab) return true
      continue
    }
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function trimHttpOws(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && (value.charCodeAt(start) === 0x20 || value.charCodeAt(start) === 0x09)) {
    start += 1
  }
  while (
    end > start &&
    (value.charCodeAt(end - 1) === 0x20 || value.charCodeAt(end - 1) === 0x09)
  ) {
    end -= 1
  }
  return value.slice(start, end)
}

function cleanHeaderFieldValue(value: string | undefined): string | undefined {
  if (value === undefined || hasControlChars(value, true)) return undefined
  const trimmed = trimHttpOws(value)
  return trimmed === '' ? undefined : trimmed
}

function cleanOriginHeader(value: string | undefined): string | undefined {
  const trimmed = cleanHeaderFieldValue(value)
  if (trimmed === undefined) return undefined
  if (hasControlChars(trimmed, false) || /\s/.test(trimmed)) return undefined
  return trimmed
}

function cleanHttpToken(value: string | undefined): string | undefined {
  const trimmed = cleanHeaderFieldValue(value)
  if (trimmed === undefined || !HTTP_TOKEN_RE.test(trimmed)) return undefined
  return trimmed
}

function isCrossOriginHttpRequest(url: string, origin: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (origin === 'null') return true
  try {
    const parsedOrigin = new URL(origin)
    if (
      parsedOrigin.origin !== 'null' &&
      parsedOrigin.pathname === '/' &&
      parsedOrigin.search === '' &&
      parsedOrigin.hash === '' &&
      parsedOrigin.username === '' &&
      parsedOrigin.password === ''
    ) {
      return parsed.origin !== parsedOrigin.origin
    }
  } catch {
    // Non-URL origin tokens fall back to raw comparison.
  }
  return parsed.origin !== origin
}

/** Synthesized CORS preflight details for a cross-origin HTTP(S) `OPTIONS` preflight request. */
export interface CorsPreflightInfo {
  readonly method: string
  readonly headers: readonly { name: string; value: string }[]
}

/**
 * Detect a browser-initiated cross-origin CORS preflight (`OPTIONS` + `Origin` +
 * `Access-Control-Request-Method`) and build its `204` response headers.
 */
export function corsPreflightInfo(
  request: CdpRequestPaused['request'],
): CorsPreflightInfo | undefined {
  if (request.method.toUpperCase() !== 'OPTIONS') return undefined
  const requestHeaders = request.headers ?? {}
  const origin = cleanOriginHeader(headerValue(requestHeaders, 'origin'))
  const requestedMethod = cleanHttpToken(
    headerValue(requestHeaders, 'access-control-request-method'),
  )
  if (
    origin === undefined ||
    requestedMethod === undefined ||
    !isCrossOriginHttpRequest(request.url, origin)
  ) {
    return undefined
  }
  const headers: { name: string; value: string }[] = [
    { name: 'access-control-allow-origin', value: origin },
    { name: 'access-control-allow-methods', value: requestedMethod },
    { name: 'access-control-allow-credentials', value: 'true' },
    { name: 'vary', value: 'Origin' },
  ]
  const requestedHeaders = cleanHeaderFieldValue(
    headerValue(requestHeaders, 'access-control-request-headers'),
  )
  if (requestedHeaders !== undefined) {
    headers.push({ name: 'access-control-allow-headers', value: requestedHeaders })
  }
  return { method: requestedMethod, headers }
}

/** Translate a fulfill response into CDP `Fetch.fulfillRequest` header entries (name/value pairs). */
export function fetchHeaderEntries(
  fulfill: NetworkStubResponse,
  request?: CdpRequestPaused['request'],
): readonly { name: string; value: string }[] | undefined {
  const entries: { name: string; value: string }[] = []
  const headerHasContentType =
    fulfill.headers !== undefined &&
    Object.keys(fulfill.headers).some((name) => name.toLowerCase() === 'content-type')
  // The contentType shortcut IS the content-type header; skip it when an explicit `headers` entry is
  // given so that one wins, rather than emitting two content-type entries (CDP responseHeaders is a list).
  if (fulfill.contentType !== undefined && !headerHasContentType) {
    entries.push({ name: 'content-type', value: fulfill.contentType })
  }
  if (fulfill.headers !== undefined) {
    for (const [name, value] of Object.entries(fulfill.headers)) entries.push({ name, value })
  }
  if (request !== undefined) {
    const origin = cleanOriginHeader(headerValue(request.headers ?? {}, 'origin'))
    if (origin !== undefined && isCrossOriginHttpRequest(request.url, origin)) {
      const hasHeader = (lower: string) => entries.some((e) => e.name.toLowerCase() === lower)
      if (!hasHeader('access-control-allow-origin')) {
        entries.push({ name: 'access-control-allow-origin', value: origin })
        if (!hasHeader('access-control-allow-credentials')) {
          entries.push({ name: 'access-control-allow-credentials', value: 'true' })
        }
        if (!hasHeader('vary')) {
          entries.push({ name: 'vary', value: 'Origin' })
        }
      }
    }
  }
  return entries.length > 0 ? entries : undefined
}

/** Target types that host renderer surfaces. */
export type CdpTargetType = 'page' | 'webview' | 'iframe'

/** One entry from the `/json/list` discovery endpoint. */
export interface CdpTargetInfo {
  readonly id: string
  readonly type: CdpTargetType
  readonly title: string
  readonly url: string
  readonly webSocketDebuggerUrl: string
  /** The containing frame (iframe) or host page (webview); absent for page targets. */
  readonly parentId?: string
}

/** One frame of a `Page.getFrameTree` result (the slice we read). */
export interface CdpFrameTree {
  readonly frame?: { readonly id?: string; readonly url?: string; readonly urlFragment?: string }
  readonly childFrames?: readonly CdpFrameTree[]
}

/**
 * A known renderer surface, keyed by its CDP frame id (a target id equals its root frame id). The
 * mutable fields follow the frame between in-process and out-of-process hosting.
 */
export interface CdpSurfaceRecord {
  readonly id: string
  readonly frameId: string
  kind: SurfaceKind
  /** Target whose socket evaluates in this frame. */
  targetId: string
  /** Page or webview target that receives input for this frame; unknown for an orphaned frame. */
  inputTargetId: string | undefined
  parentId: string | undefined
  title: string | undefined
  url: string | undefined
  originRelation: SurfaceDescriptor['originRelation']
  closed: boolean
}

/** One surface found during discovery, before ordering. */
export interface SurfaceNode {
  readonly frameId: string
  readonly targetId: string
  readonly targetType?: CdpTargetType
  readonly parentFrameId?: string
  readonly title?: string
  readonly url?: string
}

/** The selected surface resolved to the sockets that drive it. */
export interface ActiveRenderer {
  readonly record: CdpSurfaceRecord
  /** Socket of the target hosting the frame. */
  readonly conn: CdpConnection
  /** Main-world context of an in-process frame; undefined for a target's root frame. */
  readonly contextId: number | undefined
  /** Socket of the input root (the active window target). */
  readonly input: CdpConnection
  readonly isRoot: boolean
  readonly targets: readonly CdpTargetInfo[]
}

/** A pointer moved onto an element; `probed` when its delivery into the frame is checked. */
export interface PointerTarget {
  readonly conn: CdpConnection
  readonly x: number
  readonly y: number
  readonly renderer: ActiveRenderer
  readonly probed: boolean
}

export function pointerNotDelivered(
  renderer: ActiveRenderer,
  selector: string,
  attempts: number,
): StagewrightError {
  return new StagewrightError(
    'POINTER_NOT_DELIVERED',
    `The pointer did not reach "${selector}" in surface "${renderer.record.id}"; it landed on another element or frame.`,
    { selector, surface_id: renderer.record.id, attempts },
  )
}

export function isWindowTargetType(type: unknown): type is 'page' | 'webview' {
  return type === 'page' || type === 'webview'
}

export function isWindowTarget(target: CdpTargetInfo): boolean {
  return isWindowTargetType(target.type)
}

/** Derive the per-target CDP WebSocket URL from the browser socket URL. */
export function pageWebSocketUrl(browserWsUrl: string, targetId: string): string | undefined {
  if (targetId === '') return undefined
  try {
    const parsed = new URL(browserWsUrl)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return undefined
    const match = /^(.*?)\/devtools\/browser(?:\/|$)/.exec(parsed.pathname)
    const prefix = match?.[1] ?? ''
    parsed.pathname = `${prefix}/devtools/page/${encodeURIComponent(targetId)}`
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return undefined
  }
}

/** Build a window target from `Target.targetCreated`; non-window targets return undefined. */
export function asCreatedWindowTarget(
  params: unknown,
  browserWsUrl: string,
): CdpTargetInfo | undefined {
  if (typeof params !== 'object' || params === null) return undefined
  const info = (params as { readonly targetInfo?: unknown }).targetInfo
  if (typeof info !== 'object' || info === null) return undefined
  const t = info as {
    readonly targetId?: unknown
    readonly type?: unknown
    readonly subtype?: unknown
    readonly title?: unknown
    readonly url?: unknown
  }
  if (!isWindowTargetType(t.type)) return undefined
  if (t.subtype === 'prerender') return undefined
  const url = typeof t.url === 'string' ? t.url : ''
  if (/^(?:chrome-)?devtools:\/\//i.test(url)) return undefined
  if (typeof t.targetId !== 'string' || t.targetId === '') return undefined
  const webSocketDebuggerUrl = pageWebSocketUrl(browserWsUrl, t.targetId)
  if (webSocketDebuggerUrl === undefined) return undefined
  return {
    id: t.targetId,
    type: t.type,
    title: typeof t.title === 'string' ? t.title : '',
    url,
    webSocketDebuggerUrl,
  }
}

/** Extract `targetId` from a `Target.targetDestroyed` event payload. */
export function destroyedTargetId(params: unknown): string | undefined {
  if (typeof params !== 'object' || params === null) return undefined
  const targetId = (params as { readonly targetId?: unknown }).targetId
  return typeof targetId === 'string' && targetId !== '' ? targetId : undefined
}

export function frameUrl(frame: CdpFrameTree['frame']): string | undefined {
  const url = `${frame?.url ?? ''}${frame?.urlFragment ?? ''}`
  return url === '' ? undefined : url
}

export function findFrame(
  tree: CdpFrameTree | undefined,
  frameId: string,
): CdpFrameTree | undefined {
  if (tree === undefined) return undefined
  if (tree.frame?.id === frameId) return tree
  for (const child of tree.childFrames ?? []) {
    const found = findFrame(child, frameId)
    if (found !== undefined) return found
  }
  return undefined
}

export function surfaceError(
  code: 'SURFACE_NOT_FOUND' | 'SURFACE_CLOSED' | 'SURFACE_UNSUPPORTED',
  surfaceId: string,
  message: string,
): StagewrightError {
  return new StagewrightError(code, message, { transport: TRANSPORT_ID, surfaceId })
}

/** Shape of `Runtime.consoleAPICalled` event params (the slice we read). */
export interface ConsoleApiCalledParams {
  readonly type?: string
  readonly args?: readonly { readonly value?: unknown; readonly description?: string }[]
}

/** Shape of `Page.javascriptDialogOpening` event params (the slice we read). */
export interface DialogOpeningParams {
  readonly type?: string
  readonly message?: string
  readonly defaultPrompt?: string
}

/** Validated renderer targets from `/json/list`; workers, devtools and other types are dropped. */
export function asRendererTargets(value: unknown): readonly CdpTargetInfo[] {
  if (!Array.isArray(value)) return []
  const targets: CdpTargetInfo[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const t = entry as { readonly [K in keyof CdpTargetInfo]?: unknown }
    if (t.type !== 'page' && t.type !== 'webview' && t.type !== 'iframe') continue
    if (typeof t.id !== 'string' || typeof t.webSocketDebuggerUrl !== 'string') continue
    targets.push({
      id: t.id,
      type: t.type,
      title: typeof t.title === 'string' ? t.title : '',
      url: typeof t.url === 'string' ? t.url : '',
      webSocketDebuggerUrl: t.webSocketDebuggerUrl,
      ...(t.type !== 'page' && typeof t.parentId === 'string' ? { parentId: t.parentId } : {}),
    })
  }
  return targets
}

/** Window roots from `/json/list`: page targets and webview guests. */
export function asWindowTargets(value: unknown): readonly CdpTargetInfo[] {
  return asRendererTargets(value).filter(isWindowTarget)
}

/** Dependency seams threaded from the transport into each session. */
export interface CdpSessionDeps {
  readonly wsFactory: WebSocketFactory | undefined
  readonly fetchJson: FetchJson
  readonly killProcess: KillProcess
  readonly defaultMethodTimeoutMs: number | undefined
  readonly platform: NodeJS.Platform
}
