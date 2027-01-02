/**
 * Pure key-chord parsing, Playwright-to-Electron `sendInputEvent` keyCode mapping,
 * application-menu accelerator matching, and menu mnemonic stripping.
 *
 * Kept free of Electron/Playwright imports so both core tools, transports, and the
 * plugin-sdk subpath can share one source of truth.
 *
 * @module
 */

import process from 'node:process'

import { StagewrightError } from '../errors/registry.js'
import type { NativeMenu, NativeMenuItem } from './types-interaction.js'

/** Normalized key chord ready for Electron's `webContents.sendInputEvent` and menu matching. */
export interface ParsedWindowKey {
  readonly keyCode: string
  readonly modifiers: readonly ('shift' | 'control' | 'alt' | 'meta')[]
  readonly canonicalKey: string
  readonly canonicalModifiers: readonly ('shift' | 'control' | 'alt' | 'meta')[]
  readonly shiftKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly metaKey: boolean
}

/** Standard text-editing menu roles suppressed for page-mode hints when focus is editable. */
export const EDITING_MENU_ROLES: ReadonlySet<string> = new Set([
  'undo',
  'redo',
  'cut',
  'copy',
  'paste',
  'pasteandmatchstyle',
  'selectall',
  'delete',
])

/** Electron built-in roles executed directly by `MenuItem.click` on macOS. */
export const MAC_NON_NATIVE_ROLES: readonly string[] = [
  'reload',
  'forcereload',
  'resetzoom',
  'zoomin',
  'zoomout',
  'toggledevtools',
  'togglespellchecker',
]

/** AppKit responder editing roles mapped to their `WebContents` method names on macOS. */
export const MAC_RESPONDER_ROLE_METHODS: Readonly<Record<string, string>> = {
  undo: 'undo',
  redo: 'redo',
  cut: 'cut',
  copy: 'copy',
  paste: 'paste',
  pasteandmatchstyle: 'pasteAndMatchStyle',
  selectall: 'selectAll',
  delete: 'delete',
}

/** Window/app lifecycle roles mapped to public `BrowserWindow` / `app` APIs on macOS. */
export const MAC_LIFECYCLE_ROLES: readonly string[] = [
  'close',
  'minimize',
  'togglefullscreen',
  'quit',
  'hide',
]

/** Lowercase key-name aliases mapped to `[canonicalKey, electronSendInputKeyCode]`. */
const NAMED_KEYS: Readonly<Record<string, readonly [string, string]>> = {
  arrowleft: ['left', 'Left'],
  left: ['left', 'Left'],
  arrowright: ['right', 'Right'],
  right: ['right', 'Right'],
  arrowup: ['up', 'Up'],
  up: ['up', 'Up'],
  arrowdown: ['down', 'Down'],
  down: ['down', 'Down'],
  enter: ['enter', 'Enter'],
  return: ['enter', 'Enter'],
  numpadenter: ['enter', 'Enter'],
  escape: ['escape', 'Escape'],
  esc: ['escape', 'Escape'],
  space: ['space', 'Space'],
  spacebar: ['space', 'Space'],
  ' ': ['space', 'Space'],
  tab: ['tab', 'Tab'],
  backspace: ['backspace', 'Backspace'],
  delete: ['delete', 'Delete'],
  del: ['delete', 'Delete'],
  insert: ['insert', 'Insert'],
  home: ['home', 'Home'],
  end: ['end', 'End'],
  pageup: ['pageup', 'PageUp'],
  pagedown: ['pagedown', 'PageDown'],
  equal: ['=', '='],
  '=': ['=', '='],
  plus: ['+', '+'],
  '+': ['+', '+'],
  minus: ['-', '-'],
  '-': ['-', '-'],
  comma: [',', ','],
  ',': [',', ','],
  period: ['.', '.'],
  '.': ['.', '.'],
  slash: ['/', '/'],
  '/': ['/', '/'],
  backslash: ['\\', '\\'],
  '\\': ['\\', '\\'],
  bracketleft: ['[', '['],
  '[': ['[', '['],
  bracketright: [']', ']'],
  ']': [']', ']'],
  semicolon: [';', ';'],
  ';': [';', ';'],
  quote: ["'", "'"],
  "'": ["'", "'"],
  backquote: ['`', '`'],
  '`': ['`', '`'],
  numadd: ['numadd', 'numadd'],
  numpadadd: ['numadd', 'numadd'],
  numsub: ['numsub', 'numsub'],
  numpadsubtract: ['numsub', 'numsub'],
  nummult: ['nummult', 'nummult'],
  numpadmultiply: ['nummult', 'nummult'],
  numdiv: ['numdiv', 'numdiv'],
  numpaddivide: ['numdiv', 'numdiv'],
  numdec: ['numdec', 'numdec'],
  numpaddecimal: ['numdec', 'numdec'],
  printscreen: ['printscreen', 'PrintScreen'],
  scrolllock: ['scrolllock', 'ScrollLock'],
  capslock: ['capslock', 'CapsLock'],
  numlock: ['numlock', 'NumLock'],
  pause: ['pause', 'Pause'],
  contextmenu: ['contextmenu', 'ContextMenu'],
  volumeup: ['volumeup', 'VolumeUp'],
  audiovolumeup: ['volumeup', 'VolumeUp'],
  volumedown: ['volumedown', 'VolumeDown'],
  audiovolumedown: ['volumedown', 'VolumeDown'],
  volumemute: ['volumemute', 'VolumeMute'],
  audiovolumemute: ['volumemute', 'VolumeMute'],
  medianexttrack: ['medianexttrack', 'MediaNextTrack'],
  mediatracknext: ['medianexttrack', 'MediaNextTrack'],
  mediaprevioustrack: ['mediaprevioustrack', 'MediaPreviousTrack'],
  mediatrackprevious: ['mediaprevioustrack', 'MediaPreviousTrack'],
  mediastop: ['mediastop', 'MediaStop'],
  mediaplaypause: ['mediaplaypause', 'MediaPlayPause'],
}

/**
 * JSON-serializable alias map (lowercase key token → canonical key) shared with the
 * main-process matcher in `sendWindowKey` so both matchers stay strictly in sync.
 */
export const CANONICAL_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.entries(NAMED_KEYS).map(([alias, [canonical]]) => [alias, canonical])),
)

type CanonicalModifier = 'alt' | 'altgr' | 'control' | 'meta' | 'shift'

const FUNCTION_KEY_RE = /^f([1-9]|1\d|2[0-4])$/i
const KEY_LETTER_RE = /^Key([A-Za-z])$/
const DIGIT_KEY_RE = /^Digit([0-9])$/
const NUMPAD_DIGIT_RE = /^(?:num|numpad)([0-9])$/i

/** Strip Windows/Linux menu mnemonics (`&File` → `File`, `Copy && Paste` → `Copy & Paste`). */
export function stripMenuMnemonic(label: string): string {
  return label.replace(/&(.)/g, '$1')
}

function splitChordTokens(chord: string): { modifiers: string[]; key: string } | null {
  if (chord.length === 0) return null
  if (chord === '+') return { modifiers: [], key: '+' }
  if (chord.endsWith('++')) {
    const prefix = chord.slice(0, -2)
    if (prefix.length === 0) return null
    const modifiers = prefix.split('+')
    if (modifiers.some((m) => m.length === 0)) return null
    return { modifiers, key: '+' }
  }
  const parts = chord.split('+')
  if (parts.some((p) => p.length === 0)) return null
  const key = parts[parts.length - 1]
  if (key === undefined) return null
  return { modifiers: parts.slice(0, -1), key }
}

/** True when `chord` uses a non-Shift modifier or is a function key (`F1`–`F24`). */
export function isShortcutCandidate(chord: string): boolean {
  const split = splitChordTokens(chord)
  if (split === null) return false
  if (FUNCTION_KEY_RE.test(split.key)) return true
  return split.modifiers.some((m) => m.toLowerCase() !== 'shift')
}

/** True when `chord` contains an `AltGr` modifier (unsupported by window-level dispatch). */
export function usesAltGr(chord: string): boolean {
  const split = splitChordTokens(chord)
  if (split === null) return false
  return split.modifiers.some((m) => m.toLowerCase() === 'altgr')
}

interface ParsedInternal {
  readonly keyCode: string
  readonly canonicalKey: string
  readonly canonicalModifiers: readonly CanonicalModifier[]
}

function normalizeModifier(
  token: string,
  platform: NodeJS.Platform,
  allowAltGr: boolean,
): CanonicalModifier | 'altgr_disallowed' | null {
  switch (token.toLowerCase()) {
    case 'cmdorctrl':
    case 'commandorcontrol':
    case 'controlormeta':
      return platform === 'darwin' ? 'meta' : 'control'
    case 'cmd':
    case 'command':
    case 'meta':
    case 'super':
      return 'meta'
    case 'ctrl':
    case 'control':
      return 'control'
    case 'alt':
    case 'option':
      return 'alt'
    case 'shift':
      return 'shift'
    case 'altgr':
      return allowAltGr ? 'altgr' : 'altgr_disallowed'
    default:
      return null
  }
}

function normalizeKey(
  rawKey: string,
  shiftKey: boolean,
): { canonicalKey: string; keyCode: string } | null {
  const keyLetter = KEY_LETTER_RE.exec(rawKey)
  if (keyLetter?.[1] !== undefined) {
    const ch = keyLetter[1]
    return {
      canonicalKey: ch.toLowerCase(),
      keyCode: shiftKey ? ch.toUpperCase() : ch.toLowerCase(),
    }
  }
  const digitKey = DIGIT_KEY_RE.exec(rawKey)
  if (digitKey?.[1] !== undefined) {
    const d = digitKey[1]
    return { canonicalKey: d, keyCode: d }
  }
  const lower = rawKey.toLowerCase()
  const named = Object.hasOwn(NAMED_KEYS, lower) ? NAMED_KEYS[lower] : undefined
  if (named !== undefined) {
    return { canonicalKey: named[0], keyCode: named[1] }
  }
  const fnMatch = FUNCTION_KEY_RE.exec(rawKey)
  if (fnMatch?.[1] !== undefined) {
    const num = fnMatch[1]
    return { canonicalKey: `f${num}`, keyCode: `F${num}` }
  }
  const numpadMatch = NUMPAD_DIGIT_RE.exec(rawKey)
  if (numpadMatch?.[1] !== undefined) {
    const num = numpadMatch[1]
    return { canonicalKey: `num${num}`, keyCode: `num${num}` }
  }
  if (/^[a-zA-Z]$/.test(rawKey)) {
    return {
      canonicalKey: rawKey.toLowerCase(),
      keyCode: shiftKey ? rawKey.toUpperCase() : rawKey.toLowerCase(),
    }
  }
  if (/^[0-9]$/.test(rawKey)) {
    return { canonicalKey: rawKey, keyCode: rawKey }
  }
  if (rawKey.length === 1) {
    const code = rawKey.charCodeAt(0)
    if (code >= 0x21 && code <= 0x7e) {
      return { canonicalKey: rawKey.toLowerCase(), keyCode: rawKey }
    }
  }
  return null
}

function parseChordInternal(
  chord: string,
  platform: NodeJS.Platform,
  allowAltGr: boolean,
): { ok: true; value: ParsedInternal } | { ok: false; reason: string } {
  const split = splitChordTokens(chord)
  if (split === null) {
    return { ok: false, reason: `Invalid key chord "${chord}".` }
  }
  const modSet = new Set<CanonicalModifier>()
  for (const mod of split.modifiers) {
    const norm = normalizeModifier(mod, platform, allowAltGr)
    if (norm === 'altgr_disallowed') {
      return {
        ok: false,
        reason: `Modifier "AltGr" in "${chord}" is not supported by window-targeted key dispatch.`,
      }
    }
    if (norm === null) {
      return { ok: false, reason: `Unknown key modifier "${mod}" in "${chord}".` }
    }
    modSet.add(norm)
  }
  const canonicalModifiers = [...modSet].sort()
  const key = normalizeKey(split.key, modSet.has('shift'))
  if (key === null) {
    return { ok: false, reason: `Unsupported key "${split.key}" in "${chord}".` }
  }
  return {
    ok: true,
    value: {
      keyCode: key.keyCode,
      canonicalKey: key.canonicalKey,
      canonicalModifiers,
    },
  }
}

/**
 * Parse a Playwright or Electron key chord for window-level dispatch.
 * Fails fast with `BAD_ARGUMENT` on malformed chords, unknown keys/modifiers, or `AltGr`.
 */
export function parseWindowKey(
  chord: string,
  platform: NodeJS.Platform = process.platform,
): ParsedWindowKey {
  const res = parseChordInternal(chord, platform, false)
  if (!res.ok) {
    throw new StagewrightError('BAD_ARGUMENT', res.reason, { key: chord })
  }
  const mods = res.value.canonicalModifiers as readonly ('shift' | 'control' | 'alt' | 'meta')[]
  return {
    keyCode: res.value.keyCode,
    modifiers: mods,
    canonicalKey: res.value.canonicalKey,
    canonicalModifiers: mods,
    shiftKey: mods.includes('shift'),
    ctrlKey: mods.includes('control'),
    altKey: mods.includes('alt'),
    metaKey: mods.includes('meta'),
  }
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** Compare a pressed chord against a menu item's accelerator string on `platform`. */
export function matchesMenuAccelerator(
  pressedChord: string,
  menuAccelerator: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pressed = parseChordInternal(pressedChord, platform, true)
  const accel = parseChordInternal(menuAccelerator, platform, true)
  if (!pressed.ok || !accel.ok) return false
  if (
    pressed.value.canonicalKey === accel.value.canonicalKey &&
    sameList(pressed.value.canonicalModifiers, accel.value.canonicalModifiers)
  ) {
    return true
  }
  if (
    platform === 'darwin' &&
    accel.value.canonicalKey === '+' &&
    (pressed.value.canonicalKey === '+' || pressed.value.canonicalKey === '=')
  ) {
    const pressedNoShift = pressed.value.canonicalModifiers.filter((m) => m !== 'shift')
    const accelNoShift = accel.value.canonicalModifiers.filter((m) => m !== 'shift')
    return sameList(pressedNoShift, accelNoShift)
  }
  return false
}

const MAX_MENU_DEPTH = 32
const MAX_MENU_NODES = 10_000

/** Find the first enabled, visible application menu item whose accelerator matches `chord`. */
export function findMenuAcceleratorMatch(
  menu: NativeMenu | null,
  chord: string,
  platform: NodeJS.Platform = process.platform,
): NativeMenuItem | null {
  if (menu === null) return null
  const visited = new Set<object>()
  let visitedNodes = 0
  const walk = (items: readonly NativeMenuItem[], depth: number): NativeMenuItem | null => {
    if (depth > MAX_MENU_DEPTH || visitedNodes >= MAX_MENU_NODES) return null
    for (const item of items) {
      if (visitedNodes >= MAX_MENU_NODES) return null
      if (visited.has(item)) continue
      visited.add(item)
      visitedNodes += 1
      if (!item.enabled || !item.visible) continue
      if (item.submenu !== undefined) {
        if (visited.has(item.submenu)) continue
        visited.add(item.submenu)
        const nested = walk(item.submenu, depth + 1)
        if (nested !== null) return nested
        continue
      }
      if (
        item.accelerator !== undefined &&
        item.accelerator !== '' &&
        matchesMenuAccelerator(chord, item.accelerator, platform)
      ) {
        return item
      }
    }
    return null
  }
  return walk(menu.items, 0)
}
