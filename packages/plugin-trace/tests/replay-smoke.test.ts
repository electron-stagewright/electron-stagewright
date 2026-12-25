/**
 * Real-Electron replay smoke (ADR-009) — the acceptance proof that a recorded session replays
 * deterministically. Records a minimal-app session (launch -> snapshot -> click -> stop) into a
 * trace artifact, then replays that artifact against a FRESH server and asserts every call matched
 * (session ids are remapped to the new run). Exercises the whole seam end to end: the recorder's
 * observer, the `ctx.dispatch` re-dispatch path, and session-id remapping against a live renderer.
 *
 * Opt-in: runs only when `STAGEWRIGHT_E2E=1` (with `electron` + `playwright` installed). Skipped by
 * default so `pnpm test` stays fast and headless-CI-safe. Run locally with:
 *
 *   pnpm test:real
 *
 * @module
 */

import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { createServer } from '@electron-stagewright/core'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { REPLAY_EXIT_CODES, runReplayCli, type ReplayCliIo } from '../src/cli.js'
import { emitPlaywrightSpec, renderPlaywrightSpec } from '../src/codegen.js'
import tracePlugin from '../src/index.js'
import { readTrace } from '../src/recorder.js'
import { promoteTrace } from '../src/spec.js'

const execFileAsync = promisify(execFile)
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const coreRequire = createRequire(path.join(REPO_ROOT, 'packages', 'core', 'package.json'))
const PLAYWRIGHT_DIR = path.dirname(coreRequire.resolve('playwright/package.json'))
const CORE_NODE_MODULES = path.join(REPO_ROOT, 'packages', 'core', 'node_modules')

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'

// The minimal-app fixture lives in the core package's test fixtures; reach it by relative path
// within the monorepo (it is not part of core's published surface).
const FIXTURE_MAIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'core',
  'tests',
  'fixtures',
  'minimal-electron',
  'main.js',
)

const created: string[] = []
afterEach(async () => {
  await Promise.all(created.splice(0).map((p) => rm(p, { recursive: true, force: true })))
})

async function tmpTraceFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-trace-replay-'))
  created.push(dir)
  return path.join(dir, 'trace.jsonl')
}

/** Read the session id a launch envelope carries (payload field, with the `_meta` fallback). */
function sessionIdOf(result: unknown): string {
  const r = result as { session_id?: string; _meta?: { session_id?: string } }
  const id = r.session_id ?? r._meta?.session_id
  if (typeof id !== 'string') throw new Error('launch returned no session id')
  return id
}

describe('trace replay smoke (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'records a minimal-app session and replays it with every call matched',
    async () => {
      const file = await tmpTraceFile()

      // Record: launch -> snapshot -> click -> stop, with a trace active the whole time.
      const recordServer = await createServer({ plugins: [tracePlugin] })
      try {
        await recordServer.dispatcher.dispatch('trace_start', { path: file })
        const launched = await recordServer.dispatcher.dispatch('electron_launch', {
          main: FIXTURE_MAIN,
        })
        expect(launched.ok).toBe(true)
        const sessionId = sessionIdOf(launched)
        expect(
          (await recordServer.dispatcher.dispatch('electron_snapshot', { sessionId })).ok,
        ).toBe(true)
        expect(
          (
            await recordServer.dispatcher.dispatch('electron_click', {
              sessionId,
              selector: '#ping',
            })
          ).ok,
        ).toBe(true)
        expect((await recordServer.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(
          true,
        )
        expect(await recordServer.dispatcher.dispatch('trace_stop', {})).toMatchObject({
          ok: true,
          records: 4,
        })
      } finally {
        await recordServer.close().catch(() => undefined)
      }

      // Replay against a fresh server: the recorded session id is defunct, so the engine must
      // remap to the newly launched one for every call to match.
      const replayServer = await createServer({ plugins: [tracePlugin] })
      try {
        const report = (await replayServer.dispatcher.dispatch('trace_replay', {
          path: file,
        })) as unknown as { ok: boolean; replayed: number; matched: number; diverged: number }
        expect(report.ok).toBe(true)
        expect(report.replayed).toBe(4)
        expect(report.diverged).toBe(0)
        expect(report.matched).toBe(report.replayed)
      } finally {
        await replayServer.close().catch(() => undefined)
      }
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'runs one parameterized spec with different values through the headless runner',
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'sw-replay-params-'))
      created.push(dir)
      const specPath = path.join(dir, 'type-name.replay.json')
      await writeFile(
        specPath,
        JSON.stringify({
          format: 'stagewright-replay',
          version: 2,
          parameters: {
            main: { type: 'path' },
            name: { type: 'string', minLength: 1, default: 'Ada' },
          },
          steps: [
            { tool: 'electron_launch', args: { main: { $param: 'main' } }, expect: { ok: true } },
            {
              tool: 'electron_type',
              args: { selector: '#name', text: { $param: 'name' } },
              expect: { ok: true },
            },
            {
              tool: 'electron_get_value',
              args: { selector: '#name' },
              expect: { result: { mode: 'subset', value: { value: { $param: 'name' } } } },
            },
            { tool: 'electron_stop', args: {}, expect: { ok: true } },
          ],
        }),
      )
      const io: ReplayCliIo = { stdout: () => undefined, stderr: () => undefined }
      const run = (parameters: Record<string, string>) =>
        runReplayCli(
          {
            command: 'run',
            specPath,
            json: true,
            allowEval: { main: false, renderer: false },
            toolProfile: 'full',
            pluginSpecs: [],
            pluginConfigs: {},
            parameters,
          },
          io,
        )

      for (const name of ['Ada', 'Grace Hopper']) {
        const replay = await run({ main: FIXTURE_MAIN, name })
        expect(replay.exitCode).toBe(REPLAY_EXIT_CODES.SUCCESS)
        expect(replay.report).toMatchObject({
          passed: true,
          summary: { matched: 4, mismatched: 0 },
          parameters: { main: FIXTURE_MAIN, name },
        })
      }
      // A value that breaks the declaration stops before the app launches.
      await expect(run({ main: FIXTURE_MAIN, name: '' })).resolves.toMatchObject({
        exitCode: REPLAY_EXIT_CODES.USAGE,
        report: { error: { code: 'INVALID_PARAMETERS' } },
      })
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'exports a recorded session with env overrides to a runnable Playwright spec that passes',
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'sw-pw-env-e2e-'))
      created.push(dir)
      const mainPath = path.join(dir, 'main.js')
      const tracePath = path.join(dir, 'trace.jsonl')
      const specPath = path.join(dir, 'exported.spec.ts')
      const configPath = path.join(dir, 'playwright.config.mjs')

      await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'sw-pw-env-fixture', type: 'module', main: 'main.js' }),
        'utf8',
      )
      await writeFile(
        mainPath,
        [
          "import { BrowserWindow, app } from 'electron'",
          'void app.whenReady().then(() => {',
          '  const win = new BrowserWindow({ width: 400, height: 240, show: true })',
          "  const profile = process.env.STAGEWRIGHT_TEST_PROFILE ?? 'missing'",
          '  const html = `<!doctype html><html><head><title>${profile}</title></head><body><h1 id="profile">${profile}</h1></body></html>`',
          '  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)',
          '})',
          "app.on('window-all-closed', () => app.quit())",
          '',
        ].join('\n'),
        'utf8',
      )

      const recordServer = await createServer({ plugins: [tracePlugin] })
      try {
        await recordServer.dispatcher.dispatch('trace_start', { path: tracePath })
        const launched = await recordServer.dispatcher.dispatch('electron_launch', {
          main: mainPath,
          env: { STAGEWRIGHT_TEST_PROFILE: 'isolated-profile-1' },
        })
        expect(launched.ok).toBe(true)
        const sessionId = sessionIdOf(launched)
        expect(
          (
            await recordServer.dispatcher.dispatch('electron_expect_text', {
              sessionId,
              selector: '#profile',
              equals: 'isolated-profile-1',
            })
          ).ok,
        ).toBe(true)
        expect((await recordServer.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(
          true,
        )
        expect(await recordServer.dispatcher.dispatch('trace_stop', {})).toMatchObject({
          ok: true,
          records: 3,
        })
      } finally {
        await recordServer.close().catch(() => undefined)
      }

      const { calls } = await readTrace(tracePath)
      const exported = emitPlaywrightSpec(calls, {
        testName: 'exported env profile',
        importFrom: pathToFileURL(path.join(PLAYWRIGHT_DIR, 'test.mjs')).href,
      })
      expect(exported.translatedSteps).toBe(2)
      expect(exported.partialSteps).toBe(1)
      expect(exported.commentedSteps).toBe(0)
      await writeFile(specPath, exported.code, 'utf8')
      await writeFile(
        configPath,
        `export default { testDir: ${JSON.stringify(dir)}, testMatch: ['exported.spec.ts'], reporter: 'line' }\n`,
        'utf8',
      )

      const existingNodePath = process.env['NODE_PATH']
      const nodePath = existingNodePath
        ? `${CORE_NODE_MODULES}${path.delimiter}${existingNodePath}`
        : CORE_NODE_MODULES
      const { stdout } = await execFileAsync(
        process.execPath,
        [path.join(PLAYWRIGHT_DIR, 'cli.js'), 'test', '--config', configPath],
        {
          cwd: dir,
          env: {
            ...process.env,
            NODE_PATH: nodePath,
            // The export asks for the profile instead of writing the recorded value.
            STAGEWRIGHT_ENV_STAGEWRIGHT_TEST_PROFILE: 'isolated-profile-1',
          },
          timeout: 60_000,
        },
      )
      expect(stdout).toContain('1 passed')
    },
    90_000,
  )

  it.skipIf(!RUN_E2E)(
    'exports an appRoot electron_launch({}) session from raw trace and promoted spec to runnable Playwright specs',
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'sw-pw-detected-main-e2e-'))
      created.push(dir)
      const distDir = path.join(dir, 'dist')
      await mkdir(distDir, { recursive: true })
      const mainPath = path.join(distDir, 'main.js')
      const tracePath = path.join(dir, 'trace.jsonl')
      const traceSpecPath = path.join(dir, 'from-trace.spec.ts')
      const promotedSpecPath = path.join(dir, 'from-promoted.spec.ts')
      const configPath = path.join(dir, 'playwright.config.mjs')

      await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'sw-pw-detected-main-fixture',
          type: 'module',
          main: 'dist/main.js',
        }),
        'utf8',
      )
      await writeFile(
        mainPath,
        [
          "import { BrowserWindow, app } from 'electron'",
          'void app.whenReady().then(() => {',
          '  const win = new BrowserWindow({ width: 400, height: 240, show: true })',
          '  const html = `<!doctype html><html><head><title>Detected Main</title></head><body><h1 id="status">auto-detected-ok</h1></body></html>`',
          '  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)',
          '})',
          "app.on('window-all-closed', () => app.quit())",
          '',
        ].join('\n'),
        'utf8',
      )

      const recordServer = await createServer({ appRoot: dir, plugins: [tracePlugin] })
      try {
        await recordServer.dispatcher.dispatch('trace_start', { path: tracePath })
        const launched = await recordServer.dispatcher.dispatch('electron_launch', {})
        expect(launched.ok).toBe(true)
        const sessionId = sessionIdOf(launched)
        expect(
          (
            await recordServer.dispatcher.dispatch('electron_expect_text', {
              sessionId,
              selector: '#status',
              equals: 'auto-detected-ok',
            })
          ).ok,
        ).toBe(true)
        expect((await recordServer.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(
          true,
        )
        expect(await recordServer.dispatcher.dispatch('trace_stop', {})).toMatchObject({
          ok: true,
          records: 3,
        })
      } finally {
        await recordServer.close().catch(() => undefined)
      }

      const { calls } = await readTrace(tracePath)
      expect(calls[0]?.args).toEqual({})
      expect(calls[0]?.detected_main).toBe('dist/main.js')

      const importFrom = pathToFileURL(path.join(PLAYWRIGHT_DIR, 'test.mjs')).href
      const fromTrace = emitPlaywrightSpec(calls, {
        testName: 'auto-detected launch from trace',
        importFrom,
      })
      expect(fromTrace.translatedSteps).toBe(3)
      expect(fromTrace.partialSteps).toBe(0)
      expect(fromTrace.commentedSteps).toBe(0)
      expect(fromTrace.code).toContain('args: ["dist/main.js", ...profiledArgs("user-data-1")]')
      expect(fromTrace.code).not.toContain(dir)

      const promoted = promoteTrace(calls)
      expect(promoted.app).toEqual({ main: 'dist/main.js' })
      expect(promoted.steps[0]?.args).toEqual({})
      const fromPromoted = renderPlaywrightSpec(promoted, {
        testName: 'auto-detected launch from promoted spec',
        importFrom,
      })
      expect(fromPromoted.translatedSteps).toBe(3)
      expect(fromPromoted.partialSteps).toBe(0)
      expect(fromPromoted.commentedSteps).toBe(0)
      expect(fromPromoted.code).toContain('args: ["dist/main.js", ...profiledArgs("user-data-1")]')
      expect(fromPromoted.code).not.toContain(dir)

      await writeFile(traceSpecPath, fromTrace.code, 'utf8')
      await writeFile(promotedSpecPath, fromPromoted.code, 'utf8')
      await writeFile(
        configPath,
        `export default { testDir: ${JSON.stringify(dir)}, testMatch: ['from-trace.spec.ts', 'from-promoted.spec.ts'], workers: 1, reporter: 'line' }\n`,
        'utf8',
      )

      const existingNodePath = process.env['NODE_PATH']
      const nodePath = existingNodePath
        ? `${CORE_NODE_MODULES}${path.delimiter}${existingNodePath}`
        : CORE_NODE_MODULES
      const { stdout } = await execFileAsync(
        process.execPath,
        [path.join(PLAYWRIGHT_DIR, 'cli.js'), 'test', '--config', configPath],
        {
          cwd: dir,
          env: { ...process.env, NODE_PATH: nodePath },
          timeout: 60_000,
        },
      )
      expect(stdout).toContain('2 passed')
    },
    90_000,
  )
})
