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

type LogsResponse = SuccessResponse & {
  entries: readonly ConsoleEntry[]
  count: number
  overflowed: number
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

  it('distinguishes pageerror from error with exact type matching', async () => {
    const { dispatcher } = setup({
      entries: [
        ...ENTRIES,
        { type: 'pageerror', text: 'Uncaught ReferenceError: x', timestamp: 5000 },
      ],
    })
    const onlyError = (await dispatcher.dispatch('electron_console_logs', {
      type: 'error',
    })) as LogsResponse
    expect(onlyError.entries.map((e) => e.type)).toEqual(['error'])

    const onlyPageError = (await dispatcher.dispatch('electron_console_logs', {
      type: 'pageerror',
    })) as LogsResponse
    expect(onlyPageError.entries.map((e) => e.text)).toEqual(['Uncaught ReferenceError: x'])

    const both = (await dispatcher.dispatch('electron_console_logs', {
      type: ['error', 'pageerror'],
    })) as LogsResponse
    expect(both.entries.map((e) => e.type)).toEqual(['error', 'pageerror'])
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
})
