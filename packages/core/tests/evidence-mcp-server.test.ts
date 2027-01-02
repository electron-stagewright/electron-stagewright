import {
  InMemoryTransport,
  type JSONRPCMessage,
  type Transport,
} from '@modelcontextprotocol/client'
import { describe, expect, it } from 'vite-plus/test'

import { EvidenceMcpServer } from '../src/server/evidence-mcp-server.js'

const SERVER_INFO = { name: '@electron-stagewright/core', version: '0.0.0' }

describe('EvidenceMcpServer', () => {
  it('enables resource links on modern era without proxying the transport', async () => {
    const server = new EvidenceMcpServer(SERVER_INFO, undefined, 'modern')
    const [, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      expect(server.supportsResourceLinks).toBe(true)
      await server.connect(serverTransport)
      expect(server.server.transport).toBe(serverTransport)
      expect(server.supportsResourceLinks).toBe(true)
    } finally {
      await server.close()
    }
  })

  it('observes negotiated protocol versions on legacy era and tolerates null result frames', async () => {
    const server = new EvidenceMcpServer(SERVER_INFO)
    const sent: JSONRPCMessage[] = []
    const transport: Transport = {
      start: async () => {},
      close: async () => {},
      send: async (message) => {
        sent.push(message)
      },
    }
    try {
      expect(server.supportsResourceLinks).toBe(false)
      await server.connect(transport)
      const observed = server.server.transport
      if (observed === undefined) throw new Error('expected observed transport to be attached')
      expect(observed).not.toBe(transport)

      await observed.send({
        jsonrpc: '2.0',
        id: 1,
        result: null as unknown as Record<string, unknown>,
      })
      expect(server.supportsResourceLinks).toBe(false)

      await observed.send({
        jsonrpc: '2.0',
        id: 2,
        result: { protocolVersion: '2024-11-05' },
      })
      expect(server.supportsResourceLinks).toBe(false)

      await observed.send({
        jsonrpc: '2.0',
        id: 3,
        result: { protocolVersion: '2025-11-25' },
      })
      expect(server.supportsResourceLinks).toBe(true)
      expect(sent).toHaveLength(3)
    } finally {
      await server.close()
    }
  })
})
