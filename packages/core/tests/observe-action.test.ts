/**
 * Unit and tool-dispatch tests for opt-in post-action observation (`observe: true`)
 * across the 9 mutating core tools (`electron_click`, `electron_type`,
 * `electron_keyboard_type`, `electron_type_into_editor`, `electron_select_option`,
 * `electron_check`, `electron_key`, `electron_navigate`, `electron_reload`).
 */

import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vite-plus/test'

import { type ErrorResponse, type SuccessResponse } from '../src/errors/envelope.js'
import { StagewrightError } from '../src/errors/registry.js'
import { ArtifactStore } from '../src/resources/artifacts.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { type Snapshot, walkAccessibilityTree } from '../src/snapshot/index.js'
import {
  checkTool,
  clickTool,
  keyTool,
  keyboardTypeTool,
  selectOptionTool,
  typeIntoEditorTool,
  typeTool,
} from '../src/tools/interaction/index.js'
import { navigateTool } from '../src/tools/lifecycle/navigate.js'
import { reloadTool } from '../src/tools/lifecycle/reload.js'
import {
  captureObserveWatermark,
  collectPostActionObservation,
  sliceSinceWatermark,
  type PostActionObservation,
} from '../src/tools/observe-action.js'
import type {
  SurfaceDescriptor,
  TransportCapabilities,
  WindowDescriptor,
} from '../src/transports/index.js'
import { fullCapabilities } from '../../testkit/src/capabilities.js'
import { FakeSession, FakeTransport, type FakeEvaluate } from './helpers/fake-transport.js'

vi.mock('../src/tools/snapshot/inject.js', () => ({
  buildRetagBody: () => 'RETAG',
  buildWalkBody: () => 'WALK',
  buildProbeBody: () => 'PROBE',
  loadInjectedWalker: () => 'BUNDLE',
  runWalk: <T>(
    session: {
      evaluate<U>(target: 'renderer' | 'main', body: string, arg: unknown): Promise<U>
    },
    _bundle: string,
    arg: unknown,
  ) => session.evaluate<T>('renderer', 'WALK', arg),
  runProbe: <T>(
    session: {
      evaluate<U>(target: 'renderer' | 'main', body: string, arg: unknown): Promise<U>
    },
    _bundle: string,
    arg: unknown,
  ) => session.evaluate<T>('renderer', 'PROBE', arg),
}))

const MAIN_WINDOW: WindowDescriptor = {
  id: 'w1',
  index: 0,
  title: 'Main',
  url: 'https://app.test/home',
  visible: true,
  focused: true,
}

function snap(
  html: string,
  meta: Partial<{ url: string; title: string; navMs: number }> = {},
): Snapshot {
  const dom = new JSDOM(html, { url: meta.url ?? 'https://app.test/home' })
  if (meta.title !== undefined) dom.window.document.title = meta.title
  const snapshot = walkAccessibilityTree(dom.window.document, {})
  return {
    ...snapshot,
    meta: {
      ...snapshot.meta,
      url: meta.url ?? 'https://app.test/home',
      title: meta.title ?? 'App',
      navigation_started_at_ms: meta.navMs ?? 1000,
    },
  }
}

type ObservedSuccess = SuccessResponse & { observation?: PostActionObservation }

function createHarness(
  opts: {
    evaluate?: FakeEvaluate
    capabilities?: TransportCapabilities
    surfaces?: readonly SurfaceDescriptor[]
    artifacts?: ArtifactStore
    interactionError?: Error
    windows?: readonly WindowDescriptor[]
    consoleCap?: number
    networkCap?: number
  } = {},
) {
  const sessions = new SessionManager()
  const snapshots = new SnapshotStore()
  const session = new FakeSession({
    id: 'sess',
    windows: opts.windows ?? [MAIN_WINDOW],
    ...(opts.evaluate !== undefined ? { evaluate: opts.evaluate } : {}),
    ...(opts.surfaces !== undefined ? { surfaces: opts.surfaces } : {}),
    ...(opts.interactionError !== undefined ? { interactionError: opts.interactionError } : {}),
    ...(opts.networkCap !== undefined ? { networkCap: opts.networkCap } : {}),
  })
  const transport = new FakeTransport(
    opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {},
  )
  const managed = sessions.register(transport, session)
  const dispatcher = new Dispatcher({
    sessions,
    snapshots,
    ...(opts.artifacts !== undefined ? { artifacts: opts.artifacts } : {}),
  })
  dispatcher.registerAll([
    clickTool,
    typeTool,
    keyboardTypeTool,
    typeIntoEditorTool,
    selectOptionTool,
    checkTool,
    keyTool,
    navigateTool,
    reloadTool,
  ])
  return { sessions, snapshots, session, transport, managed, dispatcher }
}

describe('sliceSinceWatermark', () => {
  it('slices normal additions, handles burst rollover > cap, and falls back to timestamp on clear', () => {
    const items = [
      { id: 1, timestamp: 100 },
      { id: 2, timestamp: 200 },
      { id: 3, timestamp: 300 },
    ]
    // Normal: 1 item existed before, 2 new added.
    expect(sliceSinceWatermark(items, 0, 1, 150).map((i) => i.id)).toEqual([2, 3])

    // Ring-buffer rollover: cap=3, watermarkTotal=3, 2 new added -> overflowed=2, afterTotal=5, delta=2.
    expect(sliceSinceWatermark(items, 2, 3, 150).map((i) => i.id)).toEqual([2, 3])

    // Burst rollover > cap: watermarkTotal=3, 10 new added -> overflowed=10, afterTotal=13, delta=10 -> clamped to 3.
    expect(sliceSinceWatermark(items, 10, 3, 150).map((i) => i.id)).toEqual([1, 2, 3])

    // Negative delta (concurrent clear): watermarkTotal=50, afterTotal=3 -> timestamp >= startedAt.
    expect(sliceSinceWatermark(items, 0, 50, 200).map((i) => i.id)).toEqual([2, 3])

    // Concurrent clear followed by >= watermarkTotal new events (delta >= 0): generationChanged forces timestamp fallback.
    expect(
      sliceSinceWatermark(
        [
          { id: 10, timestamp: 1050 },
          { id: 11, timestamp: 1050 },
        ],
        0,
        2,
        1000,
        { generationChanged: true, generationTracked: true },
      ).map((i) => i.id),
    ).toEqual([10, 11])

    // Fallback even without generationChanged when an item before the assumed watermark boundary has timestamp > startedAt.
    expect(
      sliceSinceWatermark(
        [
          { id: 20, timestamp: 1050 },
          { id: 21, timestamp: 1050 },
          { id: 22, timestamp: 1050 },
        ],
        0,
        2,
        1000,
      ).map((i) => i.id),
    ).toEqual([20, 21, 22])

    // Untracked console buffer with +10ms V8 clock skew on a pre-action entry (delta === 0) must NOT trigger fallback.
    expect(
      sliceSinceWatermark([{ id: 30, timestamp: 1010 }], 0, 1, 1000, {
        boundaryClockSlackMs: 50,
        fallbackMinTimestamp: 950,
      }),
    ).toEqual([])
  })
})

describe('opt-in post-action observation (observe)', () => {
  it('performs zero walk/console/network reads and omits observation when observe is omitted or false', async () => {
    let evalCalls = 0
    const { dispatcher, session, snapshots } = createHarness({
      evaluate: async () => {
        evalCalls += 1
        return snap('<button>Save</button>')
      },
    })
    const consoleSpy = vi.spyOn(session, 'consoleLogs')
    const networkSpy = vi.spyOn(session, 'networkEvents')
    snapshots.set('sess', snap('<button>Save</button>'))

    const r1 = (await dispatcher.dispatch('electron_click', { ref: 1 })) as ObservedSuccess
    const r2 = (await dispatcher.dispatch('electron_click', {
      ref: 1,
      observe: false,
    })) as ObservedSuccess

    expect(r1.ok).toBe(true)
    expect(r1.observation).toBeUndefined()
    expect(r2.ok).toBe(true)
    expect(r2.observation).toBeUndefined()
    expect(evalCalls).toBe(0)
    expect(consoleSpy).not.toHaveBeenCalled()
    expect(networkSpy).not.toHaveBeenCalled()
  })

  it('attaches delta observation across all 9 target tools without deadlocking withRefLock', async () => {
    let currentSnap = snap(
      '<button>Go</button><input aria-label="Name" /><select aria-label="Color"><option value="a">A</option></select><input type="checkbox" aria-label="Agree" /><div id="ed">old</div>',
    )
    const nextSnap = snap(
      '<button>Go</button><input aria-label="Name" value="Ada" /><select aria-label="Color"><option value="a">A</option></select><input type="checkbox" aria-label="Agree" checked /><div id="ed">new</div><h2>Saved</h2>',
    )
    let editorReads = 0
    let markRead = false
    const { dispatcher, snapshots } = createHarness({
      evaluate: async (_target, body) => {
        if (body === 'WALK') return currentSnap
        if (body === 'RETAG') return 0
        if (body === 'PROBE') return { found: true, role: 'textbox', name: 'Name', editable: true }
        if (body.includes('__swQueryTarget')) {
          editorReads += 1
          return editorReads % 2 === 1 ? 'old' : 'new'
        }
        if (body.includes('Object.defineProperty(globalThis, "__stagewrightNavMark"'))
          return 'https://app.test/home'
        if (body.includes('__stagewrightNavMark === arg.mark')) {
          return { sameDoc: true, url: 'https://app.test/settings' }
        }
        if (body.includes('delete globalThis.__stagewrightNavMark')) return true
        if (body.includes('__stagewrightReloadMark = arg.mark')) {
          markRead = true
          return 'https://app.test/home'
        }
        if (body.includes('__stagewrightReloadMark === arg.mark')) return !markRead
        if (body.includes('hasMeaningfulText')) return { ready: true }
        if (body.includes('requestAnimationFrame')) return { painted: true }
        if (body.includes('location.href')) return 'https://app.test/settings'
        return true
      },
    })

    const calls: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['electron_click', { ref: 1, observe: true }],
      ['electron_type', { ref: 2, text: 'Ada', observe: true }],
      ['electron_keyboard_type', { ref: 2, text: 'Ada', observe: true }],
      ['electron_type_into_editor', { ref: 1, text: 'new', observe: true }],
      ['electron_select_option', { ref: 3, values: ['a'], observe: true }],
      ['electron_check', { ref: 4, checked: true, observe: true }],
      ['electron_key', { ref: 2, key: 'Enter', observe: true }],
      ['electron_navigate', { path: '/settings', observe: true }],
      ['electron_reload', { observe: true }],
    ]

    for (const [tool, args] of calls) {
      snapshots.set(
        'sess',
        snap(
          '<button>Go</button><input aria-label="Name" /><select aria-label="Color"><option value="a">A</option></select><input type="checkbox" aria-label="Agree" /><div id="ed">old</div>',
        ),
      )
      currentSnap = nextSnap
      const res = (await dispatcher.dispatch(tool, args)) as ObservedSuccess
      expect(res.ok, `${tool} failed: ${JSON.stringify(res)}`).toBe(true)
      expect(res.observation, `${tool} missing observation`).toBeDefined()
      if (tool === 'electron_reload') {
        expect(res.observation?.kind).toBe('full')
        expect(res.observation?.renderer_reloaded).toBe(true)
      } else {
        expect(res.observation?.kind, tool).toBe('diff')
        expect(res.observation?.diff_text, tool).toContain('+ ')
        expect(res.observation?.counts?.added, tool).toBeGreaterThan(0)
      }
      expect(snapshots.get('sess')).toBeDefined()
    }
  })

  it('omits observation when the action fails', async () => {
    const { dispatcher, snapshots } = createHarness({
      interactionError: new StagewrightError('ELEMENT_DISABLED', 'element is disabled'),
    })
    snapshots.set('sess', snap('<button>Save</button>'))
    const res = (await dispatcher.dispatch('electron_click', {
      ref: 1,
      observe: true,
    })) as ErrorResponse & { observation?: unknown }
    expect(res.ok).toBe(false)
    expect(res.code).toBe('ELEMENT_DISABLED')
    expect(res.observation).toBeUndefined()
  })

  it('captures watermark inside withFreshRefs so a queued ref action excludes earlier action errors and requests', async () => {
    let releaseFirstClick!: () => void
    let notifyFirstStarted!: () => void
    const firstStartedGate = new Promise<void>((r) => {
      notifyFirstStarted = r
    })
    let clickCount = 0

    const { dispatcher, session, snapshots } = createHarness({
      evaluate: async (_target, body) => {
        if (body === 'WALK') return snap('<button>Go</button><p>Done</p>')
        if (body === 'RETAG') return 0
        return true
      },
    })
    await session.startNetworkCapture({ urls: ['/api/'] })
    snapshots.set('sess', snap('<button>Go</button>'))

    const origClick = session.click.bind(session)
    session.click = async (selector, opts) => {
      clickCount += 1
      const current = clickCount
      await origClick(selector, opts)
      if (current === 1) {
        notifyFirstStarted()
        await new Promise<void>((resolve) => {
          releaseFirstClick = resolve
        })
        session.emitConsole({ type: 'error', text: 'first-action-error', timestamp: Date.now() })
        session.emitNetwork({
          method: 'POST',
          url: 'https://app.test/api/first',
          status: 500,
          ok: false,
          timestamp: Date.now(),
        })
      } else {
        session.emitConsole({ type: 'error', text: 'second-action-error', timestamp: Date.now() })
      }
    }

    const p1 = dispatcher.dispatch('electron_click', { ref: 1, observe: true })
    await firstStartedGate
    // Queue second ref action while first still holds withRefLock.
    const p2 = dispatcher.dispatch('electron_click', { ref: 1, observe: true })
    await new Promise((r) => setTimeout(r, 15))
    releaseFirstClick()

    const [r1, r2] = (await Promise.all([p1, p2])) as [ObservedSuccess, ObservedSuccess]
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    expect(r1.observation?.errors.map((e) => e.text)).toContain('first-action-error')
    expect(r2.observation?.errors.map((e) => e.text)).toEqual(['second-action-error'])
    expect(r2.observation?.failed_requests).toEqual([])
  })

  it('preserves diff and reload detection against watermark.baselineSnapshot when a concurrent snapshot overwrites the store during settle', async () => {
    const initial = snap('<button>Save</button>', { navMs: 1000 })
    const updatedSameDoc = snap('<button>Save</button><h2>Updated</h2>', { navMs: 1000 })
    const reloadedDoc = snap('<h1>New Page</h1>', { url: 'https://app.test/next', navMs: 2000 })

    // (a) Same-doc concurrent snapshot overwrites SnapshotStore before observation walks.
    {
      let phase = 'before'
      const { dispatcher, snapshots } = createHarness({
        evaluate: async (_target, body) => {
          if (body.includes('requestAnimationFrame') && phase === 'before') {
            phase = 'interleaved'
            // Concurrent electron_snapshot already wrote updatedSameDoc into the store!
            snapshots.set('sess', updatedSameDoc)
            return true
          }
          if (body === 'WALK') return updatedSameDoc
          if (body === 'RETAG') return 0
          return true
        },
      })
      snapshots.set('sess', initial)
      const res = (await dispatcher.dispatch('electron_click', {
        ref: 1,
        observe: true,
      })) as ObservedSuccess
      expect(res.ok).toBe(true)
      expect(res.observation?.kind).toBe('diff')
      expect(res.observation?.renderer_reloaded).toBe(false)
      expect(res.observation?.counts?.added).toBeGreaterThan(0)
      expect(res.observation?.diff_text).toContain('Updated')
    }

    // (b) After click navigation, a concurrent snapshot already stored reloadedDoc.
    {
      let interleaved = false
      const { dispatcher, snapshots } = createHarness({
        evaluate: async (_target, body) => {
          if (body.includes('requestAnimationFrame') && !interleaved) {
            interleaved = true
            snapshots.set('sess', reloadedDoc)
            return true
          }
          if (body.includes('hasMeaningfulText')) return { ready: true }
          if (body === 'WALK') return reloadedDoc
          if (body === 'RETAG') return 0
          return true
        },
      })
      snapshots.set('sess', initial)
      const res = (await dispatcher.dispatch('electron_click', {
        ref: 1,
        observe: true,
      })) as ObservedSuccess
      expect(res.ok).toBe(true)
      expect(res.observation?.renderer_reloaded).toBe(true)
      expect(res.observation?.kind).toBe('full')
      expect(res.observation?.url_changed).toBe(true)
      expect(res.observation?.previous_url).toBe('https://app.test/home')
      expect(res.observation?.url).toBe('https://app.test/next')
    }
  })

  it('falls back cleanly to kind: full when active surface switches during the action', async () => {
    const surfaces: SurfaceDescriptor[] = [
      {
        id: 'surf-main',
        kind: 'window',
        active: true,
        capabilities: { snapshot: true, interaction: true, rendererEval: true },
      },
      {
        id: 'surf-modal',
        kind: 'frame',
        active: false,
        capabilities: { snapshot: true, interaction: true, rendererEval: true },
      },
    ]
    const { dispatcher, session, snapshots } = createHarness({
      surfaces,
      evaluate: async (_target, body) => {
        if (body === 'WALK')
          return snap('<button>Confirm</button>', { url: 'https://app.test/modal' })
        if (body === 'RETAG') return 0
        return true
      },
    })
    snapshots.set('sess', snap('<button>Open</button>'), 'surf-main')
    const origClick = session.click.bind(session)
    session.click = async (sel, opts) => {
      await origClick(sel, opts)
      await session.activateSurface('surf-modal')
    }

    const res = (await dispatcher.dispatch('electron_click', {
      ref: 1,
      observe: true,
    })) as ObservedSuccess
    expect(res.ok).toBe(true)
    expect(res.observation?.surface_id).toBe('surf-modal')
    expect(res.observation?.kind).toBe('full')
    expect(res.observation?.snapshot_text).toContain('Confirm')
  })

  it('follows paint -> network quiet -> paint order with realTimers:true and reports network_settled true/false/null', async () => {
    // (1) paint -> network quiet -> paint -> walk (network_settled: true)
    {
      const trace: string[] = []
      const realTimerFlags: Array<boolean | undefined> = []
      let inflightChecks = 0
      const { dispatcher, session, snapshots } = createHarness({
        evaluate: async (_target, body, _arg, opts) => {
          if (body.includes('requestAnimationFrame')) {
            trace.push('paint')
            realTimerFlags.push(opts?.realTimers)
            return true
          }
          if (body === 'WALK') {
            trace.push('walk')
            return snap('<button>Go</button><p>Loaded</p>')
          }
          if (body === 'RETAG') return 0
          return true
        },
      })
      session.setInFlightNetworkCount(() => {
        inflightChecks += 1
        trace.push(`net:${inflightChecks === 1 ? 1 : 0}`)
        return inflightChecks === 1 ? 1 : 0
      })
      snapshots.set('sess', snap('<button>Go</button>'))
      const res = (await dispatcher.dispatch('electron_click', {
        ref: 1,
        observe: true,
      })) as ObservedSuccess
      expect(res.ok).toBe(true)
      expect(res.observation?.network_settled).toBe(true)
      // Must be initial paint -> net busy -> net quiet -> second paint -> walk.
      expect(trace).toEqual(['paint', 'net:1', 'net:0', 'paint', 'walk'])
      expect(realTimerFlags).toEqual([true, true])
    }

    // (2) Slow request exceeding 300ms budget -> network_settled: false
    {
      const { dispatcher, session, snapshots } = createHarness({
        evaluate: async (_target, body) => (body === 'WALK' ? snap('<button>Go</button>') : true),
      })
      session.setInFlightNetworkCount(1)
      snapshots.set('sess', snap('<button>Go</button>'))
      const res = (await dispatcher.dispatch('electron_click', {
        ref: 1,
        observe: true,
      })) as ObservedSuccess
      expect(res.ok).toBe(true)
      expect(res.observation?.network_settled).toBe(false)
    }

    // (3) Unarmed CDP / unsupported transport (returns undefined) -> network_settled: null
    {
      const { dispatcher, session, snapshots } = createHarness({
        evaluate: async (_target, body) => (body === 'WALK' ? snap('<button>Go</button>') : true),
      })
      session.setInFlightNetworkCount(undefined)
      snapshots.set('sess', snap('<button>Go</button>'))
      const res = (await dispatcher.dispatch('electron_click', {
        ref: 1,
        observe: true,
      })) as ObservedSuccess
      expect(res.ok).toBe(true)
      expect(res.observation?.network_settled).toBe(null)
    }
  })

  it('recovers from click-triggered full navigation via awaitRendererReady + retry walk, or degrades to unavailable if recovery fails', async () => {
    // Recovery succeeds after isRendererNavigation on first walk
    {
      let walkAttempts = 0
      let readyCalled = false
      const { dispatcher, snapshots } = createHarness({
        evaluate: async (_target, body) => {
          if (body.includes('hasMeaningfulText')) {
            readyCalled = true
            return { ready: true }
          }
          if (body.includes('requestAnimationFrame')) return { painted: true }
          if (body === 'WALK') {
            walkAttempts += 1
            if (walkAttempts === 1) {
              throw new Error(
                'page.evaluate: Execution context was destroyed, most likely because of a navigation.',
              )
            }
            return snap('<h1>Dashboard</h1>', { url: 'https://app.test/dashboard', navMs: 2000 })
          }
          if (body === 'RETAG') return 0
          return true
        },
      })
      snapshots.set('sess', snap('<a href="/dashboard">Go</a>', { navMs: 1000 }))
      const res = (await dispatcher.dispatch('electron_click', {
        ref: 1,
        observe: true,
      })) as ObservedSuccess
      expect(res.ok).toBe(true)
      expect(readyCalled).toBe(true)
      expect(walkAttempts).toBe(2)
      expect(res.observation?.renderer_reloaded).toBe(true)
      expect(res.observation?.kind).toBe('full')
      expect(res.observation?.snapshot_text).toContain('Dashboard')
    }

    // Recovery also fails -> degrades gracefully to kind: 'unavailable' with ok: true
    {
      const { dispatcher, snapshots } = createHarness({
        evaluate: async (_target, body) => {
          if (body.includes('hasMeaningfulText')) return { ready: false }
          if (body === 'WALK') {
            throw new Error(
              'page.evaluate: Execution context was destroyed, most likely because of a navigation.',
            )
          }
          return true
        },
      })
      snapshots.set('sess', snap('<button>Close</button>'))
      const res = (await dispatcher.dispatch('electron_click', {
        ref: 1,
        observe: true,
      })) as ObservedSuccess
      expect(res.ok).toBe(true)
      expect(res.observation?.kind).toBe('unavailable')
      expect(res.observation?.snapshot_error).toBeDefined()
      expect(res.observation?.network_settled).toBe(true)
    }
  })

  it('truncates large diffs and full snapshots on newline boundaries, preserves full counts, and publishes application/json artifact', async () => {
    const artifacts = new ArtifactStore()
    const manyButtons = Array.from(
      { length: 120 },
      (_, i) => `<button>Action item number ${i} with descriptive label text</button>`,
    ).join('')

    // Large diff -> truncated + pre-truncation counts + artifact
    {
      const { dispatcher, snapshots } = createHarness({
        artifacts,
        evaluate: async (_target, body) =>
          body === 'WALK' ? snap(`<button>Start</button>${manyButtons}`) : true,
      })
      snapshots.set('sess', snap('<button>Start</button>'))
      const res = (await dispatcher.dispatch('electron_click', {
        ref: 1,
        observe: true,
      })) as ObservedSuccess
      const obs = res.observation
      if (obs === undefined) throw new Error('expected observation')
      expect(obs.kind).toBe('diff')
      expect(obs.truncated).toBe(true)
      expect(obs.counts?.added).toBe(120)
      const diffText = obs.diff_text ?? ''
      expect(diffText.length).toBeLessThanOrEqual(6000)
      // Every line must be complete (no mid-line chop).
      for (const line of diffText.split('\n').slice(1)) {
        expect(line).toMatch(/^[+\-~] /)
      }
      expect(obs.artifact?.mimeType).toBe('application/json')
      const stored = obs.artifact ? artifacts.read(obs.artifact.uri) : undefined
      expect(stored).toBeDefined()
      const parsed = JSON.parse(stored?.bytes.toString('utf8') ?? '{}') as { added: unknown[] }
      expect(parsed.added).toHaveLength(120)
    }

    // Large full snapshot -> capped at 80 entries inline, full entry_count in field + header, artifact published
    {
      const { dispatcher } = createHarness({
        artifacts,
        evaluate: async (_target, body) => (body === 'WALK' ? snap(manyButtons) : true),
      })
      // No baseline snapshot -> kind: 'full'
      const res = (await dispatcher.dispatch('electron_click', {
        selector: 'button',
        observe: true,
      })) as ObservedSuccess
      const obs = res.observation
      if (obs === undefined) throw new Error('expected observation')
      expect(obs.kind).toBe('full')
      expect(obs.truncated).toBe(true)
      expect(obs.entry_count).toBe(120)
      expect(obs.snapshot_text).toContain('entries=120')
      expect((obs.snapshot_text ?? '').length).toBeLessThanOrEqual(6000)
      expect(obs.artifact?.mimeType).toBe('application/json')
      const stored = obs.artifact ? artifacts.read(obs.artifact.uri) : undefined
      const parsed = JSON.parse(stored?.bytes.toString('utf8') ?? '{}') as { entries: unknown[] }
      expect(parsed.entries).toHaveLength(120)
    }
  })

  it('filters new errors/pageerrors with clock-skew guard and caps, enforces network privacy projection, and never clears network buffer', async () => {
    const { dispatcher, session, snapshots } = createHarness({
      evaluate: async (_target, body) => (body === 'WALK' ? snap('<button>Go</button>') : true),
    })
    await session.startNetworkCapture({ urls: ['/api/'], captureBodies: true })
    const networkSpy = vi.spyOn(session, 'networkEvents')
    snapshots.set('sess', snap('<button>Go</button>'))

    // Pre-existing error before action -> must be excluded.
    session.emitConsole({ type: 'error', text: 'old-error', timestamp: Date.now() - 500 })

    const origClick = session.click.bind(session)
    session.click = async (sel, opts) => {
      await origClick(sel, opts)
      const now = Date.now()
      // Historical replayed V8 error (> 50ms old) -> excluded even though newly appended!
      session.emitConsole({ type: 'pageerror', text: 'replayed-historical', timestamp: now - 5000 })
      // Within 50ms clock-skew slack -> included!
      session.emitConsole({ type: 'error', text: 'skew-ok', timestamp: now - 20 })
      // Non-error log -> excluded!
      session.emitConsole({ type: 'log', text: 'info log', timestamp: now })
      // Emit 22 pageerrors to verify cap at 20 + errors_truncated + 400-char text cap.
      for (let i = 0; i < 22; i++) {
        session.emitConsole({
          type: 'pageerror',
          text: `err-${i}-${'x'.repeat(450)}`,
          timestamp: now + 1,
        })
      }
      // 200 OK request -> excluded from failed_requests.
      session.emitNetwork({
        method: 'GET',
        url: 'https://app.test/api/ok',
        status: 200,
        ok: true,
        timestamp: now,
      })
      // 500 request with sensitive headers, bodies, userinfo, query, and fragment -> strictly projected & sanitized.
      session.emitNetwork({
        method: 'POST',
        url: `https://alice:hunter2@app.test/api/fail/${'z'.repeat(350)}?access_token=SECRET#id_token=SECRET`,
        resourceType: 'fetch',
        status: 500,
        ok: false,
        requestHeaders: { authorization: 'Bearer SECRET' },
        responseHeaders: { 'set-cookie': 'sid=SECRET' },
        requestBody: '{"password":"SECRET"}',
        responseBody: '{"token":"SECRET"}',
        timestamp: now,
      })
      // Transport-level failure with oversized failure text -> capped at 200 chars.
      session.emitNetwork({
        method: 'GET',
        url: 'https://bob:pw@app.test/api/down?key=SECRET#frag',
        failure: `net::ERR_CONNECTION_REFUSED:${'f'.repeat(300)}`,
        timestamp: now,
      })
    }

    const res = (await dispatcher.dispatch('electron_click', {
      ref: 1,
      observe: true,
    })) as ObservedSuccess
    const obs = res.observation
    if (obs === undefined) throw new Error('expected observation')
    expect(obs.errors).toHaveLength(20)
    expect(obs.errors_truncated).toBe(3) // 1 skew-ok + 22 pageerrors = 23 -> 3 truncated
    expect(obs.errors[0]?.text).toBe('skew-ok')
    expect(obs.errors[1]?.text.length).toBeLessThanOrEqual(400)
    expect(obs.errors.some((e) => e.text === 'replayed-historical')).toBe(false)
    expect(obs.errors.some((e) => e.text === 'old-error')).toBe(false)

    expect(obs.failed_requests).toHaveLength(2)
    const firstReq = obs.failed_requests[0]
    if (firstReq === undefined) throw new Error('expected first failed request')
    expect(firstReq.method).toBe('POST')
    expect(firstReq.status).toBe(500)
    expect(firstReq.resource_type).toBe('fetch')
    expect(firstReq.url.length).toBeLessThanOrEqual(300)
    expect(firstReq.url).not.toContain('alice')
    expect(firstReq.url).not.toContain('hunter2')
    expect(firstReq.url).not.toContain('access_token')
    expect(firstReq.url).not.toContain('id_token')
    expect(JSON.stringify(firstReq)).not.toContain('SECRET')
    expect(Object.keys(firstReq).sort()).toEqual(['method', 'resource_type', 'status', 'url'])
    expect(obs.failed_requests[1]?.url).toBe('https://app.test/api/down')
    expect(obs.failed_requests[1]?.failure?.length).toBeLessThanOrEqual(200)
    expect(obs.failed_requests[1]?.failure).toContain('net::ERR_CONNECTION_REFUSED')

    // Never passed { clear: true } to networkEvents.
    for (const [optsArg] of networkSpy.mock.calls) {
      expect(optsArg?.clear).not.toBe(true)
    }
    expect((await session.networkEvents()).events).toHaveLength(3)
  })

  it('sanitizes and bounds error location.url (credentials, query/fragment, and huge data: URIs)', async () => {
    const { dispatcher, session, snapshots } = createHarness({
      evaluate: async (_target, body) => (body === 'WALK' ? snap('<button>Go</button>') : true),
    })
    snapshots.set('sess', snap('<button>Go</button>'))
    const origClick = session.click.bind(session)
    session.click = async (sel, opts) => {
      await origClick(sel, opts)
      const now = Date.now()
      session.emitConsole({
        type: 'pageerror',
        text: 'data-uri boom',
        timestamp: now,
        location: {
          url: `data:text/javascript;base64,${'A'.repeat(50_000)}`,
          line: 1,
          column: 10,
        },
      })
      session.emitConsole({
        type: 'error',
        text: 'cred-url boom',
        timestamp: now,
        location: {
          url: 'https://alice:hunter2@cdn.test/bundle.js?token=SECRET#hash',
          line: 42,
        },
      })
      session.emitConsole({
        type: 'error',
        text: 'nested-blob boom',
        timestamp: now,
        location: {
          url: 'blob:https://alice:hunter2@app.test/id?tok=SECRET#frag',
        },
      })
      session.emitConsole({
        type: 'error',
        text: 'view-source boom',
        timestamp: now,
        location: {
          url: 'view-source:blob:https://alice:hunter2@app.test/id?tok=SECRET',
        },
      })
      session.emitConsole({
        type: 'error',
        text: 'whitespace-data boom',
        timestamp: now,
        location: {
          url: '   data:text/plain,SECRET_PAYLOAD',
        },
      })
      session.emitConsole({
        type: 'error',
        text: 'at-password boom',
        timestamp: now,
        location: {
          url: 'http://alice:p@ss@host:badport/path?tok=SECRET#frag',
        },
      })
      session.emitConsole({
        type: 'error',
        text: 'deep-nested boom',
        timestamp: now,
        location: {
          url: 'view-source:view-source:view-source:view-source:https://alice:hunter2@app.test/x',
        },
      })
      session.emitConsole({
        type: 'error',
        text: 'huge-malformed boom',
        timestamp: now,
        location: {
          url: `http://${'a'.repeat(65_536)}:badport/path`,
        },
      })
    }

    const res = (await dispatcher.dispatch('electron_click', {
      ref: 1,
      observe: true,
    })) as ObservedSuccess
    const obs = res.observation
    if (obs === undefined) throw new Error('expected observation')
    expect(obs.errors).toHaveLength(8)
    expect(obs.errors[0]?.location?.url).toBe('data:text/javascript;base64,[omitted]')
    expect((obs.errors[0]?.location?.url ?? '').length).toBeLessThanOrEqual(300)
    expect(obs.errors[0]?.location?.line).toBe(1)
    expect(obs.errors[1]?.location?.url).toBe('https://cdn.test/bundle.js')
    expect(obs.errors[2]?.location?.url).toBe('blob:https://app.test/id')
    expect(obs.errors[3]?.location?.url).toBe('view-source:blob:https://app.test/id')
    expect(obs.errors[4]?.location?.url).toBe('data:text/plain,[omitted]')
    expect(obs.errors[5]?.location?.url).toBe('http://host:badport/path')
    expect(obs.errors[6]?.location?.url).toBe(
      'view-source:view-source:view-source:view-source:[omitted]',
    )
    expect((obs.errors[7]?.location?.url ?? '').length).toBeLessThanOrEqual(300)
    expect(JSON.stringify(obs.errors)).not.toContain('hunter2')
    expect(JSON.stringify(obs.errors)).not.toContain('SECRET')
    expect(JSON.stringify(obs.errors)).not.toContain('p@ss')
    expect(JSON.stringify(obs.errors)).not.toContain('ss@host')
  })

  it('does not re-emit a stale pre-action error when renderer clock is +10ms ahead of Node clock on untracked consoleLogs', async () => {
    const { dispatcher, session, snapshots } = createHarness({
      evaluate: async (_target, body) => (body === 'WALK' ? snap('<button>Go</button>') : true),
    })
    // Simulate a transport that omits clearGeneration on consoleLogs().
    const preActionEntry = {
      type: 'error' as const,
      text: 'stale-pre-action-error',
      timestamp: Date.now() + 10,
    }
    session.consoleLogs = async () => ({ entries: [preActionEntry], overflowed: 0 })
    snapshots.set('sess', snap('<button>Go</button>'))

    const res = (await dispatcher.dispatch('electron_click', {
      ref: 1,
      observe: true,
    })) as ObservedSuccess
    expect(res.observation?.errors).toEqual([])
  })

  it('retains all post-action failed requests when a concurrent clear or re-arm resets the network buffer', async () => {
    const { dispatcher, session, snapshots } = createHarness({
      evaluate: async (_target, body) => (body === 'WALK' ? snap('<button>Go</button>') : true),
    })
    await session.startNetworkCapture({ urls: ['/api/'] })
    // Seed 2 prior events so watermarkTotal = 2.
    session.emitNetwork({
      method: 'GET',
      url: 'https://app.test/api/old-1',
      status: 500,
      ok: false,
      timestamp: Date.now() - 100,
    })
    session.emitNetwork({
      method: 'GET',
      url: 'https://app.test/api/old-2',
      status: 500,
      ok: false,
      timestamp: Date.now() - 50,
    })
    snapshots.set('sess', snap('<button>Go</button>'))

    const origClick = session.click.bind(session)
    session.click = async (sel, opts) => {
      await origClick(sel, opts)
      // Concurrent clear resets events.length + overflowed back to 0.
      await session.networkEvents({ clear: true })
      const now = Date.now()
      // Emit 2 new failed requests (matching watermarkTotal = 2, so raw delta === 0!).
      session.emitNetwork({
        method: 'POST',
        url: 'https://app.test/api/new-1',
        status: 500,
        ok: false,
        timestamp: now,
      })
      session.emitNetwork({
        method: 'POST',
        url: 'https://app.test/api/new-2',
        status: 503,
        ok: false,
        timestamp: now,
      })
    }

    const res = (await dispatcher.dispatch('electron_click', {
      ref: 1,
      observe: true,
    })) as ObservedSuccess
    expect(res.observation?.failed_requests.map((r) => r.url)).toEqual([
      'https://app.test/api/new-1',
      'https://app.test/api/new-2',
    ])

    // Same protection for console buffer reset when >= watermarkTotal new errors arrive.
    session.emitConsole({ type: 'error', text: 'old-err-1', timestamp: Date.now() - 100 })
    session.emitConsole({ type: 'error', text: 'old-err-2', timestamp: Date.now() - 50 })
    session.click = async (sel, opts) => {
      await origClick(sel, opts)
      session.clearConsole()
      const now = Date.now()
      session.emitConsole({ type: 'error', text: 'post-clear-1', timestamp: now })
      session.emitConsole({ type: 'pageerror', text: 'post-clear-2', timestamp: now })
    }
    const res2 = (await dispatcher.dispatch('electron_click', {
      ref: 1,
      observe: true,
    })) as ObservedSuccess
    expect(res2.observation?.errors.map((e) => e.text)).toEqual(['post-clear-1', 'post-clear-2'])
  })

  it('skips networkEvents when canIntercept is false and degrades when supportsRendererEval is false', async () => {
    const { managed, snapshots, session } = createHarness({
      capabilities: {
        ...fullCapabilities(),
        canIntercept: false,
        supportsRendererEval: false,
      },
    })
    const networkSpy = vi.spyOn(session, 'networkEvents')
    const ctx = {
      sessions: new SessionManager(),
      snapshots,
    } as unknown as Parameters<typeof captureObserveWatermark>[0]
    const wm = await captureObserveWatermark(ctx, session, managed.transport, managed.id)
    const obs = await collectPostActionObservation(ctx, managed, wm, {
      loadBundle: () => 'BUNDLE',
    })
    expect(obs.kind).toBe('unavailable')
    expect(obs.snapshot_error).toContain('not supported')
    expect(networkSpy).not.toHaveBeenCalled()
  })

  it('covers electron_navigate SPA diff, full-document replacement, navigated:false no-op, and unsettled timeout', async () => {
    // (a) navigated: false (history boundary no-op)
    {
      const { dispatcher, session, snapshots } = createHarness({
        evaluate: async (_target, body) => {
          if (body.includes('Object.defineProperty(globalThis, "__stagewrightNavMark"'))
            return 'https://app.test/home'
          if (body.includes('delete globalThis.__stagewrightNavMark')) return true
          if (body.includes('hasMeaningfulText')) return { ready: true }
          if (body.includes('requestAnimationFrame')) return { painted: true }
          if (body === 'WALK') return snap('<button>Home</button>')
          return true
        },
      })
      session.navigateResult = { navigated: false }
      snapshots.set('sess', snap('<button>Home</button>'))
      const res = (await dispatcher.dispatch('electron_navigate', {
        action: 'back',
        observe: true,
      })) as ObservedSuccess & { navigated: boolean }
      expect(res.ok).toBe(true)
      expect(res.navigated).toBe(false)
      expect(res.observation?.kind).toBe('diff')
      expect(res.observation?.renderer_reloaded).toBe(false)
    }

    // (b) full-document navigation clears snapshots, observation still has previous_url + url_changed
    {
      const { dispatcher, snapshots } = createHarness({
        evaluate: async (_target, body) => {
          if (body.includes('Object.defineProperty(globalThis, "__stagewrightNavMark"'))
            return 'https://app.test/home'
          if (body.includes('__stagewrightNavMark === arg.mark')) {
            return { sameDoc: false, url: 'https://app.test/about' }
          }
          if (body.includes('hasMeaningfulText')) return { ready: true }
          if (body.includes('requestAnimationFrame')) return { painted: true }
          if (body === 'WALK') {
            return snap('<h1>About</h1>', { url: 'https://app.test/about', navMs: 2000 })
          }
          if (body.includes('location.href')) return 'https://app.test/about'
          return true
        },
      })
      snapshots.set('sess', snap('<h1>Home</h1>', { url: 'https://app.test/home', navMs: 1000 }))
      const res = (await dispatcher.dispatch('electron_navigate', {
        path: '/about',
        observe: true,
      })) as ObservedSuccess
      expect(res.ok).toBe(true)
      expect(res.observation?.kind).toBe('full')
      expect(res.observation?.renderer_reloaded).toBe(true)
      expect(res.observation?.url_changed).toBe(true)
      expect(res.observation?.previous_url).toBe('https://app.test/home')
      expect(res.observation?.url).toBe('https://app.test/about')
    }

    // (c) unsettled timeout without waitForSelector -> documentReplaced || !settled = true
    {
      const { dispatcher, snapshots } = createHarness({
        evaluate: async (_target, body) => {
          if (body.includes('Object.defineProperty(globalThis, "__stagewrightNavMark"'))
            return 'https://app.test/home'
          if (body.includes('__stagewrightNavMark === arg.mark')) {
            return { sameDoc: true, url: 'https://app.test/home' }
          }
          if (body === 'WALK') return snap('<h1>Slow</h1>', { url: 'https://app.test/home' })
          if (body.includes('location.href')) return 'https://app.test/home'
          return true
        },
      })
      snapshots.set('sess', snap('<h1>Home</h1>'))
      const res = (await dispatcher.dispatch('electron_navigate', {
        path: '/slow',
        readyTimeoutMs: 0,
        observe: true,
      })) as ObservedSuccess & { renderer_ready: boolean }
      expect(res.ok).toBe(true)
      expect(res.renderer_ready).toBe(false)
      expect(res.observation?.renderer_reloaded).toBe(true)
      expect(res.observation?.kind).toBe('full')
    }
  })

  it('propagates cancellation immediately during observation', async () => {
    const controller = new AbortController()
    const { dispatcher, session, snapshots } = createHarness({
      evaluate: async (_target, body) => {
        if (body.includes('requestAnimationFrame')) {
          controller.abort()
          return true
        }
        return snap('<button>Go</button>')
      },
    })
    session.setInFlightNetworkCount(1)
    snapshots.set('sess', snap('<button>Go</button>'))
    const res = await dispatcher.dispatch(
      'electron_click',
      { ref: 1, observe: true },
      { signal: controller.signal },
    )
    expect(res).toMatchObject({ ok: false, code: 'OPERATION_CANCELLED' })
  })
})
