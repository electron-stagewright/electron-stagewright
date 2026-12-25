/**
 * Unit tests for the CDP interaction surface — Input.dispatch* synthesis over
 * the fake CDP endpoint. Covers the chord parser, pointer events at the
 * eval-resolved centre, the light actionability checks (and force bypass),
 * the wait for a moving or covered element, what a press landed on,
 * value-setting bodies, DOM.setFileInputFiles, drag, and wheel scrolling.
 *
 * The real-renderer behaviour is covered by the gated `cdp-attach-smoke`.
 */

import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vite-plus/test'

import { ERROR_CODES } from '../src/errors/registry.js'
import { CDPTransport, type FetchJson } from '../src/transports/cdp.js'
import {
  FRAME_COVER_FN,
  parseKeyChord,
  POINT_AFTER_MOVE_BODY,
  PRESS_SEEN_BODY,
  RESOLVE_POINT_BODY,
  SELECT_OPTION_BODY,
  type HitTestResult,
  type PointAfterMove,
  type PressSeen,
  type ResolvedPoint,
} from '../src/transports/cdp-interaction.js'
import { FakeCdpServer, type Json } from './helpers/fake-cdp.js'

const BROWSER_WS = 'ws://127.0.0.1:9222/devtools/browser/b1'
const PAGE_T1_WS = 'ws://127.0.0.1:9222/devtools/page/T1'

interface PointOverrides {
  readonly status?: string
  readonly visible?: boolean
  readonly disabled?: boolean
  /** Hit tests answer in order; the last one repeats. */
  readonly hits?: readonly HitTestResult[]
  /** The hit test repeated after the move; null when the element is gone by then. */
  readonly hitsAfterMove?: readonly (HitTestResult | null)[]
  /** Checked states answer in order; the last one repeats. */
  readonly checked?: readonly boolean[]
  /** Horizontal click points answer in order; the last one repeats. */
  readonly xs?: readonly number[]
  /** Times of the rendered frames the points belong to; the last one repeats. */
  readonly frames?: readonly number[]
  /** The check that runs as the move arrives; null when the page never hears the move. */
  readonly early?: Json
  /** What the press landed on, as the page recorded it. */
  readonly pressed?: PressSeen
}

const ON_TARGET: HitTestResult = { hit: 'target' }
const COVERED: HitTestResult = { hit: 'covered', by: 'div#backdrop' }

/** Answer with each value in turn, then keep repeating the last one. */
function inOrder<T>(values: readonly T[]): () => T {
  let index = 0
  return () => values[Math.min(index++, values.length - 1)] as T
}

function setup(point: PointOverrides = {}, platform: NodeJS.Platform = 'linux') {
  const server = new FakeCdpServer()
  const nextHit = inOrder(point.hits ?? [ON_TARGET])
  const nextChecked = inOrder(point.checked ?? [false])
  const nextX = inOrder(point.xs ?? [100])
  const nextFrame = inOrder<number | null>(point.frames ?? [null])
  const nextHitAfterMove = inOrder(point.hitsAfterMove ?? [ON_TARGET])
  const fetchJson: FetchJson = async (url) => {
    if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
    if (url.endsWith('/json/list')) {
      return [
        { id: 'T1', type: 'page', title: 'Main', url: 'app://x', webSocketDebuggerUrl: PAGE_T1_WS },
      ]
    }
    throw new Error(`unexpected url ${url}`)
  }
  // Route Runtime.evaluate by body content: point resolution, focus, fill,
  // select, checked-state, and viewport-centre each return their fixture.
  server.respond('Runtime.evaluate', (params) => {
    const expr = typeof params?.['expression'] === 'string' ? params['expression'] : ''
    if (expr.includes("return { status: 'ok', x: point.x")) {
      return {
        result: {
          value: {
            status: point.status ?? 'ok',
            x: nextX(),
            y: 40,
            visible: point.visible ?? true,
            disabled: point.disabled ?? false,
            hit: nextHit(),
            frame: nextFrame(),
          },
        },
      }
    }
    // The page never hears this move, so only the check asked for after it answers.
    if (expr.includes('"wait":true')) return { result: { value: point.early ?? null } }
    if (expr.includes('action.check(')) {
      const hit = nextHitAfterMove()
      return { result: { value: { arrived: true, hit, checked: nextChecked() } } }
    }
    if (expr.includes('pressed: action.pressed')) {
      return { result: { value: point.pressed ?? { pressed: true } } }
    }
    if (expr.includes('el.focus();') && expr.includes("return { status: 'ok' };")) {
      return { result: { value: { status: point.status ?? 'ok' } } }
    }
    if (expr.includes("dispatchEvent(new Event('input'")) {
      // FILL_BODY and SELECT_OPTION_BODY both fire input/change.
      if (expr.includes('option.selected')) {
        return { result: { value: { status: point.status ?? 'ok', selected: ['pear'] } } }
      }
      return { result: { value: { status: point.status ?? 'ok' } } }
    }
    if (expr.includes('checked: el.checked === true')) {
      return {
        result: {
          value: { status: 'ok', checked: nextChecked(), disabled: point.disabled ?? false },
        },
      }
    }
    if (expr.includes('window.innerWidth')) {
      return { result: { value: { x: 400, y: 300 } } }
    }
    return { result: { value: true } }
  })
  const transport = new CDPTransport({
    wsFactory: server.factory,
    fetchJson,
    killProcess: () => {},
    defaultMethodTimeoutMs: 500,
    platform,
  })
  const inputEvents = () =>
    server.sentTo('page/T1', 'Input.dispatchMouseEvent').map((f) => f.params as Json)
  const keyEvents = () =>
    server.sentTo('page/T1', 'Input.dispatchKeyEvent').map((f) => f.params as Json)
  const resolveCalls = () =>
    server
      .sentTo('page/T1', 'Runtime.evaluate')
      .map((f) => String(f.params?.['expression']))
      .filter((expr) => expr.includes("return { status: 'ok', x: point.x"))
  return { server, transport, inputEvents, keyEvents, resolveCalls }
}

describe('parseKeyChord', () => {
  it('parses named keys, single characters, and modifier chords', () => {
    expect(parseKeyChord('Enter')).toMatchObject({ key: 'Enter', windowsVirtualKeyCode: 13 })
    expect(parseKeyChord('a')).toMatchObject({ key: 'a', code: 'KeyA', text: 'a' })
    expect(parseKeyChord('Control+A')).toMatchObject({ key: 'A', code: 'KeyA', modifiers: 2 })
    expect(parseKeyChord('Meta+Shift+z')).toMatchObject({ modifiers: 4 | 8, code: 'KeyZ' })
  })

  it('suppresses text insertion under ctrl/meta', () => {
    expect(parseKeyChord('Control+A').text).toBeUndefined()
    expect(parseKeyChord('Shift+a').text).toBe('A')
  })

  it('rejects unsupported modifiers and keys with BAD_ARGUMENT', () => {
    expect(() => parseKeyChord('Hyper+A')).toThrowError(/Unsupported modifier/)
    expect(() => parseKeyChord('NumLock')).toThrowError(/Unsupported key/)
    expect(() => parseKeyChord('Control+')).toThrowError(/has no key/)
  })

  it('parses a literal + key, bare and with a modifier', () => {
    // '+'.split('+') === ['', ''] and 'Control++'.split('+') === ['Control','','']: the
    // real key is the trailing '+', which must not be mistaken for "no key".
    expect(parseKeyChord('+')).toMatchObject({ key: '+', text: '+', modifiers: 0 })
    expect(parseKeyChord('Control++')).toMatchObject({ key: '+', modifiers: 2 })
  })

  it('maps macOS editing chords to Chromium editing commands on darwin only', () => {
    const cases: readonly (readonly [string, readonly string[]])[] = [
      ['Meta+A', ['selectAll']],
      ['Meta+c', ['copy']],
      ['Meta+V', ['paste']],
      ['Meta+X', ['cut']],
      ['Meta+Z', ['undo']],
      ['Meta+Shift+Z', ['redo']],
      ['Alt+Backspace', ['deleteWordBackward']],
      ['Meta+Backspace', ['deleteToBeginningOfLine']],
      ['Meta+ArrowLeft', ['moveToLeftEndOfLine']],
      ['Shift+Meta+ArrowRight', ['moveToRightEndOfLineAndModifySelection']],
      ['Alt+ArrowUp', ['moveBackward', 'moveToBeginningOfParagraph']],
      ['Control+A', ['moveToBeginningOfParagraph']],
    ]
    for (const [chord, commands] of cases) {
      expect(parseKeyChord(chord, 'darwin').commands, chord).toEqual(commands)
      expect(parseKeyChord(chord, 'linux').commands, chord).toBeUndefined()
      expect(parseKeyChord(chord, 'win32').commands, chord).toBeUndefined()
    }
  })

  it('omits commands for unmapped and text-inserting keys on darwin', () => {
    expect(parseKeyChord('a', 'darwin').commands).toBeUndefined()
    expect(parseKeyChord('Meta+Q', 'darwin').commands).toBeUndefined()
    // insertNewline is left to the event's text so Enter never inserts twice.
    expect(parseKeyChord('Enter', 'darwin')).toMatchObject({ text: '\r' })
    expect(parseKeyChord('Enter', 'darwin').commands).toBeUndefined()
  })
})

describe('CDP pointer interaction', () => {
  it('clicks at the eval-resolved element centre with button + clickCount', async () => {
    const { transport, inputEvents } = setup()
    const session = await transport.attach({ port: 9222 })

    await session.click('#go', { button: 'right', clickCount: 2 })

    expect(inputEvents()).toEqual([
      { type: 'mouseMoved', x: 100, y: 40, button: 'none' },
      { type: 'mousePressed', x: 100, y: 40, button: 'right', clickCount: 1 },
      { type: 'mouseReleased', x: 100, y: 40, button: 'right', clickCount: 1 },
      { type: 'mousePressed', x: 100, y: 40, button: 'right', clickCount: 2 },
      { type: 'mouseReleased', x: 100, y: 40, button: 'right', clickCount: 2 },
    ])
  })

  it('refuses a missing target with SELECTOR_NO_MATCH', async () => {
    const { transport } = setup({ status: 'no-match' })
    const session = await transport.attach({ port: 9222 })
    await expect(session.click('#gone')).rejects.toMatchObject({ code: 'SELECTOR_NO_MATCH' })
  })

  it('refuses invisible/disabled targets retryably — and force bypasses', async () => {
    const { transport } = setup({ visible: false })
    const session = await transport.attach({ port: 9222 })
    await expect(session.click('#hidden')).rejects.toMatchObject({ code: 'ELEMENT_NOT_VISIBLE' })
    await expect(session.click('#hidden', { force: true })).resolves.toBeUndefined()

    const disabled = setup({ disabled: true })
    const disabledSession = await disabled.transport.attach({ port: 9222 })
    await expect(disabledSession.click('#off')).rejects.toMatchObject({
      code: 'ELEMENT_DISABLED',
    })
  })

  it('drags from source centre to target centre with the left button held', async () => {
    const { transport, inputEvents } = setup()
    const session = await transport.attach({ port: 9222 })

    await session.dragTo('#src', '#dst')

    expect(inputEvents().map((e) => e['type'])).toEqual([
      'mouseMoved',
      'mousePressed',
      'mouseMoved',
      'mouseReleased',
    ])
  })

  it('releases the held button when the drop target cannot be resolved', async () => {
    const { server, transport, inputEvents } = setup()
    // The eval expression embeds the selector arg, so point resolution can be
    // routed per target: the source resolves, the drop target does not.
    server.respond('Runtime.evaluate', (params) => {
      const expr = typeof params?.['expression'] === 'string' ? params['expression'] : ''
      if (expr.includes('#gone')) return { result: { value: { status: 'no-match' } } }
      return {
        result: {
          value: {
            status: 'ok',
            x: 100,
            y: 40,
            visible: true,
            disabled: false,
            hit: ON_TARGET,
            arrived: true,
          },
        },
      }
    })
    const session = await transport.attach({ port: 9222 })

    await expect(session.dragTo('#src', '#gone')).rejects.toMatchObject({
      code: 'SELECTOR_NO_MATCH',
    })
    // The press must be undone at the source — a stuck left button would
    // corrupt every later pointer interaction on the page.
    expect(inputEvents().map((e) => e['type'])).toEqual([
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
    ])
    expect(inputEvents().at(-1)).toMatchObject({ x: 100, y: 40, button: 'left' })
  })

  it('scrolls the viewport with a wheel event at its centre', async () => {
    const { transport, inputEvents } = setup()
    const session = await transport.attach({ port: 9222 })

    await session.scroll({ dy: 480 })

    expect(inputEvents()).toEqual([{ type: 'mouseWheel', x: 400, y: 300, deltaX: 0, deltaY: 480 }])
  })
})

describe('CDP covered pointer targets', () => {
  type Session = Awaited<ReturnType<CDPTransport['attach']>>
  const now = { timeoutMs: 0 }

  it.each<[string, (session: Session) => Promise<void>]>([
    ['click', (session) => session.click('#pay', now)],
    ['right click', (session) => session.click('#pay', { ...now, button: 'right' })],
    ['double click', (session) => session.click('#pay', { ...now, clickCount: 2 })],
    ['hover', (session) => session.hover('#pay', now)],
    ['drag source', (session) => session.dragTo('#pay', '#drop', now)],
    ['setChecked', (session) => session.setChecked('#pay', true, now)],
  ])('refuses a covered %s without pressing and names the cover', async (_name, act) => {
    const { transport, inputEvents } = setup({ hits: [COVERED] })
    const session = await transport.attach({ port: 9222 })

    await expect(act(session)).rejects.toMatchObject({
      code: 'POINTER_NOT_DELIVERED',
      message: '"#pay" does not receive the pointer at its click point: div#backdrop does.',
      details: { selector: '#pay', attempts: 1, covered_by: 'div#backdrop' },
    })
    expect(inputEvents().map((e) => e['type'])).not.toContain('mousePressed')
  })

  it('waits for the cover to leave, moving onto it once and pressing once', async () => {
    const { transport, inputEvents, resolveCalls } = setup({
      hits: [COVERED, COVERED, COVERED, ON_TARGET],
    })
    const session = await transport.attach({ port: 9222 })

    await session.click('#pay', { timeoutMs: 30_000 })

    expect(resolveCalls()).toHaveLength(4)
    // The first move leaves whatever trigger keeps a tooltip open over the target.
    expect(inputEvents().map((e) => e['type'])).toEqual([
      'mouseMoved',
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
    ])
  })

  it('tries other scroll alignments, then stays centred', async () => {
    const { transport, resolveCalls } = setup({
      hits: [COVERED, COVERED, COVERED, COVERED, COVERED, ON_TARGET],
    })
    const session = await transport.attach({ port: 9222 })

    await session.click('#pay', { timeoutMs: 30_000 })

    expect(resolveCalls().map((expr) => /"block":"(\w+)"/.exec(expr)?.[1])).toEqual([
      'center',
      'center',
      'end',
      'start',
      'center',
      'center',
    ])
  })

  it('names what covers the centred target, not a scrollbar over another alignment', async () => {
    const { transport } = setup({ hits: [COVERED, COVERED, { hit: 'covered', by: 'html' }] })
    const session = await transport.attach({ port: 9222 })

    await expect(session.click('#pay', { timeoutMs: 60 })).rejects.toMatchObject({
      details: { covered_by: 'div#backdrop' },
    })
  })

  it('refuses to press, but accepts a hover, when the move opens something over the target', async () => {
    const { transport, inputEvents } = setup({ hitsAfterMove: [COVERED] })
    const session = await transport.attach({ port: 9222 })

    await expect(session.click('#pay', now)).rejects.toMatchObject({
      code: 'POINTER_NOT_DELIVERED',
      details: { covered_by: 'div#backdrop' },
    })
    expect(inputEvents().map((e) => e['type'])).not.toContain('mousePressed')
    await expect(session.hover('#pay', now)).resolves.toBeUndefined()
  })

  it('reports SELECTOR_NO_MATCH when the move removed the target', async () => {
    const { transport, inputEvents } = setup({ hitsAfterMove: [null] })
    const session = await transport.attach({ port: 9222 })

    await expect(session.click('#pay', now)).rejects.toMatchObject({ code: 'SELECTOR_NO_MATCH' })
    expect(inputEvents().map((e) => e['type'])).not.toContain('mousePressed')
  })

  it('reports a point outside the viewport as ELEMENT_NOT_VISIBLE without moving', async () => {
    const { transport, inputEvents } = setup({ hits: [{ hit: 'outside' }] })
    const session = await transport.attach({ port: 9222 })

    await expect(session.click('#pay', now)).rejects.toMatchObject({ code: 'ELEMENT_NOT_VISIBLE' })
    expect(inputEvents()).toEqual([])
  })

  it('sends a forced click onto whatever is on top', async () => {
    const { transport, inputEvents, resolveCalls } = setup({ hits: [COVERED] })
    const session = await transport.attach({ port: 9222 })

    await session.click('#pay', { force: true })

    expect(inputEvents().map((e) => e['type'])).toContain('mousePressed')
    expect(resolveCalls()).toHaveLength(1)
  })

  it('fails at once on a disabled target even when it is covered', async () => {
    const { transport, resolveCalls } = setup({ disabled: true, hits: [COVERED] })
    const session = await transport.attach({ port: 9222 })

    await expect(session.click('#pay', { timeoutMs: 30_000 })).rejects.toMatchObject({
      code: 'ELEMENT_DISABLED',
    })
    expect(resolveCalls()).toHaveLength(1)
  })

  it.each<
    [string, readonly HitTestResult[], (session: Session, signal: AbortSignal) => Promise<void>]
  >([
    ['waiting click', [COVERED, ON_TARGET], (s, signal) => s.click('#pay', { signal })],
    ['ready click', [ON_TARGET], (s, signal) => s.click('#pay', { signal })],
    ['ready drag', [ON_TARGET], (s, signal) => s.dragTo('#pay', '#drop', { signal })],
  ])('stops a cancelled %s before pressing', async (_name, hits, act) => {
    const controller = new AbortController()
    const { server, transport, inputEvents } = setup({ hits })
    const session = await transport.attach({ port: 9222 })
    server.respond('Input.dispatchMouseEvent', () => {
      controller.abort()
      return {}
    })

    await expect(act(session, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(inputEvents().map((e) => e['type'])).toEqual(['mouseMoved'])
  })

  it('leaves a checkbox alone when the page set its state during the wait', async () => {
    const { transport, inputEvents } = setup({
      hits: [COVERED, ON_TARGET],
      checked: [false, true],
    })
    const session = await transport.attach({ port: 9222 })

    await expect(session.setChecked('#agree', true)).resolves.toBeUndefined()
    expect(inputEvents().map((e) => e['type'])).toEqual(['mouseMoved'])
  })

  it('waits until the target stays in place, then presses there', async () => {
    const { transport, inputEvents } = setup({ xs: [10, 60, 90, 90] })
    const session = await transport.attach({ port: 9222 })

    await session.click('#go', { timeoutMs: 30_000 })

    expect(inputEvents().map((e) => [e['type'], e['x']])).toEqual([
      ['mouseMoved', 90],
      ['mousePressed', 90],
      ['mouseReleased', 90],
    ])
  })

  it('does not take two reads of the same rendered frame for a target that stopped', async () => {
    const { transport, inputEvents } = setup({
      xs: [10, 10, 10, 90, 90],
      frames: [1, 1, 1, 2, 3],
    })
    const session = await transport.attach({ port: 9222 })

    await session.click('#go', { timeoutMs: 30_000 })

    expect(inputEvents().map((e) => e['x'])).toEqual([90, 90, 90])
  })

  it('decides on the check that ran as the move arrived', async () => {
    const early = { arrived: true, hit: COVERED }
    const { transport, inputEvents } = setup({ early })
    const session = await transport.attach({ port: 9222 })

    await expect(session.click('#go', now)).rejects.toMatchObject({ code: 'POINTER_NOT_DELIVERED' })
    expect(inputEvents().map((e) => e['type'])).not.toContain('mousePressed')
  })

  it('presses a target that never stops moving', async () => {
    const { transport, inputEvents } = setup({ xs: Array.from({ length: 1000 }, (_, i) => i) })
    const session = await transport.attach({ port: 9222 })

    await session.click('#spinner', { timeoutMs: 100 })

    expect(inputEvents().filter((e) => e['type'] === 'mousePressed')).toHaveLength(1)
  })

  it('does not fail a click that closed the page', async () => {
    const { server, transport, inputEvents } = setup()
    const session = await transport.attach({ port: 9222 })
    server.respond('Input.dispatchMouseEvent', (params) => {
      if (params?.['type'] === 'mouseReleased') server.closeSockets('page/T1')
      return {}
    })

    await expect(session.click('#close')).resolves.toBeUndefined()
    expect(inputEvents().at(-1)?.['type']).toBe('mouseReleased')
  })

  /** Never answer these mouse events, as a page that hangs while handling them. */
  const hangOn = (server: FakeCdpServer, ...types: string[]) => {
    const handle = server.handle.bind(server)
    vi.spyOn(server, 'handle').mockImplementation((socket, raw) => {
      const { method, params } = JSON.parse(raw) as { method: string; params?: Json }
      if (!types.includes(String(params?.['type']))) return handle(socket, raw)
      server.sent.push({ url: socket.url, method, params: params ?? {} })
    })
  }

  it('releases after a press without an answer, and trusts the answer to the release', async () => {
    const { server, transport, inputEvents } = setup()
    const session = await transport.attach({ port: 9222 })
    hangOn(server, 'mousePressed')

    await expect(session.click('#slow')).resolves.toBeUndefined()
    expect(inputEvents().at(-1)?.['type']).toBe('mouseReleased')
  })

  it.each<[string, (session: Session) => Promise<void>]>([
    ['click', (session) => session.click('#slow')],
    ['check', (session) => session.setChecked('#slow', true)],
    ['drag', (session) => session.dragTo('#slow', '#drop')],
  ])('reports a %s whose press never completed as not retryable', async (_name, act) => {
    const { server, transport, inputEvents } = setup()
    const session = await transport.attach({ port: 9222 })
    server.respond('Input.dispatchMouseEvent', (params) => {
      if (params?.['type'] === 'mousePressed') server.closeSockets('page/T1')
      return {}
    })

    await expect(act(session)).rejects.toMatchObject({
      code: 'POINTER_UNCONFIRMED',
      details: { selector: '#slow', outcome: 'incomplete', cause: 'CDP_DISCONNECTED' },
    })
    expect(inputEvents().filter((e) => e['type'] === 'mousePressed')).toHaveLength(1)
    expect(ERROR_CODES.POINTER_UNCONFIRMED.retryable).toBe(false)
  })

  it('does not claim a checkbox state after a release without an answer', async () => {
    const { server, transport } = setup()
    const session = await transport.attach({ port: 9222 })
    hangOn(server, 'mouseReleased')

    await expect(session.setChecked('#agree', true)).rejects.toMatchObject({
      code: 'POINTER_UNCONFIRMED',
    })
  })

  it('checks the box again only when something else took the click for it', async () => {
    const proxy: HitTestResult = { hit: 'target', proxy: true }
    const act = async (checked: readonly boolean[], hit: HitTestResult) => {
      const { transport } = setup({ checked, hits: [hit], hitsAfterMove: [hit] })
      const session = await transport.attach({ port: 9222 })
      return session.setChecked('#agree', true)
    }
    await expect(act([false, false, true], proxy)).resolves.toBeUndefined()
    await expect(act([false], ON_TARGET)).resolves.toBeUndefined()
    await expect(act([false], proxy)).rejects.toMatchObject({ code: 'POINTER_UNCONFIRMED' })
  })

  it('reports a press that landed on something else as not retryable', async () => {
    const { transport, inputEvents } = setup({ pressed: { pressed: 'button#delete' } })
    const session = await transport.attach({ port: 9222 })
    const failure = {
      code: 'POINTER_UNCONFIRMED',
      details: { selector: '#pay', outcome: 'elsewhere', received_by: 'button#delete' },
    }

    await expect(session.click('#pay')).rejects.toMatchObject(failure)
    await expect(session.dragTo('#pay', '#drop')).rejects.toMatchObject(failure)
    expect(inputEvents().at(-1)?.['type']).toBe('mouseReleased')
    // A page can hide the press, so seeing nothing proves nothing in a window's own document.
    const quiet = setup({ pressed: {} })
    await expect(
      (await quiet.transport.attach({ port: 9222 })).click('#pay'),
    ).resolves.toBeUndefined()
  })

  it('reports a drop that failed after the press as not retryable', async () => {
    const { server, transport } = setup()
    const session = await transport.attach({ port: 9222 })
    server.respond('Runtime.evaluate', (params) => {
      const visible = !String(params?.['expression']).includes('#drop')
      const value = { status: 'ok', x: 1, y: 1, visible, hit: ON_TARGET, arrived: true }
      return { result: { value: { ...value, pressed: true } } }
    })

    await expect(session.dragTo('#card', '#drop')).rejects.toMatchObject({
      code: 'POINTER_UNCONFIRMED',
      details: { selector: '#card', outcome: 'incomplete', cause: 'ELEMENT_NOT_VISIBLE' },
    })
  })

  it('reports a page that was lost before the press', async () => {
    const { server, transport, inputEvents } = setup()
    const session = await transport.attach({ port: 9222 })
    server.respond('Input.dispatchMouseEvent', () => {
      server.closeSockets('page/T1')
      return {}
    })

    await expect(session.click('#go')).rejects.toMatchObject({ code: 'CDP_DISCONNECTED' })
    expect(inputEvents().map((e) => e['type'])).toEqual(['mouseMoved'])
  })
})

/** Load `html` with a stubbed layout: every element is 100x20 at the origin unless `rects` says so. */
function page(html: string, rects: Record<string, readonly DOMRect[]> = {}) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { runScripts: 'outside-only' })
  const { document, Element } = dom.window
  const rectsOf = (el: Element) => rects[el.id] ?? [rect(0, 0, 100, 20)]
  Element.prototype.getClientRects = function (this: Element) {
    return rectsOf(this) as unknown as DOMRectList
  }
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const all = rectsOf(this)
    const left = Math.min(...all.map((r) => r.left))
    const top = Math.min(...all.map((r) => r.top))
    return rect(
      left,
      top,
      Math.max(...all.map((r) => r.right)) - left,
      Math.max(...all.map((r) => r.bottom)) - top,
    )
  }
  const points: (readonly [number, number])[] = []
  /** Set what a document or shadow root finds at every point, topmost first. */
  const stack = (root: Document | ShadowRoot, els: readonly Element[], single = els[0]) => {
    root.elementsFromPoint = (x: number, y: number) => {
      points.push([x, y])
      return [...els]
    }
    root.elementFromPoint = () => single ?? null
  }
  const get = (selector: string): Element => {
    const found = document.querySelector(selector)
    if (found === null) throw new Error(`no ${selector}`)
    return found
  }
  const run = <T>(body: string, arg: unknown) =>
    (dom.window.eval(`(async (arg) => { ${body} })`) as (a: unknown) => Promise<T>)(arg)
  const known = new Set<unknown>()
  const resolve = (selector: string, how: Json = {}) => {
    known.add(how['id'])
    return run<ResolvedPoint>(RESOLVE_POINT_BODY, { selector, ...how })
  }
  /** The check after the move, for an action resolved first when it is a new one. */
  const afterMove = async (selector: string, how: Json = {}) => {
    const arg: Json = { id: 'after', ...how }
    if (!known.has(arg['id'])) await resolve(selector, arg)
    return run<PointAfterMove>(POINT_AFTER_MOVE_BODY, arg)
  }
  /** Put the pointer over one element, as the browser would report it. */
  const hover = (over: Element | null) => {
    const { matches } = dom.window.HTMLElement.prototype
    Element.prototype.matches = function (this: Element, selector: string) {
      return selector === ':hover'
        ? over !== null && this.contains(over)
        : matches.call(this, selector)
    } as typeof matches
  }
  const pressSeen = (id: string) => run<PressSeen | null>(PRESS_SEEN_BODY, { id })
  /** Fire mouse events, which bubble as the browser's own do. */
  const fire = (on: Element, ...types: readonly string[]) => {
    for (const type of types) {
      on.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, composed: true }))
    }
  }
  return { dom, document, stack, get, resolve, afterMove, hover, pressSeen, fire, points }
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
  const right = left + width
  const bottom = top + height
  return { x: left, y: top, left, top, width, height, right, bottom } as DOMRect
}

describe('CDP hit test in the renderer', () => {
  it.each([
    ['a child', '<button id="t"><i id="top"></i></button>'],
    ['its label', '<label id="top"><input id="t" type="checkbox"></label>'],
    ['a child of its label', '<label for="t"><i id="top"></i></label><input id="t">'],
    ['the control of a label', '<label id="t" for="top"></label><input id="top">'],
    ['the button around it', '<button id="top"><i id="t"></i></button>'],
    ['the link role around it', '<div role="link" id="top"><i id="t"></i></div>'],
    [
      'the container of text that ignores the pointer',
      '<div role="tab" id="top"><p style="pointer-events:none"><i id="t"></i></p></div>',
    ],
  ])('accepts %s at the click point', async (_name, html) => {
    const { document, stack, get, resolve } = page(html)
    stack(document, [get('#top')])
    expect((await resolve('#t')).hit).toEqual({ hit: 'target' })
  })

  const TALL = { w: [rect(0, 0, 400, 300)] }
  const TINY = [rect(0, 0, 1, 18)]
  it.each<[string, string, Record<string, readonly DOMRect[]>?]>([
    [
      "a code editor's line over its hidden textarea",
      '<div id="w"><textarea id="t"></textarea><div><p id="top"></p></div></div>',
      { ...TALL, t: TINY },
    ],
    [
      "a code editor's line over a textarea clipped by its parent",
      '<div id="w"><div id="clip"><textarea id="t"></textarea></div><p id="top"></p></div>',
      { ...TALL, clip: [rect(0, 0, 3, 0)] },
    ],
    [
      "a code editor's line over a field behind it",
      '<div id="w"><div id="t" role="textbox" style="z-index:-10"></div><p id="top"></p></div>',
      TALL,
    ],
    [
      'the value drawn over a combobox',
      '<div id="w"><span><input id="t" role="combobox"></span><span id="top"></span></div>',
    ],
    [
      'the drawn part of a hidden checkbox',
      '<div id="w"><input id="t" type="checkbox" style="opacity:0"><i id="top"></i></div>',
    ],
    [
      'the rest of a widget whose icon ignores the pointer',
      '<div id="w"><i id="t" style="pointer-events:none"></i><b id="top"></b></div>',
    ],
  ])('accepts %s as standing in for it', async (_name, html, rects) => {
    const { document, stack, get, resolve } = page(html, rects)
    stack(document, [get('#top')])
    expect((await resolve('#t')).hit).toEqual({ hit: 'target', proxy: true })
  })

  it.each<[string, string, Record<string, readonly DOMRect[]>?]>([
    [
      'a dialog over a code editor',
      '<div id="w"><textarea id="t"></textarea><div role="dialog"><p id="top"></p></div></div>',
      { t: TINY },
    ],
    [
      'a backdrop next to a code editor',
      '<div id="w"><textarea id="t"></textarea><p id="top" style="position:fixed"></p></div>',
      { t: TINY },
    ],
    [
      'the clear button of a combobox',
      '<div id="w"><input id="t" role="combobox"><button id="top"></button></div>',
    ],
    [
      'a cover over a visible field',
      '<div id="w"><textarea id="t"></textarea><p id="top"></p></div>',
    ],
    [
      'something else in the large container of text that ignores the pointer',
      '<div id="w"><i id="t" style="pointer-events:none"></i><b id="top"></b></div>',
      TALL,
    ],
  ])('does not take %s for the target', async (_name, html, rects) => {
    const { document, stack, get, resolve } = page(html, rects)
    stack(document, [get('#top')])
    expect((await resolve('#t')).hit).toMatchObject({ hit: 'covered' })
  })

  it.each([
    [
      'a sibling',
      '<b id="top" class="veil dark x"></b><button id="t"></button>',
      'b#top.veil.dark',
    ],
    [
      'the child of a modal',
      '<div id="m" role="dialog" aria-label="Confirm"><p id="top"></p></div><button id="t"></button>',
      'p#top in div#m[role=dialog]',
    ],
    ['its own container', '<div id="top"><i id="t"></i></div>', 'div#top'],
    [
      'the button around a field',
      '<div role="button" id="top"><input id="t"></div>',
      'div#top[role=button]',
    ],
    [
      'the container of a button that ignores the pointer',
      '<div id="top"><button id="t" style="pointer-events:none"></button></div>',
      'div#top',
    ],
    [
      'a link inside its label',
      '<label><input id="t" type="checkbox"><a id="top" href="#terms"></a></label>',
      'a#top',
    ],
    [
      'a form with a control named id',
      '<form id="top"><input name="id"></form><button id="t"></button>',
      'form#top',
    ],
  ])('refuses %s and describes it', async (_name, html, by) => {
    const { document, stack, get, resolve } = page(html)
    stack(document, [get('#top')])
    expect((await resolve('#t')).hit).toEqual({ hit: 'covered', by })
  })

  it('caps the description and leaves text, values and labels out', async () => {
    const long = 'x'.repeat(200)
    const { document, stack, get, resolve } = page(
      `<div class="${long}"><input id="${long}" aria-label="${long}" value="secret"></div>
       <div id="wrap" aria-label="secret"><p class="top">secret</p></div><button id="t"></button>`,
    )
    stack(document, [get('.top')])
    expect((await resolve('#t')).hit).toEqual({
      hit: 'covered',
      by: 'p.top in div#wrap',
    })
    stack(document, [get('input')])
    const { hit } = await resolve('#t')
    const by = hit?.hit === 'covered' ? hit.by : ''
    expect(by).toHaveLength(120)
    expect(by).not.toContain('secret')
  })

  it('reports nothing at the point as outside', async () => {
    const { document, stack, resolve } = page('<button id="t"></button>')
    stack(document, [])
    expect((await resolve('#t')).hit).toEqual({ hit: 'outside' })
  })

  it.each(['open', 'closed'] as const)('looks inside a registered %s shadow root', async (mode) => {
    const { dom, document, stack, get, resolve } = page('<x-a></x-a><b id="cover"></b>')
    const root = get('x-a').attachShadow({ mode })
    root.innerHTML = '<button data-sw-ref="7"><slot></slot></button><i></i>'
    Object.assign(dom.window, { __stagewright_closedShadowRoots: [root] })
    const button = root.querySelector('button') as Element
    const byRef = async () => (await resolve('[data-sw-ref="7"]')).hit

    stack(document, [get('x-a')])
    stack(root, [button])
    expect(await byRef()).toMatchObject({ hit: 'target' })
    // The browser lists the host first when slotted text is at the point.
    stack(root, [get('x-a'), button], button)
    expect(await byRef()).toMatchObject({ hit: 'target' })
    stack(root, [root.querySelector('i') as Element])
    expect(await byRef()).toMatchObject({ hit: 'covered', by: 'i' })
    stack(document, [get('#cover')])
    expect(await byRef()).toMatchObject({ hit: 'covered', by: 'b#cover' })

    // A slotted element is hit in the document, outside the root that holds the button.
    get('x-a').innerHTML = '<em><u></u></em>'
    stack(document, [get('u')])
    expect(await byRef()).toMatchObject({ hit: 'target' })
  })

  it('accepts text slotted through two shadow roots', async () => {
    const { document, stack, get, resolve } = page('<x-a>text</x-a>')
    const outer = get('x-a').attachShadow({ mode: 'open' })
    outer.innerHTML = '<x-b><slot></slot></x-b>'
    const middle = outer.querySelector('x-b') as Element
    const inner = middle.attachShadow({ mode: 'open' })
    inner.innerHTML = '<button data-sw-ref="7"><slot></slot></button>'
    const button = inner.querySelector('button') as Element

    stack(document, [get('x-a')])
    stack(outer, [get('x-a'), middle], middle)
    stack(inner, [get('x-a'), button], button)

    expect((await resolve('[data-sw-ref="7"]')).hit).toMatchObject({ hit: 'target' })
  })

  it('names what is on top of a frame, inside any shadow root', async () => {
    const { dom, document, stack, get } = page('<x-a></x-a><iframe id="modal"></iframe>')
    const root = get('x-a').attachShadow({ mode: 'closed' })
    root.innerHTML = '<iframe></iframe><dialog id="d"></dialog>'
    const frame = root.querySelector('iframe') as Element
    const cover = () =>
      (dom.window.eval(`(${FRAME_COVER_FN})`) as (x: number, y: number) => unknown).call(
        frame,
        1,
        1,
      )
    stack(document, [get('x-a')])
    stack(root, [frame])
    expect(cover()).toBeNull()
    stack(root, [root.querySelector('#d') as Element])
    expect(cover()).toBe('dialog#d')
    stack(document, [get('#modal')])
    expect(cover()).toBe('iframe#modal')
    stack(document, [])
    expect(cover()).toBe('')
  })
})

describe('CDP click point in the renderer', () => {
  const WRAPPED = [rect(400, 0, 40, 20), rect(0, 20, 60, 20)]

  it.each<[string, readonly DOMRect[], (x: number, y: number) => boolean, readonly number[]]>([
    ['the centre of the bounding box', WRAPPED, () => true, [220, 20]],
    ['a line of a wrapped link', WRAPPED, (x) => x >= 400, [420, 10]],
    // A scroll container hides the first line, so only the second one reaches the link.
    ['the line that is not clipped away', WRAPPED, (x) => x < 60, [30, 30]],
    ['the part inside the viewport', [rect(0, 700, 10, 3000)], (_x, y) => y < 768, [5, 734]],
    ['the centre when nothing reaches it', WRAPPED, () => false, [220, 20]],
  ])('picks %s', async (_name, boxes, reaches, [x, y]) => {
    const { document, get, resolve } = page('<a id="t"></a><b id="other"></b>', { t: boxes })
    const at = (px: number, py: number) =>
      py < 0 || py > 768 ? null : get(reaches(px, py) ? '#t' : '#other')
    document.elementFromPoint = at
    document.elementsFromPoint = (px, py) => [at(px, py)].filter((el) => el !== null)

    expect(await resolve('#t')).toMatchObject({ status: 'ok', x, y })
  })
})

describe('CDP pointer position in the renderer', () => {
  const button = '<button id="t"><i></i></button><b id="other"></b>'

  it('hit-tests again after the move, on the element now matching', async () => {
    const { document, stack, get, hover, afterMove } = page(button)
    get('#t').replaceWith(get('#t').cloneNode(true))
    stack(document, [get('#t')])
    hover(get('#t'))
    expect(await afterMove('#t')).toMatchObject({ arrived: true, hit: { hit: 'target' } })
    get('#t').remove()
    expect((await afterMove('#t')).hit).toBeNull()
  })

  it('has not arrived while the browser has the pointer over something else', async () => {
    const { document, stack, get, hover, afterMove } = page(button)
    stack(document, [get('#t')])
    for (const [over, arrived] of [
      ['#t', true],
      ['i', true],
      ['#other', false],
      ['body', false],
    ] as const) {
      hover(get(over))
      expect(await afterMove('#t')).toMatchObject({ arrived })
    }
    // Opened by the hover itself, which was delivered.
    stack(document, [get('#other')])
    for (const over of ['#t', '#other']) {
      hover(get(over))
      expect(await afterMove('#t')).toMatchObject({ arrived: true, hit: { hit: 'covered' } })
    }
  })

  it('finds the pointer over the area of an image map', async () => {
    const { document, stack, get, hover, afterMove } = page('<img id="t"><map><area></map>')
    stack(document, [get('#t')], get('area'))
    hover(get('area'))
    expect(await afterMove('#t')).toMatchObject({ arrived: true, hit: { hit: 'target' } })
  })

  it.each(['pointermove', 'mousemove'])('asks for a new %s before trusting it', async (type) => {
    const { document, stack, get, hover, resolve, afterMove, fire } = page(button)
    stack(document, [get('#t')])
    hover(get('#t'))
    const watchMove = { id: 'a', watchMove: true }
    for (let round = 0; round < 2; round++) {
      await resolve('#t', watchMove)
      expect(await afterMove('#t', watchMove)).toMatchObject({ arrived: false })
      fire(get('#t'), type)
      expect(await afterMove('#t', watchMove)).toMatchObject({ arrived: true })
    }
  })

  it('checks once, in the task after the page handled the move', async () => {
    const { dom, document, stack, get, hover, resolve, afterMove, fire, pressSeen } = page(
      `${button}<b id="tip"></b>`,
    )
    Object.assign(dom.window, { MessageChannel })
    stack(document, [get('#t')])
    hover(get('#t'))
    await resolve('#t', { id: 'a', press: true })
    const early = afterMove('#t', { id: 'a', wait: true })
    // Somewhere else, as the user's own mouse would be: not the move to check.
    fire(get('#t'), 'mousemove')
    await new Promise((done) => setTimeout(done, 20))
    get('#t').addEventListener('mousemove', () => stack(document, [get('#tip')]))
    get('#t').dispatchEvent(
      new dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 50, clientY: 10 }),
    )
    const covered = { arrived: true, hit: { hit: 'covered', by: 'b#tip' } }
    expect(await early).toMatchObject(covered)

    // A later request gives the same answer and keeps what the press landed on.
    fire(get('#t'), 'pointerdown')
    stack(document, [get('#t')])
    expect(await afterMove('#t', { id: 'a', press: true })).toMatchObject(covered)
    expect(await pressSeen('a')).toEqual({ pressed: true })
  })

  it('takes a pointer over the enclosing button for a pointer over its icon', async () => {
    const { document, stack, get, hover, afterMove } = page(
      '<button id="b"><i id="t"></i></button>',
    )
    stack(document, [])
    hover(get('#b'))
    expect(await afterMove('#t')).toMatchObject({ arrived: true })
  })

  it('tells when a nested frame is at the click point', async () => {
    const { document, stack, get, afterMove } = page('<div id="t"><iframe></iframe></div>')
    stack(document, [get('iframe')])
    expect(await afterMove('#t')).toMatchObject({ nested: true, hit: { hit: 'target' } })
  })
})

describe('CDP target replaced while the pointer acts on it', () => {
  const REF = '[data-sw-ref="7"]'

  it.each([
    ['its button', '<button data-sw-ref="7">Buy</button>', '<button id="top">Buy</button>'],
    [
      'an icon inside a button that stays',
      '<button><svg data-sw-ref="7"></svg></button>',
      '<button><b id="top"></b></button>',
    ],
    [
      'the label around its checkbox',
      '<label><input type="checkbox" data-sw-ref="7"><i></i></label>',
      '<label><input type="checkbox"><i id="top"></i></label>',
    ],
  ])('finds the target again after a hover replaced %s', async (_name, before, after) => {
    const { document, stack, get, resolve, afterMove } = page(`<div id="w">${before}</div>`)
    stack(document, [get(REF)])
    expect((await resolve(REF, { id: 'a' })).hit).toEqual({ hit: 'target' })

    const button = get('#w').querySelector('button')
    if (button !== null && before.includes('svg')) button.innerHTML = '<b id="top"></b>'
    else get('#w').innerHTML = after
    stack(document, [get('#top')])

    expect((await afterMove(REF, { id: 'a' })).hit).toEqual({ hit: 'target' })
    expect(await resolve(REF, { id: 'a' })).toMatchObject({ status: 'ok' })
    expect(await resolve(REF, { id: 'b' })).toMatchObject({ status: 'no-match' })
  })

  it.each([
    ['another kind of element is there now', '<a id="top"></a>', false],
    ['it was covered before', '<button id="top"></button>', true],
  ])('gives up when %s', async (_name, after, covered) => {
    const { document, stack, get, resolve } = page(
      '<div id="w"><button data-sw-ref="7"></button></div><b id="cover"></b>',
    )
    stack(document, [get(covered ? '#cover' : REF)])
    await resolve(REF, { id: 'a' })
    get('#w').innerHTML = after
    stack(document, [get('#top')])
    expect(await resolve(REF, { id: 'a' })).toMatchObject({ status: 'no-match' })
  })
})

describe('CDP press recorded in the renderer', () => {
  const html =
    '<div id="w"><button id="t"><i id="in"></i></button><label for="c" id="l"></label>' +
    '<input id="c" type="checkbox"><b id="other"></b></div>'
  const arm = async (selector = '#t', at = selector) => {
    const loaded = page(html)
    loaded.stack(loaded.document, [loaded.get(at)])
    await loaded.afterMove(selector, { id: 'a', press: true })
    return loaded
  }

  it.each([
    ['#t', '#t'],
    ['#t', '#in'],
    ['#in', '#t'],
    ['#c', '#l'],
  ])('sees a press meant for %s land on %s', async (selector, on) => {
    const { get, fire, pressSeen } = await arm(selector)
    fire(get(on), 'pointerdown', 'mousedown')
    expect(await pressSeen('a')).toEqual({ pressed: true })
    expect(await pressSeen('a')).toBeNull()
  })

  it('names what got the press instead, whatever gets the release', async () => {
    const { get, fire, pressSeen } = await arm()
    fire(get('#other'), 'pointerdown', 'mousedown')
    fire(get('#t'), 'pointerup', 'mouseup')
    expect(await pressSeen('a')).toEqual({ pressed: 'b#other' })
  })

  it('uses the release when the page hides the press, and says when nothing was seen', async () => {
    const { dom, document, stack, get, fire, afterMove, pressSeen } = page(html)
    for (const type of ['pointerdown', 'mousedown']) {
      dom.window.addEventListener(type, (event) => event.stopImmediatePropagation(), true)
    }
    stack(document, [get('#t')])
    await afterMove('#t', { id: 'a', press: true })
    fire(get('#t'), 'pointerdown', 'mousedown', 'pointerup')
    expect(await pressSeen('a')).toEqual({ pressed: true })

    await afterMove('#t', { id: 'b', press: true })
    fire(get('#t'), 'pointerdown')
    expect((await pressSeen('b'))?.pressed).toBeUndefined()
  })

  // A detached link is its own root node, with the host of its URL in "host".
  it.each(['<button id="t"></button>', '<a id="t" href="https://a.test/"></a>'])(
    'accepts the press on the node that replaced %s',
    async (target) => {
      const { document, stack, get, fire, afterMove, pressSeen } = page(`<p id="w">${target}</p>`)
      stack(document, [get('#t')])
      await afterMove('#t', { id: 'a', press: true })
      get('#w').innerHTML = target.replace('id="t"', 'id="new"')
      fire(get('#new'), 'pointerdown')
      expect(await pressSeen('a')).toEqual({ pressed: true })
    },
  )

  it('keeps a bounded number of actions', async () => {
    const { document, stack, get, fire, afterMove, pressSeen } = page(html)
    stack(document, [get('#t')])
    for (let i = 0; i < 9; i++) await afterMove('#t', { id: `a${i}`, press: true })
    fire(get('#t'), 'pointerdown')
    expect(await pressSeen('a0')).toBeNull()
    expect(await pressSeen('a1')).toEqual({ pressed: true })
  })
})

describe('CDP keyboard interaction', () => {
  it('presses a chord as keyDown/keyUp with the modifier mask', async () => {
    const { transport, keyEvents } = setup()
    const session = await transport.attach({ port: 9222 })

    await session.press('Control+A')

    expect(keyEvents()).toEqual([
      {
        type: 'rawKeyDown',
        modifiers: 2,
        key: 'A',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
      },
      { type: 'keyUp', modifiers: 2, key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65 },
    ])
  })

  it('passes macOS editing commands on darwin so Meta+A selects all', async () => {
    const { transport, keyEvents } = setup({}, 'darwin')
    const session = await transport.attach({ port: 9222 })

    await session.press('Meta+A')
    await session.press('Alt+Backspace')

    expect(keyEvents()).toEqual([
      {
        type: 'rawKeyDown',
        modifiers: 4,
        key: 'A',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        commands: ['selectAll'],
      },
      { type: 'keyUp', modifiers: 4, key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65 },
      {
        type: 'rawKeyDown',
        modifiers: 1,
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
        commands: ['deleteWordBackward'],
      },
      {
        type: 'keyUp',
        modifiers: 1,
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      },
    ])
  })

  it('sends no editing commands off darwin', async () => {
    const { transport, keyEvents } = setup({}, 'win32')
    const session = await transport.attach({ port: 9222 })

    await session.press('Meta+A')

    expect(keyEvents().some((event) => 'commands' in event)).toBe(false)
  })

  it('focuses the selector first when one is given', async () => {
    const { transport, server } = setup()
    const session = await transport.attach({ port: 9222 })

    await session.press('Enter', { selector: '#input' })

    const evals = server.sentTo('page/T1', 'Runtime.evaluate')
    expect(evals.some((f) => String(f.params?.['expression']).includes('el.focus()'))).toBe(true)
  })

  it('types a newline on darwin as text only, with no insertNewline command', async () => {
    const { transport, keyEvents } = setup({}, 'darwin')
    const session = await transport.attach({ port: 9222 })

    await session.typeText('\n')

    const enter = keyEvents().find((event) => event['type'] === 'keyDown')
    expect(enter).toMatchObject({ key: 'Enter', text: '\r' })
    expect(enter).not.toHaveProperty('commands')
  })

  it('types text as per-character keyDown/keyUp pairs', async () => {
    const { transport, keyEvents } = setup()
    const session = await transport.attach({ port: 9222 })

    await session.typeText('hi')

    expect(keyEvents()).toEqual([
      { type: 'keyDown', key: 'h', text: 'h', unmodifiedText: 'h' },
      { type: 'keyUp', key: 'h' },
      { type: 'keyDown', key: 'i', text: 'i', unmodifiedText: 'i' },
      { type: 'keyUp', key: 'i' },
    ])
  })
})

describe('CDP value-setting interaction', () => {
  it('fills via the renderer body and maps failure statuses', async () => {
    const { transport } = setup()
    const session = await transport.attach({ port: 9222 })
    await expect(session.fill('#name', 'Ada')).resolves.toBeUndefined()

    const missing = setup({ status: 'no-match' })
    const missingSession = await missing.transport.attach({ port: 9222 })
    await expect(missingSession.fill('#gone', 'x')).rejects.toMatchObject({
      code: 'SELECTOR_NO_MATCH',
    })
  })

  it('selects options and returns the values actually selected', async () => {
    const { transport } = setup()
    const session = await transport.attach({ port: 9222 })
    await expect(session.selectOption('#fruit', ['pear'])).resolves.toEqual(['pear'])

    const missing = setup({ status: 'option-missing' })
    const missingSession = await missing.transport.attach({ port: 9222 })
    await expect(missingSession.selectOption('#fruit', ['missing'])).rejects.toMatchObject({
      code: 'BAD_ARGUMENT',
    })
  })

  it('returns the post-mutation selection for single-select elements', async () => {
    const dom = new JSDOM(
      '<!doctype html><select id="fruit"><option value="apple">Apple</option><option value="pear">Pear</option></select>',
      { runScripts: 'outside-only' },
    )
    const run = dom.window.eval(`(async (arg) => { ${SELECT_OPTION_BODY} })`) as (arg: {
      selector: string
      values: readonly string[]
    }) => Promise<unknown>

    await expect(run({ selector: '#fruit', values: ['apple', 'pear'] })).resolves.toEqual({
      status: 'ok',
      selected: ['pear'],
    })
  })

  it('setChecked clicks only when the state differs', async () => {
    const { transport, inputEvents } = setup()
    const session = await transport.attach({ port: 9222 })

    // Fixture reports checked: false → checking requires a click…
    await session.setChecked('#agree', true)
    expect(inputEvents().length).toBeGreaterThan(0)

    // …while unchecking an already-unchecked box must NOT click (a click would toggle wrong).
    const fresh = setup()
    const freshSession = await fresh.transport.attach({ port: 9222 })
    await freshSession.setChecked('#agree', false)
    expect(fresh.inputEvents()).toEqual([])
  })

  it('sets file inputs through DOM.setFileInputFiles by nodeId', async () => {
    const { transport, server } = setup()
    server.respond('DOM.getDocument', () => ({ root: { nodeId: 1 } }))
    server.respond('DOM.querySelector', () => ({ nodeId: 42 }))
    const session = await transport.attach({ port: 9222 })

    await session.setInputFiles('#file', ['/abs/a.txt'])

    const setFiles = server.sentTo('page/T1', 'DOM.setFileInputFiles')
    expect(setFiles[0]?.params).toEqual({ files: ['/abs/a.txt'], nodeId: 42 })
  })

  it.each(['open', 'closed'] as const)(
    'sets a %s shadow ref through a released remote object',
    async (mode) => {
      const dom = new JSDOM('<div id="host"></div>', { runScripts: 'outside-only' })
      try {
        const host = dom.window.document.querySelector('#host')
        if (host === null) throw new Error('Missing shadow host fixture')
        const root = host.attachShadow({ mode })
        root.innerHTML = '<input type="file" data-sw-ref="1">'
        if (mode === 'closed') {
          Object.assign(dom.window, { __stagewright_closedShadowRoots: [root] })
        }
        const { transport, server } = setup()
        server.respond('Runtime.evaluate', (params) => {
          const element: unknown = dom.window.eval(String(params?.['expression']))
          expect(element).toBe(root.querySelector('input'))
          expect(params?.['returnByValue']).toBe(false)
          return { result: { objectId: 'shadow-input' } }
        })
        const session = await transport.attach({ port: 9222 })
        await session.setInputFiles('[data-sw-ref="1"]', ['/abs/a.txt'])
        expect(server.sentTo('page/T1', 'DOM.setFileInputFiles')[0]?.params).toEqual({
          files: ['/abs/a.txt'],
          objectId: 'shadow-input',
        })
        expect(server.sentTo('page/T1', 'Runtime.releaseObject')[0]?.params).toEqual({
          objectId: 'shadow-input',
        })
        expect(server.sentTo('page/T1', 'DOM.querySelector')).toHaveLength(0)
      } finally {
        dom.window.close()
      }
    },
  )

  it('does not set files when a ref resolves to null or evaluation fails', async () => {
    for (const result of [
      { result: { value: null } },
      { exceptionDetails: { text: 'evaluation failed' } },
    ]) {
      const { transport, server } = setup()
      server.respond('Runtime.evaluate', () => result)
      const session = await transport.attach({ port: 9222 })
      await expect(
        session.setInputFiles('[data-sw-ref="1"]', ['/abs/a.txt']),
      ).rejects.toMatchObject({
        code: 'exceptionDetails' in result ? 'EVAL_RUNTIME_ERROR' : 'SELECTOR_NO_MATCH',
      })
      expect(server.sentTo('page/T1', 'DOM.setFileInputFiles')).toHaveLength(0)
      expect(server.sentTo('page/T1', 'Runtime.releaseObject')).toHaveLength(0)
    }
  })

  it('releases the ref handle even when setting files fails', async () => {
    const { transport, server } = setup()
    server.respond('Runtime.evaluate', () => ({ result: { objectId: 'shadow-input' } }))
    server.respond('DOM.setFileInputFiles', () => {
      throw new Error('Not a file input')
    })
    server.respond('Runtime.releaseObject', () => {
      throw new Error('Page closed')
    })
    const session = await transport.attach({ port: 9222 })
    await expect(session.setInputFiles('[data-sw-ref="1"]', ['/abs/a.txt'])).rejects.toThrow(
      'Not a file input',
    )
    expect(server.sentTo('page/T1', 'Runtime.releaseObject')[0]?.params).toEqual({
      objectId: 'shadow-input',
    })
  })

  it('maps a zero nodeId from DOM.querySelector to SELECTOR_NO_MATCH', async () => {
    const { transport, server } = setup()
    server.respond('DOM.getDocument', () => ({ root: { nodeId: 1 } }))
    server.respond('DOM.querySelector', () => ({ nodeId: 0 }))
    const session = await transport.attach({ port: 9222 })

    await expect(session.setInputFiles('#gone', ['/abs/a.txt'])).rejects.toMatchObject({
      code: 'SELECTOR_NO_MATCH',
    })
  })
})
