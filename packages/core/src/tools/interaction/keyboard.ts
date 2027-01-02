/**
 * Keyboard / text-entry interaction tools: `electron_type` (set/clear a value),
 * `electron_keyboard_type` (real per-character keystrokes), `electron_type_into_editor`
 * (focus-and-type for code editors), and `electron_key` (single key/chord or sequence).
 *
 * `type` vs `keyboard_type`: `type` sets `.value` and fires one input event (fast,
 * the common case; pass `text: ""` to clear); `keyboard_type` emits a real keystroke
 * per character, for inputs with per-keystroke handlers (autocompletes, search boxes).
 * Code editors whose hidden hosts swallow text should use `electron_type_into_editor`.
 *
 * @module
 */

import process from 'node:process'

import { z } from 'zod'

import { TARGET_RESOLVER_FN } from '../../snapshot/resolve-target.js'
import { type ErrorResponse, makeError } from '../../errors/envelope.js'
import { StagewrightError } from '../../errors/registry.js'
import {
  createSecretEnvResolver,
  scrubSecret,
  scrubSecretFromError,
  scrubSecretFromResult,
} from '../../server/secret-env.js'
import type { PressOptions, TransportSession, TypeOutcome } from '../../transports/index.js'
import { isPageClockHeld } from '../../transports/page-clock.js'
import { loadInjectedWalker, runProbe } from '../snapshot/inject.js'
import { type AnyToolDefinition, type ToolContext, defineTool } from '../types.js'
import { sleep } from '../wait/sleep.js'
import { refField, selectorField, sessionIdField, forceField, timeoutField } from './schema.js'
import {
  resolveActionOptions,
  resolveOptionalTarget,
  runInteraction,
  runTargetedInteraction,
} from './target.js'

/** Build {@link PressOptions} (optional focus target + bounded timeout + force) for keyboard tools. */
function pressOptionsFor(args: {
  readonly ref?: number | undefined
  readonly selector?: string | undefined
  readonly force?: boolean | undefined
  readonly timeoutMs?: number | undefined
}): PressOptions {
  const selector = resolveOptionalTarget(args)
  const { force, timeoutMs } = resolveActionOptions(args)
  return {
    ...(selector !== undefined ? { selector } : {}),
    ...(force !== undefined ? { force } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  }
}

/** Dependency seams for the keyboard tools, injected by tests. */
export interface KeyboardToolDeps {
  /** Loader for the bundled walker/probe IIFE. Defaults to reading the built artifact. */
  readonly loadBundle?: () => string
}

/** Where the keys go: the target when one is given, otherwise the focused element. */
export interface KeyFocus {
  readonly role: string
  readonly name: string
  readonly editable: boolean
}

/** Longest accessible name quoted in a NO_FOCUSED_EDITABLE message. */
const MAX_FOCUS_NAME_CHARS = 60

/** Upper bound on `waitForFocusMs`. */
const MAX_WAIT_FOR_FOCUS_MS = 10_000
/** Interval between focus checks while waiting. */
const FOCUS_POLL_MS = 25

const focusOptionFields = {
  waitForFocusMs: z
    .number()
    .int()
    .min(0)
    .max(MAX_WAIT_FOR_FOCUS_MS)
    .optional()
    .describe('No target: wait up to this many ms for an editable element to take focus.'),
  requireEditable: z
    .boolean()
    .optional()
    .describe('Fail with NO_FOCUSED_EDITABLE unless keys go to an editable element.'),
}

interface FocusArgs {
  readonly waitForFocusMs?: number | undefined
  readonly requireEditable?: boolean | undefined
}

async function readKeyFocus(
  session: TransportSession,
  bundle: string,
  selector: string | undefined,
): Promise<KeyFocus | null> {
  const raw = await runProbe<{
    found?: unknown
    role?: unknown
    name?: unknown
    editable?: unknown
  }>(session, bundle, selector !== undefined ? { selector } : { mode: 'focused' })
  if (raw?.found !== true) return null
  return {
    role: typeof raw.role === 'string' ? raw.role : '',
    name: typeof raw.name === 'string' ? raw.name : '',
    editable: raw.editable === true,
  }
}

/**
 * Report where the keys will go, waiting for an editable focus when asked. Without
 * `waitForFocusMs`/`requireEditable` a failed read yields `null` so typing proceeds as before.
 */
async function resolveKeyFocus(
  ctx: ToolContext,
  session: TransportSession,
  bundle: string,
  selector: string | undefined,
  args: FocusArgs,
  sensitiveSecret?: string,
): Promise<KeyFocus | null> {
  const waitMs = selector === undefined ? (args.waitForFocusMs ?? 0) : 0
  const strict = args.requireEditable === true || waitMs > 0
  let focused: KeyFocus | null
  try {
    focused = await readKeyFocus(session, bundle, selector)
    const deadline = ctx.now() + waitMs
    while (focused?.editable !== true && ctx.now() < deadline) {
      await sleep(FOCUS_POLL_MS, ctx.signal)
      focused = await readKeyFocus(session, bundle, selector)
    }
  } catch (err) {
    if (strict) throw err
    return null
  }
  if (focused !== null && sensitiveSecret !== undefined && sensitiveSecret.length > 0) {
    focused = {
      ...focused,
      role: scrubSecret(focused.role, sensitiveSecret),
      name: scrubSecret(focused.name, sensitiveSecret),
    }
  }
  // A missing target is left to the transport, which reports it with similar_refs.
  const missing = focused === null && selector !== undefined
  if (args.requireEditable === true && !missing && focused?.editable !== true) {
    const name =
      focused !== null && focused.name.length > MAX_FOCUS_NAME_CHARS
        ? `${focused.name.slice(0, MAX_FOCUS_NAME_CHARS)}…`
        : focused?.name
    throw new StagewrightError(
      'NO_FOCUSED_EDITABLE',
      focused === null
        ? 'Nothing had focus, so the keys would go nowhere.'
        : `The keys would go to a non-editable ${focused.role || 'element'}${name ? ` "${name}"` : ''}.`,
      { focused },
    )
  }
  return focused
}

/** Short settle delay before checking whether editor text visibly changed. */
const EDITOR_TYPE_SETTLE_MS = 10

/**
 * Cap on a value set in one operation (`electron_type` uses `fill`, a single assignment). Generous
 * — accommodates pasting a large value — while bounding the argument payload.
 */
const MAX_TYPE_TEXT_LENGTH = 100_000

/**
 * Cap on text typed as REAL per-character keystrokes (`electron_keyboard_type`,
 * `electron_type_into_editor`). Each character is a separate transport round-trip, so an unbounded
 * string is an unbounded loop the operation-timeout cannot cancel (it abandons, not cancels). 10k
 * is far beyond any realistic keystroke-by-keystroke entry while bounding that loop.
 */
const MAX_KEYSTROKE_TEXT_LENGTH = 10_000

/** Cap on keys in one press sequence — one transport round-trip per key. Matches the other
 *  collection caps (set_files 20, computed-style 50, discover ports 64). */
const MAX_KEY_SEQUENCE = 100

/** Tells the agent not to type again when a held page clock hides the result. */
const UNVERIFIED_NOTE =
  'effect_verified: false = the page clock is held, so the text may not show yet; do not retype, advance it and read.'

/** Renderer body returning a visible editor area's text signature, or null if it cannot be read. */
const EDITOR_SIGNATURE_BODY = `${TARGET_RESOLVER_FN}
const settleMs = typeof arg.settleMs === 'number' ? arg.settleMs : 0;
if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
let el = null;
try {
  el = __swQueryTarget(String(arg.selector));
} catch {
  return null;
}
if (el === null) return null;
return typeof el.value === 'string' ? el.value : (el.textContent || '');
`

async function readEditorSignature(
  session: TransportSession,
  selector: string,
  settleMs: number,
): Promise<string | null> {
  const value = await session.evaluate<unknown>(
    'renderer',
    EDITOR_SIGNATURE_BODY,
    { selector, settleMs },
    { realTimers: true },
  )
  return typeof value === 'string' ? value : null
}

async function assertEditorTyped(
  session: TransportSession,
  selector: string,
  text: string,
  before: string | null,
): Promise<void | TypeOutcome> {
  if (text.length === 0) return
  const after = await readEditorSignature(session, selector, EDITOR_TYPE_SETTLE_MS)
  if (after === null) return
  const landed = after !== before || after.includes(text)
  if (!landed) {
    if (await isPageClockHeld(session)) return { effectVerified: false }
    throw new StagewrightError(
      'TYPE_NO_EFFECT',
      `Text did not land in "${selector}": the editor content area did not change.`,
      { selector },
    )
  }
}

async function assertEditorChanged(
  session: TransportSession,
  selector: string,
  before: string | null,
): Promise<void | TypeOutcome> {
  // If it was already empty, clearing is a no-op but still a correct final state.
  if (before === null || before.length === 0) return
  const after = await readEditorSignature(session, selector, EDITOR_TYPE_SETTLE_MS)
  if (after === null) return
  if (after === before) {
    if (await isPageClockHeld(session)) return { effectVerified: false }
    throw new StagewrightError(
      'TYPE_NO_EFFECT',
      `Clear did not land in "${selector}": the editor content area did not change.`,
      { selector },
    )
  }
}

/** Result field for input whose effect could not be checked; absent when nothing is in doubt. */
function unverified(outcome: void | TypeOutcome): { effect_verified?: false } {
  return outcome?.effectVerified === false ? { effect_verified: false } : {}
}

const REDACTED_SENTINEL = '[redacted]'

const textFromEnvField = z
  .string()
  .optional()
  .describe('Allowed env var to type (--allow-secret-env; implies sensitive).')

const sensitiveField = z.boolean().optional().describe('Redact text in traces/errors.')

interface ResolvedTypingInput {
  readonly text: string
  readonly sensitive: boolean
}

function resolveTypingInput(
  args: {
    readonly text?: string | undefined
    readonly textFromEnv?: string | undefined
    readonly sensitive?: boolean | undefined
    readonly sessionId?: string | undefined
  },
  ctx: ToolContext,
  maxLength: number,
): ResolvedTypingInput | ErrorResponse {
  const hasText = args.text !== undefined
  const hasEnv = args.textFromEnv !== undefined
  if (hasText === hasEnv) {
    return makeError('BAD_ARGUMENT', {
      message: 'Provide exactly one of text or textFromEnv.',
      startedAt: ctx.startedAt,
      now: ctx.now,
      next_actions: [
        'Pass { text: "<value>" } for literal text, or { textFromEnv: "<ENV_VAR>" } for an allowlisted host secret.',
      ],
      ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
    })
  }
  if (hasEnv) {
    if (args.sensitive === false) {
      return makeError('BAD_ARGUMENT', {
        message: 'textFromEnv is always sensitive and cannot be combined with sensitive: false.',
        startedAt: ctx.startedAt,
        now: ctx.now,
        next_actions: ['Omit sensitive or set sensitive: true when using textFromEnv.'],
        ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
      })
    }
    const resolver = ctx.resolveSecretEnv ?? createSecretEnvResolver([])
    const value = resolver(args.textFromEnv as string, maxLength)
    return { text: value, sensitive: true }
  }
  const text = args.text as string
  const sensitive = args.sensitive === true
  if (sensitive && text === REDACTED_SENTINEL) {
    return makeError('BAD_ARGUMENT', {
      message:
        'Refusing to type literal "[redacted]" in sensitive mode; supply the secret via textFromEnv or a sensitive replay parameter.',
      startedAt: ctx.startedAt,
      now: ctx.now,
      next_actions: [
        'Use textFromEnv with an operator-allowlisted env var (--allow-secret-env), or bind a sensitive parameter during replay.',
      ],
      ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
    })
  }
  return { text, sensitive }
}

/** `electron_type` — set or clear the value of an input/textarea (fires one input event). */
export const typeTool: AnyToolDefinition = defineTool({
  name: 'electron_type',
  title: 'Type text into an input',
  description: [
    'Set the value of an input/textarea (ref or selector; pass text: "" to clear).',
    'For code editors (Monaco/CodeMirror), use electron_type_into_editor (--tool-profile testing|full).',
    'Options: force, timeoutMs. Returns: { ok, session_id, target, effect_verified? }.',
    UNVERIFIED_NOTE,
    'Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (similar_refs), ELEMENT_NOT_VISIBLE (retryable),',
    'ELEMENT_DISABLED, TYPE_NO_EFFECT, NOT_RUNNING, BAD_ARGUMENT.',
  ].join(' '),
  inputSchema: z.object({
    ref: refField,
    selector: selectorField,
    text: z
      .string()
      .max(MAX_TYPE_TEXT_LENGTH)
      .optional()
      .describe('Value to set ("" clears); mutually exclusive with textFromEnv.'),
    textFromEnv: textFromEnvField,
    sensitive: sensitiveField,
    force: forceField,
    timeoutMs: timeoutField,
    sessionId: sessionIdField,
  }),
  operationType: 'command',
  handler: async (args, ctx) => {
    const resolved = resolveTypingInput(args, ctx, MAX_TYPE_TEXT_LENGTH)
    if ('ok' in resolved) return resolved
    const secret = resolved.sensitive && resolved.text.length > 0 ? resolved.text : undefined
    const result = await runTargetedInteraction(
      ctx,
      args,
      async (session, selector, opts) => {
        try {
          const outcome = await session.fill(selector, resolved.text, opts)
          return { target: selector, ...unverified(outcome) }
        } catch (err) {
          throw secret !== undefined ? scrubSecretFromError(err, secret) : err
        }
      },
      secret !== undefined ? { secret } : undefined,
    )
    return secret !== undefined ? scrubSecretFromResult(result, secret) : result
  },
})

/** Build `electron_keyboard_type` — type text as real per-character keystrokes. */
export function makeKeyboardTypeTool(deps: KeyboardToolDeps = {}): AnyToolDefinition {
  const loadBundle = deps.loadBundle ?? loadInjectedWalker
  return defineTool({
    name: 'electron_keyboard_type',
    title: 'Type text as real keystrokes',
    description: [
      'Type real per-character keystrokes into ref/selector or the active element. For code editors',
      '(Monaco/EditContext), use electron_type_into_editor instead of hidden textareas.',
      'Options: force, timeoutMs, waitForFocusMs, requireEditable.',
      'Returns: { ok, session_id, typed, focused: { role, name, editable } | null, effect_verified? }.',
      UNVERIFIED_NOTE,
      'Errors: SELECTOR_NO_MATCH / REF_NOT_FOUND (similar_refs), ELEMENT_NOT_VISIBLE (retryable),',
      'TYPE_NO_EFFECT, NO_FOCUSED_EDITABLE, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      ref: refField,
      selector: selectorField,
      text: z
        .string()
        .max(MAX_KEYSTROKE_TEXT_LENGTH)
        .optional()
        .describe('Text to type per character; mutually exclusive with textFromEnv.'),
      textFromEnv: textFromEnvField,
      sensitive: sensitiveField,
      force: forceField,
      timeoutMs: timeoutField,
      ...focusOptionFields,
      sessionId: sessionIdField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const resolved = resolveTypingInput(args, ctx, MAX_KEYSTROKE_TEXT_LENGTH)
      if ('ok' in resolved) return resolved
      const secret = resolved.sensitive && resolved.text.length > 0 ? resolved.text : undefined
      const result = await runInteraction(ctx, args, async (session) => {
        try {
          const opts = pressOptionsFor(args)
          const focused = await resolveKeyFocus(
            ctx,
            session,
            loadBundle(),
            opts.selector,
            args,
            secret,
          )
          ctx.signal?.throwIfAborted()
          const outcome = await session.typeText(resolved.text, opts)
          return { typed: resolved.text.length, focused, ...unverified(outcome) }
        } catch (err) {
          throw secret !== undefined ? scrubSecretFromError(err, secret) : err
        }
      })
      return secret !== undefined ? scrubSecretFromResult(result, secret) : result
    },
  })
}

/** `electron_keyboard_type` with the default bundle loader. */
export const keyboardTypeTool: AnyToolDefinition = makeKeyboardTypeTool()

/**
 * The platform's select-all chord. The MCP server always runs on the same host
 * as the Electron app it drives, so `process.platform` is the app's platform.
 */
function selectAllChord(): string {
  return process.platform === 'darwin' ? 'Meta+A' : 'Control+A'
}

/** `electron_type_into_editor` — click an editor's content area, then type into the focused editor. */
export const typeIntoEditorTool: AnyToolDefinition = defineTool({
  name: 'electron_type_into_editor',
  title: 'Type into a code editor',
  description: [
    'Click a code editor content area (ref/selector, e.g. ".monaco-editor .view-lines") and type real',
    'keystrokes into the focused editor (Monaco/EditContext, CodeMirror, contenteditable). Pass replace: true',
    'to select-all before typing (or clear when text is ""). Caveat: real keystrokes trigger editor',
    'auto-pairing of quotes/brackets, so type pairing-safe fragments or pass replace: true with full text.',
    'Returns: { ok, session_id, target, typed, replaced, effect_verified? }.',
    UNVERIFIED_NOTE,
    'Errors: REF_NOT_FOUND / SELECTOR_NO_MATCH (similar_refs), ELEMENT_NOT_VISIBLE (retryable), TYPE_NO_EFFECT, NOT_RUNNING, BAD_ARGUMENT.',
  ].join(' '),
  inputSchema: z.object({
    ref: refField,
    selector: selectorField,
    text: z
      .string()
      .max(MAX_KEYSTROKE_TEXT_LENGTH)
      .optional()
      .describe('Text to type into editor; mutually exclusive with textFromEnv.'),
    textFromEnv: textFromEnvField,
    sensitive: sensitiveField,
    replace: z
      .boolean()
      .optional()
      .describe('Select all before typing, replacing the editor contents instead of appending.'),
    timeoutMs: timeoutField,
    sessionId: sessionIdField,
  }),
  operationType: 'command',
  handler: async (args, ctx) => {
    const resolved = resolveTypingInput(args, ctx, MAX_KEYSTROKE_TEXT_LENGTH)
    if ('ok' in resolved) return resolved
    const secret = resolved.sensitive && resolved.text.length > 0 ? resolved.text : undefined
    const result = await runTargetedInteraction(
      ctx,
      args,
      async (session, selector, opts) => {
        try {
          // Click the visible content area to focus the editor's real input (the path that engages
          // an EditContext editor), then type into the active element with no selector.
          const before = await readEditorSignature(session, selector, 0)
          ctx.signal?.throwIfAborted()
          await session.click(selector, opts)
          ctx.signal?.throwIfAborted()
          if (args.replace === true) {
            // Select all against the ACTIVE element — re-targeting the selector here
            // would click again and collapse the selection (the dogfooded failure
            // this option exists to prevent).
            await session.press(selectAllChord())
            ctx.signal?.throwIfAborted()
            if (resolved.text.length === 0) {
              // replace with empty text = clear the editor.
              await session.press('Delete')
              ctx.signal?.throwIfAborted()
              const outcome = await assertEditorChanged(session, selector, before)
              return { target: selector, typed: 0, replaced: true, ...unverified(outcome) }
            }
          }
          await session.typeText(resolved.text)
          ctx.signal?.throwIfAborted()
          const outcome = await assertEditorTyped(session, selector, resolved.text, before)
          return {
            target: selector,
            typed: resolved.text.length,
            replaced: args.replace === true,
            ...unverified(outcome),
          }
        } catch (err) {
          throw secret !== undefined ? scrubSecretFromError(err, secret) : err
        }
      },
      secret !== undefined ? { secret } : undefined,
    )
    return secret !== undefined ? scrubSecretFromResult(result, secret) : result
  },
})

/** Build `electron_key` — press a single key/chord or an ordered sequence of keys. */
export function makeKeyTool(deps: KeyboardToolDeps = {}): AnyToolDefinition {
  const loadBundle = deps.loadBundle ?? loadInjectedWalker
  return defineTool({
    name: 'electron_key',
    title: 'Press a key, chord, or sequence',
    description: [
      "Press one key/chord (`key`, e.g. 'Enter', 'Control+A') or an ordered list (`keys`, e.g.",
      "['Control+A', 'Delete']). Focuses ref/selector first when given; otherwise presses against the",
      'active element. Options: force, timeoutMs, waitForFocusMs, requireEditable (checked before first key).',
      'Returns: { ok, session_id, key?, keys?, focused }.',
      'Errors: SELECTOR_NO_MATCH / REF_NOT_FOUND (similar_refs), ELEMENT_NOT_VISIBLE (retryable),',
      'NO_FOCUSED_EDITABLE, NOT_RUNNING, BAD_ARGUMENT (key+keys both/neither or ref+selector both).',
    ].join(' '),
    inputSchema: z.object({
      ref: refField,
      selector: selectorField,
      key: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Single key or chord, e.g. 'Enter' or 'Control+A'. Mutually exclusive with keys.",
        ),
      keys: z
        .array(z.string().min(1))
        .min(1)
        .max(MAX_KEY_SEQUENCE)
        .optional()
        .describe('Ordered keys/chords to press. Mutually exclusive with key.'),
      force: forceField,
      timeoutMs: timeoutField,
      ...focusOptionFields,
      sessionId: sessionIdField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      if ((args.key === undefined) === (args.keys === undefined)) {
        return makeError('BAD_ARGUMENT', {
          message: 'Provide exactly one of key or keys.',
          startedAt: ctx.startedAt,
          now: ctx.now,
          ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
        })
      }
      return runInteraction(ctx, args, async (session) => {
        const opts = pressOptionsFor(args)
        const focused = await resolveKeyFocus(ctx, session, loadBundle(), opts.selector, args)
        if (args.key !== undefined) {
          ctx.signal?.throwIfAborted()
          await session.press(args.key, opts)
          return { key: args.key, focused }
        }
        const keys = args.keys as readonly string[]
        // When forcing focus on an offscreen selector, focus once on the first key so
        // transient popups opened mid-sequence keep focus, while preserving timeoutMs.
        const focusOncePerSequence = opts.selector !== undefined && opts.force === true
        const followUpOpts: PressOptions =
          opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}
        let pressed = 0
        for (const key of keys) {
          ctx.signal?.throwIfAborted()
          await session.press(key, focusOncePerSequence && pressed > 0 ? followUpOpts : opts)
          pressed += 1
        }
        return { keys, focused }
      })
    },
  })
}

/** `electron_key` with the default bundle loader. */
export const keyTool: AnyToolDefinition = makeKeyTool()
