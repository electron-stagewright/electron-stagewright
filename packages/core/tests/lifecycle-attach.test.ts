/**
 * Unit tests for `electron_attach` / `electron_inject`. These run against the
 * real transport implementations: attach exercises the default CDP transport's
 * honest failure mode against a dead endpoint, and inject exercises an
 * Injector transport with process/network dependencies stubbed so the test never
 * signals an arbitrary local pid.
 */

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { type ErrorResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import type { ProgressReporter } from '../src/tools/types.js'
import { attachTool, injectTool } from '../src/tools/lifecycle/index.js'
import { InjectorTransport } from '../src/transports/injector.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

function setup(transports?: TransportRegistry) {
  const sessions = new SessionManager()
  const dispatcher = new Dispatcher({
    sessions,
    ...(transports !== undefined ? { transports } : {}),
  })
  dispatcher.registerAll([attachTool, injectTool])
  return { dispatcher, sessions }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('electron_attach (default transport)', () => {
  it('returns the selected transport capability matrix on success', async () => {
    const transport = new FakeTransport({
      id: 'cdp',
      session: new FakeSession({ id: 'attached', transport: 'cdp' }),
    })
    const { dispatcher } = setup(new TransportRegistry({ transports: [transport] }))

    const res = await dispatcher.dispatch('electron_attach', { port: 9222 })
    expect(res).toMatchObject({
      ok: true,
      session_id: 'attached',
      transport: 'cdp',
      capabilities: transport.capabilities,
    })
  })

  it('reports delayed semantic phases through the dispatch progress reporter', async () => {
    vi.useFakeTimers()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const transport = new FakeTransport({
      id: 'cdp',
      session: new FakeSession({ id: 'attached', transport: 'cdp' }),
    })
    vi.spyOn(transport, 'attach').mockImplementation(async () => {
      await gate
      return transport.session
    })
    const phases: string[] = []
    const progress: ProgressReporter = {
      enabled: true,
      report: () => false,
      phase(message) {
        phases.push(message)
        return true
      },
    }
    const { dispatcher } = setup(new TransportRegistry({ transports: [transport] }))

    const pending = dispatcher.dispatch('electron_attach', { port: 9222 }, { progress })
    await vi.advanceTimersByTimeAsync(249)
    expect(phases).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(phases).toEqual(['Connecting to Electron CDP endpoint'])

    release()
    await expect(pending).resolves.toMatchObject({ ok: true, session_id: 'attached' })
    expect(phases).toEqual(['Connecting to Electron CDP endpoint', 'Registering Electron session'])
  })

  it('rejects a missing attach target with BAD_ARGUMENT before choosing a transport', async () => {
    const { dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_attach', {})
    expect((res as ErrorResponse).code).toBe('BAD_ARGUMENT')
  })

  it('rejects pid-only attach before choosing CDP (use electron_inject instead)', async () => {
    const { dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_attach', { pid: 1234 })
    expect((res as ErrorResponse).code).toBe('BAD_ARGUMENT')
  })

  it('rejects remote CDP hosts with BAD_ARGUMENT', async () => {
    const { dispatcher } = setup()
    const byHost = await dispatcher.dispatch('electron_attach', { port: 9222, host: 'example.com' })
    const byUrl = await dispatcher.dispatch('electron_attach', {
      cdpUrl: 'ws://example.com:9222/devtools/browser/abc',
    })
    expect((byHost as ErrorResponse).code).toBe('BAD_ARGUMENT')
    expect((byUrl as ErrorResponse).code).toBe('BAD_ARGUMENT')
  })

  it('surfaces CDP_DISCONNECTED against a dead endpoint rather than faking success', async () => {
    const { dispatcher } = setup()
    // Port 1 (tcpmux) is reserved and never serves a CDP endpoint, so the
    // discovery probe fails fast and deterministically — unlike 9222, which a
    // developer machine may genuinely have a DevTools endpoint listening on.
    const res = await dispatcher.dispatch('electron_attach', { port: 1 })
    expect(res.ok).toBe(false)
    expect((res as ErrorResponse).code).toBe('CDP_DISCONNECTED')
    expect((res as ErrorResponse).retryable).toBe(true)
  })
})

describe('electron_inject (default transport)', () => {
  it('surfaces a registered error rather than faking success', async () => {
    const debugged: number[] = []
    const safeInjector = new InjectorTransport({
      debugProcess: (pid) => debugged.push(pid),
      fetchJson: async () => {
        throw new Error('no inspector here')
      },
      pollIntervalMs: 1,
    })
    const { dispatcher } = setup(new TransportRegistry({ transports: [safeInjector] }))

    const res = await dispatcher.dispatch('electron_inject', { pid: 1234, timeoutMs: 1 })
    expect(res.ok).toBe(false)
    expect((res as ErrorResponse).code).toBe('INJECT_FAILED')
    expect((res as ErrorResponse).retryable).toBe(true)
    expect(debugged).toEqual([1234])
  })

  it('rejects a missing pid with BAD_ARGUMENT (Zod)', async () => {
    const { dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_inject', {})
    expect((res as ErrorResponse).code).toBe('BAD_ARGUMENT')
  })
})

describe('failed attached-session initialization', () => {
  it.each(['electron_attach', 'electron_inject'])(
    '%s disconnects without stopping the existing app',
    async (tool) => {
      const session = new FakeSession({
        id: 'existing',
        windowsError: new Error('discovery failed'),
      })
      const transport = new FakeTransport({ session })
      const { dispatcher, sessions } = setup(new TransportRegistry({ transports: [transport] }))
      const response = await dispatcher.dispatch(
        tool,
        tool === 'electron_attach' ? { port: 9222 } : { pid: 4242 },
      )
      expect(response.ok).toBe(false)
      expect(sessions.size).toBe(0)
      expect(session.detachCount).toBe(1)
      expect(transport.stopCount).toBe(0)
      expect(transport.forceKillCount).toBe(0)
    },
  )

  it('detaches without stopping when registration rejects the session', async () => {
    const session = new FakeSession({ id: 'existing' })
    const transport = new FakeTransport({ session })
    const { dispatcher, sessions } = setup(new TransportRegistry({ transports: [transport] }))
    sessions.register(transport, new FakeSession({ id: 'existing' }))
    const response = await dispatcher.dispatch('electron_attach', { port: 9222 })
    expect(response).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(sessions.size).toBe(1)
    expect(session.detachCount).toBe(1)
    expect(transport.stopCount).toBe(0)
  })

  it('preserves the initialization error and leaves no orphan when detach also fails', async () => {
    const session = new FakeSession({
      id: 'existing',
      windowsError: new Error('discovery failed'),
      detachError: new Error('detach failed'),
    })
    const transport = new FakeTransport({ session })
    const { dispatcher, sessions } = setup(new TransportRegistry({ transports: [transport] }))
    const response = await dispatcher.dispatch('electron_attach', { port: 9222 })
    expect(response).toMatchObject({ ok: false, error: 'discovery failed' })
    expect(sessions.size).toBe(0)
    expect(transport.stopCount).toBe(0)
  })
})
