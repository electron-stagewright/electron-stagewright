import { describe, expect, it } from 'vite-plus/test'

import { parseHostMessage, parseSupervisorMessage } from '../src/protocol.js'

describe('host-supervisor IPC protocol parsers', () => {
  it('accepts valid supervisor messages and rejects malformed/adversarial inputs', () => {
    expect(parseSupervisorMessage({ type: 'start', version: 1, payload: null })).not.toBeNull()
    expect(parseSupervisorMessage({ type: 'call', id: 1, op: 'ping', args: [] })).not.toBeNull()
    expect(parseSupervisorMessage({ type: 'next', id: 2 })).not.toBeNull()
    expect(parseSupervisorMessage({ type: 'cancel', id: 3 })).not.toBeNull()
    expect(parseSupervisorMessage({ type: 'stop' })).not.toBeNull()

    for (const bad of [
      null,
      undefined,
      'stop',
      42,
      [],
      { type: 'unknown' },
      { type: 'start', version: '1' },
      { type: 'call', id: 0, op: 'ping', args: [] },
      { type: 'call', id: -1, op: 'ping', args: [] },
      { type: 'call', id: 1.5, op: 'ping', args: [] },
      { type: 'call', id: Number.NaN, op: 'ping', args: [] },
      { type: 'call', id: Number.POSITIVE_INFINITY, op: 'ping', args: [] },
      { type: 'call', id: 1, op: 123, args: [] },
      { type: 'call', id: 1, op: 'ping', args: 'not-array' },
      { type: 'next', id: 0 },
      { type: 'cancel', id: '1' },
    ]) {
      expect(parseSupervisorMessage(bad), JSON.stringify(bad)).toBeNull()
    }
  })

  it('accepts valid host messages and rejects malformed/adversarial inputs', () => {
    const err = { name: 'Error', message: 'boom', code: 'E_FAIL' }
    expect(parseHostMessage({ type: 'started' })).not.toBeNull()
    expect(parseHostMessage({ type: 'start-failed', error: err })).not.toBeNull()
    expect(parseHostMessage({ type: 'crashed', error: err })).not.toBeNull()
    expect(parseHostMessage({ type: 'stopped' })).not.toBeNull()
    expect(parseHostMessage({ type: 'stopped', error: err })).not.toBeNull()
    expect(parseHostMessage({ type: 'result', id: 1, ok: true, value: 42 })).not.toBeNull()
    expect(parseHostMessage({ type: 'result', id: 1, ok: false, error: err })).not.toBeNull()
    expect(parseHostMessage({ type: 'item', id: 1, done: false, value: 'x' })).not.toBeNull()
    expect(parseHostMessage({ type: 'stats', stats: { rssMb: 10 } })).not.toBeNull()

    for (const bad of [
      null,
      'started',
      [],
      { type: 'unknown' },
      { type: 'start-failed', error: { name: 'Error' } },
      { type: 'crashed', error: { name: 'Error', message: 'm', code: 123 } },
      { type: 'stopped', error: 'plain-string' },
      { type: 'result', id: 0, ok: true },
      { type: 'result', id: 1, ok: false },
      { type: 'result', id: 1, ok: 'yes' },
      { type: 'item', id: 1, done: 'true' },
      { type: 'stats', stats: null },
      { type: 'stats', stats: [] },
    ]) {
      expect(parseHostMessage(bad), JSON.stringify(bad)).toBeNull()
    }
  })
})
