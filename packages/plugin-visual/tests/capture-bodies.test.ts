import { describe, expect, it } from 'vite-plus/test'

import { CLEANUP_CAPTURE_BODY, PREPARE_CAPTURE_BODY } from '../src/capture.js'

interface FakeNode {
  tag: string
  textContent: string
  attrs: Record<string, string>
  style: Record<string, string>
  parent?: FakeContainer
  setAttribute(name: string, value: string): void
  remove(): void
}

interface FakeContainer {
  children: FakeNode[]
  append(node: FakeNode): void
}

function createFakeEnv(opts: {
  selectors?: Record<string, Array<{ left: number; top: number; width: number; height: number }>>
  invalidSelectors?: ReadonlySet<string>
  driftAfter?: boolean
  colorScheme?: 'dark' | 'light' | 'none'
  userAgent?: string
}) {
  const makeContainer = (): FakeContainer => {
    const c: FakeContainer = {
      children: [],
      append(node: FakeNode) {
        node.parent = c
        c.children.push(node)
      },
    }
    return c
  }
  const head = makeContainer()
  const body = makeContainer()
  const documentElement = {
    scrollWidth: 800,
    scrollHeight: 600,
    append: (node: FakeNode) => head.append(node),
  }
  let frameCount = 0
  const document = {
    head,
    body,
    documentElement,
    createElement(tag: string): FakeNode {
      const node: FakeNode = {
        tag,
        textContent: '',
        attrs: {},
        style: {},
        setAttribute(name: string, value: string) {
          node.attrs[name] = value
        },
        remove() {
          if (!node.parent) return
          const idx = node.parent.children.indexOf(node)
          if (idx >= 0) node.parent.children.splice(idx, 1)
        },
      }
      return node
    },
    querySelectorAll(selector: string) {
      if (opts.invalidSelectors?.has(selector))
        throw new SyntaxError(`Invalid selector: ${selector}`)
      const rects = opts.selectors?.[selector] ?? []
      return rects.map((r) => ({ getBoundingClientRect: () => r }))
    },
  }
  const windowObj = {
    innerWidth: 800,
    innerHeight: 600,
    devicePixelRatio: 2,
    scrollX: 5,
    scrollY: 10,
    requestAnimationFrame(cb: () => void) {
      frameCount += 1
      if (opts.driftAfter && frameCount === 2) windowObj.innerWidth = 900
      queueMicrotask(cb)
    },
    matchMedia(query: string) {
      const matches =
        (opts.colorScheme === 'dark' && query.includes('dark')) ||
        (opts.colorScheme === 'light' && query.includes('light'))
      return { matches }
    },
  }
  const navigatorObj = {
    userAgent: opts.userAgent ?? 'Mozilla/5.0 Electron/45.7.0 Chrome/136.0',
  }
  const scope = {
    globalThis: {} as Record<string, unknown>,
    window: windowObj,
    document,
    navigator: navigatorObj,
    requestAnimationFrame: windowObj.requestAnimationFrame.bind(windowObj),
    setTimeout,
  }
  const run = (bodyCode: string, arg: unknown): Promise<unknown> =>
    (
      new Function(
        'globalThis',
        'window',
        'document',
        'navigator',
        'requestAnimationFrame',
        'arg',
        `return (async () => {\n${bodyCode}\n})()`,
      ) as (...a: unknown[]) => Promise<unknown>
    )(
      scope.globalThis,
      scope.window,
      scope.document,
      scope.navigator,
      scope.requestAnimationFrame,
      arg,
    )

  return { head, body, run }
}

describe('plugin-visual capture DOM bodies', () => {
  it('injects style + masks, parses UA/colorScheme, skips zero-sized rects, and cleans up idempotently', async () => {
    const { head, body, run } = createFakeEnv({
      colorScheme: 'dark',
      selectors: {
        '.m': [{ left: 10, top: 20, width: 100, height: 30 }],
        '.zero': [{ left: 0, top: 0, width: 0, height: 0 }],
      },
    })

    const prepared = (await run(PREPARE_CAPTURE_BODY, {
      token: 'tok-1',
      animations: 'disabled',
      caret: 'hide',
      style: '.custom { opacity: 1; }',
      masks: ['.m', '.zero'],
      settleMs: 0,
    })) as {
      kind: string
      masksTruncated: boolean
      environment: { electronVersion: string; colorScheme: string }
    }

    expect(prepared.kind).toBe('prepared')
    expect(prepared.masksTruncated).toBe(false)
    expect(prepared.environment.electronVersion).toBe('45.7.0')
    expect(prepared.environment.colorScheme).toBe('dark')
    expect(head.children).toHaveLength(1)
    expect(body.children).toHaveLength(1)
    expect(body.children[0]?.attrs['aria-hidden']).toBe('true')

    await expect(run(CLEANUP_CAPTURE_BODY, 'tok-1')).resolves.toEqual({ cleaned: true })
    expect(head.children).toHaveLength(0)
    expect(body.children).toHaveLength(0)
    await expect(run(CLEANUP_CAPTURE_BODY, 'tok-1')).resolves.toEqual({ cleaned: false })
  })

  it('cleans up injected style and returns invalid_selector on malformed mask selector', async () => {
    const { head, body, run } = createFakeEnv({ invalidSelectors: new Set([':not(']) })
    const res = (await run(PREPARE_CAPTURE_BODY, {
      token: 'tok-bad',
      animations: 'disabled',
      caret: 'hide',
      masks: [':not('],
      settleMs: 0,
    })) as { kind: string; selector: string }

    expect(res.kind).toBe('invalid_selector')
    expect(res.selector).toBe(':not(')
    expect(head.children).toHaveLength(0)
    expect(body.children).toHaveLength(0)
  })

  it('caps mask overlays at 100 and reports masksTruncated: true', async () => {
    const rects = Array.from({ length: 105 }, () => ({ left: 1, top: 1, width: 10, height: 10 }))
    const { body, run } = createFakeEnv({ selectors: { '.cell': rects } })

    const res = (await run(PREPARE_CAPTURE_BODY, {
      token: 'tok-cap',
      animations: 'allow',
      caret: 'initial',
      masks: ['.cell'],
      settleMs: 0,
    })) as { kind: string; masksTruncated: boolean }

    expect(res.kind).toBe('prepared')
    expect(res.masksTruncated).toBe(true)
    expect(body.children).toHaveLength(100)
  })

  it('detects layout drift across frames, cleans overlays, and returns unstable', async () => {
    const { head, body, run } = createFakeEnv({
      driftAfter: true,
      selectors: { '.m': [{ left: 1, top: 1, width: 20, height: 20 }] },
    })
    const res = (await run(PREPARE_CAPTURE_BODY, {
      token: 'tok-drift',
      animations: 'disabled',
      caret: 'hide',
      masks: ['.m'],
      settleMs: 0,
    })) as { kind: string }

    expect(res.kind).toBe('unstable')
    expect(head.children).toHaveLength(0)
    expect(body.children).toHaveLength(0)
  })
})
