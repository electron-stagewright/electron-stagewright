import { describe, expect, it, vi } from 'vite-plus/test'

import {
  HostError,
  createHost,
  inProcessTransport,
  type Contract,
  type HostChannel,
  type HostTransport,
} from '../src/index.js'
import { calls, fakeTransport, rejection, settle } from './fake-transport.js'

interface Ops {
  echo(value: string): Promise<string>
  items(): AsyncIterable<unknown>
}

const OPERATIONS = ['echo'] as const
const STREAMS = ['items'] as const

function answer(transport: ReturnType<typeof fakeTransport>, value: unknown): void {
  const call = calls(transport.last).at(-1)
  transport.last.reply({ type: 'result', id: call?.id ?? 0, ok: true, value })
}

describe('createHost lifecycle edges', () => {
  it('stops during a restart backoff without waiting it out, and serves again afterwards', async () => {
    const transport = fakeTransport()
    const host = createHost<Ops>({
      operations: OPERATIONS,
      transport,
      onExit: () => ({ action: 'restart', delayMs: 10_000 }),
    })
    await host.start()
    transport.last.exit()
    await settle()
    expect(host.state).toBe('restarting')
    const started = Date.now()
    await host.stop()
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(host.state).toBe('idle')
    const next = host.ops.echo('x')
    await settle()
    expect(transport.channels).toHaveLength(2)
    answer(transport, 'x')
    await expect(next).resolves.toBe('x')
  })

  it('never lets a call slip in between a stop and the close that joined it', async () => {
    const transport = fakeTransport()
    const host = createHost<Ops>({ operations: OPERATIONS, transport })
    await host.start()
    const late = host.stop().then(() => host.ops.echo('late'))
    await host.close()
    expect((await rejection(late)).code).toBe('HOST_STOPPED')
    expect(transport.channels).toHaveLength(1)
    expect(host.state).toBe('closed')
  })

  it('retires a host that confirmed its stop but does not exit, without an error', async () => {
    const transport = fakeTransport({ autoStop: false })
    const host = createHost<Ops>({ operations: OPERATIONS, transport, stop: { retireWaitMs: 20 } })
    await host.start()
    const stopping = host.stop()
    await settle()
    transport.last.reply({ type: 'stopped' })
    await expect(stopping).resolves.toBeUndefined()
    expect(transport.last.killed).toBe(true)
  })

  it('cuts a stop short with kill', async () => {
    const transport = fakeTransport({ autoStop: false })
    const host = createHost<Ops>({ operations: OPERATIONS, transport, stop: { graceMs: 60_000 } })
    await host.start()
    const stopping = host.stop()
    await settle()
    await host.kill()
    expect((await rejection(stopping)).code).toBe('HOST_STOP_INCOMPLETE')
    expect(host.state).toBe('idle')
  })

  it('treats an exit right after started as a failed start', async () => {
    const transport = fakeTransport({ autoStart: false })
    const host = createHost<Ops>({ operations: OPERATIONS, transport })
    const starting = host.start()
    await settle()
    transport.last.reply({ type: 'started' })
    transport.last.exit({ code: 1 })
    expect((await rejection(starting)).code).toBe('HOST_START_FAILED')
    expect(host.state).toBe('idle')
  })

  it('leaves no host running when kill lands while a restart is launching', async () => {
    const transport = fakeTransport({ autoStart: false })
    const host = createHost<Ops>({ operations: OPERATIONS, transport, onExit: () => 'restart' })
    const starting = host.start()
    await settle()
    transport.last.reply({ type: 'started' })
    await starting
    transport.last.exit()
    await settle()
    expect(transport.channels).toHaveLength(2)
    const killing = host.kill()
    transport.last.reply({ type: 'started' })
    await killing
    expect(transport.last.killed).toBe(true)
    expect(host.state).toBe('idle')
  })

  it('bounds kill and stop by a start that never answers', async () => {
    for (const end of ['kill', 'stop'] as const) {
      const transport = fakeTransport({ autoStart: false })
      const host = createHost<Ops>({ operations: OPERATIONS, transport, stop: { graceMs: 20 } })
      const starting = rejection(host.start())
      await settle()
      const ended = await host[end]().then(
        () => 'resolved',
        (error: { code?: string }) => error.code,
      )
      expect(ended).toBe(end === 'kill' ? 'resolved' : 'HOST_STOP_TIMEOUT')
      expect((await starting).code).toBe('HOST_START_FAILED')
      expect(transport.last.killed).toBe(true)
      expect(host.state).toBe('idle')
    }
  })

  it('resolves start through an on-demand exit decision', async () => {
    const transport = fakeTransport()
    const host = createHost<Ops>({
      operations: OPERATIONS,
      transport,
      onExit: async () => {
        await settle(5)
        return 'on-demand' as const
      },
    })
    await host.start()
    transport.last.exit()
    await settle()
    await expect(host.start()).resolves.toBeUndefined()
    expect(transport.channels).toHaveLength(2)
    expect(host.state).toBe('running')
  })

  it('reads a malformed onExit decision as fatal', async () => {
    const transport = fakeTransport()
    const host = createHost<Ops>({
      operations: OPERATIONS,
      transport,
      onExit: () => 'later' as unknown as 'fatal',
    })
    await host.start()
    transport.last.exit()
    await settle()
    expect(host.state).toBe('fatal')
  })

  it('clamps retire wait to MAX_TIMER_MS when killGraceMs is at the 32-bit timer ceiling', async () => {
    const MAX_TIMER_MS = 2_147_483_647
    const transport = fakeTransport()
    const host = createHost<Ops>({
      operations: OPERATIONS,
      transport,
      stop: { killGraceMs: MAX_TIMER_MS, retireWaitMs: 50 },
    })
    await host.start()

    const delays: number[] = []
    const origSetTimeout = globalThis.setTimeout
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (typeof ms === 'number') delays.push(ms)
      return origSetTimeout(fn, ms, ...args)
    }) as typeof setTimeout)

    try {
      const killing = host.kill()
      await settle()
      transport.last.exit()
      await killing
    } finally {
      spy.mockRestore()
    }

    expect(delays.length).toBeGreaterThan(0)
    expect(delays.every((ms) => ms <= MAX_TIMER_MS)).toBe(true)
    expect(delays).toContain(MAX_TIMER_MS)
  })

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'ignores an invalid custom channel killGraceMs (%s) during retire()',
    async (badGraceMs) => {
      const killArgs: Array<number | undefined> = []
      const transport: HostTransport = {
        launch(): HostChannel {
          let messageListener: ((message: unknown) => void) | undefined
          return {
            killGraceMs: badGraceMs,
            send: (message) => {
              if ((message as { type?: string }).type === 'start') {
                queueMicrotask(() => messageListener?.({ type: 'started' }))
              }
            },
            onMessage: (listener) => {
              messageListener = listener
            },
            onExit: () => undefined,
            kill: (graceMs) => {
              killArgs.push(graceMs)
            },
          }
        },
      }
      const host = createHost<Ops>({
        operations: OPERATIONS,
        transport,
        stop: { retireWaitMs: 25 },
      })
      await host.start()
      const started = Date.now()
      await host.kill()
      expect(Date.now() - started).toBeLessThan(1_000)
      expect(killArgs).toEqual([undefined])
    },
  )
})

describe('createHost stream edges', () => {
  it('settles a pending pull as done when the stream is closed early', async () => {
    const transport = fakeTransport()
    const host = createHost<Ops>({ operations: [], streams: STREAMS, transport })
    const iterator = host.ops.items()[Symbol.asyncIterator]()
    const pull = iterator.next()
    await settle()
    await iterator.return?.()
    await expect(pull).resolves.toEqual({ done: true, value: undefined })
  })

  it('times out the first item while the host is still starting', async () => {
    const transport = fakeTransport({ autoStart: false })
    const host = createHost<Ops>({ operations: [], streams: STREAMS, transport })
    const iterator = host.stream('items', [], { timeoutMs: 20 })[Symbol.asyncIterator]()
    expect((await rejection(iterator.next())).code).toBe('HOST_CALL_TIMEOUT')
  })

  it('never passes a handler error off as a HostError', async () => {
    const host = createHost<Ops>({
      operations: OPERATIONS,
      transport: inProcessTransport<Ops>({
        operations: OPERATIONS,
        start: () => ({
          echo: () => {
            throw Object.assign(new Error('inner'), { name: 'HostError', code: 'HOST_EXITED' })
          },
          items: async function* () {},
        }),
      }),
    })
    const error = await rejection(host.ops.echo('x'))
    expect(error).not.toBeInstanceOf(HostError)
    expect(error).toMatchObject({ name: 'Error', code: 'HOST_EXITED' })
    await host.close()
  })

  it('fails a stream whose item cannot be cloned and frees the producer', async () => {
    const log: string[] = []
    const host = createHost<Ops>({
      operations: OPERATIONS,
      streams: STREAMS,
      transport: inProcessTransport<Ops>({
        operations: OPERATIONS,
        streams: STREAMS,
        start: () => ({
          echo: (value: string) => value,
          async *items() {
            try {
              yield () => 'not cloneable'
              yield 'never'
            } finally {
              log.push('closed')
            }
          },
        }),
      }),
    })
    const iterator = host.ops.items()[Symbol.asyncIterator]()
    expect((await rejection(iterator.next())).name).toBe('DataCloneError')
    await settle()
    expect(log).toEqual(['closed'])
    await host.close()
  })
})

describe('Contract', () => {
  it('rejects optional parameters and non-operation members at compile time', () => {
    interface Optional {
      list(limit?: number): Promise<number>
    }
    interface Sync {
      now(): number
    }
    // @ts-expect-error The context would land in the optional slot.
    const optional: Contract<Optional> = {} as Optional
    // @ts-expect-error Operations return a promise or an async iterable.
    const sync: Contract<Sync> = {} as Sync
    expect([optional, sync]).toHaveLength(2)
  })
})
