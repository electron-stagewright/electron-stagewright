/**
 * Unit tests for `electron_reload`: it reloads the active (or given) window, waits for the new
 * document before checking readiness, optionally waits for a selector, and reports failures with
 * the existing codes.
 */

import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vite-plus/test'

import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { walkAccessibilityTree } from '../src/snapshot/index.js'
import { reloadTool } from '../src/tools/lifecycle/reload.js'
import type {
  TransportCapabilities,
  TransportId,
  WindowDescriptor,
} from '../src/transports/index.js'
import { fullCapabilities } from '../../testkit/src/capabilities.js'
import { FakeSession, FakeTransport, type FakeEvaluate } from './helpers/fake-transport.js'

const MAIN: WindowDescriptor = { id: 'w1', index: 0, title: 'Main', visible: true, focused: true }
const SETTINGS: WindowDescriptor = {
  id: 'w2',
  index: 1,
  title: 'Settings',
  visible: true,
  focused: false,
}

interface Renderer {
  /** Throw a navigation error on the first mark attempt. */
  navigatingMark?: boolean
  /** How many same-document checks still see the old document. */
  oldDocumentChecks?: number
  /** Throw a navigation error on the first same-document check. */
  navigatingFirst?: boolean
  ready?: boolean
  /** Throw a navigation error on the first readiness check. */
  navigatingReady?: boolean
  selector?: unknown
}

/** A fake renderer that answers each reload step by the body it receives. */
function renderer(state: Renderer = {}): { evaluate: FakeEvaluate; bodies: string[] } {
  const bodies: string[] = []
  let oldChecks = state.oldDocumentChecks ?? 1
  let navigating = state.navigatingFirst === true
  let navigatingReady = state.navigatingReady === true
  let navigatingMark = state.navigatingMark === true
  const evaluate: FakeEvaluate = async (_target, body) => {
    if (body.includes('__stagewrightReloadMark = arg.mark')) {
      bodies.push('mark')
      if (navigatingMark) {
        navigatingMark = false
        throw new Error('CDP Runtime.evaluate failed: Inspected target navigated or closed')
      }
      return true
    }
    if (body.includes('__stagewrightReloadMark === arg.mark')) {
      bodies.push('same-document')
      if (navigating) {
        navigating = false
        throw new Error(
          'page.evaluate: Execution context was destroyed, most likely because of a navigation.',
        )
      }
      if (oldChecks > 0) {
        oldChecks -= 1
        return true
      }
      return false
    }
    if (body.includes('hasMeaningfulText')) {
      bodies.push('ready')
      if (navigatingReady) {
        navigatingReady = false
        throw new Error('CDP Runtime.evaluate failed: Inspected target navigated or closed')
      }
      return { ready: state.ready ?? true }
    }
    if (body.includes('requestAnimationFrame')) {
      bodies.push('frames')
      return { painted: true }
    }
    if (body.includes('location.href')) {
      bodies.push('url')
      return 'app://main/index.html'
    }
    bodies.push('selector')
    return state.selector ?? { satisfied: true }
  }
  return { evaluate, bodies }
}

function setup(
  evaluate: FakeEvaluate,
  capabilities?: TransportCapabilities,
  now?: () => number,
  opts: {
    transport?: TransportId
    dialogCap?: number
    dialogEntries?: readonly {
      type: string
      message: string
      action: 'accept' | 'dismiss'
      timestamp: number
      windowId?: string
    }[]
  } = {},
) {
  const sessions = new SessionManager()
  const snapshots = new SnapshotStore()
  const transportId = opts.transport ?? 'playwright-electron'
  const session = new FakeSession({
    id: 'sess',
    transport: transportId,
    evaluate,
    windows: [MAIN, SETTINGS],
    ...(opts.dialogCap !== undefined ? { dialogCap: opts.dialogCap } : {}),
    ...(opts.dialogEntries !== undefined ? { dialogEntries: opts.dialogEntries } : {}),
  })
  sessions.register(
    new FakeTransport({
      id: transportId,
      ...(capabilities !== undefined ? { capabilities } : {}),
    }),
    session,
  )
  const dispatcher = new Dispatcher({ sessions, snapshots, ...(now === undefined ? {} : { now }) })
  dispatcher.register(reloadTool)
  return { dispatcher, session, snapshots }
}

describe('electron_reload', () => {
  it('reloads the active window and returns once the new page is ready', async () => {
    const page = renderer({ oldDocumentChecks: 2 })
    const { dispatcher, session } = setup(page.evaluate)
    const res = await dispatcher.dispatch('electron_reload', { ignoreCache: true })
    expect(res).toMatchObject({ ok: true, renderer_ready: true, url: 'app://main/index.html' })
    expect(session.reloadCalls).toEqual([
      { target: { kind: 'id', id: 'w1' }, opts: { ignoreCache: true } },
    ])
    // Readiness is checked only after the old document is gone.
    expect(page.bodies).toEqual([
      'mark',
      'same-document',
      'same-document',
      'same-document',
      'ready',
      'frames',
      'url',
    ])
  })

  it('keeps waiting through the navigation itself', async () => {
    const page = renderer({ navigatingFirst: true, oldDocumentChecks: 0 })
    const { dispatcher } = setup(page.evaluate)
    await expect(dispatcher.dispatch('electron_reload', {})).resolves.toMatchObject({
      ok: true,
      renderer_ready: true,
    })
  })

  it('checks readiness again when the new page is still navigating', async () => {
    const page = renderer({ navigatingReady: true, oldDocumentChecks: 0 })
    const { dispatcher } = setup(page.evaluate)
    await expect(dispatcher.dispatch('electron_reload', {})).resolves.toMatchObject({
      renderer_ready: true,
    })
    expect(page.bodies.filter((body) => body === 'ready')).toHaveLength(2)
  })

  it('reports renderer_ready false when the new page never arrives in the budget', async () => {
    const page = renderer({ oldDocumentChecks: 1_000_000 })
    const { dispatcher } = setup(page.evaluate)
    await expect(
      dispatcher.dispatch('electron_reload', { readyTimeoutMs: 60 }),
    ).resolves.toMatchObject({ ok: true, renderer_ready: false })
    expect(page.bodies).not.toContain('ready')
  })

  it('waits for waitForSelector and times out with WAIT_TIMEOUT when it never shows', async () => {
    const shown = renderer()
    await expect(
      setup(shown.evaluate).dispatcher.dispatch('electron_reload', { waitForSelector: '#app' }),
    ).resolves.toMatchObject({ ok: true })
    expect(shown.bodies).toContain('selector')

    const missing = renderer({ selector: { satisfied: false, state: 'visible' } })
    const timedOut = await setup(missing.evaluate).dispatcher.dispatch('electron_reload', {
      waitForSelector: '#app',
      readyTimeoutMs: 100,
    })
    expect(timedOut).toMatchObject({
      ok: false,
      code: 'WAIT_TIMEOUT',
      details: { renderer_ready: true },
      next_actions: ['electron_snapshot()'],
    })
    expect(timedOut).not.toHaveProperty('details.navigating')
  })

  it('rejects an invalid waitForSelector with BAD_ARGUMENT', async () => {
    const page = renderer({ selector: { satisfied: false, invalid_selector: true, error: 'bad' } })
    await expect(
      setup(page.evaluate).dispatcher.dispatch('electron_reload', { waitForSelector: '[[' }),
    ).resolves.toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
  })

  it('finishes the selector wait after a redirect without reloading again or resetting its budget', async () => {
    let clock = 0
    const page = renderer({ oldDocumentChecks: 0 })
    const budgets: number[] = []
    const { dispatcher, session } = setup(
      async (target, body, arg) => {
        if (body.includes('hasMeaningfulText')) clock += 100
        if (body.includes('const selector = String(arg.selector)')) {
          budgets.push((arg as { timeoutMs: number }).timeoutMs)
          if (budgets.length === 1) {
            clock += 400
            throw new Error('CDP Runtime.evaluate failed: Inspected target navigated or closed')
          }
        }
        return page.evaluate(target, body, arg)
      },
      undefined,
      () => clock,
    )

    await expect(
      dispatcher.dispatch('electron_reload', { waitForSelector: '#app', readyTimeoutMs: 2000 }),
    ).resolves.toMatchObject({ ok: true, renderer_ready: true })
    expect(session.reloadCalls).toHaveLength(1)
    expect(budgets).toEqual([1900, 1500])
  })

  it('reports WAIT_TIMEOUT when redirects consume the selector budget', async () => {
    let clock = 0
    const page = renderer({ oldDocumentChecks: 0 })
    const { dispatcher, session } = setup(
      async (target, body, arg) => {
        if (body.includes('const selector = String(arg.selector)')) {
          clock += 1000
          throw new Error(
            'page.evaluate: Execution context was destroyed, most likely because of a navigation.',
          )
        }
        return page.evaluate(target, body, arg)
      },
      undefined,
      () => clock,
    )

    await expect(
      dispatcher.dispatch('electron_reload', { waitForSelector: '#app', readyTimeoutMs: 2000 }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'WAIT_TIMEOUT',
      error: expect.stringContaining('still navigating'),
      details: { renderer_ready: true, navigating: true },
      next_actions: ['electron_wait_for_selector({ selector: "#app" })', 'electron_snapshot()'],
    })
    expect(session.reloadCalls).toHaveLength(1)
  })

  it('does not retry a selector evaluation error that merely mentions navigation', async () => {
    const page = renderer({ oldDocumentChecks: 0 })
    let checks = 0
    const { dispatcher } = setup(async (target, body, arg) => {
      if (body.includes('const selector = String(arg.selector)')) {
        checks += 1
        throw new Error('page.evaluate: Error: Execution context was destroyed by application code')
      }
      return page.evaluate(target, body, arg)
    })

    await expect(
      dispatcher.dispatch('electron_reload', { waitForSelector: '#app' }),
    ).resolves.toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(checks).toBe(1)
  })

  it('cancels the selector navigation retry without leaving host timers', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const page = renderer({ oldDocumentChecks: 0 })
      let checks = 0
      const { dispatcher } = setup(async (target, body, arg) => {
        if (body.includes('const selector = String(arg.selector)')) {
          checks += 1
          throw new Error('CDP Runtime.evaluate failed: Inspected target navigated or closed')
        }
        return page.evaluate(target, body, arg)
      })
      const pending = dispatcher.dispatch(
        'electron_reload',
        { waitForSelector: '#app', readyTimeoutMs: 2000 },
        { signal: controller.signal },
      )
      await vi.advanceTimersByTimeAsync(0)
      controller.abort()
      await expect(pending).resolves.toMatchObject({ code: 'OPERATION_CANCELLED' })
      expect(checks).toBe(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('selects and reloads the given window', async () => {
    const { dispatcher, session } = setup(renderer().evaluate)
    await expect(dispatcher.dispatch('electron_reload', { windowId: 'w2' })).resolves.toMatchObject(
      { ok: true },
    )
    expect(session.activateWindowCalls).toEqual([{ kind: 'id', id: 'w2' }])
    expect(session.reloadCalls[0]?.target).toEqual({ kind: 'id', id: 'w2' })
  })

  it('reloads from the window root when an iframe surface is selected', async () => {
    const { dispatcher, session } = setup(renderer().evaluate)
    await expect(dispatcher.dispatch('electron_reload', {})).resolves.toMatchObject({ ok: true })
    // Selecting the window resets the surface to its root before the document is tagged.
    expect(session.activateWindowCalls).toEqual([{ kind: 'id', id: 'w1' }])
  })

  it('forgets the stored snapshot, whose refs belong to the old page', async () => {
    const { dispatcher, snapshots } = setup(renderer().evaluate)
    snapshots.set(
      'sess',
      walkAccessibilityTree(new JSDOM('<button>Go</button>').window.document, {}),
    )
    await dispatcher.dispatch('electron_reload', {})
    expect(snapshots.get('sess')).toBeUndefined()
  })

  it('tags the document again when it was already navigating', async () => {
    const page = renderer({ navigatingMark: true, oldDocumentChecks: 0 })
    const { dispatcher, session } = setup(page.evaluate)
    await expect(dispatcher.dispatch('electron_reload', {})).resolves.toMatchObject({
      ok: true,
      renderer_ready: true,
    })
    expect(page.bodies.slice(0, 2)).toEqual(['mark', 'mark'])
    expect(session.reloadCalls).toHaveLength(1)
  })

  it('refuses a transport without renderer evaluation', async () => {
    const { dispatcher, session } = setup(renderer().evaluate, {
      ...fullCapabilities(),
      supportsRendererEval: false,
    })
    await expect(dispatcher.dispatch('electron_reload', {})).resolves.toMatchObject({
      ok: false,
      code: 'TRANSPORT_UNSUPPORTED',
    })
    expect(session.reloadCalls).toEqual([])
  })

  it('returns NAVIGATION_PREVENTED and preserves snapshots when beforeunload dismisses reload', async () => {
    const page = renderer({ oldDocumentChecks: 1_000_000, selector: { satisfied: true } })
    const { dispatcher, session, snapshots } = setup(page.evaluate)
    snapshots.set(
      'sess',
      walkAccessibilityTree(new JSDOM('<button id="keep">Keep</button>').window.document, {}),
    )
    session.onReload = () => {
      session.pushDialogEvent({
        type: 'beforeunload',
        message: 'Unsaved changes',
        action: 'dismiss',
        timestamp: Date.now(),
        windowId: 'w1',
      })
    }

    const res = await dispatcher.dispatch('electron_reload', { readyTimeoutMs: 500 })
    expect(res).toMatchObject({
      ok: false,
      code: 'NAVIGATION_PREVENTED',
      retryable: false,
      http: 409,
      next_actions: [
        'electron_dialog_handler({ perType: { beforeunload: "accept" }, oneShot: true })',
      ],
    })
    expect(snapshots.get('sess')).toBeDefined()
    expect(page.bodies).not.toContain('ready')

    // Also blocks before waitForSelector can match the old DOM.
    const resWithSel = await dispatcher.dispatch('electron_reload', {
      waitForSelector: '#keep',
      readyTimeoutMs: 500,
    })
    expect(resWithSel).toMatchObject({ ok: false, code: 'NAVIGATION_PREVENTED' })
    expect(page.bodies).not.toContain('selector')
    expect(snapshots.get('sess')).toBeDefined()
  })

  it('returns NAVIGATION_PREVENTED with CDP-specific hint and next_actions when CDP beforeunload fails', async () => {
    const page = renderer({ oldDocumentChecks: 1_000_000 })
    const { dispatcher, session } = setup(page.evaluate, undefined, undefined, {
      transport: 'cdp',
    })
    session.onReload = () => {
      session.pushDialogEvent({
        type: 'beforeunload',
        message: '',
        action: 'failed',
        requestedAction: 'accept',
        error: 'Electron blocked beforeunload before CDP could accept it.',
        timestamp: Date.now(),
        windowId: 'w1',
      })
    }

    const res = await dispatcher.dispatch('electron_reload', { readyTimeoutMs: 500 })
    expect(res).toMatchObject({
      ok: false,
      code: 'NAVIGATION_PREVENTED',
      hint: expect.stringMatching(/electron_launch/i),
      next_actions: ['electron_snapshot({ format: "text" })'],
    })
    expect((res as { next_actions?: string[] }).next_actions).not.toContain(
      'electron_dialog_handler({ perType: { beforeunload: "accept" }, oneShot: true })',
    )
  })

  it('returns WAIT_TIMEOUT without matching old DOM when slow reload times out with waitForSelector', async () => {
    const page = renderer({ oldDocumentChecks: 1_000_000, selector: { satisfied: true } })
    const { dispatcher, snapshots } = setup(page.evaluate)
    snapshots.set(
      'sess',
      walkAccessibilityTree(new JSDOM('<button id="old">Old</button>').window.document, {}),
    )

    const res = await dispatcher.dispatch('electron_reload', {
      waitForSelector: '#old',
      readyTimeoutMs: 50,
    })
    expect(res).toMatchObject({
      ok: false,
      code: 'WAIT_TIMEOUT',
      error: expect.stringContaining('still navigating'),
      details: { renderer_ready: false, navigating: true },
      next_actions: ['electron_wait_for_selector({ selector: "#old" })', 'electron_snapshot()'],
    })
    expect(page.bodies).not.toContain('selector')
    expect(snapshots.get('sess')).toBeUndefined()
  })

  it('reloads normally when beforeunload is accepted', async () => {
    const page = renderer({ oldDocumentChecks: 1 })
    const { dispatcher, session, snapshots } = setup(page.evaluate)
    snapshots.set('sess', walkAccessibilityTree(new JSDOM('<button>Old</button>').window.document))
    session.onReload = () => {
      session.pushDialogEvent({
        type: 'beforeunload',
        message: '',
        action: 'accept',
        timestamp: Date.now(),
        windowId: 'w1',
      })
    }

    await expect(dispatcher.dispatch('electron_reload', {})).resolves.toMatchObject({
      ok: true,
      renderer_ready: true,
    })
    expect(snapshots.get('sess')).toBeUndefined()
  })

  it('catches late beforeunload after readyTimeoutMs: 0 and preserves snapshots', async () => {
    const page = renderer({ oldDocumentChecks: 1_000_000 })
    const { dispatcher, session, snapshots } = setup(page.evaluate)
    snapshots.set('sess', walkAccessibilityTree(new JSDOM('<button>Keep</button>').window.document))
    session.onReload = () => {
      setTimeout(() => {
        session.pushDialogEvent({
          type: 'beforeunload',
          message: 'Late dialog',
          action: 'dismiss',
          timestamp: Date.now(),
          windowId: 'w1',
        })
      }, 20)
    }

    const res = await dispatcher.dispatch('electron_reload', { readyTimeoutMs: 0 })
    expect(res).toMatchObject({ ok: false, code: 'NAVIGATION_PREVENTED' })
    expect(snapshots.get('sess')).toBeDefined()
  })

  it('still clears snapshots when the post-reload poll throws an unexpected error', async () => {
    const { dispatcher, snapshots } = setup(async (_target, body) => {
      if (body.includes('__stagewrightReloadMark = arg.mark')) return true
      throw new Error('renderer crashed unexpectedly')
    })
    snapshots.set('sess', walkAccessibilityTree(new JSDOM('<button>Old</button>').window.document))

    await expect(dispatcher.dispatch('electron_reload', {})).resolves.toMatchObject({
      ok: false,
      code: 'INTERNAL_ERROR',
    })
    expect(snapshots.get('sess')).toBeUndefined()
  })

  it('tracks watermark across ring overflow, buffer clear, and ignores other-window beforeunload', async () => {
    // 1. Overflow watermark: buffer already full before reload; new beforeunload shifts oldest out.
    const fullEntries = Array.from({ length: 3 }, (_, i) => ({
      type: 'alert',
      message: `a${i}`,
      action: 'dismiss' as const,
      timestamp: 100 + i,
      windowId: 'w1',
    }))
    const overflowSetup = setup(
      renderer({ oldDocumentChecks: 1_000_000 }).evaluate,
      undefined,
      undefined,
      { dialogCap: 3, dialogEntries: fullEntries },
    )
    overflowSetup.session.onReload = () => {
      overflowSetup.session.pushDialogEvent({
        type: 'beforeunload',
        message: 'overflowed-in',
        action: 'dismiss',
        timestamp: 200,
        windowId: 'w1',
      })
    }
    await expect(
      overflowSetup.dispatcher.dispatch('electron_reload', { readyTimeoutMs: 100 }),
    ).resolves.toMatchObject({ ok: false, code: 'NAVIGATION_PREVENTED' })

    // 2. Buffer cleared mid-operation: new beforeunload after clear is still caught.
    const clearSetup = setup(
      renderer({ oldDocumentChecks: 1_000_000 }).evaluate,
      undefined,
      undefined,
      { dialogEntries: fullEntries },
    )
    clearSetup.session.onReload = async () => {
      await clearSetup.session.dialogEvents({ clear: true })
      clearSetup.session.pushDialogEvent({
        type: 'beforeunload',
        message: 'after-clear',
        action: 'dismiss',
        timestamp: 300,
        windowId: 'w1',
      })
    }
    await expect(
      clearSetup.dispatcher.dispatch('electron_reload', { readyTimeoutMs: 100 }),
    ).resolves.toMatchObject({ ok: false, code: 'NAVIGATION_PREVENTED' })

    // 3. Other window's beforeunload does not block w1's reload.
    const otherWin = setup(renderer({ oldDocumentChecks: 2 }).evaluate)
    otherWin.session.onReload = () => {
      otherWin.session.pushDialogEvent({
        type: 'beforeunload',
        message: 'other window',
        action: 'dismiss',
        timestamp: Date.now(),
        windowId: 'w2',
      })
    }
    await expect(
      otherWin.dispatcher.dispatch('electron_reload', { readyTimeoutMs: 200 }),
    ).resolves.toMatchObject({ ok: true, renderer_ready: true })
  })

  it('does not sleep extra grace ms when a full readyTimeoutMs budget already elapsed without beforeunload', async () => {
    let clock = 0
    const page = renderer({ oldDocumentChecks: 1_000_000 })
    const { dispatcher } = setup(
      async (target, body, arg) => {
        if (body.includes('__stagewrightReloadMark === arg.mark')) clock += 500
        return page.evaluate(target, body, arg)
      },
      undefined,
      () => clock,
    )
    const t0 = Date.now()
    const res = await dispatcher.dispatch('electron_reload', { readyTimeoutMs: 500 })
    expect(res).toMatchObject({ ok: true, renderer_ready: false })
    // graceMs = max(0, 150 - 500) = 0, so no 150ms real-time sleep runs.
    expect(Date.now() - t0).toBeLessThan(100)
  })

  it('starts the prevented-unload grace window after session.reload returns so pre-reload sync cannot exhaust it', async () => {
    let clock = 0
    const page = renderer({ oldDocumentChecks: 1_000_000 })
    const { dispatcher, session, snapshots } = setup(page.evaluate, undefined, () => clock)
    snapshots.set('sess', walkAccessibilityTree(new JSDOM('<button>Keep</button>').window.document))
    session.onReload = () => {
      // Simulate pre-reload syncBeforeUnloadHook spending 200ms (> 150ms grace window).
      clock += 200
      setTimeout(() => {
        session.pushDialogEvent({
          type: 'beforeunload',
          message: 'Unsaved after slow sync',
          action: 'dismiss',
          timestamp: Date.now(),
          windowId: 'w1',
        })
      }, 30)
    }

    const res = await dispatcher.dispatch('electron_reload', { readyTimeoutMs: 0 })
    expect(res).toMatchObject({ ok: false, code: 'NAVIGATION_PREVENTED' })
    expect(snapshots.get('sess')).toBeDefined()
  })
})
