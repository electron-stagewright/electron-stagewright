import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import process from 'node:process'

import { describe, expect, it, vi } from 'vite-plus/test'

import { StagewrightError } from '../src/errors/registry.js'
import {
  CdpConnection,
  MAX_LOGGED_OVERSIZED_METHODS,
  type OversizedCdpFrameInfo,
} from '../src/transports/cdp-connection.js'
import { MAX_DISCOVERY_JSON_BYTES, createBoundedFetchJson } from '../src/transports/cdp-helpers.js'
import { CDPTransport } from '../src/transports/cdp.js'
import { InjectorTransport } from '../src/transports/injector.js'
import { FakeCdpServer, FakeSocket } from './helpers/fake-cdp.js'

const BROWSER_WS = 'ws://127.0.0.1:9222/devtools/browser/test'
const PAGE_WS = 'ws://127.0.0.1:9222/devtools/page/test'
const REMOTE_WS = 'ws://example.com:9222/devtools/browser/test'

describe('discovered transport endpoints', () => {
  it('rejects a remote browser endpoint before opening a socket', async () => {
    const server = new FakeCdpServer()
    const transport = new CDPTransport({
      wsFactory: server.factory,
      fetchJson: async () => ({ webSocketDebuggerUrl: REMOTE_WS }),
    })
    await expect(transport.attach({ port: 9222 })).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
    expect(server.sockets).toHaveLength(0)
  })

  it('does not connect to remote page targets during attach or subsequent renderer calls', async () => {
    const server = new FakeCdpServer()
    const transport = new CDPTransport({
      wsFactory: server.factory,
      fetchJson: async (url) =>
        url.endsWith('/json/version')
          ? { webSocketDebuggerUrl: BROWSER_WS }
          : [{ id: 'test', type: 'page', webSocketDebuggerUrl: REMOTE_WS }],
    })
    const session = await transport.attach({ port: 9222 })
    try {
      await expect(session.evaluate('renderer', 'return 1')).rejects.toMatchObject({
        code: 'BAD_ARGUMENT',
      })
      expect(server.sockets.map((socket) => socket.url)).toEqual([BROWSER_WS])
    } finally {
      await session.detach()
    }
  })

  it.each(['attach', 'inject'] as const)(
    'rejects remote inspector discovery during %s',
    async (operation) => {
      const server = new FakeCdpServer()
      const transport = new InjectorTransport({
        wsFactory: server.factory,
        debugProcess: () => {},
        fetchJson: async () => [{ title: 'electron[4242]', webSocketDebuggerUrl: REMOTE_WS }],
      })
      const pending =
        operation === 'attach'
          ? transport.attach({ port: 9229, pid: 4242 })
          : transport.inject({ pid: 4242 })
      await expect(pending).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
      expect(server.sockets).toHaveLength(0)
    },
  )

  it.each([null, [], {}, 'invalid'])(
    'reports malformed browser discovery as a transport failure: %j',
    async (value) => {
      const transport = new CDPTransport({ fetchJson: async () => value })
      await expect(transport.attach({ port: 9222 })).rejects.toMatchObject({
        code: 'CDP_DISCONNECTED',
      })
    },
  )

  it.each([CDPTransport, InjectorTransport])(
    'does not follow discovery HTTP redirects for %s',
    async (Transport) => {
      const requests: string[] = []
      const server = createServer((request, response) => {
        requests.push(request.url ?? '')
        if (request.url === '/redirected') response.end('[]')
        else response.writeHead(302, { Location: '/redirected' }).end()
      })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      try {
        const address = server.address()
        if (address === null || typeof address === 'string')
          throw new Error('missing listener address')
        await expect(new Transport().attach({ port: address.port })).rejects.toThrow()
        expect(requests).toHaveLength(1)
        expect(requests).not.toContain('/redirected')
      } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        )
      }
    },
  )
})

describe('CDP protocol frame validation', () => {
  it.each([
    'null',
    '[]',
    'true',
    '42',
    '"text"',
    '{',
    '{"id":1,"error":null}',
    '{"id":1,"error":"invalid"}',
    '{"id":1,"error":{"message":1}}',
    '{"id":1,"error":{"code":"bad"}}',
  ])('ignores malformed frames without losing an outstanding request: %s', async (data) => {
    const server = new FakeCdpServer()
    const conn = await CdpConnection.open(BROWSER_WS, { factory: server.factory })
    server.neverReply('Runtime.evaluate')
    const pending = conn.send('Runtime.evaluate')
    void pending.catch(() => undefined)
    try {
      expect(() => server.sockets[0]?.fire('message', { data })).not.toThrow()
      server.sockets[0]?.fire('message', { data: JSON.stringify({ id: 1, result: { value: 42 } }) })
      await expect(pending).resolves.toEqual({ value: 42 })
    } finally {
      conn.close()
    }
  })

  it('does not deliver queued events after the connection closes', async () => {
    const server = new FakeCdpServer()
    const conn = await CdpConnection.open(BROWSER_WS, { factory: server.factory })
    const listener = vi.fn()
    conn.on('Runtime.consoleAPICalled', listener)
    conn.close()
    server.emit('browser', 'Runtime.consoleAPICalled', {})
    expect(listener).not.toHaveBeenCalled()
  })
})

describe('inspector identity verification', () => {
  it.each(['attach', 'inject'] as const)(
    'verifies the connected pid after %s discovery',
    async (operation) => {
      const server = new FakeCdpServer()
      server.respond('Runtime.evaluate', () => ({ result: { value: 9999 } }))
      const transport = new InjectorTransport({
        wsFactory: server.factory,
        debugProcess: () => {},
        fetchJson: async () => [{ title: 'electron[4242]', webSocketDebuggerUrl: PAGE_WS }],
      })
      const pending =
        operation === 'attach'
          ? transport.attach({ port: 9229, pid: 4242 })
          : transport.inject({ pid: 4242 })
      const closeSpy = vi.spyOn(FakeSocket.prototype, 'close')
      try {
        await expect(pending).rejects.toMatchObject({ code: 'INJECT_FAILED' })
        expect(server.sent.every((frame) => frame.method !== 'Browser.close')).toBe(true)
        expect(closeSpy).toHaveBeenCalledTimes(1)
      } finally {
        closeSpy.mockRestore()
      }
    },
  )

  it('closes the inspector socket and reports INJECT_FAILED when the pid probe fails', async () => {
    const server = new FakeCdpServer()
    server.respond('Runtime.evaluate', () => {
      throw new Error('probe failed')
    })
    const transport = new InjectorTransport({
      wsFactory: server.factory,
      fetchJson: async () => [{ title: 'electron[4242]', webSocketDebuggerUrl: PAGE_WS }],
    })
    const closeSpy = vi.spyOn(FakeSocket.prototype, 'close')
    try {
      await expect(transport.attach({ port: 9229, pid: 4242 })).rejects.toMatchObject({
        code: 'INJECT_FAILED',
        details: { pid: 4242, cause: expect.stringContaining('probe failed') },
      })
      expect(closeSpy).toHaveBeenCalledTimes(1)
    } finally {
      closeSpy.mockRestore()
    }
  })
})

class FakeChildProcess extends EventEmitter {
  readonly pid = 4242
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly killSignals: NodeJS.Signals[] = []

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killSignals.push(signal)
    this.signalCode = signal
    this.emit('exit', null, signal)
    return true
  }

  asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess
  }
}

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (baseUrl: string, port: number) => Promise<void>,
): Promise<void> {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('missing listener address')
    }
    await fn(`http://127.0.0.1:${address.port}`, address.port)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  }
}

describe('CDP inbound frame size cap', () => {
  it('rejects oversized response frames before JSON.parse and keeps the connection usable', async () => {
    const server = new FakeCdpServer()
    const maxFrameChars = 128
    const conn = await CdpConnection.open(BROWSER_WS, {
      factory: server.factory,
      maxFrameChars,
    })
    server.neverReply('Runtime.evaluate')
    const pending = conn.send('Runtime.evaluate')
    void pending.catch(() => undefined)
    const parseSpy = vi.spyOn(JSON, 'parse')
    try {
      const prefix = '{"id":1,"result":{"v":"'
      const suffix = '"}}'
      const oversized = `${prefix}${'x'.repeat(maxFrameChars + 1 - prefix.length - suffix.length)}${suffix}`
      expect(oversized.length).toBe(maxFrameChars + 1)

      server.sockets[0]?.fire('message', { data: oversized })
      await expect(pending).rejects.toMatchObject({
        code: 'CDP_MESSAGE_TOO_LARGE',
        details: {
          url: BROWSER_WS,
          method: 'Runtime.evaluate',
          frameChars: maxFrameChars + 1,
          maxFrameChars,
        },
      })
      expect(parseSpy).not.toHaveBeenCalledWith(oversized)

      // Subsequent normal request on the same connection resolves cleanly.
      server.respond('Page.getFrameTree', () => ({ frameTree: { frame: { id: 'T1' } } }))
      await expect(conn.send('Page.getFrameTree')).resolves.toEqual({
        frameTree: { frame: { id: 'T1' } },
      })
    } finally {
      parseSpy.mockRestore()
      conn.close()
    }
  })

  it('accepts a response frame at the exact maxFrameChars boundary', async () => {
    const server = new FakeCdpServer()
    const maxFrameChars = 128
    const conn = await CdpConnection.open(BROWSER_WS, {
      factory: server.factory,
      maxFrameChars,
    })
    server.neverReply('Runtime.evaluate')
    const pending = conn.send<{ v: string }>('Runtime.evaluate')
    try {
      const prefix = '{"id":1,"result":{"v":"'
      const suffix = '"}}'
      const exact = `${prefix}${'a'.repeat(maxFrameChars - prefix.length - suffix.length)}${suffix}`
      expect(exact.length).toBe(maxFrameChars)

      server.sockets[0]?.fire('message', { data: exact })
      await expect(pending).resolves.toEqual({
        v: 'a'.repeat(maxFrameChars - prefix.length - suffix.length),
      })
    } finally {
      conn.close()
    }
  })

  it('drops oversized unsolicited events before JSON.parse, notifies observers, and deduplicates stderr', async () => {
    const server = new FakeCdpServer()
    const maxFrameChars = 128
    const optionEvents: OversizedCdpFrameInfo[] = []
    const observerEvents: OversizedCdpFrameInfo[] = []
    const conn = await CdpConnection.open(BROWSER_WS, {
      factory: server.factory,
      maxFrameChars,
      onOversizedFrame: (info) => optionEvents.push(info),
    })
    const listener = vi.fn()
    conn.on('Runtime.consoleAPICalled', listener)
    conn.onOversizedFrame((info) => observerEvents.push(info))
    const parseSpy = vi.spyOn(JSON, 'parse')
    try {
      const secretPayload = 'SECRET_PAYLOAD_NEVER_LOGGED'
      const oversizedEvent = JSON.stringify({
        method: 'Runtime.consoleAPICalled',
        params: { type: 'log', args: [{ value: `${secretPayload}${'z'.repeat(200)}` }] },
      })
      expect(oversizedEvent.length).toBeGreaterThan(maxFrameChars)

      server.sockets[0]?.fire('message', { data: oversizedEvent })
      expect(parseSpy).not.toHaveBeenCalledWith(oversizedEvent)
      expect(listener).not.toHaveBeenCalled()
      const expectedInfo = {
        url: BROWSER_WS,
        method: 'Runtime.consoleAPICalled',
        frameChars: oversizedEvent.length,
        maxFrameChars,
      }
      expect(optionEvents).toEqual([expectedInfo])
      expect(observerEvents).toEqual([expectedInfo])
    } finally {
      parseSpy.mockRestore()
      conn.close()
    }

    // Default stderr logger writes one newline-terminated line per method without leaking payload or writing to stdout.
    const stderrChunks: string[] = []
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk))
      return true
    })
    const connDefault = await CdpConnection.open(BROWSER_WS, {
      factory: server.factory,
      maxFrameChars,
    })
    try {
      const secretPayload = 'SENSITIVE_TOKEN_DO_NOT_LOG'
      const frame = JSON.stringify({
        method: 'Runtime.consoleAPICalled',
        params: { args: [{ value: `${secretPayload}${'q'.repeat(200)}` }] },
      })
      server.sockets[1]?.fire('message', { data: frame })
      server.sockets[1]?.fire('message', { data: frame })

      expect(stdoutSpy).not.toHaveBeenCalled()
      expect(stderrChunks).toHaveLength(1)
      expect(stderrChunks[0]).toMatch(/\n$/)
      expect(stderrChunks[0]).toContain(BROWSER_WS)
      expect(stderrChunks[0]).toContain('Runtime.consoleAPICalled')
      expect(stderrChunks[0]).toContain(String(frame.length))
      expect(stderrChunks[0]).toContain(String(maxFrameChars))
      expect(stderrChunks[0]).not.toContain(secretPayload)
    } finally {
      stdoutSpy.mockRestore()
      stderrSpy.mockRestore()
      connDefault.close()
    }
  })

  it('drops oversized frames with unknown id or non-prefix id without JSON.parse and preserves timeout backstop', async () => {
    const server = new FakeCdpServer()
    const maxFrameChars = 128
    const warned: OversizedCdpFrameInfo[] = []
    const conn = await CdpConnection.open(BROWSER_WS, {
      factory: server.factory,
      maxFrameChars,
      defaultTimeoutMs: 50,
      onOversizedFrame: (info) => warned.push(info),
    })
    server.neverReply('Runtime.evaluate')
    const parseSpy = vi.spyOn(JSON, 'parse')
    try {
      // Unknown/stale id.
      const staleFrame = `{"id":999,"result":"${'x'.repeat(200)}"}`
      server.sockets[0]?.fire('message', { data: staleFrame })
      expect(parseSpy).not.toHaveBeenCalledWith(staleFrame)

      // Non-prefix id: pending call stays bounded by CDP_TIMEOUT.
      const pending = conn.send('Runtime.evaluate')
      void pending.catch(() => undefined)
      const nonPrefixFrame = `{"result":"${'y'.repeat(300)}","id":1}`
      server.sockets[0]?.fire('message', { data: nonPrefixFrame })
      expect(parseSpy).not.toHaveBeenCalledWith(nonPrefixFrame)
      await expect(pending).rejects.toMatchObject({ code: 'CDP_TIMEOUT' })

      expect(warned).toHaveLength(2)
      expect(warned[0]?.id).toBe(999)
      expect(warned[1]?.id).toBeUndefined()
      // Socket stays responsive afterward.
      server.respond('Browser.getVersion', () => ({ product: 'Electron' }))
      await expect(conn.send('Browser.getVersion')).resolves.toEqual({ product: 'Electron' })
    } finally {
      parseSpy.mockRestore()
      conn.close()
    }
  })

  it('caps default stderr warnings at MAX_LOGGED_OVERSIZED_METHODS distinct methods with one suppression notice', async () => {
    const server = new FakeCdpServer()
    const maxFrameChars = 128
    const stderrChunks: string[] = []
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk))
      return true
    })
    const conn = await CdpConnection.open(BROWSER_WS, {
      factory: server.factory,
      maxFrameChars,
    })
    try {
      const totalDistinct = MAX_LOGGED_OVERSIZED_METHODS + 16
      for (let i = 0; i < totalDistinct; i += 1) {
        const suffix = `${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`
        const frame = JSON.stringify({
          method: `Synth.${suffix}`,
          params: { data: 'x'.repeat(200) },
        })
        server.sockets[0]?.fire('message', { data: frame })
      }
      expect(stderrChunks).toHaveLength(MAX_LOGGED_OVERSIZED_METHODS + 1)
      const notice = stderrChunks.at(-1)
      expect(notice).toMatch(/\n$/)
      expect(notice).toContain('Suppressing')
      expect(notice).toContain(String(MAX_LOGGED_OVERSIZED_METHODS))
    } finally {
      stderrSpy.mockRestore()
      conn.close()
    }
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'fails closed with BAD_ARGUMENT for invalid size limit %s',
    async (badLimit) => {
      const server = new FakeCdpServer()
      await expect(
        CdpConnection.open(BROWSER_WS, { factory: server.factory, maxFrameChars: badLimit }),
      ).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
      expect(server.sockets).toHaveLength(0)

      expect(() => new CDPTransport({ maxFrameChars: badLimit })).toThrow(StagewrightError)
      try {
        new CDPTransport({ maxFrameChars: badLimit })
      } catch (err) {
        expect(err).toMatchObject({ code: 'BAD_ARGUMENT' })
      }

      expect(() => new InjectorTransport({ maxFrameChars: badLimit })).toThrow(StagewrightError)
      try {
        new InjectorTransport({ maxFrameChars: badLimit })
      } catch (err) {
        expect(err).toMatchObject({ code: 'BAD_ARGUMENT' })
      }

      expect(() => createBoundedFetchJson(badLimit)).toThrow(StagewrightError)
      try {
        createBoundedFetchJson(badLimit)
      } catch (err) {
        expect(err).toMatchObject({ code: 'BAD_ARGUMENT' })
      }
    },
  )
})

describe('bounded HTTP discovery JSON and CDP_MESSAGE_TOO_LARGE propagation', () => {
  it('enforces maxBytes on Content-Length, chunked streaming, and preserves split multi-byte UTF-8', async () => {
    const fetchBounded = createBoundedFetchJson(128)
    // Build sentinels dynamically so Vitest source-map JSON.parse lookups never match them.
    const clSentinel = `CL_${'a'.repeat(160)}`
    const chunkedSentinel = `CH_${'b'.repeat(80)}${'c'.repeat(80)}`
    const parseSpy = vi.spyOn(JSON, 'parse')
    try {
      await withHttpServer(
        (req, res) => {
          if (req.url === '/content-length') {
            const payload = JSON.stringify({ data: clSentinel })
            res.writeHead(200, {
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(payload)),
            })
            res.end(payload)
            return
          }
          if (req.url === '/chunked') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.write('{"data":"CH_')
            res.write('b'.repeat(80))
            res.write('c'.repeat(80))
            res.end('"}')
            return
          }
          if (req.url === '/utf8-split') {
            // Split the 4-byte UTF-8 sequence for U+1F680 (🚀: F0 9F 9A 80) across two chunks.
            const full = Buffer.from('{"label":"hi 🚀"}', 'utf8')
            const rocketStart = full.indexOf(0xf0)
            res.writeHead(200, { 'content-type': 'application/json' })
            res.write(full.subarray(0, rocketStart + 2))
            setTimeout(() => {
              res.end(full.subarray(rocketStart + 2))
            }, 5)
            return
          }
          res.writeHead(404).end()
        },
        async (baseUrl) => {
          parseSpy.mockClear()
          await expect(fetchBounded(`${baseUrl}/content-length`, 2_000)).rejects.toMatchObject({
            code: 'CDP_MESSAGE_TOO_LARGE',
            details: { url: `${baseUrl}/content-length`, maxBytes: 128 },
          })
          await expect(fetchBounded(`${baseUrl}/chunked`, 2_000)).rejects.toMatchObject({
            code: 'CDP_MESSAGE_TOO_LARGE',
            details: { url: `${baseUrl}/chunked`, maxBytes: 128 },
          })
          for (const call of parseSpy.mock.calls) {
            const arg = call[0]
            if (typeof arg === 'string') {
              expect(arg).not.toContain(clSentinel)
              expect(arg).not.toContain(chunkedSentinel)
            }
          }
          await expect(fetchBounded(`${baseUrl}/utf8-split`, 2_000)).resolves.toEqual({
            label: 'hi 🚀',
          })
        },
      )
    } finally {
      parseSpy.mockRestore()
    }
  })

  it.each([
    ['CDPTransport', CDPTransport],
    ['InjectorTransport', InjectorTransport],
  ] as const)(
    'rejects oversized default discovery responses with CDP_MESSAGE_TOO_LARGE for %s',
    async (_name, Transport) => {
      const oversizedPayload = `{"data":"${'x'.repeat(MAX_DISCOVERY_JSON_BYTES + 64)}"}`
      await withHttpServer(
        (_req, res) => {
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(oversizedPayload)),
          })
          res.end(oversizedPayload)
        },
        async (_baseUrl, port) => {
          await expect(new Transport().attach({ port })).rejects.toMatchObject({
            code: 'CDP_MESSAGE_TOO_LARGE',
          })
        },
      )
    },
  )

  it('aborts CDPTransport.launch after one probe and kills the child on CDP_MESSAGE_TOO_LARGE', async () => {
    const child = new FakeChildProcess()
    const killedPids: number[] = []
    let probes = 0
    const transport = new CDPTransport({
      reserveLoopbackPort: async () => 19222,
      spawnProcess: () => child.asChildProcess(),
      killProcessTree: async (pid) => {
        killedPids.push(pid)
        child.kill('SIGKILL')
        return true
      },
      fetchJson: async (url) => {
        probes += 1
        throw new StagewrightError('CDP_MESSAGE_TOO_LARGE', 'oversized discovery', {
          url,
          bodyBytes: 3_000_000,
          maxBytes: MAX_DISCOVERY_JSON_BYTES,
        })
      },
      launchPollIntervalMs: 10,
    })

    await expect(
      transport.launch({ executablePath: '/fake/electron', timeoutMs: 2_000 }),
    ).rejects.toMatchObject({ code: 'CDP_MESSAGE_TOO_LARGE' })
    expect(probes).toBe(1)
    expect(killedPids).toEqual([4242])
    expect(child.killSignals).toContain('SIGKILL')
  })

  it('aborts InjectorTransport.inject after one probe on CDP_MESSAGE_TOO_LARGE', async () => {
    let probes = 0
    const transport = new InjectorTransport({
      debugProcess: () => {},
      pollIntervalMs: 10,
      fetchJson: async (url) => {
        probes += 1
        throw new StagewrightError('CDP_MESSAGE_TOO_LARGE', 'oversized inspector list', {
          url,
          bodyBytes: 3_000_000,
          maxBytes: MAX_DISCOVERY_JSON_BYTES,
        })
      },
    })

    await expect(transport.inject({ pid: 4242, timeoutMs: 2_000 })).rejects.toMatchObject({
      code: 'CDP_MESSAGE_TOO_LARGE',
    })
    expect(probes).toBe(1)
  })

  it('surfaces CDP_MESSAGE_TOO_LARGE from post-attach CdpSession.windowsList', async () => {
    const server = new FakeCdpServer()
    let failList = false
    const transport = new CDPTransport({
      wsFactory: server.factory,
      fetchJson: async (url) => {
        if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
        if (failList) {
          throw new StagewrightError('CDP_MESSAGE_TOO_LARGE', 'oversized target list', {
            url,
            bodyBytes: 3_000_000,
            maxBytes: MAX_DISCOVERY_JSON_BYTES,
          })
        }
        return [
          { id: 'T1', type: 'page', title: 'Main', url: 'app://x', webSocketDebuggerUrl: PAGE_WS },
        ]
      },
    })
    const session = await transport.attach({ port: 9222 })
    try {
      failList = true
      await expect(session.windowsList()).rejects.toMatchObject({ code: 'CDP_MESSAGE_TOO_LARGE' })
    } finally {
      await session.detach()
    }
  })
})
