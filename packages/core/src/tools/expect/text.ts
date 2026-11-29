/**
 * `electron_expect_text` and `electron_expect_value` — assert the displayed text
 * (`textContent`), a named attribute (`attribute` on `expect_text`), or the
 * form-control value (`.value`) of an element matches a predicate, retrying
 * until it holds or the budget elapses (ADR-007 Principle 8). Pass
 * `timeoutMs: 0` for a one-shot check where a missing element reports
 * `SELECTOR_NO_MATCH` immediately.
 *
 * @module
 */

import { z } from 'zod'

import { refField, selectorField, sessionIdField } from '../schema.js'
import { resolveTarget } from '../target.js'
import { type AnyToolDefinition, defineTool } from '../types.js'
import { type WaitRaw, clampWaitTimeout, runWait } from '../wait/poll.js'
import { buildExpectTextBody } from './body.js'
import {
  describeStringMatch,
  expectTimeoutField,
  resolveStringMatch,
  stringPredicateFields,
} from './match.js'
import { expectBadArgument } from './run.js'

interface StringContentSpec {
  readonly name: string
  readonly title: string
  /** Which element property the body reads when `attribute` is absent. */
  readonly source: 'text' | 'value'
  /** Subject word used in the description and the `expected` detail. */
  readonly subject: string
  /** Allow reading a named HTML/ARIA attribute instead of text. */
  readonly allowAttribute?: boolean
}

/** Build an `expect_text`-shaped tool over either `textContent`/attribute or `.value`. */
function makeStringContentExpect(spec: StringContentSpec): AnyToolDefinition {
  const attributeSchema = spec.allowAttribute
    ? {
        attribute: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .optional()
          .describe(
            'HTML/ARIA attribute name via getAttribute() (e.g. "aria-label"). Omit for displayed text; use expect_value/expect_state for live form state.',
          ),
      }
    : {}
  return defineTool({
    name: spec.name,
    title: spec.title,
    description: [
      spec.allowAttribute
        ? 'Assert an element text (or named `attribute`) matches a predicate, polling until timeoutMs (0 = one-shot).'
        : 'Assert a form control .value matches a predicate, polling until timeoutMs (0 = one-shot).',
      'Provide exactly one of: equals, contains, regex, not_equals, not_contains; optional flags (i/m/s/u) for regex.',
      'Returns: { ok, session_id, matched, actual }.',
      'Errors: EXPECTATION_FAILED (expected + actual; retryable), SELECTOR_NO_MATCH (missing target on timeoutMs: 0; similar_refs),',
      'REF_NOT_FOUND (stale ref; similar_refs), TRANSPORT_UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      ref: refField,
      selector: selectorField,
      ...attributeSchema,
      ...stringPredicateFields,
      timeoutMs: expectTimeoutField,
      sessionId: sessionIdField,
    }),
    operationType: 'query',
    handler: async (args, ctx) => {
      const resolved = resolveStringMatch(args)
      if (!resolved.ok) return expectBadArgument(ctx, args.sessionId, resolved.reason)
      const selector = resolveTarget(args)
      const timeoutMs = clampWaitTimeout(args.timeoutMs)
      const attribute =
        spec.allowAttribute && 'attribute' in args && typeof args.attribute === 'string'
          ? args.attribute
          : undefined
      const source = attribute !== undefined ? 'attribute' : spec.source
      const subject =
        attribute !== undefined ? `attribute ${JSON.stringify(attribute)}` : spec.subject
      return runWait(
        ctx,
        args,
        {
          body: buildExpectTextBody(),
          arg: {
            selector,
            source,
            ...(attribute !== undefined ? { attribute } : {}),
            match: resolved.match,
            timeoutMs,
            ...(timeoutMs === 0 ? { missAsError: true } : {}),
          },
        },
        (raw: WaitRaw) => ({ matched: true, actual: raw['actual'] ?? null }),
        {
          timeoutMs,
          timeoutMessage:
            timeoutMs === 0
              ? `The ${subject} did not match.`
              : `The ${subject} did not match within ${timeoutMs}ms.`,
          timeoutCode: 'EXPECTATION_FAILED',
          buildTimeoutDetails: (raw: WaitRaw) => ({
            expected: describeStringMatch(resolved.match, subject),
            actual: raw['actual'] ?? null,
          }),
        },
      )
    },
  })
}

/** `electron_expect_text` — assert an element's displayed text or named attribute. */
export const expectTextTool: AnyToolDefinition = makeStringContentExpect({
  name: 'electron_expect_text',
  title: 'Expect element text or attribute',
  source: 'text',
  subject: 'text',
  allowAttribute: true,
})

/** `electron_expect_value` — assert a form control's `.value`. */
export const expectValueTool: AnyToolDefinition = makeStringContentExpect({
  name: 'electron_expect_value',
  title: 'Expect form control value',
  source: 'value',
  subject: 'value',
})
