import { describe, expect, it } from 'vite-plus/test'

import { CLEANUP_CAPTURE_BODY, PREPARE_CAPTURE_BODY } from '../src/capture.js'

interface FakeElement {
  textContent?: string
  style: Record<string, string>
  setAttribute(): void
  remove?(): void
}

/** The few DOM members the capture bodies touch; `grows` widens the layout between frames. */
function page(rects: readonly object[] = [], grows = false) {
  const injected: FakeElement[] = []
  const parent = {
    append(element: FakeElement) {
      injected.push(element)
      element.remove = () => void injected.splice(injected.indexOf(element), 1)
    },
  }
  const layout = { scrollWidth: 800, scrollHeight: 600 }
  const scope = {
    globalThis: {},
    window: {
      innerWidth: 800,
      innerHeight: 600,
      devicePixelRatio: 2,
      scrollX: 5,
      scrollY: 100,
      matchMedia: (query: string) => ({ matches: query.includes('dark') }),
    },
    document: {
      head: parent,
      body: parent,
      documentElement: layout,
      createElement: (): FakeElement => ({ style: {}, setAttribute: () => undefined }),
      querySelectorAll(selector: string) {
        if (selector === ':not(') throw new SyntaxError('bad selector')
        return rects.map((rect) => ({ getBoundingClientRect: () => rect }))
      },
    },
    navigator: { userAgent: 'Chrome/136.0 Electron/45.7.0 Safari/537.36' },
    requestAnimationFrame(callback: () => void) {
      if (grows) layout.scrollHeight += 10
      queueMicrotask(callback)
    },
  }
  const run = (body: string, arg: unknown) =>
    new Function(...Object.keys(scope), 'arg', `return (async () => {${body}})()`)(
      ...Object.values(scope),
      arg,
    ) as Promise<Record<string, unknown>>
  const prepare = (options: object) =>
    run(PREPARE_CAPTURE_BODY, { token: 't', settleMs: 0, masks: [], ...options })
  return { injected, run, prepare }
}

const RECT = { left: 10, top: 20, width: 100, height: 30 }

describe('capture preparation bodies', () => {
  it('covers visible mask targets at page coordinates and removes everything it injected', async () => {
    const { injected, prepare, run } = page([RECT, { ...RECT, width: 0 }])
    expect(await prepare({ masks: ['.clock'], style: '.ad { display: none }' })).toMatchObject({
      kind: 'prepared',
      masksTruncated: false,
      environment: { electronVersion: '45.7.0', colorScheme: 'dark' },
    })
    expect(injected).toHaveLength(2)
    expect(injected[0]?.textContent).toContain('.ad { display: none }')
    expect(injected[1]?.style).toMatchObject({
      left: '15px',
      top: '120px',
      width: '100px',
      height: '30px',
    })

    expect(await run(CLEANUP_CAPTURE_BODY, 't')).toEqual({ cleaned: true })
    expect(injected).toEqual([])
    expect(await run(CLEANUP_CAPTURE_BODY, 't')).toEqual({ cleaned: false })
  })

  it.each([
    ['a malformed mask selector', ['.clock', ':not('], false, 'invalid_selector'],
    ['a layout that is still moving', ['.clock'], true, 'unstable'],
  ])('leaves nothing behind after %s', async (_case, masks, grows, kind) => {
    const { injected, prepare } = page([RECT], grows)
    expect(await prepare({ masks })).toMatchObject({ kind })
    expect(injected).toEqual([])
  })

  it('stops at 100 masks and says so', async () => {
    const { injected, prepare } = page(Array.from({ length: 101 }, () => RECT))
    expect(await prepare({ masks: ['.cell'] })).toMatchObject({ masksTruncated: true })
    expect(injected).toHaveLength(101) // the style element plus the 100 masks
  })
})
