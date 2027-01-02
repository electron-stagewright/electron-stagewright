/**
 * CDP interaction synthesis — the helpers behind `CdpSession`'s interaction
 * surface (`supportsInteraction: true` on attach sessions, per ADR-003):
 *
 * - **Pointer input** goes through `Input.dispatchMouseEvent` at the target
 *   element's centre, resolved (plus scrolled into view) by a renderer eval
 *   with a LIGHT actionability check: missing → `SELECTOR_NO_MATCH`,
 *   zero-size/hidden → `ELEMENT_NOT_VISIBLE` (retryable), disabled →
 *   `ELEMENT_DISABLED`; `force` bypasses the visibility/disabled checks the
 *   way Playwright's force does.
 * - **Keyboard input** goes through `Input.dispatchKeyEvent` with a deliberately
 *   compact chord parser (modifiers + named keys + single characters). An
 *   unmapped key is an explicit `BAD_ARGUMENT`, never a silent no-op.
 * - **Value-setting operations** (`fill`, `selectOption`) are renderer evals
 *   that use the native value setter and fire `input`/`change`, since their
 *   semantic is "set state", not "synthesise hardware events".
 *
 * Known deviations from the Playwright transport, by design: no auto-waiting
 * actionability retry (a not-yet-visible element fails retryably instead of
 * being awaited), and `typeText` emits keyDown/keyUp per character without
 * OS-level key repeat semantics.
 *
 * @module
 */

import { TARGET_RESOLVER_FN } from '../snapshot/resolve-target.js'
import { ARIA_ROLE_ALLOW } from '../snapshot/roles.js'
import { CHECKED_ROLES } from '../snapshot/state.js'
import { StagewrightError } from '../errors/registry.js'
import { macEditingCommands } from './mac-editing-commands.js'

/** Modifier bit values per the CDP `Input` domain. */
const MODIFIER_BITS: Readonly<Record<string, number>> = {
  alt: 1,
  option: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
}

/** Modifier mask for ctrl/meta — the modifiers that suppress text insertion. */
const TEXT_SUPPRESSING_MODIFIERS = 2 | 4

/**
 * One parsed key chord, ready for `Input.dispatchKeyEvent`. `text` is present
 * only when the key press should insert text (printable key, no ctrl/meta);
 * `commands` only when the platform needs explicit editing commands (macOS).
 */
export interface ParsedKey {
  readonly key: string
  readonly code: string
  readonly windowsVirtualKeyCode: number
  readonly modifiers: number
  readonly text?: string
  readonly commands?: readonly string[]
}

/** Named (non-printable or aliased) keys the chord parser understands. */
const NAMED_KEYS: Readonly<
  Record<string, { key: string; code: string; keyCode: number; text?: string }>
> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
}

/**
 * Parse a Playwright-style chord (`'Enter'`, `'Control+A'`, `'Meta+Shift+Z'`)
 * into a CDP key event description. Throws `BAD_ARGUMENT` for modifiers or
 * keys outside the supported set so a typo fails loudly. On `darwin` the
 * result carries the Chromium editing commands the chord maps to.
 */
export function parseKeyChord(
  chord: string,
  platform: NodeJS.Platform = process.platform,
): ParsedKey {
  const parsed = parseChord(chord)
  if (platform !== 'darwin') return parsed
  const commands = macEditingCommands(parsed.code, parsed.modifiers)
  return commands.length > 0 ? { ...parsed, commands } : parsed
}

function parseChord(chord: string): ParsedKey {
  const parts = chord.split('+')
  // A trailing literal `+` (bare `'+'`, or `'Control++'`) splits to an empty final
  // segment; the real key is that `+`. Recover it so the CDP transport accepts `+`
  // like the Playwright transport does, instead of rejecting it as "no key".
  let keyPart = parts.pop() ?? ''
  if (keyPart === '' && parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop()
    keyPart = '+'
  }
  if (keyPart === '') {
    throw new StagewrightError('BAD_ARGUMENT', `Key chord "${chord}" has no key.`, { chord })
  }
  let modifiers = 0
  for (const part of parts) {
    const bit = MODIFIER_BITS[part.toLowerCase()]
    if (bit === undefined) {
      throw new StagewrightError('BAD_ARGUMENT', `Unsupported modifier "${part}" in "${chord}".`, {
        chord,
        modifier: part,
      })
    }
    modifiers |= bit
  }
  const suppressText = (modifiers & TEXT_SUPPRESSING_MODIFIERS) !== 0

  const named = NAMED_KEYS[keyPart.toLowerCase()]
  if (named !== undefined) {
    const text = suppressText ? undefined : named.text
    return {
      key: named.key,
      code: named.code,
      windowsVirtualKeyCode: named.keyCode,
      modifiers,
      ...(text !== undefined ? { text } : {}),
    }
  }
  if (Array.from(keyPart).length === 1) {
    const ch = keyPart
    const upper = ch.toUpperCase()
    const isLetter = /^[a-zA-Z]$/.test(ch)
    const isDigit = /^[0-9]$/.test(ch)
    const code = isLetter ? `Key${upper}` : isDigit ? `Digit${ch}` : ''
    const keyCode = isLetter || isDigit ? upper.charCodeAt(0) : ch.charCodeAt(0)
    const effectiveKey = (modifiers & 8) !== 0 && isLetter ? upper : ch
    return {
      key: effectiveKey,
      code,
      windowsVirtualKeyCode: keyCode,
      modifiers,
      ...(suppressText ? {} : { text: effectiveKey }),
    }
  }
  throw new StagewrightError(
    'BAD_ARGUMENT',
    `Unsupported key "${keyPart}" for the CDP transport (named keys: ${Object.keys(NAMED_KEYS).join(', ')}, or a single character).`,
    { chord, key: keyPart },
  )
}

/** Result of {@link RESOLVE_POINT_BODY}. */
export interface ResolvedPoint {
  readonly status: 'ok' | 'no-match' | 'bad-selector'
  readonly x?: number
  readonly y?: number
  readonly visible?: boolean
  readonly disabled?: boolean
}

/**
 * Renderer body: resolve a selector to its centre point with a light
 * actionability snapshot (visible + disabled), scrolling it into view first
 * so the synthesized pointer event lands inside the viewport.
 */
export const RESOLVE_POINT_BODY = `${TARGET_RESOLVER_FN}
let el = null;
try {
  el = __swQueryTarget(String(arg.selector));
} catch {
  return { status: 'bad-selector' };
}
if (el === null) return { status: 'no-match' };
if (typeof el.scrollIntoView === 'function') {
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
}
const rect = el.getBoundingClientRect();
const style = window.getComputedStyle(el);
const visible =
  rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
if (arg.probe === true) {
  const key = Symbol.for('stagewright.pointerProbe');
  if (window[key]) window[key].dispose();
  const state = { moved: false, down: false };
  const hits = (e) =>
    typeof e.composedPath === 'function' ? e.composedPath().includes(el) : el.contains(e.target);
  const onMove = (e) => { if (hits(e)) state.moved = true; };
  const onDown = (e) => { if (hits(e)) state.down = true; };
  window.addEventListener('mousemove', onMove, true);
  window.addEventListener('mousedown', onDown, true);
  state.dispose = () => {
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('mousedown', onDown, true);
    if (window[key] === state) delete window[key];
  };
  window[key] = state;
}
return {
  status: 'ok',
  x: rect.x + rect.width / 2,
  y: rect.y + rect.height / 2,
  visible,
  disabled,
};
`

/** What the pointer probe armed by {@link RESOLVE_POINT_BODY} has seen land on its element. */
export interface PointerProbeState {
  readonly moved: boolean
  readonly down: boolean
}

/** Renderer body: read the armed pointer probe, disposing it when `arg.dispose` is set. */
export const POINTER_PROBE_BODY = `
const state = window[Symbol.for('stagewright.pointerProbe')];
if (!state) return null;
const seen = { moved: state.moved, down: state.down };
if (arg.dispose === true) state.dispose();
return seen;
`

/**
 * Renderer body: resolve after the next rendered frame, bounded so a hidden window that never
 * runs animation frames cannot stall the caller.
 */
export const NEXT_FRAME_BODY = `
return new Promise((resolve) => {
  const timer = setTimeout(() => resolve(false), 100);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    clearTimeout(timer);
    resolve(true);
  }));
});
`

/** Renderer body: focus a selector (focus tolerates offscreen/hidden elements). */
export const FOCUS_BODY = `${TARGET_RESOLVER_FN}
let el = null;
try {
  el = __swQueryTarget(String(arg.selector));
} catch {
  return { status: 'bad-selector' };
}
if (el === null) return { status: 'no-match' };
try { el.focus(); } catch {}
return { status: 'ok' };
`

/**
 * Renderer body: set an input/textarea/contenteditable value through the
 * native setter (so framework value-tracking sees it) and fire input/change.
 */
export const FILL_BODY = `${TARGET_RESOLVER_FN}
let el = null;
try {
  el = __swQueryTarget(String(arg.selector));
} catch {
  return { status: 'bad-selector' };
}
if (el === null) return { status: 'no-match' };
if (el.disabled === true) return { status: 'disabled' };
el.focus();
if ('value' in el) {
  const proto = Object.getPrototypeOf(el);
  const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : undefined;
  if (desc && typeof desc.set === 'function') desc.set.call(el, String(arg.value));
  else el.value = String(arg.value);
} else if (el.isContentEditable) {
  el.textContent = String(arg.value);
} else {
  return { status: 'not-editable' };
}
el.dispatchEvent(new Event('input', { bubbles: true }));
el.dispatchEvent(new Event('change', { bubbles: true }));
return { status: 'ok' };
`

/** Renderer body: select option(s) by value in a <select> and fire input/change. */
export const SELECT_OPTION_BODY = `${TARGET_RESOLVER_FN}
let el = null;
try {
  el = __swQueryTarget(String(arg.selector));
} catch {
  return { status: 'bad-selector' };
}
if (el === null) return { status: 'no-match' };
if (!el.options) return { status: 'not-select' };
if (el.disabled === true) return { status: 'disabled' };
const wanted = Array.from(new Set(arg.values.map(String)));
const available = Array.from(el.options).map((option) => option.value);
const missing = wanted.filter((value) => available.indexOf(value) === -1);
if (missing.length > 0) return { status: 'option-missing', selected: [], missing };
const selected = [];
for (const option of el.options) {
  option.selected = wanted.indexOf(option.value) !== -1;
}
const selectedOptions = el.selectedOptions ? Array.from(el.selectedOptions) : Array.from(el.options).filter((option) => option.selected);
for (const option of selectedOptions) selected.push(option.value);
el.dispatchEvent(new Event('input', { bubbles: true }));
el.dispatchEvent(new Event('change', { bubbles: true }));
return { status: 'ok', selected };
`

/** Live checked state of a native or ARIA checkable control. */
export type CheckedValue = boolean | 'mixed'

/** Result returned by {@link CHECKED_STATE_BODY}. */
export interface CheckedState {
  readonly status:
    | 'ok'
    | 'no-match'
    | 'bad-selector'
    | 'not-checkable'
    | 'slot-missing'
    | 'replaced'
  readonly checked?: CheckedValue
  readonly disabled?: boolean
  readonly isRadio?: boolean
}

const CHECKABLE_ROLES: readonly string[] = [...CHECKED_ROLES, 'option', 'treeitem']
const RADIO_ROLES: readonly string[] = ['radio', 'menuitemradio']

/**
 * Renderer body: resolve a native/ARIA checkable control (or its `<label>`), read its live
 * checked + disabled + radio state, and track/confirm the same element across a click via a
 * bounded per-window WeakRef slot map.
 */
export const CHECKED_STATE_BODY = `${TARGET_RESOLVER_FN}
const KEY = Symbol.for('stagewright.checkTargets');
if (arg && arg.cleanup === true) {
  const map = window[KEY];
  if (map) map.delete(arg.token);
  return { status: 'ok' };
}
const CHECKABLE_ROLES = ${JSON.stringify(CHECKABLE_ROLES)};
const RADIO_ROLES = ${JSON.stringify(RADIO_ROLES)};
const RECOGNIZED_ROLES = new Set(${JSON.stringify([...ARIA_ROLE_ALLOW])});
const isNativeCheckable = (node) =>
  (node.tagName || '').toUpperCase() === 'INPUT' &&
  (node.type === 'checkbox' || node.type === 'radio');
const roleOf = (node) => {
  const raw = (node.getAttribute('role') || '').trim().toLowerCase();
  if (!raw) return '';
  for (const token of raw.split(/\\s+/)) {
    if (RECOGNIZED_ROLES.has(token)) return token;
  }
  return '';
};
const isCheckable = (node) => isNativeCheckable(node) || CHECKABLE_ROLES.includes(roleOf(node));
const resolveControl = (el) => {
  for (let cur = el; cur; cur = cur.parentElement) {
    if (isCheckable(cur)) return cur;
    const tag = (cur.tagName || '').toUpperCase();
    if (tag === 'LABEL' && cur.control) {
      return isCheckable(cur.control) ? cur.control : null;
    }
    if (
      (tag === 'A' && cur.hasAttribute('href')) ||
      tag === 'BUTTON' ||
      tag === 'INPUT' ||
      tag === 'SELECT' ||
      tag === 'TEXTAREA'
    ) {
      return null;
    }
    const role = roleOf(cur);
    if (role === 'button' || role === 'link') return null;
  }
  return null;
};
const isAriaDisabledInChain = (node) => {
  for (let cur = node; cur; ) {
    if (cur.getAttribute && cur.getAttribute('aria-disabled') === 'true') return true;
    if (cur.parentElement) {
      cur = cur.parentElement;
      continue;
    }
    const root = cur.getRootNode ? cur.getRootNode() : null;
    cur = root && root !== cur && root.host && root.host.nodeType === 1 ? root.host : null;
  }
  return false;
};
const readState = (control, targetEl) => {
  const disabled =
    (typeof control.matches === 'function' && control.matches(':disabled')) ||
    isAriaDisabledInChain(control) ||
    (targetEl && targetEl !== control && isAriaDisabledInChain(targetEl));
  if (isNativeCheckable(control)) {
    return {
      status: 'ok',
      checked: control.checked === true,
      disabled,
      isRadio: control.type === 'radio',
    };
  }
  const rawChecked = control.getAttribute('aria-checked');
  const checked = rawChecked === 'true' ? true : rawChecked === 'mixed' ? 'mixed' : false;
  return {
    status: 'ok',
    checked,
    disabled,
    isRadio: RADIO_ROLES.includes(roleOf(control)),
  };
};
if (arg && arg.confirm === true) {
  const map = window[KEY];
  if (!map || !map.has(arg.token)) return { status: 'slot-missing' };
  const saved = map.get(arg.token).deref();
  if (saved && saved.isConnected) {
    const state = readState(saved, null);
    if (state.checked === arg.requested || arg.final === true) map.delete(arg.token);
    return state;
  }
  let el = null;
  try {
    el = __swQueryTarget(String(arg.selector));
  } catch {
    el = null;
  }
  const control = el ? resolveControl(el) : null;
  if (control) {
    const state = readState(control, el);
    if (state.checked === arg.requested) {
      map.delete(arg.token);
      return state;
    }
  }
  if (arg.final === true) map.delete(arg.token);
  return { status: 'replaced' };
}
let el = null;
try {
  el = __swQueryTarget(String(arg.selector));
} catch {
  return { status: 'bad-selector' };
}
if (el === null) return { status: 'no-match' };
const control = resolveControl(el);
if (!control) return { status: 'not-checkable' };
const state = readState(control, el);
const willClick =
  state.checked !== arg.requested &&
  !(arg.requested === false && state.isRadio) &&
  !(state.disabled && !arg.force);
if (willClick && typeof arg.token === 'string') {
  let map = window[KEY];
  if (!map) {
    map = new Map();
    window[KEY] = map;
  }
  if (map.size >= 16) {
    for (const [k, ref] of map) {
      const node = ref.deref();
      if (!node || !node.isConnected) map.delete(k);
    }
  }
  while (map.size >= 32) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(arg.token, new WeakRef(control));
}
return state;
`

/** Renderer body: the viewport centre, for selector-less wheel scrolling. */
export const VIEWPORT_CENTER_BODY = `
return { x: Math.floor(window.innerWidth / 2), y: Math.floor(window.innerHeight / 2) };
`

/** Build the registered error when clicking a checkable control did not reach the requested state. */
export function checkNotConfirmed(
  selector: string,
  requested: boolean,
  actual: CheckedValue | null,
  cause?: string,
): StagewrightError {
  const actualLabel = actual === null ? 'unavailable' : String(actual)
  return new StagewrightError(
    'CHECK_NOT_CONFIRMED',
    `Clicking "${selector}" did not leave it in checked=${String(requested)} state (actual: ${actualLabel}).`,
    { selector, requested, actual, ...(cause !== undefined ? { cause } : {}) },
  )
}

/** Map a renderer-body failure status onto the registered error for `selector`. */
export function statusToError(status: string, selector: string): StagewrightError {
  if (status === 'no-match') {
    return new StagewrightError('SELECTOR_NO_MATCH', `"${selector}" matched no element.`, {
      selector,
    })
  }
  if (status === 'disabled') {
    return new StagewrightError('ELEMENT_DISABLED', `"${selector}" is disabled.`, { selector })
  }
  if (status === 'option-missing') {
    return new StagewrightError(
      'BAD_ARGUMENT',
      `"${selector}" does not contain every requested option value.`,
      { selector, status },
    )
  }
  if (status === 'not-select' || status === 'not-editable' || status === 'not-checkable') {
    return new StagewrightError(
      'BAD_ARGUMENT',
      `"${selector}" is not the right kind of element for this operation (${status}).`,
      { selector, status },
    )
  }
  return new StagewrightError('BAD_ARGUMENT', `Invalid selector: ${selector}`, { selector })
}
