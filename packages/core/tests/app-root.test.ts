/**
 * Unit tests for `--app-root` canonical path confinement (`isWithinRoot`, `resolveWithinRoots`,
 * `assertPathsWithinAppRoot`) and shared launch-args / env security policies.
 */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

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
  isDeniedEnvKey,
} from '../src/transports/launch-args.js'
import { mergeEnv } from '../src/transports/pw-launch.js'

const created: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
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

  it('blocks proxy-pac-url, proxy-bypass-list, ignore-certificate-errors-spki-list, and allow-file-access-from-files variants', () => {
    // Bare flags, =value forms, and separate-token forms.
    expect(findDeniedLaunchArgs(['--proxy-pac-url'])).toEqual(['--proxy-pac-url'])
    expect(findDeniedLaunchArgs(['--proxy-pac-url=http://evil/pac.js'])).toEqual([
      '--proxy-pac-url=http://evil/pac.js',
    ])
    expect(findDeniedLaunchArgs(['--proxy-pac-url', 'http://evil/pac.js'])).toEqual([
      '--proxy-pac-url',
    ])
    expect(findDeniedLaunchArgs(['--proxy-bypass-list'])).toEqual(['--proxy-bypass-list'])
    expect(findDeniedLaunchArgs(['--proxy-bypass-list=*'])).toEqual(['--proxy-bypass-list=*'])
    expect(findDeniedLaunchArgs(['--proxy-bypass-list', '*'])).toEqual(['--proxy-bypass-list'])
    expect(findDeniedLaunchArgs(['--ignore-certificate-errors-spki-list'])).toEqual([
      '--ignore-certificate-errors-spki-list',
    ])
    expect(findDeniedLaunchArgs(['--ignore-certificate-errors-spki-list=abc'])).toEqual([
      '--ignore-certificate-errors-spki-list=abc',
    ])
    expect(findDeniedLaunchArgs(['--ignore-certificate-errors-spki-list', 'abc'])).toEqual([
      '--ignore-certificate-errors-spki-list',
    ])
    expect(findDeniedLaunchArgs(['--allow-file-access-from-files'])).toEqual([
      '--allow-file-access-from-files',
    ])
    expect(findDeniedLaunchArgs(['--allow-file-access-from-files=1'])).toEqual([
      '--allow-file-access-from-files=1',
    ])

    // Whitespace, mixed-case, uppercase/underscore, and single-dash variants.
    expect(findDeniedLaunchArgs([' --proxy-pac-url=http://evil/pac.js '])).toEqual([
      ' --proxy-pac-url=http://evil/pac.js ',
    ])
    expect(findDeniedLaunchArgs(['--Proxy-Pac-Url=http://evil/pac.js'])).toEqual([
      '--Proxy-Pac-Url=http://evil/pac.js',
    ])
    expect(findDeniedLaunchArgs(['--PROXY_PAC_URL=http://evil/pac.js'])).toEqual([
      '--PROXY_PAC_URL=http://evil/pac.js',
    ])
    expect(findDeniedLaunchArgs(['--PROXY_BYPASS_LIST=*'])).toEqual(['--PROXY_BYPASS_LIST=*'])
    expect(findDeniedLaunchArgs(['--IGNORE_CERTIFICATE_ERRORS_SPKI_LIST=abc'])).toEqual([
      '--IGNORE_CERTIFICATE_ERRORS_SPKI_LIST=abc',
    ])
    expect(findDeniedLaunchArgs(['--ALLOW_FILE_ACCESS_FROM_FILES'])).toEqual([
      '--ALLOW_FILE_ACCESS_FROM_FILES',
    ])
    expect(findDeniedLaunchArgs(['-proxy-bypass-list=*'])).toEqual(['-proxy-bypass-list=*'])
    expect(findDeniedLaunchArgs(['-allow-file-access-from-files'])).toEqual([
      '-allow-file-access-from-files',
    ])

    // Windows `/` prefix rejected on win32, treated as POSIX paths on linux.
    const slashVariants = [
      '/proxy-pac-url=http://evil/pac.js',
      '/proxy-bypass-list=*',
      '/ignore-certificate-errors-spki-list=abc',
      '/allow-file-access-from-files',
    ]
    expect(findDeniedLaunchArgs(slashVariants, 'win32')).toEqual(slashVariants)
    expect(findDeniedLaunchArgs(slashVariants, 'linux')).toEqual([])

    // Positional arguments after `--` remain allowed.
    expect(
      findDeniedLaunchArgs([
        '--safe',
        '--',
        '--proxy-pac-url=http://evil/pac.js',
        '--proxy-bypass-list=*',
        '--ignore-certificate-errors-spki-list=abc',
        '--allow-file-access-from-files',
      ]),
    ).toEqual([])
  })

  it('aligns Unicode whitespace trimming with Chromium across POSIX and win32', () => {
    const evilFlag = '--proxy-pac-url=http://evil/pac.js'

    // U+FEFF (BOM) is not Chromium whitespace on any OS, so `\uFEFF--` must not spoof `--`.
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      expect(findDeniedLaunchArgs(['\uFEFF--', evilFlag], platform)).toEqual([evilFlag])
      expect(extractUserDataDirArgs(['\uFEFF--', '--user-data-dir=/outside'], platform)).toEqual([
        '/outside',
      ])
    }

    // U+00A0 (NBSP) is Chromium whitespace on win32 (`kWhitespaceWide`), not on POSIX (`kWhitespaceASCII`).
    for (const platform of ['linux', 'darwin'] as const) {
      expect(findDeniedLaunchArgs(['\u00A0--', evilFlag], platform)).toEqual([evilFlag])
      expect(extractUserDataDirArgs(['\u00A0--', '--user-data-dir=/outside'], platform)).toEqual([
        '/outside',
      ])
    }
    expect(findDeniedLaunchArgs(['\u00A0--', evilFlag], 'win32')).toEqual([])
    expect(findDeniedLaunchArgs([`\u00A0${evilFlag}`], 'win32')).toEqual([`\u00A0${evilFlag}`])
  })

  it('blocks win32 U+0085 (NEL) padded switches and trims 64K whitespace in linear time', () => {
    const evilFlag = '--proxy-pac-url=http://evil/pac.js'
    const winNelCases = [
      '\u0085--proxy-pac-url=http://evil/pac.js',
      '--allow-file-access-from-files\u0085',
      '\u0085/proxy-bypass-list=*\u0085',
      '/ignore-certificate-errors-spki-list=abc\u0085',
    ]
    expect(findDeniedLaunchArgs(winNelCases, 'win32')).toEqual(winNelCases)
    expect(findDeniedLaunchArgs(['\u0085--', evilFlag], 'linux')).toEqual([evilFlag])
    expect(findDeniedLaunchArgs(['\u0085--', evilFlag], 'darwin')).toEqual([evilFlag])

    const asciiPad = ' '.repeat(65_536)
    const paddedAscii = `${asciiPad}${evilFlag}${asciiPad}`
    expect(findDeniedLaunchArgs([paddedAscii], 'linux')).toEqual([paddedAscii])

    const nelPad = '\u0085'.repeat(65_536)
    const paddedNel = `${nelPad}--allow-file-access-from-files${nelPad}`
    expect(findDeniedLaunchArgs([paddedNel], 'win32')).toEqual([paddedNel])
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

  it('blocks agent-supplied ELECTRON_DISABLE_SANDBOX regardless of case or value while preserving operator process.env', () => {
    expect(
      findDeniedEnvKeys({
        NODE_ENV: 'test',
        APP_MODE: '1',
        ELECTRON_DISABLE_SANDBOX: '1',
        electron_disable_sandbox: '1',
      }),
    ).toEqual(['ELECTRON_DISABLE_SANDBOX', 'electron_disable_sandbox'])
    expect(findDeniedEnvKeys({ ELECTRON_DISABLE_SANDBOX: '' })).toEqual([
      'ELECTRON_DISABLE_SANDBOX',
    ])
    expect(isDeniedEnvKey('ELECTRON_DISABLE_SANDBOX')).toBe(true)
    expect(isDeniedEnvKey('electron_disable_sandbox')).toBe(true)

    // Embedded `=` in env keys must not bypass denylist or spoof the NODE_ENV allowlist.
    expect(isDeniedEnvKey('ELECTRON_DISABLE_SANDBOX=1')).toBe(true)
    expect(isDeniedEnvKey('ELECTRON_DISABLE_SANDBOX=')).toBe(true)
    expect(isDeniedEnvKey('electron_disable_sandbox=1')).toBe(true)
    expect(isDeniedEnvKey('NODE_ENV=evil')).toBe(true)
    expect(isDeniedEnvKey('NODE_ENV')).toBe(false)
    expect(
      findDeniedEnvKeys({
        NODE_ENV: 'test',
        'ELECTRON_DISABLE_SANDBOX=1': '',
        'ELECTRON_DISABLE_SANDBOX=': '',
        'NODE_ENV=evil': '',
      }),
    ).toEqual(['ELECTRON_DISABLE_SANDBOX=1', 'ELECTRON_DISABLE_SANDBOX=', 'NODE_ENV=evil'])

    vi.stubEnv('ELECTRON_DISABLE_SANDBOX', '1')
    expect(mergeEnv(undefined)).toBeUndefined()
    expect(mergeEnv({ APP_MODE: '1' })).toMatchObject({
      APP_MODE: '1',
      ELECTRON_DISABLE_SANDBOX: '1',
    })
  })
})
