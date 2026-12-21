/**
 * Version-advertisement guard. The version core reports to an MCP client (the `initialize`
 * `serverInfo.version`) and the exported `VERSION` must both equal the published `package.json`
 * version. Core previously hardcoded the version as a literal with no guard, so a release bump
 * updated the manifest while the server kept advertising the old version — a clean `npx` install
 * served `serverInfo.version: 0.0.0` from a 0.1.0 package. This pins the wiring: `version.ts` reads
 * the manifest, and the server hands that value to the MCP `serverInfo`.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { describe, expect, it } from 'vite-plus/test'

import {
  ACTIVE_PROFILE_RESOURCE_URI,
  GENERATED_AGENT_RESOURCE_DOCUMENTS,
} from '../src/resources/index.js'
import { VERSION } from '../src/version.js'
import { NOOP_LOGGER } from '../src/server/logger.js'
import { createServer } from '../src/server/server.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_ENTRY = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const PACKAGE_VERSION = (
  JSON.parse(readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')) as { version: string }
).version

describe('core version advertisement', () => {
  it('exports VERSION equal to the package.json version (no drift)', () => {
    expect(VERSION).toBe(PACKAGE_VERSION)
  })

  it('advertises the package.json version, capabilities, instructions, and resources identically', async () => {
    const server = await createServer({ logger: NOOP_LOGGER })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'version-probe', version: '0.0.0' })
    try {
      await Promise.all([server.mcp.connect(serverTransport), client.connect(clientTransport)])
      expect(client.getServerVersion()).toEqual({
        name: '@electron-stagewright/core',
        version: PACKAGE_VERSION,
      })
      expect(client.getServerCapabilities()).toEqual({
        resources: { listChanged: true },
        tools: { listChanged: false },
      })
      expect(client.getInstructions()).toContain('optional MCP progress notifications')
      expect(client.getInstructions()).toContain(
        'always rely on the final tool response for completion and outcome',
      )
      expect((await client.listResources()).resources).toEqual([
        ...GENERATED_AGENT_RESOURCE_DOCUMENTS.map(({ name, title, uri, description }) => ({
          name,
          title,
          uri,
          description,
          mimeType: 'text/markdown',
        })),
        {
          name: 'active_tool_profile',
          title: expect.any(String),
          uri: ACTIVE_PROFILE_RESOURCE_URI,
          description: expect.any(String),
          mimeType: 'text/markdown',
        },
      ])
      expect((await client.listResourceTemplates()).resourceTemplates).toEqual([
        {
          name: 'generated_artifact',
          title: expect.any(String),
          uriTemplate: 'stagewright://artifacts/{id}',
          description: expect.any(String),
        },
      ])
    } finally {
      await client.close().catch(() => undefined)
      await server.close().catch(() => undefined)
    }
  })

  it('negotiates legacy protocol era cleanly for v2 auto-mode stdio clients', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_ENTRY],
      stderr: 'pipe',
    })
    const client = new Client(
      { name: 'auto-negotiation-probe', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    )
    try {
      await client.connect(transport)
      expect(client.getProtocolEra()).toBe('legacy')
      expect(client.getServerVersion()).toEqual({
        name: '@electron-stagewright/core',
        version: PACKAGE_VERSION,
      })
      expect(client.getServerCapabilities()).toEqual({
        resources: { listChanged: true },
        tools: { listChanged: false },
      })
    } finally {
      await client.close().catch(() => undefined)
    }
  })
})
