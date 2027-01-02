import { describe, expect, it, vi } from 'vite-plus/test'

import { EvidenceMcpServer } from '../src/server/evidence-mcp-server.js'
import type { Transport } from '../src/server/mcp-sdk.js'

type SendMessage = Parameters<Transport['send']>[0]
type SendOptions = Parameters<Transport['send']>[1]

function createStubTransport() {
  const send = vi.fn<Transport['send']>(async () => {})
  const start = vi.fn(async () => {})
  const close = vi.fn(async () => {
    transport.onclose?.()
  })
  const transport: Transport = { start, send, close }
  return { transport, send, start, close }
}

async function connectServer() {
  const mcp = new EvidenceMcpServer({ name: 'test-server', version: '0.0.0' })
  const stub = createStubTransport()
  await mcp.connect(stub.transport)
  const observed = mcp.server.transport
  if (observed === undefined) {
    throw new Error('Expected mcp.server.transport to be defined after connect()')
  }
  return { mcp, observed, ...stub }
}

describe('EvidenceMcpServer', () => {
  it('forwards result: null and result: undefined with options without throwing', async () => {
    const { mcp, observed, send } = await connectServer()
    const nullMsg = { jsonrpc: '2.0', id: 1, result: null } as unknown as SendMessage
    const undefMsg = { jsonrpc: '2.0', id: 2, result: undefined } as unknown as SendMessage
    const options = { relatedRequestId: 'req-1' } as unknown as SendOptions

    await expect(observed.send(nullMsg, options)).resolves.toBeUndefined()
    await expect(observed.send(undefMsg, options)).resolves.toBeUndefined()

    expect(send).toHaveBeenNthCalledWith(1, nullMsg, options)
    expect(send).toHaveBeenNthCalledWith(2, undefMsg, options)
    expect(mcp.supportsResourceLinks).toBe(false)
  })

  it.each([
    ['null message', null],
    ['undefined message', undefined],
    ['number message', 42],
    ['string message', 'raw'],
    ['boolean message', true],
    ['array message', ['2025-06-18']],
    [
      'array message with result property',
      Object.assign([], { result: { protocolVersion: '2025-06-18' } }),
    ],
    ['primitive number result', { jsonrpc: '2.0', id: 1, result: 42 }],
    ['primitive string result', { jsonrpc: '2.0', id: 2, result: 'ok' }],
    ['primitive boolean result', { jsonrpc: '2.0', id: 3, result: true }],
    ['array result', { jsonrpc: '2.0', id: 4, result: ['2025-06-18'] }],
    [
      'array result with protocolVersion property',
      { jsonrpc: '2.0', id: 5, result: Object.assign([], { protocolVersion: '2025-06-18' }) },
    ],
    ['numeric protocolVersion', { jsonrpc: '2.0', id: 6, result: { protocolVersion: 123 } }],
    ['null protocolVersion', { jsonrpc: '2.0', id: 7, result: { protocolVersion: null } }],
    ['missing protocolVersion', { jsonrpc: '2.0', id: 8, result: {} }],
    ['error response', { jsonrpc: '2.0', id: 9, error: { code: -32600, message: 'Invalid' } }],
    ['notification frame', { jsonrpc: '2.0', method: 'notifications/initialized' }],
  ])('ignores %s and forwards cleanly', async (_label, payload) => {
    const { mcp, observed, send } = await connectServer()
    const message = payload as unknown as SendMessage

    await expect(observed.send(message)).resolves.toBeUndefined()
    expect(send).toHaveBeenCalledWith(message, undefined)
    expect(mcp.supportsResourceLinks).toBe(false)
  })

  it.each(['2025-06-18', '2025-11-25'])(
    'enables supportsResourceLinks for protocolVersion %s and preserves it across result: null',
    async (version) => {
      const { mcp, observed } = await connectServer()

      await observed.send({
        jsonrpc: '2.0',
        id: 1,
        result: { protocolVersion: version },
      } as unknown as SendMessage)
      expect(mcp.supportsResourceLinks).toBe(true)

      await expect(
        observed.send({ jsonrpc: '2.0', id: 2, result: null } as unknown as SendMessage),
      ).resolves.toBeUndefined()
      expect(mcp.supportsResourceLinks).toBe(true)
    },
  )

  it('keeps supportsResourceLinks false for protocolVersion 2024-11-05', async () => {
    const { mcp, observed } = await connectServer()

    await observed.send({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2024-11-05' },
    } as unknown as SendMessage)
    expect(mcp.supportsResourceLinks).toBe(false)
  })

  it('resets supportsResourceLinks on reconnect', async () => {
    const { mcp, observed } = await connectServer()

    await observed.send({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-06-18' },
    } as unknown as SendMessage)
    expect(mcp.supportsResourceLinks).toBe(true)

    await mcp.close()
    const second = createStubTransport()
    await mcp.connect(second.transport)
    expect(mcp.supportsResourceLinks).toBe(false)
  })
})
