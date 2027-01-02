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

  it.skipIf(process.platform === 'win32')(
    'does not split POSIX literal-backslash symlink filenames when checking confinement',
    async () => {
      const base = await mkdtemp(path.join(tmpdir(), 'sw-approot-bslash-'))
      created.push(base)
      const root = path.join(base, 'root')
      const outside = path.join(base, 'outside')
      await mkdir(root)
      await mkdir(outside)
      const secret = path.join(outside, 'secret.txt')
      await writeFile(secret, 'top-secret', 'utf8')

      const backslashLink = path.join(root, 'a\\b')
      const relIndirect = path.join(root, 'ind')
      const absIndirect = path.join(root, 'abs')
      await symlink(secret, backslashLink, 'file')
      await symlink('a\\b', relIndirect, 'file')
      await symlink(backslashLink, absIndirect, 'file')

      expect(isWithinRoot(root, backslashLink)).toBe(false)
      expect(isWithinRoot(root, relIndirect)).toBe(false)
      expect(isWithinRoot(root, absIndirect)).toBe(false)
      expect(() => assertPathsWithinAppRoot(root, [backslashLink])).toThrow(/--app-root/)
      expect(() => assertPathsWithinAppRoot(root, [relIndirect])).toThrow(/--app-root/)
      expect(() => assertPathsWithinAppRoot(root, [absIndirect])).toThrow(/--app-root/)
    },
  )

  it('resolves relative paths left-to-right before collapsing .. segments', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'sw-approot-rel-'))
    created.push(base)
    const root = path.join(base, 'root')
    const outside = path.join(base, 'outside')
    const outsideSub = path.join(outside, 'nested')
    await mkdir(root)
    await mkdir(outsideSub, { recursive: true })
    await writeFile(path.join(outside, 'secret.txt'), 'secret', 'utf8')
    await symlink(
      outsideSub,
      path.join(root, 'sub-link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )

    const prevCwd = process.cwd()
    process.chdir(root)
    try {
      expect(isWithinRoot(root, `sub-link${path.sep}..${path.sep}secret.txt`)).toBe(false)
    } finally {
      process.chdir(prevCwd)
    }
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
})
