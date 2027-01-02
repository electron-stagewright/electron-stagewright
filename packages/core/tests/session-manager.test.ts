/**
 * Unit tests for {@link SessionManager}: identity, resolution rules, idempotent
 * teardown, and the empty-id guard.
 */

import { describe, expect, it, vi } from 'vite-plus/test'

import { StagewrightError } from '../src/errors/registry.js'
import type { Logger } from '../src/server/logger.js'
import {
  DEFAULT_SESSION_ENDING_TIMEOUT_MS,
  SessionManager,
  type SessionEndingEvent,
} from '../src/server/session-manager.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

function setup() {
  const manager = new SessionManager()
  const transport = new FakeTransport()
  return { manager, transport }
}

describe('SessionManager registration and lookup', () => {
  it('keys a registered session by the transport-assigned id', () => {
    const { manager, transport } = setup()
    const session = new FakeSession({ id: 'sess-1' })
    const managed = manager.register(transport, session)
    expect(managed.id).toBe('sess-1')
    expect(manager.has('sess-1')).toBe(true)
    expect(manager.get('sess-1')?.session).toBe(session)
    expect(manager.size).toBe(1)
    expect(manager.list()).toHaveLength(1)
  })

  it('throws INTERNAL_ERROR when a transport returns an empty session id', () => {
    const { manager, transport } = setup()
    const session = new FakeSession({ id: '' })
    expect(() => manager.register(transport, session)).toThrowError(StagewrightError)
    try {
      manager.register(transport, new FakeSession({ id: '' }))
    } catch (err) {
      expect(err).toBeInstanceOf(StagewrightError)
      expect((err as StagewrightError).code).toBe('INTERNAL_ERROR')
    }
  })

  it('throws INTERNAL_ERROR instead of overwriting a duplicate session id', () => {
    const { manager, transport } = setup()
    manager.register(transport, new FakeSession({ id: 'dupe' }))

    expect(() => manager.register(transport, new FakeSession({ id: 'dupe' }))).toThrowError(
      StagewrightError,
    )
    try {
      manager.register(transport, new FakeSession({ id: 'dupe' }))
    } catch (err) {
      expect(err).toBeInstanceOf(StagewrightError)
      expect((err as StagewrightError).code).toBe('INTERNAL_ERROR')
      expect((err as StagewrightError).details).toMatchObject({ sessionId: 'dupe' })
    }

    expect(manager.size).toBe(1)
  })
})

describe('SessionManager.resolve', () => {
  it('throws NOT_RUNNING when no sessions are live', () => {
    const { manager } = setup()
    expect(() => manager.resolve()).toThrowError(StagewrightError)
    try {
      manager.resolve()
    } catch (err) {
      expect((err as StagewrightError).code).toBe('NOT_RUNNING')
    }
  })

  it('returns the only session when id is omitted', () => {
    const { manager, transport } = setup()
    const session = new FakeSession({ id: 'only' })
    manager.register(transport, session)
    expect(manager.resolve().id).toBe('only')
  })

  it('returns the named session when its id is given', () => {
    const { manager, transport } = setup()
    manager.register(transport, new FakeSession({ id: 'a' }))
    manager.register(transport, new FakeSession({ id: 'b' }))
    expect(manager.resolve('b').id).toBe('b')
  })

  it('throws NOT_RUNNING when the given id is not registered', () => {
    const { manager, transport } = setup()
    manager.register(transport, new FakeSession({ id: 'a' }))
    try {
      manager.resolve('missing')
    } catch (err) {
      expect((err as StagewrightError).code).toBe('NOT_RUNNING')
      expect((err as StagewrightError).details?.['available_sessions']).toEqual(['a'])
    }
  })

  it('throws BAD_ARGUMENT (ambiguous) when several are live and id is omitted', () => {
    const { manager, transport } = setup()
    manager.register(transport, new FakeSession({ id: 'a' }))
    manager.register(transport, new FakeSession({ id: 'b' }))
    try {
      manager.resolve()
    } catch (err) {
      expect((err as StagewrightError).code).toBe('BAD_ARGUMENT')
      expect((err as StagewrightError).details?.['available_sessions']).toEqual(['a', 'b'])
    }
  })
})

describe('SessionManager teardown', () => {
  it('detach releases the session without routing through stop or forceKill', async () => {
    const { manager, transport } = setup()
    const session = new FakeSession({ id: 'attached' })
    manager.register(transport, session)

    await manager.detach('attached')

    expect(session.detachCount).toBe(1)
    expect(transport.stopCount).toBe(0)
    expect(transport.forceKillCount).toBe(0)
    expect(manager.has('attached')).toBe(false)
  })

  it('restores the session when transport detach fails', async () => {
    const { manager, transport } = setup()
    const session = new FakeSession({ id: 'attached', detachError: new Error('socket lost') })
    manager.register(transport, session)

    await expect(manager.detach('attached')).rejects.toThrow('socket lost')
    expect(manager.get('attached')?.session).toBe(session)
  })

  it('remove stops the session through its transport and forgets it', async () => {
    const { manager, transport } = setup()
    const session = new FakeSession({ id: 'x' })
    manager.register(transport, session)
    await manager.remove('x')
    expect(transport.stopCount).toBe(1)
    expect(session.disposeCount).toBe(1)
    expect(manager.has('x')).toBe(false)
  })

  it('remove is idempotent — a second call is a no-op', async () => {
    const { manager, transport } = setup()
    const session = new FakeSession({ id: 'x' })
    manager.register(transport, session)
    await manager.remove('x')
    await manager.remove('x')
    expect(transport.stopCount).toBe(1)
  })

  it('remove with force routes to forceKill', async () => {
    const { manager, transport } = setup()
    const session = new FakeSession({ id: 'x' })
    manager.register(transport, session)
    await manager.remove('x', { force: true })
    expect(transport.forceKillCount).toBe(1)
    expect(transport.stopCount).toBe(0)
  })

  it('remove with detach releases only the connection, wins over force, and reports detach', async () => {
    const { manager, transport } = setup()
    const session = new FakeSession({ id: 'x' })
    manager.register(transport, session)
    const reasons: string[] = []
    manager.onSessionEnd((event) => {
      reasons.push(event.reason)
    })
    await expect(manager.remove('x', { detach: true, force: true })).resolves.toEqual({
      escalated: false,
    })
    expect(session.detachCount).toBe(1)
    expect(transport.forceKillCount).toBe(0)
    expect(transport.stopCount).toBe(0)
    expect(reasons).toEqual(['detach'])
    expect(manager.has('x')).toBe(false)
  })

  it('remove with detach forgets the handle even when disconnect fails', async () => {
    const { manager, transport } = setup()
    manager.register(transport, new FakeSession({ id: 'x', detachError: new Error('gone') }))
    await expect(manager.remove('x', { detach: true })).rejects.toThrow('gone')
    expect(manager.has('x')).toBe(false)
    expect(transport.stopCount).toBe(0)
  })

  it('disposeAll stops every session and is idempotent', async () => {
    const { manager, transport } = setup()
    const s1 = new FakeSession({ id: 'a' })
    const s2 = new FakeSession({ id: 'b' })
    manager.register(transport, s1)
    manager.register(transport, s2)
    await manager.disposeAll()
    expect(transport.stopCount).toBe(2)
    expect(manager.size).toBe(0)
    await manager.disposeAll()
    expect(transport.stopCount).toBe(2)
  })

  it('retains launch metadata including env on registered sessions', () => {
    const { manager, transport } = setup()
    const managed = manager.register(transport, new FakeSession({ id: 'meta-1' }), {
      executablePath: '/app/Electron',
      appPath: '/app/main.js',
      args: ['--flag'],
      env: { NODE_ENV: 'test', APP_PROFILE: 'iso' },
      cwd: '/app',
    })
    expect(managed.launch).toEqual({
      executablePath: '/app/Electron',
      appPath: '/app/main.js',
      args: ['--flag'],
      env: { NODE_ENV: 'test', APP_PROFILE: 'iso' },
      cwd: '/app',
    })
  })
})

describe('SessionManager.onSessionEnding', () => {
  function recordingLogger(): {
    logger: Logger
    warnings: Array<{ msg: string; fields?: unknown }>
  } {
    const warnings: Array<{ msg: string; fields?: unknown }> = []
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: (msg, fields) => {
        warnings.push({ msg, fields })
      },
      error: () => {},
    }
    return { logger, warnings }
  }

  it('runs before detach while the session is still active and resolvable', async () => {
    const { manager, transport } = setup()
    const order: string[] = []
    const session = new FakeSession({ id: 'attached-1', ownsProcess: false })
    const origDetach = session.detach.bind(session)
    session.detach = async () => {
      order.push('detach')
      return origDetach()
    }
    manager.register(transport, session)

    const events: SessionEndingEvent[] = []
    manager.onSessionEnding((event) => {
      events.push(event)
      expect(manager.has(event.sessionId)).toBe(true)
      expect(manager.resolve(event.sessionId).session).toBe(session)
      order.push('ending')
    })
    manager.onSessionEnd(() => {
      expect(manager.has('attached-1')).toBe(false)
      order.push('end')
    })

    await manager.detach('attached-1')

    expect(order).toEqual(['ending', 'detach', 'end'])
    expect(events).toEqual([{ sessionId: 'attached-1', reason: 'detach', ownsProcess: false }])
  })

  it('runs before stop and force_kill while the session is still resolvable', async () => {
    const { manager } = setup()
    const order: string[] = []
    const events: SessionEndingEvent[] = []

    const stopSession = new FakeSession({ id: 'owned-stop', ownsProcess: true })
    const stopTransport = new FakeTransport({ session: stopSession })
    const origStop = stopTransport.stop.bind(stopTransport)
    stopTransport.stop = async (s, opts) => {
      order.push(`stop:${s.id}`)
      return origStop(s, opts)
    }
    manager.register(stopTransport, stopSession)

    const killSession = new FakeSession({ id: 'owned-kill', ownsProcess: true })
    const killTransport = new FakeTransport({ session: killSession })
    const origKill = killTransport.forceKill.bind(killTransport)
    killTransport.forceKill = async (s) => {
      order.push(`kill:${s.id}`)
      return origKill(s)
    }
    manager.register(killTransport, killSession)

    manager.onSessionEnding((event) => {
      events.push(event)
      expect(manager.resolve(event.sessionId).id).toBe(event.sessionId)
      order.push(`ending:${event.sessionId}`)
    })

    await manager.remove('owned-stop')
    await manager.remove('owned-kill', { force: true })

    expect(order).toEqual([
      'ending:owned-stop',
      'stop:owned-stop',
      'ending:owned-kill',
      'kill:owned-kill',
    ])
    expect(events).toEqual([
      { sessionId: 'owned-stop', reason: 'stop', ownsProcess: true },
      { sessionId: 'owned-kill', reason: 'force_kill', ownsProcess: true },
    ])
  })

  it('runs before disposeAll detaches or stops sessions', async () => {
    const { manager, transport } = setup()
    const order: string[] = []
    const attached = new FakeSession({ id: 'close-attached', ownsProcess: false })
    const origDetach = attached.detach.bind(attached)
    attached.detach = async () => {
      order.push('detach:close-attached')
      return origDetach()
    }
    manager.register(transport, attached)

    manager.onSessionEnding((event) => {
      expect(manager.has(event.sessionId)).toBe(true)
      order.push(`ending:${event.sessionId}:${event.reason}:${String(event.ownsProcess)}`)
    })
    manager.onSessionEnd((event) => {
      order.push(`end:${event.sessionId}:${event.reason}`)
    })

    await manager.disposeAll()

    expect(order).toEqual([
      'ending:close-attached:server_close:false',
      'detach:close-attached',
      'end:close-attached:server_close',
    ])
  })

  it('bounds slow listeners with sessionEndingTimeoutMs and proceeds with disconnect', async () => {
    expect(DEFAULT_SESSION_ENDING_TIMEOUT_MS).toBe(2_000)
    const { logger, warnings } = recordingLogger()
    const manager = new SessionManager({ logger, sessionEndingTimeoutMs: 40 })
    const transport = new FakeTransport()
    const session = new FakeSession({ id: 'slow-hook', ownsProcess: false })
    manager.register(transport, session)

    manager.onSessionEnding(
      () =>
        new Promise<void>(() => {
          // Intentionally never settles.
        }),
    )

    const startedAt = Date.now()
    await manager.detach('slow-hook')
    const elapsedMs = Date.now() - startedAt

    expect(session.detachCount).toBe(1)
    expect(manager.has('slow-hook')).toBe(false)
    expect(elapsedMs).toBeLessThan(1_000)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.msg).toContain('timed out')
  })

  it('catches and logs synchronous and asynchronous listener errors without failing disconnect', async () => {
    const { logger, warnings } = recordingLogger()
    const manager = new SessionManager({ logger })
    const transport = new FakeTransport()
    const session = new FakeSession({ id: 'err-hook', ownsProcess: false })
    manager.register(transport, session)

    const goodListener = vi.fn()
    manager.onSessionEnding(() => {
      throw new Error('sync boom')
    })
    manager.onSessionEnding(async () => {
      throw new Error('async boom')
    })
    manager.onSessionEnding(goodListener)

    await expect(manager.detach('err-hook')).resolves.toBeUndefined()

    expect(session.detachCount).toBe(1)
    expect(manager.has('err-hook')).toBe(false)
    expect(goodListener).toHaveBeenCalledTimes(1)
    expect(warnings).toHaveLength(2)
  })

  it('stops invoking a listener after unsubscribe', async () => {
    const { manager, transport } = setup()
    const listener = vi.fn()
    const unsubscribe = manager.onSessionEnding(listener)
    unsubscribe()

    manager.register(transport, new FakeSession({ id: 'unsub', ownsProcess: false }))
    await manager.detach('unsub')

    expect(listener).not.toHaveBeenCalled()
  })

  it('disposeAll awaits in-flight detach and tears down a restored session after failed detach', async () => {
    const { manager, transport } = setup()
    let failDetach!: (err: Error) => void
    let detachAttempt = 0
    const session = new FakeSession({ id: 'restored-on-close', ownsProcess: false })
    const origDetach = session.detach.bind(session)
    session.detach = () => {
      detachAttempt += 1
      if (detachAttempt === 1) {
        return new Promise<void>((_resolve, reject) => {
          failDetach = reject
        })
      }
      return origDetach()
    }
    manager.register(transport, session)

    const detachPromise = manager.detach('restored-on-close')
    await Promise.resolve()

    let disposeResolved = false
    const disposePromise = manager.disposeAll().then(() => {
      disposeResolved = true
    })
    await Promise.resolve()
    // disposeAll must wait for the in-flight detach rather than returning early.
    expect(disposeResolved).toBe(false)

    failDetach(new Error('transient detach failure'))
    await expect(detachPromise).rejects.toThrow('transient detach failure')
    await disposePromise

    expect(manager.has('restored-on-close')).toBe(false)
    expect(session.detachCount).toBe(1)
  })

  it('remove awaits in-flight detach and proceeds if the failed detach restores the session', async () => {
    const { manager, transport } = setup()
    let failDetach!: (err: Error) => void
    const session = new FakeSession({ id: 'restored-on-remove', ownsProcess: true })
    session.detach = () =>
      new Promise<void>((_resolve, reject) => {
        failDetach = reject
      })
    manager.register(transport, session)

    const detachPromise = manager.detach('restored-on-remove')
    await Promise.resolve()

    let removeResolved = false
    const removePromise = manager.remove('restored-on-remove').then((res) => {
      removeResolved = true
      return res
    })
    await Promise.resolve()
    expect(removeResolved).toBe(false)

    failDetach(new Error('detach failed'))
    await expect(detachPromise).rejects.toThrow('detach failed')
    await expect(removePromise).resolves.toEqual({ escalated: false })

    expect(transport.stopCount).toBe(1)
    expect(manager.has('restored-on-remove')).toBe(false)
  })

  it('guards session deletion by identity when a replacement session claims the id mid-teardown', async () => {
    const { manager, transport } = setup()
    let finishStop!: () => void
    const first = new FakeSession({ id: 'reused-id', ownsProcess: true })
    const replacement = new FakeSession({ id: 'reused-id', ownsProcess: true })
    transport.stop = async () => {
      await new Promise<void>((resolve) => {
        finishStop = resolve
      })
      return { escalated: false }
    }
    manager.register(transport, first)

    const removePromise = manager.remove('reused-id')
    await vi.waitFor(() => {
      expect(manager.has('reused-id')).toBe(false)
    })

    manager.register(transport, replacement)
    finishStop()
    await removePromise

    expect(manager.get('reused-id')?.session).toBe(replacement)
  })

  it('caps onSessionEnding budget by detachBudgetMs in disposeAll and avoids head-of-line blocking', async () => {
    const { logger, warnings } = recordingLogger()
    const manager = new SessionManager({ logger, sessionEndingTimeoutMs: 5_000 })
    const transport = new FakeTransport()
    const slowSession = new FakeSession({ id: 'slow-one', ownsProcess: false })
    const fastSession = new FakeSession({ id: 'fast-one', ownsProcess: false })
    let fastDetachedAt = 0
    const origFastDetach = fastSession.detach.bind(fastSession)
    fastSession.detach = async () => {
      fastDetachedAt = Date.now()
      return origFastDetach()
    }
    manager.register(transport, slowSession)
    manager.register(transport, fastSession)

    manager.onSessionEnding(async (event) => {
      if (event.sessionId === 'slow-one') {
        await new Promise<void>(() => {
          // Never resolves.
        })
      }
    })

    const startedAt = Date.now()
    await manager.disposeAll({ detachBudgetMs: 60 })
    const elapsedMs = Date.now() - startedAt

    expect(elapsedMs).toBeLessThan(1_000)
    // Fast session should detach promptly without waiting for slow-one's hook timeout.
    expect(fastDetachedAt - startedAt).toBeLessThan(40)
    expect(manager.size).toBe(0)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.fields).toMatchObject({ sessionId: 'slow-one', timeoutMs: 60 })
  })

  it('caps onSessionEnding timeout by remove opts.timeoutMs', async () => {
    const { logger, warnings } = recordingLogger()
    const manager = new SessionManager({ logger, sessionEndingTimeoutMs: 5_000 })
    const transport = new FakeTransport()
    manager.register(transport, new FakeSession({ id: 'capped-remove', ownsProcess: true }))

    manager.onSessionEnding(
      () =>
        new Promise<void>(() => {
          // Never settles.
        }),
    )

    const startedAt = Date.now()
    await manager.remove('capped-remove', { timeoutMs: 50 })
    const elapsedMs = Date.now() - startedAt

    expect(elapsedMs).toBeLessThan(1_000)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.fields).toMatchObject({ sessionId: 'capped-remove', timeoutMs: 50 })
  })

  it('validates sessionEndingTimeoutMs in constructor and clamps values above MAX_TIMER_MS', async () => {
    for (const invalid of [
      0,
      -10,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(() => new SessionManager({ sessionEndingTimeoutMs: invalid })).toThrow(
        /positive finite number/,
      )
    }

    const { logger, warnings } = recordingLogger()
    const manager = new SessionManager({ logger, sessionEndingTimeoutMs: 1e15 })
    const transport = new FakeTransport()
    manager.register(transport, new FakeSession({ id: 'clamped', ownsProcess: false }))
    manager.onSessionEnding(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    await manager.detach('clamped')
    // Without clamping to 2^31 - 1, Node would clamp setTimeout to 1ms and time out immediately.
    expect(warnings).toHaveLength(0)
  })

  it('exposes in-flight remove(), detach(), and disposeAll() metadata via ending() and resolves outcomes', async () => {
    const { manager, transport } = setup()
    let finishStop!: () => void
    const stopping = new FakeSession({ id: 'stop-1', ownsProcess: true })
    transport.stop = async () => {
      await new Promise<void>((resolve) => {
        finishStop = resolve
      })
      return { escalated: true }
    }
    manager.register(transport, stopping)

    const removePromise = manager.remove('stop-1')
    const activeEnding = manager.ending()
    expect(activeEnding).toHaveLength(1)
    expect(activeEnding[0]?.id).toBe('stop-1')
    expect(activeEnding[0]?.reason).toBe('stop')

    await vi.waitFor(() => {
      expect(finishStop).toBeTypeOf('function')
    })
    finishStop()
    await expect(removePromise).resolves.toEqual({ escalated: true })
    await expect(activeEnding[0]?.outcome).resolves.toEqual({ ok: true, escalated: true })
    expect(manager.ending()).toEqual([])

    let failDetach!: (err: Error) => void
    const detaching = new FakeSession({ id: 'detach-1', ownsProcess: false })
    detaching.detach = () =>
      new Promise<void>((_resolve, reject) => {
        failDetach = reject
      })
    manager.register(transport, detaching)

    const detachPromise = manager.detach('detach-1')
    const detachEnding = manager.ending()
    expect(detachEnding).toHaveLength(1)
    expect(detachEnding[0]).toMatchObject({ id: 'detach-1', reason: 'detach' })

    await vi.waitFor(() => {
      expect(failDetach).toBeTypeOf('function')
    })
    const boom = new Error('socket gone')
    failDetach(boom)
    await expect(detachPromise).rejects.toThrow('socket gone')
    await expect(detachEnding[0]?.outcome).resolves.toEqual({ ok: false, error: boom })
    expect(manager.ending()).toEqual([])
    expect(manager.has('detach-1')).toBe(true)

    let failDisposeStop!: (err: Error) => void
    const closing = new FakeSession({ id: 'close-1', ownsProcess: true })
    transport.stop = async () =>
      new Promise((_resolve, reject) => {
        failDisposeStop = reject
      })
    manager.register(transport, closing)
    detaching.detach = async () => {}

    const disposePromise = manager.disposeAll()
    const disposeEnding = manager.ending()
    const closingMeta = disposeEnding.find((entry) => entry.id === 'close-1')
    expect(closingMeta?.reason).toBe('server_close')

    await vi.waitFor(() => {
      expect(failDisposeStop).toBeTypeOf('function')
    })
    const closeErr = new Error('stop crashed on shutdown')
    failDisposeStop(closeErr)
    await disposePromise
    await expect(closingMeta?.outcome).resolves.toEqual({ ok: false, error: closeErr })
    expect(manager.ending()).toEqual([])
  })

  it('propagates failure, escalation, and timeoutMs to concurrent remove() callers', async () => {
    const { manager, transport } = setup()
    let rejectStop!: (err: Error) => void
    transport.stop = async () =>
      new Promise((_resolve, reject) => {
        rejectStop = reject
      })
    manager.register(transport, new FakeSession({ id: 'err-1', ownsProcess: true }))

    const first = manager.remove('err-1')
    const second = manager.remove('err-1')
    await vi.waitFor(() => {
      expect(rejectStop).toBeTypeOf('function')
    })
    rejectStop(new Error('stop exploded'))
    await expect(first).rejects.toThrow('stop exploded')
    await expect(second).rejects.toThrow('stop exploded')

    let resolveEsc!: () => void
    transport.stop = async () => {
      await new Promise<void>((resolve) => {
        resolveEsc = resolve
      })
      return { escalated: true }
    }
    manager.register(transport, new FakeSession({ id: 'esc-1', ownsProcess: true }))
    const escFirst = manager.remove('esc-1')
    const escSecond = manager.remove('esc-1')
    await vi.waitFor(() => {
      expect(resolveEsc).toBeTypeOf('function')
    })
    resolveEsc()
    await expect(escFirst).resolves.toEqual({ escalated: true })
    await expect(escSecond).resolves.toEqual({ escalated: true })

    let releaseHung!: () => void
    transport.stop = async () => {
      await new Promise<void>((resolve) => {
        releaseHung = resolve
      })
      return { escalated: false }
    }
    manager.register(transport, new FakeSession({ id: 'hung-1', ownsProcess: true }))
    const hungFirst = manager.remove('hung-1')
    await vi.waitFor(() => {
      expect(releaseHung).toBeTypeOf('function')
    })
    await expect(manager.remove('hung-1', { timeoutMs: 30 })).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
    })
    releaseHung()
    await hungFirst
  })

  it('retains ending() metadata until onSessionEnd settles without deadlocking re-entrant listeners', async () => {
    const { manager, transport } = setup()
    let releaseEnd!: () => void
    let endingDuringEndHook = -1
    let reentrantRemoveResolved = false

    manager.onSessionEnd(async (event) => {
      endingDuringEndHook = manager.ending().filter((entry) => entry.id === event.sessionId).length
      await manager.remove(event.sessionId)
      reentrantRemoveResolved = true
      await new Promise<void>((resolve) => {
        releaseEnd = resolve
      })
    })

    manager.register(transport, new FakeSession({ id: 'end-hook-1', ownsProcess: true }))
    const removePromise = manager.remove('end-hook-1')
    await vi.waitFor(() => {
      expect(releaseEnd).toBeTypeOf('function')
    })
    expect(endingDuringEndHook).toBe(1)
    expect(reentrantRemoveResolved).toBe(true)
    expect(manager.ending().map((entry) => entry.id)).toEqual(['end-hook-1'])

    releaseEnd()
    await removePromise
    expect(manager.ending()).toEqual([])
  })
})
