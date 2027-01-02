/**
 * Static renderer-side JavaScript that {@link PlaywrightElectronTransport}
 * injects via `evaluate`. Bodies are plain strings (not closures) so they cross the
 * renderer boundary verbatim; each reads its single `arg` payload and returns a
 * JSON-serialisable result.
 *
 * @module
 */

import { TARGET_RESOLVER_FN } from '../snapshot/resolve-target.js'
import type { EvalPayload } from './playwright-electron-api.js'

/**
 * Settle delay (ms) before re-reading an element's editable content for the type-effect check.
 * Editors like Monaco process input asynchronously (read + clear their hidden textarea on the
 * input event), so reading immediately can catch a transient pre-clear value; a short settle
 * lets that resolve before we decide whether the type landed.
 */
export const TYPE_EFFECT_SETTLE_MS = 10

/**
 * Renderer body returning an element's editable content (a form control's `value`, else its
 * `textContent`), or `null` when the element is absent. Optionally settles first (see
 * {@link TYPE_EFFECT_SETTLE_MS}). Used to verify a type actually landed.
 */
export const EDITABLE_SIGNATURE_BODY = `${TARGET_RESOLVER_FN}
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

/** Renderer body for selector-based scroll. Waits only when `timeoutMs` is set. */
export function buildScrollIntoViewBody(): string {
  return `${TARGET_RESOLVER_FN}
const selector = String(arg.selector);
const timeoutMs =
  typeof arg.timeoutMs === 'number' && Number.isFinite(arg.timeoutMs)
    ? Math.max(0, arg.timeoutMs)
    : 0;
const startedAt = Date.now();
for (;;) {
  let element = null;
  try {
    element = __swQueryTarget(selector);
  } catch {
    return false;
  }
  if (element !== null) {
    element.scrollIntoView({ block: 'center', inline: 'center' });
    return true;
  }
  const remaining = timeoutMs - (Date.now() - startedAt);
  if (remaining <= 0) return false;
  await new Promise((resolve) => setTimeout(resolve, Math.min(50, remaining)));
}
`
}

/**
 * Run a renderer body with the page's real timers and `Date` in scope, using the originals
 * Playwright keeps when `page.clock` replaces them (`builtin` in older releases). Playwright
 * serialises this function's source, so it must stay self-contained.
 */
export function runWithRealTimers(input: EvalPayload): unknown {
  const page = globalThis as unknown as Record<string, unknown> & {
    __pwClock?: { builtins?: Record<string, unknown>; builtin?: Record<string, unknown> }
  }
  const saved = page.__pwClock?.builtins ?? page.__pwClock?.builtin
  const names: string[] = []
  const values: unknown[] = []
  // Shadow them even without a fake clock: code cached now can run after the clock freezes.
  for (const name of [
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'Date',
  ]) {
    const value = saved?.[name] ?? page[name]
    if (typeof value !== 'function') continue
    names.push(name)
    // Timers need the window as receiver; a bound Date would lose Date.now.
    values.push(name === 'Date' ? value : value.bind(globalThis))
  }
  // oxlint-disable-next-line typescript/no-implied-eval
  return Function(
    'arg',
    ...names,
    `"use strict"; return (async () => {\n${input.body}\n})()`,
  )(input.arg, ...values)
}

/** Whether the installed fake clock left its originals where {@link runWithRealTimers} looks. */
export function hasRealTimers(): boolean {
  const { __pwClock: clock } = globalThis as unknown as {
    __pwClock?: { builtins?: { setTimeout?: unknown }; builtin?: { setTimeout?: unknown } }
  }
  return typeof (clock?.builtins ?? clock?.builtin)?.setTimeout === 'function'
}
