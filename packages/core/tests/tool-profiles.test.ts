/** Explicit core tool-profile contract and profile/eval composition tests. */

import { afterEach, describe, expect, it } from 'vite-plus/test'
import { z } from 'zod'

import { makeSuccess } from '../src/errors/envelope.js'
import type { StagewrightPlugin } from '../src/plugins/types.js'
import { createServer } from '../src/server/server.js'
import {
  compareMcpToolNames,
  coreToolProfileMembership,
  coveringToolProfile,
  DEBUG_CORE_TOOL_NAMES,
  DEFAULT_TOOLS,
  ESSENTIAL_CORE_TOOL_NAMES,
  excludedCoreToolProfileHints,
  formatToolProfileList,
  MINIMAL_CORE_TOOL_NAMES,
  resolveCoreToolProfile,
  TESTING_CORE_TOOL_NAMES,
  TOOL_PROFILES,
} from '../src/tools/index.js'
import { defineTool } from '../src/tools/types.js'

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  while (closers.length > 0)
    await closers
      .pop()?.()
      .catch(() => undefined)
})

function safeNames(profile: 'minimal' | 'essential' | 'testing' | 'debug' | 'full'): string[] {
  return resolveCoreToolProfile(DEFAULT_TOOLS, profile)
    .filter((tool) => tool.requiresEvalFlag !== true)
    .map((tool) => tool.name)
}

function plugin(name: string): StagewrightPlugin {
  return {
    name,
    version: '1.0.0',
    coreVersionRange: '*',
    tools: [
      defineTool({
        name: 'inspect',
        description: 'Inspect plugin state. Errors: none.',
        inputSchema: z.object({}),
        operationType: 'query',
        handler: async (_args, ctx) => makeSuccess({}, { startedAt: ctx.startedAt, now: ctx.now }),
      }),
    ],
  }
}

describe('core tool profiles', () => {
  it('keeps each named safe profile explicit and its resolved manifest canonical', () => {
    expect(safeNames('minimal')).toEqual([...MINIMAL_CORE_TOOL_NAMES].sort())
    expect(MINIMAL_CORE_TOOL_NAMES.length).toBeGreaterThanOrEqual(18)
    expect(MINIMAL_CORE_TOOL_NAMES.length).toBeLessThanOrEqual(22)
    expect(safeNames('essential')).toEqual([...ESSENTIAL_CORE_TOOL_NAMES].sort())
    expect(safeNames('testing')).toEqual([...TESTING_CORE_TOOL_NAMES].sort())
    expect(safeNames('debug')).toEqual([...DEBUG_CORE_TOOL_NAMES].sort())
    expect(safeNames('full')).toEqual(
      DEFAULT_TOOLS.filter((tool) => tool.requiresEvalFlag !== true)
        .map((tool) => tool.name)
        .sort(),
    )
  })

  it('keeps broader named profiles as explicit supersets of minimal and essential', () => {
    const minimal = safeNames('minimal')
    const essential = safeNames('essential')
    const testing = safeNames('testing')
    const debug = safeNames('debug')
    const full = safeNames('full')

    for (const name of minimal) {
      expect(essential).toContain(name)
    }
    for (const name of essential) {
      expect(testing).toContain(name)
      expect(debug).toContain(name)
    }
    for (const name of [...testing, ...debug]) {
      expect(full).toContain(name)
    }
  })

  it('keeps the core workflow inside minimal and emits tools/list in priority-tiered order', async () => {
    const minimal = safeNames('minimal')
    for (const name of [
      'electron_launch',
      'electron_attach',
      'electron_stop',
      'electron_detach',
      'electron_status',
      'electron_windows_list',
      'electron_switch_window',
      'electron_snapshot',
      'electron_find',
      'electron_click',
      'electron_type',
      'electron_key',
      'electron_navigate',
      'electron_reload',
      'electron_screenshot',
      'electron_console_logs',
      'electron_wait_for_selector',
      'electron_wait_for_state',
    ]) {
      expect(minimal, name).toContain(name)
    }

    const server = await createServer({
      toolProfile: 'testing',
      allowEval: { main: false, renderer: true },
      plugins: [plugin('zeta'), plugin('alpha')],
    })
    closers.push(() => server.close())

    const listed = server.dispatcher.listMcpTools().map((tool) => tool.name)
    // First 20 tools are the minimal workflow, surviving a host 25-tool cap intact.
    expect(listed.slice(0, MINIMAL_CORE_TOOL_NAMES.length)).toEqual([...MINIMAL_CORE_TOOL_NAMES])
    // Next come the rest of essential tools.
    expect(listed.slice(0, ESSENTIAL_CORE_TOOL_NAMES.length)).toEqual([
      ...ESSENTIAL_CORE_TOOL_NAMES,
    ])
    // Extended electron_* tools (including eval_renderer) follow alphabetically, before plugins.
    const extendedAndPlugins = listed.slice(ESSENTIAL_CORE_TOOL_NAMES.length)
    const firstPluginIndex = extendedAndPlugins.findIndex((name) => !name.startsWith('electron_'))
    expect(firstPluginIndex).toBeGreaterThan(0)
    const extendedCore = extendedAndPlugins.slice(0, firstPluginIndex)
    const pluginTools = extendedAndPlugins.slice(firstPluginIndex)
    expect(extendedCore).toEqual([...extendedCore].sort())
    expect(pluginTools).toEqual([...pluginTools].sort())
    expect(pluginTools).toContain('alpha_inspect')
    expect(pluginTools).toContain('zeta_inspect')
  })

  it('includes attach, window management, screenshot, console logs, and dialog handling in essential', () => {
    const essential = safeNames('essential')
    for (const name of [
      'electron_attach',
      'electron_detach',
      'electron_windows_list',
      'electron_switch_window',
      'electron_screenshot',
      'electron_console_logs',
      'electron_dialog_handler',
    ]) {
      expect(essential, name).toContain(name)
    }
  })

  it('keeps eval definitions orthogonal to every profile', () => {
    const names = resolveCoreToolProfile(DEFAULT_TOOLS, 'essential').map((tool) => tool.name)
    expect(names).toContain('electron_eval_main')
    expect(names).toContain('electron_eval_renderer')
  })

  it('makes the omitted-tool error actionable without shadowing eval gating', async () => {
    const server = await createServer({ toolProfile: 'essential' })
    closers.push(() => server.close())

    expect(server.dispatcher.has('electron_hover')).toBe(false)
    await expect(server.dispatcher.dispatch('electron_hover', {})).resolves.toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      next_actions: [expect.stringContaining('--tool-profile testing')],
    })
    await expect(server.dispatcher.dispatch('electron_eval_renderer', {})).resolves.toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      error: expect.stringContaining('--allow-eval=renderer'),
    })

    // Default next_actions must omit tools hidden by the active profile (e.g. electron_discover_running).
    const notRunning = (await server.dispatcher.dispatch('electron_snapshot', {})) as {
      ok: false
      code: string
      next_actions?: readonly string[]
    }
    expect(notRunning.code).toBe('NOT_RUNNING')
    expect(notRunning.next_actions).toEqual(['electron_launch({ main: "<path-to-main.js>" })'])

    // Consolidated tools return an actionable migration hint rather than a bare unknown-tool error.
    await expect(server.dispatcher.dispatch('electron_force_kill', {})).resolves.toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      next_actions: [expect.stringContaining('electron_stop({ force: true })')],
    })
    await expect(server.dispatcher.dispatch('electron_expect_visible', {})).resolves.toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      next_actions: [expect.stringContaining('electron_expect_state')],
    })
  })

  it('never hints a sideways swap that drops tools the active profile supplies', () => {
    expect(excludedCoreToolProfileHints(DEFAULT_TOOLS, 'testing').get('electron_inject')).toBe(
      'full',
    )
    expect(excludedCoreToolProfileHints(DEFAULT_TOOLS, 'debug').get('electron_keyboard_type')).toBe(
      'full',
    )
    expect(excludedCoreToolProfileHints(DEFAULT_TOOLS, 'essential').get('electron_inject')).toBe(
      'debug',
    )
    expect(coveringToolProfile(DEFAULT_TOOLS, 'essential', ['electron_eval_main'])).toBeUndefined()
  })

  it('combines an essential profile with eval authorization by target', async () => {
    const server = await createServer({
      toolProfile: 'essential',
      allowEval: { main: true, renderer: false },
    })
    closers.push(() => server.close())

    expect(server.dispatcher.has('electron_eval_main')).toBe(true)
    expect(server.dispatcher.has('electron_eval_renderer')).toBe(false)
    expect(server.dispatcher.list().map((tool) => tool.name)).toEqual(
      [...server.dispatcher.list().map((tool) => tool.name)].sort(),
    )
  })

  it('defaults to essential and rejects a silent custom-tools collision', async () => {
    const defaultServer = await createServer()
    const essentialServer = await createServer({ toolProfile: 'essential' })
    closers.push(
      () => defaultServer.close(),
      () => essentialServer.close(),
    )

    expect(defaultServer.dispatcher.list().map((tool) => tool.name)).toEqual(
      essentialServer.dispatcher.list().map((tool) => tool.name),
    )
    await expect(createServer({ tools: [], toolProfile: 'essential' })).rejects.toThrow(
      /mutually exclusive/,
    )
  })

  it('keeps MCP ordering stable when explicitly loaded plugins arrive in another order', async () => {
    const alpha = plugin('alpha')
    const zeta = plugin('zeta')
    const first = await createServer({ toolProfile: 'essential', plugins: [alpha, zeta] })
    const second = await createServer({ toolProfile: 'essential', plugins: [zeta, alpha] })
    closers.push(
      () => first.close(),
      () => second.close(),
    )

    expect(first.dispatcher.listMcpTools().map((tool) => tool.name)).toEqual(
      second.dispatcher.listMcpTools().map((tool) => tool.name),
    )
  })

  it('orders non-essential tools by deterministic code-point order and formats profile lists consistently', () => {
    expect(compareMcpToolNames('electron_a_b', 'electron_ab')).toBe(-1)
    expect(compareMcpToolNames('plugin_B', 'plugin_a')).toBe(-1)
    expect(formatToolProfileList()).toBe('minimal, essential, testing, debug, or full')
    expect(formatToolProfileList({ markDefault: true })).toBe(
      'minimal, essential (default), testing, debug, or full',
    )
  })

  it('derives ordered profile membership for every core tool from resolveCoreToolProfile', () => {
    const membership = coreToolProfileMembership(DEFAULT_TOOLS)
    expect(membership.size).toBe(DEFAULT_TOOLS.length)

    expect(membership.get('electron_launch')).toEqual([
      'minimal',
      'essential',
      'testing',
      'debug',
      'full',
    ])
    expect(membership.get('electron_expect_text')).toEqual([
      'essential',
      'testing',
      'debug',
      'full',
    ])
    expect(membership.get('electron_set_window_size')).toEqual(['testing', 'debug', 'full'])
    expect(membership.get('electron_hover')).toEqual(['testing', 'full'])
    expect(membership.get('electron_doctor')).toEqual(['debug', 'full'])
    expect(membership.get('electron_inject')).toEqual(['debug', 'full'])
    expect(membership.get('electron_discover_running')).toEqual(['debug', 'full'])
    // Eval-gated tools are orthogonal to profiles and stay listed in all five.
    expect(membership.get('electron_eval_main')).toEqual([...TOOL_PROFILES])
    expect(membership.get('electron_eval_renderer')).toEqual([...TOOL_PROFILES])

    // Every profile's member count matches resolveCoreToolProfile exactly.
    for (const profile of TOOL_PROFILES) {
      const fromMembership = [...membership.entries()]
        .filter(([, profiles]) => profiles.includes(profile))
        .map(([name]) => name)
        .sort()
      const fromResolver = resolveCoreToolProfile(DEFAULT_TOOLS, profile)
        .map((tool) => tool.name)
        .sort()
      expect(fromMembership, profile).toEqual(fromResolver)
    }
  })
})
