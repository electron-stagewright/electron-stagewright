import { execFile as execFileCb } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vite-plus/test'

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
})
