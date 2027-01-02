/**
 * Unit tests for window-key chord parsing, Playwright/Electron keyCode mapping,
 * accelerator matching, shortcut-candidate filtering, and menu mnemonic stripping.
 */

import { describe, expect, it } from 'vite-plus/test'

import type { NativeMenu } from '../src/transports/index.js'
import {
  EDITING_MENU_ROLES,
  MAC_LIFECYCLE_ROLES,
  MAC_NON_NATIVE_ROLES,
  MAC_RESPONDER_ROLE_METHODS,
  findMenuAcceleratorMatch,
  isShortcutCandidate,
  matchesMenuAccelerator,
  parseWindowKey,
  stripMenuMnemonic,
} from '../src/transports/key-accelerator.js'

describe('stripMenuMnemonic', () => {
  it('strips single ampersand mnemonics and unescapes doubled ampersands', () => {
    expect(stripMenuMnemonic('&File')).toBe('File')
    expect(stripMenuMnemonic('Save &As...')).toBe('Save As...')
    expect(stripMenuMnemonic('Copy && Paste')).toBe('Copy & Paste')
    expect(stripMenuMnemonic('&&File')).toBe('&File')
    expect(stripMenuMnemonic('Plain')).toBe('Plain')
  })
})

describe('isShortcutCandidate', () => {
  it('returns true for chords with non-Shift modifiers and for function keys', () => {
    expect(isShortcutCandidate('Control+S')).toBe(true)
    expect(isShortcutCandidate('Meta+K')).toBe(true)
    expect(isShortcutCandidate('CmdOrCtrl+S')).toBe(true)
    expect(isShortcutCandidate('ControlOrMeta++')).toBe(true)
    expect(isShortcutCandidate('Alt+F4')).toBe(true)
    expect(isShortcutCandidate('F1')).toBe(true)
    expect(isShortcutCandidate('F12')).toBe(true)
    expect(isShortcutCandidate('Shift+F5')).toBe(true)
  })

  it('returns false for plain typing keys and Shift-only keys', () => {
    expect(isShortcutCandidate('Enter')).toBe(false)
    expect(isShortcutCandidate('a')).toBe(false)
    expect(isShortcutCandidate('Shift+A')).toBe(false)
    expect(isShortcutCandidate('ArrowDown')).toBe(false)
    expect(isShortcutCandidate('Space')).toBe(false)
  })
})

describe('parseWindowKey', () => {
  it('normalizes CmdOrCtrl, CommandOrControl, and ControlOrMeta per platform', () => {
    for (const alias of ['CmdOrCtrl', 'CommandOrControl', 'ControlOrMeta']) {
      expect(parseWindowKey(`${alias}+S`, 'darwin')).toMatchObject({
        keyCode: 's',
        modifiers: ['meta'],
        canonicalKey: 's',
        canonicalModifiers: ['meta'],
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      })
      expect(parseWindowKey(`${alias}+S`, 'linux')).toMatchObject({
        keyCode: 's',
        modifiers: ['control'],
        canonicalKey: 's',
        canonicalModifiers: ['control'],
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
      })
      expect(parseWindowKey(`${alias}+S`, 'win32')).toMatchObject({
        keyCode: 's',
        modifiers: ['control'],
        canonicalKey: 's',
        canonicalModifiers: ['control'],
      })
    }
  })

  it('uses lowercase letter keyCode without Shift and uppercase with Shift', () => {
    expect(parseWindowKey('Control+S', 'linux')).toMatchObject({
      keyCode: 's',
      modifiers: ['control'],
      shiftKey: false,
    })
    expect(parseWindowKey('Control+KeyS', 'linux')).toMatchObject({
      keyCode: 's',
      modifiers: ['control'],
      shiftKey: false,
    })
    expect(parseWindowKey('Control+Shift+s', 'linux')).toMatchObject({
      keyCode: 'S',
      modifiers: ['control', 'shift'],
      shiftKey: true,
    })
  })

  it('maps Playwright and Electron key names to Electron sendInputEvent keyCodes', () => {
    expect(parseWindowKey('ArrowLeft', 'darwin').keyCode).toBe('Left')
    expect(parseWindowKey('ArrowRight', 'darwin').keyCode).toBe('Right')
    expect(parseWindowKey('ArrowUp', 'darwin').keyCode).toBe('Up')
    expect(parseWindowKey('ArrowDown', 'darwin').keyCode).toBe('Down')
    expect(parseWindowKey('CmdOrCtrl+Equal', 'darwin').keyCode).toBe('=')
    expect(parseWindowKey('CmdOrCtrl+Plus', 'darwin').keyCode).toBe('+')
    expect(parseWindowKey('ControlOrMeta++', 'darwin')).toMatchObject({
      keyCode: '+',
      canonicalKey: '+',
      modifiers: ['meta'],
    })
    expect(parseWindowKey('CmdOrCtrl+Minus', 'linux').keyCode).toBe('-')
    expect(parseWindowKey('Space', 'linux').keyCode).toBe('Space')
    expect(parseWindowKey(' ', 'linux').keyCode).toBe('Space')
    expect(parseWindowKey('Return', 'linux').keyCode).toBe('Enter')
    expect(parseWindowKey('Esc', 'linux').keyCode).toBe('Escape')
    expect(parseWindowKey('Digit5', 'linux').keyCode).toBe('5')
    expect(parseWindowKey('F12', 'linux').keyCode).toBe('F12')
  })

  it('rejects AltGr, unknown modifiers, unknown keys, prototype property names, and malformed chords with BAD_ARGUMENT', () => {
    for (const bad of [
      'AltGr+E',
      'Hyper+S',
      'Control+',
      '+S',
      '',
      'Control+NotARealKey',
      'Control+constructor',
      'CmdOrCtrl+__proto__',
      'toString',
    ]) {
      expect(() => parseWindowKey(bad, 'linux')).toThrowError(/BAD_ARGUMENT|AltGr|modifier|key/i)
      try {
        parseWindowKey(bad, 'linux')
      } catch (err) {
        expect((err as { code?: string }).code).toBe('BAD_ARGUMENT')
      }
    }
  })
})

describe('matchesMenuAccelerator', () => {
  it('matches cross-platform aliases including trailing literal + on all platforms', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      expect(matchesMenuAccelerator('ControlOrMeta+S', 'CmdOrCtrl+S', platform)).toBe(true)
      expect(matchesMenuAccelerator('ControlOrMeta++', 'CommandOrControl+Plus', platform)).toBe(
        true,
      )
      expect(matchesMenuAccelerator('CmdOrCtrl+Plus', 'CommandOrControl+Plus', platform)).toBe(true)
    }
  })

  it('applies Plus/= equivalence on darwin only and preserves strict Shift differentiation', () => {
    expect(matchesMenuAccelerator('Meta+=', 'CommandOrControl+Plus', 'darwin')).toBe(true)
    expect(matchesMenuAccelerator('Meta+Equal', 'CommandOrControl+Plus', 'darwin')).toBe(true)
    expect(matchesMenuAccelerator('Meta+Shift+=', 'CommandOrControl+Plus', 'darwin')).toBe(true)
    expect(matchesMenuAccelerator('Control+=', 'CommandOrControl+Plus', 'linux')).toBe(false)
    expect(matchesMenuAccelerator('Control+=', 'CommandOrControl+Plus', 'win32')).toBe(false)
    expect(matchesMenuAccelerator('CmdOrCtrl+Shift+S', 'CmdOrCtrl+S', 'darwin')).toBe(false)
    expect(matchesMenuAccelerator('CmdOrCtrl+S', 'CmdOrCtrl+Shift+S', 'darwin')).toBe(false)
  })

  it('allows AltGr during menu comparison, rejects prototype property lookups, and returns false on unparseable chords', () => {
    expect(matchesMenuAccelerator('AltGr+E', 'AltGr+E', 'linux')).toBe(true)
    expect(matchesMenuAccelerator('Alt+E', 'AltGr+E', 'linux')).toBe(false)
    expect(matchesMenuAccelerator('Control+', 'CmdOrCtrl+S', 'linux')).toBe(false)
    expect(matchesMenuAccelerator('constructor', '__proto__', 'linux')).toBe(false)
    expect(matchesMenuAccelerator('Control+constructor', 'Control+toString', 'linux')).toBe(false)
  })
})

describe('findMenuAcceleratorMatch', () => {
  const menu: NativeMenu = {
    items: [
      {
        label: '&File',
        type: 'submenu',
        enabled: true,
        visible: true,
        submenu: [
          {
            label: 'Hidden Save',
            type: 'normal',
            enabled: true,
            visible: false,
            accelerator: 'CmdOrCtrl+S',
          },
          {
            label: 'Disabled Open',
            type: 'normal',
            enabled: false,
            visible: true,
            accelerator: 'CmdOrCtrl+O',
          },
          {
            label: '&Save',
            type: 'normal',
            enabled: true,
            visible: true,
            accelerator: 'CmdOrCtrl+S',
          },
        ],
      },
      {
        label: 'Hidden Submenu',
        type: 'submenu',
        enabled: true,
        visible: false,
        submenu: [
          {
            label: 'Secret',
            type: 'normal',
            enabled: true,
            visible: true,
            accelerator: 'CmdOrCtrl+K',
          },
        ],
      },
    ],
  }

  it('returns the first enabled visible item matching the accelerator and skips hidden/disabled entries', () => {
    expect(findMenuAcceleratorMatch(menu, 'ControlOrMeta+S', 'darwin')?.label).toBe('&Save')
    expect(findMenuAcceleratorMatch(menu, 'ControlOrMeta+O', 'darwin')).toBeNull()
    expect(findMenuAcceleratorMatch(menu, 'ControlOrMeta+K', 'darwin')).toBeNull()
    expect(findMenuAcceleratorMatch(null, 'ControlOrMeta+S', 'darwin')).toBeNull()
  })

  it('terminates cleanly on cyclic menu submenus', () => {
    const cyclic: {
      label: string
      type: 'submenu'
      enabled: boolean
      visible: boolean
      submenu: unknown[]
    } = {
      label: 'Loop',
      type: 'submenu',
      enabled: true,
      visible: true,
      submenu: [],
    }
    cyclic.submenu.push(cyclic)
    expect(
      findMenuAcceleratorMatch({ items: [cyclic] } as unknown as NativeMenu, 'Control+S', 'linux'),
    ).toBeNull()
  })

  it('exports macOS role tables and editing roles', () => {
    expect(EDITING_MENU_ROLES.has('selectall')).toBe(true)
    expect(MAC_NON_NATIVE_ROLES).toContain('zoomin')
    expect(MAC_RESPONDER_ROLE_METHODS['selectall']).toBe('selectAll')
    expect(MAC_LIFECYCLE_ROLES).toContain('quit')
  })
})
