/**
 * `electron_reload` — reload a window's page without eval and return once the new page has
 * rendered, using the same readiness check as `electron_launch`.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import { z } from 'zod'

import { makeError, makeSuccess } from '../../errors/envelope.js'
import { assertCapability } from '../../transports/index.js'
import { isRendererNavigation } from '../../transports/navigation.js'
import { sessionIdField } from '../schema.js'
import { type AnyToolDefinition, defineTool } from '../types.js'
import { buildWaitForSelectorBody } from '../wait/body.js'
import { sleep } from '../wait/sleep.js'
import {
  askPoll,
  askUrl,
  askWindow,
  awaitRendererReady,
  confirmNavigation,
  DEFAULT_READY_TIMEOUT_MS,
  MAX_READY_TIMEOUT_MS,
  NAVIGATION_POLL_MS,
  notStarted,
  rendererAsker,
  unconfirmedNavigation,
  unresponsiveWait,
} from './ready.js'

/** Tags the current document, so the wait can tell the reloaded one apart. */
const MARK_BODY = 'globalThis.__stagewrightReloadMark = arg.mark; return true'
const SAME_DOCUMENT_BODY = 'return globalThis.__stagewrightReloadMark === arg.mark'

/** `electron_reload` — reload the active (or given) window and wait for the new page. */
export const reloadTool: AnyToolDefinition = defineTool({
  name: 'electron_reload',
  title: 'Reload a window',
  description: [
    'Reload the active window (or windowId, which also selects it) and wait, within readyTimeoutMs',
    '(default 5000), for the new page to render, like electron_launch; then optionally for',
    'waitForSelector to be visible, following redirects within the same budget. Use it instead of',
    'location.reload() in eval. ignoreCache does a hard reload. Refs from before the reload are gone.',
    'Returns: { ok, session_id, renderer_ready, url }. Errors: WAIT_TIMEOUT (reload not confirmed or',
    'waitForSelector not visible in time; details.navigating when a page load was still pending and',
    'may yet happen; retryable), REF_NOT_FOUND',
    '(no such window), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT (invalid selector).',
  ].join(' '),
  inputSchema: z.object({
    ignoreCache: z.boolean().optional().describe('Bypass the HTTP cache (hard reload).'),
    waitForSelector: z
      .string()
      .min(1)
      .optional()
      .describe('Once the page is ready, wait for this selector to be visible.'),
    readyTimeoutMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_READY_TIMEOUT_MS)
      .optional()
      .describe('Budget in ms for the new page and waitForSelector. Default 5000.'),
    windowId: z.string().optional().describe('Window to reload and select. Default: active.'),
    sessionId: sessionIdField,
  }),
  operationType: 'command',
  handler: async (args, ctx) => {
    const managed = ctx.sessions.resolve(args.sessionId)
    const meta = { startedAt: ctx.startedAt, now: ctx.now, session_id: managed.id }
    assertCapability(managed.transport, 'supportsRendererEval')
    const session = managed.session
    const budgetMs = args.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
    const ask = rendererAsker(session, ctx.signal)
    const selected = await askWindow(ask, session, args.windowId, budgetMs)
    if (selected.expired) return makeError('WAIT_TIMEOUT', { ...meta, ...notStarted('reload') })
    const windowId = selected.value.id
    if (windowId === undefined) {
      return makeError('REF_NOT_FOUND', { ...meta, message: 'No Electron window to reload.' })
    }

    const deadline = ctx.now() + budgetMs
    const remaining = (): number => Math.max(0, deadline - ctx.now())
    const mark = randomUUID()
    // A page that is already navigating cannot be tagged yet; try again on its next document.
    for (;;) {
      ctx.signal?.throwIfAborted()
      try {
        const marked = await ask(
          () => session.evaluate('renderer', MARK_BODY, { mark }),
          remaining(),
        )
        if (marked.expired) return makeError('WAIT_TIMEOUT', { ...meta, ...notStarted('reload') })
        break
      } catch (err) {
        if (!isRendererNavigation(err) || remaining() === 0) throw err
      }
      await sleep(Math.min(NAVIGATION_POLL_MS, remaining()), ctx.signal)
    }
    ctx.signal?.throwIfAborted()
    const requested = await ask(
      () =>
        session.reload({ kind: 'id', id: windowId }, { ignoreCache: args.ignoreCache === true }),
      remaining(),
    )
    // Refs from the stored snapshot point into the page being replaced.
    ctx.snapshots.clear(managed.id)

    // The old document keeps the mark until it unloads.
    const progress = requested.expired
      ? requested.silent
        ? 'silent'
        : 'pending'
      : await confirmNavigation(ask, ctx, deadline, async () => {
          return (
            (await session.evaluate<unknown>('renderer', SAME_DOCUMENT_BODY, { mark })) !== true
          )
        })
    if (progress === 'silent' || progress === 'pending') {
      return makeError('WAIT_TIMEOUT', {
        ...meta,
        ...unconfirmedNavigation('reload', progress === 'silent'),
      })
    }
    const rendererReady =
      progress === 'settled' && (await awaitRendererReady(session, remaining(), ctx.signal, ask))

    if (args.waitForSelector !== undefined) {
      const timeoutMs = remaining()
      const raw = await askPoll(
        ask,
        ctx,
        session,
        {
          body: buildWaitForSelectorBody(),
          arg: { selector: args.waitForSelector, state: 'visible', timeoutMs },
        },
        timeoutMs,
      )
      if (raw?.invalid_selector === true) {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: `Invalid CSS selector${typeof raw.error === 'string' ? `: ${raw.error}` : '.'}`,
        })
      }
      if (raw?.unresponsive === true) {
        return makeError('WAIT_TIMEOUT', {
          ...meta,
          ...unresponsiveWait(`"${args.waitForSelector}" was confirmed visible`, rendererReady),
        })
      }
      if (raw?.satisfied !== true) {
        const navigating = raw?.navigating === true
        return makeError('WAIT_TIMEOUT', {
          ...meta,
          message: navigating
            ? `The page was still navigating when the wait for "${args.waitForSelector}" ran out.`
            : `The page reloaded but "${args.waitForSelector}" was not visible in time.`,
          // A selector wait follows the redirect on without another reload.
          next_actions: [
            ...(navigating
              ? [
                  `electron_wait_for_selector({ selector: ${JSON.stringify(args.waitForSelector)} })`,
                ]
              : []),
            'electron_snapshot()',
          ],
          details: { renderer_ready: rendererReady, ...(navigating && { navigating }) },
        })
      }
    }

    const url = await askUrl(ask, session, remaining(), ctx.signal)
    return makeSuccess(
      {
        session_id: managed.id,
        renderer_ready: rendererReady,
        url,
      },
      meta,
    )
  },
})
