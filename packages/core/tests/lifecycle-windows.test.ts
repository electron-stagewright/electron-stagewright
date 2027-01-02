/**
 * Unit tests for the session-operating lifecycle tools: windows_list,
 * switch_window, detach, and stop (graceful and forced).
 */

import { describe, expect, it } from 'vite-plus/test'

import { type ErrorResponse } from '../src/errors/envelope.js'
import { StagewrightError } from '../src/errors/registry.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import type { Snapshot } from '../src/snapshot/index.js'
import {
  detachTool,
  stopTool,
  switchWindowTool,
  windowsListTool,
} from '../src/tools/lifecycle/index.js'
import type {
  StopOptions,
  StopResult,
  TransportSession,
  WindowDescriptor,
} from '../src/transports/index.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

const WIN0: WindowDescriptor = { id: 'w0', index: 0, title: 'Main', visible: true, focused: true }
const WIN1: WindowDescriptor = { id: 'w1', index: 1, title: 'Prefs', visible: true, focused: false }
const DUMMY_SNAPSHOT: Snapshot = {
  schemaVersion: 1,
  entries: [],
  meta: {
    viewport: { width: 800, height: 600 },
    url: 'http://localhost/',
    title: 'Test',
    navigation_started_at_ms: 1,
    diff_baseline: 'full',
    renderer_reloaded_since_last_snapshot: false,
  },
}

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

  it('rejects all: true combined with sessionId or force + timeoutMs without modifying sessions', async () => {
    const { sessions, dispatcher } = setup()
    const withSession = (await dispatcher.dispatch('electron_stop', {
      all: true,
      sessionId: 'sess',
    })) as ErrorResponse
    expect(withSession.code).toBe('BAD_ARGUMENT')
    const withForceTimeout = (await dispatcher.dispatch('electron_stop', {
      all: true,
      force: true,
      timeoutMs: 500,
    })) as ErrorResponse
    expect(withForceTimeout.code).toBe('BAD_ARGUMENT')
    expect(sessions.size).toBe(1)
  })

  it('stops 0 sessions idempotently and stops 2+ sessions with all: true', async () => {
    const sessions = new SessionManager()
    const snapshots = new SnapshotStore()
    const dispatcher = new Dispatcher({ sessions, snapshots })
    dispatcher.registerAll([stopTool, detachTool])

    const empty = await dispatcher.dispatch('electron_stop', { all: true })
    expect(empty).toMatchObject({
      ok: true,
      all: true,
      stopped: true,
      forced: false,
      escalated: false,
      sessions: [],
    })

    const transport = new FakeTransport()
    const s1 = new FakeSession({ id: 's1' })
    const s2 = new FakeSession({ id: 's2' })
    sessions.register(transport, s1)
    sessions.register(transport, s2)
    snapshots.set('s1', DUMMY_SNAPSHOT)
    snapshots.set('s2', DUMMY_SNAPSHOT)

    const res = await dispatcher.dispatch('electron_stop', { all: true })
    expect(res).toMatchObject({
      ok: true,
      all: true,
      stopped: true,
      forced: false,
      escalated: false,
      sessions: [
        { session_id: 's1', escalated: false },
        { session_id: 's2', escalated: false },
      ],
    })
    expect(sessions.size).toBe(0)
    expect(snapshots.get('s1')).toBeUndefined()
    expect(snapshots.get('s2')).toBeUndefined()
  })

  it('treats all: false identically to omitting all', async () => {
    const sessions = new SessionManager()
    const transport = new FakeTransport()
    sessions.register(transport, new FakeSession({ id: 's1' }))
    sessions.register(transport, new FakeSession({ id: 's2' }))
    const dispatcher = new Dispatcher({ sessions })
    dispatcher.registerAll([stopTool, detachTool])

    const stopRes = (await dispatcher.dispatch('electron_stop', { all: false })) as ErrorResponse
    expect(stopRes.code).toBe('BAD_ARGUMENT')
    const detachRes = (await dispatcher.dispatch('electron_detach', {
      all: false,
    })) as ErrorResponse
    expect(detachRes.code).toBe('BAD_ARGUMENT')
    expect(sessions.size).toBe(2)
  })

  it('reports partial stop failure, clears stopped snapshot, and documents untracked removal', async () => {
    class PartialFailTransport extends FakeTransport {
      override async stop(session: TransportSession, opts?: StopOptions): Promise<StopResult> {
        if (session.id === 's2') {
          throw new Error('kill failed')
        }
        return super.stop(session, opts)
      }
    }

    const sessions = new SessionManager()
    const snapshots = new SnapshotStore()
    const transport = new PartialFailTransport()
    sessions.register(transport, new FakeSession({ id: 's1' }))
    sessions.register(transport, new FakeSession({ id: 's2' }))
    snapshots.set('s1', DUMMY_SNAPSHOT)
    snapshots.set('s2', DUMMY_SNAPSHOT)

    const dispatcher = new Dispatcher({ sessions, snapshots })
    dispatcher.register(stopTool)

    const res = (await dispatcher.dispatch('electron_stop', { all: true })) as ErrorResponse
    expect(res.ok).toBe(false)
    expect(res.code).toBe('INTERNAL_ERROR')
    expect(res.error).toMatch(/removed from the registry|not retryable/i)
    expect(res.details).toMatchObject({
      all: true,
      stopped: [{ session_id: 's1', escalated: false }],
      failed: [{ session_id: 's2', code: 'INTERNAL_ERROR', error: 'kill failed' }],
      remaining_sessions: [],
    })
    expect(snapshots.get('s1')).toBeUndefined()
    expect(snapshots.get('s2')).toBeUndefined()
    expect(sessions.size).toBe(0)

    const retry = await dispatcher.dispatch('electron_stop', { all: true })
    expect(retry).toMatchObject({ ok: true, all: true, sessions: [] })
  })

  it('deduplicates against in-flight stop when onSessionEnding blocks and propagates rejection', async () => {
    class FailingStopTransport extends FakeTransport {
      override async stop(session: TransportSession, opts?: StopOptions): Promise<StopResult> {
        if (session.id === 's1') throw new Error('stop rejected')
        return super.stop(session, opts)
      }
    }

    const sessions = new SessionManager()
    const transport = new FailingStopTransport()
    sessions.register(transport, new FakeSession({ id: 's1' }))
    let releaseHook!: () => void
    sessions.onSessionEnding(
      () =>
        new Promise<void>((resolve) => {
          releaseHook = resolve
        }),
    )
    const dispatcher = new Dispatcher({ sessions })
    dispatcher.register(stopTool)

    const firstStop = sessions.remove('s1').catch((err: unknown) => err)
    await Promise.resolve()
    const allStopPromise = dispatcher.dispatch('electron_stop', { all: true })
    await Promise.resolve()

    releaseHook()
    await firstStop
    const res = (await allStopPromise) as ErrorResponse
    expect(res.ok).toBe(false)
    expect(res.code).toBe('INTERNAL_ERROR')
    expect(res.details).toMatchObject({
      all: true,
      stopped: [],
      failed: [{ session_id: 's1', code: 'INTERNAL_ERROR', error: 'stop rejected' }],
      remaining_sessions: [],
    })
  })

  it('times out joining a hung in-flight stop with OPERATION_TIMEOUT and lists remaining_sessions', async () => {
    const sessions = new SessionManager()
    let releaseStop!: () => void
    class HungTransport extends FakeTransport {
      override async stop(): Promise<StopResult> {
        await new Promise<void>((resolve) => {
          releaseStop = resolve
        })
        return { escalated: false }
      }
    }
    const transport = new HungTransport()
    sessions.register(transport, new FakeSession({ id: 'hung' }))
    const dispatcher = new Dispatcher({ sessions })
    dispatcher.register(stopTool)

    const firstStop = sessions.remove('hung')
    await Promise.resolve()
    const res = (await dispatcher.dispatch('electron_stop', {
      all: true,
      timeoutMs: 30,
    })) as ErrorResponse
    expect(res.ok).toBe(false)
    expect(res.code).toBe('OPERATION_TIMEOUT')
    expect(res.details).toMatchObject({
      all: true,
      stopped: [],
      failed: [expect.objectContaining({ session_id: 'hung', code: 'OPERATION_TIMEOUT' })],
      remaining_sessions: ['hung'],
    })

    releaseStop()
    await firstStop
  })

  it('handles mismatched in-flight detach when electron_stop(all: true) joins it', async () => {
    const sessions = new SessionManager()
    const transport = new FakeTransport()

    let finishDetachOk!: () => void
    const sOk = new FakeSession({ id: 'detach-ok', ownsProcess: false })
    sOk.detach = () =>
      new Promise<void>((resolve) => {
        finishDetachOk = resolve
      })

    let failDetach!: (err: Error) => void
    const sFail = new FakeSession({ id: 'detach-fail', ownsProcess: true })
    sFail.detach = () =>
      new Promise<void>((_resolve, reject) => {
        failDetach = reject
      })

    sessions.register(transport, sOk)
    sessions.register(transport, sFail)
    const dispatcher = new Dispatcher({ sessions })
    dispatcher.register(stopTool)

    const pOk = sessions.detach('detach-ok')
    const pFail = sessions.detach('detach-fail').catch((err: unknown) => err)
    await Promise.resolve()

    const stopAll = dispatcher.dispatch('electron_stop', { all: true })
    await Promise.resolve()
    finishDetachOk()
    failDetach(new Error('detach boom'))
    await pOk
    await pFail

    const res = await stopAll
    expect(res).toMatchObject({
      ok: true,
      all: true,
      stopped: true,
      sessions: expect.arrayContaining([
        { session_id: 'detach-ok', escalated: false, ended_by: 'detach' },
        { session_id: 'detach-fail', escalated: false },
      ]),
    })
    expect(sessions.size).toBe(0)
    expect(transport.stopCount).toBe(1)
  })

  it('propagates stop rejection to both concurrent electron_stop(all: true) callers after failed detach', async () => {
    let failDetach!: (err: Error) => void
    class ExplodingStopTransport extends FakeTransport {
      override async stop(): Promise<StopResult> {
        throw new Error('stop exploded')
      }
    }
    const sessions = new SessionManager()
    const transport = new ExplodingStopTransport()
    const s1 = new FakeSession({ id: 's1', ownsProcess: true })
    s1.detach = () =>
      new Promise<void>((_resolve, reject) => {
        failDetach = reject
      })
    sessions.register(transport, s1)
    const dispatcher = new Dispatcher({ sessions })
    dispatcher.register(stopTool)

    const detachPromise = sessions.detach('s1').catch((err: unknown) => err)
    await Promise.resolve()

    const callA = dispatcher.dispatch('electron_stop', { all: true })
    const callB = dispatcher.dispatch('electron_stop', { all: true })
    await Promise.resolve()

    failDetach(new Error('detach failed'))
    await detachPromise

    const [resA, resB] = (await Promise.all([callA, callB])) as [ErrorResponse, ErrorResponse]
    expect(resA.ok).toBe(false)
    expect(resB.ok).toBe(false)
    expect(resA.details).toMatchObject({
      failed: [{ session_id: 's1', code: 'INTERNAL_ERROR', error: 'stop exploded' }],
    })
    expect(resB.details).toMatchObject({
      failed: [{ session_id: 's1', code: 'INTERNAL_ERROR', error: 'stop exploded' }],
    })
  })

  it('waits for async onSessionEnd and reports stop failure when electron_stop(all: true) overlaps cleanup', async () => {
    let releaseEndHook!: () => void
    class FailingStopTransport extends FakeTransport {
      override async stop(): Promise<StopResult> {
        throw new Error('stop failed')
      }
    }
    const sessions = new SessionManager()
    sessions.onSessionEnd(
      () =>
        new Promise<void>((resolve) => {
          releaseEndHook = resolve
        }),
    )
    sessions.register(new FailingStopTransport(), new FakeSession({ id: 's1' }))
    const dispatcher = new Dispatcher({ sessions })
    dispatcher.register(stopTool)

    const firstStop = sessions.remove('s1').catch((err: unknown) => err)
    await Promise.resolve()
    await Promise.resolve()

    let settled = false
    const allStopPromise = dispatcher.dispatch('electron_stop', { all: true }).then((res) => {
      settled = true
      return res
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    releaseEndHook()
    await firstStop
    const res = (await allStopPromise) as ErrorResponse
    expect(res.ok).toBe(false)
    expect(res.details).toMatchObject({
      failed: [{ session_id: 's1', code: 'INTERNAL_ERROR', error: 'stop failed' }],
    })
  })
})

describe('electron_detach all: true', () => {
  it('rejects all: true with sessionId and succeeds idempotently with 0 sessions', async () => {
    const { sessions, dispatcher } = setup()
    const bad = (await dispatcher.dispatch('electron_detach', {
      all: true,
      sessionId: 'sess',
    })) as ErrorResponse
    expect(bad.code).toBe('BAD_ARGUMENT')
    expect(sessions.size).toBe(1)

    const emptySessions = new SessionManager()
    const emptyDispatcher = new Dispatcher({ sessions: emptySessions })
    emptyDispatcher.register(detachTool)
    const empty = await emptyDispatcher.dispatch('electron_detach', { all: true })
    expect(empty).toMatchObject({ ok: true, all: true, detached: true, sessions: [] })
  })

  it('detaches attached sessions while keeping launch-owned sessions registered with TRANSPORT_UNSUPPORTED', async () => {
    const sessions = new SessionManager()
    const snapshots = new SnapshotStore()
    const attached = new FakeSession({ id: 'cdp-1', transport: 'cdp', ownsProcess: false })
    const owned = new FakeSession({
      id: 'pw-1',
      ownsProcess: true,
      detachError: new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        'Launch-owned session cannot detach.',
      ),
    })
    const transport = new FakeTransport()
    sessions.register(transport, attached)
    sessions.register(transport, owned)
    snapshots.set('cdp-1', DUMMY_SNAPSHOT)
    snapshots.set('pw-1', DUMMY_SNAPSHOT)

    const dispatcher = new Dispatcher({ sessions, snapshots })
    dispatcher.register(detachTool)

    const res = (await dispatcher.dispatch('electron_detach', { all: true })) as ErrorResponse
    expect(res.ok).toBe(false)
    expect(res.code).toBe('TRANSPORT_UNSUPPORTED')
    expect(res.next_actions).toEqual(['electron_stop({ all: true })'])
    expect(res.details).toMatchObject({
      all: true,
      detached: [{ session_id: 'cdp-1', detached: true }],
      failed: [expect.objectContaining({ session_id: 'pw-1', code: 'TRANSPORT_UNSUPPORTED' })],
      remaining_sessions: ['pw-1'],
    })
    expect(snapshots.get('cdp-1')).toBeUndefined()
    expect(snapshots.get('pw-1')).toBeDefined()
    expect(sessions.has('cdp-1')).toBe(false)
    expect(sessions.has('pw-1')).toBe(true)
  })

  it('reports ended_by when electron_detach(all: true) joins an in-flight stop', async () => {
    const sessions = new SessionManager()
    let finishStop!: () => void
    class DelayedStopTransport extends FakeTransport {
      override async stop(): Promise<StopResult> {
        await new Promise<void>((resolve) => {
          finishStop = resolve
        })
        return { escalated: false }
      }
    }
    const transport = new DelayedStopTransport()
    sessions.register(transport, new FakeSession({ id: 'stopping-1' }))
    const dispatcher = new Dispatcher({ sessions })
    dispatcher.register(detachTool)

    const stopPromise = sessions.remove('stopping-1')
    await Promise.resolve()
    const detachAll = dispatcher.dispatch('electron_detach', { all: true })
    await Promise.resolve()
    finishStop()
    await stopPromise

    const res = await detachAll
    expect(res).toMatchObject({
      ok: true,
      all: true,
      detached: true,
      sessions: [{ session_id: 'stopping-1', detached: false, ended_by: 'stop' }],
    })
  })
})
