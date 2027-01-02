/**
 * Unit tests for heap-snapshot transport capture across `captureCdpHeapSnapshot`,
 * `PlaywrightSession`, `CdpSession`, and `InjectorSession`.
 */

import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { CDPTransport, type FetchJson } from '../src/transports/cdp.js'
import {
  captureCdpHeapSnapshot,
  verifySnapshotFile,
  type HeapCdpAdapter,
} from '../src/transports/heap-snapshot.js'
import { InjectorTransport } from '../src/transports/injector.js'
import { PlaywrightElectronTransport } from '../src/transports/playwright-electron.js'
import type {
  PWCdpSession,
  PWElectronApp,
  PWFrame,
  PWPage,
} from '../src/transports/playwright-electron-api.js'
import { FakeCdpServer, type Json } from './helpers/fake-cdp.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempFile(name = 'snap.heapsnapshot'): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-heap-transport-'))
  dirs.push(dir)
  return { dir, file: path.join(dir, name) }
}

const SAMPLE_SNAPSHOT = JSON.stringify({
  snapshot: {
    meta: {
      node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'detachedness'],
      node_types: [['object', 'native', 'closure']],
    },
    node_count: 1,
    edge_count: 0,
  },
  nodes: [0, 1, 1, 64, 0, 0],
  edges: [],
  strings: ['', 'LeakBox'],
})

describe('captureCdpHeapSnapshot', () => {
  it('enforces exact call order: discardConsoleEntries -> enable -> collectGarbage -> getHeapUsage -> takeHeapSnapshot -> 1000ms disable', async () => {
    const { file } = await makeTempFile()
    const calls: Array<{ method: string; timeoutMs: number | undefined }> = []
    const listeners = new Map<string, Set<(params: unknown) => void>>()

    const adapter: HeapCdpAdapter = {
      send: async <T = unknown>(
        method: string,
        _params?: Record<string, unknown>,
        timeoutMs?: number,
      ): Promise<T> => {
        calls.push({ method, timeoutMs })
        if (method === 'Runtime.getHeapUsage') {
          return { usedSize: 512, totalSize: 2048 } as T
        }
        if (method === 'HeapProfiler.takeHeapSnapshot') {
          const handlers = listeners.get('HeapProfiler.addHeapSnapshotChunk') ?? new Set()
          const half = Math.floor(SAMPLE_SNAPSHOT.length / 2)
          for (const h of handlers) h({ chunk: SAMPLE_SNAPSHOT.slice(0, half) })
          for (const h of handlers) h({ chunk: SAMPLE_SNAPSHOT.slice(half) })
        }
        return {} as T
      },
      subscribe(event, listener) {
        let set = listeners.get(event)
        if (set === undefined) {
          set = new Set()
          listeners.set(event, set)
        }
        set.add(listener)
        return () => set.delete(listener)
      },
    }

    const result = await captureCdpHeapSnapshot(adapter, {
      transport: 'test',
      outputPath: file,
      maxBytes: 1024 * 1024,
      timeoutMs: 10_000,
    })

    expect(calls.map((c) => c.method)).toEqual([
      'Runtime.discardConsoleEntries',
      'HeapProfiler.enable',
      'HeapProfiler.collectGarbage',
      'Runtime.getHeapUsage',
      'HeapProfiler.takeHeapSnapshot',
      'HeapProfiler.disable',
    ])
    expect(calls.at(-1)?.timeoutMs).toBe(1_000)
    expect(result.path).toBe(file)
    expect(result.bytes).toBe(Buffer.byteLength(SAMPLE_SNAPSHOT, 'utf8'))
    expect(await readFile(file, 'utf8')).toBe(SAMPLE_SNAPSHOT)
    expect(listeners.get('HeapProfiler.addHeapSnapshotChunk')?.size ?? 0).toBe(0)
  })

  it('fails fast before takeHeapSnapshot when pre-flight Runtime.getHeapUsage exceeds maxBytes', async () => {
    const { file } = await makeTempFile()
    const calls: string[] = []
    const adapter: HeapCdpAdapter = {
      send: async <T = unknown>(method: string): Promise<T> => {
        calls.push(method)
        if (method === 'Runtime.getHeapUsage') {
          return { usedSize: 2_000_000, totalSize: 4_000_000 } as T
        }
        return {} as T
      },
      subscribe: () => () => undefined,
    }

    await expect(
      captureCdpHeapSnapshot(adapter, {
        transport: 'test',
        outputPath: file,
        maxBytes: 1_000_000,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: 'HEAP_SNAPSHOT_TOO_LARGE' })

    expect(calls).toEqual([
      'Runtime.discardConsoleEntries',
      'HeapProfiler.enable',
      'HeapProfiler.collectGarbage',
      'Runtime.getHeapUsage',
      'HeapProfiler.disable',
    ])
    await expect(lstat(file)).rejects.toThrow()
  })

  it('aborts mid-stream on HEAP_SNAPSHOT_TOO_LARGE, removes partial file, and preserves original error if disable fails', async () => {
    const { file } = await makeTempFile()
    const listeners = new Map<string, Set<(params: unknown) => void>>()
    const adapter: HeapCdpAdapter = {
      send: async <T = unknown>(method: string): Promise<T> => {
        if (method === 'Runtime.getHeapUsage') return { usedSize: 100, totalSize: 500 } as T
        if (method === 'HeapProfiler.takeHeapSnapshot') {
          for (const h of listeners.get('HeapProfiler.addHeapSnapshotChunk') ?? []) {
            h({ chunk: 'x'.repeat(200) })
            h({ chunk: 'y'.repeat(200) })
          }
          return {} as T
        }
        if (method === 'HeapProfiler.disable') {
          throw new Error('disable socket closed')
        }
        return {} as T
      },
      subscribe(event, listener) {
        const set = listeners.get(event) ?? new Set()
        set.add(listener)
        listeners.set(event, set)
        return () => set.delete(listener)
      },
    }

    await expect(
      captureCdpHeapSnapshot(adapter, {
        transport: 'test',
        outputPath: file,
        maxBytes: 250,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: 'HEAP_SNAPSHOT_TOO_LARGE' })

    await expect(lstat(file)).rejects.toThrow()
  })

  it('rejects symlink files during verifySnapshotFile', async () => {
    const { dir, file } = await makeTempFile('real.heapsnapshot')
    await writeFile(file, '{}')
    const link = path.join(dir, 'link.heapsnapshot')
    await symlink(file, link)

    await expect(verifySnapshotFile(link, 1024, 'test')).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    })
  })
})

describe('PlaywrightSession.takeHeapSnapshot', () => {
  function makePlaywrightSetup(
    opts: {
      readonly hasNewCdpSession?: boolean
      readonly cdpHang?: boolean
      readonly oopFrame?: boolean
      readonly mainEvaluate?: PWElectronApp['evaluate']
    } = {},
  ) {
    const listeners = new Map<string, Set<(params: unknown) => void>>()
    const detached: string[] = []
    const cdpTargets: string[] = []

    const makeCdp = (label: string): PWCdpSession => ({
      send: async <T = unknown>(method: string): Promise<T> => {
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'target-root', type: 'page', title: 'App' } } as T
        }
        if (opts.cdpHang === true && method === 'HeapProfiler.takeHeapSnapshot') {
          return new Promise<T>(() => undefined)
        }
        if (method === 'Runtime.getHeapUsage') return { usedSize: 100, totalSize: 1000 } as T
        if (method === 'HeapProfiler.takeHeapSnapshot') {
          for (const h of listeners.get('HeapProfiler.addHeapSnapshotChunk') ?? []) {
            h({ chunk: SAMPLE_SNAPSHOT })
          }
        }
        return {} as T
      },
      on(event, listener) {
        const set = listeners.get(event) ?? new Set()
        set.add(listener)
        listeners.set(event, set)
      },
      off(event, listener) {
        listeners.get(event)?.delete(listener)
      },
      detach: async () => {
        detached.push(label)
      },
    })

    const childFrame: PWFrame = {
      url: () => 'http://cross.example/frame.html',
      parentFrame: () => mainFrame,
      childFrames: () => [],
      isDetached: () => false,
      evaluate: async <T = unknown>() => undefined as T,
      focus: async () => undefined,
      click: async () => undefined,
      fill: async () => undefined,
      hover: async () => undefined,
      press: async () => undefined,
      type: async () => undefined,
      selectOption: async () => [],
      check: async () => undefined,
      uncheck: async () => undefined,
      setInputFiles: async () => undefined,
      dragAndDrop: async () => undefined,
    }
    const mainFrame: PWFrame = {
      url: () => 'http://127.0.0.1/index.html',
      parentFrame: () => null,
      childFrames: () => (opts.oopFrame === true ? [childFrame] : []),
      isDetached: () => false,
      evaluate: async <T = unknown>() => undefined as T,
      focus: async () => undefined,
      click: async () => undefined,
      fill: async () => undefined,
      hover: async () => undefined,
      press: async () => undefined,
      type: async () => undefined,
      selectOption: async () => [],
      check: async () => undefined,
      uncheck: async () => undefined,
      setInputFiles: async () => undefined,
      dragAndDrop: async () => undefined,
    }

    const page = {
      url: () => 'http://127.0.0.1/index.html',
      title: async () => 'App',
      isClosed: () => false,
      evaluate: async <T = unknown>() => undefined as T,
      screenshot: async () => Buffer.alloc(0),
      isVisible: async () => true,
      focus: async () => undefined,
      click: async () => undefined,
      fill: async () => undefined,
      hover: async () => undefined,
      press: async () => undefined,
      type: async () => undefined,
      selectOption: async () => [],
      check: async () => undefined,
      uncheck: async () => undefined,
      setInputFiles: async () => undefined,
      dragAndDrop: async () => undefined,
      keyboard: { press: async () => undefined, type: async () => undefined },
      mouse: { wheel: async () => undefined },
      on: () => undefined,
      route: async () => undefined,
      unroute: async () => undefined,
      clock: {} as PWPage['clock'],
      mainFrame: () => mainFrame,
      context: () => ({
        cookies: async () => [],
        addCookies: async () => undefined,
        clearCookies: async () => undefined,
        storageState: async () => ({ cookies: [], origins: [] }),
        ...(opts.hasNewCdpSession === false
          ? {}
          : {
              newCDPSession: async (target: PWPage | PWFrame) => {
                const label = target === page ? 'root' : 'oop-frame'
                cdpTargets.push(label)
                return makeCdp(label)
              },
            }),
      }),
    } as unknown as PWPage

    const app: PWElectronApp = {
      windows: () => [page],
      firstWindow: async () => page,
      on: () => undefined,
      evaluate:
        opts.mainEvaluate ??
        (async <T = unknown>(
          fn: (electronApp: unknown, payload: { body: string; arg?: unknown }) => unknown,
          arg?: { body: string; arg?: unknown },
        ) => (await fn({}, arg as { body: string; arg?: unknown })) as T),
      close: async () => undefined,
      process: () => ({ pid: 999, kill: () => true }),
    }

    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => app }),
    })
    return { transport, detached, cdpTargets }
  }

  it('declares both main and renderer heap-snapshot capabilities and captures renderer snapshot', async () => {
    const { transport, detached } = makePlaywrightSetup()
    expect(transport.capabilities.supportsMainHeapSnapshot).toBe(true)
    expect(transport.capabilities.supportsRendererHeapSnapshot).toBe(true)

    const session = await transport.launch({ appPath: '/fake/main.js' })
    const surface = await session.activeSurface()
    const { file } = await makeTempFile()

    const result = await session.takeHeapSnapshot?.('renderer', {
      outputPath: file,
      maxBytes: 1024 * 1024,
      timeoutMs: 5_000,
      expectedSurfaceId: surface.id,
    })

    expect(result?.bytes).toBe(Buffer.byteLength(SAMPLE_SNAPSHOT, 'utf8'))
    expect(await readFile(file, 'utf8')).toBe(SAMPLE_SNAPSHOT)
    expect(detached).toContain('root')
  })

  it('opens a CDP session on an active out-of-process iframe target', async () => {
    const { transport, cdpTargets } = makePlaywrightSetup({ oopFrame: true })
    const session = await transport.launch({ appPath: '/fake/main.js' })
    const surfaces = await session.surfacesList()
    const frame = surfaces.find((s) => s.kind === 'frame')
    expect(frame).toBeDefined()
    if (frame === undefined) return
    await session.activateSurface(frame.id)
    const { file } = await makeTempFile()

    await session.takeHeapSnapshot?.('renderer', {
      outputPath: file,
      maxBytes: 1024 * 1024,
      timeoutMs: 5_000,
      expectedSurfaceId: frame.id,
    })

    expect(cdpTargets).toContain('oop-frame')
  })

  it('rejects renderer capture with TRANSPORT_UNSUPPORTED when context.newCDPSession is absent', async () => {
    const { transport } = makePlaywrightSetup({ hasNewCdpSession: false })
    const session = await transport.launch({ appPath: '/fake/main.js' })
    const { file } = await makeTempFile()

    await expect(
      session.takeHeapSnapshot?.('renderer', {
        outputPath: file,
        maxBytes: 1024 * 1024,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'TRANSPORT_UNSUPPORTED' })
  })

  it('races a hung renderer CDP send against timeoutMs and detaches the CDP session', async () => {
    const { transport, detached } = makePlaywrightSetup({ cdpHang: true })
    const session = await transport.launch({ appPath: '/fake/main.js' })
    const { file } = await makeTempFile()

    await expect(
      session.takeHeapSnapshot?.('renderer', {
        outputPath: file,
        maxBytes: 1024 * 1024,
        timeoutMs: 60,
      }),
    ).rejects.toMatchObject({ code: 'CDP_TIMEOUT' })

    expect(detached).toContain('root')
  })

  it('captures a real main-process heap snapshot via node:inspector in app.evaluate', async () => {
    const { transport } = makePlaywrightSetup()
    const session = await transport.launch({ appPath: '/fake/main.js' })
    const { file } = await makeTempFile('main.heapsnapshot')

    const result = await session.takeHeapSnapshot?.('main', {
      outputPath: file,
      maxBytes: 128 * 1024 * 1024,
      timeoutMs: 15_000,
    })

    expect(result?.bytes).toBeGreaterThan(1000)
    const head = (await readFile(file, 'utf8')).slice(0, 64)
    expect(head).toContain('"snapshot"')
  })

  it('unlinks partial file on takeHeapSnapshot throw and bounds HeapProfiler.disable in MAIN_HEAP_SNAPSHOT_BODY', async () => {
    const { file } = await makeTempFile('throw-main.heapsnapshot')
    const { transport } = makePlaywrightSetup({
      mainEvaluate: async <T = unknown>(
        fn: (electronApp: unknown, payload: { body: string; arg?: unknown }) => unknown,
        arg?: { body: string; arg?: unknown },
      ) => {
        // Intercept process.getBuiltinModule('inspector') so takeHeapSnapshot throws after writing
        // a chunk and HeapProfiler.disable never invokes its callback.
        const proc = process as unknown as {
          getBuiltinModule?: ((name: string) => unknown) | undefined
        }
        const origGetBuiltin = proc.getBuiltinModule
        const fakeInspector = {
          Session: class {
            #listeners = new Map<string, Array<(msg: unknown) => void>>()
            connect() {}
            disconnect() {}
            on(event: string, listener: (msg: unknown) => void) {
              const list = this.#listeners.get(event) ?? []
              list.push(listener)
              this.#listeners.set(event, list)
            }
            post(method: string, _params: unknown, cb: (err: Error | null, res?: unknown) => void) {
              if (method === 'HeapProfiler.takeHeapSnapshot') {
                for (const h of this.#listeners.get('HeapProfiler.addHeapSnapshotChunk') ?? []) {
                  h({ params: { chunk: '{"partial":true' } })
                }
                cb(new Error('V8 snapshot boom'))
                return
              }
              if (method === 'HeapProfiler.disable') {
                // Intentionally never invoke cb to prove MAIN_HEAP_SNAPSHOT_BODY bounds disable.
                return
              }
              cb(null, {})
            }
          },
        }
        proc.getBuiltinModule = (name: string) =>
          name === 'inspector' ? fakeInspector : origGetBuiltin?.(name)
        try {
          return (await fn({}, arg as { body: string; arg?: unknown })) as T
        } finally {
          proc.getBuiltinModule = origGetBuiltin
        }
      },
    })

    const session = await transport.launch({ appPath: '/fake/main.js' })
    const started = Date.now()
    await expect(
      session.takeHeapSnapshot?.('main', {
        outputPath: file,
        maxBytes: 256 * 1024 * 1024,
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow('V8 snapshot boom')
    // Must not hang indefinitely on HeapProfiler.disable (bounded at 1000ms).
    expect(Date.now() - started).toBeLessThan(3_500)
    // Partial file created before throw must be unlinked.
    await expect(lstat(file)).rejects.toThrow()
  })

  it('tracks abandoned main evalPromise until settled, notifies onAbandoned, and rejects overlapping main captures', async () => {
    let releaseMain: (() => void) | undefined
    let callCount = 0
    const { transport } = makePlaywrightSetup({
      mainEvaluate: async <T = unknown>() => {
        callCount += 1
        if (callCount === 1) {
          await new Promise<void>((resolve) => {
            releaseMain = resolve
          })
          return { ok: true, bytes: 2 } as T
        }
        return { ok: true, bytes: 2 } as T
      },
    })

    const session = await transport.launch({ appPath: '/fake/main.js' })
    const { file: file1 } = await makeTempFile('hung-main-1.heapsnapshot')
    const { file: file2 } = await makeTempFile('hung-main-2.heapsnapshot')

    let abandonedPromise: Promise<void> | undefined
    await expect(
      session.takeHeapSnapshot?.('main', {
        outputPath: file1,
        maxBytes: 1024 * 1024,
        timeoutMs: 50,
        onAbandoned: (settled) => {
          abandonedPromise = settled
        },
      }),
    ).rejects.toMatchObject({ code: 'CDP_TIMEOUT' })

    expect(abandonedPromise).toBeDefined()

    // While evalPromise is still unsettled, a second main capture rejects with HEAP_CAPTURE_IN_PROGRESS.
    await expect(
      session.takeHeapSnapshot?.('main', {
        outputPath: file2,
        maxBytes: 1024 * 1024,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ details: { reason: 'HEAP_CAPTURE_IN_PROGRESS' } })

    // Once the abandoned evalPromise resolves, abandonedPromise settles and the lock clears.
    releaseMain?.()
    await abandonedPromise
  })
})

describe('CdpSession.takeHeapSnapshot', () => {
  const BROWSER_WS = 'ws://127.0.0.1:9222/devtools/browser/b1'
  const pageWs = (id: string) => `ws://127.0.0.1:9222/devtools/page/${id}`

  function makeCdpSetup() {
    const server = new FakeCdpServer()
    let targets: Json[] = [
      {
        id: 'P1',
        type: 'page',
        title: 'One',
        url: 'http://127.0.0.1/1',
        webSocketDebuggerUrl: pageWs('P1'),
      },
      {
        id: 'P2',
        type: 'page',
        title: 'Two',
        url: 'http://127.0.0.1/2',
        webSocketDebuggerUrl: pageWs('P2'),
      },
    ]
    const fetchJson: FetchJson = async (url) => {
      if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
      if (url.endsWith('/json/list')) return targets
      throw new Error(`unexpected ${url}`)
    }
    server.respond('Page.getFrameTree', (_p, url) => ({
      frameTree: { frame: { id: url.slice(url.lastIndexOf('/') + 1), url: 'http://127.0.0.1/' } },
    }))
    server.respond('Runtime.getHeapUsage', () => ({ usedSize: 128, totalSize: 1024 }))
    server.respond('HeapProfiler.takeHeapSnapshot', (_p, url) => {
      server.emit(url, 'HeapProfiler.addHeapSnapshotChunk', { chunk: SAMPLE_SNAPSHOT })
      return {}
    })
    const transport = new CDPTransport({ wsFactory: server.factory, fetchJson })
    return {
      server,
      transport,
      setTargets: (next: Json[]) => {
        targets = next
      },
    }
  }

  it('supports renderer snapshots, rejects main snapshots, and enforces expectedSurfaceId', async () => {
    const { transport, setTargets } = makeCdpSetup()
    expect(transport.capabilities.supportsRendererHeapSnapshot).toBe(true)
    expect(transport.capabilities.supportsMainHeapSnapshot).toBe(false)

    const session = await transport.attach({ port: 9222 })
    const { file } = await makeTempFile()

    await expect(
      session.takeHeapSnapshot?.('main', {
        outputPath: file,
        maxBytes: 1024 * 1024,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'TRANSPORT_UNSUPPORTED' })

    const surfaces = await session.surfacesList()
    const first = surfaces[0]
    const second = surfaces[1]
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    if (first === undefined || second === undefined) return

    const result = await session.takeHeapSnapshot?.('renderer', {
      outputPath: file,
      maxBytes: 1024 * 1024,
      timeoutMs: 5_000,
      expectedSurfaceId: first.id,
    })
    expect(result?.bytes).toBe(Buffer.byteLength(SAMPLE_SNAPSHOT, 'utf8'))

    // Switching active surface rejects pinned snapshot with SURFACE_NOT_ACTIVE.
    await session.activateSurface(second.id)
    const { file: file2 } = await makeTempFile('second.heapsnapshot')
    await expect(
      session.takeHeapSnapshot?.('renderer', {
        outputPath: file2,
        maxBytes: 1024 * 1024,
        timeoutMs: 5_000,
        expectedSurfaceId: first.id,
      }),
    ).rejects.toMatchObject({ code: 'SURFACE_NOT_ACTIVE' })

    // Closing the active target rejects with SURFACE_CLOSED.
    setTargets([
      {
        id: 'P1',
        type: 'page',
        title: 'One',
        url: 'http://127.0.0.1/1',
        webSocketDebuggerUrl: pageWs('P1'),
      },
    ])
    await expect(
      session.takeHeapSnapshot?.('renderer', {
        outputPath: file2,
        maxBytes: 1024 * 1024,
        timeoutMs: 5_000,
        expectedSurfaceId: second.id,
      }),
    ).rejects.toMatchObject({ code: 'SURFACE_CLOSED' })
  })

  it('guards pooled CdpConnection against overlapping captures after timeout until drain settles', async () => {
    const { server, transport } = makeCdpSetup()
    server.neverReply('HeapProfiler.takeHeapSnapshot')
    server.neverReply('HeapProfiler.disable')
    const session = await transport.attach({ port: 9222 })
    const { file: file1 } = await makeTempFile('cdp-hung-1.heapsnapshot')
    const { file: file2 } = await makeTempFile('cdp-hung-2.heapsnapshot')

    let abandonedPromise: Promise<void> | undefined
    await expect(
      session.takeHeapSnapshot?.('renderer', {
        outputPath: file1,
        maxBytes: 1024 * 1024,
        timeoutMs: 60,
        onAbandoned: (settled) => {
          abandonedPromise = settled
        },
      }),
    ).rejects.toMatchObject({ code: 'CDP_TIMEOUT' })

    expect(abandonedPromise).toBeDefined()

    // While the pooled connection is still draining, a second capture rejects with HEAP_CAPTURE_IN_PROGRESS.
    await expect(
      session.takeHeapSnapshot?.('renderer', {
        outputPath: file2,
        maxBytes: 1024 * 1024,
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({ details: { reason: 'HEAP_CAPTURE_IN_PROGRESS' } })

    // Closing the page socket resolves the drain immediately.
    server.closeSockets('/page/P1')
    await abandonedPromise
  })
})

describe('InjectorSession.takeHeapSnapshot', () => {
  it('supports main snapshots over Node inspector and rejects renderer snapshots', async () => {
    const NODE_WS = 'ws://127.0.0.1:9229/node/abc'
    const server = new FakeCdpServer()
    server.respond('Runtime.evaluate', () => ({ result: { value: 4242 } }))
    server.respond('Runtime.getHeapUsage', () => ({ usedSize: 256, totalSize: 2048 }))
    server.respond('HeapProfiler.takeHeapSnapshot', (_p, url) => {
      server.emit(url, 'HeapProfiler.addHeapSnapshotChunk', { chunk: SAMPLE_SNAPSHOT })
      return {}
    })
    const transport = new InjectorTransport({
      wsFactory: server.factory,
      fetchJson: async () => [{ title: 'electron[4242]', webSocketDebuggerUrl: NODE_WS }],
      debugProcess: vi.fn(),
      killProcess: vi.fn(),
      processAlive: () => false,
      pollIntervalMs: 5,
    })

    expect(transport.capabilities.supportsMainHeapSnapshot).toBe(true)
    expect(transport.capabilities.supportsRendererHeapSnapshot).toBe(false)

    const session = await transport.inject({ pid: 4242 })
    const { file } = await makeTempFile()

    await expect(
      session.takeHeapSnapshot?.('renderer', {
        outputPath: file,
        maxBytes: 1024 * 1024,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'TRANSPORT_UNSUPPORTED' })

    const result = await session.takeHeapSnapshot?.('main', {
      outputPath: file,
      maxBytes: 1024 * 1024,
      timeoutMs: 5_000,
    })
    expect(result?.bytes).toBe(Buffer.byteLength(SAMPLE_SNAPSHOT, 'utf8'))
    expect(await readFile(file, 'utf8')).toBe(SAMPLE_SNAPSHOT)
  })
})
