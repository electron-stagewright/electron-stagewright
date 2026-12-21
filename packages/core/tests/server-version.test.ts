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
      expect(client.getInstructions()).toBe(
        [
          'Every tool returns a JSON envelope discriminated by `ok`. On failure, branch on the stable `code` (not the prose `error`); `retryable` says whether retrying may help and `next_actions` suggests the recovery call.',
          'Start a session with electron_launch (or electron_attach), then thread the returned `session_id` through every later call, and end it with electron_stop.',
          'Read state with electron_snapshot({ format: "text" }) (compact, far fewer tokens than JSON; pass since: "last" for deltas) or electron_find, and assert with the expect_* family.',
          'Active core tool profile: essential (--tool-profile testing|debug|full widens it).',
          'The electron_eval_* tools appear only when the eval policy permits their target: --allow-eval for both, or --allow-eval=main / --allow-eval=renderer for least privilege.',
          'Long-running calls may emit optional MCP progress notifications when the host requests them; hosts may ignore those updates, so always rely on the final tool response for completion and outcome.',
          'Screenshots and trace exports may include an artifact and resource_link. Read that MCP resource before artifact.expires_at; the local path remains available after the link expires.',
          'To check a UI change end to end, follow the resource stagewright://docs/verify-desktop-change.',
          'This server lacks tools the verify-desktop-change recipe uses (storage_kv, native_file_dialog, electron_keyboard_type, native_menu, electron_set_window_size). Ask the operator to restart it with --tool-profile testing --plugin storage --plugin native-ui; until then, skip those steps.',
        ].join(' '),
      )
      expect(await client.listResources()).toEqual({
        resources: [
          {
            name: 'quickstart',
            title: 'Electron Stagewright quickstart',
            uri: 'stagewright://docs/quickstart',
            description: 'Start an Electron app session and drive its UI safely.',
            mimeType: 'text/markdown',
          },
          {
            name: 'concepts',
            title: 'Electron Stagewright concepts',
            uri: 'stagewright://docs/concepts',
            description: 'Agent-native concepts: sessions, snapshots, refs, errors, and plugins.',
            mimeType: 'text/markdown',
          },
          {
            name: 'verify-desktop-change',
            title: 'Verify a desktop change',
            uri: 'stagewright://docs/verify-desktop-change',
            description:
              'The call sequence that checks a UI change: launch, act, assert, capture, stop.',
            mimeType: 'text/markdown',
          },
          {
            name: 'security',
            title: 'Electron Stagewright security model',
            uri: 'stagewright://docs/security',
            description: 'Trust boundaries, eval opt-in, and safe operating guidance.',
            mimeType: 'text/markdown',
          },
          {
            name: 'active_tool_profile',
            title: 'Active tool profile',
            uri: 'stagewright://manifest/profile',
            description: 'Compact summary of the current core profile and visible tool counts.',
            mimeType: 'text/markdown',
          },
        ],
      })
      expect(await client.listResourceTemplates()).toEqual({
        resourceTemplates: [
          {
            name: 'generated_artifact',
            title: 'Generated evidence',
            uriTemplate: 'stagewright://artifacts/{id}',
            description:
              'Read an unexpired screenshot or trace produced by this server. Paths are not accepted.',
          },
        ],
      })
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
