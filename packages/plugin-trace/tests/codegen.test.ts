import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { createServer, DEFAULT_TOOLS, NOOP_LOGGER } from '@electron-stagewright/core'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import type { z } from 'zod'

import { parseReplayCliArgs, REPLAY_EXIT_CODES, runReplayCli } from '../src/cli.js'
import { emitPlaywrightSpec, renderPlaywrightSpec } from '../src/codegen.js'
import tracePlugin from '../src/index.js'
import { REPLAY_SPEC_FORMAT, REPLAY_SPEC_VERSION, type ReplaySpec } from '../src/spec.js'
import type { TraceCallRecord } from '../src/recorder.js'

const execFileAsync = promisify(execFile)
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const coreRequire = createRequire(path.join(REPO_ROOT, 'packages', 'core', 'package.json'))
const PLAYWRIGHT_TEST_DTS = path.join(
  path.dirname(coreRequire.resolve('playwright/package.json')),
  'test',
)
const TSC_BIN = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-codegen-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

function makeSpec(steps: ReplaySpec['steps']): ReplaySpec {
  return {
    format: REPLAY_SPEC_FORMAT,
    version: REPLAY_SPEC_VERSION,
    normalizers: ['session_id', 'timestamps', 'absolute_paths'],
    redactions: [],
    steps,
  }
}

describe('renderPlaywrightSpec', () => {
  it('translates launch, interactions, assertions, and cleanup into a runnable Playwright spec', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/dist/main.js', args: ['--no-sandbox'], cwd: '/app' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_type',
        args: { sessionId: '$stagewright.session.1', selector: '#email', text: 'dev@example.com' },
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', selector: '#submit', clickCount: 2 },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_text',
        args: {
          sessionId: '$stagewright.session.1',
          selector: 'h1',
          contains: 'Welcome',
          timeoutMs: 3000,
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_text',
        args: {
          sessionId: '$stagewright.session.1',
          selector: 'h1',
          not_contains: 'Error',
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_state',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '#submit',
          state: { visible: true, enabled: false, checked: true },
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_url',
        args: { sessionId: '$stagewright.session.1', regex: '/dashboard$', flags: 'i' },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_count',
        args: { sessionId: '$stagewright.session.1', selector: 'li.row', equals: 3 },
        expect: { ok: true },
      },
      {
        tool: 'electron_snapshot',
        args: { sessionId: '$stagewright.session.1', format: 'text' },
        expect: { ok: true },
      },
      {
        tool: 'electron_stop',
        args: { sessionId: '$stagewright.session.1' },
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec, { testName: 'login flow' })
    expect(result.translatedSteps).toBe(9)
    expect(result.commentedSteps).toBe(1)
    expect(result.unsupportedTools).toEqual(['electron_snapshot'])
    expect(result.code).toContain(
      'import { _electron as electron, expect, test } from "@playwright/test"',
    )
    expect(result.code).toContain('test("login flow", async () => {')
    expect(result.code).toContain(
      'app = await electron.launch({ args: ["/app/dist/main.js", ...testingStore, "--no-sandbox"], cwd: "/app" })',
    )
    expect(result.code).toContain('page = await app.firstWindow()')
    expect(result.code).toContain('await page.locator("#email").fill("dev@example.com")')
    expect(result.code).toContain('await page.locator("#submit").click({ clickCount: 2 })')
    expect(result.code).toContain(
      'await expect(page.locator("h1")).toContainText("Welcome", { timeout: 3000 })',
    )
    expect(result.code).toContain('await expect(page.locator("h1")).not.toContainText("Error")')
    expect(result.code).toContain('await expect(page.locator("#submit")).toBeVisible()')
    expect(result.code).toContain('await expect(page.locator("#submit")).toBeDisabled()')
    expect(result.code).toContain('await expect(page.locator("#submit")).toBeChecked()')
    expect(result.code).toContain('await expect(page).toHaveURL(new RegExp("/dashboard$", "i"))')
    expect(result.code).toContain('await expect(page.locator("li.row")).toHaveCount(3)')
    expect(result.code).toContain(
      '// [stagewright] step 9 (electron_snapshot) has no direct Playwright equivalent',
    )
    expect(result.code).toContain('finally {')
    expect(result.code).toContain(
      'if (app !== undefined) { try { await app.close() } catch { /* ignore */ } }',
    )
  })

  it('handles snapshot refs with TODO comments, editor typing, drag, check, select, and multi-session specs', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/a/main.js' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_launch',
        args: { main: '/b/main.js' },
        captureSession: '$stagewright.session.2',
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', ref: 7 },
        expect: { ok: true },
      },
      {
        tool: 'electron_type_into_editor',
        args: {
          sessionId: '$stagewright.session.2',
          selector: '.monaco-editor .view-lines',
          text: 'hello',
          replace: true,
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_drag',
        args: { sessionId: '$stagewright.session.1', selector: '#a', targetSelector: '#b' },
        expect: { ok: true },
      },
      {
        tool: 'electron_check',
        args: { sessionId: '$stagewright.session.1', selector: '#agree', checked: false },
        expect: { ok: true },
      },
      {
        tool: 'electron_select_option',
        args: { sessionId: '$stagewright.session.1', selector: '#role', values: ['admin'] },
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(6)
    expect(result.partialSteps).toBe(1)
    expect(result.commentedSteps).toBe(0)
    expect(result.code).toContain(
      'app2 = await electron.launch({ args: ["/b/main.js", ...testingStore] })',
    )
    expect(result.code).toContain('TODO: replace snapshot ref 7 with a stable locator')
    expect(result.code).toContain('page.locator("[data-sw-ref=\\"7\\"]").click()')
    expect(result.code).toContain('await page2.locator(".monaco-editor .view-lines").click()')
    expect(result.code).toContain("process.platform === 'darwin' ? 'Meta+a' : 'Control+a'")
    expect(result.code).toContain("await page2.keyboard.press('Backspace')")
    expect(result.code).toContain('await page.locator("#a").dragTo(page.locator("#b"))')
    expect(result.code).toContain('await page.locator("#agree").setChecked(false)')
    expect(result.code).toContain('await page.locator("#role").selectOption(["admin"])')
    expect(result.code).toContain(
      'if (app2 !== undefined) { try { await app2.close() } catch { /* ignore */ } }',
    )
  })

  it('never hardcodes sensitive v2 parameters and escapes JS line separators safely', () => {
    const spec: ReplaySpec = {
      format: REPLAY_SPEC_FORMAT,
      version: 2,
      normalizers: ['session_id', 'timestamps', 'absolute_paths'],
      redactions: [],
      parameters: {
        apiToken: { type: 'string', sensitive: true },
        greeting: { type: 'string', default: 'hi\u2028there' },
      },
      steps: [
        {
          tool: 'electron_launch',
          args: { main: '/app/main.js' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#token',
            text: { $param: 'apiToken' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_text',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#msg',
            equals: { $param: 'greeting' },
          },
          expect: { ok: true },
        },
      ],
    }

    const result = renderPlaywrightSpec(spec)
    expect(result.code).toContain(
      'const param_apiToken = process.env["STAGEWRIGHT_PARAM_APITOKEN"]',
    )
    expect(result.code).toContain(
      'Missing required parameter environment variable: STAGEWRIGHT_PARAM_APITOKEN',
    )
    expect(result.code).toContain(
      'const param_greeting = process.env["STAGEWRIGHT_PARAM_GREETING"] ?? "hi\\u2028there"',
    )
    expect(result.code).toContain('await page.locator("#token").fill(String(param_apiToken))')
    expect(result.code).toContain(
      'await expect(page.locator("#msg")).toHaveText(String(param_greeting))',
    )
  })

  it('promotes raw trace calls via emitPlaywrightSpec', () => {
    const calls: TraceCallRecord[] = [
      {
        kind: 'call',
        seq: 1,
        started_at: 1000,
        finished_at: 1120,
        elapsed_ms: 120,
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        ok: true,
        estimated_tokens: 40,
        result: { ok: true, session_id: 's1' },
      },
      {
        kind: 'call',
        seq: 2,
        started_at: 2000,
        finished_at: 2015,
        elapsed_ms: 15,
        tool: 'electron_click',
        args: { sessionId: 's1', selector: '#go' },
        ok: true,
        estimated_tokens: 20,
        result: { ok: true, session_id: 's1' },
      },
    ]

    const result = emitPlaywrightSpec(calls)
    expect(result.translatedSteps).toBe(2)
    expect(result.code).toContain('await page.locator("#go").click()')
  })

  it('neutralizes U+2028/U+2029 comment injection, deduplicates colliding param names, and skips unlaunched or ok:false steps', () => {
    const spec: ReplaySpec = {
      format: REPLAY_SPEC_FORMAT,
      version: 2,
      normalizers: ['session_id', 'timestamps', 'absolute_paths'],
      redactions: [],
      parameters: {
        user_id: { type: 'string', default: 'u1' },
        USER_ID: { type: 'string', default: 'u2' },
      },
      steps: [
        {
          tool: 'electron_click',
          args: { selector: '#before-launch' },
          expect: { ok: true },
        },
        {
          tool: 'electron_launch',
          args: { main: '/app/main.js' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#a',
            text: { $param: 'user_id' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#b',
            text: { $param: 'USER_ID' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_click',
          args: { sessionId: '$stagewright.session.1', selector: '#fails' },
          expect: { ok: false },
        },
        {
          tool: 'evil\u2028process.exit(1)',
          args: {},
          expect: { ok: true },
        },
      ],
    }

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(3)
    expect(result.commentedSteps).toBe(3)
    expect(result.code).not.toContain('\u2028')
    expect(result.code).toContain('// [stagewright] step 6 (evil process.exit(1))')
    expect(result.code).toContain('expected failure checkpoint')
    expect(result.code).toContain('STAGEWRIGHT_PARAM_USER_ID_2')
    expect(result.code).toContain('const param_user_id')
    expect(result.code).toContain('const param_USER_ID')
  })

  it('covers hover, keyboard_type, key, set_files, scroll, reload, window size, switch window, wait, value/attribute/count/url/screenshot, and typed params', () => {
    const spec: ReplaySpec = {
      format: REPLAY_SPEC_FORMAT,
      version: 2,
      normalizers: ['session_id', 'timestamps', 'absolute_paths'],
      redactions: [],
      parameters: {
        retryCount: { type: 'integer', default: 2 },
        ratio: { type: 'number' },
        enabled: { type: 'boolean', default: true },
        strictFlag: { type: 'boolean' },
      },
      steps: [
        {
          tool: 'electron_launch',
          args: { main: '/app/main.js', executablePath: '/bin/electron' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_hover',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#menu',
            force: true,
            timeoutMs: 500,
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_keyboard_type',
          args: { sessionId: '$stagewright.session.1', selector: '#search', text: 'abc' },
          expect: { ok: true },
        },
        {
          tool: 'electron_key',
          args: { sessionId: '$stagewright.session.1', selector: '#search', key: 'Enter' },
          expect: { ok: true },
        },
        {
          tool: 'electron_key',
          args: { sessionId: '$stagewright.session.1', keys: ['ArrowDown', 'Enter'] },
          expect: { ok: true },
        },
        {
          tool: 'electron_set_files',
          args: {
            sessionId: '$stagewright.session.1',
            selector: 'input[type=file]',
            paths: ['/tmp/a.txt'],
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_scroll',
          args: { sessionId: '$stagewright.session.1', selector: '#list', deltaX: 0, deltaY: 200 },
          expect: { ok: true },
        },
        {
          tool: 'electron_reload',
          args: { sessionId: '$stagewright.session.1' },
          expect: { ok: true },
        },
        {
          tool: 'electron_set_window_size',
          args: { sessionId: '$stagewright.session.1', width: 1280, height: 800 },
          expect: { ok: true },
        },
        {
          tool: 'electron_switch_window',
          args: { sessionId: '$stagewright.session.1', index: 1 },
          expect: { ok: true },
        },
        {
          tool: 'electron_wait',
          args: { sessionId: '$stagewright.session.1', ms: 100 },
          expect: { ok: true },
        },
        {
          tool: 'electron_wait_for_selector',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#ready',
            state: 'visible',
            timeoutMs: 2000,
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_text',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#btn',
            attribute: 'aria-label',
            equals: 'Save',
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_text',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#btn',
            attribute: 'data-state',
            contains: 'ok',
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_value',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#qty',
            equals: { $param: 'retryCount' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_value',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#ratio',
            contains: { $param: 'ratio' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_value',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#flag',
            regex: { $param: 'enabled' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_text',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#strict',
            not_equals: { $param: 'strictFlag' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_url',
          args: { sessionId: '$stagewright.session.1', equals: 'app://main/home' },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_url',
          args: { sessionId: '$stagewright.session.1', contains: '/home' },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_state',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#item',
            state: { focused: true, editable: false, attached: true, selected: false },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_count',
          args: { sessionId: '$stagewright.session.1', selector: '.card', min: 1, max: 5 },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_count',
          args: { sessionId: '$stagewright.session.1', selector: '.tag', min: 2 },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_count',
          args: { sessionId: '$stagewright.session.1', selector: '.err', max: 0 },
          expect: { ok: true },
        },
        {
          tool: 'electron_screenshot',
          args: { sessionId: '$stagewright.session.1', path: '/tmp/shot.png', fullPage: true },
          expect: { ok: true },
        },
      ],
    }

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(24)
    // An omitted `area` resizes the native window, which the viewport call does not.
    expect(result.partialSteps).toBe(1)
    expect(result.commentedSteps).toBe(0)
    expect(result.code).toContain('.hover({ force: true, timeout: 500 })')
    expect(result.code).toContain('.keyboard.type("abc")')
    expect(result.code).toContain('.keyboard.press("ArrowDown")')
    expect(result.code).toContain('.setInputFiles(["/tmp/a.txt"])')
    expect(result.code).toContain('.scrollIntoViewIfNeeded()')
    expect(result.code).toContain('.mouse.wheel(0, 200)')
    expect(result.code).toContain('.reload()')
    expect(result.code).toContain('.setViewportSize({ width: 1280, height: 800 })')
    expect(result.code).toContain('.windows()[1]')
    expect(result.code).toContain('.waitForTimeout(100)')
    expect(result.code).toContain('.waitFor({ state: "visible", timeout: 2000 })')
    expect(result.code).toContain('.toHaveAttribute("aria-label", "Save")')
    expect(result.code).toContain('.toHaveURL("app://main/home")')
    expect(result.code).toContain('return c >= 1 && c <= 5')
    expect(result.code).toContain('.screenshot({ path: "/tmp/shot.png", fullPage: true })')
    expect(result.code).toContain('!Number.isInteger(param_retryCount)')
  })

  it('omits unused page binding for launch-only specs and rejects invalid tool args cleanly', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', selector: '#x', button: 'invalid' },
        expect: { ok: true },
      },
      {
        tool: 'electron_wait_for_selector',
        args: { sessionId: '$stagewright.session.1', selector: '#x', state: 'invalid' },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_url',
        args: { sessionId: '$stagewright.session.1', regex: '[unclosed' },
        expect: { ok: true },
      },
      {
        tool: 'electron_stop',
        args: { sessionId: '$stagewright.session.1' },
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(2)
    expect(result.commentedSteps).toBe(3)
    expect(result.code).not.toContain('let page:')
    expect(result.code).not.toContain('firstWindow()')
  })
})

describe('replay CLI --emit-playwright and trace_promote format: playwright', () => {
  it('writes a Playwright spec via --emit-playwright without launching Electron', async () => {
    const dir = await makeTempDir()
    const specPath = path.join(dir, 'checkout.replay.json')
    const outPath = path.join(dir, 'out', 'checkout.spec.ts')
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', selector: '#pay' },
        expect: { ok: true },
      },
    ])
    await writeFile(specPath, JSON.stringify(spec), 'utf8')

    const createServerSpy = vi.fn()
    const stdout: string[] = []
    const options = parseReplayCliArgs([specPath, '--emit-playwright', outPath, '--json'])
    const result = await runReplayCli(
      options,
      { stdout: (t) => stdout.push(t), stderr: () => {} },
      {
        readFile: (p, enc) => readFile(p, enc),
        importPlugin: vi.fn(),
        createServer: createServerSpy,
      },
    )

    expect(result.exitCode).toBe(REPLAY_EXIT_CODES.SUCCESS)
    expect(createServerSpy).not.toHaveBeenCalled()
    expect(result.report.playwright_spec?.path).toBe(outPath)
    expect(result.report.playwright_spec?.translated_steps).toBe(2)
    expect(result.report.playwright_spec?.partial_steps).toBe(0)
    const written = await readFile(outPath, 'utf8')
    expect(written).toContain('test("checkout", async () => {')
    expect(written).toContain('await page.locator("#pay").click()')
  })

  it('reports partial_steps in both JSON and human CLI output for --emit-playwright', async () => {
    const dir = await makeTempDir()
    const specPath = path.join(dir, 'partial.replay.json')
    const outPath = path.join(dir, 'partial.spec.ts')
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js', runtime: 'project' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', selector: '#ok' },
        expect: { ok: true },
      },
      {
        tool: 'electron_snapshot',
        args: { sessionId: '$stagewright.session.1' },
        expect: { ok: true },
      },
    ])
    await writeFile(specPath, JSON.stringify(spec), 'utf8')

    const stdout: string[] = []
    const options = parseReplayCliArgs([specPath, '--emit-playwright', outPath])
    const result = await runReplayCli(
      options,
      { stdout: (t) => stdout.push(t), stderr: () => {} },
      {
        readFile: (p, enc) => readFile(p, enc),
        importPlugin: vi.fn(),
        createServer: vi.fn(),
      },
    )

    expect(result.exitCode).toBe(REPLAY_EXIT_CODES.SUCCESS)
    expect(result.report.playwright_spec).toMatchObject({
      path: outPath,
      translated_steps: 1,
      partial_steps: 1,
      commented_steps: 1,
    })
    expect(stdout.join('')).toContain(
      `PASS emitted Playwright spec ${outPath} (1 translated, 1 partial, 1 commented)`,
    )
  })

  it('refuses to overwrite a symlink target or input file and rejects --param with --emit-playwright', async () => {
    const dir = await makeTempDir()
    const specPath = path.join(dir, 'flow.replay.json')
    const targetFile = path.join(dir, 'real.txt')
    const linkPath = path.join(dir, 'link.spec.ts')
    const launchSpec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
    ])
    await writeFile(specPath, JSON.stringify(launchSpec), 'utf8')
    await writeFile(targetFile, 'keep me', 'utf8')
    await symlink(targetFile, linkPath)

    expect(() =>
      parseReplayCliArgs([specPath, '--emit-playwright', linkPath, '--param', 'x=1']),
    ).toThrow('--emit-playwright cannot be combined')

    const sameFileResult = await runReplayCli(
      parseReplayCliArgs([specPath, '--emit-playwright', specPath, '--json']),
      { stdout: () => {}, stderr: () => {} },
      {
        readFile: (p, enc) => readFile(p, enc),
        importPlugin: vi.fn(),
        createServer: vi.fn(),
      },
    )
    expect(sameFileResult.exitCode).toBe(REPLAY_EXIT_CODES.INFRASTRUCTURE)

    const options = parseReplayCliArgs([specPath, '--emit-playwright', linkPath, '--json'])
    const result = await runReplayCli(
      options,
      { stdout: () => {}, stderr: () => {} },
      {
        readFile: (p, enc) => readFile(p, enc),
        importPlugin: vi.fn(),
        createServer: vi.fn(),
      },
    )

    expect(result.exitCode).toBe(REPLAY_EXIT_CODES.INFRASTRUCTURE)
    expect(result.report.error?.message).toContain('symlink')
    expect(await readFile(targetFile, 'utf8')).toBe('keep me')
  })

  it('supports format: "playwright" in trace_promote', async () => {
    const dir = await makeTempDir()
    const tracePath = path.join(dir, 'session.jsonl')
    const lines = [
      JSON.stringify({
        kind: 'header',
        format: 'stagewright-trace',
        version: 2,
        started_at: 1000,
        core_version: '0.10.0',
      }),
      JSON.stringify({
        kind: 'call',
        seq: 1,
        started_at: 1000,
        finished_at: 1050,
        elapsed_ms: 50,
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        ok: true,
        estimated_tokens: 30,
        result: { ok: true, session_id: 's1' },
      }),
      JSON.stringify({
        kind: 'call',
        seq: 2,
        started_at: 2000,
        finished_at: 2010,
        elapsed_ms: 10,
        tool: 'electron_expect_text',
        args: { sessionId: 's1', selector: '#status', equals: 'Ready' },
        ok: true,
        estimated_tokens: 15,
        result: { ok: true, session_id: 's1', matched: true, actual: 'Ready' },
      }),
      JSON.stringify({ kind: 'footer', complete: true, calls: 2, overflowed: false }),
    ]
    await writeFile(tracePath, `${lines.join('\n')}\n`, 'utf8')

    const server = await createServer({ plugins: [tracePlugin], logger: NOOP_LOGGER })
    try {
      const res = await server.dispatcher.dispatch('trace_promote', {
        path: tracePath,
        format: 'playwright',
      })
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res['format']).toBe('playwright')
        expect(res['path']).toBe(path.join(dir, 'session.spec.ts'))
        expect(res['translated_steps']).toBe(2)
        expect(res['partial_steps']).toBe(0)
        expect(res['commented_steps']).toBe(0)
        const content = await readFile(String(res['path']), 'utf8')
        expect(content).toContain('await expect(page.locator("#status")).toHaveText("Ready")')
      }
    } finally {
      await server.close()
    }
  })

  it('reports partial_steps from trace_promote when a step emits TODO caveats', async () => {
    const dir = await makeTempDir()
    const tracePath = path.join(dir, 'partial.jsonl')
    const lines = [
      JSON.stringify({
        kind: 'header',
        format: 'stagewright-trace',
        version: 2,
        started_at: 1000,
        core_version: '0.12.0',
      }),
      JSON.stringify({
        kind: 'call',
        seq: 1,
        started_at: 1000,
        finished_at: 1050,
        elapsed_ms: 50,
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        ok: true,
        estimated_tokens: 30,
        result: { ok: true, session_id: 's1' },
      }),
      JSON.stringify({
        kind: 'call',
        seq: 2,
        started_at: 2000,
        finished_at: 2010,
        elapsed_ms: 10,
        tool: 'electron_click',
        args: { sessionId: 's1', ref: 4 },
        ok: true,
        estimated_tokens: 15,
        result: { ok: true, session_id: 's1' },
      }),
      JSON.stringify({ kind: 'footer', complete: true, calls: 2, overflowed: false }),
    ]
    await writeFile(tracePath, `${lines.join('\n')}\n`, 'utf8')

    const server = await createServer({ plugins: [tracePlugin], logger: NOOP_LOGGER })
    try {
      const res = await server.dispatcher.dispatch('trace_promote', {
        path: tracePath,
        format: 'playwright',
      })
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res['translated_steps']).toBe(1)
        expect(res['partial_steps']).toBe(1)
        expect(res['commented_steps']).toBe(0)
        const content = await readFile(String(res['path']), 'utf8')
        expect(content).toContain('[data-sw-ref=\\"4\\"]')
      }
    } finally {
      await server.close()
    }
  })
})

describe('Playwright codegen argument accounting, env safety, and window/visibility parity', () => {
  it('exports env, readiness, window, visibility and screenshot options as strict TypeScript', async () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: {
          main: '/app/main.js',
          env: {
            STAGEWRIGHT_TEST_MODE: 'staging',
            'CUSTOM-FLAG': 'yes',
            ...JSON.parse('{"__proto__":"on"}'),
            API_TOKEN: 'secret-value',
          },
          timeoutMs: 12_000,
          waitForUrl: '/ready?x=1',
          waitForSelector: '#app-ready',
          readyTimeoutMs: 4_000,
          allowMultiple: true,
          credentialStore: 'system',
          instrumentNative: false,
        },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', selector: '#go' },
        expect: { ok: true },
      },
      {
        tool: 'electron_switch_window',
        args: { sessionId: '$stagewright.session.1', windowTitle: 'Settings' },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_count',
        args: { sessionId: '$stagewright.session.1', selector: '.row', visible: true, equals: 2 },
        expect: { ok: true },
      },
      {
        tool: 'electron_screenshot',
        args: {
          sessionId: '$stagewright.session.1',
          windowTitle: 'Main',
          format: 'jpeg',
          quality: 80,
          clip: { x: 0, y: 0, width: 100, height: 100 },
          settleMs: 50,
          path: '/tmp/out.jpg',
        },
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec, {
      testName: 'strict typecheck',
      importFrom: PLAYWRIGHT_TEST_DTS,
    })
    expect(result.translatedSteps).toBe(4)
    expect(result.partialSteps).toBe(1)
    expect(result.commentedSteps).toBe(0)
    // `allowMultiple`, `credentialStore: 'system'` and `instrumentNative: false` need no caveat.
    expect(result.code.match(/TODO:/g)).toHaveLength(1)
    expect(result.code).not.toContain('secret-value')
    expect(result.code).toContain('env: { ...(process.env as Record<string, string>), ')
    expect(result.code).toContain('STAGEWRIGHT_TEST_MODE: "staging"')
    expect(result.code).toContain('["CUSTOM-FLAG"]: "yes"')
    expect(result.code).toContain('["__proto__"]: "on"')
    expect(result.code).toContain('timeout: 12000')
    expect(result.code).toContain('page = await app.firstWindow({ timeout: 12000 })')
    expect(result.code).toContain(
      'await expect(page).toHaveURL(new RegExp("/ready\\\\?x=1"), { timeout: 4000 })',
    )
    expect(result.code).toContain(
      'await page.locator("#app-ready").first().waitFor({ state: "visible", timeout: 4000 })',
    )

    const dir = await makeTempDir()
    const specFile = path.join(dir, 'generated.spec.ts')
    const tsconfigFile = path.join(dir, 'tsconfig.json')
    await writeFile(specFile, result.code, 'utf8')
    await writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          skipLibCheck: true,
          typeRoots: [path.join(REPO_ROOT, 'node_modules', '@types')],
          types: ['node'],
        },
        include: ['generated.spec.ts'],
      }),
      'utf8',
    )
    await execFileAsync(process.execPath, [TSC_BIN, '-p', tsconfigFile, '--noEmit'])
  })

  it('never writes sensitive env values, credentialed URLs, or redacted literals into specs and deduplicates hoisted bindings', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: {
          main: '/app/main.js',
          env: {
            API_TOKEN: 'tok-live-secret-1',
            'API-TOKEN': 'tok-live-secret-2',
            PASSWORD: 'pw-secret',
            ENCRYPTION_KEY: 'enc-secret',
            AWS_ACCESS_KEY_ID: 'aws-secret',
            DB_PASSPHRASE: 'phrase-secret',
            SENTRY_DSN: 'https://sentry.example/1',
            DATABASE_URL: 'postgres://user:pass@host/db',
            REDIS_URL: 'redis://:redispass@host',
            GIT_REMOTE: 'https://ghp_token123@github.com/org/repo',
            REDACTED_VAR: '[redacted]',
            SAFE_MODE: 'staging',
          },
        },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_launch',
        args: {
          main: '/app/main.js',
          env: {
            API_TOKEN: 'tok-second-launch',
          },
        },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(0)
    expect(result.partialSteps).toBe(2)
    expect(result.commentedSteps).toBe(0)

    for (const secret of [
      'tok-live-secret-1',
      'tok-live-secret-2',
      'tok-second-launch',
      'pw-secret',
      'enc-secret',
      'aws-secret',
      'phrase-secret',
      'https://sentry.example/1',
      'postgres://user:pass@host/db',
      'redis://:redispass@host',
      'https://ghp_token123@github.com/org/repo',
    ]) {
      expect(result.code).not.toContain(secret)
    }
    expect(result.code).toContain('SAFE_MODE: "staging"')
    expect(result.code).toContain('const env_API_TOKEN = process.env["STAGEWRIGHT_ENV_API_TOKEN"]')
    expect(result.code).toContain(
      'const env_API_TOKEN_2 = process.env["STAGEWRIGHT_ENV_API_TOKEN_2"]',
    )
    // Repeated API_TOKEN across launches is deduplicated to a single const binding.
    expect(result.code.match(/process\.env\["STAGEWRIGHT_ENV_API_TOKEN"\]/g)).toHaveLength(1)
    expect(result.code).toContain(
      'Missing required environment variable: STAGEWRIGHT_ENV_API_TOKEN',
    )
    expect(result.code).toContain(
      'Missing required environment variable: STAGEWRIGHT_ENV_DATABASE_URL',
    )
    expect(result.code).toContain(
      'Missing required environment variable: STAGEWRIGHT_ENV_REDACTED_VAR',
    )
  })

  it('suppresses parameter defaults when bound to sensitive env keys or credentialed URL defaults', () => {
    const spec: ReplaySpec = {
      format: REPLAY_SPEC_FORMAT,
      version: 2,
      normalizers: ['session_id', 'timestamps', 'absolute_paths'],
      redactions: [],
      parameters: {
        declaredSecret: { type: 'string', sensitive: true },
        unmarkedToken: { type: 'string', default: 'leaked-token-default' },
        dbUrl: { type: 'string', default: 'postgres://admin:supersecret@db.internal/app' },
      },
      steps: [
        {
          tool: 'electron_launch',
          args: {
            main: '/app/main.js',
            env: {
              AUTH_TOKEN: { $param: 'declaredSecret' },
              API_TOKEN: { $param: 'unmarkedToken' },
              DATABASE_URL: { $param: 'dbUrl' },
            },
          },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#token',
            text: { $param: 'unmarkedToken' },
          },
          expect: { ok: true },
        },
      ],
    }

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(1)
    expect(result.partialSteps).toBe(1)
    expect(result.commentedSteps).toBe(0)
    expect(result.code).not.toContain('leaked-token-default')
    expect(result.code).not.toContain('postgres://admin:supersecret@db.internal/app')
    expect(result.code).toContain(
      'Missing required parameter environment variable: STAGEWRIGHT_PARAM_UNMARKEDTOKEN',
    )
    expect(result.code).toContain(
      'Missing required parameter environment variable: STAGEWRIGHT_PARAM_DBURL',
    )
    expect(result.code).toContain('AUTH_TOKEN: String(param_declaredSecret)')
  })

  it('handles redacted/non-record env without cascade-skipping and rolls back env state on skipped launches', () => {
    const redactedEnvSpec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js', env: '[redacted]' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', selector: '#ok' },
        expect: { ok: true },
      },
    ])
    const redactedRes = renderPlaywrightSpec(redactedEnvSpec)
    expect(redactedRes.translatedSteps).toBe(1)
    expect(redactedRes.partialSteps).toBe(1)
    expect(redactedRes.commentedSteps).toBe(0)
    expect(redactedRes.code).toContain('await page.locator("#ok").click()')
    expect(redactedRes.code).toContain('TODO:')
    expect(redactedRes.code).not.toContain('process.env')

    const skippedLaunchSpec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js', env: { API_TOKEN: 'secret', MODE: 'dev' }, waitForUrl: '' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
    ])
    const skippedRes = renderPlaywrightSpec(skippedLaunchSpec)
    expect(skippedRes.translatedSteps).toBe(0)
    expect(skippedRes.partialSteps).toBe(0)
    expect(skippedRes.commentedSteps).toBe(1)
    expect(skippedRes.code).not.toContain('process.env')
    expect(skippedRes.code).not.toContain('secret')
  })

  it('handles launch readyTimeoutMs: 0, standalone readyTimeoutMs, runtime, and instrumentNative accurately', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: {
          main: '/app/main.js',
          readyTimeoutMs: 0,
          waitForSelector: '#app',
          runtime: 'project',
          instrumentNative: true,
        },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_launch',
        args: {
          main: '/app/main.js',
          readyTimeoutMs: 3000,
        },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(0)
    expect(result.partialSteps).toBe(2)
    expect(result.commentedSteps).toBe(0)
    expect(result.code).not.toContain('timeout: 0')
    expect(result.code).not.toContain('firstWindow({ timeout: 3000 })')
    expect(result.code).toContain('readyTimeoutMs')
    expect(result.code).toContain('option "runtime"')
    expect(result.code).toContain('instrumentNative')
  })

  it('translates multi-window switching, reload options, visibility count filtering, element/window screenshots, and state flags', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_switch_window',
        args: { sessionId: '$stagewright.session.1', windowIndex: 1 },
        expect: { ok: true },
      },
      {
        tool: 'electron_switch_window',
        args: { sessionId: '$stagewright.session.1', windowTitle: 'Settings', windowIndex: 0 },
        expect: { ok: true },
      },
      {
        tool: 'electron_switch_window',
        args: { sessionId: '$stagewright.session.1' },
        expect: { ok: true },
      },
      {
        tool: 'electron_switch_window',
        args: { sessionId: '$stagewright.session.1', windowId: 'win-42', windowTitle: 'Ignored' },
        expect: { ok: true },
      },
      {
        tool: 'electron_reload',
        args: {
          sessionId: '$stagewright.session.1',
          waitForSelector: '#loaded',
          readyTimeoutMs: 2500,
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_reload',
        args: {
          sessionId: '$stagewright.session.1',
          windowId: 'win-2',
          ignoreCache: true,
          readyTimeoutMs: 0,
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_count',
        args: { sessionId: '$stagewright.session.1', selector: '.row', visible: true, equals: 2 },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_count',
        args: { sessionId: '$stagewright.session.1', selector: '.row', visible: false, max: 1 },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_count',
        args: {
          sessionId: '$stagewright.session.1',
          role: 'button',
          name_exact: 'Save',
          equals: 1,
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_screenshot',
        args: {
          sessionId: '$stagewright.session.1',
          windowTitle: 'Settings',
          format: 'jpeg',
          quality: 85,
          clip: { x: 10, y: 20, width: 300, height: 200 },
          settleMs: 150,
          path: '/tmp/settings.jpg',
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_screenshot',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '#card',
          format: 'png',
          quality: 90,
          fullPage: true,
          path: '/tmp/card.png',
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_screenshot',
        args: {
          sessionId: '$stagewright.session.1',
          ref: 9,
          path: '/tmp/ref.png',
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_state',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '#btn',
          state: { disabled: true },
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_wait_for_state',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '#panel',
          state: { visible: true, expanded: true },
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_state',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '#panel',
          state: { expanded: true, busy: false },
        },
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps + result.partialSteps + result.commentedSteps).toBe(
      spec.steps.length,
    )
    expect(result.commentedSteps).toBe(3)
    expect(result.code).toContain('.windows()[1]')
    expect(result.code).toContain('(await win.title()')
    expect(result.code).toContain('=== "Settings") return win')
    expect(result.code).toMatch(/if \(page\.isClosed\(\)\) \{[^}]*\.windows\(\)\[0\]/)
    expect(result.code).toContain('subsequent steps may target the wrong window')
    expect(result.code).toContain(
      'await page.locator("#loaded").first().waitFor({ state: "visible", timeout: 2500 })',
    )
    expect(result.code).toContain('ignoreCache')
    expect(result.code).toContain('page.locator(".row").filter({ visible: true })')
    expect(result.code).toContain('page.locator(".row").filter({ visible: false })')
    expect(result.code).toContain('translate to getByRole() manually')
    expect(result.code).toContain('await shotPage')
    expect(result.code).toContain(
      '.screenshot({ path: "/tmp/settings.jpg", type: "jpeg", quality: 85, clip: { x: 10, y: 20, width: 300, height: 200 } })',
    )
    expect(result.code).toContain(
      'await page.locator("#card").first().screenshot({ path: "/tmp/card.png", type: "png" })',
    )
    expect(result.code).toContain('option "quality" was not translated')
    expect(result.code).toContain('option "fullPage" was not translated')
    expect(result.code).toContain(
      'page.locator("[data-sw-ref=\\"9\\"]").first().screenshot({ path: "/tmp/ref.png" })',
    )
    expect(result.code).toContain('await expect(page.locator("#btn")).toBeDisabled()')
    expect(result.code).toContain('state flag "expanded" was not translated')
    expect(result.code).toContain('checks unsupported state flags (busy, expanded)')
  })

  const S = '$stagewright.session.1'
  const launchWith = (args: Record<string, unknown>) => ({
    tool: 'electron_launch',
    args: { main: '/app/main.js', ...args },
    captureSession: S,
    expect: { ok: true },
  })
  const withParams = (
    parameters: Record<string, unknown>,
    steps: ReplaySpec['steps'],
  ): ReplaySpec => ({ ...makeSpec(steps), version: 2, parameters }) as unknown as ReplaySpec

  it.each([
    ['DB_PASS', 'debug'],
    ['PASSCODE', '123456'],
    ['SMS_OTP', '123456'],
    ['MFA_CODE', '123456'],
    ['CARD_CVV', '123'],
    ['PLAIN_NAME', 'correct-horse-battery'],
    ['PROFILE', 'isolated-profile-1'],
    ['CACHE', 'redis://:p/ss@h'],
    ['STORE', 'postgres://u:123/abc@h/db'],
    ['PROXY', 'u:p@ss@host'],
    ['ARGS', '--password hunter2'],
    // base64 of `Ünï:pass`
    ['EXTRA', `Basic ${Buffer.from('Ünï:pass').toString('base64')}`],
    ['MIXED', 'debug\nhunter2'],
    ['MASKED', '[redacted]'],
  ])('reads env %s at runtime instead of writing %j', (key, value) => {
    const literal = renderPlaywrightSpec(makeSpec([launchWith({ env: { [key]: value } })]))
    const parameterized = renderPlaywrightSpec(
      withParams({ p: { type: 'string', default: value } }, [
        launchWith({ env: { [key]: { $param: 'p' } } }),
      ]),
    )
    for (const result of [literal, parameterized]) {
      expect(result.partialSteps).toBe(1)
      expect(result.code).not.toContain(JSON.stringify(value).slice(1, -1))
    }
    expect(literal.code).toContain(`const env_${key} = process.env["STAGEWRIGHT_ENV_${key}"]`)
  })

  it('writes harmless env values, literal or as a parameter default', () => {
    const env = {
      API_TOKEN: '',
      EMPTY: '',
      FLAG: 'true',
      RATIO: '-1.5',
      NODE_ENV: 'Test',
      LOG: 'warn',
      FOOTPRINT: '12',
    }
    for (const [key, value] of Object.entries(env)) {
      const literal = renderPlaywrightSpec(makeSpec([launchWith({ env: { [key]: value } })]))
      expect(literal.partialSteps).toBe(0)
      expect(literal.code).toContain(`${key}: ${JSON.stringify(value)}`)

      const parameterized = renderPlaywrightSpec(
        withParams({ p: { type: 'string', default: value } }, [
          launchWith({ env: { [key]: { $param: 'p' } } }),
        ]),
      )
      expect(parameterized.partialSteps).toBe(0)
      expect(parameterized.code).toContain(`?? ${JSON.stringify(value)}`)
    }
  })

  /** Run an exported spec against a stub Electron and return the env each launch received. */
  async function launchEnvs(
    code: string,
    env: Record<string, string>,
  ): Promise<Record<string, string>[]> {
    const launches: Record<string, string>[] = []
    const electron = {
      launch: async (options: { env?: Record<string, string> }) => {
        launches.push(options.env ?? env)
        return { close: async () => {} }
      },
    }
    let body = async () => {}
    const script = stripTypeScriptTypes(code.replace(/^import .*\n/, ''))
    // oxlint-disable-next-line typescript/no-implied-eval
    new Function('electron', 'test', 'process', script)(
      electron,
      (_title: string, run: () => Promise<void>) => (body = run),
      { env, platform: 'linux' },
    )
    await body()
    return launches
  }

  it('never takes the runner HOME for a recorded one', async () => {
    const { code } = renderPlaywrightSpec(
      makeSpec([launchWith({ env: { HOME: '/tmp/isolated-profile' } })]),
    )
    await expect(launchEnvs(code, { HOME: '/Users/real' })).rejects.toThrow(
      'Missing required environment variable: STAGEWRIGHT_ENV_HOME',
    )
    const [launched] = await launchEnvs(code, {
      HOME: '/Users/real',
      STAGEWRIGHT_ENV_HOME: '/tmp/p',
    })
    expect(launched?.['HOME']).toBe('/tmp/p')
  })

  it('gives an env override only to the launch that recorded it', async () => {
    const { code } = renderPlaywrightSpec(
      makeSpec([launchWith({ env: { APP_PROFILE_DIR: '/tmp/one' } }), launchWith({})]),
    )
    const [first, second] = await launchEnvs(code, { STAGEWRIGHT_ENV_APP_PROFILE_DIR: '/tmp/p' })
    expect(first?.['APP_PROFILE_DIR']).toBe('/tmp/p')
    expect(second).not.toHaveProperty('APP_PROFILE_DIR')
  })

  it('gives distinct values of one sensitive key distinct runtime variables', () => {
    const { code } = renderPlaywrightSpec(
      makeSpec([
        launchWith({ env: { API_TOKEN: 'user-a' } }),
        launchWith({ env: { API_TOKEN: 'user-b' } }),
      ]),
    )
    expect(code).toContain('API_TOKEN: env_API_TOKEN }')
    expect(code).toContain('API_TOKEN: env_API_TOKEN_2 }')
    expect(code).toContain('provide environment variable "STAGEWRIGHT_ENV_API_TOKEN_2" at runtime')
    expect(code).not.toMatch(/user-[ab]/)
  })

  it('omits a sensitive parameter default even when the launch that marks it is skipped', () => {
    const { code } = renderPlaywrightSpec(
      withParams({ k: { type: 'string', default: 'leaked-default' } }, [
        { ...launchWith({ env: { API_KEY: { $param: 'k' } } }), expect: { ok: false } },
        launchWith({}),
        {
          tool: 'electron_type',
          args: { sessionId: S, selector: '#k', text: { $param: 'k' } },
          expect: { ok: true },
        },
      ]),
    )
    expect(code).toContain('.fill(String(param_k))')
    expect(code).not.toContain('leaked-default')
  })

  it('renders numeric parameters and keeps steps whose timing cannot be resolved', () => {
    const n = { $param: 'n' }
    const steps = [
      launchWith({ timeoutMs: n, readyTimeoutMs: n, waitForSelector: '#app' }),
      {
        tool: 'electron_click',
        args: { sessionId: S, selector: '#a', timeoutMs: n, clickCount: n },
      },
      { tool: 'electron_expect_count', args: { sessionId: S, selector: '.r', equals: n } },
      { tool: 'electron_screenshot', args: { sessionId: S, settleMs: n } },
    ].map((step) => ({ ...step, expect: { ok: true } }))
    const numeric = renderPlaywrightSpec(withParams({ n: { type: 'integer', default: 2 } }, steps))
    expect(numeric.translatedSteps).toBe(4)
    expect(numeric.code).toContain('.firstWindow({ timeout: param_n })')
    expect(numeric.code).toContain('.waitFor({ state: "visible", timeout: param_n })')
    expect(numeric.code).toContain('.click({ clickCount: param_n, timeout: param_n })')
    expect(numeric.code).toContain('.toHaveCount(param_n)')
    expect(numeric.code).toContain('.waitForTimeout(param_n)')

    const redacted = renderPlaywrightSpec(
      makeSpec([
        launchWith({ timeoutMs: '[redacted]' }),
        {
          tool: 'electron_click',
          args: { sessionId: S, selector: '#a', timeoutMs: { $param: 'untyped' } },
          expect: { ok: true },
        },
      ]),
    )
    expect(redacted).toMatchObject({ partialSteps: 2, commentedSteps: 0 })
    expect(redacted.code).toContain('.click()')
    expect(redacted.code).not.toContain('param_untyped')
  })

  it('reports arguments redacted as a whole and result expectations', () => {
    const result = renderPlaywrightSpec(
      makeSpec([
        { ...launchWith({}), args: '[redacted]' as unknown as Record<string, unknown> },
        {
          tool: 'electron_wait',
          args: { sessionId: S, ms: 1 },
          expect: { ok: true, result: { mode: 'exact', value: { ok: true } } },
        },
      ]),
    )
    expect(result).toMatchObject({ translatedSteps: 0, partialSteps: 2 })
  })

  it('checks once when an assertion recorded timeoutMs 0', () => {
    const at0 = (tool: string, args: Record<string, unknown>) =>
      renderPlaywrightSpec(
        makeSpec([
          launchWith({}),
          {
            tool,
            args: { sessionId: S, selector: '.r', timeoutMs: 0, ...args },
            expect: { ok: true },
          },
        ]),
      )
    expect(at0('electron_expect_count', { min: 1 }).code).toContain(
      'expect(await (() => page.locator(".r").count())()).toBeGreaterThanOrEqual(1)',
    )
    expect(at0('electron_expect_count', { equals: 1 }).code).toContain('(1, { timeout: 1 })')
    expect(at0('electron_expect_text', { equals: 'x' }).code).toContain('("x", { timeout: 1 })')
    expect(at0('electron_expect_state', { state: { visible: true } }).code).toContain(
      '.toBeVisible({ timeout: 1 })',
    )
    const wait = at0('electron_wait_for_selector', {})
    expect(wait.partialSteps).toBe(1)
    expect(wait.code).toContain('.waitFor()')
  })

  it('holds numeric parameters to the limits a literal value has', () => {
    const render = (parameter: Record<string, unknown>, tool: string, args: object) =>
      renderPlaywrightSpec(
        withParams({ n: { type: 'integer', ...parameter } }, [
          launchWith({}),
          { tool, args: { sessionId: S, selector: '.r', ...args }, expect: { ok: true } },
        ]),
      )
    const timeoutMs = { $param: 'n' }

    expect(
      render({ default: 0 }, 'electron_expect_text', { equals: 'x', timeoutMs }).code,
    ).toContain('("x", { timeout: param_n || 1 })')
    const count = render({ default: 0 }, 'electron_expect_count', { min: 1, timeoutMs }).code
    expect(count).toContain('if (param_n === 0) expect(await (() =>')
    expect(count).toContain('else await expect.poll(')

    const wait = render({ default: 0 }, 'electron_wait_for_selector', { timeoutMs })
    expect(wait.partialSteps).toBe(1)
    expect(wait.code).toContain('.waitFor()')
    const reload = { waitForSelector: '#a', readyTimeoutMs: { $param: 'n' } }
    expect(
      render({ default: 0 }, 'electron_reload', { ...reload, selector: undefined }).code,
    ).toContain('.waitFor({ state: "visible" })')

    const click = render({}, 'electron_click', { clickCount: { $param: 'n' } }).code
    expect(click).toContain('if (!Number.isInteger(param_n) || param_n < 1) throw')
    const launch = renderPlaywrightSpec(
      withParams({ n: { type: 'integer', default: 0 } }, [launchWith({ timeoutMs })]),
    )
    expect(launch).toMatchObject({ partialSteps: 1, commentedSteps: 0 })
    expect(launch.code).not.toContain('timeout:')
  })

  it('launches with the testing credential store unless the recording chose the system one', () => {
    const code = (args: Record<string, unknown>) =>
      renderPlaywrightSpec(makeSpec([launchWith(args)])).code
    expect(code({ args: ['--x'] })).toContain('args: ["/app/main.js", ...testingStore, "--x"]')
    expect(code({ credentialStore: 'testing' })).toBe(code({}))
    expect(code({ credentialStore: 'system' })).not.toContain('testingStore')
  })

  it('detects redacted placeholder leaves recursively inside arrays and nested args', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js', args: ['--token', '[redacted]'] },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_select_option',
        args: { sessionId: '$stagewright.session.1', selector: '#sel', values: ['[redacted]'] },
        expect: { ok: true },
      },
      {
        tool: 'electron_set_files',
        args: { sessionId: '$stagewright.session.1', selector: '#f', paths: ['[redacted]'] },
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(0)
    expect(result.partialSteps).toBe(3)
    expect(result.commentedSteps).toBe(0)
    expect(result.code).toContain('argument "args" contains a redacted placeholder')
    expect(result.code).toContain('argument "values" contains a redacted placeholder')
    expect(result.code).toContain('argument "paths" contains a redacted placeholder')
  })

  it('accounts for every core schema key of each translated tool', () => {
    const TOOL_CASES: Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>> = {
      electron_launch: [
        {
          main: '/app/main.js',
          args: ['--flag'],
          env: { APP_ENV: 'test' },
          cwd: '/app',
          timeoutMs: 8000,
          readyTimeoutMs: 2000,
          waitForUrl: '/home',
          waitForSelector: '#ready',
          allowMultiple: true,
        },
        {
          executablePath: '/bin/app',
          runtime: 'project',
          credentialStore: 'system',
          instrumentNative: true,
        },
      ],
      electron_stop: [{ force: true, timeoutMs: 5000 }],
      electron_click: [
        { selector: '#a', button: 'right', clickCount: 2, force: true, timeoutMs: 1000 },
        { ref: 3 },
      ],
      electron_hover: [{ selector: '#a', force: true, timeoutMs: 1000 }, { ref: 3 }],
      electron_drag: [
        { selector: '#a', targetSelector: '#b', force: true, timeoutMs: 1000 },
        { ref: 3, targetRef: 4 },
      ],
      electron_type: [
        { selector: '#a', text: 'hello', force: true, timeoutMs: 1000 },
        { ref: 3, text: 'world', sensitive: true },
        { selector: '#pw', textFromEnv: 'E2E_PASSWORD' },
      ],
      electron_keyboard_type: [
        {
          selector: '#a',
          text: 'abc',
          force: true,
          timeoutMs: 1000,
          waitForFocusMs: 500,
          requireEditable: true,
        },
        { ref: 3, text: 'def', sensitive: true },
        { selector: '#pw', textFromEnv: 'E2E_PASSWORD' },
      ],
      electron_type_into_editor: [
        { selector: '#ed', text: 'code', replace: true, timeoutMs: 1000 },
        { ref: 3, text: 'more', sensitive: true },
        { selector: '#ed', textFromEnv: 'E2E_SECRET' },
      ],
      electron_key: [
        {
          selector: '#a',
          key: 'Enter',
          force: true,
          timeoutMs: 1000,
          waitForFocusMs: 300,
          requireEditable: true,
        },
        { ref: 3, keys: ['Tab', 'Enter'] },
      ],
      electron_check: [
        { selector: '#c', checked: false, force: true, timeoutMs: 1000 },
        { ref: 3 },
      ],
      electron_select_option: [
        { selector: '#s', values: ['a'], force: true, timeoutMs: 1000 },
        { ref: 3, values: ['b'] },
      ],
      electron_set_files: [
        { selector: '#f', paths: ['/tmp/a.txt'], timeoutMs: 1000 },
        { ref: 3, paths: ['/tmp/b.txt'] },
      ],
      electron_scroll: [
        { selector: '#list', timeoutMs: 1000 },
        { ref: 3 },
        { dx: 10, dy: 200, timeoutMs: 1000 },
      ],
      electron_reload: [
        { waitForSelector: '#ok', readyTimeoutMs: 1500 },
        { ignoreCache: true, windowId: 'win-1' },
      ],
      electron_set_window_size: [{ width: 800, height: 600, area: 'content', windowId: 'win-1' }],
      electron_switch_window: [{ windowIndex: 1 }, { windowTitle: 'Main' }, { windowId: 'win-1' }],
      electron_wait: [{ ms: 250 }],
      electron_wait_for_selector: [
        { selector: '#el', state: 'visible', timeoutMs: 1000 },
        { ref: 3 },
      ],
      electron_wait_for_state: [
        { selector: '#el', state: { visible: true, disabled: false }, timeoutMs: 1000 },
        { ref: 3, state: { visible: true } },
      ],
      electron_expect_state: [
        { selector: '#el', state: { visible: true, disabled: true }, timeoutMs: 1000 },
        { ref: 3, state: { visible: true } },
      ],
      electron_expect_text: [
        { selector: '#el', attribute: 'title', equals: 'A', timeoutMs: 1000 },
        { selector: '#el', contains: 'B' },
        { selector: '#el', regex: '^C$', flags: 'i' },
        { selector: '#el', not_equals: 'D' },
        { ref: 3, not_contains: 'E' },
      ],
      electron_expect_value: [
        { selector: '#in', equals: '1', timeoutMs: 1000 },
        { selector: '#in', contains: '2' },
        { selector: '#in', regex: '^3$', flags: 'i' },
        { selector: '#in', not_equals: '4' },
        { ref: 3, not_contains: '5' },
      ],
      electron_expect_url: [
        { contains: '/dash', timeoutMs: 1000 },
        { regex: '/dash$', flags: 'i' },
      ],
      electron_expect_count: [
        { selector: '.item', visible: true, equals: 2, timeoutMs: 1000 },
        { selector: '.item', min: 1, max: 3 },
        { role: 'button', name_contains: 'ok', enabled: true, interactive: true, equals: 1 },
        { role: 'button', name_exact: 'OK', equals: 1 },
      ],
      electron_screenshot: [
        {
          windowTitle: 'Main',
          fullPage: true,
          clip: { x: 0, y: 0, width: 100, height: 100 },
          format: 'jpeg',
          quality: 80,
          path: '/tmp/a.jpg',
          settleMs: 100,
        },
        { windowIndex: 0, dir: '/tmp', waitForFrame: false },
        { windowId: 'win-1', path: '/tmp/b.png' },
        { selector: '#card', path: '/tmp/c.png' },
        { ref: 3, path: '/tmp/d.png' },
      ],
    }

    const renderCase = (tool: string, args: Record<string, unknown>) => {
      const launch = {
        tool: 'electron_launch',
        args: tool === 'electron_launch' ? args : { main: '/app/main.js' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      }
      const step = {
        tool,
        args: { sessionId: '$stagewright.session.1', ...args },
        expect: { ok: true },
      }
      return renderPlaywrightSpec(makeSpec(tool === 'electron_launch' ? [launch] : [launch, step]))
    }

    const toolsByName = new Map(DEFAULT_TOOLS.map((tool) => [tool.name, tool]))
    for (const [toolName, cases] of Object.entries(TOOL_CASES)) {
      const tool = toolsByName.get(toolName)
      if (tool === undefined) throw new Error(`missing core tool ${toolName}`)
      const { shape } = tool.inputSchema as z.ZodObject
      const covered = new Set(['sessionId', ...cases.flatMap((args) => Object.keys(args))])
      expect(
        Object.keys(shape).filter((key) => !covered.has(key)),
        `${toolName} schema keys missing from the matrix`,
      ).toEqual([])

      for (const args of cases) {
        const rendered = renderCase(toolName, args)
        if (rendered.commentedSteps > 0) continue
        // Dropping any argument must change the export: it was either translated or reported.
        for (const key of Object.keys(args)) {
          // Session admission is a Stagewright rule with nothing to export.
          if (key === 'allowMultiple') continue
          const rest = Object.fromEntries(Object.entries(args).filter(([name]) => name !== key))
          expect(renderCase(toolName, rest).code, `${toolName}.${key} was dropped`).not.toBe(
            rendered.code,
          )
        }
        const probed = renderCase(toolName, { ...args, probeOption: true })
        expect(probed.partialSteps, `${toolName} ignored an unknown option`).toBeGreaterThan(0)
        expect(probed.code).toContain('option "probeOption" was not translated')
      }
    }
  })

  it('exports relative detected_main from raw traces and promoted specs for empty electron_launch({})', () => {
    const rawCalls: TraceCallRecord[] = [
      {
        kind: 'call',
        seq: 1,
        started_at: 1000,
        finished_at: 1050,
        elapsed_ms: 50,
        tool: 'electron_launch',
        args: { args: ['--no-sandbox'] },
        ok: true,
        estimated_tokens: 20,
        result: { ok: true, session_id: 's1' },
        detected_main: 'dist/main.js',
      } as TraceCallRecord,
      {
        kind: 'call',
        seq: 2,
        started_at: 1060,
        finished_at: 1080,
        elapsed_ms: 20,
        tool: 'electron_click',
        args: { sessionId: 's1', selector: '#go' },
        ok: true,
        estimated_tokens: 10,
        result: { ok: true },
      },
    ]

    const fromTrace = emitPlaywrightSpec(rawCalls, { testName: 'detected main from trace' })
    expect(fromTrace.translatedSteps).toBe(2)
    expect(fromTrace.partialSteps).toBe(0)
    expect(fromTrace.commentedSteps).toBe(0)
    expect(fromTrace.code).toContain(
      '// Run from the project root so the relative entry path resolves.',
    )
    expect(fromTrace.code).toContain(
      'app = await electron.launch({ args: ["dist/main.js", ...testingStore, "--no-sandbox"] })',
    )

    const promotedSpec: ReplaySpec = {
      ...makeSpec([
        {
          tool: 'electron_launch',
          args: {},
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_click',
          args: { sessionId: '$stagewright.session.1', selector: '#go' },
          expect: { ok: true },
        },
      ]),
      app: { main: 'dist/main.js' },
    }
    const fromSpec = renderPlaywrightSpec(promotedSpec, {
      testName: 'detected main from spec',
    })
    expect(fromSpec.translatedSteps).toBe(2)
    expect(fromSpec.partialSteps).toBe(0)
    expect(fromSpec.commentedSteps).toBe(0)
    expect(fromSpec.code).toContain(
      'app = await electron.launch({ args: ["dist/main.js", ...testingStore] })',
    )
    expect(fromSpec.code).toContain(
      '// Run from the project root so the relative entry path resolves.',
    )
  })

  it('marks cwd-overridden relative entry and missing-entry launches as partial with TODOs, and honors explicit main/executablePath priority', () => {
    // Explicit cwd with relative detected_main warns that cwd may not match project root.
    const withCwd = renderPlaywrightSpec({
      ...makeSpec([
        {
          tool: 'electron_launch',
          args: { cwd: '/other/dir' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
      ]),
      app: { main: 'dist/main.js' },
    })
    expect(withCwd.translatedSteps).toBe(0)
    expect(withCwd.partialSteps).toBe(1)
    expect(withCwd.code).toContain(
      'app = await electron.launch({ args: ["dist/main.js", ...testingStore], cwd: "/other/dir" })',
    )
    expect(withCwd.code).toContain('TODO:')
    expect(withCwd.code).toContain('cwd')

    // Legacy trace without detected_main marks the empty launch partial with actionable TODO.
    const legacy = renderPlaywrightSpec(
      makeSpec([
        {
          tool: 'electron_launch',
          args: {},
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
      ]),
    )
    expect(legacy.translatedSteps).toBe(0)
    expect(legacy.partialSteps).toBe(1)
    expect(legacy.commentedSteps).toBe(0)
    expect(legacy.code).toContain('electron_launch had no recorded main or executablePath')
    expect(legacy.code).toContain('app = await electron.launch({ args: [...testingStore] })')

    // An explicit first main, even a relative one, says nothing about a later empty launch.
    for (const main of ['/abs/first/main.js', 'other/main.js']) {
      const mixed = renderPlaywrightSpec({
        ...makeSpec([
          {
            tool: 'electron_launch',
            args: { main },
            captureSession: '$stagewright.session.1',
            expect: { ok: true },
          },
          {
            tool: 'electron_launch',
            args: {},
            captureSession: '$stagewright.session.2',
            expect: { ok: true },
          },
        ]),
        app: { main },
      })
      expect(mixed.translatedSteps).toBe(1)
      expect(mixed.partialSteps).toBe(1)
      expect(mixed.code).toContain(
        `app = await electron.launch({ args: ["${main}", ...testingStore] })`,
      )
      expect(mixed.code).toContain('app2 = await electron.launch({ args: [...testingStore] })')
      expect(mixed.code).toContain('electron_launch had no recorded main or executablePath')
    }

    // A failed launch with an explicit main does not hide the entry a later launch detected.
    const recordedLaunch = (seq: number, args: unknown, ok: boolean, detected?: string) =>
      ({
        kind: 'call',
        seq,
        started_at: seq,
        finished_at: seq,
        elapsed_ms: 0,
        tool: 'electron_launch',
        args,
        ok,
        estimated_tokens: 0,
        result: ok ? { ok, session_id: `s${seq}` } : { ok },
        ...(detected !== undefined ? { detected_main: detected } : {}),
      }) as TraceCallRecord
    const retried = emitPlaywrightSpec([
      recordedLaunch(1, { main: '/proj/wrong.js' }, false),
      recordedLaunch(2, {}, true, 'dist/main.js'),
    ])
    expect(retried.translatedSteps).toBe(1)
    expect(retried.code).toContain('electron.launch({ args: ["dist/main.js", ...testingStore] })')

    const disagreeing = emitPlaywrightSpec([
      recordedLaunch(1, {}, true, 'dist/a.js'),
      recordedLaunch(2, {}, true, 'dist/b.js'),
    ])
    expect(disagreeing.translatedSteps).toBe(0)
    expect(disagreeing.partialSteps).toBe(2)
    expect(disagreeing.code).not.toContain('dist/a.js')

    // Explicit main and explicit executablePath both take priority over spec.app.main.
    const prioritized = renderPlaywrightSpec({
      ...makeSpec([
        {
          tool: 'electron_launch',
          args: { main: '/explicit/main.js' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_launch',
          args: { executablePath: '/Applications/MyApp.app/Contents/MacOS/MyApp' },
          captureSession: '$stagewright.session.2',
          expect: { ok: true },
        },
      ]),
      app: { main: 'dist/detected.js' },
    })
    expect(prioritized.translatedSteps).toBe(2)
    expect(prioritized.partialSteps).toBe(0)
    expect(prioritized.code).toContain(
      'app = await electron.launch({ args: ["/explicit/main.js", ...testingStore] })',
    )
    expect(prioritized.code).toContain(
      'app2 = await electron.launch({ args: [...testingStore], executablePath: "/Applications/MyApp.app/Contents/MacOS/MyApp" })',
    )
    expect(prioritized.code).not.toContain('dist/detected.js')
  })

  it('exports textFromEnv as deduplicated fail-closed process.env bindings and typechecks with tsc', async () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_type',
        args: { sessionId: '$stagewright.session.1', selector: '#pw', textFromEnv: 'E2E_PASSWORD' },
        expect: { ok: true },
      },
      {
        tool: 'electron_keyboard_type',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '#confirm',
          textFromEnv: 'E2E_PASSWORD',
          sensitive: true,
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_type_into_editor',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '.editor',
          textFromEnv: 'E2E_TOKEN',
          replace: true,
        },
        expect: { ok: true },
      },
      // Skipped step must roll back unused binding via forkContext.
      {
        tool: 'electron_type',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '#bad',
          textFromEnv: 'E2E_NEVER_EMITTED',
          timeoutMs: -5,
        },
        expect: { ok: true },
      },
    ])

    const rendered = renderPlaywrightSpec(spec, { importFrom: PLAYWRIGHT_TEST_DTS })
    expect(rendered.translatedSteps).toBe(4)
    expect(rendered.partialSteps).toBe(0)
    expect(rendered.commentedSteps).toBe(1)
    expect(rendered.code).toContain(
      'const secret_E2E_PASSWORD = Object.hasOwn(process.env, "E2E_PASSWORD") ? process.env["E2E_PASSWORD"] : undefined',
    )
    expect(rendered.code).toContain(
      'if (typeof secret_E2E_PASSWORD !== "string" || secret_E2E_PASSWORD === "") throw new Error("Missing required environment variable: E2E_PASSWORD")',
    )
    expect(rendered.code.match(/process\.env\["E2E_PASSWORD"\]/g)).toHaveLength(1)
    expect(rendered.code).toContain('await page.locator("#pw").fill(secret_E2E_PASSWORD)')
    expect(rendered.code).toContain('await page.keyboard.type(secret_E2E_PASSWORD)')
    expect(rendered.code).toContain('await page.keyboard.type(secret_E2E_TOKEN)')
    expect(rendered.code).not.toContain('E2E_NEVER_EMITTED')

    const dir = await makeTempDir()
    const specFile = path.join(dir, 'generated.spec.ts')
    const tsconfigFile = path.join(dir, 'tsconfig.json')
    await writeFile(specFile, rendered.code, 'utf8')
    await writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          skipLibCheck: true,
          typeRoots: [path.join(REPO_ROOT, 'node_modules', '@types')],
          types: ['node'],
        },
        include: ['generated.spec.ts'],
      }),
      'utf8',
    )
    await execFileAsync(process.execPath, [TSC_BIN, '-p', tsconfigFile, '--noEmit'])
  })

  it('handles sensitive literals, clears, placeholders without env collisions, forced sensitive params, and skips invalid textFromEnv forms', async () => {
    const orderA = renderPlaywrightSpec(
      makeSpec([
        {
          tool: 'electron_launch',
          args: { main: '/app/main.js' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#first',
            textFromEnv: 'STAGEWRIGHT_SECRET_1',
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#second',
            text: 'synthetic-never-emit',
            sensitive: true,
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#third',
            text: '[redacted]',
            sensitive: true,
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#clear',
            text: '',
            sensitive: true,
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#custom-redacted',
            text: '[redacted]',
          },
          expect: { ok: true },
        },
      ]),
      { importFrom: PLAYWRIGHT_TEST_DTS },
    )
    expect(orderA.code).not.toContain('synthetic-never-emit')
    expect(orderA.code).toContain('process.env["STAGEWRIGHT_SECRET_1"]')
    expect(orderA.code).toContain('process.env["STAGEWRIGHT_SECRET_2"]')
    expect(orderA.code).toContain('process.env["STAGEWRIGHT_SECRET_3"]')
    expect(orderA.code).not.toContain('STAGEWRIGHT_SECRET_1_2')
    expect(orderA.code).toContain('await page.locator("#clear").fill("")')
    // Non-sensitive custom-redacted text keeps its existing redacted placeholder TODO.
    expect(orderA.code).toContain('electron_type argument "text" contains a redacted placeholder')
    // Sensitive redacted text gets only ONE TODO (not duplicate redacted-placeholder TODO).
    expect(orderA.code.match(/contains a redacted placeholder/g)).toHaveLength(1)

    // Reverse order: sensitive literal before textFromEnv: STAGEWRIGHT_SECRET_1 still skips _1!
    const orderB = renderPlaywrightSpec(
      makeSpec([
        {
          tool: 'electron_launch',
          args: { main: '/app/main.js' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#second',
            text: 'synthetic-never-emit-b',
            sensitive: true,
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#first',
            textFromEnv: 'STAGEWRIGHT_SECRET_1',
          },
          expect: { ok: true },
        },
      ]),
    )
    expect(orderB.code).not.toContain('synthetic-never-emit-b')
    expect(orderB.code).toContain('process.env["STAGEWRIGHT_SECRET_1"]')
    expect(orderB.code).toContain('process.env["STAGEWRIGHT_SECRET_2"]')

    // Typecheck orderA (covers sensitive placeholders too).
    const dir = await makeTempDir()
    const specFile = path.join(dir, 'generated.spec.ts')
    const tsconfigFile = path.join(dir, 'tsconfig.json')
    await writeFile(specFile, orderA.code, 'utf8')
    await writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          skipLibCheck: true,
          typeRoots: [path.join(REPO_ROOT, 'node_modules', '@types')],
          types: ['node'],
        },
        include: ['generated.spec.ts'],
      }),
      'utf8',
    )
    await execFileAsync(process.execPath, [TSC_BIN, '-p', tsconfigFile, '--noEmit'])

    // Parameterized textFromEnv, textFromEnv + sensitive: false, and forced-sensitive $param default suppression.
    const edgeSpec: ReplaySpec = {
      format: REPLAY_SPEC_FORMAT,
      version: 2,
      parameters: {
        envName: { type: 'string', default: 'E2E_PW' },
        pw: { type: 'string', default: 'synthetic-default-must-not-write' },
      },
      normalizers: [],
      redactions: [],
      steps: [
        {
          tool: 'electron_launch',
          args: { main: '/app/main.js' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#a',
            textFromEnv: { $param: 'envName' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#b',
            textFromEnv: 'E2E_PW',
            sensitive: false,
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#c',
            text: { $param: 'pw' },
            sensitive: true,
          },
          expect: { ok: true },
        },
      ],
    }
    const edges = renderPlaywrightSpec(edgeSpec)
    expect(edges.commentedSteps).toBe(2)
    expect(edges.code).toContain('parameterized textFromEnv is not supported in Playwright export')
    expect(edges.code).toContain('textFromEnv cannot disable sensitive mode')
    expect(edges.code).not.toContain('synthetic-default-must-not-write')
    expect(edges.code).toContain('await page.locator("#c").fill(String(param_pw))')

    // Object.prototype property names in textFromEnv must be rejected/skipped instead of emitting live checks.
    const protoSpec = renderPlaywrightSpec(
      makeSpec([
        {
          tool: 'electron_launch',
          args: { main: '/app/main.js' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: { sessionId: '$stagewright.session.1', selector: '#a', textFromEnv: 'toString' },
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#b',
            textFromEnv: 'hasOwnProperty',
          },
          expect: { ok: true },
        },
      ]),
    )
    expect(protoSpec.commentedSteps).toBe(2)
    expect(protoSpec.code).not.toContain('process.env["toString"]')
    expect(protoSpec.code).not.toContain('process.env["hasOwnProperty"]')
    expect(protoSpec.code).toContain('has an invalid textFromEnv argument')
  })
})
