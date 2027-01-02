import { describe, expect, it } from 'vite-plus/test'

import { applyPlaywrightVersionCheck, isVersionAtLeast, runDoctorChecks } from '../src/doctor.js'
import { DEFAULT_ELECTRON_PIN } from '../src/init.js'
import { NPX_PREFIX_REMEDY } from '../src/runtime/default-electron.js'

const READY_DEPS = {
  nodeVersion: 'v26.15.0',
  platform: 'darwin' as const,
  env: {},
  resolvePackage: async () => {},
  inspectDirectory: async () => 'accessible' as const,
  serverRuntime: async () => ({
    core: '0.3.0',
    node: 'v26.15.0',
    v8: '13.6.0',
    nodeModuleVersion: '137',
    playwright: '1.66.0',
    electron: '42.6.2',
    electronRuntime: {
      electron: '42.6.2',
      node: '24.18.0',
      v8: '14.8.0-electron.0',
      nodeModuleVersion: '146',
    },
  }),
}

describe('runDoctorChecks', () => {
  it.each([
    ['v26.15.0', 'pass'],
    ['v26.16.0', 'pass'],
    ['v27.0.0-alpha.0', 'pass'],
    ['v22.24.0', 'warn'],
    ['v24.24.0', 'warn'],
    ['v24.24.0+build.1', 'warn'],
    ['v22.0.0', 'fail'],
    ['v22.18.0', 'fail'],
    ['v22.23.0', 'fail'],
    ['v22.24.0-alpha.0', 'fail'],
    ['v24.19.0', 'fail'],
    ['v24.23.0', 'fail'],
    ['v24.24.0-rc.1', 'fail'],
    ['v26.14.0', 'fail'],
    ['v26.15.0-rc.1', 'fail'],
    ['v25.9.0', 'fail'],
    ['v23.11.1', 'fail'],
    ['v20.20.2', 'fail'],
    ['invalid', 'fail'],
  ])(
    'classifies Node %s against Active and Maintenance LTS floors',
    async (nodeVersion, status) => {
      const report = await runDoctorChecks(
        { allowEvalMain: false, allowEvalRenderer: false },
        { ...READY_DEPS, nodeVersion },
      )

      expect(report.checks.find((check) => check.id === 'node')?.status).toBe(status)
    },
  )

  it('warns without failing on a patched Maintenance LTS line and says it is untested', async () => {
    const report = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      { ...READY_DEPS, nodeVersion: 'v24.24.0' },
    )
    const check = report.checks.find((check) => check.id === 'node')

    expect(report.ok).toBe(true)
    expect(check?.status).toBe('warn')
    expect(check?.message).toContain('unsupported and not tested')
    expect(check?.hint).toContain('nothing verifies it')
    expect(check?.details).toEqual({
      reason: 'maintenance_lts',
      line: 24,
      maintenance_floor: '24.24.0',
      required_floor: '26.15.0',
    })
  })

  it.each(['v24.23.0', 'v24.24.0-rc.1'])(
    'fails %s below the Maintenance LTS floor with structured details',
    async (nodeVersion) => {
      const report = await runDoctorChecks(
        { allowEvalMain: false, allowEvalRenderer: false },
        { ...READY_DEPS, nodeVersion },
      )
      const check = report.checks.find((check) => check.id === 'node')

      expect(report.ok).toBe(false)
      expect(check?.message).toBe(
        `Node ${nodeVersion} is below the >=24.24.0 security floor for Node 24 (supported floor: >=26.15.0).`,
      )
      expect(check?.details).toEqual({
        reason: 'unpatched_maintenance_lts',
        line: 24,
        maintenance_floor: '24.24.0',
        required_floor: '26.15.0',
      })
    },
  )

  it.each(['v26.14.0', 'v25.9.0', 'v23.11.1', 'v20.20.2', 'invalid'])(
    'fails %s with the generic floor message and no details',
    async (nodeVersion) => {
      const report = await runDoctorChecks(
        { allowEvalMain: false, allowEvalRenderer: false },
        { ...READY_DEPS, nodeVersion },
      )
      const check = report.checks.find((check) => check.id === 'node')

      expect(report.ok).toBe(false)
      expect(check?.message).toBe(`Node ${nodeVersion} is below the required >=26.15.0 version.`)
      expect(check?.details).toBeUndefined()
    },
  )

  it('reports a stable, passing preflight with skip statuses for unconfigured paths', async () => {
    const report = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: true },
      READY_DEPS,
    )

    expect(report.ok).toBe(true)
    expect(report.checks.map((check) => check.id)).toEqual([
      'node',
      'playwright',
      'electron',
      'electron_env',
      'display',
      'app_root',
      'screenshot_dir',
      'eval_policy',
      'project_runtime',
    ])
    expect(report.checks.find((check) => check.id === 'display')?.status).toBe('skip')
    expect(report.checks.find((check) => check.id === 'app_root')?.status).toBe('skip')
    expect(report.checks.find((check) => check.id === 'eval_policy')?.message).toContain('renderer')
    expect(report.checks.find((check) => check.id === 'project_runtime')?.status).toBe('skip')
    expect(report.runtime.server).toMatchObject({ core: '0.3.0', electron: '42.6.2' })
  })

  it('appends exact server-configuration validation and makes its failure blocking', async () => {
    const report = await runDoctorChecks(
      {
        allowEvalMain: false,
        allowEvalRenderer: false,
        serverConfiguration: {
          ok: false,
          message: 'Server configuration is invalid: plugin missing',
          code: 'PLUGIN_LOAD_FAILED',
          hint: 'Install the selected plugin.',
          details: {
            spec: 'production',
            resolved_spec: '@electron-stagewright/plugin-production',
          },
        },
      },
      READY_DEPS,
    )

    expect(report.ok).toBe(false)
    expect(report.checks.at(-1)).toEqual({
      id: 'server_config',
      status: 'fail',
      message: 'Server configuration is invalid: plugin missing',
      code: 'PLUGIN_LOAD_FAILED',
      hint: 'Install the selected plugin.',
      details: {
        spec: 'production',
        resolved_spec: '@electron-stagewright/plugin-production',
      },
    })
  })

  it.each(['darwin', 'win32'] as const)(
    'skips the Linux display preflight on %s',
    async (platform) => {
      const report = await runDoctorChecks(
        { allowEvalMain: false, allowEvalRenderer: false },
        { ...READY_DEPS, platform },
      )

      expect(report.ok).toBe(true)
      expect(report.checks.find((check) => check.id === 'display')?.status).toBe('skip')
    },
  )

  it('fails independently for an old Node, missing Electron, Linux display, and bad paths', async () => {
    const report = await runDoctorChecks(
      {
        appRoot: '/missing-root',
        screenshotDir: '/not-a-directory',
        allowEvalMain: false,
        allowEvalRenderer: false,
      },
      {
        nodeVersion: 'v20.20.2',
        platform: 'linux',
        env: {},
        resolvePackage: async (name) => {
          if (name === 'electron') throw new Error('Cannot find package electron')
        },
        inspectDirectory: async (path) => (path === '/missing-root' ? 'missing' : 'not_directory'),
      },
    )

    expect(report.ok).toBe(false)
    expect(
      report.checks.filter((check) => check.status === 'fail').map((check) => check.id),
    ).toEqual(['node', 'electron', 'display', 'app_root', 'screenshot_dir'])
    const electronHint = report.checks.find((check) => check.id === 'electron')?.hint
    expect(electronHint).toContain('--package electron')
    expect(electronHint).toContain('install-electron')
    expect(electronHint).toContain('pnpm exec install-electron')
  })

  it.each(['playwright', 'electron'] as const)(
    'reports a project %s copy without inferring how the server was started',
    async (peer) => {
      const report = await runDoctorChecks(
        { allowEvalMain: false, allowEvalRenderer: false },
        {
          ...READY_DEPS,
          resolvePackage: async (name) => {
            if (name === peer) throw new Error(`Cannot find module '${peer}/package.json'`)
          },
          findProjectCopy: (name) => (name === peer ? `/work/app/node_modules/${peer}` : undefined),
        },
      )

      const check = report.checks.find((check) => check.id === peer)
      expect(report.ok).toBe(false)
      expect(check?.status).toBe('fail')
      expect(check?.hint).toContain(`/work/app/node_modules/${peer}`)
      expect(check?.hint).toContain('not resolvable by the server')
      expect(check?.hint).toContain(NPX_PREFIX_REMEDY)
      expect(check?.hint).toContain('in every npx command for this server')
      expect(check?.hint).not.toContain('npx reused')
      expect(check?.details).toEqual({ project_copy: `/work/app/node_modules/${peer}` })
      expect(
        report.checks.find(
          (other) => other.id === (peer === 'electron' ? 'playwright' : 'electron'),
        )?.status,
      ).toBe('pass')
    },
  )

  it('keeps the generic peer hint when the project has no copy either', async () => {
    const report = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      {
        ...READY_DEPS,
        resolvePackage: async () => {
          throw new Error('Cannot find module')
        },
        findProjectCopy: () => undefined,
      },
    )

    const playwright = report.checks.find((check) => check.id === 'playwright')
    expect(playwright?.hint).toContain('--package playwright@<version>')
    expect(playwright?.hint).not.toContain('reused')
    expect(playwright?.details).toBeUndefined()
  })

  it('checks optional peers through package metadata without importing their entry points', async () => {
    const report = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      {
        ...READY_DEPS,
        resolvePackage: async (name) => {
          expect(name).toBe('playwright')
        },
      },
    )

    expect(report.checks.find((check) => check.id === 'playwright')?.status).toBe('pass')
  })

  it('requires only readable app roots but writable screenshot directories', async () => {
    const writableRequirements: boolean[] = []
    const report = await runDoctorChecks(
      {
        appRoot: '/read-only-app',
        screenshotDir: '/captures',
        allowEvalMain: false,
        allowEvalRenderer: false,
      },
      {
        ...READY_DEPS,
        inspectDirectory: async (_path, requireWritable) => {
          writableRequirements.push(requireWritable)
          return 'accessible'
        },
      },
    )

    expect(report.ok).toBe(true)
    expect(writableRequirements).toEqual([false, true])
  })

  it('warns about a target Electron ABI mismatch only when native addons are present', async () => {
    const report = await runDoctorChecks(
      {
        appRoot: '/app',
        allowEvalMain: false,
        allowEvalRenderer: false,
      },
      {
        ...READY_DEPS,
        resolveProjectElectron: async () => ({
          ok: true as const,
          electron: {
            executablePath: '/app/node_modules/electron/dist/electron',
            packageJsonPath: '/app/node_modules/electron/package.json',
            version: '42.3.0',
          },
        }),
        readDeclaredElectronVersion: async () => '42.3.0',
        probeElectronRuntime: async () => ({
          electron: '42.3.0',
          node: '24.18.0',
          v8: '14.8.0-electron.0',
          nodeModuleVersion: '137',
        }),
        inventoryNativeAddons: async () => ({
          paths: ['node_modules/native-addon/build/Release/addon.node'],
          truncated: false,
        }),
      },
    )

    expect(report.ok).toBe(true)
    expect(report.checks.find((check) => check.id === 'project_runtime')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('NODE_MODULE_VERSION'),
      hint: expect.stringContaining('app-local Electron'),
    })
    expect(report.runtime.project).toMatchObject({
      declaredElectron: '42.3.0',
      installedElectron: '42.3.0',
      target: { nodeModuleVersion: '137' },
      nativeAddons: { paths: ['node_modules/native-addon/build/Release/addon.node'] },
    })
  })

  it('treats a missing server Electron as a warning when the project Electron resolves', async () => {
    const projectDeps = {
      ...READY_DEPS,
      resolvePackage: async (name: 'playwright' | 'electron') => {
        if (name === 'electron') throw new Error('Cannot find package electron')
      },
      resolveProjectElectron: async () => ({
        ok: true as const,
        electron: {
          executablePath: '/app/node_modules/electron/dist/electron',
          packageJsonPath: '/app/node_modules/electron/package.json',
          version: '44.9.1',
        },
      }),
      readDeclaredElectronVersion: async () => '44.9.1',
      probeElectronRuntime: async () => ({
        electron: '44.9.1',
        node: '24.22.0',
        v8: '15.2.124.43-electron.0',
        nodeModuleVersion: '149',
      }),
      inventoryNativeAddons: async () => ({ paths: [], truncated: false }),
    }
    const opts = { allowEvalMain: false, allowEvalRenderer: false }

    const withRoot = await runDoctorChecks({ ...opts, appRoot: '/app' }, projectDeps)
    expect(withRoot.ok).toBe(true)
    expect(withRoot.checks.find((check) => check.id === 'electron')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('Launches use the project Electron'),
      hint: expect.stringContaining('runtime:"server"'),
    })

    const withoutRoot = await runDoctorChecks(opts, projectDeps)
    expect(withoutRoot.ok).toBe(false)
    expect(withoutRoot.checks.find((check) => check.id === 'electron')?.status).toBe('fail')

    const unresolved = await runDoctorChecks(
      { ...opts, appRoot: '/app' },
      {
        ...projectDeps,
        resolveProjectElectron: async () => ({ ok: false as const, message: 'no electron' }),
      },
    )
    expect(unresolved.ok).toBe(false)
    expect(unresolved.checks.find((check) => check.id === 'electron')?.status).toBe('fail')

    const broken = await runDoctorChecks(
      { ...opts, appRoot: '/app' },
      {
        ...projectDeps,
        probeElectronRuntime: async () => {
          throw new Error('probe crashed')
        },
      },
    )
    expect(broken.ok).toBe(false)
    expect(broken.checks.find((check) => check.id === 'electron')?.status).toBe('fail')
  })

  it('keeps doctor diagnostic-only when the app-root Electron resolution fails', async () => {
    const report = await runDoctorChecks(
      {
        appRoot: '/app',
        allowEvalMain: false,
        allowEvalRenderer: false,
      },
      {
        ...READY_DEPS,
        resolveProjectElectron: async () => ({
          ok: false as const,
          message: 'Electron is missing',
        }),
        inventoryNativeAddons: async () => ({ paths: [], truncated: false }),
      },
    )

    expect(report.ok).toBe(true)
    expect(report.checks.find((check) => check.id === 'project_runtime')).toMatchObject({
      status: 'warn',
      message: 'Electron is missing',
    })
    expect(report.runtime.project).toEqual({ nativeAddons: { paths: [], truncated: false } })
  })

  it('keeps doctor diagnostic-only when target inspection dependencies throw', async () => {
    const report = await runDoctorChecks(
      {
        appRoot: '/app',
        allowEvalMain: false,
        allowEvalRenderer: false,
      },
      {
        ...READY_DEPS,
        resolveProjectElectron: async () => {
          throw new Error('resolver failure')
        },
        inventoryNativeAddons: async () => {
          throw new Error('inventory failure')
        },
      },
    )

    expect(report.ok).toBe(true)
    expect(report.checks.find((check) => check.id === 'project_runtime')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('resolver failure'),
    })
    expect(report.runtime.project).toMatchObject({
      nativeAddons: { paths: [], truncated: true },
      nativeAddonInventoryError: 'inventory failure',
    })
  })

  it('warns when a resolved target Electron cannot be probed', async () => {
    const report = await runDoctorChecks(
      {
        appRoot: '/app',
        allowEvalMain: false,
        allowEvalRenderer: false,
      },
      {
        ...READY_DEPS,
        resolveProjectElectron: async () => ({
          ok: true as const,
          electron: {
            executablePath: '/app/node_modules/electron/dist/electron',
            packageJsonPath: '/app/node_modules/electron/package.json',
          },
        }),
        probeElectronRuntime: async () => {
          throw new Error('not executable')
        },
        inventoryNativeAddons: async () => ({ paths: [], truncated: false }),
      },
    )

    expect(report.ok).toBe(true)
    expect(report.checks.find((check) => check.id === 'project_runtime')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('fixed runtime probe failed: not executable'),
    })
  })

  it.each([
    ['1.63.0', 'warn'],
    ['1.64.0', 'warn'],
    ['1.64.1-beta.1', 'warn'],
    ['1.64.1', 'pass'],
    ['1.66.0', 'pass'],
  ] as const)(
    'reports Playwright %s as %s against the 1.64.1 unnavigated-window fix floor',
    async (playwrightVersion, status) => {
      const report = await runDoctorChecks(
        { allowEvalMain: false, allowEvalRenderer: false },
        {
          ...READY_DEPS,
          serverRuntime: async () => ({
            ...(await READY_DEPS.serverRuntime()),
            playwright: playwrightVersion,
          }),
        },
      )

      expect(report.ok).toBe(true)
      const check = report.checks.find((entry) => entry.id === 'playwright')
      expect(check?.status).toBe(status)
      if (status === 'warn') {
        expect(check?.message).toContain('1.64.1')
        expect(check?.hint).toContain('1.66.0')
        expect(check?.details).toEqual({ version: playwrightVersion, min_recommended: '1.64.1' })
      } else {
        expect(check?.details).toEqual({ version: playwrightVersion })
      }
    },
  )

  it('preserves base metadata and details when applying the Playwright version check', () => {
    const base = {
      id: 'playwright' as const,
      status: 'pass' as const,
      message: 'playwright is resolvable by the server process.',
      details: { project_copy: '/work/app/node_modules/playwright' },
    }

    const warned = applyPlaywrightVersionCheck(base, '1.63.0')
    expect(warned).toMatchObject({
      id: 'playwright',
      status: 'warn',
      details: {
        project_copy: '/work/app/node_modules/playwright',
        version: '1.63.0',
        min_recommended: '1.64.1',
      },
    })

    const passed = applyPlaywrightVersionCheck(base, '1.66.0')
    expect(passed).toEqual({
      ...base,
      details: {
        project_copy: '/work/app/node_modules/playwright',
        version: '1.66.0',
      },
    })

    const unknownVersion = applyPlaywrightVersionCheck(base, undefined)
    expect(unknownVersion).toBe(base)
  })

  it('tailors the ELECTRON_RUN_AS_NODE warning for Playwright >= 1.66.0, < 1.66.0, and unknown versions', async () => {
    const withFix = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      { ...READY_DEPS, env: { ELECTRON_RUN_AS_NODE: '1' } },
    )
    expect(withFix.ok).toBe(true)
    expect(withFix.checks.find((check) => check.id === 'electron_env')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('Playwright 1.66.0 strips it during electron_launch'),
      hint: expect.stringContaining('do not unset it globally'),
      details: {
        variable: 'ELECTRON_RUN_AS_NODE',
        playwright: '1.66.0',
        playwright_strips_var: true,
      },
    })

    const olderPlaywright = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      {
        ...READY_DEPS,
        env: { ELECTRON_RUN_AS_NODE: '1' },
        serverRuntime: async () => ({
          ...(await READY_DEPS.serverRuntime()),
          playwright: '1.65.0',
        }),
      },
    )
    expect(olderPlaywright.ok).toBe(true)
    expect(olderPlaywright.checks.find((check) => check.id === 'electron_env')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('Playwright 1.65.0 (< 1.66.0) inherits it'),
      hint: expect.stringContaining('Upgrade to playwright >= 1.66.0'),
      details: {
        variable: 'ELECTRON_RUN_AS_NODE',
        playwright: '1.65.0',
        playwright_strips_var: false,
      },
    })

    const unknownPlaywright = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      {
        ...READY_DEPS,
        env: { ELECTRON_RUN_AS_NODE: '1' },
        serverRuntime: async () => {
          const runtime = await READY_DEPS.serverRuntime()
          return {
            core: runtime.core,
            node: runtime.node,
            v8: runtime.v8,
            nodeModuleVersion: runtime.nodeModuleVersion,
            electron: runtime.electron,
            electronRuntime: runtime.electronRuntime,
          }
        },
      },
    )
    expect(unknownPlaywright.ok).toBe(true)
    expect(unknownPlaywright.checks.find((check) => check.id === 'electron_env')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('Playwright releases older than 1.66.0 inherit it'),
      hint: expect.stringContaining('Upgrade to playwright >= 1.66.0'),
      details: { variable: 'ELECTRON_RUN_AS_NODE' },
    })

    const clean = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      { ...READY_DEPS, env: {} },
    )
    expect(clean.ok).toBe(true)
    expect(clean.checks.find((check) => check.id === 'electron_env')?.status).toBe('pass')

    const empty = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      { ...READY_DEPS, env: { ELECTRON_RUN_AS_NODE: '' } },
    )
    expect(empty.ok).toBe(true)
    expect(empty.checks.find((check) => check.id === 'electron_env')?.status).toBe('pass')
  })

  it('matches ELECTRON_RUN_AS_NODE case-insensitively on Windows only', async () => {
    const winWarn = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      { ...READY_DEPS, platform: 'win32', env: { electron_run_as_node: '1' } },
    )
    expect(winWarn.checks.find((check) => check.id === 'electron_env')).toMatchObject({
      status: 'warn',
      details: { variable: 'ELECTRON_RUN_AS_NODE' },
    })

    const winEmpty = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      { ...READY_DEPS, platform: 'win32', env: { electron_run_as_node: '' } },
    )
    expect(winEmpty.checks.find((check) => check.id === 'electron_env')?.status).toBe('pass')

    const posixLowercase = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      { ...READY_DEPS, platform: 'darwin', env: { electron_run_as_node: '1' } },
    )
    expect(posixLowercase.checks.find((check) => check.id === 'electron_env')?.status).toBe('pass')
  })

  it('warns when server Playwright >= 1.66 is paired with server Electron < 32', async () => {
    const report = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      {
        ...READY_DEPS,
        serverRuntime: async () => ({
          core: '0.11.0',
          node: 'v26.15.0',
          playwright: '1.66.0',
          electron: '31.7.7',
          electronRuntime: {
            electron: '31.7.7',
            node: '20.15.1',
            v8: '12.6.228.30-electron.0',
            nodeModuleVersion: '125',
          },
        }),
      },
    )

    expect(report.ok).toBe(true)
    expect(report.checks.find((check) => check.id === 'electron')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('Playwright 1.66.0 requires Electron >= 32.0.0'),
      hint: expect.stringContaining('playwright@1.65.x'),
      details: {
        reason: 'playwright_requires_electron_32',
        playwright_version: '1.66.0',
        electron_version: '31.7.7',
      },
    })
  })

  it('warns on project_runtime when Playwright >= 1.66 is paired with project Electron < 32', async () => {
    const report = await runDoctorChecks(
      {
        appRoot: '/app',
        allowEvalMain: false,
        allowEvalRenderer: false,
      },
      {
        ...READY_DEPS,
        serverRuntime: async () => ({
          core: '0.11.0',
          node: 'v26.15.0',
          playwright: '1.66.0',
          electron: '42.11.10',
          electronRuntime: {
            electron: '42.11.10',
            node: '24.18.0',
            v8: '14.8.0-electron.0',
            nodeModuleVersion: '146',
          },
        }),
        resolveProjectElectron: async () => ({
          ok: true as const,
          electron: {
            executablePath: '/app/node_modules/electron/dist/electron',
            packageJsonPath: '/app/node_modules/electron/package.json',
            version: '31.7.7',
          },
        }),
        readDeclaredElectronVersion: async () => '31.7.7',
        probeElectronRuntime: async () => ({
          electron: '31.7.7',
          node: '20.15.1',
          v8: '12.6.228.30-electron.0',
          nodeModuleVersion: '125',
        }),
        inventoryNativeAddons: async () => ({ paths: [], truncated: false }),
      },
    )

    expect(report.ok).toBe(true)
    expect(report.checks.find((check) => check.id === 'electron')?.status).toBe('pass')
    expect(report.checks.find((check) => check.id === 'project_runtime')).toMatchObject({
      status: 'warn',
      message: expect.stringContaining('Playwright 1.66.0 requires Electron >= 32.0.0'),
      hint: expect.stringContaining('playwright@1.65.x'),
      details: {
        reason: 'playwright_requires_electron_32',
        playwright_version: '1.66.0',
        electron_version: '31.7.7',
      },
    })
  })

  it.each([
    ['1.65.0', '31.7.7'],
    ['1.66.0', '32.0.0'],
  ])(
    'does not warn for compatible pair Playwright %s + Electron %s',
    async (playwright, electron) => {
      const report = await runDoctorChecks(
        {
          appRoot: '/app',
          allowEvalMain: false,
          allowEvalRenderer: false,
        },
        {
          ...READY_DEPS,
          serverRuntime: async () => ({
            core: '0.11.0',
            node: 'v26.15.0',
            playwright,
            electron,
            electronRuntime: {
              electron,
              node: '20.16.0',
              v8: '12.8.0-electron.0',
              nodeModuleVersion: '128',
            },
          }),
          resolveProjectElectron: async () => ({
            ok: true as const,
            electron: {
              executablePath: '/app/node_modules/electron/dist/electron',
              packageJsonPath: '/app/node_modules/electron/package.json',
              version: electron,
            },
          }),
          readDeclaredElectronVersion: async () => electron,
          probeElectronRuntime: async () => ({
            electron,
            node: '20.16.0',
            v8: '12.8.0-electron.0',
            nodeModuleVersion: '128',
          }),
          inventoryNativeAddons: async () => ({ paths: [], truncated: false }),
        },
      )

      expect(report.ok).toBe(true)
      expect(report.checks.find((check) => check.id === 'electron')?.status).toBe('pass')
      expect(report.checks.find((check) => check.id === 'project_runtime')?.status).toBe('pass')
    },
  )

  it('skips the server Electron compat warning when a project Electron runtime resolves', async () => {
    const serverWithOldElectron = async () => ({
      core: '0.11.0',
      node: 'v26.15.0',
      playwright: '1.66.0',
      electron: '31.7.7',
      electronRuntime: {
        electron: '31.7.7',
        node: '20.15.1',
        v8: '12.6.228.30-electron.0',
        nodeModuleVersion: '125',
      },
    })

    const compatibleProject = await runDoctorChecks(
      { appRoot: '/app', allowEvalMain: false, allowEvalRenderer: false },
      {
        ...READY_DEPS,
        serverRuntime: serverWithOldElectron,
        resolveProjectElectron: async () => ({
          ok: true as const,
          electron: {
            executablePath: '/app/node_modules/electron/dist/electron',
            packageJsonPath: '/app/node_modules/electron/package.json',
            version: '32.0.0',
          },
        }),
        readDeclaredElectronVersion: async () => '32.0.0',
        probeElectronRuntime: async () => ({
          electron: '32.0.0',
          node: '20.16.0',
          v8: '12.8.0-electron.0',
          nodeModuleVersion: '128',
        }),
        inventoryNativeAddons: async () => ({ paths: [], truncated: false }),
      },
    )
    expect(compatibleProject.ok).toBe(true)
    expect(compatibleProject.checks.find((check) => check.id === 'electron')?.status).toBe('pass')
    expect(compatibleProject.checks.find((check) => check.id === 'project_runtime')?.status).toBe(
      'pass',
    )

    const incompatibleProject = await runDoctorChecks(
      { appRoot: '/app', allowEvalMain: false, allowEvalRenderer: false },
      {
        ...READY_DEPS,
        serverRuntime: serverWithOldElectron,
        resolveProjectElectron: async () => ({
          ok: true as const,
          electron: {
            executablePath: '/app/node_modules/electron/dist/electron',
            packageJsonPath: '/app/node_modules/electron/package.json',
            version: '31.7.7',
          },
        }),
        readDeclaredElectronVersion: async () => '31.7.7',
        probeElectronRuntime: async () => ({
          electron: '31.7.7',
          node: '20.15.1',
          v8: '12.6.228.30-electron.0',
          nodeModuleVersion: '125',
        }),
        inventoryNativeAddons: async () => ({ paths: [], truncated: false }),
      },
    )
    expect(incompatibleProject.ok).toBe(true)
    expect(incompatibleProject.checks.find((check) => check.id === 'electron')?.status).toBe('pass')
    expect(
      incompatibleProject.checks.find((check) => check.id === 'project_runtime'),
    ).toMatchObject({
      status: 'warn',
      details: {
        reason: 'playwright_requires_electron_32',
        playwright_version: '1.66.0',
        electron_version: '31.7.7',
      },
    })
  })

  it('warns offline when server Electron is behind defaultElectronPin on the same major line', async () => {
    const report = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      {
        ...READY_DEPS,
        defaultElectronPin: '45.8.0',
        serverRuntime: async () => ({
          ...(await READY_DEPS.serverRuntime()),
          electron: '45.6.0',
          electronRuntime: {
            electron: '45.6.0',
            node: '24.18.0',
            v8: '14.8.0-electron.0',
            nodeModuleVersion: '146',
          },
        }),
      },
    )

    expect(report.ok).toBe(true)
    const check = report.checks.find((item) => item.id === 'electron')
    expect(check).toMatchObject({
      status: 'warn',
      details: {
        reason: 'electron_behind_default_pin',
        electron_version: '45.6.0',
        default_electron_pin: '45.8.0',
      },
    })
    expect(check?.message).toContain('45.6.0')
    expect(check?.message).toContain('45.8.0')
    expect(check?.hint).toContain('electron@45.8.0')
  })

  it('warns when server Electron is a prerelease behind defaultElectronPin or only manifest version is available', async () => {
    const prereleaseReport = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      {
        ...READY_DEPS,
        defaultElectronPin: '45.8.0',
        serverRuntime: async () => ({
          core: '0.13.0',
          node: 'v26.15.0',
          playwright: '1.66.0',
          electron: '45.8.0-beta.1',
        }),
      },
    )

    expect(prereleaseReport.ok).toBe(true)
    expect(prereleaseReport.checks.find((item) => item.id === 'electron')).toMatchObject({
      status: 'warn',
      details: {
        reason: 'electron_behind_default_pin',
        electron_version: '45.8.0-beta.1',
        default_electron_pin: '45.8.0',
      },
    })
  })

  it.each([
    ['equal on same major', '45.8.0', '45.8.0'],
    ['ahead on same major', '45.9.0', '45.8.0'],
    ['prerelease of newer minor on same major', '45.9.0-beta.1', '45.8.0'],
    ['different lower major line', '44.13.3', '45.8.0'],
    ['different higher major line', '46.0.0', '45.8.0'],
    ['prerelease default pin', '45.7.0', '45.8.0-beta.1'],
    ['missing server electron version', undefined, '45.8.0'],
  ] as const)(
    'passes without pin-freshness warning for %s (%s vs %s)',
    async (_label, serverElectron, defaultElectronPin) => {
      const report = await runDoctorChecks(
        { allowEvalMain: false, allowEvalRenderer: false },
        {
          ...READY_DEPS,
          defaultElectronPin,
          serverRuntime: async () => ({
            core: '0.13.0',
            node: 'v26.15.0',
            playwright: '1.66.0',
            ...(serverElectron !== undefined ? { electron: serverElectron } : {}),
          }),
        },
      )

      expect(report.ok).toBe(true)
      expect(report.checks.find((item) => item.id === 'electron')?.status).toBe('pass')
    },
  )

  it('skips the pin-freshness warning when --app-root resolves a project Electron', async () => {
    const report = await runDoctorChecks(
      { appRoot: '/app', allowEvalMain: false, allowEvalRenderer: false },
      {
        ...READY_DEPS,
        defaultElectronPin: '45.8.0',
        serverRuntime: async () => ({
          ...(await READY_DEPS.serverRuntime()),
          electron: '45.6.0',
          electronRuntime: {
            electron: '45.6.0',
            node: '24.18.0',
            v8: '14.8.0-electron.0',
            nodeModuleVersion: '146',
          },
        }),
        resolveProjectElectron: async () => ({
          ok: true as const,
          electron: {
            executablePath: '/app/node_modules/electron/dist/electron',
            packageJsonPath: '/app/node_modules/electron/package.json',
            version: '45.6.0',
          },
        }),
        readDeclaredElectronVersion: async () => '45.6.0',
        probeElectronRuntime: async () => ({
          electron: '45.6.0',
          node: '24.18.0',
          v8: '14.8.0-electron.0',
          nodeModuleVersion: '146',
        }),
        inventoryNativeAddons: async () => ({ paths: [], truncated: false }),
      },
    )

    expect(report.ok).toBe(true)
    expect(report.checks.find((item) => item.id === 'electron')?.status).toBe('pass')
  })

  it('defaults to DEFAULT_ELECTRON_PIN when defaultElectronPin is omitted', async () => {
    const [major] = DEFAULT_ELECTRON_PIN.split('.')
    const behindDefault = `${major}.0.0-alpha.0`

    const report = await runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      {
        ...READY_DEPS,
        serverRuntime: async () => ({
          core: '0.13.0',
          node: 'v26.15.0',
          playwright: '1.66.0',
          electron: behindDefault,
        }),
      },
    )

    expect(report.ok).toBe(true)
    expect(report.checks.find((item) => item.id === 'electron')).toMatchObject({
      status: 'warn',
      details: {
        reason: 'electron_behind_default_pin',
        electron_version: behindDefault,
        default_electron_pin: DEFAULT_ELECTRON_PIN,
      },
    })
  })
})

describe('isVersionAtLeast', () => {
  it.each([
    ['1.64.1', '1.64.1', true],
    ['1.64.1+build.1', '1.64.1', true],
    ['1.65.0-alpha.1', '1.64.1', true],
    ['1.64.1-beta.1', '1.64.1', false],
    ['1.64.0', '1.64.1', false],
    ['1.64.1-alpha.1', '1.64.1-beta.1', undefined],
    ['1.64.1', '1.64.1-beta.1', undefined],
    ['1.66.0', '1.64.1-beta.1', undefined],
    ['not-a-semver', '1.64.1', undefined],
    ['1.66.0', 'not-a-semver', undefined],
  ] as const)('compares %s against floor %s -> %s', (actual, floor, expected) => {
    expect(isVersionAtLeast(actual, floor)).toBe(expected)
  })
})
