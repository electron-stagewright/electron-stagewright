/**
 * CDP interaction synthesis — the helpers behind `CdpSession`'s interaction
 * surface (`supportsInteraction: true` on attach sessions, per ADR-003):
 *
 * - **Pointer input** goes through `Input.dispatchMouseEvent` at the target
 *   element's centre, resolved (plus scrolled into view) by a renderer eval
 *   with a LIGHT actionability check: missing → `SELECTOR_NO_MATCH`,
 *   zero-size/hidden → `ELEMENT_NOT_VISIBLE` (retryable), disabled →
 *   `ELEMENT_DISABLED`, something else at the click point →
 *   `POINTER_NOT_DELIVERED` once `timeoutMs` runs out; `force` bypasses these
 *   checks the way Playwright's force does.
 * - **Keyboard input** goes through `Input.dispatchKeyEvent` with a deliberately
 *   compact chord parser (modifiers + named keys + single characters). An
 *   unmapped key is an explicit `BAD_ARGUMENT`, never a silent no-op.
 * - **Value-setting operations** (`fill`, `selectOption`) are renderer evals
 *   that use the native value setter and fire `input`/`change`, since their
 *   semantic is "set state", not "synthesise hardware events".
 *
 * Known deviations from the Playwright transport, by design: only a moving, covered
 * or off-viewport click point is awaited (a not-yet-visible element fails
 * retryably at once), and `typeText` emits keyDown/keyUp per character without
 * OS-level key repeat semantics.
 *
 * @module
 */

import { TARGET_RESOLVER_FN } from '../snapshot/resolve-target.js'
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

/** What receives the pointer at a point, relative to the wanted element. */
export type HitTestResult =
  /** `proxy`: a part of the widget around the element takes the clicks for it. */
  | { readonly hit: 'target'; readonly proxy?: boolean }
  | { readonly hit: 'outside' }
  | { readonly hit: 'covered'; readonly by: string }

/** Vertical alignment {@link RESOLVE_POINT_BODY} scrolls the element to. */
export type ScrollBlock = 'center' | 'end' | 'start'

/**
 * Renderer helpers: `__swHitTest(el, x, y)` follows Playwright's hit-target rule (descendants and
 * the enclosing button or link count). It also accepts an associated label, the container that gets
 * the clicks of an element that ignores the pointer, and the widget around a field it hides.
 */
const HIT_TEST_FN = `
// A detached link is its own root, and its "host" is part of its URL.
const __swHost = (node) => {
  const root = node.getRootNode();
  return (root.nodeType === 11 && root.host) || null;
};
const __swFlatParent = (node) => node.assignedSlot || node.parentElement || __swHost(node);
const __swIsFrame = (node) =>
  node !== null && ['iframe', 'webview', 'object', 'embed', 'frame'].includes(node.localName);
const __swControl =
  'button, a, input, select, textarea, summary, [tabindex], ' +
  '[role]:not([role=img], [role=none], [role=presentation])';
// A click on one of these inside a label does not reach the label's control.
const __swLabelStops =
  'a[href], button, input, select, textarea, details, iframe, object, embed, ' +
  'audio[controls], video[controls]';
const __swIsCover = (node) =>
  node.matches(__swLabelStops + ', [role=dialog], [role=alertdialog]') ||
  getComputedStyle(node).position === 'fixed';
// Attributes only: text, values and labels can hold user data. getAttribute, because a form
// control named "id" shadows form.id.
const __swDescribe = (node) => {
  const attr = (name) => (node.getAttribute(name) || '').replace(/\\s+/g, ' ').trim();
  const id = attr('id');
  const role = attr('role');
  const classes = attr('class').split(' ').filter(Boolean).slice(0, 2);
  return (
    node.localName +
    (id ? '#' + id : '') +
    classes.map((name) => '.' + name).join('') +
    (role ? '[role=' + role + ']' : '')
  ).slice(0, 80);
};
// elementsFromPoint misses display:contents and puts a shadow host above its slotted text.
const __swTopmost = (root, x, y, hosts) => {
  const stack = root.elementsFromPoint(x, y);
  const single = root.elementFromPoint(x, y);
  const parent = single && (single.parentElement || __swHost(single));
  if (single && parent === stack[0] && getComputedStyle(single).display === 'contents') return single;
  if (single && stack[1] === single && hosts.includes(stack[0])) return single;
  return stack[0] || null;
};
// What is at the point, looking into every shadow root around el, closed ones included.
const __swElementAt = (el, x, y) => {
  const roots = [];
  for (let node = el; node; node = __swHost(node)) roots.unshift(node.getRootNode());
  let hit = null;
  for (let i = 0; i < roots.length; i++) {
    // Outer hosts only: adding inner ones refuses text slotted through two shadow roots.
    const hosts = roots.slice(0, i + 1).map((root) => root.host);
    const inner = __swTopmost(roots[i], x, y, hosts);
    if (!inner) break;
    hit = inner;
    if (i + 1 < roots.length && inner !== roots[i + 1].host) break;
  }
  return hit;
};
const __swClickTarget = (el) => {
  const field = el.matches('input, textarea, select') || el.isContentEditable;
  return (!field && el.closest('button, a, [role="button"], [role="link"]')) || el;
};
const __swOneLine = (node) =>
  !node.contains(document.body) && node.getBoundingClientRect().height < 80;
// A widget can hide its real field, or draw the value over it, and take the clicks for it: code
// editors, comboboxes, styled checkboxes.
const __swWidgets = (el) => {
  const around = [el.parentElement, el.parentElement && el.parentElement.parentElement];
  const { opacity, zIndex } = getComputedStyle(el);
  if (el.matches('textarea, [role=textbox]')) {
    const tiny = [el, around[0]].some((node) => {
      const box = node && node.getBoundingClientRect();
      return box && Math.min(box.width, box.height) < 4;
    });
    if (tiny || opacity === '0' || Number(zIndex) < 0) {
      return around.filter((node) => node && !node.contains(document.body));
    }
  }
  const field = el.matches('[role=combobox]') || (el.matches('input') && opacity === '0');
  return around.filter((node) => field && node && __swOneLine(node));
};
const __swJudge = (el, hit) => {
  const target = __swClickTarget(el);
  // Text that ignores the pointer leaves clicks to its container; for a control it means disabled.
  let receiver = target;
  while (!receiver.matches(__swControl) && getComputedStyle(receiver).pointerEvents === 'none') {
    const parent = __swFlatParent(receiver);
    if (!parent) break;
    receiver = parent;
  }
  const widgets =
    receiver === target ? __swWidgets(target) : __swOneLine(receiver) ? [receiver] : [];
  // A closed root hides assignedSlot from its slotted children.
  const slotted = Array.from(target.querySelectorAll('slot'), (slot) =>
    slot.assignedElements({ flatten: true }),
  ).flat();
  const above = [];
  for (let node = hit; node; node = __swFlatParent(node)) {
    if (
      node === target ||
      hit === receiver ||
      slotted.includes(node) ||
      (node.localName === 'label' &&
        node.control === target &&
        !above.some((inner) => inner.matches(__swLabelStops))) ||
      (target.localName === 'label' && target.control === node)
    ) {
      return { hit: 'target' };
    }
    if (widgets.includes(node) && !above.some(__swIsCover)) return { hit: 'target', proxy: true };
    above.push(node);
  }
  const own = new Set();
  for (let node = target; node; node = __swFlatParent(node)) own.add(node);
  let top = hit;
  for (const node of above) {
    if (own.has(node)) break;
    top = node;
  }
  const by = __swDescribe(hit) + (top === hit ? '' : ' in ' + __swDescribe(top));
  return { hit: 'covered', by: by.slice(0, 120) };
};
const __swHitTest = (el, x, y) => {
  const hit = __swElementAt(el, x, y);
  return hit ? __swJudge(el, hit) : { hit: 'outside' };
};
`

/**
 * Renderer helpers: what the action `arg.id` last saw of its element. `__swFind` also finds the
 * element a re-render just put in its place, which a snapshot ref no longer matches.
 */
const POINTER_ACTION_FN = `
const __swActions = (window[Symbol.for('stagewright.pointerActions')] ??= new Map());
const __swSame = (node, other) =>
  node.localName === other.localName &&
  ['type', 'role'].every((name) => node.getAttribute(name) === other.getAttribute(name));
// The surviving button or link, or the same kind of element under the nearest surviving ancestor.
const __swStandIn = ({ el, target, parents }, hits) => {
  if (target !== el && target.isConnected) return target;
  const root = parents.find((node) => node.isConnected);
  const nodes = root ? Array.from(root.querySelectorAll('*')) : [];
  return nodes.find((node) => __swSame(node, el) && hits(node)) || null;
};
const __swFind = () => {
  const el = __swQueryTarget(String(arg.selector));
  const last = __swActions.get(arg.id);
  if (el || !last || !last.onTarget) return el;
  return __swStandIn(last, (node) => __swHitTest(node, last.x, last.y).hit === 'target');
};
const __swTrack = (el, x, y, hit) => {
  if (!arg.id) return null;
  const old = __swActions.get(arg.id);
  if (old) {
    old.stop.abort();
    old.settle(null);
  }
  const target = __swClickTarget(el);
  const parents = [];
  for (let node = target; (node = node.parentNode || __swHost(node)); ) parents.push(node);
  const stop = new AbortController();
  const onTarget = hit.hit === 'target';
  const action = { el, target, parents, x, y, onTarget, stop, check: __swCheck };
  action.checked = new Promise((resolve) => { action.settle = resolve; });
  __swActions.set(arg.id, action);
  if (__swActions.size > 8) {
    const [id, oldest] = __swActions.entries().next().value;
    oldest.stop.abort();
    __swActions.delete(id);
  }
  return action;
};
const __swListen = (action, types, run) => {
  for (const type of types) {
    window.addEventListener(type, run, { capture: true, passive: true, signal: action.stop.signal });
  }
};
const __swRecordPress = (action, wanted) => {
  const { el } = action;
  const hosts = [];
  for (let host = el; (host = __swHost(host)); ) hosts.push(host);
  __swListen(action, ['pointerdown', 'mousedown', 'pointerup', 'mouseup'], (event) => {
    // The first press decides; a release counts only when the page hid the press.
    if (action.pressed === true || (event.type.endsWith('up') && action.pressed)) return;
    const path = event.composedPath();
    const on = path[0];
    const lands = (node) => __swJudge(node, on).hit === 'target';
    action.pressed =
      wanted.some((node) => path.includes(node)) ||
      hosts.includes(on) ||
      !on.localName ||
      lands(el) ||
      (!el.isConnected && __swStandIn(action, lands) !== null) ||
      __swDescribe(on);
  });
};
const __swCheck = (press) => {
  const last = __swActions.get(arg.id);
  if (last.result) return last.result;
  const { x, y } = last;
  const moved = arg.watchMove !== true || last.moved === true;
  const el = __swFind();
  if (el === null) return { arrived: moved && document.querySelector(':hover') !== null, hit: null };
  const at = __swElementAt(el, x, y);
  const hit = __swHitTest(el, x, y);
  // An image map hovers its area, which only elementFromPoint returns.
  const area = at && at.getRootNode().elementFromPoint(x, y);
  // Page listeners cannot hide :hover, but it is stale in an out-of-process frame: see "moved".
  const hovered = [el, __swClickTarget(el), at, area].some(
    (node) => node && node.matches(':hover'),
  );
  const result = {
    arrived: moved && hovered,
    nested: __swIsFrame(at),
    hit,
    checked: el.checked === true,
  };
  last.settle(result);
  if (press) {
    const next = __swTrack(el, x, y, hit);
    next.result = result;
    __swRecordPress(next, [el, at, area]);
  }
  return result;
};
`

/** Result of {@link RESOLVE_POINT_BODY}. */
export interface ResolvedPoint {
  readonly status: 'ok' | 'no-match' | 'bad-selector'
  readonly x?: number
  readonly y?: number
  readonly visible?: boolean
  readonly disabled?: boolean
  readonly hit?: HitTestResult
  /** Time of the rendered frame the point belongs to; page code cannot freeze this clock. */
  readonly frame?: number | null
}

/**
 * Renderer body: resolve a selector to its click point with a light
 * actionability snapshot (visible + disabled + what is at the point), scrolling
 * it into view first so the synthesized pointer event lands inside the viewport.
 * `arg.watchMove` notes whether a move reaches this window from now on.
 */
export const RESOLVE_POINT_BODY = `${TARGET_RESOLVER_FN}${HIT_TEST_FN}${POINTER_ACTION_FN}
let el = null;
try {
  el = __swFind();
} catch {
  return { status: 'bad-selector' };
}
if (el === null) return { status: 'no-match' };
if (typeof el.scrollIntoView === 'function') {
  try {
    el.scrollIntoView({ block: arg.block || 'center', inline: 'center', behavior: 'instant' });
  } catch {}
}
const rect = el.getBoundingClientRect();
const style = window.getComputedStyle(el);
const visible =
  rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
// The bounding box's centre comes first; a wrapped link or a clipped box may need another point.
const points = [{ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }];
for (const r of el.getClientRects()) {
  const left = Math.max(r.left, 0);
  const top = Math.max(r.top, 0);
  const right = Math.min(r.right, innerWidth);
  const bottom = Math.min(r.bottom, innerHeight);
  if (right > left && bottom > top) points.push({ x: (left + right) / 2, y: (top + bottom) / 2 });
}
let point = points[0];
let hit = { hit: 'outside' };
for (const next of visible ? points : []) {
  const found = __swHitTest(el, next.x, next.y);
  if (found.hit === 'target' || (hit.hit === 'outside' && found.hit === 'covered')) {
    point = next;
    hit = found;
  }
  if (hit.hit === 'target') break;
}
const action = __swTrack(el, point.x, point.y, hit);
if (action) {
  __swListen(action, ['pointermove', 'mousemove'], (event) => {
    action.moved = true;
    const off = Math.hypot(event.clientX - point.x, event.clientY - point.y);
    if (event.type !== 'mousemove' || off > 1 || action.channel) return;
    // Check in the task after the page's own handlers; a page cannot stop this clock.
    action.channel = new MessageChannel();
    action.channel.port1.onmessage = () => {
      if (__swActions.get(arg.id) === action) action.check(arg.press === true);
      action.channel.port1.close();
    };
    action.channel.port2.postMessage(0);
  });
}
const frame = document.timeline ? document.timeline.currentTime : null;
return { status: 'ok', x: point.x, y: point.y, visible, disabled, hit, frame };
`

/** Result of {@link POINT_AFTER_MOVE_BODY}. */
export interface PointAfterMove {
  /** The pointer is over the element, or over whatever is at its click point in this document. */
  readonly arrived: boolean
  /** A nested frame is at the click point, so its window gets the events and this one does not. */
  readonly nested?: boolean
  /** Null when the element is gone. */
  readonly hit: HitTestResult | null
  readonly checked?: boolean
}

/**
 * Renderer body: hit-test the point again after the move, once, with {@link RESOLVE_POINT_BODY}'s
 * code. `arg.wait` waits for the run the move starts, as the press must follow it closely.
 */
export const POINT_AFTER_MOVE_BODY = `
const actions = window[Symbol.for('stagewright.pointerActions')];
const action = actions && actions.get(arg.id);
if (!action) return { arrived: true, hit: null };
return arg.wait === true ? action.checked : action.check(arg.press === true);
`

/** Result of {@link PRESS_SEEN_BODY}: true, or what the press landed on; absent when none was seen. */
export interface PressSeen {
  readonly pressed?: true | string
}

/** Renderer body: what the press armed by {@link POINT_AFTER_MOVE_BODY} landed on. */
export const PRESS_SEEN_BODY = `
const actions = window[Symbol.for('stagewright.pointerActions')];
const action = actions && actions.get(arg.id);
if (!action) return null;
action.stop.abort();
actions.delete(arg.id);
return { pressed: action.pressed };
`

/**
 * Function called on a frame's own element: describe what is on top of it at a point in the frame's
 * viewport. Null when nothing is; empty when nothing at all is there.
 */
export const FRAME_COVER_FN = `function (x, y) {${HIT_TEST_FN}
const rect = this.getBoundingClientRect();
const style = getComputedStyle(this);
const left = rect.left + this.clientLeft + parseFloat(style.paddingLeft);
const top = rect.top + this.clientTop + parseFloat(style.paddingTop);
const at = __swElementAt(this, left + x, top + y);
return at === this ? null : at === null ? '' : __swDescribe(at);
}`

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

/** Renderer body: read a checkbox/radio's live checked + disabled state. */
export const CHECKED_STATE_BODY = `${TARGET_RESOLVER_FN}
let el = null;
try {
  el = __swQueryTarget(String(arg.selector));
} catch {
  return { status: 'bad-selector' };
}
if (el === null) return { status: 'no-match' };
return { status: 'ok', checked: el.checked === true, disabled: el.disabled === true };
`

/** Renderer body: the viewport centre, for selector-less wheel scrolling. */
export const VIEWPORT_CENTER_BODY = `
return { x: Math.floor(window.innerWidth / 2), y: Math.floor(window.innerHeight / 2) };
`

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
  if (status === 'not-select' || status === 'not-editable') {
    return new StagewrightError(
      'BAD_ARGUMENT',
      `"${selector}" is not the right kind of element for this operation (${status}).`,
      { selector, status },
    )
  }
  return new StagewrightError('BAD_ARGUMENT', `Invalid selector: ${selector}`, { selector })
}
