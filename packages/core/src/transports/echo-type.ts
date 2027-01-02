/**
 * Shared echo-verified typing engine for per-character keystroke entry.
 *
 * Sends text in bounded code-point chunks, reads back the target after each chunk,
 * polls briefly on initial mismatch for async repaints, retries a clean dropped tail
 * once, and throws `TEXT_DROPPED` if characters still fail to land. Masked/sensitive
 * inputs are never read and fall back to `{ effectVerified: false }`.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import { StagewrightError } from '../errors/registry.js'
import { TARGET_RESOLVER_FN } from '../snapshot/resolve-target.js'
import { MAX_SHADOW_DEPTH } from '../snapshot/walker.js'
import type { TransportSession, TypeOutcome } from './types.js'

/** Code points emitted per verified chunk. */
export const ECHO_CHUNK_SIZE = 32

/** Initial settle wait before reading back after emitting a chunk. */
export const ECHO_SETTLE_MS = 10

/** Poll interval when an initial read-back does not match yet. */
export const ECHO_MISMATCH_POLL_MS = 25

/** Minimum poll window before declaring a stable mismatch. */
export const ECHO_MISMATCH_POLL_TIMEOUT_MS = 250

/** Hard cap for a continuously mutating field during mismatch polling. */
export const ECHO_MISMATCH_POLL_HARD_CAP_MS = 1000

/** Max code points retained in `expected_tail` / `observed_tail` error diagnostics. */
export const MAX_ECHO_TAIL_CHARS = 80

/** Maximum tracked auto-paired closer characters (bounds matching to strict O(N)). */
export const MAX_PENDING_CLOSERS = 64

/** How the target's readable text was sourced in the renderer. */
export type EchoValueSource = 'value' | 'editContext' | 'textContent'

/** Result of reading a target element for echo verification. */
export interface EchoReadResult {
  readonly readable: boolean
  readonly masked: boolean
  readonly sameTarget: boolean
  readonly singleLine: boolean
  readonly source: EchoValueSource | null
  readonly value: string | null
  readonly selectedLength: number | null
}

/** Options controlling how a chunk's before/after snapshots are matched. */
export interface EchoMatchOptions {
  readonly source: EchoValueSource
  readonly singleLine: boolean
  readonly selectedLength: number | null
  readonly allowIdempotentReplace: boolean
  readonly allowAutoPair: boolean
  readonly pendingClosers: string
}

/** Result of matching one emitted chunk against the observed before/after values. */
export interface EchoMatchResult {
  readonly matched: boolean
  readonly matchedPrefixLength: number
  readonly retryTail: string | null
  readonly inserted: string
  readonly deletedCount: number
  readonly nextPendingClosers: string
}

/**
 * Renderer body that reads an element's echo-verification state or cleans up a pinned target.
 * Always invoke with `{ realTimers: true }` on transports that support fake clocks.
 */
export const ECHO_READ_TARGET_BODY = `${TARGET_RESOLVER_FN}
const g = globalThis;
if (arg && arg.mode === 'echo-cleanup') {
  if (g.__swEchoTarget && g.__swEchoTarget.token === arg.token) {
    delete g.__swEchoTarget;
  }
  return null;
}
const settleMs = typeof arg.settleMs === 'number' ? arg.settleMs : 0;
if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));

let activeEl = document.activeElement;
if (activeEl === document.body || activeEl === document.documentElement) activeEl = null;
if (activeEl !== null) {
  for (let depth = 0; depth < ${MAX_SHADOW_DEPTH}; depth++) {
    const inner = activeEl.shadowRoot ? activeEl.shadowRoot.activeElement : null;
    if (!inner) break;
    activeEl = inner;
  }
  // Fail closed when focus lives deeper than MAX_SHADOW_DEPTH instead of reading the outer host.
  if (activeEl.shadowRoot && activeEl.shadowRoot.activeElement) {
    activeEl = null;
  }
}

const hasSelector = typeof arg.selector === 'string' && arg.selector.length > 0;
let el = null;
if (hasSelector) {
  try {
    el = __swQueryTarget(arg.selector);
  } catch {
    return null;
  }
} else {
  el = activeEl;
}
if (el === null) return null;

const token = typeof arg.token === 'string' ? arg.token : '';
const pinInitial = arg.pinInitial === true;
let sameTarget = true;
if (pinInitial) {
  const hasWeakRef = typeof WeakRef === 'function';
  g.__swEchoTarget = {
    token,
    ref: hasWeakRef ? new WeakRef(el) : null,
    el: hasWeakRef ? null : el,
  };
  sameTarget = true;
} else {
  const pinned = g.__swEchoTarget;
  const pinnedEl =
    pinned && pinned.token === token ? (pinned.ref ? pinned.ref.deref() : pinned.el) : null;
  sameTarget = pinnedEl === el && el.isConnected !== false;
}

const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
const singleLine = tag === 'INPUT';
const inputType =
  singleLine && typeof el.type === 'string' ? el.type.toLowerCase() : '';

// Masked / sensitive input guard — never read or return values from secret fields.
const attrType = typeof el.getAttribute === 'function' ? el.getAttribute('type') : null;
const propType = typeof el.type === 'string' ? el.type : '';
const hasShadowPassword = Boolean(
  el.shadowRoot &&
    typeof el.shadowRoot.querySelector === 'function' &&
    el.shadowRoot.querySelector('input[type="password" i], [type="password" i]'),
);
const isPassword =
  (typeof attrType === 'string' && attrType.trim().toLowerCase() === 'password') ||
  propType.trim().toLowerCase() === 'password' ||
  hasShadowPassword;
const acAttr = typeof el.getAttribute === 'function' ? el.getAttribute('autocomplete') : null;
const acTokens = typeof acAttr === 'string' ? acAttr.trim().toLowerCase().split(/\\s+/) : [];
let sensitiveAc = false;
for (let i = 0; i < acTokens.length; i++) {
  const t = acTokens[i];
  if (
    t === 'current-password' ||
    t === 'new-password' ||
    t === 'one-time-code' ||
    t.startsWith('cc-')
  ) {
    sensitiveAc = true;
    break;
  }
}
let cssMasked = false;
try {
  const view = el.ownerDocument && el.ownerDocument.defaultView;
  const style =
    view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(el) : null;
  let sec = '';
  if (style) {
    const prop = typeof style.getPropertyValue === 'function'
      ? style.getPropertyValue('-webkit-text-security')
      : '';
    sec = prop || style.webkitTextSecurity || '';
  }
  if ((!sec || typeof sec !== 'string') && el.style) {
    const inlineProp = typeof el.style.getPropertyValue === 'function'
      ? el.style.getPropertyValue('-webkit-text-security')
      : '';
    sec = inlineProp || el.style.webkitTextSecurity || '';
  }
  if ((!sec || typeof sec !== 'string') && typeof el.getAttribute === 'function') {
    const rawStyle = el.getAttribute('style');
    if (typeof rawStyle === 'string') {
      const m = /(?:^|;)\\s*-webkit-text-security\\s*:\\s*([^;!]+)/i.exec(rawStyle);
      if (m && m[1]) sec = m[1].trim().toLowerCase();
    }
  }
  if (typeof sec === 'string' && sec !== '' && sec !== 'none') {
    cssMasked = true;
  }
} catch {
  // Ignore style access errors on exotic elements.
}

if (isPassword || sensitiveAc || cssMasked) {
  return {
    readable: false,
    masked: true,
    sameTarget,
    singleLine,
    source: null,
    value: null,
    selectedLength: null,
  };
}

const isFocused = el === activeEl;
const NON_TEXT_INPUT_TYPES = {
  button: true,
  checkbox: true,
  color: true,
  file: true,
  hidden: true,
  image: true,
  radio: true,
  range: true,
  reset: true,
  submit: true,
};
const NON_TEXT_VALUE_TAGS = {
  BUTTON: true,
  DATA: true,
  LI: true,
  METER: true,
  OPTION: true,
  OUTPUT: true,
  PARAM: true,
  PROGRESS: true,
  SELECT: true,
};
const hasReadableValue =
  typeof el.value === 'string' &&
  (!singleLine || !NON_TEXT_INPUT_TYPES[inputType]) &&
  !NON_TEXT_VALUE_TAGS[tag];

if (hasReadableValue) {
  const selectedLength =
    isFocused && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number'
      ? Math.max(0, el.selectionEnd - el.selectionStart)
      : null;
  return {
    readable: true,
    masked: false,
    sameTarget,
    singleLine,
    source: 'value',
    value: el.value,
    selectedLength,
  };
}

if (el.editContext && typeof el.editContext.text === 'string') {
  const ec = el.editContext;
  const selectedLength =
    isFocused && typeof ec.selectionStart === 'number' && typeof ec.selectionEnd === 'number'
      ? Math.abs(ec.selectionEnd - ec.selectionStart)
      : null;
  return {
    readable: true,
    masked: false,
    sameTarget,
    singleLine,
    source: 'editContext',
    value: ec.text,
    selectedLength,
  };
}

const ceAttr = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null;
const isContentEditable =
  el.isContentEditable === true ||
  ceAttr === '' ||
  (typeof ceAttr === 'string' &&
    (ceAttr.toLowerCase() === 'true' || ceAttr.toLowerCase() === 'plaintext-only'));
const roleAttr = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
const role = typeof roleAttr === 'string' ? roleAttr.trim().toLowerCase() : '';
const isTextRole = role === 'textbox' || role === 'combobox' || role === 'searchbox';
const NON_TEXT_CONTENT_TAGS = {
  AUDIO: true,
  CANVAS: true,
  EMBED: true,
  IFRAME: true,
  IMG: true,
  OBJECT: true,
  SVG: true,
  VIDEO: true,
};

if (
  (hasSelector && !NON_TEXT_CONTENT_TAGS[tag] && !NON_TEXT_VALUE_TAGS[tag] && !(singleLine && NON_TEXT_INPUT_TYPES[inputType])) ||
  isContentEditable ||
  isTextRole
) {
  let selectedLength = null;
  if (isFocused && isContentEditable) {
    try {
      const view = el.ownerDocument && el.ownerDocument.defaultView;
      const sel = view && typeof view.getSelection === 'function' ? view.getSelection() : null;
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        if (el.contains(range.startContainer) && el.contains(range.endContainer)) {
          selectedLength = sel.toString().length;
        }
      }
    } catch {
      selectedLength = null;
    }
  }
  return {
    readable: true,
    masked: false,
    sameTarget,
    singleLine,
    source: 'textContent',
    value: el.textContent || '',
    selectedLength,
  };
}

return {
  readable: false,
  masked: false,
  sameTarget,
  singleLine,
  source: null,
  value: null,
  selectedLength: null,
};
`

/** Evaluate {@link ECHO_READ_TARGET_BODY} against a session's active renderer. */
export async function readEchoTarget(
  session: Pick<TransportSession, 'evaluate'>,
  opts: {
    readonly selector?: string | undefined
    readonly settleMs: number
    readonly token: string
    readonly pinInitial: boolean
  },
): Promise<EchoReadResult | null> {
  const raw = await session.evaluate<unknown>(
    'renderer',
    ECHO_READ_TARGET_BODY,
    {
      mode: 'echo',
      selector: opts.selector ?? null,
      settleMs: opts.settleMs,
      token: opts.token,
      pinInitial: opts.pinInitial,
    },
    { realTimers: true },
  )
  return isEchoReadResult(raw) ? raw : null
}

/** Clear the pinned renderer target for `token`, best-effort. */
export async function cleanupEchoTarget(
  session: Pick<TransportSession, 'evaluate'>,
  token: string,
): Promise<void> {
  await session.evaluate<unknown>(
    'renderer',
    ECHO_READ_TARGET_BODY,
    { mode: 'echo-cleanup', token },
    { realTimers: true },
  )
}

function isEchoReadResult(raw: unknown): raw is EchoReadResult {
  if (raw === null || typeof raw !== 'object') return false
  const rec = raw as Record<string, unknown>
  return (
    typeof rec['readable'] === 'boolean' &&
    typeof rec['masked'] === 'boolean' &&
    typeof rec['sameTarget'] === 'boolean' &&
    typeof rec['singleLine'] === 'boolean' &&
    (rec['source'] === null ||
      rec['source'] === 'value' ||
      rec['source'] === 'editContext' ||
      rec['source'] === 'textContent') &&
    (rec['value'] === null || typeof rec['value'] === 'string') &&
    (rec['selectedLength'] === null || typeof rec['selectedLength'] === 'number')
  )
}

function normalizeEchoText(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ')
}

function hasLineBreak(value: string): boolean {
  return value.includes('\n') || value.includes('\r')
}

function isOvertypeCloseChar(value: string): boolean {
  return value.length > 0 && /^[)\]}"'`]+$/.test(value)
}

function isAutoPairClosers(value: string): boolean {
  return value.length > 0 && value.length <= MAX_PENDING_CLOSERS && /^[)\]}"'`>]+$/.test(value)
}

function capPendingClosers(value: string): string {
  return value.length <= MAX_PENDING_CLOSERS ? value : value.slice(0, MAX_PENDING_CLOSERS)
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function chunkCodePoints(text: string, size: number): string[] {
  const cps = Array.from(text)
  const out: string[] = []
  for (let i = 0; i < cps.length; i += size) {
    out.push(cps.slice(i, i + size).join(''))
  }
  return out
}

function tailOf(value: string): string {
  const cps = Array.from(value)
  if (cps.length <= MAX_ECHO_TAIL_CHARS) return value
  return cps.slice(cps.length - MAX_ECHO_TAIL_CHARS).join('')
}

/**
 * Pure, linear-time matcher comparing a target's before/after text against an emitted chunk.
 */
export function matchEchoChunk(
  before: string | null,
  after: string,
  expected: string,
  opts: EchoMatchOptions,
): EchoMatchResult {
  let exp = normalizeEchoText(expected)
  if (opts.singleLine) exp = exp.replace(/\n/g, '')
  let prev = before === null ? null : normalizeEchoText(before)
  let curr = normalizeEchoText(after)
  const stripWs = opts.source === 'textContent' && exp.includes('\n')
  let pending = opts.pendingClosers
  if (stripWs) {
    exp = exp.replace(/\s+/g, '')
    curr = curr.replace(/\s+/g, '')
    if (prev !== null) prev = prev.replace(/\s+/g, '')
    pending = pending.replace(/\s+/g, '')
  }
  pending = capPendingClosers(pending)

  // Late-mounted target whose initial read was null: verify presence, never leak unknown baseline.
  if (prev === null) {
    const matched = exp.length === 0 || curr.includes(exp)
    return {
      matched,
      matchedPrefixLength: matched ? exp.length : 0,
      retryTail: null,
      inserted: '',
      deletedCount: 0,
      nextPendingClosers: matched ? pending : '',
    }
  }

  // Check 1 — whole-buffer replacement on chunk 0 (`replace: true`).
  if (opts.allowIdempotentReplace) {
    if (curr === exp) {
      return {
        matched: true,
        matchedPrefixLength: exp.length,
        retryTail: null,
        inserted: curr,
        deletedCount: 0,
        nextPendingClosers: '',
      }
    }
    if (curr !== prev && opts.allowAutoPair && exp.length > 0 && curr.startsWith(exp)) {
      const suffix = curr.slice(exp.length)
      if (isAutoPairClosers(suffix)) {
        return {
          matched: true,
          matchedPrefixLength: exp.length,
          retryTail: null,
          inserted: curr,
          deletedCount: 0,
          nextPendingClosers: capPendingClosers(suffix),
        }
      }
    }
  }

  // Unchanged buffer (not matched by Check 1): never retry.
  if (prev === curr) {
    if (exp.length === 0) {
      return {
        matched: true,
        matchedPrefixLength: 0,
        retryTail: null,
        inserted: '',
        deletedCount: 0,
        nextPendingClosers: pending,
      }
    }
    if (pending.length > 0 && pending.startsWith(exp)) {
      return {
        matched: true,
        matchedPrefixLength: exp.length,
        retryTail: null,
        inserted: '',
        deletedCount: 0,
        nextPendingClosers: pending.slice(exp.length),
      }
    }
    return {
      matched: false,
      matchedPrefixLength: 0,
      retryTail: null,
      inserted: '',
      deletedCount: 0,
      nextPendingClosers: pending,
    }
  }

  // Linear-time common prefix / suffix diff (preserving UTF-16 surrogate pairs).
  const minLen = Math.min(prev.length, curr.length)
  let p = 0
  while (p < minLen && prev.charCodeAt(p) === curr.charCodeAt(p)) p++
  if (
    p > 0 &&
    isHighSurrogate(prev.charCodeAt(p - 1)) &&
    ((p < prev.length && isLowSurrogate(prev.charCodeAt(p))) ||
      (p < curr.length && isLowSurrogate(curr.charCodeAt(p))))
  ) {
    p -= 1
  }
  let s = 0
  const maxS = minLen - p
  while (
    s < maxS &&
    prev.charCodeAt(prev.length - 1 - s) === curr.charCodeAt(curr.length - 1 - s)
  ) {
    s++
  }
  if (
    s > 0 &&
    isLowSurrogate(prev.charCodeAt(prev.length - s)) &&
    ((prev.length - s > 0 && isHighSurrogate(prev.charCodeAt(prev.length - s - 1))) ||
      (curr.length - s > 0 && isHighSurrogate(curr.charCodeAt(curr.length - s - 1))))
  ) {
    s -= 1
  }
  const inserted = curr.slice(p, curr.length - s)
  const deletedCount = prev.length - (p + s)
  const afterInsert = curr.slice(curr.length - s)

  // Check 2 — known selection replacement on chunk 0.
  if (opts.selectedLength !== null && opts.selectedLength > 0) {
    const expectedDelta = exp.length - opts.selectedLength
    const actualDelta = curr.length - prev.length
    const deltaOk = opts.allowAutoPair
      ? actualDelta >= expectedDelta
      : actualDelta === expectedDelta
    if (deltaOk && exp.length > 0) {
      const extraCount = actualDelta - expectedDelta
      const minPos = Math.max(0, curr.length - s - exp.length - extraCount)
      const maxPos = Math.min(p, curr.length - exp.length)
      const idx = curr.indexOf(exp, minPos)
      if (idx !== -1 && idx <= maxPos) {
        if (extraCount === 0) {
          return {
            matched: true,
            matchedPrefixLength: exp.length,
            retryTail: null,
            inserted,
            deletedCount,
            nextPendingClosers: '',
          }
        }
        const extra = curr.slice(idx + exp.length, idx + exp.length + extraCount)
        if (opts.allowAutoPair && isAutoPairClosers(extra)) {
          return {
            matched: true,
            matchedPrefixLength: exp.length,
            retryTail: null,
            inserted,
            deletedCount,
            nextPendingClosers: capPendingClosers(extra),
          }
        }
      }
    }
  }

  // Check 3 — unknown pre-focus selection replacement on chunk 0.
  if (opts.selectedLength === null && deletedCount > 0 && exp.length > 0) {
    const actualDelta = curr.length - prev.length
    const minPos = Math.max(0, curr.length - s - exp.length)
    const maxPos = Math.min(p, curr.length - exp.length)
    if (actualDelta <= exp.length) {
      const idx = curr.indexOf(exp, minPos)
      if (idx !== -1 && idx <= maxPos) {
        return {
          matched: true,
          matchedPrefixLength: exp.length,
          retryTail: null,
          inserted,
          deletedCount,
          nextPendingClosers: '',
        }
      }
    }
    if (opts.allowAutoPair && inserted.startsWith(exp)) {
      const suffix = inserted.slice(exp.length)
      if (isAutoPairClosers(suffix)) {
        return {
          matched: true,
          matchedPrefixLength: exp.length,
          retryTail: null,
          inserted,
          deletedCount,
          nextPendingClosers: capPendingClosers(suffix),
        }
      }
    }
  }

  // Mid-chunk overtype of pending auto-paired closers (e.g. `b") + 1` crossing `")`).
  if (pending.length > 0 && deletedCount > 0 && deletedCount <= pending.length) {
    const deleted = prev.slice(p, prev.length - s)
    if (deleted === pending.slice(0, deletedCount)) {
      const remPending = pending.slice(deletedCount)
      if (inserted === exp) {
        return {
          matched: true,
          matchedPrefixLength: exp.length,
          retryTail: null,
          inserted,
          deletedCount: 0,
          nextPendingClosers: remPending,
        }
      }
      if (opts.allowAutoPair && exp.length > 0 && inserted.startsWith(exp)) {
        const suffix = inserted.slice(exp.length)
        if (isAutoPairClosers(suffix)) {
          return {
            matched: true,
            matchedPrefixLength: exp.length,
            retryTail: null,
            inserted,
            deletedCount: 0,
            nextPendingClosers: capPendingClosers(suffix + remPending),
          }
        }
      }
    }
  }

  // Check 4 — pure insertion. Any remaining deletion fails without retrying.
  if (deletedCount > 0) {
    return {
      matched: false,
      matchedPrefixLength: 0,
      retryTail: null,
      inserted,
      deletedCount,
      nextPendingClosers: '',
    }
  }

  // Full common suffix (uncapped by p) lets us resolve caret-in-middle overlap ambiguity.
  let sMax = 0
  while (
    sMax < minLen &&
    prev.charCodeAt(prev.length - 1 - sMax) === curr.charCodeAt(curr.length - 1 - sMax)
  ) {
    sMax++
  }
  if (
    sMax > 0 &&
    isLowSurrogate(prev.charCodeAt(prev.length - sMax)) &&
    ((prev.length - sMax > 0 && isHighSurrogate(prev.charCodeAt(prev.length - sMax - 1))) ||
      (curr.length - sMax > 0 && isHighSurrogate(curr.charCodeAt(curr.length - sMax - 1))))
  ) {
    sMax -= 1
  }
  const minK = Math.max(0, prev.length - sMax)
  const maxK = p
  const delta = curr.length - prev.length

  // Pending-closer overtype consumption (bounded to MAX_PENDING_CLOSERS and length-filtered).
  if (pending.length > 0) {
    const maxC = Math.min(pending.length, exp.length)
    for (let cLen = maxC; cLen >= 1; cLen--) {
      const restLen = exp.length - cLen
      const canLeadExact = inserted.length === restLen
      const canLeadAuto =
        opts.allowAutoPair &&
        restLen > 0 &&
        inserted.length > restLen &&
        inserted.length - restLen <= MAX_PENDING_CLOSERS
      const canTrail = delta === restLen
      if (!canLeadExact && !canLeadAuto && !canTrail) continue

      const consumed = pending.slice(0, cLen)
      const remPending = pending.slice(cLen)
      // Leading overtype: chunk starts by stepping over `consumed` right before the insert point.
      if (
        (canLeadExact || canLeadAuto) &&
        p >= cLen &&
        exp.startsWith(consumed) &&
        prev.startsWith(consumed, p - cLen)
      ) {
        const restExp = exp.slice(cLen)
        if (canLeadExact && inserted === restExp) {
          return {
            matched: true,
            matchedPrefixLength: exp.length,
            retryTail: null,
            inserted,
            deletedCount: 0,
            nextPendingClosers: remPending,
          }
        }
        if (canLeadAuto && inserted.startsWith(restExp)) {
          const suffix = inserted.slice(restLen)
          if (isAutoPairClosers(suffix)) {
            return {
              matched: true,
              matchedPrefixLength: exp.length,
              retryTail: null,
              inserted,
              deletedCount: 0,
              nextPendingClosers: capPendingClosers(suffix + remPending),
            }
          }
        }
      }
      // Trailing overtype: chunk inserts prefix then steps over `consumed` in `afterInsert`.
      if (canTrail && exp.endsWith(consumed) && afterInsert.startsWith(consumed)) {
        const leadExp = exp.slice(0, restLen)
        if (inserted === leadExp) {
          return {
            matched: true,
            matchedPrefixLength: exp.length,
            retryTail: null,
            inserted,
            deletedCount: 0,
            nextPendingClosers: remPending,
          }
        }
        if (leadExp.length > 0) {
          const idx = curr.indexOf(leadExp, minK)
          if (idx !== -1 && idx <= maxK) {
            return {
              matched: true,
              matchedPrefixLength: exp.length,
              retryTail: null,
              inserted,
              deletedCount: 0,
              nextPendingClosers: remPending,
            }
          }
        }
      }
    }
  }

  // Exact insertion match (including caret-in-middle ambiguity resolution).
  if (inserted === exp) {
    return {
      matched: true,
      matchedPrefixLength: exp.length,
      retryTail: null,
      inserted,
      deletedCount: 0,
      nextPendingClosers: pending,
    }
  }
  if (delta === exp.length && exp.length > 0) {
    const idx = curr.indexOf(exp, minK)
    if (idx !== -1 && idx <= maxK) {
      return {
        matched: true,
        matchedPrefixLength: exp.length,
        retryTail: null,
        inserted,
        deletedCount: 0,
        nextPendingClosers: pending,
      }
    }
  }

  // Auto-pair match (disabled on retries; only genuine closer characters allowed).
  if (opts.allowAutoPair && exp.length > 0) {
    if (inserted.startsWith(exp)) {
      const suffix = inserted.slice(exp.length)
      if (isAutoPairClosers(suffix)) {
        return {
          matched: true,
          matchedPrefixLength: exp.length,
          retryTail: null,
          inserted,
          deletedCount: 0,
          nextPendingClosers: capPendingClosers(suffix + pending),
        }
      }
    }
    if (delta > exp.length) {
      const idx = curr.indexOf(exp, minK)
      if (idx !== -1 && idx <= maxK) {
        const suffix = curr.slice(idx + exp.length, idx + delta)
        if (isAutoPairClosers(suffix)) {
          return {
            matched: true,
            matchedPrefixLength: exp.length,
            retryTail: null,
            inserted,
            deletedCount: 0,
            nextPendingClosers: capPendingClosers(suffix + pending),
          }
        }
      }
    }
  }

  // Clean tail drop (retryable once): strict non-empty prefix, no line breaks, not already after caret.
  if (
    inserted.length > 0 &&
    inserted.length < exp.length &&
    exp.startsWith(inserted) &&
    !hasLineBreak(expected)
  ) {
    const tail = exp.slice(inserted.length)
    if (!afterInsert.startsWith(tail)) {
      return {
        matched: false,
        matchedPrefixLength: inserted.length,
        retryTail: tail,
        inserted,
        deletedCount: 0,
        nextPendingClosers: '',
      }
    }
  }

  return {
    matched: false,
    matchedPrefixLength: 0,
    retryTail: null,
    inserted,
    deletedCount: 0,
    nextPendingClosers: '',
  }
}

/** Options for {@link runEchoVerifiedType}. */
export interface RunEchoVerifiedTypeOptions {
  readonly text: string
  readonly selector?: string | undefined
  readonly allowIdempotentReplace?: boolean
  readonly settleMs?: number
  readonly pollMs?: number
  readonly pollTimeoutMs?: number
  readonly pollHardCapMs?: number
  readonly signal?: AbortSignal | undefined
  readonly now?: () => number
  readonly readTarget: (settleMs: number, pinInitial: boolean) => Promise<EchoReadResult | null>
  readonly cleanupTarget?: () => Promise<void>
  readonly emitChunk: (chunk: string, isFirstEmission: boolean) => Promise<void>
  readonly isClockHeld: () => Promise<boolean>
}

type SettleOutcome =
  | { readonly kind: 'matched'; readonly after: EchoReadResult; readonly match: EchoMatchResult }
  | { readonly kind: 'fallback' }
  | { readonly kind: 'hard-cap' }
  | { readonly kind: 'mismatched'; readonly after: EchoReadResult; readonly match: EchoMatchResult }

function isUnverifiableRead(read: EchoReadResult | null): boolean {
  return (
    read === null ||
    read.masked ||
    !read.readable ||
    !read.sameTarget ||
    read.source === null ||
    read.value === null
  )
}

function isMidChunkSubmitAndClear(chunk: string, observed: string): boolean {
  if (!hasLineBreak(chunk)) return false
  const lastNl = chunk.lastIndexOf('\n')
  const suffix = chunk.slice(lastNl + 1)
  if (suffix.length === 0) return false
  return normalizeEchoText(observed) === normalizeEchoText(suffix)
}

/**
 * Execute echo-verified chunked typing with bounded settle polling, single tail retry,
 * masked/unreadable/drift fallback, and `TEXT_DROPPED` reporting.
 */
export async function runEchoVerifiedType(
  opts: RunEchoVerifiedTypeOptions,
): Promise<void | TypeOutcome> {
  if (opts.text.length === 0) return
  const normalized = opts.text.replace(/\r\n/g, '\n')
  const chunks = chunkCodePoints(normalized, ECHO_CHUNK_SIZE)
  const hasSelector = typeof opts.selector === 'string' && opts.selector.length > 0
  const allowIdempotentReplace = opts.allowIdempotentReplace === true
  const settleMs = opts.settleMs ?? ECHO_SETTLE_MS
  const pollMs = opts.pollMs ?? ECHO_MISMATCH_POLL_MS
  const pollTimeoutMs = opts.pollTimeoutMs ?? ECHO_MISMATCH_POLL_TIMEOUT_MS
  const pollHardCapMs = opts.pollHardCapMs ?? ECHO_MISMATCH_POLL_HARD_CAP_MS
  const signal = opts.signal
  const now = opts.now ?? Date.now

  signal?.throwIfAborted()
  const initial = await opts.readTarget(0, true)
  let pinned = initial !== null

  if (
    initial?.masked === true ||
    initial?.readable === false ||
    (!hasSelector && initial === null)
  ) {
    try {
      signal?.throwIfAborted()
      await opts.emitChunk(normalized, true)
      return { effectVerified: false }
    } finally {
      if (pinned && signal?.aborted !== true) {
        await opts.cleanupTarget?.().catch(() => {})
      }
    }
  }

  const settleMismatch = async (
    initialAfter: EchoReadResult,
    initialMatch: EchoMatchResult,
    evaluateMatch: (read: EchoReadResult) => EchoMatchResult,
  ): Promise<SettleOutcome> => {
    if (initialMatch.matched) {
      return { kind: 'matched', after: initialAfter, match: initialMatch }
    }
    const start = now()
    let current = initialAfter
    let currentMatch = initialMatch
    let prevObserved = initialAfter.value
    let stableReads = 0
    let polls = 0

    while (true) {
      signal?.throwIfAborted()
      const elapsed = Math.max(now() - start, polls * pollMs)
      if (elapsed >= pollHardCapMs) {
        return { kind: 'hard-cap' }
      }
      if (elapsed >= pollTimeoutMs && stableReads >= 1) {
        return { kind: 'mismatched', after: current, match: currentMatch }
      }
      polls += 1
      const next = await opts.readTarget(pollMs, false)
      signal?.throwIfAborted()
      if (isUnverifiableRead(next)) {
        return { kind: 'fallback' }
      }
      current = next as EchoReadResult
      currentMatch = evaluateMatch(current)
      if (currentMatch.matched) {
        return { kind: 'matched', after: current, match: currentMatch }
      }
      if (current.value === prevObserved) {
        stableReads += 1
      } else {
        stableReads = 0
        prevObserved = current.value
      }
    }
  }

  const finishFallback = async (chunkIndex: number): Promise<TypeOutcome> => {
    const remaining = chunks.slice(chunkIndex + 1).join('')
    if (remaining.length > 0) {
      signal?.throwIfAborted()
      await opts.emitChunk(remaining, false)
    }
    return { effectVerified: false }
  }

  let prevValue: string | null = initial?.value ?? null
  let verifiedChars = 0
  const initialSelectedLength = initial?.selectedLength ?? null
  let pendingClosers = ''

  try {
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]
      if (chunk === undefined) continue
      signal?.throwIfAborted()
      await opts.emitChunk(chunk, i === 0)
      signal?.throwIfAborted()

      const after = await opts.readTarget(settleMs, !pinned)
      if (after !== null && !pinned) pinned = true
      signal?.throwIfAborted()

      if (isUnverifiableRead(after)) {
        return await finishFallback(i)
      }
      const readableAfter = after as EchoReadResult & {
        readonly source: EchoValueSource
        readonly value: string
      }

      const evaluateChunk = (read: EchoReadResult): EchoMatchResult =>
        matchEchoChunk(prevValue, read.value as string, chunk, {
          source: read.source as EchoValueSource,
          singleLine: read.singleLine,
          selectedLength: i === 0 ? initialSelectedLength : 0,
          allowIdempotentReplace: allowIdempotentReplace && i === 0,
          allowAutoPair: true,
          pendingClosers,
        })

      const settled = await settleMismatch(
        readableAfter,
        evaluateChunk(readableAfter),
        evaluateChunk,
      )
      if (settled.kind === 'fallback' || settled.kind === 'hard-cap') {
        return await finishFallback(i)
      }
      if (settled.kind === 'matched') {
        verifiedChars += chunk.length
        prevValue = settled.after.value
        pendingClosers = settled.match.nextPendingClosers
        continue
      }

      const finalAfter = settled.after as EchoReadResult & {
        readonly source: EchoValueSource
        readonly value: string
      }
      const match = settled.match

      // Virtualized viewport / EditContext window scroll guard.
      if (
        (finalAfter.source === 'textContent' || finalAfter.source === 'editContext') &&
        !(allowIdempotentReplace && i === 0) &&
        match.deletedCount > 0
      ) {
        return await finishFallback(i)
      }

      const clockHeld = await opts.isClockHeld()
      signal?.throwIfAborted()
      if (clockHeld) {
        return await finishFallback(i)
      }

      // Possible app-consumed input guard (submit-and-clear or overtyped closer).
      const unchanged = prevValue !== null && finalAfter.value === prevValue
      const submittedAndCleared =
        (prevValue !== null && prevValue.length > 0 && finalAfter.value.length === 0) ||
        isMidChunkSubmitAndClear(chunk, finalAfter.value)
      if (
        (unchanged && (hasLineBreak(chunk) || isOvertypeCloseChar(chunk))) ||
        submittedAndCleared
      ) {
        return await finishFallback(i)
      }

      // Single tail retry for strict non-empty prefix without line breaks.
      if (match.retryTail !== null && !hasLineBreak(chunk)) {
        const retryTail = match.retryTail
        signal?.throwIfAborted()
        await opts.emitChunk(retryTail, false)
        signal?.throwIfAborted()

        const retryAfter = await opts.readTarget(settleMs, false)
        signal?.throwIfAborted()
        if (isUnverifiableRead(retryAfter)) {
          return await finishFallback(i)
        }
        const readableRetryAfter = retryAfter as EchoReadResult & {
          readonly source: EchoValueSource
          readonly value: string
        }

        const evaluateRetry = (read: EchoReadResult): EchoMatchResult =>
          matchEchoChunk(finalAfter.value, read.value as string, retryTail, {
            source: read.source as EchoValueSource,
            singleLine: read.singleLine,
            selectedLength: 0,
            allowIdempotentReplace: false,
            allowAutoPair: false,
            pendingClosers: '',
          })

        const retrySettled = await settleMismatch(
          readableRetryAfter,
          evaluateRetry(readableRetryAfter),
          evaluateRetry,
        )
        if (retrySettled.kind === 'fallback' || retrySettled.kind === 'hard-cap') {
          return await finishFallback(i)
        }
        if (retrySettled.kind === 'matched') {
          verifiedChars += chunk.length
          prevValue = retrySettled.after.value
          pendingClosers = ''
          continue
        }

        throw new StagewrightError(
          'TEXT_DROPPED',
          'Typed text did not fully land in the target after verification retry.',
          {
            ...(opts.selector !== undefined ? { selector: opts.selector } : {}),
            expected_length: normalized.length,
            verified_length:
              verifiedChars + match.matchedPrefixLength + retrySettled.match.matchedPrefixLength,
            expected_tail: tailOf(retryTail),
            observed_tail: tailOf(retrySettled.match.inserted),
            retried: true,
          },
        )
      }

      throw new StagewrightError(
        'TEXT_DROPPED',
        'Typed text did not fully land in the target after verification.',
        {
          ...(opts.selector !== undefined ? { selector: opts.selector } : {}),
          expected_length: normalized.length,
          verified_length: verifiedChars + match.matchedPrefixLength,
          expected_tail: tailOf(chunk),
          observed_tail: tailOf(match.inserted),
          retried: false,
        },
      )
    }
  } finally {
    if (pinned && signal?.aborted !== true) {
      await opts.cleanupTarget?.().catch(() => {})
    }
  }
}

/** Generate a unique per-operation token for target identity pinning. */
export function createEchoToken(): string {
  return randomUUID()
}
