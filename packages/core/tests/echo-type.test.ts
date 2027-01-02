/**
 * Unit tests for the shared echo-verified typing engine (`echo-type.ts`) and its
 * tool-layer wiring in `electron_keyboard_type` and `electron_type_into_editor`.
 */

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vite-plus/test'

import { type ErrorResponse, type SuccessResponse } from '../src/errors/envelope.js'
import { StagewrightError } from '../src/errors/registry.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { typeIntoEditorTool } from '../src/tools/interaction/index.js'
import { makeKeyboardTypeTool } from '../src/tools/interaction/keyboard.js'
import {
  ECHO_CHUNK_SIZE,
  ECHO_READ_TARGET_BODY,
  type EchoMatchOptions,
  type EchoReadResult,
  MAX_ECHO_TAIL_CHARS,
  matchEchoChunk,
  runEchoVerifiedType,
} from '../src/transports/echo-type.js'
import type { TransportCapabilities } from '../src/transports/types.js'
import { FakeSession, FakeTransport, type FakeEvaluate } from './helpers/fake-transport.js'

const BASE_OPTS: EchoMatchOptions = {
  source: 'value',
  singleLine: false,
  selectedLength: 0,
  allowIdempotentReplace: false,
  allowAutoPair: true,
  pendingClosers: '',
}

function readable(value: string, overrides: Partial<EchoReadResult> = {}): EchoReadResult {
  return {
    readable: true,
    masked: false,
    sameTarget: true,
    singleLine: false,
    source: 'value',
    value,
    selectedLength: 0,
    ...overrides,
  }
}

async function runEchoBodyInJsdom(
  dom: JSDOM,
  arg: Record<string, unknown>,
): Promise<EchoReadResult | null> {
  const fn = dom.window.eval(`(async (arg) => { ${ECHO_READ_TARGET_BODY} })`) as (
    a: Record<string, unknown>,
  ) => Promise<EchoReadResult | null>
  return fn(arg)
}

describe('matchEchoChunk', () => {
  it('matches exact insertions and catches repeated-character drops accurately', () => {
    expect(matchEchoChunk('hel', 'hello', 'lo', BASE_OPTS)).toMatchObject({
      matched: true,
      matchedPrefixLength: 2,
      retryTail: null,
    })

    // Middle character dropped in repeated-char context: prev="hel", expected="lo", curr="helo"
    expect(matchEchoChunk('hel', 'helo', 'lo', BASE_OPTS)).toMatchObject({
      matched: false,
      retryTail: null,
      inserted: 'o',
    })

    // Tail drop with repeated characters: prev="aaa", expected="aa", curr="aaaa"
    expect(matchEchoChunk('aaa', 'aaaa', 'aa', BASE_OPTS)).toMatchObject({
      matched: false,
      matchedPrefixLength: 1,
      retryTail: 'a',
      inserted: 'a',
    })
  })

  it('never retries a tail that already sits immediately after the insertion point', () => {
    // Caret inside "hello" at index 2 (he|llo); typing "lo" drops 'o' -> "helllo".
    // afterInsert starts with "o", so retrying "o" would duplicate.
    const res = matchEchoChunk('hello', 'helllo', 'lo', BASE_OPTS)
    expect(res.matched).toBe(false)
    expect(res.retryTail).toBeNull()
  })

  it('matches whole-buffer replacement extending existing text before pure-insertion checks', () => {
    const res = matchEchoChunk('const x = 1', 'const x = 12', 'const x = 12', {
      ...BASE_OPTS,
      allowIdempotentReplace: true,
    })
    expect(res).toMatchObject({ matched: true, matchedPrefixLength: 12, retryTail: null })
  })

  it('handles focus-selects-all when initial selectedLength is null', () => {
    const res = matchEchoChunk('old value', 'new', 'new', {
      ...BASE_OPTS,
      selectedLength: null,
    })
    expect(res).toMatchObject({ matched: true, matchedPrefixLength: 3, retryTail: null })
  })

  it('rejects deletions without retrying when selectedLength is 0', () => {
    const res = matchEchoChunk('abcdef', 'abcxy', 'xy', {
      ...BASE_OPTS,
      selectedLength: 0,
    })
    expect(res).toMatchObject({ matched: false, retryTail: null, deletedCount: 3 })
  })

  it('tracks auto-paired closers across a 32-char chunk boundary (trailing, leading, and mid-chunk overtype)', () => {
    const prefix = 'a'.repeat(25) + 'foo("a' // 31 chars -> auto-pair adds `")`
    const chunk0 = matchEchoChunk('', `${prefix}")`, prefix, BASE_OPTS)
    expect(chunk0).toMatchObject({ matched: true, nextPendingClosers: '")' })

    // Trailing overtype: `b")`
    const trailing = matchEchoChunk(`${prefix}")`, `${prefix}b")`, 'b")', {
      ...BASE_OPTS,
      pendingClosers: chunk0.nextPendingClosers,
    })
    expect(trailing).toMatchObject({ matched: true, nextPendingClosers: '' })

    // Leading overtype: `") + 1`
    const leading = matchEchoChunk(`${prefix}")`, `${prefix}") + 1`, '") + 1', {
      ...BASE_OPTS,
      pendingClosers: chunk0.nextPendingClosers,
    })
    expect(leading).toMatchObject({ matched: true, nextPendingClosers: '' })

    // Mid-chunk overtype: `b") + 1`
    const mid = matchEchoChunk(`${prefix}")`, `${prefix}b") + 1`, 'b") + 1', {
      ...BASE_OPTS,
      pendingClosers: chunk0.nextPendingClosers,
    })
    expect(mid).toMatchObject({ matched: true, nextPendingClosers: '' })
  })

  it('strips newlines for single-line inputs', () => {
    expect(matchEchoChunk('hi', 'hiab', 'a\nb', { ...BASE_OPTS, singleLine: true })).toMatchObject({
      matched: true,
    })
    expect(matchEchoChunk('hi', 'hi', '\n', { ...BASE_OPTS, singleLine: true })).toMatchObject({
      matched: true,
    })
  })

  it('preserves ordinary spaces in single-line textContent chunks (e.g. position 33) and normalizes whitespace for multi-line textContent', () => {
    // Single-line textContent chunk starting with space (e.g. chunk 1 at pos 33): space MUST be verified.
    expect(
      matchEchoChunk('x'.repeat(32), 'x'.repeat(32) + 'world', ' world', {
        ...BASE_OPTS,
        source: 'textContent',
      }),
    ).toMatchObject({ matched: false })
    expect(
      matchEchoChunk('x'.repeat(32), 'x'.repeat(32) + ' world', ' world', {
        ...BASE_OPTS,
        source: 'textContent',
      }),
    ).toMatchObject({ matched: true })

    // Multi-line textContent: per-line divs concatenate without newlines and add auto-indent after `{`.
    expect(
      matchEchoChunk('', 'function f() {  return 1;}', 'function f() {\nreturn 1;\n}', {
        ...BASE_OPTS,
        source: 'textContent',
      }),
    ).toMatchObject({ matched: true })
  })

  it('allows auto-pair on initial match but disables it on retries', () => {
    expect(matchEchoChunk('', '(', '(', { ...BASE_OPTS, allowAutoPair: true })).toMatchObject({
      matched: true,
    })
    expect(matchEchoChunk('', '()', '(', { ...BASE_OPTS, allowAutoPair: true })).toMatchObject({
      matched: true,
      nextPendingClosers: ')',
    })
    expect(matchEchoChunk('', '()', '(', { ...BASE_OPTS, allowAutoPair: false })).toMatchObject({
      matched: false,
      retryTail: null,
    })
  })

  it('stays linear-time on 64K strings even with adversarial pendingClosers', () => {
    const big = 'a'.repeat(65_536)
    const start = performance.now()
    const res = matchEchoChunk(big, `${big}hello world`, 'hello world', BASE_OPTS)
    const elapsed = performance.now() - start
    expect(res.matched).toBe(true)
    expect(elapsed).toBeLessThan(100)

    const startAdv = performance.now()
    const adv = matchEchoChunk(big, `${big}b`, `${big}c`, {
      ...BASE_OPTS,
      pendingClosers: big,
    })
    const elapsedAdv = performance.now() - startAdv
    expect(adv.matched).toBe(false)
    expect(elapsedAdv).toBeLessThan(100)
  })

  it('rejects unchanged buffers on allowIdempotentReplace when suffix is not a valid match', () => {
    const unchanged = matchEchoChunk('hello world EXTRA', 'hello world EXTRA', 'hello', {
      ...BASE_OPTS,
      allowIdempotentReplace: true,
      allowAutoPair: true,
    })
    expect(unchanged.matched).toBe(false)
    expect(unchanged.nextPendingClosers).toBe('')

    // Valid auto-pair on replace still matches when buffer actually changed and suffix is closers
    const autoPaired = matchEchoChunk('old', 'foo("a")', 'foo("a', {
      ...BASE_OPTS,
      allowIdempotentReplace: true,
      allowAutoPair: true,
    })
    expect(autoPaired).toMatchObject({ matched: true, nextPendingClosers: '")' })
  })

  it('preserves UTF-16 surrogate pairs on shared high surrogates and avoids selection-collapse closer corruption', () => {
    // Shared high surrogate 0xD83D between 😀 (U+1F600) and 😁 (U+1F601):
    // must NOT split into lone surrogates; must detect clean tail 'x' for retry.
    const emoji = matchEchoChunk('😀', '😁😀', '😁x', BASE_OPTS)
    expect(emoji).toMatchObject({
      matched: false,
      matchedPrefixLength: 2,
      retryTail: 'x',
      inserted: '😁',
      deletedCount: 0,
    })

    // Selection collapse: prev="aaaaa", selectedLength=5, curr="aaaaaa", exp="a"
    // must NOT record "aaaaa" as nextPendingClosers.
    const collapsed = matchEchoChunk('aaaaa', 'aaaaaa', 'a', {
      ...BASE_OPTS,
      selectedLength: 5,
      allowAutoPair: true,
    })
    expect(collapsed).toMatchObject({ matched: true, nextPendingClosers: '' })

    // A subsequent dropped "a" chunk must therefore fail rather than falsely match.
    const dropped = matchEchoChunk('aaaaaa', 'aaaaaa', 'a', {
      ...BASE_OPTS,
      pendingClosers: collapsed.nextPendingClosers,
    })
    expect(dropped.matched).toBe(false)
  })
})

describe('runEchoVerifiedType', () => {
  it('waits out a delayed repaint during mismatch polling without issuing a duplicate retry', async () => {
    const emitted: string[] = []
    let reads = 0
    const outcome = await runEchoVerifiedType({
      text: 'hello',
      settleMs: 0,
      pollMs: 1,
      pollTimeoutMs: 20,
      pollHardCapMs: 50,
      readTarget: async (_settleMs, pin) => {
        if (pin) return readable('')
        reads += 1
        // Delayed repaint lands on the 3rd read.
        return readable(reads >= 3 ? 'hello' : '')
      },
      emitChunk: async (chunk) => {
        emitted.push(chunk)
      },
      isClockHeld: async () => false,
    })

    expect(outcome).toBeUndefined()
    expect(emitted).toEqual(['hello'])
  })

  it('caps continuously mutating fields at pollHardCapMs and returns effectVerified: false without retrying', async () => {
    let tick = 0
    const emitted: string[] = []
    const outcome = await runEchoVerifiedType({
      text: 'hello',
      settleMs: 0,
      pollMs: 10,
      pollTimeoutMs: 30,
      pollHardCapMs: 50,
      readTarget: async (_settleMs, pin) => {
        if (pin) return readable('init')
        tick += 1
        return readable(`mutating-${tick}`)
      },
      emitChunk: async (chunk) => {
        emitted.push(chunk)
      },
      isClockHeld: async () => false,
    })

    expect(outcome).toEqual({ effectVerified: false })
    expect(emitted).toEqual(['hello'])
  })

  it('treats submit-and-clear (trailing newline, mid-chunk newline, and overtyped closer) as unverified instead of TEXT_DROPPED', async () => {
    // 1. Trailing newline submit-and-clear from non-empty field
    const cleared = await runEchoVerifiedType({
      text: 'hi\n',
      settleMs: 0,
      pollMs: 10,
      pollTimeoutMs: 20,
      pollHardCapMs: 50,
      readTarget: async (_s, pin) => readable(pin ? 'draft' : ''),
      emitChunk: async () => {},
      isClockHeld: async () => false,
    })
    expect(cleared).toEqual({ effectVerified: false })

    // 2. Mid-chunk submit-and-clear: "hello\nwor" leaves "wor"
    const midCleared = await runEchoVerifiedType({
      text: 'hello\nwor',
      settleMs: 0,
      pollMs: 10,
      pollTimeoutMs: 20,
      pollHardCapMs: 50,
      readTarget: async (_s, pin) => readable(pin ? '' : 'wor'),
      emitChunk: async () => {},
      isClockHeld: async () => false,
    })
    expect(midCleared).toEqual({ effectVerified: false })

    // 3. Overtype closer `)` leaving value unchanged
    const overtype = await runEchoVerifiedType({
      text: ')',
      settleMs: 0,
      pollMs: 10,
      pollTimeoutMs: 20,
      pollHardCapMs: 50,
      readTarget: async () => readable('foo()'),
      emitChunk: async () => {},
      isClockHeld: async () => false,
    })
    expect(overtype).toEqual({ effectVerified: false })
  })

  it('pins a late-mounted targeted selector on the first non-null read', async () => {
    const pinFlags: boolean[] = []
    let value = ''
    let mounted = false
    let cleanedUp = false
    const text = 'a'.repeat(ECHO_CHUNK_SIZE) + 'bc'
    const outcome = await runEchoVerifiedType({
      text,
      selector: '#late',
      settleMs: 0,
      readTarget: async (_s, pin) => {
        pinFlags.push(pin)
        if (!mounted) return null
        return readable(value)
      },
      cleanupTarget: async () => {
        cleanedUp = true
      },
      emitChunk: async (chunk) => {
        mounted = true
        value += chunk
      },
      isClockHeld: async () => false,
    })

    expect(outcome).toBeUndefined()
    // Initial read tried to pin (returned null), chunk 0 read pinned on first non-null, chunk 1 did not re-pin.
    expect(pinFlags).toEqual([true, true, false])
    expect(cleanedUp).toBe(true)
  })

  it('falls back cleanly on target drift (OTP auto-advance), navigation, or masked flip during retry', async () => {
    // Target drift (sameTarget: false) after chunk 0: emits remaining chunks once and returns effectVerified: false.
    const driftEmitted: string[] = []
    const text = '1'.repeat(ECHO_CHUNK_SIZE) + '234'
    const drift = await runEchoVerifiedType({
      text,
      settleMs: 0,
      readTarget: async (_s, pin) =>
        pin ? readable('') : readable('1'.repeat(ECHO_CHUNK_SIZE), { sameTarget: false }),
      emitChunk: async (chunk) => {
        driftEmitted.push(chunk)
      },
      isClockHeld: async () => false,
    })
    expect(drift).toEqual({ effectVerified: false })
    expect(driftEmitted).toEqual(['1'.repeat(ECHO_CHUNK_SIZE), '234'])

    // Navigation (readTarget returns null after chunk 0).
    const navEmitted: string[] = []
    const nav = await runEchoVerifiedType({
      text: 'hello',
      settleMs: 0,
      readTarget: async (_s, pin) => (pin ? readable('') : null),
      emitChunk: async (chunk) => {
        navEmitted.push(chunk)
      },
      isClockHeld: async () => false,
    })
    expect(nav).toEqual({ effectVerified: false })
    expect(navEmitted).toEqual(['hello'])

    // Masked flip during retry: never reads or leaks text in TEXT_DROPPED.
    let emits = 0
    const maskedDuringRetry = await runEchoVerifiedType({
      text: 'secret',
      settleMs: 0,
      pollMs: 10,
      pollTimeoutMs: 20,
      pollHardCapMs: 50,
      readTarget: async (_s, pin) => {
        if (pin) return readable('')
        if (emits === 1) return readable('sec')
        return {
          readable: false,
          masked: true,
          sameTarget: true,
          singleLine: true,
          source: null,
          value: null,
          selectedLength: null,
        }
      },
      emitChunk: async () => {
        emits += 1
      },
      isClockHeld: async () => false,
    })
    expect(maskedDuringRetry).toEqual({ effectVerified: false })
  })

  it('falls back on unreadable/null initial reads, virtualized viewport scroll, and held clock', async () => {
    // Null initial read without selector -> emits once, returns effectVerified: false
    const nullEmitted: string[] = []
    expect(
      await runEchoVerifiedType({
        text: 'hello',
        settleMs: 0,
        readTarget: async () => null,
        emitChunk: async (c) => {
          nullEmitted.push(c)
        },
        isClockHeld: async () => false,
      }),
    ).toEqual({ effectVerified: false })
    expect(nullEmitted).toEqual(['hello'])

    // Virtualized textContent / editContext scroll (deletedCount > 0 on chunk 0 without replace)
    for (const source of ['textContent', 'editContext'] as const) {
      expect(
        await runEchoVerifiedType({
          text: 'new line',
          settleMs: 0,
          pollMs: 10,
          pollTimeoutMs: 20,
          pollHardCapMs: 50,
          readTarget: async (_s, pin) =>
            readable(pin ? 'line1\nline2\nline3' : 'line2\nline3\nnew line', { source }),
          emitChunk: async () => {},
          isClockHeld: async () => false,
        }),
      ).toEqual({ effectVerified: false })
    }

    // Held clock: emits remaining chunks once and never retries
    const clockEmitted: string[] = []
    expect(
      await runEchoVerifiedType({
        text: 'hello',
        settleMs: 0,
        pollMs: 10,
        pollTimeoutMs: 20,
        pollHardCapMs: 50,
        readTarget: async () => readable(''),
        emitChunk: async (c) => {
          clockEmitted.push(c)
        },
        isClockHeld: async () => true,
      }),
    ).toEqual({ effectVerified: false })
    expect(clockEmitted).toEqual(['hello'])
  })

  it('retries a clean dropped tail once and throws bounded TEXT_DROPPED when retry still fails', async () => {
    // Retry succeeds
    const okEmitted: string[] = []
    let value = ''
    let first = true
    const ok = await runEchoVerifiedType({
      text: 'hello',
      settleMs: 0,
      pollMs: 10,
      pollTimeoutMs: 20,
      pollHardCapMs: 50,
      readTarget: async () => readable(value),
      emitChunk: async (chunk) => {
        okEmitted.push(chunk)
        if (first) {
          first = false
          value += 'he'
        } else {
          value += chunk
        }
      },
      isClockHeld: async () => false,
    })
    expect(ok).toBeUndefined()
    expect(okEmitted).toEqual(['hello', 'llo'])

    // Persistent drop after retry throws TEXT_DROPPED with bounded tails and no pre-existing text
    const preExisting = 'PRE_EXISTING_SECRET_CONTEXT_'
    let current = preExisting
    let attempt = 0
    await expect(
      runEchoVerifiedType({
        text: 'hello',
        selector: '#box',
        settleMs: 0,
        pollMs: 10,
        pollTimeoutMs: 20,
        pollHardCapMs: 50,
        readTarget: async () => readable(current),
        emitChunk: async () => {
          attempt += 1
          if (attempt === 1) current += 'he'
          else current += 'l'
        },
        isClockHeld: async () => false,
      }),
    ).rejects.toMatchObject({
      code: 'TEXT_DROPPED',
      details: {
        selector: '#box',
        expected_length: 5,
        verified_length: 3,
        expected_tail: 'llo',
        observed_tail: 'l',
        retried: true,
      },
    })
    // Message never leaks raw typed text or pre-existing field value
    try {
      await runEchoVerifiedType({
        text: 'x'.repeat(MAX_ECHO_TAIL_CHARS + 20),
        settleMs: 0,
        pollMs: 10,
        pollTimeoutMs: 20,
        pollHardCapMs: 50,
        readTarget: async () => readable(preExisting),
        emitChunk: async () => {},
        isClockHeld: async () => false,
      })
      expect.unreachable('expected TEXT_DROPPED')
    } catch (err) {
      expect(err).toBeInstanceOf(StagewrightError)
      const swErr = err as StagewrightError
      expect(swErr.message).not.toContain('xxxx')
      expect(swErr.message).not.toContain(preExisting)
      expect(String(swErr.details?.['expected_tail']).length).toBeLessThanOrEqual(
        MAX_ECHO_TAIL_CHARS,
      )
      expect(String(swErr.details?.['observed_tail'])).toBe('')
    }
  })

  it('honors AbortSignal cancellation between chunks, polls, and after isClockHeld', async () => {
    const controller = new AbortController()
    const emitted: string[] = []
    await expect(
      runEchoVerifiedType({
        text: 'a'.repeat(ECHO_CHUNK_SIZE) + 'b',
        settleMs: 0,
        signal: controller.signal,
        readTarget: async (_s, pin) => readable(pin ? '' : 'a'.repeat(ECHO_CHUNK_SIZE)),
        emitChunk: async (chunk) => {
          emitted.push(chunk)
          controller.abort(new Error('cancelled'))
        },
        isClockHeld: async () => false,
      }),
    ).rejects.toThrow('cancelled')
    expect(emitted).toHaveLength(1)

    // Aborting during isClockHeld() on the final chunk must reject instead of returning effectVerified: false.
    const clockAbort = new AbortController()
    await expect(
      runEchoVerifiedType({
        text: 'hello',
        settleMs: 0,
        pollMs: 10,
        pollTimeoutMs: 20,
        pollHardCapMs: 50,
        signal: clockAbort.signal,
        readTarget: async () => readable(''),
        emitChunk: async () => {},
        isClockHeld: async () => {
          clockAbort.abort(new Error('aborted during clock probe'))
          return true
        },
      }),
    ).rejects.toThrow('aborted during clock probe')
  })

  it('never leaks pre-existing field content in observed_tail when late-mounted prev is null', async () => {
    let firstRead = true
    try {
      await runEchoVerifiedType({
        text: 'hello',
        selector: '#late',
        settleMs: 0,
        pollMs: 10,
        pollTimeoutMs: 20,
        pollHardCapMs: 50,
        readTarget: async () => {
          if (firstRead) {
            firstRead = false
            return null
          }
          return readable('PREEXISTING_SECRET_KEY_99999')
        },
        emitChunk: async () => {},
        isClockHeld: async () => false,
      })
      expect.unreachable('expected TEXT_DROPPED')
    } catch (err) {
      expect(err).toBeInstanceOf(StagewrightError)
      const swErr = err as StagewrightError
      expect(swErr.code).toBe('TEXT_DROPPED')
      expect(JSON.stringify(swErr.details)).not.toContain('PREEXISTING_SECRET')
      expect(swErr.details?.['observed_tail']).toBe('')
    }
  })
})

describe('ECHO_READ_TARGET_BODY (real JSDOM)', () => {
  it('reads input, textarea, contenteditable, shadow roots, EditContext, and respects masked/unreadable guards', async () => {
    const dom = new JSDOM(
      `<!doctype html><body>
        <input id="plain" type="text" value="hello" />
        <input id="pw" type="password" value="top-secret" />
        <input id="otp" type="text" autocomplete="section-login one-time-code" value="123456" />
        <input id="cc" type="text" autocomplete="cc-number" value="4111" />
        <input id="cc-exp" type="text" autocomplete="section-pay cc-exp" value="12/29" />
        <sl-input id="custom-pw" type="password"></sl-input>
        <input id="css-masked" type="text" value="masked-val" style="-webkit-text-security: disc" />
        <textarea id="ta">line1\nline2</textarea>
        <div id="ce" contenteditable="true">rich</div>
        <div id="ec-host" tabindex="0"></div>
        <div id="shadow-host"></div>
        <canvas id="cvs">fallback</canvas>
        <button id="btn">Click</button>
      </body>`,
      { runScripts: 'outside-only' },
    )
    try {
      const doc = dom.window.document

      // Unfocused input reports selectedLength: null
      const plainUnfocused = await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: '#plain',
        settleMs: 0,
        token: 't1',
        pinInitial: true,
      })
      expect(plainUnfocused).toEqual({
        readable: true,
        masked: false,
        sameTarget: true,
        singleLine: true,
        source: 'value',
        value: 'hello',
        selectedLength: null,
      })

      // Focused input reports exact selection length and maintains sameTarget for matching token
      const plain = doc.querySelector('#plain') as HTMLInputElement
      plain.focus()
      plain.setSelectionRange(1, 4)
      const plainFocused = await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: '#plain',
        settleMs: 0,
        token: 't1',
        pinInitial: false,
      })
      expect(plainFocused).toMatchObject({
        readable: true,
        sameTarget: true,
        selectedLength: 3,
      })

      // Cleanup clears pinned target so subsequent non-pinning read sees sameTarget: false
      await runEchoBodyInJsdom(dom, { mode: 'echo-cleanup', token: 't1' })
      const afterCleanup = await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: '#plain',
        settleMs: 0,
        token: 't1',
        pinInitial: false,
      })
      expect(afterCleanup?.sameTarget).toBe(false)

      // Masked / sensitive fields NEVER return their values (including custom elements and cc-* tokens)
      const customPw = doc.querySelector('#custom-pw') as HTMLElement & { value?: string }
      customPw.value = 'SuperSecret123!'
      for (const sel of ['#pw', '#otp', '#cc', '#cc-exp', '#custom-pw', '#css-masked']) {
        const res = await runEchoBodyInJsdom(dom, {
          mode: 'echo',
          selector: sel,
          settleMs: 0,
          token: `mask-${sel}`,
          pinInitial: true,
        })
        expect(res, sel).toMatchObject({
          readable: false,
          masked: true,
          sameTarget: true,
          source: null,
          value: null,
          selectedLength: null,
        })
      }

      // Shadow focus exceeding MAX_SHADOW_DEPTH fails closed (returns null instead of outer host)
      let hostParent: Document | ShadowRoot | HTMLElement = doc.body
      for (let d = 0; d < 12; d++) {
        const h = doc.createElement('div') as HTMLElement & { value?: string }
        h.value = `host-${d}`
        hostParent.appendChild(h)
        const sr = h.attachShadow({ mode: 'open' })
        hostParent = sr
      }
      const deepInput = doc.createElement('input')
      deepInput.value = 'too-deep-secret'
      hostParent.appendChild(deepInput)
      deepInput.focus()
      const deepRes = await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: null,
        settleMs: 0,
        token: 'deep-shadow',
        pinInitial: true,
      })
      expect(deepRes).toBeNull()

      // Textarea
      const ta = await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: '#ta',
        settleMs: 0,
        token: 'ta',
        pinInitial: true,
      })
      expect(ta).toMatchObject({
        readable: true,
        singleLine: false,
        source: 'value',
        value: 'line1\nline2',
      })

      // Contenteditable
      const ce = await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: '#ce',
        settleMs: 0,
        token: 'ce',
        pinInitial: true,
      })
      expect(ce).toMatchObject({
        readable: true,
        source: 'textContent',
        value: 'rich',
      })

      // EditContext
      const ecHost = doc.querySelector('#ec-host') as HTMLElement & {
        editContext?: { text: string; selectionStart: number; selectionEnd: number }
      }
      ecHost.editContext = { text: 'ec text', selectionStart: 0, selectionEnd: 2 }
      ecHost.focus()
      const ec = await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: null,
        settleMs: 0,
        token: 'ec',
        pinInitial: true,
      })
      expect(ec).toMatchObject({
        readable: true,
        source: 'editContext',
        value: 'ec text',
        selectedLength: 2,
      })

      // Open shadow root active element resolution (untargeted)
      const shadowHost = doc.querySelector('#shadow-host') as HTMLElement
      const root = shadowHost.attachShadow({ mode: 'open' })
      root.innerHTML = '<input id="inner" value="in-shadow" />'
      const innerInput = root.querySelector('#inner') as HTMLInputElement
      innerInput.focus()
      const shadowRes = await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: null,
        settleMs: 0,
        token: 'sh',
        pinInitial: true,
      })
      expect(shadowRes).toMatchObject({
        readable: true,
        source: 'value',
        value: 'in-shadow',
      })

      // Non-editable elements (canvas, button) return readable: false
      const cvs = await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: '#cvs',
        settleMs: 0,
        token: 'cvs',
        pinInitial: true,
      })
      expect(cvs).toMatchObject({ readable: false, masked: false, value: null })

      // Computed style returning undefined for -webkit-text-security does not misclassify as masked
      const origGcs = dom.window.getComputedStyle
      dom.window.getComputedStyle = (() => ({
        getPropertyValue: () => undefined as unknown as string,
        webkitTextSecurity: undefined,
      })) as unknown as typeof dom.window.getComputedStyle
      const undefStyleRes = await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: '#plain',
        settleMs: 0,
        token: 'undef-style',
        pinInitial: true,
      })
      dom.window.getComputedStyle = origGcs
      expect(undefStyleRes).toMatchObject({ readable: true, masked: false, value: 'hello' })

      const btn = doc.querySelector('#btn') as HTMLButtonElement
      btn.focus()
      const btnRes = await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: null,
        settleMs: 0,
        token: 'btn',
        pinInitial: true,
      })
      expect(btnRes).toMatchObject({ readable: false, masked: false, value: null })

      // Detached element becomes sameTarget: false
      plain.focus()
      await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: '#plain',
        settleMs: 0,
        token: 'detach',
        pinInitial: true,
      })
      plain.remove()
      const detached = await runEchoBodyInJsdom(dom, {
        mode: 'echo',
        selector: '#plain',
        settleMs: 0,
        token: 'detach',
        pinInitial: false,
      })
      expect(detached).toBeNull()
    } finally {
      dom.window.close()
    }
  })
})

describe('keyboard tools verify option wiring', () => {
  function setupTools(
    opts: {
      readonly evaluate?: FakeEvaluate
      readonly capabilities?: Partial<TransportCapabilities>
    } = {},
  ) {
    const sessions = new SessionManager()
    const session = new FakeSession({
      id: 'sess',
      ...(opts.evaluate !== undefined ? { evaluate: opts.evaluate } : {}),
    })
    const baseCaps = new FakeTransport().capabilities
    sessions.register(
      new FakeTransport({
        capabilities: { ...baseCaps, ...opts.capabilities },
      }),
      session,
    )
    const dispatcher = new Dispatcher({ sessions, snapshots: new SnapshotStore() })
    dispatcher.registerAll([
      makeKeyboardTypeTool({ loadBundle: () => '/* bundle */' }),
      typeIntoEditorTool,
    ])
    return { dispatcher, session }
  }

  it('forwards verify and signal from electron_keyboard_type to session.typeText', async () => {
    const { dispatcher, session } = setupTools()
    const res = (await dispatcher.dispatch('electron_keyboard_type', {
      selector: '#q',
      text: 'abc',
      verify: true,
    })) as SuccessResponse
    expect(res.ok).toBe(true)
    const call = session.interactions.find((i) => i.method === 'typeText')
    expect(call?.args[0]).toBe('abc')
    expect(call?.args[1]).toMatchObject({ selector: '#q', verify: true })
  })

  it('runs echo verification in electron_type_into_editor with realTimers: true and gates isPageClockHeld on canControlClock', async () => {
    const evalOpts: unknown[] = []
    let clockProbed = false
    let editorText = ''
    const { dispatcher, session } = setupTools({
      capabilities: { canControlClock: false },
      evaluate: async (_target, body, arg, opts) => {
        evalOpts.push(opts)
        if (body.includes('performance.now')) {
          clockProbed = true
          return false
        }
        const rec = arg as Record<string, unknown> | undefined
        if (rec?.['mode'] === 'echo-cleanup') return null
        if (rec?.['mode'] === 'echo') {
          return readable(editorText, { source: 'textContent' })
        }
        return editorText
      },
    })
    // Simulate a dropped character on every typeText call
    const origTypeText = session.typeText.bind(session)
    session.typeText = async (text, opts) => {
      await origTypeText(text, opts)
      // Drop the whole chunk so verify: true fails without hitting clock probe
    }

    const failed = (await dispatcher.dispatch('electron_type_into_editor', {
      selector: '.view-lines',
      text: 'hello',
      verify: true,
    })) as ErrorResponse

    expect(failed.ok).toBe(false)
    expect(failed.code).toBe('TEXT_DROPPED')
    expect(clockProbed).toBe(false)
    expect(evalOpts.every((o) => (o as { realTimers?: boolean })?.realTimers === true)).toBe(true)

    // Preserves replace: true + text: "" clear branch even when verify: true is passed
    editorText = 'old'
    const cleared = (await dispatcher.dispatch('electron_type_into_editor', {
      selector: '.view-lines',
      text: '',
      replace: true,
      verify: true,
    })) as ErrorResponse | SuccessResponse
    // Since fake doesn't actually clear editorText, it hits the existing clear branch (TYPE_NO_EFFECT)
    expect(cleared).toMatchObject({ ok: false, code: 'TYPE_NO_EFFECT' })
  })
})
