/**
 * Unit tests for `budget_memory_leak_check`: schema bounds, visibility, security gates,
 * action execution, surface pinning, cancellation, timeout/abandoned-capture handling,
 * size caps, and temp/kept snapshot directory hygiene.
 */

import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  PlaywrightElectronTransport,
  StagewrightError,
  TransportRegistry,
  createServer,
  type EvalPolicy,
  type HeapSnapshotOptions,
  type HeapSnapshotResult,
  type Logger,
} from '@electron-stagewright/core'
import {
  FakeSession,
  FakeTransport,
  TestLifecycle,
  fullCapabilities,
  type FakeEvaluate,
} from '@electron-stagewright/testkit'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import budgetPlugin from '../src/index.js'

const lifecycle = new TestLifecycle()
const dirs: string[] = []

afterEach(async () => {
  await lifecycle.cleanup()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const NODE_TYPES = [
  'hidden',
  'array',
  'string',
  'object',
  'code',
  'closure',
  'regexp',
  'number',
  'native',
]

function buildSnapshotJson(
  entries: Array<{
    name: string
    count: number
    selfSize: number
    type?: number
    detached?: number
  }>,
): string {
  const strings = ['']
  const nodes: number[] = []
  let id = 1
  for (const entry of entries) {
    const nameIdx = strings.length
    strings.push(entry.name)
    const typeIdx = entry.type ?? 3
    const detached = entry.detached ?? 0
    for (let i = 0; i < entry.count; i += 1) {
      nodes.push(typeIdx, nameIdx, id++, entry.selfSize, 0, detached)
    }
  }
  return JSON.stringify({
    snapshot: {
      meta: {
        node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'detachedness'],
        node_types: [NODE_TYPES],
      },
      node_count: id - 1,
      edge_count: 0,
    },
    nodes,
    edges: [],
    strings,
  })
}

async function writeFakeSnapshot(
  opts: HeapSnapshotOptions,
  json: string,
): Promise<HeapSnapshotResult> {
  const bytes = Buffer.byteLength(json, 'utf8')
  if (bytes > opts.maxBytes) {
    throw new StagewrightError('HEAP_SNAPSHOT_TOO_LARGE', 'exceeded maxBytes', {
      maxBytes: opts.maxBytes,
      bytes,
    })
  }
  await writeFile(opts.outputPath, json, { mode: 0o600 })
  return { path: opts.outputPath, bytes, durationMs: 5 }
}

async function makeTempDir(prefix = 'sw-leak-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

describe('budget_memory_leak_check', () => {
  it('registers with operationType command (readOnlyHint false) and stays visible without --allow-eval', async () => {
    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session: new FakeSession(),
      allowEval: false,
    })
    const entry = server.dispatcher
      .listManifest()
      .find((item) => item.name === 'budget_memory_leak_check')
    expect(entry).toBeDefined()
    expect(entry?.operationType).toBe('command')
    expect(entry?.annotations?.readOnlyHint).toBe(false)
    expect(entry?.description).toContain('--allow-eval')
    expect(entry?.description).toContain('budget.EVAL_REQUIRED')
  })

  it('detects renderer leak candidates with click and click_sequence actions and cleans up temp files', async () => {
    let clicks = 0
    const createdPaths: string[] = []
    const session = new FakeSession({
      takeHeapSnapshot: async (_target, opts) => {
        createdPaths.push(opts.outputPath)
        const json = buildSnapshotJson([{ name: 'LeakedCard', count: clicks, selfSize: 128 }])
        return writeFakeSnapshot(opts, json)
      },
    })
    const origClick = session.click.bind(session)
    session.click = async (selector, opts) => {
      clicks += 1
      return origClick(selector, opts)
    }

    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session,
      allowEval: false,
    })
    await lifecycle.launch(server)
    const res = (await server.dispatcher.dispatch('budget_memory_leak_check', {
      target: 'renderer',
      action: { kind: 'click_sequence', selectors: ['#open', '#close'], delayMs: 0 },
      warmup: 1,
      repetitions: 5,
      settleMs: 0,
    })) as Record<string, unknown>

    expect(res['ok']).toBe(true)
    expect(res['suspect']).toBe(true)
    expect(res['surface_id']).toBe('__default__')
    expect(res['snapshot_dir']).toBeUndefined()
    // 1 warmup + 5 repetitions = 6 cycles * 2 selectors = 12 clicks (baseline saw 2, after saw 12 -> delta 10).
    expect(clicks).toBe(12)
    const renderer = (res['targets'] as Record<string, Record<string, unknown>>)['renderer']
    expect(renderer).toBeDefined()
    const candidates = (renderer?.['candidates'] ?? []) as Array<Record<string, unknown>>
    expect(candidates[0]).toMatchObject({
      constructor: 'LeakedCard',
      before_count: 2,
      after_count: 12,
      count_delta: 10,
      size_delta_bytes: 1280,
    })

    // keepSnapshots defaults to false: all temp snapshot files and dirs are deleted.
    for (const file of createdPaths) {
      await expect(stat(file)).rejects.toThrow()
      await expect(stat(path.dirname(file))).rejects.toThrow()
    }
  })

  it('executes reload action with readiness wait, clears stored snapshots, fails WAIT_TIMEOUT if unready, and rejects iframe surfaces', async () => {
    let reloads = 0
    let ready = true
    const evaluate: FakeEvaluate = async (_target, body) => {
      if (body.includes('__stagewrightReloadMark = arg.mark')) return true
      if (body.includes('__stagewrightReloadMark === arg.mark')) return false
      if (body.includes('hasMeaningfulText')) return { ready }
      if (body.includes('__stagewrightFrames')) return { painted: true }
      return undefined
    }
    const session = new FakeSession({
      windows: [{ id: 'w1', index: 0, title: 'Main', visible: true, focused: true }],
      surfaces: [
        {
          id: 'win-surface',
          kind: 'window',
          active: true,
          capabilities: { snapshot: true, interaction: true, rendererEval: true },
        },
        {
          id: 'frame-surface',
          kind: 'frame',
          parentId: 'win-surface',
          active: false,
          capabilities: { snapshot: true, interaction: true, rendererEval: true },
        },
      ],
      evaluate,
      takeHeapSnapshot: async (_target, opts) =>
        writeFakeSnapshot(
          opts,
          buildSnapshotJson([{ name: 'ReloadedObj', count: reloads, selfSize: 64 }]),
        ),
    })
    const origReload = session.reload.bind(session)
    session.reload = async (ref, opts) => {
      reloads += 1
      return origReload(ref, opts)
    }

    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session,
      allowEval: false,
    })
    await lifecycle.launch(server)
    const clearSpy = vi.spyOn(server.snapshots, 'clear')

    const okRes = (await server.dispatcher.dispatch('budget_memory_leak_check', {
      action: { kind: 'reload', ignoreCache: true },
      warmup: 1,
      repetitions: 4,
      settleMs: 0,
    })) as Record<string, unknown>

    expect(okRes['ok']).toBe(true)
    expect(reloads).toBe(5)
    expect(clearSpy).toHaveBeenCalledTimes(5)

    // Unready renderer after reload fails with WAIT_TIMEOUT.
    ready = false
    const unreadyRes = (await server.dispatcher.dispatch('budget_memory_leak_check', {
      action: { kind: 'reload' },
      warmup: 0,
      repetitions: 3,
      settleMs: 0,
      timeoutMs: 5_000,
    })) as Record<string, unknown>
    expect(unreadyRes).toMatchObject({ ok: false, code: 'WAIT_TIMEOUT' })

    // Reload on a child iframe surface rejects with SURFACE_UNSUPPORTED.
    ready = true
    await session.activateSurface('frame-surface')
    const iframeRes = (await server.dispatcher.dispatch('budget_memory_leak_check', {
      action: { kind: 'reload' },
      warmup: 0,
      repetitions: 3,
      settleMs: 0,
    })) as Record<string, unknown>
    expect(iframeRes).toMatchObject({ ok: false, code: 'SURFACE_UNSUPPORTED' })
  })

  it('enforces eval gates for main/both targets, keepSnapshots on renderer, and eval actions with blocklist + audit log', async () => {
    const infoLogs: Array<{ msg: string; fields?: Readonly<Record<string, unknown>> | undefined }> =
      []
    const logger: Logger = {
      debug: () => undefined,
      info: (msg, fields) => infoLogs.push({ msg, fields }),
      warn: () => undefined,
      error: () => undefined,
    }
    const makeServer = async (allowEval: boolean | EvalPolicy) => {
      const session = new FakeSession({
        evaluate: async () => undefined,
        takeHeapSnapshot: async (_t, opts) => writeFakeSnapshot(opts, buildSnapshotJson([])),
      })
      const server = await createServer({
        plugins: [budgetPlugin],
        allowEval,
        logger,
        transports: new TransportRegistry({ transports: [new FakeTransport({ session })] }),
      })
      await lifecycle.launch(server)
      return { server }
    }

    // Main and both denied when allowEval is false.
    const noEval = await makeServer(false)
    expect(
      await noEval.server.dispatcher.dispatch('budget_memory_leak_check', {
        target: 'main',
        action: { kind: 'click', selector: '#go' },
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      }),
    ).toMatchObject({ ok: false, code: 'budget.EVAL_REQUIRED' })

    expect(
      await noEval.server.dispatcher.dispatch('budget_memory_leak_check', {
        target: 'both',
        action: { kind: 'click', selector: '#go' },
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      }),
    ).toMatchObject({ ok: false, code: 'budget.EVAL_REQUIRED' })

    // keepSnapshots: true on renderer requires allowEvalRenderer.
    expect(
      await noEval.server.dispatcher.dispatch('budget_memory_leak_check', {
        target: 'renderer',
        action: { kind: 'click', selector: '#go' },
        keepSnapshots: true,
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      }),
    ).toMatchObject({ ok: false, code: 'budget.EVAL_REQUIRED' })

    // renderer_eval denied without renderer grant; main_eval denied without main grant.
    const mainOnly = await makeServer({ main: true, renderer: false })
    expect(
      await mainOnly.server.dispatcher.dispatch('budget_memory_leak_check', {
        target: 'renderer',
        action: { kind: 'renderer_eval', code: 'window.__x = 1' },
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      }),
    ).toMatchObject({ ok: false, code: 'budget.EVAL_REQUIRED' })

    const rendererOnly = await makeServer({ main: false, renderer: true })
    expect(
      await rendererOnly.server.dispatcher.dispatch('budget_memory_leak_check', {
        target: 'renderer',
        action: { kind: 'main_eval', code: 'globalThis.__x = 1' },
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      }),
    ).toMatchObject({ ok: false, code: 'budget.EVAL_REQUIRED' })

    // Full eval: dangerous eval code is blocked by validateEvalContent; safe code emits eval audit log.
    const fullEval = await makeServer(true)
    expect(
      await fullEval.server.dispatcher.dispatch('budget_memory_leak_check', {
        target: 'main',
        action: { kind: 'main_eval', code: 'process.exit(1)' },
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      }),
    ).toMatchObject({ ok: false, code: 'EVAL_BLOCKED_KEYWORD' })

    const evalOk = (await fullEval.server.dispatcher.dispatch('budget_memory_leak_check', {
      target: 'renderer',
      action: { kind: 'renderer_eval', code: 'window.__ping = true' },
      warmup: 0,
      repetitions: 3,
      settleMs: 0,
    })) as Record<string, unknown>
    expect(evalOk['ok']).toBe(true)
    expect(
      infoLogs.some(
        (entry) =>
          entry.msg === 'eval invoked' &&
          entry.fields?.['tool'] === 'budget_memory_leak_check' &&
          entry.fields?.['target'] === 'renderer' &&
          typeof entry.fields?.['code_hash'] === 'string',
      ),
    ).toBe(true)
    await noEval.server.close()
    await mainOnly.server.close()
    await rendererOnly.server.close()
    await fullEval.server.close()
  })

  it('rejects unsupported transport targets and actions', async () => {
    const cdpLike = await lifecycle.createPluginTestServer(budgetPlugin, {
      session: new FakeSession({
        transport: 'cdp',
        takeHeapSnapshot: async (_t, opts) => writeFakeSnapshot(opts, buildSnapshotJson([])),
      }),
      capabilities: fullCapabilities({
        supportsMainEval: false,
        supportsMainHeapSnapshot: false,
        supportsRendererHeapSnapshot: true,
      }),
      allowEval: true,
    })
    await lifecycle.launch(cdpLike.server)
    expect(
      await cdpLike.server.dispatcher.dispatch('budget_memory_leak_check', {
        target: 'main',
        action: { kind: 'click', selector: '#go' },
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      }),
    ).toMatchObject({ ok: false, code: 'budget.HEAP_SNAPSHOT_UNSUPPORTED' })

    const injectorLike = await lifecycle.createPluginTestServer(budgetPlugin, {
      session: new FakeSession({
        transport: 'injector',
        takeHeapSnapshot: async (_t, opts) => writeFakeSnapshot(opts, buildSnapshotJson([])),
      }),
      capabilities: fullCapabilities({
        supportsRendererEval: false,
        supportsInteraction: false,
        supportsMainHeapSnapshot: true,
        supportsRendererHeapSnapshot: false,
      }),
      allowEval: true,
    })
    await lifecycle.launch(injectorLike.server)
    expect(
      await injectorLike.server.dispatcher.dispatch('budget_memory_leak_check', {
        target: 'main',
        action: { kind: 'reload' },
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      }),
    ).toMatchObject({ ok: false, code: 'TRANSPORT_UNSUPPORTED' })
  })

  it('fails with SURFACE_NOT_ACTIVE if the active surface switches between baseline and after snapshot', async () => {
    const seenExpectedIds: Array<string | undefined> = []
    const session: FakeSession = new FakeSession({
      surfaces: [
        {
          id: 's1',
          kind: 'window',
          active: true,
          capabilities: { snapshot: true, interaction: true, rendererEval: true },
        },
        {
          id: 's2',
          kind: 'window',
          active: false,
          capabilities: { snapshot: true, interaction: true, rendererEval: true },
        },
      ],
      takeHeapSnapshot: async (target, opts) => {
        seenExpectedIds.push(opts.expectedSurfaceId)
        if (target === 'renderer' && opts.expectedSurfaceId !== undefined) {
          const active = await session.activeSurface()
          if (active.id !== opts.expectedSurfaceId) {
            throw new StagewrightError('SURFACE_NOT_ACTIVE', 'Surface switched.', {
              surfaceId: opts.expectedSurfaceId,
              activeSurfaceId: active.id,
            })
          }
        }
        return writeFakeSnapshot(opts, buildSnapshotJson([]))
      },
    })
    let switched = false
    const origClick = session.click.bind(session)
    session.click = async (selector, opts) => {
      if (!switched) {
        switched = true
        await session.activateSurface('s2')
      }
      return origClick(selector, opts)
    }

    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session,
      allowEval: false,
    })
    await lifecycle.launch(server)
    const res = await server.dispatcher.dispatch('budget_memory_leak_check', {
      target: 'renderer',
      action: { kind: 'click', selector: '#switch' },
      warmup: 0,
      repetitions: 3,
      settleMs: 0,
    })
    expect(res).toMatchObject({ ok: false, code: 'SURFACE_NOT_ACTIVE' })
    expect(seenExpectedIds).toEqual(['s1', 's1'])
  })

  it('stops immediately on cancellation signal and cleans up temp snapshots', async () => {
    let clicks = 0
    const createdDirs: string[] = []
    const controller = new AbortController()

    const session = new FakeSession({
      takeHeapSnapshot: async (_t, opts) => {
        createdDirs.push(path.dirname(opts.outputPath))
        return writeFakeSnapshot(opts, buildSnapshotJson([]))
      },
    })
    session.click = async () => {
      clicks += 1
      if (clicks === 2) controller.abort(new Error('cancelled by caller'))
    }

    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session,
      allowEval: false,
    })
    await lifecycle.launch(server)
    const res = await server.dispatcher.dispatch(
      'budget_memory_leak_check',
      {
        target: 'renderer',
        action: { kind: 'click', selector: '#x' },
        warmup: 0,
        repetitions: 10,
        settleMs: 0,
      },
      { signal: controller.signal },
    )
    expect(res).toMatchObject({ ok: false, code: 'OPERATION_CANCELLED' })
    expect(clicks).toBe(2)
    // Allow async onCancel cleanup to finish removing the temp directory.
    await new Promise((r) => setTimeout(r, 50))
    for (const dir of createdDirs) {
      await expect(stat(dir)).rejects.toThrow()
    }
  })

  it('rejects guaranteed sleep time exceeding timeoutMs with BAD_ARGUMENT', async () => {
    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session: new FakeSession(),
      allowEval: false,
    })
    const res = await server.dispatcher.dispatch('budget_memory_leak_check', {
      action: { kind: 'click_sequence', selectors: ['#a', '#b'], delayMs: 2_000 },
      warmup: 2,
      repetitions: 3,
      settleMs: 500,
      timeoutMs: 5_000, // guaranteed sleep = (2+3)*2000 + 2*500 = 11000 > 5000
    })
    expect(res).toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      error: expect.stringContaining('Guaranteed sleep time'),
    })
  })

  it('returns timeout immediately while an abandoned capture is still running, blocks concurrent call with CAPTURE_IN_PROGRESS, then cleans up and allows retry once settled', async () => {
    let releaseHungCapture: (() => void) | undefined
    let callNum = 0
    const createdDirs: string[] = []

    const session = new FakeSession({
      takeHeapSnapshot: async (_t, opts) => {
        callNum += 1
        createdDirs.push(path.dirname(opts.outputPath))
        if (callNum === 1) {
          // Hang until test explicitly resolves it — simulating a blocked main-process capture.
          await new Promise<void>((resolve) => {
            releaseHungCapture = resolve
          })
          await writeFile(opts.outputPath, '{}')
          return { path: opts.outputPath, bytes: 2, durationMs: 200 }
        }
        return writeFakeSnapshot(opts, buildSnapshotJson([]))
      },
    })

    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session,
      allowEval: false,
    })
    await lifecycle.launch(server)

    const started = Date.now()
    const timedOut = await server.dispatcher.dispatch('budget_memory_leak_check', {
      target: 'renderer',
      action: { kind: 'click', selector: '#x' },
      warmup: 0,
      repetitions: 3,
      settleMs: 0,
      snapshotTimeoutMs: 1_000,
      timeoutMs: 5_000,
    })
    const elapsed = Date.now() - started

    expect(timedOut).toMatchObject({ ok: false, code: 'CDP_TIMEOUT' })
    expect(elapsed).toBeLessThan(3_000)
    expect(releaseHungCapture).toBeDefined()

    // While the abandoned capture is still unsettled, a new call fails fast with budget.CAPTURE_IN_PROGRESS.
    const blocked = await server.dispatcher.dispatch('budget_memory_leak_check', {
      target: 'renderer',
      action: { kind: 'click', selector: '#x' },
      warmup: 0,
      repetitions: 3,
      settleMs: 0,
    })
    expect(blocked).toMatchObject({
      ok: false,
      code: 'budget.CAPTURE_IN_PROGRESS',
      retryable: true,
    })

    // Now let the abandoned capture finish; cleanup removes its temp dir and the next call succeeds.
    releaseHungCapture?.()
    await new Promise((r) => setTimeout(r, 50))
    const firstDir = createdDirs[0]
    expect(firstDir).toBeDefined()
    if (firstDir !== undefined) await expect(stat(firstDir)).rejects.toThrow()

    const recovered = await server.dispatcher.dispatch('budget_memory_leak_check', {
      target: 'renderer',
      action: { kind: 'click', selector: '#x' },
      warmup: 0,
      repetitions: 3,
      settleMs: 0,
    })
    expect(recovered).toMatchObject({ ok: true, suspect: false })
  })

  it('validates snapshotDir confinement, requires keepSnapshots: true, and creates a private 0o700 child dir', async () => {
    const appRoot = await makeTempDir('sw-leak-root-')
    const outsideDir = await makeTempDir('sw-leak-out-')
    const snapRoot = path.join(appRoot, 'snaps')
    const mainFile = path.join(appRoot, 'main.js')
    await writeFile(mainFile, '')

    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session: new FakeSession({
        takeHeapSnapshot: async (_t, opts) => writeFakeSnapshot(opts, buildSnapshotJson([])),
      }),
      allowEval: true,
      appRoot,
    })
    const launched = (await server.dispatcher.dispatch('electron_launch', {
      main: mainFile,
    })) as Record<string, unknown>
    expect(launched['ok']).toBe(true)

    // snapshotDir without keepSnapshots: true -> BAD_ARGUMENT
    expect(
      await server.dispatcher.dispatch('budget_memory_leak_check', {
        action: { kind: 'click', selector: '#x' },
        snapshotDir: snapRoot,
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

    // relative snapshotDir -> ABSOLUTE_PATH_REQUIRED
    expect(
      await server.dispatcher.dispatch('budget_memory_leak_check', {
        action: { kind: 'click', selector: '#x' },
        keepSnapshots: true,
        snapshotDir: 'relative/snaps',
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      }),
    ).toMatchObject({ ok: false, code: 'ABSOLUTE_PATH_REQUIRED' })

    // snapshotDir outside --app-root -> BAD_ARGUMENT
    expect(
      await server.dispatcher.dispatch('budget_memory_leak_check', {
        action: { kind: 'click', selector: '#x' },
        keepSnapshots: true,
        snapshotDir: outsideDir,
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

    // Valid snapshotDir inside --app-root -> creates private 0o700 child dir containing snapshots.
    const ok = (await server.dispatcher.dispatch('budget_memory_leak_check', {
      action: { kind: 'click', selector: '#x' },
      keepSnapshots: true,
      snapshotDir: snapRoot,
      warmup: 0,
      repetitions: 3,
      settleMs: 0,
    })) as Record<string, unknown>

    expect(ok['ok']).toBe(true)
    const childDir = ok['snapshot_dir'] as string
    expect(path.dirname(childDir)).toBe(snapRoot)
    const dirStat = await stat(childDir)
    if (process.platform !== 'win32') {
      expect(dirStat.mode & 0o777).toBe(0o700)
    }
    const files = await readdir(childDir)
    expect(files.sort()).toEqual(['after-renderer.heapsnapshot', 'baseline-renderer.heapsnapshot'])
  })

  it('maps invalid snapshot JSON to budget.SNAPSHOT_INVALID and cleans up temp files', async () => {
    const createdDirs: string[] = []
    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session: new FakeSession({
        takeHeapSnapshot: async (_t, opts) => {
          createdDirs.push(path.dirname(opts.outputPath))
          await writeFile(opts.outputPath, '{"truncated": true')
          return { path: opts.outputPath, bytes: 18, durationMs: 2 }
        },
      }),
      allowEval: false,
    })
    await lifecycle.launch(server)

    const res = await server.dispatcher.dispatch('budget_memory_leak_check', {
      action: { kind: 'click', selector: '#x' },
      warmup: 0,
      repetitions: 3,
      settleMs: 0,
    })
    expect(res).toMatchObject({ ok: false, code: 'budget.SNAPSHOT_INVALID' })
    const invalidDir = createdDirs[0]
    expect(invalidDir).toBeDefined()
    if (invalidDir !== undefined) await expect(stat(invalidDir)).rejects.toThrow()
  })

  it('propagates HEAP_SNAPSHOT_TOO_LARGE and removes temp directory', async () => {
    const createdDirs: string[] = []
    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session: new FakeSession({
        takeHeapSnapshot: async (_t, opts) => {
          createdDirs.push(path.dirname(opts.outputPath))
          throw new StagewrightError('HEAP_SNAPSHOT_TOO_LARGE', 'too big', {
            maxBytes: opts.maxBytes,
          })
        },
      }),
      allowEval: false,
    })
    await lifecycle.launch(server)

    const res = await server.dispatcher.dispatch('budget_memory_leak_check', {
      action: { kind: 'click', selector: '#x' },
      maxSnapshotMb: 1,
      warmup: 0,
      repetitions: 3,
      settleMs: 0,
    })
    expect(res).toMatchObject({ ok: false, code: 'HEAP_SNAPSHOT_TOO_LARGE' })
    const largeDir = createdDirs[0]
    expect(largeDir).toBeDefined()
    if (largeDir !== undefined) await expect(stat(largeDir)).rejects.toThrow()
  })

  it('holds CAPTURE_IN_PROGRESS and preserves workDir on PlaywrightSession until hung main app.evaluate settles', async () => {
    let releaseMain: (() => void) | undefined
    let capturedPath: string | undefined
    let evalCall = 0

    const fakePage = {
      url: () => 'http://127.0.0.1/index.html',
      title: async () => 'App',
      isClosed: () => false,
      evaluate: async () => undefined,
      click: async () => undefined,
      on: () => undefined,
      context: () => ({
        cookies: async () => [],
        addCookies: async () => undefined,
        clearCookies: async () => undefined,
        storageState: async () => ({ cookies: [], origins: [] }),
      }),
    }
    const fakeApp = {
      windows: () => [fakePage],
      firstWindow: async () => fakePage,
      on: () => undefined,
      evaluate: async (_fn: unknown, payload?: { arg?: { outputPath?: string } }) => {
        evalCall += 1
        const out = payload?.arg?.outputPath
        if (evalCall === 1) {
          capturedPath = out
          await new Promise<void>((resolve) => {
            releaseMain = resolve
          })
          if (out !== undefined) {
            await writeFile(out, buildSnapshotJson([]), { mode: 0o600 })
          }
          return { ok: true, bytes: 10 }
        }
        if (out !== undefined) {
          await writeFile(out, buildSnapshotJson([]), { mode: 0o600 })
        }
        return { ok: true, bytes: 10 }
      },
      close: async () => undefined,
      process: () => ({ pid: 4242, kill: () => true }),
    }

    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => fakeApp as never }),
    })
    const server = await createServer({
      plugins: [budgetPlugin],
      allowEval: true,
      transports: new TransportRegistry({ transports: [transport] }),
    })
    try {
      const mainFile = await lifecycle.fixtureMain()
      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: mainFile,
      })) as Record<string, unknown>
      expect(launched['ok']).toBe(true)

      const timedOut = await server.dispatcher.dispatch('budget_memory_leak_check', {
        target: 'main',
        action: { kind: 'click', selector: '#x' },
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
        snapshotTimeoutMs: 1_000,
        timeoutMs: 5_000,
      })
      expect(timedOut).toMatchObject({ ok: false, code: 'CDP_TIMEOUT' })
      expect(capturedPath).toBeDefined()
      const workDir = path.dirname(capturedPath as string)

      // Work directory must still exist while the hung app.evaluate has not settled.
      await new Promise((r) => setTimeout(r, 30))
      expect((await stat(workDir)).isDirectory()).toBe(true)

      // Overlapping call must fail fast with budget.CAPTURE_IN_PROGRESS.
      const overlapping = await server.dispatcher.dispatch('budget_memory_leak_check', {
        target: 'main',
        action: { kind: 'click', selector: '#x' },
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      })
      expect(overlapping).toMatchObject({
        ok: false,
        code: 'budget.CAPTURE_IN_PROGRESS',
        retryable: true,
      })

      // Release hung app.evaluate; workDir is then deleted and next call succeeds.
      releaseMain?.()
      await new Promise((r) => setTimeout(r, 80))
      await expect(stat(workDir)).rejects.toThrow()

      const next = await server.dispatcher.dispatch('budget_memory_leak_check', {
        target: 'main',
        action: { kind: 'click', selector: '#x' },
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      })
      expect(next).toMatchObject({ ok: true, suspect: false })
    } finally {
      await server.close()
    }
  })

  it('does not delete workDir via onCancel while takeHeapSnapshot is actively in flight', async () => {
    let releaseCapture: (() => void) | undefined
    let activeDir: string | undefined
    const controller = new AbortController()

    const session = new FakeSession({
      takeHeapSnapshot: async (_t, opts) => {
        activeDir = path.dirname(opts.outputPath)
        // Trigger caller cancellation mid-capture; RequestOperation runs onCancel synchronously.
        setTimeout(() => controller.abort(new Error('cancel mid-capture')), 10)
        await new Promise<void>((resolve) => {
          releaseCapture = resolve
        })
        await writeFile(opts.outputPath, '{}')
        return { path: opts.outputPath, bytes: 2, durationMs: 50 }
      },
    })

    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session,
      allowEval: false,
    })
    await lifecycle.launch(server)

    const res = await server.dispatcher.dispatch(
      'budget_memory_leak_check',
      {
        target: 'renderer',
        action: { kind: 'click', selector: '#x' },
        warmup: 0,
        repetitions: 3,
        settleMs: 0,
      },
      { signal: controller.signal },
    )
    expect(res).toMatchObject({ ok: false, code: 'OPERATION_CANCELLED' })
    expect(activeDir).toBeDefined()

    // Even after a brief delay, workDir must NOT be deleted while capture is still in flight.
    await new Promise((r) => setTimeout(r, 40))
    expect((await stat(activeDir as string)).isDirectory()).toBe(true)

    // Once the capture finishes, cleanup deletes workDir.
    releaseCapture?.()
    await new Promise((r) => setTimeout(r, 60))
    await expect(stat(activeDir as string)).rejects.toThrow()
  })

  it('pins expectedSurfaceId for renderer_eval even when target is main and enforces 100k code cap', async () => {
    const evalOptsSeen: Array<string | undefined> = []
    const session = new FakeSession({
      surfaces: [
        {
          id: 'pinned-win',
          kind: 'window',
          active: true,
          capabilities: { snapshot: true, interaction: true, rendererEval: true },
        },
      ],
      evaluate: async (_target, body, _arg, opts) => {
        if (body === 'window.__tick = 1') evalOptsSeen.push(opts?.expectedSurfaceId)
        return undefined
      },
      takeHeapSnapshot: async (_t, opts) => writeFakeSnapshot(opts, buildSnapshotJson([])),
    })

    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session,
      allowEval: true,
    })
    await lifecycle.launch(server)

    const res = await server.dispatcher.dispatch('budget_memory_leak_check', {
      target: 'main',
      action: { kind: 'renderer_eval', code: 'window.__tick = 1' },
      warmup: 1,
      repetitions: 3,
      settleMs: 0,
    })
    expect(res).toMatchObject({ ok: true })
    expect(evalOptsSeen).toEqual(['pinned-win', 'pinned-win', 'pinned-win', 'pinned-win'])

    // Overly large eval code is rejected by Zod schema before AST preflight.
    const oversized = await server.dispatcher.dispatch('budget_memory_leak_check', {
      target: 'renderer',
      action: { kind: 'renderer_eval', code: 'a'.repeat(100_001) },
      warmup: 0,
      repetitions: 3,
      settleMs: 0,
    })
    expect(oversized).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
  })

  it('allows reload on CdpSession-shaped top-level surfaces with kind "other" and no parentId', async () => {
    const evaluate: FakeEvaluate = async (_target, body) => {
      if (body.includes('__stagewrightReloadMark = arg.mark')) return true
      if (body.includes('__stagewrightReloadMark === arg.mark')) return false
      if (body.includes('hasMeaningfulText')) return { ready: true }
      if (body.includes('__stagewrightFrames')) return { painted: true }
      return undefined
    }
    const session = new FakeSession({
      transport: 'cdp',
      windows: [{ id: 'cdp-p1', index: 0, title: 'CDP App', visible: true, focused: true }],
      surfaces: [
        {
          id: 'cdp-surface-1',
          kind: 'other',
          active: true,
          capabilities: { snapshot: true, interaction: true, rendererEval: true },
        },
      ],
      evaluate,
      takeHeapSnapshot: async (_t, opts) => writeFakeSnapshot(opts, buildSnapshotJson([])),
    })

    const { server } = await lifecycle.createPluginTestServer(budgetPlugin, {
      session,
      allowEval: false,
    })
    await lifecycle.launch(server)

    const res = await server.dispatcher.dispatch('budget_memory_leak_check', {
      target: 'renderer',
      action: { kind: 'reload' },
      warmup: 0,
      repetitions: 3,
      settleMs: 0,
    })
    expect(res).toMatchObject({ ok: true, suspect: false })
  })
})
