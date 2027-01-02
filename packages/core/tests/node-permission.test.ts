/**
 * Unit tests for running the server under Node's permission model: which flags are kept from child
 * processes, and the up-front refusal of tools whose grants are missing.
 */

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { buildElectronInstallerEnv } from '../src/init.js'
import {
  assertNodePermissions,
  enablesPermissionModel,
  findPermissionFlagsInNodeOptions,
  formatNodeOptionsPermissionWarning,
  isPermissionAuditMode,
  parseNodeOptions,
  readNodeOptions,
  stripNodeOptionsPermissionFlags,
  stripPermissionFlags,
  stripPermissionFlagsFromNodeOptions,
} from '../src/runtime/node-permission.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { attachTool, injectTool } from '../src/tools/lifecycle/attach.js'
import { makeDiscoverTool } from '../src/tools/lifecycle/discover.js'
import { makeLaunchTool } from '../src/tools/lifecycle/launch.js'
import { FakeTransport } from './helpers/fake-transport.js'

const originalExecArgv = [...process.execArgv]
const originalPermission = Object.getOwnPropertyDescriptor(process, 'permission')
const originalNodeOptions = process.env['NODE_OPTIONS']

function grant(...scopes: string[]): { has: (scope: string) => boolean } {
  return { has: (scope) => scopes.includes(scope) }
}

function stubPermission(value: unknown): void {
  Object.defineProperty(process, 'permission', { value, configurable: true })
}

afterEach(() => {
  process.execArgv.splice(0, process.execArgv.length, ...originalExecArgv)
  if (originalPermission === undefined) Reflect.deleteProperty(process, 'permission')
  else Object.defineProperty(process, 'permission', originalPermission)
  if (originalNodeOptions === undefined) delete process.env['NODE_OPTIONS']
  else process.env['NODE_OPTIONS'] = originalNodeOptions
  vi.resetModules()
})

describe('parseNodeOptions and readNodeOptions', () => {
  it('tokenizes NODE_OPTIONS following Node space, quote, and escape rules', () => {
    expect(parseNodeOptions(undefined)).toEqual([])
    expect(parseNodeOptions('   ')).toEqual([])
    expect(
      parseNodeOptions(
        '  "--allow-fs-read=/a b" --allow-fs-read="/c \\"d\\"" --require=C:\\Users\\app \'--literal\'  ',
      ),
    ).toEqual([
      { raw: '"--allow-fs-read=/a b"', value: '--allow-fs-read=/a b' },
      { raw: '--allow-fs-read="/c \\"d\\""', value: '--allow-fs-read=/c "d"' },
      { raw: '--require=C:\\Users\\app', value: '--require=C:\\Users\\app' },
      { raw: "'--literal'", value: "'--literal'" },
    ])
    // Tabs and newlines are not delimiters in Node's ParseNodeOptionsEnvVar.
    expect(parseNodeOptions('--permission\t--allow-net')).toEqual([
      { raw: '--permission\t--allow-net', value: '--permission\t--allow-net' },
    ])
    // Unterminated quotes consume safely to end of string.
    expect(parseNodeOptions('--allow-fs-read="/tmp/unterminated')).toEqual([
      { raw: '--allow-fs-read="/tmp/unterminated', value: '--allow-fs-read=/tmp/unterminated' },
    ])
    // Standalone empty quoted tokens are skipped, matching Node's ParseNodeOptionsEnvVar.
    expect(parseNodeOptions('""')).toEqual([])
    expect(parseNodeOptions('--permission --allow-fs-read "" /tmp')).toEqual([
      { raw: '--permission', value: '--permission' },
      { raw: '--allow-fs-read', value: '--allow-fs-read' },
      { raw: '/tmp', value: '/tmp' },
    ])
  })

  it('handles 64K strings linearly without backtracking', () => {
    const huge = `--allow-fs-read="${'a\\b'.repeat(22_000)}" --max-old-space-size=512`
    const start = performance.now()
    const tokens = parseNodeOptions(huge)
    const elapsedMs = performance.now() - start
    expect(tokens).toHaveLength(2)
    expect(tokens[1]?.value).toBe('--max-old-space-size=512')
    expect(elapsedMs).toBeLessThan(200)
  })

  it('reads NODE_OPTIONS case-sensitively on POSIX and case-insensitively on win32', () => {
    expect(
      readNodeOptions({ NODE_OPTIONS: '--permission', node_options: '--allow-net' }, 'linux'),
    ).toBe('--permission')
    expect(readNodeOptions({ node_options: '--allow-net' }, 'darwin')).toBeUndefined()
    expect(
      readNodeOptions({ NODE_OPTIONS: '--permission', node_options: '--allow-net' }, 'win32'),
    ).toBe('--permission --allow-net')
  })
})

describe('enablesPermissionModel and isPermissionAuditMode', () => {
  it('tracks --permission and --permission-audit with underscore and --no-* precedence', () => {
    expect(enablesPermissionModel(['--permission'])).toBe(true)
    expect(enablesPermissionModel(['--permission_audit'])).toBe(true)
    expect(enablesPermissionModel(['--permission', '--no-permission'])).toBe(false)
    expect(enablesPermissionModel(['--permission-audit', '--no-permission-audit'])).toBe(false)
    expect(enablesPermissionModel(['--permission-audit', '--no-permission'])).toBe(true)
    expect(
      enablesPermissionModel(['--permission', '--permission-audit', '--no-permission-audit']),
    ).toBe(true)
    expect(enablesPermissionModel(['--allow-child-process'])).toBe(false)
    expect(enablesPermissionModel(['--no-permission-audit'])).toBe(false)
  })

  it('detects audit mode across NODE_OPTIONS, underscores, and CLI overrides', () => {
    expect(isPermissionAuditMode([], '--permission-audit')).toBe(true)
    expect(isPermissionAuditMode(['--permission_audit'])).toBe(true)
    expect(isPermissionAuditMode([], '--permission_audit')).toBe(true)
    expect(isPermissionAuditMode([], '--permission-audit=false')).toBe(true)
    expect(isPermissionAuditMode(['--permission', '--permission-audit'])).toBe(true)
    expect(
      isPermissionAuditMode(['--permission', '--no-permission-audit'], '--permission-audit'),
    ).toBe(false)
    expect(isPermissionAuditMode(['--no-permission_audit'], '--permission_audit')).toBe(false)
    expect(isPermissionAuditMode([], '--permission-audit --no-permission-audit')).toBe(false)
    // Leading non-option token halts Node's NODE_OPTIONS parser without enabling audit mode.
    expect(isPermissionAuditMode(['--permission'], 'foo --permission-audit')).toBe(false)
    expect(isPermissionAuditMode(['--permission'], '- --permission-audit')).toBe(false)
    expect(isPermissionAuditMode(['--permission'], '"" foo --permission-audit')).toBe(false)
    expect(isPermissionAuditMode(['--permission'], '--title foo --permission-audit')).toBe(true)
    expect(isPermissionAuditMode(['--permission'], '"" --permission-audit')).toBe(true)
  })
})

describe('findPermissionFlagsInNodeOptions and warning formatting', () => {
  it('finds normalized permission flags in NODE_OPTIONS and ignores unrelated or V8 flags', () => {
    const flags = findPermissionFlagsInNodeOptions(
      [
        '--max-old-space-size=512',
        '--permission',
        '--permission_audit',
        '"--allow-fs-read=/tmp/a b"',
        '--allow_net',
        '--no-permission-audit',
        '--allow-env=',
        '--allow_env',
        '--allow-natives-syntax',
        '--allow-unsafe-function-constructor',
      ].join(' '),
    )
    expect(flags).toEqual([
      '--permission',
      '--permission-audit',
      '--allow-fs-read',
      '--allow-net',
      '--no-permission-audit',
      '--allow-env',
    ])
    expect(
      findPermissionFlagsInNodeOptions(
        '--max-old-space-size=512 --allow-natives-syntax --allow-unsafe-function-constructor',
      ),
    ).toEqual([])
    const warning = formatNodeOptionsPermissionWarning(['--permission', '--allow-fs-read'])
    expect(warning).toContain('--permission, --allow-fs-read')
    expect(warning).toContain('NODE_OPTIONS')
  })
})

describe('stripPermissionFlags', () => {
  it('removes permission flags in both value forms and keeps every other argument', () => {
    const execArgv = [
      '--permission',
      '--import',
      './register.mjs',
      '--allow-fs-read=/a',
      '--allow-fs-write',
      '/b',
      '--allow_fs_read',
      '/c',
      '--allow-fs-read=',
      '--conditions=dev',
      '--allow_net',
      '--allow-natives-syntax',
      '--allow_child_process',
      '--no-permission',
      '--no-permission-audit',
      '--no-allow-net',
      '--allow-env',
      'FOO',
      '--allow-env',
      '--no-warnings',
      '--allow-env=',
      '--no-allow-env',
      '--allow-unsafe-function-constructor',
      '--permission_audit',
    ]
    stripPermissionFlags(execArgv)
    expect(execArgv).toEqual([
      '--import',
      './register.mjs',
      '--conditions=dev',
      '--allow-natives-syntax',
      '--no-warnings',
      '--allow-unsafe-function-constructor',
    ])
  })

  it('strips permission flags from NODE_OPTIONS while preserving quoting, V8 flags, and empty-= neighbors', () => {
    expect(
      stripPermissionFlagsFromNodeOptions(
        [
          '--require="/tmp/my loader.mjs"',
          '"--allow-fs-read=/a b"',
          '--allow_fs_read',
          '"/c d"',
          '--allow-fs-read=',
          '--max-old-space-size=256',
          '--allow_net',
          '--no-permission-audit',
          '--allow-env',
          'FOO',
          '--allow-env',
          '--allow-natives-syntax',
          '--allow-unsafe-function-constructor',
        ].join(' '),
      ),
    ).toBe(
      '--require="/tmp/my loader.mjs" --max-old-space-size=256 --allow-natives-syntax --allow-unsafe-function-constructor',
    )

    expect(
      stripPermissionFlagsFromNodeOptions('--permission --allow-fs-read=* --allow-env=FOO', {
        onlyAllowEnv: true,
      }),
    ).toBe('--permission --allow-fs-read=*')

    expect(stripPermissionFlagsFromNodeOptions('--permission --allow-net')).toBeUndefined()
    // Empty quoted tokens must not absorb separate-value permission arguments or linger.
    expect(
      stripPermissionFlagsFromNodeOptions('--permission --allow-fs-read "" /tmp'),
    ).toBeUndefined()
    expect(stripPermissionFlagsFromNodeOptions('--allow-env "" FOO')).toBeUndefined()
    expect(stripPermissionFlagsFromNodeOptions('--permission ""')).toBeUndefined()
  })

  it('updates or deletes NODE_OPTIONS in env across POSIX and win32', () => {
    const posixEnv: NodeJS.ProcessEnv = { NODE_OPTIONS: '--permission --allow-net' }
    expect(stripNodeOptionsPermissionFlags(posixEnv, { platform: 'linux' })).toBe(true)
    expect('NODE_OPTIONS' in posixEnv).toBe(false)

    const unchangedEnv: NodeJS.ProcessEnv = { NODE_OPTIONS: '--max-old-space-size=256' }
    expect(stripNodeOptionsPermissionFlags(unchangedEnv, { platform: 'linux' })).toBe(false)
    expect(unchangedEnv['NODE_OPTIONS']).toBe('--max-old-space-size=256')

    const winEnv: NodeJS.ProcessEnv = {
      NODE_OPTIONS: '--max-old-space-size=256 --permission',
      node_options: '--allow-env=',
    }
    expect(stripNodeOptionsPermissionFlags(winEnv, { platform: 'win32' })).toBe(true)
    expect(winEnv['NODE_OPTIONS']).toBe('--max-old-space-size=256')
    expect('node_options' in winEnv).toBe(false)
  })
})

describe('plain Node child smoke tests for NODE_OPTIONS permission handling', () => {
  it('avoids child permission leaks and --allow-env exit-9 after scrubbing', () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_OPTIONS: '--max-old-space-size=256 --permission --allow-fs-read=/tmp --allow-env=',
    }
    stripNodeOptionsPermissionFlags(env)
    const scrubbed = spawnSync(
      process.execPath,
      [
        '-e',
        'console.log(JSON.stringify({ perm: process.permission !== undefined, opts: process.env.NODE_OPTIONS }))',
      ],
      { env, encoding: 'utf8', timeout: 10_000 },
    )
    expect(scrubbed.error).toBeUndefined()
    expect(scrubbed.status).toBe(0)
    expect(JSON.parse(scrubbed.stdout.trim())).toEqual({
      perm: false,
      opts: '--max-old-space-size=256',
    })

    if (!process.allowedNodeEnvironmentFlags.has('--allow-env')) {
      const rawExit9 = spawnSync(process.execPath, ['-e', 'process.exit(0)'], {
        env: { ...process.env, NODE_OPTIONS: '--allow-env=' },
        encoding: 'utf8',
        timeout: 10_000,
      })
      expect(rawExit9.status).toBe(9)

      const onlyAllowEnv: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_OPTIONS: '--permission --allow-fs-read=* --allow-env=',
      }
      stripNodeOptionsPermissionFlags(onlyAllowEnv, { onlyAllowEnv: true })
      const keptPerm = spawnSync(
        process.execPath,
        ['-e', 'console.log(String(process.permission !== undefined))'],
        { env: onlyAllowEnv, encoding: 'utf8', timeout: 10_000 },
      )
      expect(keptPerm.error).toBeUndefined()
      expect(keptPerm.status).toBe(0)
      expect(keptPerm.stdout.trim()).toBe('true')
    }
  })

  it('allows fs.readFileSync under live NODE_OPTIONS="--permission-audit"', () => {
    const thisFile = fileURLToPath(import.meta.url)
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        'const fs = require("node:fs"); console.log(fs.readFileSync(process.argv[1], "utf8").length > 0)',
        thisFile,
      ],
      {
        env: { ...process.env, NODE_OPTIONS: '--permission-audit' },
        encoding: 'utf8',
        timeout: 10_000,
      },
    )
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('true')
  })

  it('keeps installer child restricted under CLI --permission when NODE_OPTIONS has positional or empty-quote tokens', () => {
    for (const rawNodeOptions of ['foo', '-', '--permission --allow-fs-read "" /tmp']) {
      const installerEnv = buildElectronInstallerEnv(
        { ...process.env, NODE_OPTIONS: rawNodeOptions },
        { execArgv: ['--permission', '--allow-child-process'] },
      )
      expect('NODE_OPTIONS' in installerEnv).toBe(false)
      // Spawn a parent under CLI --permission that spawns a grandchild using installerEnv.
      const parent = spawnSync(
        process.execPath,
        [
          '--permission',
          '--allow-child-process',
          '-e',
          [
            'const cp = require("node:child_process");',
            'const env = JSON.parse(process.argv[1]);',
            'const child = cp.spawnSync(process.execPath, ["-e", "console.log(String(process.permission !== undefined))"], { env, encoding: "utf8" });',
            'console.log(child.status, (child.stdout || child.stderr).trim());',
          ].join(' '),
          JSON.stringify(installerEnv),
        ],
        {
          env: { ...process.env, NODE_OPTIONS: '' },
          encoding: 'utf8',
          timeout: 10_000,
        },
      )
      expect(parent.error).toBeUndefined()
      expect(parent.status).toBe(0)
      expect(parent.stdout.trim()).toBe('0 true')
    }
  })
})

describe('assertNodePermissions', () => {
  it('passes without the permission model or with every scope granted', () => {
    expect(() => assertNodePermissions(['child', 'net'], undefined)).not.toThrow()
    expect(() => assertNodePermissions(['child', 'net'], grant('child', 'net'))).not.toThrow()
  })

  it('names exactly the flags that are missing', () => {
    expect(() => assertNodePermissions(['child', 'net'], grant('child'))).toThrow(
      expect.objectContaining({
        code: 'HOST_PERMISSION_DENIED',
        details: { missing_flags: ['--allow-net'] },
      }),
    )
    expect(() => assertNodePermissions(['child', 'net'], grant())).toThrow(
      expect.objectContaining({
        details: { missing_flags: ['--allow-child-process', '--allow-net'] },
      }),
    )
  })

  it('does not refuse in audit mode, which denies nothing', async () => {
    stubPermission(grant())
    expect(() => assertNodePermissions(['net'])).toThrow()
    process.execArgv.push('--permission-audit')
    vi.resetModules()
    const audited = await import('../src/runtime/node-permission.js')
    expect(() => audited.assertNodePermissions(['net'])).not.toThrow()
    expect(audited.hasDirectoryGrant('/screenshots', true)).toBe(true)
  })

  it('recognizes NODE_OPTIONS="--permission-audit" at module load and snapshots startup flags', async () => {
    stubPermission(grant())
    process.env['NODE_OPTIONS'] = '--permission-audit'
    vi.resetModules()
    const audited = await import('../src/runtime/node-permission.js')
    expect(() => audited.assertNodePermissions(['net'])).not.toThrow()
    expect(audited.hasDirectoryGrant('/screenshots', true)).toBe(true)
    expect(audited.getStartupNodeOptionsPermissionFlags()).toEqual(['--permission-audit'])
  })
})

describe('tools with missing Node grants', () => {
  it('refuse before reaching the transport or the port scan', async () => {
    const transport = new FakeTransport({})
    const reached = [
      vi.spyOn(transport, 'launch'),
      vi.spyOn(transport, 'attach'),
      vi.spyOn(transport, 'inject'),
    ]
    const discover = vi.fn()
    const dispatcher = new Dispatcher({
      sessions: new SessionManager(),
      transports: new TransportRegistry({ transports: [transport] }),
    })
    const tools = [
      makeLaunchTool({ fileExists: () => true }),
      attachTool,
      injectTool,
      makeDiscoverTool({ discover }),
    ]
    dispatcher.registerAll(tools)
    for (const { description } of tools) expect(description).toContain('HOST_PERMISSION_DENIED')
    stubPermission(grant('child'))

    for (const [tool, args] of [
      ['electron_launch', { main: path.resolve('main.js') }],
      ['electron_attach', { port: 9222 }],
      ['electron_inject', { pid: 4242 }],
      ['electron_discover_running', {}],
    ] as const) {
      expect(await dispatcher.dispatch(tool, args), tool).toMatchObject({
        ok: false,
        code: 'HOST_PERMISSION_DENIED',
        details: { missing_flags: ['--allow-net'] },
      })
    }
    for (const spy of [...reached, discover]) expect(spy).not.toHaveBeenCalled()
  })
})
