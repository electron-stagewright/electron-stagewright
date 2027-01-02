import { describe, expect, it } from 'vite-plus/test'

import { parseHostMessage, parseSupervisorMessage } from '../src/protocol.js'

describe('boundary message validation', () => {
  it.each([
    null,
    'stop',
    { type: 'unknown' },
    { type: 'start', version: '1' },
    { type: 'call', id: 0, op: 'echo', args: [] },
    { type: 'call', id: 1.5, op: 'echo', args: [] },
    { type: 'call', id: 1, op: 7, args: [] },
    { type: 'call', id: 1, op: 'echo', args: 'x' },
    { type: 'cancel', id: '1' },
  ])('rejects the supervisor message %j', (message) => {
    expect(parseSupervisorMessage(message)).toBeNull()
  })

  it.each([
    null,
    'started',
    { type: 'unknown' },
    { type: 'start-failed', error: { name: 'Error' } },
    { type: 'crashed', error: { name: 'Error', message: 'm', code: 1 } },
    { type: 'stopped', error: 'boom' },
    { type: 'result', id: 0, ok: true },
    { type: 'result', id: 1, ok: false },
    { type: 'result', id: 1, ok: 'yes' },
    { type: 'item', id: 1, done: 'true' },
    { type: 'stats', stats: null },
  ])('rejects the host message %j', (message) => {
    expect(parseHostMessage(message)).toBeNull()
  })
})
