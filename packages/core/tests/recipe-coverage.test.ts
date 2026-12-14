/** The verify-recipe coverage note added to the server instructions and the recipe resource. */

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { NOOP_LOGGER } from '../src/server/logger.js'
import nativeUiPlugin from '../../plugin-native-ui/src/index.js'
import storagePlugin from '../../plugin-storage/src/index.js'
import type { ErrorResponse } from '../src/errors/envelope.js'
import { VERIFY_RECIPE_URI } from '../src/resources/index.js'
import { recipeCoverageNote, recipeToolNames } from '../src/server/recipe-coverage.js'
import { createServer, type StagewrightServer } from '../src/server/server.js'
import { DEFAULT_TOOLS } from '../src/tools/index.js'
import { resolveCoreToolProfile, type ToolProfile } from '../src/tools/profiles.js'

const opened: { client: Client; server: StagewrightServer }[] = []

afterEach(async () => {
  await Promise.all(
    opened.splice(0).map(async ({ client, server }) => {
      await client.close().catch(() => undefined)
      await server.close().catch(() => undefined)
    }),
  )
})

async function connect(toolProfile: ToolProfile, withPlugins = false): Promise<Client> {
  const server = await createServer({
    logger: NOOP_LOGGER,
    toolProfile,
    ...(withPlugins ? { plugins: [nativeUiPlugin, storagePlugin] } : {}),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'recipe-probe', version: '1.0.0' })
  await Promise.all([server.mcp.connect(serverTransport), client.connect(clientTransport)])
  opened.push({ client, server })
  return client
}

async function recipeText(client: Client): Promise<string> {
  const first = (await client.readResource({ uri: VERIFY_RECIPE_URI })).contents[0]
  return first !== undefined && 'text' in first ? first.text : ''
}

describe('verify recipe coverage', () => {
  it('reads every core and first-party plugin tool the recipe calls', () => {
    const names = recipeToolNames()
    expect(names).toEqual(
      expect.arrayContaining([
        'electron_reload',
        'electron_console_logs',
        'native_file_dialog',
        'storage_kv',
      ]),
    )
    const core = new Set(DEFAULT_TOOLS.map((tool) => tool.name))
    for (const name of names.filter((n) => n.startsWith('electron_'))) {
      expect(core.has(name), name).toBe(true)
    }
  })

  it('ignores snake_case words whose prefix is only an inherited object key', () => {
    expect(recipeToolNames('`constructor_options` and `storage_kv`')).toEqual(['storage_kv'])
  })

  it('stays silent when every recipe tool is registered', () => {
    expect(recipeCoverageNote(() => true, 'full', DEFAULT_TOOLS)).toBeUndefined()
  })

  it('names a profile covering the whole recipe and only the missing plugins', () => {
    const note = recipeCoverageNote(
      (name) => name !== 'electron_reload' && !name.startsWith('storage_'),
      'essential',
      DEFAULT_TOOLS,
    )
    expect(note).toContain('(storage_kv, electron_reload)')
    expect(note).toContain('--tool-profile testing --plugin storage;')
    expect(note).not.toContain('native-ui')
  })

  it('needs only plugins on testing because testing covers every core recipe tool', () => {
    const names = new Set(resolveCoreToolProfile(DEFAULT_TOOLS, 'testing').map((tool) => tool.name))
    const note = recipeCoverageNote((name) => names.has(name), 'testing', DEFAULT_TOOLS)
    expect(note).toContain('--plugin storage --plugin native-ui;')
    expect(note).not.toContain('--tool-profile')
    expect(note).not.toContain('electron_reload')
  })

  it('recommends full instead of a sideways swap from debug', () => {
    const names = new Set(resolveCoreToolProfile(DEFAULT_TOOLS, 'debug').map((tool) => tool.name))
    const note = recipeCoverageNote((name) => names.has(name), 'debug', DEFAULT_TOOLS)
    expect(note).toContain('--tool-profile full --plugin storage --plugin native-ui;')
    expect(note).not.toContain('electron_reload')
  })

  it.each([
    { missing: ['electron_reload'], instruction: 'Skip those steps.' },
    { missing: ['electron_reload', 'storage_kv'], instruction: '--plugin storage;' },
  ])(
    'leaves the profile out for a caller-supplied tool set missing $missing',
    ({ missing, instruction }) => {
      const note = recipeCoverageNote((name) => !missing.includes(name), 'custom', DEFAULT_TOOLS)
      expect(note).toContain('electron_reload')
      expect(note).not.toContain('--tool-profile')
      expect(note).toContain(instruction)
    },
  )

  it.each([
    {
      profile: 'essential' as const,
      flags: '--tool-profile testing --plugin storage --plugin native-ui',
    },
    {
      profile: 'testing' as const,
      flags: '--plugin storage --plugin native-ui',
    },
    {
      profile: 'debug' as const,
      flags: '--tool-profile full --plugin storage --plugin native-ui',
    },
  ])(
    'gives a $profile server a complete restart hint in every recipe surface',
    async ({ profile, flags }) => {
      const client = await connect(profile)
      expect(client.getInstructions()).toContain(flags)
      expect(await recipeText(client)).toMatch(
        new RegExp(
          `^> This server lacks tools the verify-desktop-change recipe uses .*${flags}`,
          'm',
        ),
      )
      const first = (await client.readResource({ uri: 'stagewright://manifest/profile' }))
        .contents[0]
      expect(first !== undefined && 'text' in first ? first.text : '').toContain(flags)
    },
  )

  it('only asks a full server for the plugins', async () => {
    const client = await connect('full')
    expect(client.getInstructions()).toContain(
      'restart it with --plugin storage --plugin native-ui;',
    )
    expect(client.getInstructions()).not.toContain('--tool-profile')
  })

  it('adds nothing to a full server with the recipe plugins loaded', async () => {
    const client = await connect('full', true)
    expect(client.getInstructions()).not.toContain('lacks tools')
    expect(await recipeText(client)).not.toContain('lacks tools')
  })

  it('points a direct call to an unloaded first-party plugin tool at its flag', async () => {
    const server = await createServer({ logger: NOOP_LOGGER })
    try {
      const res = (await server.dispatcher.dispatch('native_file_dialog', {})) as ErrorResponse
      expect(res).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      expect(res.next_actions).toEqual([
        'Ask the operator to restart the server with --plugin native to enable native_file_dialog.',
      ])
    } finally {
      await server.close()
    }
  })

  it('gives a migration hint for a consolidated plugin tool when its plugin is loaded', async () => {
    const server = await createServer({ logger: NOOP_LOGGER, plugins: [storagePlugin] })
    try {
      const res = (await server.dispatcher.dispatch('storage_local_set', {})) as ErrorResponse
      expect(res).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      expect(res.error).toContain('storage_kv')
      expect(res.next_actions?.[0]).toContain('storage_kv')

      const evalGated = (await server.dispatcher.dispatch('storage_idb_get', {})) as ErrorResponse
      expect(evalGated).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      expect(evalGated.error).toContain('storage_idb_read')
      expect(evalGated.next_actions?.[0]).toContain('--allow-eval')
    } finally {
      await server.close()
    }
  })

  it('keeps a typo in a loaded plugin namespace a plain unknown tool', async () => {
    const server = await createServer({ logger: NOOP_LOGGER, plugins: [storagePlugin] })
    try {
      const res = (await server.dispatcher.dispatch('storage_not_a_tool', {})) as ErrorResponse
      expect(res.error).toBe('Unknown tool: storage_not_a_tool')
    } finally {
      await server.close()
    }
  })
})
