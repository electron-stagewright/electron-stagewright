import { describe, expect, it } from 'vite-plus/test'

import { PROTOCOL_VERSION } from '../src/protocol.js'
import { serveHost, type HostPort } from '../src/serve.js'

interface PingOps {
  ping(): Promise<string>
}

describe('serveHost cleanup regressions', () => {
  it('removes uncaughtExceptionMonitor listener when serveHost stops', async () => {
    const before = process.listenerCount('uncaughtExceptionMonitor')
    let onMsg: ((raw: unknown) => void) | undefined
    const sent: unknown[] = []
    let closed = false
    const port: HostPort = {
      post: (message) => {
        sent.push(message)
      },
      onMessage: (listener) => {
        onMsg = listener
      },
      close: () => {
        closed = true
      },
    }

    serveHost<PingOps, undefined>({
      port,
      operations: ['ping'] as const,
      start: () => ({ ping: () => 'pong' }),
      reportCrashes: true,
    })

    expect(process.listenerCount('uncaughtExceptionMonitor')).toBe(before + 1)

    onMsg?.({ type: 'start', version: PROTOCOL_VERSION, payload: undefined })
    await Promise.resolve()
    onMsg?.({ type: 'stop' })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(closed).toBe(true)
    expect(process.listenerCount('uncaughtExceptionMonitor')).toBe(before)
  })
})
