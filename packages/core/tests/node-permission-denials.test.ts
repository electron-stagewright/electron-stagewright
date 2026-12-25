/**
 * A denial by Node's permission model must not be read as "missing", "unsigned" or "not installed".
 * The file calls are gated here, so each case runs without a restricted second process.
 */

import type * as NodeFs from 'node:fs'
import type * as NodeFsPromises from 'node:fs/promises'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { resolveDemoMain } from '../src/demo.js'
import { runDoctorChecks } from '../src/doctor.js'
import { runInit } from '../src/init.js'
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

  it('keeps a denial raised while launching', () => {
    expect(diagnoseLaunchError(readDenial).code).toBe('HOST_PERMISSION_DENIED')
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
    runInit({
      help: false,
      client: 'cursor',
      appRoot: DENIED,
      profile: 'essential',
      pluginSpecs: [],
      write: false,
      skipElectronInstall: true,
      json: true,
    }),
  ).rejects.toEqual(isDenial)
  await expect(
    resolveDemoMain({ loadManifest: async () => Promise.reject(readDenial) }),
  ).rejects.toEqual(isDenial)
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

describe('electron_doctor', () => {
  const run = (deps: Parameters<typeof runDoctorChecks>[1] = {}) =>
    runDoctorChecks(
      { allowEvalMain: false, allowEvalRenderer: false },
      {
        nodeVersion: 'v26.15.0',
        platform: 'darwin',
        env: {},
        resolvePackage: async () => {},
        serverRuntime: async () => ({ core: '0.0.0', node: 'v26.15.0' }),
        ...deps,
      },
    )
  const grant = (...scopes: string[]): void =>
    void Object.defineProperty(process, 'permission', {
      value: { has: (scope: string) => scopes.includes(scope) },
      configurable: true,
    })
  let original: PropertyDescriptor | undefined
  beforeEach(() => {
    original = Object.getOwnPropertyDescriptor(process, 'permission')
  })
  afterEach(() => {
    if (original === undefined) Reflect.deleteProperty(process, 'permission')
    else Object.defineProperty(process, 'permission', original)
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
    const hasCheck = async () => (await run()).checks.some(({ id }) => id === 'node_permission')
    expect(await hasCheck()).toBe(false)
    grant('child', 'net')
    expect(await hasCheck()).toBe(false)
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
