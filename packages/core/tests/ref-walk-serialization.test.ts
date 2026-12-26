import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vite-plus/test'

import type { SuccessResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { type Snapshot, walkAccessibilityTree } from '../src/snapshot/index.js'
import { makeExpectCountTool } from '../src/tools/expect/count.js'
import { clickTool } from '../src/tools/interaction/pointer.js'
import { getTextTool } from '../src/tools/read/value.js'
import { makeFindTool } from '../src/tools/snapshot/find.js'
import { buildRetagBody } from '../src/tools/snapshot/inject.js'
import { makeSnapshotTool } from '../src/tools/snapshot/snapshot.js'
import { WALK_GENERATION_BODY, buildWaitForSelectorBody } from '../src/tools/wait/body.js'
import { waitForEventTool } from '../src/tools/wait/event.js'
import { waitForSelectorTool } from '../src/tools/wait/selector.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

const RETAG_MARKER = 'const assignments = Array.isArray(arg)'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}

function snap(html: string): Snapshot {
  const base = walkAccessibilityTree(new JSDOM(html).window.document, {})
  return { ...base, meta: { ...base.meta, navigation_started_at_ms: 1000 } }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * A renderer whose buttons render as [B, A]: a walk renumbers their DOM tags in document
 * order as soon as it runs, while each walk's reply is held until its gate opens. A read
 * resolves its selector against the current tags once `readGate` opens.
 */
function fakeRenderer(
  gates: readonly Promise<void>[],
  readGate: Promise<void> = Promise.resolve(),
) {
  const order = ['B', 'A'] as const
  const tags = new Map<string, number>([
    ['A', 1],
    ['B', 2],
  ])
  const walkEntered = deferred()
  const readEntered = deferred()
  let walks = 0
  const tagged = (selector: string): string | undefined => {
    const ref = Number(/data-sw-ref="(\d+)"/.exec(selector)?.[1])
    return [...tags].find(([, tag]) => tag === ref)?.[0]
  }
  const evaluate = async (_target: unknown, body: string, arg: unknown): Promise<unknown> => {
    if (body.includes(RETAG_MARKER)) {
      const assignments = arg as readonly { from: number; to: number }[]
      const resolved = assignments.flatMap(({ from, to }) => {
        const name = [...tags].find(([, tag]) => tag === from)?.[0]
        return name === undefined ? [] : [{ name, to }]
      })
      for (const { name, to } of resolved) tags.set(name, to)
      return resolved.length
    }
    if (typeof arg === 'object' && arg !== null && 'selector' in arg) {
      readEntered.resolve()
      await readGate
      const name = tagged(String(arg.selector))
      return name === undefined ? { found: false } : { found: true, text: name }
    }
    const gate = gates[walks++]
    order.forEach((name, index) => tags.set(name, index + 1))
    walkEntered.resolve()
    await gate
    return snap('<button>B</button><button>A</button>')
  }
  return {
    tags,
    tagged,
    evaluate,
    walkEntered: walkEntered.promise,
    readEntered: readEntered.promise,
  }
}

async function setup(
  renderer: ReturnType<typeof fakeRenderer>,
  snapshots: SnapshotStore = new SnapshotStore(),
) {
  const sessions = new SessionManager()
  const session = new FakeSession({ id: 'sess', evaluate: renderer.evaluate })
  const clicked: (string | undefined)[] = []
  session.click = async (selector) => {
    clicked.push(selector.startsWith('[data-sw-ref') ? renderer.tagged(selector) : selector)
  }
  sessions.register(new FakeTransport(), session)
  const dispatcher = new Dispatcher({ sessions, snapshots, operationTimeoutMs: 0 })
  dispatcher.register(makeExpectCountTool({ loadBundle: () => '' }))
  dispatcher.register(makeSnapshotTool({ loadBundle: () => '' }))
  dispatcher.register(clickTool)
  dispatcher.register(getTextTool)
  dispatcher.register(waitForSelectorTool)
  const surface = await session.activeSurface()
  // The agent's baseline: A=1, B=2, matching the renderer's current tags.
  snapshots.set('sess', snap('<button>A</button><button>B</button>'), surface.id)
  return { dispatcher, clicked }
}

/** Cancel a role-mode count mid-walk, leaving its walk to retag after the dispatcher answers. */
async function orphanRoleCount(
  dispatcher: Dispatcher,
  renderer: ReturnType<typeof fakeRenderer>,
): Promise<void> {
  const controller = new AbortController()
  const counting = dispatcher.dispatch(
    'electron_expect_count',
    { role: 'button', equals: 2, timeoutMs: 1000 },
    { signal: controller.signal },
  )
  await renderer.walkEntered
  controller.abort()
  expect(await counting).toMatchObject({ ok: false, code: 'OPERATION_CANCELLED' })
}

describe('ref walk serialization', () => {
  it('keeps DOM tags aligned when an orphaned role count retags after a later snapshot walks', async () => {
    const orphanWalk = deferred()
    const snapshotWalk = deferred()
    const renderer = fakeRenderer([orphanWalk.promise, snapshotWalk.promise])
    const { dispatcher } = await setup(renderer)
    await orphanRoleCount(dispatcher, renderer)

    const snapshotting = dispatcher.dispatch('electron_snapshot', {})
    await flush()
    orphanWalk.resolve()
    await flush()
    snapshotWalk.resolve()
    const res = (await snapshotting) as SuccessResponse & { snapshot: Snapshot }

    expect(res).toMatchObject({ ok: true, kind: 'full' })
    const returned = new Map(res.snapshot.entries.map((entry) => [entry.name, entry.ref]))
    expect(returned).toEqual(
      new Map([
        ['B', 2],
        ['A', 1],
      ]),
    )
    expect(renderer.tags).toEqual(returned)
  })

  it('resolves a ref click after an orphaned walk restores the stable tags', async () => {
    const orphanWalk = deferred()
    const renderer = fakeRenderer([orphanWalk.promise])
    const { dispatcher, clicked } = await setup(renderer)
    await orphanRoleCount(dispatcher, renderer)

    // The walk has retagged in document order (B=1), so acting now would click B.
    const clicking = dispatcher.dispatch('electron_click', { ref: 1 })
    await flush()
    expect(clicked).toEqual([])
    orphanWalk.resolve()

    expect(await clicking).toMatchObject({ ok: true })
    expect(clicked).toEqual(['A'])
    expect(renderer.tags.get('A')).toBe(1)
  })

  it('reads a ref after an orphaned walk restores the stable tags', async () => {
    const orphanWalk = deferred()
    const renderer = fakeRenderer([orphanWalk.promise])
    const { dispatcher } = await setup(renderer)
    await orphanRoleCount(dispatcher, renderer)

    const reading = dispatcher.dispatch('electron_get_text', { ref: 1 })
    await flush()
    orphanWalk.resolve()

    expect(await reading).toMatchObject({ ok: true, text: 'A' })
  })

  it('does not hold selector targets behind an in-flight walk', async () => {
    const orphanWalk = deferred()
    const renderer = fakeRenderer([orphanWalk.promise])
    const { dispatcher, clicked } = await setup(renderer)
    await orphanRoleCount(dispatcher, renderer)

    expect(await dispatcher.dispatch('electron_click', { selector: '#save' })).toMatchObject({
      ok: true,
    })
    expect(clicked).toEqual(['#save'])
    orphanWalk.resolve()
  })

  it('releases the ref lock when a ref read is cancelled mid-flight', async () => {
    const readGate = deferred()
    const renderer = fakeRenderer([], readGate.promise)
    const { dispatcher } = await setup(renderer)

    const controller = new AbortController()
    const reading = dispatcher.dispatch(
      'electron_get_text',
      { ref: 1 },
      { signal: controller.signal },
    )
    await renderer.readEntered
    controller.abort()
    expect(await reading).toMatchObject({ ok: false, code: 'OPERATION_CANCELLED' })

    expect(await dispatcher.dispatch('electron_snapshot', {})).toMatchObject({ ok: true })
    readGate.resolve()
  })

  it('skips a queued walk whose request is cancelled before it acquires the lock', async () => {
    const store = new SnapshotStore()
    const holder = deferred()
    const ran: string[] = []
    const first = store.withRefLock('sess', 'main', async () => {
      ran.push('first')
      await holder.promise
    })
    const controller = new AbortController()
    const queued = store.withRefLock(
      'sess',
      'main',
      async () => {
        ran.push('cancelled')
      },
      controller.signal,
    )
    const third = store.withRefLock('sess', 'main', async () => {
      ran.push('third')
    })
    controller.abort(new Error('cancelled'))
    await expect(queued).rejects.toThrow('cancelled')
    await flush()
    expect(ran).toEqual(['first'])
    holder.resolve()
    await Promise.all([first, third])
    expect(ran).toEqual(['first', 'third'])
  })

  it.each([
    ['electron_find', { role: 'button' }],
    ['electron_get_text', { selector: '#missing' }],
  ])('%s waits for a walk already holding the session ref lock', async (tool, args) => {
    const sessions = new SessionManager()
    const snapshots = new SnapshotStore()
    let walks = 0
    const session = new FakeSession({
      id: 'sess',
      evaluate: async (_target, body) => {
        if (!body.includes('__stagewrightWalk')) return { found: false }
        walks++
        return snap('<button>A</button>')
      },
    })
    sessions.register(new FakeTransport(), session)
    const dispatcher = new Dispatcher({ sessions, snapshots, operationTimeoutMs: 0 })
    dispatcher.register(makeFindTool({ loadBundle: () => '' }))
    dispatcher.register(getTextTool)
    const surface = await session.activeSurface()
    const holder = deferred()
    const held = snapshots.withRefLock('sess', surface.id, () => holder.promise)

    const pending = dispatcher.dispatch(tool, args)
    for (let i = 0; i < 4; i++) await flush()
    expect(walks).toBe(0)
    holder.resolve()
    await held
    await pending
    expect(walks).toBe(1)
  })

  it('diagnoses a stale ref after releasing the ref lock instead of deadlocking', async () => {
    const sessions = new SessionManager()
    const snapshots = new SnapshotStore()
    const session = new FakeSession({
      id: 'sess',
      evaluate: async () => snap('<button>A</button>'),
    })
    sessions.register(new FakeTransport(), session)
    const dispatcher = new Dispatcher({ sessions, snapshots, operationTimeoutMs: 0 })
    dispatcher.register(clickTool)
    const surface = await session.activeSurface()
    snapshots.set('sess', snap('<button>A</button>'), surface.id)
    const click = vi.spyOn(session, 'click')

    expect(await dispatcher.dispatch('electron_click', { ref: 99 })).toMatchObject({
      ok: false,
      code: 'REF_NOT_FOUND',
    })
    expect(click).not.toHaveBeenCalled()
  })

  it('holds a ref wait until a walk already holding the ref lock settles', async () => {
    const sessions = new SessionManager()
    const snapshots = new SnapshotStore()
    let polls = 0
    const session = new FakeSession({
      id: 'sess',
      evaluate: async (_target, body) => {
        if (body === WALK_GENERATION_BODY) return 0
        polls++
        return { satisfied: true }
      },
    })
    sessions.register(new FakeTransport(), session)
    const dispatcher = new Dispatcher({ sessions, snapshots, operationTimeoutMs: 0 })
    dispatcher.register(waitForSelectorTool)
    const surface = await session.activeSurface()
    snapshots.set('sess', snap('<button>A</button>'), surface.id)
    const holder = deferred()
    const held = snapshots.withRefLock('sess', surface.id, () => holder.promise)

    const waiting = dispatcher.dispatch('electron_wait_for_selector', { ref: 1, state: 'attached' })
    for (let i = 0; i < 4; i++) await flush()
    expect(polls).toBe(0)
    holder.resolve()
    await held
    expect(await waiting).toMatchObject({ ok: true })
    expect(polls).toBe(1)
  })

  it('lets a parallel ref click satisfy a pending ref wait', async () => {
    const sessions = new SessionManager()
    const snapshots = new SnapshotStore()
    const clicked = deferred()
    let isClicked = false
    const polled = deferred()
    const session = new FakeSession({
      id: 'sess',
      evaluate: async (_target, body) => {
        if (body === WALK_GENERATION_BODY) return 0
        polled.resolve()
        let fallback: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            clicked.promise,
            new Promise((resolve) => {
              fallback = setTimeout(resolve, 200)
            }),
          ])
        } finally {
          clearTimeout(fallback)
        }
        return { satisfied: isClicked, state: 'detached' }
      },
    })
    session.click = async () => {
      isClicked = true
      clicked.resolve()
    }
    sessions.register(new FakeTransport(), session)
    const dispatcher = new Dispatcher({ sessions, snapshots, operationTimeoutMs: 0 })
    dispatcher.register(waitForSelectorTool)
    dispatcher.register(clickTool)
    const surface = await session.activeSurface()
    snapshots.set('sess', snap('<button>A</button>'), surface.id)

    const waiting = dispatcher.dispatch('electron_wait_for_selector', {
      ref: 1,
      state: 'detached',
      timeoutMs: 1000,
    })
    await polled.promise
    expect(await dispatcher.dispatch('electron_click', { ref: 1 })).toMatchObject({ ok: true })
    expect(await waiting).toMatchObject({ ok: true, state: 'detached' })
  })

  it('resumes a ref wait under the lock after a walk changes the generation', async () => {
    const sessions = new SessionManager()
    const snapshots = new SnapshotStore()
    const reads: number[] = []
    const polls: { timeoutMs: number; walkGeneration?: number }[] = []
    const walk = deferred()
    let held: Promise<void> | undefined
    let generation = 0
    const session = new FakeSession({
      id: 'sess',
      evaluate: async (_target, body, arg) => {
        if (body === WALK_GENERATION_BODY) {
          reads.push(generation)
          return generation
        }
        const poll = arg as { timeoutMs: number; walkGeneration?: number }
        polls.push(poll)
        if (poll.walkGeneration !== 0) return { satisfied: true }
        // A walk takes the lock and bumps the generation while this poll is pending.
        held = snapshots.withRefLock('sess', surface.id, () => walk.promise)
        generation++
        return { satisfied: false, generation_changed: true }
      },
    })
    sessions.register(new FakeTransport(), session)
    const dispatcher = new Dispatcher({ sessions, snapshots, operationTimeoutMs: 0 })
    dispatcher.register(waitForSelectorTool)
    const surface = await session.activeSurface()
    snapshots.set('sess', snap('<button>A</button>'), surface.id)

    const waiting = dispatcher.dispatch('electron_wait_for_selector', {
      ref: 1,
      state: 'attached',
      timeoutMs: 1000,
    })
    for (let i = 0; i < 6; i++) await flush()
    expect(reads).toEqual([0])
    expect(polls).toHaveLength(1)
    walk.resolve()
    await held
    expect(await waiting).toMatchObject({ ok: true })
    expect(reads).toEqual([0, 1])
    expect(polls[1]).toMatchObject({ walkGeneration: 1 })
  })

  it('keeps a ref event listener attached for the whole wait in one renderer call', async () => {
    const sessions = new SessionManager()
    const snapshots = new SnapshotStore()
    const listens: { timeoutMs: number }[] = []
    const session = new FakeSession({
      id: 'sess',
      evaluate: async (_target, body, arg) => {
        if (body === WALK_GENERATION_BODY) return 0
        const poll = arg as { timeoutMs: number }
        listens.push(poll)
        // The event fires after the call starts, so only a listener with budget left sees it.
        return { satisfied: poll.timeoutMs > 0, event: 'click' }
      },
    })
    sessions.register(new FakeTransport(), session)
    const dispatcher = new Dispatcher({ sessions, snapshots, operationTimeoutMs: 0 })
    dispatcher.register(waitForEventTool)
    const surface = await session.activeSurface()
    snapshots.set('sess', snap('<button>A</button>'), surface.id)

    expect(
      await dispatcher.dispatch('electron_wait_for_event', {
        ref: 1,
        eventName: 'click',
        timeoutMs: 1000,
      }),
    ).toMatchObject({ ok: true })
    expect(listens).toHaveLength(1)
    expect(listens[0]?.timeoutMs).toBeGreaterThan(0)
  })

  it('re-resolves the ref lock when the active surface switches while queued', async () => {
    const sessions = new SessionManager()
    const snapshots = new SnapshotStore()
    const capabilities = { snapshot: true, interaction: true, rendererEval: true }
    const session = new FakeSession({
      id: 'sess',
      surfaces: [
        { id: 'main', kind: 'window', active: true, capabilities },
        { id: 'side', kind: 'window', active: false, capabilities },
      ],
      evaluate: async () => ({ found: true, text: 'B' }),
    })
    sessions.register(new FakeTransport(), session)
    const dispatcher = new Dispatcher({ sessions, snapshots, operationTimeoutMs: 0 })
    dispatcher.register(getTextTool)
    snapshots.set('sess', snap('<button>A</button>'), 'main')
    const holder = deferred()
    const held = snapshots.withRefLock('sess', 'main', () => holder.promise)

    const reading = dispatcher.dispatch('electron_get_text', { ref: 5 })
    for (let i = 0; i < 4; i++) await flush()
    await session.activateSurface('side')
    holder.resolve()
    await held
    // 'side' has no stored snapshot, so ref 5 is not checked against 'main', where it is stale.
    expect(await reading).toMatchObject({ ok: true, text: 'B' })
  })

  it('holds a canonical ref selector until an orphaned walk restores the stable tags', async () => {
    const orphanWalk = deferred()
    const renderer = fakeRenderer([orphanWalk.promise])
    const { dispatcher, clicked } = await setup(renderer)
    await orphanRoleCount(dispatcher, renderer)

    const clicking = dispatcher.dispatch('electron_click', { selector: '[data-sw-ref="1"]' })
    await flush()
    expect(clicked).toEqual([])
    orphanWalk.resolve()

    expect(await clicking).toMatchObject({ ok: true })
    expect(clicked).toEqual(['A'])
  })

  it('fails queued ref targets with RENDERER_BUSY while a hung walk holds the lock', async () => {
    const hungWalk = deferred()
    const renderer = fakeRenderer([hungWalk.promise])
    const { dispatcher, clicked } = await setup(
      renderer,
      new SnapshotStore({ refLockBudgetMs: 20 }),
    )
    await orphanRoleCount(dispatcher, renderer)

    expect(await dispatcher.dispatch('electron_click', { ref: 1 })).toMatchObject({
      ok: false,
      code: 'RENDERER_BUSY',
      retryable: true,
    })
    expect(await dispatcher.dispatch('electron_snapshot', {})).toMatchObject({
      ok: false,
      code: 'RENDERER_BUSY',
    })
    expect(clicked).toEqual([])
    // The hung holder keeps the lock: its walk order is still on the DOM.
    expect(renderer.tags.get('B')).toBe(1)

    hungWalk.resolve()
    for (let i = 0; i < 6; i++) await flush()
    expect(await dispatcher.dispatch('electron_click', { ref: 1 })).toMatchObject({ ok: true })
    expect(clicked).toEqual(['A'])
  })

  it('runs walks on two surfaces of one session concurrently', async () => {
    const sessions = new SessionManager()
    const snapshots = new SnapshotStore()
    const capabilities = { snapshot: true, interaction: true, rendererEval: true }
    const firstWalk = deferred()
    let walks = 0
    const session = new FakeSession({
      id: 'sess',
      surfaces: [
        { id: 'main', kind: 'window', active: true, capabilities },
        { id: 'side', kind: 'window', active: false, capabilities },
      ],
      evaluate: async () => {
        walks++
        if (walks === 1) await firstWalk.promise
        return snap('<button>A</button>')
      },
    })
    sessions.register(new FakeTransport(), session)
    const dispatcher = new Dispatcher({ sessions, snapshots, operationTimeoutMs: 0 })
    dispatcher.register(makeSnapshotTool({ loadBundle: () => '' }))

    const first = dispatcher.dispatch('electron_snapshot', {})
    for (let i = 0; i < 4; i++) await flush()
    expect(walks).toBe(1)
    await session.activateSurface('side')
    let blockedTimer: ReturnType<typeof setTimeout> | undefined
    const blocked = new Promise((resolve) => {
      blockedTimer = setTimeout(() => resolve('blocked'), 200)
    })
    try {
      expect(
        await Promise.race([dispatcher.dispatch('electron_snapshot', {}), blocked]),
      ).toMatchObject({ ok: true })
    } finally {
      clearTimeout(blockedTimer)
    }
    firstWalk.resolve()
    expect(await first).toMatchObject({ ok: true })
  })

  it('stops a pinned renderer poll once a retag moves the walk generation', async () => {
    const dom = new JSDOM('<button data-sw-ref="1">A</button>', { runScripts: 'outside-only' })
    const run = (body: string, arg: unknown): Promise<unknown> =>
      (dom.window.eval(`(async (arg) => { ${body} })`) as (arg: unknown) => Promise<unknown>)(arg)
    const selector = '[data-sw-ref="1"]'
    const body = buildWaitForSelectorBody()

    expect(await run(WALK_GENERATION_BODY, {})).toBe(0)
    const polling = run(body, { selector, state: 'detached', timeoutMs: 1000, walkGeneration: 0 })
    await run(buildRetagBody(), [{ from: 1, to: 2 }])
    // Tag 1 is gone after the retag, which would satisfy "detached" if the poll resolved it.
    expect(await polling).toEqual({ satisfied: false, generation_changed: true })
  })
})
