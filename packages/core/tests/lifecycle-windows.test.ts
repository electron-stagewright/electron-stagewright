/**
 * Unit tests for the session-operating lifecycle tools: windows_list,
 * switch_window, detach, and stop (graceful and forced).
 */

import { describe, expect, it } from 'vite-plus/test'

import { type ErrorResponse } from '../src/errors/envelope.js'
import { StagewrightError } from '../src/errors/registry.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import {
  detachTool,
  stopTool,
  switchWindowTool,
  windowsListTool,
} from '../src/tools/lifecycle/index.js'
import type { WindowDescriptor } from '../src/transports/index.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

const WIN0: WindowDescriptor = { id: 'w0', index: 0, title: 'Main', visible: true, focused: true }
const WIN1: WindowDescriptor = { id: 'w1', index: 1, title: 'Prefs', visible: true, focused: false }

function setup(windows: readonly WindowDescriptor[] = [WIN0, WIN1]) {
  const sessions = new SessionManager()
  const transport = new FakeTransport()
  const session = new FakeSession({ id: 'sess', windows })
  sessions.register(transport, session)
  const dispatcher = new Dispatcher({ sessions })
  dispatcher.registerAll([windowsListTool, switchWindowTool, detachTool, stopTool])
  return { sessions, transport, session, dispatcher }
}

describe('electron_windows_list', () => {
  it('returns the window list with a count', async () => {
    const { dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_windows_list', {})
    expect(res).toMatchObject({
      ok: true,
      session_id: 'sess',
      windows: [WIN0, WIN1],
      active_window_id: 'w0',
      count: 2,
    })
    expect(JSON.parse(JSON.stringify(res))).toEqual(res)
  })
})

describe('electron_switch_window', () => {
  it('selects the requested active window for following implicit operations', async () => {
    const { dispatcher, session } = setup()
    const res = await dispatcher.dispatch('electron_switch_window', { windowIndex: 0 })
    expect(res).toMatchObject({ ok: true, active: WIN0, active_window_id: 'w0' })
    expect(session.activateWindowCalls).toEqual([{ kind: 'id', id: 'w0' }])
  })

  it('switches from the default window to a non-default target', async () => {
    const { dispatcher, session } = setup()
    const res = await dispatcher.dispatch('electron_switch_window', { windowId: 'w1' })
    expect(res).toMatchObject({
      ok: true,
      active: { id: 'w1', focused: true },
      active_window_id: 'w1',
    })
    expect(session.activateWindowCalls).toEqual([{ kind: 'id', id: 'w1' }])
  })

  it('applies windowId before windowTitle and windowIndex', async () => {
    const { dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_switch_window', {
      windowId: 'w0',
      windowTitle: 'Prefs',
      windowIndex: 1,
    })
    expect(res).toMatchObject({ ok: true, active: WIN0 })
  })

  it('uses the currently active window when no selector is supplied', async () => {
    const { dispatcher, session } = setup([
      { ...WIN0, focused: false },
      { ...WIN1, focused: true },
    ])
    const res = await dispatcher.dispatch('electron_switch_window', {})

    expect(res).toMatchObject({ ok: true, active_window_id: 'w1' })
    expect(session.activateWindowCalls).toEqual([{ kind: 'id', id: 'w1' }])
  })

  it.each([
    { windowId: 'nope', windowTitle: 'Prefs' },
    { windowTitle: 'nope', windowIndex: 1 },
  ])('returns REF_NOT_FOUND for %j instead of falling through', async (selector) => {
    const { dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_switch_window', selector)
    expect((res as ErrorResponse).code).toBe('REF_NOT_FOUND')
  })

  it('rejects legacy targetId/index keys with BAD_ARGUMENT instead of silently falling through', async () => {
    const { dispatcher, session } = setup()
    const byTargetId = (await dispatcher.dispatch('electron_switch_window', {
      targetId: 'w1',
    })) as ErrorResponse
    expect(byTargetId.code).toBe('BAD_ARGUMENT')
    const byIndex = (await dispatcher.dispatch('electron_switch_window', {
      index: 1,
    })) as ErrorResponse
    expect(byIndex.code).toBe('BAD_ARGUMENT')
    expect(session.activateWindowCalls).toEqual([])
  })
})

describe('electron_detach', () => {
  it('releases the session without stopping the app', async () => {
    const { dispatcher, sessions, session, transport } = setup()
    const res = await dispatcher.dispatch('electron_detach', {})
    expect(res).toMatchObject({ ok: true, detached: true, session_id: 'sess' })
    expect(session.detachCount).toBe(1)
    expect(transport.stopCount).toBe(0)
    expect(sessions.size).toBe(0)
  })

  it('keeps a launch-owned session registered when its transport refuses detach', async () => {
    const sessions = new SessionManager()
    const session = new FakeSession({
      id: 'owned',
      detachError: new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        'Launch-owned session cannot detach.',
      ),
    })
    const transport = new FakeTransport({ session })
    sessions.register(transport, session)
    const dispatcher = new Dispatcher({ sessions })
    dispatcher.register(detachTool)

    const res = await dispatcher.dispatch('electron_detach', { sessionId: 'owned' })
    expect((res as ErrorResponse).code).toBe('TRANSPORT_UNSUPPORTED')
    expect(sessions.has('owned')).toBe(true)
  })
})

describe('electron_stop', () => {
  it('stop gracefully removes the session', async () => {
    const { sessions, transport, session, dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_stop', {})
    expect(res).toMatchObject({ ok: true, stopped: true, forced: false })
    expect(transport.stopCount).toBe(1)
    expect(session.disposeCount).toBe(1)
    expect(sessions.size).toBe(0)
  })

  it('stop with force: true removes the session via forceKill', async () => {
    const { sessions, transport, dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_stop', { force: true })
    expect(res).toMatchObject({ ok: true, stopped: true, forced: true })
    expect(transport.forceKillCount).toBe(1)
    expect(sessions.size).toBe(0)
  })

  it('rejects force: true combined with timeoutMs', async () => {
    const { sessions, dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_stop', { force: true, timeoutMs: 5000 })
    expect((res as ErrorResponse).code).toBe('BAD_ARGUMENT')
    expect(sessions.size).toBe(1)
  })

  it('stop on a fresh manager returns NOT_RUNNING', async () => {
    const sessions = new SessionManager()
    const dispatcher = new Dispatcher({ sessions })
    dispatcher.register(stopTool)
    const res = await dispatcher.dispatch('electron_stop', {})
    expect((res as ErrorResponse).code).toBe('NOT_RUNNING')
  })
})
