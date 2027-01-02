import { describe, expect, it } from 'vite-plus/test'
import { z } from 'zod'

import { StagewrightError } from '../src/errors/registry.js'
import type { StagewrightPlugin } from '../src/plugins/types.js'
import { NOOP_LOGGER } from '../src/server/logger.js'
import {
  CliUsageError,
  createConfiguredServer,
  inspectServerConfiguration,
  type ServerConfigurationInput,
} from '../src/server/configuration.js'

const BASE_CONFIGURATION: ServerConfigurationInput = {
  demo: false,
  allowEval: { main: false, renderer: false },
  toolProfile: 'essential',
  pluginSpecs: [],
  pluginConfigs: {},
}

describe('inspectServerConfiguration', () => {
  it('builds and closes the same unconnected server object graph as serve', async () => {
    const result = await inspectServerConfiguration(BASE_CONFIGURATION)

    expect(result).toEqual({
      ok: true,
      status: 'pass',
      message: 'Server configuration is valid (0 plugin(s), essential tool profile).',
      details: {
        demo: false,
        tool_profile: 'essential',
        plugins: [],
        operation_timeout_ms: 'default',
      },
    })
  })

  it('runs plugin import, config parsing, setup, and teardown without exposing config values', async () => {
    const events: string[] = []
    const plugin: StagewrightPlugin = {
      name: 'fixturep',
      version: '1.0.0',
      coreVersionRange: '*',
      configSchema: z.object({ secret: z.string() }),
      setup: () => {
        events.push('setup')
      },
      teardown: () => {
        events.push('teardown')
      },
    }

    const result = await inspectServerConfiguration(
      {
        ...BASE_CONFIGURATION,
        pluginSpecs: ['fixture'],
        pluginConfigs: { fixturep: { secret: 'must-not-leak' } },
        operationTimeoutMs: 5000,
      },
      {
        importPlugin: async (spec) => {
          expect(spec).toBe('fixture')
          events.push('import')
          return plugin
        },
      },
    )

    expect(result).toMatchObject({
      ok: true,
      status: 'pass',
      details: {
        plugins: ['fixturep'],
        operation_timeout_ms: 5000,
      },
    })
    expect(events).toEqual(['import', 'setup', 'teardown'])
    expect(JSON.stringify(result)).not.toContain('must-not-leak')
  })

  it('returns typed plugin failures as diagnostics instead of throwing', async () => {
    const result = await inspectServerConfiguration(
      {
        ...BASE_CONFIGURATION,
        pluginSpecs: ['missing-plugin'],
      },
      {
        importPlugin: async () => {
          throw new StagewrightError('PLUGIN_LOAD_FAILED', 'module was not found', {
            spec: 'missing-plugin',
            resolved_spec: 'missing-plugin',
          })
        },
      },
    )

    expect(result).toMatchObject({
      ok: false,
      code: 'PLUGIN_LOAD_FAILED',
      message: expect.stringContaining('module was not found'),
      details: {
        spec: 'missing-plugin',
        resolved_spec: 'missing-plugin',
      },
    })
  })

  it('drops non-serializable plugin error details so doctor JSON remains valid', async () => {
    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    const result = await inspectServerConfiguration(
      {
        ...BASE_CONFIGURATION,
        pluginSpecs: ['broken-plugin'],
      },
      {
        importPlugin: async () => {
          throw new StagewrightError('PLUGIN_LOAD_FAILED', 'broken plugin', cyclic)
        },
      },
    )

    expect(result).toMatchObject({
      ok: false,
      code: 'PLUGIN_LOAD_FAILED',
      message: expect.stringContaining('broken plugin'),
    })
    expect(result).not.toHaveProperty('details')
    expect(() => JSON.stringify(result)).not.toThrow()
  })

  it('warns when config is keyed to a plugin that is not selected', async () => {
    const result = await inspectServerConfiguration({
      ...BASE_CONFIGURATION,
      pluginConfigs: { ghost: { secret: 'must-not-leak' } },
    })

    expect(result).toMatchObject({
      ok: true,
      status: 'warn',
      message: expect.stringContaining('ghost'),
      details: { orphaned_plugin_configs: ['ghost'] },
    })
    expect(JSON.stringify(result)).not.toContain('must-not-leak')
  })

  it('validates demo and app-root compatibility in the shared serve/doctor path', async () => {
    const result = await inspectServerConfiguration({
      ...BASE_CONFIGURATION,
      demo: true,
      appRoot: '/app',
    })

    expect(result).toMatchObject({
      ok: false,
      message: expect.stringContaining('--demo cannot be combined with --app-root'),
    })
  })

  it('reports the demo and app-root conflict to serve as a usage error', async () => {
    await expect(
      createConfiguredServer({ ...BASE_CONFIGURATION, demo: true, appRoot: '/app' }, NOOP_LOGGER),
    ).rejects.toBeInstanceOf(CliUsageError)
  })

  it('forwards chromiumSandbox and warns when inherited ELECTRON_DISABLE_SANDBOX is set', async () => {
    const forwarded: Array<Record<string, unknown>> = []
    const warnings: Array<{ message: string; data?: Record<string, unknown> }> = []
    const logger = {
      ...NOOP_LOGGER,
      warn: (message: string, data?: Record<string, unknown>) => {
        warnings.push({ message, ...(data !== undefined ? { data } : {}) })
      },
    }
    const fakeCreateServer = async (opts: Record<string, unknown>) => {
      forwarded.push({ ...opts })
      return { close: async () => undefined } as unknown as Awaited<
        ReturnType<typeof createConfiguredServer>
      >['server']
    }

    await createConfiguredServer({ ...BASE_CONFIGURATION, chromiumSandbox: true }, logger, {
      env: { ELECTRON_DISABLE_SANDBOX: '0' },
      createServer: fakeCreateServer as never,
    })
    expect(forwarded[0]?.['chromiumSandbox']).toBe(true)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.message).toContain('ELECTRON_DISABLE_SANDBOX')

    warnings.length = 0
    await createConfiguredServer({ ...BASE_CONFIGURATION, chromiumSandbox: true }, logger, {
      env: {},
      createServer: fakeCreateServer as never,
    })
    expect(warnings).toHaveLength(0)

    await createConfiguredServer(BASE_CONFIGURATION, logger, {
      env: { ELECTRON_DISABLE_SANDBOX: '1' },
      createServer: fakeCreateServer as never,
    })
    expect(warnings).toHaveLength(0)
    expect('chromiumSandbox' in (forwarded[2] ?? {})).toBe(false)
  })

  it('reports chromium_sandbox in doctor inspection and warns when overridden by inherited env', async () => {
    const clean = await inspectServerConfiguration(
      { ...BASE_CONFIGURATION, chromiumSandbox: true },
      { env: {} },
    )
    expect(clean).toMatchObject({
      ok: true,
      status: 'pass',
      details: { chromium_sandbox: true },
    })
    if (clean.ok) {
      expect('chromium_sandbox_overridden_by_env' in clean.details).toBe(false)
    }

    for (const val of ['0', '']) {
      const overridden = await inspectServerConfiguration(
        { ...BASE_CONFIGURATION, chromiumSandbox: true },
        { env: { ELECTRON_DISABLE_SANDBOX: val } },
      )
      expect(overridden).toMatchObject({
        ok: true,
        status: 'warn',
        message: expect.stringContaining('ELECTRON_DISABLE_SANDBOX'),
        details: {
          chromium_sandbox: true,
          chromium_sandbox_overridden_by_env: 'ELECTRON_DISABLE_SANDBOX',
        },
      })
      if (overridden.ok) {
        expect(overridden.message.toLowerCase()).toContain('unset')
      }
    }

    const both = await inspectServerConfiguration(
      {
        ...BASE_CONFIGURATION,
        chromiumSandbox: true,
        pluginConfigs: { ghost: {} },
      },
      { env: { ELECTRON_DISABLE_SANDBOX: '1' } },
    )
    expect(both).toMatchObject({
      ok: true,
      status: 'warn',
      details: {
        orphaned_plugin_configs: ['ghost'],
        chromium_sandbox: true,
        chromium_sandbox_overridden_by_env: 'ELECTRON_DISABLE_SANDBOX',
      },
    })
    if (both.ok) {
      expect(both.message).toContain('ghost')
      expect(both.message).toContain('ELECTRON_DISABLE_SANDBOX')
    }
  })
})
