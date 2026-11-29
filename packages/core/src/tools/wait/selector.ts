/**
 * `electron_wait_for_selector` — wait until an element (by `ref` or CSS
 * `selector`) reaches a DOM state: attached, visible, hidden, or detached.
 *
 * @module
 */

import { z } from 'zod'

import { refField, selectorField, sessionIdField } from '../schema.js'
import { resolveTarget } from '../target.js'
import { type AnyToolDefinition, defineTool } from '../types.js'
import { buildWaitForSelectorBody } from './body.js'
import { type WaitRaw, clampWaitTimeout, runWait } from './poll.js'

const timeoutField = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .describe('Max wait in ms (default 5000, clamped to 60000).')

/** `electron_wait_for_selector` — wait for a selector to reach the requested state. */
export const waitForSelectorTool: AnyToolDefinition = defineTool({
  name: 'electron_wait_for_selector',
  title: 'Wait for a selector state',
  description: [
    'Wait until ref or selector reaches state: attached, visible (default), hidden, or detached.',
    "Use state: 'attached' for offscreen/aria-hidden editor inputs.",
    'Returns: { ok, session_id, matched, state }.',
    'Errors: WAIT_TIMEOUT (retryable), REF_NOT_FOUND (similar_refs), RENDERER_NAVIGATED, TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.',
  ].join(' '),
  inputSchema: z.object({
    ref: refField,
    selector: selectorField,
    state: z
      .enum(['attached', 'visible', 'hidden', 'detached'])
      .default('visible')
      .describe('Target state to wait for. Default visible.'),
    timeoutMs: timeoutField,
    sessionId: sessionIdField,
  }),
  operationType: 'query',
  handler: (args, ctx) => {
    const selector = resolveTarget(args)
    const timeoutMs = clampWaitTimeout(args.timeoutMs)
    const { state } = args
    return runWait(
      ctx,
      args,
      { body: buildWaitForSelectorBody(), arg: { selector, state, timeoutMs } },
      (_raw: WaitRaw) => ({ matched: true, state }),
      {
        timeoutMs,
        timeoutMessage: `Selector did not reach state "${state}" within ${timeoutMs}ms.`,
      },
    )
  },
})
