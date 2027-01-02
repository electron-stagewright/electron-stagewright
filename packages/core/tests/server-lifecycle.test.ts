/**
 * Library-level lifecycle: an embedder using createServer() + connectStdio() gets the same
 * host-exit cleanup as the CLI, and a transparent session reconnect drops stored snapshots.
 */

import { PassThrough } from 'node:stream'

import { describe, expect, it, vi } from 'vite-plus/test'

import { createCliShutdownController } from '../src/cli.js'
import { NOOP_LOGGER } from '../src/server/logger.js'
import { createServer } from '../src/server/server.js'
import type { Snapshot } from '../src/snapshot/index.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

async function serverWithSession(session = new FakeSession({ id: 'sess-1' })) {
  const transport = new FakeTransport()
  const server = await createServer({ logger: NOOP_LOGGER })
  server.sessions.register(transport, session)
  return { server, transport, session }
}

describe('StagewrightServer.connectStdio', () => {
  it.each(['end', 'close'] as const)(
    'closes the server and disposes sessions when stdin emits %s',
    async (event) => {
      const { server, transport } = await serverWithSession()
      const stdin = new PassThrough()
      await server.connectStdio({ stdin, stdout: new PassThrough() })

      if (event === 'end') stdin.end()
      else stdin.destroy()
      stdin.resume()

      await expect(server.closed).resolves.toBeUndefined()
      expect(server.sessions.size).toBe(0)
      expect(transport.stopCount).toBe(1)
    },
  )

  it('closes the server when the stdio transport closes itself on a stdout error', async () => {
    const { server, transport } = await serverWithSession()
    const stdout = new PassThrough()
    await server.connectStdio({ stdin: new PassThrough(), stdout })

    stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))

    await expect(server.closed).resolves.toBeUndefined()
    expect(transport.stopCount).toBe(1)
  })

  it('shares one teardown between an explicit close and a later stdin close', async () => {
    const { server, transport } = await serverWithSession()
    const stdin = new PassThrough()
    await server.connectStdio({ stdin, stdout: new PassThrough() })

    const first = server.close()
    expect(server.close()).toBe(first)
    await first
    stdin.end()
    stdin.resume()
    await server.closed
    expect(transport.stopCount).toBe(1)
  })

  it('leaves no stdin listeners behind after an explicit close', async () => {
    const { server } = await serverWithSession()
    const stdin = new PassThrough()
    const count = () => stdin.listenerCount('end') + stdin.listenerCount('close')
    const before = count()
    await server.connectStdio({ stdin, stdout: new PassThrough() })
    expect(count()).toBeGreaterThan(before)

    await server.close()
    expect(count()).toBe(before)
  })

  it('detaches non-owned sessions on server close instead of stopping the app', async () => {
    const attached = new FakeSession({ id: 'sess-attached', ownsProcess: false })
    const { server, transport } = await serverWithSession(attached)

    await server.close()

    expect(server.sessions.size).toBe(0)
    expect(attached.detachCount).toBe(1)
    expect(attached.disposeCount).toBe(0)
    expect(transport.stopCount).toBe(0)
  })

  it('falls back to dispose when detaching a non-owned session rejects during close', async () => {
    const attached = new FakeSession({
      id: 'sess-attached-err',
      ownsProcess: false,
      detachError: new Error('socket closed'),
    })
    const detachSpy = vi.spyOn(attached, 'detach')
    const { server, transport } = await serverWithSession(attached)

    await server.close()

    expect(server.sessions.size).toBe(0)
    expect(detachSpy).toHaveBeenCalledTimes(1)
    expect(attached.disposeCount).toBe(1)
    expect(transport.stopCount).toBe(0)
  })

  it('stops owned sessions while detaching non-owned sessions in the same close', async () => {
    const server = await createServer({ logger: NOOP_LOGGER })
    const ownedTransport = new FakeTransport()
    const attachedTransport = new FakeTransport()
    const owned = new FakeSession({ id: 'sess-owned', ownsProcess: true })
    const attached = new FakeSession({ id: 'sess-attached-mix', ownsProcess: false })
    server.sessions.register(ownedTransport, owned)
    server.sessions.register(attachedTransport, attached)

    await server.close()

    expect(server.sessions.size).toBe(0)
    expect(ownedTransport.stopCount).toBe(1)
    expect(attachedTransport.stopCount).toBe(0)
    expect(attached.detachCount).toBe(1)
    expect(attached.disposeCount).toBe(0)
  })

  it('bounds a hanging or synchronously throwing detach during disposeAll', async () => {
    const server = await createServer({ logger: NOOP_LOGGER })
    const transport = new FakeTransport()
    const syncThrow = new FakeSession({ id: 'sess-sync', ownsProcess: false })
    syncThrow.detach = () => {
      throw new Error('sync detach crash')
    }
    const hanging = new FakeSession({ id: 'sess-hang', ownsProcess: false })
    hanging.detach = () => new Promise<void>(() => {})
    const owned = new FakeSession({ id: 'sess-owned-after', ownsProcess: true })
    server.sessions.register(transport, syncThrow)
    server.sessions.register(transport, hanging)
    server.sessions.register(transport, owned)

    await server.sessions.disposeAll({ detachBudgetMs: 25 })

    expect(server.sessions.size).toBe(0)
    expect(syncThrow.disposeCount).toBe(1)
    expect(hanging.disposeCount).toBe(1)
    expect(transport.stopCount).toBe(1)
    await server.close()
  })
})

describe('createCliShutdownController', () => {
  function fakeServer() {
    let resolveClosed!: () => void
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve
    })
    const close = vi.fn(async () => {
      resolveClosed()
    })
    return { close, closed, resolveClosed }
  }

  it('exits 0 after graceful signal shutdown settles', async () => {
    const srv = fakeServer()
    const exit = vi.fn()
    const ctrl = createCliShutdownController(srv, NOOP_LOGGER, exit)

    ctrl.shutdown('SIGINT')
    await srv.closed
    await Promise.resolve()

    expect(srv.close).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(0)
  })

  it.each(['uncaughtException', 'unhandledRejection'] as const)(
    'exits 1 after %s closes the server',
    async (kind) => {
      const srv = fakeServer()
      const exit = vi.fn()
      const ctrl = createCliShutdownController(srv, NOOP_LOGGER, exit)

      ctrl.onFatalError(kind, new Error('boom'))
      await srv.closed
      await Promise.resolve()

      expect(srv.close).toHaveBeenCalledTimes(1)
      expect(exit).toHaveBeenCalledWith(1)
    },
  )

  it('exits 1 immediately on a second fatal fault during teardown', () => {
    const closed = new Promise<void>(() => {})
    const close = vi.fn(() => closed)
    const exit = vi.fn()
    const ctrl = createCliShutdownController({ close, closed }, NOOP_LOGGER, exit, {
      fatalBudgetMs: 60_000,
    })

    ctrl.onFatalError('uncaughtException', new Error('first'))
    expect(exit).not.toHaveBeenCalled()

    ctrl.onFatalError('unhandledRejection', new Error('second'))
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(1)
  })

  it('forces exit 1 when fatal teardown wedges past the watchdog budget', async () => {
    const closed = new Promise<void>(() => {})
    const close = vi.fn(() => closed)
    const exit = vi.fn()
    const ctrl = createCliShutdownController({ close, closed }, NOOP_LOGGER, exit, {
      fatalBudgetMs: 25,
    })

    ctrl.shutdown('SIGTERM')
    ctrl.onFatalError('uncaughtException', new Error('stuck during close'))
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(1)
  })

  it('handles null-prototype fatal rejections without throwing before shutdown', async () => {
    const srv = fakeServer()
    const exit = vi.fn()
    const ctrl = createCliShutdownController(srv, NOOP_LOGGER, exit)

    ctrl.onFatalError('unhandledRejection', Object.create(null))
    await srv.closed
    await Promise.resolve()

    expect(srv.close).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(1)
  })
})

describe('session reconnect', () => {
  it('clears the stored snapshots of a session that reconnected', async () => {
    let reconnected: (() => void) | undefined
    const session = Object.assign(new FakeSession({ id: 'sess-r' }), {
      onReconnect: (listener: () => void) => {
        reconnected = listener
        return () => {}
      },
    })
    const { server } = await serverWithSession(session)
    server.snapshots.set('sess-r', {} as Snapshot)

    reconnected?.()

    expect(server.snapshots.get('sess-r')).toBeUndefined()
    await server.close()
  })

  it('ignores a reconnect from a session that is no longer registered', async () => {
    let reconnected: (() => void) | undefined
    const session = Object.assign(new FakeSession({ id: 'sess-gone' }), {
      onReconnect: (listener: () => void) => {
        reconnected = listener
        return () => {}
      },
    })
    const { server } = await serverWithSession(session)
    await server.sessions.remove('sess-gone')
    const seen: string[] = []
    server.sessions.onSessionReconnect((id) => seen.push(id))

    reconnected?.()

    expect(seen).toEqual([])
    await server.close()
  })

  it('drops the reconnect subscription once the session ends', async () => {
    let unsubscribed = 0
    const session = Object.assign(new FakeSession({ id: 'sess-end' }), {
      onReconnect: () => () => {
        unsubscribed += 1
      },
    })
    const { server } = await serverWithSession(session)
    expect(unsubscribed).toBe(0)

    await server.sessions.remove('sess-end')

    expect(unsubscribed).toBe(1)
    await server.close()
  })
})
