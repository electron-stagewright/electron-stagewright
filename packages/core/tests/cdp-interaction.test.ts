/**
 * Unit tests for the CDP interaction surface — Input.dispatch* synthesis over
 * the fake CDP endpoint. Covers the chord parser, pointer events at the
 * eval-resolved centre, the light actionability checks (and force bypass),
 * value-setting bodies, DOM.setFileInputFiles, drag, and wheel scrolling.
 *
 * The real-renderer behaviour is covered by the gated `cdp-attach-smoke`.
 */

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vite-plus/test'

import { CHECKED_ROLES } from '../src/snapshot/state.js'
import { CDPTransport, type FetchJson } from '../src/transports/cdp.js'
import {
  CHECKED_STATE_BODY,
  parseKeyChord,
  SELECT_OPTION_BODY,
} from '../src/transports/cdp-interaction.js'
import { FakeCdpServer, type Json } from './helpers/fake-cdp.js'

const BROWSER_WS = 'ws://127.0.0.1:9222/devtools/browser/b1'
const PAGE_T1_WS = 'ws://127.0.0.1:9222/devtools/page/T1'

interface CheckOverrides {
  readonly status?: string
  readonly checked?: boolean | 'mixed'
  readonly disabled?: boolean
  readonly isRadio?: boolean
  /** What the state becomes after mouseReleased; undefined toggles booleans, 'ignore' leaves it unchanged. */
  readonly afterClick?: boolean | 'mixed' | 'ignore' | 'replaced' | 'slot-missing'
  /** Delay flipping state until the Nth confirm poll (1-based). */
  readonly flipOnPoll?: number
  /** Throw this error on confirm eval. */
  readonly confirmError?: Error
}

interface PointOverrides {
  readonly status?: string
  readonly visible?: boolean
  readonly disabled?: boolean
  readonly check?: CheckOverrides
}

function parseEvalArg(expr: string): Record<string, unknown> {
  const marker = '\n})('
  const idx = expr.lastIndexOf(marker)
  if (idx === -1 || !expr.endsWith(')')) return {}
  try {
    return JSON.parse(expr.slice(idx + marker.length, -1)) as Record<string, unknown>
  } catch {
    return {}
  }
}

function setup(point: PointOverrides = {}, platform: NodeJS.Platform = 'linux') {
  const server = new FakeCdpServer()
  const fetchJson: FetchJson = async (url) => {
    if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
    if (url.endsWith('/json/list')) {
      return [
        { id: 'T1', type: 'page', title: 'Main', url: 'app://x', webSocketDebuggerUrl: PAGE_T1_WS },
      ]
    }
    throw new Error(`unexpected url ${url}`)
  }
  const checkCfg = point.check
  let currentChecked: boolean | 'mixed' = checkCfg?.checked ?? false
  let clickedCount = 0
  let confirmPolls = 0
  const cleanupTokens: string[] = []
  server.respond('Input.dispatchMouseEvent', (params) => {
    if (params?.['type'] === 'mouseReleased') {
      clickedCount += 1
      if (checkCfg?.flipOnPoll === undefined) {
        if (checkCfg?.afterClick === 'ignore') {
          // Leave unchanged
        } else if (checkCfg?.afterClick === 'replaced' || checkCfg?.afterClick === 'slot-missing') {
          // Handled in confirm eval
        } else if (checkCfg?.afterClick !== undefined) {
          currentChecked = checkCfg.afterClick
        } else if (typeof currentChecked === 'boolean') {
          currentChecked = !currentChecked
        }
      }
    }
    return {}
  })
  // Route Runtime.evaluate by body content: point resolution, focus, fill,
  // select, checked-state, and viewport-centre each return their fixture.
  server.respond('Runtime.evaluate', (params) => {
    const expr = typeof params?.['expression'] === 'string' ? params['expression'] : ''
    if (expr.includes('scrollIntoView({ block')) {
      return {
        result: {
          value: {
            status: point.status ?? 'ok',
            x: 100,
            y: 40,
            visible: point.visible ?? true,
            disabled: point.disabled ?? false,
          },
        },
      }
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
    if (
      expr.includes('stagewright.checkTargets') ||
      expr.includes('checked: el.checked === true')
    ) {
      const arg = parseEvalArg(expr)
      if (arg['cleanup'] === true) {
        if (typeof arg['token'] === 'string') cleanupTokens.push(arg['token'])
        return { result: { value: { status: 'ok' } } }
      }
      if (arg['confirm'] === true) {
        confirmPolls += 1
        if (confirmPolls > 40) throw new Error('INFINITE_POLL_LOOP')
        if (checkCfg?.confirmError !== undefined) throw checkCfg.confirmError
        if (checkCfg?.afterClick === 'slot-missing') {
          return { result: { value: { status: 'slot-missing' } } }
        }
        if (checkCfg?.afterClick === 'replaced') {
          return { result: { value: { status: 'replaced' } } }
        }
        if (checkCfg?.flipOnPoll !== undefined && confirmPolls >= checkCfg.flipOnPoll) {
          if (checkCfg.afterClick !== undefined && checkCfg.afterClick !== 'ignore') {
            currentChecked = checkCfg.afterClick
          } else {
            currentChecked = Boolean(arg['requested'])
          }
        }
        return {
          result: {
            value: {
              status: 'ok',
              checked: currentChecked,
              disabled: checkCfg?.disabled ?? point.disabled ?? false,
              isRadio: checkCfg?.isRadio ?? false,
            },
          },
        }
      }
      return {
        result: {
          value: {
            status: checkCfg?.status ?? 'ok',
            checked: currentChecked,
            disabled: checkCfg?.disabled ?? point.disabled ?? false,
            isRadio: checkCfg?.isRadio ?? false,
          },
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
  return {
    server,
    transport,
    inputEvents,
    keyEvents,
    getClickedCount: () => clickedCount,
    getConfirmPolls: () => confirmPolls,
    cleanupTokens,
  }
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
        result: { value: { status: 'ok', x: 100, y: 40, visible: true, disabled: false } },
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

  it('setChecked handles ARIA states, radios, disabled controls, and confirmation polling', async () => {
    // Already-checked ARIA control: 0 clicks.
    const on = setup({ check: { checked: true } })
    const onSession = await on.transport.attach({ port: 9222 })
    await onSession.setChecked('#sw', true)
    expect(on.getClickedCount()).toBe(0)

    // Radio false -> false is a no-op; true -> false rejects with BAD_ARGUMENT and 0 clicks.
    const radioOff = setup({ check: { checked: false, isRadio: true } })
    const radioOffSession = await radioOff.transport.attach({ port: 9222 })
    await expect(radioOffSession.setChecked('#rad', false)).resolves.toBeUndefined()
    expect(radioOff.getClickedCount()).toBe(0)

    const radioOn = setup({ check: { checked: true, isRadio: true } })
    const radioOnSession = await radioOn.transport.attach({ port: 9222 })
    await expect(radioOnSession.setChecked('#rad', false)).rejects.toMatchObject({
      code: 'BAD_ARGUMENT',
    })
    expect(radioOn.getClickedCount()).toBe(0)

    // Disabled control already in requested state is a no-op (matches Playwright).
    const disSame = setup({ check: { checked: true, disabled: true } })
    const disSameSession = await disSame.transport.attach({ port: 9222 })
    await expect(disSameSession.setChecked('#dis', true)).resolves.toBeUndefined()
    expect(disSame.getClickedCount()).toBe(0)

    // Disabled control needing toggle rejects with ELEMENT_DISABLED (0 clicks).
    const disDiff = setup({ check: { checked: false, disabled: true } })
    const disDiffSession = await disDiff.transport.attach({ port: 9222 })
    await expect(disDiffSession.setChecked('#dis', true)).rejects.toMatchObject({
      code: 'ELEMENT_DISABLED',
    })
    expect(disDiff.getClickedCount()).toBe(0)

    // force: true on a disabled control clicks once, then fails CHECK_NOT_CONFIRMED when unchanged.
    const disForce = setup({ check: { checked: false, disabled: true, afterClick: 'ignore' } })
    const disForceSession = await disForce.transport.attach({ port: 9222 })
    await expect(
      disForceSession.setChecked('#dis', true, { force: true, timeoutMs: 80 }),
    ).rejects.toMatchObject({
      code: 'CHECK_NOT_CONFIRMED',
      details: { selector: '#dis', requested: true, actual: false },
    })
    expect(disForce.getClickedCount()).toBe(1)

    // aria-checked="mixed" clicks once and fails with real actual if not confirmed.
    const mixed = setup({ check: { checked: 'mixed', afterClick: 'ignore' } })
    const mixedSession = await mixed.transport.attach({ port: 9222 })
    await expect(mixedSession.setChecked('#mix', false, { timeoutMs: 80 })).rejects.toMatchObject({
      code: 'CHECK_NOT_CONFIRMED',
      details: { selector: '#mix', requested: false, actual: 'mixed' },
    })
    expect(mixed.getClickedCount()).toBe(1)

    // Late update succeeds within the settle budget.
    const late = setup({ check: { checked: false, flipOnPoll: 2 } })
    const lateSession = await late.transport.attach({ port: 9222 })
    await expect(lateSession.setChecked('#late', true, { timeoutMs: 500 })).resolves.toBeUndefined()
    expect(late.getClickedCount()).toBe(1)
    expect(late.getConfirmPolls()).toBe(2)

    // slot-missing (navigation) fails immediately with actual: null.
    const nav = setup({ check: { checked: false, afterClick: 'slot-missing' } })
    const navSession = await nav.transport.attach({ port: 9222 })
    await expect(navSession.setChecked('#nav', true, { timeoutMs: 500 })).rejects.toMatchObject({
      code: 'CHECK_NOT_CONFIRMED',
      details: { selector: '#nav', requested: true, actual: null },
    })
    expect(nav.getConfirmPolls()).toBe(1)

    // Detached/removed control returns CHECK_NOT_CONFIRMED with actual: null.
    const removed = setup({ check: { checked: false, afterClick: 'replaced' } })
    const removedSession = await removed.transport.attach({ port: 9222 })
    await expect(removedSession.setChecked('#menu', true, { timeoutMs: 80 })).rejects.toMatchObject(
      {
        code: 'CHECK_NOT_CONFIRMED',
        details: { selector: '#menu', requested: true, actual: null },
      },
    )

    // timeoutMs: 0 still executes one confirmation read before failing.
    const zero = setup({ check: { checked: false, afterClick: 'ignore' } })
    const zeroSession = await zero.transport.attach({ port: 9222 })
    await expect(zeroSession.setChecked('#z', true, { timeoutMs: 0 })).rejects.toMatchObject({
      code: 'CHECK_NOT_CONFIRMED',
      details: { selector: '#z', requested: true, actual: false },
    })
    expect(zero.getConfirmPolls()).toBe(1)

    // Confirmation eval failure carries details.cause and actual: null.
    const broken = setup({ check: { checked: false, confirmError: new Error('Target crashed') } })
    const brokenSession = await broken.transport.attach({ port: 9222 })
    await expect(brokenSession.setChecked('#crash', true)).rejects.toMatchObject({
      code: 'CHECK_NOT_CONFIRMED',
      details: { selector: '#crash', requested: true, actual: null, cause: expect.any(String) },
    })

    // Click failure cleans up the prepared slot token.
    const invisible = setup({ visible: false, check: { checked: false } })
    const invisibleSession = await invisible.transport.attach({ port: 9222 })
    await expect(invisibleSession.setChecked('#hid', true)).rejects.toMatchObject({
      code: 'ELEMENT_NOT_VISIBLE',
    })
    expect(invisible.cleanupTokens).toHaveLength(1)

    // Non-finite timeoutMs (NaN / Infinity) falls back to CHECK_SETTLE_MS instead of looping forever.
    const nanTimeout = setup({ check: { checked: false, afterClick: 'ignore' } })
    const nanSession = await nanTimeout.transport.attach({ port: 9222 })
    await expect(
      nanSession.setChecked('#nan', true, { timeoutMs: Number.NaN }),
    ).rejects.toMatchObject({
      code: 'CHECK_NOT_CONFIRMED',
      details: { selector: '#nan', requested: true, actual: false },
    })
    expect(nanTimeout.getConfirmPolls()).toBeLessThanOrEqual(40)

    const infTimeout = setup({ check: { checked: false, flipOnPoll: 2 } })
    const infSession = await infTimeout.transport.attach({ port: 9222 })
    await expect(
      infSession.setChecked('#inf', true, { timeoutMs: Number.POSITIVE_INFINITY }),
    ).resolves.toBeUndefined()
    expect(infTimeout.getConfirmPolls()).toBe(2)
  })

  it('setChecked pins click and confirmation to the initial surface', async () => {
    const server = new FakeCdpServer()
    const PAGE_T2_WS = 'ws://127.0.0.1:9222/devtools/page/T2'
    const fetchJson: FetchJson = async (url) => {
      if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
      if (url.endsWith('/json/list')) {
        return [
          {
            id: 'T1',
            type: 'page',
            title: 'Main',
            url: 'app://x',
            webSocketDebuggerUrl: PAGE_T1_WS,
          },
          {
            id: 'T2',
            type: 'page',
            title: 'Other',
            url: 'app://y',
            webSocketDebuggerUrl: PAGE_T2_WS,
          },
        ]
      }
      throw new Error(`unexpected url ${url}`)
    }
    let flipped = false
    server.respond('Input.dispatchMouseEvent', (params) => {
      if (params?.['type'] === 'mouseReleased') flipped = true
      return {}
    })
    server.respond('Runtime.evaluate', (params) => {
      const expr = typeof params?.['expression'] === 'string' ? params['expression'] : ''
      if (expr.includes('scrollIntoView({ block')) {
        return { result: { value: { status: 'ok', x: 10, y: 10, visible: true, disabled: false } } }
      }
      if (expr.includes('stagewright.checkTargets')) {
        const arg = parseEvalArg(expr)
        if (arg['confirm'] === true) {
          return {
            result: { value: { status: 'ok', checked: flipped, disabled: false, isRadio: false } },
          }
        }
        return {
          result: { value: { status: 'ok', checked: false, disabled: false, isRadio: false } },
        }
      }
      return { result: { value: true } }
    })
    const transport = new CDPTransport({
      wsFactory: server.factory,
      fetchJson,
      killProcess: () => {},
      defaultMethodTimeoutMs: 500,
    })
    const session = await transport.attach({ port: 9222 })
    const surfaces = await session.surfacesList()
    const t2 = surfaces.find((s) => s.title === 'Other')
    if (!t2) throw new Error('Expected T2 surface')

    // Intercept the prepare call: switch active surface to T2 right before click would run.
    let switched = false
    const origRespond = server.respond.bind(server)
    origRespond('Runtime.evaluate', (params) => {
      const expr = typeof params?.['expression'] === 'string' ? params['expression'] : ''
      if (expr.includes('scrollIntoView({ block')) {
        return { result: { value: { status: 'ok', x: 10, y: 10, visible: true, disabled: false } } }
      }
      if (expr.includes('stagewright.checkTargets')) {
        const arg = parseEvalArg(expr)
        if (arg['confirm'] === true) {
          return {
            result: { value: { status: 'ok', checked: flipped, disabled: false, isRadio: false } },
          }
        }
        if (!switched) {
          switched = true
          void session.activateSurface(t2.id)
        }
        return {
          result: { value: { status: 'ok', checked: false, disabled: false, isRadio: false } },
        }
      }
      return { result: { value: true } }
    })

    // Click lands on T1 (pinned), then confirmation checks T1 and sees SURFACE_NOT_ACTIVE -> CHECK_NOT_CONFIRMED.
    await expect(session.setChecked('#cb', true)).rejects.toMatchObject({
      code: 'CHECK_NOT_CONFIRMED',
      details: { selector: '#cb', requested: true, actual: null, cause: 'SURFACE_NOT_ACTIVE' },
    })
    expect(server.sentTo('page/T1', 'Input.dispatchMouseEvent').length).toBeGreaterThan(0)
    expect(server.sentTo('page/T2', 'Input.dispatchMouseEvent')).toHaveLength(0)
  })

  it('CHECKED_STATE_BODY resolves ARIA roles, labels, disabled chains, mixed, and confirmation slots in jsdom', async () => {
    const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' })
    try {
      const doc = dom.window.document
      const run = dom.window.eval(`(async (arg) => { ${CHECKED_STATE_BODY} })`) as (arg: {
        selector: string
        token: string
        confirm?: boolean
        requested?: boolean
        force?: boolean
        final?: boolean
        cleanup?: boolean
      }) => Promise<Record<string, unknown>>

      // 1. All accepted ARIA roles (single source of truth from CHECKED_ROLES + option/treeitem)
      // across true, false, mixed, and omitted.
      const roles = [...CHECKED_ROLES, 'option', 'treeitem'] as const
      for (const role of roles) {
        const isRadio = role === 'radio' || role === 'menuitemradio'
        for (const [attr, expected] of [
          ['true', true],
          ['false', false],
          ['mixed', 'mixed'],
          [null, false],
        ] as const) {
          doc.body.innerHTML = `<div id="el" role="${role}"${attr !== null ? ` aria-checked="${attr}"` : ''}>Item</div>`
          await expect(
            run({ selector: '#el', token: `t-${role}-${String(attr)}`, requested: false }),
          ).resolves.toEqual({
            status: 'ok',
            checked: expected,
            disabled: false,
            isRadio,
          })
        }
      }

      // 2. Native inputs, labels, nested labels inside treeitem/option, and interactive children.
      doc.body.innerHTML = `
        <input id="cb" type="checkbox" checked>
        <input id="rad" type="radio">
        <label id="lbl-cb"><input type="checkbox" checked><span>Agree</span></label>
        <label id="lbl-sw"><button role="switch" aria-checked="true">Dark</button></label>
        <div id="tree" role="treeitem" aria-checked="false">
          <label id="tree-lbl"><input id="tree-cb" type="checkbox" checked><span id="tree-span">Row</span></label>
          <a id="tree-link" href="/x">Link</a>
          <button id="tree-btn" type="button">Delete</button>
        </div>
        <div id="opt" role="option" aria-checked="true">
          <label id="opt-lbl"><input id="opt-cb" type="checkbox"><span id="opt-span">Opt</span></label>
        </div>
        <label id="lbl-link"><a id="inner-link" href="/terms"><span>Terms</span></a><input type="checkbox"></label>
        <div id="sw-wrap" role="switch" aria-checked="true"><span id="sw-child">On</span></div>
        <div id="fallback-sw" role="custom-switch switch" aria-checked="true">Fallback Switch</div>
        <div id="role-btn-cb" role="button checkbox" aria-checked="false">Button Wins</div>
        <div id="tree-fb" role="treeitem" aria-checked="false">
          <div id="tree-fb-btn" role="custom-action button">Delete</div>
        </div>
        <div id="aria-cb-unassoc" role="checkbox" aria-checked="false">
          <label id="unassoc-lbl"><span id="unassoc-span">Accept</span></label>
        </div>
        <button id="aria-sw-unassoc" type="button" role="switch" aria-checked="true">
          <label id="sw-unassoc-lbl">Dark mode</label>
        </button>
        <div id="tree-assoc-txt" role="treeitem" aria-checked="false">
          <label id="assoc-txt-lbl"><input type="text"><span>Name</span></label>
        </div>
        <button id="plain-btn" type="button">Go</button>
        <button id="pressed-btn" type="button" aria-pressed="true">Bold</button>
        <input id="txt" type="text">
      `
      await expect(run({ selector: '#cb', token: 'n1', requested: true })).resolves.toEqual({
        status: 'ok',
        checked: true,
        disabled: false,
        isRadio: false,
      })
      await expect(run({ selector: '#rad', token: 'n2', requested: false })).resolves.toEqual({
        status: 'ok',
        checked: false,
        disabled: false,
        isRadio: true,
      })
      await expect(run({ selector: '#lbl-cb', token: 'n3', requested: true })).resolves.toEqual({
        status: 'ok',
        checked: true,
        disabled: false,
        isRadio: false,
      })
      await expect(run({ selector: '#lbl-sw', token: 'n4', requested: true })).resolves.toEqual({
        status: 'ok',
        checked: true,
        disabled: false,
        isRadio: false,
      })
      await expect(run({ selector: '#tree-lbl', token: 'n5', requested: true })).resolves.toEqual({
        status: 'ok',
        checked: true,
        disabled: false,
        isRadio: false,
      })
      await expect(run({ selector: '#tree-span', token: 'n6', requested: true })).resolves.toEqual({
        status: 'ok',
        checked: true,
        disabled: false,
        isRadio: false,
      })
      await expect(run({ selector: '#opt-span', token: 'n7', requested: false })).resolves.toEqual({
        status: 'ok',
        checked: false,
        disabled: false,
        isRadio: false,
      })
      await expect(run({ selector: '#sw-child', token: 'n8', requested: true })).resolves.toEqual({
        status: 'ok',
        checked: true,
        disabled: false,
        isRadio: false,
      })
      await expect(
        run({ selector: '#fallback-sw', token: 'n9', requested: true }),
      ).resolves.toEqual({
        status: 'ok',
        checked: true,
        disabled: false,
        isRadio: false,
      })
      await expect(
        run({ selector: '#unassoc-span', token: 'n10', requested: false }),
      ).resolves.toEqual({
        status: 'ok',
        checked: false,
        disabled: false,
        isRadio: false,
      })
      await expect(
        run({ selector: '#unassoc-lbl', token: 'n11', requested: false }),
      ).resolves.toEqual({
        status: 'ok',
        checked: false,
        disabled: false,
        isRadio: false,
      })
      await expect(
        run({ selector: '#sw-unassoc-lbl', token: 'n12', requested: true }),
      ).resolves.toEqual({
        status: 'ok',
        checked: true,
        disabled: false,
        isRadio: false,
      })
      for (const bad of [
        '#tree-link',
        '#tree-btn',
        '#tree-fb-btn',
        '#role-btn-cb',
        '#assoc-txt-lbl',
        '#inner-link',
        '#inner-link span',
        '#plain-btn',
        '#pressed-btn',
        '#txt',
      ]) {
        await expect(run({ selector: bad, token: 'bad', requested: true }), bad).resolves.toEqual({
          status: 'not-checkable',
        })
      }

      // 3. Disabled states: <fieldset disabled>, aria-disabled on self, composed shadow ancestor, and <label>.
      doc.body.innerHTML = `
        <fieldset disabled><input id="fs-cb" type="checkbox"></fieldset>
        <div id="ad-self" role="switch" aria-checked="false" aria-disabled="true"></div>
        <div aria-disabled="true"><div id="sh-host"></div></div>
        <label id="ad-lbl" for="ad-for" aria-disabled="true">Off</label><input id="ad-for" type="checkbox">
      `
      const host = doc.querySelector('#sh-host')
      if (!host) throw new Error('missing shadow host')
      const shadow = host.attachShadow({ mode: 'open' })
      shadow.innerHTML = '<div data-sw-ref="77" role="checkbox" aria-checked="false"></div>'
      await expect(
        run({ selector: '#fs-cb', token: 'd1', requested: true }),
      ).resolves.toMatchObject({ status: 'ok', disabled: true })
      await expect(
        run({ selector: '#ad-self', token: 'd2', requested: true }),
      ).resolves.toMatchObject({ status: 'ok', disabled: true })
      await expect(
        run({ selector: '[data-sw-ref="77"]', token: 'd3', requested: true }),
      ).resolves.toMatchObject({ status: 'ok', disabled: true })
      await expect(
        run({ selector: '#ad-lbl', token: 'd4', requested: true }),
      ).resolves.toMatchObject({ status: 'ok', disabled: true })

      // 4. Slot lifecycle: no-op/rejected prepare stores no entry; interleaved UUIDs; re-render; slot-missing; cap eviction.
      const targetsKey = Symbol.for('stagewright.checkTargets')
      const getMap = () =>
        (dom.window as unknown as Record<symbol, Map<string, unknown>>)[targetsKey]
      delete (dom.window as unknown as Record<symbol, unknown>)[targetsKey]

      doc.body.innerHTML = `
        <div id="s1" role="switch" aria-checked="false"></div>
        <div id="s2" role="switch" aria-checked="true"></div>
      `
      // Already in requested state -> no slot stored.
      await run({ selector: '#s1', token: 'noop', requested: false })
      expect(getMap()?.has('noop') ?? false).toBe(false)

      // Interleaved tokens do not collide.
      await run({ selector: '#s1', token: 'tok-a', requested: true })
      await run({ selector: '#s2', token: 'tok-b', requested: false })
      expect(getMap()?.has('tok-a')).toBe(true)
      expect(getMap()?.has('tok-b')).toBe(true)
      doc.querySelector('#s1')?.setAttribute('aria-checked', 'true')
      await expect(
        run({ selector: '#s1', token: 'tok-a', confirm: true, requested: true }),
      ).resolves.toMatchObject({ status: 'ok', checked: true })
      expect(getMap()?.has('tok-a')).toBe(false)
      expect(getMap()?.has('tok-b')).toBe(true)
      // Final mismatch deletes slot.
      await expect(
        run({ selector: '#s2', token: 'tok-b', confirm: true, requested: false, final: true }),
      ).resolves.toMatchObject({ status: 'ok', checked: true })
      expect(getMap()?.has('tok-b')).toBe(false)

      // Detached + re-rendered to requested state confirms; detached + wrong state returns replaced.
      await run({ selector: '#s1', token: 'tok-rr', requested: false })
      doc.body.innerHTML = '<div id="s1" role="switch" aria-checked="false"></div>'
      await expect(
        run({ selector: '#s1', token: 'tok-rr', confirm: true, requested: false }),
      ).resolves.toMatchObject({ status: 'ok', checked: false })
      expect(getMap()?.has('tok-rr')).toBe(false)

      await run({ selector: '#s1', token: 'tok-rep', requested: true })
      doc.body.innerHTML = '<div id="s1" role="switch" aria-checked="false"></div>'
      await expect(
        run({ selector: '#s1', token: 'tok-rep', confirm: true, requested: true, final: true }),
      ).resolves.toEqual({ status: 'replaced' })
      expect(getMap()?.has('tok-rep')).toBe(false)

      // Missing slot (navigation) returns slot-missing without re-querying.
      await expect(
        run({ selector: '#s1', token: 'never-stored', confirm: true, requested: false }),
      ).resolves.toEqual({ status: 'slot-missing' })

      // Cap eviction keeps map bounded at 32 entries.
      for (let i = 0; i < 40; i++) {
        await run({ selector: '#s1', token: `cap-${i}`, requested: true })
      }
      expect(getMap()?.size).toBeLessThanOrEqual(32)
      expect(getMap()?.has('cap-0')).toBe(false)
      expect(getMap()?.has('cap-39')).toBe(true)
    } finally {
      dom.window.close()
    }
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
