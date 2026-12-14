/**
 * Tests for the opt-in out-of-process plugin isolation adapter (ADR-033), covering:
 * - structural compatibility with `@electron-stagewright/host-supervisor` (`createHost` + `serveHost`)
 * - real `worker_threads` execution, crash containment, timeout, and AbortSignal cancellation
 * - error-code containment (declared bare/namespaced codes, core codes, forged/cross-plugin rejection)
 * - prototype-pollution / reserved envelope key stripping and malformed outcome rejection
 * - lazy per-server host factory (`createInstance`), config failure rollback without spawning a host,
 *   session-end forwarding, and idempotent teardown.
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vite-plus/test'
import { z } from 'zod'

import {
  createHost,
  inProcessTransport,
  restartPolicy,
  type Host,
} from '../../host-supervisor/src/index.js'
import { workerThreadTransport } from '../../host-supervisor/src/worker.js'
import type { ErrorResponse, SuccessResponse } from '../src/errors/envelope.js'
import {
  ISOLATED_PLUGIN_OPERATIONS,
  createIsolatedPlugin,
  createIsolatedPluginHandlers,
  type IsolatedPluginContract,
  type IsolatedPluginHost,
  type IsolatedPluginImplementation,
} from '../src/plugins/isolated-host.js'
import { createServer } from '../src/server/server.js'
import { NOOP_LOGGER } from '../src/server/logger.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKER_FIXTURE = path.join(HERE, 'fixtures', 'isolated-plugin-worker.mjs')

function makeInProcessHost(
  implementation: IsolatedPluginImplementation,
  options: {
    readonly onExit?: Parameters<typeof createHost<IsolatedPluginContract>>[0]['onExit']
    readonly callTimeoutMs?: number
  } = {},
): Host<IsolatedPluginContract> {
  return createHost<IsolatedPluginContract>({
    transport: inProcessTransport<IsolatedPluginContract>({
      operations: ISOLATED_PLUGIN_OPERATIONS,
      start: () => createIsolatedPluginHandlers(implementation),
    }),
    operations: ISOLATED_PLUGIN_OPERATIONS,
    ...(options.onExit !== undefined ? { onExit: options.onExit } : {}),
    ...(options.callTimeoutMs !== undefined
      ? { limits: { callTimeoutMs: options.callTimeoutMs } }
      : {}),
  })
}

describe('createIsolatedPlugin (ADR-033)', () => {
  it('dispatches tools, forwards config and session-end events, and tears down cleanly over host-supervisor', async () => {
    let seenConfig: unknown
    const endingEvents: Array<{ sessionId: string; reason: string; ownsProcess: boolean }> = []
    const endedSessions: string[] = []
    const order: string[] = []
    let tornDown = false

    const host = makeInProcessHost({
      setup: (config) => {
        seenConfig = config
      },
      tools: {
        greet: (args) => ({
          ok: true,
          data: {
            greeting: `hello ${typeof args['name'] === 'string' ? args['name'] : 'world'}`,
            // Reserved envelope keys must be stripped before makeSuccess.
            ok: false,
            _meta: { forged: true },
          },
        }),
        fail_bare: () => ({
          ok: false,
          code: 'QUOTA_EXCEEDED',
          message: 'limit reached',
          hint: 'Wait and retry',
          details: { limit: 10 },
          next_actions: ['sandbox_greet({ name: "retry" })'],
        }),
        fail_namespaced: () => ({
          ok: false,
          code: 'sandbox.QUOTA_EXCEEDED',
          message: 'namespaced limit reached',
        }),
        fail_core: () => ({
          ok: false,
          code: 'BAD_ARGUMENT',
          message: 'bad input',
        }),
      },
      onSessionEnding: (event) => {
        endingEvents.push(event)
        order.push(`ending:${event.sessionId}`)
      },
      onSessionEnd: (event) => {
        endedSessions.push(event.sessionId)
        order.push(`end:${event.sessionId}`)
      },
      teardown: () => {
        tornDown = true
      },
    })

    const plugin = createIsolatedPlugin({
      name: 'sandbox',
      version: '1.0.0',
      configSchema: z.object({ mode: z.string().default('strict') }).default({ mode: 'strict' }),
      introspection: { config: { safeFields: ['mode'] } },
      errorCodes: {
        QUOTA_EXCEEDED: { http: 429, retryable: true, hint: 'Quota exceeded.' },
      },
      tools: [
        {
          name: 'greet',
          title: 'Greet',
          description: 'Returns a greeting from an isolated host.',
          inputSchema: z.object({ name: z.string() }),
          operationType: 'query',
        },
        {
          name: 'fail_bare',
          description: 'Returns a bare plugin error code.',
          inputSchema: z.object({}),
          operationType: 'query',
        },
        {
          name: 'fail_namespaced',
          description: 'Returns a namespaced plugin error code.',
          inputSchema: z.object({}),
          operationType: 'query',
        },
        {
          name: 'fail_core',
          description: 'Returns a registered core error code.',
          inputSchema: z.object({}),
          operationType: 'query',
        },
      ],
      host,
    })

    const server = await createServer({
      transports: new TransportRegistry({ transports: [new FakeTransport()] }),
      plugins: [plugin],
      pluginConfigs: { sandbox: { mode: 'audit' } },
      logger: NOOP_LOGGER,
    })

    try {
      expect(seenConfig).toEqual({ mode: 'audit' })

      const okRes = (await server.dispatcher.dispatch('sandbox_greet', {
        name: 'electron',
      })) as SuccessResponse<{ greeting: string }>
      expect(okRes.ok).toBe(true)
      expect(okRes.greeting).toBe('hello electron')
      expect(okRes._meta.estimated_tokens).toBeGreaterThan(0)
      expect((okRes._meta as unknown as Record<string, unknown>)['forged']).toBeUndefined()

      const bareErr = (await server.dispatcher.dispatch('sandbox_fail_bare', {})) as ErrorResponse
      expect(bareErr).toMatchObject({
        ok: false,
        code: 'sandbox.QUOTA_EXCEEDED',
        error: 'limit reached',
        hint: 'Wait and retry',
        retryable: true,
        http: 429,
        details: { limit: 10 },
        next_actions: ['sandbox_greet({ name: "retry" })'],
      })

      const nsErr = (await server.dispatcher.dispatch(
        'sandbox_fail_namespaced',
        {},
      )) as ErrorResponse
      expect(nsErr).toMatchObject({
        ok: false,
        code: 'sandbox.QUOTA_EXCEEDED',
        error: 'namespaced limit reached',
      })

      const coreErr = (await server.dispatcher.dispatch('sandbox_fail_core', {})) as ErrorResponse
      expect(coreErr).toMatchObject({
        ok: false,
        code: 'BAD_ARGUMENT',
        error: 'bad input',
      })

      const fakeSession = new FakeSession({ id: 'sess-iso-1' })
      server.sessions.register(new FakeTransport({ session: fakeSession }), fakeSession)
      await expect(
        server.dispatcher.dispatch('electron_stop', { sessionId: fakeSession.id }),
      ).resolves.toMatchObject({ ok: true })
      await vi.waitFor(() => {
        expect(endedSessions).toContain(fakeSession.id)
      })
      expect(endingEvents).toEqual([
        { sessionId: fakeSession.id, reason: 'stop', ownsProcess: true },
      ])
      expect(order).toEqual([`ending:${fakeSession.id}`, `end:${fakeSession.id}`])
    } finally {
      await server.close()
      // Second close is idempotent.
      await server.close()
    }

    expect(tornDown).toBe(true)
    expect(host.state).toBe('closed')
  })

  it('rejects forged error codes, cross-plugin codes, and malformed outcomes fail-closed', async () => {
    let nextOutcome: unknown = { ok: false, code: 'trace.BUDGET_EXCEEDED', message: 'spoofed' }
    const fakeHost: IsolatedPluginHost = {
      call(op: string): Promise<never> {
        if (op === 'callTool') return Promise.resolve(nextOutcome as never)
        return Promise.resolve(undefined as never)
      },
      async close() {},
    }

    const plugin = createIsolatedPlugin({
      name: 'untrusted',
      version: '1.0.0',
      errorCodes: {
        LOCAL_ERR: { http: 400, retryable: false, hint: 'Local error.' },
      },
      tools: [
        {
          name: 'probe',
          description: 'Returns controlled outcomes.',
          inputSchema: z.object({}),
          operationType: 'query',
        },
      ],
      host: fakeHost,
    })

    const server = await createServer({
      transports: new TransportRegistry({ transports: [new FakeTransport()] }),
      plugins: [plugin],
      logger: NOOP_LOGGER,
    })

    try {
      // Cross-plugin error code spoofing must fail closed to PLUGIN_HOST_FAILED.
      const crossPlugin = (await server.dispatcher.dispatch('untrusted_probe', {})) as ErrorResponse
      expect(crossPlugin).toMatchObject({
        ok: false,
        code: 'PLUGIN_HOST_FAILED',
        details: { plugin: 'untrusted', tool: 'probe', reportedCode: 'trace.BUDGET_EXCEEDED' },
      })

      // Disallowed core infrastructure error codes cannot be spoofed by isolated plugins.
      nextOutcome = { ok: false, code: 'LAUNCH_FAILED', message: 'forged crash' }
      const spoofedCore = (await server.dispatcher.dispatch('untrusted_probe', {})) as ErrorResponse
      expect(spoofedCore).toMatchObject({
        ok: false,
        code: 'PLUGIN_HOST_FAILED',
        details: { plugin: 'untrusted', tool: 'probe', reportedCode: 'LAUNCH_FAILED' },
      })

      // Nested prototype keys and top-level `error` key are stripped recursively.
      const nestedProto = JSON.parse(
        '{"nested":{"__proto__":{"polluted":true},"ok":1},"error":"spoof"}',
      )
      nextOutcome = { ok: true, data: nestedProto }
      const sanitized = (await server.dispatcher.dispatch(
        'untrusted_probe',
        {},
      )) as SuccessResponse<Record<string, unknown>>
      expect(sanitized.ok).toBe(true)
      expect(sanitized['error']).toBeUndefined()
      expect(
        Object.prototype.hasOwnProperty.call(
          sanitized['nested'] as Record<string, unknown>,
          '__proto__',
        ),
      ).toBe(false)

      // Non-JSON structured-clone values (Map/Date) fail closed to PLUGIN_HOST_FAILED.
      nextOutcome = { ok: true, data: { map: new Map([['a', 1]]) } }
      const mapOutcome = (await server.dispatcher.dispatch('untrusted_probe', {})) as ErrorResponse
      expect(mapOutcome).toMatchObject({ ok: false, code: 'PLUGIN_HOST_FAILED' })

      // Shared-reference Structured-Clone DAG bomb fails closed on node limit without OOM.
      let dag: Record<string, unknown> = { leaf: 1 }
      for (let i = 0; i < 20; i += 1) {
        dag = { a: dag, b: dag }
      }
      nextOutcome = { ok: true, data: dag }
      const dagOutcome = (await server.dispatcher.dispatch('untrusted_probe', {})) as ErrorResponse
      expect(dagOutcome).toMatchObject({ ok: false, code: 'PLUGIN_HOST_FAILED' })

      // Non-object outcome.
      nextOutcome = 'not-an-object'
      const malformed = (await server.dispatcher.dispatch('untrusted_probe', {})) as ErrorResponse
      expect(malformed).toMatchObject({ ok: false, code: 'PLUGIN_HOST_FAILED' })

      // ok: true with non-object data.
      nextOutcome = { ok: true, data: ['array-not-object'] }
      const badData = (await server.dispatcher.dispatch('untrusted_probe', {})) as ErrorResponse
      expect(badData).toMatchObject({ ok: false, code: 'PLUGIN_HOST_FAILED' })

      // ok: true with unserialisable BigInt.
      nextOutcome = { ok: true, data: { count: BigInt(1) } }
      const unserialisable = (await server.dispatcher.dispatch(
        'untrusted_probe',
        {},
      )) as ErrorResponse
      expect(unserialisable).toMatchObject({ ok: false, code: 'PLUGIN_HOST_FAILED' })

      // ok: false without code.
      nextOutcome = { ok: false, code: '' }
      const missingCode = (await server.dispatcher.dispatch('untrusted_probe', {})) as ErrorResponse
      expect(missingCode).toMatchObject({ ok: false, code: 'PLUGIN_HOST_FAILED' })
    } finally {
      await server.close()
    }
  })

  it('defers factory host creation until setup and never spawns a host when config validation fails', async () => {
    const factory = vi.fn(() =>
      makeInProcessHost({
        tools: { ping: () => ({ ok: true, data: { pong: true } }) },
      }),
    )
    const plugin = createIsolatedPlugin({
      name: 'lazy',
      version: '1.0.0',
      configSchema: z.object({ requiredKey: z.string().min(1) }),
      tools: [
        {
          name: 'ping',
          description: 'Ping.',
          inputSchema: z.object({}),
          operationType: 'query',
        },
      ],
      host: factory,
    })

    await expect(
      createServer({
        transports: new TransportRegistry({ transports: [new FakeTransport()] }),
        plugins: [plugin],
        pluginConfigs: { lazy: { requiredKey: '' } },
        logger: NOOP_LOGGER,
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_CONFIG_INVALID' })
    expect(factory).not.toHaveBeenCalled()

    // Two co-resident servers get independent hosts via createInstance().
    const serverA = await createServer({
      transports: new TransportRegistry({ transports: [new FakeTransport()] }),
      plugins: [plugin],
      pluginConfigs: { lazy: { requiredKey: 'a' } },
      logger: NOOP_LOGGER,
    })
    const serverB = await createServer({
      transports: new TransportRegistry({ transports: [new FakeTransport()] }),
      plugins: [plugin],
      pluginConfigs: { lazy: { requiredKey: 'b' } },
      logger: NOOP_LOGGER,
    })
    try {
      expect(factory).toHaveBeenCalledTimes(2)
      const resA = await serverA.dispatcher.dispatch('lazy_ping', {})
      const resB = await serverB.dispatcher.dispatch('lazy_ping', {})
      expect(resA).toMatchObject({ ok: true, pong: true })
      expect(resB).toMatchObject({ ok: true, pong: true })
    } finally {
      await serverA.close()
      await serverB.close()
    }
  })

  it('closes the host and surfaces PLUGIN_HOST_FAILED when remote setup fails', async () => {
    const closeSpy = vi.fn(async () => {})
    const failingHost: IsolatedPluginHost = {
      call(op: string): Promise<never> {
        if (op === 'setup') {
          return Promise.reject(
            Object.assign(new Error('boot failure'), { code: 'HOST_START_FAILED' }),
          )
        }
        return Promise.resolve(undefined as never)
      },
      close: closeSpy,
    }

    const plugin = createIsolatedPlugin({
      name: 'broken',
      version: '1.0.0',
      tools: [
        {
          name: 'noop',
          description: 'No-op.',
          inputSchema: z.object({}),
          operationType: 'query',
        },
      ],
      host: failingHost,
    })

    await expect(
      createServer({
        transports: new TransportRegistry({ transports: [new FakeTransport()] }),
        plugins: [plugin],
        logger: NOOP_LOGGER,
      }),
    ).rejects.toMatchObject({
      code: 'PLUGIN_HOST_FAILED',
      details: { plugin: 'broken', hostErrorCode: 'HOST_START_FAILED' },
    })
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('validates positive timeout configuration upfront', () => {
    const host = makeInProcessHost({ tools: {} })
    expect(() =>
      createIsolatedPlugin({
        name: 'badtimeout',
        version: '1.0.0',
        tools: [],
        host,
        callTimeoutMs: 0,
      }),
    ).toThrow(/callTimeoutMs must be an integer between 1 and 2147483647/)
    expect(() =>
      createIsolatedPlugin({
        name: 'badtimeout',
        version: '1.0.0',
        tools: [],
        host,
        setupTimeoutMs: -5,
      }),
    ).toThrow(/setupTimeoutMs must be an integer between 1 and 2147483647/)
    expect(() =>
      createIsolatedPlugin({
        name: 'badtimeout',
        version: '1.0.0',
        tools: [],
        host,
        teardownTimeoutMs: 1.5,
      }),
    ).toThrow(/teardownTimeoutMs must be an integer between 1 and 2147483647/)
    expect(() =>
      createIsolatedPlugin({
        name: 'badtimeout',
        version: '1.0.0',
        tools: [],
        host,
        callTimeoutMs: 2_147_483_648,
      }),
    ).toThrow(/callTimeoutMs must be an integer between 1 and 2147483647/)
  })

  it('blocks prototype key dispatch in createIsolatedPluginHandlers', async () => {
    const handlers = createIsolatedPluginHandlers({
      tools: {
        safe: () => ({ ok: true, data: { ok: true } }),
      },
    })
    const controller = new AbortController()
    const outcome = await handlers.callTool(
      { tool: 'constructor', args: {} },
      { signal: controller.signal },
    )
    expect(outcome).toMatchObject({ ok: false, code: 'NOT_IMPLEMENTED' })
  })

  it('runs a real worker_threads plugin, maps timeout/cancel/crash, and recovers under restartPolicy', async () => {
    const plugin = createIsolatedPlugin({
      name: 'workerplug',
      version: '1.0.0',
      configSchema: z.object({ prefix: z.string().default('worker:') }).default({
        prefix: 'worker:',
      }),
      callTimeoutMs: 2_000,
      tools: [
        {
          name: 'echo',
          description: 'Echoes text from an isolated Node worker thread.',
          inputSchema: z.object({ text: z.string() }),
          operationType: 'query',
        },
        {
          name: 'hang',
          description: 'Hangs until aborted or timed out.',
          inputSchema: z.object({}),
          operationType: 'query',
        },
        {
          name: 'crash',
          description: 'Exits the worker thread abruptly.',
          inputSchema: z.object({}),
          operationType: 'command',
        },
      ],
      host: (config) =>
        createHost<IsolatedPluginContract, unknown>({
          transport: workerThreadTransport({ entry: WORKER_FIXTURE }),
          operations: ISOLATED_PLUGIN_OPERATIONS,
          start: { payload: () => config },
          onExit: restartPolicy({ maxRestarts: 2, backoffMs: [20, 40] }),
        }),
    })

    const server = await createServer({
      transports: new TransportRegistry({ transports: [new FakeTransport()] }),
      plugins: [plugin],
      pluginConfigs: { workerplug: { prefix: 'iso:' } },
      logger: NOOP_LOGGER,
    })

    try {
      const echoed = (await server.dispatcher.dispatch('workerplug_echo', {
        text: 'hello',
      })) as SuccessResponse<{ echoed: string }>
      expect(echoed).toMatchObject({ ok: true, echoed: 'iso:hello' })

      // Per-call timeout maps HOST_CALL_TIMEOUT -> OPERATION_TIMEOUT without killing the server.
      const timedOut = (await server.dispatcher.dispatch('workerplug_hang', {})) as ErrorResponse
      expect(timedOut).toMatchObject({
        ok: false,
        code: 'OPERATION_TIMEOUT',
        retryable: true,
      })

      // Caller abort maps HOST_CALL_ABORTED -> OPERATION_CANCELLED.
      const abortController = new AbortController()
      const cancelPromise = server.dispatcher.dispatch(
        'workerplug_hang',
        {},
        { signal: abortController.signal },
      )
      setTimeout(() => abortController.abort(), 30)
      const cancelled = (await cancelPromise) as ErrorResponse
      expect(cancelled).toMatchObject({ ok: false, code: 'OPERATION_CANCELLED' })

      // Worker crash is contained as PLUGIN_HOST_FAILED and the supervisor restarts the worker.
      const crashed = (await server.dispatcher.dispatch('workerplug_crash', {})) as ErrorResponse
      expect(crashed).toMatchObject({
        ok: false,
        code: 'PLUGIN_HOST_FAILED',
        retryable: true,
        details: { plugin: 'workerplug', tool: 'crash', hostErrorCode: 'HOST_EXITED' },
      })

      // Server remains healthy and the restarted worker preserves its validated config via payload.
      const recovered = (await server.dispatcher.dispatch('workerplug_echo', {
        text: 'after-crash',
      })) as SuccessResponse<{ echoed: string }>
      expect(recovered).toMatchObject({ ok: true, echoed: 'iso:after-crash' })
    } finally {
      await server.close()
    }
  })

  it('enforces outputSchema at the boundary and short-circuits pre-aborted signals before IPC', async () => {
    let callCount = 0
    let payload: Record<string, unknown> = { count: 3, extra: 'dropped' }
    const host: IsolatedPluginHost = {
      call(op: string): Promise<never> {
        if (op === 'callTool') {
          callCount += 1
          return Promise.resolve({ ok: true, data: payload } as never)
        }
        return Promise.resolve(undefined as never)
      },
      async close() {},
    }

    const plugin = createIsolatedPlugin({
      name: 'typed',
      version: '1.0.0',
      tools: [
        {
          name: 'count',
          description: 'Returns a schema-validated count.',
          inputSchema: z.object({}),
          outputSchema: z.object({ count: z.number().int() }),
          operationType: 'query',
        },
      ],
      host,
    })

    const server = await createServer({
      transports: new TransportRegistry({ transports: [new FakeTransport()] }),
      plugins: [plugin],
      logger: NOOP_LOGGER,
    })

    try {
      // Valid payload passes and Zod strips undeclared keys.
      const valid = (await server.dispatcher.dispatch('typed_count', {})) as SuccessResponse<
        Record<string, unknown>
      >
      expect(valid).toMatchObject({ ok: true, count: 3 })
      expect(valid['extra']).toBeUndefined()

      // Schema violation fails closed to PLUGIN_HOST_FAILED.
      payload = { count: 'not-a-number' }
      const invalid = (await server.dispatcher.dispatch('typed_count', {})) as ErrorResponse
      expect(invalid).toMatchObject({ ok: false, code: 'PLUGIN_HOST_FAILED' })

      // Pre-aborted signal returns OPERATION_CANCELLED without invoking host.call.
      const beforeCalls = callCount
      const aborted = new AbortController()
      aborted.abort()
      const cancelled = (await server.dispatcher.dispatch(
        'typed_count',
        {},
        { signal: aborted.signal },
      )) as ErrorResponse
      expect(cancelled).toMatchObject({ ok: false, code: 'OPERATION_CANCELLED' })
      expect(callCount).toBe(beforeCalls)
    } finally {
      await server.close()
    }
  })

  it('handles setup/teardown races, rejects double setup, and skips remote teardown when host is not running', async () => {
    let resolveSetup: () => void = () => {}
    const closeSpy = vi.fn(async () => {})
    const callSpy = vi.fn((op: string): Promise<never> => {
      if (op === 'setup') {
        return new Promise<never>((resolve) => {
          resolveSetup = () => resolve(undefined as never)
        })
      }
      return Promise.resolve(undefined as never)
    })
    const onSessionEndingSpy = vi.fn(() => () => {})
    const onSessionEndSpy = vi.fn(() => () => {})

    const racingPlugin = createIsolatedPlugin({
      name: 'racer',
      version: '1.0.0',
      tools: [
        {
          name: 'noop',
          description: 'No-op.',
          inputSchema: z.object({}),
          operationType: 'query',
        },
      ],
      host: {
        call: callSpy,
        close: closeSpy,
        state: 'stopped',
      },
    })

    const setupPromise = racingPlugin.setup?.(
      {},
      { onSessionEnding: onSessionEndingSpy, onSessionEnd: onSessionEndSpy },
    )
    // Teardown fires while setup is still in flight; remote teardown is skipped because host isn't ready.
    await racingPlugin.teardown?.()
    resolveSetup()
    await setupPromise

    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(onSessionEndingSpy).not.toHaveBeenCalled()
    expect(onSessionEndSpy).not.toHaveBeenCalled()
    expect(callSpy.mock.calls.map(([op]) => op)).toEqual(['setup'])

    // Second setup on a non-factory single-server plugin fails closed.
    await expect(racingPlugin.setup?.({})).rejects.toMatchObject({ code: 'PLUGIN_HOST_FAILED' })

    // Running host that later enters 'fatal' state skips remote teardown RPC on close.
    const fatalCalls: string[] = []
    const fatalHost = {
      state: 'running',
      call(op: string): Promise<never> {
        fatalCalls.push(op)
        return Promise.resolve(undefined as never)
      },
      close: vi.fn(async () => {}),
    }
    const fatalPlugin = createIsolatedPlugin({
      name: 'fatalplug',
      version: '1.0.0',
      tools: [],
      host: fatalHost,
    })
    await fatalPlugin.setup?.({})
    fatalHost.state = 'fatal'
    await fatalPlugin.teardown?.()
    expect(fatalCalls).toEqual(['setup'])
    expect(fatalHost.close).toHaveBeenCalledTimes(1)
  })

  it('runs setup idempotently in createIsolatedPluginHandlers when initialConfig is supplied', async () => {
    const seenConfigs: unknown[] = []
    const handlers = createIsolatedPluginHandlers(
      {
        setup: (config) => {
          seenConfigs.push(config)
        },
        tools: {
          read: () => ({ ok: true, data: { initCount: seenConfigs.length } }),
        },
      },
      { initialConfig: { env: 'prod' } },
    )
    const ctx = { signal: new AbortController().signal }
    // Calling callTool directly (as happens right after a supervisor crash-restart) runs setup once.
    const first = await handlers.callTool({ tool: 'read', args: {} }, ctx)
    expect(first).toEqual({ ok: true, data: { initCount: 1 } })
    // A subsequent setup RPC does not double-initialize.
    await handlers.setup({ env: 'prod' }, ctx)
    expect(seenConfigs).toEqual([{ env: 'prod' }])
  })

  it('propagates onSessionEnding RPC errors to SessionManager so failures are logged without blocking disconnect', async () => {
    const warnings: Array<{ msg: string; fields?: unknown }> = []
    const logger = {
      debug: () => {},
      info: () => {},
      warn: (msg: string, fields?: unknown) => {
        warnings.push({ msg, fields })
      },
      error: () => {},
    }
    const host = makeInProcessHost({
      tools: {},
      onSessionEnding: () => {
        throw new Error('isolated cleanup boom')
      },
    })
    const plugin = createIsolatedPlugin({
      name: 'erriso',
      version: '1.0.0',
      tools: [],
      host,
    })

    const server = await createServer({
      transports: new TransportRegistry({ transports: [new FakeTransport()] }),
      plugins: [plugin],
      logger,
    })

    try {
      const fakeSession = new FakeSession({ id: 'iso-fail-ending', ownsProcess: false })
      server.sessions.register(new FakeTransport({ session: fakeSession }), fakeSession)
      await expect(
        server.dispatcher.dispatch('electron_detach', { sessionId: fakeSession.id }),
      ).resolves.toMatchObject({ ok: true, detached: true })
      expect(fakeSession.detachCount).toBe(1)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.msg).toContain('onSessionEnding listener failed')
      expect(warnings[0]?.fields).toMatchObject({
        sessionId: 'iso-fail-ending',
        error: 'isolated cleanup boom',
      })
    } finally {
      await server.close()
    }
  })
})
