/**
 * `--app-root` confinement when Node's permission model hides folders above the granted ones.
 * Real files and links with a gated `node:fs`, so the rule is checked without a second process.
 */

import type * as NodeFs from 'node:fs'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { canonicalizeForConfinement, isWithinRoot } from '../src/tools/app-root.js'
import { setFilesTool } from '../src/tools/interaction/form.js'
import { makeLaunchTool } from '../src/tools/lifecycle/launch.js'
import { makeScreenshotTool } from '../src/tools/observe/screenshot.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

const gate = vi.hoisted(() => ({
  granted: undefined as string[] | undefined,
  /** Folder the operating system itself refuses. */
  eacces: undefined as string | undefined,
}))

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>()
  const nodePath = await import('node:path')
  // Node checks the literal path it is given, not the target of a link.
  const check = (target: unknown): void => {
    if (gate.granted === undefined) return
    const literal = nodePath.resolve(String(target))
    const allowed = gate.granted.some(
      (dir) => literal === dir || literal.startsWith(`${dir}${nodePath.sep}`),
    )
    const code = literal === gate.eacces ? 'EACCES' : 'ERR_ACCESS_DENIED'
    if (!allowed) throw Object.assign(new Error('restricted'), { code })
  }
  const gated = <Args extends unknown[], Result>(fn: (...args: Args) => Result) =>
    ((...args: Args): Result => {
      check(args[0])
      return fn(...args)
    }) as unknown
  return {
    ...fs,
    lstatSync: gated(fs.lstatSync),
    readlinkSync: gated(fs.readlinkSync),
    realpathSync: Object.assign(gated(fs.realpathSync) as object, {
      native: gated(fs.realpathSync.native),
    }),
  }
})

let base: string
let root: string

beforeEach(() => {
  gate.granted = undefined
  gate.eacces = undefined
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'sw-approot-perm-')))
  root = path.join(base, 'app')
  const outside = path.join(base, 'outside')
  mkdirSync(path.join(root, 'src'), { recursive: true })
  mkdirSync(outside)
  writeFileSync(path.join(root, 'src', 'main.js'), '')
  writeFileSync(path.join(outside, 'secret.txt'), '')
  symlinkSync(path.join(root, 'src'), path.join(root, 'inner'), 'dir')
  symlinkSync(outside, path.join(root, 'escape'), 'dir')
  symlinkSync(path.join(outside, 'missing.png'), path.join(root, 'dangling.png'), 'file')
  symlinkSync(path.join(root, 'loop-b'), path.join(root, 'loop-a'), 'file')
  symlinkSync(path.join(root, 'loop-a'), path.join(root, 'loop-b'), 'file')
})

afterEach(() => {
  gate.granted = undefined
  rmSync(base, { recursive: true, force: true })
})

const inside = [
  [],
  ['src', 'main.js'],
  ['new', 'shot.png'],
  ['src', '..', 'src', 'main.js'],
  ['inner', 'main.js'],
]
const refused = [
  ['..', 'outside', 'secret.txt'],
  ['src', '..', '..', 'outside', 'secret.txt'],
  ['escape', 'secret.txt'],
  ['escape', '..', 'app', 'src', 'main.js'],
  ['dangling.png'],
  ['loop-a'],
]

describe('app-root confinement under the Node permission model', () => {
  it('resolves existing, new and linked files inside a granted root', () => {
    for (const segments of inside) {
      const target = [root, ...segments].join(path.sep)
      gate.granted = undefined
      const open = canonicalizeForConfinement(target)
      gate.granted = [root]
      expect(open).toBeDefined()
      expect(canonicalizeForConfinement(target)).toBe(open)
      expect(isWithinRoot(root, target)).toBe(true)
    }
  })

  it('never accepts a path that is refused without restrictions, nor resolves it elsewhere', () => {
    for (const segments of [...inside, ...refused]) {
      const target = [root, ...segments].join(path.sep)
      gate.granted = undefined
      const open = canonicalizeForConfinement(target)
      for (const granted of [
        [root],
        [path.join(root, 'src')],
        [root, path.join(base, 'outside')],
      ]) {
        gate.granted = granted
        expect([undefined, open]).toContain(canonicalizeForConfinement(target))
      }
    }
  })

  it('refuses escapes, dangling links, loops and an ungranted root', () => {
    gate.granted = [root]
    for (const segments of refused) {
      expect(isWithinRoot(root, [root, ...segments].join(path.sep))).toBe(false)
    }
    gate.granted = [path.join(base, 'outside')]
    expect(canonicalizeForConfinement(root)).toBeUndefined()
    expect(isWithinRoot(root, path.join(root, 'src', 'main.js'))).toBe(false)
  })

  it('still refuses when the operating system denies a parent folder', () => {
    gate.granted = [root]
    for (const folder of [path.parse(root).root, base]) {
      gate.eacces = folder
      expect(canonicalizeForConfinement(path.join(root, 'src', 'main.js'))).toBeUndefined()
    }
  })

  it('blames the grants for an unreadable root, and the path for an escape', async () => {
    const sessions = new SessionManager()
    sessions.register(new FakeTransport(), new FakeSession({ id: 'sess' }))
    const dispatcher = new Dispatcher({ sessions, appRoot: root })
    dispatcher.registerAll([
      makeLaunchTool({ fileExists: () => true }),
      setFilesTool,
      makeScreenshotTool(),
    ])
    const permission = Object.getOwnPropertyDescriptor(process, 'permission')
    const has = (_: string, target?: string) => target === undefined || gate.granted?.[0] === root
    Object.defineProperty(process, 'permission', { value: { has }, configurable: true })
    const src = path.join(root, 'src')
    const ungranted = {
      code: 'HOST_PERMISSION_DENIED',
      details: { missing_flags: [`--allow-fs-read=${root}`] },
    }
    try {
      for (const [granted, file, expected] of [
        [src, path.join(src, 'main.js'), ungranted],
        [src, path.join(base, 'outside', 'secret.txt'), { code: 'BAD_ARGUMENT' }],
        [root, path.join(root, 'escape', 'secret.txt'), { code: 'BAD_ARGUMENT' }],
      ] as const) {
        gate.granted = [granted]
        for (const [tool, args] of [
          ['electron_launch', { main: file, allowMultiple: true }],
          [
            'electron_launch',
            { main: file, args: [`--user-data-dir=${file}`], allowMultiple: true },
          ],
          ['electron_set_files', { selector: '#file', paths: [file] }],
          ['electron_screenshot', { path: file }],
        ] as const) {
          expect(await dispatcher.dispatch(tool, args), tool).toMatchObject(expected)
        }
      }
    } finally {
      if (permission === undefined) Reflect.deleteProperty(process, 'permission')
      else Object.defineProperty(process, 'permission', permission)
    }
  })
})
