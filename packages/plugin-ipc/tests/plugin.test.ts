/**
 * Integration tests for the IPC plugin (ADR-010) loaded into a real server. The session transport
 * is a FakeTransport whose `evaluate('main', …)` SIMULATES the main-process __swIpc state (install /
 * read / invoke / stop / stub), so the plugin's orchestration — allowlist, the main eval gate,
 * per-session capture state, error envelopes, redaction — is exercised without launching Electron.
 * The real INSTRUMENT_BODY shim is covered by the gated real-Electron smoke.
 */

import type {
  EvalPolicy,
  ProgressReporter,
  ProgressUpdate,
  StagewrightServer,
  TransportSession,
} from '@electron-stagewright/core'
import {
  FakeSession,
  FakeTransport,
  type FakeEvaluate,
  TestLifecycle,
} from '@electron-stagewright/testkit'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import packageJson from '../package.json' with { type: 'json' }
import ipcPlugin from '../src/index.js'

type AllowEvalOption = boolean | EvalPolicy
const lifecycle = new TestLifecycle()

/** A JS stand-in for the main-process __swIpc state, driven by the same ops the real shim handles. */
function fakeMain(): FakeEvaluate {
  const state: {
    installed: boolean
    owner: string | null
    allow: string[]
    events: unknown[]
    stubs: Record<string, unknown>
  } = { installed: false, owner: null, allow: [], events: [], stubs: {} }
  // Pretend the app registered an ipcMain.handle('save', …) handler.
  const handlers: Record<string, (...a: unknown[]) => unknown> = {
    save: (payload) => ({ saved: payload }),
  }
  return async (_target, _body, arg) => {
    const a = arg as {
      op: string
      owner?: string
      allow?: string[]
      channel?: string
      args?: unknown[]
      response?: unknown
    }
    switch (a.op) {
      case 'install':
        Object.assign(state, {
          installed: true,
          owner: a.owner ?? null,
          allow: a.allow ?? [],
          events: [],
          stubs: {},
        })
        return { installed: true, channels: state.allow }
      case 'read':
        return { installed: state.installed, events: state.events.slice() }
      case 'stop': {
        if (a.owner !== undefined && state.installed && state.owner !== a.owner) {
          return { stopped: false, events: 0 }
        }
        const n = state.events.length
        state.installed = false
        state.owner = null
        state.events = []
        state.stubs = {}
        return { stopped: true, events: n }
      }
      case 'stub':
        state.stubs[a.channel as string] = a.response
        return { ok: true, stubbed: a.channel }
      case 'invoke': {
        const channel = a.channel as string
        const stubbed = Object.prototype.hasOwnProperty.call(state.stubs, channel)
        const handler = handlers[channel]
        if (!stubbed && handler === undefined) return { ok: false, error: 'no handler' }
        let result: unknown
        if (stubbed) result = state.stubs[channel]
        else if (handler !== undefined) result = handler(...(a.args ?? []))
        if (state.installed && state.allow.includes(channel)) {
          state.events.push({ channel, type: 'invoke', args: a.args ?? [], ok: true, ms: 0, ts: 0 })
        }
        return { ok: true, result }
      }
      default:
        return { ok: false, error: 'unknown op' }
    }
  }
}

/**
 * A transport that hands out a fresh session on each launch (the shared FakeTransport returns the
 * same session every time), so ONE server can drive several concurrent sessions — the multi-session
 * scenario. Each session carries its own simulated `__swIpc` via its own `fakeMain()`, exactly as
 * two real Electron apps would.
 */
class MultiSessionFakeTransport extends FakeTransport {
  readonly #queue: FakeSession[]
  constructor(sessions: readonly FakeSession[]) {
    super(sessions[0] !== undefined ? { session: sessions[0] } : {})
    this.#queue = [...sessions]
  }
  override async launch(): Promise<TransportSession> {
    const next = this.#queue.shift()
    if (next === undefined) throw new Error('MultiSessionFakeTransport: no more sessions queued')
    return next
  }
}

async function launch(
  server: StagewrightServer,
  opts: { allowMultiple?: boolean } = {},
): Promise<string> {
  // electron_launch refuses a second concurrent session unless allowMultiple is set — pass it when a
  // test drives more than one app on the same server.
  return lifecycle.launch(server, opts)
}

afterEach(async () => {
  vi.useRealTimers()
  await lifecycle.cleanup()
})
async function open(
  opts: { allowEval: AllowEvalOption } = { allowEval: true },
): Promise<StagewrightServer> {
  const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
    session: new FakeSession({ evaluate: fakeMain() }),
    allowEval: opts.allowEval,
  })
  return server
}
async function openMulti(
  sessions: readonly FakeSession[],
  opts: { allowEval: AllowEvalOption } = { allowEval: true },
): Promise<StagewrightServer> {
  const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
    transport: new MultiSessionFakeTransport(sessions),
    allowEval: opts.allowEval,
  })
  return server
}
/** A single-session server whose ipc plugin is loaded with `ipcConfig` (e.g. `{ invokeAllow }`). */
async function openWithConfig(
  ipcConfig: Record<string, unknown>,
  opts: { allowEval: AllowEvalOption } = { allowEval: true },
): Promise<StagewrightServer> {
  const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
    session: new FakeSession({ evaluate: fakeMain() }),
    allowEval: opts.allowEval,
    pluginConfigs: { ipc: ipcConfig },
  })
  return server
}

describe('ipc plugin (in-process, simulated main)', () => {
  it('advertises the package version through plugin introspection', async () => {
    const server = await open()
    expect(await server.dispatcher.dispatch('electron_plugins', {})).toMatchObject({
      ok: true,
      plugins: [{ name: 'ipc', version: packageJson.version }],
    })
  })

  it('captures an invoked channel, reads it back, then stops', async () => {
    const server = await open()
    const sessionId = await launch(server)

    expect(
      await server.dispatcher.dispatch('ipc_capture_start', { sessionId, channels: ['save'] }),
    ).toMatchObject({
      ok: true,
      capturing: true,
      channels: ['save'],
    })
    expect(
      await server.dispatcher.dispatch('ipc_invoke', {
        sessionId,
        channel: 'save',
        args: [{ name: 'a' }],
      }),
    ).toMatchObject({ ok: true, result: { saved: { name: 'a' } } })
    expect(await server.dispatcher.dispatch('ipc_captured', { sessionId })).toMatchObject({
      ok: true,
      count: 1,
      events: [{ channel: 'save', type: 'invoke', args: [{ name: 'a' }] }],
    })
    expect(await server.dispatcher.dispatch('ipc_capture_stop', { sessionId })).toMatchObject({
      ok: true,
      stopped: true,
      events: 1,
    })
  })

  it('reports bounded elapsed progress for an invoke with a timeout', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const main = fakeMain()
    const evaluate: FakeEvaluate = async (target, body, arg) => {
      if ((arg as { op?: string } | undefined)?.op === 'invoke') await gate
      return main(target, body, arg)
    }
    let clock = 0
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session: new FakeSession({ evaluate }),
      allowEval: true,
      now: () => clock,
    })
    const sessionId = await launch(server)
    const updates: ProgressUpdate[] = []
    const progress: ProgressReporter = {
      enabled: true,
      report(update) {
        updates.push(update)
        return true
      },
    }
    vi.useFakeTimers()

    const pending = server.dispatcher.dispatch(
      'ipc_invoke',
      { sessionId, channel: 'save', timeoutMs: 1000 },
      { progress },
    )
    await vi.advanceTimersByTimeAsync(249)
    expect(updates).toEqual([])
    clock = 250
    await vi.advanceTimersByTimeAsync(1)
    expect(updates).toEqual([{ progress: 250, total: 1000, message: 'Waiting for IPC handler' }])

    release()
    await expect(pending).resolves.toMatchObject({ ok: true })
  })

  it('stubs an allowlisted channel so invoke returns the canned value', async () => {
    const server = await open()
    const sessionId = await launch(server)
    await server.dispatcher.dispatch('ipc_capture_start', { sessionId, channels: ['save'] })
    expect(
      await server.dispatcher.dispatch('ipc_stub', {
        sessionId,
        channel: 'save',
        response: { stubbed: true },
      }),
    ).toMatchObject({ ok: true, stubbed: 'save' })
    expect(
      await server.dispatcher.dispatch('ipc_invoke', { sessionId, channel: 'save' }),
    ).toMatchObject({
      ok: true,
      result: { stubbed: true },
    })
  })

  it('requires main eval for instrumentation', async () => {
    const server = await open({ allowEval: false })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('ipc_capture_start', { sessionId, channels: ['save'] }),
    ).toMatchObject({
      ok: false,
      code: 'ipc.EVAL_REQUIRED',
      error: expect.stringContaining('--allow-eval=main'),
    })
  })

  it('rejects renderer-only eval for main-process instrumentation', async () => {
    const server = await open({ allowEval: { main: false, renderer: true } })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('ipc_capture_start', { sessionId, channels: ['save'] }),
    ).toMatchObject({
      ok: false,
      code: 'ipc.EVAL_REQUIRED',
      error: expect.stringContaining('--allow-eval=main'),
      hint: expect.stringContaining('--allow-eval=main'),
    })
  })

  it('rejects an empty allowlist, reading before a capture, and stubbing a non-allowlisted channel', async () => {
    const server = await open()
    const sessionId = await launch(server)
    // Empty allowlist -> BAD_ARGUMENT (zod min(1)).
    expect(
      await server.dispatcher.dispatch('ipc_capture_start', { sessionId, channels: [] }),
    ).toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
    })
    // captured before a capture started.
    expect(await server.dispatcher.dispatch('ipc_captured', { sessionId })).toMatchObject({
      ok: false,
      code: 'ipc.NOT_CAPTURING',
    })
    // stub a channel outside the allowlist.
    await server.dispatcher.dispatch('ipc_capture_start', { sessionId, channels: ['save'] })
    expect(
      await server.dispatcher.dispatch('ipc_stub', { sessionId, channel: 'other', response: 1 }),
    ).toMatchObject({ ok: false, code: 'ipc.CHANNEL_NOT_ALLOWED' })
  })

  it('reports ipc.INVOKE_FAILED when no handler is registered for the channel', async () => {
    const server = await open()
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('ipc_invoke', { sessionId, channel: 'missing' }),
    ).toMatchObject({
      ok: false,
      code: 'ipc.INVOKE_FAILED',
    })
  })

  it('refuses a second capture until the first stops', async () => {
    const server = await open()
    const sessionId = await launch(server)
    await server.dispatcher.dispatch('ipc_capture_start', { sessionId, channels: ['save'] })
    expect(
      await server.dispatcher.dispatch('ipc_capture_start', { sessionId, channels: ['open'] }),
    ).toMatchObject({
      ok: false,
      code: 'ipc.ALREADY_CAPTURING',
    })
  })

  it('a session that never started a capture reports NOT_CAPTURING, even across servers', async () => {
    // Two servers in one process share the module-level capture registry, but it is keyed by the
    // unique session id: capturing server A's session must not make server B's untouched session
    // look like it is capturing. Per-session keying prevents this live cross-server report leak;
    // lifecycle/config are still process-global, so independent servers belong in separate processes.
    const serverA = await open()
    const idA = await launch(serverA)
    await serverA.dispatcher.dispatch('ipc_capture_start', { sessionId: idA, channels: ['save'] })

    const serverB = await open()
    const idB = await launch(serverB)
    expect(idB).not.toBe(idA)
    // Scoped reporting: server A's capture does NOT leak into server B's error details, even though
    // the registry is process-global — capturing is filtered to the caller server's own sessions.
    expect(await serverB.dispatcher.dispatch('ipc_captured', { sessionId: idB })).toMatchObject({
      ok: false,
      code: 'ipc.NOT_CAPTURING',
      details: { sessionId: idB, capturing: [] },
    })
  })

  it('a session that never started a capture cannot stub, even across servers', async () => {
    const serverA = await open()
    const idA = await launch(serverA)
    await serverA.dispatcher.dispatch('ipc_capture_start', { sessionId: idA, channels: ['save'] })

    const serverB = await open()
    const idB = await launch(serverB)
    expect(
      await serverB.dispatcher.dispatch('ipc_stub', {
        sessionId: idB,
        channel: 'save',
        response: 1,
      }),
    ).toMatchObject({
      ok: false,
      code: 'ipc.NOT_CAPTURING',
    })
  })
})

describe('ipc plugin (multi-session, simulated main)', () => {
  /** Two independent simulated-main sessions to drive concurrently on ONE server. */
  function twoSessions(): [FakeSession, FakeSession] {
    return [
      new FakeSession({ id: 'sess-a', evaluate: fakeMain() }),
      new FakeSession({ id: 'sess-b', evaluate: fakeMain() }),
    ]
  }

  it('captures two sessions independently and concurrently', async () => {
    const server = await openMulti(twoSessions())
    const idA = await launch(server, { allowMultiple: true })
    const idB = await launch(server, { allowMultiple: true })
    expect(idA).not.toBe(idB)

    // Both capture at once — starting the second does NOT trip ALREADY_CAPTURING.
    expect(
      await server.dispatcher.dispatch('ipc_capture_start', { sessionId: idA, channels: ['save'] }),
    ).toMatchObject({ ok: true, capturing: true })
    expect(
      await server.dispatcher.dispatch('ipc_capture_start', { sessionId: idB, channels: ['save'] }),
    ).toMatchObject({ ok: true, capturing: true })

    // Invoke on each; the captured events stay isolated per session.
    await server.dispatcher.dispatch('ipc_invoke', {
      sessionId: idA,
      channel: 'save',
      args: [{ n: 'a' }],
    })
    await server.dispatcher.dispatch('ipc_invoke', {
      sessionId: idB,
      channel: 'save',
      args: [{ n: 'b' }],
    })
    expect(await server.dispatcher.dispatch('ipc_captured', { sessionId: idA })).toMatchObject({
      ok: true,
      count: 1,
      events: [{ channel: 'save', args: [{ n: 'a' }] }],
    })
    expect(await server.dispatcher.dispatch('ipc_captured', { sessionId: idB })).toMatchObject({
      ok: true,
      count: 1,
      events: [{ channel: 'save', args: [{ n: 'b' }] }],
    })

    // Stopping A leaves B capturing and readable.
    expect(await server.dispatcher.dispatch('ipc_capture_stop', { sessionId: idA })).toMatchObject({
      ok: true,
      stopped: true,
    })
    expect(await server.dispatcher.dispatch('ipc_captured', { sessionId: idA })).toMatchObject({
      ok: false,
      code: 'ipc.NOT_CAPTURING',
    })
    expect(await server.dispatcher.dispatch('ipc_captured', { sessionId: idB })).toMatchObject({
      ok: true,
      count: 1,
    })
  })

  it('judges ALREADY_CAPTURING per session, not globally', async () => {
    const server = await openMulti(twoSessions())
    const idA = await launch(server, { allowMultiple: true })
    const idB = await launch(server, { allowMultiple: true })
    await server.dispatcher.dispatch('ipc_capture_start', { sessionId: idA, channels: ['save'] })
    // Starting a DIFFERENT session while A captures is allowed.
    expect(
      await server.dispatcher.dispatch('ipc_capture_start', { sessionId: idB, channels: ['save'] }),
    ).toMatchObject({ ok: true, capturing: true })
    // Re-starting the SAME session still trips ALREADY_CAPTURING, naming it.
    expect(
      await server.dispatcher.dispatch('ipc_capture_start', { sessionId: idA, channels: ['open'] }),
    ).toMatchObject({
      ok: false,
      code: 'ipc.ALREADY_CAPTURING',
      details: { sessionId: idA },
    })
  })

  it('lists the capturing sessions in NOT_CAPTURING details so the agent can retarget', async () => {
    const server = await openMulti(twoSessions())
    const idA = await launch(server, { allowMultiple: true })
    const idB = await launch(server, { allowMultiple: true })
    await server.dispatcher.dispatch('ipc_capture_start', { sessionId: idA, channels: ['save'] })
    // B never started a capture; the error names B and lists A as the one capturing.
    expect(await server.dispatcher.dispatch('ipc_captured', { sessionId: idB })).toMatchObject({
      ok: false,
      code: 'ipc.NOT_CAPTURING',
      details: { sessionId: idB, capturing: [idA] },
    })
  })

  it('returns captured events that survive a JSON round-trip', async () => {
    // invariant A1: the per-session split must not leak a Map/Set into the wire payload.
    const server = await openMulti(twoSessions())
    const idA = await launch(server)
    await server.dispatcher.dispatch('ipc_capture_start', { sessionId: idA, channels: ['save'] })
    await server.dispatcher.dispatch('ipc_invoke', {
      sessionId: idA,
      channel: 'save',
      args: [{ n: 'a' }],
    })
    const read = (await server.dispatcher.dispatch('ipc_captured', { sessionId: idA })) as {
      ok: boolean
      events?: unknown
    }
    expect(read.ok).toBe(true)
    expect(JSON.parse(JSON.stringify(read.events))).toEqual(read.events)
  })
})

describe('ipc plugin (invoke allowlist, simulated main)', () => {
  it('allows an invoke whose channel is in invokeAllow', async () => {
    const server = await openWithConfig({ invokeAllow: ['save'] })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('ipc_invoke', {
        sessionId,
        channel: 'save',
        args: [{ n: 1 }],
      }),
    ).toMatchObject({ ok: true, result: { saved: { n: 1 } } })
  })

  it('blocks an invoke whose channel is not in invokeAllow, before the main round-trip', async () => {
    const server = await openWithConfig({ invokeAllow: ['save'] })
    const sessionId = await launch(server)
    // 'other' has no handler in fakeMain; were the allowlist not enforced first this would surface
    // INVOKE_FAILED. CHANNEL_NOT_ALLOWED proves the guard short-circuits before the eval round-trip.
    expect(
      await server.dispatcher.dispatch('ipc_invoke', { sessionId, channel: 'other' }),
    ).toMatchObject({
      ok: false,
      code: 'ipc.CHANNEL_NOT_ALLOWED',
      details: { channel: 'other', allowed: ['save'] },
    })
  })

  it('blocks every invoke when invokeAllow is empty', async () => {
    const server = await openWithConfig({ invokeAllow: [] })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('ipc_invoke', { sessionId, channel: 'save' }),
    ).toMatchObject({ ok: false, code: 'ipc.CHANNEL_NOT_ALLOWED', details: { allowed: [] } })
  })

  it('leaves invoke unrestricted when invokeAllow is unset', async () => {
    const server = await open()
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('ipc_invoke', { sessionId, channel: 'save' }),
    ).toMatchObject({ ok: true })
  })

  it('keeps the invoke allowlist independent of the capture allowlist', async () => {
    // invokeAllow names only 'other'; capture names only 'save'. Capturing/stubbing 'save' works
    // (capture allowlist), but invoking 'save' is blocked (not in invokeAllow) — the two allowlists
    // do not bleed into each other.
    const server = await openWithConfig({ invokeAllow: ['other'] })
    const sessionId = await launch(server)
    await server.dispatcher.dispatch('ipc_capture_start', { sessionId, channels: ['save'] })
    expect(
      await server.dispatcher.dispatch('ipc_stub', { sessionId, channel: 'save', response: 1 }),
    ).toMatchObject({ ok: true, stubbed: 'save' })
    expect(
      await server.dispatcher.dispatch('ipc_invoke', { sessionId, channel: 'save' }),
    ).toMatchObject({
      ok: false,
      code: 'ipc.CHANNEL_NOT_ALLOWED',
      details: { channel: 'save', allowed: ['other'] },
    })
  })
})

describe('ipc plugin session-ending cleanup (attached & injected sessions)', () => {
  it('evaluates op: stop before electron_detach on an attached session and clears stubs', async () => {
    const ops: string[] = []
    const main = fakeMain()
    const session = new FakeSession({
      id: 'attached-1',
      transport: 'cdp',
      ownsProcess: false,
      evaluate: async (target, body, arg) => {
        ops.push(`eval:${String((arg as { op?: string } | undefined)?.op)}`)
        return main(target, body, arg)
      },
    })
    const origDetach = session.detach.bind(session)
    session.detach = async () => {
      ops.push('detach')
      return origDetach()
    }
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session,
      allowEval: true,
    })
    server.sessions.register(new FakeTransport({ session }), session)

    await server.dispatcher.dispatch('ipc_capture_start', {
      sessionId: session.id,
      channels: ['save'],
    })
    await server.dispatcher.dispatch('ipc_stub', {
      sessionId: session.id,
      channel: 'save',
      response: { stubbed: true },
    })

    expect(
      await server.dispatcher.dispatch('electron_detach', { sessionId: session.id }),
    ).toMatchObject({ ok: true, detached: true })

    expect(ops).toEqual(['eval:install', 'eval:stub', 'eval:stop', 'detach'])
    // Simulating a subsequent read/invoke directly against the still-running app confirms
    // instrumentation was stopped and the stub was cleared before detach.
    expect(await main('main', '', { op: 'read' })).toEqual({ installed: false, events: [] })
    expect(await main('main', '', { op: 'invoke', channel: 'save', args: ['real'] })).toEqual({
      ok: true,
      result: { saved: 'real' },
    })
  })

  it('evaluates op: stop before electron_detach on an injected session', async () => {
    const ops: string[] = []
    const main = fakeMain()
    const session = new FakeSession({
      id: 'injected-1',
      transport: 'injector',
      evaluate: async (target, body, arg) => {
        ops.push(`eval:${String((arg as { op?: string } | undefined)?.op)}`)
        return main(target, body, arg)
      },
    })
    expect(session.ownsProcess).toBe(false)
    const origDetach = session.detach.bind(session)
    session.detach = async () => {
      ops.push('detach')
      return origDetach()
    }
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session,
      allowEval: true,
    })
    server.sessions.register(new FakeTransport({ session }), session)

    await server.dispatcher.dispatch('ipc_capture_start', {
      sessionId: session.id,
      channels: ['save'],
    })
    expect(
      await server.dispatcher.dispatch('electron_detach', { sessionId: session.id }),
    ).toMatchObject({ ok: true, detached: true })

    expect(ops).toEqual(['eval:install', 'eval:stop', 'detach'])
  })

  it('evaluates op: stop before server.close() detaches an attached session', async () => {
    const ops: string[] = []
    const main = fakeMain()
    const session = new FakeSession({
      id: 'attached-close',
      transport: 'cdp',
      ownsProcess: false,
      evaluate: async (target, body, arg) => {
        ops.push(`eval:${String((arg as { op?: string } | undefined)?.op)}`)
        return main(target, body, arg)
      },
    })
    const origDetach = session.detach.bind(session)
    session.detach = async () => {
      ops.push('detach')
      return origDetach()
    }
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session,
      allowEval: true,
    })
    server.sessions.register(new FakeTransport({ session }), session)

    await server.dispatcher.dispatch('ipc_capture_start', {
      sessionId: session.id,
      channels: ['save'],
    })
    await server.close()

    expect(ops).toEqual(['eval:install', 'eval:stop', 'detach'])
  })

  it('does not evaluate op: stop during electron_stop on an owned launched session', async () => {
    const ops: string[] = []
    const main = fakeMain()
    const session = new FakeSession({
      id: 'owned-1',
      ownsProcess: true,
      evaluate: async (target, body, arg) => {
        const op = (arg as { op?: string } | undefined)?.op
        if (op !== undefined) ops.push(op)
        return main(target, body, arg)
      },
    })
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session,
      allowEval: true,
    })
    const sessionId = await launch(server)

    await server.dispatcher.dispatch('ipc_capture_start', { sessionId, channels: ['save'] })
    await server.dispatcher.dispatch('ipc_stub', {
      sessionId,
      channel: 'save',
      response: { stubbed: true },
    })

    expect(await server.dispatcher.dispatch('electron_stop', { sessionId })).toMatchObject({
      ok: true,
      stopped: true,
    })
    expect(ops).toEqual(['install', 'stub'])
  })

  it('still completes electron_detach cleanly when op: stop evaluation fails', async () => {
    const main = fakeMain()
    const session = new FakeSession({
      id: 'attached-broken',
      transport: 'cdp',
      ownsProcess: false,
      evaluate: async (target, body, arg) => {
        if ((arg as { op?: string } | undefined)?.op === 'stop') {
          throw new Error('main process unreachable')
        }
        return main(target, body, arg)
      },
    })
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session,
      allowEval: true,
    })
    server.sessions.register(new FakeTransport({ session }), session)

    await server.dispatcher.dispatch('ipc_capture_start', {
      sessionId: session.id,
      channels: ['save'],
    })

    expect(
      await server.dispatcher.dispatch('electron_detach', { sessionId: session.id }),
    ).toMatchObject({ ok: true, detached: true })
    expect(session.detachCount).toBe(1)
  })

  it('evaluates op: stop on force_kill for a non-owned attached session', async () => {
    const ops: string[] = []
    const main = fakeMain()
    const session = new FakeSession({
      id: 'attached-force-kill',
      transport: 'cdp',
      ownsProcess: false,
      evaluate: async (target, body, arg) => {
        ops.push(`eval:${String((arg as { op?: string } | undefined)?.op)}`)
        return main(target, body, arg)
      },
    })
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session,
      allowEval: true,
    })
    server.sessions.register(new FakeTransport({ session }), session)

    await server.dispatcher.dispatch('ipc_capture_start', {
      sessionId: session.id,
      channels: ['save'],
    })
    await server.dispatcher.dispatch('ipc_stub', {
      sessionId: session.id,
      channel: 'save',
      response: { stubbed: true },
    })

    expect(
      await server.dispatcher.dispatch('electron_stop', { sessionId: session.id, force: true }),
    ).toMatchObject({ ok: true, stopped: true })

    expect(ops).toEqual(['eval:install', 'eval:stub', 'eval:stop'])
    expect(await main('main', '', { op: 'read' })).toEqual({ installed: false, events: [] })
  })

  it('undoes an in-flight ipc_capture_start when onSessionEnding fires mid-install', async () => {
    const ops: string[] = []
    const main = fakeMain()
    let releaseInstall!: () => void
    const session = new FakeSession({
      id: 'attached-race',
      transport: 'cdp',
      ownsProcess: false,
      evaluate: async (target, body, arg) => {
        const op = (arg as { op?: string } | undefined)?.op
        ops.push(`eval:${String(op)}`)
        if (op === 'install') {
          await new Promise<void>((resolve) => {
            releaseInstall = resolve
          })
        }
        return main(target, body, arg)
      },
    })
    const origDetach = session.detach.bind(session)
    session.detach = async () => {
      ops.push('detach')
      return origDetach()
    }
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session,
      allowEval: true,
    })
    server.sessions.register(new FakeTransport({ session }), session)

    const startPromise = server.dispatcher.dispatch('ipc_capture_start', {
      sessionId: session.id,
      channels: ['save'],
    })
    await vi.waitFor(() => {
      expect(ops).toEqual(['eval:install'])
    })

    const detachPromise = server.dispatcher.dispatch('electron_detach', {
      sessionId: session.id,
    })
    await Promise.resolve()
    releaseInstall()

    const [startRes, detachRes] = await Promise.all([startPromise, detachPromise])
    expect(startRes).toMatchObject({ ok: false, code: 'NOT_RUNNING' })
    expect(detachRes).toMatchObject({ ok: true, detached: true })
    expect(ops).toEqual(['eval:install', 'eval:stop', 'detach'])
    expect(await main('main', '', { op: 'read' })).toEqual({ installed: false, events: [] })
  })

  it('does not wipe another session’s capture when an earlier session on the same app stops', async () => {
    const main = fakeMain()
    const sessions = ['stop-a', 'stop-b'].map(
      (id) => new FakeSession({ id, transport: 'cdp', ownsProcess: false, evaluate: main }),
    )
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session: sessions[0] as FakeSession,
      allowEval: true,
    })
    for (const session of sessions) {
      server.sessions.register(new FakeTransport({ session }), session)
      await server.dispatcher.dispatch('ipc_capture_start', {
        sessionId: session.id,
        channels: ['save'],
      })
    }

    expect(
      await server.dispatcher.dispatch('ipc_capture_stop', { sessionId: 'stop-a' }),
    ).toMatchObject({ ok: true, stopped: false })
    expect(await main('main', '', { op: 'read' })).toMatchObject({ installed: true })
  })

  it('does not wipe another active session’s capture when an earlier session on the same app detaches', async () => {
    const sharedMain = fakeMain()
    const sessionA = new FakeSession({
      id: 'shared-a',
      transport: 'cdp',
      ownsProcess: false,
      evaluate: sharedMain,
    })
    const sessionB = new FakeSession({
      id: 'shared-b',
      transport: 'cdp',
      ownsProcess: false,
      evaluate: sharedMain,
    })
    const { server } = await lifecycle.createPluginTestServer(ipcPlugin, {
      session: sessionA,
      allowEval: true,
    })
    server.sessions.register(new FakeTransport({ session: sessionA }), sessionA)
    server.sessions.register(new FakeTransport({ session: sessionB }), sessionB)

    await server.dispatcher.dispatch('ipc_capture_start', {
      sessionId: sessionA.id,
      channels: ['save'],
    })
    await server.dispatcher.dispatch('ipc_capture_start', {
      sessionId: sessionB.id,
      channels: ['save'],
    })
    await server.dispatcher.dispatch('ipc_stub', {
      sessionId: sessionB.id,
      channel: 'save',
      response: { fromB: true },
    })

    expect(
      await server.dispatcher.dispatch('electron_detach', { sessionId: sessionA.id }),
    ).toMatchObject({ ok: true, detached: true })

    // Session B's capture and stub must still be live.
    expect(
      await server.dispatcher.dispatch('ipc_invoke', {
        sessionId: sessionB.id,
        channel: 'save',
        args: ['hello'],
      }),
    ).toMatchObject({ ok: true, result: { fromB: true } })
    expect(
      await server.dispatcher.dispatch('ipc_captured', { sessionId: sessionB.id }),
    ).toMatchObject({ ok: true, count: 1 })
  })
})
