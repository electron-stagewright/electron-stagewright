/**
 * Renderer readiness shared by `electron_launch` and `electron_reload`: wait until the active
 * renderer has finished its initial render, so a snapshot or find right after sees a populated app.
 *
 * @module
 */

import { StagewrightError } from '../../errors/registry.js'
import { untilAborted } from '../../server/snapshot-store.js'
import type { TransportSession } from '../../transports/index.js'
import { isRendererNavigation } from '../../transports/navigation.js'
import type { ToolContext } from '../types.js'
import { type RendererCall, type WaitRaw, pollAcrossNavigation } from '../wait/poll.js'
import { sleep } from '../wait/sleep.js'

/** Default budget for the renderer-ready wait (ms). */
export const DEFAULT_READY_TIMEOUT_MS = 5000

/** Brief retry delay when a renderer target changes during the first readiness probe. */
const RENDERER_READY_RETRY_INTERVAL_MS = 50

/**
 * Upper bound on `readyTimeoutMs`. The renderer-ready wait runs INSIDE the launch dispatch, so a
 * value above the dispatch operation-timeout backstop (default 120s) would turn a successful launch
 * into a retryable OPERATION_TIMEOUT — the app is up and the session registered, but the agent sees
 * a timeout, retries, and hits ALREADY_RUNNING. Mirrors the 60s clamp the wait family uses to stay
 * under the backstop.
 */
export const MAX_READY_TIMEOUT_MS = 60_000

/**
 * Renderer-evaluable, self-bounded poll: resolve as soon as the document has finished its
 * initial parse AND its body contains meaningful rendered content (not just an empty app
 * root container), or `{ ready: false }` once the `arg.timeoutMs` budget elapses. Runs
 * inside the transport's `(async () => { … })()` wrapper, so `await` / `return` work, on the
 * renderer's real Date.now/setTimeout even while the page clock is frozen.
 */
const RENDERER_READY_BODY = `
const deadline = Date.now() + (typeof arg.timeoutMs === 'number' ? arg.timeoutMs : 0);
function ready() {
  if (typeof document === 'undefined') return false;
  if (document.readyState === 'loading' || !document.body) return false;
  // Short-circuit on the FIRST non-whitespace text node (skipping script/style/template)
  // rather than concatenating the whole subtree — a ready large DOM returns on the first
  // hit instead of materialising all its text.
  function hasMeaningfulText(node) {
    if (!node) return false;
    if (node.nodeType === 3) return (node.textContent || '').trim().length > 0;
    if (node.nodeType !== 1) return false;
    var tagName = (node.tagName || '').toLowerCase();
    if (tagName === 'script' || tagName === 'style' || tagName === 'template') return false;
    for (var i = 0; i < node.childNodes.length; i += 1) {
      if (hasMeaningfulText(node.childNodes.item(i))) return true;
    }
    return false;
  }
  if (hasMeaningfulText(document.body)) return true;
  return !!document.body.querySelector(
    'button,input,textarea,select,a[href],[role],[aria-label],[aria-labelledby],img,svg,canvas,video,table,ul,ol,li,h1,h2,h3,h4,h5,h6,[data-testid],[data-test]'
  );
}
for (;;) {
  if (ready()) return { ready: true };
  if (Date.now() >= deadline) return { ready: ready() };
  await new Promise((r) => setTimeout(r, 50));
}
`

/** Interval between checks for the new document. */
export const NAVIGATION_POLL_MS = 25

/** Longest single renderer-side frame wait, so cancellation and the CDP evaluate timeout stay far away. */
const FRAME_SLICE_MS = 250
/** Share of the remaining readiness budget the frame wait may use, leaving the rest to waitForUrl/waitForSelector. */
const FRAME_BUDGET_SHARE = 0.5
/** Absolute cap on the frame wait; cold CI runners take 3-5s for a first frame. */
const MAX_FRAME_WAIT_MS = 5000

/**
 * Resolves `{ painted: true }` once one rAF chain, started on the first call and kept on `window`,
 * has seen two frames, so progress survives across slices; `{ painted: false }` after `arg.timeoutMs`.
 * Hidden windows and child frames (which report the top page's visibility) never wait.
 */
const RENDERER_FRAME_BODY = `
if (window !== window.top || document.visibilityState === 'hidden' || typeof requestAnimationFrame !== 'function') {
  return { painted: true };
}
var frames = window.__stagewrightFrames;
if (!frames) {
  frames = window.__stagewrightFrames = { count: 0 };
  (function tick() {
    requestAnimationFrame(function () { frames.count += 1; if (frames.count < 2) tick(); });
  })();
}
var deadline = Date.now() + arg.timeoutMs;
while (frames.count < 2 && Date.now() < deadline) await new Promise(function (r) { setTimeout(r, 16); });
return { painted: frames.count >= 2 };
`

const URL_BODY = 'return location.href'
const LIVENESS_BODY = 'return true'

/** Once its budget is spent, a page that leaves a question unanswered this long is unresponsive (ms). */
const ANSWER_GRACE_MS = 2000
/** Pause between liveness questions while a late call is still running (ms). */
const LIVENESS_INTERVAL_MS = 500

type Settled<T> = { readonly expired: true } | { readonly expired: false; readonly value: T }
/** `silent`: the page did not answer a trivial question either, as opposed to a call still running. */
type Answer<T> =
  | { readonly expired: true; readonly silent: boolean }
  | { readonly expired: false; readonly value: T }

/**
 * Await a renderer evaluation for at most `ms` of Node time, for a page whose timers cannot end it
 * (an app with its own fake ones). An abort ends the wait at once.
 */
async function settleWithin<T>(
  evaluation: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<Settled<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const settled = Promise.race([
    evaluation.then((value) => ({ expired: false as const, value })),
    new Promise<{ readonly expired: true }>((resolve) => {
      timer = setTimeout(() => resolve({ expired: true }), ms)
    }),
  ])
  try {
    return await untilAborted(settled, signal)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Await one call for `budgetMs`. After that it may run on only while the page still answers a trivial
 * question within the grace, and for at most `lateMs` (default: one grace).
 */
export type AskRenderer = <T>(
  call: () => Promise<T>,
  budgetMs: number,
  lateMs?: number,
) => Promise<Answer<T>>

/**
 * Bound one tool call's work on the page. A call sent to a busy page starts late and so ends late:
 * asking the page tells that apart from one that never answers, which is then not asked again.
 */
export function rendererAsker(
  session: Pick<TransportSession, 'evaluate'>,
  signal: AbortSignal | undefined,
): AskRenderer {
  let silent = false
  return async <T>(call: () => Promise<T>, budgetMs: number, lateMs = ANSWER_GRACE_MS) => {
    signal?.throwIfAborted()
    if (silent) return { expired: true, silent }
    const pending = call()
    let answer = await settleWithin(pending, budgetMs, signal)
    const lastEnd = Date.now() + lateMs
    while (answer.expired && Date.now() < lastEnd) {
      // A rejection counts too: the page moved on.
      const alive = Promise.race([pending, session.evaluate('renderer', LIVENESS_BODY)]).catch(
        () => undefined,
      )
      silent = (await settleWithin(alive, ANSWER_GRACE_MS, signal)).expired
      if (silent) return { expired: true, silent }
      answer = await settleWithin(pending, LIVENESS_INTERVAL_MS, signal)
    }
    return answer.expired ? { expired: true, silent: false } : answer
  }
}

/**
 * {@link pollAcrossNavigation} for a page that may stop answering, which is never a match. The poll
 * counts its budget from when it starts, so one that started late may need the whole budget again.
 */
export async function askPoll(
  ask: AskRenderer,
  ctx: ToolContext,
  session: TransportSession,
  call: RendererCall,
  timeoutMs: number,
): Promise<WaitRaw> {
  const answer = await ask(
    () => pollAcrossNavigation(ctx, session, call, timeoutMs),
    timeoutMs,
    timeoutMs + ANSWER_GRACE_MS,
  )
  return answer.expired ? { satisfied: false, unresponsive: answer.silent } : answer.value
}

/**
 * Select the window to act on, `windowId` or else the active one; `id` is undefined when there is none.
 * Listing windows reads their titles, which a page that is already blocked never answers.
 */
export function askWindow(
  ask: AskRenderer,
  session: TransportSession,
  windowId: string | undefined,
  budgetMs: number,
) {
  return ask(async () => {
    const windows = await session.windowsList()
    const id = windowId ?? (windows.find((window) => window.focused) ?? windows[0])?.id
    // Selecting the window also resets the surface to its root: a selected iframe is replaced too.
    if (id !== undefined) await session.activateWindow({ kind: 'id', id })
    return { windows, id }
  }, budgetMs)
}

/** How far a requested reload or navigation got; only `settled` and `replacing` prove it happened. */
export type NavigationProgress = 'settled' | 'replacing' | 'pending' | 'silent'

/**
 * Repeat `check` until it sees the requested navigation. A commit can land just after a short budget,
 * so confirming it may use the grace as well. `replacing`: the old document is gone, but the new one
 * was not reached in time.
 */
export async function confirmNavigation(
  ask: AskRenderer,
  ctx: ToolContext,
  deadline: number,
  check: () => Promise<boolean>,
): Promise<NavigationProgress> {
  const lastCheck = Math.max(deadline, ctx.now()) + ANSWER_GRACE_MS
  let replacing = false
  for (;;) {
    ctx.signal?.throwIfAborted()
    try {
      const seen = await ask(check, Math.max(0, deadline - ctx.now()))
      if (seen.expired) return replacing ? 'replacing' : seen.silent ? 'silent' : 'pending'
      if (seen.value) return 'settled'
    } catch (err) {
      if (!isRendererNavigation(err)) throw err
      replacing = true
    }
    if (ctx.now() >= lastCheck) return replacing ? 'replacing' : 'pending'
    await sleep(NAVIGATION_POLL_MS, ctx.signal)
  }
}

/** `WAIT_TIMEOUT` parts for a `reload` or `navigation` that was never requested. */
export function notStarted(what: string) {
  return {
    ...unresponsiveWait('', false),
    message: `A window stopped answering before the ${what} could start.`,
  }
}

/** `WAIT_TIMEOUT` parts for a `reload` or `navigation` that was requested but not seen to happen. */
export function unconfirmedNavigation(what: string, unresponsive: boolean) {
  return {
    message:
      `The ${what} was requested but not confirmed in time; it may still happen. ` +
      'A slow server needs a longer readyTimeoutMs.',
    details: { renderer_ready: false, navigating: true, ...(unresponsive && { unresponsive }) },
    next_actions: ['electron_console_logs()', ...(unresponsive ? [] : ['electron_snapshot()'])],
  }
}

/** `WAIT_TIMEOUT` parts for a wait on an unresponsive page; no next action asks the page anything. */
export function unresponsiveWait(expected: string, rendererReady: boolean) {
  return {
    message: `The page stopped answering before ${expected}.`,
    details: { renderer_ready: rendererReady, unresponsive: true },
    next_actions: ['electron_console_logs()', 'electron_stop()'],
  }
}

/** The active page's URL: its own answer, else the one the transport tracks, else `''`. */
export async function askUrl(
  ask: AskRenderer,
  session: TransportSession,
  budgetMs: number,
  signal: AbortSignal | undefined,
): Promise<string> {
  try {
    const own = await ask(() => session.evaluate<unknown>('renderer', URL_BODY), budgetMs)
    if (!own.expired) return typeof own.value === 'string' ? own.value : ''
  } catch {
    signal?.throwIfAborted()
  }
  try {
    const surface = await settleWithin(session.activeSurface(), ANSWER_GRACE_MS, signal)
    return surface.expired ? '' : (surface.value.url ?? '')
  } catch {
    signal?.throwIfAborted()
    return ''
  }
}

/**
 * Best-effort wait for the first painted frames, in short slices within a bounded share of the
 * remaining budget so cancel stays responsive. Only an abort escapes; a probe error never changes
 * a confirmed-ready result.
 */
async function awaitFrames(
  session: TransportSession,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const frameDeadline =
    Date.now() +
    Math.min(MAX_FRAME_WAIT_MS, Math.max(0, deadline - Date.now()) * FRAME_BUDGET_SHARE)
  try {
    for (;;) {
      signal?.throwIfAborted()
      const leftMs = frameDeadline - Date.now()
      if (leftMs <= 0) return
      const frames = await settleWithin(
        session.evaluate<{ painted?: boolean }>(
          'renderer',
          RENDERER_FRAME_BODY,
          { timeoutMs: Math.min(FRAME_SLICE_MS, leftMs) },
          { realTimers: true },
        ),
        leftMs,
        signal,
      )
      // Only an explicit `painted: false` keeps waiting.
      if (frames.expired || frames.value?.painted !== false) return
    }
  } catch {
    signal?.throwIfAborted()
  }
}

/**
 * Wait (up to `timeoutMs`) for the session's active renderer to finish its initial render,
 * returning whether it became ready. Best-effort: a transport that cannot evaluate in the
 * renderer, or a renderer that rejects the probe, yields `false` rather than failing the launch —
 * the session is still usable, the agent just learns the DOM was not confirmed populated. A
 * transient CDP target/disconnection error is retried within the same budget because packaged apps
 * can replace their first page target during startup. `timeoutMs: 0` performs a single
 * instantaneous check. A tool that keeps using the page afterwards passes its own `ask`.
 */
export async function awaitRendererReady(
  session: TransportSession,
  timeoutMs: number,
  signal?: AbortSignal,
  ask: AskRenderer = rendererAsker(session, signal),
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    signal?.throwIfAborted()
    const remainingMs = Math.max(0, deadline - Date.now())
    try {
      const result = await ask(
        () =>
          session.evaluate<{ ready?: boolean }>(
            'renderer',
            RENDERER_READY_BODY,
            { timeoutMs: remainingMs },
            { realTimers: true },
          ),
        remainingMs,
        remainingMs + ANSWER_GRACE_MS,
      )
      if (result.expired || result.value?.ready !== true) return false
      // Chromium paints nothing before its first frame, and click actionability waits on frames.
      await awaitFrames(session, deadline, signal)
      return true
    } catch (error) {
      signal?.throwIfAborted()
      const retryable =
        (error instanceof StagewrightError &&
          (error.code === 'REF_NOT_FOUND' ||
            error.code === 'SURFACE_CLOSED' ||
            error.code === 'CDP_DISCONNECTED' ||
            error.code === 'CDP_TIMEOUT' ||
            error.code === 'INTERNAL_ERROR')) ||
        // The page can still be navigating (a reload, a redirect); try again on the new document.
        isRendererNavigation(error)
      const retryDelayMs = Math.min(
        RENDERER_READY_RETRY_INTERVAL_MS,
        Math.max(0, deadline - Date.now()),
      )
      if (!retryable || retryDelayMs === 0) return false
      await sleep(retryDelayMs, signal)
    }
  }
}
