/**
 * Unit tests for `electron_console_logs` — the query-time filters (type, regex,
 * since, limit), the `overflowed` passthrough, and invalid-regex handling. The
 * buffer is supplied via the FakeSession's canned `consoleEntries`.
 */

import { describe, expect, it } from 'vite-plus/test'

import { type ErrorResponse, type SuccessResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { OBSERVE_TOOLS } from '../src/tools/observe/index.js'
import type { ConsoleEntry } from '../src/transports/index.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

const ENTRIES: readonly ConsoleEntry[] = [
  { type: 'log', text: 'app started', timestamp: 1000 },
  { type: 'warning', text: 'deprecation: foo', timestamp: 2000 },
  { type: 'error', text: 'boom: network failed', timestamp: 3000 },
  { type: 'log', text: 'retry network', timestamp: 4000 },
]

function setup(opts: { entries?: readonly ConsoleEntry[]; overflowed?: number } = {}) {
  const sessions = new SessionManager()
  const session = new FakeSession({
    id: 'sess',
    consoleEntries: opts.entries ?? ENTRIES,
    ...(opts.overflowed !== undefined ? { consoleOverflowed: opts.overflowed } : {}),
  })
  sessions.register(new FakeTransport(), session)
  const dispatcher = new Dispatcher({ sessions })
  dispatcher.registerAll(OBSERVE_TOOLS)
  return { dispatcher }
}

type BoundedConsoleEntry = ConsoleEntry & {
  truncated?: boolean
  text_chars?: number
  location?: ConsoleEntry['location'] & { url_truncated?: boolean }
}

type LogsResponse = SuccessResponse & {
  entries: readonly BoundedConsoleEntry[]
  count: number
  overflowed: number
  omitted?: number
}

describe('electron_console_logs', () => {
  it('returns all entries and the overflow count by default', async () => {
    const { dispatcher } = setup({ overflowed: 7 })
    const res = (await dispatcher.dispatch('electron_console_logs', {})) as LogsResponse
    expect(res.count).toBe(4)
    expect(res.overflowed).toBe(7)
  })

  it('filters by a single type', async () => {
    const { dispatcher } = setup()
    const res = (await dispatcher.dispatch('electron_console_logs', {
      type: 'error',
    })) as LogsResponse
    expect(res.entries.map((e) => e.text)).toEqual(['boom: network failed'])
  })

  it('filters by multiple types', async () => {
    const { dispatcher } = setup()
    const res = (await dispatcher.dispatch('electron_console_logs', {
      type: ['warning', 'error'],
    })) as LogsResponse
    expect(res.entries.map((e) => e.type)).toEqual(['warning', 'error'])
  })

  it('filters by a text regex', async () => {
    const { dispatcher } = setup()
    const res = (await dispatcher.dispatch('electron_console_logs', {
      match: 'network',
    })) as LogsResponse
    expect(res.entries.map((e) => e.text)).toEqual(['boom: network failed', 'retry network'])
  })

  it('filters by since (timestamp lower bound)', async () => {
    const { dispatcher } = setup()
    const res = (await dispatcher.dispatch('electron_console_logs', {
      since: 3000,
    })) as LogsResponse
    expect(res.entries.map((e) => e.timestamp)).toEqual([3000, 4000])
  })

  it('keeps the most recent entries up to limit', async () => {
    const { dispatcher } = setup()
    const res = (await dispatcher.dispatch('electron_console_logs', { limit: 2 })) as LogsResponse
    expect(res.entries.map((e) => e.timestamp)).toEqual([3000, 4000])
  })

  it('rejects an invalid match regex with BAD_ARGUMENT', async () => {
    const { dispatcher } = setup()
    const res = (await dispatcher.dispatch('electron_console_logs', {
      match: '(unclosed',
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
  })

  it('rejects a catastrophic-backtracking match regex before running it (ReDoS guard)', async () => {
    const { dispatcher } = setup()
    // This pattern compiles fine but backtracks exponentially; the matcher runs on the SERVER
    // event loop, so it must be refused at validation time, not executed.
    const res = (await dispatcher.dispatch('electron_console_logs', {
      match: '(a+)+$',
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(res.error).toContain('Unsafe match')
  })

  it('rejects an over-long match regex with BAD_ARGUMENT', async () => {
    const { dispatcher } = setup()
    const res = (await dispatcher.dispatch('electron_console_logs', {
      match: 'a'.repeat(1001),
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
  })

  it('requires a running session', async () => {
    const sessions = new SessionManager()
    const dispatcher = new Dispatcher({ sessions })
    dispatcher.registerAll(OBSERVE_TOOLS)
    const res = (await dispatcher.dispatch('electron_console_logs', {})) as ErrorResponse
    expect(res.code).toBe('NOT_RUNNING')
  })

  it('leaves small logs backward-compatible without truncation or omission metadata', async () => {
    const entries: readonly ConsoleEntry[] = [
      {
        type: 'log',
        text: 'hello',
        timestamp: 1000,
        location: { url: 'https://app.example/main.js', line: 10, column: 2 },
      },
    ]
    const { dispatcher } = setup({ entries })
    const res = (await dispatcher.dispatch('electron_console_logs', {})) as LogsResponse
    expect(res.count).toBe(1)
    expect(Object.prototype.hasOwnProperty.call(res, 'omitted')).toBe(false)
    const first = res.entries[0]
    expect(first).toEqual(entries[0])
    expect(Object.prototype.hasOwnProperty.call(first ?? {}, 'truncated')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(first ?? {}, 'text_chars')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(first?.location ?? {}, 'url_truncated')).toBe(false)
  })

  it('truncates a 6 MB single log entry to the 8 KiB UTF-8 per-entry cap', async () => {
    const huge = 'x'.repeat(6 * 1024 * 1024)
    const { dispatcher } = setup({
      entries: [{ type: 'log', text: huge, timestamp: 1000 }],
    })
    const res = (await dispatcher.dispatch('electron_console_logs', { limit: 1 })) as LogsResponse
    expect(res.ok).toBe(true)
    expect(res.count).toBe(1)
    expect(res.entries).toHaveLength(1)
    expect(Object.prototype.hasOwnProperty.call(res, 'omitted')).toBe(false)
    const first = res.entries[0]
    expect(first).toBeDefined()
    expect(Buffer.byteLength(first?.text ?? '', 'utf8')).toBeLessThanOrEqual(8 * 1024)
    expect(first?.truncated).toBe(true)
    expect(first?.text_chars).toBe(huge.length)
  })

  it('enforces the 256 KiB total response budget while keeping newest entries in oldest-first order', async () => {
    const entries: ConsoleEntry[] = Array.from({ length: 1000 }, (_, i) => ({
      type: 'log',
      text: `entry-${String(i).padStart(4, '0')}-${'a'.repeat(1000)}`,
      timestamp: 1000 + i,
    }))
    const { dispatcher } = setup({ entries })
    const res = (await dispatcher.dispatch('electron_console_logs', {
      limit: 1000,
    })) as LogsResponse
    expect(res.ok).toBe(true)
    expect(res.count).toBe(res.entries.length)
    expect(res.entries.length).toBeGreaterThan(0)
    expect(res.entries.length).toBeLessThan(1000)
    expect(res.omitted).toBe(1000 - res.entries.length)
    expect(Buffer.byteLength(JSON.stringify(res.entries), 'utf8')).toBeLessThanOrEqual(256 * 1024)
    // Newest entry is last, oldest kept is first (oldest-first order preserved).
    expect(res.entries.at(-1)?.timestamp).toBe(1999)
    expect(res.entries[0]?.timestamp).toBe(1000 + (res.omitted ?? 0))
  })

  it('truncates multi-byte UTF-8 (CJK and 4-byte emoji surrogate pairs) without corrupting code points', async () => {
    const cjk = '漢'.repeat(4000) // 12,000 UTF-8 bytes
    const emoji = 'a' + '🚀'.repeat(3000) // 1 + 12,000 UTF-8 bytes, offset to test boundary alignment
    const manyMultiByte: ConsoleEntry[] = Array.from({ length: 120 }, (_, i) => ({
      type: 'log',
      text: `${i}:${'漢'.repeat(1500)}`, // ~4.5 KiB each; 120 entries > 500 KiB
      timestamp: 5000 + i,
    }))
    const { dispatcher } = setup({
      entries: [
        { type: 'log', text: cjk, timestamp: 1000 },
        { type: 'log', text: emoji, timestamp: 2000 },
      ],
    })
    const res = (await dispatcher.dispatch('electron_console_logs', {})) as LogsResponse
    for (const entry of res.entries) {
      expect(Buffer.byteLength(entry.text, 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(entry.truncated).toBe(true)
      expect(entry.text).not.toContain('\uFFFD')
      // Round-tripping UTF-8 would turn any lone surrogate into U+FFFD, so equality proves well-formedness.
      expect(Buffer.from(entry.text, 'utf8').toString('utf8')).toBe(entry.text)
    }
    expect(res.entries[0]?.text_chars).toBe(cjk.length)
    expect(res.entries[1]?.text_chars).toBe(emoji.length)

    // Total budget counts UTF-8 bytes, not UTF-16 code units.
    const multi = setup({ entries: manyMultiByte })
    const multiRes = (await multi.dispatcher.dispatch('electron_console_logs', {
      limit: 120,
    })) as LogsResponse
    expect(Buffer.byteLength(JSON.stringify(multiRes.entries), 'utf8')).toBeLessThanOrEqual(
      256 * 1024,
    )
    expect(multiRes.omitted).toBeGreaterThan(0)
    expect(multiRes.count).toBe(multiRes.entries.length)
  })

  it('truncates an oversized location.url independently without marking text as truncated', async () => {
    const bigUrl = `data:text/javascript;base64,${'A'.repeat(10_000)}`
    const { dispatcher } = setup({
      entries: [
        {
          type: 'error',
          text: 'short message',
          timestamp: 1000,
          location: { url: bigUrl, line: 42, column: 7 },
        },
      ],
    })
    const res = (await dispatcher.dispatch('electron_console_logs', {})) as LogsResponse
    const first = res.entries[0]
    expect(first?.text).toBe('short message')
    expect(Object.prototype.hasOwnProperty.call(first ?? {}, 'truncated')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(first ?? {}, 'text_chars')).toBe(false)
    expect(first?.location?.url_truncated).toBe(true)
    expect(Buffer.byteLength(first?.location?.url ?? '', 'utf8')).toBeLessThanOrEqual(2 * 1024)
    expect(first?.location?.line).toBe(42)
    expect(first?.location?.column).toBe(7)
  })

  it('matches regex hits past 8 KiB (within 20,000 chars) and returns the entry truncated', async () => {
    const text = `${'a'.repeat(10_000)}NEEDLE_AT_10K${'b'.repeat(2_000)}`
    const { dispatcher } = setup({
      entries: [{ type: 'log', text, timestamp: 1000 }],
    })
    const res = (await dispatcher.dispatch('electron_console_logs', {
      match: 'NEEDLE_AT_10K',
    })) as LogsResponse
    expect(res.count).toBe(1)
    expect(res.entries[0]?.truncated).toBe(true)
    expect(res.entries[0]?.text_chars).toBe(text.length)
    expect(Buffer.byteLength(res.entries[0]?.text ?? '', 'utf8')).toBeLessThanOrEqual(8 * 1024)
  })
})
