/**
 * Shared window-reload + readiness wait helper used by `electron_reload` and first-party plugins.
 *
 * Kept in its own module with zero tool-definition imports so `@electron-stagewright/core/plugin-sdk`
 * can re-export it without pulling in core tool registrations.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import type { TransportSession } from '../../transports/index.js'
import { isRendererNavigation } from '../../transports/navigation.js'
import { sleep } from '../wait/sleep.js'
import { awaitRendererReady, DEFAULT_READY_TIMEOUT_MS } from './ready.js'

/** Tags the current document, so the wait can tell the reloaded one apart. */
const MARK_BODY = 'globalThis.__stagewrightReloadMark = arg.mark; return true'
const SAME_DOCUMENT_BODY = 'return globalThis.__stagewrightReloadMark === arg.mark'
/** Interval between checks for the new document. */
const NEW_DOCUMENT_POLL_MS = 25

/** Options for {@link reloadWindowAndWait}. */
export interface ReloadWindowOptions {
  /** Target window identifier (as reported by `session.windowsList()`). */
  readonly windowId: string
  /** Bypass the HTTP cache (hard reload). Defaults to `false`. */
  readonly ignoreCache?: boolean
  /** Budget in ms for the new document to load and render. Defaults to 5000. */
  readonly readyTimeoutMs?: number
  /** Optional cancellation signal. */
  readonly signal?: AbortSignal
  /** Clock function for deadline math. Defaults to `Date.now`. */
  readonly now?: () => number
  /** Invoked immediately after `session.reload(...)` resolves (e.g., to clear stored snapshots). */
  readonly onReloadIssued?: () => void
}

/** Result of {@link reloadWindowAndWait}. */
export interface ReloadWindowResult {
  /** True once a new document replaced the tagged pre-reload document. */
  readonly reloaded: boolean
  /** True when the new document also passed the renderer readiness check within the budget. */
  readonly rendererReady: boolean
  /** Remaining ms from `readyTimeoutMs` (useful when chaining an extra wait on the same budget). */
  readonly remainingMs: number
}

/**
 * Activate `opts.windowId`, tag the current document, issue `session.reload`, wait for the new
 * document to swap in, and confirm renderer readiness within `readyTimeoutMs`.
 */
export async function reloadWindowAndWait(
  session: TransportSession,
  opts: ReloadWindowOptions,
): Promise<ReloadWindowResult> {
  const now = opts.now ?? Date.now
  const signal = opts.signal

  // Selecting the window also resets the surface to its root: a selected iframe is replaced too.
  await session.activateWindow({ kind: 'id', id: opts.windowId })

  const deadline = now() + (opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS)
  const remaining = (): number => Math.max(0, deadline - now())
  const mark = randomUUID()

  // A page that is already navigating cannot be tagged yet; try again on its next document.
  for (;;) {
    signal?.throwIfAborted()
    try {
      await session.evaluate('renderer', MARK_BODY, { mark })
      break
    } catch (err) {
      if (!isRendererNavigation(err) || remaining() === 0) throw err
    }
    await sleep(Math.min(NEW_DOCUMENT_POLL_MS, remaining()), signal)
  }

  signal?.throwIfAborted()
  await session.reload(
    { kind: 'id', id: opts.windowId },
    { ignoreCache: opts.ignoreCache === true },
  )
  opts.onReloadIssued?.()

  // The old document keeps the mark until it unloads; checks during the swap may fail outright.
  let reloaded = false
  for (;;) {
    signal?.throwIfAborted()
    try {
      reloaded =
        (await session.evaluate<unknown>('renderer', SAME_DOCUMENT_BODY, { mark })) !== true
    } catch (err) {
      if (!isRendererNavigation(err)) throw err
    }
    if (reloaded || remaining() === 0) break
    await sleep(Math.min(NEW_DOCUMENT_POLL_MS, remaining()), signal)
  }

  const rendererReady = reloaded && (await awaitRendererReady(session, remaining(), signal))
  return { reloaded, rendererReady, remainingMs: remaining() }
}
