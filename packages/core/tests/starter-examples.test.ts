import { type ChildProcess, execFile as execFileCb } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import {
  buildDevServerElectronArgs,
  buildElectronChildEnv,
  killProcessTree,
  registerSignalCleanup,
  SignalAbortError,
  stopChild,
} from '../../../examples/electron-vite/scenario.js'
import { parseExecScript } from '../src/cli-driver.js'
import { detectAppEntry } from '../src/runtime/detect-app-entry.js'
import { DEFAULT_TOOLS } from '../src/tools/index.js'

const execFile = promisify(execFileCb)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const EXAMPLES_DIR = path.join(REPO_ROOT, 'examples')

interface StarterSpec {
  readonly dir: string
  readonly name: string
  readonly main: string
  readonly expectedSource: 'electron-forge-vite' | 'electron-vite'
  readonly outputFiles: readonly string[]
  readonly htmlPath: string
  readonly buildOutputRoot: string
}

const STARTERS: readonly StarterSpec[] = [
  {
    dir: 'electron-forge-vite',
    name: '@electron-stagewright/example-electron-forge-vite',
    main: '.vite/build/main.js',
    expectedSource: 'electron-forge-vite',
    outputFiles: [
      '.vite/build/main.js',
      '.vite/build/preload.cjs',
      '.vite/renderer/main_window/index.html',
    ],
    htmlPath: '.vite/renderer/main_window/index.html',
    buildOutputRoot: '.vite',
  },
  {
    dir: 'electron-vite',
    name: '@electron-stagewright/example-electron-vite',
    main: './out/main/index.js',
    expectedSource: 'electron-vite',
    outputFiles: ['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html'],
    htmlPath: 'out/renderer/index.html',
    buildOutputRoot: 'out',
  },
]

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  )
})

describe('build-tool starter fixtures (Electron Forge Vite & electron-vite)', () => {
  it.each(STARTERS)(
    '$dir declares a private ESM workspace manifest with build and scenario scripts',
    async (starter) => {
      const starterDir = path.join(EXAMPLES_DIR, starter.dir)
      const raw = await readFile(path.join(starterDir, 'package.json'), 'utf8')
      const pkg = JSON.parse(raw) as {
        readonly name?: unknown
        readonly private?: unknown
        readonly type?: unknown
        readonly main?: unknown
        readonly scripts?: Record<string, unknown>
      }

      expect(pkg.name).toBe(starter.name)
      expect(pkg.private).toBe(true)
      expect(pkg.type).toBe('module')
      expect(pkg.main).toBe(starter.main)
      expect(typeof pkg.scripts?.['build']).toBe('string')
      expect(typeof pkg.scripts?.['scenario']).toBe('string')
      expect(typeof pkg.scripts?.['typecheck']).toBe('string')

      // No build outputs should be tracked in git.
      const tracked = await execFile(
        'git',
        ['ls-files', path.posix.join('examples', starter.dir, starter.buildOutputRoot)],
        { cwd: REPO_ROOT },
      )
      expect(tracked.stdout.trim()).toBe('')
    },
  )

  it.each(STARTERS)(
    '$dir builds authentic output bundles with relative asset paths and auto-detects via detectAppEntry',
    async (starter) => {
      const starterDir = path.join(EXAMPLES_DIR, starter.dir)
      const buildScript = path.join(starterDir, 'build.mjs')
      const outRoot = await makeTempDir(`sw-starter-${starter.dir}-`)

      await execFile(process.execPath, [buildScript, '--out-dir', outRoot], { cwd: starterDir })

      for (const rel of starter.outputFiles) {
        const full = path.join(outRoot, rel)
        const info = await stat(full)
        expect(info.isFile(), `${rel} should be emitted`).toBe(true)
        expect(info.size, `${rel} should be non-empty`).toBeGreaterThan(0)
      }

      // Renderer HTML must use relative ./ asset URLs so BrowserWindow.loadFile works under file://.
      const html = await readFile(path.join(outRoot, starter.htmlPath), 'utf8')
      expect(html).not.toMatch(/(?:src|href)=["']\/assets\//)
      expect(html).toMatch(/(?:src|href)=["']\.\/assets\//)

      const expectedMain = path.resolve(outRoot, starter.main)

      // Without package.json, detectAppEntry matches the build-tool fallback detector.
      const fallback = detectAppEntry(outRoot)
      expect(fallback.entry).toEqual({
        main: expectedMain,
        source: starter.expectedSource,
      })

      // With package.json present, detectAppEntry resolves package.json:main to the same file.
      await cp(path.join(starterDir, 'package.json'), path.join(outRoot, 'package.json'))
      const fromPkg = detectAppEntry(outRoot)
      expect(fromPkg.entry).toEqual({
        main: expectedMain,
        source: 'package.json:main',
      })
    },
    30_000,
  )

  it.each(STARTERS)(
    '$dir build.mjs rejects unknown arguments and missing --out-dir value',
    async (starter) => {
      const starterDir = path.join(EXAMPLES_DIR, starter.dir)
      const buildScript = path.join(starterDir, 'build.mjs')

      await expect(
        execFile(process.execPath, [buildScript, '--unknown-flag'], { cwd: starterDir }),
      ).rejects.toMatchObject({ stderr: expect.stringMatching(/unknown argument/i) })
      await expect(
        execFile(process.execPath, [buildScript, '--out-dir'], { cwd: starterDir }),
      ).rejects.toMatchObject({ stderr: expect.stringMatching(/--out-dir/i) })
    },
  )

  it.each(STARTERS)(
    '$dir verify.exec.json parses cleanly and validates every tool step',
    async (starter) => {
      const raw = await readFile(path.join(EXAMPLES_DIR, starter.dir, 'verify.exec.json'), 'utf8')
      const steps = parseExecScript(raw)
      expect(steps.length).toBeGreaterThan(0)

      const toolsByName = new Map(DEFAULT_TOOLS.map((tool) => [tool.name, tool]))
      for (const step of steps) {
        const tool = toolsByName.get(step.tool)
        expect(tool, `unknown tool in ${starter.dir}/verify.exec.json: ${step.tool}`).toBeDefined()
        const rawArgs = (step.args ?? {}) as Record<string, unknown>
        const substituted: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(rawArgs)) {
          substituted[k] = k === 'sessionId' && v === '$session' ? 'sess-test' : v
        }
        const parsed = tool?.inputSchema.safeParse(substituted)
        expect(
          parsed?.success,
          `invalid args for ${step.tool} in ${starter.dir}/verify.exec.json: ${JSON.stringify(parsed?.error?.issues)}`,
        ).toBe(true)
      }
    },
  )

  it('documents .mcp.json (--app-root) and CLI verification in both READMEs and indexes them in examples/README.md', async () => {
    const indexReadme = await readFile(path.join(EXAMPLES_DIR, 'README.md'), 'utf8')
    expect(indexReadme).toContain('## Build-tool starters')

    for (const starter of STARTERS) {
      expect(indexReadme).toContain(`./${starter.dir}/`)
      expect(indexReadme).toContain(`./${starter.dir}/README.md`)

      const readme = await readFile(path.join(EXAMPLES_DIR, starter.dir, 'README.md'), 'utf8')
      expect(readme).toContain('.mcp.json')
      expect(readme).toContain('--app-root')
      expect(readme).toContain('verify.exec.json')
      expect(readme).toContain('electron_launch')
    }

    const electronViteReadme = await readFile(
      path.join(EXAMPLES_DIR, 'electron-vite', 'README.md'),
      'utf8',
    )
    expect(electronViteReadme).toContain('electron_attach')
  })

  it.each([
    {
      dir: 'electron-forge-vite',
      mainRel: '.vite/build/main.js',
      htmlRel: '.vite/renderer/main_window/index.html',
      devUrlEnv: 'MAIN_WINDOW_VITE_DEV_SERVER_URL',
      ipcChannel: 'forge:echo',
    },
    {
      dir: 'electron-vite',
      mainRel: 'out/main/index.js',
      htmlRel: 'out/renderer/index.html',
      devUrlEnv: 'ELECTRON_RENDERER_URL',
      ipcChannel: 'app:ping',
    },
  ])(
    '$dir main process enforces packaged-mode dev URL gate, rejects credentials, sets security defaults, pins navigation, and validates IPC senderFrame',
    async ({ dir, mainRel, htmlRel, devUrlEnv, ipcChannel }) => {
      const starterDir = path.join(EXAMPLES_DIR, dir)
      const outRoot = await makeTempDir(`sw-starter-sec-${dir}-`)
      await execFile(process.execPath, [path.join(starterDir, 'build.mjs'), '--out-dir', outRoot], {
        cwd: starterDir,
      })

      const mainUrl = pathToFileURL(path.join(outRoot, mainRel)).href
      const builtHtmlUrl = pathToFileURL(path.join(outRoot, htmlRel)).href

      interface MainProbeResult {
        readonly webPreferences: Record<string, unknown>
        readonly loadedUrl: string | null
        readonly loadedFile: string | null
        readonly windowOpenAction: unknown
        readonly navAllowedBlocked: boolean | null
        readonly navEvilBlocked: boolean | null
        readonly navOtherFileBlocked: boolean | null
        readonly ipcAllowedOk: boolean
        readonly ipcEvilRejected: boolean
        readonly ipcMissingFrameRejected: boolean
        readonly ipcCredsRejected: boolean
      }

      async function probeMain(opts: {
        readonly isPackaged: boolean
        readonly devUrlValue?: string
        readonly allowedTestUrl: string
      }): Promise<MainProbeResult> {
        const script = `
          import { registerHooks } from 'node:module'
          const state = {
            webPreferences: null,
            loadedUrl: null,
            loadedFile: null,
            windowOpenHandler: null,
            willNavigateHandler: null,
            ipcHandler: null,
          }
          globalThis.__SW_MOCK_ELECTRON__ = {
            app: {
              isPackaged: ${JSON.stringify(opts.isPackaged)},
              whenReady: () => Promise.resolve(),
              on: () => {},
              quit: () => {},
            },
            ipcMain: {
              handle: (channel, fn) => {
                if (channel === ${JSON.stringify(ipcChannel)}) state.ipcHandler = fn
              },
            },
            BrowserWindow: class {
              constructor(options) {
                state.webPreferences = options.webPreferences ?? null
                this.webContents = {
                  setWindowOpenHandler: (fn) => { state.windowOpenHandler = fn },
                  on: (event, fn) => { if (event === 'will-navigate') state.willNavigateHandler = fn },
                }
              }
              loadURL(u) { state.loadedUrl = u; return Promise.resolve() }
              loadFile(f) { state.loadedFile = f; return Promise.resolve() }
            },
          }
          registerHooks({
            resolve(specifier, context, nextResolve) {
              if (specifier === 'electron') return { url: 'sw-mock://electron', shortCircuit: true }
              return nextResolve(specifier, context)
            },
            load(url, context, nextLoad) {
              if (url === 'sw-mock://electron') {
                return {
                  format: 'module',
                  shortCircuit: true,
                  source: 'export const { app, BrowserWindow, ipcMain } = globalThis.__SW_MOCK_ELECTRON__;',
                }
              }
              return nextLoad(url, context)
            },
          })
          await import(${JSON.stringify(mainUrl)})
          await new Promise((r) => setImmediate(r))
          function testNav(u) {
            if (!state.willNavigateHandler) return null
            let blocked = false
            state.willNavigateHandler({ preventDefault() { blocked = true } }, u)
            return blocked
          }
          async function testIpc(senderFrame) {
            if (!state.ipcHandler) return 'missing'
            try {
              await state.ipcHandler({ senderFrame }, 'hello')
              return 'ok'
            } catch {
              return 'rejected'
            }
          }
          const out = {
            webPreferences: state.webPreferences,
            loadedUrl: state.loadedUrl,
            loadedFile: state.loadedFile,
            windowOpenAction: state.windowOpenHandler ? state.windowOpenHandler({ url: 'https://evil.example/' }) : null,
            navAllowedBlocked: testNav(${JSON.stringify(opts.allowedTestUrl)}),
            navEvilBlocked: testNav('https://evil.example/'),
            navOtherFileBlocked: testNav('file:///etc/passwd'),
            ipcAllowedOk: (await testIpc({ url: ${JSON.stringify(opts.allowedTestUrl)} })) === 'ok',
            ipcEvilRejected: (await testIpc({ url: 'https://evil.example/' })) === 'rejected',
            ipcMissingFrameRejected: (await testIpc(undefined)) === 'rejected',
            ipcCredsRejected: (await testIpc({ url: 'http://user:pass@127.0.0.1:5173/' })) === 'rejected',
          }
          process.stdout.write(JSON.stringify(out))
        `
        const env: NodeJS.ProcessEnv = { ...process.env }
        delete env[devUrlEnv]
        if (opts.devUrlValue !== undefined) env[devUrlEnv] = opts.devUrlValue
        const { stdout } = await execFile(process.execPath, ['--input-type=module', '-e', script], {
          cwd: outRoot,
          env,
        })
        return JSON.parse(stdout) as MainProbeResult
      }

      // 1. Packaged app must ignore dev-server URL and load the bundled file.
      const packaged = await probeMain({
        isPackaged: true,
        devUrlValue: 'http://127.0.0.1:5173',
        allowedTestUrl: builtHtmlUrl,
      })
      expect(packaged.loadedUrl).toBeNull()
      expect(packaged.loadedFile).toContain(path.basename(htmlRel))
      expect(packaged.webPreferences).toMatchObject({
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
      })
      expect(packaged.windowOpenAction).toEqual({ action: 'deny' })
      expect(packaged.navAllowedBlocked).toBe(false)
      expect(packaged.navEvilBlocked).toBe(true)
      expect(packaged.navOtherFileBlocked).toBe(true)
      expect(packaged.ipcAllowedOk).toBe(true)
      expect(packaged.ipcEvilRejected).toBe(true)
      expect(packaged.ipcMissingFrameRejected).toBe(true)

      // 2. Embedded credentials in dev-server URL must be rejected even when unpackaged.
      const withCreds = await probeMain({
        isPackaged: false,
        devUrlValue: 'http://user:pass@127.0.0.1:5173',
        allowedTestUrl: builtHtmlUrl,
      })
      expect(withCreds.loadedUrl).toBeNull()
      expect(withCreds.loadedFile).toContain(path.basename(htmlRel))

      // 3. Unpackaged app with clean loopback dev URL loads it and pins navigation/IPC to its origin.
      const devMode = await probeMain({
        isPackaged: false,
        devUrlValue: 'http://127.0.0.1:5173',
        allowedTestUrl: 'http://127.0.0.1:5173/',
      })
      expect(devMode.loadedUrl).toBe('http://127.0.0.1:5173/')
      expect(devMode.loadedFile).toBeNull()
      expect(devMode.navAllowedBlocked).toBe(false)
      expect(devMode.navEvilBlocked).toBe(true)
      expect(devMode.navOtherFileBlocked).toBe(true)
      expect(devMode.ipcAllowedOk).toBe(true)
      expect(devMode.ipcEvilRejected).toBe(true)
      expect(devMode.ipcCredsRejected).toBe(true)
    },
    30_000,
  )

  it('electron-vite scenario strips ELECTRON_RUN_AS_NODE, pins CDP to 127.0.0.1, terminates Windows trees, bounds stopChild, and cancels cleanly on signals', async () => {
    // Strip ELECTRON_RUN_AS_NODE from direct Electron spawns (case-insensitively on Windows).
    const posixEnv = buildElectronChildEnv(
      { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' },
      'http://127.0.0.1:5173',
      'darwin',
    )
    expect(posixEnv['ELECTRON_RUN_AS_NODE']).toBeUndefined()
    expect(posixEnv['ELECTRON_RENDERER_URL']).toBe('http://127.0.0.1:5173')
    expect(posixEnv['PATH']).toBe('/usr/bin')

    const winEnv = buildElectronChildEnv(
      { Path: 'C:\\Windows', electron_run_as_node: '1', Electron_Run_As_Node: 'true' },
      'http://127.0.0.1:5173',
      'win32',
    )
    expect(winEnv['electron_run_as_node']).toBeUndefined()
    expect(winEnv['Electron_Run_As_Node']).toBeUndefined()
    expect(winEnv['ELECTRON_RENDERER_URL']).toBe('http://127.0.0.1:5173')

    // Pin CDP bind address to loopback.
    const args = buildDevServerElectronArgs('/app/out/main/index.js')
    expect(args).toEqual([
      '/app/out/main/index.js',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
    ])

    // On Windows, SIGTERM must invoke System32 taskkill.exe /PID <pid> /T /F so child Chromium processes are not orphaned.
    const winChild = Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess
    const runTaskkill = vi.fn(() => 0)
    expect(killProcessTree(winChild, 'SIGTERM', 'win32', { runTaskkill })).toBe(true)
    expect(runTaskkill).toHaveBeenCalledWith(expect.stringMatching(/\\System32\\taskkill\.exe$/i), [
      '/PID',
      '4242',
      '/T',
      '/F',
    ])
    expect(winChild.kill).not.toHaveBeenCalled()

    // stopChild resolves boundedly when kill() returns false AND when exit is missed after SIGKILL.
    const fakeChildDead = Object.assign(new EventEmitter(), {
      pid: 999_999,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => false),
    }) as unknown as ChildProcess
    const killTreeFalse = vi.fn(() => false)
    await expect(
      stopChild(fakeChildDead, { graceMs: 20, killTimeoutMs: 20, killTree: killTreeFalse }),
    ).resolves.toBeUndefined()
    expect(killTreeFalse).toHaveBeenCalledWith(fakeChildDead, 'SIGTERM', expect.any(String))
    expect(killTreeFalse).toHaveBeenCalledWith(fakeChildDead, 'SIGKILL', expect.any(String))

    const fakeChildHung = Object.assign(new EventEmitter(), {
      pid: 999_998,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess
    const killTreeTrue = vi.fn(() => true)
    await expect(
      stopChild(fakeChildHung, { graceMs: 20, killTimeoutMs: 20, killTree: killTreeTrue }),
    ).resolves.toBeUndefined()
    expect(killTreeTrue).toHaveBeenCalledWith(fakeChildHung, 'SIGTERM', expect.any(String))
    expect(killTreeTrue).toHaveBeenCalledWith(fakeChildHung, 'SIGKILL', expect.any(String))

    // Signal cleanup removes SIGINT/SIGTERM listeners immediately on trigger and aborts subsequent steps.
    const fakeProcess = new EventEmitter()
    const cleanupSpy = vi.fn()
    const handle = registerSignalCleanup(cleanupSpy, fakeProcess)
    expect(fakeProcess.listenerCount('SIGINT')).toBe(1)
    expect(fakeProcess.listenerCount('SIGTERM')).toBe(1)
    expect(handle.signal.aborted).toBe(false)

    fakeProcess.emit('SIGINT')
    expect(fakeProcess.listenerCount('SIGINT')).toBe(0)
    expect(fakeProcess.listenerCount('SIGTERM')).toBe(0)
    expect(cleanupSpy).toHaveBeenCalledTimes(1)
    expect(cleanupSpy).toHaveBeenCalledWith('SIGINT')
    expect(handle.signal.aborted).toBe(true)
    expect(handle.signal.reason).toBeInstanceOf(SignalAbortError)
    expect((handle.signal.reason as SignalAbortError).exitCode).toBe(130)

    // Unregistering without a signal also removes both listeners cleanly.
    const handle2 = registerSignalCleanup(vi.fn(), fakeProcess)
    expect(fakeProcess.listenerCount('SIGINT')).toBe(1)
    expect(fakeProcess.listenerCount('SIGTERM')).toBe(1)
    handle2.unregister()
    expect(fakeProcess.listenerCount('SIGINT')).toBe(0)
    expect(fakeProcess.listenerCount('SIGTERM')).toBe(0)
  })
})
