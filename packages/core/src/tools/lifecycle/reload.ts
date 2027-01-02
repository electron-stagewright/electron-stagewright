/**
 * `electron_reload` — reload a window's page without eval and return once the new page has
 * rendered, using the same readiness check as `electron_launch`.
 *
 * @module
 */

import { z } from 'zod'

import { makeError, makeSuccess } from '../../errors/envelope.js'
import { assertCapability } from '../../transports/index.js'
import { sessionIdField } from '../schema.js'
import { type AnyToolDefinition, defineTool } from '../types.js'
import { buildWaitForSelectorBody } from '../wait/body.js'
import { pollAcrossNavigation } from '../wait/poll.js'
import { DEFAULT_READY_TIMEOUT_MS, MAX_READY_TIMEOUT_MS } from './ready.js'
import { reloadWindowAndWait } from './reload-window.js'

const URL_BODY = 'return location.href'

/** `electron_reload` — reload the active (or given) window and wait for the new page. */
export const reloadTool: AnyToolDefinition = defineTool({
  name: 'electron_reload',
  title: 'Reload a window',
  description: [
    'Reload the active window (or windowId, which also selects it) and wait, within readyTimeoutMs',
    '(default 5000), for the new page to render, like electron_launch; then optionally for',
    'waitForSelector to be visible, following redirects within the same budget. Use it instead of',
    'location.reload() in eval. ignoreCache does a hard reload. Refs from before the reload are gone.',
    'Returns: { ok, session_id, renderer_ready, url }. Errors: WAIT_TIMEOUT (waitForSelector not',
    'visible in time; details.navigating when a redirect was still loading; retryable), REF_NOT_FOUND',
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
    const windows = await session.windowsList()
    const windowId = args.windowId ?? (windows.find((window) => window.focused) ?? windows[0])?.id
    if (windowId === undefined) {
      return makeError('REF_NOT_FOUND', { ...meta, message: 'No Electron window to reload.' })
    }
    const { rendererReady, remainingMs } = await reloadWindowAndWait(session, {
      windowId,
      ignoreCache: args.ignoreCache === true,
      readyTimeoutMs: args.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      now: ctx.now,
      // Refs from the stored snapshot point into the page being replaced.
      onReloadIssued: () => ctx.snapshots.clear(managed.id),
    })

    if (args.waitForSelector !== undefined) {
      const timeoutMs = remainingMs
      const raw = await pollAcrossNavigation(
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

    const url = await session.evaluate<unknown>('renderer', URL_BODY).catch(async () => {
      const after = await session.windowsList().catch(() => [])
      return after.find((window) => window.id === windowId)?.url ?? ''
    })
    return makeSuccess(
      {
        session_id: managed.id,
        renderer_ready: rendererReady,
        url: typeof url === 'string' ? url : '',
      },
      meta,
    )
  },
})
