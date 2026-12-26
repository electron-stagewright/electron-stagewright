import {
  FakeSession,
  FakeTransport,
  fullCapabilities,
  TestLifecycle,
} from '@electron-stagewright/testkit'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import ipcPlugin from '../src/index.js'
import { INSTRUMENT_BODY, redactValue } from '../src/instrument.js'

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...callArgs: unknown[]) => Promise<unknown>

const lifecycle = new TestLifecycle()
afterEach(() => lifecycle.cleanup())

describe('plugin-ipc robustness regressions', () => {
  it('redactValue handles circular references and preserves literal __proto__ safely', () => {
    const circular: Record<string, unknown> = { token: 'abc' }
    circular['self'] = circular
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"token":"xyz"}') as unknown

    const redactedCirc = redactValue(circular, new Set(['token'])) as Record<string, unknown>
    expect(redactedCirc['token']).toBe('[redacted]')
    expect(redactedCirc['self']).toBe('[Circular]')

    const redactedProto = redactValue(protoPayload, new Set(['token'])) as Record<string, unknown>
    expect(Object.getPrototypeOf(redactedProto)).toBeNull()
    expect(redactedProto['token']).toBe('[redacted]')
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('INSTRUMENT_BODY invoke catches synchronous throws from ipcMain handlers', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>([
      [
        'boom',
        () => {
          throw new Error('sync explosion')
        },
      ],
    ])
    const fakeElectron = {
      ipcMain: {
        _invokeHandlers: handlers,
        handle: () => undefined,
        on: () => undefined,
      },
    }
    const run = new AsyncFunction('electronApp', 'arg', INSTRUMENT_BODY)
    const res = (await run(fakeElectron, { op: 'invoke', channel: 'boom', args: [] })) as {
      ok: boolean
      error?: string
    }
    expect(res.ok).toBe(false)
    expect(res.error).toContain('sync explosion')
  })

  it('ipc_main_stub returns NOT_RUNNING when the session ends while set is in flight', async () => {
    let signalSetStarted!: () => void
    const setStarted = new Promise<void>((resolve) => {
      signalSetStarted = resolve
    })
    let resolveEval!: (value: unknown) => void
    const restoreCalls: unknown[] = []
    const session = new FakeSession({
      evaluate: async (_target, _body, arg) => {
        const req = arg as { op?: string }
        if (req.op === 'set') {
          signalSetStarted()
          return new Promise((resolve) => {
            resolveEval = resolve
          })
        }
        if (req.op === 'clear') {
          restoreCalls.push(req)
          return { ok: true, restored: 1 }
        }
        return { ok: true }
      },
    })
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      transport: new FakeTransport({
        session,
        capabilities: fullCapabilities({ canAttach: true, supportsMainEval: true }),
      }),
      allowEval: { main: true, renderer: false },
    })
    const attached = (await server.dispatcher.dispatch('electron_attach', {
      port: 9222,
    })) as unknown as { ok: boolean; session_id: string }
    expect(attached.ok).toBe(true)

    const pending = server.dispatcher.dispatch('ipc_main_stub', {
      action: 'set',
      module: 'shell',
      method: 'openExternal',
      response: null,
      sessionId: attached.session_id,
    })
    await setStarted
    const detachPromise = server.dispatcher.dispatch('electron_detach', {
      sessionId: attached.session_id,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    resolveEval({ ok: true, stubbed: 'shell.openExternal' })

    const [res] = await Promise.all([pending, detachPromise])
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('NOT_RUNNING')
    expect(restoreCalls.length).toBeGreaterThanOrEqual(1)
  })
})
