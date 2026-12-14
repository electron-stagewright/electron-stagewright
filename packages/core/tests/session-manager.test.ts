/**
 * Unit tests for {@link SessionManager}: identity, resolution rules, idempotent
 * teardown, and the empty-id guard.
 */

import { describe, expect, it } from 'vitest'

import { StagewrightError } from '../src/errors/registry.js'
import { SessionManager } from '../src/server/session-manager.js'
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

  it('onBeforeSessionEnd fires before graceful stop and before non-owned detach, but not forceKill or owned detach', async () => {
    const { manager, transport } = setup()
    const events: string[] = []
    const unsub = manager.onBeforeSessionEnd(({ sessionId, reason }) => {
      events.push(`before:${sessionId}:${reason}`)
    })
    manager.onSessionEnd(({ sessionId, reason }) => {
      events.push(`after:${sessionId}:${reason}`)
    })

    const sStop = new FakeSession({ id: 'stop-1' })
    manager.register(transport, sStop)
    await manager.remove('stop-1')

    const sForce = new FakeSession({ id: 'force-1' })
    manager.register(transport, sForce)
    await manager.remove('force-1', { force: true })

    const sDetach = new FakeSession({ id: 'detach-1', ownsProcess: false })
    manager.register(transport, sDetach)
    await manager.detach('detach-1')

    const sOwned = new FakeSession({
      id: 'owned-1',
      ownsProcess: true,
      detachError: new Error('launch-owned'),
    })
    manager.register(transport, sOwned)
    await expect(manager.detach('owned-1')).rejects.toThrow('launch-owned')

    expect(events).toEqual([
      'before:stop-1:stop',
      'after:stop-1:stop',
      'after:force-1:force_kill',
      'before:detach-1:detach',
      'after:detach-1:detach',
    ])
    unsub()
  })

  it('remove({ detach: true }) skips onBeforeSessionEnd for owned sessions and fires for non-owned', async () => {
    const { manager, transport } = setup()
    const beforeEvents: string[] = []
    manager.onBeforeSessionEnd(({ sessionId, reason }) => {
      beforeEvents.push(`${sessionId}:${reason}`)
    })

    manager.register(transport, new FakeSession({ id: 'owned-init', ownsProcess: true }))
    await manager.remove('owned-init', { detach: true }).catch(() => undefined)

    manager.register(transport, new FakeSession({ id: 'attached-init', ownsProcess: false }))
    await manager.remove('attached-init', { detach: true })

    expect(beforeEvents).toEqual(['attached-init:detach'])
  })

  it('aborts event.signal when onBeforeSessionEnd exceeds tight caller timeoutMs and preserves remaining stop budget', async () => {
    const { manager, transport } = setup()
    let observedSignal: AbortSignal | undefined
    manager.onBeforeSessionEnd(async ({ signal }) => {
      observedSignal = signal
      await new Promise(() => {})
    })
    let stopTimeoutSeen: number | undefined
    const origStop = transport.stop.bind(transport)
    transport.stop = async (session, opts) => {
      stopTimeoutSeen = opts?.timeoutMs
      return origStop(session, opts)
    }

    manager.register(transport, new FakeSession({ id: 'hung-hook' }))
    const started = Date.now()
    await manager.remove('hung-hook', { timeoutMs: 80 })
    const elapsed = Date.now() - started

    expect(observedSignal?.aborted).toBe(true)
    expect(elapsed).toBeLessThan(1_000)
    expect(stopTimeoutSeen).toBeGreaterThanOrEqual(1)
    expect(stopTimeoutSeen).toBeLessThanOrEqual(80)
  })

  it('disposeAll fires onBeforeSessionEnd with server_close and respects detachBudgetMs', async () => {
    const { manager, transport } = setup()
    const beforeEvents: string[] = []
    let signalAborted = false
    manager.onBeforeSessionEnd(async ({ sessionId, reason, signal }) => {
      beforeEvents.push(`${sessionId}:${reason}`)
      signal?.addEventListener('abort', () => {
        signalAborted = true
      })
      await new Promise(() => {})
    })
    manager.register(transport, new FakeSession({ id: 'att-close', ownsProcess: false }))
    const started = Date.now()
    await manager.disposeAll({ detachBudgetMs: 80 })

    expect(beforeEvents).toEqual(['att-close:server_close'])
    expect(signalAborted).toBe(true)
    expect(Date.now() - started).toBeLessThan(1_000)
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

  it('onBeforeSessionEnd failures do not block stop or detach', async () => {
    const { manager, transport } = setup()
    manager.onBeforeSessionEnd(async () => {
      throw new Error('cleanup boom')
    })
    const session = new FakeSession({ id: 'x', ownsProcess: false })
    manager.register(transport, session)
    await expect(manager.detach('x')).resolves.toBeUndefined()
    expect(session.detachCount).toBe(1)
  })
})
