/**
 * A denial by Node's permission model must not be read as "missing", "unsigned" or "not installed".
 * The file calls are gated here, so each case runs without a restricted second process.
 */

import type * as NodeFs from 'node:fs'
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import type * as NodeFsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { cliFailureExitCode } from '../src/cli.js'
import { resolveDemoMain } from '../src/demo.js'
import { runDoctorChecks } from '../src/doctor.js'
import { buildElectronInstallerEnv, runInit } from '../src/init.js'
import { inspectDefaultElectron } from '../src/runtime/default-electron.js'
import { detectAppEntry } from '../src/runtime/detect-app-entry.js'
import { hostPermissionDenied } from '../src/runtime/node-permission.js'
import { inventoryNativeAddons } from '../src/runtime/project-electron.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { INTERACTION_TOOLS } from '../src/tools/interaction/index.js'
import { diagnoseLaunchError } from '../src/tools/lifecycle/diagnose.js'
import { inspectSignature } from '../src/tools/lifecycle/signature.js'
import { OBSERVE_TOOLS } from '../src/tools/observe/index.js'
import { PlaywrightElectronTransport } from '../src/transports/playwright-electron.js'
import { loadPlaywrightElectron } from '../src/transports/pw-launch.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

const DENIED = path.resolve('/denied')

const { gated } = vi.hoisted(() => {
  const refusal = (target: unknown): Error | undefined =>
    /^([A-Z]:)?[\\/]denied/i.test(String(target))
      ? Object.assign(
          new Error(
            'Access to this API has been restricted. Use --allow-fs-read to manage permissions.',
          ),
          { code: 'ERR_ACCESS_DENIED', permission: 'FileSystemRead', resource: String(target) },
        )
      : undefined
  const gated = <Module extends object>(
    module: Module,
    names: readonly (keyof Module)[],
    refuse: (error: Error) => unknown,
  ): Module =>
    Object.assign(
      { ...module },
      Object.fromEntries(
        names.map((name) => [
          name,
          (...args: unknown[]) => {
            const error = refusal(args[0])
            if (error !== undefined) return refuse(error)
            return (module[name] as (...rest: unknown[]) => unknown)(...args)
          },
        ]),
      ),
    )
  return { gated }
})

vi.mock('node:fs', async (original) =>
  gated(await original<typeof NodeFs>(), ['statSync'], (error) => {
    throw error
  }),
)
vi.mock('node:fs/promises', async (original) =>
  gated(
    await original<typeof NodeFsPromises>(),
    ['access', 'readdir', 'readFile', 'stat'],
    (error) => Promise.reject(error),
  ),
)

function denial(permission: string | undefined, flag: string, resource?: string): Error {
  return Object.assign(
    new Error(`Access to this API has been restricted. Use ${flag} to manage permissions.`),
    { code: 'ERR_ACCESS_DENIED', permission, resource },
  )
}

const readDenial = denial('FileSystemRead', '--allow-fs-read', path.join(DENIED, 'file'))
const isDenial = expect.objectContaining({ code: 'ERR_ACCESS_DENIED' })

describe('hostPermissionDenied', () => {
  it.each([
    ['ChildProcess', '--allow-child-process', 'codesign'],
    // Node gives no `permission` for a refused socket.
    [undefined, '--allow-net', undefined],
    ['WorkerThreads', '--allow-worker', ''],
  ])('names the flag for a refused %s capability', (permission, flag, resource) => {
    expect(hostPermissionDenied(denial(permission, flag, resource))).toMatchObject({
      code: 'HOST_PERMISSION_DENIED',
      details: { missing_flags: [flag] },
    })
  })

  it('does not offer a refused path as a grant, because the caller may have chosen it', () => {
    const { message, details } = hostPermissionDenied(readDenial)
    expect(message).toContain(path.join(DENIED, 'file'))
    expect(details).toEqual({
      permission: 'FileSystemRead',
      resource: path.join(DENIED, 'file'),
    })
  })
})

describe('launching under the permission model', () => {
  it('names the path Playwright may not read, instead of calling it uninstalled', async () => {
    const wsl = '/proc/sys/fs/binfmt_misc/WSLInterop'
    await expect(
      loadPlaywrightElectron({
        importPlaywright: async () => {
          throw denial('FileSystemRead', '--allow-fs-read', wsl)
        },
      }),
    ).rejects.toMatchObject({
      code: 'HOST_PERMISSION_DENIED',
      message: expect.stringContaining(wsl),
      details: { resource: wsl, missing_flags: [`--allow-fs-read=${wsl}`] },
    })
  })

  it('keeps a denial raised while launching', async () => {
    const transport = new PlaywrightElectronTransport({
      loadElectron: async () => ({ launch: async () => Promise.reject(readDenial) }),
    })
    const error: unknown = await transport.launch({ appPath: '/app/main.js' }).catch((err) => err)
    expect(diagnoseLaunchError(error).code).toBe('HOST_PERMISSION_DENIED')
  })

  it.each([
    ['package', { resolveElectronPackageJson: () => path.join(DENIED, 'package.json') }],
    [
      'binary',
      {
        resolveElectronPackageJson: () => path.join(DENIED, 'package.json'),
        readFile: async () => 'electron',
      },
    ],
    [
      'resolution',
      {
        resolveElectronPackageJson: () => {
          throw readDenial
        },
      },
    ],
  ])('does not report an unreadable Electron %s as missing', async (_name, deps) => {
    await expect(inspectDefaultElectron({ env: {}, ...deps })).rejects.toEqual(isDenial)
  })
})

it('reports a signature it could not check as unknown', async () => {
  await expect(
    inspectSignature('/Applications/App.app', {
      platform: 'darwin',
      verify: async () => {
        throw denial('ChildProcess', '--allow-child-process', 'codesign')
      },
    }),
  ).resolves.toEqual({
    status: 'unknown',
    detail: expect.stringContaining('--allow-child-process'),
  })
})

it('does not treat an unreadable project as an empty or absent one', async () => {
  expect(() => detectAppEntry(DENIED)).toThrow(isDenial)
  await expect(inventoryNativeAddons(DENIED)).rejects.toEqual(isDenial)
  await expect(
    resolveDemoMain({ loadManifest: async () => Promise.reject(readDenial) }),
  ).rejects.toMatchObject({
    code: 'HOST_PERMISSION_DENIED',
    message: expect.stringContaining(path.join(DENIED, 'file')),
  })
})

it.each([
  ['electron_set_files', { selector: '#file', paths: [path.join(DENIED, 'a.txt')] }],
  ['electron_drop_file', { selector: '#zone', paths: [path.join(DENIED, 'a.txt')] }],
])('%s reports a refused file as a denial, not as a missing file', async (tool, args) => {
  const sessions = new SessionManager()
  sessions.register(new FakeTransport(), new FakeSession({ id: 'sess' }))
  const dispatcher = new Dispatcher({ sessions, snapshots: new SnapshotStore() })
  dispatcher.registerAll(INTERACTION_TOOLS)
  const refused = await dispatcher.dispatch(tool, args)
  expect(refused, JSON.stringify(refused)).toMatchObject({
    code: 'HOST_PERMISSION_DENIED',
    details: { permission: 'FileSystemRead', resource: path.join(DENIED, 'a.txt') },
  })
})

/** Stub the permission model. Restored after each test. */
function stubPermission(has: (scope: string, target?: string) => boolean): void {
  Object.defineProperty(process, 'permission', { value: { has }, configurable: true })
}
const originalPermission = Object.getOwnPropertyDescriptor(process, 'permission')
const originalExecArgv = [...process.execArgv]
const originalNodeOptions = process.env['NODE_OPTIONS']
afterEach(() => {
  process.execArgv.splice(0, process.execArgv.length, ...originalExecArgv)
  if (originalPermission === undefined) Reflect.deleteProperty(process, 'permission')
  else Object.defineProperty(process, 'permission', originalPermission)
  if (originalNodeOptions === undefined) delete process.env['NODE_OPTIONS']
  else process.env['NODE_OPTIONS'] = originalNodeOptions
})

describe('init', () => {
  const options = {
    help: false,
    client: 'cursor',
    profile: 'essential',
    pluginSpecs: [],
    write: false,
    skipElectronInstall: false,
    json: true,
  } as const

  it('names a refused app root and keeps the usage exit code', async () => {
    const error: unknown = await runInit({ ...options, appRoot: DENIED }).catch((err) => err)
    expect(error).toMatchObject({ message: expect.stringContaining(DENIED) })
    expect(error).toMatchObject({ message: expect.stringContaining('--allow-fs-read') })
    expect(cliFailureExitCode(error)).toBe(2)
  })

  it('still reports when it may not inspect Electron, and names the refused path', async () => {
    const doctor = { ok: true, checks: [], runtime: { server: { core: '0.0.0', node: 'v26' } } }
    const report = await runInit(
      { ...options, appRoot: path.resolve('.') },
      {
        inspectDefaultElectron: async () => Promise.reject(readDenial),
        runDoctorChecks: async () => doctor,
      },
    )
    expect(report).toMatchObject({
      doctor,
      electronProvision: 'skipped',
      electronProvisionMessage: expect.stringContaining(path.join(DENIED, 'file')),
    })
  })

  it('keeps the installer restricted, then lets doctor start Electron', async () => {
    stubPermission(() => true)
    process.execArgv.splice(0, process.execArgv.length, '--permission', '--allow-net')
    const seen: Record<string, string[]> = {}
    await runInit(
      { ...options, appRoot: path.resolve('.') },
      {
        inspectDefaultElectron: async () => ({
          ok: false,
          reason: 'binary_missing',
          message: 'binary missing',
        }),
        installElectronBinary: async () => {
          seen['installer'] = [...process.execArgv]
        },
        runDoctorChecks: async () => {
          seen['doctor'] = [...process.execArgv]
          return { ok: true, checks: [], runtime: { server: { core: '0.0.0', node: 'v26.15.0' } } }
        },
        writeStderr: () => {},
      },
    )
    expect(seen).toEqual({ installer: ['--permission', '--allow-net'], doctor: [] })
  })

  it('builds installer env without mutating input and handles CLI vs NODE_OPTIONS permissions', () => {
    const input: NodeJS.ProcessEnv = {
      NODE_OPTIONS: '--max-old-space-size=256 --permission --allow-fs-read=* --allow-env=FOO',
      KEEP: '1',
    }
    const cliEnforced = buildElectronInstallerEnv(input, {
      platform: 'linux',
      execArgv: ['--permission', '--allow-net'],
      supportsAllowEnv: false,
    })
    expect(cliEnforced).not.toBe(input)
    expect(input['NODE_OPTIONS']).toBe(
      '--max-old-space-size=256 --permission --allow-fs-read=* --allow-env=FOO',
    )
    expect(cliEnforced['NODE_OPTIONS']).toBe('--max-old-space-size=256')
    expect(cliEnforced['KEEP']).toBe('1')

    for (const execArgv of [['--allow-child-process'], ['--no-permission-audit']]) {
      const inherited = buildElectronInstallerEnv(
        { NODE_OPTIONS: '--permission --allow-fs-read=*' },
        { platform: 'linux', execArgv, supportsAllowEnv: false },
      )
      expect(inherited['NODE_OPTIONS']).toBe('--permission --allow-fs-read=*')
    }

    const strippedAllowEnv = buildElectronInstallerEnv(
      { NODE_OPTIONS: '--permission --allow-fs-read=* --allow-env=' },
      { platform: 'linux', execArgv: [], supportsAllowEnv: false },
    )
    expect(strippedAllowEnv['NODE_OPTIONS']).toBe('--permission --allow-fs-read=*')

    const keptAllowEnv = buildElectronInstallerEnv(
      { NODE_OPTIONS: '--permission --allow-fs-read=* --allow-env=FOO' },
      { platform: 'linux', execArgv: [], supportsAllowEnv: true },
    )
    expect(keptAllowEnv['NODE_OPTIONS']).toBe('--permission --allow-fs-read=* --allow-env=FOO')

    // Under CLI --permission, drop NODE_OPTIONS that starts with a non-option token so Node's
    // appended permission flags cannot be bypassed (including Windows mixed-case keys).
    for (const raw of ['foo', '-', '--permission foo', '--permission --allow-fs-read "" /tmp']) {
      const cleaned = buildElectronInstallerEnv(
        { NODE_OPTIONS: raw },
        { platform: 'linux', execArgv: ['--permission', '--allow-net'] },
      )
      expect('NODE_OPTIONS' in cleaned, raw).toBe(false)
    }

    const winCleaned = buildElectronInstallerEnv(
      { node_options: 'foo --max-old-space-size=256', NODE_OPTIONS: '--max-old-space-size=512' },
      { platform: 'win32', execArgv: ['--permission', '--allow-net'] },
    )
    expect('node_options' in winCleaned).toBe(false)
    expect(winCleaned['NODE_OPTIONS']).toBe('--max-old-space-size=512')
  })

  it('warns on stderr before provisioning and scrubs NODE_OPTIONS before doctor', async () => {
    const env: NodeJS.ProcessEnv = {
      NODE_OPTIONS: '--max-old-space-size=256 --permission --allow-net --allow-env=',
    }
    const stderrChunks: string[] = []
    let envAtProvision: string | undefined
    let envAtDoctor: string | undefined
    await runInit(
      { ...options, appRoot: path.resolve('.') },
      {
        platform: 'linux',
        env,
        inspectDefaultElectron: async () => ({
          ok: false,
          reason: 'binary_missing',
          message: 'binary missing',
        }),
        installElectronBinary: async () => {
          envAtProvision = env['NODE_OPTIONS']
        },
        runDoctorChecks: async () => {
          envAtDoctor = env['NODE_OPTIONS']
          return { ok: true, checks: [], runtime: { server: { core: '0.0.0', node: 'v26.15.0' } } }
        },
        writeStderr: (chunk) => {
          stderrChunks.push(chunk)
        },
      },
    )
    expect(stderrChunks[0]).toMatch(/^warning: .*--permission, --allow-net, --allow-env/)
    expect(stderrChunks.some((chunk) => chunk.includes('Provisioning Electron binary'))).toBe(true)
    expect(envAtProvision).toBe('--max-old-space-size=256 --permission --allow-net --allow-env=')
    expect(envAtDoctor).toBe('--max-old-space-size=256')
  })
})

describe('electron_doctor', () => {
  const run = (
    deps: Parameters<typeof runDoctorChecks>[1] = {},
    folders: { readonly appRoot?: string; readonly screenshotDir?: string } = {},
  ) =>
    runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false, ...folders },
      {
        nodeVersion: 'v26.15.0',
        platform: 'darwin',
        env: {},
        resolvePackage: async () => {},
        serverRuntime: async () => ({ core: '0.0.0', node: 'v26.15.0' }),
        ...deps,
      },
    )
  const grant = (...scopes: string[]): void => stubPermission((scope) => scopes.includes(scope))

  it('does not report a refused folder as missing', async () => {
    const { checks } = await run({}, { appRoot: DENIED, screenshotDir: DENIED })
    for (const id of ['app_root', 'screenshot_dir']) {
      expect(checks.find((check) => check.id === id)).toMatchObject({
        status: 'fail',
        code: 'HOST_PERMISSION_DENIED',
        message: expect.stringContaining(DENIED),
        hint: expect.stringContaining('--allow-fs-read'),
      })
    }
    expect(checks.find(({ id }) => id === 'project_runtime')?.hint).not.toMatch(/install/i)
  })

  describe('with a screenshot folder the operating system lets it write', () => {
    let folder: string
    beforeEach(async () => {
      folder = await mkdtemp(path.join(tmpdir(), 'sw-doctor-'))
    })
    afterEach(() => rm(folder, { recursive: true, force: true }))

    it.each([
      ['read only', (scope: string) => scope !== 'fs.write', 'fail'],
      // What Node leaves of a grant on a folder that did not exist when the server started.
      ['the folder but not its files', (_: string, target?: string) => target === folder, 'fail'],
      ['read and write', () => true, 'pass'],
    ])('grants for %s', async (_name, has, status) => {
      stubPermission((scope, target) => !scope.startsWith('fs.') || has(scope, target))
      const { checks } = await run({}, { screenshotDir: folder })
      expect(checks.find(({ id }) => id === 'screenshot_dir')).toMatchObject({ status })
    })
  })

  it('names the real folder to grant when the granted one is a link', async () => {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), 'sw-doctor-')))
    try {
      const link = path.join(base, 'link')
      await symlink(base, link, 'dir')
      stubPermission((_, target) => target === undefined || target.startsWith(link))
      const { checks } = await run({}, { appRoot: link })
      const check = checks.find(({ id }) => id === 'app_root')
      expect(check).toMatchObject({ status: 'fail', code: 'HOST_PERMISSION_DENIED' })
      expect(check?.hint).toContain(`--allow-fs-read for ${base}.`)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('does not blame the Electron binary when it may not start it', async () => {
    const { checks } = await run(
      {
        resolveProjectElectron: async () => ({
          ok: true,
          electron: { executablePath: '/app/electron', packageJsonPath: '/app/package.json' },
        }),
        probeElectronRuntime: async () => {
          throw denial('ChildProcess', '--allow-child-process', 'electron')
        },
      },
      { appRoot: path.resolve('.') },
    )
    expect(checks.find(({ id }) => id === 'project_runtime')?.hint).toContain(
      '--allow-child-process',
    )
  })

  it('asks for a grant, not an install, when a package may not be read', async () => {
    const report = await run({ resolvePackage: async () => Promise.reject(readDenial) })
    const check = report.checks.find(({ id }) => id === 'electron')
    expect(check).toMatchObject({ status: 'fail', message: expect.stringContaining(DENIED) })
    expect(check?.hint).not.toMatch(/install/i)
  })

  it.each([
    { scopes: [], ok: false, status: 'fail', missing: ['--allow-child-process', '--allow-net'] },
    { scopes: ['net'], ok: true, status: 'warn', missing: ['--allow-child-process'] },
  ])('reports $missing', async ({ scopes, ok, status, missing }) => {
    grant(...scopes)
    const report = await run()
    expect(report.ok).toBe(ok)
    expect(report.checks.at(-1)).toMatchObject({
      id: 'node_permission',
      status,
      details: { missing_flags: missing },
    })
  })

  it('adds no check when nothing is withheld', async () => {
    const hasCheck = async () =>
      (await run()).checks.some(
        ({ id }) => id === 'node_permission' || id === 'node_options_permission',
      )
    expect(await hasCheck()).toBe(false)
    grant('child', 'net')
    expect(await hasCheck()).toBe(false)
    const benign = await run({ env: { NODE_OPTIONS: '--max-old-space-size=512' } })
    expect(
      benign.checks.some(({ id }) => id === 'node_permission' || id === 'node_options_permission'),
    ).toBe(false)
  })

  it('reports node_options_permission warning for NODE_OPTIONS permission flags on POSIX and win32', async () => {
    const posix = await run({ env: { NODE_OPTIONS: '--permission --allow-fs-read=*' } })
    expect(posix.ok).toBe(true)
    expect(posix.checks.find(({ id }) => id === 'node_options_permission')).toMatchObject({
      id: 'node_options_permission',
      status: 'warn',
      details: { node_options_flags: ['--permission', '--allow-fs-read'] },
    })

    const win = await run({ platform: 'win32', env: { node_options: '--allow-env=' } })
    expect(win.ok).toBe(true)
    expect(win.checks.find(({ id }) => id === 'node_options_permission')).toMatchObject({
      id: 'node_options_permission',
      status: 'warn',
      details: { node_options_flags: ['--allow-env'] },
    })
  })

  it('keeps node_permission and node_options_permission as distinct checks when both apply', async () => {
    grant('child')
    const report = await run({ env: { NODE_OPTIONS: '--permission --allow-fs-read=*' } })
    expect(report.ok).toBe(false)
    expect(report.checks.find(({ id }) => id === 'node_permission')).toMatchObject({
      id: 'node_permission',
      status: 'fail',
      details: { missing_flags: ['--allow-net'] },
    })
    expect(report.checks.find(({ id }) => id === 'node_options_permission')).toMatchObject({
      id: 'node_options_permission',
      status: 'warn',
      details: { node_options_flags: ['--permission', '--allow-fs-read'] },
    })
  })
})

it('does not claim a screenshot replaced nothing when it may not look', async () => {
  const sessions = new SessionManager()
  sessions.register(
    new FakeTransport(),
    new FakeSession({
      id: 'sess',
      screenshotResult: Buffer.from('png'),
      windows: [{ id: 'w0', index: 0, title: 'Main', visible: true, focused: true }],
    }),
  )
  const dispatcher = new Dispatcher({ sessions, snapshots: new SnapshotStore() })
  dispatcher.registerAll(OBSERVE_TOOLS)
  expect(
    await dispatcher.dispatch('electron_screenshot', { path: path.join(DENIED, 'shot.png') }),
  ).toMatchObject({ code: 'HOST_PERMISSION_DENIED', details: { permission: 'FileSystemRead' } })
})
