/**
 * Opt-in post-action observation (`observe: true`) shared across mutating core tools.
 *
 * Captures a pre-action watermark (taking NO ref lock) right before the action executes,
 * then — after the action succeeds and any ref lock is released — settles briefly
 * (`paint -> triggered network quiet -> paint`), walks and reconciles the live DOM,
 * computes a token-bounded compact diff (or full snapshot fallback), publishes an
 * `application/json` artifact when truncated, and attaches new console/page errors and
 * privacy-projected failed network requests.
 *
 * @module
 */

import type { ArtifactDescriptor, ArtifactUnavailable } from '../resources/artifacts.js'
import type { ManagedSession } from '../server/session-manager.js'
import {
  type Snapshot,
  compactDiff,
  detectRendererReload,
  diffSnapshots,
  renderDiffText,
  renderEntryLine,
  renderSnapshotText,
  truncateDiffToBudget,
} from '../snapshot/index.js'
import type { ConsoleEntry, ITransport, TransportSession } from '../transports/index.js'
import { isRendererNavigation } from '../transports/navigation.js'
import { awaitRendererReady } from './lifecycle/ready.js'
import { loadInjectedWalker, runWalk } from './snapshot/inject.js'
import { reconcileRetagAndStore } from './snapshot/refs.js'
import type { ToolContext } from './types.js'
import { sleep } from './wait/sleep.js'

/** Inline token budget for the compact post-action diff. */
export const OBSERVE_DIFF_BUDGET_TOKENS = 1000
/** Maximum inline text characters for `diff_text` / `snapshot_text` (clipped on newline). */
export const MAX_OBSERVE_TEXT_CHARS = 6000
/** Maximum entries rendered inline for a `kind: 'full'` observation fallback. */
export const MAX_OBSERVE_FULL_ENTRIES = 80
/** Total post-action settle budget in ms (`paint -> network quiet -> paint`). */
export const OBSERVE_SETTLE_BUDGET_MS = 300
/** Cap on each renderer paint-settle slice in ms. */
const OBSERVE_PAINT_BUDGET_MS = 50
/** Interval between in-flight network checks during settle. */
const OBSERVE_NETWORK_POLL_MS = 25
/** Recovery readiness budget when an action triggers a full-document navigation. */
const OBSERVE_NAV_READY_BUDGET_MS = 1500
/** Clock-skew slack (ms) when comparing V8 event timestamps against the Node watermark. */
const OBSERVE_CLOCK_SKEW_MS = 50
/** Max console/pageerror entries included inline. */
const MAX_OBSERVE_ERRORS = 20
/** Max characters per inline error message. */
const MAX_OBSERVE_ERROR_TEXT_CHARS = 400
/** Max failed network requests included inline. */
const MAX_OBSERVE_FAILED_REQUESTS = 20
/** Max characters per inline URL (failed request or error location). */
const MAX_OBSERVE_URL_CHARS = 300
/** Max characters per inline failed-request failure message. */
const MAX_OBSERVE_FAILURE_CHARS = 200

/** Compact console/pageerror entry surfaced in `observation.errors`. */
export interface ObserveConsoleError {
  readonly type: 'error' | 'pageerror'
  readonly text: string
  readonly timestamp: number
  readonly location?: ConsoleEntry['location']
}

/**
 * Privacy-projected failed network request surfaced in `observation.failed_requests`.
 * Deliberately excludes request/response headers and bodies.
 */
export interface ObserveFailedRequest {
  readonly method: string
  readonly url: string
  readonly status?: number
  readonly failure?: string
  readonly resource_type?: string
}

/** Pre-truncation diff counts. */
export interface ObserveDiffCounts {
  readonly added: number
  readonly removed: number
  readonly changed: number
}

/** Post-action observation attached to a tool's success envelope when `observe: true`. */
export interface PostActionObservation {
  readonly surface_id?: string
  readonly kind: 'diff' | 'full' | 'unavailable'
  readonly diff_text?: string
  readonly counts?: ObserveDiffCounts
  readonly snapshot_text?: string
  readonly entry_count?: number
  readonly renderer_reloaded: boolean
  readonly url_changed: boolean
  readonly previous_url?: string
  readonly url?: string
  readonly network_settled: boolean | null
  readonly truncated: boolean
  readonly artifact?: ArtifactDescriptor
  readonly artifact_unavailable?: ArtifactUnavailable
  readonly errors: readonly ObserveConsoleError[]
  readonly errors_truncated?: number
  readonly failed_requests: readonly ObserveFailedRequest[]
  readonly failed_requests_truncated?: number
  readonly snapshot_error?: string
}

/** Pre-action state captured right before an action executes (never takes a ref lock). */
export interface ObserveWatermark {
  readonly startedAt: number
  readonly consoleTotal: number
  readonly consoleClearGeneration?: number
  readonly networkTotal?: number
  readonly networkClearGeneration?: number
  readonly surfaceId?: string
  readonly baselineSnapshot?: Snapshot
}

/** Optional overrides supplied by callers that already handled navigation or testing seams. */
export interface CollectObservationOptions {
  readonly documentReplaced?: boolean
  readonly previousUrl?: string
  readonly alreadyWaitedReady?: boolean
  readonly loadBundle?: () => string
}

/** Minimal renderer-side settle: microtask flush + one bounded animation frame. */
const OBSERVE_PAINT_BODY = `
const capMs = typeof arg?.timeoutMs === 'number' ? Math.max(0, arg.timeoutMs) : ${OBSERVE_PAINT_BUDGET_MS};
await Promise.resolve();
if (
  typeof requestAnimationFrame !== 'function' ||
  (typeof document !== 'undefined' && document.visibilityState === 'hidden')
) {
  return true;
}
await new Promise((resolve) => {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    resolve(true);
  };
  const timer = setTimeout(finish, capMs);
  requestAnimationFrame(finish);
});
return true;
`

/**
 * Slice items appended to a capped ring buffer since `watermarkTotal`.
 * Handles ring-buffer burst rollover (clamping to `items.length`) and falls back to
 * timestamp filtering when a concurrent clear/re-arm resets the buffer (`generationChanged`,
 * `delta < 0`, or — when the transport does not report a clear generation — an item before
 * the assumed watermark boundary already has `timestamp > startedAt`).
 */
export function sliceSinceWatermark<T extends { readonly timestamp: number }>(
  items: readonly T[],
  overflowed: number,
  watermarkTotal: number,
  startedAt: number,
  opts: {
    readonly generationChanged?: boolean
    readonly generationTracked?: boolean
    readonly fallbackMinTimestamp?: number
    readonly boundaryClockSlackMs?: number
  } = {},
): readonly T[] {
  const minTimestamp = opts.fallbackMinTimestamp ?? startedAt
  const afterTotal = items.length + overflowed
  const delta = afterTotal - watermarkTotal
  if (opts.generationChanged === true || delta < 0) {
    return items.filter((item) => item.timestamp >= minTimestamp)
  }
  const count = Math.min(delta, items.length)
  const startIdx = items.length - count
  if (opts.generationTracked !== true && startIdx > 0) {
    const boundary = items[startIdx - 1]
    const threshold = startedAt + (opts.boundaryClockSlackMs ?? 0)
    if (boundary !== undefined && boundary.timestamp > threshold) {
      return items.filter((item) => item.timestamp >= minTimestamp)
    }
  }
  if (count === 0) return []
  return items.slice(startIdx)
}

/**
 * Capture the pre-action watermark right before the action runs. Never acquires
 * `SnapshotStore.withRefLock`, so it is safe to call inside `withFreshRefs`.
 */
export async function captureObserveWatermark(
  ctx: Pick<ToolContext, 'snapshots' | 'signal'>,
  session: TransportSession,
  transport: ITransport,
  sessionId: string,
): Promise<ObserveWatermark> {
  ctx.signal?.throwIfAborted()
  let surfaceId: string | undefined
  let baselineSnapshot: Snapshot | undefined
  try {
    const surface = await session.activeSurface()
    surfaceId = surface.id
    baselineSnapshot = ctx.snapshots.get(sessionId, surface.id)
  } catch {
    ctx.signal?.throwIfAborted()
  }

  let consoleTotal = 0
  let consoleClearGeneration: number | undefined
  try {
    const logs = await session.consoleLogs()
    consoleTotal = logs.entries.length + logs.overflowed
    consoleClearGeneration = logs.clearGeneration
  } catch {
    ctx.signal?.throwIfAborted()
  }

  let networkTotal: number | undefined
  let networkClearGeneration: number | undefined
  if (transport.capabilities.canIntercept) {
    try {
      const net = await session.networkEvents()
      networkTotal = net.events.length + net.overflowed
      networkClearGeneration = net.clearGeneration
    } catch {
      ctx.signal?.throwIfAborted()
    }
  }

  const startedAt = Date.now()
  return {
    startedAt,
    consoleTotal,
    ...(consoleClearGeneration !== undefined ? { consoleClearGeneration } : {}),
    ...(networkTotal !== undefined ? { networkTotal } : {}),
    ...(networkClearGeneration !== undefined ? { networkClearGeneration } : {}),
    ...(surfaceId !== undefined ? { surfaceId } : {}),
    ...(baselineSnapshot !== undefined ? { baselineSnapshot } : {}),
  }
}

function readInFlightCount(session: TransportSession, sinceMs: number): number | undefined {
  if (typeof session.inFlightNetworkCount !== 'function') return undefined
  try {
    return session.inFlightNetworkCount(sinceMs)
  } catch {
    return undefined
  }
}

/**
 * Bounded `paint -> triggered network quiet -> paint` settle within {@link OBSERVE_SETTLE_BUDGET_MS}.
 * Always passes `{ realTimers: true }` on renderer evals so frozen clocks never hang.
 */
async function settleAfterAction(
  ctx: Pick<ToolContext, 'signal'>,
  session: TransportSession,
  transport: ITransport,
  startedAt: number,
): Promise<{ readonly networkSettled: boolean | null; readonly navigated: boolean }> {
  const deadline = Date.now() + OBSERVE_SETTLE_BUDGET_MS
  let navigated = false

  if (transport.capabilities.supportsRendererEval) {
    ctx.signal?.throwIfAborted()
    const paintMs = Math.min(OBSERVE_PAINT_BUDGET_MS, Math.max(0, deadline - Date.now()))
    if (paintMs > 0) {
      try {
        await session.evaluate(
          'renderer',
          OBSERVE_PAINT_BODY,
          { timeoutMs: paintMs },
          { realTimers: true },
        )
      } catch (err) {
        ctx.signal?.throwIfAborted()
        if (isRendererNavigation(err)) {
          navigated = true
        }
      }
    }
  }

  if (navigated) {
    const count = readInFlightCount(session, startedAt)
    return { networkSettled: count === undefined ? null : count === 0, navigated: true }
  }

  let networkSettled: boolean | null
  let waitedForNetwork = false
  const initialCount = readInFlightCount(session, startedAt)
  if (initialCount === undefined) {
    networkSettled = null
  } else if (initialCount === 0) {
    networkSettled = true
  } else {
    waitedForNetwork = true
    networkSettled = false
    while (Date.now() < deadline) {
      ctx.signal?.throwIfAborted()
      const waitMs = Math.min(OBSERVE_NETWORK_POLL_MS, Math.max(0, deadline - Date.now()))
      if (waitMs <= 0) break
      await sleep(waitMs, ctx.signal)
      const count = readInFlightCount(session, startedAt)
      if (count === undefined) {
        networkSettled = null
        break
      }
      if (count === 0) {
        networkSettled = true
        break
      }
    }
  }

  if (waitedForNetwork && networkSettled === true && transport.capabilities.supportsRendererEval) {
    ctx.signal?.throwIfAborted()
    const remainingMs = Math.max(0, deadline - Date.now())
    const paintMs = Math.min(OBSERVE_PAINT_BUDGET_MS, remainingMs)
    if (paintMs > 0) {
      try {
        await session.evaluate(
          'renderer',
          OBSERVE_PAINT_BODY,
          { timeoutMs: paintMs },
          { realTimers: true },
        )
      } catch (err) {
        ctx.signal?.throwIfAborted()
        if (isRendererNavigation(err)) {
          navigated = true
        }
      }
    }
  }

  return { networkSettled, navigated }
}

function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`
}

const MAX_URL_SANITIZE_DEPTH = 3
const NESTED_URL_SCHEMES = new Set(['blob:', 'view-source:', 'filesystem:'])

/** Linear-time authority userinfo strip for malformed/relative URLs rejected by `new URL()`. */
function stripAuthorityUserinfoLinear(url: string): string {
  let authorityStart = -1
  if (url.startsWith('//')) {
    authorityStart = 2
  } else {
    const schemeSep = url.indexOf('://')
    if (schemeSep > 0) authorityStart = schemeSep + 3
  }
  if (authorityStart === -1) return url
  const slash = url.indexOf('/', authorityStart)
  const backslash = url.indexOf('\\', authorityStart)
  let authorityEnd = url.length
  if (slash !== -1 && slash < authorityEnd) authorityEnd = slash
  if (backslash !== -1 && backslash < authorityEnd) authorityEnd = backslash
  const at = url.lastIndexOf('@', authorityEnd - 1)
  if (at < authorityStart) return url
  return `${url.slice(0, authorityStart)}${url.slice(at + 1)}`
}

function sanitizeDataUrl(trimmed: string, maxChars: number): string {
  const comma = trimmed.indexOf(',')
  if (comma === -1) return 'data:[omitted]'
  const header = trimmed.slice(0, comma).replace(/[?#].*$/, '')
  return truncateChars(`${header},[omitted]`, maxChars)
}

function sanitizeObserveUrlInner(raw: string, maxChars: number, depth: number): string {
  const trimmed = raw.trim()
  if (/^data:/i.test(trimmed)) {
    return sanitizeDataUrl(trimmed, maxChars)
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'data:') {
      return sanitizeDataUrl(parsed.toString(), maxChars)
    }
    if (NESTED_URL_SCHEMES.has(parsed.protocol)) {
      const normalized = parsed.toString()
      const innerRaw = normalized.slice(parsed.protocol.length)
      if (depth < MAX_URL_SANITIZE_DEPTH) {
        const inner = sanitizeObserveUrlInner(innerRaw, maxChars, depth + 1)
        return truncateChars(`${parsed.protocol}${inner}`, maxChars)
      }
      return truncateChars(`${parsed.protocol}[omitted]`, maxChars)
    }
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return truncateChars(parsed.toString(), maxChars)
  } catch {
    const cut = trimmed.search(/[?#]/)
    const withoutQuery = cut === -1 ? trimmed : trimmed.slice(0, cut)
    const stripped = stripAuthorityUserinfoLinear(withoutQuery)
    return truncateChars(stripped, maxChars)
  }
}

/**
 * Strip URL credentials, query strings, fragments, nested-scheme credentials, and `data:`
 * payloads before surfacing a URL inline in `observation`, then cap length.
 */
function sanitizeObserveUrl(raw: string, maxChars: number): string {
  return sanitizeObserveUrlInner(raw, maxChars, 0)
}

function sanitizeObserveLocation(
  location: ConsoleEntry['location'],
): ConsoleEntry['location'] | undefined {
  if (location === undefined) return undefined
  const url =
    location.url !== undefined ? sanitizeObserveUrl(location.url, MAX_OBSERVE_URL_CHARS) : undefined
  if (url === undefined && location.line === undefined && location.column === undefined) {
    return undefined
  }
  return {
    ...(url !== undefined ? { url } : {}),
    ...(location.line !== undefined ? { line: location.line } : {}),
    ...(location.column !== undefined ? { column: location.column } : {}),
  }
}

function clipOnNewline(
  text: string,
  maxChars: number,
): { readonly text: string; readonly clipped: boolean } {
  if (text.length <= maxChars) return { text, clipped: false }
  const slice = text.slice(0, maxChars)
  const lastNewline = slice.lastIndexOf('\n')
  if (lastNewline > 0) {
    return { text: slice.slice(0, lastNewline), clipped: true }
  }
  return { text: slice, clipped: true }
}

function renderBoundedFullSnapshot(snapshot: Snapshot): {
  readonly text: string
  readonly truncated: boolean
} {
  const total = snapshot.entries.length
  const entriesTruncated = total > MAX_OBSERVE_FULL_ENTRIES
  const shown = entriesTruncated
    ? snapshot.entries.slice(0, MAX_OBSERVE_FULL_ENTRIES)
    : snapshot.entries
  const header = renderSnapshotText({ ...snapshot, entries: [] }).replace(
    /entries=0$/,
    `entries=${total}`,
  )
  const raw = [header, ...shown.map(renderEntryLine)].join('\n')
  const clipped = clipOnNewline(raw, MAX_OBSERVE_TEXT_CHARS)
  return { text: clipped.text, truncated: entriesTruncated || clipped.clipped }
}

function shortenError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  const firstLine = msg.split('\n', 1)[0] ?? msg
  return truncateChars(firstLine, 200)
}

async function collectDiagnostics(
  ctx: Pick<ToolContext, 'signal'>,
  session: TransportSession,
  transport: ITransport,
  watermark: ObserveWatermark,
): Promise<{
  readonly errors: readonly ObserveConsoleError[]
  readonly errorsTruncated: number
  readonly failedRequests: readonly ObserveFailedRequest[]
  readonly failedRequestsTruncated: number
}> {
  let errors: ObserveConsoleError[] = []
  let errorsTruncated = 0
  try {
    const { entries, overflowed, clearGeneration } = await session.consoleLogs()
    const floorMs = watermark.startedAt - OBSERVE_CLOCK_SKEW_MS
    const consoleGenerationTracked =
      watermark.consoleClearGeneration !== undefined && clearGeneration !== undefined
    const consoleCleared =
      consoleGenerationTracked && clearGeneration !== watermark.consoleClearGeneration
    const recent = sliceSinceWatermark(
      entries,
      overflowed,
      watermark.consoleTotal,
      watermark.startedAt,
      {
        generationChanged: consoleCleared,
        generationTracked: consoleGenerationTracked,
        fallbackMinTimestamp: floorMs,
        boundaryClockSlackMs: OBSERVE_CLOCK_SKEW_MS,
      },
    )
    const filtered = recent.filter(
      (entry) =>
        (entry.type === 'error' || entry.type === 'pageerror') && entry.timestamp >= floorMs,
    )
    if (filtered.length > MAX_OBSERVE_ERRORS) {
      errorsTruncated = filtered.length - MAX_OBSERVE_ERRORS
    }
    errors = filtered.slice(0, MAX_OBSERVE_ERRORS).map((entry) => {
      const location = sanitizeObserveLocation(entry.location)
      return {
        type: entry.type as 'error' | 'pageerror',
        text: truncateChars(entry.text, MAX_OBSERVE_ERROR_TEXT_CHARS),
        timestamp: entry.timestamp,
        ...(location !== undefined ? { location } : {}),
      }
    })
  } catch {
    ctx.signal?.throwIfAborted()
  }

  let failedRequests: ObserveFailedRequest[] = []
  let failedRequestsTruncated = 0
  if (transport.capabilities.canIntercept && watermark.networkTotal !== undefined) {
    try {
      // Read-only: never clear the shared network capture buffer.
      const { events, overflowed, clearGeneration } = await session.networkEvents()
      const networkGenerationTracked =
        watermark.networkClearGeneration !== undefined && clearGeneration !== undefined
      const networkCleared =
        networkGenerationTracked && clearGeneration !== watermark.networkClearGeneration
      const recent = sliceSinceWatermark(
        events,
        overflowed,
        watermark.networkTotal,
        watermark.startedAt,
        {
          generationChanged: networkCleared,
          generationTracked: networkGenerationTracked,
        },
      )
      const failed = recent.filter(
        (event) =>
          event.failure !== undefined || (event.status !== undefined && event.status >= 400),
      )
      if (failed.length > MAX_OBSERVE_FAILED_REQUESTS) {
        failedRequestsTruncated = failed.length - MAX_OBSERVE_FAILED_REQUESTS
      }
      // Strict privacy projection: never expose headers, bodies, credentials, or query/fragment tokens.
      failedRequests = failed.slice(0, MAX_OBSERVE_FAILED_REQUESTS).map((event) => ({
        method: event.method,
        url: sanitizeObserveUrl(event.url, MAX_OBSERVE_URL_CHARS),
        ...(event.status !== undefined ? { status: event.status } : {}),
        ...(event.failure !== undefined
          ? { failure: truncateChars(event.failure, MAX_OBSERVE_FAILURE_CHARS) }
          : {}),
        ...(event.resourceType !== undefined ? { resource_type: event.resourceType } : {}),
      }))
    } catch {
      ctx.signal?.throwIfAborted()
    }
  }

  return { errors, errorsTruncated, failedRequests, failedRequestsTruncated }
}

/**
 * Collect a post-action observation AFTER the action succeeds and any `withFreshRefs`
 * lock has been released. Never throws for non-abort walk/renderer failures; degrades
 * gracefully to `kind: 'unavailable'` while preserving errors and failed requests.
 */
export async function collectPostActionObservation(
  ctx: Pick<ToolContext, 'snapshots' | 'artifacts' | 'signal'>,
  managed: ManagedSession,
  watermark: ObserveWatermark,
  opts: CollectObservationOptions = {},
): Promise<PostActionObservation> {
  ctx.signal?.throwIfAborted()
  const { session, transport } = managed
  const loadBundle = opts.loadBundle ?? loadInjectedWalker

  const settle = await settleAfterAction(ctx, session, transport, watermark.startedAt)
  let networkSettled = settle.networkSettled

  const buildUnavailable = async (
    snapshotError: string,
    rendererReloaded: boolean,
  ): Promise<PostActionObservation> => {
    const diag = await collectDiagnostics(ctx, session, transport, watermark)
    return {
      kind: 'unavailable',
      renderer_reloaded: rendererReloaded,
      url_changed: false,
      network_settled: networkSettled,
      truncated: false,
      errors: diag.errors,
      ...(diag.errorsTruncated > 0 ? { errors_truncated: diag.errorsTruncated } : {}),
      failed_requests: diag.failedRequests,
      ...(diag.failedRequestsTruncated > 0
        ? { failed_requests_truncated: diag.failedRequestsTruncated }
        : {}),
      snapshot_error: snapshotError,
    }
  }

  if (!transport.capabilities.supportsRendererEval) {
    return buildUnavailable(
      'Renderer evaluation is not supported by this transport.',
      Boolean(opts.documentReplaced),
    )
  }

  const walkAndStoreOnce = async (): Promise<{
    readonly surfaceId: string
    readonly curr: Snapshot
  }> => {
    for (;;) {
      ctx.signal?.throwIfAborted()
      const surface = await session.activeSurface()
      const outcome = await ctx.snapshots.withRefLock(
        managed.id,
        surface.id,
        async () => {
          ctx.signal?.throwIfAborted()
          if ((await session.activeSurface()).id !== surface.id) return undefined
          const stored = ctx.snapshots.get(managed.id, surface.id)
          const walked = await runWalk<Snapshot>(session, loadBundle(), {}, ctx.signal)
          if (walked === undefined || !Array.isArray(walked.entries)) {
            throw new Error('Snapshot walker returned an invalid payload.')
          }
          const stabilised = await reconcileRetagAndStore({
            session,
            store: ctx.snapshots,
            sessionId: managed.id,
            surfaceId: surface.id,
            prev: stored,
            walked,
          })
          return { surfaceId: surface.id, curr: stabilised.curr }
        },
        ctx.signal,
      )
      if (outcome !== undefined) return outcome
    }
  }

  let walked: { readonly surfaceId: string; readonly curr: Snapshot } | undefined
  let recoveredFromNavigation = false

  if (settle.navigated) {
    recoveredFromNavigation = true
    if (opts.alreadyWaitedReady !== true) {
      await awaitRendererReady(session, OBSERVE_NAV_READY_BUDGET_MS, ctx.signal)
    }
    const postNavCount = readInFlightCount(session, watermark.startedAt)
    networkSettled = postNavCount === undefined ? null : postNavCount === 0
    try {
      walked = await walkAndStoreOnce()
    } catch (err) {
      ctx.signal?.throwIfAborted()
      return buildUnavailable(shortenError(err), true)
    }
  } else {
    try {
      walked = await walkAndStoreOnce()
    } catch (err) {
      ctx.signal?.throwIfAborted()
      if (isRendererNavigation(err) && opts.alreadyWaitedReady !== true) {
        recoveredFromNavigation = true
        await awaitRendererReady(session, OBSERVE_NAV_READY_BUDGET_MS, ctx.signal)
        const postNavCount = readInFlightCount(session, watermark.startedAt)
        networkSettled = postNavCount === undefined ? null : postNavCount === 0
        try {
          walked = await walkAndStoreOnce()
        } catch (retryErr) {
          ctx.signal?.throwIfAborted()
          return buildUnavailable(shortenError(retryErr), true)
        }
      } else {
        return buildUnavailable(shortenError(err), Boolean(opts.documentReplaced))
      }
    }

    const firstSameSurface =
      watermark.surfaceId !== undefined && walked.surfaceId === watermark.surfaceId
    const firstReloadDetected =
      Boolean(opts.documentReplaced) ||
      (watermark.baselineSnapshot !== undefined &&
        firstSameSurface &&
        detectRendererReload(watermark.baselineSnapshot, walked.curr))

    if (!recoveredFromNavigation && firstReloadDetected && opts.alreadyWaitedReady !== true) {
      recoveredFromNavigation = true
      await awaitRendererReady(session, OBSERVE_NAV_READY_BUDGET_MS, ctx.signal)
      const postNavCount = readInFlightCount(session, watermark.startedAt)
      networkSettled = postNavCount === undefined ? null : postNavCount === 0
      try {
        walked = await walkAndStoreOnce()
      } catch (retryErr) {
        ctx.signal?.throwIfAborted()
        return buildUnavailable(shortenError(retryErr), true)
      }
    }
  }

  const { surfaceId, curr } = walked
  const baseline = watermark.baselineSnapshot
  const sameSurface = watermark.surfaceId !== undefined && surfaceId === watermark.surfaceId
  const rendererReloaded =
    Boolean(opts.documentReplaced) ||
    recoveredFromNavigation ||
    (baseline !== undefined && sameSurface && detectRendererReload(baseline, curr))

  const previousUrl =
    opts.previousUrl !== undefined && opts.previousUrl !== ''
      ? opts.previousUrl
      : baseline?.meta.url !== undefined && baseline.meta.url !== ''
        ? baseline.meta.url
        : undefined
  const url = curr.meta.url !== '' ? curr.meta.url : undefined
  const urlChanged = previousUrl !== undefined && url !== undefined && previousUrl !== url

  const diag = await collectDiagnostics(ctx, session, transport, watermark)
  ctx.signal?.throwIfAborted()

  const common = {
    surface_id: surfaceId,
    renderer_reloaded: rendererReloaded,
    url_changed: urlChanged,
    ...(urlChanged && previousUrl !== undefined ? { previous_url: previousUrl } : {}),
    ...(url !== undefined ? { url } : {}),
    network_settled: networkSettled,
    errors: diag.errors,
    ...(diag.errorsTruncated > 0 ? { errors_truncated: diag.errorsTruncated } : {}),
    failed_requests: diag.failedRequests,
    ...(diag.failedRequestsTruncated > 0
      ? { failed_requests_truncated: diag.failedRequestsTruncated }
      : {}),
  }

  if (sameSurface && !rendererReloaded && baseline !== undefined) {
    const compacted = compactDiff(diffSnapshots(baseline, curr))
    const counts: ObserveDiffCounts = {
      added: compacted._meta.entries_added,
      removed: compacted._meta.entries_removed,
      changed: compacted._meta.entries_changed,
    }
    const bounded = truncateDiffToBudget(compacted, OBSERVE_DIFF_BUDGET_TOKENS)
    const clipped = clipOnNewline(renderDiffText(bounded.diff), MAX_OBSERVE_TEXT_CHARS)
    const truncated = bounded.dropped > 0 || clipped.clipped
    const publication =
      truncated && ctx.artifacts !== undefined
        ? ctx.artifacts.publish(
            Buffer.from(JSON.stringify(compacted), 'utf8'),
            'application/json',
            'observe-diff.json',
          )
        : undefined
    return {
      ...common,
      kind: 'diff',
      diff_text: clipped.text,
      counts,
      truncated,
      ...(publication ?? {}),
    }
  }

  const full = renderBoundedFullSnapshot(curr)
  const publication =
    full.truncated && ctx.artifacts !== undefined
      ? ctx.artifacts.publish(
          Buffer.from(JSON.stringify(curr), 'utf8'),
          'application/json',
          'observe-snapshot.json',
        )
      : undefined
  return {
    ...common,
    kind: 'full',
    snapshot_text: full.text,
    entry_count: curr.entries.length,
    truncated: full.truncated,
    ...(publication ?? {}),
  }
}
