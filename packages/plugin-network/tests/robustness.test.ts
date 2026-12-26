import { FakeSession, fullCapabilities, TestLifecycle } from '@electron-stagewright/testkit'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import networkPlugin, { redactEvents } from '../src/index.js'

const lifecycle = new TestLifecycle()
afterEach(() => lifecycle.cleanup())

describe('plugin-network robustness regressions', () => {
  it('redactEvents handles __proto__ header names without mutating Object.prototype', () => {
    const headers = JSON.parse('{"__proto__":"evil","authorization":"Bearer 123"}') as Record<
      string,
      string
    >
    const [event] = redactEvents(
      [{ method: 'GET', url: 'https://example.test', requestHeaders: headers, timestamp: 1 }],
      new Set(['authorization']),
    )
    expect(event?.requestHeaders?.['authorization']).toBe('[redacted]')
    expect(Object.getPrototypeOf(event?.requestHeaders)).toBeNull()
  })

  it('rejects concurrent network_capture_start calls on the same session', async () => {
    let releaseStart!: () => void
    const session = new FakeSession()
    session.startNetworkCapture = async () =>
      new Promise<void>((resolve) => {
        releaseStart = resolve
      })
    const { server } = await lifecycle.createPluginTestServer(networkPlugin, {
      session,
      capabilities: fullCapabilities(),
    })
    const sessionId = await lifecycle.launch(server)

    const first = server.dispatcher.dispatch('network_capture_start', {
      urls: ['https://api.test'],
      sessionId,
    })
    await Promise.resolve()
    const second = await server.dispatcher.dispatch('network_capture_start', {
      urls: ['https://other.test'],
      sessionId,
    })
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.code).toBe('network.ALREADY_CAPTURING')

    releaseStart()
    expect((await first).ok).toBe(true)
  })

  it('rejects network_stub delayMs above the 60s upper bound', async () => {
    const session = new FakeSession()
    const { server } = await lifecycle.createPluginTestServer(networkPlugin, {
      session,
      capabilities: fullCapabilities(),
    })
    await lifecycle.launch(server)

    const res = await server.dispatcher.dispatch('network_stub', {
      urls: ['https://api.test'],
      status: 200,
      delayMs: 3_000_000_000,
    })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('BAD_ARGUMENT')
  })
})
