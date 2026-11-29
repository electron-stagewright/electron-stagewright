/**
 * Scroll interaction tool: `electron_scroll` (centre an element into view by
 * ref/selector, or scroll the page by a wheel delta).
 *
 * @module
 */

import { z } from 'zod'

import { makeError } from '../../errors/envelope.js'
import type { ScrollOptions } from '../../transports/index.js'
import { type AnyToolDefinition, defineTool } from '../types.js'
import { refField, selectorField, sessionIdField, timeoutField } from './schema.js'
import { resolveActionOptions, resolveOptionalTarget, runInteraction } from './target.js'

/** `electron_scroll` — scroll an element into view (ref/selector) or the page by a wheel delta. */
export const scrollTool: AnyToolDefinition = defineTool({
  name: 'electron_scroll',
  title: 'Scroll the page or an element into view',
  description: [
    'Scroll an element (ref/selector) into view, OR dispatch a wheel delta (dx/dy); provide one mode.',
    'Options: timeoutMs. Returns: { ok, session_id, target } (into-view) or { ok, session_id, dx, dy } (wheel).',
    'Errors: SELECTOR_NO_MATCH / REF_NOT_FOUND (similar_refs), NOT_RUNNING, BAD_ARGUMENT.',
  ].join(' '),
  inputSchema: z.object({
    ref: refField,
    selector: selectorField,
    dx: z
      .number()
      .optional()
      .describe('Horizontal wheel delta in CSS px (mutually exclusive with ref/selector).'),
    dy: z
      .number()
      .optional()
      .describe('Vertical wheel delta in CSS px (mutually exclusive with ref/selector).'),
    timeoutMs: timeoutField,
    sessionId: sessionIdField,
  }),
  operationType: 'command',
  handler: async (args, ctx) => {
    const hasTarget = args.ref !== undefined || args.selector !== undefined
    const hasDelta = args.dx !== undefined || args.dy !== undefined
    if (hasTarget === hasDelta) {
      return makeError('BAD_ARGUMENT', {
        message: hasTarget
          ? 'Provide either a target (ref/selector) or wheel deltas (dx/dy), not both.'
          : 'Provide a target (ref/selector) or wheel delta (dx/dy).',
        startedAt: ctx.startedAt,
        now: ctx.now,
        ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
      })
    }
    return runInteraction(ctx, args, async (session) => {
      const selector = resolveOptionalTarget(args)
      const { timeoutMs } = resolveActionOptions(args)
      const scrollOpts: ScrollOptions = {
        ...(selector !== undefined ? { selector } : {}),
        ...(args.dx !== undefined ? { dx: args.dx } : {}),
        ...(args.dy !== undefined ? { dy: args.dy } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }
      await session.scroll(scrollOpts)
      return selector !== undefined ? { target: selector } : { dx: args.dx ?? 0, dy: args.dy ?? 0 }
    })
  },
})
