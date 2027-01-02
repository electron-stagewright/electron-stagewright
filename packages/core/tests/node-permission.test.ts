/**
 * Unit tests for running the server under Node's permission model: which flags are kept from child
 * processes, and the up-front refusal of tools whose grants are missing.
 */

import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { assertNodePermissions, stripPermissionFlags } from '../src/runtime/node-permission.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { attachTool, injectTool } from '../src/tools/lifecycle/attach.js'
import { makeDiscoverTool } from '../src/tools/lifecycle/discover.js'
import { makeLaunchTool } from '../src/tools/lifecycle/launch.js'
import { FakeTransport } from './helpers/fake-transport.js'

const originalExecArgv = [...process.execArgv]
const originalPermission = Object.getOwnPropertyDescriptor(process, 'permission')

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
  vi.resetModules()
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
      '--conditions=dev',
      '--allow-net',
      '--allow-natives-syntax',
      '--allow-child-process',
      '--no-warnings',
      '--allow-unsafe-function-constructor',
      '--permission-audit',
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
