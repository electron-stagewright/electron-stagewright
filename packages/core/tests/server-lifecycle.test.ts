/**
 * Library-level lifecycle: an embedder using createServer() + connectStdio() gets the same
 * host-exit cleanup as the CLI, and a transparent session reconnect drops stored snapshots.
 */

import { PassThrough } from 'node:stream'

import {
  Client,
  InMemoryTransport,
  ReadBuffer,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
  serializeMessage,
  type CallToolResult,
  type ClientOptions,
  type JSONRPCMessage,
  type Transport,
} from '@modelcontextprotocol/client'
import { describe, expect, it, vi } from 'vite-plus/test'
import { z } from 'zod'

import { createCliShutdownController } from '../src/cli.js'
import { makeSuccess } from '../src/errors/envelope.js'
import type { StagewrightPlugin } from '../src/plugins/index.js'
import { NOOP_LOGGER } from '../src/server/logger.js'
import { createServer, type StagewrightServer } from '../src/server/server.js'
import type { Snapshot } from '../src/snapshot/index.js'
import { defineTool } from '../src/tools/types.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

/** Bridge an in-memory Client onto a server's PassThrough stdio streams. */
function createStreamClientTransport(serverIn: PassThrough, serverOut: PassThrough): Transport {
  const readBuffer = new ReadBuffer()
  let closed = false
  const transport: Transport = {
    async start() {
      serverOut.on('data', (chunk: Buffer) => {
        readBuffer.append(chunk)
        let message = readBuffer.readMessage()
        while (message !== null) {
          transport.onmessage?.(message)
          message = readBuffer.readMessage()
        }
      })
      serverOut.on('end', () => {
        void transport.close()
      })
    },
    async send(message: JSONRPCMessage) {
      if (closed) throw new Error('Stream client transport is closed')
      serverIn.write(serializeMessage(message))
    },
    async close() {
      if (closed) return
      closed = true
      serverIn.end()
      transport.onclose?.()
    },
  }
  return transport
}

async function connectStdioClient(server: StagewrightServer, options?: ClientOptions) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  await server.connectStdio({ stdin, stdout })
  const clientTransport = createStreamClientTransport(stdin, stdout)
  const client = new Client({ name: 'stdio-lifecycle-client', version: '0.0.0' }, options)
  await client.connect(clientTransport)
  return { client, stdin, stdout }
}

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

  it('rejects connectStdio when already connected or already closed', async () => {
    const server = await createServer({ logger: NOOP_LOGGER })
    await server.connectStdio({ stdin: new PassThrough(), stdout: new PassThrough() })
    await expect(
      server.connectStdio({ stdin: new PassThrough(), stdout: new PassThrough() }),
    ).rejects.toThrow(/already connected/i)
    await server.close()
    await expect(
      server.connectStdio({ stdin: new PassThrough(), stdout: new PassThrough() }),
    ).rejects.toThrow(/closed/i)

    const embedded = await createServer({ logger: NOOP_LOGGER })
    const [, serverTransport] = InMemoryTransport.createLinkedPair()
    await embedded.mcp.connect(serverTransport)
    await expect(
      embedded.connectStdio({ stdin: new PassThrough(), stdout: new PassThrough() }),
    ).rejects.toThrow(/already connected/i)
    await embedded.close()
  })

  it('detaches stdin listeners on explicit close so no dangling listeners remain', async () => {
    const server = await createServer({ logger: NOOP_LOGGER })
    const stdin = new PassThrough()
    await server.connectStdio({ stdin, stdout: new PassThrough() })
    expect(stdin.listenerCount('end')).toBeGreaterThan(0)
    expect(stdin.listenerCount('close')).toBeGreaterThan(0)

    await server.close()
    expect(stdin.listenerCount('end')).toBe(0)
    expect(stdin.listenerCount('close')).toBe(0)
  })

  it.each([
    {
      label: 'auto 2026-07-28',
      expectedEra: 'modern' as const,
      expectResourceLink: true,
      options: { versionNegotiation: { mode: 'auto' as const } },
    },
    {
      label: 'pinned 2026-07-28',
      expectedEra: 'modern' as const,
      expectResourceLink: true,
      options: { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    },
    {
      label: 'legacy 2025-11-25',
      expectedEra: 'legacy' as const,
      expectResourceLink: true,
      options: {
        versionNegotiation: { mode: 'legacy' as const },
        supportedProtocolVersions: ['2025-11-25'],
      },
    },
    {
      label: 'legacy 2024-11-05',
      expectedEra: 'legacy' as const,
      expectResourceLink: false,
      options: {
        versionNegotiation: { mode: 'legacy' as const },
        supportedProtocolVersions: ['2024-11-05'],
      },
    },
  ])(
    'serves tools, progress, cancellation, and artifact links consistently on $label',
    async ({ expectedEra, expectResourceLink, options }) => {
      let aborted = false
      let cancelEntered!: () => void
      const cancelReady = new Promise<void>((resolve) => {
        cancelEntered = resolve
      })

      const artifactTool = defineTool({
        name: 'test_artifact',
        description: 'Publish a small PNG artifact.',
        inputSchema: z.object({}),
        operationType: 'query',
        handler: async (_args, ctx) => {
          const publication = ctx.artifacts?.publish(
            Buffer.from('png-bytes'),
            'image/png',
            'probe.png',
          )
          return makeSuccess({ ...publication }, { startedAt: ctx.startedAt, now: ctx.now })
        },
      })
      const progressTool = defineTool({
        name: 'test_progress',
        description: 'Emit two progress ticks.',
        inputSchema: z.object({}),
        operationType: 'query',
        handler: async (_args, ctx) => {
          for (const step of [1, 2]) {
            ctx.progress.report({ progress: step, total: 2, message: `step-${step}` })
            await new Promise<void>((resolve) => setImmediate(resolve))
          }
          return makeSuccess({ done: true }, { startedAt: ctx.startedAt, now: ctx.now })
        },
      })
      const cancellableTool = defineTool({
        name: 'test_cancel',
        description: 'Wait until cancelled.',
        inputSchema: z.object({}),
        operationType: 'query',
        handler: async (_args, ctx) =>
          await new Promise((resolve) => {
            ctx.signal?.addEventListener(
              'abort',
              () => {
                aborted = true
                resolve(makeSuccess({ aborted: true }, { startedAt: ctx.startedAt, now: ctx.now }))
              },
              { once: true },
            )
            cancelEntered()
          }),
      })

      const server = await createServer({
        logger: NOOP_LOGGER,
        tools: [artifactTool, progressTool, cancellableTool],
      })
      const initialMcp = server.mcp
      const { client } = await connectStdioClient(server, options)
      try {
        expect(client.getProtocolEra()).toBe(expectedEra)

        // 1. tools/list matches across all protocol revisions.
        const listed = await client.listTools()
        expect(listed.tools.map((t) => t.name)).toEqual([
          'test_artifact',
          'test_cancel',
          'test_progress',
        ])
        // After negotiation, server.mcp reflects the live negotiated McpServer instance.
        expect(server.mcp).not.toBe(initialMcp)

        // 2. Artifact resource_link gating + resources/read.
        const artifactResult = (await client.callTool({
          name: 'test_artifact',
          arguments: {},
        })) as CallToolResult
        const textBlock = artifactResult.content[0] as { type: 'text'; text: string }
        const payload = JSON.parse(textBlock.text) as {
          ok: boolean
          artifact: { uri: string }
        }
        expect(payload.ok).toBe(true)
        const resourceLinks = artifactResult.content.filter((b) => b.type === 'resource_link')
        expect(resourceLinks.length).toBe(expectResourceLink ? 1 : 0)
        const read = await client.readResource({ uri: payload.artifact.uri })
        expect(read.contents[0]).toMatchObject({
          uri: payload.artifact.uri,
          mimeType: 'image/png',
          blob: Buffer.from('png-bytes').toString('base64'),
        })

        // 3. Progress notifications.
        const updates: Array<{
          progress: number
          total?: number | undefined
          message?: string | undefined
        }> = []
        const progressResult = (await client.callTool(
          { name: 'test_progress', arguments: {} },
          { onprogress: (u) => updates.push(u) },
        )) as CallToolResult
        expect(updates).toEqual([
          { progress: 1, total: 2, message: 'step-1' },
          { progress: 2, total: 2, message: 'step-2' },
        ])
        expect(JSON.parse((progressResult.content[0] as { text: string }).text)).toMatchObject({
          ok: true,
          done: true,
        })

        // 4. Request cancellation reaches ctx.signal.
        const controller = new AbortController()
        const pendingCancel = client
          .callTool({ name: 'test_cancel', arguments: {} }, { signal: controller.signal })
          .catch(() => undefined)
        await cancelReady
        controller.abort()
        await pendingCancel
        await vi.waitFor(() => expect(aborted).toBe(true), { timeout: 3000 })
      } finally {
        await client.close().catch(() => undefined)
        await server.closed
      }
    },
  )

  it('handles server/discover probe followed by legacy initialize without re-running plugin setup or duplicating sessions', async () => {
    let setupCalls = 0
    let teardownCalls = 0
    const plugin: StagewrightPlugin = {
      name: 'probetest',
      version: '1.0.0',
      tools: [
        defineTool({
          name: 'ping',
          description: 'Ping.',
          inputSchema: z.object({}),
          operationType: 'query',
          handler: async (_args, ctx) =>
            makeSuccess(
              { sessions: ctx.sessions.size },
              { startedAt: ctx.startedAt, now: ctx.now },
            ),
        }),
      ],
      setup() {
        setupCalls += 1
      },
      teardown() {
        teardownCalls += 1
      },
    }
    const transport = new FakeTransport()
    const server = await createServer({ logger: NOOP_LOGGER, plugins: [plugin] })
    server.sessions.register(transport, new FakeSession({ id: 'sess-shared' }))
    expect(setupCalls).toBe(1)

    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const responses: Array<Record<string, unknown>> = []
    let buf = ''
    stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (line.trim().length > 0) responses.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    await server.connectStdio({ stdin, stdout })

    // 1. Optimistic modern probe (server/discover)
    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'server/discover',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'probe', version: '0.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      })}\n`,
    )
    await vi.waitFor(() => expect(responses.some((r) => r['id'] === 1)).toBe(true), {
      timeout: 3000,
    })
    const probeMcp = server.mcp

    // 2. Client falls back to legacy initialize — probe instance discarded, factory invoked again.
    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'fallback', version: '0.0.0' },
        },
      })}\n`,
    )
    await vi.waitFor(() => expect(responses.some((r) => r['id'] === 2)).toBe(true), {
      timeout: 3000,
    })
    expect(server.mcp).not.toBe(probeMcp)
    expect(setupCalls).toBe(1)
    expect(teardownCalls).toBe(0)
    expect(server.sessions.size).toBe(1)

    // 3. Tool call on pinned legacy instance sees the shared session and plugin tool.
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'probetest_ping', arguments: {} },
      })}\n`,
    )
    await vi.waitFor(() => expect(responses.some((r) => r['id'] === 3)).toBe(true), {
      timeout: 3000,
    })
    const callReply = responses.find((r) => r['id'] === 3) as {
      result: { content: Array<{ text: string }> }
    }
    const callText = callReply.result.content[0]?.text
    expect(callText).toBeDefined()
    expect(JSON.parse(callText ?? '')).toMatchObject({
      ok: true,
      sessions: 1,
    })

    await server.close()
    expect(teardownCalls).toBe(1)
    expect(transport.stopCount).toBe(1)
  })

  it.each(['modern', 'legacy'] as const)(
    'disposes sessions on stdout EPIPE and explicit close during an active %s stdio session',
    async (era) => {
      const clientOpts: ClientOptions =
        era === 'modern'
          ? { versionNegotiation: { mode: 'auto' } }
          : { versionNegotiation: { mode: 'legacy' }, supportedProtocolVersions: ['2025-11-25'] }

      // Stdout EPIPE teardown while connected.
      const { server: s1, transport: t1 } = await serverWithSession()
      const { client: c1, stdout: out1 } = await connectStdioClient(s1, clientOpts)
      expect(c1.getProtocolEra()).toBe(era)
      out1.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
      await expect(s1.closed).resolves.toBeUndefined()
      expect(s1.sessions.size).toBe(0)
      expect(t1.stopCount).toBe(1)
      await c1.close().catch(() => undefined)

      // Explicit server.close() while connected.
      const { server: s2, transport: t2 } = await serverWithSession()
      const { client: c2 } = await connectStdioClient(s2, clientOpts)
      expect(c2.getProtocolEra()).toBe(era)
      await expect(s2.close()).resolves.toBeUndefined()
      expect(s2.sessions.size).toBe(0)
      expect(t2.stopCount).toBe(1)
      await c2.close().catch(() => undefined)
    },
  )

  it('closes the server and disposes sessions when an oversize frame trips the stdio read buffer', async () => {
    const { server, transport } = await serverWithSession()
    const stdin = new PassThrough()
    await server.connectStdio({ stdin, stdout: new PassThrough() })

    // Exceed the SDK's maxBufferSize without a newline so StdioServerTransport closes itself.
    stdin.write(Buffer.alloc(STDIO_DEFAULT_MAX_BUFFER_SIZE + 16, 0x20))

    await expect(server.closed).resolves.toBeUndefined()
    expect(server.sessions.size).toBe(0)
    expect(transport.stopCount).toBe(1)
  })

  it('flushes 2026-07-28 subscriptions/listen completion frames on server.close()', async () => {
    const server = await createServer({ logger: NOOP_LOGGER })
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const frames: Array<Record<string, unknown>> = []
    let buf = ''
    stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (line.trim().length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    await server.connectStdio({ stdin, stdout })

    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'subscriptions/listen',
        params: {
          notifications: { resourcesListChanged: true },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'sub-probe', version: '0.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      })}\n`,
    )
    await vi.waitFor(
      () =>
        expect(frames.some((f) => f['method'] === 'notifications/subscriptions/acknowledged')).toBe(
          true,
        ),
      { timeout: 3000 },
    )

    await server.close()

    const completion = frames.find((f) => f['id'] === 7)
    expect(completion).toMatchObject({
      jsonrpc: '2.0',
      id: 7,
      result: { resultType: 'complete' },
    })
  })

  it('propagates one-shot async McpServer.close() rejections through server.close()', async () => {
    const { server, transport } = await serverWithSession()
    const { client } = await connectStdioClient(server, {
      versionNegotiation: { mode: 'auto' },
    })
    expect(client.getProtocolEra()).toBe('modern')

    const active = server.mcp
    const originalClose = active.close.bind(active)
    let failedOnce = false
    active.close = async () => {
      await new Promise((resolve) => setTimeout(resolve, 15))
      if (!failedOnce) {
        failedOnce = true
        throw new Error('async close boom')
      }
      return originalClose()
    }

    await expect(server.close()).rejects.toThrow('async close boom')
    expect(server.sessions.size).toBe(0)
    expect(transport.stopCount).toBe(1)
    await client.close().catch(() => undefined)
  })

  it('guards re-entrant close() and connectStdio() from server.mcp.server.onclose', async () => {
    let teardownCalls = 0
    const plugin: StagewrightPlugin = {
      name: 'reentrant',
      version: '1.0.0',
      tools: [],
      teardown() {
        teardownCalls += 1
      },
    }
    const transport = new FakeTransport()
    const server = await createServer({ logger: NOOP_LOGGER, plugins: [plugin] })
    server.sessions.register(transport, new FakeSession({ id: 'sess-reentrant' }))

    const { client } = await connectStdioClient(server, {
      versionNegotiation: { mode: 'auto' },
    })

    const leakedStdin = new PassThrough()
    let reentrantClose: Promise<void> | undefined
    let reentrantConnectOutcome: Promise<unknown> | undefined
    const origOnClose = server.mcp.server.onclose
    server.mcp.server.onclose = () => {
      reentrantClose = server.close()
      reentrantConnectOutcome = server
        .connectStdio({
          stdin: leakedStdin,
          stdout: new PassThrough(),
        })
        .then(
          () => 'resolved',
          (err: unknown) => err,
        )
      origOnClose?.()
    }

    const first = server.close()
    await first

    expect(reentrantClose).toBe(first)
    expect(await reentrantConnectOutcome).toBeInstanceOf(Error)
    expect(((await reentrantConnectOutcome) as Error).message).toMatch(/closed/i)
    expect(teardownCalls).toBe(1)
    expect(transport.stopCount).toBe(1)
    expect(leakedStdin.listenerCount('end')).toBe(0)
    expect(leakedStdin.listenerCount('close')).toBe(0)
    await client.close().catch(() => undefined)
  })

  it('rejects connectStdio() and cleans up listeners and handle when transport start fails', async () => {
    const server = await createServer({ logger: NOOP_LOGGER })
    const badStdin = new PassThrough()
    const origOn = badStdin.on.bind(badStdin)
    badStdin.on = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
      if (event === 'data') throw new Error('stdin start boom')
      return origOn(event, listener)
    }) as typeof badStdin.on

    await expect(
      server.connectStdio({ stdin: badStdin, stdout: new PassThrough() }),
    ).rejects.toThrow('stdin start boom')
    expect(badStdin.listenerCount('end')).toBe(0)
    expect(badStdin.listenerCount('close')).toBe(0)

    // Server remains usable after a failed connectStdio() attempt.
    await expect(
      server.connectStdio({ stdin: new PassThrough(), stdout: new PassThrough() }),
    ).resolves.toBeUndefined()
    await expect(server.close()).resolves.toBeUndefined()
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
