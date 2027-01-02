/**
 * Unit tests for `electron_screenshot`. The renderer-bundle loader is mocked so
 * the element-clip path stays unit-fast; `FakeSession.screenshot` returns a
 * canned buffer and records the call so we can assert window targeting, clip, and
 * format. Captures are written to (and cleaned up from) the OS temp dir.
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { type ErrorResponse, type SuccessResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { createServer } from '../src/server/server.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { type Snapshot, walkAccessibilityTree } from '../src/snapshot/index.js'
import type { SurfaceDescriptor, WindowDescriptor } from '../src/transports/index.js'
import { OBSERVE_TOOLS, makeScreenshotTool } from '../src/tools/observe/index.js'
import { FakeSession, FakeTransport, type FakeEvaluate } from './helpers/fake-transport.js'

vi.mock('../src/tools/snapshot/inject.js', () => ({
  buildProbeBody: () => 'PROBE',
  buildWalkBody: () => 'WALK',
  buildRetagBody: () => 'RETAG',
  loadInjectedWalker: () => 'BUNDLE',
  runProbe: <T>(
    session: {
      evaluate<U>(target: 'renderer' | 'main', body: string, arg: unknown): Promise<U>
    },
    _bundle: string,
    arg: unknown,
  ) => session.evaluate<T>('renderer', 'PROBE', arg),
  runWalk: <T>(
    session: {
      evaluate<U>(target: 'renderer' | 'main', body: string, arg: unknown): Promise<U>
    },
    _bundle: string,
    arg: unknown,
  ) => session.evaluate<T>('renderer', 'WALK', arg),
}))

/** A minimal valid PNG header (signature + IHDR width/height) for dimension parsing. */
function pngBuffer(width: number, height: number): Buffer {
  const b = Buffer.alloc(24)
  b.writeUInt32BE(0x89504e47, 0)
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  return b
}

/**
 * A minimal JPEG whose bytes include a length-less standalone marker (an RST restart marker and
 * 0xFF padding) BEFORE the SOF0 that carries the dimensions. The old parser treated every `FF xx`
 * as length-bearing and would misread the two bytes after the marker-less RST as a segment length,
 * skipping past or misaligning on the SOF. The fixed parser skips standalone markers correctly.
 */
function jpegWithRestartMarker(width: number, height: number): Buffer {
  const sof = Buffer.alloc(11)
  sof.writeUInt16BE(0xffc0, 0) // SOF0 marker
  sof.writeUInt16BE(9, 2) // segment length (8 data bytes + 1)
  sof.writeUInt8(8, 4) // precision
  sof.writeUInt16BE(height, 5)
  sof.writeUInt16BE(width, 7)
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), // SOI
    Buffer.from([0xff, 0xd0]), // RST0 — length-less; the two bytes after are NOT a length
    Buffer.from([0x12, 0x34]), // arbitrary data the old parser misread as a length
    Buffer.from([0xff, 0xff]), // fill padding — advance 1
    sof,
  ])
}

function snap(html: string): Snapshot {
  return walkAccessibilityTree(new JSDOM(html).window.document, {})
}

const created: string[] = []
const ACTIVE_WINDOW: WindowDescriptor = {
  id: 'w0',
  index: 0,
  title: 'Main',
  visible: true,
  focused: true,
}
afterEach(async () => {
  await Promise.all(created.splice(0).map((p) => rm(p, { recursive: true, force: true })))
})

function setup(
  opts: {
    readonly evaluate?: FakeEvaluate
    readonly screenshotResult?: Buffer
    readonly windows?: readonly WindowDescriptor[]
    readonly surfaces?: readonly SurfaceDescriptor[]
  } = {},
) {
  const sessions = new SessionManager()
  const session = new FakeSession({
    id: 'sess',
    ...(opts.evaluate !== undefined ? { evaluate: opts.evaluate } : {}),
    ...(opts.screenshotResult !== undefined ? { screenshotResult: opts.screenshotResult } : {}),
    windows: opts.windows ?? [ACTIVE_WINDOW],
    ...(opts.surfaces !== undefined ? { surfaces: opts.surfaces } : {}),
  })
  const snapshots = new SnapshotStore()
  sessions.register(new FakeTransport(), session)
  const dispatcher = new Dispatcher({ sessions, snapshots })
  dispatcher.registerAll(OBSERVE_TOOLS)
  return { dispatcher, session, snapshots }
}

describe('electron_screenshot', () => {
  it('rejects element crops from a selected iframe instead of applying frame-local coordinates to its host window', async () => {
    const { dispatcher, session } = setup({
      surfaces: [
        {
          id: 'root',
          kind: 'window',
          active: true,
          capabilities: { snapshot: true, interaction: true, rendererEval: true },
        },
        {
          id: 'frame',
          kind: 'frame',
          parentId: 'root',
          active: false,
          capabilities: { snapshot: true, interaction: true, rendererEval: true },
        },
      ],
    })
    await session.activateSurface('frame')

    const result = (await dispatcher.dispatch('electron_screenshot', {
      selector: '#inside-frame',
    })) as ErrorResponse

    expect(result).toMatchObject({ ok: false, code: 'SURFACE_UNSUPPORTED' })
    expect(session.screenshotCalls).toEqual([])
  })

  it('captures a window to the given absolute path and reports path/bytes/format/dimensions', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-shot-'))
    created.push(dir)
    const out = path.join(dir, 'shot.png')
    const { dispatcher, session } = setup({ screenshotResult: pngBuffer(640, 480) })
    const res = (await dispatcher.dispatch('electron_screenshot', {
      path: out,
      fullPage: true,
    })) as SuccessResponse & {
      path: string
      bytes: number
      format: string
      width?: number
      height?: number
    }
    expect(res).toMatchObject({ ok: true, path: out, format: 'png', width: 640, height: 480 })
    expect(res.bytes).toBe(24)
    expect(await readFile(out)).toHaveLength(24)
    // Defaults to the active window; fullPage flows through.
    expect(session.screenshotCalls[0]?.target).toEqual({ kind: 'id', id: 'w0' })
    expect(session.screenshotCalls[0]?.opts).toMatchObject({ format: 'png', fullPage: true })
  })

  it('targets the selected active window when no window selector is supplied', async () => {
    const { dispatcher, session } = setup({
      screenshotResult: pngBuffer(10, 10),
      windows: [
        { id: 'w0', index: 0, title: 'Main', visible: true, focused: false },
        { id: 'w1', index: 1, title: 'Preferences', visible: true, focused: true },
      ],
    })

    await expect(dispatcher.dispatch('electron_screenshot', {})).resolves.toMatchObject({
      ok: true,
    })
    expect(session.screenshotCalls[0]?.target).toEqual({ kind: 'id', id: 'w1' })
  })

  it('reads JPEG dimensions past a length-less standalone marker (L5)', async () => {
    const { dispatcher } = setup({ screenshotResult: jpegWithRestartMarker(1024, 768) })
    const res = (await dispatcher.dispatch('electron_screenshot', {
      format: 'jpeg',
    })) as SuccessResponse & { width?: number; height?: number }
    expect(res).toMatchObject({ ok: true, width: 1024, height: 768 })
  })

  it('writes to a generated temp path when none is given', async () => {
    const { dispatcher } = setup({ screenshotResult: pngBuffer(10, 10) })
    const res = (await dispatcher.dispatch('electron_screenshot', {})) as SuccessResponse & {
      path: string
    }
    expect(path.isAbsolute(res.path)).toBe(true)
    created.push(res.path)
    expect(await readFile(res.path)).toHaveLength(24)
  })

  it('writes a generated filename into an explicit dir', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-shot-dir-'))
    created.push(dir)
    const { dispatcher } = setup({ screenshotResult: pngBuffer(10, 10) })
    const res = (await dispatcher.dispatch('electron_screenshot', { dir })) as SuccessResponse & {
      path: string
    }
    expect(path.dirname(res.path)).toBe(dir)
    expect(await readFile(res.path)).toHaveLength(24)
  })

  it('prefers an explicit dir over the server screenshotDir default', async () => {
    const serverDir = await mkdtemp(path.join(tmpdir(), 'sw-shot-server-'))
    const callDir = await mkdtemp(path.join(tmpdir(), 'sw-shot-call-'))
    created.push(serverDir, callDir)
    const sessions = new SessionManager()
    sessions.register(
      new FakeTransport(),
      new FakeSession({
        id: 'sess',
        screenshotResult: pngBuffer(10, 10),
        windows: [ACTIVE_WINDOW],
      }),
    )
    const dispatcher = new Dispatcher({
      sessions,
      snapshots: new SnapshotStore(),
      screenshotDir: serverDir,
    })
    dispatcher.registerAll(OBSERVE_TOOLS)
    const res = (await dispatcher.dispatch('electron_screenshot', {
      dir: callDir,
    })) as SuccessResponse & {
      path: string
    }
    expect(path.dirname(res.path)).toBe(callDir)
  })

  it('falls back to the server screenshotDir when no path/dir is given', async () => {
    const serverDir = await mkdtemp(path.join(tmpdir(), 'sw-shot-server-'))
    created.push(serverDir)
    const sessions = new SessionManager()
    sessions.register(
      new FakeTransport(),
      new FakeSession({
        id: 'sess',
        screenshotResult: pngBuffer(10, 10),
        windows: [ACTIVE_WINDOW],
      }),
    )
    const dispatcher = new Dispatcher({
      sessions,
      snapshots: new SnapshotStore(),
      screenshotDir: serverDir,
    })
    dispatcher.registerAll(OBSERVE_TOOLS)
    const res = (await dispatcher.dispatch('electron_screenshot', {})) as SuccessResponse & {
      path: string
    }
    expect(path.dirname(res.path)).toBe(serverDir)
  })

  it('confines explicit path and dir to --app-root (and --screenshot-dir when set), blocking symlink escapes', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'sw-shot-confine-'))
    created.push(base)
    const appRoot = path.join(base, 'app')
    const shotRoot = path.join(base, 'shots')
    const outside = path.join(base, 'outside')
    await mkdir(appRoot)
    await mkdir(shotRoot)
    await mkdir(outside)
    const escapeLink = path.join(appRoot, 'escape')
    const danglingEscape = path.join(appRoot, 'dangling.png')
    await symlink(outside, escapeLink, 'dir')
    await symlink(path.join(outside, 'created-via-dangling.png'), danglingEscape, 'file')

    const sessions = new SessionManager()
    sessions.register(
      new FakeTransport(),
      new FakeSession({
        id: 'sess',
        screenshotResult: pngBuffer(10, 10),
        windows: [ACTIVE_WINDOW],
      }),
    )
    const dispatcher = new Dispatcher({
      sessions,
      snapshots: new SnapshotStore(),
      appRoot,
      screenshotDir: shotRoot,
    })
    dispatcher.registerAll(OBSERVE_TOOLS)

    const outsidePath = await dispatcher.dispatch('electron_screenshot', {
      path: path.join(outside, 'pwn.png'),
    })
    expect(outsidePath).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

    const outsideDir = await dispatcher.dispatch('electron_screenshot', { dir: outside })
    expect(outsideDir).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

    const viaSymlink = await dispatcher.dispatch('electron_screenshot', {
      path: path.join(escapeLink, 'pwn.png'),
    })
    expect(viaSymlink).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

    const viaDangling = await dispatcher.dispatch('electron_screenshot', {
      path: danglingEscape,
    })
    expect(viaDangling).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

    const inShotDir = (await dispatcher.dispatch('electron_screenshot', {
      path: path.join(shotRoot, 'ok.png'),
    })) as SuccessResponse & { path: string }
    expect(inShotDir).toMatchObject({
      ok: true,
      path: path.join(await realpath(shotRoot), 'ok.png'),
    })

    const inAppRoot = (await dispatcher.dispatch('electron_screenshot', {
      dir: appRoot,
    })) as SuccessResponse & { path: string }
    expect(inAppRoot.ok).toBe(true)
    expect(path.dirname(inAppRoot.path)).toBe(await realpath(appRoot))
  })

  it('uses the configured screenshot directory through a testing-profile server', async () => {
    const serverDir = await mkdtemp(path.join(tmpdir(), 'sw-shot-testing-profile-'))
    created.push(serverDir)
    const server = await createServer({
      toolProfile: 'testing',
      screenshotDir: serverDir,
    })
    try {
      server.sessions.register(
        new FakeTransport(),
        new FakeSession({
          id: 'sess',
          screenshotResult: pngBuffer(10, 10),
          windows: [ACTIVE_WINDOW],
        }),
      )

      expect(server.dispatcher.has('electron_screenshot')).toBe(true)
      const res = (await server.dispatcher.dispatch(
        'electron_screenshot',
        {},
      )) as SuccessResponse & { path: string }
      expect(path.dirname(res.path)).toBe(serverDir)
      expect(await readFile(res.path)).toHaveLength(24)
    } finally {
      await server.close()
    }
  })

  it('resolves a relative server screenshotDir before returning generated paths', async () => {
    const serverDir = await mkdtemp(path.join(tmpdir(), 'sw-shot-server-relative-'))
    created.push(serverDir)
    const relativeServerDir = path.relative(process.cwd(), serverDir)
    const sessions = new SessionManager()
    sessions.register(
      new FakeTransport(),
      new FakeSession({
        id: 'sess',
        screenshotResult: pngBuffer(10, 10),
        windows: [ACTIVE_WINDOW],
      }),
    )
    const dispatcher = new Dispatcher({
      sessions,
      snapshots: new SnapshotStore(),
      screenshotDir: relativeServerDir,
    })
    dispatcher.registerAll(OBSERVE_TOOLS)
    const res = (await dispatcher.dispatch('electron_screenshot', {})) as SuccessResponse & {
      path: string
    }
    expect(path.isAbsolute(res.path)).toBe(true)
    expect(path.dirname(res.path)).toBe(path.resolve(relativeServerDir))
  })

  it('rejects a relative dir with ABSOLUTE_PATH_REQUIRED', async () => {
    const { dispatcher } = setup({ screenshotResult: pngBuffer(10, 10) })
    const res = (await dispatcher.dispatch('electron_screenshot', {
      dir: 'relative/dir',
    })) as ErrorResponse
    expect(res.code).toBe('ABSOLUTE_PATH_REQUIRED')
  })

  it('rejects path and dir supplied together with BAD_ARGUMENT', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-shot-both-'))
    created.push(dir)
    const { dispatcher } = setup({ screenshotResult: pngBuffer(10, 10) })
    const res = (await dispatcher.dispatch('electron_screenshot', {
      path: path.join(dir, 'a.png'),
      dir,
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
  })

  it('rejects a relative path with ABSOLUTE_PATH_REQUIRED', async () => {
    const { dispatcher } = setup()
    const res = (await dispatcher.dispatch('electron_screenshot', {
      path: 'relative/shot.png',
    })) as ErrorResponse
    expect(res.code).toBe('ABSOLUTE_PATH_REQUIRED')
  })

  it('captures a single element by clipping to its bounding box', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-shot-'))
    created.push(dir)
    const out = path.join(dir, 'el.png')
    const evaluate: FakeEvaluate = async () => ({
      found: true,
      bbox: { x: 5, y: 6, w: 100, h: 40 },
    })
    const { dispatcher, session } = setup({ evaluate, screenshotResult: pngBuffer(100, 40) })
    const res = (await dispatcher.dispatch('electron_screenshot', {
      selector: '#card',
      path: out,
    })) as SuccessResponse
    expect(res.ok).toBe(true)
    expect(session.screenshotCalls[0]?.opts?.clip).toEqual({ x: 5, y: 6, width: 100, height: 40 })
  })

  it('returns SELECTOR_NO_MATCH when the element to clip is not found', async () => {
    const { dispatcher } = setup({ evaluate: async () => ({ found: false }) })
    const res = (await dispatcher.dispatch('electron_screenshot', {
      selector: '#gone',
    })) as ErrorResponse
    expect(res.code).toBe('SELECTOR_NO_MATCH')
  })

  it('returns BAD_ARGUMENT for invalid element selectors', async () => {
    const { dispatcher, session } = setup({
      evaluate: async () => ({ found: false, invalid_selector: true, error: 'bad selector' }),
    })
    const res = (await dispatcher.dispatch('electron_screenshot', {
      selector: ':::',
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(session.screenshotCalls).toHaveLength(0)
  })

  it('fails stale refs before running the element probe', async () => {
    const evaluateBodies: string[] = []
    const { dispatcher, session, snapshots } = setup({
      evaluate: async (_target, body) => {
        evaluateBodies.push(body)
        return { found: true, bbox: { x: 0, y: 0, w: 10, h: 10 } }
      },
    })
    snapshots.set('sess', snap('<button>Save</button>'))
    const res = (await dispatcher.dispatch('electron_screenshot', {
      ref: 99,
    })) as ErrorResponse
    expect(res.code).toBe('REF_NOT_FOUND')
    expect(evaluateBodies).toEqual(['WALK'])
    expect(session.screenshotCalls).toHaveLength(0)
  })

  it('rejects element capture options that only apply to window captures', async () => {
    const { dispatcher, session } = setup({
      evaluate: async () => ({ found: true, bbox: { x: 0, y: 0, w: 10, h: 10 } }),
    })
    const res = (await dispatcher.dispatch('electron_screenshot', {
      selector: '#card',
      fullPage: true,
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(session.screenshotCalls).toHaveLength(0)
  })

  it('rejects element capture combined with explicit window targeting', async () => {
    // The element bbox probe runs on the active window, so a window-targeting arg
    // would clip the active window's coordinates onto a different window's image.
    const { dispatcher, session } = setup({
      evaluate: async () => ({ found: true, bbox: { x: 0, y: 0, w: 10, h: 10 } }),
    })
    const res = (await dispatcher.dispatch('electron_screenshot', {
      selector: '#card',
      windowIndex: 1,
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(session.screenshotCalls).toHaveLength(0)
  })

  it('rejects png quality before calling the transport', async () => {
    const { dispatcher, session } = setup({ screenshotResult: pngBuffer(10, 10) })
    const res = (await dispatcher.dispatch('electron_screenshot', {
      quality: 80,
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(session.screenshotCalls).toHaveLength(0)
  })

  it('requires a running session', async () => {
    const sessions = new SessionManager()
    const dispatcher = new Dispatcher({ sessions })
    dispatcher.registerAll(OBSERVE_TOOLS)
    const res = (await dispatcher.dispatch('electron_screenshot', {})) as ErrorResponse
    expect(res.code).toBe('NOT_RUNNING')
  })
})

describe('electron_screenshot freshness', () => {
  const PNG = pngBuffer(4, 3)
  const OTHER_WINDOW: WindowDescriptor = { ...ACTIVE_WINDOW, id: 'w2', index: 1, focused: false }

  /** A dispatcher with its own screenshot tool, so remembered captures do not leak across tests. */
  function freshSetup(
    opts: { evaluate?: FakeEvaluate; windows?: readonly WindowDescriptor[] } = {},
  ) {
    const sessions = new SessionManager()
    const session = new FakeSession({
      id: 'sess',
      screenshotResult: PNG,
      windows: opts.windows ?? [ACTIVE_WINDOW],
      ...(opts.evaluate !== undefined ? { evaluate: opts.evaluate } : {}),
    })
    sessions.register(new FakeTransport(), session)
    const dispatcher = new Dispatcher({ sessions, snapshots: new SnapshotStore() })
    dispatcher.register(makeScreenshotTool({ loadBundle: () => 'BUNDLE' }))
    return { dispatcher, session }
  }

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-fresh-'))
    created.push(dir)
    return dir
  }

  it('waits for the active window to paint a frame before capturing', async () => {
    const order: string[] = []
    const options: unknown[] = []
    const { dispatcher, session } = freshSetup({
      evaluate: async (_target, body, _arg, opts) => {
        order.push(`evaluate:${body.includes('requestAnimationFrame') ? 'frame' : body}`)
        options.push(opts)
        return true
      },
    })
    const capture = session.screenshot.bind(session)
    session.screenshot = async (target, opts) => {
      order.push('capture')
      return capture(target, opts)
    }
    const res = await dispatcher.dispatch('electron_screenshot', { dir: await tempDir() })
    expect(res).toMatchObject({ ok: true, frame_waited: true })
    expect(order).toEqual(['evaluate:frame', 'capture'])
    expect(options).toEqual([{ realTimers: true }])
  })

  it('skips the frame wait when asked, or when the capture targets another window', async () => {
    const bodies: string[] = []
    const { dispatcher } = freshSetup({
      windows: [ACTIVE_WINDOW, OTHER_WINDOW],
      evaluate: async (_target, body) => {
        bodies.push(body)
        return true
      },
    })
    const dir = await tempDir()
    await expect(
      dispatcher.dispatch('electron_screenshot', { dir, waitForFrame: false }),
    ).resolves.toMatchObject({ ok: true, frame_waited: false })
    await expect(
      dispatcher.dispatch('electron_screenshot', { dir, windowIndex: 1 }),
    ).resolves.toMatchObject({ ok: true, frame_waited: false })
    expect(bodies).toEqual([])
  })

  it('still captures when no frame arrives in time', async () => {
    const { dispatcher, session } = freshSetup({ evaluate: async () => false })
    const res = await dispatcher.dispatch('electron_screenshot', { dir: await tempDir() })
    expect(res).toMatchObject({ ok: true, frame_waited: false })
    expect(session.screenshotCalls).toHaveLength(1)
  })

  it('waits settleMs before capturing', async () => {
    vi.useFakeTimers()
    try {
      const { dispatcher, session } = freshSetup({ evaluate: async () => true })
      const pending = dispatcher.dispatch('electron_screenshot', {
        dir: tmpdir(),
        settleMs: 1000,
      })
      await vi.advanceTimersByTimeAsync(999)
      expect(session.screenshotCalls).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      const res = (await pending) as SuccessResponse & { path: string }
      created.push(res.path)
      expect(session.screenshotCalls).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports the content hash and whether it matches the last capture of the same target', async () => {
    const { dispatcher } = freshSetup({ evaluate: async () => true })
    const dir = await tempDir()
    const sha = createHash('sha256').update(PNG).digest('hex')
    await expect(dispatcher.dispatch('electron_screenshot', { dir })).resolves.toMatchObject({
      content_sha256: sha,
      same_as_previous: false,
    })
    await expect(dispatcher.dispatch('electron_screenshot', { dir })).resolves.toMatchObject({
      content_sha256: sha,
      same_as_previous: true,
    })
    // A different target is compared only with its own previous capture.
    await expect(
      dispatcher.dispatch('electron_screenshot', { dir, fullPage: true }),
    ).resolves.toMatchObject({ same_as_previous: false })
  })

  it('treats the same window addressed by id, index or title as one target', async () => {
    const { dispatcher } = freshSetup({ evaluate: async () => true })
    const dir = await tempDir()
    await dispatcher.dispatch('electron_screenshot', { dir })
    for (const ref of [
      { windowIndex: 0 },
      { windowTitle: ACTIVE_WINDOW.title },
      { windowId: ACTIVE_WINDOW.id },
    ]) {
      await expect(
        dispatcher.dispatch('electron_screenshot', { dir, ...ref }),
      ).resolves.toMatchObject({ same_as_previous: true })
    }
  })

  it('reports overwrote when an explicit path already existed', async () => {
    const { dispatcher } = freshSetup({ evaluate: async () => true })
    const file = path.join(await tempDir(), 'same.png')
    await expect(dispatcher.dispatch('electron_screenshot', { path: file })).resolves.toMatchObject(
      { overwrote: false },
    )
    await expect(dispatcher.dispatch('electron_screenshot', { path: file })).resolves.toMatchObject(
      { overwrote: true },
    )
  })

  it('reports RENDERER_NAVIGATED and captures nothing when the page navigates during the wait', async () => {
    const { dispatcher, session } = freshSetup({
      evaluate: async () => {
        throw new Error('CDP Runtime.evaluate failed: Inspected target navigated or closed')
      },
    })
    await expect(
      dispatcher.dispatch('electron_screenshot', { dir: await tempDir() }),
    ).resolves.toMatchObject({ ok: false, code: 'RENDERER_NAVIGATED' })
    expect(session.screenshotCalls).toHaveLength(0)
  })
})
