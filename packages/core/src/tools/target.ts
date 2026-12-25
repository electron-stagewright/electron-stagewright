/**
 * Family-agnostic machinery shared by every tool that addresses a DOM element by
 * `ref` or `selector` — the interaction tools (click/type/…) and the read tools
 * (get_text/get_state/…). Keeping it in one neutral module (rather than under
 * `interaction/`) means the read family does not import from the interaction
 * family just to reuse the resolver and the failure-diagnosis path.
 *
 * Three concerns:
 *
 * 1. **Target resolution** — `{ ref }` or `{ selector }` → a single CSS selector
 *    (`ref` becomes `[data-sw-ref="<ref>"]`, the tag the snapshot walker writes).
 * 2. **Failure diagnosis** — map whatever the transport throws onto a registered
 *    error code (mirroring `diagnoseLaunchError`), and on a "can't find it" code
 *    attach `similar_refs` candidates from a fresh live walk (falling back to the
 *    stored snapshot) so the agent recovers in one turn.
 * 3. **Ref freshness** — a `ref` only means something relative to a snapshot; if
 *    the latest stored snapshot lacks it, fail fast rather than acting on a tag
 *    that may now point at the wrong element. A ref (or its canonical
 *    `[data-sw-ref="N"]` selector) is acted on under its surface's ref lock so a
 *    concurrent walk cannot renumber its tag mid-action.
 *
 * @module
 */

import { type ErrorResponse, type SimilarRef, makeError } from '../errors/envelope.js'
import { type ErrorCode, StagewrightError } from '../errors/registry.js'
import { rethrowNodePermissionDenied } from '../runtime/node-permission.js'
import { untilAborted } from '../server/snapshot-store.js'
import type { Snapshot } from '../snapshot/index.js'
import { refFromSelector } from '../snapshot/resolve-target.js'
import type { TransportSession } from '../transports/index.js'
import { isRendererNavigation } from '../transports/navigation.js'
import { loadInjectedWalker, runWalk } from './snapshot/inject.js'
import { reconcileRetagAndStore } from './snapshot/refs.js'
import type { ToolContext } from './types.js'

/** How many candidate refs an error envelope carries at most. */
const SIMILAR_REF_LIMIT = 5
/** Longest error message we echo back — keeps a verbose transport throw from bloating tokens. */
const MAX_MESSAGE_LENGTH = 200

/** The envelope-meta shape every ref/selector tool threads into `makeSuccess` / `makeError`. */
export interface ToolMeta {
  readonly startedAt: number
  readonly now: () => number
  readonly session_id: string
}

/**
 * The arguments common to every single-target tool. Optionals are typed
 * `T | undefined` (not just `?:`) so a Zod-inferred args object — whose optional
 * fields are `T | undefined` — is assignable under `exactOptionalPropertyTypes`.
 */
export interface TargetArgs {
  readonly sessionId?: string | undefined
  readonly ref?: number | undefined
  readonly selector?: string | undefined
  readonly force?: boolean | undefined
  readonly timeoutMs?: number | undefined
}

/**
 * Resolve exactly one of `ref` / `selector` into a CSS selector. A `ref` maps to
 * the `[data-sw-ref="<ref>"]` attribute the walker tags interactive elements
 * with. Throws `BAD_ARGUMENT` when neither or both are supplied (a class of agent
 * mistake we want to fail fast and legibly, not silently coerce).
 */
export function resolveTarget(args: {
  readonly ref?: number | undefined
  readonly selector?: string | undefined
}): string {
  const optional = resolveOptionalTarget(args)
  if (optional === undefined) {
    throw new StagewrightError('BAD_ARGUMENT', 'Provide exactly one of ref or selector.', {
      ref: args.ref,
      selector: args.selector,
    })
  }
  return optional
}

/**
 * Like {@link resolveTarget} but allows neither (returns `undefined`) — for tools
 * that can act globally (e.g. `electron_key` pressing a key with no focused
 * element). Still rejects supplying both, or an empty selector, with `BAD_ARGUMENT`.
 */
export function resolveOptionalTarget(args: {
  readonly ref?: number | undefined
  readonly selector?: string | undefined
}): string | undefined {
  const hasRef = args.ref !== undefined
  if (args.selector === '') {
    throw new StagewrightError('BAD_ARGUMENT', 'Selector must not be empty.', {
      ref: args.ref,
      selector: args.selector,
    })
  }
  const hasSelector = args.selector !== undefined
  if (hasRef && hasSelector) {
    throw new StagewrightError('BAD_ARGUMENT', 'Provide ref or selector, not both.', {
      ref: args.ref,
      selector: args.selector,
    })
  }
  if (hasRef) return `[data-sw-ref="${args.ref}"]`
  if (hasSelector) return args.selector
  return undefined
}

/**
 * Classify a thrown element-access failure into a registered error code. A
 * transport that already classified the failure (any `StagewrightError` that is
 * not the generic `INTERNAL_ERROR`) wins; otherwise the raw message is
 * pattern-matched the same way `diagnoseLaunchError` matches launch failures.
 */
export function classifyTargetError(err: unknown): ErrorCode {
  if (err instanceof StagewrightError && err.code !== 'INTERNAL_ERROR') return err.code
  if (isRendererNavigation(err)) return 'RENDERER_NAVIGATED'
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  if (/not enabled|is disabled|element is disabled/.test(msg)) return 'ELEMENT_DISABLED'
  if (/not visible|is hidden|outside of the viewport|not stable|intercepts pointer/.test(msg)) {
    return 'ELEMENT_NOT_VISIBLE'
  }
  if (
    /not attached|no element|resolved to 0|resolved to \d+ elements|strict mode violation|waiting for selector|waiting for locator|no node found|matches no element|element\(s\) not found/.test(
      msg,
    )
  ) {
    // Includes strict-mode violations ("resolved to N elements") and the modern
    // "waiting for locator" phrasing: both mean the ref/selector no longer maps to a
    // single element, so SELECTOR_NO_MATCH (which carries similar_refs) is the
    // actionable code — the agent should re-snapshot, not blindly retry.
    return 'SELECTOR_NO_MATCH'
  }
  // A bare actionability timeout almost always means the element never became
  // visible/stable; treat it as a (retryable) visibility failure rather than an
  // opaque internal error so the agent gets an actionable, retryable code.
  if (/timeout|timed out|exceeded/.test(msg)) return 'ELEMENT_NOT_VISIBLE'
  return 'INTERNAL_ERROR'
}

/**
 * Rank a snapshot's interactive entries as `similar_refs` candidates. With a
 * `hint` (e.g. the accessible name the stale ref used to carry), entries whose
 * name contains or is contained by the hint sort first; without a hint the
 * snapshot's document order is preserved (a stable sort over equal scores).
 */
export function computeSimilarRefs(
  snapshot: Snapshot,
  hint?: string,
  limit: number = SIMILAR_REF_LIMIT,
): SimilarRef[] {
  const interactive = snapshot.entries.filter(
    (entry): entry is typeof entry & { ref: number } => entry.interactive && entry.ref !== null,
  )
  const scored = interactive
    .map((entry) => ({ entry, score: scoreName(entry.name, hint) }))
    .sort((a, b) => a.score - b.score)
  return scored
    .slice(0, limit)
    .map(({ entry }) => ({ ref: entry.ref, role: entry.role, name: entry.name }))
}

/** Lower score = closer match. 0 with no hint preserves document order under a stable sort. */
function scoreName(name: string, hint?: string): number {
  if (hint === undefined || hint === '') return 0
  const n = name.toLowerCase()
  const h = hint.toLowerCase()
  if (n === h) return 0
  if (n.includes(h) || h.includes(n)) return 1 + Math.abs(n.length - h.length)
  return 1000
}

/** Whether `snapshot` contains an interactive entry tagged with `ref`. */
export function snapshotHasRef(snapshot: Snapshot, ref: number): boolean {
  return snapshot.entries.some((entry) => entry.ref === ref)
}

/** The accessible name a `ref` carried in `snapshot`, for use as a similar-ref hint. */
export function refName(
  snapshot: Snapshot | undefined,
  ref: number | undefined,
): string | undefined {
  if (snapshot === undefined || ref === undefined) return undefined
  return snapshot.entries.find((entry) => entry.ref === ref)?.name
}

/**
 * Best-effort name hint for a ref on the currently selected renderer surface.
 *
 * Failure diagnosis must never hide the original operation error merely because
 * a renderer closed while we were collecting an optional recovery hint.
 */
export async function refNameForActiveSurface(
  ctx: ToolContext,
  session: TransportSession,
  sessionId: string,
  ref: number | undefined,
): Promise<string | undefined> {
  if (ref === undefined || ctx.signal?.aborted === true) return undefined
  try {
    const surface = await session.activeSurface()
    return refName(ctx.snapshots.get(sessionId, surface.id), ref)
  } catch {
    return undefined
  }
}

/**
 * Source `similar_refs` for a "can't find it" failure. Re-walks the live DOM so
 * the candidates reflect the current screen (a hot-reload makes the stored
 * baseline misleading) and reconciles + retags + stores the result so the refs it
 * returns are valid handles, not throwaway document-order numbers. Falls back to
 * the stored snapshot when the live walk is unavailable. Best-effort — never throws.
 */
async function gatherSimilarRefs(cx: {
  readonly ctx: ToolContext
  readonly session: TransportSession
  readonly sessionId: string
  readonly hint?: string | undefined
}): Promise<{ readonly similar: SimilarRef[]; readonly hadSnapshot: boolean }> {
  const surface = await cx.session.activeSurface()
  const store = cx.ctx.snapshots
  const hadSnapshot = store.get(cx.sessionId, surface.id) !== undefined
  let source: Snapshot | undefined
  try {
    source = await store.withRefLock(
      cx.sessionId,
      surface.id,
      async () => {
        const stored = store.get(cx.sessionId, surface.id)
        const walked = await runWalk<Snapshot>(cx.session, loadInjectedWalker(), {}, cx.ctx.signal)
        if (walked === undefined || !Array.isArray(walked.entries)) return stored
        const stabilised = await reconcileRetagAndStore({
          session: cx.session,
          store,
          sessionId: cx.sessionId,
          surfaceId: surface.id,
          prev: stored,
          walked,
        })
        return stabilised.curr
      },
      cx.ctx.signal,
    )
  } catch {
    // Live re-walk failed (bundle missing in a pre-build test run, or a dead
    // renderer) — fall through to the stored snapshot.
    source = store.get(cx.sessionId, surface.id)
  }
  return {
    similar: source !== undefined ? computeSimilarRefs(source, cx.hint) : [],
    hadSnapshot,
  }
}

/** Recovery text must describe the observed state, not speculate about a different failure mode. */
function missHint(code: 'SELECTOR_NO_MATCH' | 'REF_NOT_FOUND', hadSnapshot: boolean): string {
  if (!hadSnapshot) {
    return 'No snapshot is available for this renderer. Call electron_snapshot() before retrying so refs and candidates are current.'
  }
  if (code === 'REF_NOT_FOUND') {
    return 'This ref is stale because it is absent from the latest snapshot. Call electron_snapshot() to refresh refs, then retry with a returned ref.'
  }
  return 'The selector did not match the current DOM. It is not a stale-ref diagnosis; inspect a fresh snapshot or refine the selector.'
}

/** Trim a transport error message to a single bounded line. */
function shorten(message: string): string {
  const firstLine = message.split('\n', 1)[0] ?? message
  return firstLine.length > MAX_MESSAGE_LENGTH
    ? `${firstLine.slice(0, MAX_MESSAGE_LENGTH)}…`
    : firstLine
}

/**
 * Build a "can't find it" error envelope (`SELECTOR_NO_MATCH` / `REF_NOT_FOUND`)
 * with `similar_refs` candidates and recovery `next_actions`. Used both for thrown
 * failures (via {@link handleTargetFailure}) and for tools whose miss is a value,
 * not a throw (e.g. a read whose selector matched nothing).
 */
export async function buildMissError(
  code: 'SELECTOR_NO_MATCH' | 'REF_NOT_FOUND',
  cx: {
    readonly ctx: ToolContext
    readonly session: TransportSession
    readonly meta: ToolMeta
    readonly message: string
    readonly nameHint?: string | undefined
  },
): Promise<ErrorResponse> {
  // The dispatcher already answered a cancelled request; skip the diagnosis round-trips.
  cx.ctx.signal?.throwIfAborted()
  const { similar, hadSnapshot } = await gatherSimilarRefs({
    ctx: cx.ctx,
    session: cx.session,
    sessionId: cx.meta.session_id,
    hint: cx.nameHint,
  })
  const trimmedHint = cx.nameHint?.trim().slice(0, 60)
  const candidateRole = similar[0]?.role.trim()
  const findAction =
    trimmedHint !== undefined && trimmedHint.length > 0
      ? `electron_find({ name_contains: ${JSON.stringify(trimmedHint)} })`
      : candidateRole !== undefined && candidateRole.length > 0
        ? `electron_find({ role: ${JSON.stringify(candidateRole)} })`
        : 'electron_find({ interactive: true })'
  return makeError(code, {
    ...cx.meta,
    message: cx.message,
    hint: missHint(code, hadSnapshot),
    ...(similar.length > 0 ? { similar_refs: similar } : {}),
    next_actions: ['electron_snapshot()', findAction],
  })
}

/**
 * Build the error envelope for a thrown element-access failure. On a
 * `SELECTOR_NO_MATCH` / `REF_NOT_FOUND` it attaches `similar_refs` (re-walked
 * live) and recovery `next_actions`; other codes get a recovery hint only.
 */
export async function handleTargetFailure(
  err: unknown,
  cx: {
    readonly ctx: ToolContext
    readonly session: TransportSession
    readonly meta: ToolMeta
    readonly nameHint?: string | undefined
  },
): Promise<ErrorResponse> {
  // The dispatcher maps a denial; every rule below is about the page.
  rethrowNodePermissionDenied(err)
  const code = classifyTargetError(err)
  const message = shorten(err instanceof Error ? err.message : String(err))
  if (code === 'SELECTOR_NO_MATCH' || code === 'REF_NOT_FOUND') {
    return buildMissError(code, { ...cx, message })
  }
  const next_actions =
    code === 'NO_FOCUSED_EDITABLE'
      ? ['electron_focused_element()', 'electron_keyboard_type({ selector: "<the input>", text })']
      : code === 'TYPE_NO_EFFECT'
        ? [
            'electron_type_into_editor({ selector: "<editor content area, e.g. \'.monaco-editor .view-lines\'>", text })',
            'If custom focus is needed: electron_click({ selector: "<editor content area>" }) then electron_keyboard_type({ text }) with no selector.',
          ]
        : code === 'ELEMENT_NOT_VISIBLE' ||
            code === 'ELEMENT_DISABLED' ||
            code === 'POINTER_NOT_DELIVERED' ||
            code === 'RENDERER_NAVIGATED'
          ? ['electron_snapshot()']
          : undefined
  const base = { ...cx.meta, message, ...(next_actions !== undefined ? { next_actions } : {}) }
  const details = err instanceof StagewrightError ? err.details : undefined
  if (details !== undefined) {
    try {
      return makeError(code, { ...base, details })
    } catch {
      // Non-serialisable details are dropped rather than failing the call.
    }
  }
  return makeError(code, base)
}

/** Outcome of {@link withFreshRefs}: the task's value, or the first ref missing from the latest snapshot. */
export type FreshRefsOutcome<T> = { readonly value: T } | { readonly staleRef: number }

/** A tool target that may address a snapshot ref, directly or through its canonical selector. */
export interface RefTarget {
  readonly ref?: number | undefined
  readonly selector?: string | undefined
}

/** The ref `target` addresses: its `ref`, or N for a canonical `[data-sw-ref="N"]` selector. */
export function targetRef(target: RefTarget): number | undefined {
  if (target.ref !== undefined) return target.ref
  return target.selector === undefined ? undefined : refFromSelector(target.selector)
}

/**
 * Ref-freshness guard. With any target addressing a ref, check each ref against the latest stored
 * snapshot and run `task` while holding the active surface's ref lock, so a walk cannot renumber
 * the DOM tags between resolving the ref and acting on it. A stale ref is returned instead of
 * running `task`; other selector targets run unlocked. Miss diagnosis takes the same lock, so
 * callers diagnose after this settles. A `readOnly` task gives the lock up once the request is
 * cancelled, since its result is discarded.
 */
export async function withFreshRefs<T>(
  ctx: ToolContext,
  session: TransportSession,
  sessionId: string,
  targets: readonly RefTarget[],
  task: () => Promise<T>,
  opts: { readonly readOnly?: boolean } = {},
): Promise<FreshRefsOutcome<T>> {
  const used = targets.map(targetRef).filter((ref): ref is number => ref !== undefined)
  if (used.length === 0) return { value: await task() }
  for (;;) {
    const surface = await session.activeSurface()
    const outcome = await ctx.snapshots.withRefLock(
      sessionId,
      surface.id,
      async (): Promise<FreshRefsOutcome<T> | undefined> => {
        // A surface switch while queued means this lock no longer guards the target's tags.
        if ((await session.activeSurface()).id !== surface.id) return undefined
        const stored = ctx.snapshots.get(sessionId, surface.id)
        const staleRef =
          stored === undefined ? undefined : used.find((ref) => !snapshotHasRef(stored, ref))
        if (staleRef !== undefined) return { staleRef }
        const running = task()
        if (opts.readOnly !== true) return { value: await running }
        running.catch(() => undefined)
        return { value: await untilAborted(running, ctx.signal) }
      },
      ctx.signal,
    )
    if (outcome !== undefined) return outcome
  }
}

/** The `REF_NOT_FOUND` envelope (with live candidates) for a ref absent from the latest snapshot. */
export function staleRefError(
  ctx: ToolContext,
  session: TransportSession,
  meta: ToolMeta,
  ref: number,
): Promise<ErrorResponse> {
  return buildMissError('REF_NOT_FOUND', {
    ctx,
    session,
    meta,
    message: `ref ${ref} is not in the latest snapshot; it may be stale. Re-snapshot to refresh refs.`,
  })
}
