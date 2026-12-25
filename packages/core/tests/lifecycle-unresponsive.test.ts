/**
 * `electron_reload`, `electron_navigate` and `electron_launch` on a page that stops answering at some
 * step: each ends at the ready budget plus the answer grace, without claiming what was not confirmed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { makeLaunchTool, navigateTool, reloadTool } from '../src/tools/lifecycle/index.js'
import type { ToolResult } from '../src/tools/types.js'
import { FakeSession, FakeTransport, type FakeEvaluate } from './helpers/fake-transport.js'

const BUDGET_MS = 1000
const GRACE_MS = 2000
const OLD_URL = 'http://localhost:3000/old'
const NEW_URL = 'http://localhost:3000/new'

type Step = 'alive' | 'mark' | 'swap' | 'clear' | 'ready' | 'frames' | 'url' | 'poll'

function stepOf(body: string): Step {
  if (body === 'return true') return 'alive'
  if (body.includes('delete globalThis')) return 'clear'
  if (body.includes('Mark === arg.mark')) return 'swap'
  if (body.includes('arg.mark')) return 'mark'
  if (body.includes('hasMeaningfulText')) return 'ready'
  if (body.includes('requestAnimationFrame')) return 'frames'
  return body === 'return location.href' ? 'url' : 'poll'
}

/** A page that answers every step until `silentFrom`, then never again. */
function page(silentFrom: Step, sameDocument = false) {
  const unanswered: Step[] = []
  const evaluate: FakeEvaluate = (_target, body) => {
    const step = stepOf(body)
    if (unanswered.length > 0 || step === silentFrom) {
      unanswered.push(step)
      return new Promise(() => undefined)
    }
    const answers: Record<Step, unknown> = {
      alive: true,
      mark: OLD_URL,
      swap: body.includes('NavMark') ? { sameDoc: sameDocument, url: NEW_URL } : false,
      clear: true,
      ready: { ready: true },
      frames: { painted: true },
      url: NEW_URL,
      poll: { satisfied: true },
    }
    return Promise.resolve(answers[step])
  }
  return { evaluate, unanswered }
}

/**
 * A page whose main thread is busy until `busyMs`, then runs the wait bodies for real. Unless `ready`,
 * the readiness check never recognises it; `#app` shows from `appMs`. `frozen`: the app stopped `Date`.
 */
function busyPage({ ready = false, busyMs = 0, appMs = 0, frozen = false }): FakeEvaluate {
  const start = Date.now()
  const app = { getClientRects: () => [{}] }
  const document = {
    querySelector: (selector: string) =>
      selector === '#app' && Date.now() - start >= appMs ? app : null,
  }
  const PageDate = { now: () => (frozen ? start : Date.now()) }
  return async (_target, body, arg) => {
    const step = stepOf(body)
    if (step === 'mark') return OLD_URL
    if (step === 'swap') return body.includes('NavMark') ? { sameDoc: false } : false
    if (ready && (step === 'ready' || step === 'frames')) return { ready, painted: true }
    const busyFor = start + busyMs - Date.now()
    if (busyFor > 0) await new Promise((resolve) => setTimeout(resolve, busyFor))
    if (step === 'url') return NEW_URL
    // oxlint-disable-next-line typescript/no-implied-eval
    return Function(
      'arg',
      'document',
      'getComputedStyle',
      'Date',
      `return (async () => {${body}})()`,
    )(arg, document, () => ({ visibility: 'visible' }), PageDate)
  }
}

function setup(evaluate: FakeEvaluate, trackedUrl: string | undefined = NEW_URL) {
  const session = new FakeSession({
    id: 'sess',
    evaluate,
    windows: [{ id: 'w1', index: 0, title: 'Main', visible: true, focused: true }],
    surfaces: [
      {
        id: 's1',
        kind: 'window',
        active: true,
        ...(trackedUrl === '' ? {} : { url: trackedUrl }),
        capabilities: { snapshot: true, interaction: true, rendererEval: true },
      },
    ],
  })
  const sessions = new SessionManager()
  const transport = new FakeTransport({ session })
  const dispatcher = new Dispatcher({
    sessions,
    snapshots: new SnapshotStore(),
    transports: new TransportRegistry({ transports: [transport] }),
  })
  dispatcher.registerAll([reloadTool, navigateTool, makeLaunchTool({ fileExists: () => true })])
  return { dispatcher, session, register: () => sessions.register(transport, session) }
}

/** Dispatch and return the result available at `waitMs`, by default the budget plus one grace. */
async function resultInTime(
  dispatcher: Dispatcher,
  tool: string,
  args: Record<string, unknown>,
  budgetMs = BUDGET_MS,
  waitMs = budgetMs + GRACE_MS,
): Promise<ToolResult | undefined> {
  let result: ToolResult | undefined
  void dispatcher.dispatch(tool, { readyTimeoutMs: budgetMs, ...args }).then((settled) => {
    result = settled
  })
  await vi.advanceTimersByTimeAsync(waitMs)
  return result
}

const UNCONFIRMED = {
  ok: false,
  code: 'WAIT_TIMEOUT',
  error: expect.stringMatching(/requested but not confirmed in time; it may still happen/),
  details: { renderer_ready: false, navigating: true, unresponsive: true },
}

const TOOLS = [
  ['electron_reload', {}],
  ['electron_navigate', { path: '/new' }],
] as const

describe('lifecycle tools on a page that stops answering', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  describe.each(TOOLS)('%s', (tool, args) => {
    it.each([
      ['ready', false],
      ['url', true],
    ] as const)('returns the tracked URL when the %s step goes unanswered', async (step, ready) => {
      const { evaluate, unanswered } = page(step)
      const { dispatcher, register } = setup(evaluate)
      register()
      expect(await resultInTime(dispatcher, tool, args)).toMatchObject({
        ok: true,
        renderer_ready: ready,
        url: NEW_URL,
      })
      // The page is not asked again once it has missed its limit.
      expect(unanswered).toEqual([step, 'alive'])
      expect(vi.getTimerCount()).toBe(0)
    })

    it('leaves the URL empty when the transport does not track one', async () => {
      const { dispatcher, register } = setup(page('ready').evaluate, '')
      register()
      expect(await resultInTime(dispatcher, tool, args)).toMatchObject({ ok: true, url: '' })
    })

    it.each([
      ['ready', false],
      ['poll', true],
    ] as const)(
      'reports an unconfirmed waitForSelector when the %s step goes unanswered',
      async (step, ready) => {
        const { evaluate, unanswered } = page(step)
        const { dispatcher, register } = setup(evaluate)
        register()
        expect(
          await resultInTime(dispatcher, tool, { ...args, waitForSelector: '#app' }),
        ).toMatchObject({
          ok: false,
          code: 'WAIT_TIMEOUT',
          error: 'The page stopped answering before "#app" was confirmed visible.',
          details: { renderer_ready: ready, unresponsive: true },
        })
        expect(unanswered).toEqual([step, 'alive'])
        expect(vi.getTimerCount()).toBe(0)
      },
    )

    it('reports an unconfirmed request when the old page stops answering', async () => {
      const { evaluate, unanswered } = page('swap')
      const { dispatcher, register } = setup(evaluate)
      register()
      expect(await resultInTime(dispatcher, tool, args)).toMatchObject(UNCONFIRMED)
      expect(unanswered).toEqual(['swap', 'alive'])
    })

    it.each(['mark', 'window list'])(
      'requests nothing when the %s goes unanswered',
      async (step) => {
        const { dispatcher, session, register } = setup(page('mark').evaluate)
        register()
        if (step === 'window list') session.windowsList = () => new Promise(() => undefined)
        expect(await resultInTime(dispatcher, tool, args)).toMatchObject({
          code: 'WAIT_TIMEOUT',
          error: expect.stringMatching(/^A window stopped answering before the .* could start\.$/),
          details: { unresponsive: true },
        })
        expect([...session.reloadCalls, ...session.navigateCalls]).toEqual([])
      },
    )

    it('confirms a new page that arrives just after a short budget', async () => {
      const { evaluate } = page('poll')
      let swapped = false
      setTimeout(() => {
        swapped = true
      }, BUDGET_MS + 500)
      const { dispatcher, register } = setup((target, body, arg) =>
        stepOf(body) === 'swap' && !swapped
          ? Promise.resolve(body.includes('NavMark') ? { sameDoc: true, url: OLD_URL } : true)
          : evaluate(target, body, arg),
      )
      register()
      expect(await resultInTime(dispatcher, tool, args)).toMatchObject({
        ok: true,
        renderer_ready: true,
        url: NEW_URL,
      })
      expect(swapped).toBe(true)
    })

    it('cancels at once while the URL read is pending', async () => {
      const { dispatcher, register } = setup(page('url').evaluate)
      register()
      const controller = new AbortController()
      const pending = dispatcher.dispatch(tool, args, { signal: controller.signal })
      await vi.advanceTimersByTimeAsync(10)
      controller.abort()
      await expect(pending).resolves.toMatchObject({ code: 'OPERATION_CANCELLED' })
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it.each(TOOLS)('%s reports a request that goes unanswered as unconfirmed', async (tool, args) => {
    let silent = false
    const { evaluate } = page('poll')
    const { dispatcher, session, register } = setup((target, body, arg) =>
      silent ? new Promise(() => undefined) : evaluate(target, body, arg),
    )
    register()
    session.reload = session.navigate = (): Promise<never> => {
      silent = true
      return new Promise(() => undefined)
    }
    expect(await resultInTime(dispatcher, tool, args)).toMatchObject(UNCONFIRMED)
  })

  it('accepts a server that answers just after the budget', async () => {
    const { dispatcher, session, register } = setup(page('poll').evaluate)
    register()
    session.navigate = () =>
      new Promise((resolve) => setTimeout(() => resolve({ navigated: true }), BUDGET_MS + 1500))
    expect(await resultInTime(dispatcher, 'electron_navigate', { path: '/new' })).toMatchObject({
      ok: true,
      navigated: true,
      renderer_ready: true,
    })
  })

  it('settles on a history step that keeps the document and the URL', async () => {
    const { evaluate } = page('poll')
    const { dispatcher, register } = setup((target, body, arg) =>
      stepOf(body) === 'swap'
        ? Promise.resolve({ sameDoc: true, url: OLD_URL, moved: true })
        : evaluate(target, body, arg),
    )
    register()
    expect(
      await resultInTime(dispatcher, 'electron_navigate', { action: 'back' }, BUDGET_MS, 100),
    ).toMatchObject({ ok: true, renderer_ready: true })
  })

  describe.each([...TOOLS, ['electron_launch', { main: '/abs/main.js' }]] as const)(
    '%s on a slow page that does answer',
    (tool, args) => {
      const run = (
        options: NonNullable<Parameters<typeof busyPage>[0]>,
        waitForSelector: string,
      ) => {
        const { dispatcher, register } = setup(busyPage(options))
        if (tool !== 'electron_launch') register()
        // The wait counts its 5 s from when the page frees up.
        const waitMs = (options.busyMs ?? 0) + 5500
        return resultInTime(dispatcher, tool, { ...args, waitForSelector }, 5000, waitMs)
      }

      it('finds the selector after the calls sat queued for longer than the grace', async () => {
        // Content that shows after the budget still counts, as the page started late.
        expect(await run({ busyMs: 3000, appMs: 6000 }, '#app')).toMatchObject({ ok: true })
      })

      it.each([false, true])(
        'reports a missing selector as not visible (ready: %s)',
        async (ready) => {
          const result = await run({ ready, busyMs: 3000 }, '#never')
          expect(result).toMatchObject({
            code: 'WAIT_TIMEOUT',
            error: expect.stringContaining('visible'),
            next_actions: expect.arrayContaining([expect.stringContaining('electron_snapshot')]),
          })
          expect(result).not.toHaveProperty('details.unresponsive')
        },
      )
    },
  )

  it('ends a wait that cannot end itself, without calling the page unresponsive', async () => {
    const { dispatcher } = setup(busyPage({ ready: true, frozen: true }))
    const args = { main: '/abs/main.js', waitForSelector: '#never' }
    const waitMs = 2 * BUDGET_MS + 2 * GRACE_MS
    const result = await resultInTime(dispatcher, 'electron_launch', args, BUDGET_MS, waitMs)
    expect(result).toMatchObject({ error: expect.stringContaining('not visible') })
    expect(result).not.toHaveProperty('details.unresponsive')
  })

  it('launches an app whose page never lets its windows be listed', async () => {
    const { dispatcher, session } = setup(page('ready').evaluate)
    session.windowsList = () => new Promise(() => undefined)
    const { evaluate } = session
    session.evaluate = (target, body, ...rest) =>
      stepOf(body) === 'alive' ? new Promise(() => undefined) : evaluate(target, body, ...rest)
    expect(
      await resultInTime(dispatcher, 'electron_launch', { main: '/abs/main.js' }),
    ).toMatchObject({ ok: true, renderer_ready: false, windows: [] })
  })

  it('ends a same-document navigation whose cleanup goes unanswered', async () => {
    const { dispatcher, register } = setup(page('clear', true).evaluate)
    register()
    expect(await resultInTime(dispatcher, 'electron_navigate', { path: '/new' })).toMatchObject({
      ok: true,
      renderer_ready: false,
      url: NEW_URL,
    })
  })

  it.each(['waitForSelector', 'waitForUrl'])(
    'electron_launch keeps the session when %s goes unanswered',
    async (wait) => {
      const { dispatcher } = setup(page('poll').evaluate)
      expect(
        await resultInTime(dispatcher, 'electron_launch', { main: '/abs/main.js', [wait]: '#app' }),
      ).toMatchObject({
        ok: false,
        code: 'WAIT_TIMEOUT',
        error: expect.stringMatching(/^The page stopped answering before .*#app/),
        details: { session_id: 'sess', renderer_ready: true, unresponsive: true },
        next_actions: ['electron_console_logs()', 'electron_stop()'],
      })
    },
  )
})
