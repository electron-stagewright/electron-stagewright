/**
 * Unit tests for `electron_record_start` and `electron_record_stop` through `Dispatcher` and
 * `createServer`, covering lifecycle, framing, limits, confinement, artifacts, and races.
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import { FakeSession, FakeTransport, fullCapabilities } from '../../testkit/src/index.js'
import { ArtifactStore } from '../src/resources/artifacts.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { createServer } from '../src/server/server.js'
import { SessionManager } from '../src/server/session-manager.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { DEFAULT_TOOLS } from '../src/tools/index.js'

const createdDirs: string[] = []
const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  while (closers.length > 0) {
    await closers
      .pop()?.()
      .catch(() => undefined)
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-record-tools-'))
  createdDirs.push(dir)
  return dir
}

function makeJpeg(width = 320, height = 240, pad = 16): Buffer {
  const head = Buffer.from([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xda,
    0x00,
    0x08,
    0x01,
    0x01,
    0x00,
    0x00,
    0x3f,
    0x00,
  ])
  return Buffer.concat([head, Buffer.alloc(pad, 0x55), Buffer.from([0xff, 0xd9])])
}

function makeBase64Jpeg(width = 320, height = 240, pad = 16): string {
  return makeJpeg(width, height, pad).toString('base64')
}

function defaultWindow(): {
  readonly id: string
  readonly index: number
  readonly title: string
  readonly visible: boolean
  readonly focused: boolean
} {
  return { id: 'win-0', index: 0, title: 'Main', visible: true, focused: true }
}

function setupDispatcher(
  opts: {
    session?: FakeSession
    sessions?: FakeSession[]
    appRoot?: string
    screenshotDir?: string
    now?: () => number
    capabilities?: Partial<ReturnType<typeof fullCapabilities>>
    artifacts?: ArtifactStore
  } = {},
) {
  let clock = 10_000
  const now = opts.now ?? (() => clock)
  const sessions = new SessionManager()
  const list = opts.sessions ?? [opts.session ?? new FakeSession({ windows: [defaultWindow()] })]
  const transports: FakeTransport[] = []
  for (const s of list) {
    const t = new FakeTransport({
      id: 'playwright-electron',
      session: s,
      capabilities: fullCapabilities(opts.capabilities),
    })
    transports.push(t)
    sessions.register(t, s)
  }
  const artifacts = opts.artifacts ?? new ArtifactStore(now)
  const dispatcher = new Dispatcher({
    sessions,
    artifacts,
    transports: new TransportRegistry({ transports: transports.slice(0, 1) }),
    now,
    ...(opts.appRoot !== undefined ? { appRoot: opts.appRoot } : {}),
    ...(opts.screenshotDir !== undefined ? { screenshotDir: opts.screenshotDir } : {}),
  })
  dispatcher.registerAll(DEFAULT_TOOLS)
  closers.push(() => dispatcher.close())
  const firstSession = list[0]
  if (firstSession === undefined) throw new Error('Expected at least one fake session')
  return {
    sessions,
    dispatcher,
    artifacts,
    session: firstSession,
    setClock: (v: number) => {
      clock = v
    },
    advance: (ms: number) => {
      clock += ms
    },
  }
}

describe('electron_record_start / electron_record_stop', () => {
  it('records frames to a valid .mov, computes sha256, publishes portable artifact, and sets 0o600 permissions', async () => {
    const dir = await makeTempDir()
    const { dispatcher, session, artifacts, advance } = setupDispatcher({ screenshotDir: dir })

    const start = await dispatcher.dispatch('electron_record_start', { fps: 10 })
    expect(start.ok).toBe(true)
    if (!start.ok) throw new Error(start.error)
    expect(start['format']).toBe('mov')
    expect(start['window_id']).toBe('win-0')

    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 20) })
    advance(150)
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 30) })
    advance(250)

    const stop = await dispatcher.dispatch('electron_record_stop', {})
    expect(stop.ok).toBe(true)
    if (!stop.ok) throw new Error(stop.error)
    expect(stop['frames']).toBe(2)
    expect(stop['duration_ms']).toBe(400)
    expect(stop['width']).toBe(320)
    expect(stop['height']).toBe(240)
    expect(stop['stopped_reason']).toBe('manual')
    expect(stop['path']).toBe(start['path'])
    const diskBytes = await readFile(String(stop['path']))
    expect(stop['bytes']).toBe(diskBytes.length)
    expect(stop['content_sha256']).toBe(createHash('sha256').update(diskBytes).digest('hex'))
    if (process.platform !== 'win32') {
      expect((await stat(String(stop['path']))).mode & 0o777).toBe(0o600)
    }

    const artifact = stop['artifact'] as { uri: string; mimeType: string; size: number }
    expect(artifact.mimeType).toBe('video/quicktime')
    expect(artifact.size).toBe(diskBytes.length)
    expect(artifacts.read(artifact.uri)?.bytes).toEqual(diskBytes)

    // Second stop returns RECORDING_NOT_ACTIVE
    const again = await dispatcher.dispatch('electron_record_stop', {})
    expect(again).toMatchObject({ ok: false, code: 'RECORDING_NOT_ACTIVE' })
  })

  it('preserves the settled frame under FPS throttling and drops an oversized pending frame during finalize without recursing', async () => {
    const dir = await makeTempDir()
    const { dispatcher, session, advance } = setupDispatcher({ screenshotDir: dir })

    const start = await dispatcher.dispatch('electron_record_start', { fps: 5 })
    expect(start.ok).toBe(true)

    // Frame 1 at t=0, Frame 2 arrives 20 ms later (throttled into pendingFrame), then idle until stop.
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 10) })
    advance(20)
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 40) })
    advance(400)

    const stop = await dispatcher.dispatch('electron_record_stop', {})
    expect(stop.ok).toBe(true)
    if (!stop.ok) throw new Error(stop.error)
    expect(stop['frames']).toBe(2)
    expect(stop['duration_ms']).toBe(420)

    // Now test a pendingFrame that exceeds maxBytes during finalize() -> dropped cleanly, frame 1 kept.
    const start2 = await dispatcher.dispatch('electron_record_start', {
      fps: 5,
      maxBytes: 64 * 1024,
    })
    expect(start2.ok).toBe(true)
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 32) })
    advance(20)
    // Oversized pending frame (70 KiB > 64 KiB cap) stashed while throttled
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 70 * 1024) })
    advance(50)

    const stop2 = await dispatcher.dispatch('electron_record_stop', {})
    expect(stop2.ok).toBe(true)
    if (!stop2.ok) throw new Error(stop2.error)
    expect(stop2['frames']).toBe(1)
    expect(stop2['dropped_frames']).toBeGreaterThanOrEqual(1)
    expect(stop2['stopped_reason']).toBe('manual')
  })

  it('auto-stops on maxBytes, frame_size_changed, and window_closed, resolving stop by windowId/windowTitle/windowIndex', async () => {
    const dir = await makeTempDir()
    const session = new FakeSession({
      windows: [
        { id: 'win-a', index: 0, title: 'Alpha', visible: true, focused: true },
        { id: 'win-b', index: 1, title: 'Beta', visible: true, focused: false },
      ],
    })
    const { dispatcher, advance } = setupDispatcher({ session, screenshotDir: dir })

    // 1) frame_size_changed auto-stop
    expect((await dispatcher.dispatch('electron_record_start', { windowId: 'win-a' })).ok).toBe(
      true,
    )
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) }, 'win-a')
    advance(150)
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(640, 480, 16) }, 'win-a')
    const stopResize = await dispatcher.dispatch('electron_record_stop', { windowTitle: 'Alpha' })
    expect(stopResize.ok).toBe(true)
    if (!stopResize.ok) throw new Error(stopResize.error)
    expect(stopResize['stopped_reason']).toBe('frame_size_changed')
    expect(stopResize['frames']).toBe(1)

    // 2) window_closed auto-stop + stop by windowIndex after window disappeared
    expect((await dispatcher.dispatch('electron_record_start', { windowIndex: 1 })).ok).toBe(true)
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(200, 150, 16) }, 'win-b')
    advance(200)
    session.endScreencast('window_closed', 'win-b')
    const stopClosed = await dispatcher.dispatch('electron_record_stop', { windowIndex: 1 })
    expect(stopClosed.ok).toBe(true)
    if (!stopClosed.ok) throw new Error(stopClosed.error)
    expect(stopClosed['stopped_reason']).toBe('window_closed')
    expect(stopClosed['frames']).toBe(1)
  })

  it('handles zero-frame endings with path: null and warning, and live-window fallback screenshot', async () => {
    const dir = await makeTempDir()
    const session = new FakeSession({
      windows: [defaultWindow()],
      screenshotResult: makeJpeg(320, 240, 24),
    })
    const { dispatcher, advance } = setupDispatcher({ session, screenshotDir: dir })

    // Live manual stop with 0 frames uses fallback screenshot -> valid 1-frame .mov
    expect((await dispatcher.dispatch('electron_record_start', {})).ok).toBe(true)
    advance(300)
    const liveStop = await dispatcher.dispatch('electron_record_stop', {})
    expect(liveStop.ok).toBe(true)
    if (!liveStop.ok) throw new Error(liveStop.error)
    expect(liveStop['frames']).toBe(1)
    expect(typeof liveStop['path']).toBe('string')

    // window_closed with 0 frames -> path: null, bytes: 0, frames: 0, warning present, no content_sha256
    expect((await dispatcher.dispatch('electron_record_start', {})).ok).toBe(true)
    session.endScreencast('window_closed')
    const zeroStop = await dispatcher.dispatch('electron_record_stop', {})
    expect(zeroStop.ok).toBe(true)
    if (!zeroStop.ok) throw new Error(zeroStop.error)
    expect(zeroStop['path']).toBeNull()
    expect(zeroStop['bytes']).toBe(0)
    expect(zeroStop['frames']).toBe(0)
    expect(zeroStop['stopped_reason']).toBe('window_closed')
    expect(typeof zeroStop['warning']).toBe('string')
    expect(zeroStop['content_sha256']).toBeUndefined()
  })

  it('enforces selection precedence across active, restarted, and ended-session summaries and reports ambiguity', async () => {
    const dir = await makeTempDir()
    const s1 = new FakeSession({ id: 'sess-1', windows: [defaultWindow()] })
    const s2 = new FakeSession({ id: 'sess-2', windows: [defaultWindow()] })
    const { dispatcher, sessions, advance } = setupDispatcher({
      sessions: [s1, s2],
      screenshotDir: dir,
    })

    // Start on s1, emit frame, stop session s1 -> auto-finalized into completed cache
    expect((await dispatcher.dispatch('electron_record_start', { sessionId: 'sess-1' })).ok).toBe(
      true,
    )
    await s1.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })
    advance(200)
    await sessions.remove('sess-1')

    // Start active recording on s2
    expect((await dispatcher.dispatch('electron_record_start', { sessionId: 'sess-2' })).ok).toBe(
      true,
    )
    await s2.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })
    advance(200)

    // Unqualified stop prefers active s2 over completed s1
    const stopActive = await dispatcher.dispatch('electron_record_stop', {})
    expect(stopActive.ok).toBe(true)
    if (!stopActive.ok) throw new Error(stopActive.error)
    expect(stopActive['session_id']).toBe('sess-2')
    expect(stopActive['stopped_reason']).toBe('manual')

    // Explicit sessionId retrieves ended s1 summary
    const stopEnded = await dispatcher.dispatch('electron_record_stop', { sessionId: 'sess-1' })
    expect(stopEnded.ok).toBe(true)
    if (!stopEnded.ok) throw new Error(stopEnded.error)
    expect(stopEnded['session_id']).toBe('sess-1')
    expect(stopEnded['stopped_reason']).toBe('session_ended')
  })

  it('rejects duplicate start with RECORDING_ALREADY_ACTIVE, parallel start races, and unsupported transports', async () => {
    const dir = await makeTempDir()
    const { dispatcher } = setupDispatcher({ screenshotDir: dir })

    const [a, b] = await Promise.all([
      dispatcher.dispatch('electron_record_start', {}),
      dispatcher.dispatch('electron_record_start', {}),
    ])
    const oks = [a, b].filter((r) => r.ok)
    const errs = [a, b].filter((r) => !r.ok)
    expect(oks).toHaveLength(1)
    expect(errs).toHaveLength(1)
    expect(errs[0]).toMatchObject({ ok: false, code: 'RECORDING_ALREADY_ACTIVE' })

    // Unsupported transport
    const unsupported = setupDispatcher({
      screenshotDir: dir,
      capabilities: { canRecordVideo: false },
    })
    const res = await unsupported.dispatcher.dispatch('electron_record_start', {})
    expect(res).toMatchObject({ ok: false, code: 'TRANSPORT_UNSUPPORTED' })
  })

  it('enforces --app-root confinement before mkdir on explicit targets while allowing default dir', async () => {
    const root = await makeTempDir()
    const outside = await makeTempDir()
    const screenshotDir = await makeTempDir()
    const { dispatcher, session, advance } = setupDispatcher({ appRoot: root, screenshotDir })

    const escapedDir = path.join(outside, 'must-not-be-created')
    const denied = await dispatcher.dispatch('electron_record_start', {
      path: path.join(escapedDir, 'out.mov'),
    })
    expect(denied).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    // Directory outside --app-root must NOT have been created
    await expect(stat(escapedDir)).rejects.toThrow()

    // Symlink target refused
    if (process.platform !== 'win32') {
      const linkPath = path.join(root, 'escape.mov')
      await symlink(path.join(outside, 'target.mov'), linkPath)
      const linkDenied = await dispatcher.dispatch('electron_record_start', { path: linkPath })
      expect(linkDenied).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    }

    // Omitting path and dir under --app-root falls back to screenshotDir cleanly
    const okStart = await dispatcher.dispatch('electron_record_start', {})
    expect(okStart.ok).toBe(true)
    if (!okStart.ok) throw new Error(okStart.error)
    expect(path.dirname(String(okStart['path']))).toBe(await realpath(screenshotDir))
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })
    advance(100)
    const okStop = await dispatcher.dispatch('electron_record_stop', {})
    expect(okStop.ok).toBe(true)
  })

  it('finalizes from disk on session end even when stopScreencast hangs and awaits finalization in server.close()', async () => {
    const dir = await makeTempDir()
    const session = new FakeSession({ windows: [defaultWindow()], hangScreencastStop: true })
    const transport = new FakeTransport({
      id: 'playwright-electron',
      session,
      capabilities: fullCapabilities(),
    })
    const server = await createServer({
      toolProfile: 'testing',
      screenshotDir: dir,
      transports: new TransportRegistry({ transports: [transport] }),
    })
    closers.push(() => server.close())
    server.sessions.register(transport, session)

    const start = await server.dispatcher.dispatch('electron_record_start', {})
    expect(start.ok).toBe(true)
    if (!start.ok) throw new Error(start.error)
    const outPath = String(start['path'])
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })

    // Close server while screencast stop hangs -> server.close() completes and finalizes valid .mov
    await server.close()
    const bytes = await readFile(outPath)
    expect(bytes.subarray(4, 8).toString('ascii')).toBe('ftyp')
    expect(bytes.includes(Buffer.from('moov'))).toBe(true)
  })

  it('exposes recording tools in testing/debug/full profiles and excludes them from minimal/essential with hint', async () => {
    const essential = await createServer({ toolProfile: 'essential' })
    closers.push(() => essential.close())
    expect(essential.dispatcher.has('electron_record_start')).toBe(false)
    expect(essential.dispatcher.has('electron_record_stop')).toBe(false)
    const hintRes = await essential.dispatcher.dispatch('electron_record_start', {})
    expect(hintRes.ok).toBe(false)
    if (!hintRes.ok) {
      expect(hintRes.error).toContain('excluded by the active core tool profile')
      expect(JSON.stringify(hintRes.next_actions)).toContain('--tool-profile testing')
    }

    const testing = await createServer({ toolProfile: 'testing' })
    closers.push(() => testing.close())
    const startMeta = testing.dispatcher
      .listMcpTools()
      .find((t) => t.name === 'electron_record_start')
    const stopMeta = testing.dispatcher
      .listMcpTools()
      .find((t) => t.name === 'electron_record_stop')
    expect(startMeta?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false })
    expect(stopMeta?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false })
    expect(startMeta?.outputSchema).toBeUndefined()
    expect(stopMeta?.outputSchema).toBeDefined()
  })

  it('supports restart after auto-stop, ambiguity errors, max_bytes on frame 1, and auto-stop artifact handoff', async () => {
    const dir = await makeTempDir()
    const session = new FakeSession({
      windows: [
        { id: 'win-a', index: 0, title: 'Alpha', visible: true, focused: true },
        { id: 'win-b', index: 1, title: 'Beta', visible: true, focused: false },
      ],
    })
    const { dispatcher, artifacts, advance } = setupDispatcher({ session, screenshotDir: dir })

    // 1) Auto-stop on maxBytes on frame 1 -> zero-frame path: null
    expect(
      (
        await dispatcher.dispatch('electron_record_start', {
          windowId: 'win-a',
          maxBytes: 64 * 1024,
        })
      ).ok,
    ).toBe(true)
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 70 * 1024) }, 'win-a')
    // Restart on the same window before consuming the first auto-stopped summary
    expect((await dispatcher.dispatch('electron_record_start', { windowId: 'win-a' })).ok).toBe(
      true,
    )
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 24) }, 'win-a')
    advance(120)

    // First stop prefers the active recording
    const firstStop = await dispatcher.dispatch('electron_record_stop', { windowId: 'win-a' })
    expect(firstStop.ok).toBe(true)
    if (!firstStop.ok) throw new Error(firstStop.error)
    expect(firstStop['stopped_reason']).toBe('manual')
    expect(firstStop['frames']).toBe(1)

    // Second stop retrieves the unconsumed earlier max_bytes auto-stopped summary
    const secondStop = await dispatcher.dispatch('electron_record_stop', { windowId: 'win-a' })
    expect(secondStop.ok).toBe(true)
    if (!secondStop.ok) throw new Error(secondStop.error)
    expect(secondStop['stopped_reason']).toBe('max_bytes')
    expect(secondStop['path']).toBeNull()
    expect(secondStop['frames']).toBe(0)

    // 2) Two active recordings -> ambiguous stop returns BAD_ARGUMENT listing candidates
    expect((await dispatcher.dispatch('electron_record_start', { windowId: 'win-a' })).ok).toBe(
      true,
    )
    expect((await dispatcher.dispatch('electron_record_start', { windowId: 'win-b' })).ok).toBe(
      true,
    )
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) }, 'win-a')
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) }, 'win-b')
    const ambiguous = await dispatcher.dispatch('electron_record_stop', {})
    expect(ambiguous).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

    // Auto-stop both via window_closed -> artifact handoff still works on retrieval
    session.endScreencast('window_closed', 'win-a')
    session.endScreencast('window_closed', 'win-b')
    const ambiguousCompleted = await dispatcher.dispatch('electron_record_stop', {})
    expect(ambiguousCompleted).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

    const gotA = await dispatcher.dispatch('electron_record_stop', { windowId: 'win-a' })
    expect(gotA.ok).toBe(true)
    if (!gotA.ok) throw new Error(gotA.error)
    const artA = gotA['artifact'] as { uri: string; mimeType: string }
    expect(artA.mimeType).toBe('video/quicktime')
    expect(artifacts.read(artA.uri)?.bytes).toEqual(await readFile(String(gotA['path'])))

    const gotB = await dispatcher.dispatch('electron_record_stop', { windowId: 'win-b' })
    expect(gotB.ok).toBe(true)
  })

  it('drops a resized pendingFrame during finalize without recursing, supports maxDurationMs auto-stop, and surfaces too_large artifact fallback', async () => {
    const dir = await makeTempDir()
    const { dispatcher, session, artifacts, advance } = setupDispatcher({ screenshotDir: dir })

    // 1) Resized pendingFrame during finalize -> dropped, frame 1 kept, stopped_reason remains manual
    expect((await dispatcher.dispatch('electron_record_start', { fps: 5 })).ok).toBe(true)
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })
    advance(20)
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(640, 480, 16) })
    advance(80)
    const resizedStop = await dispatcher.dispatch('electron_record_stop', {})
    expect(resizedStop.ok).toBe(true)
    if (!resizedStop.ok) throw new Error(resizedStop.error)
    expect(resizedStop['frames']).toBe(1)
    expect(resizedStop['dropped_frames']).toBeGreaterThanOrEqual(1)
    expect(resizedStop['stopped_reason']).toBe('manual')

    // 2) maxDurationMs auto-stop (minimum 500ms)
    expect((await dispatcher.dispatch('electron_record_start', { maxDurationMs: 500 })).ok).toBe(
      true,
    )
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })
    await new Promise((r) => setTimeout(r, 560))
    const maxDurStop = await dispatcher.dispatch('electron_record_stop', {})
    expect(maxDurStop.ok).toBe(true)
    if (!maxDurStop.ok) throw new Error(maxDurStop.error)
    expect(maxDurStop['stopped_reason']).toBe('max_duration')
    expect(maxDurStop['frames']).toBe(1)

    // 3) Oversized file (> ArtifactStore.maxArtifactBytes) succeeds on disk with artifact_unavailable: 'too_large'
    const bigPad = Math.floor(artifacts.maxArtifactBytes / 2) + 4096
    expect(
      (
        await dispatcher.dispatch('electron_record_start', {
          fps: 30,
          maxBytes: 25 * 1024 * 1024,
        })
      ).ok,
    ).toBe(true)
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, bigPad) })
    advance(100)
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, bigPad) })
    advance(100)
    const bigStop = await dispatcher.dispatch('electron_record_stop', {})
    expect(bigStop.ok).toBe(true)
    if (!bigStop.ok) throw new Error(bigStop.error)
    expect(bigStop['artifact']).toBeUndefined()
    expect(bigStop['artifact_unavailable']).toBe('too_large')
    expect(typeof bigStop['content_sha256']).toBe('string')
  })

  it('works cleanly when output dir traverses a symlinked parent such as macOS /tmp', async () => {
    if (process.platform === 'win32') return
    const realBase = await makeTempDir()
    const linkDir = path.join(realBase, 'sym-parent')
    const actualChild = path.join(realBase, 'actual-child')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(actualChild)
    await symlink(actualChild, linkDir)

    const { dispatcher, session, advance } = setupDispatcher()
    const start = await dispatcher.dispatch('electron_record_start', {
      path: path.join(linkDir, 'via-symlink-parent.mov'),
    })
    expect(start.ok).toBe(true)
    if (!start.ok) throw new Error(start.error)
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })
    advance(100)
    const stop = await dispatcher.dispatch('electron_record_stop', {})
    expect(stop.ok).toBe(true)
    if (!stop.ok) throw new Error(stop.error)
    expect(stop['path']).toBe(path.join(await realpath(actualChild), 'via-symlink-parent.mov'))
  })

  it('cleans up active slot without unhandled rejections when finalize fails (manual stop and auto-stop) and allows clean restart', async () => {
    if (process.platform === 'win32') return
    const dir = await makeTempDir()
    const { dispatcher, session, advance } = setupDispatcher({ screenshotDir: dir })

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      // 1) Swap destination to a symlink before manual stop() -> error envelope, slot released, clean restart
      const target1 = path.join(dir, 'swap-manual.mov')
      const start1 = await dispatcher.dispatch('electron_record_start', { path: target1 })
      expect(start1.ok).toBe(true)
      await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })
      advance(100)
      await symlink(path.join(dir, 'decoy1.mov'), target1)

      const stop1 = await dispatcher.dispatch('electron_record_stop', {})
      expect(stop1).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

      // Next start on the same window must succeed cleanly (no infinite loop / leaked slot)
      const target2 = path.join(dir, 'swap-autostop.mov')
      const start2 = await dispatcher.dispatch('electron_record_start', { path: target2 })
      expect(start2.ok).toBe(true)
      await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })
      advance(100)
      // 2) Swap destination to a symlink before auto-stop (frame_size_changed) -> zero unhandledRejection, slot released
      await symlink(path.join(dir, 'decoy2.mov'), target2)
      await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(640, 480, 16) })
      await new Promise((r) => setTimeout(r, 30))

      const target3 = path.join(dir, 'after-autostop-fail.mov')
      const start3 = await dispatcher.dispatch('electron_record_start', { path: target3 })
      expect(start3.ok).toBe(true)
      await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })
      advance(100)
      const stop3 = await dispatcher.dispatch('electron_record_stop', {})
      expect(stop3.ok).toBe(true)

      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('refuses intra-root leaf symlinks under --app-root without overwriting the symlink target', async () => {
    if (process.platform === 'win32') return
    const appRoot = await makeTempDir()
    const secretFile = path.join(appRoot, 'secret.json')
    await writeFile(secretFile, '{"secret":true}', 'utf8')
    const leafLink = path.join(appRoot, 'clip.mov')
    await symlink(secretFile, leafLink)

    const { dispatcher } = setupDispatcher({ appRoot })
    const res = await dispatcher.dispatch('electron_record_start', { path: leafLink })
    expect(res).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(await readFile(secretFile, 'utf8')).toBe('{"secret":true}')
  })

  it('does not create outside directories when --app-root path contains uncollapsed .. or symlink-parent traversal', async () => {
    if (process.platform === 'win32') return
    const base = await makeTempDir()
    const appRoot = path.join(base, 'app')
    const outside = path.join(base, 'outside')
    await mkdir(appRoot)
    await mkdir(outside)
    await symlink(outside, path.join(appRoot, 'link_out'))

    const { dispatcher, session, advance } = setupDispatcher({ appRoot })
    const escapedDir = path.join(base, 'escaped_dir')
    const uncollapsedPath = `${appRoot}/../escaped_dir/../app/clip.mov`

    const start1 = await dispatcher.dispatch('electron_record_start', { path: uncollapsedPath })
    expect(start1.ok).toBe(true)
    await expect(stat(escapedDir)).rejects.toMatchObject({ code: 'ENOENT' })
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })
    advance(100)
    const stop1 = await dispatcher.dispatch('electron_record_stop', {})
    expect(stop1.ok).toBe(true)
    if (!stop1.ok) throw new Error(stop1.error)
    expect(stop1['path']).toBe(path.join(await realpath(appRoot), 'clip.mov'))
    await expect(stat(escapedDir)).rejects.toMatchObject({ code: 'ENOENT' })

    const createdOutside = path.join(outside, 'created_outside')
    const symlinkTraversalPath = `${appRoot}/link_out/created_outside/../../app/clip2.mov`
    const start2 = await dispatcher.dispatch('electron_record_start', {
      path: symlinkTraversalPath,
    })
    expect(start2.ok).toBe(true)
    await expect(stat(createdOutside)).rejects.toMatchObject({ code: 'ENOENT' })
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })
    advance(100)
    const stop2 = await dispatcher.dispatch('electron_record_stop', {})
    expect(stop2.ok).toBe(true)
    if (!stop2.ok) throw new Error(stop2.error)
    expect(stop2['path']).toBe(path.join(await realpath(appRoot), 'clip2.mov'))
    await expect(stat(createdOutside)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('allows only one concurrent electron_record_stop to succeed on the same active recording', async () => {
    const dir = await makeTempDir()
    const { dispatcher, session, advance } = setupDispatcher({ screenshotDir: dir })

    expect((await dispatcher.dispatch('electron_record_start', {})).ok).toBe(true)
    await session.emitScreencastFrame({ dataBase64: makeBase64Jpeg(320, 240, 16) })
    advance(150)

    const [r1, r2] = await Promise.all([
      dispatcher.dispatch('electron_record_stop', {}),
      dispatcher.dispatch('electron_record_stop', {}),
    ])
    const oks = [r1, r2].filter((r) => r.ok)
    const errs = [r1, r2].filter((r) => !r.ok)
    expect(oks).toHaveLength(1)
    expect(errs).toHaveLength(1)
    expect(errs[0]).toMatchObject({ ok: false, code: 'RECORDING_NOT_ACTIVE' })
  })
})
