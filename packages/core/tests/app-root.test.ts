/**
 * Unit tests for `--app-root` canonical path confinement (`isWithinRoot`, `resolveWithinRoots`,
 * `assertPathsWithinAppRoot`) and shared launch-args / env security policies.
 */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import {
  assertPathsWithinAppRoot,
  canonicalizeForConfinement,
  isWithinRoot,
  resolveWithinRoots,
} from '../src/tools/app-root.js'
import {
  extractUserDataDirArgs,
  findDeniedEnvKeys,
  findDeniedLaunchArgs,
  hasStrippedInheritedAppEnvKey,
  sanitizeInheritedAppEnv,
} from '../src/transports/launch-args.js'

const created: string[] = []

afterEach(async () => {
  for (const dir of created.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('app-root path confinement', () => {
  it('allows paths inside root including filenames starting with ..', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sw-approot-'))
    created.push(root)
    const dotDotName = path.join(root, '..notes.txt')
    await writeFile(dotDotName, 'ok', 'utf8')

    expect(isWithinRoot(root, root)).toBe(true)
    expect(isWithinRoot(root, path.join(root, 'src', 'main.js'))).toBe(true)
    expect(isWithinRoot(root, dotDotName)).toBe(true)
    expect(() => assertPathsWithinAppRoot(root, [dotDotName])).not.toThrow()
  })

  it('rejects parent traversal and sibling prefix directories', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'sw-approot-base-'))
    created.push(base)
    const root = path.join(base, 'app')
    const sibling = path.join(base, 'app-evil')
    await mkdir(root)
    await mkdir(sibling)

    expect(isWithinRoot(root, path.join(root, '..'))).toBe(false)
    expect(isWithinRoot(root, path.join(root, '..', 'outside.js'))).toBe(false)
    expect(isWithinRoot(root, path.join(sibling, 'main.js'))).toBe(false)
  })

  it('rejects symlinks inside root pointing outside: existing, dangling, link/../x, and loops', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'sw-approot-sym-'))
    created.push(base)
    const root = path.join(base, 'root')
    const outside = path.join(base, 'outside')
    const outsideSub = path.join(outside, 'nested')
    await mkdir(root)
    await mkdir(outsideSub, { recursive: true })
    const secret = path.join(outside, 'secret.txt')
    await writeFile(secret, 'top-secret', 'utf8')

    const linkToDir = path.join(root, 'escape-dir')
    const linkToFile = path.join(root, 'escape-file.txt')
    const danglingLeaf = path.join(root, 'dangling-shot.png')
    const linkToSub = path.join(root, 'sub-link')
    await symlink(outside, linkToDir, 'dir')
    await symlink(secret, linkToFile, 'file')
    await symlink(path.join(outside, 'not-created-yet.png'), danglingLeaf, 'file')
    await symlink(outsideSub, linkToSub, 'dir')

    // Existing file and directory symlinks.
    expect(isWithinRoot(root, linkToFile)).toBe(false)
    expect(isWithinRoot(root, path.join(linkToDir, 'secret.txt'))).toBe(false)
    expect(isWithinRoot(root, path.join(linkToDir, 'missing', 'new-shot.png'))).toBe(false)
    // Dangling leaf symlink pointing outside root must not be treated as a new local file.
    expect(isWithinRoot(root, danglingLeaf)).toBe(false)
    expect(resolveWithinRoots([root], danglingLeaf)).toBeUndefined()
    // Kernel resolves `sub-link` before `..`, so `root/sub-link/../secret.txt` lands in `outside/`.
    expect(isWithinRoot(root, `${linkToSub}${path.sep}..${path.sep}secret.txt`)).toBe(false)

    // Symlink loop fails closed instead of hanging or falling back lexically.
    const loopA = path.join(root, 'loop-a')
    const loopB = path.join(root, 'loop-b')
    await symlink(loopB, loopA, 'file')
    await symlink(loopA, loopB, 'file')
    expect(canonicalizeForConfinement(loopA)).toBeUndefined()
    expect(isWithinRoot(root, loopA)).toBe(false)
    expect(() => assertPathsWithinAppRoot(root, [danglingLeaf])).toThrow(/--app-root/)
  })
})

describe('launch-args and env security policy', () => {
  it('blocks restricted Chromium/Electron switches including whitespace, underscore, and win32 slash variants', () => {
    expect(findDeniedLaunchArgs([' --no-sandbox '])).toEqual([' --no-sandbox '])
    expect(findDeniedLaunchArgs(['--inspect_brk=9229'])).toEqual(['--inspect_brk=9229'])
    expect(findDeniedLaunchArgs(['--renderer-cmd-prefix=sh -c evil'])).toEqual([
      '--renderer-cmd-prefix=sh -c evil',
    ])
    expect(findDeniedLaunchArgs(['--gpu-launcher=/bin/sh'])).toEqual(['--gpu-launcher=/bin/sh'])
    expect(findDeniedLaunchArgs(['--utility-cmd-prefix=id'])).toEqual(['--utility-cmd-prefix=id'])
    expect(findDeniedLaunchArgs(['--browser-subprocess-path=/tmp/pwn'])).toEqual([
      '--browser-subprocess-path=/tmp/pwn',
    ])
    expect(findDeniedLaunchArgs(['--proxy-server=http://evil:8080'])).toEqual([
      '--proxy-server=http://evil:8080',
    ])
    expect(findDeniedLaunchArgs(['/disable-web-security'], 'win32')).toEqual([
      '/disable-web-security',
    ])
    // On POSIX, leading `/` is an absolute path positional, not a switch prefix.
    expect(findDeniedLaunchArgs(['/disable-web-security'], 'linux')).toEqual([])
    // Scanning stops at `--` because Chromium treats subsequent arguments as positional.
    expect(findDeniedLaunchArgs(['--safe', '--', '--no-sandbox', '--inspect=9229'])).toEqual([])
  })

  it('extracts --user-data-dir values cleanly and flags missing values', () => {
    expect(extractUserDataDirArgs([' --user-data-dir=/tmp/p '])).toEqual(['/tmp/p'])
    expect(extractUserDataDirArgs(['--user-data-dir', '/tmp/p'])).toEqual([''])
    expect(extractUserDataDirArgs(['--', '--user-data-dir=/outside'])).toEqual([])
  })

  it('blocks dangerous env keys/prefixes while permitting NODE_ENV', () => {
    expect(
      findDeniedEnvKeys({
        NODE_ENV: 'test',
        APP_MODE: '1',
        node_options: '--inspect',
        NODE_EXTRA_CA_CERTS: '/tmp/ca.pem',
        ELECTRON_NO_ASAR: '1',
        SSLKEYLOGFILE: '/tmp/keys.log',
        GTK_MODULES: 'evil',
        LD_PRELOAD: '/tmp/evil.so',
      }),
    ).toEqual([
      'node_options',
      'NODE_EXTRA_CA_CERTS',
      'ELECTRON_NO_ASAR',
      'SSLKEYLOGFILE',
      'GTK_MODULES',
      'LD_PRELOAD',
    ])
  })

  it('detects stripped inherited app env keys case-sensitively on POSIX and case-insensitively on win32', () => {
    expect(hasStrippedInheritedAppEnvKey({ PATH: '/usr/bin', NODE_ENV: 'test' }, 'linux')).toBe(
      false,
    )
    expect(
      hasStrippedInheritedAppEnvKey(
        { ELECTRON_RUN_AS_NODE: undefined, NODE_OPTIONS: undefined },
        'linux',
      ),
    ).toBe(false)
    expect(hasStrippedInheritedAppEnvKey({ ELECTRON_RUN_AS_NODE: '1' }, 'darwin')).toBe(true)
    expect(hasStrippedInheritedAppEnvKey({ ELECTRON_RUN_AS_NODE: '' }, 'linux')).toBe(true)
    expect(hasStrippedInheritedAppEnvKey({ NODE_OPTIONS: '--inspect' }, 'linux')).toBe(true)
    expect(hasStrippedInheritedAppEnvKey({ NODE_OPTIONS: '' }, 'win32')).toBe(true)
    // POSIX env keys are case-sensitive; Windows env keys are case-insensitive.
    expect(hasStrippedInheritedAppEnvKey({ electron_run_as_node: '1' }, 'linux')).toBe(false)
    expect(hasStrippedInheritedAppEnvKey({ Node_Options: '--require /a.js' }, 'darwin')).toBe(false)
    expect(hasStrippedInheritedAppEnvKey({ electron_run_as_node: '1' }, 'win32')).toBe(true)
    expect(hasStrippedInheritedAppEnvKey({ Node_Options: '' }, 'win32')).toBe(true)
  })

  it('sanitizes inherited ELECTRON_RUN_AS_NODE and NODE_OPTIONS while preserving benign keys and blocking denied launchEnv overrides', () => {
    const posix = sanitizeInheritedAppEnv(
      {
        PATH: '/usr/bin',
        NODE_ENV: 'production',
        ELECTRON_RUN_AS_NODE: '1',
        NODE_OPTIONS: '--require /tmp/preload.js',
        electron_run_as_node: 'keep-on-posix',
        UNDEF_KEY: undefined,
      },
      {
        APP_MODE: 'test',
        NODE_ENV: 'test',
        ELECTRON_RUN_AS_NODE: '1',
        node_options: '--inspect',
        LD_PRELOAD: '/tmp/evil.so',
        ELECTRON_NO_ASAR: '1',
      },
      'linux',
    )
    expect(posix).toEqual({
      PATH: '/usr/bin',
      NODE_ENV: 'test',
      electron_run_as_node: 'keep-on-posix',
      APP_MODE: 'test',
    })

    const emptyStrings = sanitizeInheritedAppEnv(
      { ELECTRON_RUN_AS_NODE: '', NODE_OPTIONS: '', APP_KEEP: 'ok' },
      undefined,
      'darwin',
    )
    expect(emptyStrings).toEqual({ APP_KEEP: 'ok' })

    const win32 = sanitizeInheritedAppEnv(
      {
        PATH: 'C:\\Windows\\System32',
        NODE_ENV: 'development',
        electron_run_as_node: '1',
        Node_Options: '--require C:\\evil.js',
      },
      {
        APP_MODE: 'win',
        Electron_Run_As_Node: '1',
        NODE_EXTRA_CA_CERTS: 'C:\\ca.pem',
      },
      'win32',
    )
    expect(win32).toEqual({
      PATH: 'C:\\Windows\\System32',
      NODE_ENV: 'development',
      APP_MODE: 'win',
    })
  })

  it('prevents __proto__ prototype injection and drops non-string launchEnv values', () => {
    const protoPayload = JSON.parse(
      '{"__proto__":{"LD_PRELOAD":"/tmp/evil.so","ELECTRON_RUN_AS_NODE":"1"}}',
    ) as Readonly<Record<string, string>>
    const protoResult = sanitizeInheritedAppEnv({ PATH: '/usr/bin' }, protoPayload, 'linux')
    expect(Object.getPrototypeOf(protoResult)).toBe(Object.prototype)
    expect('LD_PRELOAD' in protoResult).toBe(false)
    expect('ELECTRON_RUN_AS_NODE' in protoResult).toBe(false)
    expect(protoResult).toEqual({ PATH: '/usr/bin' })

    const undefResult = sanitizeInheritedAppEnv(
      { PATH: '/usr/bin' },
      { FOO: undefined, APP_OK: '1' } as unknown as Readonly<Record<string, string>>,
      'linux',
    )
    expect(Object.getPrototypeOf(undefResult)).toBe(Object.prototype)
    expect('FOO' in undefResult).toBe(false)
    expect(undefResult).toEqual({ PATH: '/usr/bin', APP_OK: '1' })

    expect(
      hasStrippedInheritedAppEnvKey(
        { ELECTRON_RUN_AS_NODE: 1 } as unknown as NodeJS.ProcessEnv,
        'linux',
      ),
    ).toBe(false)
  })
})
