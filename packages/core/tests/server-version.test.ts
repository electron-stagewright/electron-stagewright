/**
 * Version-advertisement guard. The version core reports to an MCP client (the `initialize`
 * `serverInfo.version`) and the exported `VERSION` must both equal the published `package.json`
 * version. Core previously hardcoded the version as a literal with no guard, so a release bump
 * updated the manifest while the server kept advertising the old version — a clean `npx` install
 * served `serverInfo.version: 0.0.0` from a 0.1.0 package. This pins the wiring: `version.ts` reads
 * the manifest, and the server hands that value to the MCP `serverInfo`.
 */

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client, InMemoryTransport, type ClientOptions } from '@modelcontextprotocol/client'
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

  it('negotiates 2026-07-28 modern era cleanly for v2 auto-mode stdio clients', async () => {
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
      expect(client.getProtocolEra()).toBe('modern')
      expect(client.getServerVersion()).toEqual({
        name: '@electron-stagewright/core',
        version: PACKAGE_VERSION,
      })
      expect(client.getServerCapabilities()).toEqual({
        resources: { listChanged: true },
        tools: { listChanged: false },
      })
      expect(client.getInstructions()).toContain('optional MCP progress notifications')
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
    } finally {
      await client.close().catch(() => undefined)
    }
  })

  it('serves identical tool lists across 2024-11-05, 2025-11-25, and 2026-07-28 over stdio', async () => {
    const configs: ReadonlyArray<{
      readonly label: string
      readonly expectedEra: 'modern' | 'legacy'
      readonly options: ClientOptions
    }> = [
      {
        label: 'auto (2026-07-28)',
        expectedEra: 'modern',
        options: { versionNegotiation: { mode: 'auto' } },
      },
      {
        label: 'pinned 2026-07-28',
        expectedEra: 'modern',
        options: { versionNegotiation: { mode: { pin: '2026-07-28' } } },
      },
      {
        label: 'legacy 2025-11-25',
        expectedEra: 'legacy',
        options: {
          versionNegotiation: { mode: 'legacy' },
          supportedProtocolVersions: ['2025-11-25'],
        },
      },
      {
        label: 'legacy 2024-11-05',
        expectedEra: 'legacy',
        options: {
          versionNegotiation: { mode: 'legacy' },
          supportedProtocolVersions: ['2024-11-05'],
        },
      },
    ]

    const toolLists: Array<{ label: string; tools: unknown }> = []
    for (const cfg of configs) {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [CLI_ENTRY],
        stderr: 'pipe',
      })
      const client = new Client({ name: `probe-${cfg.label}`, version: '0.0.0' }, cfg.options)
      try {
        await client.connect(transport)
        expect(client.getProtocolEra()).toBe(cfg.expectedEra)
        const { tools } = await client.listTools()
        expect(tools.length).toBeGreaterThan(0)
        expect(client.getServerVersion()).toEqual({
          name: '@electron-stagewright/core',
          version: PACKAGE_VERSION,
        })
        toolLists.push({ label: cfg.label, tools })
      } finally {
        await client.close().catch(() => undefined)
      }
    }

    const baseline = toolLists[0]?.tools
    expect(baseline).toBeDefined()
    for (const entry of toolLists.slice(1)) {
      expect(entry.tools, `tool list mismatch for ${entry.label}`).toEqual(baseline)
    }
  }, 30_000)

  it.skipIf(process.platform === 'win32')(
    'exits 0 cleanly when the stdio CLI receives SIGTERM during an active modern session',
    async () => {
      const child = spawn(process.execPath, [CLI_ENTRY], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
          child.once('exit', (code, signal) => resolve({ code, signal }))
        },
      )
      try {
        const discover = JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'server/discover',
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'sigterm-probe', version: '0.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        })
        const firstLine = new Promise<string>((resolve, reject) => {
          let buf = ''
          child.stdout.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8')
            const nl = buf.indexOf('\n')
            if (nl !== -1) resolve(buf.slice(0, nl))
          })
          child.once('error', reject)
        })
        child.stdin.write(`${discover}\n`)
        const reply = JSON.parse(await firstLine) as { result?: { supportedVersions?: string[] } }
        expect(reply.result?.supportedVersions).toContain('2026-07-28')

        child.kill('SIGTERM')
        const outcome = await exited
        expect(outcome.code).toBe(0)
        expect(outcome.signal).toBeNull()
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
    },
    15_000,
  )
})
