/**
 * Unit tests for the credential-store switches: a launch that ends up with a test key must never
 * open the app's own profile, whatever switches the caller passes.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, sep } from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vite-plus/test'

import { ensureProfileDir, testProfileDir } from '../src/transports/credential-store.js'
import { CDPTransport, PlaywrightElectronTransport } from '../src/transports/index.js'
import { lastSwitchValue } from '../src/transports/launch-args.js'
import type { LaunchOptions } from '../src/transports/index.js'

const TEST_PROFILE = /[\\/]stagewright[\\/][0-9a-f]{12}$/
const root = realpathSync(mkdtempSync(join(tmpdir(), 'sw-credential-store-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const transports = ['playwright-electron', 'cdp'] as const

/** Launch through the real transport with a fake spawn and return the argv it was given. */
async function launchArgv(
  id: (typeof transports)[number],
  platform: NodeJS.Platform,
  opts: LaunchOptions,
  ensure?: (dir: string) => Promise<void>,
): Promise<{ argv: readonly string[] | undefined; error: unknown }> {
  let argv: readonly string[] | undefined
  const seam = ensure !== undefined ? { ensureProfileDir: ensure } : {}
  const transport =
    id === 'cdp'
      ? new CDPTransport({
          platform,
          ...seam,
          reserveLoopbackPort: async () => 9333,
          spawnProcess: (_command, args) => {
            argv = args
            throw new Error('argv captured')
          },
        })
      : new PlaywrightElectronTransport({
          platform,
          ...seam,
          loadElectron: async () => ({
            launch: async (launchOpts) => {
              argv = launchOpts.args ?? []
              throw new Error('argv captured')
            },
          }),
        })
  const target = id === 'cdp' ? { executablePath: '/opt/app/app' } : { appPath: '/abs/main.js' }
  const error = await transport.launch({ ...target, ...opts }).then(
    () => undefined,
    (cause: unknown) => cause,
  )
  return { argv, error }
}

/** How Chromium reads a switch on POSIX, written apart from the production reader. */
function chromiumValue(argv: readonly string[], name: string): string | undefined {
  const trimmed = argv.map((arg) => arg.replace(/^[ \t\n\r\v\f]+|[ \t\n\r\v\f]+$/g, ''))
  const end = trimmed.indexOf('--')
  return (end === -1 ? trimmed : trimmed.slice(0, end))
    .map((arg) => arg.replace(/^--?/, (dashes) => (dashes === '' ? '' : '\0')))
    .filter((arg) => arg === `\0${name}` || arg.startsWith(`\0${name}=`))
    .map((arg) => arg.slice(name.length + 2))
    .at(-1)
}

type Folder = 'test' | '/x' | 'none'

/** Folder each launch must use, as [macOS testing, macOS system, Linux testing, Linux system]. */
const MATRIX: readonly (readonly [readonly string[], Folder, Folder, Folder, Folder])[] = [
  [[], 'test', 'none', 'test', 'none'],
  [['--password-store=basic'], 'test', 'none', 'test', 'test'],
  [['--password-store=gnome-libsecret'], 'test', 'none', 'none', 'none'],
  [['-password-store=basic'], 'test', 'none', 'test', 'test'],
  [['--password-store=basic', '--password-store=kwallet6'], 'test', 'none', 'none', 'none'],
  [['--use-mock-keychain'], 'test', 'test', 'test', 'none'],
  [['-use-mock-keychain'], 'test', 'test', 'test', 'none'],
  [[' --use-mock-keychain'], 'test', 'test', 'test', 'none'],
  [['--user-data-dir=/x'], '/x', '/x', '/x', '/x'],
  [['-user-data-dir=/x'], '/x', '/x', '/x', '/x'],
  [['  --user-data-dir=/x'], '/x', '/x', '/x', '/x'],
  [['--User-Data-Dir=/x'], 'test', 'none', 'test', 'none'],
  [['\u00a0--user-data-dir=/x'], 'test', 'none', 'test', 'none'],
  [['--', '--user-data-dir=/x'], 'test', 'none', 'test', 'none'],
  [[' -- ', '--user-data-dir=/x'], 'test', 'none', 'test', 'none'],
]

describe('launch profile under a test key', () => {
  const rows = MATRIX.flatMap(([args, macTesting, macSystem, linuxTesting, linuxSystem]) =>
    transports.flatMap((transport) => [
      { transport, args, platform: 'darwin' as const, store: undefined, folder: macTesting },
      {
        transport,
        args,
        platform: 'darwin' as const,
        store: 'testing' as const,
        folder: macTesting,
      },
      { transport, args, platform: 'darwin' as const, store: 'system' as const, folder: macSystem },
      { transport, args, platform: 'linux' as const, store: undefined, folder: linuxTesting },
      {
        transport,
        args,
        platform: 'linux' as const,
        store: 'testing' as const,
        folder: linuxTesting,
      },
      {
        transport,
        args,
        platform: 'linux' as const,
        store: 'system' as const,
        folder: linuxSystem,
      },
    ]),
  )

  it.each(rows)(
    '$transport on $platform with store $store and args $args opens the $folder folder',
    async ({ transport, args, platform, store, folder }) => {
      const { argv } = await launchArgv(transport, platform, {
        args,
        ...(store !== undefined ? { credentialStore: store } : {}),
      })
      if (argv === undefined) throw new Error('The transport did not spawn')
      const used = chromiumValue(argv, 'user-data-dir')
      if (folder === 'test') expect(used).toMatch(TEST_PROFILE)
      else expect(used).toBe(folder === 'none' ? undefined : folder)

      const testKey =
        platform === 'darwin'
          ? chromiumValue(argv, 'use-mock-keychain') !== undefined
          : chromiumValue(argv, 'password-store') === 'basic'
      if (testKey) expect(used).toBeTruthy()
      expect(argv.slice(argv.length - args.length)).toEqual(args)
    },
  )

  it.each(transports.flatMap((t) => (['testing', 'system'] as const).map((s) => [t, s] as const)))(
    '%s adds nothing on Windows with store %s',
    async (transport, credentialStore) => {
      for (const [args] of MATRIX) {
        const { argv } = await launchArgv(transport, 'win32', { args, credentialStore })
        const added = argv?.slice(transport === 'cdp' ? 2 : 1, argv.length - args.length)
        expect(added).toEqual([])
      }
    },
  )

  it.each(transports)('%s refuses an empty --user-data-dir only with a test key', async (id) => {
    for (const args of [['--user-data-dir', '/x'], ['--user-data-dir='], ['--user-data-dir= ']]) {
      const refused = await launchArgv(id, 'darwin', { args })
      expect(refused.argv).toBeUndefined()
      expect(refused.error).toMatchObject({
        code: 'BAD_ARGUMENT',
        message: expect.stringContaining('--user-data-dir needs a value'),
      })
      const allowed = await launchArgv(id, 'darwin', { args, credentialStore: 'system' })
      expect(allowed.argv?.slice(-args.length)).toEqual(args)
    }
  })

  it.each(transports)('%s creates the effective folder before it spawns', async (id) => {
    const created: string[] = []
    const ensure = async (dir: string) => {
      created.push(dir)
    }
    const { argv } = await launchArgv(id, 'linux', {}, ensure)
    expect(created).toEqual([chromiumValue(argv ?? [], 'user-data-dir')])

    created.length = 0
    await launchArgv(id, 'linux', { cwd: root, args: ['--user-data-dir=mine'] }, ensure)
    expect(created).toEqual([join(root, 'mine')])

    created.length = 0
    await launchArgv(id, 'linux', { credentialStore: 'system' }, ensure)
    expect(created).toEqual([])
  })

  it.each(transports)('%s does not spawn when the folder cannot be created', async (id) => {
    const file = join(root, `file-${id}`)
    writeFileSync(file, '')
    const args = [`--user-data-dir=${join(file, 'profile')}`]
    const { argv, error } = await launchArgv(id, 'darwin', { args }, ensureProfileDir)
    expect(argv).toBeUndefined()
    expect(error).toMatchObject({ code: 'LAUNCH_FAILED', message: expect.stringContaining(file) })
  })

  it('keeps one test profile for plain and instrumented launches of an app', async () => {
    const folders = await Promise.all(
      [false, true, true].map(async (instrumentNative) => {
        const { argv } = await launchArgv('playwright-electron', 'darwin', { instrumentNative })
        return chromiumValue(argv ?? [], 'user-data-dir')
      }),
    )
    expect(new Set(folders).size).toBe(1)
    expect(folders[0]).toMatch(TEST_PROFILE)
  })
})

describe('testProfileDir', () => {
  const dirOf = (opts: LaunchOptions, platform: NodeJS.Platform = 'darwin') =>
    testProfileDir(opts, platform)

  it('is stable for one app and different for another', () => {
    expect(dirOf({ appPath: '/a/main.js' })).toBe(dirOf({ appPath: '/a/main.js', args: ['--x'] }))
    expect(dirOf({ appPath: '/a/main.js' })).not.toBe(dirOf({ appPath: '/b/main.js' }))
    expect(dirOf({ executablePath: '/a/App' })).not.toBe(dirOf({ executablePath: '/b/App' }))
    expect(dirOf({ executablePath: '/a/App', args: ['one'] })).toBe(
      dirOf({ executablePath: '/a/App', args: ['two'] }),
    )
  })

  it('tells apart the apps a stock Electron binary runs', () => {
    const one = join(root, 'one')
    const two = join(root, 'two')
    mkdirSync(one)
    mkdirSync(two)
    // Absolute on every host: Windows would resolve a path without a drive against `cwd`.
    const stock = join(root, 'dist', 'Electron')
    expect(dirOf({ executablePath: stock, args: ['--x', one] })).not.toBe(
      dirOf({ executablePath: stock, args: ['--x', two] }),
    )
    expect(dirOf({ executablePath: stock, args: ['.'], cwd: one })).not.toBe(
      dirOf({ executablePath: stock, args: ['.'], cwd: two }),
    )
    expect(dirOf({ executablePath: stock, args: ['.'], cwd: one })).toBe(
      dirOf({ executablePath: stock, args: [one] }),
    )
    const lists = (app: string) => [[app], ['-r', '/h.js', app], ['--require', 'h', '--x', app]]
    for (const name of ['electron', 'electron34', 'electron-34.1', 'electron.exe']) {
      const executablePath = join(root, 'dist', name)
      const [first, ...others] = lists(one).map((args) => dirOf({ executablePath, args }))
      for (const other of others) expect(other).toBe(first)
      for (const args of lists(two)) expect(dirOf({ executablePath, args })).not.toBe(first)
      expect(dirOf({ executablePath, args: [`--app=${one}`, two] })).toBe(first)
    }
    const packaged = join(root, 'dist', 'electronics')
    expect(dirOf({ executablePath: packaged, args: [one] })).toBe(
      dirOf({ executablePath: packaged, args: [two] }),
    )
  })

  it('follows the app data folder of the environment the app receives', () => {
    const home = join(root, 'home')
    const app = { appPath: '/a/main.js' }
    expect(dirOf({ ...app, env: { CFFIXED_USER_HOME: home } })).toMatch(
      new RegExp(`Library.Application Support.stagewright.[0-9a-f]{12}$`),
    )
    const under = (env: Record<string, string>, platform: NodeJS.Platform, base: string) =>
      dirOf({ ...app, env }, platform).startsWith(`${base}${sep}stagewright${sep}`)
    const mac = join('Library', 'Application Support')
    expect(under({ CFFIXED_USER_HOME: home }, 'darwin', join(home, mac))).toBe(true)
    expect(under({ CFFIXED_USER_HOME: '', HOME: home }, 'darwin', join(homedir(), mac))).toBe(true)
    expect(under({ XDG_CONFIG_HOME: home }, 'linux', home)).toBe(true)
    expect(under({ XDG_CONFIG_HOME: 'rel', HOME: home }, 'linux', join(home, '.config'))).toBe(true)
    expect(under({ XDG_CONFIG_HOME: '', HOME: 'rel' }, 'linux', join(homedir(), '.config'))).toBe(
      true,
    )
  })
})

describe('ensureProfileDir', () => {
  it('creates nested private folders and accepts an existing one', async () => {
    const dir = join(root, 'data', 'stagewright', 'abc')
    await ensureProfileDir(dir)
    await ensureProfileDir(dir)
    expect(statSync(dir).isDirectory()).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      expect(statSync(join(root, 'data')).mode & 0o777).toBe(0o700)
    }
  })

  it('refuses a path that is a file', async () => {
    const file = join(root, 'plain-file')
    writeFileSync(file, '')
    await expect(ensureProfileDir(file)).rejects.toMatchObject({
      code: 'LAUNCH_FAILED',
      details: { user_data_dir: file },
    })
  })

  it('is not called for a faked spawn, so unit tests never write to the home folder', async () => {
    const home = join(root, 'untouched')
    vi.stubEnv('CFFIXED_USER_HOME', home)
    try {
      for (const id of transports) await launchArgv(id, 'darwin', {})
      expect(() => statSync(home)).toThrow()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('lastSwitchValue', () => {
  it('tells an absent switch from one without a value', () => {
    expect(lastSwitchValue(['--other=1'], 'name', 'linux')).toBeUndefined()
    expect(lastSwitchValue(['--name'], 'name', 'linux')).toBe('')
    expect(lastSwitchValue(['--name=a=b', '--name=c'], 'name', 'linux')).toBe('c')
    expect(lastSwitchValue(['name=1', '---name=2', '-'], 'name', 'linux')).toBeUndefined()
  })
})
