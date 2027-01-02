/**
 * Unit tests for focus-aware keyboard input: `electron_keyboard_type` and `electron_key`
 * (single key or sequence) report where the keys went (`focused`), can wait for an editable
 * element to take focus (`waitForFocusMs`), and can refuse to type into nothing
 * (`requireEditable` → `NO_FOCUSED_EDITABLE`).
 */

import { describe, expect, it, vi } from 'vite-plus/test'

import { type ErrorResponse, type SuccessResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { makeKeyboardTypeTool, makeKeyTool } from '../src/tools/interaction/keyboard.js'
import { FakeSession, FakeTransport, type FakeEvaluate } from './helpers/fake-transport.js'

const deps = { loadBundle: () => 'BUNDLE' }
const BUTTON = { found: true, role: 'button', name: 'Open palette', editable: false }
const INPUT = { found: true, role: 'combobox', name: 'Search commands', editable: true }

function setup(evaluate: FakeEvaluate) {
  const sessions = new SessionManager()
  const session = new FakeSession({ id: 'sess', evaluate })
  sessions.register(new FakeTransport(), session)
  const dispatcher = new Dispatcher({ sessions, snapshots: new SnapshotStore() })
  dispatcher.registerAll([makeKeyboardTypeTool(deps), makeKeyTool(deps)])
  return { dispatcher, session }
}

/** An evaluate that answers the focus probe from `sequence`, repeating its last entry. */
function focusSequence(sequence: readonly unknown[]): { evaluate: FakeEvaluate; args: unknown[] } {
  const args: unknown[] = []
  const evaluate: FakeEvaluate = async (_target, _body, arg) => {
    args.push(arg)
    return sequence[Math.min(args.length - 1, sequence.length - 1)]
  }
  return { evaluate, args }
}

describe('focus reporting', () => {
  it('reports the focused element the keys went to', async () => {
    const { dispatcher, session } = setup(focusSequence([INPUT]).evaluate)
    const res = (await dispatcher.dispatch('electron_keyboard_type', {
      text: 'theme',
    })) as SuccessResponse & { focused: unknown; typed: number }
    expect(res).toMatchObject({
      ok: true,
      typed: 5,
      focused: { role: 'combobox', name: 'Search commands', editable: true },
    })
    expect(session.interactions.map((i) => i.method)).toEqual(['typeText'])
  })

  it('shows that keys went to a non-editable element without failing by default', async () => {
    const { dispatcher, session } = setup(focusSequence([BUTTON]).evaluate)
    const res = await dispatcher.dispatch('electron_keyboard_type', { text: 'theme' })
    expect(res).toMatchObject({ ok: true, focused: { role: 'button', editable: false } })
    expect(session.interactions).toHaveLength(1)
  })

  it('reports null when nothing has focus', async () => {
    const { dispatcher } = setup(focusSequence([{ found: false }]).evaluate)
    await expect(dispatcher.dispatch('electron_key', { key: 'Enter' })).resolves.toMatchObject({
      ok: true,
      key: 'Enter',
      focused: null,
    })
  })

  it('describes the target, not the previous focus, when a selector is given', async () => {
    const probe = focusSequence([INPUT])
    const { dispatcher } = setup(probe.evaluate)
    await dispatcher.dispatch('electron_key', {
      selector: '#search',
      keys: ['ArrowDown', 'Enter'],
    })
    expect(probe.args[0]).toEqual({ selector: '#search' })
  })

  it('still types when the focus read fails and no focus option was asked for', async () => {
    const { dispatcher, session } = setup(async () => {
      throw new Error('probe failed')
    })
    const res = await dispatcher.dispatch('electron_keyboard_type', { text: 'x' })
    expect(res).toMatchObject({ ok: true, focused: null })
    expect(session.interactions.map((i) => i.method)).toEqual(['typeText'])
  })
})

describe('waitForFocusMs', () => {
  it('waits until an editable element takes focus, then types', async () => {
    vi.useFakeTimers()
    try {
      const probe = focusSequence([BUTTON, BUTTON, INPUT])
      const { dispatcher, session } = setup(probe.evaluate)
      const pending = dispatcher.dispatch('electron_keyboard_type', {
        text: 'theme',
        waitForFocusMs: 500,
      })
      await vi.advanceTimersByTimeAsync(100)
      const res = await pending
      expect(res).toMatchObject({ ok: true, focused: { editable: true } })
      expect(probe.args).toHaveLength(3)
      expect(session.interactions.map((i) => i.method)).toEqual(['typeText'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('types after the wait expires and reports where the keys went', async () => {
    vi.useFakeTimers()
    try {
      const { dispatcher, session } = setup(focusSequence([BUTTON]).evaluate)
      const pending = dispatcher.dispatch('electron_keyboard_type', {
        text: 'x',
        waitForFocusMs: 100,
      })
      await vi.advanceTimersByTimeAsync(200)
      await expect(pending).resolves.toMatchObject({ ok: true, focused: { editable: false } })
      expect(session.interactions).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops waiting and sends no keys once the request is cancelled', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const { dispatcher, session } = setup(focusSequence([BUTTON]).evaluate)
      const pending = dispatcher.dispatch(
        'electron_keyboard_type',
        { text: 'x', waitForFocusMs: 5000 },
        { signal: controller.signal },
      )
      await vi.advanceTimersByTimeAsync(50)
      controller.abort()
      await expect(pending).resolves.toMatchObject({ code: 'OPERATION_CANCELLED' })
      expect(vi.getTimerCount()).toBe(0)
      expect(session.interactions).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not wait when a target is given', async () => {
    const probe = focusSequence([BUTTON])
    const { dispatcher } = setup(probe.evaluate)
    await dispatcher.dispatch('electron_key', {
      selector: '#go',
      key: 'Enter',
      waitForFocusMs: 5000,
    })
    expect(probe.args).toHaveLength(1)
  })
})

describe('requireEditable', () => {
  it('fails with NO_FOCUSED_EDITABLE and sends no keys when focus is not editable', async () => {
    const { dispatcher, session } = setup(focusSequence([BUTTON]).evaluate)
    const res = (await dispatcher.dispatch('electron_keyboard_type', {
      text: 'theme',
      requireEditable: true,
    })) as ErrorResponse
    expect(res).toMatchObject({
      ok: false,
      code: 'NO_FOCUSED_EDITABLE',
      retryable: true,
      details: { focused: { role: 'button', editable: false } },
    })
    expect(res.error).toContain('Open palette')
    expect(session.interactions).toEqual([])
  })

  it('fails when nothing has focus', async () => {
    const { dispatcher } = setup(focusSequence([{ found: false }]).evaluate)
    await expect(
      dispatcher.dispatch('electron_key', { keys: ['a'], requireEditable: true }),
    ).resolves.toMatchObject({ code: 'NO_FOCUSED_EDITABLE', details: { focused: null } })
  })

  it('leaves a missing target to the transport miss instead', async () => {
    const { dispatcher, session } = setup(focusSequence([{ found: false }]).evaluate)
    await dispatcher.dispatch('electron_key', {
      selector: '#gone',
      key: 'Enter',
      requireEditable: true,
    })
    expect(session.interactions.map((i) => i.method)).toEqual(['press'])
  })

  it('does not type when the focus read fails', async () => {
    const { dispatcher, session } = setup(async () => {
      throw new Error('probe failed')
    })
    const res = await dispatcher.dispatch('electron_keyboard_type', {
      text: 'x',
      requireEditable: true,
    })
    expect(res).toMatchObject({ ok: false })
    expect(session.interactions).toEqual([])
  })

  it('names a long focused element briefly in the error message', async () => {
    const long = { ...BUTTON, name: 'x'.repeat(500) }
    const { dispatcher } = setup(focusSequence([long]).evaluate)
    const res = (await dispatcher.dispatch('electron_keyboard_type', {
      text: 'x',
      requireEditable: true,
    })) as ErrorResponse
    expect(res.code).toBe('NO_FOCUSED_EDITABLE')
    expect(res.error.length).toBeLessThan(150)
  })

  it('passes when the keys go to an editable element', async () => {
    const { dispatcher } = setup(focusSequence([INPUT]).evaluate)
    await expect(
      dispatcher.dispatch('electron_keyboard_type', { text: 'x', requireEditable: true }),
    ).resolves.toMatchObject({ ok: true })
  })
})

describe('electron_key window target and menu-accelerator hints', () => {
  function setupKeyTool(
    opts: {
      evaluate?: FakeEvaluate
      platform?: NodeJS.Platform
      canAccessNativeUI?: boolean
    } = {},
  ) {
    const sessions = new SessionManager()
    const session = new FakeSession({
      id: 'sess',
      evaluate: opts.evaluate ?? focusSequence([BUTTON]).evaluate,
    })
    const transport = new FakeTransport({
      capabilities: {
        canLaunch: true,
        canAttach: false,
        canInject: false,
        canIntercept: true,
        canControlClock: true,
        canAccessStorage: true,
        canAccessNativeUI: opts.canAccessNativeUI ?? true,
        supportsMainEval: true,
        supportsRendererEval: true,
        supportsInteraction: true,
        supportsSurfaceTargeting: true,
        supportsPinnedEvaluate: true,
      },
    })
    sessions.register(transport, session)
    const dispatcher = new Dispatcher({ sessions, snapshots: new SnapshotStore() })
    dispatcher.registerAll([
      makeKeyTool({ ...deps, ...(opts.platform !== undefined ? { platform: opts.platform } : {}) }),
    ])
    return { dispatcher, session }
  }

  it('dispatches target="window" and returns menu_item when matched', async () => {
    const { dispatcher, session } = setupKeyTool({ platform: 'darwin' })
    const pressSpy = vi.spyOn(session, 'press').mockResolvedValue({
      menuItem: { label: 'Save', accelerator: 'CmdOrCtrl+S' },
    })

    const res = await dispatcher.dispatch('electron_key', {
      key: 'CmdOrCtrl+S',
      target: 'window',
    })
    expect(res).toMatchObject({
      ok: true,
      key: 'CmdOrCtrl+S',
      target: 'window',
      menu_item: { label: 'Save', accelerator: 'CmdOrCtrl+S' },
    })
    expect(res).not.toHaveProperty('note')
    expect(pressSpy).toHaveBeenCalledWith('CmdOrCtrl+S', { target: 'window' })
  })

  it('reports menu_item null and an actionable note when no menu accelerator matched in window mode', async () => {
    const { dispatcher, session } = setupKeyTool({ platform: 'linux' })
    vi.spyOn(session, 'press').mockResolvedValue({ menuItem: null })

    const res = (await dispatcher.dispatch('electron_key', {
      key: 'CmdOrCtrl+J',
      target: 'window',
    })) as SuccessResponse & { menu_item: unknown; note?: string }
    expect(res).toMatchObject({
      ok: true,
      key: 'CmdOrCtrl+J',
      target: 'window',
      menu_item: null,
    })
    expect(res.note).toMatch(/no enabled application menu accelerator/i)
  })

  it('returns menu_items array for keys sequences in window mode', async () => {
    const { dispatcher, session } = setupKeyTool({ platform: 'darwin' })
    vi.spyOn(session, 'press')
      .mockResolvedValueOnce({ menuItem: { label: 'Save', accelerator: 'CmdOrCtrl+S' } })
      .mockResolvedValueOnce({ menuItem: null })

    const res = await dispatcher.dispatch('electron_key', {
      keys: ['CmdOrCtrl+S', 'Escape'],
      target: 'window',
    })
    expect(res).toMatchObject({
      ok: true,
      keys: ['CmdOrCtrl+S', 'Escape'],
      target: 'window',
      menu_items: [{ label: 'Save', accelerator: 'CmdOrCtrl+S' }, null],
    })
  })

  it('rejects incompatible page-only options combined with target="window"', async () => {
    const { dispatcher } = setupKeyTool()
    for (const extra of [
      { ref: 1 },
      { selector: '#btn' },
      { force: true },
      { waitForFocusMs: 100 },
      { requireEditable: true },
    ]) {
      await expect(
        dispatcher.dispatch('electron_key', {
          key: 'CmdOrCtrl+S',
          target: 'window',
          ...extra,
        }),
      ).resolves.toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    }
  })

  it('rejects target="window" with TRANSPORT_UNSUPPORTED without DOM diagnosis when canAccessNativeUI is false', async () => {
    const evaluate = vi.fn(async () => ({ found: false }))
    const { dispatcher } = setupKeyTool({ evaluate, canAccessNativeUI: false })
    const res = (await dispatcher.dispatch('electron_key', {
      key: 'CmdOrCtrl+S',
      target: 'window',
    })) as ErrorResponse
    expect(res).toMatchObject({ ok: false, code: 'TRANSPORT_UNSUPPORTED' })
    expect(res.details).not.toHaveProperty('similar_refs')
    expect(evaluate).not.toHaveBeenCalled()
  })

  it('attaches a page-mode hint note when a shortcut matches an application menu item', async () => {
    const { dispatcher, session } = setupKeyTool({ platform: 'darwin' })
    session.applicationMenu = {
      items: [
        {
          label: '&File',
          type: 'submenu',
          enabled: true,
          visible: true,
          submenu: [
            {
              label: '&Save',
              type: 'normal',
              enabled: true,
              visible: true,
              accelerator: 'CmdOrCtrl+S',
            },
            {
              label: 'Zoom In',
              role: 'zoomin',
              type: 'normal',
              enabled: true,
              visible: true,
              accelerator: 'CommandOrControl+Plus',
            },
          ],
        },
      ],
    }

    const saveRes = (await dispatcher.dispatch('electron_key', {
      key: 'ControlOrMeta+S',
    })) as SuccessResponse & { note?: string }
    expect(saveRes.ok).toBe(true)
    expect(saveRes.note).toContain('Save')
    expect(saveRes.note).toContain('target: "window"')

    const zoomRes = (await dispatcher.dispatch('electron_key', {
      keys: ['ArrowDown', 'ControlOrMeta++'],
    })) as SuccessResponse & { note?: string }
    expect(zoomRes.ok).toBe(true)
    expect(zoomRes.note).toContain('Zoom In')
  })

  it('suppresses the page-mode hint for editing roles when focus is editable', async () => {
    const { dispatcher, session } = setupKeyTool({
      evaluate: focusSequence([INPUT]).evaluate,
      platform: 'linux',
    })
    session.applicationMenu = {
      items: [
        {
          label: 'Edit',
          type: 'submenu',
          enabled: true,
          visible: true,
          submenu: [
            {
              label: 'Copy',
              role: 'copy',
              type: 'normal',
              enabled: true,
              visible: true,
              accelerator: 'CmdOrCtrl+C',
            },
          ],
        },
      ],
    }
    const res = (await dispatcher.dispatch('electron_key', {
      key: 'Control+C',
    })) as SuccessResponse & { note?: string }
    expect(res.ok).toBe(true)
    expect(res.note).toBeUndefined()
  })

  it('skips getApplicationMenu for plain typing keys in page mode', async () => {
    const { dispatcher, session } = setupKeyTool({ platform: 'darwin' })
    const menuSpy = vi.spyOn(session, 'getApplicationMenu')
    await dispatcher.dispatch('electron_key', { key: 'Enter' })
    await dispatcher.dispatch('electron_key', { keys: ['a', 'Shift+A'] })
    expect(menuSpy).not.toHaveBeenCalled()
  })

  it('completes promptly when getApplicationMenu hangs in page mode', async () => {
    vi.useFakeTimers()
    try {
      const { dispatcher, session } = setupKeyTool({ platform: 'darwin' })
      vi.spyOn(session, 'getApplicationMenu').mockReturnValue(new Promise(() => {}))
      const pending = dispatcher.dispatch('electron_key', { key: 'Meta+S' })
      await vi.advanceTimersByTimeAsync(300)
      const res = (await pending) as SuccessResponse & { note?: string }
      expect(res.ok).toBe(true)
      expect(res.note).toBeUndefined()
      expect(session.interactions.map((i) => i.method)).toEqual(['press'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('suppresses page-mode target="window" hint when the matched accelerator uses AltGr', async () => {
    const { dispatcher, session } = setupKeyTool({ platform: 'linux' })
    session.applicationMenu = {
      items: [
        {
          label: 'Insert',
          type: 'submenu',
          enabled: true,
          visible: true,
          submenu: [
            {
              label: 'Euro',
              type: 'normal',
              enabled: true,
              visible: true,
              accelerator: 'AltGr+E',
            },
          ],
        },
      ],
    }
    const res = (await dispatcher.dispatch('electron_key', {
      key: 'AltGr+E',
    })) as SuccessResponse & { note?: string }
    expect(res.ok).toBe(true)
    expect(res.note).toBeUndefined()
  })

  it('forwards clamped timeoutMs to session.press in window mode', async () => {
    const { dispatcher, session } = setupKeyTool({ platform: 'linux' })
    const pressSpy = vi.spyOn(session, 'press').mockResolvedValue({ menuItem: null })
    await dispatcher.dispatch('electron_key', {
      key: 'CmdOrCtrl+S',
      target: 'window',
      timeoutMs: 1200,
    })
    expect(pressSpy).toHaveBeenCalledWith('CmdOrCtrl+S', { target: 'window', timeoutMs: 1200 })
  })

  it('pre-validates all chords in keys before dispatching key 1 in window mode', async () => {
    const { dispatcher, session } = setupKeyTool({ platform: 'linux' })
    const pressSpy = vi.spyOn(session, 'press').mockResolvedValue({ menuItem: null })
    const res = (await dispatcher.dispatch('electron_key', {
      keys: ['CmdOrCtrl+S', 'AltGr+E'],
      target: 'window',
    })) as ErrorResponse
    expect(res).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(pressSpy).not.toHaveBeenCalled()
  })

  it('classifies non-StagewrightError window failures cleanly without multi-line stacks or DOM similar_refs', async () => {
    const evaluate = vi.fn(async () => ({ found: false }))
    const { dispatcher, session } = setupKeyTool({ evaluate, platform: 'darwin' })
    vi.spyOn(session, 'press').mockRejectedValue(
      new Error('menu item handler threw: boom\n    at secret/internal.js:12:3'),
    )
    const res = (await dispatcher.dispatch('electron_key', {
      key: 'CmdOrCtrl+S',
      target: 'window',
    })) as ErrorResponse
    expect(res).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(res.error).toBe('menu item handler threw: boom')
    expect(res.error).not.toContain('secret/internal.js')
    expect(res.details).toBeUndefined()
    expect(res).not.toHaveProperty('similar_refs')
    expect(evaluate).not.toHaveBeenCalled()
  })
})
