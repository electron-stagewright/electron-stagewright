import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { FakeSession, FakeTransport } from './helpers/fake-transport.js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { detectAppEntry } from '../src/runtime/detect-app-entry.js'
import { NOOP_LOGGER } from '../src/server/logger.js'
import { createServer, type StagewrightServer } from '../src/server/server.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { makeLaunchTool } from '../src/tools/lifecycle/launch.js'

const dirs: string[] = []
const servers: StagewrightServer[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close().catch(() => undefined)))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('detectAppEntry', () => {
  it('prefers package.json main over build-tool fallbacks', () => {
    const root = makeTempDir('stagewright-detect-')
    mkdirSync(path.join(root, 'src'), { recursive: true })
    mkdirSync(path.join(root, 'dist'), { recursive: true })
    writeFileSync(path.join(root, 'src', 'entry.js'), '// pkg main\n')
    writeFileSync(path.join(root, 'dist', 'main.js'), '// fallback\n')
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ main: './src/entry' }))

    const res = detectAppEntry(root)
    expect(res.entry).toEqual({
      main: path.join(root, 'src', 'entry.js'),
      source: 'package.json:main',
    })
  })

  it.each([
    ['.vite/build/main.js', 'electron-forge-vite'],
    ['out/main/index.js', 'electron-vite'],
    ['dist-electron/main.js', 'vite-plugin-electron'],
    ['dist/main.js', 'dist'],
  ] as const)('detects %s (%s) when package.json main is absent', (rel, source) => {
    const root = makeTempDir('stagewright-detect-')
    const full = path.join(root, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, '// entry\n')

    const res = detectAppEntry(root)
    expect(res.entry).toEqual({ main: full, source })
  })

  it('refuses a package.json main or symlink that escapes appRoot', () => {
    const outside = makeTempDir('stagewright-outside-')
    const outsideFile = path.join(outside, 'evil.js')
    writeFileSync(outsideFile, '// outside\n')

    const root = makeTempDir('stagewright-confined-')
    mkdirSync(path.join(root, 'dist'), { recursive: true })
    symlinkSync(outsideFile, path.join(root, 'dist', 'main.js'))
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ main: '../evil.js' }))

    const res = detectAppEntry(root)
    expect(res.entry).toBeUndefined()
  })

  it('skips TypeScript source entries in package.json main and falls back to built JS output', () => {
    const root = makeTempDir('stagewright-ts-main-')
    mkdirSync(path.join(root, 'src'), { recursive: true })
    mkdirSync(path.join(root, 'dist'), { recursive: true })
    writeFileSync(path.join(root, 'src', 'main.ts'), 'export {}\n')
    writeFileSync(path.join(root, 'dist', 'main.js'), '// built\n')
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ main: 'src/main.ts' }))

    const res = detectAppEntry(root)
    expect(res.entry).toEqual({
      main: path.join(root, 'dist', 'main.js'),
      source: 'dist',
    })
  })
})

describe('electron_launch auto-detection under --app-root', () => {
  it('auto-detects the main entry when electron_launch({}) is called with --app-root', async () => {
    const root = makeTempDir('stagewright-launch-auto-')
    mkdirSync(path.join(root, 'out', 'main'), { recursive: true })
    const entry = path.join(root, 'out', 'main', 'index.js')
    writeFileSync(entry, '// electron-vite main\n')

    const transport = new FakeTransport({ session: new FakeSession({ id: 'auto-session' }) })
    const launchSpy = vi.spyOn(transport, 'launch')
    const server = await createServer({
      logger: NOOP_LOGGER,
      appRoot: root,
      transports: new TransportRegistry({ transports: [transport] }),
      tools: [
        makeLaunchTool({
          resolveProjectElectron: async () => ({
            ok: false,
            code: 'ELECTRON_RUNTIME_MISSING',
            message: 'no project electron',
          }),
        }),
      ],
    })
    servers.push(server)

    const res = await server.dispatcher.dispatch('electron_launch', { readyTimeoutMs: 0 })
    expect(res).toMatchObject({
      ok: true,
      session_id: 'auto-session',
      detected_main: entry,
      detected_entry_source: 'electron-vite',
    })
    expect(launchSpy).toHaveBeenCalledWith(expect.objectContaining({ appPath: entry }))
  })

  it('returns BAD_ARGUMENT with probed paths when --app-root contains no detectable entry', async () => {
    const root = makeTempDir('stagewright-launch-empty-')
    const transport = new FakeTransport({ session: new FakeSession({ id: 'unused' }) })
    const server = await createServer({
      logger: NOOP_LOGGER,
      appRoot: root,
      transports: new TransportRegistry({ transports: [transport] }),
      tools: [makeLaunchTool()],
    })
    servers.push(server)

    const res = await server.dispatcher.dispatch('electron_launch', {})
    expect(res).toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      details: { app_root: root },
    })
  })
})
